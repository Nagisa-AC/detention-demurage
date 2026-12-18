-- Sample audit data purge (follows E3a).
--
-- The public promise: "We delete sample audit files, and the data we read from them, after about 30 days unless
-- you become a customer. To recognize repeat requests, we keep your company name, contact name, email address
-- and file names for 12 months." This migration keeps both promises, for every submission:
--
--   day 30    Every object version under samples/kept/<submission>/ is deleted by the worker first. Then, in one
--             transaction: a prospect that did not convert loses every row it has (its Customer row included),
--             and the staff decision's free-text note is cleared. A converted customer is never touched here.
--   12 months The submission's personal details go: its SampleSubmission, SampleFile and SampleDecision rows are
--             deleted. A converted customer keeps its customer records and a minimal link (SampleProspect to a
--             SampleSubmission row with no name, email, company, IP hash or file names, and no decision).
--
-- Each step leaves one SamplePurge row: ids, a time and row counts. Nothing else.
--
-- How the deletes get past the append-only and immutability triggers: the purge writes its SamplePurge row
-- first, in the same transaction, and each of those triggers lets a DELETE through only when sample_purging()
-- finds that row for the exact prospect (or sample_purging_submission() for the exact submission and step),
-- written by the current transaction. dd_app and the portal roles cannot write SamplePurge, and its insert
-- trigger re-checks that the step is due. A transaction id is never reused, so once the purge commits its row can
-- never unlock anything again. Every other DELETE is refused exactly as before.
--
-- Rollout: stop the worker, terraform apply (the worker's s3:ListBucketVersions and s3:DeleteObjectVersion on
-- samples/kept/ only), apply this migration, merge, deploy the worker.

-- ---------------------------------------------------------------------------------------------------
-- Redaction at 12 months for a converted customer's submission
-- ---------------------------------------------------------------------------------------------------

ALTER TABLE "SampleSubmission" ADD COLUMN "redacted_at" TIMESTAMPTZ(6);
ALTER TABLE "SampleSubmission" ALTER COLUMN "email" DROP NOT NULL;
ALTER TABLE "SampleSubmission" ALTER COLUMN "contact_name" DROP NOT NULL;
ALTER TABLE "SampleSubmission" ALTER COLUMN "company" DROP NOT NULL;
ALTER TABLE "SampleSubmission" ALTER COLUMN "ip_hash" DROP NOT NULL;
ALTER TABLE "SampleSubmission" ADD CONSTRAINT "SampleSubmission_redacted_check"
  CHECK (
    (redacted_at IS NULL AND email IS NOT NULL AND contact_name IS NOT NULL AND company IS NOT NULL AND ip_hash IS NOT NULL)
    OR (redacted_at IS NOT NULL AND email IS NULL AND contact_name IS NULL AND company IS NULL AND ip_hash IS NULL)
  );
ALTER TABLE "SampleFile" ALTER COLUMN "file_name" DROP NOT NULL;

-- ---------------------------------------------------------------------------------------------------
-- The staff decision's note at day 30
-- ---------------------------------------------------------------------------------------------------

-- The day-30 step clears the free-text note and records when (note_deleted_at). A decline for reason 'other'
-- still needs a note when staff make it: the constraint now also accepts a note the purge deleted, and the reason
-- stays. note_deleted_at is set only by the purge (the insert guard below and sample_row_immutable).
ALTER TABLE "SampleDecision" ADD COLUMN "note_deleted_at" TIMESTAMPTZ(6);
ALTER TABLE "SampleDecision" DROP CONSTRAINT "SampleDecision_other_note_check";
ALTER TABLE "SampleDecision" ADD CONSTRAINT "SampleDecision_other_note_check"
  CHECK (reason IS DISTINCT FROM 'other' OR note IS NOT NULL OR note_deleted_at IS NOT NULL);
ALTER TABLE "SampleDecision" ADD CONSTRAINT "SampleDecision_note_deleted_check"
  CHECK (note_deleted_at IS NULL OR note IS NULL);

-- ---------------------------------------------------------------------------------------------------
-- SamplePurge: the proof of each step
-- ---------------------------------------------------------------------------------------------------

-- stage day30: submission_id, and customer_id when a prospect was deleted with it.
-- stage month12: submission_id, and customer_id when a converted customer's submission was reduced, not deleted.
-- counts: rows deleted per table, s3_versions (object versions the worker deleted), decision_note (0 or 1), and
-- for a converted customer's submission at 12 months the rows reduced. No names, emails, file names or amounts.
-- purge_xid: the transaction that did the step. Only it may delete what the row names.
CREATE TABLE "SamplePurge" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "stage" TEXT NOT NULL,
    "submission_id" UUID NOT NULL,
    "customer_id" UUID,
    "purged_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "counts" JSONB NOT NULL,
    "purge_xid" XID8 NOT NULL DEFAULT pg_current_xact_id(),

    CONSTRAINT "SamplePurge_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SamplePurge_stage_submission_key" ON "SamplePurge"("stage", "submission_id");
CREATE INDEX "SamplePurge_customer_id_idx" ON "SamplePurge"("customer_id");
ALTER TABLE "SamplePurge" ADD CONSTRAINT "SamplePurge_stage_check" CHECK (stage IN ('day30', 'month12'));
ALTER TABLE "SamplePurge" ADD CONSTRAINT "SamplePurge_counts_check" CHECK (jsonb_typeof(counts) = 'object');

ALTER TABLE "SamplePurge" ENABLE ROW LEVEL SECURITY;
CREATE POLICY dd_app_read ON "SamplePurge" FOR SELECT TO dd_app USING (true);
REVOKE ALL ON TABLE "SamplePurge" FROM PUBLIC, dd_app, dd_portal, dd_portal_reader;
GRANT SELECT ON TABLE "SamplePurge" TO dd_app;

-- True only inside the transaction that is purging this prospect at day 30, and only while its Customer row is
-- still a prospect. The triggers below call it before refusing a DELETE.
CREATE FUNCTION sample_purging(p_customer uuid) RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT EXISTS (
    SELECT 1
    FROM "SamplePurge" p
    JOIN "Customer" c ON c.id = p.customer_id
    WHERE p_customer IS NOT NULL
      AND p.customer_id = p_customer
      AND p.stage = 'day30'
      AND p.purge_xid = pg_current_xact_id()
      AND c.kind = 'prospect'
  )
$fn$;

-- True only inside the transaction doing this exact step for this exact submission.
CREATE FUNCTION sample_purging_submission(p_submission uuid, p_stage text) RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT EXISTS (
    SELECT 1
    FROM "SamplePurge" p
    WHERE p_submission IS NOT NULL
      AND p.submission_id = p_submission
      AND p.stage = p_stage
      AND p.purge_xid = pg_current_xact_id()
  )
$fn$;

-- Converted: a prospect whose Customer row became kind 'customer' (only E3b's conversion can do that), or a
-- submission linked to a customer.
CREATE FUNCTION sample_submission_converted(p_submission uuid) RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT EXISTS (SELECT 1 FROM "SampleSubmission" s WHERE s.id = p_submission AND s.customer_id IS NOT NULL)
      OR EXISTS (
        SELECT 1 FROM "SampleProspect" p JOIN "Customer" c ON c.id = p.customer_id
        WHERE p.submission_id = p_submission AND c.kind = 'customer'
      )
$fn$;

-- When each step falls due. Day 30 counts from receipt, or from when the upload began for a submission that was
-- never received (it may still have left a kept copy). 12 months count from when the upload began.
CREATE FUNCTION sample_purge_due_at(p_submission uuid, p_stage text) RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT CASE p_stage
    WHEN 'day30' THEN COALESCE(s.finalized_at, s.created_at) + interval '30 days'
    WHEN 'month12' THEN s.created_at + interval '12 months'
  END
  FROM "SampleSubmission" s WHERE s.id = p_submission
$fn$;

-- A proof row may be written only for a step that is due, by the transaction doing it. This is checked again
-- here so that no other definer function can write one to unlock deletes for data that is not due.
CREATE FUNCTION sample_purge_insert_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_prospect uuid;
  v_kind text;
BEGIN
  IF NEW.purge_xid IS DISTINCT FROM pg_current_xact_id() THEN
    RAISE EXCEPTION 'A purge record belongs to the transaction that purges.' USING ERRCODE = '42501';
  END IF;
  IF (sample_purge_due_at(NEW.submission_id, NEW.stage) <= clock_timestamp()) IS NOT TRUE THEN
    RAISE EXCEPTION 'This sample audit is not due for deletion.' USING ERRCODE = '42501';
  END IF;
  SELECT p.customer_id, c.kind INTO v_prospect, v_kind
  FROM "SampleProspect" p LEFT JOIN "Customer" c ON c.id = p.customer_id
  WHERE p.submission_id = NEW.submission_id;
  IF NEW.stage = 'day30' THEN
    IF sample_submission_converted(NEW.submission_id) IS NOT FALSE THEN
      RAISE EXCEPTION 'A converted customer''s sample is not deleted at day 30.' USING ERRCODE = '42501';
    END IF;
    IF NEW.customer_id IS DISTINCT FROM v_prospect THEN
      RAISE EXCEPTION 'The purge record must name the submission''s own prospect.' USING ERRCODE = '42501';
    END IF;
    IF v_prospect IS NOT NULL
       AND (v_kind IS DISTINCT FROM 'prospect' OR sample_prospect_state(v_prospect) IS DISTINCT FROM 'expired') THEN
      RAISE EXCEPTION 'This sample audit is not due for deletion.' USING ERRCODE = '42501';
    END IF;
  ELSE
    IF NOT EXISTS (SELECT 1 FROM "SamplePurge" d WHERE d.submission_id = NEW.submission_id AND d.stage = 'day30')
       AND sample_submission_converted(NEW.submission_id) IS NOT TRUE THEN
      RAISE EXCEPTION 'The 30-day deletion comes first.' USING ERRCODE = '42501';
    END IF;
    IF v_prospect IS NOT NULL AND v_kind IS DISTINCT FROM 'customer' THEN
      RAISE EXCEPTION 'This sample audit still has a prospect.' USING ERRCODE = '42501';
    END IF;
    IF NEW.customer_id IS DISTINCT FROM v_prospect THEN
      RAISE EXCEPTION 'The purge record must name the converted customer.' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER sample_purge_insert_guard BEFORE INSERT ON "SamplePurge"
  FOR EACH ROW EXECUTE FUNCTION sample_purge_insert_guard();

-- Proof rows never change and are never deleted.
CREATE TRIGGER sample_purge_immutable BEFORE UPDATE OR DELETE ON "SamplePurge"
  FOR EACH ROW EXECUTE FUNCTION sample_row_immutable();

-- ---------------------------------------------------------------------------------------------------
-- The triggers that refuse DELETE: each lets the purge through for its own prospect, in its own transaction
-- ---------------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.charge_allocation_before_delete()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $fn$
BEGIN
  -- A sample data purge deletes this prospect's rows in its own transaction (sample_purging). Nothing else may.
  IF TG_OP = 'DELETE' THEN
    IF public.sample_purging(OLD.customer_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'A charge allocation cannot be deleted.';
END;
$fn$;

CREATE OR REPLACE FUNCTION public.charge_line_before_delete()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $fn$
BEGIN
  -- A sample data purge deletes this prospect's rows in its own transaction (sample_purging). Nothing else may.
  IF TG_OP = 'DELETE' THEN
    IF public.sample_purging(OLD.customer_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'A charge line cannot be deleted.';
END;
$fn$;

CREATE OR REPLACE FUNCTION public.replaced_invoice_view_only()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $fn$
DECLARE
  v_invoice uuid;
BEGIN
  -- A sample data purge deletes this prospect's rows in its own transaction (sample_purging). Nothing else may.
  IF TG_OP = 'DELETE' THEN
    IF public.sample_purging(OLD.customer_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  IF TG_TABLE_NAME = 'Invoice' THEN
    v_invoice := OLD.id;
    IF NEW IS NOT DISTINCT FROM OLD THEN
      RETURN NEW;
    END IF;
  ELSIF TG_OP = 'DELETE' THEN
    v_invoice := OLD.invoice_id;
  ELSE
    v_invoice := NEW.invoice_id;
  END IF;
  IF invoice_replaced(v_invoice) IS NOT FALSE AND v_invoice IS NOT NULL THEN
    RAISE EXCEPTION 'This invoice was replaced by a new read. It is view-only.';
  END IF;
  -- Nested, not ANDed: PL/pgSQL resolves OLD.invoice_id before it evaluates the
  -- condition, and "Invoice" has no such column.
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME <> 'Invoice' THEN
    IF OLD.invoice_id IS DISTINCT FROM NEW.invoice_id AND invoice_replaced(OLD.invoice_id) IS NOT FALSE THEN
      RAISE EXCEPTION 'This invoice was replaced by a new read. It is view-only.';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.charge_line_link_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $fn$
BEGIN
  -- A sample data purge deletes this prospect's rows in its own transaction (sample_purging). Nothing else may.
  IF TG_OP = 'DELETE' THEN
    IF public.sample_purging(OLD.customer_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'A matching decision is kept.';
  END IF;
  IF OLD.ended_at IS NOT NULL OR NEW.ended_at IS NULL
     OR NEW.id IS DISTINCT FROM OLD.id OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
     OR NEW.charge_line_id IS DISTINCT FROM OLD.charge_line_id OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id
     OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.trip_id IS DISTINCT FROM OLD.trip_id
     OR NEW.allocation_id IS DISTINCT FROM OLD.allocation_id OR NEW.container_key IS DISTINCT FROM OLD.container_key
     OR NEW.line_revision IS DISTINCT FROM OLD.line_revision OR NEW.invoice_revision IS DISTINCT FROM OLD.invoice_revision
     OR NEW.reason IS DISTINCT FROM OLD.reason OR NEW.assessment IS DISTINCT FROM OLD.assessment
     OR NEW.decided_by_sub IS DISTINCT FROM OLD.decided_by_sub OR NEW.decided_by_name IS DISTINCT FROM OLD.decided_by_name
     OR NEW.decided_at IS DISTINCT FROM OLD.decided_at OR NEW.decided_event_id IS DISTINCT FROM OLD.decided_event_id
     OR NEW.supersedes_id IS DISTINCT FROM OLD.supersedes_id THEN
    RAISE EXCEPTION 'A matching decision is kept.';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.origin_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $fn$
BEGIN
  -- A sample data purge deletes this prospect's rows in its own transaction (sample_purging). Nothing else may.
  IF TG_OP = 'DELETE' THEN
    IF public.sample_purging(OLD.customer_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'Extraction origin rows cannot be changed.';
END;
$fn$;

CREATE OR REPLACE FUNCTION public.container_event_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $fn$
BEGIN
  -- A sample data purge deletes this prospect's rows in its own transaction (sample_purging). Nothing else may.
  IF TG_OP = 'DELETE' THEN
    IF public.sample_purging(OLD.customer_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'A saved container event cannot be edited.';
END;
$fn$;

CREATE OR REPLACE FUNCTION public.contract_row_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $fn$
BEGIN
  -- A sample data purge deletes this prospect's rows in its own transaction (sample_purging). Nothing else may.
  IF TG_OP = 'DELETE' THEN
    IF public.sample_purging(OLD.customer_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'A saved contract cannot be edited.';
END;
$fn$;

CREATE OR REPLACE FUNCTION public.contract_term_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $fn$
BEGIN
  -- A sample data purge deletes this prospect's rows in its own transaction (sample_purging). Nothing else may.
  IF TG_OP = 'DELETE' THEN
    IF public.sample_purging(OLD.customer_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'A saved contract term cannot be edited.';
END;
$fn$;

CREATE OR REPLACE FUNCTION public.document_conflict_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $fn$
BEGIN
  -- A sample data purge deletes this prospect's rows in its own transaction (sample_purging). Nothing else may.
  IF TG_OP = 'DELETE' THEN
    IF public.sample_purging(OLD.customer_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'A saved identity conflict cannot be edited.';
END;
$fn$;

CREATE OR REPLACE FUNCTION public.conflict_pick_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $fn$
BEGIN
  -- A sample data purge deletes this prospect's rows in its own transaction (sample_purging). Nothing else may.
  IF TG_OP = 'DELETE' THEN
    IF public.sample_purging(OLD.customer_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'A conflict pick cannot be changed.';
END;
$fn$;

CREATE OR REPLACE FUNCTION public.element_value_before_delete()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $fn$
BEGIN
  -- A sample data purge deletes this prospect's rows in its own transaction (sample_purging). Nothing else may.
  IF TG_OP = 'DELETE' THEN
    IF public.sample_purging(OLD.customer_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'An element cannot be deleted.';
END;
$fn$;

CREATE OR REPLACE FUNCTION public.header_field_event_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $fn$
BEGIN
  -- A sample data purge deletes this prospect's rows in its own transaction (sample_purging). Nothing else may.
  IF TG_OP = 'DELETE' THEN
    IF public.sample_purging(OLD.customer_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'A header record cannot be changed.';
END;
$fn$;

CREATE OR REPLACE FUNCTION public.invoice_reissue_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $fn$
BEGIN
  -- A sample data purge deletes this prospect's rows in its own transaction (sample_purging). Nothing else may.
  IF TG_OP = 'DELETE' THEN
    IF public.sample_purging(OLD.customer_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'A reissue link cannot be edited.';
END;
$fn$;

CREATE OR REPLACE FUNCTION public.invoice_set_aside_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $fn$
BEGIN
  -- A sample data purge deletes this prospect's rows in its own transaction (sample_purging). Nothing else may.
  IF TG_OP = 'DELETE' THEN
    IF public.sample_purging(OLD.customer_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'A set-aside decision is kept.';
  END IF;
  IF OLD.undone_at IS NOT NULL
     OR NEW.id IS DISTINCT FROM OLD.id OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
     OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.set_by_sub IS DISTINCT FROM OLD.set_by_sub OR NEW.set_by_name IS DISTINCT FROM OLD.set_by_name
     OR NEW.set_at IS DISTINCT FROM OLD.set_at OR NEW.set_event_id IS DISTINCT FROM OLD.set_event_id THEN
    RAISE EXCEPTION 'A set-aside decision is kept.';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.manual_entry_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $fn$
BEGIN
  -- A sample data purge deletes this prospect's rows in its own transaction (sample_purging). Nothing else may.
  IF TG_OP = 'DELETE' THEN
    IF public.sample_purging(OLD.customer_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'A manual entry record is kept as it was.';
END;
$fn$;

CREATE OR REPLACE FUNCTION public.manual_entry_run_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $fn$
BEGIN
  -- A sample data purge deletes this prospect's rows in its own transaction (sample_purging). Nothing else may.
  IF TG_OP = 'DELETE' THEN
    IF public.sample_purging(OLD.customer_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.document_id IS NOT NULL AND EXISTS (SELECT 1 FROM "ManualEntry" m WHERE m.document_id = NEW.document_id) THEN
      RAISE EXCEPTION 'This file is being entered by hand. It is not read again.';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.document_id IS NOT NULL AND EXISTS (SELECT 1 FROM "ManualEntry" m WHERE m.document_id = OLD.document_id) THEN
    RAISE EXCEPTION 'This file is being entered by hand. Its read is kept as it was.';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.review_time_append_only()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $fn$
BEGIN
  -- A sample data purge deletes this prospect's rows in its own transaction (sample_purging). Nothing else may.
  IF TG_OP = 'DELETE' THEN
    IF public.sample_purging(OLD.customer_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'Review time cannot be changed.';
END;
$fn$;

CREATE OR REPLACE FUNCTION public.sample_intake_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $fn$
DECLARE
  v_state text;
BEGIN
  -- A sample data purge deletes this prospect's rows in its own transaction (sample_purging). Nothing else may.
  IF TG_OP = 'DELETE' THEN
    IF public.sample_purging(OLD.customer_id) THEN
      RETURN OLD;
    END IF;
  END IF;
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

CREATE OR REPLACE FUNCTION public.sample_row_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $fn$
BEGIN
  -- The sample data purge, in its own transaction only: a prospect's link at day 30, a decision's free-text note
  -- at day 30 (nothing else on the row changes), and the decision itself at 12 months.
  IF TG_TABLE_NAME = 'SampleProspect' THEN
    IF TG_OP = 'DELETE' THEN
      IF public.sample_purging(OLD.customer_id) THEN
        RETURN OLD;
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME = 'SampleDecision' THEN
    IF TG_OP = 'DELETE' THEN
      IF public.sample_purging_submission(OLD.submission_id, 'month12') THEN
        RETURN OLD;
      END IF;
    ELSIF public.sample_purging_submission(OLD.submission_id, 'day30') THEN
      IF OLD.note IS NOT NULL AND OLD.note_deleted_at IS NULL AND NEW.note IS NULL AND NEW.note_deleted_at IS NOT NULL
         AND (to_jsonb(NEW) - 'note' - 'note_deleted_at') = (to_jsonb(OLD) - 'note' - 'note_deleted_at') THEN
        RETURN NEW;
      END IF;
    END IF;
  END IF;
  RAISE EXCEPTION '% rows cannot be changed or deleted.', TG_TABLE_NAME USING ERRCODE = '42501';
END
$fn$;


-- ---------------------------------------------------------------------------------------------------
-- No staff decision once a submission's day-30 step is done
-- ---------------------------------------------------------------------------------------------------

-- staff_sample_process and staff_sample_decline both lock the SampleSubmission row FOR UPDATE before they insert,
-- and sample_purge_finish locks it before it writes the proof row, so the two serialize: a decision made first is
-- purged with the rest (its note cleared), and one made after finds the committed proof row here and is refused.
-- A new decision never arrives with its note already marked deleted.
CREATE FUNCTION sample_decision_insert_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF NEW.note_deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'A new decision cannot have a deleted note.' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM "SamplePurge" g WHERE g.submission_id = NEW.submission_id AND g.stage = 'day30') THEN
    RAISE EXCEPTION 'This request''s files were deleted after 30 days. It can no longer be decided.' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER sample_decision_insert_guard BEFORE INSERT ON "SampleDecision"
  FOR EACH ROW EXECUTE FUNCTION sample_decision_insert_guard();

-- ---------------------------------------------------------------------------------------------------
-- A prospect never becomes a customer once its 30 days have passed
-- ---------------------------------------------------------------------------------------------------

-- Conversion (E3b) is the only change of kind, and it must finish before day 30. This guard refuses the change
-- once the prospect is no longer active, read on the wall clock while the UPDATE holds the Customer row. So once
-- the purge has seen a prospect as expired, no conversion can complete while the worker deletes its files, and
-- the purge never removes a customer's data. E3b relaxes only the last RAISE, for its own conversion function.
CREATE OR REPLACE FUNCTION customer_kind_guard() RETURNS trigger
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
    IF OLD.kind = 'prospect' AND sample_prospect_state(OLD.id) IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'This sample audit has expired. It can no longer become a customer.' USING ERRCODE = '55000';
    END IF;
    RAISE EXCEPTION 'A customer''s kind cannot change here.' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

-- ---------------------------------------------------------------------------------------------------
-- The tables a prospect's purge empties, in delete order, and the ones that must already be empty
-- ---------------------------------------------------------------------------------------------------

-- Every table with a customer_id is in exactly one of these two lists, or is SampleSubmission (kept until its
-- own 12 months). A test fails when a new table with a customer_id is in neither. One list serves the count, the
-- delete and that test. Leaves first: every foreign key here is RESTRICT.
CREATE FUNCTION sample_purge_tables() RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT ARRAY[
    'SampleIntake', 'DocumentConflict', 'ManualEntry', 'InvoiceReread', 'Finding', 'FindingStatus',
    'ChargeLineLink', 'ChargeAllocation', 'ContainerEvent', 'ContainerTrip', 'Shipment',
    'ChargeLineOrigin', 'ChargeLineVersion', 'ChargeLine', 'ElementValueOrigin', 'ElementValueVersion', 'ElementValue',
    'ElementConflictPick', 'HeaderFieldEvent', 'PageAcknowledgement', 'ReviewTime', 'InvoiceSetAside', 'InvoiceReissue',
    'ProcessingRun', 'Invoice', 'ContractTerm', 'ContractVersion', 'Contract', 'Biller', 'Document',
    'CustomerConfigVersion', 'AuditEvent', 'SampleProspect'
  ]::text[]
$fn$;

-- A prospect can never have rows here (E3a's prospect_refused triggers). If one ever does, its purge stops.
CREATE FUNCTION sample_purge_empty_tables() RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT ARRAY[
    'PortalUser', 'PortalUpload', 'LedgerEntry', 'FeeInvoice', 'Case', 'CaseLine', 'Submission',
    'FindingAuthorization', 'FindingSubmission', 'FindingDelivery', 'CarrierDisputeContact', 'DisputeCommunication',
    'DisputeDraftVersion', 'DisputeDraftFinding', 'DisputeDraftEvidence', 'DisputeDraftAttachment',
    'DisputeDraftAttachmentFinding', 'DisputeDraftEvent', 'Evidence', 'EvidenceTrip', 'InvoiceUnpaid', 'ReportExport',
    -- D3a-1 (20261219120000_dispute_representation): its writers lock a kind = 'customer' row, and prospect_refused
    -- guards every table. CarrierRepresentationEvidence.audit_customer_id is not counted here; its RESTRICT key
    -- stops the Customer delete, so a prospect with such a row fails its purge step and nothing is deleted.
    'CustomerLegalName', 'CustomerAuthorization', 'CustomerAuthorizationRevocation', 'DisputeApprover',
    'DisputeApproverRemoval', 'CarrierRepresentationEvidence', 'CarrierRepresentation'
  ]::text[]
$fn$;

-- ---------------------------------------------------------------------------------------------------
-- Deleting one prospect (no grants: called only from sample_purge_finish)
-- ---------------------------------------------------------------------------------------------------

-- Deletes every row of one expired prospect, its Customer row last, and checks each delete removed exactly the
-- rows the proof row counted. Refuses a customer, a prospect that is not expired, and any call that is not part of
-- a purge (no proof row from this transaction). Any refusal rolls back the whole step, proof row included.
CREATE FUNCTION sample_purge_prospect(p_customer uuid) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_kind text;
  v_counts jsonb;
  v_table text;
  v_rows bigint;
BEGIN
  SELECT kind INTO v_kind FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF v_kind IS NULL THEN
    RAISE EXCEPTION 'That prospect was not found.' USING ERRCODE = 'P0002';
  END IF;
  IF v_kind IS DISTINCT FROM 'prospect' THEN
    RAISE EXCEPTION 'A customer''s data is never deleted by the sample purge.' USING ERRCODE = '42501';
  END IF;
  IF sample_prospect_state(p_customer) IS DISTINCT FROM 'expired' THEN
    RAISE EXCEPTION 'This sample audit is not due for deletion.' USING ERRCODE = '42501';
  END IF;
  IF sample_purging(p_customer) IS NOT TRUE THEN
    RAISE EXCEPTION 'Only the sample data purge deletes a prospect.' USING ERRCODE = '42501';
  END IF;
  SELECT counts INTO v_counts FROM "SamplePurge"
  WHERE customer_id = p_customer AND stage = 'day30' AND purge_xid = pg_current_xact_id();

  FOREACH v_table IN ARRAY sample_purge_empty_tables() LOOP
    EXECUTE format('SELECT count(*) FROM %I WHERE customer_id = $1', v_table) INTO v_rows USING p_customer;
    IF v_rows <> 0 THEN
      RAISE EXCEPTION 'A sample audit prospect has % rows. Its deletion stopped.', v_table USING ERRCODE = '55000';
    END IF;
  END LOOP;

  FOREACH v_table IN ARRAY sample_purge_tables() LOOP
    EXECUTE format('DELETE FROM %I WHERE customer_id = $1', v_table) USING p_customer;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows IS DISTINCT FROM (v_counts->>v_table)::bigint THEN
      RAISE EXCEPTION 'The deletion of % did not match its count. Nothing was deleted.', v_table USING ERRCODE = '55000';
    END IF;
  END LOOP;
  DELETE FROM "Customer" WHERE id = p_customer;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'The prospect was not deleted.' USING ERRCODE = '55000';
  END IF;
END
$fn$;

-- ---------------------------------------------------------------------------------------------------
-- What is due, and doing one step (dd_app: the worker's hourly step and `pnpm dd samples purge`)
-- ---------------------------------------------------------------------------------------------------

-- The steps due now, oldest first, with the S3 prefixes the caller must empty first. Takes no id, so the caller
-- cannot choose what is deleted. A prospect is listed only after its Customer row is locked and read as expired:
-- a conversion in flight holds that row, so it is skipped this time and, once committed, never listed. After this
-- no conversion can complete (customer_kind_guard), so the files may be deleted outside any transaction.
CREATE FUNCTION sample_purge_targets() RETURNS TABLE (target_submission uuid, target_stage text, target_prefixes text[])
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT s.id, p.customer_id, COALESCE(s.finalized_at, s.created_at) + interval '30 days' AS due
    FROM "SampleSubmission" s
    LEFT JOIN "SampleProspect" p ON p.submission_id = s.id
    WHERE COALESCE(s.finalized_at, s.created_at) + interval '30 days' <= clock_timestamp()
      AND NOT EXISTS (SELECT 1 FROM "SamplePurge" g WHERE g.submission_id = s.id AND g.stage = 'day30')
      AND sample_submission_converted(s.id) IS FALSE
    ORDER BY due, s.id
  LOOP
    IF r.customer_id IS NOT NULL THEN
      PERFORM 1 FROM "Customer" c WHERE c.id = r.customer_id FOR SHARE SKIP LOCKED;
      IF NOT FOUND THEN
        CONTINUE;
      END IF;
      IF (SELECT kind FROM "Customer" WHERE id = r.customer_id) IS DISTINCT FROM 'prospect'
         OR sample_prospect_state(r.customer_id) IS DISTINCT FROM 'expired' THEN
        CONTINUE;
      END IF;
    END IF;
    target_submission := r.id;
    target_stage := 'day30';
    target_prefixes := ARRAY['samples/kept/' || r.id::text || '/'];
    RETURN NEXT;
  END LOOP;

  RETURN QUERY
  SELECT s.id, 'month12'::text, ARRAY[]::text[]
  FROM "SampleSubmission" s
  WHERE s.created_at + interval '12 months' <= clock_timestamp()
    AND NOT EXISTS (SELECT 1 FROM "SamplePurge" g WHERE g.submission_id = s.id AND g.stage = 'month12')
    AND (
      EXISTS (SELECT 1 FROM "SamplePurge" g WHERE g.submission_id = s.id AND g.stage = 'day30')
      OR sample_submission_converted(s.id) IS TRUE
    )
    AND NOT EXISTS (
      SELECT 1 FROM "SampleProspect" p JOIN "Customer" c ON c.id = p.customer_id
      WHERE p.submission_id = s.id AND c.kind = 'prospect'
    )
  ORDER BY s.created_at, s.id;
END
$fn$;

-- One step for one submission, after the caller has deleted every object version under p_cleared (which must be
-- exactly the prefixes sample_purge_targets listed). p_versions is how many versions that was, for the record.
-- All or nothing: the proof row, the deletes and the redaction commit together or not at all. Rerunning a step
-- that is done changes nothing and returns 'done'. Customer row first, then the submission, like conversion.
CREATE FUNCTION sample_purge_finish(p_submission uuid, p_stage text, p_cleared text[], p_versions integer) RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_prospect uuid;
  v_kind text;
  v_counts jsonb := '{}'::jsonb;
  v_table text;
  v_rows bigint;
  v_expected text[];
  v_converted boolean;
BEGIN
  IF p_stage IS NULL OR p_stage NOT IN ('day30', 'month12') THEN
    RAISE EXCEPTION 'Unknown purge step.' USING ERRCODE = '22023';
  END IF;
  IF p_versions IS NULL OR p_versions < 0 THEN
    RAISE EXCEPTION 'Say how many stored versions were deleted.' USING ERRCODE = '22023';
  END IF;
  SELECT customer_id INTO v_prospect FROM "SampleProspect" WHERE submission_id = p_submission;
  IF v_prospect IS NOT NULL THEN
    SELECT kind INTO v_kind FROM "Customer" WHERE id = v_prospect FOR UPDATE;
  END IF;
  PERFORM 1 FROM "SampleSubmission" WHERE id = p_submission FOR UPDATE;
  IF EXISTS (SELECT 1 FROM "SamplePurge" g WHERE g.submission_id = p_submission AND g.stage = p_stage) THEN
    RETURN 'done';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "SampleSubmission" WHERE id = p_submission) THEN
    RAISE EXCEPTION 'That sample audit request was not found.' USING ERRCODE = 'P0002';
  END IF;
  v_converted := sample_submission_converted(p_submission);

  IF p_stage = 'day30' THEN
    v_expected := ARRAY['samples/kept/' || p_submission::text || '/'];
    IF p_cleared IS NULL OR array_length(p_cleared, 1) IS DISTINCT FROM 1 OR p_cleared[1] IS DISTINCT FROM v_expected[1] THEN
      RAISE EXCEPTION 'Delete the stored files first.' USING ERRCODE = '22023';
    END IF;
    IF v_converted IS NOT FALSE THEN
      RAISE EXCEPTION 'A converted customer''s sample is not deleted at day 30.' USING ERRCODE = '42501';
    END IF;
    IF v_prospect IS NOT NULL THEN
      FOREACH v_table IN ARRAY sample_purge_tables() LOOP
        EXECUTE format('SELECT count(*) FROM %I WHERE customer_id = $1', v_table) INTO v_rows USING v_prospect;
        v_counts := v_counts || jsonb_build_object(v_table, v_rows);
      END LOOP;
      v_counts := v_counts || jsonb_build_object('Customer', 1);
    END IF;
    v_counts := v_counts || jsonb_build_object(
      's3_versions', p_versions,
      'decision_note', (SELECT count(*) FROM "SampleDecision" d WHERE d.submission_id = p_submission AND d.note IS NOT NULL)
    );
    -- The insert guard checks again that this step is due and names the right prospect.
    INSERT INTO "SamplePurge" (stage, submission_id, customer_id, counts)
    VALUES ('day30', p_submission, v_prospect, v_counts);
    IF v_prospect IS NOT NULL THEN
      PERFORM sample_purge_prospect(v_prospect);
    END IF;
    -- Staff may have written about the files in the note. The reason code and the repeat summary stay.
    UPDATE "SampleDecision" SET note = NULL, note_deleted_at = clock_timestamp()
    WHERE submission_id = p_submission AND note IS NOT NULL;
    RETURN 'purged';
  END IF;

  -- 12 months: the submission's personal details go.
  IF p_cleared IS NULL OR cardinality(p_cleared) <> 0 THEN
    RAISE EXCEPTION 'The 12-month step deletes no stored files.' USING ERRCODE = '22023';
  END IF;
  IF v_converted IS TRUE THEN
    v_counts := jsonb_build_object(
      'SampleSubmission_redacted', 1,
      'SampleFile_redacted', (SELECT count(*) FROM "SampleFile" WHERE submission_id = p_submission),
      'SampleDecision', (SELECT count(*) FROM "SampleDecision" WHERE submission_id = p_submission),
      's3_versions', p_versions
    );
    INSERT INTO "SamplePurge" (stage, submission_id, customer_id, counts)
    VALUES ('month12', p_submission, v_prospect, v_counts);
    UPDATE "SampleSubmission"
    SET email = NULL, contact_name = NULL, company = NULL, ip_hash = NULL, redacted_at = clock_timestamp()
    WHERE id = p_submission;
    UPDATE "SampleFile" SET file_name = NULL WHERE submission_id = p_submission;
    DELETE FROM "SampleDecision" WHERE submission_id = p_submission;
    RETURN 'purged';
  END IF;
  v_counts := jsonb_build_object(
    'SampleFile', (SELECT count(*) FROM "SampleFile" WHERE submission_id = p_submission),
    'SampleDecision', (SELECT count(*) FROM "SampleDecision" WHERE submission_id = p_submission),
    'SampleSubmission', 1,
    's3_versions', p_versions
  );
  INSERT INTO "SamplePurge" (stage, submission_id, customer_id, counts)
  VALUES ('month12', p_submission, NULL, v_counts);
  DELETE FROM "SampleFile" WHERE submission_id = p_submission;
  DELETE FROM "SampleDecision" WHERE submission_id = p_submission;
  DELETE FROM "SampleSubmission" WHERE id = p_submission;
  RETURN 'purged';
END
$fn$;

-- ---------------------------------------------------------------------------------------------------
-- Readers
-- ---------------------------------------------------------------------------------------------------

-- The earliest step not yet done: the date the staff Sample audits page shows. Past it by more than a day means
-- the purge is not running (the page then says the deletion is overdue).
CREATE OR REPLACE FUNCTION sample_purge_deadline() RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT min(due) FROM (
    SELECT COALESCE(s.finalized_at, s.created_at) + interval '30 days' AS due
    FROM "SampleSubmission" s
    WHERE NOT EXISTS (SELECT 1 FROM "SamplePurge" g WHERE g.submission_id = s.id AND g.stage = 'day30')
      AND sample_submission_converted(s.id) IS FALSE
    UNION ALL
    SELECT s.created_at + interval '12 months'
    FROM "SampleSubmission" s
    WHERE NOT EXISTS (SELECT 1 FROM "SamplePurge" g WHERE g.submission_id = s.id AND g.stage = 'month12')
  ) due
$fn$;

-- As before, plus: an accepted request whose prospect was deleted at day 30 reads expired, not waiting.
CREATE OR REPLACE FUNCTION sample_history_status(p_submission uuid) RETURNS text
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
    WHEN EXISTS (
      SELECT 1 FROM "SamplePurge" g WHERE g.submission_id = s.id AND g.stage = 'day30' AND g.customer_id IS NOT NULL
    ) THEN 'expired'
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

-- ---------------------------------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------------------------------

REVOKE ALL ON FUNCTION sample_decision_insert_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_purging(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_purging_submission(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_submission_converted(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_purge_due_at(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_purge_insert_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_purge_tables() FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_purge_empty_tables() FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_purge_prospect(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_purge_targets() FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_purge_finish(uuid, text, text[], integer) FROM PUBLIC;

-- The triggers above run as whoever deletes; they ask these two before refusing.
GRANT EXECUTE ON FUNCTION sample_purging(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION sample_purging_submission(uuid, text) TO dd_app;
-- The worker's hourly step and the CLI. Neither takes a customer id.
GRANT EXECUTE ON FUNCTION sample_purge_targets() TO dd_app;
GRANT EXECUTE ON FUNCTION sample_purge_finish(uuid, text, text[], integer) TO dd_app;
