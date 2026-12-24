-- Which invoices the money-v2 change affects, and what is missing from disputes already sent.
-- Read only. Run it twice: before the migration, and again once every customer has fresh money-v2 checks.
-- It uses nothing the migration adds, so the same file works both times.
--
-- Query 1: one row per affected invoice.
--   checks           money policy of the customer's latest checks. money-v1 before, money-v2 after.
--   dispute          'already sent', 'open email' (prepared, not sent) or 'not emailed'.
--   why              free time and overlap: both findings are on the same charges, so days can be missing.
--                    short total, overlap amount, same date: no amount can be proven, and money-v2 holds the invoice.
--   checks_amount    what the latest checks count for the invoice.
--   email_amount     what the sent or open email asks for.
--   missing_at_most  money-v1 checks only: the printed total less what was asked for (or counted). The real figure is
--                    usually far lower. It is known only after fresh checks.
--   missing_exact    money-v2 checks only: what the new checks count less what the sent email asked for.
--                    Empty when the invoice is held. A sent dispute is never changed: this is for a person to decide.
--
-- Query 2: approved invoices that cite no rule. The overlap check leaves them out (found, not fixed).

BEGIN READ ONLY;

WITH latest_run AS (
  SELECT DISTINCT ON (r.customer_id) r.customer_id, r.id, r.page_records,
         r.page_records->>'money_policy' AS policy, portal_chosen_convention(r.page_records) AS convention
  FROM "ProcessingRun" r
  WHERE r.kind = 'rules' AND r.finished_at IS NOT NULL
  ORDER BY r.customer_id, r.finished_at DESC, r.id DESC
),
invoices AS (
  SELECT i.id, i.customer_id, i.invoice_number, i.currency, r.id AS run_id, r.policy, r.convention,
         portal_run_item(r.page_records, r.convention, i.id) AS item,
         current_approval(i.customer_id, i.id)->>'party_id' AS party,
         (SELECT e.value FROM "ElementValue" e WHERE e.invoice_id = i.id AND e.element_key = 'invoice_date' AND e.state = 'present') AS invoice_date,
         (SELECT e.value::numeric FROM "ElementValue" e WHERE e.invoice_id = i.id AND e.element_key = 'total_due' AND e.state = 'present'
            AND e.value ~ '^[0-9]{1,10}\.[0-9]{2}$') AS printed_total,
         (SELECT sum(l.amount) FROM "ChargeLine" l WHERE l.invoice_id = i.id AND l.retired = false) AS line_total
  FROM "Invoice" i
  JOIN latest_run r ON r.customer_id = i.customer_id AND COALESCE(r.page_records->>'failed', 'false') = 'false'
  WHERE invoice_is_approved(i.customer_id, i.id) IS TRUE AND invoice_replaced(i.id) IS FALSE AND invoice_set_aside_id(i.id) IS NULL
),
findings AS (
  SELECT f.invoice_id,
         bool_or(f.rule = 'R3') AS free_time,
         bool_or(f.rule = 'R5') AS overlap,
         sum(f.disputable_amount) FILTER (WHERE f.rule = 'R3') AS free_time_amount,
         sum(f.disputable_amount) FILTER (WHERE f.rule = 'R5') AS overlap_amount
  FROM "Finding" f
  JOIN invoices i ON i.id = f.invoice_id AND i.run_id = f.processing_run_id AND i.convention = f.convention
  LEFT JOIN "FindingStatus" s ON s.id = f.finding_status_id
  WHERE f.time_limit IN ('open', 'contract') AND f.rule IN ('R3', 'R4', 'R5') AND s.status IS DISTINCT FROM 'dropped'
  GROUP BY f.invoice_id
),
overlapping AS (
  -- Other invoices from the same carrier, currency, container and charge that bill some of the same days.
  SELECT i.id,
         bool_or(i.invoice_date = o.invoice_date) AS same_date,
         bool_or(o.invoice_date < i.invoice_date AND l.amount <> l.rate * (l.charged_to - l.charged_from + 1)) AS unpriced
  FROM invoices i
  JOIN "ChargeLine" l ON l.invoice_id = i.id AND l.retired = false AND l.amount <> 0
  JOIN invoices o ON o.customer_id = i.customer_id AND o.id <> i.id AND o.party = i.party AND o.currency = i.currency
  JOIN "ChargeLine" m ON m.invoice_id = o.id AND m.retired = false AND m.amount <> 0 AND m.container = l.container AND m.charge = l.charge
                     AND m.charged_from <= l.charged_to AND m.charged_to >= l.charged_from
  WHERE NOT EXISTS (
    SELECT 1 FROM "InvoiceReissue" x
    WHERE x.customer_id = i.customer_id AND x.original_invoice_id IN (i.id, o.id) AND x.supersedes_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM "InvoiceReissue" undo WHERE undo.supersedes_id = x.id)
  )
  GROUP BY i.id
),
emails AS (
  -- The sent email of an invoice if there is one, or its open package.
  SELECT DISTINCT ON (p.invoice_id) p.invoice_id, p.requested_amount,
         EXISTS (SELECT 1 FROM "DisputeSendAttempt" a WHERE a.package_id = p.id AND a.state <> 'failed') AS sent
  FROM "DisputePackage" p
  WHERE dispute_package_open(p.id) OR EXISTS (SELECT 1 FROM "DisputeSendAttempt" a WHERE a.package_id = p.id AND a.state <> 'failed')
  ORDER BY p.invoice_id, sent DESC, p.prepared_at DESC
),
judged AS (
  SELECT i.*, f.free_time_amount, f.overlap_amount, e.requested_amount AS email_amount,
         COALESCE(e.sent, false) OR EXISTS (
           SELECT 1 FROM "FindingSubmission" fs JOIN "FindingStatus" s ON s.id = fs.finding_status_id WHERE s.invoice_id = i.id
         ) AS sent,
         e.invoice_id IS NOT NULL AS emailed,
         CASE WHEN (i.item->>'disputable') ~ '^[0-9]+\.[0-9]{2}$' THEN (i.item->>'disputable')::numeric END AS checks_amount,
         array_remove(ARRAY[
           CASE WHEN f.free_time AND f.overlap THEN 'free time and overlap' END,
           CASE WHEN f.invoice_id IS NOT NULL AND i.printed_total < i.line_total THEN 'short total' END,
           CASE WHEN o.unpriced THEN 'overlap amount' END,
           CASE WHEN o.same_date THEN 'same date' END,
           CASE WHEN jsonb_typeof(i.item->'hold') = 'object' THEN 'held by the new checks' END
         ], NULL) AS why
  FROM invoices i
  LEFT JOIN findings f ON f.invoice_id = i.id
  LEFT JOIN overlapping o ON o.id = i.id
  LEFT JOIN emails e ON e.invoice_id = i.id
)
SELECT c.display_name AS customer, j.invoice_number AS invoice, j.id AS invoice_id, j.currency, j.policy AS checks,
       CASE WHEN j.sent THEN 'already sent' WHEN j.emailed THEN 'open email' ELSE 'not emailed' END AS dispute,
       array_to_string(j.why, ', ') AS why,
       j.free_time_amount, j.overlap_amount, j.checks_amount, j.email_amount,
       CASE WHEN j.policy IS DISTINCT FROM 'money-v2' THEN GREATEST(j.printed_total - COALESCE(j.email_amount, j.checks_amount), 0) END AS missing_at_most,
       CASE WHEN j.policy = 'money-v2' AND j.sent AND jsonb_typeof(j.item->'hold') = 'null' THEN j.checks_amount - j.email_amount END AS missing_exact
FROM judged j
JOIN "Customer" c ON c.id = j.customer_id
WHERE cardinality(j.why) > 0
ORDER BY 1, CASE WHEN j.sent THEN 0 WHEN j.emailed THEN 1 ELSE 2 END, 2;

SELECT c.display_name AS customer, count(*) AS approved_invoices,
       count(*) FILTER (WHERE e.state IS DISTINCT FROM 'present') AS cite_no_rule
FROM "Invoice" i
JOIN "Customer" c ON c.id = i.customer_id
LEFT JOIN "ElementValue" e ON e.invoice_id = i.id AND e.element_key = 'applicable_rule'
WHERE invoice_is_approved(i.customer_id, i.id) IS TRUE AND invoice_replaced(i.id) IS FALSE AND invoice_set_aside_id(i.id) IS NULL
GROUP BY c.id, c.display_name
ORDER BY 1;

COMMIT;
