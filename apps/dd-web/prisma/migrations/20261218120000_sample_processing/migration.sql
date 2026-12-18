-- Staff processing of public sample audits (E3a).
--
-- A sample audit runs as a prospect: a "Customer" row with kind = 'prospect', created only by
-- staff_sample_process when staff press "Accept & process". Every pipeline table is already keyed by
-- customer_id, so a prospect is isolated like any customer and goes through the same review, approval and
-- rules. The database refuses what a prospect must never have: portal users, billing, dispute work,
-- evidence, portal publishing, and (until E3b) report exports. Its findings are stored and stay at
-- 'identified': the checks link every finding to a FindingStatus row, and no dispute step may move one. A prospect's documents point at the exact
-- kept version from E2 (storage_key under samples/kept/ plus storage_version), never at documents/.
--
-- Permission to audit is separate from permission to dispute. A config may list carriers in audit_parties
-- (checked by the rules, chosen at approval, given a Biller) and may have authorization: null. Only a
-- prospect, or a customer converted from one that is still waiting for its signed authorization, may save a
-- config with no authorization, and only such a config may list audit_parties. Every other customer's
-- carriers are pursued or not pursued under its authorization, as before. Dispute work is refused while the
-- latest settings have no authorization.
--
-- Rollout: stop the worker, terraform apply, apply this migration, merge, deploy the worker.

-- ---------------------------------------------------------------------------------------------------
-- Customer.kind
-- ---------------------------------------------------------------------------------------------------

ALTER TABLE "Customer" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'customer';
ALTER TABLE "Customer" ADD CONSTRAINT "Customer_kind_check" CHECK (kind IN ('customer', 'prospect'));

-- A prospect is created only by staff_sample_process (a SECURITY DEFINER function, so not as dd_app).
-- kind never changes here. E3b's conversion function is the one place that will turn a prospect into a
-- customer; a customer never becomes a prospect.
CREATE FUNCTION customer_kind_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.kind = 'prospect' AND current_user = 'dd_app' THEN
      RAISE EXCEPTION 'A prospect is created only by processing a sample audit.' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind IS DISTINCT FROM OLD.kind THEN
    RAISE EXCEPTION 'A customer''s kind cannot change here.' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER customer_kind_guard BEFORE INSERT OR UPDATE ON "Customer"
  FOR EACH ROW EXECUTE FUNCTION customer_kind_guard();

-- ---------------------------------------------------------------------------------------------------
-- Sample tables
-- ---------------------------------------------------------------------------------------------------

-- The one staff decision on a submission: accepted (and processed) or declined with a reason.
-- `matches` is the repeat-check summary staff saw when they decided. Append-only; one row per submission.
CREATE TABLE "SampleDecision" (
    "submission_id" UUID NOT NULL,
    "decision" TEXT NOT NULL,
    "reason" TEXT,
    "note" TEXT,
    "matches" JSONB NOT NULL DEFAULT '{}'::jsonb,
    "decided_by" TEXT NOT NULL,
    "decided_by_name" TEXT NOT NULL,
    "decided_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "SampleDecision_pkey" PRIMARY KEY ("submission_id")
);

ALTER TABLE "SampleDecision"
  ADD CONSTRAINT "SampleDecision_submission_id_fkey"
  FOREIGN KEY ("submission_id") REFERENCES "SampleSubmission"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "SampleDecision" ADD CONSTRAINT "SampleDecision_check"
  CHECK (
    (decision = 'accepted' AND reason IS NULL)
    OR (decision = 'declined' AND reason IN ('repeat', 'not_a_fit', 'other'))
  );
ALTER TABLE "SampleDecision" ADD CONSTRAINT "SampleDecision_note_check"
  CHECK (note IS NULL OR length(btrim(note)) BETWEEN 1 AND 1000);
ALTER TABLE "SampleDecision" ADD CONSTRAINT "SampleDecision_other_note_check"
  CHECK (reason IS DISTINCT FROM 'other' OR note IS NOT NULL);
ALTER TABLE "SampleDecision" ADD CONSTRAINT "SampleDecision_by_check"
  CHECK (length(btrim(decided_by)) BETWEEN 1 AND 200 AND length(btrim(decided_by_name)) BETWEEN 1 AND 200);

-- The prospect a submission runs under. One each way.
CREATE TABLE "SampleProspect" (
    "submission_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "SampleProspect_pkey" PRIMARY KEY ("submission_id")
);

CREATE UNIQUE INDEX "SampleProspect_customer_id_key" ON "SampleProspect"("customer_id");
ALTER TABLE "SampleProspect"
  ADD CONSTRAINT "SampleProspect_submission_id_fkey"
  FOREIGN KEY ("submission_id") REFERENCES "SampleSubmission"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "SampleProspect"
  ADD CONSTRAINT "SampleProspect_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- One queued read per passed file. The worker reads the file's kept key at its kept version, checks it
-- again, and writes the Document. Same lease and attempt rules as PortalUpload.
CREATE TABLE "SampleIntake" (
    "file_id" UUID NOT NULL,
    "submission_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'queued',
    "reason" TEXT,
    "document_id" UUID,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lease_token" UUID,
    "leased_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "finished_at" TIMESTAMPTZ(6),

    CONSTRAINT "SampleIntake_pkey" PRIMARY KEY ("file_id")
);

CREATE INDEX "SampleIntake_customer_id_idx" ON "SampleIntake"("customer_id");
CREATE INDEX "SampleIntake_queue_idx" ON "SampleIntake"("state", "created_at");
ALTER TABLE "SampleIntake"
  ADD CONSTRAINT "SampleIntake_file_id_fkey"
  FOREIGN KEY ("file_id") REFERENCES "SampleFile"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "SampleIntake"
  ADD CONSTRAINT "SampleIntake_prospect_fkey"
  FOREIGN KEY ("submission_id") REFERENCES "SampleProspect"("submission_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "SampleIntake"
  ADD CONSTRAINT "SampleIntake_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "SampleIntake"
  ADD CONSTRAINT "SampleIntake_document_fkey"
  FOREIGN KEY ("document_id", "customer_id") REFERENCES "Document"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "SampleIntake" ADD CONSTRAINT "SampleIntake_state_check"
  CHECK (
    (state = 'queued' AND reason IS NULL AND document_id IS NULL AND finished_at IS NULL)
    OR (state = 'accepted' AND reason IS NULL AND document_id IS NOT NULL AND finished_at IS NOT NULL
        AND lease_token IS NULL)
    OR (state = 'rejected' AND reason IN ('missing', 'too_large', 'malformed', 'encrypted', 'checksum', 'failed')
        AND document_id IS NULL AND finished_at IS NOT NULL AND lease_token IS NULL)
  );
ALTER TABLE "SampleIntake" ADD CONSTRAINT "SampleIntake_attempts_check" CHECK (attempts BETWEEN 0 AND 3);

-- Nothing but the sample functions and the worker's intake updates touches these rows.
CREATE FUNCTION sample_row_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RAISE EXCEPTION '% rows cannot be changed or deleted.', TG_TABLE_NAME USING ERRCODE = '42501';
END
$fn$;

CREATE TRIGGER sample_decision_immutable BEFORE UPDATE OR DELETE ON "SampleDecision"
  FOR EACH ROW EXECUTE FUNCTION sample_row_immutable();
CREATE TRIGGER sample_prospect_immutable BEFORE UPDATE OR DELETE ON "SampleProspect"
  FOR EACH ROW EXECUTE FUNCTION sample_row_immutable();

-- The worker may move an intake row through its lease and to a result, and change nothing that names it.
CREATE FUNCTION sample_intake_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_state text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'SampleIntake rows cannot be deleted.' USING ERRCODE = '42501';
  END IF;
  IF NEW.file_id IS DISTINCT FROM OLD.file_id OR NEW.submission_id IS DISTINCT FROM OLD.submission_id
     OR NEW.customer_id IS DISTINCT FROM OLD.customer_id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'A sample intake keeps its file and prospect.' USING ERRCODE = '42501';
  END IF;
  IF OLD.state <> 'queued' THEN
    RAISE EXCEPTION 'A finished sample intake cannot change.' USING ERRCODE = '42501';
  END IF;
  -- Nothing about an expired prospect changes, not even a refusal or a released lease. The Customer row is
  -- locked first, like every other prospect write, and the state is read after the lock on the wall clock
  -- (sample_prospect_state uses clock_timestamp()), so a write that waited on a lock across day 30 is refused.
  PERFORM 1 FROM "Customer" WHERE id = OLD.customer_id FOR SHARE;
  v_state := sample_prospect_state(OLD.customer_id);
  IF v_state IS DISTINCT FROM 'active' AND v_state IS DISTINCT FROM 'converted' THEN
    RAISE EXCEPTION 'This sample audit has expired. Its files and data are no longer used.' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER sample_intake_guard BEFORE UPDATE OR DELETE ON "SampleIntake"
  FOR EACH ROW EXECUTE FUNCTION sample_intake_guard();

ALTER TABLE "SampleDecision" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SampleProspect" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SampleIntake" ENABLE ROW LEVEL SECURITY;
CREATE POLICY dd_app_read ON "SampleDecision" FOR SELECT TO dd_app USING (true);
CREATE POLICY dd_app_read ON "SampleProspect" FOR SELECT TO dd_app USING (true);
CREATE POLICY dd_app_all ON "SampleIntake" FOR ALL TO dd_app USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE "SampleDecision" FROM PUBLIC, dd_app, dd_portal, dd_portal_reader;
REVOKE ALL ON TABLE "SampleProspect" FROM PUBLIC, dd_app, dd_portal, dd_portal_reader;
REVOKE ALL ON TABLE "SampleIntake" FROM PUBLIC, dd_app, dd_portal, dd_portal_reader;
GRANT SELECT ON TABLE "SampleDecision" TO dd_app;
GRANT SELECT ON TABLE "SampleProspect" TO dd_app;
-- The worker (dd_app) claims and finishes intake rows. It cannot insert or delete them.
GRANT SELECT, UPDATE ON TABLE "SampleIntake" TO dd_app;

-- ---------------------------------------------------------------------------------------------------
-- Prospect state, cutoffs and the write guard
-- ---------------------------------------------------------------------------------------------------

-- active | expired for a prospect; converted for a customer made from one (E3b); customer otherwise.
-- Day 30 counts from when the submission was received (finalized_at), the same clock as the kept files'
-- 30-day lifecycle. E3b adds 'converting'. Every check below reads this one function.
-- Expiry is read on the wall clock (clock_timestamp()), not the transaction's start time (now()): a write
-- whose transaction began before day 30, or that waited on a lock across it, is still refused once day 30
-- has passed. That makes the function VOLATILE.
CREATE FUNCTION sample_prospect_state(p_customer uuid) RETURNS text
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT CASE
    WHEN c.id IS NULL THEN NULL
    WHEN c.kind = 'customer' AND p.customer_id IS NOT NULL THEN 'converted'
    WHEN c.kind = 'customer' THEN 'customer'
    WHEN (s.finalized_at + interval '30 days' > clock_timestamp()) IS TRUE THEN 'active'
    ELSE 'expired'
  END
  FROM (SELECT p_customer AS id) AS want
  LEFT JOIN "Customer" c ON c.id = want.id
  LEFT JOIN "SampleProspect" p ON p.customer_id = c.id
  LEFT JOIN "SampleSubmission" s ON s.id = p.submission_id
$fn$;

-- The submission's received time plus a day count, for the cutoffs the app shows.
CREATE FUNCTION sample_deadlines(p_submission uuid) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT jsonb_build_object(
    'received_at', s.finalized_at,
    'process_by', s.finalized_at + interval '10 days',
    'export_by', s.finalized_at + interval '16 days',
    'expires_at', s.finalized_at + interval '30 days'
  )
  FROM "SampleSubmission" s WHERE s.id = p_submission
$fn$;

-- Refuses a write for a prospect that is not active. A customer's write returns at once without a lock:
-- kind only ever moves from prospect to customer, so a row read as a customer stays one.
-- For a prospect the Customer row is locked FOR SHARE first, so this serializes with anything that takes
-- the row FOR UPDATE (approve_invoice, settings, and E3b's conversion).
CREATE FUNCTION prospect_write_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_customer uuid := NEW.customer_id;
  v_kind text;
  v_state text;
BEGIN
  SELECT kind INTO v_kind FROM "Customer" WHERE id = v_customer;
  IF v_kind IS DISTINCT FROM 'prospect' THEN
    RETURN NEW;
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = v_customer FOR SHARE;
  v_state := sample_prospect_state(v_customer);
  IF v_state IN ('active', 'converted') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'This sample audit has expired. Its files and data are no longer used.' USING ERRCODE = '55000';
END
$fn$;

-- What a prospect must never have. Dispute work, evidence and billing belong to signed customers.
-- ReportExport and report runs wait for E3b, which stores sample reports under samples/reports/.
CREATE FUNCTION prospect_refused() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF (SELECT kind FROM "Customer" WHERE id = NEW.customer_id) = 'prospect' THEN
    RAISE EXCEPTION 'A sample audit prospect cannot have %.', TG_ARGV[0] USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

-- True when the customer may do dispute work. A prospect never may. A customer that came from a sample
-- audit may only once its latest settings carry a signed authorization. Every other customer is unchanged
-- from before this migration: its settings cannot be saved with authorization null (the guard below), and
-- the existing send rules still apply to it as they did.
CREATE FUNCTION customer_may_dispute(p_customer uuid) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT c.kind = 'customer'
         AND (
           NOT EXISTS (SELECT 1 FROM "SampleProspect" p WHERE p.customer_id = c.id)
           OR COALESCE((
             SELECT jsonb_typeof(v.config->'authorization') = 'object'
             FROM "CustomerConfigVersion" v
             WHERE v.customer_id = c.id
             ORDER BY v.version DESC
             LIMIT 1
           ), false)
         )
  FROM "Customer" c WHERE c.id = p_customer
$fn$;

CREATE FUNCTION dispute_needs_authorization() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF customer_may_dispute(NEW.customer_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'Disputes need a signed authorization on file. Record it in settings first.' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

-- A config with no authorization is allowed only for a prospect, or for a customer that came from a
-- sample audit and is waiting for its signed authorization. Every other customer is unchanged.
CREATE FUNCTION config_authorization_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  -- A prospect never has a signed authorization: that comes only after conversion.
  IF jsonb_typeof(NEW.config->'authorization') = 'object'
     AND (SELECT kind FROM "Customer" WHERE id = NEW.customer_id) IS DISTINCT FROM 'customer' THEN
    RAISE EXCEPTION 'A sample audit prospect has no signed authorization.' USING ERRCODE = '23514';
  END IF;
  IF jsonb_typeof(NEW.config->'authorization') IS DISTINCT FROM 'object' THEN
    IF NOT EXISTS (SELECT 1 FROM "SampleProspect" p WHERE p.customer_id = NEW.customer_id) THEN
      -- "authorization": null is the settings form's way to say none is on file. Only a customer that came
      -- from a sample audit may say that. A document with no authorization key at all is not a settings
      -- document the app can read; it is left to the app's own check, as before this migration.
      IF NEW.config ? 'authorization' THEN
        RAISE EXCEPTION 'Settings need the signed authorization.' USING ERRCODE = '23514';
      END IF;
    ELSIF COALESCE(NEW.config->'billing_parties'->'pursue', '[]'::jsonb) <> '[]'::jsonb THEN
      -- Without an authorization nothing may be marked for pursuit (the settings check says the same).
      RAISE EXCEPTION 'Pursuing a carrier needs the signed authorization.' USING ERRCODE = '23514';
    END IF;
  END IF;
  -- Check-only carriers exist only while no authorization is on file: a prospect, or a converted customer
  -- that has not signed. Once there is an authorization every carrier is pursued or not pursued under it, so
  -- drafts and the portal never count a carrier Tidemark may not dispute. Anything that is not an empty
  -- list (or absent) counts as listed, so a malformed value fails closed.
  IF COALESCE(NEW.config->'audit_parties', '[]'::jsonb) NOT IN ('[]'::jsonb, 'null'::jsonb)
     AND (
       jsonb_typeof(NEW.config->'authorization') = 'object'
       OR NOT EXISTS (SELECT 1 FROM "SampleProspect" p WHERE p.customer_id = NEW.customer_id)
     ) THEN
    RAISE EXCEPTION 'Check only is for a sample audit with no signed authorization. Mark each carrier pursue or do not pursue.'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER config_authorization_guard BEFORE INSERT ON "CustomerConfigVersion"
  FOR EACH ROW EXECUTE FUNCTION config_authorization_guard();

-- Publishing to the portal is an AuditEvent. A prospect has no portal.
CREATE FUNCTION prospect_publish_refused() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF NEW.action = 'results_published' AND (SELECT kind FROM "Customer" WHERE id = NEW.customer_id) = 'prospect' THEN
    RAISE EXCEPTION 'A sample audit prospect has no portal to publish to.' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER prospect_publish_refused BEFORE INSERT ON "AuditEvent"
  FOR EACH ROW EXECUTE FUNCTION prospect_publish_refused();

-- Report runs wait for E3b. Any other run of an expired prospect is refused by the write guard.
CREATE FUNCTION prospect_report_run_refused() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF NEW.kind = 'report' AND (SELECT kind FROM "Customer" WHERE id = NEW.customer_id) = 'prospect' THEN
    RAISE EXCEPTION 'Sample audit reports are not available yet.' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER prospect_report_run_refused BEFORE INSERT ON "ProcessingRun"
  FOR EACH ROW EXECUTE FUNCTION prospect_report_run_refused();

-- A prospect's findings are stored like anyone's: the checks link each finding to its FindingStatus row
-- (INSERT ... ON CONFLICT DO UPDATE that changes nothing). That row stays exactly as the checks made it.
-- Validating, dropping, approving, sending and every carrier reply are dispute steps, and each one changes
-- the row, so each is refused here whatever function attempts it. The write guard below adds day 30.
CREATE FUNCTION prospect_finding_status_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF (SELECT kind FROM "Customer" WHERE id = NEW.customer_id) IS DISTINCT FROM 'prospect' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF (NEW.status = 'identified') IS NOT TRUE
       OR jsonb_strip_nulls(to_jsonb(NEW) - ARRAY['id', 'customer_id', 'invoice_id', 'rule', 'ground', 'part', 'line_key', 'status', 'created_at']) <> '{}'::jsonb THEN
      RAISE EXCEPTION 'A sample audit prospect cannot have dispute decisions.' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN
    RAISE EXCEPTION 'A sample audit prospect cannot have dispute decisions.' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER prospect_finding_status_guard BEFORE INSERT OR UPDATE ON "FindingStatus"
  FOR EACH ROW EXECUTE FUNCTION prospect_finding_status_guard();

-- Guarded: the tables review, reads, rules, settings and links write for a prospect.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'Document', 'Invoice', 'ElementValue', 'ElementValueOrigin', 'ElementValueVersion',
    'ChargeLine', 'ChargeLineOrigin', 'ChargeLineVersion', 'ChargeLineLink', 'ChargeAllocation',
    'Biller', 'Contract', 'ContractVersion', 'ContractTerm', 'Shipment', 'ContainerTrip', 'ContainerEvent',
    'ProcessingRun', 'DocumentConflict', 'Finding', 'CustomerConfigVersion', 'InvoiceReissue',
    'InvoiceReread', 'InvoiceSetAside', 'ManualEntry', 'ElementConflictPick', 'HeaderFieldEvent',
    'ReviewTime', 'PageAcknowledgement', 'FindingStatus'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER prospect_write_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION prospect_write_guard()',
      t
    );
  END LOOP;
END
$$;

-- Refused for a prospect, whatever its state. The argument names the thing in the message.
CREATE TRIGGER prospect_refused BEFORE INSERT ON "PortalUser" FOR EACH ROW EXECUTE FUNCTION prospect_refused('portal users');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "PortalUpload" FOR EACH ROW EXECUTE FUNCTION prospect_refused('portal uploads');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "LedgerEntry" FOR EACH ROW EXECUTE FUNCTION prospect_refused('billing entries');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "FeeInvoice" FOR EACH ROW EXECUTE FUNCTION prospect_refused('fee invoices');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "Case" FOR EACH ROW EXECUTE FUNCTION prospect_refused('cases');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "CaseLine" FOR EACH ROW EXECUTE FUNCTION prospect_refused('cases');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "Submission" FOR EACH ROW EXECUTE FUNCTION prospect_refused('dispute submissions');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "FindingAuthorization" FOR EACH ROW EXECUTE FUNCTION prospect_refused('dispute authorizations');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "FindingSubmission" FOR EACH ROW EXECUTE FUNCTION prospect_refused('dispute sends');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "FindingDelivery" FOR EACH ROW EXECUTE FUNCTION prospect_refused('dispute deliveries');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "CarrierDisputeContact" FOR EACH ROW EXECUTE FUNCTION prospect_refused('dispute contacts');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "DisputeCommunication" FOR EACH ROW EXECUTE FUNCTION prospect_refused('carrier correspondence');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "DisputeDraftVersion" FOR EACH ROW EXECUTE FUNCTION prospect_refused('dispute letters');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "DisputeDraftFinding" FOR EACH ROW EXECUTE FUNCTION prospect_refused('dispute letters');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "DisputeDraftEvidence" FOR EACH ROW EXECUTE FUNCTION prospect_refused('dispute letters');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "DisputeDraftAttachment" FOR EACH ROW EXECUTE FUNCTION prospect_refused('dispute letters');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "DisputeDraftAttachmentFinding" FOR EACH ROW EXECUTE FUNCTION prospect_refused('dispute letters');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "DisputeDraftEvent" FOR EACH ROW EXECUTE FUNCTION prospect_refused('dispute letters');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "Evidence" FOR EACH ROW EXECUTE FUNCTION prospect_refused('evidence');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "EvidenceTrip" FOR EACH ROW EXECUTE FUNCTION prospect_refused('evidence');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "InvoiceUnpaid" FOR EACH ROW EXECUTE FUNCTION prospect_refused('payment tracking');
CREATE TRIGGER prospect_refused BEFORE INSERT ON "ReportExport" FOR EACH ROW EXECUTE FUNCTION prospect_refused('report exports yet');

-- Dispute work also needs a signed authorization on the latest settings (a converted customer waits here).
-- Added beside the prospect refusal; an existing customer's settings always carry an authorization.
CREATE TRIGGER dispute_needs_authorization BEFORE INSERT ON "FindingAuthorization" FOR EACH ROW EXECUTE FUNCTION dispute_needs_authorization();
CREATE TRIGGER dispute_needs_authorization BEFORE INSERT ON "FindingSubmission" FOR EACH ROW EXECUTE FUNCTION dispute_needs_authorization();
CREATE TRIGGER dispute_needs_authorization BEFORE INSERT ON "FindingDelivery" FOR EACH ROW EXECUTE FUNCTION dispute_needs_authorization();
CREATE TRIGGER dispute_needs_authorization BEFORE INSERT ON "DisputeCommunication" FOR EACH ROW EXECUTE FUNCTION dispute_needs_authorization();
CREATE TRIGGER dispute_needs_authorization BEFORE INSERT ON "DisputeDraftVersion" FOR EACH ROW EXECUTE FUNCTION dispute_needs_authorization();

-- ---------------------------------------------------------------------------------------------------
-- Document.storage_version
-- ---------------------------------------------------------------------------------------------------

-- The S3 version a document must be read at. Set only for a prospect's sample file, whose key is under
-- samples/kept/. Every reader passes it. A documents/ key never has one.
ALTER TABLE "Document" ADD COLUMN "storage_version" TEXT;
ALTER TABLE "Document" ADD CONSTRAINT "Document_storage_version_check"
  CHECK (
    (storage_key LIKE 'samples/%' AND length(storage_version) BETWEEN 1 AND 1024)
    OR ((storage_key IS NULL OR storage_key NOT LIKE 'samples/%') AND storage_version IS NULL)
  );

-- A prospect's document is exactly one of its own passed sample files, at that file's kept version.
-- Anything else (a staff upload, a portal upload, a key under documents/) is refused for a prospect.
-- A customer's document never points under samples/ (the CHECK above keeps a version off documents/).
CREATE FUNCTION document_sample_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_kind text;
BEGIN
  SELECT kind INTO v_kind FROM "Customer" WHERE id = NEW.customer_id;
  IF v_kind = 'prospect' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM "SampleProspect" p
      JOIN "SampleFile" f ON f.submission_id = p.submission_id
      WHERE p.customer_id = NEW.customer_id
        AND f.state = 'passed'
        AND f.storage_key = NEW.storage_key
        AND f.kept_version = NEW.storage_version
    ) THEN
      RAISE EXCEPTION 'A sample audit prospect''s documents come only from its own sample files.' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.storage_key LIKE 'samples/%' THEN
    RAISE EXCEPTION 'A customer document is never stored under samples/.' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.storage_key IS DISTINCT FROM OLD.storage_key OR NEW.storage_version IS DISTINCT FROM OLD.storage_version)
     AND OLD.storage_version IS NOT NULL THEN
    RAISE EXCEPTION 'A sample document''s stored file cannot change here.' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER document_sample_guard BEFORE INSERT OR UPDATE ON "Document"
  FOR EACH ROW EXECUTE FUNCTION document_sample_guard();

-- ---------------------------------------------------------------------------------------------------
-- Repeat warnings: plain normalized lookups, shown to staff. Nothing is refused because of a match.
-- ---------------------------------------------------------------------------------------------------

-- Lower case, letters and digits only, single spaces, common company endings dropped.
CREATE FUNCTION sample_normal_company(p_name text) RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v text := btrim(regexp_replace(regexp_replace(lower(coalesce(p_name, '')), '&', ' and ', 'g'), '[^a-z0-9]+', ' ', 'g'));
  before text;
BEGIN
  v := regexp_replace(v, '^the ', '');
  LOOP
    before := v;
    v := regexp_replace(v, ' (inc|incorporated|llc|l l c|ltd|limited|corp|corporation|co|company|lp|llp|plc|gmbh)$', '');
    EXIT WHEN v = before;
  END LOOP;
  RETURN NULLIF(btrim(v), '');
END
$fn$;

-- The email's domain, lower case. Null for anything without one.
CREATE FUNCTION sample_email_domain(p_email text) RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT NULLIF(lower(btrim(split_part(coalesce(p_email, ''), '@', 2))), '')
$fn$;

-- Free mail providers. A match on these says nothing about the company, so it is flagged, never matched.
CREATE FUNCTION sample_personal_domain(p_domain text) RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT coalesce(p_domain, '') IN (
    'gmail.com', 'googlemail.com', 'yahoo.com', 'ymail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
    'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'pm.me', 'gmx.com', 'gmx.net',
    'mail.com', 'zoho.com', 'yandex.com', 'fastmail.com', 'hey.com', 'comcast.net', 'verizon.net', 'att.net'
  )
$fn$;

-- What became of an earlier submission, for the warning text. E3b adds 'delivered'.
--   converted   became a customer
--   in_progress accepted and still within its 30 days
--   expired     accepted, never delivered, past its 30 days
--   declined    staff declined it
--   rejected    every file failed the upload check
--   unfinished  still sending (its link lasts 24 hours from opening)
--   abandoned   never finished sending
--   waiting     received, no staff decision yet
CREATE FUNCTION sample_history_status(p_submission uuid) RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT CASE
    WHEN s.customer_id IS NOT NULL THEN 'converted'
    WHEN d.decision = 'declined' THEN 'declined'
    WHEN p.customer_id IS NOT NULL AND sample_prospect_state(p.customer_id) = 'converted' THEN 'converted'
    WHEN p.customer_id IS NOT NULL AND sample_prospect_state(p.customer_id) = 'active' THEN 'in_progress'
    WHEN p.customer_id IS NOT NULL THEN 'expired'
    WHEN s.status = 'rejected' THEN 'rejected'
    WHEN s.status IN ('open', 'finalizing') AND (s.created_at > now() - interval '24 hours') IS TRUE THEN 'unfinished'
    WHEN s.status IN ('open', 'finalizing') THEN 'abandoned'
    ELSE 'waiting'
  END
  FROM "SampleSubmission" s
  LEFT JOIN "SampleDecision" d ON d.submission_id = s.id
  LEFT JOIN "SampleProspect" p ON p.submission_id = s.id
  WHERE s.id = p_submission
$fn$;

-- The warnings for one submission, as staff see them before deciding:
-- { personal_email, domain, company_key,
--   submissions: [{ id, company, email, received_at, created_at, status, history, by: [company|domain] }],
--   customers: [{ id, name, by: [company|domain] }] }
-- Customers are real customers only. Prospects are listed through their submissions.
CREATE FUNCTION staff_sample_matches(p_submission uuid) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  WITH me AS (
    SELECT s.id, sample_normal_company(s.company) AS company_key, sample_email_domain(s.email) AS domain,
           sample_personal_domain(sample_email_domain(s.email)) AS personal
    FROM "SampleSubmission" s WHERE s.id = p_submission
  ),
  subs AS (
    SELECT o.id, o.company, o.email, o.finalized_at, o.created_at, o.status,
           array_remove(ARRAY[
             CASE WHEN me.company_key IS NOT NULL AND sample_normal_company(o.company) = me.company_key THEN 'company' END,
             CASE WHEN NOT me.personal AND me.domain IS NOT NULL AND sample_email_domain(o.email) = me.domain THEN 'domain' END
           ], NULL) AS by
    FROM me JOIN "SampleSubmission" o ON o.id <> me.id
  ),
  custs AS (
    SELECT c.id, c.display_name,
           array_remove(ARRAY[
             CASE WHEN me.company_key IS NOT NULL AND sample_normal_company(c.display_name) = me.company_key THEN 'company' END,
             CASE WHEN NOT me.personal AND me.domain IS NOT NULL AND EXISTS (
               SELECT 1 FROM "PortalUser" u WHERE u.customer_id = c.id AND sample_email_domain(u.email) = me.domain
             ) THEN 'domain' END
           ], NULL) AS by
    FROM me JOIN "Customer" c ON c.kind = 'customer'
  )
  SELECT jsonb_build_object(
    'personal_email', me.personal,
    'domain', me.domain,
    'company_key', me.company_key,
    'submissions', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', subs.id, 'company', subs.company, 'email', subs.email, 'received_at', subs.finalized_at,
        'created_at', subs.created_at, 'status', subs.status, 'history', sample_history_status(subs.id),
        'by', to_jsonb(subs.by)
      ) ORDER BY subs.created_at DESC)
      FROM subs WHERE cardinality(subs.by) > 0
    ), '[]'::jsonb),
    'customers', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', custs.id, 'name', custs.display_name, 'by', to_jsonb(custs.by))
                       ORDER BY custs.display_name)
      FROM custs WHERE cardinality(custs.by) > 0
    ), '[]'::jsonb)
  )
  FROM me
$fn$;

-- What a decision stores of the warnings: who matched, how, and what had become of each earlier request.
CREATE FUNCTION sample_match_summary(p_submission uuid) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT jsonb_build_object(
    'personal_email', m.v->'personal_email',
    'submissions', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', e->'id', 'history', e->'history', 'by', e->'by') ORDER BY e->>'id'), '[]'::jsonb)
                    FROM jsonb_array_elements(m.v->'submissions') e),
    'customers', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', e->'id', 'by', e->'by') ORDER BY e->>'id'), '[]'::jsonb)
                  FROM jsonb_array_elements(m.v->'customers') e)
  )
  FROM (SELECT staff_sample_matches(p_submission) AS v) m
  WHERE m.v IS NOT NULL
$fn$;

-- The hash of one summary value. Used both for what the page shows and for the decision's check.
CREATE FUNCTION sample_summary_hash(p_summary jsonb) RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT encode(sha256(convert_to(p_summary::text, 'UTF8')), 'hex')
$fn$;

-- A hash of that summary. The detail page shows the warnings with this value and sends it back with the
-- decision; Accept & process and Decline compute the summary once, check its hash against this value and
-- store that same summary, so the stored summary is the one staff actually had in front of them.
CREATE FUNCTION staff_sample_matches_seen(p_submission uuid) RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT sample_summary_hash(sample_match_summary(p_submission))
$fn$;

-- ---------------------------------------------------------------------------------------------------
-- Accept & process, and Decline
-- ---------------------------------------------------------------------------------------------------

-- One staff action: records the accepted decision (with the repeat summary staff saw) and starts processing.
-- p_seen is the warnings hash the page showed; a different one now means the warnings changed, and staff
-- must look again. Refused unless the submission was received, has no decision yet, and is under 10 days old. Creates the
-- prospect Customer, its starter settings (no authorization: nothing is ever signed for a sample), the link,
-- one queued intake per passed file, and the audit events. Returns the prospect's customer id.
CREATE FUNCTION staff_sample_process(p_submission uuid, p_sub text, p_name text, p_note text, p_seen text) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  sub "SampleSubmission"%ROWTYPE;
  v_customer uuid;
  v_config_id text;
  v_name text;
  v_note text := NULLIF(btrim(coalesce(p_note, '')), '');
  v_summary jsonb;
  v_files integer;
BEGIN
  IF length(btrim(coalesce(p_sub, ''))) NOT BETWEEN 1 AND 200 OR length(btrim(coalesce(p_name, ''))) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'Sign in again.' USING ERRCODE = '22023';
  END IF;
  IF v_note IS NOT NULL AND length(v_note) > 1000 THEN
    RAISE EXCEPTION 'Keep the note under 1,000 characters.' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO sub FROM "SampleSubmission" s WHERE s.id = p_submission FOR UPDATE;
  IF sub.id IS NULL THEN
    RAISE EXCEPTION 'That sample audit request was not found.' USING ERRCODE = 'P0002';
  END IF;
  IF sub.status IS DISTINCT FROM 'received' THEN
    RAISE EXCEPTION 'Only a received request can be processed.' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM "SampleDecision" d WHERE d.submission_id = sub.id) THEN
    RAISE EXCEPTION 'This request already has a decision.' USING ERRCODE = '55000';
  END IF;
  -- Wall clock, read after the row lock above, like the day-30 check.
  IF (sub.finalized_at + interval '10 days' > clock_timestamp()) IS NOT TRUE THEN
    RAISE EXCEPTION 'This request is more than 10 days old. Its files are too close to deletion to process.' USING ERRCODE = '55000';
  END IF;
  SELECT count(*) INTO v_files FROM "SampleFile" f WHERE f.submission_id = sub.id AND f.state = 'passed';
  IF v_files < 1 THEN
    RAISE EXCEPTION 'This request has no file to read.' USING ERRCODE = '55000';
  END IF;

  -- The summary is computed once: its hash is checked against what the page showed, and that same value
  -- is stored. Nothing can change between the check and the stored copy.
  v_summary := sample_match_summary(sub.id);
  IF (p_seen = sample_summary_hash(v_summary)) IS NOT TRUE THEN
    RAISE EXCEPTION 'The repeat warnings changed. Review them again.' USING ERRCODE = '55000';
  END IF;
  INSERT INTO "SampleDecision" (submission_id, decision, note, matches, decided_by, decided_by_name)
  VALUES (sub.id, 'accepted', v_note, v_summary, btrim(p_sub), btrim(p_name));

  v_config_id := 'sample_' || substr(replace(sub.id::text, '-', ''), 1, 12);
  v_name := btrim(sub.company);
  INSERT INTO "Customer" (config_id, display_name, kind)
  VALUES (v_config_id, v_name, 'prospect')
  RETURNING id INTO v_customer;
  INSERT INTO "SampleProspect" (submission_id, customer_id) VALUES (sub.id, v_customer);

  -- Starter settings. No authorization and no pursue lists: a sample is audited, never disputed.
  -- fee_pct is display only; billing is refused for a prospect.
  INSERT INTO "CustomerConfigVersion" (customer_id, version, config, created_by)
  VALUES (
    v_customer,
    1,
    jsonb_build_object(
      'id', v_config_id,
      'name', v_name,
      'fee_pct', '0.25',
      'billed_party_role', 'direct',
      'nvocc', NULL,
      'authorization', NULL,
      'billing_parties', jsonb_build_object('pursue', '[]'::jsonb, 'do_not_pursue', '[]'::jsonb),
      'audit_parties', '[]'::jsonb,
      'lookback_from', '2022-06-16',
      'retention_days_after_close', 730,
      'accepts_real_documents', true
    ),
    btrim(p_name)
  );

  INSERT INTO "SampleIntake" (file_id, submission_id, customer_id)
  SELECT f.id, sub.id, v_customer
  FROM "SampleFile" f
  WHERE f.submission_id = sub.id AND f.state = 'passed'
  ORDER BY f.position;

  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES
    (v_customer, btrim(p_name), 'customer_added', jsonb_build_object('config_id', v_config_id, 'kind', 'prospect', 'submission_id', sub.id)),
    (v_customer, btrim(p_name), 'settings_saved', jsonb_build_object('version', 1)),
    (v_customer, btrim(p_name), 'sample_processing_started',
     jsonb_build_object('submission_id', sub.id, 'files', v_files, 'reviewer_sub', btrim(p_sub)));
  RETURN v_customer;
END
$fn$;

-- Declines a received request with a reason, and stores the repeat summary staff saw (checked like Accept &
-- process). Nothing is created and nothing is sent.
CREATE FUNCTION staff_sample_decline(p_submission uuid, p_sub text, p_name text, p_reason text, p_note text, p_seen text) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  sub "SampleSubmission"%ROWTYPE;
  v_note text := NULLIF(btrim(coalesce(p_note, '')), '');
  v_summary jsonb;
BEGIN
  IF length(btrim(coalesce(p_sub, ''))) NOT BETWEEN 1 AND 200 OR length(btrim(coalesce(p_name, ''))) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'Sign in again.' USING ERRCODE = '22023';
  END IF;
  IF p_reason IS NULL OR p_reason NOT IN ('repeat', 'not_a_fit', 'other') THEN
    RAISE EXCEPTION 'Choose a reason.' USING ERRCODE = '22023';
  END IF;
  IF p_reason = 'other' AND v_note IS NULL THEN
    RAISE EXCEPTION 'Say why in the note.' USING ERRCODE = '22023';
  END IF;
  IF v_note IS NOT NULL AND length(v_note) > 1000 THEN
    RAISE EXCEPTION 'Keep the note under 1,000 characters.' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO sub FROM "SampleSubmission" s WHERE s.id = p_submission FOR UPDATE;
  IF sub.id IS NULL THEN
    RAISE EXCEPTION 'That sample audit request was not found.' USING ERRCODE = 'P0002';
  END IF;
  IF sub.status IS DISTINCT FROM 'received' THEN
    RAISE EXCEPTION 'Only a received request can be declined.' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM "SampleDecision" d WHERE d.submission_id = sub.id) THEN
    RAISE EXCEPTION 'This request already has a decision.' USING ERRCODE = '55000';
  END IF;
  -- Computed once, checked and stored, as in staff_sample_process.
  v_summary := sample_match_summary(sub.id);
  IF (p_seen = sample_summary_hash(v_summary)) IS NOT TRUE THEN
    RAISE EXCEPTION 'The repeat warnings changed. Review them again.' USING ERRCODE = '55000';
  END IF;
  INSERT INTO "SampleDecision" (submission_id, decision, reason, note, matches, decided_by, decided_by_name)
  VALUES (sub.id, 'declined', p_reason, v_note, v_summary, btrim(p_sub), btrim(p_name));
END
$fn$;

-- The deferred prospect purge must be live before this time: 30 days after the oldest received submission
-- whose prospect was not converted. Null when there is none.
CREATE FUNCTION sample_purge_deadline() RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT min(s.finalized_at) + interval '30 days'
  FROM "SampleProspect" p
  JOIN "SampleSubmission" s ON s.id = p.submission_id
  JOIN "Customer" c ON c.id = p.customer_id
  WHERE c.kind = 'prospect'
$fn$;

REVOKE ALL ON FUNCTION customer_kind_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_row_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_intake_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_prospect_state(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_deadlines(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION prospect_write_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION prospect_refused() FROM PUBLIC;
REVOKE ALL ON FUNCTION prospect_finding_status_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION customer_may_dispute(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_needs_authorization() FROM PUBLIC;
REVOKE ALL ON FUNCTION config_authorization_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION prospect_publish_refused() FROM PUBLIC;
REVOKE ALL ON FUNCTION prospect_report_run_refused() FROM PUBLIC;
REVOKE ALL ON FUNCTION document_sample_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_normal_company(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_email_domain(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_personal_domain(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_history_status(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_sample_matches(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_match_summary(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_sample_matches_seen(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_summary_hash(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_sample_process(uuid, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_sample_decline(uuid, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_purge_deadline() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION sample_prospect_state(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION sample_deadlines(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION customer_may_dispute(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION sample_normal_company(text) TO dd_app;
GRANT EXECUTE ON FUNCTION sample_email_domain(text) TO dd_app;
GRANT EXECUTE ON FUNCTION sample_personal_domain(text) TO dd_app;
GRANT EXECUTE ON FUNCTION sample_history_status(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_sample_matches(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_sample_matches_seen(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_sample_process(uuid, text, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_sample_decline(uuid, text, text, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION sample_purge_deadline() TO dd_app;

-- ---------------------------------------------------------------------------------------------------
-- Audit parties at approval
-- ---------------------------------------------------------------------------------------------------

-- A billing party staff may choose on an invoice: pursued, not pursued, or listed for checking only
-- (audit_parties). Disputes are separate: record_finding_send still requires billing_parties.pursue, which
-- the config schema keeps inside the signed authorization's covers list.
CREATE FUNCTION config_lists_party(p_config jsonb, p_party text) RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT p_party IS NOT NULL AND btrim(p_party) <> '' AND (
    COALESCE(p_config->'billing_parties'->'pursue', '[]'::jsonb) ? p_party
    OR COALESCE(p_config->'billing_parties'->'do_not_pursue', '[]'::jsonb) ? p_party
    OR (jsonb_typeof(p_config->'audit_parties') = 'array' AND p_config->'audit_parties' ? p_party)
  )
$fn$;

REVOKE ALL ON FUNCTION config_lists_party(jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION config_lists_party(jsonb, text) TO dd_app;

-- approve_invoice and change_approved_carrier: their latest bodies (20261206120000_lift_approval_pause and
-- 20261205120000_send_rules) with the carrier check moved to config_lists_party. Nothing else changes.
-- CREATE OR REPLACE keeps the owner, the grants and the comments.

CREATE OR REPLACE FUNCTION approve_invoice(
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
     OR config_lists_party(v_config, p_party_id) IS NOT TRUE THEN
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

CREATE OR REPLACE FUNCTION change_approved_carrier(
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
  IF config_lists_party(v_config, p_party_id) IS NOT TRUE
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
