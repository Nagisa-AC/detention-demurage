-- D3a-1: who Tidemark represents, and on what authority (docs/d3-dispute-sending.md, 3.2).
--
-- Five things, each append-only and written only by SECURITY DEFINER functions that also write an AuditEvent:
--
--   CustomerLegalName                 the customer's verified legal name and the other names it is billed as
--   CustomerAuthorization             the signed standing authorization: a stored PDF (key, S3 version id,
--   CustomerAuthorizationRevocation   SHA-256), its dates and the carriers it covers, signed under one legal name
--   DisputeApprover (+ Removal)       portal users named in the authorization who may act on disputes
--   CarrierRepresentationEvidence     the carrier's acceptance of Tidemark as representative (a stored file),
--   CarrierRepresentation             general or specific to one customer, and the record per customer,
--                                     carrier and channel
--
-- and two readers: customer_authorization_state() and carrier_representation_state(). Nothing sends yet;
-- D3a-3's gate reads them. dispute_draft_basis gains `representation` (the current legal name and
-- authorization ids), so every draft's basis hash changes once and drafts are written again by
-- `pnpm disputes reconcile` after deploy. Stored draft versions are not touched.
--
-- Rollout: terraform apply (dd-web may write authorizations/ and disputes/representation/), apply this
-- migration, merge, then `pnpm disputes reconcile --dry-run` and `pnpm disputes reconcile`. No worker change.
-- Old app on this schema: it reads none of the new tables; its drafts (template v1) read as out of date
-- (inputs_changed) until the new app regenerates them. Nothing could be sent by either app.

-- ---------------------------------------------------------------------------
-- 1. Tables.
-- ---------------------------------------------------------------------------

CREATE TABLE "CustomerLegalName" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "legal_name" TEXT NOT NULL,
    "aliases" TEXT[] NOT NULL DEFAULT '{}',
    "source" TEXT NOT NULL,
    "verified_by_sub" TEXT NOT NULL,
    "verified_by_name" TEXT NOT NULL,
    "verified_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "supersedes_id" UUID,
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "CustomerLegalName_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CustomerLegalName_name_check" CHECK (legal_name = btrim(legal_name) AND char_length(legal_name) BETWEEN 2 AND 200),
    CONSTRAINT "CustomerLegalName_aliases_check" CHECK (cardinality(aliases) <= 10),
    CONSTRAINT "CustomerLegalName_source_check" CHECK (source = btrim(source) AND char_length(source) BETWEEN 3 AND 500)
);
CREATE UNIQUE INDEX "CustomerLegalName_id_customer_key" ON "CustomerLegalName"("id", "customer_id");
CREATE UNIQUE INDEX "CustomerLegalName_supersedes_id_key" ON "CustomerLegalName"("supersedes_id");
-- One chain per customer: only the first row supersedes nothing.
CREATE UNIQUE INDEX "CustomerLegalName_first_key" ON "CustomerLegalName"("customer_id") WHERE supersedes_id IS NULL;
CREATE INDEX "CustomerLegalName_customer_id_idx" ON "CustomerLegalName"("customer_id");
ALTER TABLE "CustomerLegalName" ADD CONSTRAINT "CustomerLegalName_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "CustomerLegalName" ADD CONSTRAINT "CustomerLegalName_supersedes_fkey"
  FOREIGN KEY ("supersedes_id", "customer_id") REFERENCES "CustomerLegalName"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "CustomerLegalName" ADD CONSTRAINT "CustomerLegalName_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "CustomerAuthorization" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "legal_name_id" UUID NOT NULL,
    "document_key" TEXT NOT NULL,
    "document_version_id" TEXT NOT NULL,
    "document_sha256" VARCHAR(64) NOT NULL,
    "document_bytes" INTEGER NOT NULL,
    "signed_on" DATE NOT NULL,
    "valid_from" DATE NOT NULL,
    "valid_until" DATE NOT NULL,
    "covers" TEXT[] NOT NULL,
    "signer_name" TEXT NOT NULL,
    "signer_title" TEXT NOT NULL,
    "recorded_by_sub" TEXT NOT NULL,
    "recorded_by_name" TEXT NOT NULL,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "supersedes_id" UUID,
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "CustomerAuthorization_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CustomerAuthorization_dates_check" CHECK (valid_from <= valid_until AND signed_on <= valid_until),
    CONSTRAINT "CustomerAuthorization_sha_check" CHECK (document_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "CustomerAuthorization_version_check" CHECK (char_length(document_version_id) BETWEEN 1 AND 1024),
    CONSTRAINT "CustomerAuthorization_bytes_check" CHECK (document_bytes > 0),
    CONSTRAINT "CustomerAuthorization_key_check" CHECK (
      document_key = 'authorizations/' || customer_id::text || '/' || document_sha256 || '.pdf'
    ),
    CONSTRAINT "CustomerAuthorization_covers_check" CHECK (cardinality(covers) BETWEEN 1 AND 100),
    CONSTRAINT "CustomerAuthorization_signer_check" CHECK (
      signer_name = btrim(signer_name) AND char_length(signer_name) BETWEEN 2 AND 200
      AND signer_title = btrim(signer_title) AND char_length(signer_title) BETWEEN 2 AND 200
    )
);
CREATE UNIQUE INDEX "CustomerAuthorization_id_customer_key" ON "CustomerAuthorization"("id", "customer_id");
CREATE UNIQUE INDEX "CustomerAuthorization_supersedes_id_key" ON "CustomerAuthorization"("supersedes_id");
CREATE UNIQUE INDEX "CustomerAuthorization_first_key" ON "CustomerAuthorization"("customer_id") WHERE supersedes_id IS NULL;
CREATE INDEX "CustomerAuthorization_customer_id_idx" ON "CustomerAuthorization"("customer_id");
ALTER TABLE "CustomerAuthorization" ADD CONSTRAINT "CustomerAuthorization_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- The legal name it was signed under belongs to the same customer.
ALTER TABLE "CustomerAuthorization" ADD CONSTRAINT "CustomerAuthorization_legal_name_fkey"
  FOREIGN KEY ("legal_name_id", "customer_id") REFERENCES "CustomerLegalName"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "CustomerAuthorization" ADD CONSTRAINT "CustomerAuthorization_supersedes_fkey"
  FOREIGN KEY ("supersedes_id", "customer_id") REFERENCES "CustomerAuthorization"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "CustomerAuthorization" ADD CONSTRAINT "CustomerAuthorization_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "CustomerAuthorizationRevocation" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "authorization_id" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "revoked_by_sub" TEXT NOT NULL,
    "revoked_by_name" TEXT NOT NULL,
    "revoked_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "CustomerAuthorizationRevocation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CustomerAuthorizationRevocation_reason_check" CHECK (reason = btrim(reason) AND char_length(reason) BETWEEN 3 AND 500)
);
CREATE UNIQUE INDEX "CustomerAuthorizationRevocation_authorization_id_key" ON "CustomerAuthorizationRevocation"("authorization_id");
CREATE INDEX "CustomerAuthorizationRevocation_customer_id_idx" ON "CustomerAuthorizationRevocation"("customer_id");
ALTER TABLE "CustomerAuthorizationRevocation" ADD CONSTRAINT "CustomerAuthorizationRevocation_authorization_fkey"
  FOREIGN KEY ("authorization_id", "customer_id") REFERENCES "CustomerAuthorization"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "CustomerAuthorizationRevocation" ADD CONSTRAINT "CustomerAuthorizationRevocation_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "CustomerAuthorizationRevocation" ADD CONSTRAINT "CustomerAuthorizationRevocation_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE UNIQUE INDEX "PortalUser_id_customer_key" ON "PortalUser"("id", "customer_id");

CREATE TABLE "DisputeApprover" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "portal_user_id" UUID NOT NULL,
    "authorization_id" UUID NOT NULL,
    "added_by_sub" TEXT NOT NULL,
    "added_by_name" TEXT NOT NULL,
    "added_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputeApprover_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "DisputeApprover_id_customer_key" ON "DisputeApprover"("id", "customer_id");
CREATE INDEX "DisputeApprover_customer_id_idx" ON "DisputeApprover"("customer_id");
ALTER TABLE "DisputeApprover" ADD CONSTRAINT "DisputeApprover_portal_user_fkey"
  FOREIGN KEY ("portal_user_id", "customer_id") REFERENCES "PortalUser"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeApprover" ADD CONSTRAINT "DisputeApprover_authorization_fkey"
  FOREIGN KEY ("authorization_id", "customer_id") REFERENCES "CustomerAuthorization"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeApprover" ADD CONSTRAINT "DisputeApprover_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "DisputeApproverRemoval" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "approver_id" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "removed_by_sub" TEXT NOT NULL,
    "removed_by_name" TEXT NOT NULL,
    "removed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputeApproverRemoval_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputeApproverRemoval_reason_check" CHECK (reason = btrim(reason) AND char_length(reason) BETWEEN 3 AND 500)
);
CREATE UNIQUE INDEX "DisputeApproverRemoval_approver_id_key" ON "DisputeApproverRemoval"("approver_id");
CREATE INDEX "DisputeApproverRemoval_customer_id_idx" ON "DisputeApproverRemoval"("customer_id");
ALTER TABLE "DisputeApproverRemoval" ADD CONSTRAINT "DisputeApproverRemoval_approver_fkey"
  FOREIGN KEY ("approver_id", "customer_id") REFERENCES "DisputeApprover"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeApproverRemoval" ADD CONSTRAINT "DisputeApproverRemoval_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- A general confirmation has no customer and may back several customers' records. Customer-specific evidence
-- names exactly one customer. The check makes the pairing hold for every row; the representation guard below
-- makes a record use only its own customer's specific evidence. The audit row of a general confirmation is
-- written under the customer whose page it was uploaded from (audit_customer_id).
CREATE TABLE "CarrierRepresentationEvidence" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "scope" TEXT NOT NULL,
    "customer_id" UUID,
    "carrier_label" TEXT NOT NULL,
    "file_key" TEXT NOT NULL,
    "file_version_id" TEXT NOT NULL,
    "file_sha256" VARCHAR(64) NOT NULL,
    "file_bytes" INTEGER NOT NULL,
    "content_type" TEXT NOT NULL,
    "received_on" DATE NOT NULL,
    "recorded_by_sub" TEXT NOT NULL,
    "recorded_by_name" TEXT NOT NULL,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_customer_id" UUID NOT NULL,
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "CarrierRepresentationEvidence_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CarrierRepresentationEvidence_scope_check" CHECK (
      (scope = 'general' AND customer_id IS NULL) OR (scope = 'customer_specific' AND customer_id IS NOT NULL)
    ),
    CONSTRAINT "CarrierRepresentationEvidence_label_check" CHECK (carrier_label = btrim(carrier_label) AND char_length(carrier_label) BETWEEN 2 AND 200),
    CONSTRAINT "CarrierRepresentationEvidence_sha_check" CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "CarrierRepresentationEvidence_version_check" CHECK (char_length(file_version_id) BETWEEN 1 AND 1024),
    CONSTRAINT "CarrierRepresentationEvidence_bytes_check" CHECK (file_bytes > 0),
    CONSTRAINT "CarrierRepresentationEvidence_type_check" CHECK (content_type IN ('application/pdf', 'image/png', 'image/jpeg')),
    CONSTRAINT "CarrierRepresentationEvidence_key_check" CHECK (
      file_key = 'disputes/representation/' || file_sha256 || CASE content_type
        WHEN 'application/pdf' THEN '.pdf' WHEN 'image/png' THEN '.png' ELSE '.jpg' END
    )
);
CREATE INDEX "CarrierRepresentationEvidence_customer_id_idx" ON "CarrierRepresentationEvidence"("customer_id");
CREATE INDEX "CarrierRepresentationEvidence_audit_customer_id_idx" ON "CarrierRepresentationEvidence"("audit_customer_id");
ALTER TABLE "CarrierRepresentationEvidence" ADD CONSTRAINT "CarrierRepresentationEvidence_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "CarrierRepresentationEvidence" ADD CONSTRAINT "CarrierRepresentationEvidence_audit_customer_id_fkey"
  FOREIGN KEY ("audit_customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "CarrierRepresentationEvidence" ADD CONSTRAINT "CarrierRepresentationEvidence_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "CarrierRepresentation" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "biller_id" UUID NOT NULL,
    "channel" TEXT NOT NULL,
    "requirement" TEXT NOT NULL,
    "evidence_id" UUID NOT NULL,
    "accepted_on" DATE NOT NULL,
    "recorded_by_sub" TEXT NOT NULL,
    "recorded_by_name" TEXT NOT NULL,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    -- There is no shared carrier identity, so the database cannot match the evidence to the biller. Staff
    -- confirm it ("This confirmation is from {biller} for {channel}") and the writer refuses without it. A
    -- retired row keeps the confirmation of the row it retires.
    "evidence_confirmed_by_sub" TEXT NOT NULL,
    "evidence_confirmed_by_name" TEXT NOT NULL,
    "evidence_confirmed_at" TIMESTAMPTZ(6) NOT NULL,
    "supersedes_id" UUID,
    "retired" BOOLEAN NOT NULL DEFAULT false,
    "retire_reason" TEXT,
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "CarrierRepresentation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CarrierRepresentation_channel_check" CHECK (channel IN ('email', 'carrier_portal')),
    CONSTRAINT "CarrierRepresentation_requirement_check" CHECK (requirement IN ('general_confirmation', 'customer_registration')),
    CONSTRAINT "CarrierRepresentation_retire_check" CHECK (
      (retired = false AND retire_reason IS NULL)
      OR (retired = true AND supersedes_id IS NOT NULL AND char_length(btrim(retire_reason)) BETWEEN 3 AND 500)
    )
);
CREATE UNIQUE INDEX "CarrierRepresentation_id_customer_key" ON "CarrierRepresentation"("id", "customer_id");
CREATE UNIQUE INDEX "CarrierRepresentation_supersedes_id_key" ON "CarrierRepresentation"("supersedes_id");
CREATE UNIQUE INDEX "CarrierRepresentation_first_key" ON "CarrierRepresentation"("customer_id", "biller_id", "channel") WHERE supersedes_id IS NULL;
CREATE INDEX "CarrierRepresentation_customer_id_idx" ON "CarrierRepresentation"("customer_id");
CREATE INDEX "CarrierRepresentation_evidence_id_idx" ON "CarrierRepresentation"("evidence_id");
ALTER TABLE "CarrierRepresentation" ADD CONSTRAINT "CarrierRepresentation_biller_fkey"
  FOREIGN KEY ("biller_id", "customer_id") REFERENCES "Biller"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "CarrierRepresentation" ADD CONSTRAINT "CarrierRepresentation_evidence_fkey"
  FOREIGN KEY ("evidence_id") REFERENCES "CarrierRepresentationEvidence"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "CarrierRepresentation" ADD CONSTRAINT "CarrierRepresentation_supersedes_fkey"
  FOREIGN KEY ("supersedes_id", "customer_id") REFERENCES "CarrierRepresentation"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "CarrierRepresentation" ADD CONSTRAINT "CarrierRepresentation_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- 2. Guards. History is kept as it was; a record uses only evidence it may use.
-- ---------------------------------------------------------------------------

CREATE FUNCTION representation_row_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'Authorization and representation history is kept as it was.';
END;
$$;

CREATE TRIGGER representation_row_immutable BEFORE UPDATE OR DELETE ON "CustomerLegalName"
  FOR EACH ROW EXECUTE FUNCTION representation_row_immutable();
CREATE TRIGGER representation_row_immutable BEFORE UPDATE OR DELETE ON "CustomerAuthorization"
  FOR EACH ROW EXECUTE FUNCTION representation_row_immutable();
CREATE TRIGGER representation_row_immutable BEFORE UPDATE OR DELETE ON "CustomerAuthorizationRevocation"
  FOR EACH ROW EXECUTE FUNCTION representation_row_immutable();
CREATE TRIGGER representation_row_immutable BEFORE UPDATE OR DELETE ON "DisputeApprover"
  FOR EACH ROW EXECUTE FUNCTION representation_row_immutable();
CREATE TRIGGER representation_row_immutable BEFORE UPDATE OR DELETE ON "DisputeApproverRemoval"
  FOR EACH ROW EXECUTE FUNCTION representation_row_immutable();
CREATE TRIGGER representation_row_immutable BEFORE UPDATE OR DELETE ON "CarrierRepresentationEvidence"
  FOR EACH ROW EXECUTE FUNCTION representation_row_immutable();
CREATE TRIGGER representation_row_immutable BEFORE UPDATE OR DELETE ON "CarrierRepresentation"
  FOR EACH ROW EXECUTE FUNCTION representation_row_immutable();

-- A sample audit prospect has none of this (E3a's prospect_refused, as on every dispute table). The writers
-- refuse a prospect first; the triggers make it hold for any writer. General evidence has no customer.
CREATE TRIGGER prospect_refused BEFORE INSERT ON "CustomerLegalName" FOR EACH ROW EXECUTE FUNCTION prospect_refused('a verified legal name');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "CustomerAuthorization" FOR EACH ROW EXECUTE FUNCTION prospect_refused('dispute authorizations');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "CustomerAuthorizationRevocation" FOR EACH ROW EXECUTE FUNCTION prospect_refused('dispute authorizations');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "DisputeApprover" FOR EACH ROW EXECUTE FUNCTION prospect_refused('dispute approvers');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "DisputeApproverRemoval" FOR EACH ROW EXECUTE FUNCTION prospect_refused('dispute approvers');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "CarrierRepresentationEvidence" FOR EACH ROW EXECUTE FUNCTION prospect_refused('carrier representation');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "CarrierRepresentation" FOR EACH ROW EXECUTE FUNCTION prospect_refused('carrier representation');

-- Customer-specific evidence backs only its own customer's records, and a carrier that requires a
-- registration per customer is never satisfied by a general confirmation. Holds for every row, whoever writes.
CREATE FUNCTION carrier_representation_evidence_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_scope text;
  v_customer uuid;
BEGIN
  SELECT scope, customer_id INTO v_scope, v_customer FROM "CarrierRepresentationEvidence" WHERE id = NEW.evidence_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That evidence was not found.';
  END IF;
  IF v_scope = 'customer_specific' AND v_customer IS DISTINCT FROM NEW.customer_id THEN
    RAISE EXCEPTION 'That evidence is for another customer.';
  END IF;
  IF NEW.requirement = 'customer_registration' AND v_scope IS DISTINCT FROM 'customer_specific' THEN
    RAISE EXCEPTION 'This carrier needs a registration for this customer. A general confirmation is not enough.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER carrier_representation_evidence_guard BEFORE INSERT ON "CarrierRepresentation"
  FOR EACH ROW EXECUTE FUNCTION carrier_representation_evidence_guard();

-- ---------------------------------------------------------------------------
-- 3. Readers.
-- ---------------------------------------------------------------------------

-- The current legal name: the one row of the customer's chain that nothing supersedes.
CREATE FUNCTION customer_legal_name_id(p_customer uuid) RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT l.id FROM "CustomerLegalName" l
  WHERE l.customer_id = p_customer
    AND NOT EXISTS (SELECT 1 FROM "CustomerLegalName" n WHERE n.supersedes_id = l.id)
$$;

-- The latest authorization: the one row of the chain that nothing supersedes. Revoked or not.
CREATE FUNCTION customer_authorization_id(p_customer uuid) RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT a.id FROM "CustomerAuthorization" a
  WHERE a.customer_id = p_customer
    AND NOT EXISTS (SELECT 1 FROM "CustomerAuthorization" n WHERE n.supersedes_id = a.id)
$$;

-- The state of one authorization at a moment. Dates are New York days. Order: superseded, revoked,
-- legal_name_changed (signed under a name that is no longer the verified one), not_yet_valid, expired, current.
-- The caller passes the moment: D3a-3's gate passes clock_timestamp() read after its locks.
CREATE FUNCTION dispute_authorization_state(p_authorization uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_row "CustomerAuthorization"%ROWTYPE;
  v_day date;
  v_state text;
BEGIN
  IF p_at IS NULL THEN
    RAISE EXCEPTION 'The authorization state needs a moment.';
  END IF;
  SELECT * INTO v_row FROM "CustomerAuthorization" WHERE id = p_authorization;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('state', 'none', 'authorization_id', NULL);
  END IF;
  v_day := (p_at AT TIME ZONE 'America/New_York')::date;
  v_state := CASE
    WHEN EXISTS (SELECT 1 FROM "CustomerAuthorization" n WHERE n.supersedes_id = v_row.id) THEN 'superseded'
    WHEN EXISTS (SELECT 1 FROM "CustomerAuthorizationRevocation" r WHERE r.authorization_id = v_row.id AND r.revoked_at <= p_at) THEN 'revoked'
    WHEN customer_legal_name_id(v_row.customer_id) IS DISTINCT FROM v_row.legal_name_id THEN 'legal_name_changed'
    WHEN v_day < v_row.valid_from THEN 'not_yet_valid'
    WHEN v_day > v_row.valid_until THEN 'expired'
    ELSE 'current'
  END;
  RETURN jsonb_build_object(
    'state', v_state,
    'authorization_id', v_row.id,
    'legal_name_id', v_row.legal_name_id,
    'valid_from', v_row.valid_from,
    'valid_until', v_row.valid_until,
    'covers', to_jsonb(v_row.covers)
  );
END;
$$;

-- The customer's latest authorization at a moment: none, not_yet_valid, expired, revoked,
-- legal_name_changed or current.
CREATE FUNCTION customer_authorization_state(p_customer uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT dispute_authorization_state(customer_authorization_id(p_customer), p_at)
$$;

-- An approver is named while not removed and listed under the customer's latest authorization. A renewed
-- authorization needs its approvers added again: the new document names them.
CREATE FUNCTION dispute_approver_named(p_customer uuid, p_portal_user uuid) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM "DisputeApprover" a
    WHERE a.customer_id = p_customer AND a.portal_user_id = p_portal_user
      AND a.authorization_id = customer_authorization_id(p_customer)
      AND NOT EXISTS (SELECT 1 FROM "DisputeApproverRemoval" r WHERE r.approver_id = a.id)
  )
$$;

-- An approver may act only while named AND the latest authorization is current at p_at: not revoked, not
-- expired, not yet valid, or signed under an earlier legal name means nobody may approve. The caller passes the
-- moment, as for the state readers; a NULL moment raises.
CREATE FUNCTION dispute_approver_active(p_customer uuid, p_portal_user uuid, p_at timestamptz) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(
    dispute_approver_named(p_customer, p_portal_user)
      AND (customer_authorization_state(p_customer, p_at)->>'state') = 'current',
    false
  )
$$;

-- The current record for one customer, carrier and channel: accepted (with its requirement and evidence
-- scope), retired, or none.
CREATE FUNCTION carrier_representation_state(p_customer uuid, p_biller uuid, p_channel text) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE((
    SELECT jsonb_build_object(
      'state', CASE WHEN r.retired THEN 'retired' ELSE 'accepted' END,
      'representation_id', r.id,
      'requirement', r.requirement,
      'evidence_id', r.evidence_id,
      'evidence_scope', e.scope,
      'accepted_on', r.accepted_on
    )
    FROM "CarrierRepresentation" r
    JOIN "CarrierRepresentationEvidence" e ON e.id = r.evidence_id
    WHERE r.customer_id = p_customer AND r.biller_id = p_biller AND r.channel = p_channel
      AND NOT EXISTS (SELECT 1 FROM "CarrierRepresentation" n WHERE n.supersedes_id = r.id)
  ), jsonb_build_object('state', 'none'))
$$;

-- The legal name a draft basis names (basis.representation.legal_name_id), for the draft writer. Null if the
-- id is not this customer's.
CREATE FUNCTION customer_legal_name_text(p_customer uuid, p_legal_name uuid) RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT l.legal_name FROM "CustomerLegalName" l WHERE l.id = p_legal_name AND l.customer_id = p_customer
$$;

-- Everything the staff Authorization page shows for one customer, read at p_at. dd_app reads none of these
-- tables directly (docs/d3-dispute-sending.md, 3.2). Evidence listed is this customer's own plus every general
-- confirmation, which any customer's record may use. Newest first.
CREATE FUNCTION staff_dispute_representation(p_customer uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'legal_name_id', customer_legal_name_id(p_customer),
    'authorization', customer_authorization_state(p_customer, p_at),
    'legal_names', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', l.id, 'legal_name', l.legal_name, 'aliases', to_jsonb(l.aliases), 'source', l.source,
        'verified_by_name', l.verified_by_name, 'verified_at', l.verified_at, 'supersedes_id', l.supersedes_id
      ) ORDER BY l.verified_at DESC, l.id)
      FROM "CustomerLegalName" l WHERE l.customer_id = p_customer
    ), '[]'::jsonb),
    'authorizations', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', a.id, 'legal_name_id', a.legal_name_id, 'document_key', a.document_key,
        'document_version_id', a.document_version_id, 'document_sha256', a.document_sha256,
        'document_bytes', a.document_bytes, 'signed_on', a.signed_on, 'valid_from', a.valid_from,
        'valid_until', a.valid_until, 'covers', to_jsonb(a.covers), 'signer_name', a.signer_name,
        'signer_title', a.signer_title, 'recorded_by_name', a.recorded_by_name, 'recorded_at', a.recorded_at,
        'state', dispute_authorization_state(a.id, p_at)->>'state',
        'revoked_at', r.revoked_at, 'revoked_reason', r.reason, 'revoked_by_name', r.revoked_by_name
      ) ORDER BY a.recorded_at DESC, a.id)
      FROM "CustomerAuthorization" a
      LEFT JOIN "CustomerAuthorizationRevocation" r ON r.authorization_id = a.id
      WHERE a.customer_id = p_customer
    ), '[]'::jsonb),
    'approvers', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', d.id, 'portal_user_id', d.portal_user_id, 'authorization_id', d.authorization_id,
        'added_by_name', d.added_by_name, 'added_at', d.added_at,
        'removed_at', x.removed_at, 'removed_reason', x.reason, 'removed_by_name', x.removed_by_name,
        -- named: not removed and listed under the latest authorization. active: named and that authorization is
        -- current at p_at (dispute_approver_active). inactive_reason says why a row is not active: removed,
        -- superseded (listed under an earlier authorization), or the latest authorization's state.
        'named', x.id IS NULL AND d.authorization_id IS NOT DISTINCT FROM customer_authorization_id(p_customer),
        'active', x.id IS NULL AND d.authorization_id IS NOT DISTINCT FROM customer_authorization_id(p_customer)
          AND (customer_authorization_state(p_customer, p_at)->>'state') IS NOT DISTINCT FROM 'current',
        'inactive_reason', CASE
          WHEN x.id IS NOT NULL THEN 'removed'
          WHEN d.authorization_id IS DISTINCT FROM customer_authorization_id(p_customer) THEN 'superseded'
          WHEN (customer_authorization_state(p_customer, p_at)->>'state') IS DISTINCT FROM 'current'
            THEN customer_authorization_state(p_customer, p_at)->>'state'
        END
      ) ORDER BY d.added_at DESC, d.id)
      FROM "DisputeApprover" d
      LEFT JOIN "DisputeApproverRemoval" x ON x.approver_id = d.id
      WHERE d.customer_id = p_customer
    ), '[]'::jsonb),
    'evidence', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', e.id, 'scope', e.scope, 'carrier_label', e.carrier_label, 'file_key', e.file_key,
        'file_version_id', e.file_version_id, 'file_sha256', e.file_sha256, 'content_type', e.content_type,
        'received_on', e.received_on, 'recorded_by_name', e.recorded_by_name, 'recorded_at', e.recorded_at
      ) ORDER BY e.recorded_at DESC, e.id)
      FROM "CarrierRepresentationEvidence" e
      WHERE e.scope = 'general' OR e.customer_id = p_customer
    ), '[]'::jsonb),
    'representations', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', r.id, 'biller_id', r.biller_id, 'channel', r.channel, 'requirement', r.requirement,
        'evidence_id', r.evidence_id, 'accepted_on', r.accepted_on, 'retired', r.retired,
        'retire_reason', r.retire_reason, 'recorded_by_name', r.recorded_by_name, 'recorded_at', r.recorded_at,
        'evidence_confirmed_by_name', r.evidence_confirmed_by_name, 'evidence_confirmed_at', r.evidence_confirmed_at,
        'current', NOT EXISTS (SELECT 1 FROM "CarrierRepresentation" n WHERE n.supersedes_id = r.id)
      ) ORDER BY r.recorded_at DESC, r.id)
      FROM "CarrierRepresentation" r WHERE r.customer_id = p_customer
    ), '[]'::jsonb)
  )
$$;

-- ---------------------------------------------------------------------------
-- 4. Writers. Lock order is the customer row first, as everywhere else. Each writes an AuditEvent.
-- ---------------------------------------------------------------------------

CREATE FUNCTION representation_customer_lock(p_customer uuid) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_kind text;
BEGIN
  SELECT kind INTO v_kind FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  IF v_kind IS DISTINCT FROM 'customer' THEN
    RAISE EXCEPTION 'A sample audit prospect has no legal name, authorization or carrier representation.';
  END IF;
END;
$$;

CREATE FUNCTION representation_text(p_value text, p_min integer, p_max integer, p_message text) RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v text := btrim(COALESCE(p_value, ''));
BEGIN
  IF char_length(v) < p_min OR char_length(v) > p_max OR v ~ '[\x00-\x1f\x7f]' THEN
    RAISE EXCEPTION '%', p_message;
  END IF;
  RETURN v;
END;
$$;

-- p_replaces is the current legal name the staff member saw (null for the first). A stale tab is refused.
CREATE FUNCTION record_customer_legal_name(
  p_customer uuid,
  p_replaces uuid,
  p_legal_name text,
  p_aliases text[],
  p_source text,
  p_sub text,
  p_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_name text;
  v_source text;
  v_aliases text[];
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  PERFORM representation_customer_lock(p_customer);
  v_name := representation_text(p_legal_name, 2, 200, 'Enter the legal name, 2 to 200 characters.');
  v_source := representation_text(p_source, 3, 500, 'Say where the legal name was checked, 3 to 500 characters.');
  SELECT COALESCE(array_agg(DISTINCT a COLLATE "C" ORDER BY a COLLATE "C"), '{}') INTO v_aliases
  FROM (
    SELECT representation_text(x, 2, 200, 'Each other name must be 2 to 200 characters.') AS a
    FROM unnest(COALESCE(p_aliases, '{}')) AS x
    WHERE btrim(COALESCE(x, '')) <> ''
  ) s
  WHERE lower(a) <> lower(v_name);
  IF cardinality(v_aliases) > 10 THEN
    RAISE EXCEPTION 'List at most 10 other names.';
  END IF;
  IF customer_legal_name_id(p_customer) IS DISTINCT FROM p_replaces THEN
    RAISE EXCEPTION 'This changed since you opened it. Reload.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'legal_name_recorded', jsonb_build_object(
    'legal_name', v_name, 'aliases', to_jsonb(v_aliases), 'source', v_source, 'replaces', p_replaces,
    'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "CustomerLegalName" (
    customer_id, legal_name, aliases, source, verified_by_sub, verified_by_name, supersedes_id, audit_event_id
  ) VALUES (p_customer, v_name, v_aliases, v_source, btrim(p_sub), btrim(p_name), p_replaces, v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- The authorization is signed under the current verified legal name. The file was copied to
-- authorizations/<customer>/<sha256>.pdf by the app, which read back its version id and size; this function
-- checks the key shape, the version and the hash format, and the cover list against the customer's carriers.
CREATE FUNCTION record_customer_authorization(
  p_customer uuid,
  p_replaces uuid,
  p_legal_name uuid,
  p_document_key text,
  p_document_version_id text,
  p_document_sha256 text,
  p_document_bytes integer,
  p_signed_on date,
  p_valid_from date,
  p_valid_until date,
  p_covers text[],
  p_signer_name text,
  p_signer_title text,
  p_sub text,
  p_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_covers text[];
  v_unknown text;
  v_signer text;
  v_title text;
  v_today date := (clock_timestamp() AT TIME ZONE 'America/New_York')::date;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  PERFORM representation_customer_lock(p_customer);
  IF customer_authorization_id(p_customer) IS DISTINCT FROM p_replaces THEN
    RAISE EXCEPTION 'This changed since you opened it. Reload.';
  END IF;
  IF p_legal_name IS NULL OR customer_legal_name_id(p_customer) IS DISTINCT FROM p_legal_name THEN
    RAISE EXCEPTION 'Record the verified legal name first. The authorization must be signed under the current legal name.';
  END IF;
  IF p_signed_on IS NULL OR p_valid_from IS NULL OR p_valid_until IS NULL THEN
    RAISE EXCEPTION 'Enter the signing date and the dates the authorization is valid.';
  END IF;
  IF p_signed_on > v_today THEN
    RAISE EXCEPTION 'The signing date cannot be in the future.';
  END IF;
  IF p_valid_until < p_valid_from OR p_valid_until < p_signed_on THEN
    RAISE EXCEPTION 'The authorization must end on or after it starts and after it was signed.';
  END IF;
  IF p_valid_until > p_valid_from + 3653 THEN
    RAISE EXCEPTION 'An authorization can run for at most 10 years.';
  END IF;
  SELECT COALESCE(array_agg(DISTINCT btrim(x) COLLATE "C" ORDER BY btrim(x) COLLATE "C"), '{}') INTO v_covers
  FROM unnest(COALESCE(p_covers, '{}')) AS x WHERE btrim(COALESCE(x, '')) <> '';
  IF cardinality(v_covers) = 0 THEN
    RAISE EXCEPTION 'Choose at least one carrier the authorization covers.';
  END IF;
  SELECT c INTO v_unknown FROM unnest(v_covers) AS c
  WHERE NOT EXISTS (
    SELECT 1 FROM "Biller" b WHERE b.customer_id = p_customer AND b.party_id = c AND b.kind IN ('ocean_carrier', 'nvocc')
  )
  LIMIT 1;
  IF v_unknown IS NOT NULL THEN
    RAISE EXCEPTION 'The authorization can cover only this customer''s ocean carriers and NVOCCs. % is not one.', v_unknown;
  END IF;
  v_signer := representation_text(p_signer_name, 2, 200, 'Enter the name of the person who signed, 2 to 200 characters.');
  v_title := representation_text(p_signer_title, 2, 200, 'Enter the signer''s title, 2 to 200 characters.');
  IF p_document_sha256 IS NULL OR p_document_sha256 !~ '^[0-9a-f]{64}$'
     OR p_document_key IS DISTINCT FROM ('authorizations/' || p_customer::text || '/' || p_document_sha256 || '.pdf')
     OR p_document_version_id IS NULL OR char_length(p_document_version_id) NOT BETWEEN 1 AND 1024
     OR p_document_bytes IS NULL OR p_document_bytes < 1 THEN
    RAISE EXCEPTION 'The stored authorization file is not valid. Upload it again.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'authorization_recorded', jsonb_build_object(
    'replaces', p_replaces, 'legal_name_id', p_legal_name, 'document_key', p_document_key,
    'document_version_id', p_document_version_id, 'document_sha256', p_document_sha256,
    'signed_on', p_signed_on, 'valid_from', p_valid_from, 'valid_until', p_valid_until,
    'covers', to_jsonb(v_covers), 'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "CustomerAuthorization" (
    customer_id, legal_name_id, document_key, document_version_id, document_sha256, document_bytes, signed_on,
    valid_from, valid_until, covers, signer_name, signer_title, recorded_by_sub, recorded_by_name, supersedes_id,
    audit_event_id
  ) VALUES (
    p_customer, p_legal_name, p_document_key, p_document_version_id, p_document_sha256, p_document_bytes, p_signed_on,
    p_valid_from, p_valid_until, v_covers, v_signer, v_title, btrim(p_sub), btrim(p_name), p_replaces, v_event
  ) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Revoke the latest authorization, from now. The row stays; nothing may be sent under it.
CREATE FUNCTION revoke_customer_authorization(
  p_customer uuid,
  p_authorization uuid,
  p_reason text,
  p_sub text,
  p_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_reason text;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  PERFORM representation_customer_lock(p_customer);
  v_reason := representation_text(p_reason, 3, 500, 'Enter why the authorization is revoked, 3 to 500 characters.');
  IF p_authorization IS NULL OR customer_authorization_id(p_customer) IS DISTINCT FROM p_authorization THEN
    RAISE EXCEPTION 'This changed since you opened it. Reload.';
  END IF;
  IF EXISTS (SELECT 1 FROM "CustomerAuthorizationRevocation" WHERE authorization_id = p_authorization) THEN
    RAISE EXCEPTION 'This authorization is already revoked.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'authorization_revoked', jsonb_build_object(
    'authorization_id', p_authorization, 'reason', v_reason, 'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "CustomerAuthorizationRevocation" (customer_id, authorization_id, reason, revoked_by_sub, revoked_by_name, audit_event_id)
  VALUES (p_customer, p_authorization, v_reason, btrim(p_sub), btrim(p_name), v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Add a portal user named in the customer's latest authorization as an approver.
CREATE FUNCTION add_dispute_approver(
  p_customer uuid,
  p_portal_user uuid,
  p_authorization uuid,
  p_sub text,
  p_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_state text;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  PERFORM representation_customer_lock(p_customer);
  IF p_authorization IS NULL OR customer_authorization_id(p_customer) IS DISTINCT FROM p_authorization THEN
    RAISE EXCEPTION 'This changed since you opened it. Reload.';
  END IF;
  v_state := dispute_authorization_state(p_authorization, clock_timestamp())->>'state';
  IF v_state IN ('revoked', 'legal_name_changed', 'expired') THEN
    RAISE EXCEPTION 'Approvers can be added only under an authorization that is in force.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "PortalUser" WHERE id = p_portal_user AND customer_id = p_customer) THEN
    RAISE EXCEPTION 'That portal user was not found for this customer.';
  END IF;
  IF dispute_approver_named(p_customer, p_portal_user) THEN
    RAISE EXCEPTION 'That person is already an approver.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_approver_added', jsonb_build_object(
    'portal_user_id', p_portal_user, 'authorization_id', p_authorization, 'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeApprover" (customer_id, portal_user_id, authorization_id, added_by_sub, added_by_name, audit_event_id)
  VALUES (p_customer, p_portal_user, p_authorization, btrim(p_sub), btrim(p_name), v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE FUNCTION remove_dispute_approver(
  p_customer uuid,
  p_approver uuid,
  p_reason text,
  p_sub text,
  p_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_reason text;
  v_portal_user uuid;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  PERFORM representation_customer_lock(p_customer);
  v_reason := representation_text(p_reason, 3, 500, 'Enter why the approver is removed, 3 to 500 characters.');
  SELECT portal_user_id INTO v_portal_user FROM "DisputeApprover" a
  WHERE a.id = p_approver AND a.customer_id = p_customer
    AND NOT EXISTS (SELECT 1 FROM "DisputeApproverRemoval" r WHERE r.approver_id = a.id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This changed since you opened it. Reload.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_approver_removed', jsonb_build_object(
    'approver_id', p_approver, 'portal_user_id', v_portal_user, 'reason', v_reason, 'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeApproverRemoval" (customer_id, approver_id, reason, removed_by_sub, removed_by_name, audit_event_id)
  VALUES (p_customer, p_approver, v_reason, btrim(p_sub), btrim(p_name), v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Store a carrier's acceptance. p_customer is the customer whose page it was uploaded from: the audit row goes
-- there, and customer_specific evidence belongs to that customer. General evidence belongs to no customer.
CREATE FUNCTION record_carrier_representation_evidence(
  p_customer uuid,
  p_scope text,
  p_carrier_label text,
  p_file_key text,
  p_file_version_id text,
  p_file_sha256 text,
  p_file_bytes integer,
  p_content_type text,
  p_received_on date,
  p_sub text,
  p_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_label text;
  v_ext text;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  PERFORM representation_customer_lock(p_customer);
  IF (p_scope IN ('general', 'customer_specific')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Choose whether the confirmation is general or for this customer only.';
  END IF;
  v_label := representation_text(p_carrier_label, 2, 200, 'Name the carrier, 2 to 200 characters.');
  IF p_received_on IS NULL OR p_received_on > (clock_timestamp() AT TIME ZONE 'America/New_York')::date THEN
    RAISE EXCEPTION 'Enter the date the carrier''s confirmation was received. It cannot be in the future.';
  END IF;
  v_ext := CASE p_content_type WHEN 'application/pdf' THEN '.pdf' WHEN 'image/png' THEN '.png' WHEN 'image/jpeg' THEN '.jpg' END;
  IF v_ext IS NULL OR p_file_sha256 IS NULL OR p_file_sha256 !~ '^[0-9a-f]{64}$'
     OR p_file_key IS DISTINCT FROM ('disputes/representation/' || p_file_sha256 || v_ext)
     OR p_file_version_id IS NULL OR char_length(p_file_version_id) NOT BETWEEN 1 AND 1024
     OR p_file_bytes IS NULL OR p_file_bytes < 1 THEN
    RAISE EXCEPTION 'The stored file is not valid. Upload it again.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'carrier_representation_evidence_recorded', jsonb_build_object(
    'scope', p_scope, 'carrier_label', v_label, 'file_key', p_file_key, 'file_version_id', p_file_version_id,
    'file_sha256', p_file_sha256, 'received_on', p_received_on, 'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "CarrierRepresentationEvidence" (
    scope, customer_id, carrier_label, file_key, file_version_id, file_sha256, file_bytes, content_type, received_on,
    recorded_by_sub, recorded_by_name, audit_customer_id, audit_event_id
  ) VALUES (
    p_scope, CASE WHEN p_scope = 'customer_specific' THEN p_customer END, v_label, p_file_key, p_file_version_id,
    p_file_sha256, p_file_bytes, p_content_type, p_received_on, btrim(p_sub), btrim(p_name), p_customer, v_event
  ) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Record (or replace) the customer's representation with one carrier on one channel. p_replaces is the
-- current record staff saw, or null for the first.
CREATE FUNCTION record_carrier_representation(
  p_customer uuid,
  p_biller uuid,
  p_channel text,
  p_replaces uuid,
  p_requirement text,
  p_evidence uuid,
  p_accepted_on date,
  p_evidence_confirmed boolean,
  p_sub text,
  p_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_kind text;
  v_party text;
  v_label text;
  v_current uuid;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  PERFORM representation_customer_lock(p_customer);
  SELECT kind, party_id INTO v_kind, v_party FROM "Biller" WHERE id = p_biller AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That carrier was not found for this customer.';
  END IF;
  IF (v_kind IN ('ocean_carrier', 'nvocc')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Representation is recorded for ocean carriers and NVOCCs only.';
  END IF;
  IF (p_channel IN ('email', 'carrier_portal')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Choose email or the carrier''s portal.';
  END IF;
  IF (p_requirement IN ('general_confirmation', 'customer_registration')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Choose what the carrier requires.';
  END IF;
  IF p_accepted_on IS NULL OR p_accepted_on > (clock_timestamp() AT TIME ZONE 'America/New_York')::date THEN
    RAISE EXCEPTION 'Enter the date the carrier accepted. It cannot be in the future.';
  END IF;
  v_current := (carrier_representation_state(p_customer, p_biller, p_channel)->>'representation_id')::uuid;
  IF v_current IS DISTINCT FROM p_replaces THEN
    RAISE EXCEPTION 'This changed since you opened it. Reload.';
  END IF;
  IF p_evidence_confirmed IS NOT TRUE THEN
    RAISE EXCEPTION 'Confirm that this confirmation is from this carrier for this channel.';
  END IF;
  SELECT carrier_label INTO v_label FROM "CarrierRepresentationEvidence" WHERE id = p_evidence;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'carrier_representation_recorded', jsonb_build_object(
    'biller_id', p_biller, 'channel', p_channel, 'replaces', p_replaces, 'requirement', p_requirement,
    'evidence_id', p_evidence, 'accepted_on', p_accepted_on, 'staff_sub', btrim(p_sub),
    'evidence_confirmed', jsonb_build_object('party_id', v_party, 'evidence_carrier_label', v_label, 'channel', p_channel)
  ))
  RETURNING id INTO v_event;
  -- carrier_representation_evidence_guard refuses another customer's evidence and a general confirmation
  -- where the carrier requires a registration.
  INSERT INTO "CarrierRepresentation" (
    customer_id, biller_id, channel, requirement, evidence_id, accepted_on, recorded_by_sub, recorded_by_name,
    evidence_confirmed_by_sub, evidence_confirmed_by_name, evidence_confirmed_at, supersedes_id, audit_event_id
  ) VALUES (
    p_customer, p_biller, p_channel, p_requirement, p_evidence, p_accepted_on, btrim(p_sub), btrim(p_name),
    btrim(p_sub), btrim(p_name), clock_timestamp(), p_replaces, v_event
  ) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Retire the current record. Sends to that carrier on that channel are held until a new one is recorded.
CREATE FUNCTION retire_carrier_representation(
  p_customer uuid,
  p_representation uuid,
  p_reason text,
  p_sub text,
  p_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_row "CarrierRepresentation"%ROWTYPE;
  v_reason text;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  PERFORM representation_customer_lock(p_customer);
  v_reason := representation_text(p_reason, 3, 500, 'Enter why the record is retired, 3 to 500 characters.');
  SELECT * INTO v_row FROM "CarrierRepresentation" r
  WHERE r.id = p_representation AND r.customer_id = p_customer AND r.retired = false
    AND NOT EXISTS (SELECT 1 FROM "CarrierRepresentation" n WHERE n.supersedes_id = r.id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This changed since you opened it. Reload.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'carrier_representation_retired', jsonb_build_object(
    'representation_id', p_representation, 'biller_id', v_row.biller_id, 'channel', v_row.channel,
    'reason', v_reason, 'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "CarrierRepresentation" (
    customer_id, biller_id, channel, requirement, evidence_id, accepted_on, recorded_by_sub, recorded_by_name,
    evidence_confirmed_by_sub, evidence_confirmed_by_name, evidence_confirmed_at, supersedes_id, retired,
    retire_reason, audit_event_id
  ) VALUES (
    p_customer, v_row.biller_id, v_row.channel, v_row.requirement, v_row.evidence_id, v_row.accepted_on,
    btrim(p_sub), btrim(p_name), v_row.evidence_confirmed_by_sub, v_row.evidence_confirmed_by_name,
    v_row.evidence_confirmed_at, v_row.id, true, v_reason, v_event
  ) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. The draft basis gains `representation`: the current legal name and the latest authorization. A new
-- legal name or authorization changes every draft's basis, so drafts are written again with the name the
-- email must use. Everything else is D1a's function as it was.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION dispute_draft_basis(p_customer uuid, p_invoice uuid) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_invoice "Invoice"%ROWTYPE;
  v_run "ProcessingRun"%ROWTYPE;
  v_eligibility text;
  v_convention text;
  v_item jsonb;
  v_approval jsonb;
  v_party text;
  v_kind text;
  v_findings jsonb;
  v_excluded jsonb;
  v_contracts jsonb;
  v_basis jsonb;
BEGIN
  SELECT * INTO v_invoice FROM "Invoice" WHERE id = p_invoice AND customer_id = p_customer;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'invoice_not_found');
  END IF;
  IF invoice_replaced(p_invoice) IS NOT FALSE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'invoice_replaced');
  END IF;
  IF invoice_set_aside_id(p_invoice) IS NOT NULL THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'invoice_set_aside');
  END IF;
  IF invoice_is_approved(p_customer, p_invoice) IS NOT TRUE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'invoice_not_approved');
  END IF;

  -- The latest finished rules run only, ordered as rules_run_is_fresh orders it. Never an older run.
  SELECT * INTO v_run FROM "ProcessingRun"
  WHERE customer_id = p_customer AND kind = 'rules' AND finished_at IS NOT NULL
  ORDER BY finished_at DESC, id DESC
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'no_checks');
  END IF;
  IF jsonb_typeof(v_run.page_records) IS DISTINCT FROM 'object'
     OR COALESCE(v_run.page_records->>'failed', 'false') <> 'false' THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'checks_failed');
  END IF;
  IF (v_run.page_records->>'money_policy' = 'money-v1') IS NOT TRUE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'checks_not_money_v1');
  END IF;
  IF rules_run_is_fresh(p_customer, v_run.id) IS NOT TRUE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'checks_stale');
  END IF;
  IF portal_run_published(p_customer, v_run.id) IS NOT TRUE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'checks_not_published');
  END IF;
  IF portal_run_lists(v_run.page_records, p_invoice) IS NOT TRUE
     OR (v_run.page_records->'invoice_revisions'->>p_invoice::text) IS DISTINCT FROM v_invoice.review_revision::text THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'invoice_not_in_checks');
  END IF;

  v_convention := portal_chosen_convention(v_run.page_records);
  v_item := portal_run_item(v_run.page_records, v_convention, p_invoice);
  IF v_item IS NULL THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'invoice_not_in_checks');
  END IF;
  IF (v_item->>'do_not_pursue' IS DISTINCT FROM 'true') IS NOT TRUE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'do_not_pursue');
  END IF;
  IF COALESCE(v_item->>'superseded_by', '') <> '' THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'superseded_by_reissue');
  END IF;

  -- Carrier invoices only: the kind stored for the approved carrier in the settings the run used.
  v_approval := current_approval(p_customer, p_invoice);
  v_party := v_approval->>'party_id';
  SELECT cv.config->'billing_party_kinds'->>v_party INTO v_kind
  FROM "CustomerConfigVersion" cv
  WHERE cv.customer_id = p_customer AND cv.version::text = v_run.page_records->>'settings_version';
  IF v_party IS NULL OR (v_kind IN ('ocean_carrier', 'nvocc')) IS NOT TRUE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'not_a_carrier_invoice');
  END IF;

  WITH candidates AS (
    SELECT f.id AS finding_id, f.finding_status_id, f.rule, f.disputable_amount, f.currency, f.contract_version_id,
           f.party_kind, s.status, s.sent_authorization_id,
           portal_finding_counts(p_customer, f.id) AS counts,
           EXISTS (SELECT 1 FROM "FindingSubmission" fs WHERE fs.finding_status_id = s.id AND fs.customer_id = p_customer) AS ever_sent,
           CASE WHEN s.status = 'approved' THEN authorization_state(p_customer, s.id, v_convention) END AS auth_state
    FROM "Finding" f
    JOIN "FindingStatus" s ON s.id = f.finding_status_id AND s.customer_id = f.customer_id AND s.invoice_id = f.invoice_id
    WHERE f.customer_id = p_customer AND f.invoice_id = p_invoice AND f.processing_run_id = v_run.id
      AND f.convention = v_convention
  ),
  judged AS (
    SELECT c.*,
           CASE
             WHEN c.counts IS NOT TRUE THEN 'not_counted'
             WHEN c.party_kind IS NOT NULL AND c.party_kind NOT IN ('ocean_carrier', 'nvocc') THEN 'not_a_carrier_finding'
             WHEN c.rule NOT IN ('R1', 'R2', 'R3', 'R4', 'R5', 'manual') THEN 'unknown_rule'
             WHEN c.ever_sent OR c.sent_authorization_id IS NOT NULL THEN 'already_sent'
             WHEN c.status = 'validated' THEN NULL
             WHEN c.status = 'approved' AND c.auth_state = 'current' THEN NULL
             WHEN c.status = 'approved' THEN 'authorization_' || COALESCE(c.auth_state, 'unknown')
             ELSE 'status_' || c.status
           END AS excluded_reason
    FROM candidates c
  )
  SELECT
    COALESCE(jsonb_agg(jsonb_build_object(
      'finding_status_id', j.finding_status_id,
      'finding_id', j.finding_id,
      'status', j.status,
      'authorization_id', CASE WHEN j.status = 'approved' THEN current_authorization_id(j.finding_status_id) END,
      'claim', finding_claim(j.finding_id)
    ) ORDER BY j.finding_status_id) FILTER (WHERE j.excluded_reason IS NULL), '[]'::jsonb),
    COALESCE(jsonb_agg(jsonb_build_object(
      'finding_status_id', j.finding_status_id, 'finding_id', j.finding_id, 'reason', j.excluded_reason
    ) ORDER BY j.finding_status_id) FILTER (WHERE j.excluded_reason IS NOT NULL), '[]'::jsonb),
    COALESCE(jsonb_agg(DISTINCT j.contract_version_id) FILTER (WHERE j.excluded_reason IS NULL AND j.contract_version_id IS NOT NULL), '[]'::jsonb)
  INTO v_findings, v_excluded, v_contracts
  FROM judged j;

  IF jsonb_array_length(v_findings) = 0 THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'no_eligible_findings', 'excluded', v_excluded);
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id', cv.id, 'effective_to', cv.effective_to, 'superseded_by', cv.superseded_by
         ) ORDER BY cv.id), '[]'::jsonb)
  INTO v_contracts
  FROM "ContractVersion" cv
  WHERE cv.customer_id = p_customer AND cv.id IN (SELECT (x #>> '{}')::uuid FROM jsonb_array_elements(v_contracts) x);

  SELECT eligibility_revision::text INTO v_eligibility FROM "Customer" WHERE id = p_customer;

  v_basis := jsonb_build_object(
    'policy', 'dispute-basis-v1',
    'customer_id', p_customer,
    'eligibility_revision', v_eligibility,
    'invoice', jsonb_build_object(
      'id', v_invoice.id,
      'document_id', v_invoice.document_id,
      'review_revision', v_invoice.review_revision::text,
      'approved_event_id', v_invoice.approved_event_id,
      'party_id', v_party,
      'party_kind', v_kind,
      'currency', v_invoice.currency
    ),
    'run', jsonb_build_object(
      'id', v_run.id,
      'convention', v_convention,
      'money_policy', v_run.page_records->>'money_policy',
      'settings_version', v_run.page_records->>'settings_version',
      'disputable', v_item->>'disputable'
    ),
    'findings', v_findings,
    'contract_versions', v_contracts,
    'contact', dispute_contact_resolution(p_customer, p_invoice, v_party),
    'deadline', dispute_deadline(p_customer, p_invoice),
    'representation', jsonb_build_object(
      'legal_name_id', customer_legal_name_id(p_customer),
      'authorization_id', customer_authorization_id(p_customer)
    )
  );
  RETURN jsonb_build_object(
    'eligible', true,
    'reason', NULL,
    'basis', v_basis,
    'sha256', encode(sha256(convert_to(v_basis::text, 'UTF8')), 'hex'),
    'excluded', v_excluded
  );
END;
$$;

-- Why a new version was made: D1a's reasons plus representation_changed. Everything else as it was.
CREATE OR REPLACE FUNCTION dispute_change_reasons(p_old jsonb, p_new jsonb, p_old_template text, p_new_template text) RETURNS text[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_reasons text[] := ARRAY[]::text[];
  v_old_ids text[];
  v_new_ids text[];
BEGIN
  IF p_old IS NULL THEN
    RETURN ARRAY['first_version'];
  END IF;
  SELECT COALESCE(array_agg(x->>'finding_status_id' ORDER BY 1), ARRAY[]::text[]) INTO v_old_ids FROM jsonb_array_elements(p_old->'findings') x;
  SELECT COALESCE(array_agg(x->>'finding_status_id' ORDER BY 1), ARRAY[]::text[]) INTO v_new_ids FROM jsonb_array_elements(p_new->'findings') x;
  IF EXISTS (SELECT unnest(v_new_ids) EXCEPT SELECT unnest(v_old_ids)) THEN
    v_reasons := array_append(v_reasons, 'findings_added');
  END IF;
  IF EXISTS (SELECT unnest(v_old_ids) EXCEPT SELECT unnest(v_new_ids)) THEN
    v_reasons := array_append(v_reasons, 'findings_removed');
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_old->'findings') o
    JOIN jsonb_array_elements(p_new->'findings') n ON n->>'finding_status_id' = o->>'finding_status_id'
    WHERE ((n->'claim') - 'party_id') IS DISTINCT FROM ((o->'claim') - 'party_id')
       OR n->>'status' IS DISTINCT FROM o->>'status'
       OR n->>'authorization_id' IS DISTINCT FROM o->>'authorization_id'
  ) THEN
    v_reasons := array_append(v_reasons, 'finding_changed');
  END IF;
  IF p_old->'invoice' IS DISTINCT FROM p_new->'invoice' THEN
    v_reasons := array_append(v_reasons, 'invoice_revised');
  END IF;
  IF p_old->'run'->>'id' IS DISTINCT FROM p_new->'run'->>'id' THEN
    v_reasons := array_append(v_reasons, 'new_checks_published');
  END IF;
  IF p_old->'contract_versions' IS DISTINCT FROM p_new->'contract_versions' THEN
    v_reasons := array_append(v_reasons, 'contract_changed');
  END IF;
  IF p_old->'contact' IS DISTINCT FROM p_new->'contact' THEN
    v_reasons := array_append(v_reasons, 'contact_changed');
  END IF;
  IF p_old->'deadline' IS DISTINCT FROM p_new->'deadline' THEN
    v_reasons := array_append(v_reasons, 'deadline_changed');
  END IF;
  IF p_old->'representation' IS DISTINCT FROM p_new->'representation' THEN
    v_reasons := array_append(v_reasons, 'representation_changed');
  END IF;
  IF p_old_template IS DISTINCT FROM p_new_template THEN
    v_reasons := array_append(v_reasons, 'template_changed');
  END IF;
  IF cardinality(v_reasons) = 0 THEN
    v_reasons := ARRAY['inputs_changed'];
  END IF;
  RETURN v_reasons;
END;
$$;

CREATE OR REPLACE FUNCTION dispute_change_summary(p_reasons text[]) RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT string_agg(CASE r
    WHEN 'first_version' THEN 'First draft for this invoice.'
    WHEN 'findings_added' THEN 'Findings were added.'
    WHEN 'findings_removed' THEN 'Findings were removed.'
    WHEN 'finding_changed' THEN 'A finding changed.'
    WHEN 'invoice_revised' THEN 'The invoice review changed.'
    WHEN 'new_checks_published' THEN 'New checks were published.'
    WHEN 'contract_changed' THEN 'Contract terms changed.'
    WHEN 'contact_changed' THEN 'Dispute contact changed.'
    WHEN 'deadline_changed' THEN 'Dispute deadline changed.'
    WHEN 'representation_changed' THEN 'The customer''s legal name or authorization changed.'
    WHEN 'template_changed' THEN 'The email template changed.'
    ELSE 'Inputs changed.'
  END, ' ' ORDER BY ord)
  FROM unnest(p_reasons) WITH ORDINALITY AS t(r, ord);
$$;

-- ---------------------------------------------------------------------------
-- 6. Grants. dd_app neither reads nor writes the tables: reads go through the functions above (the staff page
-- through staff_dispute_representation), writes only through the definer writers. Portal roles get nothing.
-- ---------------------------------------------------------------------------
REVOKE ALL ON TABLE "CustomerLegalName", "CustomerAuthorization", "CustomerAuthorizationRevocation", "DisputeApprover",
  "DisputeApproverRemoval", "CarrierRepresentationEvidence", "CarrierRepresentation" FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE "CustomerLegalName", "CustomerAuthorization",
  "CustomerAuthorizationRevocation", "DisputeApprover", "DisputeApproverRemoval", "CarrierRepresentationEvidence",
  "CarrierRepresentation" FROM dd_app;
REVOKE SELECT ON TABLE "CustomerLegalName", "CustomerAuthorization", "CustomerAuthorizationRevocation", "DisputeApprover",
  "DisputeApproverRemoval", "CarrierRepresentationEvidence", "CarrierRepresentation" FROM dd_app;

REVOKE ALL ON FUNCTION representation_row_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION carrier_representation_evidence_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION customer_legal_name_id(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION customer_authorization_id(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_authorization_state(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION customer_authorization_state(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_approver_named(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_approver_active(uuid, uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION carrier_representation_state(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_dispute_representation(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION customer_legal_name_text(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION representation_customer_lock(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION representation_text(text, integer, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_customer_legal_name(uuid, uuid, text, text[], text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_customer_authorization(uuid, uuid, uuid, text, text, text, integer, date, date, date, text[], text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION revoke_customer_authorization(uuid, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION add_dispute_approver(uuid, uuid, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION remove_dispute_approver(uuid, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_carrier_representation_evidence(uuid, text, text, text, text, text, integer, text, date, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_carrier_representation(uuid, uuid, text, uuid, text, uuid, date, boolean, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION retire_carrier_representation(uuid, uuid, text, text, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION customer_legal_name_id(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION customer_authorization_id(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION dispute_authorization_state(uuid, timestamptz) TO dd_app;
GRANT EXECUTE ON FUNCTION customer_authorization_state(uuid, timestamptz) TO dd_app;
GRANT EXECUTE ON FUNCTION dispute_approver_named(uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION dispute_approver_active(uuid, uuid, timestamptz) TO dd_app;
GRANT EXECUTE ON FUNCTION carrier_representation_state(uuid, uuid, text) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_dispute_representation(uuid, timestamptz) TO dd_app;
GRANT EXECUTE ON FUNCTION customer_legal_name_text(uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION record_customer_legal_name(uuid, uuid, text, text[], text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION record_customer_authorization(uuid, uuid, uuid, text, text, text, integer, date, date, date, text[], text, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION revoke_customer_authorization(uuid, uuid, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION add_dispute_approver(uuid, uuid, uuid, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION remove_dispute_approver(uuid, uuid, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION record_carrier_representation_evidence(uuid, text, text, text, text, text, integer, text, date, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION record_carrier_representation(uuid, uuid, text, uuid, text, uuid, date, boolean, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION retire_carrier_representation(uuid, uuid, text, text, text) TO dd_app;
