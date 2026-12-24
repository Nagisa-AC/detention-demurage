-- Which invoices the money-v2 change affects, and what is missing from disputes already sent.
-- Read only. Run it twice: before the migration, and again once every customer has fresh money-v2 checks.
-- It uses nothing the migration adds, so the same file works both times.
--
-- "email" means the same in every query:
--   submitted          the carrier's mail service took it, or staff confirmed it went out.
--   sending            a send is running now.
--   outcome unknown    a send whose result is not known. Settle it before the rollout.
--   submitted by hand  recorded before the app wrote the emails, so there is no stored email to compare.
--   open               prepared, not sent.
--   none               no email.
--
-- Query 1: one row per affected invoice.
--   checks           money policy of the customer's latest checks. money-v1 before, money-v2 after.
--   why              free time and overlap: both findings are on the same charges, so days can be missing.
--                    short total, overlap amount, same date: no amount can be proven, and money-v2 holds the invoice.
--   checks_amount    what the latest checks count for the invoice, with every finding.
--   email_amount     what the sent or open email asks for.
--   missing_at_most  money-v1 checks only: the printed total less what was asked for (or counted). The real figure is
--                    usually far lower. It is known only after fresh checks.
--   missing_exact    money-v2 checks only, for a sent email: what the findings in that email come to under money-v2,
--                    in the email's own day count, less what it asked for. Findings the email left out never count.
--   compared         'exact', or why there is no exact figure: 'after fresh checks', or 'manual review' with the reason.
--                    A sent dispute is never changed: this is for a person to decide.
--
-- missing_exact is a confirmed shortfall only where email is 'submitted' and compared is 'exact'. For 'sending' and
-- 'outcome unknown' it is what would be missing if the carrier has the email: a person settles the send first, then
-- runs this again.
--
-- Query 2: approved invoices that cite no rule (found, not fixed), counted per customer in two separate cases.
--   earlier_left_out  it bills days that a later invoice bills again, and the overlap check never sees it, so the later
--                     invoice has no overlap finding.
--   checks_skipped    it gets no free-time, arithmetic or overlap check itself.
--
-- Query 3: the invoices of query 2 that have an email. For earlier_left_out that is the later invoice's email.

BEGIN READ ONLY;

WITH latest_run AS (
  SELECT DISTINCT ON (r.customer_id) r.customer_id, r.id, r.page_records,
         r.page_records->>'money_policy' AS policy, portal_chosen_convention(r.page_records) AS convention
  FROM "ProcessingRun" r
  WHERE r.kind = 'rules' AND r.finished_at IS NOT NULL
  ORDER BY r.customer_id, r.finished_at DESC, r.id DESC
),
invoices AS (
  SELECT i.id, i.customer_id, i.invoice_number, i.currency, i.review_revision, r.id AS run_id, r.policy, r.convention, r.page_records,
         portal_run_item(r.page_records, r.convention, i.id) AS item,
         current_approval(i.customer_id, i.id)->>'party_id' AS party,
         (SELECT e.value FROM "ElementValue" e WHERE e.invoice_id = i.id AND e.element_key = 'invoice_date' AND e.state = 'present') AS invoice_date,
         (SELECT e.value::numeric FROM "ElementValue" e WHERE e.invoice_id = i.id AND e.element_key = 'total_due' AND e.state = 'present'
            AND e.value ~ '^[0-9]{1,10}\.[0-9]{2}$') AS printed_total,
         (SELECT sum(l.amount) FROM "ChargeLine" l WHERE l.invoice_id = i.id AND l.retired = false) AS line_total,
         -- The overlap check skips an invoice that cites no rule (query 2), so it cannot hold one either.
         EXISTS (SELECT 1 FROM "ElementValue" e WHERE e.invoice_id = i.id AND e.element_key = 'applicable_rule' AND e.state = 'present') AS cites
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
  -- An amount that is not its days at its rate, on either invoice's line, leaves the overlap without a price.
  SELECT i.id,
         bool_or(i.invoice_date = o.invoice_date) AS same_date,
         bool_or(o.invoice_date < i.invoice_date AND (
           l.amount <> l.rate * (l.charged_to - l.charged_from + 1) OR m.amount <> m.rate * (m.charged_to - m.charged_from + 1)
         )) AS unpriced
  FROM invoices i
  JOIN "ChargeLine" l ON l.invoice_id = i.id AND l.retired = false AND l.amount <> 0
  JOIN invoices o ON o.customer_id = i.customer_id AND o.id <> i.id AND o.party = i.party AND o.currency = i.currency
  JOIN "ChargeLine" m ON m.invoice_id = o.id AND m.retired = false AND m.amount <> 0 AND m.container = l.container AND m.charge = l.charge
                     AND m.charged_from <= l.charged_to AND m.charged_to >= l.charged_from
  WHERE i.cites AND o.cites AND NOT EXISTS (
    SELECT 1 FROM "InvoiceReissue" x
    WHERE x.customer_id = i.customer_id AND x.original_invoice_id IN (i.id, o.id) AND x.supersedes_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM "InvoiceReissue" undo WHERE undo.supersedes_id = x.id)
  )
  GROUP BY i.id
),
emails AS (
  SELECT DISTINCT ON (e.invoice_id) e.*
  FROM (
    SELECT p.invoice_id, p.draft_version_id, p.requested_amount, p.prepared_at AS at,
           CASE WHEN a.id IS NULL THEN 'open'
                WHEN a.state = 'submitted' OR dispute_submission_written(p.customer_id, a.submission_id) THEN 'submitted'
                WHEN dispute_attempt_effective_state(a.state, a.started_at, now()) = 'sending' THEN 'sending'
                ELSE 'outcome unknown' END AS email
    FROM "DisputePackage" p
    LEFT JOIN LATERAL (
      SELECT * FROM "DisputeSendAttempt" x WHERE x.package_id = p.id AND x.state <> 'failed'
      ORDER BY x.state = 'submitted' DESC, x.started_at DESC LIMIT 1
    ) a ON true
    WHERE a.id IS NOT NULL OR dispute_package_open(p.id)
    UNION ALL
    SELECT s.invoice_id, NULL, NULL, fs.sent_at, 'submitted by hand'
    FROM "FindingSubmission" fs
    JOIN "FindingStatus" s ON s.id = fs.finding_status_id
    WHERE NOT EXISTS (SELECT 1 FROM "DisputeSendAttempt" x WHERE x.submission_id = fs.submission_id)
  ) e
  ORDER BY e.invoice_id, array_position(ARRAY['submitted', 'sending', 'outcome unknown', 'submitted by hand', 'open'], e.email), e.at DESC
),
-- The findings a sent email was written from, each with the same finding in the latest checks.
sent AS (
  SELECT e.invoice_id, d.finding_status_id, d.rule, f.id AS finding_id, f.line_ids, f.disputable_amount AS amount,
         f.currency = i.currency AS own_currency,
         f.evidence @> '[{"field": "total_due"}]'::jsonb AS on_total,
         CASE WHEN jsonb_typeof(to_jsonb(f)->'day_amounts') = 'array' THEN to_jsonb(f)->'day_amounts' END AS days,
         (finding_claim(f.id) = finding_claim(d.finding_id)) IS TRUE AS same_claim
  FROM emails e
  JOIN invoices i ON i.id = e.invoice_id
  JOIN "DisputeDraftVersion" v ON v.id = e.draft_version_id
  JOIN "DisputeDraftFinding" d ON d.version_id = v.id
  LEFT JOIN "Finding" f ON f.finding_status_id = d.finding_status_id AND f.processing_run_id = i.run_id AND f.convention = v.convention
  WHERE e.email IN ('submitted', 'sending', 'outcome unknown')
),
sent_kind AS (
  SELECT s.invoice_id,
         bool_or(s.rule = 'manual') AS manual,
         bool_and(s.finding_id IS NOT NULL AND s.same_claim) AS still_found,
         bool_and(COALESCE(s.own_currency, false)) AS one_currency,
         count(*) FILTER (WHERE s.rule = 'R3') AS free_time,
         count(*) FILTER (WHERE s.rule = 'R5') AS overlap
  FROM sent s
  GROUP BY s.invoice_id
),
-- money-v2 on those findings alone: free time, plus what it still left as owed for each overlapping day.
sent_free AS (
  SELECT s.invoice_id, s.line_ids, s.amount, s.days,
         (SELECT sum(l.amount) FROM "ChargeLine" l
          WHERE l.invoice_id = s.invoice_id AND l.retired = false AND s.line_ids ? l.line_id) AS lines
  FROM sent s
  JOIN sent_kind k ON k.invoice_id = s.invoice_id AND k.free_time = 1 AND k.overlap > 0
  WHERE s.rule = 'R3'
),
sent_left AS (
  SELECT o.invoice_id, sum((owed.item->>'amount')::numeric) AS amount, bool_and(owed.item IS NOT NULL) AS known
  FROM (
    SELECT DISTINCT r.invoice_id, item->>'day' AS day
    FROM sent_free r
    JOIN sent s ON s.invoice_id = r.invoice_id AND s.rule = 'R5' AND r.line_ids @> s.line_ids
    CROSS JOIN LATERAL jsonb_array_elements(s.days) item
  ) o
  JOIN sent_free r ON r.invoice_id = o.invoice_id
  LEFT JOIN LATERAL (SELECT item FROM jsonb_array_elements(r.days) item WHERE item->>'day' = o.day LIMIT 1) owed ON true
  GROUP BY o.invoice_id
),
sent_lines AS (
  SELECT x.invoice_id,
         COALESCE(sum(x.amount) FILTER (WHERE x.shared), 0) AS shared,
         COALESCE(sum(LEAST(x.amount, x.printed)) FILTER (WHERE NOT x.shared), 0) AS other
  FROM (
    SELECT s.invoice_id, r.line_ids @> s.line_ids AS shared, sum(s.amount) AS amount, max(l.amount) AS printed
    FROM sent s
    JOIN sent_free r ON r.invoice_id = s.invoice_id
    LEFT JOIN "ChargeLine" l ON l.invoice_id = s.invoice_id AND l.retired = false AND l.line_id = s.line_ids->>0
    WHERE s.rule = 'R5' OR (s.rule = 'R4' AND NOT s.on_total)
    GROUP BY s.invoice_id, r.line_ids @> s.line_ids, s.line_ids->>0
  ) x
  GROUP BY x.invoice_id
),
sent_amount AS (
  SELECT r.invoice_id,
         CASE WHEN COALESCE(l.known, true) AND r.days IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM sent s WHERE s.invoice_id = r.invoice_id AND s.rule = 'R5' AND s.days IS NULL) THEN
           LEAST(
             LEAST(GREATEST(r.amount + COALESCE(l.amount, 0), n.shared), r.lines) + n.other
               + COALESCE((SELECT sum(s.amount) FROM sent s WHERE s.invoice_id = r.invoice_id AND s.rule = 'R4' AND s.on_total), 0),
             i.printed_total)
         END AS amount
  FROM sent_free r
  JOIN invoices i ON i.id = r.invoice_id
  JOIN sent_lines n ON n.invoice_id = r.invoice_id
  LEFT JOIN sent_left l ON l.invoice_id = r.invoice_id
),
judged AS (
  SELECT i.*, f.free_time_amount, f.overlap_amount, e.requested_amount AS email_amount, COALESCE(e.email, 'none') AS email,
         CASE WHEN (i.item->>'disputable') ~ '^[0-9]+\.[0-9]{2}$' THEN (i.item->>'disputable')::numeric END AS checks_amount,
         a.amount AS sent_amount, k.free_time > 0 AND k.overlap > 0 AS sent_both,
         CASE
           WHEN e.email IS NULL OR e.email = 'open' THEN NULL
           WHEN i.policy IS DISTINCT FROM 'money-v2' THEN 'after fresh checks'
           WHEN e.email = 'submitted by hand' THEN 'manual review: no stored email'
           WHEN v.invoice_review_revision IS DISTINCT FROM i.review_revision
             OR (i.page_records->'invoice_revisions'->>i.id::text) IS DISTINCT FROM i.review_revision::text THEN 'manual review: the invoice was corrected after the email'
           WHEN jsonb_typeof(portal_run_item(i.page_records, v.convention, i.id)->'hold') IS DISTINCT FROM 'null' THEN 'manual review: the amount is held'
           WHEN k.still_found IS NOT TRUE THEN 'manual review: a finding in the email has changed or is no longer found'
           WHEN k.manual OR k.one_currency IS NOT TRUE OR e.requested_amount IS NULL THEN 'manual review: the email asks for no exact amount'
           WHEN k.free_time > 0 AND k.overlap > 0 AND a.amount IS NULL THEN 'manual review: the days are not recorded'
           ELSE 'exact'
         END AS compared,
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
  LEFT JOIN "DisputeDraftVersion" v ON v.id = e.draft_version_id
  LEFT JOIN sent_kind k ON k.invoice_id = i.id
  LEFT JOIN sent_amount a ON a.invoice_id = i.id
)
SELECT c.display_name AS customer, j.invoice_number AS invoice, j.id AS invoice_id, j.currency, j.policy AS checks, j.email,
       array_to_string(j.why, ', ') AS why,
       j.free_time_amount, j.overlap_amount, j.checks_amount, j.email_amount,
       CASE WHEN j.policy IS DISTINCT FROM 'money-v2' THEN GREATEST(j.printed_total - COALESCE(j.email_amount, j.checks_amount), 0) END AS missing_at_most,
       -- Without both a free-time and an overlap finding in the email, money-v2 counts it as money-v1 did.
       CASE WHEN j.compared = 'exact' THEN CASE WHEN j.sent_both THEN j.sent_amount - j.email_amount ELSE 0.00 END END AS missing_exact,
       j.compared
FROM judged j
JOIN "Customer" c ON c.id = j.customer_id
WHERE cardinality(j.why) > 0
   OR (j.sent_both AND j.email <> 'open')
ORDER BY 1, array_position(ARRAY['submitted', 'sending', 'outcome unknown', 'submitted by hand', 'open', 'none'], j.email), 2;

WITH approved AS (
  SELECT i.id, i.customer_id, i.currency, current_approval(i.customer_id, i.id)->>'party_id' AS party,
         (SELECT e.value FROM "ElementValue" e WHERE e.invoice_id = i.id AND e.element_key = 'invoice_date' AND e.state = 'present') AS invoice_date,
         EXISTS (SELECT 1 FROM "ElementValue" e WHERE e.invoice_id = i.id AND e.element_key = 'applicable_rule' AND e.state = 'present') AS cites
  FROM "Invoice" i
  WHERE invoice_is_approved(i.customer_id, i.id) IS TRUE AND invoice_replaced(i.id) IS FALSE AND invoice_set_aside_id(i.id) IS NULL
),
left_out AS (
  SELECT DISTINCT o.id
  FROM approved o
  JOIN approved i ON i.customer_id = o.customer_id AND i.party = o.party AND i.currency = o.currency AND i.invoice_date > o.invoice_date
  JOIN "ChargeLine" m ON m.invoice_id = o.id AND m.retired = false AND m.amount <> 0
  JOIN "ChargeLine" l ON l.invoice_id = i.id AND l.retired = false AND l.amount <> 0 AND l.container = m.container AND l.charge = m.charge
                     AND l.charged_from <= m.charged_to AND l.charged_to >= m.charged_from
  WHERE NOT o.cites
)
SELECT c.display_name AS customer, count(*) AS approved_invoices,
       count(*) FILTER (WHERE x.id IS NOT NULL) AS earlier_left_out,
       count(*) FILTER (WHERE NOT a.cites) AS checks_skipped
FROM approved a
JOIN "Customer" c ON c.id = a.customer_id
LEFT JOIN left_out x ON x.id = a.id
GROUP BY c.id, c.display_name
ORDER BY 1;

WITH approved AS (
  SELECT i.id, i.customer_id, i.invoice_number, i.currency, current_approval(i.customer_id, i.id)->>'party_id' AS party,
         (SELECT e.value FROM "ElementValue" e WHERE e.invoice_id = i.id AND e.element_key = 'invoice_date' AND e.state = 'present') AS invoice_date,
         EXISTS (SELECT 1 FROM "ElementValue" e WHERE e.invoice_id = i.id AND e.element_key = 'applicable_rule' AND e.state = 'present') AS cites
  FROM "Invoice" i
  WHERE invoice_is_approved(i.customer_id, i.id) IS TRUE AND invoice_replaced(i.id) IS FALSE AND invoice_set_aside_id(i.id) IS NULL
),
emails AS (
  SELECT DISTINCT ON (e.invoice_id) e.*
  FROM (
    SELECT p.invoice_id, p.requested_amount, p.prepared_at AS at,
           CASE WHEN a.id IS NULL THEN 'open'
                WHEN a.state = 'submitted' OR dispute_submission_written(p.customer_id, a.submission_id) THEN 'submitted'
                WHEN dispute_attempt_effective_state(a.state, a.started_at, now()) = 'sending' THEN 'sending'
                ELSE 'outcome unknown' END AS email
    FROM "DisputePackage" p
    LEFT JOIN LATERAL (
      SELECT * FROM "DisputeSendAttempt" x WHERE x.package_id = p.id AND x.state <> 'failed'
      ORDER BY x.state = 'submitted' DESC, x.started_at DESC LIMIT 1
    ) a ON true
    WHERE a.id IS NOT NULL OR dispute_package_open(p.id)
    UNION ALL
    SELECT s.invoice_id, NULL, fs.sent_at, 'submitted by hand'
    FROM "FindingSubmission" fs
    JOIN "FindingStatus" s ON s.id = fs.finding_status_id
    WHERE NOT EXISTS (SELECT 1 FROM "DisputeSendAttempt" x WHERE x.submission_id = fs.submission_id)
  ) e
  ORDER BY e.invoice_id, array_position(ARRAY['submitted', 'sending', 'outcome unknown', 'submitted by hand', 'open'], e.email), e.at DESC
),
cases AS (
  SELECT i.id, i.customer_id, i.invoice_number, 'earlier_left_out' AS citation_case, o.invoice_number AS without_rule
  FROM approved o
  JOIN approved i ON i.customer_id = o.customer_id AND i.party = o.party AND i.currency = o.currency AND i.invoice_date > o.invoice_date
  WHERE NOT o.cites AND EXISTS (
    SELECT 1 FROM "ChargeLine" m
    JOIN "ChargeLine" l ON l.container = m.container AND l.charge = m.charge AND l.charged_from <= m.charged_to AND l.charged_to >= m.charged_from
    WHERE m.invoice_id = o.id AND m.retired = false AND m.amount <> 0 AND l.invoice_id = i.id AND l.retired = false AND l.amount <> 0
  )
  UNION ALL
  SELECT a.id, a.customer_id, a.invoice_number, 'checks_skipped', a.invoice_number FROM approved a WHERE NOT a.cites
)
SELECT c.display_name AS customer, x.invoice_number AS invoice, x.id AS invoice_id, x.citation_case, x.without_rule, e.email, e.requested_amount AS email_amount
FROM cases x
JOIN "Customer" c ON c.id = x.customer_id
JOIN emails e ON e.invoice_id = x.id
ORDER BY 1, 2, 4, 5;

COMMIT;
