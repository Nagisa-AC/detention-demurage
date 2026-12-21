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
-- rows, and 'notices' in staff_dispute_packages still lists approval notices only.

-- ---------------------------------------------------------------------------
-- 1. Correspondence. One row per email that came back, tied to one dispute: the communication, the package whose
--    portal page shows the customer update, the logical submission, and the send it answers when known.
--    subject, summary, from_address and the evidence are internal. customer_update, customer_action and
--    customer_due_on are written for the customer and are the only parts the portal shows.
--    Evidence is a saved email (.eml) today; evidence_type and the key's extension leave room for a PDF or an
--    image (carrier portal replies, D3b) by widening one CHECK.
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
--     a later reply from the carrier never does.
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
-- 3. Customer notices (3.12). Two new kinds, each about one correspondence row. With no active approver one failed
--    row without a recipient is kept; staff tell the customer another way and resolve it by hand.
-- ---------------------------------------------------------------------------
ALTER TABLE "DisputeCustomerNotice" ADD COLUMN "correspondence_id" UUID;
ALTER TABLE "DisputeCustomerNotice" ALTER COLUMN "portal_user_id" DROP NOT NULL;
ALTER TABLE "DisputeCustomerNotice" ALTER COLUMN "email" DROP NOT NULL;
ALTER TABLE "DisputeCustomerNotice" DROP CONSTRAINT "DisputeCustomerNotice_kind_check";
ALTER TABLE "DisputeCustomerNotice" ADD CONSTRAINT "DisputeCustomerNotice_kind_check" CHECK (
  (kind = 'approval_requested' AND correspondence_id IS NULL)
  OR (kind IN ('carrier_response', 'action_required') AND correspondence_id IS NOT NULL)
);
ALTER TABLE "DisputeCustomerNotice" ADD CONSTRAINT "DisputeCustomerNotice_recipient_check" CHECK (
  (portal_user_id IS NOT NULL AND email IS NOT NULL)
  OR (portal_user_id IS NULL AND email IS NULL AND kind <> 'approval_requested' AND state = 'failed')
);
CREATE UNIQUE INDEX "DisputeCustomerNotice_id_customer_key" ON "DisputeCustomerNotice"("id", "customer_id");
CREATE INDEX "DisputeCustomerNotice_correspondence_id_idx" ON "DisputeCustomerNotice"("correspondence_id");
ALTER TABLE "DisputeCustomerNotice" ADD CONSTRAINT "DisputeCustomerNotice_correspondence_fkey"
  FOREIGN KEY ("correspondence_id", "package_id") REFERENCES "DisputeCorrespondence"("id", "package_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "DisputeNoticeResolution" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "notice_id" UUID NOT NULL,
    "note" TEXT NOT NULL,
    "staff_sub" TEXT NOT NULL,
    "staff_name" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputeNoticeResolution_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputeNoticeResolution_note_check" CHECK (char_length(btrim(note)) BETWEEN 3 AND 500)
);
CREATE UNIQUE INDEX "DisputeNoticeResolution_notice_key" ON "DisputeNoticeResolution"("notice_id");
CREATE INDEX "DisputeNoticeResolution_customer_id_idx" ON "DisputeNoticeResolution"("customer_id");
ALTER TABLE "DisputeNoticeResolution" ADD CONSTRAINT "DisputeNoticeResolution_notice_fkey"
  FOREIGN KEY ("notice_id", "customer_id") REFERENCES "DisputeCustomerNotice"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeNoticeResolution" ADD CONSTRAINT "DisputeNoticeResolution_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['DisputeCorrespondence', 'DisputeBounceResolution', 'DisputeNextAction', 'DisputeNextActionDone', 'DisputeNoticeResolution'] LOOP
    EXECUTE format('CREATE TRIGGER dispute_row_immutable BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION dispute_row_immutable()', t);
    EXECUTE format('CREATE TRIGGER prospect_refused BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION prospect_refused(%L)', t, 'carrier correspondence');
    EXECUTE format('REVOKE ALL ON TABLE %I FROM PUBLIC', t);
    EXECUTE format('REVOKE ALL ON TABLE %I FROM dd_app, dd_portal, dd_portal_reader', t);
  END LOOP;
END
$$;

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

-- No new package to a bounced address, so a customer is never asked to approve an email that cannot be sent.
CREATE FUNCTION dispute_package_bounced_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF dispute_address_bounced(NEW.customer_id, NEW.recipient_email) IS NOT FALSE THEN
    RAISE EXCEPTION 'An email to that address bounced. Correct the carrier''s dispute contact, or verify the address on the bounce, first.';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER dispute_package_bounced_guard BEFORE INSERT ON "DisputePackage"
  FOR EACH ROW EXECUTE FUNCTION dispute_package_bounced_guard();

-- The common checks as in 20261229120000_dispute_sending, with one new check after the recipient's: a bounced address.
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
    RAISE EXCEPTION 'An email to that address bounced. Correct the carrier''s dispute contact, or verify the address on the bounce, first.';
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

-- ---------------------------------------------------------------------------
-- 5. Recording. Each writer takes the 3.5 locks (or the customer row), writes one AuditEvent and returns the id.
-- ---------------------------------------------------------------------------
-- p_attempt: the send the email answers, when staff can tell; required for a bounce. The dispute must have been
-- confirmed as sent (its finding history is written), which the gate allowed only under a current authorization.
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
  p_sub text,
  p_name text
) RETURNS uuid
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
  v_today := (clock_timestamp() AT TIME ZONE 'America/New_York')::date;
  IF p_received_on IS NULL OR p_received_on > v_today OR p_received_on < (a.started_at AT TIME ZONE 'America/New_York')::date THEN
    RAISE EXCEPTION 'Enter the day it arrived: from the day of the send to today.';
  END IF;
  IF p_customer_due_on IS NOT NULL AND p_customer_due_on < v_today THEN
    RAISE EXCEPTION 'The customer''s due date is in the past.';
  END IF;
  IF jsonb_typeof(p_evidence) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Upload the saved email.';
  END IF;

  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_correspondence_recorded', jsonb_build_object(
    'package_id', p.id, 'communication_id', p.communication_id, 'submission_id', a.submission_id, 'attempt_id', p_attempt,
    'kind', p_kind, 'received_on', p_received_on, 'evidence_sha256', p_evidence->>'sha256',
    'customer_update', v_update IS NOT NULL, 'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeCorrespondence" (
    customer_id, invoice_id, communication_id, package_id, submission_id, attempt_id, kind, received_on, from_address,
    subject, summary, bounced_email, evidence_key, evidence_version_id, evidence_sha256, evidence_bytes, evidence_type,
    customer_update, customer_action, customer_due_on, recorded_by_sub, recorded_by_name, audit_event_id
  ) VALUES (
    p_customer, p.invoice_id, p.communication_id, p.id, a.submission_id, p_attempt, p_kind, p_received_on, v_from,
    v_subject, v_summary, CASE WHEN p_kind = 'bounce' THEN a.recipient_email END, p_evidence->>'key', p_evidence->>'version_id',
    p_evidence->>'sha256', (p_evidence->>'bytes')::integer, p_evidence->>'type',
    v_update, v_action, p_customer_due_on, btrim(p_sub), btrim(p_name), v_event
  ) RETURNING id INTO v_id;
  RETURN v_id;
END;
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
-- ---------------------------------------------------------------------------
-- Active approvers not yet told about one customer update, read at p_at. Never an inactive approver.
CREATE FUNCTION staff_dispute_update_recipients(p_customer uuid, p_correspondence uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'package_id', c.package_id,
    'kind', CASE WHEN c.customer_action IS NULL THEN 'carrier_response' ELSE 'action_required' END,
    'due_on', c.customer_due_on,
    'active', EXISTS (SELECT 1 FROM "PortalUser" u WHERE u.customer_id = p_customer AND dispute_approver_active(p_customer, u.id, p_at) IS TRUE),
    'recorded', EXISTS (SELECT 1 FROM "DisputeCustomerNotice" n WHERE n.correspondence_id = c.id),
    'approvers', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('portal_user_id', u.id, 'email', u.email) ORDER BY u.email, u.id)
      FROM "PortalUser" u
      WHERE u.customer_id = p_customer AND dispute_approver_active(p_customer, u.id, p_at) IS TRUE
        AND NOT EXISTS (SELECT 1 FROM "DisputeCustomerNotice" n
                        WHERE n.correspondence_id = c.id AND n.portal_user_id = u.id AND n.state = 'sent')
    ), '[]'::jsonb)
  )
  FROM "DisputeCorrespondence" c
  WHERE c.id = p_correspondence AND c.customer_id = p_customer AND c.customer_update IS NOT NULL
$$;

-- One row per try, as for approval notices. p_portal_user null records that nobody could be told: only while the
-- customer has no active approver.
CREATE FUNCTION record_dispute_update_notice(
  p_customer uuid,
  p_correspondence uuid,
  p_portal_user uuid,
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
  c "DisputeCorrespondence"%ROWTYPE;
  v_kind text;
  v_email text;
  v_error text := left(p_error, 200);
  v_event uuid;
  v_id uuid;
BEGIN
  IF p_actor IS NULL OR char_length(btrim(p_actor)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'A notice needs an actor.';
  END IF;
  SELECT * INTO c FROM "DisputeCorrespondence" WHERE id = p_correspondence AND customer_id = p_customer AND customer_update IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer update was not found.';
  END IF;
  v_kind := CASE WHEN c.customer_action IS NULL THEN 'carrier_response' ELSE 'action_required' END;
  IF p_portal_user IS NULL THEN
    IF p_state IS DISTINCT FROM 'failed' OR (staff_dispute_update_recipients(p_customer, c.id, clock_timestamp())->>'active')::boolean IS NOT FALSE THEN
      RAISE EXCEPTION 'This customer has an active approver. Send the notice to them.';
    END IF;
    v_error := 'No active approver';
  ELSE
    SELECT email INTO v_email FROM "PortalUser" WHERE id = p_portal_user AND customer_id = p_customer;
    IF v_email IS NULL OR dispute_approver_named(p_customer, p_portal_user) IS NOT TRUE THEN
      RAISE EXCEPTION 'That person is not an approver.';
    END IF;
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_actor), 'dispute_notice_' || p_state, jsonb_build_object(
    'package_id', c.package_id, 'correspondence_id', c.id, 'kind', v_kind, 'portal_user_id', p_portal_user,
    'ses_message_id', p_ses_message_id, 'error', v_error
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeCustomerNotice" (customer_id, package_id, correspondence_id, kind, portal_user_id, email, state, ses_message_id, error, actor, audit_event_id)
  VALUES (p_customer, c.package_id, c.id, v_kind, p_portal_user, v_email, p_state, p_ses_message_id, v_error, btrim(p_actor), v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- A failed notice still needs someone: no later try for the same person and subject (a later success, or a later
-- failure that is listed itself), not resolved by hand, and for an approval notice the package still waits for
-- approval. The row without a recipient ends with any later try for the same update.
CREATE FUNCTION dispute_notice_outstanding(p_notice uuid, p_at timestamptz) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT n.state = 'failed'
     AND NOT EXISTS (SELECT 1 FROM "DisputeNoticeResolution" r WHERE r.notice_id = n.id)
     AND NOT EXISTS (
       SELECT 1 FROM "DisputeCustomerNotice" later
       WHERE later.package_id = n.package_id AND later.correspondence_id IS NOT DISTINCT FROM n.correspondence_id
         AND (n.portal_user_id IS NULL OR later.portal_user_id = n.portal_user_id)
         AND (later.at, later.id) > (n.at, n.id)
     )
     AND (n.kind <> 'approval_requested' OR (dispute_package_state(n.package_id, p_at)->>'state') IS NOT DISTINCT FROM 'awaiting_approval')
  FROM "DisputeCustomerNotice" n WHERE n.id = p_notice
$$;

-- Staff told the customer another way, or the notice no longer matters.
CREATE FUNCTION resolve_dispute_notice(p_customer uuid, p_notice uuid, p_note text, p_sub text, p_name text) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_note text;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  v_note := dispute_staff_text(p_note, 3, 500, 'Say how the customer was told, or why it no longer matters, 3 to 500 characters.');
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM "DisputeCustomerNotice" WHERE id = p_notice AND customer_id = p_customer)
     OR dispute_notice_outstanding(p_notice, clock_timestamp()) IS NOT TRUE THEN
    RAISE EXCEPTION 'That notice no longer needs resolving. Reload.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_notice_resolved', jsonb_build_object('notice_id', p_notice, 'note', v_note, 'staff_sub', btrim(p_sub)))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeNoticeResolution" (customer_id, notice_id, note, staff_sub, staff_name, audit_event_id)
  VALUES (p_customer, p_notice, v_note, btrim(p_sub), btrim(p_name), v_event)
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
-- 8. Readers. The portal's package page gains 'updates': the customer-facing words only.
-- ---------------------------------------------------------------------------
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
                   FROM "DisputePackageWithdrawal" x WHERE x.package_id = p.id),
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
    'address_verified', (SELECT jsonb_build_object('note', r.note, 'by', r.staff_name, 'at', r.at) FROM "DisputeBounceResolution" r
                         WHERE r.correspondence_id = c.id AND r.kind = 'address_verified'),
    'dispute_handled', (SELECT jsonb_build_object('note', r.note, 'by', r.staff_name, 'at', r.at) FROM "DisputeBounceResolution" r
                        WHERE r.correspondence_id = c.id AND r.kind = 'dispute_handled'),
    'customer_update', c.customer_update,
    'customer_action', c.customer_action,
    'customer_due_on', c.customer_due_on,
    'by', c.recorded_by_name,
    'at', c.recorded_at,
    'not_notified', c.customer_update IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "DisputeCustomerNotice" n WHERE n.correspondence_id = c.id),
    'notices', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', n.id, 'email', n.email, 'state', n.state, 'error', n.error, 'at', n.at,
        'outstanding', dispute_notice_outstanding(n.id, p_at),
        'resolution', (SELECT jsonb_build_object('note', r.note, 'by', r.staff_name, 'at', r.at) FROM "DisputeNoticeResolution" r WHERE r.notice_id = n.id)
      ) ORDER BY n.at, n.id)
      FROM "DisputeCustomerNotice" n WHERE n.correspondence_id = c.id
    ), '[]'::jsonb)
  ) ORDER BY c.recorded_at DESC, c.id), '[]'::jsonb)
  FROM "DisputeCorrespondence" c WHERE c.package_id = p_package
$$;

-- As in 20261229120000_dispute_sending, with each package's correspondence, whether its recipient bounced, and the
-- dispute's latest follow-up. 'notices' stays approval notices only.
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
                                              'resend', dispute_notice_outstanding(n.id, p_at)
                                                AND dispute_approver_active(p_customer, n.portal_user_id, p_at) IS TRUE) ORDER BY n.at, n.id)
          FROM "DisputeCustomerNotice" n WHERE n.package_id = p.id AND n.kind = 'approval_requested'
        ), '[]'::jsonb),
        'unnotified', COALESCE((
          SELECT jsonb_agg(a ORDER BY a->>'email', a->>'portal_user_id')
          FROM jsonb_array_elements(staff_dispute_notice_recipients(p_customer, p.id, p_at)->'approvers') a
          WHERE NOT EXISTS (SELECT 1 FROM "DisputeCustomerNotice" n
                            WHERE n.package_id = p.id AND n.kind = 'approval_requested'
                              AND n.portal_user_id = (a->>'portal_user_id')::uuid)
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
--   notices: failed notices that still need someone, and customer updates nobody was told about.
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
        'notice_id', x.notice_id, 'kind', x.kind, 'correspondence_id', x.correspondence_id, 'package_id', x.package_id,
        'portal_user_id', x.portal_user_id, 'email', x.email, 'error', x.error, 'at', x.at, 'can_send', x.can_send,
        'customer_id', x.customer_id, 'customer', cu.display_name, 'invoice_id', p.invoice_id,
        'invoice_number', i.invoice_number, 'carrier', i.billing_party
      ) ORDER BY x.at, x.notice_id)
      FROM (
        SELECT n.id AS notice_id, n.kind, n.correspondence_id, n.package_id, n.portal_user_id, n.email, n.error, n.at, n.customer_id,
               CASE WHEN n.portal_user_id IS NOT NULL THEN dispute_approver_active(n.customer_id, n.portal_user_id, p_at)
                    ELSE EXISTS (SELECT 1 FROM "PortalUser" u WHERE u.customer_id = n.customer_id AND dispute_approver_active(n.customer_id, u.id, p_at)) END AS can_send
        FROM "DisputeCustomerNotice" n
        WHERE n.state = 'failed' AND dispute_notice_outstanding(n.id, p_at)
        UNION ALL
        SELECT NULL, CASE WHEN c.customer_action IS NULL THEN 'carrier_response' ELSE 'action_required' END, c.id, c.package_id,
               NULL, NULL, 'Not sent yet', c.recorded_at, c.customer_id, true
        FROM "DisputeCorrespondence" c
        WHERE c.customer_update IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "DisputeCustomerNotice" n WHERE n.correspondence_id = c.id)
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
REVOKE ALL ON FUNCTION record_dispute_correspondence(uuid, uuid, uuid, text, date, text, text, text, jsonb, text, text, date, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_dispute_bounce_resolution(uuid, uuid, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_dispute_next_action(uuid, uuid, date, text, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION finish_dispute_next_action(uuid, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_dispute_update_recipients(uuid, uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_dispute_update_notice(uuid, uuid, uuid, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_notice_outstanding(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION resolve_dispute_notice(uuid, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_reply_reference(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_finding_replies(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_dispute_correspondence_file(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_staff_correspondence(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_deadline_state(timestamptz, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_dispute_lists(timestamptz) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION record_dispute_correspondence(uuid, uuid, uuid, text, date, text, text, text, jsonb, text, text, date, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION record_dispute_bounce_resolution(uuid, uuid, text, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION record_dispute_next_action(uuid, uuid, date, text, uuid, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION finish_dispute_next_action(uuid, uuid, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_dispute_update_recipients(uuid, uuid, timestamptz) TO dd_app;
GRANT EXECUTE ON FUNCTION record_dispute_update_notice(uuid, uuid, uuid, text, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION resolve_dispute_notice(uuid, uuid, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION dispute_reply_reference(uuid, uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_finding_replies(uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_dispute_correspondence_file(uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_dispute_lists(timestamptz) TO dd_app;

-- ---------------------------------------------------------------------------
-- 10. Sample data purge (as redefined by 20261229120000_dispute_sending). The five new tables refuse a prospect,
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
    'DisputeCorrespondence', 'DisputeBounceResolution', 'DisputeNextAction', 'DisputeNextActionDone', 'DisputeNoticeResolution'
  ]::text[]
$fn$;
