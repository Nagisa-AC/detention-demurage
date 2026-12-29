-- Read only. Run before the merge, then again after publishing fresh checks.
-- Query 1: check all customers' invoices, including ones with no printed R3 finding.
--   older printed rule     Recheck and publish. No such rows should remain afterwards.
--   rates name a currency  Inspect the printed rates. This is a candidate for review even
--                          without a finding. It stays listed while the text conflicts, including
--                          when the rule has already sent it to review. A recheck cannot fix the text.
-- If both apply the older rule takes precedence. A null version and amount mean no printed R3.
-- Query 2: packages and sends that the new email wording touches. Empty means nothing is waiting.
--   Every open package was written with dispute-email-v3, so it ends once its customer has a v4 draft.
--   A send in progress or uncertain has to be settled before the merge: a v3 email can't be sent again after it.
--   state          dispute_package_state, or the send's own state.
--   waiting        the package waits for checks.

BEGIN READ ONLY;

WITH currency_rules(pattern, allowed) AS (
  -- Mirrored from rateCurrency.ts and pinned in freeTime.test.ts. NULL means use the captured ISO code.
  VALUES
    ('(?<![A-Z])(AED|AFN|AMD|AOA|ARS|AUD|AWG|AZN|BAM|BBD|BDT|BGN|BHD|BIF|BMD|BND|BOB|BRL|BSD|BTN|BWP|BYN|BZD|CAD|CDF|CHF|CLP|CNY|COP|CRC|CVE|CZK|DJF|DKK|DOP|DZD|EGP|ERN|ETB|EUR|FJD|FKP|GBP|GHS|GIP|GMD|GNF|GTQ|GYD|HKD|HNL|HTG|HUF|IDR|ILS|INR|IQD|IRR|ISK|JMD|JOD|JPY|KES|KGS|KHR|KMF|KPW|KRW|KWD|KYD|KZT|LAK|LBP|LKR|LRD|LSL|LYD|MDL|MGA|MKD|MMK|MNT|MOP|MRU|MUR|MVR|MWK|MXN|MYR|MZN|NAD|NGN|NIO|NOK|NPR|NZD|OMR|PAB|PGK|PHP|PKR|PLN|PYG|QAR|RMB|RON|RSD|RUB|RWF|SAR|SBD|SCR|SDG|SEK|SGD|SHP|SLE|SOS|SRD|SSP|STN|SVC|SYP|SZL|THB|TJS|TMT|TND|TTD|TWD|TZS|UAH|UGX|USD|UYU|UZS|VES|VND|VUV|WST|XAF|XCD|XOF|XPF|YER|ZAR|ZMW|ZWL)(?![A-Z])', NULL),
    ('(?:[(] *|(?:CURRENCY|CCY|RATES? IN|PER DAY IN|PRICED IN|BILLED IN) *[:=]? *)(ALL|TOP|TRY|CUP|PEN|MAD|GEL)(?= *[):,;./0-9]| *$)', NULL),
    ('[0-9] *(ALL|TOP|TRY|CUP|PEN|MAD|GEL)(?= *(?:PER |\/|A )DAY|$|[),;])', NULL),
    ('(?<![A-Z])(ALL|TOP|TRY|CUP|PEN|MAD|GEL) *(?=: *[0-9]|[0-9]+(?:[.,][0-9]+)+|[0-9]+ *(?:(?:PER|\/|A ) *DAY|$))', NULL),
    ('(?<![A-Z])(?:US|U[.]S[.]|USA|UNITED STATES) *(?:[$]|DOLLARS?(?![A-Z]))', 'USD'),
    ('(?<![A-Z])(?:C[$]|CA *[$]|CANADIAN DOLLARS?(?![A-Z]))', 'CAD'),
    ('(?<![A-Z])(?:HK *[$]|HONG KONG DOLLARS?(?![A-Z]))', 'HKD'),
    ('(?<![A-Z])(?:A[$]|AU *[$]|AUSTRALIAN DOLLARS?(?![A-Z]))', 'AUD'),
    ('(?<![A-Z])(?:NZ *[$]|NEW ZEALAND DOLLARS?(?![A-Z]))', 'NZD'),
    ('(?<![A-Z])(?:SG?[$]|SINGAPORE DOLLARS?(?![A-Z]))', 'SGD'),
    ('(?<![A-Z])(?:NT *[$]|TAIWAN DOLLARS?(?![A-Z]))', 'TWD'),
    ('(?<![A-Z])(?:MX *[$]|MEXICAN PESOS?(?![A-Z]))', 'MXN'),
    ('(?<![A-Z])R[$]', 'BRL'),
    ('(?<![A-Z])PESOS?(?![A-Z])', 'MXN PHP ARS CLP COP CUP DOP UYU'),
    ('(?<![A-Z])DOLLARS?(?![A-Z])|(?<![A-Z])[$]', 'USD CAD AUD NZD HKD SGD TWD MXN'),
    ('€|(?<![A-Z])EUROS?(?![A-Z])', 'EUR'),
    ('£|(?<![A-Z])(?:POUNDS?|STERLING)(?![A-Z])', 'GBP'),
    ('[¥￥]', 'JPY CNY RMB'),
    ('(?<![A-Z])YEN(?![A-Z])', 'JPY'),
    ('(?<![A-Z])(?:YUAN|RENMINBI)(?![A-Z])', 'CNY RMB'),
    ('₹|(?<![A-Z])RUPEES?(?![A-Z])', 'INR'),
    ('₩|(?<![A-Z])WON(?![A-Z])', 'KRW'),
    ('₱', 'PHP'),
    ('(?<![A-Z])SWISS FRANCS?(?![A-Z])', 'CHF')
), latest_run AS (
  SELECT DISTINCT ON (r.customer_id) r.customer_id, r.id
  FROM "ProcessingRun" r
  WHERE r.kind = 'rules' AND r.finished_at IS NOT NULL
  ORDER BY r.customer_id, r.finished_at DESC, r.id DESC
), printed AS (
  SELECT f.customer_id, f.invoice_id, min(f.rule_version) AS version, max(f.disputable_amount) AS amount
  FROM "Finding" f
  JOIN latest_run r ON r.id = f.processing_run_id AND r.customer_id = f.customer_id
  WHERE f.rule = 'R3' AND f.free_time_basis = 'printed'
  GROUP BY f.customer_id, f.invoice_id
)
SELECT i.customer_id, c.display_name AS customer, i.id AS invoice_id, i.invoice_number, i.currency,
       CASE WHEN p.version < 4 THEN 'older printed rule' ELSE 'rates name a currency' END AS why,
       p.version AS rule_version, p.amount AS finding_amount, e.text AS printed_rates
FROM "Invoice" i
JOIN "Customer" c ON c.id = i.customer_id AND c.kind = 'customer'
LEFT JOIN printed p ON p.invoice_id = i.id AND p.customer_id = i.customer_id
LEFT JOIN "ElementValue" e ON e.invoice_id = i.id AND e.customer_id = i.customer_id
                           AND e.element_key = 'rates' AND e.state = 'present'
WHERE p.version < 4 OR (e.text IS NOT NULL AND EXISTS (
  SELECT 1
  FROM currency_rules r
  CROSS JOIN LATERAL regexp_matches(
    regexp_replace(upper(e.text COLLATE "C"), '\s+', ' ', 'g'), r.pattern, 'g'
  ) AS hit(parts)
  WHERE CASE WHEN r.allowed IS NULL THEN hit.parts[1] <> i.currency
             ELSE i.currency <> ALL(string_to_array(r.allowed, ' ')) END
))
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
