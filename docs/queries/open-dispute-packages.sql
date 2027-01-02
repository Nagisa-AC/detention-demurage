-- Every dispute package that can still reach a carrier today: open (waiting for approval, approved or on hold) or with a
-- send that is running or whose outcome is uncertain. Each row shows the deadline staff recorded beside what the invoice
-- prints about disputes and the invoice date, as they are now.
-- Read only. Run it before the late request migration (20270107120000_late_dispute_requests) is applied. It uses nothing
-- the migration adds, so it also works after it.
--
-- Why: from the migration on, a package keeps the printed time frame and invoice date it was prepared with, and ends
-- when either changes. A package prepared before the migration has nothing saved, so it is never ended for that reason.
-- Compare each row by hand. If the recorded deadline does not fit the printed time frame and invoice date, do not send
-- it: ask the customer to decline it or withdraw the approval, then prepare it again.
-- docs/queries/late-requests-no-deadline.sql lists the "No deadline found" rows among these that print a time frame.
--
--   state             awaiting_approval, approved or on_hold: the package can still be sent.
--                     sending: a send is running. outcome_unknown: a send's outcome is uncertain, and it may be resent.
--   kind              initial, or resend (the one resend of an uncertain send).
--   recorded_deadline the deadline type staff chose: printed_open, no_deadline_found, and so on.
--   last_day, time_zone, cutoff, staff_note   the rest of the recorded deadline. cutoff is the moment sending stops.
--   printed_state     printed (reviewed words on file), conflicting (the pages disagree) or unknown (nothing reviewed).
--   printed           the invoice's own words, or every version of them when its pages disagree.

BEGIN READ ONLY;

SELECT cu.display_name AS customer,
       i.invoice_number,
       i.billing_party AS carrier,
       p.reference,
       p.kind,
       s.state->>'state' AS state,
       p.deadline_kind AS recorded_deadline,
       p.deadline_last_day AS last_day,
       p.deadline_time_zone AS time_zone,
       p.deadline_cutoff_at AS cutoff,
       p.deadline_note AS staff_note,
       d.deadline->>'state' AS printed_state,
       COALESCE(d.deadline->>'text', d.deadline->>'values') AS printed,
       i.invoice_date,
       p.prepared_by_name AS prepared_by,
       p.prepared_at
FROM "DisputePackage" p
JOIN "Customer" cu ON cu.id = p.customer_id
JOIN "Invoice" i ON i.id = p.invoice_id AND i.customer_id = p.customer_id
CROSS JOIN LATERAL (SELECT dispute_package_state(p.id, now()) AS state) s
CROSS JOIN LATERAL (SELECT dispute_deadline(p.customer_id, p.invoice_id) AS deadline) d
WHERE s.state->>'state' IN ('awaiting_approval', 'approved', 'on_hold', 'sending', 'outcome_unknown')
ORDER BY cu.display_name, i.invoice_number, p.prepared_at, p.id;

COMMIT;
