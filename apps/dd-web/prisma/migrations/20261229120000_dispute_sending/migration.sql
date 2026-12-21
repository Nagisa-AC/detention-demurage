-- D3a-3: the pre-send gate, sending through SES, uncertain sends and send history (docs/d3-dispute-sending.md
-- 3.6 to 3.8 and 3.10).
--
-- A send is one DisputeSendAttempt. The app builds the email, stores its bytes under disputes/sent/<attempt>.eml,
-- then begin_dispute_send takes the 3.5 locks, reads clock_timestamp() once, runs the gate and commits the
-- attempt as 'sending'. The app calls SES once and records the outcome with record_dispute_send_result. Only an
-- attempt that becomes 'submitted' (by SES's answer or by staff evidence) writes the finding history, once per
-- logical submission (write_finding_send). An attempt is never settled as "not sent".
--
-- The old path closes here: dd_app can no longer execute record_finding_send_delivery, so a D3 send is the only
-- way a finding becomes disputed.
--
-- Rollout (owner): terraform apply (dd-web disputes/sent/*), apply this migration, merge. No worker change.
-- In the window: from the migration on, the old app's "Mark sent" fails (revoked), which is the intent. The new
-- app before the migration cannot send (its functions are missing) and says the send could not start.

-- ---------------------------------------------------------------------------
-- 1. Attempts, resend acknowledgments and send evidence (3.7).
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX "DisputePackage_id_communication_key" ON "DisputePackage"("id", "communication_id");

CREATE TABLE "DisputeSendAttempt" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "communication_id" UUID NOT NULL,
    "package_id" UUID NOT NULL,
    "submission_id" UUID NOT NULL,
    "resend_of_attempt_id" UUID,
    "recipient_email" TEXT NOT NULL,
    "mime_key" TEXT NOT NULL,
    "mime_version_id" TEXT NOT NULL,
    "mime_sha256" CHAR(64) NOT NULL,
    "mime_bytes" INTEGER NOT NULL,
    "ses_message_id" TEXT,
    "observed_message_id" TEXT,
    "state" TEXT NOT NULL,
    "started_by_sub" TEXT NOT NULL,
    "started_by_name" TEXT NOT NULL,
    "started_at" TIMESTAMPTZ(6) NOT NULL,
    "finished_at" TIMESTAMPTZ(6),
    "error_code" TEXT,
    "error_text" TEXT,
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputeSendAttempt_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputeSendAttempt_state_check" CHECK (state IN ('sending', 'submitted', 'failed', 'outcome_unknown')),
    CONSTRAINT "DisputeSendAttempt_finished_check" CHECK ((state = 'sending') = (finished_at IS NULL)),
    CONSTRAINT "DisputeSendAttempt_mime_check" CHECK (
      mime_key = 'disputes/sent/' || id::text || '.eml'
      AND char_length(mime_version_id) BETWEEN 1 AND 1024 AND mime_version_id <> 'null'
      AND mime_sha256 ~ '^[0-9a-f]{64}$' AND mime_bytes > 0
    ),
    CONSTRAINT "DisputeSendAttempt_ids_check" CHECK (
      (ses_message_id IS NULL OR char_length(ses_message_id) BETWEEN 1 AND 500)
      AND (observed_message_id IS NULL OR char_length(observed_message_id) BETWEEN 3 AND 998)
    ),
    CONSTRAINT "DisputeSendAttempt_error_check" CHECK (
      (error_code IS NULL OR char_length(error_code) BETWEEN 1 AND 100)
      AND (error_text IS NULL OR char_length(error_text) BETWEEN 1 AND 500)
    ),
    CONSTRAINT "DisputeSendAttempt_resend_check" CHECK (resend_of_attempt_id IS NULL OR resend_of_attempt_id <> id),
    CONSTRAINT "DisputeSendAttempt_by_check" CHECK (
      char_length(btrim(started_by_sub)) BETWEEN 1 AND 200 AND char_length(btrim(started_by_name)) BETWEEN 1 AND 200
    )
);
CREATE UNIQUE INDEX "DisputeSendAttempt_id_customer_key" ON "DisputeSendAttempt"("id", "customer_id");
-- One ordinary live attempt per dispute, ever. A failed attempt is not live: staff may send again.
CREATE UNIQUE INDEX "DisputeSendAttempt_live_key" ON "DisputeSendAttempt"("communication_id")
  WHERE state IN ('sending', 'outcome_unknown', 'submitted') AND resend_of_attempt_id IS NULL;
-- At most one resend per uncertain attempt, whatever became of it.
CREATE UNIQUE INDEX "DisputeSendAttempt_resend_key" ON "DisputeSendAttempt"("resend_of_attempt_id")
  WHERE resend_of_attempt_id IS NOT NULL;
CREATE UNIQUE INDEX "DisputeSendAttempt_mime_key_key" ON "DisputeSendAttempt"("mime_key");
CREATE INDEX "DisputeSendAttempt_customer_id_idx" ON "DisputeSendAttempt"("customer_id");
CREATE INDEX "DisputeSendAttempt_package_id_idx" ON "DisputeSendAttempt"("package_id");
CREATE INDEX "DisputeSendAttempt_submission_id_idx" ON "DisputeSendAttempt"("submission_id");
ALTER TABLE "DisputeSendAttempt" ADD CONSTRAINT "DisputeSendAttempt_package_fkey"
  FOREIGN KEY ("package_id", "customer_id", "invoice_id")
  REFERENCES "DisputePackage"("id", "customer_id", "invoice_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeSendAttempt" ADD CONSTRAINT "DisputeSendAttempt_package_communication_fkey"
  FOREIGN KEY ("package_id", "communication_id")
  REFERENCES "DisputePackage"("id", "communication_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeSendAttempt" ADD CONSTRAINT "DisputeSendAttempt_communication_fkey"
  FOREIGN KEY ("communication_id", "customer_id", "invoice_id")
  REFERENCES "DisputeCommunication"("id", "customer_id", "invoice_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeSendAttempt" ADD CONSTRAINT "DisputeSendAttempt_submission_fkey"
  FOREIGN KEY ("submission_id", "customer_id") REFERENCES "Submission"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeSendAttempt" ADD CONSTRAINT "DisputeSendAttempt_resend_of_fkey"
  FOREIGN KEY ("resend_of_attempt_id", "customer_id") REFERENCES "DisputeSendAttempt"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeSendAttempt" ADD CONSTRAINT "DisputeSendAttempt_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- State moves only along sending -> submitted | failed | outcome_unknown and outcome_unknown -> submitted.
-- The message ids are written once. Nothing else changes, and no row is deleted.
CREATE FUNCTION dispute_send_attempt_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Send history is kept as it was.';
  END IF;
  IF (NEW.id, NEW.customer_id, NEW.invoice_id, NEW.communication_id, NEW.package_id, NEW.submission_id,
      NEW.resend_of_attempt_id, NEW.recipient_email, NEW.mime_key, NEW.mime_version_id, NEW.mime_sha256, NEW.mime_bytes,
      NEW.started_by_sub, NEW.started_by_name, NEW.started_at, NEW.audit_event_id)
     IS DISTINCT FROM
     (OLD.id, OLD.customer_id, OLD.invoice_id, OLD.communication_id, OLD.package_id, OLD.submission_id,
      OLD.resend_of_attempt_id, OLD.recipient_email, OLD.mime_key, OLD.mime_version_id, OLD.mime_sha256, OLD.mime_bytes,
      OLD.started_by_sub, OLD.started_by_name, OLD.started_at, OLD.audit_event_id) THEN
    RAISE EXCEPTION 'Send history is kept as it was.';
  END IF;
  IF OLD.ses_message_id IS NOT NULL AND NEW.ses_message_id IS DISTINCT FROM OLD.ses_message_id THEN
    RAISE EXCEPTION 'A send''s SES message id is written once.';
  END IF;
  IF OLD.observed_message_id IS NOT NULL AND NEW.observed_message_id IS DISTINCT FROM OLD.observed_message_id THEN
    RAISE EXCEPTION 'A send''s Message-ID is written once.';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF NOT ((OLD.state = 'sending' AND NEW.state IN ('submitted', 'failed', 'outcome_unknown'))
            OR (OLD.state = 'outcome_unknown' AND NEW.state = 'submitted')) THEN
      RAISE EXCEPTION 'A send cannot go from % to %.', OLD.state, NEW.state;
    END IF;
  ELSIF (NEW.finished_at, NEW.error_code, NEW.error_text) IS DISTINCT FROM (OLD.finished_at, OLD.error_code, OLD.error_text) THEN
    RAISE EXCEPTION 'Send history is kept as it was.';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER dispute_send_attempt_guard BEFORE UPDATE OR DELETE ON "DisputeSendAttempt"
  FOR EACH ROW EXECUTE FUNCTION dispute_send_attempt_guard();

-- Staff acknowledge the duplicate risk before preparing a resend. One per uncertain attempt, fixed wording.
CREATE TABLE "DisputeResendAcknowledgment" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "attempt_id" UUID NOT NULL,
    "statement" TEXT NOT NULL,
    "staff_sub" TEXT NOT NULL,
    "staff_name" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputeResendAcknowledgment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputeResendAcknowledgment_statement_check" CHECK (
      statement = 'This email may already have reached the carrier. Sending again may create a duplicate dispute.'
    )
);
CREATE UNIQUE INDEX "DisputeResendAcknowledgment_attempt_key" ON "DisputeResendAcknowledgment"("attempt_id");
CREATE INDEX "DisputeResendAcknowledgment_customer_id_idx" ON "DisputeResendAcknowledgment"("customer_id");
ALTER TABLE "DisputeResendAcknowledgment" ADD CONSTRAINT "DisputeResendAcknowledgment_attempt_fkey"
  FOREIGN KEY ("attempt_id", "customer_id") REFERENCES "DisputeSendAttempt"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeResendAcknowledgment" ADD CONSTRAINT "DisputeResendAcknowledgment_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- What staff found in audits@ when settling a send. basis says what ties it to one attempt:
--   message_id: the observed Message-ID's local part equals that attempt's SES message id;
--   subject: two attempts share the submission, and the subject does (resend) or does not (original) start
--            with "Resent: ";
--   only_attempt: the submission has one attempt that did not fail;
--   reference_only: only the TM reference is visible; confirms the submission, no attempt changes state.
-- D3a-3 records staff's attestation and the Message-ID; uploading the .eml itself comes with D3a-4's evidence files.
CREATE TABLE "DisputeSendEvidence" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "communication_id" UUID NOT NULL,
    "submission_id" UUID NOT NULL,
    "attempt_id" UUID,
    "basis" TEXT NOT NULL,
    "found_in" TEXT NOT NULL,
    "observed_message_id" TEXT,
    "note" TEXT,
    "staff_sub" TEXT NOT NULL,
    "staff_name" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    -- The transaction of settle_dispute_send that wrote the row (writer proof for dispute_needs_authorization).
    "writer_xid" xid8 NOT NULL,
    CONSTRAINT "DisputeSendEvidence_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputeSendEvidence_basis_check" CHECK (
      (basis = 'message_id' AND attempt_id IS NOT NULL AND observed_message_id IS NOT NULL)
      OR (basis IN ('subject', 'only_attempt') AND attempt_id IS NOT NULL)
      OR (basis = 'reference_only' AND attempt_id IS NULL)
    ),
    CONSTRAINT "DisputeSendEvidence_found_in_check" CHECK (found_in IN ('bcc_copy', 'carrier_email')),
    CONSTRAINT "DisputeSendEvidence_text_check" CHECK (
      (observed_message_id IS NULL OR char_length(observed_message_id) BETWEEN 3 AND 998)
      AND (note IS NULL OR char_length(btrim(note)) BETWEEN 3 AND 1000)
    )
);
CREATE INDEX "DisputeSendEvidence_customer_id_idx" ON "DisputeSendEvidence"("customer_id");
CREATE INDEX "DisputeSendEvidence_submission_id_idx" ON "DisputeSendEvidence"("submission_id");
ALTER TABLE "DisputeSendEvidence" ADD CONSTRAINT "DisputeSendEvidence_attempt_fkey"
  FOREIGN KEY ("attempt_id", "customer_id") REFERENCES "DisputeSendAttempt"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeSendEvidence" ADD CONSTRAINT "DisputeSendEvidence_submission_fkey"
  FOREIGN KEY ("submission_id", "customer_id") REFERENCES "Submission"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeSendEvidence" ADD CONSTRAINT "DisputeSendEvidence_communication_fkey"
  FOREIGN KEY ("communication_id") REFERENCES "DisputeCommunication"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeSendEvidence" ADD CONSTRAINT "DisputeSendEvidence_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['DisputeResendAcknowledgment', 'DisputeSendEvidence'] LOOP
    EXECUTE format('CREATE TRIGGER dispute_row_immutable BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION dispute_row_immutable()', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['DisputeSendAttempt', 'DisputeResendAcknowledgment', 'DisputeSendEvidence'] LOOP
    EXECUTE format('CREATE TRIGGER prospect_refused BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION prospect_refused(%L)', t, 'dispute sends');
    EXECUTE format('REVOKE ALL ON TABLE %I FROM PUBLIC', t);
    EXECUTE format('REVOKE ALL ON TABLE %I FROM dd_app, dd_portal, dd_portal_reader', t);
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------------
-- 2. Resend packages (3.7). A resend copies its root's choices and reference; its subject starts "Resent: ".
-- ---------------------------------------------------------------------------
ALTER TABLE "DisputePackage" ADD COLUMN "resend_of_attempt_id" UUID;
ALTER TABLE "DisputePackage" ADD CONSTRAINT "DisputePackage_resend_of_fkey"
  FOREIGN KEY ("resend_of_attempt_id", "customer_id") REFERENCES "DisputeSendAttempt"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputePackage" DROP CONSTRAINT "DisputePackage_kind_check";
ALTER TABLE "DisputePackage" ADD CONSTRAINT "DisputePackage_kind_check" CHECK (
  (kind = 'initial' AND root_package_id = id AND resend_of_attempt_id IS NULL)
  OR (kind = 'resend' AND root_package_id <> id AND resend_of_attempt_id IS NOT NULL AND subject LIKE 'Resent: %')
);
CREATE INDEX "DisputePackage_resend_of_idx" ON "DisputePackage"("resend_of_attempt_id");

-- Once a send of this dispute is in progress, uncertain or done, no new initial package. A resend is the only
-- second email, and only by begin_dispute_send's resend rules.
CREATE FUNCTION dispute_package_after_send_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.kind = 'initial' AND EXISTS (
    SELECT 1 FROM "DisputeSendAttempt" a
    WHERE a.communication_id = NEW.communication_id AND a.state IN ('sending', 'outcome_unknown', 'submitted')
  ) THEN
    RAISE EXCEPTION 'This dispute was already sent, or its send is in progress or uncertain.';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER dispute_package_after_send_guard BEFORE INSERT ON "DisputePackage"
  FOR EACH ROW EXECUTE FUNCTION dispute_package_after_send_guard();

-- ---------------------------------------------------------------------------
-- 3. Material, openness and state with sends.
-- ---------------------------------------------------------------------------
-- A package's material from a draft version: the version with the package's choices, and for a resend the
-- "Resent: " subject and the attempt it resends. The same JSON as D3a-2 for an initial package.
CREATE FUNCTION dispute_package_version_material(p_package uuid, p_version uuid) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE WHEN p.kind = 'resend' AND m IS NOT NULL
              THEN m || jsonb_build_object('subject', 'Resent: ' || (m->>'subject'), 'resend_of_attempt_id', p.resend_of_attempt_id)
              ELSE m END
  FROM "DisputePackage" p
  CROSS JOIN LATERAL (SELECT dispute_version_material(p_version, p.choices) AS m) x
  WHERE p.id = p_package
$$;

CREATE OR REPLACE FUNCTION dispute_package_material(p_package uuid) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT dispute_package_version_material(p.id, p.draft_version_id) FROM "DisputePackage" p WHERE p.id = p_package
$$;

CREATE FUNCTION dispute_package_material_matches(p_package uuid, p_version uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(dispute_material_sha(dispute_package_version_material(p.id, p_version)) = p.material_sha256, false)
  FROM "DisputePackage" p WHERE p.id = p_package
$$;

-- A 'sending' attempt older than 5 minutes is read as outcome_unknown: the process that started it is gone.
CREATE FUNCTION dispute_attempt_effective_state(p_state text, p_started timestamptz, p_at timestamptz) RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE WHEN p_state = 'sending' AND p_at >= p_started + interval '5 minutes' THEN 'outcome_unknown' ELSE p_state END
$$;

-- The logical submission already wrote its finding history (FindingSubmission rows).
CREATE FUNCTION dispute_submission_written(p_customer uuid, p_submission uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (SELECT 1 FROM "FindingSubmission" s WHERE s.customer_id = p_customer AND s.submission_id = p_submission)
$$;

-- Authorization hold (3.10): the customer's latest authorization is not current, or it no longer covers the
-- invoice's carrier. No email to the carrier while it lasts.
CREATE FUNCTION dispute_authorization_hold(p_customer uuid, p_invoice uuid, p_at timestamptz) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(
    (s->>'state') IS DISTINCT FROM 'current'
    OR NOT COALESCE((s->'covers') ? (current_approval(p_customer, p_invoice)->>'party_id'), false),
    true)
  FROM (SELECT customer_authorization_state(p_customer, p_at) AS s) x
$$;

-- Open: not lapsed, withdrawn, declined or changes-requested, and no send of it started that did not fail.
-- A package being sent, uncertain or sent is never lapsed: the send moving its findings to disputed must not
-- lapse the package that sent them (the D3a-2 self-lapse).
CREATE OR REPLACE FUNCTION dispute_package_open(p_package uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT NOT EXISTS (SELECT 1 FROM "DisputePackageLapse" x WHERE x.package_id = p_package)
     AND NOT EXISTS (SELECT 1 FROM "DisputePackageWithdrawal" x WHERE x.package_id = p_package)
     AND NOT EXISTS (SELECT 1 FROM "DisputePackageDecline" x WHERE x.package_id = p_package)
     AND NOT EXISTS (SELECT 1 FROM "DisputePackageChangeRequest" x WHERE x.package_id = p_package)
     AND NOT EXISTS (SELECT 1 FROM "DisputeSendAttempt" a WHERE a.package_id = p_package AND a.state <> 'failed')
$$;

-- As in D3a-2, comparing through dispute_package_material_matches so a resend package compares as a resend.
CREATE OR REPLACE FUNCTION dispute_lapse_on_draft_event() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.communication_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF NEW.outcome = 'withdrawn' THEN
    PERFORM lapse_dispute_packages(ARRAY(
      SELECT p.id FROM "DisputePackage" p WHERE p.communication_id = NEW.communication_id
    ), 'draft_withdrawn', NEW.reason_code);
  ELSIF NEW.outcome = 'created' THEN
    PERFORM lapse_dispute_packages(ARRAY(
      SELECT p.id FROM "DisputePackage" p
      WHERE p.communication_id = NEW.communication_id AND p.draft_version_id <> NEW.version_id
        AND dispute_package_open(p.id)
        AND dispute_package_material_matches(p.id, NEW.version_id) IS NOT TRUE
    ), 'material_changed', NULL);
  END IF;
  RETURN NULL;
END;
$$;

-- The one reader, as in D3a-2, with the send on top: submitted (any attempt of the package), then the latest
-- attempt that did not fail (sending, or outcome_unknown, a stale 'sending' included). A withdrawal after the
-- send began keeps the send's state; the withdrawal shows beside it.
CREATE OR REPLACE FUNCTION dispute_package_state(p_package uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  p "DisputePackage"%ROWTYPE;
  v_approval "DisputePackageApproval"%ROWTYPE;
  v_lapse "DisputePackageLapse"%ROWTYPE;
  v_attempt "DisputeSendAttempt"%ROWTYPE;
  v_attempt_state text;
  v_valid_until date;
  v_expires timestamptz;
  v_auth text;
  v_status jsonb;
  v_waiting boolean := false;
  v_state text;
  v_hold boolean;
BEGIN
  IF p_at IS NULL THEN
    RAISE EXCEPTION 'The package state needs a moment.';
  END IF;
  SELECT * INTO p FROM "DisputePackage" WHERE id = p_package;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_approval FROM "DisputePackageApproval" WHERE package_id = p.id;
  SELECT * INTO v_lapse FROM "DisputePackageLapse" WHERE package_id = p.id;
  SELECT * INTO v_attempt FROM "DisputeSendAttempt" a WHERE a.package_id = p.id AND a.state <> 'failed'
  ORDER BY (a.state = 'submitted') DESC, a.started_at DESC, a.id DESC LIMIT 1;
  v_attempt_state := CASE WHEN v_attempt.id IS NOT NULL
                          THEN dispute_attempt_effective_state(v_attempt.state, v_attempt.started_at, p_at) END;
  SELECT valid_until INTO v_valid_until FROM "CustomerAuthorization" WHERE id = p.authorization_id;
  v_expires := LEAST(
    COALESCE(v_approval.at, p.prepared_at) + interval '30 days',
    ((v_valid_until + 1)::timestamp AT TIME ZONE 'America/New_York'),
    p.deadline_cutoff_at
  );
  v_auth := dispute_authorization_state(p.authorization_id, p_at)->>'state';
  v_hold := dispute_authorization_hold(p.customer_id, p.invoice_id, p_at);
  v_state := CASE
    WHEN v_attempt_state IS NOT NULL THEN v_attempt_state
    WHEN EXISTS (SELECT 1 FROM "DisputePackageWithdrawal" w WHERE w.package_id = p.id) THEN 'withdrawn'
    WHEN EXISTS (SELECT 1 FROM "DisputePackageDecline" d WHERE d.package_id = p.id) THEN 'declined'
    WHEN EXISTS (SELECT 1 FROM "DisputePackageChangeRequest" r WHERE r.package_id = p.id) THEN 'changes_requested'
    WHEN v_lapse.id IS NOT NULL THEN 'lapsed'
    WHEN p_at >= v_expires THEN 'expired'
    WHEN v_auth IS DISTINCT FROM 'current' THEN 'on_hold'
    WHEN v_approval.id IS NOT NULL THEN 'approved'
    ELSE 'awaiting_approval'
  END;
  IF v_state IN ('approved', 'awaiting_approval', 'on_hold') THEN
    v_status := dispute_draft_status(p.customer_id, p.invoice_id, p.template_version);
    v_waiting := (v_status->>'state') IS DISTINCT FROM 'available'
      OR (v_status->>'version_id')::uuid IS DISTINCT FROM p.draft_version_id
         AND dispute_package_material_matches(p.id, (v_status->>'version_id')::uuid) IS NOT TRUE;
  END IF;
  RETURN jsonb_build_object(
    'state', v_state,
    'waiting_for_checks', v_waiting,
    'expires_at', v_expires,
    'authorization_state', v_auth,
    'lapse_reason', v_lapse.reason,
    'lapse_detail', v_lapse.detail,
    'lapsed_at', v_lapse.at,
    'approved_at', v_approval.at,
    'kind', p.kind,
    'hold', v_hold,
    'attempt_id', v_attempt.id,
    'attempt_started_at', v_attempt.started_at,
    'submission_written', CASE WHEN v_attempt.id IS NOT NULL THEN dispute_submission_written(p.customer_id, v_attempt.submission_id) ELSE false END
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. No finding moves while its send is live (3.8). A finding is "live" while it sits in a package with an
--    attempt in sending or outcome_unknown whose logical submission has not written its history. Separate
--    SECURITY DEFINER triggers, so they bind every writer, the definer functions and the owner included
--    (finding_status_guard exempts the send writer's owner, and set_finding_authorization changes no status).
-- ---------------------------------------------------------------------------
CREATE FUNCTION dispute_finding_send_live(p_status uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM "DisputePackageFinding" f
    JOIN "DisputeSendAttempt" a ON a.package_id = f.package_id
    WHERE f.finding_status_id = p_status AND a.state IN ('sending', 'outcome_unknown')
      AND dispute_submission_written(a.customer_id, a.submission_id) IS NOT TRUE
  )
$$;

CREATE FUNCTION dispute_send_live_status_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status AND dispute_finding_send_live(OLD.id) THEN
    RAISE EXCEPTION 'This finding is in a dispute email being sent, or whose send is uncertain. Settle the send first.';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER dispute_send_live_guard BEFORE UPDATE OF status ON "FindingStatus"
  FOR EACH ROW EXECUTE FUNCTION dispute_send_live_status_guard();

-- Reauthorization (set_finding_authorization, also called by approve_finding) writes a FindingAuthorization row.
CREATE FUNCTION dispute_send_live_authorization_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF dispute_finding_send_live(NEW.finding_status_id) THEN
    RAISE EXCEPTION 'This finding is in a dispute email being sent, or whose send is uncertain. Settle the send first.';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER dispute_send_live_guard BEFORE INSERT ON "FindingAuthorization"
  FOR EACH ROW EXECUTE FUNCTION dispute_send_live_authorization_guard();

-- ---------------------------------------------------------------------------
-- 5. record_finding_send split (3.8): its per-finding rules move to finding_send_checks, unchanged, so the gate
--    and the owner-only record_finding_send run the same rules. The New York day comes from the caller's moment
--    (record_finding_send passes now(), as before; the gate passes its clock read after the locks).
-- ---------------------------------------------------------------------------
CREATE FUNCTION finding_send_checks(p_customer uuid, p_status uuid, p_at timestamptz) RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_invoice uuid;
  v_convention text;
  v_run uuid;
  v_records jsonb;
  v_rows jsonb;
  v_today date;
  v_finding record;
  v_found boolean := false;
  v_party text;
  v_config jsonb;
BEGIN
  IF p_at IS NULL THEN
    RAISE EXCEPTION 'The send checks need a moment.';
  END IF;
  SELECT invoice_id, approved_convention INTO v_invoice, v_convention
  FROM "FindingStatus" WHERE id = p_status AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That finding status was not found.';
  END IF;
  -- current means the latest finished run is fresh, money-v1, and finds the authorized claim.
  IF authorization_state(p_customer, p_status, v_convention) IS DISTINCT FROM 'current' THEN
    RAISE EXCEPTION 'This finding no longer matches the authorized claim.';
  END IF;
  IF current_authorization_id(p_status) IS NULL THEN
    RAISE EXCEPTION 'This finding no longer matches the authorized claim.';
  END IF;
  IF invoice_is_approved(p_customer, v_invoice) IS NOT TRUE THEN
    RAISE EXCEPTION 'That invoice is not approved.';
  END IF;

  SELECT id, page_records INTO v_run, v_records
  FROM "ProcessingRun"
  WHERE customer_id = p_customer AND kind = 'rules' AND finished_at IS NOT NULL
  ORDER BY finished_at DESC, id DESC
  LIMIT 1;

  v_today := (p_at AT TIME ZONE 'America/New_York')::date;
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
END;
$$;

-- Same rules and messages in the same order as before; no application role may run it (revoked in
-- 20261209120000_delivery_record). Kept for the owner's hand corrections and the existing tests.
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
  IF v_status = 'disputed' AND v_sent IS NOT DISTINCT FROM v_current THEN
    RAISE EXCEPTION 'This finding was already sent with this authorization.';
  END IF;
  PERFORM finding_send_checks(p_customer, p_status, now());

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

-- The finding history of one logical submission, written once: when its first attempt becomes submitted, or
-- when staff confirm the submission from the reference alone. Each finding of the package gets FindingSubmission
-- (the package's authorization for it), status disputed and FindingDelivery (email, the recipient, the New York
-- day the attempt started, the TM reference and SES message id). Returns false, writing nothing, when the
-- submission already wrote its history. FindingSubmission is written before the status moves, so the live-send
-- guard sees the submission as written.
CREATE FUNCTION write_finding_send(p_customer uuid, p_submission uuid, p_attempt uuid, p_sub text, p_name text) RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  a "DisputeSendAttempt"%ROWTYPE;
  p "DisputePackage"%ROWTYPE;
  f record;
  v_fs uuid;
  v_reference text;
BEGIN
  IF dispute_submission_written(p_customer, p_submission) THEN
    RETURN false;
  END IF;
  IF p_attempt IS NOT NULL THEN
    SELECT * INTO a FROM "DisputeSendAttempt" WHERE id = p_attempt AND customer_id = p_customer AND submission_id = p_submission;
  ELSE
    SELECT * INTO a FROM "DisputeSendAttempt"
    WHERE customer_id = p_customer AND submission_id = p_submission AND resend_of_attempt_id IS NULL
    ORDER BY started_at, id LIMIT 1;
  END IF;
  IF a.id IS NULL THEN
    RAISE EXCEPTION 'That send was not found.';
  END IF;
  SELECT * INTO p FROM "DisputePackage" WHERE id = a.package_id;
  v_reference := p.reference || CASE WHEN a.ses_message_id IS NOT NULL THEN ' (SES ' || a.ses_message_id || ')' ELSE '' END;
  FOR f IN
    SELECT pf.finding_status_id, pf.authorization_id, s.status, s.invoice_id
    FROM "DisputePackageFinding" pf
    JOIN "FindingStatus" s ON s.id = pf.finding_status_id
    WHERE pf.package_id = p.id
    ORDER BY pf.finding_status_id
    FOR UPDATE OF s
  LOOP
    IF f.status IS DISTINCT FROM 'approved' THEN
      RAISE EXCEPTION 'A finding in this email is no longer approved (%).', f.status;
    END IF;
    INSERT INTO "FindingSubmission" (customer_id, finding_status_id, submission_id, authorization_id, sent_by, sent_by_name)
    VALUES (p_customer, f.finding_status_id, p_submission, f.authorization_id, btrim(p_sub), btrim(p_name))
    RETURNING id INTO v_fs;
    UPDATE "FindingStatus"
    SET status = 'disputed', submission_id = p_submission, sent_authorization_id = f.authorization_id
    WHERE id = f.finding_status_id AND customer_id = p_customer;
    INSERT INTO "FindingDelivery" (
      customer_id, finding_status_id, finding_submission_id, channel, recipient, sent_on, reference, note,
      corrects_id, recorded_by, recorded_by_name
    ) VALUES (
      p_customer, f.finding_status_id, v_fs, 'email', a.recipient_email,
      (a.started_at AT TIME ZONE 'America/New_York')::date, v_reference, NULL, NULL, btrim(p_sub), btrim(p_name)
    );
    INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
    VALUES (p_customer, btrim(p_name), 'finding_status', jsonb_build_object(
      'finding_status_id', f.finding_status_id, 'invoice_id', f.invoice_id, 'from', 'approved', 'to', 'disputed',
      'submission_id', p_submission, 'attempt_id', a.id, 'reference', p.reference
    ));
  END LOOP;
  RETURN true;
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. The gate (3.6). Each raises on the first failing row; the caller holds the 3.5 locks and passes the one
--    clock_timestamp() it read after them. p_hashes: [{ id, sha256 }] for each of the package's attachments, as
--    the app read the pinned version back from S3 just now. p_template: the template this build writes with.
-- ---------------------------------------------------------------------------
-- Company names compare case-blind, ignoring punctuation and spacing: "ACME, Inc." equals "Acme Inc".
CREATE FUNCTION dispute_party_name_norm(p_value text) RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT btrim(regexp_replace(lower(COALESCE(p_value, '')), '[^a-z0-9]+', ' ', 'g'))
$$;

CREATE FUNCTION dispute_template_number(p_template text) RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT ((regexp_match(COALESCE(p_template, ''), '-v([0-9]{1,6})$'))[1])::integer
$$;

CREATE FUNCTION dispute_common_checks(p_package uuid, p_at timestamptz, p_hashes jsonb, p_template text) RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  p "DisputePackage"%ROWTYPE;
  v_auth jsonb;
  v_party text;
  v_config jsonb;
  v_kind text;
  v_legal "CustomerLegalName"%ROWTYPE;
  v_billed text;
  v_biller uuid;
  v_rep jsonb;
  v_state jsonb;
  v_approval "DisputePackageApproval"%ROWTYPE;
  v_expected jsonb;
  v_given jsonb;
  v_newest integer;
BEGIN
  IF p_at IS NULL THEN
    RAISE EXCEPTION 'The send checks need a moment.';
  END IF;
  SELECT * INTO p FROM "DisputePackage" WHERE id = p_package;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That package was not found.';
  END IF;

  -- Customer may dispute.
  IF customer_may_dispute(p.customer_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'This customer cannot dispute yet.';
  END IF;

  -- Authorization: the package's, current now, covering the carrier, as the settings also say. A hold (3.10).
  v_party := current_approval(p.customer_id, p.invoice_id)->>'party_id';
  v_auth := dispute_authorization_state(p.authorization_id, p_at);
  IF (v_auth->>'state') IS DISTINCT FROM 'current' OR p.authorization_id IS DISTINCT FROM customer_authorization_id(p.customer_id)
     OR dispute_authorization_hold(p.customer_id, p.invoice_id, p_at) IS NOT FALSE THEN
    RAISE EXCEPTION 'On hold: the customer''s authorization is not current. Nothing can be sent to the carrier.';
  END IF;
  SELECT config INTO v_config FROM "CustomerConfigVersion" WHERE customer_id = p.customer_id ORDER BY version DESC LIMIT 1;
  IF v_party IS NULL OR NOT COALESCE((v_auth->'covers') ? v_party, false)
     OR NOT COALESCE((v_config->'authorization'->'covers') ? v_party, false) THEN
    RAISE EXCEPTION 'The customer''s authorization does not cover this carrier.';
  END IF;

  -- Carrier: pursued, not do-not-pursue, an ocean carrier or NVOCC.
  v_kind := v_config->'billing_party_kinds'->>v_party;
  IF NOT COALESCE((v_config->'billing_parties'->'pursue') ? v_party, false)
     OR COALESCE((v_config->'billing_parties'->'do_not_pursue') ? v_party, false) THEN
    RAISE EXCEPTION 'That billing party is not pursued in the current settings.';
  END IF;
  IF (v_kind IN ('ocean_carrier', 'nvocc')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Disputes go to ocean carriers and NVOCCs only.';
  END IF;

  -- Legal name: current, the package's, and the invoice's billed party is that name or an alias.
  SELECT * INTO v_legal FROM "CustomerLegalName" WHERE id = customer_legal_name_id(p.customer_id);
  IF v_legal.id IS NULL OR v_legal.id IS DISTINCT FROM p.legal_name_id THEN
    RAISE EXCEPTION 'The customer''s legal name changed. Prepare the email again.';
  END IF;
  SELECT billed_party INTO v_billed FROM "Invoice" WHERE id = p.invoice_id AND customer_id = p.customer_id;
  IF dispute_party_name_norm(v_billed) = '' OR NOT (
    dispute_party_name_norm(v_billed) = dispute_party_name_norm(v_legal.legal_name)
    OR EXISTS (SELECT 1 FROM unnest(v_legal.aliases) x WHERE dispute_party_name_norm(x) = dispute_party_name_norm(v_billed))
  ) THEN
    RAISE EXCEPTION 'The invoice is billed to "%", which is not the customer''s legal name or an alias on file.', left(v_billed, 200);
  END IF;

  -- Carrier representation for this customer, carrier and email; customer registration needs customer evidence.
  SELECT id INTO v_biller FROM "Biller" WHERE customer_id = p.customer_id AND party_id = v_party;
  v_rep := carrier_representation_state(p.customer_id, v_biller, 'email');
  IF v_biller IS NULL OR (v_rep->>'state') IS DISTINCT FROM 'accepted'
     OR ((v_rep->>'requirement') = 'customer_registration' AND (v_rep->>'evidence_scope') IS DISTINCT FROM 'customer_specific') THEN
    RAISE EXCEPTION 'This carrier has not accepted Tidemark representing this customer by email. Record its confirmation first.';
  END IF;

  -- Recipient: email, and the contact or choice it came from still current. (Bounces arrive with D3a-4.)
  IF p.channel IS DISTINCT FROM 'email' THEN
    RAISE EXCEPTION 'Tidemark sends by email only.';
  END IF;
  IF p.recipient_contact_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "CarrierDisputeContact" c WHERE c.id = p.recipient_contact_id AND NOT c.retired
      AND NOT EXISTS (SELECT 1 FROM "CarrierDisputeContact" n WHERE n.supersedes_id = c.id)
  ) THEN
    RAISE EXCEPTION 'The recipient contact changed. Prepare the email again.';
  END IF;
  IF p.recipient_selection_id IS NOT NULL AND (
    EXISTS (SELECT 1 FROM "DisputeRecipientSelection" n WHERE n.supersedes_id = p.recipient_selection_id)
    OR EXISTS (
      SELECT 1 FROM "DisputeRecipientSelection" s
      WHERE s.id = p.recipient_selection_id AND s.contact_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM "CarrierDisputeContact" c WHERE c.id = s.contact_id AND NOT c.retired
          AND NOT EXISTS (SELECT 1 FROM "CarrierDisputeContact" n WHERE n.supersedes_id = c.id)
      )
    )
  ) THEN
    RAISE EXCEPTION 'The recipient changed. Prepare the email again.';
  END IF;

  -- Attachments: the hashes the app read back now equal the pinned copies', one for each.
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', a.id, 'sha256', a.copy_sha256) ORDER BY a.id), '[]'::jsonb)
  INTO v_expected FROM "DisputePackageAttachment" a WHERE a.package_id = p.id;
  IF jsonb_typeof(p_hashes) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'A file in this email does not match its pinned copy. Nothing was sent.';
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', (x->>'id')::uuid, 'sha256', x->>'sha256') ORDER BY (x->>'id')::uuid), '[]'::jsonb)
  INTO v_given FROM jsonb_array_elements(p_hashes) x;
  IF v_given IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'A file in this email does not match its pinned copy. Nothing was sent.';
  END IF;

  -- Deadline: late disputes are blocked.
  IF p.deadline_cutoff_at IS NOT NULL AND p_at >= p.deadline_cutoff_at THEN
    RAISE EXCEPTION 'The dispute window has passed. Late disputes are not sent.';
  END IF;

  -- Approved by an approver who is still active, and nothing ended the package.
  v_state := dispute_package_state(p.id, p_at);
  SELECT * INTO v_approval FROM "DisputePackageApproval" WHERE package_id = p.id;
  IF (v_state->>'state') IS DISTINCT FROM 'approved' THEN
    RAISE EXCEPTION 'This email is not approved for sending (%).', replace(COALESCE(v_state->>'state', 'unknown'), '_', ' ');
  END IF;
  IF v_approval.id IS NULL OR dispute_approver_active(p.customer_id, v_approval.portal_user_id, p_at) IS NOT TRUE
     OR EXISTS (SELECT 1 FROM "DisputeApproverRemoval" r WHERE r.approver_id = v_approval.approver_id) THEN
    RAISE EXCEPTION 'The person who approved this email is no longer an active approver.';
  END IF;
  -- A withdrawal after an earlier send of this dispute stops every later email to the carrier.
  IF EXISTS (
    SELECT 1 FROM "DisputePackageWithdrawal" w JOIN "DisputePackage" o ON o.id = w.package_id
    WHERE o.communication_id = p.communication_id AND w.after_send_started
  ) THEN
    RAISE EXCEPTION 'The customer withdrew this dispute. Nothing more is sent to the carrier.';
  END IF;

  -- No template downgrade: the package's template is this build's and the newest any draft of the customer used.
  SELECT max(dispute_template_number(v.template_version)) INTO v_newest FROM "DisputeDraftVersion" v WHERE v.customer_id = p.customer_id;
  IF p_template IS DISTINCT FROM p.template_version OR dispute_template_number(p.template_version) IS NULL
     OR dispute_template_number(p.template_version) < COALESCE(v_newest, 0) THEN
    RAISE EXCEPTION 'This email was written with another template version than this build. Reload after the deploy.';
  END IF;
END;
$$;

-- Common checks plus the first-send rules. A D3a resend uses these too: an uncertain attempt never wrote its
-- findings' history, so they are still unsent.
CREATE FUNCTION dispute_initial_send_checks(p_package uuid, p_at timestamptz, p_hashes jsonb, p_template text) RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  p "DisputePackage"%ROWTYPE;
  v_status jsonb;
  f record;
BEGIN
  PERFORM dispute_common_checks(p_package, p_at, p_hashes, p_template);
  SELECT * INTO p FROM "DisputePackage" WHERE id = p_package;

  IF invoice_is_approved(p.customer_id, p.invoice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'That invoice is not approved.';
  END IF;
  IF invoice_replaced(p.invoice_id) IS NOT FALSE THEN
    RAISE EXCEPTION 'That invoice was replaced.';
  END IF;
  IF invoice_set_aside_id(p.invoice_id) IS NOT NULL THEN
    RAISE EXCEPTION 'That invoice was set aside.';
  END IF;
  IF invoice_reread_open(p.invoice_id) IS NOT FALSE THEN
    RAISE EXCEPTION 'That invoice is being read again.';
  END IF;

  -- The latest checks give a current draft, written with this template, whose material is the package's.
  v_status := dispute_draft_status(p.customer_id, p.invoice_id, p.template_version);
  IF (v_status->>'state') IS DISTINCT FROM 'available'
     OR dispute_package_material_matches(p.id, (v_status->>'version_id')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'The latest checks changed this email or are not ready yet. Nothing was sent.';
  END IF;

  -- Every finding approved, its authorization the package's and current, never sent, and every send rule.
  FOR f IN
    SELECT pf.finding_status_id, pf.authorization_id, s.status, s.sent_authorization_id
    FROM "DisputePackageFinding" pf JOIN "FindingStatus" s ON s.id = pf.finding_status_id
    WHERE pf.package_id = p.id ORDER BY pf.finding_status_id
  LOOP
    IF f.status IS DISTINCT FROM 'approved' THEN
      RAISE EXCEPTION 'A finding in this email is no longer approved.';
    END IF;
    IF f.sent_authorization_id IS NOT NULL OR EXISTS (
      SELECT 1 FROM "FindingSubmission" fs WHERE fs.finding_status_id = f.finding_status_id AND fs.customer_id = p.customer_id
    ) THEN
      RAISE EXCEPTION 'A finding in this email was already sent.';
    END IF;
    IF current_authorization_id(f.finding_status_id) IS DISTINCT FROM f.authorization_id THEN
      RAISE EXCEPTION 'A finding in this email was authorized again. Prepare the email again.';
    END IF;
    PERFORM finding_send_checks(p.customer_id, f.finding_status_id, p_at);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM "DisputePackageFinding" WHERE package_id = p.id) THEN
    RAISE EXCEPTION 'This email has no findings.';
  END IF;
END;
$$;

-- Follow-ups (D3b) use the common checks only; an already-sent finding does not refuse them.
CREATE FUNCTION dispute_followup_checks(p_package uuid, p_at timestamptz, p_hashes jsonb, p_template text) RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM dispute_common_checks(p_package, p_at, p_hashes, p_template);
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. Sending (3.7). Every function locks in the 3.5 order (customer, invoice, communication, finding statuses)
--    through dispute_send_locks, then reads clock_timestamp() once.
-- ---------------------------------------------------------------------------
CREATE FUNCTION dispute_send_locks(p_customer uuid, p_package uuid) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  p "DisputePackage"%ROWTYPE;
  v_statuses uuid[];
BEGIN
  SELECT * INTO p FROM "DisputePackage" WHERE id = p_package AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That package was not found.';
  END IF;
  SELECT COALESCE(array_agg(finding_status_id ORDER BY finding_status_id), '{}') INTO v_statuses
  FROM "DisputePackageFinding" WHERE package_id = p.id;
  IF dispute_package_locks(p.customer_id, p.invoice_id, v_statuses) IS DISTINCT FROM p.communication_id THEN
    RAISE EXCEPTION 'That package was not found.';
  END IF;
END;
$$;

CREATE FUNCTION dispute_resend_statement() RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT 'This email may already have reached the carrier. Sending again may create a duplicate dispute.'::text
$$;

-- Whether an original attempt may be resent at p_at: uncertain for at least 24 hours, its submission not yet
-- written, and not resent before. Null when it may; otherwise the reason.
CREATE FUNCTION dispute_resend_refusal(p_attempt uuid, p_at timestamptz) RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  a "DisputeSendAttempt"%ROWTYPE;
BEGIN
  SELECT * INTO a FROM "DisputeSendAttempt" WHERE id = p_attempt;
  IF NOT FOUND THEN
    RETURN 'That send was not found.';
  END IF;
  IF a.resend_of_attempt_id IS NOT NULL THEN
    RETURN 'A resend cannot be resent.';
  END IF;
  IF dispute_attempt_effective_state(a.state, a.started_at, p_at) IS DISTINCT FROM 'outcome_unknown' THEN
    RETURN 'Only a send whose outcome is uncertain can be resent.';
  END IF;
  IF dispute_submission_written(a.customer_id, a.submission_id) THEN
    RETURN 'This dispute was already confirmed as sent.';
  END IF;
  IF p_at < a.started_at + interval '24 hours' THEN
    RETURN 'A resend is possible 24 hours after the first send started. Keep searching audits@ meanwhile.';
  END IF;
  IF EXISTS (SELECT 1 FROM "DisputeSendAttempt" r WHERE r.resend_of_attempt_id = a.id) THEN
    RETURN 'This send was already resent once.';
  END IF;
  RETURN NULL;
END;
$$;

-- Gate, freeze, lock and commit one attempt. The app stored the email's bytes at p_mime_key first and calls SES
-- only after this commits. p_resend_of names the uncertain attempt a resend package resends, else null.
CREATE FUNCTION begin_dispute_send(
  p_attempt uuid,
  p_customer uuid,
  p_package uuid,
  p_resend_of uuid,
  p_mime_key text,
  p_mime_version_id text,
  p_mime_sha256 text,
  p_mime_bytes integer,
  p_hashes jsonb,
  p_template text,
  p_sub text,
  p_name text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  p "DisputePackage"%ROWTYPE;
  o "DisputeSendAttempt"%ROWTYPE;
  v_now timestamptz;
  v_submission uuid;
  v_refusal text;
  v_event uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  IF p_attempt IS NULL THEN
    RAISE EXCEPTION 'The send needs an id.';
  END IF;
  PERFORM dispute_send_locks(p_customer, p_package);
  v_now := clock_timestamp();
  SELECT * INTO p FROM "DisputePackage" WHERE id = p_package;

  -- The attempt rule: no live attempt, or the resend conditions.
  IF p.kind = 'initial' THEN
    IF p_resend_of IS NOT NULL THEN
      RAISE EXCEPTION 'Only a resend package can resend.';
    END IF;
    IF EXISTS (SELECT 1 FROM "DisputeSendAttempt" a WHERE a.communication_id = p.communication_id
               AND a.state IN ('sending', 'outcome_unknown', 'submitted')) THEN
      RAISE EXCEPTION 'This dispute was already sent, or its send is in progress or uncertain.';
    END IF;
  ELSE
    IF p_resend_of IS NULL OR p_resend_of IS DISTINCT FROM p.resend_of_attempt_id THEN
      RAISE EXCEPTION 'This resend package resends another send.';
    END IF;
    SELECT * INTO o FROM "DisputeSendAttempt" WHERE id = p_resend_of AND customer_id = p_customer FOR UPDATE;
    IF o.id IS NULL OR o.communication_id IS DISTINCT FROM p.communication_id OR o.package_id IS DISTINCT FROM p.root_package_id THEN
      RAISE EXCEPTION 'This resend package resends another send.';
    END IF;
    v_refusal := dispute_resend_refusal(o.id, v_now);
    IF v_refusal IS NOT NULL THEN
      RAISE EXCEPTION '%', v_refusal;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM "DisputeResendAcknowledgment" k WHERE k.attempt_id = o.id) THEN
      RAISE EXCEPTION 'Acknowledge the duplicate risk before resending.';
    END IF;
    -- A stale 'sending' original is recorded as what it reads as.
    IF o.state = 'sending' THEN
      UPDATE "DisputeSendAttempt" SET state = 'outcome_unknown', finished_at = v_now, error_code = 'stale',
        error_text = 'No result was recorded within 5 minutes.'
      WHERE id = o.id;
    END IF;
  END IF;

  PERFORM dispute_initial_send_checks(p.id, v_now, p_hashes, p_template);

  IF p_mime_key IS DISTINCT FROM 'disputes/sent/' || p_attempt::text || '.eml'
     OR p_mime_version_id IS NULL OR p_mime_sha256 IS NULL OR p_mime_bytes IS NULL THEN
    RAISE EXCEPTION 'The stored email is missing. Nothing was sent.';
  END IF;

  IF p.kind = 'resend' THEN
    v_submission := o.submission_id;
  ELSE
    INSERT INTO "Submission" (customer_id) VALUES (p_customer) RETURNING id INTO v_submission;
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_send_started', jsonb_build_object(
    'attempt_id', p_attempt, 'package_id', p.id, 'invoice_id', p.invoice_id, 'reference', p.reference,
    'submission_id', v_submission, 'resend_of_attempt_id', p_resend_of, 'recipient', p.recipient_email,
    'mime_key', p_mime_key, 'mime_version_id', p_mime_version_id, 'mime_sha256', p_mime_sha256, 'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeSendAttempt" (
    id, customer_id, invoice_id, communication_id, package_id, submission_id, resend_of_attempt_id, recipient_email,
    mime_key, mime_version_id, mime_sha256, mime_bytes, state, started_by_sub, started_by_name, started_at, audit_event_id
  ) VALUES (
    p_attempt, p_customer, p.invoice_id, p.communication_id, p.id, v_submission, p_resend_of, p.recipient_email,
    p_mime_key, p_mime_version_id, p_mime_sha256, p_mime_bytes, 'sending', btrim(p_sub), btrim(p_name), v_now, v_event
  );
  RETURN jsonb_build_object('attempt_id', p_attempt, 'reference', p.reference, 'submission_id', v_submission,
                            'recipient_email', p.recipient_email, 'started_at', v_now);
END;
$$;

-- Records what SES said, once. accepted: submitted, and the submission's finding history if not yet written.
-- rejected: failed (SES refused it for certain; staff may send again with the same approval). unknown:
-- outcome_unknown. Called again with the same outcome it changes nothing; it never calls SES and never settles
-- an uncertain attempt as not sent. Returns the attempt's state.
CREATE FUNCTION record_dispute_send_result(
  p_attempt uuid,
  p_customer uuid,
  p_outcome text,
  p_ses_message_id text,
  p_error_code text,
  p_error_text text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  a "DisputeSendAttempt"%ROWTYPE;
  v_now timestamptz;
  v_id text := NULLIF(btrim(COALESCE(p_ses_message_id, '')), '');
  v_new text;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('accepted', 'rejected', 'unknown') THEN
    RAISE EXCEPTION 'That send outcome is not known.';
  END IF;
  IF p_outcome = 'accepted' AND (v_id IS NULL OR char_length(v_id) > 500) THEN
    RAISE EXCEPTION 'An accepted send needs SES''s message id.';
  END IF;
  SELECT * INTO a FROM "DisputeSendAttempt" WHERE id = p_attempt AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That send was not found.';
  END IF;
  PERFORM dispute_send_locks(p_customer, a.package_id);
  SELECT * INTO a FROM "DisputeSendAttempt" WHERE id = p_attempt FOR UPDATE;
  v_now := clock_timestamp();
  v_new := CASE p_outcome WHEN 'accepted' THEN 'submitted' WHEN 'rejected' THEN 'failed' ELSE 'outcome_unknown' END;

  IF a.state = 'submitted' OR (a.state = 'failed') OR (a.state = 'outcome_unknown' AND v_new <> 'submitted') THEN
    -- Already recorded. An SES id seen now for a submitted attempt with none is kept.
    IF a.state = 'submitted' AND v_new = 'submitted' AND a.ses_message_id IS NULL THEN
      UPDATE "DisputeSendAttempt" SET ses_message_id = v_id WHERE id = a.id;
    END IF;
    RETURN a.state;
  END IF;

  UPDATE "DisputeSendAttempt"
  SET state = v_new,
      ses_message_id = COALESCE(ses_message_id, v_id),
      finished_at = COALESCE(finished_at, v_now),
      error_code = CASE WHEN v_new = 'submitted' THEN error_code ELSE left(NULLIF(btrim(COALESCE(p_error_code, '')), ''), 100) END,
      error_text = CASE WHEN v_new = 'submitted' THEN error_text ELSE left(NULLIF(btrim(COALESCE(p_error_text, '')), ''), 500) END
  WHERE id = a.id;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, a.started_by_name, 'dispute_send_' || v_new, jsonb_build_object(
    'attempt_id', a.id, 'package_id', a.package_id, 'submission_id', a.submission_id, 'ses_message_id', v_id,
    'error_code', p_error_code
  ));
  IF v_new = 'submitted' THEN
    PERFORM write_finding_send(p_customer, a.submission_id, a.id, a.started_by_sub, a.started_by_name);
  END IF;
  RETURN v_new;
END;
$$;

-- The Message-ID header as staff copied it, with angle brackets. Null when it does not look like one.
CREATE FUNCTION dispute_message_id(p_value text) RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE WHEN v ~ '^[^<>@[:space:]]+@[^<>@[:space:]]+$' AND char_length(v) <= 900
                   AND char_length(split_part(v, '@', 1)) <= 500 THEN '<' || v || '>' END
  FROM (SELECT regexp_replace(btrim(COALESCE(p_value, '')), '^<(.*)>$', '\1') AS v) x
$$;

-- How many other attempts of an attempt's logical submission did not fail. 0: the attempt is the only send, so
-- only_attempt ties a found email to it; otherwise the Message-ID, the subject or the reference alone must. The
-- settle and the staff reader both count here, so the form offers what the settle accepts.
CREATE FUNCTION dispute_other_sends(p_attempt uuid) RETURNS integer
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT count(*)::integer FROM "DisputeSendAttempt" a
  JOIN "DisputeSendAttempt" x ON x.submission_id = a.submission_id AND x.id <> a.id AND x.state <> 'failed'
  WHERE a.id = p_attempt
$$;

-- Staff found the email in audits@ (3.7). Confirms one attempt with evidence tied to it, or, with the reference
-- alone, the logical submission only. There is no "not sent": a missing copy proves nothing.
CREATE FUNCTION settle_dispute_send(
  p_customer uuid,
  p_attempt uuid,
  p_basis text,
  p_observed_message_id text,
  p_found_in text,
  p_note text,
  p_sub text,
  p_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  a "DisputeSendAttempt"%ROWTYPE;
  v_now timestamptz;
  v_effective text;
  v_others integer;
  v_observed text;
  v_note text;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  IF p_basis IS NULL OR p_basis NOT IN ('message_id', 'subject', 'only_attempt', 'reference_only') THEN
    RAISE EXCEPTION 'Say what ties the email you found to this send.';
  END IF;
  IF p_found_in IS NULL OR p_found_in NOT IN ('bcc_copy', 'carrier_email') THEN
    RAISE EXCEPTION 'Say where you found it: the copy in audits@ or a carrier email.';
  END IF;
  v_note := dispute_staff_text(p_note, 0, 1000, 'Keep the note to 3 to 1,000 characters.');
  IF v_note IS NOT NULL AND char_length(v_note) < 3 THEN
    RAISE EXCEPTION 'Keep the note to 3 to 1,000 characters.';
  END IF;
  IF NULLIF(btrim(COALESCE(p_observed_message_id, '')), '') IS NOT NULL THEN
    v_observed := dispute_message_id(p_observed_message_id);
    IF v_observed IS NULL THEN
      RAISE EXCEPTION 'Copy the Message-ID header as it appears, such as <0100018c...@us-east-2.amazonses.com>.';
    END IF;
  END IF;
  SELECT * INTO a FROM "DisputeSendAttempt" WHERE id = p_attempt AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That send was not found.';
  END IF;
  PERFORM dispute_send_locks(p_customer, a.package_id);
  SELECT * INTO a FROM "DisputeSendAttempt" WHERE id = p_attempt FOR UPDATE;
  v_now := clock_timestamp();
  v_effective := dispute_attempt_effective_state(a.state, a.started_at, v_now);
  IF v_effective = 'sending' THEN
    RAISE EXCEPTION 'This send is still in progress. Wait a few minutes.';
  END IF;
  IF v_effective = 'failed' THEN
    RAISE EXCEPTION 'SES refused this send, so it did not go out.';
  END IF;
  v_others := dispute_other_sends(a.id);

  IF p_basis = 'message_id' THEN
    IF v_observed IS NULL THEN
      RAISE EXCEPTION 'Copy the Message-ID header of the email you found.';
    END IF;
    IF a.ses_message_id IS NULL OR split_part(substr(v_observed, 2, char_length(v_observed) - 2), '@', 1) IS DISTINCT FROM a.ses_message_id THEN
      RAISE EXCEPTION 'That Message-ID is not this send''s. Check the other send, or confirm by subject.';
    END IF;
  ELSIF p_basis = 'subject' AND v_others = 0 THEN
    RAISE EXCEPTION 'This dispute was sent once. Confirm it as the only send.';
  ELSIF p_basis = 'only_attempt' AND v_others > 0 THEN
    RAISE EXCEPTION 'This dispute was sent twice. Use the Message-ID or the subject ("Resent: " or not) to say which one you found.';
  ELSIF p_basis = 'reference_only' AND v_others = 0 THEN
    RAISE EXCEPTION 'This dispute was sent once. Confirm it as the only send.';
  END IF;
  IF a.observed_message_id IS NOT NULL AND v_observed IS NOT NULL AND v_observed IS DISTINCT FROM a.observed_message_id
     AND p_basis <> 'reference_only' THEN
    RAISE EXCEPTION 'A different Message-ID is already recorded for this send.';
  END IF;

  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_send_settled', jsonb_build_object(
    'attempt_id', CASE WHEN p_basis = 'reference_only' THEN NULL ELSE a.id END, 'submission_id', a.submission_id,
    'basis', p_basis, 'found_in', p_found_in, 'observed_message_id', v_observed, 'note', v_note, 'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeSendEvidence" (customer_id, communication_id, submission_id, attempt_id, basis, found_in,
                                     observed_message_id, note, staff_sub, staff_name, at, audit_event_id, writer_xid)
  VALUES (p_customer, a.communication_id, a.submission_id, CASE WHEN p_basis = 'reference_only' THEN NULL ELSE a.id END,
          p_basis, p_found_in, v_observed, v_note, btrim(p_sub), btrim(p_name), v_now, v_event, pg_current_xact_id())
  RETURNING id INTO v_id;

  IF p_basis = 'reference_only' THEN
    PERFORM write_finding_send(p_customer, a.submission_id, NULL, p_sub, p_name);
  ELSE
    UPDATE "DisputeSendAttempt"
    SET state = 'submitted', finished_at = COALESCE(finished_at, v_now),
        observed_message_id = COALESCE(observed_message_id, v_observed)
    WHERE id = a.id AND (state <> 'submitted' OR (observed_message_id IS NULL AND v_observed IS NOT NULL));
    PERFORM write_finding_send(p_customer, a.submission_id, a.id, p_sub, p_name);
  END IF;
  RETURN v_id;
END;
$$;

-- Confirming a send after the authorization ended. dispute_needs_authorization (20261218120000) refuses
-- FindingSubmission and FindingDelivery once a customer from a sample audit is no longer authorized. A send that
-- began was authorized when it began (the gate checks customer_may_dispute under the locks), so its history may
-- still be written when staff confirm it: only inside the settle_dispute_send transaction that recorded the
-- evidence for that submission (writer_xid), for an attempt of that submission that did not fail, and only the
-- first row write_finding_send writes: one FindingSubmission per finding and submission, and one FindingDelivery
-- per FindingSubmission. So another writer in the same transaction (record_finding_delivery adding a second
-- delivery record, say) is still refused. Everything else stays refused, new sends and resends included (the gate).
CREATE FUNCTION dispute_settle_writing(p_customer uuid, p_submission uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM "DisputeSendEvidence" e
    WHERE e.customer_id = p_customer AND e.submission_id = p_submission AND e.writer_xid = pg_current_xact_id()
  ) AND EXISTS (
    SELECT 1 FROM "DisputeSendAttempt" a
    WHERE a.customer_id = p_customer AND a.submission_id = p_submission AND a.state <> 'failed'
  )
$$;

CREATE OR REPLACE FUNCTION dispute_needs_authorization() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_submission uuid;
BEGIN
  IF customer_may_dispute(NEW.customer_id) IS NOT TRUE THEN
    -- Nested, so a table without these columns never reads them.
    IF TG_TABLE_NAME = 'FindingSubmission' THEN
      IF NOT EXISTS (SELECT 1 FROM "FindingSubmission" s WHERE s.customer_id = NEW.customer_id
                     AND s.finding_status_id = NEW.finding_status_id AND s.submission_id = NEW.submission_id) THEN
        v_submission := NEW.submission_id;
      END IF;
    ELSIF TG_TABLE_NAME = 'FindingDelivery' THEN
      IF NOT EXISTS (SELECT 1 FROM "FindingDelivery" d WHERE d.finding_submission_id = NEW.finding_submission_id) THEN
        SELECT s.submission_id INTO v_submission FROM "FindingSubmission" s
        WHERE s.id = NEW.finding_submission_id AND s.customer_id = NEW.customer_id AND s.finding_status_id = NEW.finding_status_id;
      END IF;
    END IF;
    IF v_submission IS NULL OR dispute_settle_writing(NEW.customer_id, v_submission) IS NOT TRUE THEN
      RAISE EXCEPTION 'Disputes need a signed authorization on file. Record it in settings first.' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

-- Staff accept the duplicate risk before a resend can be prepared (3.7 step 4).
CREATE FUNCTION record_dispute_resend_acknowledgment(p_customer uuid, p_attempt uuid, p_confirmed boolean, p_sub text, p_name text) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  a "DisputeSendAttempt"%ROWTYPE;
  v_refusal text;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  SELECT * INTO a FROM "DisputeSendAttempt" WHERE id = p_attempt AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That send was not found.';
  END IF;
  PERFORM dispute_send_locks(p_customer, a.package_id);
  IF p_confirmed IS NOT TRUE THEN
    RAISE EXCEPTION 'Tick the box to confirm you understand the duplicate risk.';
  END IF;
  v_refusal := dispute_resend_refusal(a.id, clock_timestamp());
  IF v_refusal IS NOT NULL THEN
    RAISE EXCEPTION '%', v_refusal;
  END IF;
  IF EXISTS (SELECT 1 FROM "DisputeResendAcknowledgment" k WHERE k.attempt_id = a.id) THEN
    RAISE EXCEPTION 'The duplicate risk was already acknowledged for this send.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_resend_acknowledged', jsonb_build_object(
    'attempt_id', a.id, 'statement', dispute_resend_statement(), 'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeResendAcknowledgment" (customer_id, attempt_id, statement, staff_sub, staff_name, audit_event_id)
  VALUES (p_customer, a.id, dispute_resend_statement(), btrim(p_sub), btrim(p_name), v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- A resend package: the root package again, same reference and choices, the subject starting "Resent: ", from
-- the current draft whose material still matches the root's. Its attachments are copies of the root's copies.
-- The customer approves it in the portal like any package; begin_dispute_send then runs the full gate.
CREATE FUNCTION prepare_dispute_resend_package(
  p_package uuid,
  p_customer uuid,
  p_attempt uuid,
  p_attachments jsonb,
  p_template text,
  p_sub text,
  p_name text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  a "DisputeSendAttempt"%ROWTYPE;
  r "DisputePackage"%ROWTYPE;
  v_now timestamptz;
  v_refusal text;
  v_status jsonb;
  v_version uuid;
  v_material jsonb;
  v_sha text;
  v_event uuid;
  x jsonb;
  i integer := 0;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  IF p_package IS NULL THEN
    RAISE EXCEPTION 'The package needs an id.';
  END IF;
  SELECT * INTO a FROM "DisputeSendAttempt" WHERE id = p_attempt AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That send was not found.';
  END IF;
  PERFORM dispute_send_locks(p_customer, a.package_id);
  v_now := clock_timestamp();
  SELECT * INTO r FROM "DisputePackage" WHERE id = a.package_id;
  IF r.kind IS DISTINCT FROM 'initial' THEN
    RAISE EXCEPTION 'A resend cannot be resent.';
  END IF;
  v_refusal := dispute_resend_refusal(a.id, v_now);
  IF v_refusal IS NOT NULL THEN
    RAISE EXCEPTION '%', v_refusal;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "DisputeResendAcknowledgment" k WHERE k.attempt_id = a.id) THEN
    RAISE EXCEPTION 'Acknowledge the duplicate risk first.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "DisputePackage" q WHERE q.resend_of_attempt_id = a.id
      AND (dispute_package_state(q.id, v_now)->>'state') IN ('awaiting_approval', 'approved', 'on_hold')
  ) THEN
    RAISE EXCEPTION 'A resend is already prepared for this send. Withdraw it or wait for it to end.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "DisputePackageWithdrawal" w JOIN "DisputePackage" o ON o.id = w.package_id
    WHERE o.communication_id = r.communication_id AND w.after_send_started
  ) THEN
    RAISE EXCEPTION 'The customer withdrew this dispute. Nothing more is sent to the carrier.';
  END IF;
  IF p_template IS DISTINCT FROM r.template_version THEN
    RAISE EXCEPTION 'This email was written with another template version than this build. Reload after the deploy.';
  END IF;
  IF (dispute_authorization_state(r.authorization_id, v_now)->>'state') IS DISTINCT FROM 'current'
     OR r.authorization_id IS DISTINCT FROM customer_authorization_id(p_customer)
     OR r.legal_name_id IS DISTINCT FROM customer_legal_name_id(p_customer) THEN
    RAISE EXCEPTION 'On hold: the customer''s authorization or legal name changed since the first send.';
  END IF;
  v_status := dispute_draft_status(p_customer, r.invoice_id, r.template_version);
  v_version := (v_status->>'version_id')::uuid;
  IF (v_status->>'state') IS DISTINCT FROM 'available'
     OR dispute_material_sha(dispute_version_material(v_version, r.choices)) IS DISTINCT FROM r.material_sha256 THEN
    RAISE EXCEPTION 'The latest checks changed this email since the first send. A resend must be the same email.';
  END IF;
  v_material := dispute_version_material(v_version, r.choices)
    || jsonb_build_object('subject', 'Resent: ' || r.subject, 'resend_of_attempt_id', a.id);
  v_sha := dispute_material_sha(v_material);

  -- The copies: one for each of the root's attachments, same role, source and hash.
  IF jsonb_typeof(p_attachments) IS DISTINCT FROM 'array' OR (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('role', y->>'role', 'sha256', y->>'source_sha256')
                    ORDER BY y->>'role' COLLATE "C", y->>'source_sha256' COLLATE "C"), '[]'::jsonb)
    FROM jsonb_array_elements(p_attachments) y
  ) IS DISTINCT FROM v_material->'attachments' THEN
    RAISE EXCEPTION 'The attachments do not match the first send. Reload and try again.';
  END IF;

  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_package_prepared', jsonb_build_object(
    'package_id', p_package, 'invoice_id', r.invoice_id, 'draft_version_id', v_version, 'reference', r.reference,
    'material_sha256', v_sha, 'kind', 'resend', 'root_package_id', r.id, 'resend_of_attempt_id', a.id,
    'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputePackage" (
    id, customer_id, invoice_id, communication_id, draft_version_id, template_version, kind, root_package_id, reference,
    subject, body, channel, recipient_email, recipient_source, recipient_contact_id, recipient_selection_id,
    requested_amount, requested_currency, amount_state, amount_reason,
    legal_name_id, legal_name_text, billed_party_text, authorization_id,
    deadline_kind, deadline_last_day, deadline_time_zone, deadline_cutoff_at, deadline_note,
    choices, material, material_sha256, staff_note, prepared_by_sub, prepared_by_name, audit_event_id, resend_of_attempt_id
  ) VALUES (
    p_package, p_customer, r.invoice_id, r.communication_id, v_version, r.template_version, 'resend', r.id, r.reference,
    v_material->>'subject', v_material->>'body', 'email', r.recipient_email, r.recipient_source, r.recipient_contact_id,
    r.recipient_selection_id, r.requested_amount, r.requested_currency, r.amount_state, r.amount_reason,
    r.legal_name_id, r.legal_name_text, r.billed_party_text, r.authorization_id,
    r.deadline_kind, r.deadline_last_day, r.deadline_time_zone, r.deadline_cutoff_at, r.deadline_note,
    r.choices, v_material, v_sha, 'Resend of an uncertain send.', btrim(p_sub), btrim(p_name), v_event, a.id
  );
  INSERT INTO "DisputePackageFinding" (package_id, customer_id, invoice_id, finding_status_id, authorization_id)
  SELECT p_package, p_customer, r.invoice_id, f.finding_status_id, f.authorization_id
  FROM "DisputePackageFinding" f WHERE f.package_id = r.id;

  FOR x IN SELECT y FROM jsonb_array_elements(p_attachments) y ORDER BY y->>'role' COLLATE "C", y->>'source_sha256' COLLATE "C" LOOP
    i := i + 1;
    IF NOT EXISTS (
      SELECT 1 FROM "DisputePackageAttachment" s
      WHERE s.package_id = r.id AND s.role = x->>'role' AND s.copy_sha256 = x->>'source_sha256'
        AND s.source_document_id IS NOT DISTINCT FROM (x->>'source_document_id')::uuid
        AND s.authorization_id IS NOT DISTINCT FROM (x->>'authorization_id')::uuid
        AND s.bytes = (x->>'bytes')::integer
    ) THEN
      RAISE EXCEPTION 'That attachment is not in the first send.';
    END IF;
    IF x->>'copy_sha256' IS DISTINCT FROM x->>'source_sha256' THEN
      RAISE EXCEPTION 'A copied file does not match its source. Try again.';
    END IF;
    INSERT INTO "DisputePackageAttachment" (
      package_id, customer_id, position, role, source_document_id, authorization_id, source_sha256,
      copy_key, copy_version_id, copy_sha256, filename, bytes
    ) VALUES (
      p_package, p_customer, i, x->>'role', (x->>'source_document_id')::uuid, (x->>'authorization_id')::uuid,
      x->>'source_sha256', x->>'copy_key', x->>'copy_version_id', x->>'copy_sha256', x->>'filename', (x->>'bytes')::integer
    );
  END LOOP;
  RETURN jsonb_build_object('package_id', p_package, 'reference', r.reference, 'material_sha256', v_sha);
END;
$$;

-- What the app copies into a resend package: the root package's own pinned copies.
CREATE FUNCTION staff_dispute_resend_sources(p_customer uuid, p_attempt uuid) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'role', s.role, 'source_document_id', s.source_document_id, 'authorization_id', s.authorization_id,
    'source_sha256', s.copy_sha256, 'source_key', s.copy_key, 'source_version_id', s.copy_version_id,
    'bytes', s.bytes, 'filename', s.filename
  ) ORDER BY s.position), '[]'::jsonb)
  FROM "DisputeSendAttempt" a
  JOIN "DisputePackageAttachment" s ON s.package_id = a.package_id
  WHERE a.id = p_attempt AND a.customer_id = p_customer
$$;

-- What the app needs to build one package's email: text, recipient and the pinned copies.
CREATE FUNCTION staff_dispute_send_material(p_customer uuid, p_package uuid) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'id', p.id, 'kind', p.kind, 'reference', p.reference, 'subject', p.subject, 'body', p.body,
    'recipient_email', p.recipient_email, 'template_version', p.template_version,
    'resend_of_attempt_id', p.resend_of_attempt_id,
    'attachments', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', a.id, 'role', a.role, 'copy_key', a.copy_key, 'copy_version_id', a.copy_version_id,
                                          'copy_sha256', a.copy_sha256, 'filename', a.filename, 'bytes', a.bytes) ORDER BY a.position)
      FROM "DisputePackageAttachment" a WHERE a.package_id = p.id
    ), '[]'::jsonb)
  )
  FROM "DisputePackage" p WHERE p.id = p_package AND p.customer_id = p_customer
$$;

-- ---------------------------------------------------------------------------
-- 8. Withdrawal (3.5): as in D3a-2, now recording after_send_started when a send of the package began and did
--    not fail. Whichever of the withdrawal and begin_dispute_send takes the locks first wins.
-- ---------------------------------------------------------------------------
CREATE FUNCTION dispute_send_started(p_package uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (SELECT 1 FROM "DisputeSendAttempt" a WHERE a.package_id = p_package AND a.state <> 'failed')
$$;

CREATE OR REPLACE FUNCTION portal_withdraw_dispute_approval(p_sub text, p_package uuid, p_material_sha256 text) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor jsonb;
  v_after boolean;
  v_event uuid;
  v_id uuid;
BEGIN
  v_actor := dispute_portal_action(p_sub, p_package, p_material_sha256);
  IF dispute_withdrawable(p_package) IS NOT TRUE THEN
    RAISE EXCEPTION 'There is no approval to withdraw.';
  END IF;
  v_after := dispute_send_started(p_package);
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES ((v_actor->>'customer_id')::uuid, v_actor->>'email', 'dispute_package_withdrawn', jsonb_build_object(
    'package_id', p_package, 'material_sha256', p_material_sha256, 'portal_user_id', v_actor->>'portal_user_id',
    'after_send_started', v_after
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputePackageWithdrawal" (package_id, customer_id, material_sha256, portal_user_id, cognito_sub, email, after_send_started, at, audit_event_id)
  VALUES (p_package, (v_actor->>'customer_id')::uuid, p_material_sha256, (v_actor->>'portal_user_id')::uuid, p_sub,
          v_actor->>'email', v_after, (v_actor->>'now')::timestamptz, v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION staff_record_dispute_withdrawal(p_customer uuid, p_package uuid, p_instruction_ref text, p_sub text, p_name text) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  p "DisputePackage"%ROWTYPE;
  v_ref text;
  v_after boolean;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  v_ref := dispute_staff_text(p_instruction_ref, 3, 500, 'Say where the customer''s instruction came from, 3 to 500 characters.');
  SELECT * INTO p FROM "DisputePackage" WHERE id = p_package AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That package was not found.';
  END IF;
  PERFORM dispute_send_locks(p_customer, p.id);
  IF dispute_withdrawable(p.id) IS NOT TRUE THEN
    RAISE EXCEPTION 'There is no approval to withdraw.';
  END IF;
  v_after := dispute_send_started(p.id);
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_package_withdrawn', jsonb_build_object(
    'package_id', p.id, 'material_sha256', p.material_sha256, 'instruction_ref', v_ref, 'after_send_started', v_after,
    'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputePackageWithdrawal" (package_id, customer_id, material_sha256, staff_sub, staff_name, instruction_ref, after_send_started, audit_event_id)
  VALUES (p.id, p_customer, p.material_sha256, btrim(p_sub), btrim(p_name), v_ref, v_after, v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- What an approver sees: as in D3a-2, the withdrawal also says whether it came after sending began.
CREATE OR REPLACE FUNCTION dispute_portal_package_json(p_package uuid, p_at timestamptz, p_full boolean) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'id', p.id,
    'reference', p.reference,
    'invoice_number', i.invoice_number,
    'carrier', i.billing_party,
    'prepared_at', p.prepared_at,
    'state', dispute_package_state(p.id, p_at),
    'requested_amount', p.requested_amount,
    'requested_currency', p.requested_currency,
    'amount_state', p.amount_state
  ) || CASE WHEN p_full THEN jsonb_build_object(
    'subject', p.subject,
    'body', p.body,
    'recipient_email', p.recipient_email,
    'legal_name', p.legal_name_text,
    'deadline', jsonb_build_object('kind', p.deadline_kind, 'last_day', p.deadline_last_day,
                                   'time_zone', p.deadline_time_zone, 'cutoff_at', p.deadline_cutoff_at),
    'material_sha256', p.material_sha256,
    'attachments', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', a.id, 'role', a.role, 'filename', a.filename, 'bytes', a.bytes) ORDER BY a.position)
      FROM "DisputePackageAttachment" a WHERE a.package_id = p.id
    ), '[]'::jsonb),
    'approval', (SELECT jsonb_build_object('email', x.email, 'at', x.at) FROM "DisputePackageApproval" x WHERE x.package_id = p.id),
    'change_request', (SELECT jsonb_build_object('email', x.email, 'at', x.at, 'note', x.note) FROM "DisputePackageChangeRequest" x WHERE x.package_id = p.id),
    'decline', (SELECT jsonb_build_object('email', x.email, 'at', x.at, 'reason', x.reason) FROM "DisputePackageDecline" x WHERE x.package_id = p.id),
    'withdrawal', (SELECT jsonb_build_object('email', x.email, 'by_staff', x.staff_sub IS NOT NULL, 'at', x.at,
                                             'after_send_started', x.after_send_started)
                   FROM "DisputePackageWithdrawal" x WHERE x.package_id = p.id)
  ) ELSE '{}'::jsonb END
  FROM "DisputePackage" p
  JOIN "Invoice" i ON i.id = p.invoice_id AND i.customer_id = p.customer_id
  WHERE p.id = p_package
$$;

-- ---------------------------------------------------------------------------
-- 9. Staff reader: D3a-2's, with each package's kind and send attempts. Writes nothing.
-- ---------------------------------------------------------------------------
CREATE FUNCTION dispute_staff_attempts(p_package uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', a.id,
    'state', dispute_attempt_effective_state(a.state, a.started_at, p_at),
    'stored_state', a.state,
    'resend_of_attempt_id', a.resend_of_attempt_id,
    'submission_id', a.submission_id,
    'recipient_email', a.recipient_email,
    'started_by', a.started_by_name,
    'started_at', a.started_at,
    'finished_at', a.finished_at,
    'ses_message_id', a.ses_message_id,
    'observed_message_id', a.observed_message_id,
    'error_code', a.error_code,
    'error_text', a.error_text,
    'submission_written', dispute_submission_written(a.customer_id, a.submission_id),
    'resend_after', a.started_at + interval '24 hours',
    'acknowledgment', (SELECT jsonb_build_object('by', k.staff_name, 'at', k.at) FROM "DisputeResendAcknowledgment" k WHERE k.attempt_id = a.id),
    'resent_by_attempt_id', (SELECT r.id FROM "DisputeSendAttempt" r WHERE r.resend_of_attempt_id = a.id),
    'other_sends', dispute_other_sends(a.id),
    'can_acknowledge', dispute_resend_refusal(a.id, p_at) IS NULL
                       AND NOT EXISTS (SELECT 1 FROM "DisputeResendAcknowledgment" k WHERE k.attempt_id = a.id),
    'can_prepare_resend', dispute_resend_refusal(a.id, p_at) IS NULL
                       AND EXISTS (SELECT 1 FROM "DisputeResendAcknowledgment" k WHERE k.attempt_id = a.id)
                       AND NOT EXISTS (SELECT 1 FROM "DisputePackage" q WHERE q.resend_of_attempt_id = a.id
                                       AND (dispute_package_state(q.id, p_at)->>'state') IN ('awaiting_approval', 'approved', 'on_hold')),
    'evidence', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('basis', e.basis, 'found_in', e.found_in, 'observed_message_id', e.observed_message_id,
                                          'note', e.note, 'by', e.staff_name, 'at', e.at) ORDER BY e.at, e.id)
      FROM "DisputeSendEvidence" e
      WHERE e.attempt_id = a.id OR (e.attempt_id IS NULL AND e.submission_id = a.submission_id AND a.resend_of_attempt_id IS NULL)
    ), '[]'::jsonb)
  ) ORDER BY a.started_at, a.id), '[]'::jsonb)
  FROM "DisputeSendAttempt" a WHERE a.package_id = p_package
$$;

CREATE OR REPLACE FUNCTION staff_dispute_packages(p_customer uuid, p_invoice uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'selection', (
      SELECT jsonb_build_object('id', s.id, 'draft_version_id', s.draft_version_id, 'kind', s.kind, 'contact_id', s.contact_id,
                                'email', s.email, 'reason', s.reason, 'by', s.selected_by_name, 'at', s.selected_at)
      FROM "DisputeRecipientSelection" s
      WHERE s.customer_id = p_customer AND s.invoice_id = p_invoice
        AND NOT EXISTS (SELECT 1 FROM "DisputeRecipientSelection" n WHERE n.supersedes_id = s.id)
    ),
    'packages', COALESCE((
      SELECT jsonb_agg(dispute_portal_package_json(p.id, p_at, true) || jsonb_build_object(
        'draft_version_id', p.draft_version_id,
        'recipient_source', p.recipient_source,
        'staff_note', p.staff_note,
        'deadline_note', p.deadline_note,
        'prepared_by', p.prepared_by_name,
        'kind', p.kind,
        'root_package_id', p.root_package_id,
        'resend_of_attempt_id', p.resend_of_attempt_id,
        'template_version', p.template_version,
        'withdrawal_ref', (SELECT w.instruction_ref FROM "DisputePackageWithdrawal" w WHERE w.package_id = p.id),
        'attempts', dispute_staff_attempts(p.id, p_at),
        'notices', COALESCE((
          SELECT jsonb_agg(jsonb_build_object('id', n.id, 'portal_user_id', n.portal_user_id, 'email', n.email, 'state', n.state,
                                              'error', n.error, 'at', n.at,
                                              'resend', n.state = 'failed'
                                                AND NOT EXISTS (SELECT 1 FROM "DisputeCustomerNotice" later
                                                                WHERE later.package_id = n.package_id AND later.portal_user_id = n.portal_user_id
                                                                  AND (later.at, later.id) > (n.at, n.id))
                                                AND (dispute_package_state(p.id, p_at)->>'state') IS NOT DISTINCT FROM 'awaiting_approval'
                                                AND dispute_approver_active(p_customer, n.portal_user_id, p_at) IS TRUE) ORDER BY n.at, n.id)
          FROM "DisputeCustomerNotice" n WHERE n.package_id = p.id
        ), '[]'::jsonb),
        'unnotified', COALESCE((
          SELECT jsonb_agg(a ORDER BY a->>'email', a->>'portal_user_id')
          FROM jsonb_array_elements(staff_dispute_notice_recipients(p_customer, p.id, p_at)->'approvers') a
          WHERE NOT EXISTS (SELECT 1 FROM "DisputeCustomerNotice" n
                            WHERE n.package_id = p.id AND n.portal_user_id = (a->>'portal_user_id')::uuid)
        ), '[]'::jsonb)
      ) ORDER BY p.prepared_at DESC, p.id DESC)
      FROM "DisputePackage" p WHERE p.customer_id = p_customer AND p.invoice_id = p_invoice
    ), '[]'::jsonb)
  )
$$;

-- ---------------------------------------------------------------------------
-- 10. Grants. Tables: none for any application role. dd_app runs the staff functions; everything else is
--     internal. The old by-hand send closes: dd_app can no longer run record_finding_send_delivery.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION dispute_send_attempt_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_package_after_send_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_package_version_material(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_package_material_matches(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_attempt_effective_state(text, timestamptz, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_submission_written(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_authorization_hold(uuid, uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_finding_send_live(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_send_live_status_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_send_live_authorization_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION finding_send_checks(uuid, uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION write_finding_send(uuid, uuid, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_party_name_norm(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_template_number(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_common_checks(uuid, timestamptz, jsonb, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_initial_send_checks(uuid, timestamptz, jsonb, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_followup_checks(uuid, timestamptz, jsonb, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_send_locks(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_resend_statement() FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_resend_refusal(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_other_sends(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_settle_writing(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION begin_dispute_send(uuid, uuid, uuid, uuid, text, text, text, integer, jsonb, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_dispute_send_result(uuid, uuid, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_message_id(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION settle_dispute_send(uuid, uuid, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_dispute_resend_acknowledgment(uuid, uuid, boolean, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION prepare_dispute_resend_package(uuid, uuid, uuid, jsonb, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_dispute_resend_sources(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_dispute_send_material(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_send_started(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_staff_attempts(uuid, timestamptz) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION begin_dispute_send(uuid, uuid, uuid, uuid, text, text, text, integer, jsonb, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION record_dispute_send_result(uuid, uuid, text, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION settle_dispute_send(uuid, uuid, text, text, text, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION record_dispute_resend_acknowledgment(uuid, uuid, boolean, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION prepare_dispute_resend_package(uuid, uuid, uuid, jsonb, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_dispute_resend_sources(uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_dispute_send_material(uuid, uuid) TO dd_app;

REVOKE EXECUTE ON FUNCTION record_finding_send_delivery(uuid, uuid, uuid, text, text, text, text, date, text, text) FROM dd_app;

-- ---------------------------------------------------------------------------
-- 11. Sample data purge (as redefined by 20261226120000_dispute_packages). The three new tables refuse a
--     prospect (prospect_refused), so the purge checks they are empty. CREATE OR REPLACE keeps the grants (none).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sample_purge_empty_tables() RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT ARRAY[
    'PortalUser', 'PortalUpload', 'LedgerEntry', 'FeeInvoice', 'Case', 'CaseLine', 'Submission',
    'FindingAuthorization', 'FindingSubmission', 'FindingDelivery', 'CarrierDisputeContact', 'DisputeCommunication',
    'DisputeDraftVersion', 'DisputeDraftFinding', 'DisputeDraftEvidence', 'DisputeDraftAttachment',
    'DisputeDraftAttachmentFinding', 'DisputeDraftEvent', 'Evidence', 'EvidenceTrip', 'InvoiceUnpaid',
    -- D3a-1 (20261219120000_dispute_representation): its writers lock a kind = 'customer' row, and prospect_refused
    -- guards every table. CarrierRepresentationEvidence.audit_customer_id is not counted here; its RESTRICT key
    -- stops the Customer delete, so a prospect with such a row fails its purge step and nothing is deleted.
    'CustomerLegalName', 'CustomerAuthorization', 'CustomerAuthorizationRevocation', 'DisputeApprover',
    'DisputeApproverRemoval', 'CarrierRepresentationEvidence', 'CarrierRepresentation',
    -- D3a-2 (20261226120000_dispute_packages).
    'DisputeRecipientSelection', 'DisputePackage', 'DisputePackageFinding', 'DisputePackageAttachment',
    'DisputePackageApproval', 'DisputePackageChangeRequest', 'DisputePackageDecline', 'DisputePackageWithdrawal',
    'DisputePackageLapse', 'DisputeCustomerNotice',
    -- E3b-1b (20261227120000_sample_conversion).
    'ReportExportLocation',
    -- D3a-3 (this migration).
    'DisputeSendAttempt', 'DisputeResendAcknowledgment', 'DisputeSendEvidence'
  ]::text[]
$fn$;
