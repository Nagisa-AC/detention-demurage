-- Open dispute packages recorded as "No deadline found" although the invoice prints a time frame for disputes.
-- Read only. Run it before the late request migration (20270107120000_late_dispute_requests) is applied. It uses nothing
-- the migration adds, so it also works after it.
--
-- Read each printed time frame. If it gives a last day, or the window has passed, the package was recorded wrongly: do
-- not send it. Ask the customer to decline it or withdraw the approval, then prepare it again with the real deadline.
-- The migration changes no stored package, and from then on "No deadline found" needs a tick for such an invoice.
--
--   state        awaiting_approval, approved or on_hold: the package can still be sent.
--   printed      the invoice's own words, or every version of them when its pages disagree.
--   staff_note   what staff wrote when they chose "No deadline found".

BEGIN READ ONLY;

SELECT cu.display_name AS customer,
       i.invoice_number,
       i.invoice_date,
       i.billing_party AS carrier,
       p.reference,
       s.state->>'state' AS state,
       COALESCE(d.deadline->>'text', d.deadline->>'values') AS printed,
       p.deadline_note AS staff_note,
       p.prepared_by_name AS prepared_by,
       p.prepared_at
FROM "DisputePackage" p
JOIN "Customer" cu ON cu.id = p.customer_id
JOIN "Invoice" i ON i.id = p.invoice_id AND i.customer_id = p.customer_id
CROSS JOIN LATERAL (SELECT dispute_package_state(p.id, now()) AS state) s
CROSS JOIN LATERAL (SELECT dispute_deadline(p.customer_id, p.invoice_id) AS deadline) d
WHERE p.deadline_kind = 'no_deadline_found'
  AND s.state->>'state' IN ('awaiting_approval', 'approved', 'on_hold')
  AND d.deadline->>'state' <> 'unknown'
ORDER BY p.prepared_at, p.id;

COMMIT;
