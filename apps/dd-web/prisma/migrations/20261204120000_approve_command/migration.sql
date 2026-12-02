-- H2c-2. The approve command, the exact current approval, and re-authorization.
-- Approval stays paused: approve_invoice still raises first.
-- Rollout, by hand:
-- 1. Stop the worker.
-- 2. Close the staff app.
-- 3. Apply this migration.
-- 4. Merge, so the web app deploys. Wait for the deploy.
-- 5. Deploy the worker.
-- 6. Reopen the staff app.
-- The 3-argument approve_invoice and the 8-argument set_finding_authorization are
-- dropped. No review-v1 approval can exist while approval is paused, so no reader
-- can misread one in the window.

-- ---------------------------------------------------------------------------
-- Columns
-- ---------------------------------------------------------------------------

-- The approval event approve_invoice wrote for approved_revision. Owner-only: dd_app updates only biller_id.
ALTER TABLE "Invoice" ADD COLUMN approved_event_id uuid;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_approved_event_id_fkey"
  FOREIGN KEY (approved_event_id) REFERENCES "AuditEvent"(id) ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "FindingAuthorization" ADD COLUMN authorized_by text;
ALTER TABLE "FindingAuthorization" ADD COLUMN authorized_by_name text;
ALTER TABLE "FindingAuthorization" ADD COLUMN approval_source text;
ALTER TABLE "FindingAuthorization" ADD COLUMN approval_reference text;
-- Production has no authorization rows. New rows name the staff member and the instruction.
ALTER TABLE "FindingAuthorization" ADD CONSTRAINT "FindingAuthorization_recorded_by"
  CHECK (
    char_length(btrim(authorized_by)) BETWEEN 1 AND 200
    AND char_length(btrim(authorized_by_name)) BETWEEN 1 AND 200
    AND approval_source IN ('customer', 'staff')
    AND char_length(btrim(approval_reference)) BETWEEN 1 AND 2000
  ) NOT VALID;
CREATE UNIQUE INDEX "FindingAuthorization_id_customer_status_key"
  ON "FindingAuthorization"(id, customer_id, finding_status_id);

ALTER TABLE "FindingStatus" ADD COLUMN authorized_by text;
ALTER TABLE "FindingStatus" ADD COLUMN authorized_at timestamptz;
ALTER TABLE "FindingStatus" ADD COLUMN sent_authorization_id uuid;
ALTER TABLE "FindingStatus" ADD CONSTRAINT "FindingStatus_sent_authorization_fkey"
  FOREIGN KEY (sent_authorization_id, customer_id, id)
  REFERENCES "FindingAuthorization"(id, customer_id, finding_status_id) ON DELETE RESTRICT ON UPDATE RESTRICT;
-- Every approval now carries a reference, for the customer's instruction too.
ALTER TABLE "FindingStatus" DROP CONSTRAINT "FindingStatus_customer_note_check";

CREATE TABLE "FindingSubmission" (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  finding_status_id uuid NOT NULL,
  submission_id uuid NOT NULL,
  authorization_id uuid NOT NULL,
  sent_by text NOT NULL,
  sent_by_name text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (char_length(btrim(sent_by)) BETWEEN 1 AND 200),
  CHECK (char_length(btrim(sent_by_name)) BETWEEN 1 AND 200),
  FOREIGN KEY (finding_status_id, customer_id) REFERENCES "FindingStatus"(id, customer_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (submission_id, customer_id) REFERENCES "Submission"(id, customer_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (authorization_id, customer_id, finding_status_id)
    REFERENCES "FindingAuthorization"(id, customer_id, finding_status_id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX "FindingSubmission_customer_id_idx" ON "FindingSubmission"(customer_id);
CREATE INDEX "FindingSubmission_finding_status_id_idx" ON "FindingSubmission"(finding_status_id);

CREATE FUNCTION finding_submission_immutable() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'A sent finding cannot be changed.';
END;
$$;

CREATE TRIGGER finding_submission_immutable
  BEFORE UPDATE OR DELETE ON "FindingSubmission"
  FOR EACH ROW EXECUTE FUNCTION finding_submission_immutable();

-- ---------------------------------------------------------------------------
-- The exact current approval
-- ---------------------------------------------------------------------------

-- Approved only through the event approve_invoice wrote for this invoice, revision, document, and extraction.
CREATE OR REPLACE FUNCTION invoice_is_approved(customer uuid, invoice uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM "Invoice" i
    JOIN "Document" d ON d.id = i.document_id AND d.customer_id = i.customer_id
    JOIN "AuditEvent" e ON e.id = i.approved_event_id AND e.customer_id = i.customer_id
    WHERE i.id = invoice
      AND i.customer_id = customer
      AND i.approved_revision IS NOT NULL
      AND i.approved_revision = i.review_revision
      AND e.action = 'review_decision'
      AND e.payload->>'review_policy' = 'review-v1'
      AND e.payload->>'outcome' = 'approved'
      AND e.payload->>'invoice_id' = i.id::text
      AND e.payload->>'document_hash' = d.sha256
      AND e.payload->>'review_revision' = i.approved_revision::text
      AND e.payload->>'extraction_id' = i.extraction_record->>'extraction_id'
  );
$$;

-- The current approval's payload, or null. Every reader of an approval reads it here.
CREATE FUNCTION current_approval(customer uuid, invoice uuid) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT e.payload
  FROM "Invoice" i
  JOIN "AuditEvent" e ON e.id = i.approved_event_id AND e.customer_id = i.customer_id
  WHERE i.id = invoice AND i.customer_id = customer AND invoice_is_approved(customer, invoice);
$$;

-- ---------------------------------------------------------------------------
-- approve_invoice. The 3-argument version is dropped, so review_v1_guard finds one owner.
-- ---------------------------------------------------------------------------

DROP FUNCTION approve_invoice(uuid, uuid, text);

-- The database guarantees that an approval is inserted only by approve_invoice,
-- and only when invoice_review_ready returns true. It cannot prove that a person
-- looked at the PDF. Every staff member connects as dd_app, and the reviewer id
-- is a value the application sends.
CREATE FUNCTION approve_invoice(
  p_customer uuid,
  p_invoice uuid,
  p_reviewer_sub text,
  p_reviewer_name text,
  p_expected bigint,
  p_party_id text,
  p_settings_version integer
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_hash text;
  v_revision bigint;
  v_extraction text;
  v_version integer;
  v_config jsonb;
  v_chosen text;
  v_biller uuid;
  v_pages jsonb;
  v_event uuid;
  v_sub text;
  v_name text;
BEGIN
  RAISE EXCEPTION 'Approval is paused while review checks are updated.';
  PERFORM review_reviewer(p_reviewer_sub, p_reviewer_name);
  v_sub := btrim(p_reviewer_sub);
  v_name := btrim(p_reviewer_name);
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  SELECT d.sha256, i.review_revision, i.extraction_record->>'extraction_id'
    INTO v_hash, v_revision, v_extraction
  FROM "Invoice" i
  JOIN "Document" d ON d.id = i.document_id AND d.customer_id = i.customer_id
  WHERE i.id = p_invoice AND i.customer_id = p_customer
  FOR UPDATE OF i;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That invoice was not found.';
  END IF;
  IF p_expected IS NULL OR v_revision IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'This invoice changed. Reload it and try again.';
  END IF;
  IF invoice_is_approved(p_customer, p_invoice) IS NOT FALSE THEN
    RAISE EXCEPTION 'This invoice is already approved.';
  END IF;
  IF invoice_review_ready(p_invoice, v_sub) IS NOT TRUE THEN
    RAISE EXCEPTION 'This invoice is not ready for approval.';
  END IF;

  -- The carrier, checked under the customer lock against the current settings.
  SELECT version, config INTO v_version, v_config
  FROM "CustomerConfigVersion"
  WHERE customer_id = p_customer
  ORDER BY version DESC
  LIMIT 1;
  IF v_version IS NULL THEN
    RAISE EXCEPTION 'No settings yet. Add them in customer settings.';
  END IF;
  IF p_party_id IS NULL OR btrim(p_party_id) = '' THEN
    RAISE EXCEPTION 'Choose a billing party before approving.';
  END IF;
  IF p_settings_version IS DISTINCT FROM v_version
     OR NOT (
       COALESCE(v_config->'billing_parties'->'pursue', '[]'::jsonb) ? p_party_id
       OR COALESCE(v_config->'billing_parties'->'do_not_pursue', '[]'::jsonb) ? p_party_id
     ) THEN
    RAISE EXCEPTION 'That billing party is not in the current settings.';
  END IF;
  SELECT id INTO v_biller FROM "Biller" WHERE customer_id = p_customer AND party_id = p_party_id;
  IF v_biller IS NULL THEN
    RAISE EXCEPTION 'That billing party is not in the current settings.';
  END IF;
  -- The carrier approved is the one chosen on this invoice, not a value only the form carries.
  SELECT payload->>'party_id' INTO v_chosen
  FROM "AuditEvent"
  WHERE customer_id = p_customer AND action = 'billing_party_set' AND payload->>'invoice_id' = p_invoice::text
  ORDER BY at DESC, id DESC
  LIMIT 1;
  IF v_chosen IS DISTINCT FROM p_party_id THEN
    RAISE EXCEPTION 'Choose a billing party before approving.';
  END IF;

  SELECT COALESCE(jsonb_agg(page ORDER BY page), '[]'::jsonb) INTO v_pages
  FROM "PageAcknowledgement"
  WHERE invoice_id = p_invoice AND reviewer_sub = v_sub AND extraction_id::text = v_extraction;

  -- The insert bumps eligibility once, through eligibility_revision_on_audit.
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (
    p_customer,
    v_name,
    'review_decision',
    jsonb_build_object(
      'document_hash', v_hash,
      'element_key', 'charge_lines',
      'extracted_text', NULL,
      'outcome', 'approved',
      'page', NULL,
      'decided_by', v_name,
      'decided_at', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'review_policy', 'review-v1',
      'invoice_id', p_invoice::text,
      'party_id', p_party_id,
      'settings_version', v_version,
      'reviewer_sub', v_sub,
      'review_revision', v_revision,
      'extraction_id', v_extraction,
      'acknowledged_pages', v_pages
    )
  )
  RETURNING id INTO v_event;
  UPDATE "Invoice"
  SET approved_revision = v_revision,
      approved_by = v_sub,
      approved_at = clock_timestamp(),
      approved_event_id = v_event,
      biller_id = v_biller
  WHERE id = p_invoice AND customer_id = p_customer;
END;
$$;

COMMENT ON FUNCTION approve_invoice(uuid, uuid, text, text, bigint, text, integer) IS
  'The database guarantees that an approval is inserted only by approve_invoice, and only when invoice_review_ready returns true. It cannot prove that a person looked at the PDF. Every staff member connects as dd_app, and the reviewer id is a value the application sends.';

-- ---------------------------------------------------------------------------
-- One claim comparison for the finding page, send, and acceptance
-- ---------------------------------------------------------------------------

-- The claim a finding makes, from stored data only, including the carrier of the current approval.
CREATE FUNCTION finding_claim(p_finding uuid) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'convention', f.convention,
    'amount', money_text(f.disputable_amount),
    'currency', f.currency,
    'line_ids', f.line_ids,
    'evidence', f.evidence,
    'expected', f.expected,
    'actual', f.actual,
    'contract_version_id', f.contract_version_id,
    'time_limit', f.time_limit,
    'file_by', f.file_by,
    'rule', s.rule,
    'ground', s.ground,
    'part', s.part,
    'party_id', current_approval(f.customer_id, f.invoice_id)->'party_id'
  )
  FROM "Finding" f
  JOIN "FindingStatus" s ON s.id = f.finding_status_id AND s.customer_id = f.customer_id
  WHERE f.id = p_finding;
$$;

-- The claim without its amount. Acceptance caps only when everything else is the same.
CREATE FUNCTION claim_basis(p_claim jsonb) RETURNS jsonb
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT p_claim - 'amount';
$$;

-- none, current, changed, not_found, or waiting, against the latest finished rules run only.
CREATE FUNCTION authorization_state(p_customer uuid, p_status uuid, p_convention text) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_claim jsonb;
  v_convention text;
  v_run uuid;
  v_records jsonb;
  v_finding uuid;
BEGIN
  SELECT authorized_claim, authorized_convention INTO v_claim, v_convention
  FROM "FindingStatus"
  WHERE id = p_status AND customer_id = p_customer;
  IF v_claim IS NULL THEN
    RETURN 'none';
  END IF;
  SELECT id, page_records INTO v_run, v_records
  FROM "ProcessingRun"
  WHERE customer_id = p_customer AND kind = 'rules' AND finished_at IS NOT NULL
  ORDER BY finished_at DESC, id DESC
  LIMIT 1;
  IF v_run IS NULL
     OR COALESCE(v_records->>'failed', 'false') = 'true'
     OR v_records->>'money_policy' IS DISTINCT FROM 'money-v1'
     OR rules_run_is_fresh(p_customer, v_run) IS NOT TRUE THEN
    RETURN 'waiting';
  END IF;
  SELECT id INTO v_finding
  FROM "Finding"
  WHERE customer_id = p_customer AND processing_run_id = v_run
    AND finding_status_id = p_status AND convention = p_convention
  ORDER BY id
  LIMIT 1;
  IF v_finding IS NULL THEN
    RETURN 'not_found';
  END IF;
  IF v_convention IS DISTINCT FROM p_convention OR finding_claim(v_finding) IS DISTINCT FROM v_claim THEN
    RETURN 'changed';
  END IF;
  RETURN 'current';
END;
$$;

-- The latest authorization row for a status. The status columns mirror it.
CREATE FUNCTION current_authorization_id(p_status uuid) RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT id FROM "FindingAuthorization"
  WHERE finding_status_id = p_status
  ORDER BY created_at DESC, id DESC
  LIMIT 1;
$$;

-- ---------------------------------------------------------------------------
-- set_finding_authorization. The caller no longer passes a finding or a claim.
-- ---------------------------------------------------------------------------

DROP FUNCTION set_finding_authorization(uuid, uuid, uuid, uuid, text, numeric, text, jsonb);

CREATE FUNCTION set_finding_authorization(
  p_customer uuid,
  p_status uuid,
  p_run uuid,
  p_reviewer_sub text,
  p_reviewer_name text,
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
  v_convention text;
  v_run uuid;
  v_finding uuid;
  v_amount numeric;
  v_currency text;
  v_claim jsonb;
  v_state text;
BEGIN
  PERFORM review_reviewer(p_reviewer_sub, p_reviewer_name);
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
  SELECT invoice_id INTO v_invoice
  FROM "FindingStatus"
  WHERE id = p_status AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That finding status was not found.';
  END IF;
  -- The run the page showed. A newer finished run refuses, so the claim is the one staff saw.
  IF p_run IS NULL THEN
    RAISE EXCEPTION 'Run the checks again first';
  END IF;
  v_run := assert_fresh_rules_run(p_customer, p_run, 'Run the checks again first', p_status);
  PERFORM 1 FROM "Invoice" WHERE id = v_invoice AND customer_id = p_customer FOR UPDATE;
  SELECT status, approved_convention INTO v_status, v_convention
  FROM "FindingStatus"
  WHERE id = p_status AND customer_id = p_customer
  FOR UPDATE;
  -- validated is moved to approved in the same transaction, just before this call.
  IF v_status NOT IN ('approved', 'disputed', 'rejected') OR v_convention NOT IN ('day0', 'day1') THEN
    RAISE EXCEPTION 'That finding cannot be authorized now.';
  END IF;
  v_state := authorization_state(p_customer, p_status, v_convention);
  IF v_state = 'current' THEN
    RAISE EXCEPTION 'This finding is already authorized.';
  END IF;
  SELECT id, disputable_amount, currency INTO v_finding, v_amount, v_currency
  FROM "Finding"
  WHERE customer_id = p_customer AND processing_run_id = v_run
    AND finding_status_id = p_status AND convention = v_convention
  ORDER BY id
  LIMIT 1;
  IF v_finding IS NULL THEN
    RAISE EXCEPTION 'That finding is not in the latest checks.';
  END IF;
  v_claim := finding_claim(v_finding);
  UPDATE "FindingStatus"
  SET authorized_run_id = v_run,
      authorized_finding_id = v_finding,
      authorized_convention = v_convention,
      authorized_amount = v_amount,
      authorized_currency = v_currency,
      authorized_claim = v_claim,
      authorized_by = btrim(p_reviewer_sub),
      authorized_at = clock_timestamp(),
      mismatch_note = NULL
  WHERE id = p_status AND customer_id = p_customer;
  INSERT INTO "FindingAuthorization" (
    customer_id, finding_status_id, authorized_run_id, authorized_finding_id,
    authorized_convention, authorized_amount, authorized_currency, authorized_claim,
    authorized_by, authorized_by_name, approval_source, approval_reference
  ) VALUES (
    p_customer, p_status, v_run, v_finding, v_convention, v_amount, v_currency, v_claim,
    btrim(p_reviewer_sub), btrim(p_reviewer_name), p_source, btrim(p_reference)
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- Send and acceptance
-- ---------------------------------------------------------------------------

CREATE FUNCTION record_finding_send(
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

-- The most a reply can agree to. Refused when the finding changed after it was sent, unless only the amount moved.
CREATE FUNCTION acceptance_cap(p_customer uuid, p_status uuid) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_convention text;
  v_sent_id uuid;
  v_current "FindingAuthorization"%ROWTYPE;
  v_sent "FindingAuthorization"%ROWTYPE;
BEGIN
  SELECT approved_convention, sent_authorization_id INTO v_convention, v_sent_id
  FROM "FindingStatus"
  WHERE id = p_status AND customer_id = p_customer;
  IF authorization_state(p_customer, p_status, v_convention) IS DISTINCT FROM 'current' THEN
    RAISE EXCEPTION 'This finding no longer matches the authorized claim.';
  END IF;
  SELECT * INTO v_current FROM "FindingAuthorization" WHERE id = current_authorization_id(p_status);
  SELECT * INTO v_sent FROM "FindingAuthorization"
  WHERE id = v_sent_id AND customer_id = p_customer AND finding_status_id = p_status;
  IF v_current.id IS NULL OR v_sent.id IS NULL THEN
    RAISE EXCEPTION 'This finding changed after it was sent. Send it again before recording the reply.';
  END IF;
  IF v_current.id = v_sent.id THEN
    RETURN jsonb_build_object('amount', money_text(v_current.authorized_amount), 'currency', v_current.authorized_currency);
  END IF;
  IF claim_basis(v_current.authorized_claim) IS DISTINCT FROM claim_basis(v_sent.authorized_claim)
     OR v_current.authorized_currency IS DISTINCT FROM v_sent.authorized_currency THEN
    RAISE EXCEPTION 'This finding changed after it was sent. Send it again before recording the reply.';
  END IF;
  RETURN jsonb_build_object(
    'amount', money_text(LEAST(v_current.authorized_amount, v_sent.authorized_amount)),
    'currency', v_current.authorized_currency
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- A currency correction changes every live line's currency in one statement.
-- Finding statuses that use those lines get the mismatch note.
-- ---------------------------------------------------------------------------

CREATE FUNCTION charge_line_currency_note() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  UPDATE "FindingStatus" s
  SET mismatch_note = 'A line on this finding was corrected after it was approved.'
  WHERE s.customer_id = NEW.customer_id
    AND s.invoice_id = NEW.invoice_id
    AND s.status <> 'identified'
    AND NEW.line_id = ANY (string_to_array(s.line_key, '|'));
  RETURN NULL;
END;
$$;

CREATE TRIGGER charge_line_currency_note
  AFTER UPDATE OF currency ON "ChargeLine"
  FOR EACH ROW
  WHEN (OLD.currency IS DISTINCT FROM NEW.currency)
  EXECUTE FUNCTION charge_line_currency_note();

-- ---------------------------------------------------------------------------
-- Grants. The new columns stay off dd_app: Invoice and FindingStatus use column grants.
-- A send goes through record_finding_send, so dd_app no longer writes submission_id.
-- ---------------------------------------------------------------------------

REVOKE UPDATE (submission_id) ON TABLE "FindingStatus" FROM dd_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE "FindingSubmission" FROM dd_app;
GRANT SELECT ON TABLE "FindingSubmission" TO dd_app;
REVOKE ALL ON TABLE "FindingSubmission" FROM PUBLIC;

REVOKE ALL ON FUNCTION current_approval(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION finding_claim(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION claim_basis(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION authorization_state(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION current_authorization_id(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION acceptance_cap(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION current_approval(uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION finding_claim(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION claim_basis(jsonb) TO dd_app;
GRANT EXECUTE ON FUNCTION authorization_state(uuid, uuid, text) TO dd_app;
GRANT EXECUTE ON FUNCTION current_authorization_id(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION acceptance_cap(uuid, uuid) TO dd_app;

-- Every security-definer function loses PUBLIC execute. Staff functions are
-- granted to dd_app. Portal functions keep the portal roles they already have.
DO $$
DECLARE
  v_row record;
BEGIN
  FOR v_row IN
    SELECT p.oid::regprocedure AS signature, p.proname AS name
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prosecdef
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_row.signature);
    IF v_row.name NOT LIKE 'portal%' AND v_row.name <> 'app_customer_id' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO dd_app', v_row.signature);
    END IF;
  END LOOP;
END;
$$;
