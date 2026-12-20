-- D3a-2: dispute packages, recipient selection and customer approval (docs/d3-dispute-sending.md 3.3 to 3.5).
--
-- A package is the exact email a customer approves: the draft's subject and body with a footer reference, the
-- recipient, the findings and their authorizations, the amount, the frozen attachment copies, the legal name,
-- the authorization and the staff deadline decision. Its material is hashed; every customer action names the
-- hash it saw. Nothing in this migration sends anything. D3a-3 adds the gate and SES.
--
-- Lapses are written by the change, never by a read: AFTER triggers on the tables each change writes to call
-- lapse_dispute_packages() in the same transaction. Time-based expiry is derived by dispute_package_state(),
-- which writes nothing.
--
-- Rollout (owner): terraform apply (dd-web disputes/packages/* + SES notices; dd-portal disputes/packages/* read),
-- apply this migration, merge. No worker change.

-- ---------------------------------------------------------------------------
-- 0. The footer reference: "TM-" and the first 50 bits of the root package id in Crockford base32 (no I, L,
--    O, U). Ten characters, so a person can read it out and search audits@ for it.
-- ---------------------------------------------------------------------------
CREATE FUNCTION dispute_package_reference(p_root uuid) RETURNS text
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public
AS $$
DECLARE
  v bigint := ('x' || substr(replace(p_root::text, '-', ''), 1, 13))::bit(52)::bigint >> 2;
  v_alphabet text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  v_out text := '';
BEGIN
  FOR i IN 1..10 LOOP
    v_out := substr(v_alphabet, (v & 31)::integer + 1, 1) || v_out;
    v := v >> 5;
  END LOOP;
  RETURN 'TM-' || v_out;
END;
$$;

-- ---------------------------------------------------------------------------
-- 1. Recipient selection: staff choose when the draft's recipient reads "confirm" (3.4).
-- ---------------------------------------------------------------------------
CREATE TABLE "DisputeRecipientSelection" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "communication_id" UUID NOT NULL,
    "draft_version_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "contact_id" UUID,
    "email" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "selected_by_sub" TEXT NOT NULL,
    "selected_by_name" TEXT NOT NULL,
    "selected_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "supersedes_id" UUID,
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputeRecipientSelection_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputeRecipientSelection_kind_check" CHECK (
      (kind = 'directory' AND contact_id IS NOT NULL) OR (kind = 'invoice_address' AND contact_id IS NULL)
    ),
    CONSTRAINT "DisputeRecipientSelection_email_check" CHECK (
      email ~ '^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$' AND char_length(email) <= 254
    ),
    CONSTRAINT "DisputeRecipientSelection_reason_check" CHECK (reason = btrim(reason) AND char_length(reason) BETWEEN 3 AND 500)
);
CREATE UNIQUE INDEX "DisputeRecipientSelection_id_customer_key" ON "DisputeRecipientSelection"("id", "customer_id");
CREATE UNIQUE INDEX "DisputeRecipientSelection_supersedes_id_key" ON "DisputeRecipientSelection"("supersedes_id");
CREATE UNIQUE INDEX "DisputeRecipientSelection_first_key" ON "DisputeRecipientSelection"("communication_id") WHERE supersedes_id IS NULL;
CREATE INDEX "DisputeRecipientSelection_customer_id_idx" ON "DisputeRecipientSelection"("customer_id");
CREATE INDEX "DisputeRecipientSelection_contact_id_idx" ON "DisputeRecipientSelection"("contact_id");
ALTER TABLE "DisputeRecipientSelection" ADD CONSTRAINT "DisputeRecipientSelection_communication_fkey"
  FOREIGN KEY ("communication_id", "customer_id", "invoice_id")
  REFERENCES "DisputeCommunication"("id", "customer_id", "invoice_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeRecipientSelection" ADD CONSTRAINT "DisputeRecipientSelection_version_fkey"
  FOREIGN KEY ("draft_version_id", "communication_id")
  REFERENCES "DisputeDraftVersion"("id", "communication_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeRecipientSelection" ADD CONSTRAINT "DisputeRecipientSelection_contact_fkey"
  FOREIGN KEY ("contact_id") REFERENCES "CarrierDisputeContact"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeRecipientSelection" ADD CONSTRAINT "DisputeRecipientSelection_supersedes_fkey"
  FOREIGN KEY ("supersedes_id", "customer_id") REFERENCES "DisputeRecipientSelection"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeRecipientSelection" ADD CONSTRAINT "DisputeRecipientSelection_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- 2. DisputePackage and its children (3.3). Immutable. Written only by prepare_dispute_package.
-- ---------------------------------------------------------------------------
CREATE TABLE "DisputePackage" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "communication_id" UUID NOT NULL,
    "draft_version_id" UUID NOT NULL,
    "template_version" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "root_package_id" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "recipient_email" TEXT NOT NULL,
    "recipient_source" TEXT NOT NULL,
    "recipient_contact_id" UUID,
    "recipient_selection_id" UUID,
    "requested_amount" DECIMAL(12,2),
    "requested_currency" CHAR(3) NOT NULL,
    "amount_state" TEXT NOT NULL,
    "amount_reason" TEXT,
    "legal_name_id" UUID NOT NULL,
    "legal_name_text" TEXT NOT NULL,
    "billed_party_text" TEXT NOT NULL,
    "authorization_id" UUID NOT NULL,
    "deadline_kind" TEXT NOT NULL,
    "deadline_last_day" DATE,
    "deadline_time_zone" TEXT,
    "deadline_cutoff_at" TIMESTAMPTZ(6),
    "deadline_note" TEXT,
    "choices" JSONB NOT NULL,
    "material" JSONB NOT NULL,
    "material_sha256" CHAR(64) NOT NULL,
    "staff_note" TEXT,
    "prepared_by_sub" TEXT NOT NULL,
    "prepared_by_name" TEXT NOT NULL,
    "prepared_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputePackage_pkey" PRIMARY KEY ("id"),
    -- D3a-3 adds resend packages; D3a-2 prepares initial packages only.
    CONSTRAINT "DisputePackage_kind_check" CHECK (kind = 'initial' AND root_package_id = id),
    CONSTRAINT "DisputePackage_reference_check" CHECK (reference = dispute_package_reference(root_package_id)),
    CONSTRAINT "DisputePackage_channel_check" CHECK (
      channel = 'email' AND recipient_email ~ '^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$'
      AND char_length(recipient_email) <= 254
    ),
    CONSTRAINT "DisputePackage_recipient_check" CHECK (
      (recipient_source = 'invoice' AND recipient_contact_id IS NULL AND recipient_selection_id IS NULL)
      OR (recipient_source = 'directory' AND recipient_contact_id IS NOT NULL AND recipient_selection_id IS NULL)
      OR (recipient_source = 'selection' AND recipient_selection_id IS NOT NULL)
    ),
    CONSTRAINT "DisputePackage_amount_check" CHECK (
      (amount_state = 'established' AND requested_amount IS NOT NULL AND requested_amount > 0 AND amount_reason IS NULL)
      OR (amount_state = 'not_established' AND requested_amount IS NULL AND amount_reason IS NOT NULL)
    ),
    CONSTRAINT "DisputePackage_deadline_check" CHECK (
      (deadline_kind IN ('printed_open', 'conflicting_resolved') AND deadline_last_day IS NOT NULL AND deadline_cutoff_at IS NOT NULL)
      OR (deadline_kind = 'no_deadline_found' AND deadline_last_day IS NULL AND deadline_time_zone IS NULL AND deadline_cutoff_at IS NULL)
    ),
    CONSTRAINT "DisputePackage_deadline_note_check" CHECK (
      (deadline_kind = 'printed_open' OR char_length(btrim(deadline_note)) BETWEEN 3 AND 1000)
      AND (deadline_note IS NULL OR char_length(deadline_note) <= 1000)
    ),
    CONSTRAINT "DisputePackage_text_check" CHECK (
      char_length(btrim(subject)) BETWEEN 1 AND 300 AND position(E'\n' IN subject) = 0 AND position(E'\r' IN subject) = 0
      AND char_length(btrim(body)) BETWEEN 1 AND 21000
      AND dispute_text_unresolved(subject) IS FALSE AND dispute_text_unresolved(body) IS FALSE
    ),
    CONSTRAINT "DisputePackage_sha_check" CHECK (material_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "DisputePackage_note_check" CHECK (staff_note IS NULL OR char_length(btrim(staff_note)) BETWEEN 3 AND 1000)
);
CREATE UNIQUE INDEX "DisputePackage_id_customer_key" ON "DisputePackage"("id", "customer_id");
CREATE UNIQUE INDEX "DisputePackage_id_customer_invoice_key" ON "DisputePackage"("id", "customer_id", "invoice_id");
-- The reference identifies one root package: a later resend copies it, nothing else may.
CREATE UNIQUE INDEX "DisputePackage_reference_key" ON "DisputePackage"("reference") WHERE kind = 'initial';
CREATE INDEX "DisputePackage_customer_id_idx" ON "DisputePackage"("customer_id");
CREATE INDEX "DisputePackage_communication_id_idx" ON "DisputePackage"("communication_id");
ALTER TABLE "DisputePackage" ADD CONSTRAINT "DisputePackage_communication_fkey"
  FOREIGN KEY ("communication_id", "customer_id", "invoice_id")
  REFERENCES "DisputeCommunication"("id", "customer_id", "invoice_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputePackage" ADD CONSTRAINT "DisputePackage_version_fkey"
  FOREIGN KEY ("draft_version_id", "communication_id")
  REFERENCES "DisputeDraftVersion"("id", "communication_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputePackage" ADD CONSTRAINT "DisputePackage_root_fkey"
  FOREIGN KEY ("root_package_id", "customer_id") REFERENCES "DisputePackage"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputePackage" ADD CONSTRAINT "DisputePackage_contact_fkey"
  FOREIGN KEY ("recipient_contact_id") REFERENCES "CarrierDisputeContact"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputePackage" ADD CONSTRAINT "DisputePackage_selection_fkey"
  FOREIGN KEY ("recipient_selection_id", "customer_id") REFERENCES "DisputeRecipientSelection"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputePackage" ADD CONSTRAINT "DisputePackage_legal_name_fkey"
  FOREIGN KEY ("legal_name_id", "customer_id") REFERENCES "CustomerLegalName"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputePackage" ADD CONSTRAINT "DisputePackage_authorization_fkey"
  FOREIGN KEY ("authorization_id", "customer_id") REFERENCES "CustomerAuthorization"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputePackage" ADD CONSTRAINT "DisputePackage_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "DisputePackageFinding" (
    "package_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "finding_status_id" UUID NOT NULL,
    "authorization_id" UUID NOT NULL,
    CONSTRAINT "DisputePackageFinding_pkey" PRIMARY KEY ("package_id", "finding_status_id")
);
CREATE INDEX "DisputePackageFinding_customer_id_idx" ON "DisputePackageFinding"("customer_id");
CREATE INDEX "DisputePackageFinding_finding_status_id_idx" ON "DisputePackageFinding"("finding_status_id");
ALTER TABLE "DisputePackageFinding" ADD CONSTRAINT "DisputePackageFinding_package_fkey"
  FOREIGN KEY ("package_id", "customer_id", "invoice_id")
  REFERENCES "DisputePackage"("id", "customer_id", "invoice_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputePackageFinding" ADD CONSTRAINT "DisputePackageFinding_status_fkey"
  FOREIGN KEY ("finding_status_id", "customer_id", "invoice_id")
  REFERENCES "FindingStatus"("id", "customer_id", "invoice_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputePackageFinding" ADD CONSTRAINT "DisputePackageFinding_authorization_fkey"
  FOREIGN KEY ("authorization_id", "customer_id", "finding_status_id")
  REFERENCES "FindingAuthorization"("id", "customer_id", "finding_status_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- The frozen copy under disputes/packages/<customer>/<package>/ is what gets pinned (Document has no version id).
CREATE TABLE "DisputePackageAttachment" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "package_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "role" TEXT NOT NULL,
    "source_document_id" UUID,
    "authorization_id" UUID,
    "source_sha256" VARCHAR(64) NOT NULL,
    "copy_key" TEXT NOT NULL,
    "copy_version_id" TEXT NOT NULL,
    "copy_sha256" VARCHAR(64) NOT NULL,
    "filename" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    CONSTRAINT "DisputePackageAttachment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputePackageAttachment_role_check" CHECK (
      (role IN ('invoice', 'related_invoice') AND source_document_id IS NOT NULL AND authorization_id IS NULL)
      OR (role = 'authorization' AND authorization_id IS NOT NULL AND source_document_id IS NULL)
    ),
    CONSTRAINT "DisputePackageAttachment_copy_check" CHECK (
      copy_sha256 = source_sha256 AND source_sha256 ~ '^[0-9a-f]{64}$'
      AND copy_key LIKE 'disputes/packages/' || customer_id::text || '/' || package_id::text || '/%'
      AND char_length(copy_key) <= 1024 AND char_length(copy_version_id) BETWEEN 1 AND 1024
      AND bytes > 0 AND position >= 1
    ),
    CONSTRAINT "DisputePackageAttachment_filename_check" CHECK (filename ~ '^[A-Za-z0-9._ -]{1,120}\.pdf$')
);
CREATE UNIQUE INDEX "DisputePackageAttachment_id_package_key" ON "DisputePackageAttachment"("id", "package_id", "customer_id");
CREATE UNIQUE INDEX "DisputePackageAttachment_position_key" ON "DisputePackageAttachment"("package_id", "position");
CREATE UNIQUE INDEX "DisputePackageAttachment_key_key" ON "DisputePackageAttachment"("copy_key");
-- Exactly one authorization per package: at most one here, at least one checked by prepare_dispute_package.
CREATE UNIQUE INDEX "DisputePackageAttachment_authorization_key" ON "DisputePackageAttachment"("package_id") WHERE role = 'authorization';
CREATE INDEX "DisputePackageAttachment_customer_id_idx" ON "DisputePackageAttachment"("customer_id");
ALTER TABLE "DisputePackageAttachment" ADD CONSTRAINT "DisputePackageAttachment_package_fkey"
  FOREIGN KEY ("package_id", "customer_id") REFERENCES "DisputePackage"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputePackageAttachment" ADD CONSTRAINT "DisputePackageAttachment_document_fkey"
  FOREIGN KEY ("source_document_id", "customer_id", "source_sha256")
  REFERENCES "Document"("id", "customer_id", "sha256") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputePackageAttachment" ADD CONSTRAINT "DisputePackageAttachment_authorization_fkey"
  FOREIGN KEY ("authorization_id", "customer_id") REFERENCES "CustomerAuthorization"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- 3. Customer actions (3.3, 3.5). One of each per package at most; each names the material it saw.
-- ---------------------------------------------------------------------------
CREATE TABLE "DisputePackageApproval" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "package_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "material_sha256" CHAR(64) NOT NULL,
    "portal_user_id" UUID NOT NULL,
    "approver_id" UUID NOT NULL,
    "cognito_sub" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputePackageApproval_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "DisputePackageApproval_package_key" ON "DisputePackageApproval"("package_id");
CREATE INDEX "DisputePackageApproval_customer_id_idx" ON "DisputePackageApproval"("customer_id");
CREATE INDEX "DisputePackageApproval_approver_id_idx" ON "DisputePackageApproval"("approver_id");

CREATE TABLE "DisputePackageChangeRequest" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "package_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "material_sha256" CHAR(64) NOT NULL,
    "portal_user_id" UUID NOT NULL,
    "cognito_sub" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputePackageChangeRequest_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputePackageChangeRequest_note_check" CHECK (note = btrim(note) AND char_length(note) BETWEEN 3 AND 2000)
);
CREATE UNIQUE INDEX "DisputePackageChangeRequest_package_key" ON "DisputePackageChangeRequest"("package_id");
CREATE INDEX "DisputePackageChangeRequest_customer_id_idx" ON "DisputePackageChangeRequest"("customer_id");

CREATE TABLE "DisputePackageDecline" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "package_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "material_sha256" CHAR(64) NOT NULL,
    "portal_user_id" UUID NOT NULL,
    "cognito_sub" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "reason" TEXT,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputePackageDecline_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputePackageDecline_reason_check" CHECK (reason IS NULL OR (reason = btrim(reason) AND char_length(reason) BETWEEN 1 AND 2000))
);
CREATE UNIQUE INDEX "DisputePackageDecline_package_key" ON "DisputePackageDecline"("package_id");
CREATE INDEX "DisputePackageDecline_customer_id_idx" ON "DisputePackageDecline"("customer_id");

-- A withdrawal is the customer's (portal user) or staff recording the customer's instruction (with a reference).
CREATE TABLE "DisputePackageWithdrawal" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "package_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "material_sha256" CHAR(64) NOT NULL,
    "portal_user_id" UUID,
    "cognito_sub" TEXT,
    "email" TEXT,
    "staff_sub" TEXT,
    "staff_name" TEXT,
    "instruction_ref" TEXT,
    "after_send_started" BOOLEAN NOT NULL DEFAULT false,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputePackageWithdrawal_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputePackageWithdrawal_by_check" CHECK (
      (portal_user_id IS NOT NULL AND cognito_sub IS NOT NULL AND email IS NOT NULL
        AND staff_sub IS NULL AND staff_name IS NULL AND instruction_ref IS NULL)
      OR (portal_user_id IS NULL AND cognito_sub IS NULL AND email IS NULL AND staff_sub IS NOT NULL AND staff_name IS NOT NULL
        AND instruction_ref IS NOT NULL AND char_length(btrim(instruction_ref)) BETWEEN 3 AND 500)
    )
);
CREATE UNIQUE INDEX "DisputePackageWithdrawal_package_key" ON "DisputePackageWithdrawal"("package_id");
CREATE INDEX "DisputePackageWithdrawal_customer_id_idx" ON "DisputePackageWithdrawal"("customer_id");

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['DisputePackageApproval', 'DisputePackageChangeRequest', 'DisputePackageDecline', 'DisputePackageWithdrawal'] LOOP
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (package_id, customer_id) REFERENCES "DisputePackage"(id, customer_id) ON DELETE RESTRICT ON UPDATE RESTRICT', t, t || '_package_fkey');
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (portal_user_id, customer_id) REFERENCES "PortalUser"(id, customer_id) ON DELETE RESTRICT ON UPDATE RESTRICT', t, t || '_portal_user_fkey');
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (audit_event_id) REFERENCES "AuditEvent"(id) ON DELETE RESTRICT ON UPDATE RESTRICT', t, t || '_audit_event_id_fkey');
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (material_sha256 ~ ''^[0-9a-f]{64}$'')', t, t || '_sha_check');
  END LOOP;
END
$$;
ALTER TABLE "DisputePackageApproval" ADD CONSTRAINT "DisputePackageApproval_approver_fkey"
  FOREIGN KEY ("approver_id", "customer_id") REFERENCES "DisputeApprover"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- 4. Lapses and customer notices.
-- ---------------------------------------------------------------------------
CREATE TABLE "DisputePackageLapse" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "package_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "detail" TEXT,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT "DisputePackageLapse_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputePackageLapse_reason_check" CHECK (reason IN (
      'material_changed', 'draft_withdrawn', 'finding_changed', 'authorization_changed', 'recipient_changed',
      'legal_name_changed', 'approver_removed'
    )),
    CONSTRAINT "DisputePackageLapse_detail_check" CHECK (detail IS NULL OR char_length(detail) <= 500)
);
-- A lapse is permanent and written once.
CREATE UNIQUE INDEX "DisputePackageLapse_package_key" ON "DisputePackageLapse"("package_id");
CREATE INDEX "DisputePackageLapse_customer_id_idx" ON "DisputePackageLapse"("customer_id");
ALTER TABLE "DisputePackageLapse" ADD CONSTRAINT "DisputePackageLapse_package_fkey"
  FOREIGN KEY ("package_id", "customer_id") REFERENCES "DisputePackage"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- One row per notice attempt. A failed notice may be sent again (a new row); a carrier email never may.
CREATE TABLE "DisputeCustomerNotice" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "package_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "portal_user_id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "ses_message_id" TEXT,
    "error" TEXT,
    "actor" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputeCustomerNotice_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputeCustomerNotice_kind_check" CHECK (kind = 'approval_requested'),
    CONSTRAINT "DisputeCustomerNotice_state_check" CHECK (
      (state = 'sent' AND ses_message_id IS NOT NULL AND char_length(ses_message_id) BETWEEN 1 AND 500 AND error IS NULL)
      OR (state = 'failed' AND ses_message_id IS NULL AND error IS NOT NULL AND char_length(error) BETWEEN 1 AND 200)
    )
);
CREATE INDEX "DisputeCustomerNotice_customer_id_idx" ON "DisputeCustomerNotice"("customer_id");
CREATE INDEX "DisputeCustomerNotice_package_id_idx" ON "DisputeCustomerNotice"("package_id", "at");
ALTER TABLE "DisputeCustomerNotice" ADD CONSTRAINT "DisputeCustomerNotice_package_fkey"
  FOREIGN KEY ("package_id", "customer_id") REFERENCES "DisputePackage"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeCustomerNotice" ADD CONSTRAINT "DisputeCustomerNotice_portal_user_fkey"
  FOREIGN KEY ("portal_user_id", "customer_id") REFERENCES "PortalUser"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeCustomerNotice" ADD CONSTRAINT "DisputeCustomerNotice_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Every row is kept as it was, and a sample audit prospect has none of this.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'DisputeRecipientSelection', 'DisputePackage', 'DisputePackageFinding', 'DisputePackageAttachment',
    'DisputePackageApproval', 'DisputePackageChangeRequest', 'DisputePackageDecline', 'DisputePackageWithdrawal',
    'DisputePackageLapse', 'DisputeCustomerNotice'
  ] LOOP
    EXECUTE format('CREATE TRIGGER dispute_row_immutable BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION dispute_row_immutable()', t);
    EXECUTE format('CREATE TRIGGER prospect_refused BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION prospect_refused(%L)', t, 'dispute packages');
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------------
-- 5. Recipient rules. dispute_recipient_state is the SQL twin of recipientState() in
--    apps/dd-web/src/contact-routing.ts (a test runs both on the same JSON). It reads the stored contact only.
-- ---------------------------------------------------------------------------
CREATE FUNCTION dispute_recipient_state(p_contact jsonb) RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_notes jsonb := CASE WHEN jsonb_typeof(p_contact->'notes') = 'array' THEN p_contact->'notes' ELSE '[]'::jsonb END;
  v_routing jsonb := CASE WHEN jsonb_typeof(p_contact->'routing'->'reason') = 'string' THEN p_contact->'routing' END;
  v_single text;
BEGIN
  IF jsonb_typeof(p_contact->'channel') = 'string' AND p_contact->>'channel' IN ('email', 'carrier_portal') THEN
    RETURN 'set';
  END IF;
  IF v_notes ?| ARRAY['invoice_contact_ambiguous', 'invoice_contact_unsupported', 'invoice_contact_instructions'] THEN
    RETURN 'confirm';
  END IF;
  IF v_routing->>'reason' IN ('tie', 'office_unresolved', 'charge_types_mixed', 'charge_types_unknown') THEN
    RETURN 'confirm';
  END IF;
  IF v_notes ? 'conflicting' OR p_contact->'needs_confirmation' = 'true'::jsonb THEN
    RETURN 'confirm';
  END IF;
  v_single := dispute_single_charge_type(p_contact);
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(dispute_contact_candidates(p_contact)) c
    WHERE c->>'scope' = 'limited'
      AND (dispute_candidate_charge(c) = 'both' OR v_single IS NULL OR dispute_candidate_charge(c) = v_single)
  ) THEN
    RETURN 'confirm';
  END IF;
  RETURN 'missing';
END;
$$;

CREATE FUNCTION dispute_contact_candidates(p_contact jsonb) RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE WHEN jsonb_typeof(p_contact->'candidates') = 'array' THEN p_contact->'candidates' ELSE '[]'::jsonb END
$$;

-- A candidate's charge type. A contact recorded before E7 (no key) is for both.
CREATE FUNCTION dispute_candidate_charge(p_candidate jsonb) RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE WHEN jsonb_typeof(p_candidate->'charge_type') = 'string' THEN p_candidate->>'charge_type' ELSE 'both' END
$$;

-- The invoice's one known charge type, or null (no routing, unknown, or mixed).
CREATE FUNCTION dispute_single_charge_type(p_contact jsonb) RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN jsonb_typeof(p_contact->'routing'->'reason') = 'string'
     AND p_contact->'routing'->'charge_types_known' = 'true'::jsonb
     AND jsonb_typeof(p_contact->'routing'->'charge_types') = 'array'
     AND jsonb_array_length(p_contact->'routing'->'charge_types') = 1
     AND jsonb_typeof(p_contact->'routing'->'charge_types'->0) = 'string'
    THEN p_contact->'routing'->'charge_types'->>0
  END
$$;

-- The invoice's own addresses, lower case. They outrank the directory.
CREATE FUNCTION dispute_invoice_addresses(p_contact jsonb) RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(array_agg(DISTINCT lower(e #>> '{}')), '{}')
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_contact->'invoice_emails') = 'array' THEN p_contact->'invoice_emails' ELSE '[]'::jsonb END) e
  WHERE jsonb_typeof(e) = 'string'
$$;

-- Whether a staff choice fits a "confirm" contact, from the stored JSON alone (3.4):
--   invoice_address: one of the invoice's own addresses.
--   directory: only when the invoice gives no address; one of the stored candidates, by email, whose charge type
--   fits (both, or the invoice's one known type). Nothing typed overrides a charge type that does not fit.
-- Whether the contact is still current is checked by the writer, which reads the table.
CREATE FUNCTION dispute_selection_fits(p_contact jsonb, p_kind text, p_contact_id uuid, p_email text) RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(dispute_recipient_state(p_contact) = 'confirm' AND CASE p_kind
    WHEN 'invoice_address' THEN p_contact_id IS NULL AND lower(p_email) = ANY (dispute_invoice_addresses(p_contact))
    WHEN 'directory' THEN cardinality(dispute_invoice_addresses(p_contact)) = 0 AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(dispute_contact_candidates(p_contact)) c
      WHERE c->>'id' = p_contact_id::text AND c->>'channel' = 'email' AND lower(c->>'email') = lower(p_email)
        AND (dispute_candidate_charge(c) = 'both' OR dispute_candidate_charge(c) = dispute_single_charge_type(p_contact))
    )
    ELSE false
  END, false)
$$;

-- ---------------------------------------------------------------------------
-- 6. Material (3.3). The same JSON for a draft version with a package's choices and for the package itself.
--    Never Finding ids, run ids, eligibility revisions, version ids, evidence ids or timestamps: FindingStatus
--    ids are stable across runs and a FindingAuthorization id changes only on reauthorization.
--    p_choices: { reference, recipient: {source, kind, contact_id, email}, related_document_ids, deadline }.
-- ---------------------------------------------------------------------------
CREATE FUNCTION dispute_version_material(p_version uuid, p_choices jsonb) RETURNS jsonb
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
BEGIN
  SELECT * INTO v FROM "DisputeDraftVersion" WHERE id = p_version;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v.channel = 'email' THEN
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
    'policy', 'dispute-material-v1',
    'reference', p_choices->>'reference',
    'subject', v.subject,
    'body', v.body || E'\n\n' || 'Tidemark ref: ' || (p_choices->>'reference'),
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
  );
END;
$$;

CREATE FUNCTION dispute_material_sha(p_material jsonb) RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT encode(sha256(convert_to(p_material::text, 'UTF8')), 'hex')
$$;

CREATE FUNCTION dispute_package_material(p_package uuid) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT dispute_version_material(p.draft_version_id, p.choices) FROM "DisputePackage" p WHERE p.id = p_package
$$;

-- ---------------------------------------------------------------------------
-- 7. State (3.3). The one reader. Writes nothing. Precedence: withdrawn, declined, changes_requested, lapsed,
--    expired, on_hold, approved, awaiting_approval. D3a-3 adds sending, outcome_unknown and submitted on top.
--    expires_at: the earliest of 30 days after approval (30 days after preparing while awaiting approval), the
--    end of the authorization's valid_until (New York) and the deadline cutoff. Time only moves forward.
-- ---------------------------------------------------------------------------
CREATE FUNCTION dispute_package_state(p_package uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  p "DisputePackage"%ROWTYPE;
  v_approval "DisputePackageApproval"%ROWTYPE;
  v_lapse "DisputePackageLapse"%ROWTYPE;
  v_valid_until date;
  v_expires timestamptz;
  v_auth text;
  v_status jsonb;
  v_waiting boolean := false;
  v_state text;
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
  SELECT valid_until INTO v_valid_until FROM "CustomerAuthorization" WHERE id = p.authorization_id;
  v_expires := LEAST(
    COALESCE(v_approval.at, p.prepared_at) + interval '30 days',
    ((v_valid_until + 1)::timestamp AT TIME ZONE 'America/New_York'),
    p.deadline_cutoff_at
  );
  v_auth := dispute_authorization_state(p.authorization_id, p_at)->>'state';
  v_state := CASE
    WHEN EXISTS (SELECT 1 FROM "DisputePackageWithdrawal" w WHERE w.package_id = p.id) THEN 'withdrawn'
    WHEN EXISTS (SELECT 1 FROM "DisputePackageDecline" d WHERE d.package_id = p.id) THEN 'declined'
    WHEN EXISTS (SELECT 1 FROM "DisputePackageChangeRequest" r WHERE r.package_id = p.id) THEN 'changes_requested'
    WHEN v_lapse.id IS NOT NULL THEN 'lapsed'
    WHEN p_at >= v_expires THEN 'expired'
    WHEN v_auth IS DISTINCT FROM 'current' THEN 'on_hold'
    WHEN v_approval.id IS NOT NULL THEN 'approved'
    ELSE 'awaiting_approval'
  END;
  -- The latest checks must give a current draft with this package's exact material. Until then nothing can be
  -- sent; the approval stands and carries over when the material comes back the same.
  IF v_state IN ('approved', 'awaiting_approval', 'on_hold') THEN
    v_status := dispute_draft_status(p.customer_id, p.invoice_id, p.template_version);
    v_waiting := (v_status->>'state') IS DISTINCT FROM 'available'
      OR (v_status->>'version_id')::uuid IS DISTINCT FROM p.draft_version_id
         AND dispute_material_sha(dispute_version_material((v_status->>'version_id')::uuid, p.choices)) IS DISTINCT FROM p.material_sha256;
  END IF;
  RETURN jsonb_build_object(
    'state', v_state,
    'waiting_for_checks', v_waiting,
    'expires_at', v_expires,
    'authorization_state', v_auth,
    'lapse_reason', v_lapse.reason,
    'lapse_detail', v_lapse.detail,
    'lapsed_at', v_lapse.at,
    'approved_at', v_approval.at
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- 8. Lapses (3.3). Written by the change, in its transaction. "Open" means not yet lapsed, withdrawn, declined
--    or changes-requested. A lapse is permanent: a package whose inputs later match again stays lapsed.
--    The triggers below sit on the tables each change writes, so every writer lapses, including an old app
--    during the rollout window. None of this is granted to an application role.
-- ---------------------------------------------------------------------------
CREATE FUNCTION dispute_package_open(p_package uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT NOT EXISTS (SELECT 1 FROM "DisputePackageLapse" x WHERE x.package_id = p_package)
     AND NOT EXISTS (SELECT 1 FROM "DisputePackageWithdrawal" x WHERE x.package_id = p_package)
     AND NOT EXISTS (SELECT 1 FROM "DisputePackageDecline" x WHERE x.package_id = p_package)
     AND NOT EXISTS (SELECT 1 FROM "DisputePackageChangeRequest" x WHERE x.package_id = p_package)
$$;

CREATE FUNCTION lapse_dispute_packages(p_packages uuid[], p_reason text, p_detail text) RETURNS integer
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_count integer;
BEGIN
  INSERT INTO "DisputePackageLapse" (package_id, customer_id, reason, detail)
  SELECT p.id, p.customer_id, p_reason, left(p_detail, 500)
  FROM "DisputePackage" p
  WHERE p.id = ANY (p_packages) AND dispute_package_open(p.id)
  ORDER BY p.id
  ON CONFLICT (package_id) DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- A draft regenerated (its 'created' event is written last, after the version's children) or withdrawn.
CREATE FUNCTION dispute_lapse_on_draft_event() RETURNS trigger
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
        AND dispute_material_sha(dispute_version_material(NEW.version_id, p.choices)) IS DISTINCT FROM p.material_sha256
    ), 'material_changed', NULL);
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER dispute_package_lapse AFTER INSERT ON "DisputeDraftEvent"
  FOR EACH ROW EXECUTE FUNCTION dispute_lapse_on_draft_event();

-- Any move of a finding's status (drop, approve again, sent). D3a-3 must keep a package being sent from
-- lapsing itself when the send moves its findings.
CREATE FUNCTION dispute_lapse_on_finding_status() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    PERFORM lapse_dispute_packages(ARRAY(
      SELECT f.package_id FROM "DisputePackageFinding" f WHERE f.finding_status_id = NEW.id
    ), 'finding_changed', OLD.status || ' to ' || NEW.status);
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER dispute_package_lapse AFTER UPDATE OF status ON "FindingStatus"
  FOR EACH ROW EXECUTE FUNCTION dispute_lapse_on_finding_status();

-- A finding authorized again: a new FindingAuthorization row.
CREATE FUNCTION dispute_lapse_on_finding_authorization() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM lapse_dispute_packages(ARRAY(
    SELECT f.package_id FROM "DisputePackageFinding" f
    WHERE f.finding_status_id = NEW.finding_status_id AND f.authorization_id <> NEW.id
  ), 'authorization_changed', 'finding authorized again');
  RETURN NULL;
END;
$$;
CREATE TRIGGER dispute_package_lapse AFTER INSERT ON "FindingAuthorization"
  FOR EACH ROW EXECUTE FUNCTION dispute_lapse_on_finding_authorization();

-- A recipient contact replaced or retired: the package used it directly or through a selection.
CREATE FUNCTION dispute_lapse_on_contact() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.supersedes_id IS NOT NULL THEN
    PERFORM lapse_dispute_packages(ARRAY(
      SELECT p.id FROM "DisputePackage" p
      LEFT JOIN "DisputeRecipientSelection" s ON s.id = p.recipient_selection_id
      WHERE p.customer_id = NEW.customer_id
        AND (p.recipient_contact_id = NEW.supersedes_id OR s.contact_id = NEW.supersedes_id)
    ), 'recipient_changed', CASE WHEN NEW.retired THEN 'contact retired' ELSE 'contact replaced' END);
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER dispute_package_lapse AFTER INSERT ON "CarrierDisputeContact"
  FOR EACH ROW EXECUTE FUNCTION dispute_lapse_on_contact();

CREATE FUNCTION dispute_lapse_on_selection() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.supersedes_id IS NOT NULL THEN
    PERFORM lapse_dispute_packages(ARRAY(
      SELECT p.id FROM "DisputePackage" p WHERE p.recipient_selection_id = NEW.supersedes_id
    ), 'recipient_changed', 'recipient chosen again');
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER dispute_package_lapse AFTER INSERT ON "DisputeRecipientSelection"
  FOR EACH ROW EXECUTE FUNCTION dispute_lapse_on_selection();

-- A new authorization supersedes the one every open package of the customer names; a revocation ends one.
CREATE FUNCTION dispute_lapse_on_authorization() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_TABLE_NAME = 'CustomerAuthorization' THEN
    PERFORM lapse_dispute_packages(ARRAY(
      SELECT p.id FROM "DisputePackage" p WHERE p.customer_id = NEW.customer_id AND p.authorization_id <> NEW.id
    ), 'authorization_changed', 'authorization recorded');
  ELSE
    PERFORM lapse_dispute_packages(ARRAY(
      SELECT p.id FROM "DisputePackage" p WHERE p.customer_id = NEW.customer_id AND p.authorization_id = NEW.authorization_id
    ), 'authorization_changed', 'authorization revoked');
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER dispute_package_lapse AFTER INSERT ON "CustomerAuthorization"
  FOR EACH ROW EXECUTE FUNCTION dispute_lapse_on_authorization();
CREATE TRIGGER dispute_package_lapse AFTER INSERT ON "CustomerAuthorizationRevocation"
  FOR EACH ROW EXECUTE FUNCTION dispute_lapse_on_authorization();

CREATE FUNCTION dispute_lapse_on_legal_name() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM lapse_dispute_packages(ARRAY(
    SELECT p.id FROM "DisputePackage" p WHERE p.customer_id = NEW.customer_id AND p.legal_name_id <> NEW.id
  ), 'legal_name_changed', NULL);
  RETURN NULL;
END;
$$;
CREATE TRIGGER dispute_package_lapse AFTER INSERT ON "CustomerLegalName"
  FOR EACH ROW EXECUTE FUNCTION dispute_lapse_on_legal_name();

-- An approver removed: every package they approved. A package awaiting approval is untouched; the removed
-- user simply can no longer act on it.
CREATE FUNCTION dispute_lapse_on_approver_removal() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM lapse_dispute_packages(ARRAY(
    SELECT a.package_id FROM "DisputePackageApproval" a WHERE a.approver_id = NEW.approver_id
  ), 'approver_removed', NULL);
  RETURN NULL;
END;
$$;
CREATE TRIGGER dispute_package_lapse AFTER INSERT ON "DisputeApproverRemoval"
  FOR EACH ROW EXECUTE FUNCTION dispute_lapse_on_approver_removal();

-- ---------------------------------------------------------------------------
-- 9. Locks (3.5). Approval, withdrawal, preparing and (D3a-3) sending lock in one order: customer, invoice,
--    communication, finding statuses (by id). Returns the communication id.
-- ---------------------------------------------------------------------------
CREATE FUNCTION dispute_package_locks(p_customer uuid, p_invoice uuid, p_statuses uuid[]) RETURNS uuid
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_comm uuid;
BEGIN
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  PERFORM 1 FROM "Invoice" WHERE id = p_invoice AND customer_id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That invoice was not found.';
  END IF;
  SELECT id INTO v_comm FROM "DisputeCommunication"
  WHERE customer_id = p_customer AND invoice_id = p_invoice AND purpose = 'initial_dispute'
  FOR UPDATE;
  PERFORM 1 FROM "FindingStatus"
  WHERE customer_id = p_customer AND invoice_id = p_invoice AND id = ANY (COALESCE(p_statuses, '{}'))
  ORDER BY id
  FOR UPDATE;
  RETURN v_comm;
END;
$$;

CREATE FUNCTION dispute_staff_text(p_value text, p_min integer, p_max integer, p_message text) RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v text := NULLIF(btrim(COALESCE(p_value, '')), '');
BEGIN
  IF v IS NULL AND p_min = 0 THEN
    RETURN NULL;
  END IF;
  IF v IS NULL OR char_length(v) < GREATEST(p_min, 1) OR char_length(v) > p_max THEN
    RAISE EXCEPTION '%', p_message;
  END IF;
  RETURN v;
END;
$$;

-- ---------------------------------------------------------------------------
-- 10. Recipient selection (3.4). Staff choose for the latest draft version when it reads "confirm".
--     p_replaces: the current selection the staff member saw (null for the first). A stale tab is refused.
-- ---------------------------------------------------------------------------
CREATE FUNCTION select_dispute_recipient(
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
  IF dispute_recipient_state(v.contact) IS DISTINCT FROM 'confirm' THEN
    RAISE EXCEPTION 'This draft''s recipient does not need a person to choose.';
  END IF;
  v_email := lower(btrim(COALESCE(p_email, '')));
  IF p_kind = 'directory' THEN
    SELECT lower(c.email) INTO v_email FROM "CarrierDisputeContact" c
    WHERE c.id = p_contact AND c.customer_id = p_customer AND c.channel = 'email' AND NOT c.retired
      AND NOT EXISTS (SELECT 1 FROM "CarrierDisputeContact" n WHERE n.supersedes_id = c.id);
    IF v_email IS NULL THEN
      RAISE EXCEPTION 'That contact is not current. Reload.';
    END IF;
  END IF;
  IF dispute_selection_fits(v.contact, p_kind, CASE WHEN p_kind = 'directory' THEN p_contact END, v_email) IS NOT TRUE THEN
    RAISE EXCEPTION '%', CASE
      WHEN p_kind = 'directory' AND cardinality(dispute_invoice_addresses(v.contact)) > 0
        THEN 'The invoice gives its own address. Choose one of the invoice''s addresses.'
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
  ))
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

-- ---------------------------------------------------------------------------
-- 11. prepare_dispute_package (3.3). Staff, from the Dispute email preview. The app made the package id,
--     copied each file to disputes/packages/<customer>/<package>/ and hashed the copy; this function checks
--     that the copies are exactly the material's attachments and writes the package. Nothing is sent.
--     p_deadline: { kind, last_day, time_zone, note }. p_attachments: [{ role, source_document_id,
--     authorization_id, source_sha256, copy_key, copy_version_id, copy_sha256, filename, bytes }].
-- ---------------------------------------------------------------------------
CREATE FUNCTION prepare_dispute_package(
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
  p_name text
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
  a jsonb;
  i integer := 0;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  IF p_package IS NULL THEN
    RAISE EXCEPTION 'The package needs an id.';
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

  -- Recipient (3.4).
  v_recipient_state := dispute_recipient_state(v.contact);
  IF v_recipient_state = 'set' AND v.channel = 'carrier_portal' THEN
    RAISE EXCEPTION 'This carrier takes disputes through its portal. Tidemark sends by email only for now.';
  ELSIF v_recipient_state = 'set' AND v.channel = 'email' THEN
    v_source := CASE WHEN v.contact->>'source' = 'directory' THEN 'directory' ELSE 'invoice' END;
    v_contact := CASE WHEN v_source = 'directory' THEN (v.contact->>'contact_id')::uuid END;
    IF v_source = 'directory' AND v_contact IS NULL THEN
      RAISE EXCEPTION 'The draft''s recipient has no contact on file.';
    END IF;
    v_recipient := jsonb_build_object('source', v_source, 'kind', NULL, 'contact_id', v_contact, 'email', lower(v.recipient_email));
  ELSIF v_recipient_state = 'confirm' THEN
    SELECT s.* INTO v_selection FROM "DisputeRecipientSelection" s
    WHERE s.communication_id = v_comm AND s.draft_version_id = v.id
      AND NOT EXISTS (SELECT 1 FROM "DisputeRecipientSelection" n WHERE n.supersedes_id = s.id);
    IF v_selection.id IS NULL THEN
      RAISE EXCEPTION 'Choose the recipient first.';
    END IF;
    IF v_selection.contact_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "CarrierDisputeContact" c WHERE c.id = v_selection.contact_id AND NOT c.retired
        AND NOT EXISTS (SELECT 1 FROM "CarrierDisputeContact" n WHERE n.supersedes_id = c.id)
    ) THEN
      RAISE EXCEPTION 'The chosen contact changed. Choose the recipient again.';
    END IF;
    v_source := 'selection';
    v_recipient := jsonb_build_object('source', 'selection', 'kind', v_selection.kind, 'contact_id', v_selection.contact_id,
                                      'email', v_selection.email);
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
                                   'note', v_deadline_note)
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

-- ---------------------------------------------------------------------------
-- 12. Customer portal (3.5). Every function takes the verified Cognito sub and resolves the customer from
--     PortalUser (portal_upload_customer also requires it to equal the transaction's app.customer_id). Only an
--     active approver (dispute_approver_active at clock_timestamp()) sees or acts on a package. Any other
--     caller gets nothing back from a read and "not found" from an action, whether or not the package exists.
-- ---------------------------------------------------------------------------
CREATE FUNCTION dispute_portal_approver(p_sub text, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_customer uuid;
  v_user "PortalUser"%ROWTYPE;
  v_approver uuid;
BEGIN
  IF p_sub IS NULL OR btrim(p_sub) = '' OR char_length(p_sub) > 256 THEN
    RETURN NULL;
  END IF;
  v_customer := portal_upload_customer(p_sub);
  IF v_customer IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_user FROM "PortalUser" WHERE cognito_sub = p_sub AND customer_id = v_customer;
  IF NOT FOUND OR dispute_approver_active(v_customer, v_user.id, p_at) IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  SELECT a.id INTO v_approver FROM "DisputeApprover" a
  WHERE a.customer_id = v_customer AND a.portal_user_id = v_user.id
    AND a.authorization_id = customer_authorization_id(v_customer)
    AND NOT EXISTS (SELECT 1 FROM "DisputeApproverRemoval" r WHERE r.approver_id = a.id);
  RETURN jsonb_build_object('customer_id', v_customer, 'portal_user_id', v_user.id, 'email', v_user.email,
                            'approver_id', v_approver);
END;
$$;

-- What an approver sees of one package.
CREATE FUNCTION dispute_portal_package_json(p_package uuid, p_at timestamptz, p_full boolean) RETURNS jsonb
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
    'withdrawal', (SELECT jsonb_build_object('email', x.email, 'by_staff', x.staff_sub IS NOT NULL, 'at', x.at) FROM "DisputePackageWithdrawal" x WHERE x.package_id = p.id)
  ) ELSE '{}'::jsonb END
  FROM "DisputePackage" p
  JOIN "Invoice" i ON i.id = p.invoice_id AND i.customer_id = p.customer_id
  WHERE p.id = p_package
$$;

-- { approver, packages }: approver false (and no packages) for anyone who is not an active approver.
CREATE FUNCTION portal_dispute_packages(p_sub text) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_at timestamptz := clock_timestamp();
  v_actor jsonb := dispute_portal_approver(p_sub, v_at);
BEGIN
  IF v_actor IS NULL THEN
    RETURN jsonb_build_object('approver', false, 'packages', '[]'::jsonb);
  END IF;
  RETURN jsonb_build_object('approver', true, 'packages', COALESCE((
    SELECT jsonb_agg(dispute_portal_package_json(p.id, v_at, false) ORDER BY p.prepared_at DESC, p.id DESC)
    FROM (SELECT * FROM "DisputePackage" WHERE customer_id = (v_actor->>'customer_id')::uuid
          ORDER BY prepared_at DESC, id DESC LIMIT 200) p
  ), '[]'::jsonb));
END;
$$;

CREATE FUNCTION portal_dispute_package(p_sub text, p_package uuid) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_at timestamptz := clock_timestamp();
  v_actor jsonb := dispute_portal_approver(p_sub, v_at);
BEGIN
  IF v_actor IS NULL OR NOT EXISTS (
    SELECT 1 FROM "DisputePackage" WHERE id = p_package AND customer_id = (v_actor->>'customer_id')::uuid
  ) THEN
    RETURN NULL;
  END IF;
  RETURN dispute_portal_package_json(p_package, v_at, true);
END;
$$;

-- The pinned copy of one attachment, or no row. The route answers 404 for no row, so it never says whether a
-- package or attachment exists.
CREATE FUNCTION portal_dispute_attachment(p_sub text, p_package uuid, p_attachment uuid)
RETURNS TABLE (copy_key text, copy_version_id text, copy_sha256 text, bytes integer, filename text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor jsonb := dispute_portal_approver(p_sub, clock_timestamp());
BEGIN
  IF v_actor IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT a.copy_key, a.copy_version_id, a.copy_sha256::text, a.bytes, a.filename
  FROM "DisputePackageAttachment" a
  JOIN "DisputePackage" p ON p.id = a.package_id AND p.customer_id = a.customer_id
  WHERE a.id = p_attachment AND a.package_id = p_package AND p.customer_id = (v_actor->>'customer_id')::uuid;
END;
$$;

-- Locks in the 3.5 order, then checks the actor at clock_timestamp() read after the locks, and the material
-- the page showed. Returns the actor with the package's customer, invoice and state.
CREATE FUNCTION dispute_portal_action(p_sub text, p_package uuid, p_sha text) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_customer uuid;
  p "DisputePackage"%ROWTYPE;
  v_statuses uuid[];
  v_now timestamptz;
  v_actor jsonb;
BEGIN
  IF p_sub IS NULL OR btrim(p_sub) = '' OR char_length(p_sub) > 256 THEN
    RAISE EXCEPTION 'That dispute was not found.' USING ERRCODE = '42501';
  END IF;
  v_customer := portal_upload_customer(p_sub);
  SELECT * INTO p FROM "DisputePackage" WHERE id = p_package AND customer_id = v_customer;
  IF v_customer IS NULL OR NOT FOUND THEN
    RAISE EXCEPTION 'That dispute was not found.' USING ERRCODE = '42501';
  END IF;
  SELECT COALESCE(array_agg(finding_status_id ORDER BY finding_status_id), '{}') INTO v_statuses
  FROM "DisputePackageFinding" WHERE package_id = p.id;
  PERFORM dispute_package_locks(p.customer_id, p.invoice_id, v_statuses);
  v_now := clock_timestamp();
  v_actor := dispute_portal_approver(p_sub, v_now);
  IF v_actor IS NULL OR (v_actor->>'customer_id')::uuid IS DISTINCT FROM p.customer_id THEN
    RAISE EXCEPTION 'That dispute was not found.' USING ERRCODE = '42501';
  END IF;
  IF p_sha IS NULL OR p_sha IS DISTINCT FROM p.material_sha256 THEN
    RAISE EXCEPTION 'This email changed since you opened it. Reload the page.';
  END IF;
  RETURN v_actor || jsonb_build_object('invoice_id', p.invoice_id, 'now', v_now,
                                       'state', dispute_package_state(p.id, v_now));
END;
$$;

CREATE FUNCTION portal_approve_dispute_package(p_sub text, p_package uuid, p_material_sha256 text, p_confirmed boolean) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor jsonb;
  v_event uuid;
  v_id uuid;
BEGIN
  v_actor := dispute_portal_action(p_sub, p_package, p_material_sha256);
  IF p_confirmed IS NOT TRUE THEN
    RAISE EXCEPTION 'Tick the box to approve this email.';
  END IF;
  IF (v_actor->'state'->>'state') IS DISTINCT FROM 'awaiting_approval' THEN
    RAISE EXCEPTION 'This email can no longer be approved.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES ((v_actor->>'customer_id')::uuid, v_actor->>'email', 'dispute_package_approved', jsonb_build_object(
    'package_id', p_package, 'material_sha256', p_material_sha256, 'portal_user_id', v_actor->>'portal_user_id',
    'approver_id', v_actor->>'approver_id'
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputePackageApproval" (package_id, customer_id, material_sha256, portal_user_id, approver_id, cognito_sub, email, at, audit_event_id)
  VALUES (p_package, (v_actor->>'customer_id')::uuid, p_material_sha256, (v_actor->>'portal_user_id')::uuid,
          (v_actor->>'approver_id')::uuid, p_sub, v_actor->>'email', (v_actor->>'now')::timestamptz, v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE FUNCTION portal_request_dispute_changes(p_sub text, p_package uuid, p_material_sha256 text, p_note text) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor jsonb;
  v_note text;
  v_event uuid;
  v_id uuid;
BEGIN
  v_actor := dispute_portal_action(p_sub, p_package, p_material_sha256);
  v_note := dispute_staff_text(p_note, 3, 2000, 'Say what should change, 3 to 2,000 characters.');
  IF (v_actor->'state'->>'state') IS DISTINCT FROM 'awaiting_approval' THEN
    RAISE EXCEPTION 'This email can no longer be changed.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES ((v_actor->>'customer_id')::uuid, v_actor->>'email', 'dispute_package_changes_requested', jsonb_build_object(
    'package_id', p_package, 'material_sha256', p_material_sha256, 'portal_user_id', v_actor->>'portal_user_id', 'note', v_note
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputePackageChangeRequest" (package_id, customer_id, material_sha256, portal_user_id, cognito_sub, email, note, at, audit_event_id)
  VALUES (p_package, (v_actor->>'customer_id')::uuid, p_material_sha256, (v_actor->>'portal_user_id')::uuid, p_sub,
          v_actor->>'email', v_note, (v_actor->>'now')::timestamptz, v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE FUNCTION portal_decline_dispute_package(p_sub text, p_package uuid, p_material_sha256 text, p_reason text) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor jsonb;
  v_reason text;
  v_event uuid;
  v_id uuid;
BEGIN
  v_actor := dispute_portal_action(p_sub, p_package, p_material_sha256);
  v_reason := dispute_staff_text(p_reason, 0, 2000, 'Keep the reason to 2,000 characters.');
  IF (v_actor->'state'->>'state') IS DISTINCT FROM 'awaiting_approval' THEN
    RAISE EXCEPTION 'This email can no longer be declined.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES ((v_actor->>'customer_id')::uuid, v_actor->>'email', 'dispute_package_declined', jsonb_build_object(
    'package_id', p_package, 'material_sha256', p_material_sha256, 'portal_user_id', v_actor->>'portal_user_id', 'reason', v_reason
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputePackageDecline" (package_id, customer_id, material_sha256, portal_user_id, cognito_sub, email, reason, at, audit_event_id)
  VALUES (p_package, (v_actor->>'customer_id')::uuid, p_material_sha256, (v_actor->>'portal_user_id')::uuid, p_sub,
          v_actor->>'email', v_reason, (v_actor->>'now')::timestamptz, v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Withdraw an approval. Nothing sends in D3a-2, so after_send_started is false; D3a-3 sets it under the same
-- locks when a send has begun.
CREATE FUNCTION dispute_withdrawable(p_package uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (SELECT 1 FROM "DisputePackageApproval" a WHERE a.package_id = p_package)
     AND NOT EXISTS (SELECT 1 FROM "DisputePackageWithdrawal" w WHERE w.package_id = p_package)
$$;

CREATE FUNCTION portal_withdraw_dispute_approval(p_sub text, p_package uuid, p_material_sha256 text) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor jsonb;
  v_event uuid;
  v_id uuid;
BEGIN
  v_actor := dispute_portal_action(p_sub, p_package, p_material_sha256);
  IF dispute_withdrawable(p_package) IS NOT TRUE THEN
    RAISE EXCEPTION 'There is no approval to withdraw.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES ((v_actor->>'customer_id')::uuid, v_actor->>'email', 'dispute_package_withdrawn', jsonb_build_object(
    'package_id', p_package, 'material_sha256', p_material_sha256, 'portal_user_id', v_actor->>'portal_user_id',
    'after_send_started', false
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputePackageWithdrawal" (package_id, customer_id, material_sha256, portal_user_id, cognito_sub, email, after_send_started, at, audit_event_id)
  VALUES (p_package, (v_actor->>'customer_id')::uuid, p_material_sha256, (v_actor->>'portal_user_id')::uuid, p_sub,
          v_actor->>'email', false, (v_actor->>'now')::timestamptz, v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 13. Staff. Staff can record a customer's withdrawal (with where the instruction came from) but never an
--     approval, a change request or a decline.
-- ---------------------------------------------------------------------------
CREATE FUNCTION staff_record_dispute_withdrawal(p_customer uuid, p_package uuid, p_instruction_ref text, p_sub text, p_name text) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  p "DisputePackage"%ROWTYPE;
  v_statuses uuid[];
  v_ref text;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  v_ref := dispute_staff_text(p_instruction_ref, 3, 500, 'Say where the customer''s instruction came from, 3 to 500 characters.');
  SELECT * INTO p FROM "DisputePackage" WHERE id = p_package AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That package was not found.';
  END IF;
  SELECT COALESCE(array_agg(finding_status_id ORDER BY finding_status_id), '{}') INTO v_statuses
  FROM "DisputePackageFinding" WHERE package_id = p.id;
  PERFORM dispute_package_locks(p.customer_id, p.invoice_id, v_statuses);
  IF dispute_withdrawable(p.id) IS NOT TRUE THEN
    RAISE EXCEPTION 'There is no approval to withdraw.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_package_withdrawn', jsonb_build_object(
    'package_id', p.id, 'material_sha256', p.material_sha256, 'instruction_ref', v_ref, 'after_send_started', false,
    'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputePackageWithdrawal" (package_id, customer_id, material_sha256, staff_sub, staff_name, instruction_ref, after_send_started, audit_event_id)
  VALUES (p.id, p_customer, p.material_sha256, btrim(p_sub), btrim(p_name), v_ref, false, v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- What the app copies into a new package: the draft's invoice file, the related invoices staff chose, and the
-- current authorization's pinned version. Read before the copies; prepare_dispute_package checks them again.
CREATE FUNCTION staff_dispute_package_sources(p_customer uuid, p_invoice uuid, p_version uuid, p_related uuid[]) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(jsonb_agg(s ORDER BY s->>'role' COLLATE "C", s->>'source_sha256' COLLATE "C"), '[]'::jsonb)
  FROM (
    SELECT jsonb_build_object(
      'role', d.role, 'source_document_id', d.document_id, 'authorization_id', NULL, 'source_sha256', d.document_sha256,
      'source_key', doc.storage_key, 'source_version_id', doc.storage_version, 'bytes', doc.byte_size,
      'filename', left(CASE WHEN d.role = 'invoice' THEN 'Invoice ' ELSE 'Related invoice ' END
                       || regexp_replace(i.invoice_number, '[^A-Za-z0-9._ -]', '-', 'g'), 110) || '.pdf'
    ) AS s
    FROM "DisputeDraftAttachment" d
    JOIN "DisputeDraftVersion" v ON v.id = d.version_id
    JOIN "Document" doc ON doc.id = d.document_id AND doc.customer_id = d.customer_id
    JOIN "Invoice" i ON i.id = d.source_invoice_id AND i.customer_id = d.customer_id
    WHERE d.version_id = p_version AND v.customer_id = p_customer AND v.invoice_id = p_invoice
      AND (d.role = 'invoice' OR d.document_id = ANY (COALESCE(p_related, '{}')))
    UNION ALL
    SELECT jsonb_build_object(
      'role', 'authorization', 'source_document_id', NULL, 'authorization_id', a.id, 'source_sha256', a.document_sha256,
      'source_key', a.document_key, 'source_version_id', a.document_version_id, 'bytes', a.document_bytes,
      'filename', 'Authorization.pdf'
    )
    FROM "DisputeDraftVersion" v
    JOIN "CustomerAuthorization" a ON a.id = (v.basis->'representation'->>'authorization_id')::uuid AND a.customer_id = v.customer_id
    WHERE v.id = p_version AND v.customer_id = p_customer AND v.invoice_id = p_invoice
  ) x
$$;

-- Active approvers to tell that a package is ready (customer notices, 3.12). Empty unless the package belongs to
-- this customer and is still awaiting approval at p_at, so a notice (first or again) is never sent for a closed,
-- lapsed, expired or held package, or for another customer's package.
CREATE FUNCTION staff_dispute_notice_recipients(p_customer uuid, p_package uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'cutoff_at', (SELECT p.deadline_cutoff_at FROM "DisputePackage" p WHERE p.id = p_package AND p.customer_id = p_customer),
    'approvers', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('portal_user_id', u.id, 'email', u.email) ORDER BY u.email, u.id)
      FROM "PortalUser" u
      WHERE u.customer_id = p_customer
        AND dispute_approver_active(p_customer, u.id, p_at) IS TRUE
        AND EXISTS (SELECT 1 FROM "DisputePackage" p WHERE p.id = p_package AND p.customer_id = p_customer)
        AND (dispute_package_state(p_package, p_at)->>'state') IS NOT DISTINCT FROM 'awaiting_approval'
    ), '[]'::jsonb)
  )
$$;

-- One row per notice attempt, sent or failed. A failed notice may be sent again; each try is its own row.
CREATE FUNCTION record_dispute_notice(
  p_customer uuid,
  p_package uuid,
  p_kind text,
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
  v_email text;
  v_event uuid;
  v_id uuid;
BEGIN
  IF p_actor IS NULL OR char_length(btrim(p_actor)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'A notice needs an actor.';
  END IF;
  IF p_kind IS DISTINCT FROM 'approval_requested' THEN
    RAISE EXCEPTION 'That notice is not known.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "DisputePackage" WHERE id = p_package AND customer_id = p_customer) THEN
    RAISE EXCEPTION 'That package was not found.';
  END IF;
  SELECT email INTO v_email FROM "PortalUser" WHERE id = p_portal_user AND customer_id = p_customer;
  IF v_email IS NULL OR dispute_approver_named(p_customer, p_portal_user) IS NOT TRUE THEN
    RAISE EXCEPTION 'That person is not an approver.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_actor), 'dispute_notice_' || p_state, jsonb_build_object(
    'package_id', p_package, 'kind', p_kind, 'portal_user_id', p_portal_user, 'ses_message_id', p_ses_message_id,
    'error', p_error
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeCustomerNotice" (customer_id, package_id, kind, portal_user_id, email, state, ses_message_id, error, actor, audit_event_id)
  VALUES (p_customer, p_package, p_kind, p_portal_user, v_email, p_state, p_ses_message_id, left(p_error, 200), btrim(p_actor), v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Everything the staff Dispute email page shows about packages for one invoice, read at p_at. Writes nothing.
CREATE FUNCTION staff_dispute_packages(p_customer uuid, p_invoice uuid, p_at timestamptz) RETURNS jsonb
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
        'withdrawal_ref', (SELECT w.instruction_ref FROM "DisputePackageWithdrawal" w WHERE w.package_id = p.id),
        'notices', COALESCE((
          -- resend: this is the person's latest notice for the package, it failed, the package is still awaiting
          -- approval and the person is still an active approver. Only then does the page offer Send again.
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
        -- unnotified: active approvers with no notice recorded for the package (for example when notifying stopped
        -- with an error before anything was recorded). Empty unless the package is still awaiting approval, as in
        -- staff_dispute_notice_recipients. The page offers Send notice for each.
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
-- 14. Grants. dd_app and the portal roles neither read nor write the tables; staff read through
--     staff_dispute_packages, the portal through the portal_* functions.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'DisputeRecipientSelection', 'DisputePackage', 'DisputePackageFinding', 'DisputePackageAttachment',
    'DisputePackageApproval', 'DisputePackageChangeRequest', 'DisputePackageDecline', 'DisputePackageWithdrawal',
    'DisputePackageLapse', 'DisputeCustomerNotice'
  ] LOOP
    EXECUTE format('REVOKE ALL ON TABLE %I FROM PUBLIC', t);
    EXECUTE format('REVOKE ALL ON TABLE %I FROM dd_app, dd_portal, dd_portal_reader', t);
  END LOOP;
END
$$;

REVOKE ALL ON FUNCTION dispute_package_reference(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_recipient_state(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_contact_candidates(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_candidate_charge(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_single_charge_type(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_invoice_addresses(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_selection_fits(jsonb, text, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_version_material(uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_material_sha(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_package_material(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_package_state(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_package_open(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION lapse_dispute_packages(uuid[], text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_lapse_on_draft_event() FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_lapse_on_finding_status() FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_lapse_on_finding_authorization() FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_lapse_on_contact() FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_lapse_on_selection() FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_lapse_on_authorization() FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_lapse_on_legal_name() FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_lapse_on_approver_removal() FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_package_locks(uuid, uuid, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_staff_text(text, integer, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION select_dispute_recipient(uuid, uuid, uuid, text, uuid, text, text, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION prepare_dispute_package(uuid, uuid, uuid, uuid, text, uuid[], jsonb, jsonb, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_portal_approver(text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_portal_package_json(uuid, timestamptz, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_dispute_packages(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_dispute_package(text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_dispute_attachment(text, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_portal_action(text, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_approve_dispute_package(text, uuid, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_request_dispute_changes(text, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_decline_dispute_package(text, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_withdrawable(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_withdraw_dispute_approval(text, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_record_dispute_withdrawal(uuid, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_dispute_package_sources(uuid, uuid, uuid, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_dispute_notice_recipients(uuid, uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_dispute_notice(uuid, uuid, text, uuid, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_dispute_packages(uuid, uuid, timestamptz) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION dispute_package_state(uuid, timestamptz) TO dd_app;
GRANT EXECUTE ON FUNCTION select_dispute_recipient(uuid, uuid, uuid, text, uuid, text, text, uuid, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION prepare_dispute_package(uuid, uuid, uuid, uuid, text, uuid[], jsonb, jsonb, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_record_dispute_withdrawal(uuid, uuid, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_dispute_package_sources(uuid, uuid, uuid, uuid[]) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_dispute_notice_recipients(uuid, uuid, timestamptz) TO dd_app;
GRANT EXECUTE ON FUNCTION record_dispute_notice(uuid, uuid, text, uuid, text, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_dispute_packages(uuid, uuid, timestamptz) TO dd_app;

GRANT EXECUTE ON FUNCTION portal_dispute_packages(text) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_dispute_package(text, uuid) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_dispute_attachment(text, uuid, uuid) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_approve_dispute_package(text, uuid, text, boolean) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_request_dispute_changes(text, uuid, text, text) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_decline_dispute_package(text, uuid, text, text) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_withdraw_dispute_approval(text, uuid, text) TO dd_portal;

-- ---------------------------------------------------------------------------
-- 15. Sample data purge (20261220120000_sample_purge, as redefined by 20261221120000_sample_report_link: ReportExport,
--     SampleReportLink and SampleReportOpen stay on its purge list, not here). Every table above refuses a prospect
--     (prospect_refused), so a prospect never has rows in them: the purge checks they are empty, as it does for
--     the D1 and D3a-1 tables. CREATE OR REPLACE keeps the function's grants (none).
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
    -- D3a-2 (this migration).
    'DisputeRecipientSelection', 'DisputePackage', 'DisputePackageFinding', 'DisputePackageAttachment',
    'DisputePackageApproval', 'DisputePackageChangeRequest', 'DisputePackageDecline', 'DisputePackageWithdrawal',
    'DisputePackageLapse', 'DisputeCustomerNotice'
  ]::text[]
$fn$;
