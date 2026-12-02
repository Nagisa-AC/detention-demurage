-- H2c-3a. Send and reply rules in the database, finding approval in one function,
-- carrier changes after approval, and database checks on publish and report export.
-- Approval stays paused: approve_invoice is not touched and still raises first.
-- Rollout, by hand:
-- 1. Close the staff app.
-- 2. Apply this migration.
-- 3. Merge, so the web app deploys. Wait for the deploy.
-- 4. Reopen the staff app.
-- The worker bundle does not change. The worker's report insert passes the new
-- ReportExport check, because the worker already asserts the same fresh run first.
-- In the window, an old web build that records a reply calls the dropped 2-argument
-- acceptance_cap and gets an error. The staff app is closed, so nobody sees it.

-- ---------------------------------------------------------------------------
-- The reply names the send it answers
-- ---------------------------------------------------------------------------

CREATE UNIQUE INDEX "FindingSubmission_id_customer_status_key"
  ON "FindingSubmission"(id, customer_id, finding_status_id);

-- The send the recorded reply answers. Owner-only: written by record_finding_reply.
ALTER TABLE "FindingStatus" ADD COLUMN reply_submission_id uuid;
ALTER TABLE "FindingStatus" ADD CONSTRAINT "FindingStatus_reply_submission_fkey"
  FOREIGN KEY (reply_submission_id, customer_id, id)
  REFERENCES "FindingSubmission"(id, customer_id, finding_status_id) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- Money statuses change only inside the database functions.
-- dd_app keeps the steps that move no money: validate, drop, and realized from a ledger entry.
-- ---------------------------------------------------------------------------

CREATE FUNCTION finding_status_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_owner text;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;
  SELECT r.rolname INTO v_owner
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_roles r ON r.oid = p.proowner
  WHERE n.nspname = 'public' AND p.proname = 'record_finding_send';
  IF current_user IS NOT DISTINCT FROM v_owner THEN
    RETURN NEW;
  END IF;
  IF (OLD.status = 'identified' AND NEW.status = 'validated')
     OR (OLD.status IN ('identified', 'validated', 'accepted', 'rejected') AND NEW.status = 'dropped') THEN
    RETURN NEW;
  END IF;
  -- An approved finding is dropped only when the latest checks no longer find it (the H2c-2 rule).
  IF OLD.status = 'approved' AND NEW.status = 'dropped' THEN
    IF authorization_state(OLD.customer_id, OLD.id, OLD.approved_convention) IS NOT DISTINCT FROM 'not_found' THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'An approved finding can be dropped only when the latest checks no longer find it.';
  END IF;
  -- Realized only once a qualifying ledger entry is recorded against this finding status.
  IF OLD.status = 'accepted' AND NEW.status = 'realized' THEN
    IF EXISTS (
      SELECT 1 FROM "LedgerEntry" l
      WHERE l.finding_status_id = OLD.id
        AND l.customer_id = OLD.customer_id
        AND l.kind IN ('refund_confirmed', 'credit_issued', 'prepayment_reduction_confirmed')
    ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'A finding is realized only after a refund, credit, or prepayment reduction is recorded.';
  END IF;
  RAISE EXCEPTION 'A finding cannot go from % to % this way.', OLD.status, NEW.status;
END;
$$;

CREATE TRIGGER finding_status_guard
  BEFORE UPDATE OF status ON "FindingStatus"
  FOR EACH ROW EXECUTE FUNCTION finding_status_guard();

REVOKE UPDATE (
  approved_convention, approved_by, approval_source, instruction_note, reply_ref, agreed_amount, agreed_currency
) ON TABLE "FindingStatus" FROM dd_app;

-- ---------------------------------------------------------------------------
-- Approve a finding: validated to approved and its first authorization, in one function.
-- ---------------------------------------------------------------------------

CREATE FUNCTION approve_finding(
  p_customer uuid,
  p_status uuid,
  p_run uuid,
  p_reviewer_sub text,
  p_reviewer_name text,
  p_convention text,
  p_source text,
  p_reference text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_invoice uuid;
  v_status text;
BEGIN
  PERFORM review_reviewer(p_reviewer_sub, p_reviewer_name);
  IF p_convention IS NULL OR p_convention NOT IN ('day0', 'day1') THEN
    RAISE EXCEPTION 'Approval names day 0 or day 1.';
  END IF;
  IF p_source IS NULL OR p_source NOT IN ('customer', 'staff') THEN
    RAISE EXCEPTION 'Say whether the customer or staff gave the instruction.';
  END IF;
  IF p_reference IS NULL OR char_length(btrim(p_reference)) NOT BETWEEN 1 AND 2000 THEN
    RAISE EXCEPTION 'An approval needs a reference for where the instruction came from.';
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  SELECT invoice_id INTO v_invoice FROM "FindingStatus" WHERE id = p_status AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That finding status was not found.';
  END IF;
  PERFORM 1 FROM "Invoice" WHERE id = v_invoice AND customer_id = p_customer FOR UPDATE;
  SELECT status INTO v_status FROM "FindingStatus" WHERE id = p_status AND customer_id = p_customer FOR UPDATE;
  IF v_status IS DISTINCT FROM 'validated' THEN
    RAISE EXCEPTION 'A finding cannot go from % to approved.', v_status;
  END IF;
  -- The run the page showed must still be the latest fresh one, before anything changes.
  PERFORM assert_fresh_rules_run(p_customer, p_run, 'Run the checks again first', p_status);
  UPDATE "FindingStatus"
  SET status = 'approved',
      approved_convention = p_convention,
      approved_by = btrim(p_reviewer_name),
      approval_source = p_source,
      instruction_note = btrim(p_reference)
  WHERE id = p_status AND customer_id = p_customer;
  -- The first authorization, from the run the page showed. If it fails, the status stays validated.
  PERFORM set_finding_authorization(p_customer, p_status, p_run, p_reviewer_sub, p_reviewer_name, p_source, p_reference);
END;
$$;

-- ---------------------------------------------------------------------------
-- Send. The send rules are checked here, against what the latest fresh rules run stored
-- and the database's New York date. The caller supplies no date.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION record_finding_send(
  p_customer uuid,
  p_status uuid,
  p_submission uuid,
  p_reviewer_sub text,
  p_reviewer_name text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_invoice uuid;
  v_status text;
  v_convention text;
  v_sent uuid;
  v_current uuid;
  v_run uuid;
  v_records jsonb;
  v_rows jsonb;
  v_today date;
  v_finding record;
  v_found boolean := false;
  v_party text;
  v_config jsonb;
BEGIN
  PERFORM review_reviewer(p_reviewer_sub, p_reviewer_name);
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  SELECT invoice_id INTO v_invoice FROM "FindingStatus" WHERE id = p_status AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That finding status was not found.';
  END IF;
  PERFORM 1 FROM "Invoice" WHERE id = v_invoice AND customer_id = p_customer FOR UPDATE;
  SELECT status, approved_convention, sent_authorization_id INTO v_status, v_convention, v_sent
  FROM "FindingStatus"
  WHERE id = p_status AND customer_id = p_customer
  FOR UPDATE;
  IF v_status NOT IN ('approved', 'rejected', 'disputed') THEN
    RAISE EXCEPTION 'A finding cannot go from % to disputed.', v_status;
  END IF;
  -- current means the latest finished run is fresh, money-v1, and finds the authorized claim.
  IF authorization_state(p_customer, p_status, v_convention) IS DISTINCT FROM 'current' THEN
    RAISE EXCEPTION 'This finding no longer matches the authorized claim.';
  END IF;
  v_current := current_authorization_id(p_status);
  IF v_current IS NULL THEN
    RAISE EXCEPTION 'This finding no longer matches the authorized claim.';
  END IF;
  -- Send again from disputed only when the finding was authorized again after it was sent.
  IF v_status = 'disputed' AND v_sent IS NOT DISTINCT FROM v_current THEN
    RAISE EXCEPTION 'This finding was already sent with this authorization.';
  END IF;
  IF invoice_is_approved(p_customer, v_invoice) IS NOT TRUE THEN
    RAISE EXCEPTION 'That invoice is not approved.';
  END IF;

  SELECT id, page_records INTO v_run, v_records
  FROM "ProcessingRun"
  WHERE customer_id = p_customer AND kind = 'rules' AND finished_at IS NOT NULL
  ORDER BY finished_at DESC, id DESC
  LIMIT 1;

  -- What the run stored for this finding under the approved convention: defense only, the time limit,
  -- and the terminal file-by date. The other convention's rows do not block the send.
  v_today := (now() AT TIME ZONE 'America/New_York')::date;
  FOR v_finding IN
    SELECT time_limit, file_by, defense_only, party_kind
    FROM "Finding"
    WHERE customer_id = p_customer AND processing_run_id = v_run AND finding_status_id = p_status
      AND convention = v_convention
    ORDER BY id
  LOOP
    v_found := true;
    IF v_finding.defense_only IS NOT FALSE THEN
      RAISE EXCEPTION 'Defense only — for review.';
    END IF;
    IF v_finding.time_limit IS DISTINCT FROM 'open' THEN
      RAISE EXCEPTION '%', CASE v_finding.time_limit
        WHEN 'expired' THEN 'That finding is outside the time limit.'
        WHEN 'straddles' THEN 'Charge dates fall on both sides of a boundary.'
        WHEN 'unknown' THEN 'The time limit could not be checked.'
        WHEN 'contract' THEN 'Contract review — FMC eligibility not assessed.'
        ELSE 'Not checked.'
      END;
    END IF;
    IF v_finding.party_kind IS NULL OR v_finding.party_kind = 'terminal' THEN
      IF v_finding.file_by IS NULL THEN
        RAISE EXCEPTION 'Estimated file-by is missing.';
      END IF;
      IF v_today > v_finding.file_by THEN
        RAISE EXCEPTION 'Estimated deadline passed.';
      END IF;
    END IF;
  END LOOP;
  IF NOT v_found THEN
    RAISE EXCEPTION 'That finding is not in the latest checks.';
  END IF;

  -- A replaced invoice: as the run stored it, and as the live reissue links say now.
  v_rows := COALESCE(v_records->'invoices'->'day0', '[]'::jsonb) || COALESCE(v_records->'invoices'->'day1', '[]'::jsonb);
  IF EXISTS (
       SELECT 1 FROM jsonb_array_elements(v_rows) AS r(row)
       WHERE r.row->>'invoice_id' = v_invoice::text AND COALESCE(r.row->>'superseded_by', '') <> ''
     )
     OR EXISTS (
       SELECT 1 FROM "InvoiceReissue" l
       WHERE l.customer_id = p_customer
         AND l.original_invoice_id = v_invoice
         AND l.supersedes_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM "InvoiceReissue" u WHERE u.supersedes_id = l.id)
     ) THEN
    RAISE EXCEPTION 'That invoice was replaced.';
  END IF;

  -- Do not pursue: as the run stored it, and the approved carrier under the current settings.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_rows) AS r(row)
    WHERE r.row->>'invoice_id' = v_invoice::text AND r.row->'do_not_pursue' = 'true'::jsonb
  ) THEN
    RAISE EXCEPTION 'That invoice is do not pursue.';
  END IF;
  v_party := current_approval(p_customer, v_invoice)->>'party_id';
  SELECT config INTO v_config
  FROM "CustomerConfigVersion"
  WHERE customer_id = p_customer
  ORDER BY version DESC
  LIMIT 1;
  IF v_party IS NOT NULL AND COALESCE(v_config->'billing_parties'->'do_not_pursue', '[]'::jsonb) ? v_party THEN
    RAISE EXCEPTION 'That invoice is do not pursue.';
  END IF;
  IF v_party IS NULL OR NOT (COALESCE(v_config->'billing_parties'->'pursue', '[]'::jsonb) ? v_party) THEN
    RAISE EXCEPTION 'That billing party is not in the current settings.';
  END IF;

  UPDATE "FindingStatus"
  SET status = 'disputed', submission_id = p_submission, sent_authorization_id = v_current
  WHERE id = p_status AND customer_id = p_customer;
  INSERT INTO "FindingSubmission" (
    customer_id, finding_status_id, submission_id, authorization_id, sent_by, sent_by_name
  ) VALUES (
    p_customer, p_status, p_submission, v_current, btrim(p_reviewer_sub), btrim(p_reviewer_name)
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- Acceptance cap against the send the reply answers.
-- ---------------------------------------------------------------------------

DROP FUNCTION acceptance_cap(uuid, uuid);

-- The most a reply to this send can agree to: that send's authorized amount, or the lower amount
-- when the finding was authorized again on the same basis. Refused when anything but the amount changed.
CREATE FUNCTION acceptance_cap(p_customer uuid, p_status uuid, p_finding_submission uuid) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_convention text;
  v_current "FindingAuthorization"%ROWTYPE;
  v_sent "FindingAuthorization"%ROWTYPE;
BEGIN
  SELECT approved_convention INTO v_convention
  FROM "FindingStatus"
  WHERE id = p_status AND customer_id = p_customer;
  IF authorization_state(p_customer, p_status, v_convention) IS DISTINCT FROM 'current' THEN
    RAISE EXCEPTION 'This finding no longer matches the authorized claim.';
  END IF;
  SELECT a.* INTO v_sent
  FROM "FindingSubmission" s
  JOIN "FindingAuthorization" a
    ON a.id = s.authorization_id AND a.customer_id = s.customer_id AND a.finding_status_id = s.finding_status_id
  WHERE s.id = p_finding_submission AND s.customer_id = p_customer AND s.finding_status_id = p_status;
  IF v_sent.id IS NULL THEN
    RAISE EXCEPTION 'That reply does not answer a send of this finding.';
  END IF;
  SELECT * INTO v_current FROM "FindingAuthorization" WHERE id = current_authorization_id(p_status);
  IF v_current.id IS NULL THEN
    RAISE EXCEPTION 'This finding changed after it was sent. Send it again before recording the reply.';
  END IF;
  IF v_current.id = v_sent.id THEN
    RETURN jsonb_build_object('amount', money_text(v_sent.authorized_amount), 'currency', v_sent.authorized_currency);
  END IF;
  IF claim_basis(v_current.authorized_claim) IS DISTINCT FROM claim_basis(v_sent.authorized_claim)
     OR v_current.authorized_currency IS DISTINCT FROM v_sent.authorized_currency THEN
    RAISE EXCEPTION 'This finding changed after it was sent. Send it again before recording the reply.';
  END IF;
  RETURN jsonb_build_object(
    'amount', money_text(LEAST(v_current.authorized_amount, v_sent.authorized_amount)),
    'currency', v_sent.authorized_currency
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- Record the carrier's reply to one send: accepted (with the agreed amount) or rejected.
-- ---------------------------------------------------------------------------

CREATE FUNCTION record_finding_reply(
  p_customer uuid,
  p_status uuid,
  p_finding_submission uuid,
  p_outcome text,
  p_reply_ref text,
  p_agreed_amount numeric,
  p_reviewer_sub text,
  p_reviewer_name text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_invoice uuid;
  v_status text;
  v_cap jsonb;
  v_submission uuid;
BEGIN
  PERFORM review_reviewer(p_reviewer_sub, p_reviewer_name);
  IF p_outcome IS NULL OR p_outcome NOT IN ('accepted', 'rejected') THEN
    RAISE EXCEPTION 'A reply is accepted or rejected.';
  END IF;
  IF p_reply_ref IS NULL OR char_length(btrim(p_reply_ref)) NOT BETWEEN 1 AND 2000 THEN
    RAISE EXCEPTION 'The biller''s reply needs a reference.';
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  SELECT invoice_id INTO v_invoice FROM "FindingStatus" WHERE id = p_status AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That finding status was not found.';
  END IF;
  PERFORM 1 FROM "Invoice" WHERE id = v_invoice AND customer_id = p_customer FOR UPDATE;
  SELECT status INTO v_status FROM "FindingStatus" WHERE id = p_status AND customer_id = p_customer FOR UPDATE;
  IF v_status IS DISTINCT FROM 'disputed' THEN
    RAISE EXCEPTION 'A finding cannot go from % to %.', v_status, p_outcome;
  END IF;
  -- Checks the claim is current, the send belongs to this customer and status, and the basis is unchanged.
  v_cap := acceptance_cap(p_customer, p_status, p_finding_submission);
  SELECT submission_id INTO v_submission FROM "FindingSubmission" WHERE id = p_finding_submission;
  IF p_outcome = 'accepted' THEN
    IF p_agreed_amount IS NULL OR p_agreed_amount < 0 OR p_agreed_amount <> round(p_agreed_amount, 2) THEN
      RAISE EXCEPTION 'Enter the agreed amount, for example 125.00.';
    END IF;
    IF (p_agreed_amount > (v_cap->>'amount')::numeric) IS NOT FALSE THEN
      RAISE EXCEPTION 'The agreed amount cannot exceed the disputable amount.';
    END IF;
    UPDATE "FindingStatus"
    SET status = 'accepted',
        reply_ref = btrim(p_reply_ref),
        agreed_amount = p_agreed_amount,
        agreed_currency = v_cap->>'currency',
        reply_submission_id = p_finding_submission
    WHERE id = p_status AND customer_id = p_customer;
  ELSE
    UPDATE "FindingStatus"
    SET status = 'rejected', reply_ref = btrim(p_reply_ref), reply_submission_id = p_finding_submission
    WHERE id = p_status AND customer_id = p_customer;
  END IF;
  -- The status history keeps the send this reply answers.
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (
    p_customer,
    btrim(p_reviewer_name),
    'finding_status',
    jsonb_build_object(
      'finding_status_id', p_status::text,
      'invoice_id', v_invoice::text,
      'from', 'disputed',
      'to', p_outcome,
      'submission_id', v_submission::text,
      'finding_submission_id', p_finding_submission::text
    )
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- A different carrier on an approved invoice. The choice is recorded and the review revision
-- moves, which clears the approval the way a correction does. The normal Approve records it.
-- ---------------------------------------------------------------------------

CREATE FUNCTION change_approved_carrier(
  p_customer uuid,
  p_invoice uuid,
  p_expected bigint,
  p_party_id text,
  p_reviewer_sub text,
  p_reviewer_name text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_revision bigint;
  v_version integer;
  v_config jsonb;
BEGIN
  PERFORM review_reviewer(p_reviewer_sub, p_reviewer_name);
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  SELECT review_revision INTO v_revision
  FROM "Invoice"
  WHERE id = p_invoice AND customer_id = p_customer
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That invoice was not found.';
  END IF;
  IF p_expected IS NULL OR v_revision IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'This invoice changed. Reload it and try again.';
  END IF;
  IF invoice_is_approved(p_customer, p_invoice) IS NOT TRUE THEN
    RAISE EXCEPTION 'This invoice is not approved.';
  END IF;
  SELECT version, config INTO v_version, v_config
  FROM "CustomerConfigVersion"
  WHERE customer_id = p_customer
  ORDER BY version DESC
  LIMIT 1;
  IF v_version IS NULL THEN
    RAISE EXCEPTION 'No settings yet. Add them in customer settings.';
  END IF;
  IF p_party_id IS NULL OR btrim(p_party_id) = '' THEN
    RAISE EXCEPTION 'Choose a billing party.';
  END IF;
  IF NOT (
       COALESCE(v_config->'billing_parties'->'pursue', '[]'::jsonb) ? p_party_id
       OR COALESCE(v_config->'billing_parties'->'do_not_pursue', '[]'::jsonb) ? p_party_id
     )
     OR NOT EXISTS (SELECT 1 FROM "Biller" WHERE customer_id = p_customer AND party_id = p_party_id) THEN
    RAISE EXCEPTION 'That billing party is not in the current settings.';
  END IF;
  IF current_approval(p_customer, p_invoice)->>'party_id' IS NOT DISTINCT FROM p_party_id THEN
    RAISE EXCEPTION 'That carrier is already approved.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (
    p_customer,
    btrim(p_reviewer_name),
    'billing_party_set',
    jsonb_build_object(
      'invoice_id', p_invoice::text,
      'party_id', p_party_id,
      'settings_version', v_version,
      'reviewer_sub', btrim(p_reviewer_sub)
    )
  );
  UPDATE "Invoice" SET review_revision = v_revision + 1 WHERE id = p_invoice AND customer_id = p_customer;
  -- billing_party_set is not one of the audit actions that move eligibility, so move it here, once.
  -- Every earlier rules run is now stale until the checks run again.
  UPDATE "Customer" SET eligibility_revision = eligibility_revision + 1 WHERE id = p_customer;
END;
$$;

-- ---------------------------------------------------------------------------
-- Publish and report export: the database checks the run is the latest fresh one,
-- whoever inserts the row.
-- ---------------------------------------------------------------------------

CREATE FUNCTION results_published_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.payload->>'processing_run_id' IS NULL THEN
    RAISE EXCEPTION 'Checks have not run on every approved invoice. Run checks again.';
  END IF;
  PERFORM assert_fresh_rules_run(
    NEW.customer_id,
    (NEW.payload->>'processing_run_id')::uuid,
    'Checks have not run on every approved invoice. Run checks again.',
    NULL
  );
  RETURN NEW;
END;
$$;

CREATE TRIGGER results_published_guard
  BEFORE INSERT ON "AuditEvent"
  FOR EACH ROW
  WHEN (NEW.action = 'results_published')
  EXECUTE FUNCTION results_published_guard();

-- The worker stores the rules run it reported on. A report run that names its rules run is accepted too.
CREATE FUNCTION report_export_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_kind text;
  v_records jsonb;
  v_rules uuid;
BEGIN
  SELECT kind, page_records INTO v_kind, v_records
  FROM "ProcessingRun"
  WHERE id = NEW.processing_run_id AND customer_id = NEW.customer_id;
  IF v_kind = 'rules' THEN
    v_rules := NEW.processing_run_id;
  ELSIF v_kind = 'report' THEN
    v_rules := (v_records->>'rules_run_id')::uuid;
  END IF;
  IF v_rules IS NULL THEN
    RAISE EXCEPTION 'Checks have not run on every approved invoice. Run checks again.';
  END IF;
  PERFORM assert_fresh_rules_run(
    NEW.customer_id,
    v_rules,
    'Checks have not run on every approved invoice. Run checks again.',
    NULL
  );
  RETURN NEW;
END;
$$;

CREATE TRIGGER report_export_guard
  BEFORE INSERT ON "ReportExport"
  FOR EACH ROW EXECUTE FUNCTION report_export_guard();

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION finding_status_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION results_published_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION report_export_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION approve_finding(uuid, uuid, uuid, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_finding_send(uuid, uuid, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION acceptance_cap(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_finding_reply(uuid, uuid, uuid, text, text, numeric, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION change_approved_carrier(uuid, uuid, bigint, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finding_status_guard() TO dd_app;
GRANT EXECUTE ON FUNCTION results_published_guard() TO dd_app;
GRANT EXECUTE ON FUNCTION report_export_guard() TO dd_app;
GRANT EXECUTE ON FUNCTION approve_finding(uuid, uuid, uuid, text, text, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION record_finding_send(uuid, uuid, uuid, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION acceptance_cap(uuid, uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION record_finding_reply(uuid, uuid, uuid, text, text, numeric, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION change_approved_carrier(uuid, uuid, bigint, text, text, text) TO dd_app;
