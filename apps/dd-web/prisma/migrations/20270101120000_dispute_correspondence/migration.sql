-- D3a-4a: what comes back from a carrier after a dispute is sent (docs/d3-dispute-sending.md 3.9, 3.12 and 0b):
-- replies, bounces and other correspondence with the saved email as evidence, follow-ups, customer updates and
-- their notices, and the staff Disputes page's lists.
--
-- Nothing here sends email to a carrier. The authorization gates sending only: no writer below reads
-- customer_may_dispute() or the customer's authorization, and no table below carries dispute_needs_authorization,
-- so staff can record all of this after the authorization expired or was revoked. record_finding_reply and
-- record_ledger_entry are unchanged.
--
-- Rollout (owner): terraform apply (dd-web disputes/correspondence/*), apply this migration, merge. No worker change.
-- In the window the old app keeps working: record_dispute_notice keeps its signature and writes the same approval
-- rows, and 'notices' in staff_dispute_packages still lists approval notices only. The withdrawal functions keep their
-- signatures, so the dispute-wide rule applies to the old apps at once.

-- ---------------------------------------------------------------------------
-- 1. Correspondence. One row per email that came back, tied to one dispute: the communication, the package whose
--    portal page shows the customer update, the logical submission, and the send it answers when known.
--    subject, summary, from_address and the evidence are internal. customer_update, customer_action and
--    customer_due_on are written for the customer and are the only parts the portal shows.
--    Evidence is a saved email (.eml) today; evidence_type and the key's extension leave room for a PDF or an
--    image (carrier portal replies, D3b) by widening one CHECK.
--    One saved email is one row per dispute. A second row for the same file needs staff to confirm it and names the
--    first (duplicate_of), so both stay in the history. The same email may be recorded on different disputes.
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX "DisputeSendAttempt_id_dispute_key" ON "DisputeSendAttempt"("id", "communication_id", "submission_id");

CREATE TABLE "DisputeCorrespondence" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "communication_id" UUID NOT NULL,
    "package_id" UUID NOT NULL,
    "submission_id" UUID NOT NULL,
    "attempt_id" UUID,
    "kind" TEXT NOT NULL,
    "received_on" DATE NOT NULL,
    "from_address" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "bounced_email" TEXT,
    "evidence_key" TEXT NOT NULL,
    "evidence_version_id" TEXT NOT NULL,
    "evidence_sha256" CHAR(64) NOT NULL,
    "evidence_bytes" INTEGER NOT NULL,
    "evidence_type" TEXT NOT NULL,
    "customer_update" TEXT,
    "customer_action" TEXT,
    "customer_due_on" DATE,
    "duplicate_of" UUID,
    "recorded_by_sub" TEXT NOT NULL,
    "recorded_by_name" TEXT NOT NULL,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputeCorrespondence_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputeCorrespondence_kind_check" CHECK (
      kind IN ('carrier_reply', 'bounce', 'delivery_delay', 'documents_requested', 'auto_reply', 'other')
    ),
    -- A bounce is always one send's, and names the address that send went to.
    CONSTRAINT "DisputeCorrespondence_bounce_check" CHECK (
      (kind = 'bounce' AND attempt_id IS NOT NULL AND bounced_email IS NOT NULL) OR (kind <> 'bounce' AND bounced_email IS NULL)
    ),
    CONSTRAINT "DisputeCorrespondence_text_check" CHECK (
      char_length(btrim(from_address)) BETWEEN 3 AND 320
      AND char_length(btrim(subject)) BETWEEN 1 AND 500
      AND char_length(btrim(summary)) BETWEEN 3 AND 2000
    ),
    CONSTRAINT "DisputeCorrespondence_evidence_check" CHECK (
      evidence_type = 'message/rfc822'
      AND evidence_sha256 ~ '^[0-9a-f]{64}$'
      AND evidence_key = 'disputes/correspondence/' || customer_id::text || '/' || evidence_sha256 || '.eml'
      AND char_length(evidence_version_id) BETWEEN 1 AND 1024 AND evidence_version_id <> 'null'
      AND evidence_bytes > 0
    ),
    CONSTRAINT "DisputeCorrespondence_customer_check" CHECK (
      (customer_update IS NULL OR char_length(btrim(customer_update)) BETWEEN 3 AND 1000)
      AND (customer_action IS NULL OR (customer_update IS NOT NULL AND char_length(btrim(customer_action)) BETWEEN 3 AND 500))
      AND (customer_due_on IS NULL OR customer_action IS NOT NULL)
    ),
    CONSTRAINT "DisputeCorrespondence_by_check" CHECK (
      char_length(btrim(recorded_by_sub)) BETWEEN 1 AND 200 AND char_length(btrim(recorded_by_name)) BETWEEN 1 AND 200
    )
);
CREATE UNIQUE INDEX "DisputeCorrespondence_id_customer_key" ON "DisputeCorrespondence"("id", "customer_id");
CREATE UNIQUE INDEX "DisputeCorrespondence_id_package_key" ON "DisputeCorrespondence"("id", "package_id");
CREATE UNIQUE INDEX "DisputeCorrespondence_id_dispute_file_key" ON "DisputeCorrespondence"("id", "communication_id", "evidence_sha256");
CREATE UNIQUE INDEX "DisputeCorrespondence_file_key" ON "DisputeCorrespondence"("communication_id", "evidence_sha256") WHERE duplicate_of IS NULL;
CREATE INDEX "DisputeCorrespondence_customer_id_idx" ON "DisputeCorrespondence"("customer_id");
CREATE INDEX "DisputeCorrespondence_package_id_idx" ON "DisputeCorrespondence"("package_id", "recorded_at");
CREATE INDEX "DisputeCorrespondence_submission_id_idx" ON "DisputeCorrespondence"("submission_id");
CREATE INDEX "DisputeCorrespondence_bounced_idx" ON "DisputeCorrespondence"("customer_id", lower("bounced_email"))
  WHERE bounced_email IS NOT NULL;
ALTER TABLE "DisputeCorrespondence" ADD CONSTRAINT "DisputeCorrespondence_communication_fkey"
  FOREIGN KEY ("communication_id", "customer_id", "invoice_id")
  REFERENCES "DisputeCommunication"("id", "customer_id", "invoice_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeCorrespondence" ADD CONSTRAINT "DisputeCorrespondence_package_fkey"
  FOREIGN KEY ("package_id", "communication_id")
  REFERENCES "DisputePackage"("id", "communication_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeCorrespondence" ADD CONSTRAINT "DisputeCorrespondence_attempt_fkey"
  FOREIGN KEY ("attempt_id", "communication_id", "submission_id")
  REFERENCES "DisputeSendAttempt"("id", "communication_id", "submission_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeCorrespondence" ADD CONSTRAINT "DisputeCorrespondence_submission_fkey"
  FOREIGN KEY ("submission_id", "customer_id") REFERENCES "Submission"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeCorrespondence" ADD CONSTRAINT "DisputeCorrespondence_duplicate_of_fkey"
  FOREIGN KEY ("duplicate_of", "communication_id", "evidence_sha256")
  REFERENCES "DisputeCorrespondence"("id", "communication_id", "evidence_sha256") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeCorrespondence" ADD CONSTRAINT "DisputeCorrespondence_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- The submission is one this communication really sent, whoever writes the row (attempt_id may be null, so the
-- foreign keys alone do not say it).
CREATE FUNCTION dispute_correspondence_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "DisputeSendAttempt" a
    WHERE a.communication_id = NEW.communication_id AND a.submission_id = NEW.submission_id
      AND a.package_id = NEW.package_id AND a.state <> 'failed'
      AND (NEW.attempt_id IS NULL OR a.id = NEW.attempt_id)
  ) THEN
    RAISE EXCEPTION 'That email does not belong to a send of this dispute.';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER dispute_correspondence_guard BEFORE INSERT ON "DisputeCorrespondence"
  FOR EACH ROW EXECUTE FUNCTION dispute_correspondence_guard();

-- What staff did about a bounce. Two separate facts, each recorded once per bounce:
--   address_verified: staff checked that the address receives mail. Only this lifts the block on the address;
--     a later reply from the carrier never does. It names the address's latest bounce for the customer.
--   dispute_handled: how the bounced dispute itself was dealt with. Only this takes it off Follow-ups due.
CREATE TABLE "DisputeBounceResolution" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "correspondence_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "staff_sub" TEXT NOT NULL,
    "staff_name" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputeBounceResolution_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputeBounceResolution_kind_check" CHECK (kind IN ('address_verified', 'dispute_handled')),
    CONSTRAINT "DisputeBounceResolution_note_check" CHECK (char_length(btrim(note)) BETWEEN 3 AND 1000)
);
CREATE UNIQUE INDEX "DisputeBounceResolution_kind_key" ON "DisputeBounceResolution"("correspondence_id", "kind");
CREATE INDEX "DisputeBounceResolution_customer_id_idx" ON "DisputeBounceResolution"("customer_id");
ALTER TABLE "DisputeBounceResolution" ADD CONSTRAINT "DisputeBounceResolution_correspondence_fkey"
  FOREIGN KEY ("correspondence_id", "customer_id") REFERENCES "DisputeCorrespondence"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeBounceResolution" ADD CONSTRAINT "DisputeBounceResolution_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- 2. Follow-ups. One open per dispute: a new one replaces the latest (supersedes_id), and Done closes it.
-- ---------------------------------------------------------------------------
CREATE TABLE "DisputeNextAction" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "communication_id" UUID NOT NULL,
    "follow_up_on" DATE NOT NULL,
    "action" TEXT NOT NULL,
    "supersedes_id" UUID,
    "staff_sub" TEXT NOT NULL,
    "staff_name" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputeNextAction_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputeNextAction_action_check" CHECK (char_length(btrim(action)) BETWEEN 3 AND 500),
    CONSTRAINT "DisputeNextAction_supersedes_check" CHECK (supersedes_id IS NULL OR supersedes_id <> id)
);
CREATE UNIQUE INDEX "DisputeNextAction_id_customer_key" ON "DisputeNextAction"("id", "customer_id");
CREATE UNIQUE INDEX "DisputeNextAction_id_communication_key" ON "DisputeNextAction"("id", "communication_id");
CREATE UNIQUE INDEX "DisputeNextAction_first_key" ON "DisputeNextAction"("communication_id") WHERE supersedes_id IS NULL;
CREATE UNIQUE INDEX "DisputeNextAction_supersedes_key" ON "DisputeNextAction"("supersedes_id") WHERE supersedes_id IS NOT NULL;
CREATE INDEX "DisputeNextAction_customer_id_idx" ON "DisputeNextAction"("customer_id");
ALTER TABLE "DisputeNextAction" ADD CONSTRAINT "DisputeNextAction_communication_fkey"
  FOREIGN KEY ("communication_id", "customer_id", "invoice_id")
  REFERENCES "DisputeCommunication"("id", "customer_id", "invoice_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeNextAction" ADD CONSTRAINT "DisputeNextAction_supersedes_fkey"
  FOREIGN KEY ("supersedes_id", "communication_id") REFERENCES "DisputeNextAction"("id", "communication_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeNextAction" ADD CONSTRAINT "DisputeNextAction_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "DisputeNextActionDone" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "next_action_id" UUID NOT NULL,
    "staff_sub" TEXT NOT NULL,
    "staff_name" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputeNextActionDone_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "DisputeNextActionDone_action_key" ON "DisputeNextActionDone"("next_action_id");
CREATE INDEX "DisputeNextActionDone_customer_id_idx" ON "DisputeNextActionDone"("customer_id");
ALTER TABLE "DisputeNextActionDone" ADD CONSTRAINT "DisputeNextActionDone_action_fkey"
  FOREIGN KEY ("next_action_id", "customer_id") REFERENCES "DisputeNextAction"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeNextActionDone" ADD CONSTRAINT "DisputeNextActionDone_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- 3. Customer notices (3.12). Two new kinds, each about one correspondence row.
--    DisputeNoticeRecipient: who a customer update is for, written with the update itself, so nobody is lost when
--      sending stops half way. With no active approver, one row without a person.
--    DisputeNoticeClaim: one try, taken before the email is handed to SES, so two tries at once never both send.
--    DisputeCustomerNotice: the result of one claim. A claim without a result may be tried again after 5 minutes.
-- ---------------------------------------------------------------------------
CREATE TABLE "DisputeNoticeRecipient" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "correspondence_id" UUID NOT NULL,
    "portal_user_id" UUID,
    "added_by_sub" TEXT NOT NULL,
    "added_by_name" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputeNoticeRecipient_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "DisputeNoticeRecipient_id_customer_key" ON "DisputeNoticeRecipient"("id", "customer_id");
CREATE UNIQUE INDEX "DisputeNoticeRecipient_id_correspondence_key" ON "DisputeNoticeRecipient"("id", "correspondence_id");
CREATE UNIQUE INDEX "DisputeNoticeRecipient_person_key" ON "DisputeNoticeRecipient"("correspondence_id", "portal_user_id") WHERE portal_user_id IS NOT NULL;
CREATE UNIQUE INDEX "DisputeNoticeRecipient_nobody_key" ON "DisputeNoticeRecipient"("correspondence_id") WHERE portal_user_id IS NULL;
CREATE INDEX "DisputeNoticeRecipient_customer_id_idx" ON "DisputeNoticeRecipient"("customer_id");
ALTER TABLE "DisputeNoticeRecipient" ADD CONSTRAINT "DisputeNoticeRecipient_correspondence_fkey"
  FOREIGN KEY ("correspondence_id", "customer_id") REFERENCES "DisputeCorrespondence"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeNoticeRecipient" ADD CONSTRAINT "DisputeNoticeRecipient_portal_user_fkey"
  FOREIGN KEY ("portal_user_id", "customer_id") REFERENCES "PortalUser"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeNoticeRecipient" ADD CONSTRAINT "DisputeNoticeRecipient_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "DisputeNoticeClaim" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "recipient_id" UUID NOT NULL,
    "actor" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputeNoticeClaim_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputeNoticeClaim_actor_check" CHECK (char_length(btrim(actor)) BETWEEN 1 AND 200)
);
CREATE UNIQUE INDEX "DisputeNoticeClaim_id_recipient_key" ON "DisputeNoticeClaim"("id", "recipient_id");
CREATE INDEX "DisputeNoticeClaim_customer_id_idx" ON "DisputeNoticeClaim"("customer_id");
CREATE INDEX "DisputeNoticeClaim_recipient_id_idx" ON "DisputeNoticeClaim"("recipient_id", "at");
ALTER TABLE "DisputeNoticeClaim" ADD CONSTRAINT "DisputeNoticeClaim_recipient_fkey"
  FOREIGN KEY ("recipient_id", "customer_id") REFERENCES "DisputeNoticeRecipient"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeNoticeClaim" ADD CONSTRAINT "DisputeNoticeClaim_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- One try to tell one approver that a package waits for them, taken before the email is handed to SES. Its result is a
-- DisputeCustomerNotice; a claim without one may be tried again after 5 minutes. Notices from before this migration,
-- and any the old app writes until the merge, have no claim.
CREATE TABLE "DisputeApprovalNoticeClaim" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "package_id" UUID NOT NULL,
    "portal_user_id" UUID NOT NULL,
    "actor" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputeApprovalNoticeClaim_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputeApprovalNoticeClaim_actor_check" CHECK (char_length(btrim(actor)) BETWEEN 1 AND 200)
);
CREATE UNIQUE INDEX "DisputeApprovalNoticeClaim_id_customer_key" ON "DisputeApprovalNoticeClaim"("id", "customer_id");
CREATE UNIQUE INDEX "DisputeApprovalNoticeClaim_id_person_key" ON "DisputeApprovalNoticeClaim"("id", "package_id", "portal_user_id");
CREATE INDEX "DisputeApprovalNoticeClaim_customer_id_idx" ON "DisputeApprovalNoticeClaim"("customer_id");
CREATE INDEX "DisputeApprovalNoticeClaim_person_idx" ON "DisputeApprovalNoticeClaim"("package_id", "portal_user_id", "at");
ALTER TABLE "DisputeApprovalNoticeClaim" ADD CONSTRAINT "DisputeApprovalNoticeClaim_package_fkey"
  FOREIGN KEY ("package_id", "customer_id") REFERENCES "DisputePackage"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeApprovalNoticeClaim" ADD CONSTRAINT "DisputeApprovalNoticeClaim_portal_user_fkey"
  FOREIGN KEY ("portal_user_id", "customer_id") REFERENCES "PortalUser"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeApprovalNoticeClaim" ADD CONSTRAINT "DisputeApprovalNoticeClaim_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "DisputeCustomerNotice" ADD COLUMN "correspondence_id" UUID;
ALTER TABLE "DisputeCustomerNotice" ADD COLUMN "recipient_id" UUID;
ALTER TABLE "DisputeCustomerNotice" ADD COLUMN "claim_id" UUID;
ALTER TABLE "DisputeCustomerNotice" ADD COLUMN "approval_claim_id" UUID;
ALTER TABLE "DisputeCustomerNotice" DROP CONSTRAINT "DisputeCustomerNotice_kind_check";
ALTER TABLE "DisputeCustomerNotice" ADD CONSTRAINT "DisputeCustomerNotice_kind_check" CHECK (
  (kind = 'approval_requested' AND num_nonnulls(correspondence_id, recipient_id, claim_id) = 0)
  OR (kind IN ('carrier_response', 'action_required') AND num_nonnulls(correspondence_id, recipient_id, claim_id) = 3
      AND approval_claim_id IS NULL)
);
CREATE UNIQUE INDEX "DisputeCustomerNotice_id_customer_key" ON "DisputeCustomerNotice"("id", "customer_id");
CREATE UNIQUE INDEX "DisputeCustomerNotice_claim_key" ON "DisputeCustomerNotice"("claim_id");
CREATE UNIQUE INDEX "DisputeCustomerNotice_approval_claim_key" ON "DisputeCustomerNotice"("approval_claim_id");
CREATE INDEX "DisputeCustomerNotice_correspondence_id_idx" ON "DisputeCustomerNotice"("correspondence_id");
CREATE INDEX "DisputeCustomerNotice_recipient_id_idx" ON "DisputeCustomerNotice"("recipient_id");
ALTER TABLE "DisputeCustomerNotice" ADD CONSTRAINT "DisputeCustomerNotice_correspondence_fkey"
  FOREIGN KEY ("correspondence_id", "package_id") REFERENCES "DisputeCorrespondence"("id", "package_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeCustomerNotice" ADD CONSTRAINT "DisputeCustomerNotice_recipient_fkey"
  FOREIGN KEY ("recipient_id", "correspondence_id") REFERENCES "DisputeNoticeRecipient"("id", "correspondence_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeCustomerNotice" ADD CONSTRAINT "DisputeCustomerNotice_claim_fkey"
  FOREIGN KEY ("claim_id", "recipient_id") REFERENCES "DisputeNoticeClaim"("id", "recipient_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeCustomerNotice" ADD CONSTRAINT "DisputeCustomerNotice_approval_claim_fkey"
  FOREIGN KEY ("approval_claim_id", "package_id", "portal_user_id")
  REFERENCES "DisputeApprovalNoticeClaim"("id", "package_id", "portal_user_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Staff told the customer another way, or it no longer matters: one failed approval notice, one approval notice whose
-- try has no result (approval_claim_id), or one recipient of an update.
CREATE TABLE "DisputeNoticeResolution" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "notice_id" UUID,
    "recipient_id" UUID,
    "approval_claim_id" UUID,
    "note" TEXT NOT NULL,
    "staff_sub" TEXT NOT NULL,
    "staff_name" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputeNoticeResolution_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputeNoticeResolution_subject_check" CHECK (num_nonnulls(notice_id, recipient_id, approval_claim_id) = 1),
    CONSTRAINT "DisputeNoticeResolution_note_check" CHECK (char_length(btrim(note)) BETWEEN 3 AND 500)
);
CREATE UNIQUE INDEX "DisputeNoticeResolution_notice_key" ON "DisputeNoticeResolution"("notice_id");
CREATE UNIQUE INDEX "DisputeNoticeResolution_recipient_key" ON "DisputeNoticeResolution"("recipient_id");
CREATE UNIQUE INDEX "DisputeNoticeResolution_approval_claim_key" ON "DisputeNoticeResolution"("approval_claim_id");
CREATE INDEX "DisputeNoticeResolution_customer_id_idx" ON "DisputeNoticeResolution"("customer_id");
ALTER TABLE "DisputeNoticeResolution" ADD CONSTRAINT "DisputeNoticeResolution_notice_fkey"
  FOREIGN KEY ("notice_id", "customer_id") REFERENCES "DisputeCustomerNotice"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeNoticeResolution" ADD CONSTRAINT "DisputeNoticeResolution_recipient_fkey"
  FOREIGN KEY ("recipient_id", "customer_id") REFERENCES "DisputeNoticeRecipient"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeNoticeResolution" ADD CONSTRAINT "DisputeNoticeResolution_approval_claim_fkey"
  FOREIGN KEY ("approval_claim_id", "customer_id") REFERENCES "DisputeApprovalNoticeClaim"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeNoticeResolution" ADD CONSTRAINT "DisputeNoticeResolution_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['DisputeCorrespondence', 'DisputeBounceResolution', 'DisputeNextAction', 'DisputeNextActionDone',
                           'DisputeNoticeRecipient', 'DisputeNoticeClaim', 'DisputeApprovalNoticeClaim', 'DisputeNoticeResolution'] LOOP
    EXECUTE format('CREATE TRIGGER dispute_row_immutable BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION dispute_row_immutable()', t);
    EXECUTE format('CREATE TRIGGER prospect_refused BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION prospect_refused(%L)', t, 'carrier correspondence');
    EXECUTE format('REVOKE ALL ON TABLE %I FROM PUBLIC', t);
    EXECUTE format('REVOKE ALL ON TABLE %I FROM dd_app, dd_portal, dd_portal_reader', t);
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------------
-- 3b. Withdrawal is about the whole dispute once any send of it started (3.5). The functions here are those of
--     20261229120000_dispute_sending with that one rule: they looked at the withdrawn package's own sends, so
--     withdrawing an approved, unsent resend did not stop a later one.
-- ---------------------------------------------------------------------------
-- A send of any package of this package's dispute started and was not refused.
CREATE FUNCTION dispute_any_send_started(p_package uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM "DisputePackage" p JOIN "DisputeSendAttempt" a ON a.communication_id = p.communication_id
    WHERE p.id = p_package AND a.state <> 'failed'
  )
$$;

-- This withdrawal came after a send of the dispute started. The second half reads a withdrawal recorded before this
-- migration, whose after_send_started looked at its own package only.
CREATE FUNCTION dispute_withdrawal_after_send(p_withdrawal uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT w.after_send_started OR EXISTS (
    SELECT 1 FROM "DisputeSendAttempt" a WHERE a.communication_id = p.communication_id AND a.state <> 'failed' AND a.started_at <= w.at
  )
  FROM "DisputePackageWithdrawal" w JOIN "DisputePackage" p ON p.id = w.package_id
  WHERE w.id = p_withdrawal
$$;

-- The customer withdrew the dispute after a send of it started: nothing more is prepared, approved or sent for it.
CREATE FUNCTION dispute_withdrawn(p_communication uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM "DisputePackageWithdrawal" w JOIN "DisputePackage" o ON o.id = w.package_id
    WHERE o.communication_id = p_communication AND dispute_withdrawal_after_send(w.id)
  )
$$;

-- Any package, a resend included, once the dispute is withdrawn.
CREATE OR REPLACE FUNCTION dispute_package_after_send_guard() RETURNS trigger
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
  IF dispute_withdrawn(NEW.communication_id) IS NOT FALSE THEN
    RAISE EXCEPTION 'The customer withdrew this dispute. Nothing more is sent to the carrier.';
  END IF;
  RETURN NEW;
END;
$$;

-- Also what the staff page offers: no acknowledgment, resend package or resend once the dispute is withdrawn.
CREATE OR REPLACE FUNCTION dispute_resend_refusal(p_attempt uuid, p_at timestamptz) RETURNS text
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
  IF dispute_withdrawn(a.communication_id) IS NOT FALSE THEN
    RETURN 'The customer withdrew this dispute. Nothing more is sent to the carrier.';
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
  v_after := dispute_any_send_started(p_package);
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
  v_after := dispute_any_send_started(p.id);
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

-- The withdrawal ends every other open package of the dispute, so no one is asked to approve an email that is never sent.
ALTER TABLE "DisputePackageLapse" DROP CONSTRAINT "DisputePackageLapse_reason_check";
ALTER TABLE "DisputePackageLapse" ADD CONSTRAINT "DisputePackageLapse_reason_check" CHECK (reason IN (
  'material_changed', 'draft_withdrawn', 'finding_changed', 'authorization_changed', 'recipient_changed', 'legal_name_changed', 'approver_removed', 'template_changed',
  'dispute_withdrawn'
));

CREATE FUNCTION dispute_lapse_on_withdrawal() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF dispute_withdrawal_after_send(NEW.id) THEN
    PERFORM lapse_dispute_packages(ARRAY(
      SELECT o.id FROM "DisputePackage" p JOIN "DisputePackage" o ON o.communication_id = p.communication_id AND o.id <> p.id
      WHERE p.id = NEW.package_id
    ), 'dispute_withdrawn', NULL);
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER dispute_package_lapse AFTER INSERT ON "DisputePackageWithdrawal"
  FOR EACH ROW EXECUTE FUNCTION dispute_lapse_on_withdrawal();

-- ---------------------------------------------------------------------------
-- 4. Bounced addresses. Blocked per customer until staff verify the address after its latest bounce.
-- ---------------------------------------------------------------------------
CREATE FUNCTION dispute_address_bounced(p_customer uuid, p_email text) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM "DisputeCorrespondence" b
    WHERE b.customer_id = p_customer AND b.kind = 'bounce' AND lower(b.bounced_email) = lower(btrim(p_email))
      AND NOT EXISTS (
        SELECT 1 FROM "DisputeBounceResolution" v
        JOIN "DisputeCorrespondence" x ON x.id = v.correspondence_id
        WHERE v.customer_id = p_customer AND v.kind = 'address_verified'
          AND lower(x.bounced_email) = lower(b.bounced_email) AND v.at > b.recorded_at
      )
  )
$$;

-- What works when a package's address bounced. A resend keeps the first send's address, so only verifying helps. A
-- contact on file is corrected there; an address the invoice gives, or a choice, is replaced by another choice.
CREATE FUNCTION dispute_bounced_message(p_kind text, p_source text, p_prepared boolean) RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT 'An email to that address bounced. ' || CASE
    WHEN p_kind = 'resend' THEN 'A resend goes to the same address, so verify the address on its latest bounce first.'
    WHEN p_source = 'directory' THEN 'Verify the address on its latest bounce, or correct it on Dispute contacts'
      || CASE WHEN p_prepared THEN ' and prepare the email again.' ELSE ' and wait for the draft to be written again.' END
    WHEN p_prepared THEN 'Verify the address on its latest bounce, or prepare the email again to another recipient, which ends this package.'
    ELSE 'Verify the address on its latest bounce, or choose another recipient first.'
  END
$$;

-- No new package to a bounced address, so a customer is never asked to approve an email that cannot be sent.
CREATE FUNCTION dispute_package_bounced_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF dispute_address_bounced(NEW.customer_id, NEW.recipient_email) IS NOT FALSE THEN
    RAISE EXCEPTION '%', dispute_bounced_message(NEW.kind, NEW.recipient_source, false);
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER dispute_package_bounced_guard BEFORE INSERT ON "DisputePackage"
  FOR EACH ROW EXECUTE FUNCTION dispute_package_bounced_guard();

-- Recipient choice after a bounce (3.4). An address the invoice gives normally outranks the directory. Only while every
-- one of them is blocked by a bounce may staff choose a contact on file for the carrier instead.
--
-- dispute_recipient_options is the SQL twin of recipientOptions() in apps/dd-web/src/contact-routing.ts (a test runs
-- both on the same contacts and the same blocked addresses). It reads the stored contact and p_blocked (lower case) only.
--   blocked_recipient: the draft's own recipient, when it is blocked.
--   mode: none (nothing to choose), invoice_addresses (choose one the invoice gives), directory (choose a contact).
--   after_bounce: the directory is offered only because every address the invoice gives is blocked.
--   options: what may be chosen now. A contact must be an email contact that fits the invoice's charge type.
CREATE FUNCTION dispute_recipient_options(p_contact jsonb, p_blocked text[]) RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_state text := dispute_recipient_state(p_contact);
  v_blocked text[] := COALESCE(p_blocked, '{}');
  v_given text[] := dispute_invoice_addresses(p_contact);
  v_open text[];
  v_recipient text := CASE WHEN v_state = 'set' AND p_contact->>'channel' = 'email' THEN lower(p_contact->>'recipient_email') END;
  v_mode text := 'none';
  v_options jsonb := '[]'::jsonb;
BEGIN
  IF v_recipient IS NOT NULL AND NOT (v_recipient = ANY (v_blocked)) THEN
    v_recipient := NULL;
  END IF;
  v_open := ARRAY(SELECT e FROM unnest(v_given) e WHERE NOT (e = ANY (v_blocked)) ORDER BY e COLLATE "C");
  IF v_state = 'confirm' OR (v_recipient IS NOT NULL AND v_recipient = ANY (v_given)) THEN
    v_mode := CASE WHEN cardinality(v_open) > 0 THEN 'invoice_addresses' ELSE 'directory' END;
  END IF;
  IF v_mode = 'invoice_addresses' THEN
    SELECT jsonb_agg(jsonb_build_object('kind', 'invoice_address', 'contact_id', NULL, 'email', e) ORDER BY e COLLATE "C")
    INTO v_options FROM unnest(v_open) e;
  ELSIF v_mode = 'directory' THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('kind', 'directory', 'contact_id', c->>'id', 'email', lower(c->>'email'))
                              ORDER BY lower(c->>'email') COLLATE "C", c->>'id' COLLATE "C"), '[]'::jsonb)
    INTO v_options
    FROM jsonb_array_elements(dispute_contact_candidates(p_contact)) c
    WHERE c->>'channel' = 'email' AND jsonb_typeof(c->'id') = 'string' AND jsonb_typeof(c->'email') = 'string'
      AND NOT (lower(c->>'email') = ANY (v_blocked))
      AND (dispute_candidate_charge(c) = 'both' OR dispute_candidate_charge(c) IS NOT DISTINCT FROM dispute_single_charge_type(p_contact));
  END IF;
  RETURN jsonb_build_object(
    'blocked_recipient', v_recipient,
    'mode', v_mode,
    'after_bounce', v_mode = 'directory' AND cardinality(v_given) > 0,
    'options', v_options
  );
END;
$$;

-- The addresses in a stored contact that this customer cannot be asked to approve now: the invoice's, the draft's
-- recipient and the contacts on file.
CREATE FUNCTION dispute_blocked_addresses(p_customer uuid, p_contact jsonb) RETURNS text[]
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT ARRAY(
    SELECT DISTINCT x.e COLLATE "C" FROM (
      SELECT unnest(dispute_invoice_addresses(p_contact)) AS e
      UNION ALL SELECT lower(p_contact->>'recipient_email')
      UNION ALL SELECT lower(c->>'email') FROM jsonb_array_elements(dispute_contact_candidates(p_contact)) c
    ) x
    WHERE x.e IS NOT NULL AND dispute_address_bounced(p_customer, x.e) ORDER BY 1
  )
$$;

-- As in D3a-2, now "the choice is one of the options". With nothing blocked it is the D3a-2 rule.
DROP FUNCTION dispute_selection_fits(jsonb, text, uuid, text);
CREATE FUNCTION dispute_selection_fits(p_contact jsonb, p_kind text, p_contact_id uuid, p_email text, p_blocked text[] DEFAULT '{}') RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM jsonb_array_elements(dispute_recipient_options(p_contact, p_blocked)->'options') o
    WHERE o->>'kind' = p_kind AND o->>'contact_id' IS NOT DISTINCT FROM p_contact_id::text AND o->>'email' = lower(p_email)
  )
$$;

-- As in 20261231120000_dispute_signature, plus a recipient chosen after a bounce. choices.recipient.bounced holds the
-- invoice's addresses that were blocked when the package was prepared, so the package keeps its recipient when one of
-- them is verified later, and stops matching when the invoice gives an address that is not among them. Without it the
-- JSON is byte for byte as before, so every earlier package's hash still matches.
CREATE OR REPLACE FUNCTION dispute_version_material(p_version uuid, p_choices jsonb) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v "DisputeDraftVersion"%ROWTYPE;
  v_recipient text;
  v_findings jsonb;
  v_attachments jsonb;
  v_auth uuid;
  v_auth_sha text;
  v_related text[];
  v_signature jsonb := CASE WHEN jsonb_typeof(p_choices->'signature') = 'object' THEN p_choices->'signature' END;
BEGIN
  SELECT * INTO v FROM "DisputeDraftVersion" WHERE id = p_version;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF jsonb_typeof(p_choices->'recipient'->'bounced') = 'array' AND dispute_selection_fits(
       v.contact, p_choices->'recipient'->>'kind', (p_choices->'recipient'->>'contact_id')::uuid,
       p_choices->'recipient'->>'email', ARRAY(SELECT jsonb_array_elements_text(p_choices->'recipient'->'bounced'))) THEN
    v_recipient := lower(p_choices->'recipient'->>'email');
  ELSIF v.channel = 'email' THEN
    v_recipient := lower(v.recipient_email);
  ELSIF v.channel = 'unknown' AND dispute_selection_fits(
          v.contact, p_choices->'recipient'->>'kind', (p_choices->'recipient'->>'contact_id')::uuid,
          p_choices->'recipient'->>'email') THEN
    v_recipient := lower(p_choices->'recipient'->>'email');
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'finding_status_id', f.finding_status_id,
           'authorization_id', f.authorization_id,
           'claim', f.claim,
           'original_amount', f.original_amount
         ) ORDER BY f.finding_status_id), '[]'::jsonb)
  INTO v_findings
  FROM "DisputeDraftFinding" f WHERE f.version_id = v.id;
  SELECT COALESCE(array_agg(x #>> '{}'), '{}') INTO v_related
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_choices->'related_document_ids') = 'array'
                                 THEN p_choices->'related_document_ids' ELSE '[]'::jsonb END) x;
  v_auth := NULLIF(v.basis->'representation'->>'authorization_id', '')::uuid;
  SELECT document_sha256 INTO v_auth_sha FROM "CustomerAuthorization" WHERE id = v_auth AND customer_id = v.customer_id;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('role', a.role, 'sha256', a.sha) ORDER BY a.role COLLATE "C", a.sha COLLATE "C"), '[]'::jsonb)
  INTO v_attachments
  FROM (
    SELECT d.role, d.document_sha256::text AS sha FROM "DisputeDraftAttachment" d
    WHERE d.version_id = v.id AND (d.role = 'invoice' OR d.document_id::text = ANY (v_related))
    UNION ALL
    SELECT 'authorization', v_auth_sha WHERE v_auth_sha IS NOT NULL
  ) a;
  RETURN jsonb_build_object(
    'policy', CASE WHEN v_signature IS NULL THEN 'dispute-material-v1' ELSE 'dispute-material-v2' END,
    'reference', p_choices->>'reference',
    'subject', v.subject,
    'body', v.body || CASE WHEN v_signature IS NULL THEN '' ELSE E'\n' || dispute_signature_text(v_signature) END || E'\n\n' || 'Tidemark ref: ' || (p_choices->>'reference'),
    'channel', CASE WHEN v_recipient IS NULL THEN v.channel ELSE 'email' END,
    'recipient_email', v_recipient,
    'findings', v_findings,
    'requested_amount', v.requested_amount,
    'requested_currency', v.requested_currency,
    'amount_state', v.amount_state,
    'amount_reason', v.amount_reason,
    'attachments', v_attachments,
    'legal_name_id', v.basis->'representation'->'legal_name_id',
    'authorization_id', v.basis->'representation'->'authorization_id',
    'deadline', p_choices->'deadline'
  ) || CASE WHEN v_signature IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('signature', v_signature) END;
END;
$$;

-- As in D3a-2, choosing from dispute_recipient_options.
CREATE OR REPLACE FUNCTION select_dispute_recipient(
  p_customer uuid,
  p_invoice uuid,
  p_version uuid,
  p_kind text,
  p_contact uuid,
  p_email text,
  p_reason text,
  p_replaces uuid,
  p_sub text,
  p_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_comm uuid;
  v "DisputeDraftVersion"%ROWTYPE;
  v_latest uuid;
  v_current uuid;
  v_email text;
  v_blocked text[];
  v_options jsonb;
  v_biller uuid;
  v_reason text;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  v_reason := dispute_staff_text(p_reason, 3, 500, 'Say why this recipient, 3 to 500 characters.');
  v_comm := dispute_package_locks(p_customer, p_invoice, NULL);
  IF customer_may_dispute(p_customer) IS NOT TRUE THEN
    RAISE EXCEPTION 'This customer cannot dispute yet.';
  END IF;
  SELECT * INTO v FROM "DisputeDraftVersion" WHERE id = p_version AND customer_id = p_customer AND invoice_id = p_invoice;
  IF NOT FOUND OR v.communication_id IS DISTINCT FROM v_comm THEN
    RAISE EXCEPTION 'That draft was not found.';
  END IF;
  SELECT id INTO v_latest FROM "DisputeDraftVersion" WHERE communication_id = v_comm ORDER BY version_number DESC LIMIT 1;
  IF v_latest IS DISTINCT FROM v.id THEN
    RAISE EXCEPTION 'A newer draft exists. Reload.';
  END IF;
  v_blocked := dispute_blocked_addresses(p_customer, v.contact);
  v_options := dispute_recipient_options(v.contact, v_blocked);
  IF v_options->>'mode' = 'none' THEN
    RAISE EXCEPTION '%', CASE WHEN v_options->>'blocked_recipient' IS NOT NULL
      THEN dispute_bounced_message('initial', 'directory', false)
      ELSE 'This draft''s recipient does not need a person to choose.' END;
  END IF;
  v_email := lower(btrim(COALESCE(p_email, '')));
  IF p_kind = 'directory' THEN
    SELECT lower(c.email), c.biller_id INTO v_email, v_biller FROM "CarrierDisputeContact" c
    WHERE c.id = p_contact AND c.customer_id = p_customer AND c.channel = 'email' AND NOT c.retired
      AND NOT EXISTS (SELECT 1 FROM "CarrierDisputeContact" n WHERE n.supersedes_id = c.id);
    IF v_email IS NULL THEN
      RAISE EXCEPTION 'That contact is not current. Reload.';
    END IF;
  END IF;
  IF dispute_selection_fits(v.contact, p_kind, CASE WHEN p_kind = 'directory' THEN p_contact END, v_email, v_blocked) IS NOT TRUE THEN
    RAISE EXCEPTION '%', CASE
      WHEN p_kind = 'directory' AND v_options->>'mode' = 'invoice_addresses'
        THEN 'The invoice gives its own address. Choose one of the invoice''s addresses.'
      WHEN p_kind = 'directory' AND NOT EXISTS (
        SELECT 1 FROM "Biller" b WHERE b.id = v_biller AND b.customer_id = p_customer
          AND b.party_id = current_approval(p_customer, p_invoice)->>'party_id'
      ) THEN 'That contact is for another carrier.'
      WHEN p_kind = 'directory' AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(dispute_contact_candidates(v.contact)) c WHERE c->>'id' = p_contact::text
      ) THEN 'That contact is newer than this draft. Wait for the draft to be written again.'
      WHEN dispute_address_bounced(p_customer, v_email)
        THEN 'An email to that address bounced. Choose another, or verify the address on its latest bounce.'
      WHEN p_kind = 'directory' THEN 'That contact is not for this invoice''s charges.'
      ELSE 'Choose one of the addresses the invoice gives.'
    END;
  END IF;
  SELECT s.id INTO v_current FROM "DisputeRecipientSelection" s
  WHERE s.communication_id = v_comm AND NOT EXISTS (SELECT 1 FROM "DisputeRecipientSelection" n WHERE n.supersedes_id = s.id);
  IF v_current IS DISTINCT FROM p_replaces THEN
    RAISE EXCEPTION 'This changed since you opened it. Reload.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_recipient_selected', jsonb_build_object(
    'invoice_id', p_invoice, 'draft_version_id', v.id, 'kind', p_kind, 'contact_id', p_contact, 'email', v_email,
    'reason', v_reason, 'replaces', p_replaces, 'staff_sub', btrim(p_sub)
  ) || CASE WHEN v_options->'after_bounce' = 'true'::jsonb
            THEN jsonb_build_object('bounced', to_jsonb(dispute_invoice_addresses(v.contact))) ELSE '{}'::jsonb END)
  RETURNING id INTO v_event;
  INSERT INTO "DisputeRecipientSelection" (
    customer_id, invoice_id, communication_id, draft_version_id, kind, contact_id, email, reason,
    selected_by_sub, selected_by_name, supersedes_id, audit_event_id
  ) VALUES (
    p_customer, p_invoice, v_comm, v.id, p_kind, CASE WHEN p_kind = 'directory' THEN p_contact END, v_email, v_reason,
    btrim(p_sub), btrim(p_name), p_replaces, v_event
  )
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- As in D3a-2. Choosing also ends an open package of the dispute whose address bounced since it was prepared: it can
-- never be sent as it is, and only one package may be open.
CREATE OR REPLACE FUNCTION dispute_lapse_on_selection() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM lapse_dispute_packages(ARRAY(
    SELECT p.id FROM "DisputePackage" p
    WHERE p.recipient_selection_id = NEW.supersedes_id
       OR (p.communication_id = NEW.communication_id AND dispute_address_bounced(p.customer_id, p.recipient_email))
  ), 'recipient_changed', 'recipient chosen again');
  RETURN NULL;
END;
$$;

-- As in 20261231120000_dispute_signature; the recipient section changed, and an open package whose address bounced is
-- ended before the check for an open package.
CREATE OR REPLACE FUNCTION prepare_dispute_package(
  p_package uuid,
  p_customer uuid,
  p_invoice uuid,
  p_version uuid,
  p_template text,
  p_related uuid[],
  p_deadline jsonb,
  p_attachments jsonb,
  p_note text,
  p_sub text,
  p_name text,
  p_from text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_comm uuid;
  v "DisputeDraftVersion"%ROWTYPE;
  v_status jsonb;
  v_statuses uuid[];
  v_now timestamptz;
  v_ny_today date;
  v_invoice "Invoice"%ROWTYPE;
  v_legal uuid;
  v_auth uuid;
  v_auth_row "CustomerAuthorization"%ROWTYPE;
  v_recipient_state text;
  v_options jsonb;
  v_source text;
  v_contact uuid;
  v_selection "DisputeRecipientSelection"%ROWTYPE;
  v_recipient jsonb;
  v_kind text;
  v_last date;
  v_zone text;
  v_cutoff timestamptz;
  v_deadline_note text;
  v_note text;
  v_related text[];
  v_choices jsonb;
  v_material jsonb;
  v_sha text;
  v_reference text;
  v_latest_package uuid;
  v_event uuid;
  v_bad text;
  v_firm "FirmProfileVersion"%ROWTYPE;
  v_problem text;
  a jsonb;
  i integer := 0;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  IF p_package IS NULL THEN
    RAISE EXCEPTION 'The package needs an id.';
  END IF;
  -- An app from before dispute-email-v3 has no signature to approve and does not say what address it sends from.
  IF (dispute_template_number(p_template) >= 3) IS NOT TRUE THEN
    RAISE EXCEPTION 'This page is from an earlier release. Reload after the deploy.';
  END IF;
  SELECT COALESCE(array_agg(finding_status_id ORDER BY finding_status_id), '{}') INTO v_statuses
  FROM "DisputeDraftFinding" WHERE version_id = p_version AND customer_id = p_customer;
  v_comm := dispute_package_locks(p_customer, p_invoice, v_statuses);
  v_now := clock_timestamp();
  v_ny_today := (v_now AT TIME ZONE 'America/New_York')::date;
  IF customer_may_dispute(p_customer) IS NOT TRUE THEN
    RAISE EXCEPTION 'This customer cannot dispute yet.';
  END IF;
  SELECT * INTO v FROM "DisputeDraftVersion" WHERE id = p_version AND customer_id = p_customer AND invoice_id = p_invoice;
  IF NOT FOUND OR v.communication_id IS DISTINCT FROM v_comm THEN
    RAISE EXCEPTION 'That draft was not found.';
  END IF;
  v_status := dispute_draft_status(p_customer, p_invoice, p_template);
  IF (v_status->>'state') IS DISTINCT FROM 'available' OR (v_status->>'version_id')::uuid IS DISTINCT FROM v.id
     OR v.template_version IS DISTINCT FROM p_template THEN
    RAISE EXCEPTION 'This draft is not current. Wait for it to be written again.';
  END IF;

  -- Every finding approved by staff with a current authorization, and the draft names that authorization.
  SELECT string_agg(f.finding_status_id::text, ', ') INTO v_bad
  FROM "DisputeDraftFinding" f
  JOIN "FindingStatus" s ON s.id = f.finding_status_id
  WHERE f.version_id = v.id AND (
    s.status IS DISTINCT FROM 'approved' OR f.status_at_generation IS DISTINCT FROM 'approved'
    OR f.authorization_id IS DISTINCT FROM current_authorization_id(f.finding_status_id)
    OR authorization_state(p_customer, f.finding_status_id, v.convention) IS DISTINCT FROM 'current'
  );
  IF v_bad IS NOT NULL OR cardinality(v_statuses) = 0 THEN
    RAISE EXCEPTION 'Every finding in the email must be approved by the customer first.';
  END IF;

  -- The verified legal name and the current authorization, both the ones the draft was written with.
  v_legal := customer_legal_name_id(p_customer);
  v_auth := customer_authorization_id(p_customer);
  IF v_legal IS NULL OR v.facts->'legal_name' IS NULL OR jsonb_typeof(v.facts->'legal_name') <> 'object'
     OR (v.facts->'legal_name'->>'id')::uuid IS DISTINCT FROM v_legal
     OR (v.basis->'representation'->>'legal_name_id')::uuid IS DISTINCT FROM v_legal THEN
    RAISE EXCEPTION 'Record the customer''s verified legal name, then wait for the draft to be written again.';
  END IF;
  IF v_auth IS NULL OR (customer_authorization_state(p_customer, v_now)->>'state') IS DISTINCT FROM 'current'
     OR (v.basis->'representation'->>'authorization_id')::uuid IS DISTINCT FROM v_auth THEN
    RAISE EXCEPTION 'The customer''s authorization is not current.';
  END IF;
  SELECT * INTO v_auth_row FROM "CustomerAuthorization" WHERE id = v_auth;
  SELECT * INTO v_invoice FROM "Invoice" WHERE id = p_invoice;

  -- The invoice is billed to the verified legal name or an alias, as the send gate also requires.
  v_problem := dispute_billed_party_problem(p_customer, p_invoice);
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION '%', v_problem;
  END IF;

  -- The signature: the newest firm profile, read once here and frozen in the choices.
  SELECT * INTO v_firm FROM "FirmProfileVersion" ORDER BY version DESC LIMIT 1;
  v_problem := dispute_sender_problem(v_firm, p_from);
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION '%', v_problem;
  END IF;

  -- Recipient (3.4). While every address the invoice gives is blocked by a bounce, the choice staff made instead.
  v_recipient_state := dispute_recipient_state(v.contact);
  v_options := dispute_recipient_options(v.contact, dispute_blocked_addresses(p_customer, v.contact));
  IF v_recipient_state = 'set' AND v.channel = 'carrier_portal' THEN
    RAISE EXCEPTION 'This carrier takes disputes through its portal. Tidemark sends by email only for now.';
  ELSIF v_recipient_state = 'set' AND v.channel = 'email' AND v_options->>'mode' = 'none' THEN
    v_source := CASE WHEN v.contact->>'source' = 'directory' THEN 'directory' ELSE 'invoice' END;
    v_contact := CASE WHEN v_source = 'directory' THEN (v.contact->>'contact_id')::uuid END;
    IF v_source = 'directory' AND v_contact IS NULL THEN
      RAISE EXCEPTION 'The draft''s recipient has no contact on file.';
    END IF;
    IF v_options->>'blocked_recipient' IS NOT NULL THEN
      RAISE EXCEPTION '%', dispute_bounced_message('initial', v_source, false);
    END IF;
    v_recipient := jsonb_build_object('source', v_source, 'kind', NULL, 'contact_id', v_contact, 'email', lower(v.recipient_email));
  ELSIF v_options->>'mode' IN ('invoice_addresses', 'directory') THEN
    SELECT s.* INTO v_selection FROM "DisputeRecipientSelection" s
    WHERE s.communication_id = v_comm AND s.draft_version_id = v.id
      AND NOT EXISTS (SELECT 1 FROM "DisputeRecipientSelection" n WHERE n.supersedes_id = s.id);
    IF v_selection.id IS NULL THEN
      RAISE EXCEPTION '%', CASE
        WHEN v_options->'after_bounce' IS DISTINCT FROM 'true'::jsonb THEN 'Choose the recipient first.'
        WHEN jsonb_array_length(v_options->'options') = 0
          THEN 'Every address the invoice gives bounced, and no dispute contact on file fits this invoice. Add and verify one, then choose it here.'
        ELSE 'Every address the invoice gives bounced. Choose a dispute contact on file first.'
      END;
    END IF;
    IF v_selection.contact_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "CarrierDisputeContact" c WHERE c.id = v_selection.contact_id AND NOT c.retired
        AND NOT EXISTS (SELECT 1 FROM "CarrierDisputeContact" n WHERE n.supersedes_id = c.id)
    ) THEN
      RAISE EXCEPTION 'The chosen contact changed. Choose the recipient again.';
    END IF;
    IF dispute_address_bounced(p_customer, v_selection.email) IS NOT FALSE THEN
      RAISE EXCEPTION 'An email to the chosen address bounced. Choose the recipient again.';
    END IF;
    IF v_selection.kind = 'directory' AND v_options->>'mode' = 'invoice_addresses' THEN
      RAISE EXCEPTION 'An address on the invoice has not bounced or was verified. Choose the recipient again.';
    END IF;
    v_source := 'selection';
    v_recipient := jsonb_build_object('source', 'selection', 'kind', v_selection.kind, 'contact_id', v_selection.contact_id,
                                      'email', v_selection.email)
      || CASE WHEN v_options->'after_bounce' = 'true'::jsonb
              THEN jsonb_build_object('bounced', to_jsonb(dispute_invoice_addresses(v.contact))) ELSE '{}'::jsonb END;
  ELSE
    RAISE EXCEPTION 'No dispute contact on file fits this invoice. Add and verify one first.';
  END IF;

  -- Deadline decision (3.6). The cutoff is computed here; staff never type it. Late disputes are blocked.
  v_kind := p_deadline->>'kind';
  v_deadline_note := dispute_staff_text(p_deadline->>'note', CASE WHEN v_kind = 'printed_open' THEN 0 ELSE 3 END, 1000,
    'Say which sources you checked and what you followed, 3 to 1,000 characters.');
  IF v_kind = 'missed' THEN
    RAISE EXCEPTION 'The dispute window has passed. Late disputes are not sent.';
  ELSIF v_kind IN ('printed_open', 'conflicting_resolved') THEN
    BEGIN
      v_last := (p_deadline->>'last_day')::date;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'Enter the last day to dispute as a date.';
    END;
    IF v_last IS NULL OR v_last > v_ny_today + 730 OR (v_invoice.invoice_date IS NOT NULL AND v_last < v_invoice.invoice_date) THEN
      RAISE EXCEPTION 'The last day must be on or after the invoice date and within two years.';
    END IF;
    v_zone := NULLIF(btrim(COALESCE(p_deadline->>'time_zone', '')), '');
    IF v_zone IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = v_zone AND name ~ '^[A-Za-z_]+(/[A-Za-z0-9_+-]+)+$') THEN
      RAISE EXCEPTION 'Enter the time zone the carrier states, such as America/Los_Angeles, or leave it empty.';
    END IF;
    -- End of the last day where the carrier says; with no zone, the start of the last day in New York, which is
    -- before the end of that day anywhere.
    v_cutoff := CASE WHEN v_zone IS NOT NULL THEN ((v_last + 1)::timestamp AT TIME ZONE v_zone)
                     ELSE (v_last::timestamp AT TIME ZONE 'America/New_York') END;
    IF v_now >= v_cutoff THEN
      RAISE EXCEPTION 'The dispute window has passed. Late disputes are not sent.';
    END IF;
  ELSIF v_kind = 'no_deadline_found' THEN
    NULL;
  ELSE
    RAISE EXCEPTION 'Choose what the deadline is.';
  END IF;

  -- An open package whose address bounced can never be sent as it is, and this one goes to an address that works:
  -- preparing ends it, and the customer approves the new one. This is the way back to the draft's own recipient, which
  -- needs no choice. (Choosing another recipient ends it too, in dispute_lapse_on_selection.)
  PERFORM lapse_dispute_packages(ARRAY(
    SELECT p.id FROM "DisputePackage" p
    WHERE p.communication_id = v_comm AND dispute_address_bounced(p.customer_id, p.recipient_email)
  ), 'recipient_changed', 'prepared again to another address');

  -- One open package per communication. After a decline, a new one needs a staff note.
  IF EXISTS (
    SELECT 1 FROM "DisputePackage" p WHERE p.communication_id = v_comm
      AND (dispute_package_state(p.id, v_now)->>'state') IN ('awaiting_approval', 'approved', 'on_hold')
  ) THEN
    RAISE EXCEPTION 'This invoice already has a package open. Withdraw it or wait for it to end.';
  END IF;
  v_note := dispute_staff_text(p_note, 0, 1000, 'Keep the note to 3 to 1,000 characters.');
  IF v_note IS NOT NULL AND char_length(v_note) < 3 THEN
    RAISE EXCEPTION 'Keep the note to 3 to 1,000 characters.';
  END IF;
  SELECT p.id INTO v_latest_package FROM "DisputePackage" p WHERE p.communication_id = v_comm
  ORDER BY p.prepared_at DESC, p.id DESC LIMIT 1;
  IF v_latest_package IS NOT NULL AND EXISTS (SELECT 1 FROM "DisputePackageDecline" d WHERE d.package_id = v_latest_package)
     AND v_note IS NULL THEN
    RAISE EXCEPTION 'The customer declined the last package. Add a note saying why a new one is right.';
  END IF;

  -- Related invoices: only ones the draft lists (never suggested by default).
  SELECT COALESCE(array_agg(DISTINCT x::text ORDER BY x::text), '{}') INTO v_related FROM unnest(COALESCE(p_related, '{}')) x;
  IF EXISTS (
    SELECT 1 FROM unnest(v_related) r
    WHERE NOT EXISTS (SELECT 1 FROM "DisputeDraftAttachment" d WHERE d.version_id = v.id AND d.role = 'related_invoice' AND d.document_id::text = r)
  ) THEN
    RAISE EXCEPTION 'That related invoice is not in this draft.';
  END IF;

  v_reference := dispute_package_reference(p_package);
  v_choices := jsonb_build_object(
    'reference', v_reference,
    'recipient', v_recipient,
    'related_document_ids', to_jsonb(v_related),
    'deadline', jsonb_build_object('kind', v_kind, 'last_day', v_last, 'time_zone', v_zone, 'cutoff_at', v_cutoff,
                                   'note', v_deadline_note),
    'signature', jsonb_build_object(
      'firm_profile_id', v_firm.id,
      'signer_name', dispute_one_line(v_firm.signer_name),
      'firm_name', dispute_one_line(v_firm.firm_name),
      'address', dispute_one_line(v_firm.reply_to),
      'legal_name', dispute_one_line(customer_legal_name_text(p_customer, v_legal))
    )
  );
  v_material := dispute_version_material(v.id, v_choices);
  IF v_material->>'recipient_email' IS NULL OR v_material->>'channel' IS DISTINCT FROM 'email' THEN
    RAISE EXCEPTION 'The chosen recipient does not fit this draft. Choose the recipient again.';
  END IF;
  v_sha := dispute_material_sha(v_material);

  -- The copies must be exactly the material's attachments, one row each, the authorization included.
  IF jsonb_typeof(p_attachments) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'The package needs its attachments.';
  END IF;
  IF (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('role', x->>'role', 'sha256', x->>'source_sha256')
                    ORDER BY x->>'role' COLLATE "C", x->>'source_sha256' COLLATE "C"), '[]'::jsonb)
    FROM jsonb_array_elements(p_attachments) x
  ) IS DISTINCT FROM v_material->'attachments' THEN
    RAISE EXCEPTION 'The attachments do not match the draft. Reload and try again.';
  END IF;

  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_package_prepared', jsonb_build_object(
    'package_id', p_package, 'invoice_id', p_invoice, 'draft_version_id', v.id, 'reference', v_reference,
    'material_sha256', v_sha, 'recipient', v_recipient, 'deadline', v_choices->'deadline', 'note', v_note,
    'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputePackage" (
    id, customer_id, invoice_id, communication_id, draft_version_id, template_version, kind, root_package_id, reference,
    subject, body, channel, recipient_email, recipient_source, recipient_contact_id, recipient_selection_id,
    requested_amount, requested_currency, amount_state, amount_reason,
    legal_name_id, legal_name_text, billed_party_text, authorization_id,
    deadline_kind, deadline_last_day, deadline_time_zone, deadline_cutoff_at, deadline_note,
    choices, material, material_sha256, staff_note, prepared_by_sub, prepared_by_name, audit_event_id
  ) VALUES (
    p_package, p_customer, p_invoice, v_comm, v.id, v.template_version, 'initial', p_package, v_reference,
    v_material->>'subject', v_material->>'body', 'email', v_material->>'recipient_email', v_source,
    CASE WHEN v_source = 'directory' THEN v_contact END, v_selection.id,
    v.requested_amount, v.requested_currency, v.amount_state, v.amount_reason,
    v_legal, customer_legal_name_text(p_customer, v_legal), v_invoice.billed_party, v_auth,
    v_kind, v_last, v_zone, v_cutoff, v_deadline_note,
    v_choices, v_material, v_sha, v_note, btrim(p_sub), btrim(p_name), v_event
  );
  INSERT INTO "DisputePackageFinding" (package_id, customer_id, invoice_id, finding_status_id, authorization_id)
  SELECT p_package, p_customer, p_invoice, f.finding_status_id, f.authorization_id
  FROM "DisputeDraftFinding" f WHERE f.version_id = v.id;

  FOR a IN SELECT x FROM jsonb_array_elements(p_attachments) x ORDER BY x->>'role' COLLATE "C", x->>'source_sha256' COLLATE "C" LOOP
    i := i + 1;
    IF a->>'role' = 'authorization' THEN
      IF (a->>'authorization_id')::uuid IS DISTINCT FROM v_auth OR a->>'source_sha256' IS DISTINCT FROM v_auth_row.document_sha256
         OR (a->>'bytes')::integer IS DISTINCT FROM v_auth_row.document_bytes THEN
        RAISE EXCEPTION 'The authorization copy does not match the authorization on file.';
      END IF;
    ELSIF NOT EXISTS (
      SELECT 1 FROM "DisputeDraftAttachment" d
      WHERE d.version_id = v.id AND d.role = a->>'role' AND d.document_id = (a->>'source_document_id')::uuid
        AND d.document_sha256 = a->>'source_sha256'
        AND (d.role = 'invoice' OR d.document_id::text = ANY (v_related))
    ) THEN
      RAISE EXCEPTION 'That attachment is not in this draft.';
    END IF;
    IF a->>'copy_sha256' IS DISTINCT FROM a->>'source_sha256' THEN
      RAISE EXCEPTION 'A copied file does not match its source. Try again.';
    END IF;
    INSERT INTO "DisputePackageAttachment" (
      package_id, customer_id, position, role, source_document_id, authorization_id, source_sha256,
      copy_key, copy_version_id, copy_sha256, filename, bytes
    ) VALUES (
      p_package, p_customer, i, a->>'role',
      CASE WHEN a->>'role' <> 'authorization' THEN (a->>'source_document_id')::uuid END,
      CASE WHEN a->>'role' = 'authorization' THEN v_auth END,
      a->>'source_sha256', a->>'copy_key', a->>'copy_version_id', a->>'copy_sha256', a->>'filename', (a->>'bytes')::integer
    );
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM "DisputePackageAttachment" WHERE package_id = p_package AND role = 'authorization') THEN
    RAISE EXCEPTION 'The package needs the authorization attached.';
  END IF;
  RETURN jsonb_build_object('package_id', p_package, 'reference', v_reference, 'material_sha256', v_sha);
END;
$$;

-- The common checks as in 20261229120000_dispute_sending, with one new check after the recipient's, a bounced address, and
-- the withdrawal check now dispute_withdrawn().
CREATE OR REPLACE FUNCTION dispute_common_checks(p_package uuid, p_at timestamptz, p_hashes jsonb, p_template text) RETURNS void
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

  -- Recipient: email, and the contact or choice it came from still current.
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
  IF dispute_address_bounced(p.customer_id, p.recipient_email) IS NOT FALSE THEN
    RAISE EXCEPTION '%', dispute_bounced_message(p.kind, p.recipient_source, true);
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
  IF dispute_withdrawn(p.communication_id) IS NOT FALSE THEN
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

-- ---------------------------------------------------------------------------
-- 5. Recording. Each writer takes the 3.5 locks (or the customer row), writes one AuditEvent and returns the id.
-- ---------------------------------------------------------------------------
-- p_attempt: the send the email answers, when staff can tell; required for a bounce. The dispute must have been
-- confirmed as sent (its finding history is written), which the gate allowed only under a current authorization.
--
-- Returns { outcome, id, record }. outcome recorded: a new row, with the people its customer update is for written in
-- the same transaction. existing: this file is already on this dispute with the same details; nothing is written.
-- duplicate: it is there with other details, and p_second is not true; nothing is written, and record is the row on
-- file. The locks make two confirmations at once run one after the other; the unique index holds either way.
CREATE FUNCTION record_dispute_correspondence(
  p_customer uuid,
  p_package uuid,
  p_attempt uuid,
  p_kind text,
  p_received_on date,
  p_from text,
  p_subject text,
  p_summary text,
  p_evidence jsonb,
  p_customer_update text,
  p_customer_action text,
  p_customer_due_on date,
  p_second boolean,
  p_sub text,
  p_name text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  p "DisputePackage"%ROWTYPE;
  a "DisputeSendAttempt"%ROWTYPE;
  v_today date;
  v_from text;
  v_subject text;
  v_summary text;
  v_update text;
  v_action text;
  v_first uuid;
  v_same uuid;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  IF p_kind IS NULL OR p_kind NOT IN ('carrier_reply', 'bounce', 'delivery_delay', 'documents_requested', 'auto_reply', 'other') THEN
    RAISE EXCEPTION 'Choose what came back.';
  END IF;
  v_from := dispute_staff_text(p_from, 3, 320, 'Enter the address it came from.');
  v_subject := dispute_staff_text(p_subject, 1, 500, 'Enter the email''s subject, up to 500 characters.');
  v_summary := dispute_staff_text(p_summary, 3, 2000, 'Say in 3 to 2,000 characters what it says.');
  v_update := dispute_staff_text(p_customer_update, 0, 1000, 'Keep the customer update to 1,000 characters.');
  v_action := dispute_staff_text(p_customer_action, 0, 500, 'Keep the requested action to 500 characters.');
  IF (v_update IS NOT NULL AND char_length(v_update) < 3) OR (v_action IS NOT NULL AND char_length(v_action) < 3) THEN
    RAISE EXCEPTION 'Write the customer update and action in at least 3 characters.';
  END IF;
  IF v_action IS NOT NULL AND v_update IS NULL THEN
    RAISE EXCEPTION 'Write the customer update that goes with the requested action.';
  END IF;
  IF p_customer_due_on IS NOT NULL AND v_action IS NULL THEN
    RAISE EXCEPTION 'A due date needs a requested action.';
  END IF;

  SELECT * INTO p FROM "DisputePackage" WHERE id = p_package AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That package was not found.';
  END IF;
  PERFORM dispute_send_locks(p_customer, p.id);
  IF p_attempt IS NOT NULL THEN
    SELECT * INTO a FROM "DisputeSendAttempt" x
    WHERE x.id = p_attempt AND x.customer_id = p_customer AND x.communication_id = p.communication_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'That send does not belong to this dispute.';
    END IF;
    IF a.package_id IS DISTINCT FROM p.id THEN
      RAISE EXCEPTION 'That send was made from another package of this dispute. Record it there.';
    END IF;
    IF a.state = 'failed' THEN
      RAISE EXCEPTION 'SES refused that send, so nothing can have come back from it.';
    END IF;
  ELSE
    IF p_kind = 'bounce' THEN
      RAISE EXCEPTION 'Choose the send that bounced.';
    END IF;
    SELECT * INTO a FROM "DisputeSendAttempt" x WHERE x.package_id = p.id AND x.state <> 'failed'
    ORDER BY x.started_at DESC, x.id DESC LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'This dispute was not sent, so nothing can have come back.';
    END IF;
  END IF;
  IF dispute_submission_written(p_customer, a.submission_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'Confirm the send first, then record what came back.';
  END IF;
  IF jsonb_typeof(p_evidence) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Upload the saved email.';
  END IF;

  -- The same file on this dispute already. Before the day checks: a retry after midnight is still the same email.
  SELECT c.id INTO v_first FROM "DisputeCorrespondence" c
  WHERE c.communication_id = p.communication_id AND c.evidence_sha256 = p_evidence->>'sha256' AND c.duplicate_of IS NULL;
  IF v_first IS NOT NULL THEN
    SELECT c.id INTO v_same FROM "DisputeCorrespondence" c
    WHERE c.communication_id = p.communication_id AND c.evidence_sha256 = p_evidence->>'sha256'
      AND (c.package_id, c.attempt_id, c.kind, c.received_on, c.from_address, c.subject, c.summary, c.customer_update, c.customer_action, c.customer_due_on)
          IS NOT DISTINCT FROM (p.id, p_attempt, p_kind, p_received_on, v_from, v_subject, v_summary, v_update, v_action, p_customer_due_on)
    ORDER BY c.recorded_at, c.id LIMIT 1;
    IF v_same IS NOT NULL THEN
      RETURN jsonb_build_object('outcome', 'existing', 'id', v_same, 'record', dispute_correspondence_summary(v_same));
    ELSIF p_second IS NOT TRUE THEN
      RETURN jsonb_build_object('outcome', 'duplicate', 'id', v_first, 'record', dispute_correspondence_summary(v_first));
    END IF;
  END IF;

  v_today := (clock_timestamp() AT TIME ZONE 'America/New_York')::date;
  IF p_received_on IS NULL OR p_received_on > v_today OR p_received_on < (a.started_at AT TIME ZONE 'America/New_York')::date THEN
    RAISE EXCEPTION 'Enter the day it arrived: from the day of the send to today.';
  END IF;
  IF p_customer_due_on IS NOT NULL AND p_customer_due_on < v_today THEN
    RAISE EXCEPTION 'The customer''s due date is in the past.';
  END IF;

  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_correspondence_recorded', jsonb_build_object(
    'package_id', p.id, 'communication_id', p.communication_id, 'submission_id', a.submission_id, 'attempt_id', p_attempt,
    'kind', p_kind, 'received_on', p_received_on, 'evidence_sha256', p_evidence->>'sha256',
    'customer_update', v_update IS NOT NULL, 'duplicate_of', v_first, 'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeCorrespondence" (
    customer_id, invoice_id, communication_id, package_id, submission_id, attempt_id, kind, received_on, from_address,
    subject, summary, bounced_email, evidence_key, evidence_version_id, evidence_sha256, evidence_bytes, evidence_type,
    customer_update, customer_action, customer_due_on, duplicate_of, recorded_by_sub, recorded_by_name, audit_event_id
  ) VALUES (
    p_customer, p.invoice_id, p.communication_id, p.id, a.submission_id, p_attempt, p_kind, p_received_on, v_from,
    v_subject, v_summary, CASE WHEN p_kind = 'bounce' THEN a.recipient_email END, p_evidence->>'key', p_evidence->>'version_id',
    p_evidence->>'sha256', (p_evidence->>'bytes')::integer, p_evidence->>'type',
    v_update, v_action, p_customer_due_on, v_first, btrim(p_sub), btrim(p_name), v_event
  ) RETURNING id INTO v_id;

  -- Who the update is for: every approver active now, or one row for nobody.
  IF v_update IS NOT NULL THEN
    INSERT INTO "DisputeNoticeRecipient" (customer_id, correspondence_id, portal_user_id, added_by_sub, added_by_name, audit_event_id)
    SELECT p_customer, v_id, u.id, btrim(p_sub), btrim(p_name), v_event
    FROM "PortalUser" u WHERE u.customer_id = p_customer AND dispute_approver_active(p_customer, u.id, clock_timestamp()) IS TRUE;
    IF NOT FOUND THEN
      INSERT INTO "DisputeNoticeRecipient" (customer_id, correspondence_id, portal_user_id, added_by_sub, added_by_name, audit_event_id)
      VALUES (p_customer, v_id, NULL, btrim(p_sub), btrim(p_name), v_event);
    END IF;
  END IF;
  RETURN jsonb_build_object('outcome', 'recorded', 'id', v_id, 'record', dispute_correspondence_summary(v_id));
END;
$$;

-- What staff need to recognize a recorded email.
CREATE FUNCTION dispute_correspondence_summary(p_correspondence uuid) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object('id', c.id, 'kind', c.kind, 'received_on', c.received_on, 'from', c.from_address, 'subject', c.subject,
                            'summary', c.summary, 'customer_update', c.customer_update, 'by', c.recorded_by_name, 'at', c.recorded_at)
  FROM "DisputeCorrespondence" c WHERE c.id = p_correspondence
$$;

-- The latest bounce of this bounce's address for its customer. A verification names it, never an older one.
CREATE FUNCTION dispute_latest_bounce(p_customer uuid, p_email text) RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT b.id FROM "DisputeCorrespondence" b
  WHERE b.customer_id = p_customer AND b.kind = 'bounce' AND lower(b.bounced_email) = lower(btrim(p_email))
  ORDER BY b.recorded_at DESC, b.id DESC LIMIT 1
$$;

CREATE FUNCTION record_dispute_bounce_resolution(p_customer uuid, p_correspondence uuid, p_kind text, p_note text, p_sub text, p_name text) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_note text;
  v_email text;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  IF p_kind IS NULL OR p_kind NOT IN ('address_verified', 'dispute_handled') THEN
    RAISE EXCEPTION 'Choose what you did about the bounce.';
  END IF;
  v_note := dispute_staff_text(p_note, 3, 1000, CASE WHEN p_kind = 'address_verified'
    THEN 'Say how you checked that the address works, 3 to 1,000 characters.'
    ELSE 'Say how the bounced dispute was handled, 3 to 1,000 characters.' END);
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  SELECT bounced_email INTO v_email FROM "DisputeCorrespondence" WHERE id = p_correspondence AND customer_id = p_customer AND kind = 'bounce';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That bounce was not found.';
  END IF;
  IF p_kind = 'address_verified' AND dispute_latest_bounce(p_customer, v_email) IS DISTINCT FROM p_correspondence THEN
    RAISE EXCEPTION 'A newer bounce of this address was recorded. Reload, and verify the address on the latest one.';
  END IF;
  IF EXISTS (SELECT 1 FROM "DisputeBounceResolution" r WHERE r.correspondence_id = p_correspondence AND r.kind = p_kind) THEN
    RAISE EXCEPTION 'That was already recorded for this bounce.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_bounce_' || p_kind, jsonb_build_object(
    'correspondence_id', p_correspondence, 'email', v_email, 'note', v_note, 'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeBounceResolution" (customer_id, correspondence_id, kind, note, staff_sub, staff_name, audit_event_id)
  VALUES (p_customer, p_correspondence, p_kind, v_note, btrim(p_sub), btrim(p_name), v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- p_replaces: the latest follow-up staff saw (open or done), null for the first. A stale tab is refused.
CREATE FUNCTION record_dispute_next_action(p_customer uuid, p_invoice uuid, p_follow_up_on date, p_action text, p_replaces uuid, p_sub text, p_name text) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_action text;
  v_today date;
  v_comm uuid;
  v_latest uuid;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  v_action := dispute_staff_text(p_action, 3, 500, 'Say what to do, 3 to 500 characters.');
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  SELECT c.id INTO v_comm FROM "DisputeCommunication" c
  WHERE c.customer_id = p_customer AND c.invoice_id = p_invoice AND c.purpose = 'initial_dispute'
    AND EXISTS (SELECT 1 FROM "DisputePackage" p WHERE p.communication_id = c.id);
  IF v_comm IS NULL THEN
    RAISE EXCEPTION 'That dispute was not found.';
  END IF;
  v_today := (clock_timestamp() AT TIME ZONE 'America/New_York')::date;
  IF p_follow_up_on IS NULL OR p_follow_up_on < v_today OR p_follow_up_on > v_today + 366 THEN
    RAISE EXCEPTION 'Choose a follow-up day from today to a year from now.';
  END IF;
  SELECT n.id INTO v_latest FROM "DisputeNextAction" n
  WHERE n.communication_id = v_comm AND NOT EXISTS (SELECT 1 FROM "DisputeNextAction" s WHERE s.supersedes_id = n.id);
  IF v_latest IS DISTINCT FROM p_replaces THEN
    RAISE EXCEPTION 'The follow-up changed since you opened this. Reload.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_follow_up_set', jsonb_build_object(
    'communication_id', v_comm, 'follow_up_on', p_follow_up_on, 'action', v_action, 'supersedes_id', v_latest, 'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeNextAction" (customer_id, invoice_id, communication_id, follow_up_on, action, supersedes_id, staff_sub, staff_name, audit_event_id)
  VALUES (p_customer, p_invoice, v_comm, p_follow_up_on, v_action, v_latest, btrim(p_sub), btrim(p_name), v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE FUNCTION finish_dispute_next_action(p_customer uuid, p_action uuid, p_sub text, p_name text) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT EXISTS (
    SELECT 1 FROM "DisputeNextAction" n WHERE n.id = p_action AND n.customer_id = p_customer
      AND NOT EXISTS (SELECT 1 FROM "DisputeNextAction" s WHERE s.supersedes_id = n.id)
      AND NOT EXISTS (SELECT 1 FROM "DisputeNextActionDone" d WHERE d.next_action_id = n.id)
  ) THEN
    RAISE EXCEPTION 'The follow-up changed since you opened this. Reload.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_follow_up_done', jsonb_build_object('next_action_id', p_action, 'staff_sub', btrim(p_sub)))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeNextActionDone" (customer_id, next_action_id, staff_sub, staff_name, audit_event_id)
  VALUES (p_customer, p_action, btrim(p_sub), btrim(p_name), v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. Notices about an update. record_dispute_notice (approval requested) is unchanged.
--    The app claims one recipient, emails that person only, and records the result, one recipient at a time.
-- ---------------------------------------------------------------------------
-- One recipient's standing at p_at:
--   sent: told; never emailed again. resolved: staff dealt with it by hand; never emailed again.
--   sending: claimed less than 5 minutes ago, no result yet.
--   nobody: the row written when the customer had no active approver.
--   inactive: no longer an active approver; not emailed, and listed until staff resolve it.
--   interrupted: the latest claim is older than 5 minutes and has no result, because the app stopped or SES gave no
--     clear answer. The email may have gone out.
--   interrupted_inactive: the same, and the person is no longer an active approver, so there is no retry.
--   failed: the latest try failed. not_sent: never tried.
CREATE FUNCTION dispute_recipient_status(p_recipient uuid, p_at timestamptz) RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM "DisputeCustomerNotice" n WHERE n.recipient_id = r.id AND n.state = 'sent') THEN 'sent'
    WHEN EXISTS (SELECT 1 FROM "DisputeNoticeResolution" x WHERE x.recipient_id = r.id) THEN 'resolved'
    WHEN c.id IS NOT NULL AND NOT c.done AND p_at < c.at + interval '5 minutes' THEN 'sending'
    WHEN r.portal_user_id IS NULL THEN 'nobody'
    WHEN dispute_approver_active(r.customer_id, r.portal_user_id, p_at) IS NOT TRUE
      THEN CASE WHEN c.id IS NOT NULL AND NOT c.done THEN 'interrupted_inactive' ELSE 'inactive' END
    WHEN c.id IS NULL THEN 'not_sent'
    WHEN c.done THEN 'failed'
    ELSE 'interrupted'
  END
  FROM "DisputeNoticeRecipient" r
  LEFT JOIN LATERAL (
    SELECT k.id, k.at, EXISTS (SELECT 1 FROM "DisputeCustomerNotice" n WHERE n.claim_id = k.id) AS done
    FROM "DisputeNoticeClaim" k WHERE k.recipient_id = r.id ORDER BY k.at DESC, k.id DESC LIMIT 1
  ) c ON true
  WHERE r.id = p_recipient
$$;

-- Everyone one update is for, and what is left to do. The nobody row ends once staff add someone, who then has a row.
CREATE FUNCTION dispute_update_recipients(p_correspondence uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', r.id, 'email', u.email, 'status', x.status,
    'can_send', x.status IN ('not_sent', 'failed', 'interrupted'),
    'outstanding', x.status NOT IN ('sent', 'resolved') AND (r.portal_user_id IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM "DisputeNoticeRecipient" o WHERE o.correspondence_id = r.correspondence_id AND o.portal_user_id IS NOT NULL)),
    'error', (SELECT n.error FROM "DisputeCustomerNotice" n WHERE n.recipient_id = r.id ORDER BY n.at DESC, n.id DESC LIMIT 1),
    'at', COALESCE((SELECT max(n.at) FROM "DisputeCustomerNotice" n WHERE n.recipient_id = r.id), r.at),
    'resolution', (SELECT jsonb_build_object('note', z.note, 'by', z.staff_name, 'at', z.at) FROM "DisputeNoticeResolution" z WHERE z.recipient_id = r.id)
  ) ORDER BY u.email NULLS FIRST, r.id), '[]'::jsonb)
  FROM "DisputeNoticeRecipient" r
  LEFT JOIN "PortalUser" u ON u.id = r.portal_user_id
  CROSS JOIN LATERAL (SELECT dispute_recipient_status(r.id, p_at) AS status) x
  WHERE r.correspondence_id = p_correspondence
$$;

-- Approvers staff may add to an update and tell deliberately: only while nobody it is for could be told, that is,
-- every recipient is nobody or no longer an active approver.
CREATE FUNCTION dispute_update_addable(p_correspondence uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('portal_user_id', u.id, 'email', u.email) ORDER BY u.email, u.id), '[]'::jsonb)
  FROM "DisputeCorrespondence" c
  JOIN "PortalUser" u ON u.customer_id = c.customer_id
  WHERE c.id = p_correspondence AND c.customer_update IS NOT NULL
    AND dispute_approver_active(c.customer_id, u.id, p_at) IS TRUE
    AND EXISTS (SELECT 1 FROM "DisputeNoticeRecipient" r WHERE r.correspondence_id = c.id)
    AND NOT EXISTS (SELECT 1 FROM "DisputeNoticeRecipient" r WHERE r.correspondence_id = c.id
                    AND (r.portal_user_id = u.id OR dispute_recipient_status(r.id, p_at) NOT IN ('nobody', 'inactive', 'interrupted_inactive')))
$$;

CREATE FUNCTION staff_dispute_update_recipients(p_customer uuid, p_correspondence uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT dispute_update_recipients(c.id, p_at) FROM "DisputeCorrespondence" c WHERE c.id = p_correspondence AND c.customer_id = p_customer
$$;

-- Claims one recipient right before their email. Locks the customer first, as removing an approver and ending the
-- authorization do, so the person is an active approver at that moment and only one try holds the claim.
-- Returns { status } alone when they must not be emailed, else { status: 'claimed', claim_id, email, package_id, kind, due_on }.
CREATE FUNCTION claim_dispute_notice(p_customer uuid, p_recipient uuid, p_actor text) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status text;
  v_event uuid;
  v_claim uuid;
BEGIN
  IF p_actor IS NULL OR char_length(btrim(p_actor)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'A notice needs an actor.';
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM "DisputeNoticeRecipient" WHERE id = p_recipient AND customer_id = p_customer) THEN
    RAISE EXCEPTION 'That notice was not found.';
  END IF;
  v_status := dispute_recipient_status(p_recipient, clock_timestamp());
  IF (v_status IN ('not_sent', 'failed', 'interrupted')) IS NOT TRUE THEN
    RETURN jsonb_build_object('status', v_status);
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_actor), 'dispute_notice_claimed', jsonb_build_object('recipient_id', p_recipient, 'was', v_status))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeNoticeClaim" (customer_id, recipient_id, actor, audit_event_id)
  VALUES (p_customer, p_recipient, btrim(p_actor), v_event) RETURNING id INTO v_claim;
  RETURN (
    SELECT jsonb_build_object(
      'status', 'claimed', 'claim_id', v_claim, 'email', u.email, 'package_id', c.package_id,
      'kind', CASE WHEN c.customer_action IS NULL THEN 'carrier_response' ELSE 'action_required' END, 'due_on', c.customer_due_on)
    FROM "DisputeNoticeRecipient" r
    JOIN "DisputeCorrespondence" c ON c.id = r.correspondence_id
    JOIN "PortalUser" u ON u.id = r.portal_user_id
    WHERE r.id = p_recipient
  );
END;
$$;

-- The result of one claim. p_email: the address the claim gave. Recording the same result again changes nothing.
CREATE FUNCTION record_dispute_update_notice(
  p_customer uuid,
  p_claim uuid,
  p_email text,
  p_state text,
  p_ses_message_id text,
  p_error text,
  p_actor text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  r "DisputeNoticeRecipient"%ROWTYPE;
  c "DisputeCorrespondence"%ROWTYPE;
  v_kind text;
  v_event uuid;
  v_id uuid;
BEGIN
  IF p_actor IS NULL OR char_length(btrim(p_actor)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'A notice needs an actor.';
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  SELECT x.* INTO r FROM "DisputeNoticeRecipient" x JOIN "DisputeNoticeClaim" k ON k.recipient_id = x.id
  WHERE k.id = p_claim AND k.customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That notice was not found.';
  END IF;
  SELECT n.id INTO v_id FROM "DisputeCustomerNotice" n WHERE n.claim_id = p_claim;
  IF v_id IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM "DisputeCustomerNotice" n WHERE n.id = v_id AND n.state = p_state AND n.ses_message_id IS NOT DISTINCT FROM p_ses_message_id) THEN
      RETURN v_id;
    END IF;
    RAISE EXCEPTION 'That notice already has a result.';
  END IF;
  SELECT * INTO c FROM "DisputeCorrespondence" WHERE id = r.correspondence_id;
  v_kind := CASE WHEN c.customer_action IS NULL THEN 'carrier_response' ELSE 'action_required' END;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_actor), 'dispute_notice_' || p_state, jsonb_build_object(
    'package_id', c.package_id, 'correspondence_id', c.id, 'recipient_id', r.id, 'claim_id', p_claim, 'kind', v_kind,
    'portal_user_id', r.portal_user_id, 'ses_message_id', p_ses_message_id, 'error', left(p_error, 200)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeCustomerNotice" (customer_id, package_id, correspondence_id, recipient_id, claim_id, kind, portal_user_id, email, state, ses_message_id, error, actor, audit_event_id)
  VALUES (p_customer, c.package_id, c.id, r.id, p_claim, v_kind, r.portal_user_id, p_email, p_state, p_ses_message_id, left(p_error, 200), btrim(p_actor), v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Staff name one active approver for an update nobody could be told about. Nothing is sent here.
CREATE FUNCTION add_dispute_notice_recipient(p_customer uuid, p_correspondence uuid, p_portal_user uuid, p_sub text, p_name text) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT EXISTS (
    SELECT 1 FROM "DisputeCorrespondence" c, jsonb_array_elements(dispute_update_addable(c.id, clock_timestamp())) a
    WHERE c.id = p_correspondence AND c.customer_id = p_customer AND a->>'portal_user_id' = p_portal_user::text
  ) THEN
    RAISE EXCEPTION 'That person cannot be added to this update. Reload.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_notice_recipient_added', jsonb_build_object(
    'correspondence_id', p_correspondence, 'portal_user_id', p_portal_user, 'staff_sub', btrim(p_sub)))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeNoticeRecipient" (customer_id, correspondence_id, portal_user_id, added_by_sub, added_by_name, audit_event_id)
  VALUES (p_customer, p_correspondence, p_portal_user, btrim(p_sub), btrim(p_name), v_event) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Where one approver's notice about one package stands at p_at, the approval notices' dispute_recipient_status:
--   sent: told by any try; never emailed again. resolved: staff dealt with it by hand; never emailed again.
--   sending: claimed less than 5 minutes ago, no result yet. closed: the package no longer waits for approval.
--   interrupted: the latest claim is older than 5 minutes and has no result. The email may have gone out.
--   failed: the latest try failed. not_sent: never tried.
-- claim_id: the latest claim while it has no result. notice_id: the latest result. The state names the one staff resolve.
CREATE FUNCTION dispute_approval_notice_state(p_package uuid, p_portal_user uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object('claim_id', k.id, 'notice_id', n.id, 'status', CASE
    WHEN EXISTS (SELECT 1 FROM "DisputeCustomerNotice" x WHERE x.package_id = p_package AND x.portal_user_id = p_portal_user
                 AND x.kind = 'approval_requested' AND x.state = 'sent') THEN 'sent'
    WHEN EXISTS (SELECT 1 FROM "DisputeNoticeResolution" r JOIN "DisputeCustomerNotice" x ON x.id = r.notice_id
                 WHERE x.package_id = p_package AND x.portal_user_id = p_portal_user)
      OR EXISTS (SELECT 1 FROM "DisputeNoticeResolution" r JOIN "DisputeApprovalNoticeClaim" x ON x.id = r.approval_claim_id
                 WHERE x.package_id = p_package AND x.portal_user_id = p_portal_user) THEN 'resolved'
    WHEN k.id IS NOT NULL AND p_at < k.at + interval '5 minutes' THEN 'sending'
    WHEN (dispute_package_state(p_package, p_at)->>'state') IS DISTINCT FROM 'awaiting_approval' THEN 'closed'
    WHEN k.id IS NOT NULL THEN 'interrupted'
    WHEN n.id IS NOT NULL THEN 'failed'
    ELSE 'not_sent'
  END)
  FROM (SELECT 1) one
  LEFT JOIN LATERAL (
    SELECT l.id, l.at FROM (
      SELECT c.id, c.at FROM "DisputeApprovalNoticeClaim" c
      WHERE c.package_id = p_package AND c.portal_user_id = p_portal_user ORDER BY c.at DESC, c.id DESC LIMIT 1
    ) l WHERE NOT EXISTS (SELECT 1 FROM "DisputeCustomerNotice" x WHERE x.approval_claim_id = l.id)
  ) k ON true
  LEFT JOIN LATERAL (
    SELECT x.id FROM "DisputeCustomerNotice" x
    WHERE x.package_id = p_package AND x.portal_user_id = p_portal_user AND x.kind = 'approval_requested'
    ORDER BY x.at DESC, x.id DESC LIMIT 1
  ) n ON true
$$;

-- Claims one approver right before their email about a package, as claim_dispute_notice does for an update: under the
-- customer's lock, so a page opened earlier, a resolution, an earlier success and a second try at the same moment are
-- all seen. Returns { status } alone when they must not be emailed, else { status: 'claimed', claim_id, email, cutoff_at }.
CREATE FUNCTION claim_dispute_approval_notice(p_customer uuid, p_package uuid, p_portal_user uuid, p_actor text) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz;
  v_cutoff timestamptz;
  v_email text;
  v_status text;
  v_event uuid;
  v_claim uuid;
BEGIN
  IF p_actor IS NULL OR char_length(btrim(p_actor)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'A notice needs an actor.';
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  v_now := clock_timestamp();
  SELECT deadline_cutoff_at INTO v_cutoff FROM "DisputePackage" WHERE id = p_package AND customer_id = p_customer;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'closed');
  END IF;
  v_status := dispute_approval_notice_state(p_package, p_portal_user, v_now)->>'status';
  IF (v_status IN ('not_sent', 'failed', 'interrupted')) IS NOT TRUE THEN
    RETURN jsonb_build_object('status', v_status);
  END IF;
  SELECT email INTO v_email FROM "PortalUser" WHERE id = p_portal_user AND customer_id = p_customer;
  IF v_email IS NULL OR dispute_approver_active(p_customer, p_portal_user, v_now) IS NOT TRUE THEN
    RETURN jsonb_build_object('status', 'inactive');
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_actor), 'dispute_notice_claimed', jsonb_build_object(
    'package_id', p_package, 'kind', 'approval_requested', 'portal_user_id', p_portal_user, 'was', v_status))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeApprovalNoticeClaim" (customer_id, package_id, portal_user_id, actor, audit_event_id)
  VALUES (p_customer, p_package, p_portal_user, btrim(p_actor), v_event) RETURNING id INTO v_claim;
  RETURN jsonb_build_object('status', 'claimed', 'claim_id', v_claim, 'email', v_email, 'cutoff_at', v_cutoff);
END;
$$;

-- The result of one claim, as record_dispute_update_notice. record_dispute_notice (20261226120000_dispute_packages)
-- stays for the old app until the merge; the new app does not call it.
CREATE FUNCTION record_dispute_approval_notice(
  p_customer uuid,
  p_claim uuid,
  p_email text,
  p_state text,
  p_ses_message_id text,
  p_error text,
  p_actor text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  k "DisputeApprovalNoticeClaim"%ROWTYPE;
  v_event uuid;
  v_id uuid;
BEGIN
  IF p_actor IS NULL OR char_length(btrim(p_actor)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'A notice needs an actor.';
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  SELECT * INTO k FROM "DisputeApprovalNoticeClaim" WHERE id = p_claim AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That notice was not found.';
  END IF;
  SELECT n.id INTO v_id FROM "DisputeCustomerNotice" n WHERE n.approval_claim_id = p_claim;
  IF v_id IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM "DisputeCustomerNotice" n WHERE n.id = v_id AND n.state = p_state AND n.ses_message_id IS NOT DISTINCT FROM p_ses_message_id) THEN
      RETURN v_id;
    END IF;
    RAISE EXCEPTION 'That notice already has a result.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_actor), 'dispute_notice_' || p_state, jsonb_build_object(
    'package_id', k.package_id, 'claim_id', p_claim, 'kind', 'approval_requested', 'portal_user_id', k.portal_user_id,
    'ses_message_id', p_ses_message_id, 'error', left(p_error, 200)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeCustomerNotice" (customer_id, package_id, approval_claim_id, kind, portal_user_id, email, state, ses_message_id, error, actor, audit_event_id)
  VALUES (p_customer, k.package_id, p_claim, 'approval_requested', k.portal_user_id, p_email, p_state, p_ses_message_id, left(p_error, 200), btrim(p_actor), v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Staff told the customer another way, or the notice no longer matters: one recipient of an update (p_recipient),
-- one failed approval notice (p_notice), or one approval notice whose try has no result (p_claim).
CREATE FUNCTION resolve_dispute_notice(p_customer uuid, p_recipient uuid, p_notice uuid, p_claim uuid, p_note text, p_sub text, p_name text) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_note text;
  v_state jsonb;
  v_open boolean;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  v_note := dispute_staff_text(p_note, 3, 500, 'Say how the customer was told, or why it no longer matters, 3 to 500 characters.');
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF num_nonnulls(p_recipient, p_notice, p_claim) <> 1 THEN
    RAISE EXCEPTION 'That notice was not found.';
  ELSIF p_recipient IS NOT NULL THEN
    IF dispute_recipient_status(p_recipient, clock_timestamp()) = 'sending' THEN
      RAISE EXCEPTION 'This notice is being sent. Reload in a few minutes.';
    END IF;
    SELECT (x->>'outstanding')::boolean INTO v_open
    FROM "DisputeNoticeRecipient" r, jsonb_array_elements(dispute_update_recipients(r.correspondence_id, clock_timestamp())) x
    WHERE r.id = p_recipient AND r.customer_id = p_customer AND x->>'id' = r.id::text;
  ELSE
    SELECT dispute_approval_notice_state(x.package_id, x.portal_user_id, clock_timestamp()) INTO v_state FROM (
      SELECT n.package_id, n.portal_user_id FROM "DisputeCustomerNotice" n
      WHERE n.id = p_notice AND n.customer_id = p_customer AND n.kind = 'approval_requested'
      UNION ALL
      SELECT k.package_id, k.portal_user_id FROM "DisputeApprovalNoticeClaim" k WHERE k.id = p_claim AND k.customer_id = p_customer
    ) x;
    IF v_state->>'status' = 'sending' THEN
      RAISE EXCEPTION 'This notice is being sent. Reload in a few minutes.';
    END IF;
    v_open := CASE WHEN p_claim IS NOT NULL THEN v_state->>'status' = 'interrupted' AND v_state->>'claim_id' = p_claim::text
                   ELSE v_state->>'status' = 'failed' AND v_state->>'notice_id' = p_notice::text END;
  END IF;
  IF v_open IS NOT TRUE THEN
    RAISE EXCEPTION 'That notice no longer needs resolving. Reload.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_notice_resolved', jsonb_build_object(
    'recipient_id', p_recipient, 'notice_id', p_notice, 'approval_claim_id', p_claim, 'note', v_note, 'staff_sub', btrim(p_sub)))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeNoticeResolution" (customer_id, recipient_id, notice_id, approval_claim_id, note, staff_sub, staff_name, audit_event_id)
  VALUES (p_customer, p_recipient, p_notice, p_claim, v_note, btrim(p_sub), btrim(p_name), v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. Replies on findings. record_finding_reply is unchanged and keeps its free-text reference. When staff pick a
--    recorded reply, the reference is built here, and only when that reply and the chosen send are one submission.
-- ---------------------------------------------------------------------------
CREATE FUNCTION dispute_reply_reference(p_customer uuid, p_finding_submission uuid, p_correspondence uuid) RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_ref text;
BEGIN
  SELECT 'Correspondence ' || c.id || ': ' || c.subject INTO v_ref
  FROM "DisputeCorrespondence" c
  JOIN "FindingSubmission" s ON s.submission_id = c.submission_id AND s.customer_id = c.customer_id
  WHERE c.id = p_correspondence AND c.customer_id = p_customer AND c.kind = 'carrier_reply' AND s.id = p_finding_submission;
  IF v_ref IS NULL THEN
    RAISE EXCEPTION 'That recorded reply answers another dispute. Choose the send it answers.';
  END IF;
  RETURN v_ref;
END;
$$;

CREATE FUNCTION staff_finding_replies(p_customer uuid, p_status uuid) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', c.id, 'received_on', c.received_on, 'from', c.from_address, 'subject', c.subject)
                            ORDER BY c.received_on DESC, c.recorded_at DESC, c.id), '[]'::jsonb)
  FROM "DisputeCorrespondence" c
  WHERE c.customer_id = p_customer AND c.kind = 'carrier_reply'
    AND EXISTS (SELECT 1 FROM "FindingSubmission" s WHERE s.customer_id = p_customer AND s.finding_status_id = p_status AND s.submission_id = c.submission_id)
$$;

-- The stored email of one row, for the staff download.
CREATE FUNCTION staff_dispute_correspondence_file(p_customer uuid, p_correspondence uuid) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object('key', c.evidence_key, 'version_id', c.evidence_version_id, 'type', c.evidence_type)
  FROM "DisputeCorrespondence" c WHERE c.id = p_correspondence AND c.customer_id = p_customer
$$;

-- ---------------------------------------------------------------------------
-- 8. Readers. The portal's package page gains 'updates', the customer-facing words only, and what the
--    sends to the carrier came to, in one word each (sent, sending, uncertain or none): 'send_state' for this package's
--    own email, 'other_send_state' for the dispute's other emails. A package that was never sent never says it was.
-- ---------------------------------------------------------------------------
CREATE FUNCTION dispute_send_word(p_states text[]) RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE WHEN 'submitted' = ANY (p_states) THEN 'sent' WHEN 'sending' = ANY (p_states) THEN 'sending'
              WHEN 'outcome_unknown' = ANY (p_states) THEN 'uncertain' ELSE 'none' END
$$;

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
                                             'after_send_started', dispute_withdrawal_after_send(x.id))
                   FROM "DisputePackageWithdrawal" x WHERE x.package_id = p.id),
    'send_state', (SELECT dispute_send_word(array_agg(dispute_attempt_effective_state(a.state, a.started_at, p_at)))
                   FROM "DisputeSendAttempt" a WHERE a.package_id = p.id),
    'other_send_state', (SELECT dispute_send_word(array_agg(dispute_attempt_effective_state(a.state, a.started_at, p_at)))
                         FROM "DisputeSendAttempt" a WHERE a.communication_id = p.communication_id AND a.package_id <> p.id),
    'updates', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', c.id, 'at', c.recorded_at, 'update', c.customer_update, 'action', c.customer_action,
                                          'due_on', c.customer_due_on) ORDER BY c.recorded_at DESC, c.id)
      FROM "DisputeCorrespondence" c WHERE c.package_id = p.id AND c.customer_update IS NOT NULL
    ), '[]'::jsonb)
  ) ELSE '{}'::jsonb END
  FROM "DisputePackage" p
  JOIN "Invoice" i ON i.id = p.invoice_id AND i.customer_id = p.customer_id
  WHERE p.id = p_package
$$;

CREATE FUNCTION dispute_staff_correspondence(p_package uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', c.id,
    'kind', c.kind,
    'attempt_id', c.attempt_id,
    'received_on', c.received_on,
    'from', c.from_address,
    'subject', c.subject,
    'summary', c.summary,
    'bounced_email', c.bounced_email,
    'address_blocked', c.kind = 'bounce' AND dispute_address_bounced(c.customer_id, c.bounced_email),
    'latest_bounce', c.kind = 'bounce' AND dispute_latest_bounce(c.customer_id, c.bounced_email) = c.id,
    'address_verified', (SELECT jsonb_build_object('note', r.note, 'by', r.staff_name, 'at', r.at) FROM "DisputeBounceResolution" r
                         WHERE r.correspondence_id = c.id AND r.kind = 'address_verified'),
    'dispute_handled', (SELECT jsonb_build_object('note', r.note, 'by', r.staff_name, 'at', r.at) FROM "DisputeBounceResolution" r
                        WHERE r.correspondence_id = c.id AND r.kind = 'dispute_handled'),
    'customer_update', c.customer_update,
    'customer_action', c.customer_action,
    'customer_due_on', c.customer_due_on,
    'by', c.recorded_by_name,
    'at', c.recorded_at,
    'duplicate_of', c.duplicate_of,
    'recipients', dispute_update_recipients(c.id, p_at),
    'addable', dispute_update_addable(c.id, p_at)
  ) ORDER BY c.recorded_at DESC, c.id), '[]'::jsonb)
  FROM "DisputeCorrespondence" c WHERE c.package_id = p_package
$$;

-- As in 20261229120000_dispute_sending, with each package's correspondence, whether its recipient bounced, the
-- dispute's latest follow-up, and the addresses in the latest draft's contact that a bounce blocks. 'notices' stays approval notices only.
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
    'blocked_addresses', to_jsonb(dispute_blocked_addresses(p_customer, (
      SELECT v.contact FROM "DisputeDraftVersion" v
      WHERE v.customer_id = p_customer AND v.invoice_id = p_invoice ORDER BY v.version_number DESC LIMIT 1
    ))),
    'follow_up', (
      SELECT jsonb_build_object('id', n.id, 'follow_up_on', n.follow_up_on, 'action', n.action, 'by', n.staff_name, 'at', n.at,
                                'done', (SELECT jsonb_build_object('by', d.staff_name, 'at', d.at) FROM "DisputeNextActionDone" d WHERE d.next_action_id = n.id))
      FROM "DisputeNextAction" n
      WHERE n.customer_id = p_customer AND n.invoice_id = p_invoice
        AND NOT EXISTS (SELECT 1 FROM "DisputeNextAction" s WHERE s.supersedes_id = n.id)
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
        'recipient_bounced', dispute_address_bounced(p_customer, p.recipient_email),
        'correspondence', dispute_staff_correspondence(p.id, p_at),
        'notices', COALESCE((
          SELECT jsonb_agg(jsonb_build_object('id', n.id, 'portal_user_id', n.portal_user_id, 'email', n.email, 'state', n.state,
                                              'error', n.error, 'at', n.at,
                                              'resend', x.state->>'status' = 'failed' AND x.state->>'notice_id' = n.id::text
                                                AND dispute_approver_active(p_customer, n.portal_user_id, p_at) IS TRUE) ORDER BY n.at, n.id)
          FROM "DisputeCustomerNotice" n
          CROSS JOIN LATERAL (SELECT dispute_approval_notice_state(p.id, n.portal_user_id, p_at) AS state) x
          WHERE n.package_id = p.id AND n.kind = 'approval_requested'
        ), '[]'::jsonb),
        'unnotified', COALESCE((
          SELECT jsonb_agg(a ORDER BY a->>'email', a->>'portal_user_id')
          FROM jsonb_array_elements(staff_dispute_notice_recipients(p_customer, p.id, p_at)->'approvers') a
          WHERE dispute_approval_notice_state(p.id, (a->>'portal_user_id')::uuid, p_at)->>'status' = 'not_sent'
        ), '[]'::jsonb),
        -- Tries that have no result: under way, or stopped. Only a person's latest one may be tried again.
        'unfinished_notices', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'id', k.id, 'portal_user_id', k.portal_user_id, 'email', u.email, 'at', k.at,
            'status', CASE WHEN p_at < k.at + interval '5 minutes' THEN 'sending' ELSE 'interrupted' END,
            'can_send', x.state->>'status' = 'interrupted' AND x.state->>'claim_id' = k.id::text
              AND dispute_approver_active(p_customer, k.portal_user_id, p_at) IS TRUE) ORDER BY k.at, k.id)
          FROM "DisputeApprovalNoticeClaim" k
          JOIN "PortalUser" u ON u.id = k.portal_user_id
          CROSS JOIN LATERAL (SELECT dispute_approval_notice_state(p.id, k.portal_user_id, p_at) AS state) x
          WHERE k.package_id = p.id AND NOT EXISTS (SELECT 1 FROM "DisputeCustomerNotice" n WHERE n.approval_claim_id = k.id)
        ), '[]'::jsonb)
      ) ORDER BY p.prepared_at DESC, p.id DESC)
      FROM "DisputePackage" p WHERE p.customer_id = p_customer AND p.invoice_id = p_invoice
    ), '[]'::jsonb)
  )
$$;

-- How close a dispute's cutoff is: none, passed, close (the last day it can be sent is within 5 New York business
-- days, Monday to Friday, after today) or open.
CREATE FUNCTION dispute_deadline_state(p_cutoff timestamptz, p_at timestamptz) RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN p_cutoff IS NULL THEN 'none'
    WHEN p_at >= p_cutoff THEN 'passed'
    WHEN p_cutoff > p_at + interval '10 days' THEN 'open'
    WHEN (SELECT count(*) FROM generate_series(
            (p_at AT TIME ZONE 'America/New_York')::date + 1,
            ((p_cutoff - interval '1 minute') AT TIME ZONE 'America/New_York')::date,
            interval '1 day') d
          WHERE extract(isodow FROM d) < 6) <= 5 THEN 'close'
    ELSE 'open'
  END
$$;

-- The staff Disputes page: four lists over every customer, read at p_at. Writes nothing.
--   follow_ups: open follow-ups due by today (New York), and every bounce whose dispute staff have not handled.
--   uncertain: every send whose outcome is unknown, a stale 'sending' included (dispute_attempt_effective_state).
--   notices: everyone a customer update is for who was not told, and failed approval notices that still need someone.
--   authorizations: customers whose latest authorization ends within 30 days, or ended while disputes are open. An
--     open dispute: a finding disputed, or accepted or realized below its agreed amount, or an unconfirmed send.
CREATE FUNCTION staff_dispute_lists(p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_today date;
BEGIN
  IF p_at IS NULL THEN
    RAISE EXCEPTION 'The dispute lists need a moment.';
  END IF;
  v_today := (p_at AT TIME ZONE 'America/New_York')::date;
  RETURN jsonb_build_object(
    'follow_ups', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'type', x.type, 'id', x.id, 'customer_id', x.customer_id, 'customer', cu.display_name, 'invoice_id', x.invoice_id,
        'invoice_number', i.invoice_number, 'carrier', i.billing_party, 'due_on', x.due_on, 'text', x.text,
        'address_blocked', x.type = 'bounce' AND dispute_address_bounced(x.customer_id, x.text),
        'cutoff_at', p.deadline_cutoff_at, 'deadline_state', dispute_deadline_state(p.deadline_cutoff_at, p_at)
      ) ORDER BY x.due_on, x.id)
      FROM (
        SELECT 'next_action' AS type, n.id, n.customer_id, n.invoice_id, n.communication_id, NULL::uuid AS package_id, n.follow_up_on AS due_on, n.action AS text
        FROM "DisputeNextAction" n
        WHERE n.follow_up_on <= v_today
          AND NOT EXISTS (SELECT 1 FROM "DisputeNextAction" s WHERE s.supersedes_id = n.id)
          AND NOT EXISTS (SELECT 1 FROM "DisputeNextActionDone" d WHERE d.next_action_id = n.id)
        UNION ALL
        SELECT 'bounce', b.id, b.customer_id, b.invoice_id, b.communication_id, b.package_id, b.received_on, b.bounced_email
        FROM "DisputeCorrespondence" b
        WHERE b.kind = 'bounce'
          AND NOT EXISTS (SELECT 1 FROM "DisputeBounceResolution" r WHERE r.correspondence_id = b.id AND r.kind = 'dispute_handled')
      ) x
      JOIN "Customer" cu ON cu.id = x.customer_id
      JOIN "Invoice" i ON i.id = x.invoice_id AND i.customer_id = x.customer_id
      -- A bounce's own package; for a follow-up the dispute's sent package, else its newest.
      LEFT JOIN LATERAL (
        SELECT q.deadline_cutoff_at FROM "DisputePackage" q
        WHERE q.communication_id = x.communication_id AND (x.package_id IS NULL OR q.id = x.package_id)
        ORDER BY dispute_send_started(q.id) DESC, q.prepared_at DESC, q.id DESC LIMIT 1
      ) p ON true
    ), '[]'::jsonb),
    'uncertain', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', a.id, 'customer_id', a.customer_id, 'customer', cu.display_name, 'invoice_id', a.invoice_id,
        'invoice_number', i.invoice_number, 'carrier', i.billing_party, 'reference', p.reference,
        'recipient_email', a.recipient_email, 'started_at', a.started_at, 'confirmed', x.confirmed,
        'cutoff_at', p.deadline_cutoff_at, 'deadline_state', x.deadline
      ) ORDER BY x.confirmed, x.deadline <> 'close', p.deadline_cutoff_at NULLS LAST, a.started_at, a.id)
      FROM "DisputeSendAttempt" a
      JOIN "DisputePackage" p ON p.id = a.package_id
      JOIN "Customer" cu ON cu.id = a.customer_id
      JOIN "Invoice" i ON i.id = a.invoice_id AND i.customer_id = a.customer_id
      CROSS JOIN LATERAL (SELECT dispute_submission_written(a.customer_id, a.submission_id) AS confirmed,
                                 dispute_deadline_state(p.deadline_cutoff_at, p_at) AS deadline) x
      WHERE dispute_attempt_effective_state(a.state, a.started_at, p_at) = 'outcome_unknown'
    ), '[]'::jsonb),
    'notices', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'notice_id', x.notice_id, 'claim_id', x.claim_id, 'recipient_id', x.recipient_id, 'status', x.status, 'kind', x.kind,
        'correspondence_id', x.correspondence_id, 'package_id', x.package_id, 'portal_user_id', x.portal_user_id,
        'email', x.email, 'error', x.error, 'at', x.at, 'can_send', x.can_send, 'addable', x.addable,
        'customer_id', x.customer_id, 'customer', cu.display_name, 'invoice_id', p.invoice_id,
        'invoice_number', i.invoice_number, 'carrier', i.billing_party
      ) ORDER BY x.at, x.notice_id, x.claim_id, x.recipient_id)
      FROM (
        -- One row per approver and package: the failed notice, or the try that has no result.
        SELECT n.id AS notice_id, k.id AS claim_id, NULL::text AS recipient_id, z.state->>'status' AS status, 'approval_requested' AS kind,
               NULL::uuid AS correspondence_id, q.package_id, q.portal_user_id, u.email, n.error, COALESCE(k.at, n.at) AS at, q.customer_id,
               z.state->>'status' <> 'sending' AND dispute_approver_active(q.customer_id, q.portal_user_id, p_at) AS can_send, '[]'::jsonb AS addable
        FROM (
          SELECT f.customer_id, f.package_id, f.portal_user_id FROM "DisputeCustomerNotice" f WHERE f.kind = 'approval_requested' AND f.state = 'failed'
          UNION SELECT c.customer_id, c.package_id, c.portal_user_id FROM "DisputeApprovalNoticeClaim" c
        ) q
        JOIN "PortalUser" u ON u.id = q.portal_user_id
        CROSS JOIN LATERAL (SELECT dispute_approval_notice_state(q.package_id, q.portal_user_id, p_at) AS state) z
        LEFT JOIN "DisputeApprovalNoticeClaim" k ON k.id = (z.state->>'claim_id')::uuid
        LEFT JOIN "DisputeCustomerNotice" n ON k.id IS NULL AND n.id = (z.state->>'notice_id')::uuid
        WHERE z.state->>'status' IN ('failed', 'sending', 'interrupted')
        UNION ALL
        SELECT NULL, NULL, r->>'id', r->>'status', CASE WHEN c.customer_action IS NULL THEN 'carrier_response' ELSE 'action_required' END, c.id, c.package_id,
               NULL, r->>'email', r->>'error', (r->>'at')::timestamptz, c.customer_id, (r->>'can_send')::boolean, dispute_update_addable(c.id, p_at)
        FROM "DisputeCorrespondence" c, jsonb_array_elements(dispute_update_recipients(c.id, p_at)) r
        WHERE c.customer_update IS NOT NULL AND (r->>'outstanding')::boolean
      ) x
      JOIN "DisputePackage" p ON p.id = x.package_id
      JOIN "Customer" cu ON cu.id = x.customer_id
      JOIN "Invoice" i ON i.id = p.invoice_id AND i.customer_id = p.customer_id
    ), '[]'::jsonb),
    'authorizations', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'customer_id', x.id, 'customer', x.display_name, 'state', x.auth->>'state', 'valid_until', x.auth->>'valid_until',
        'open_disputes', x.open_disputes
      ) ORDER BY (x.auth->>'state') IN ('current', 'not_yet_valid'), x.auth->>'valid_until', x.display_name, x.id)
      FROM (
        SELECT cu.id, cu.display_name, customer_authorization_state(cu.id, p_at) AS auth, (
          SELECT count(DISTINCT o.invoice_id) FROM (
            SELECT s.invoice_id FROM "FindingStatus" s
            WHERE s.customer_id = cu.id
              AND (s.status = 'disputed' OR (s.status IN ('accepted', 'realized') AND finding_realized_net(cu.id, s.id) < s.agreed_amount))
            UNION ALL
            SELECT a.invoice_id FROM "DisputeSendAttempt" a
            WHERE a.customer_id = cu.id AND a.state IN ('sending', 'outcome_unknown')
              AND dispute_submission_written(a.customer_id, a.submission_id) IS NOT TRUE
          ) o
        ) AS open_disputes
        FROM "Customer" cu WHERE cu.kind = 'customer' AND customer_authorization_id(cu.id) IS NOT NULL
      ) x
      WHERE ((x.auth->>'state') IN ('current', 'not_yet_valid') AND (x.auth->>'valid_until')::date <= v_today + 30)
         OR ((x.auth->>'state') NOT IN ('current', 'not_yet_valid') AND x.open_disputes > 0)
    ), '[]'::jsonb)
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- 9. Grants. Tables: none for any application role (section 3). dd_app runs the staff functions.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION dispute_correspondence_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_address_bounced(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_package_bounced_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_bounced_message(text, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_recipient_options(jsonb, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_blocked_addresses(uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_selection_fits(jsonb, text, uuid, text, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_correspondence_summary(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_latest_bounce(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_recipient_status(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_update_recipients(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_update_addable(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION claim_dispute_notice(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION add_dispute_notice_recipient(uuid, uuid, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_dispute_correspondence(uuid, uuid, uuid, text, date, text, text, text, jsonb, text, text, date, boolean, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_dispute_bounce_resolution(uuid, uuid, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_dispute_next_action(uuid, uuid, date, text, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION finish_dispute_next_action(uuid, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_dispute_update_recipients(uuid, uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_dispute_update_notice(uuid, uuid, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_any_send_started(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_withdrawal_after_send(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_withdrawn(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_lapse_on_withdrawal() FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_send_word(text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_approval_notice_state(uuid, uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION claim_dispute_approval_notice(uuid, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_dispute_approval_notice(uuid, uuid, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION resolve_dispute_notice(uuid, uuid, uuid, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_reply_reference(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_finding_replies(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_dispute_correspondence_file(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_staff_correspondence(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_deadline_state(timestamptz, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_dispute_lists(timestamptz) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION record_dispute_correspondence(uuid, uuid, uuid, text, date, text, text, text, jsonb, text, text, date, boolean, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION record_dispute_bounce_resolution(uuid, uuid, text, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION record_dispute_next_action(uuid, uuid, date, text, uuid, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION finish_dispute_next_action(uuid, uuid, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_dispute_update_recipients(uuid, uuid, timestamptz) TO dd_app;
GRANT EXECUTE ON FUNCTION claim_dispute_notice(uuid, uuid, text) TO dd_app;
GRANT EXECUTE ON FUNCTION claim_dispute_approval_notice(uuid, uuid, uuid, text) TO dd_app;
GRANT EXECUTE ON FUNCTION record_dispute_approval_notice(uuid, uuid, text, text, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION add_dispute_notice_recipient(uuid, uuid, uuid, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION record_dispute_update_notice(uuid, uuid, text, text, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION resolve_dispute_notice(uuid, uuid, uuid, uuid, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION dispute_reply_reference(uuid, uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_finding_replies(uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_dispute_correspondence_file(uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_dispute_lists(timestamptz) TO dd_app;

-- ---------------------------------------------------------------------------
-- 10. Sample data purge (as redefined by 20261229120000_dispute_sending). The eight new tables refuse a prospect,
--     so the purge checks they are empty.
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
    -- D3a-3 (20261229120000_dispute_sending).
    'DisputeSendAttempt', 'DisputeResendAcknowledgment', 'DisputeSendEvidence',
    -- D3a-4a (this migration).
    'DisputeCorrespondence', 'DisputeBounceResolution', 'DisputeNextAction', 'DisputeNextActionDone',
    'DisputeNoticeRecipient', 'DisputeNoticeClaim', 'DisputeApprovalNoticeClaim', 'DisputeNoticeResolution'
  ]::text[]
$fn$;
