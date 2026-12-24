-- Which invoices need fresh checks after the printed free-time rule moved from version 3 to 4, and what is in flight.
-- Read only. Run it before the merge, and again once every customer has fresh, published checks.
--
-- Query 1: one row per invoice whose latest checks are older than the change.
--   older printed rule    a free-time finding on printed free time from before version 4. Its email is refused, and it
--                         can't be validated or approved, until the checks run again and are published.
--   rates name a currency the invoice has no such finding, or one, and its printed rates name another currency than the
--                         invoice's own. Fresh checks send it to review. A person compares the rates with the page.
-- The second reason reads the letters and signs next to the rates, so it can list an invoice that is fine.
-- After fresh checks the first reason is gone. The second goes when no printed free-time finding is left on it.
--
-- Query 2: packages and sends that the new email wording touches. Empty means nothing is waiting.
--   Every open package was written with dispute-email-v3, so it ends once its customer has a v4 draft.
--   A send in progress or uncertain has to be settled before the merge: a v3 email can't be sent again after it.
--   state          dispute_package_state, or the send's own state.
--   waiting        the package waits for checks.

BEGIN READ ONLY;

WITH latest_run AS (
  SELECT DISTINCT ON (r.customer_id) r.customer_id, r.id
  FROM "ProcessingRun" r
  WHERE r.kind = 'rules' AND r.finished_at IS NOT NULL
  ORDER BY r.customer_id, r.finished_at DESC, r.id DESC
), printed AS (
  SELECT f.customer_id, f.invoice_id, min(f.rule_version) AS version, max(f.disputable_amount) AS amount
  FROM "Finding" f
  JOIN latest_run r ON r.id = f.processing_run_id
  WHERE f.rule = 'R3' AND f.free_time_basis = 'printed'
  GROUP BY f.customer_id, f.invoice_id
)
SELECT p.customer_id, c.display_name AS customer, i.id AS invoice_id, i.invoice_number, i.currency,
       CASE WHEN p.version < 4 THEN 'older printed rule' ELSE 'rates name a currency' END AS why,
       p.version AS rule_version, p.amount AS finding_amount, e.text AS printed_rates
FROM printed p
JOIN "Customer" c ON c.id = p.customer_id
JOIN "Invoice" i ON i.id = p.invoice_id
LEFT JOIN "ElementValue" e ON e.invoice_id = i.id AND e.element_key = 'rates' AND e.state = 'present'
CROSS JOIN LATERAL (
  SELECT EXISTS (
    SELECT 1 FROM regexp_matches(COALESCE(e.text, ''), '\m(USD|EUR|GBP|CAD|AUD|NZD|HKD|SGD|CNY|RMB|JPY|KRW|INR|MXN|BRL|CHF|SEK|NOK|DKK|AED|ZAR|TWD|THB|VND)\M|(€|£|¥)', 'gi') AS m
    WHERE upper(COALESCE(m[1], m[2])) <> i.currency
  ) AS named
) other
WHERE p.version < 4 OR other.named
ORDER BY c.display_name, i.invoice_number;

SELECT p.customer_id, i.invoice_number, p.reference, p.template_version,
       dispute_package_state(p.id, now())->>'state' AS state,
       dispute_package_state(p.id, now())->>'waiting_for_checks' AS waiting,
       a.state AS send_state, a.started_at AS send_started
FROM "DisputePackage" p
JOIN "Invoice" i ON i.id = p.invoice_id
LEFT JOIN LATERAL (
  SELECT s.state, s.started_at FROM "DisputeSendAttempt" s WHERE s.package_id = p.id ORDER BY s.started_at DESC, s.id DESC LIMIT 1
) a ON true
WHERE dispute_package_state(p.id, now())->>'state' IN ('awaiting_approval', 'approved', 'on_hold', 'sending', 'outcome_unknown')
ORDER BY p.customer_id, i.invoice_number, p.reference;

ROLLBACK;
