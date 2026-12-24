-- A validated or approved finding whose printed free time turned out to conflict in two or more ways can't go in a
-- dispute email, and it would hold back the invoice's other findings. Staff set it back to Identified with a reason.
--
-- Only a finding that was never sent, that the latest fresh checks still find, and that those checks find with two
-- or more conflicts. Everything staff and the customer approved stays as history: the FindingAuthorization rows, the
-- draft versions and the packages. The existing triggers lapse an open package that holds the finding, and refuse
-- while a send of it is running or uncertain.
--
-- Adds functions only. Nothing calls them until the app that comes with this migration is deployed.

-- How many of the three printed conflicts a stored finding records. The rule writes each one into `expected`
-- (unresolvedNote in packages/dd-core/src/rules/printedFreeTime.ts). A wording it doesn't know counts as none.
CREATE FUNCTION printed_finding_conflicts(p_finding uuid) RETURNS integer
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE((
    SELECT (f.expected ~ '; the [0-9-]{10}( to [0-9-]{10})? charge before the printed start is unresolved')::integer
         + (f.expected ~ '; the [0-9-]{10} charge may be day 0')::integer
         + (f.expected ~ '; the printed start [0-9-]{10}, before availability on [0-9-]{10}, is unresolved')::integer
    FROM "Finding" f
    WHERE f.id = p_finding AND f.rule = 'R3' AND f.free_time_basis = 'printed'
  ), 0)
$$;

CREATE FUNCTION set_finding_back_to_identified(
  p_customer uuid,
  p_status uuid,
  p_run uuid,
  p_reviewer_sub text,
  p_reviewer_name text,
  p_reason text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  s "FindingStatus"%ROWTYPE;
  v_invoice uuid;
  v_run uuid;
  v_conflicts integer;
BEGIN
  PERFORM review_reviewer(p_reviewer_sub, p_reviewer_name);
  IF p_reason IS NULL OR char_length(btrim(p_reason)) NOT BETWEEN 1 AND 2000 THEN
    RAISE EXCEPTION 'Setting a finding back needs a reason.';
  END IF;
  -- Lock order is customer, invoice, finding status.
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  SELECT invoice_id INTO v_invoice FROM "FindingStatus" WHERE id = p_status AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That finding status was not found.';
  END IF;
  -- The run the page showed must still be the latest fresh one, and it must still find this.
  IF p_run IS NULL THEN
    RAISE EXCEPTION 'Run the checks again first';
  END IF;
  v_run := assert_fresh_rules_run(p_customer, p_run, 'Run the checks again first', p_status);
  PERFORM 1 FROM "Invoice" WHERE id = v_invoice AND customer_id = p_customer FOR UPDATE;
  SELECT * INTO s FROM "FindingStatus" WHERE id = p_status AND customer_id = p_customer FOR UPDATE;
  IF (s.status IN ('validated', 'approved')) IS NOT TRUE THEN
    RAISE EXCEPTION 'A finding cannot go from % back to identified.', s.status;
  END IF;
  IF s.submission_id IS NOT NULL OR s.sent_authorization_id IS NOT NULL
     OR EXISTS (SELECT 1 FROM "FindingSubmission" fs WHERE fs.finding_status_id = p_status) THEN
    RAISE EXCEPTION 'This finding was sent to the carrier, so it can''t be set back.';
  END IF;
  -- Every reading of the latest checks (Day 0 and Day 1) has to hold the conflicts.
  SELECT min(printed_finding_conflicts(f.id)) INTO v_conflicts
  FROM "Finding" f
  WHERE f.customer_id = p_customer AND f.processing_run_id = v_run AND f.finding_status_id = p_status;
  IF (v_conflicts >= 2) IS NOT TRUE THEN
    RAISE EXCEPTION 'Only a finding whose printed free time conflicts in more than one way can be set back.';
  END IF;
  UPDATE "FindingStatus"
  SET status = 'identified',
      approved_convention = NULL, approved_by = NULL, approval_source = NULL, instruction_note = NULL,
      authorized_run_id = NULL, authorized_finding_id = NULL, authorized_convention = NULL, authorized_amount = NULL,
      authorized_currency = NULL, authorized_claim = NULL, authorized_by = NULL, authorized_at = NULL,
      mismatch_note = NULL
  WHERE id = p_status AND customer_id = p_customer;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_reviewer_name), 'finding_status', jsonb_build_object(
    'finding_status_id', p_status, 'invoice_id', v_invoice, 'from', s.status, 'to', 'identified',
    'reason', btrim(p_reason), 'run_id', v_run, 'by_sub', btrim(p_reviewer_sub)
  ));
END;
$$;

REVOKE ALL ON FUNCTION printed_finding_conflicts(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION set_finding_back_to_identified(uuid, uuid, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION set_finding_back_to_identified(uuid, uuid, uuid, text, text, text) TO dd_app;
