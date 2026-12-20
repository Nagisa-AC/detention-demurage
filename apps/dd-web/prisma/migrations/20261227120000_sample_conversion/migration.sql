-- E3b-1b: a sample audit prospect becomes a customer, and the portal never counts money from a run made without
-- an authorization.
--
-- Conversion. Staff press "Make customer" on the Sample audits page (staff_sample_convert). The prospect is then
-- 'converting': every prospect write is refused except the conversion functions' own, and the worker claims
-- nothing else for it. The worker job has two parts:
--
--   1. Stage (state copying). Every file the prospect has (its documents at their kept versions, its sample report
--      files) is copied under samples/converting/<submission>/. Each copy has a SampleConversionCopy row, written
--      before anything is put in S3. Nothing leaves samples/, so a conversion that fails, is cancelled or runs into
--      day 30 leaves only objects the day-30 purge deletes (sample_purge_prefixes now lists that prefix).
--   2. Finish (sample_conversion_finish), one transaction under the Customer row lock, before day 30 on the wall
--      clock: the Customer becomes kind 'customer' with the staff's config id and name, its documents point at the
--      staged copies, each report gets a ReportExportLocation, links are revoked, the submission names the customer,
--      and the state is 'done'.
--
-- Then, for the customer it now is, the worker moves each staged copy to documents/<customer>/ or
-- reports/<customer>/ and repoints that one document or report (sample_conversion_moved), and finally deletes the
-- staged copies. S3 writes and a database commit cannot be one atomic step. Writing outside samples/ only after the
-- commit means a prospect never has a file in documents/ or reports/: the purge never needs to delete there. A move
-- that fails is retried; until it succeeds, readers use the staged copy, which nothing else deletes.
--
-- Authorization "on file" for a customer that came from a sample audit is now the D3a-1 authorization: its latest
-- CustomerAuthorization is current (customer_authorization_state). The config's authorization object is no longer read.
--
-- Portal money: a rules run made for a customer that came from a sample audit counts in the portal only when its
-- settings had an authorization (so no check-only carriers) and a CustomerAuthorization was recorded before it
-- started. A run made while the customer could not dispute never counts, even after an authorization arrives; the
-- next rules run does. Every other customer is unchanged.
--
-- Report files: report_export_file(export, ext) is the one place a report's stored key is read. It returns the
-- latest ReportExportLocation's key, else the export's own key, or NULL when the file is gone (a sample report that
-- expired before conversion). Every reader uses it.
--
-- Rollout: stop the worker, terraform apply (worker: put, read, list and delete under samples/converting/; dd-web:
-- read a staged copy at its version), apply this migration, merge, deploy the worker. In the window the old web build
-- has no "Make customer" button and reads report keys as before, which is right until a conversion runs; the old
-- worker never claims a conversion. Sorts after 20261226120000_dispute_packages.

-- ---------------------------------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------------------------------

-- One request to make a prospect a customer. manifest: the documents and reports it copies, fixed at request.
-- writer_xid: the transaction of the conversion function writing right now. Only conversion functions set it,
-- and dd_app cannot write this table, so sample_conversion_writing() cannot be forged.
CREATE TABLE "SampleConversion" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "customer_id" UUID NOT NULL,
  "submission_id" UUID NOT NULL,
  "display_name" TEXT NOT NULL,
  "config_id" TEXT NOT NULL,
  "agreement" TEXT NOT NULL,
  "requested_by" TEXT NOT NULL,
  "requested_by_name" TEXT NOT NULL,
  "requested_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
  "state" TEXT NOT NULL DEFAULT 'queued',
  "manifest" JSONB NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "lease_token" UUID,
  "leased_at" TIMESTAMPTZ(6),
  "error" TEXT,
  "ended_by" TEXT,
  "ended_by_name" TEXT,
  "finished_at" TIMESTAMPTZ(6),
  "moved_at" TIMESTAMPTZ(6),
  "staging_cleared_at" TIMESTAMPTZ(6),
  "writer_xid" xid8,
  CONSTRAINT "SampleConversion_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SampleConversion_state_check" CHECK ("state" IN ('queued', 'copying', 'done', 'failed', 'cancelled')),
  CONSTRAINT "SampleConversion_attempts_check" CHECK ("attempts" BETWEEN 0 AND 3),
  CONSTRAINT "SampleConversion_text_check" CHECK (
    length(btrim("display_name")) BETWEEN 1 AND 200
    AND "config_id" ~ '^[a-z][a-z0-9_]{1,62}$'
    AND length(btrim("agreement")) BETWEEN 1 AND 500
  ),
  CONSTRAINT "SampleConversion_done_check" CHECK (("state" = 'done') = ("finished_at" IS NOT NULL)),
  CONSTRAINT "SampleConversion_moved_check" CHECK ("moved_at" IS NULL OR "state" = 'done'),
  CONSTRAINT "SampleConversion_cleared_check" CHECK ("staging_cleared_at" IS NULL OR "moved_at" IS NOT NULL),
  CONSTRAINT "SampleConversion_ended_check" CHECK (
    ("state" = 'cancelled') = ("ended_by" IS NOT NULL AND "ended_by_name" IS NOT NULL)
  )
);

-- At most one open conversion per prospect.
CREATE UNIQUE INDEX "SampleConversion_open_key" ON "SampleConversion"("customer_id") WHERE "state" IN ('queued', 'copying');
CREATE INDEX "SampleConversion_customer_id_idx" ON "SampleConversion"("customer_id");
CREATE INDEX "SampleConversion_submission_idx" ON "SampleConversion"("submission_id");
CREATE INDEX "SampleConversion_queue_idx" ON "SampleConversion"("state", "requested_at");

ALTER TABLE "SampleConversion" ADD CONSTRAINT "SampleConversion_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "SampleConversion" ADD CONSTRAINT "SampleConversion_prospect_fkey"
  FOREIGN KEY ("submission_id") REFERENCES "SampleProspect"("submission_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- One file a conversion copies. Written before the staged copy is put in S3, so every object a conversion ever
-- wrote, or may have written, has a row. kind: document | report_pdf | report_csv. source_id: the Document or the
-- ReportExport. staged_version: the S3 version of the staged copy. missing_at: a sample report file that was
-- already gone (its 14-day lifecycle). moved_at: the copy now also exists at final_key, and the row it belongs to
-- points there. One row per conversion and file; a retried attempt reuses it.
CREATE TABLE "SampleConversionCopy" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "conversion_id" UUID NOT NULL,
  "customer_id" UUID NOT NULL,
  "kind" TEXT NOT NULL,
  "source_id" UUID NOT NULL,
  "source_key" TEXT NOT NULL,
  "source_version" TEXT,
  "stage_key" TEXT NOT NULL,
  "final_key" TEXT NOT NULL,
  "sha256" CHAR(64) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
  "staged_version" TEXT,
  "staged_at" TIMESTAMPTZ(6),
  "missing_at" TIMESTAMPTZ(6),
  "moved_at" TIMESTAMPTZ(6),
  CONSTRAINT "SampleConversionCopy_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SampleConversionCopy_kind_check" CHECK ("kind" IN ('document', 'report_pdf', 'report_csv')),
  CONSTRAINT "SampleConversionCopy_sha_check" CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "SampleConversionCopy_stage_check" CHECK ("stage_key" LIKE 'samples/converting/%'),
  CONSTRAINT "SampleConversionCopy_final_check" CHECK ("final_key" LIKE 'documents/%' OR "final_key" LIKE 'reports/%'),
  CONSTRAINT "SampleConversionCopy_staged_check" CHECK (
    ("staged_at" IS NULL) = ("staged_version" IS NULL)
    AND NOT ("staged_at" IS NOT NULL AND "missing_at" IS NOT NULL)
    AND ("missing_at" IS NULL OR "kind" <> 'document')
    AND ("moved_at" IS NULL OR "staged_at" IS NOT NULL)
  )
);

CREATE UNIQUE INDEX "SampleConversionCopy_file_key" ON "SampleConversionCopy"("conversion_id", "kind", "source_id");
CREATE INDEX "SampleConversionCopy_customer_id_idx" ON "SampleConversionCopy"("customer_id");

ALTER TABLE "SampleConversionCopy" ADD CONSTRAINT "SampleConversionCopy_conversion_id_fkey"
  FOREIGN KEY ("conversion_id") REFERENCES "SampleConversion"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "SampleConversionCopy" ADD CONSTRAINT "SampleConversionCopy_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Where a report's files are now. ReportExport stays append-only; the latest row here wins. Written only by the
-- conversion: at finish (the staged copies, or expired when the sample report file was already gone) and after each
-- move (reports/<customer>/). A prospect never has one: they are written once the Customer row is a customer.
CREATE TABLE "ReportExportLocation" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "report_export_id" UUID NOT NULL,
  "customer_id" UUID NOT NULL,
  "conversion_id" UUID NOT NULL,
  "pdf_key" TEXT,
  "csv_key" TEXT,
  "expired" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
  "sequence" BIGSERIAL NOT NULL,
  CONSTRAINT "ReportExportLocation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ReportExportLocation_keys_check" CHECK (
    ("expired" AND "pdf_key" IS NULL AND "csv_key" IS NULL)
    OR (NOT "expired" AND "pdf_key" IS NOT NULL AND "csv_key" IS NOT NULL)
  )
);

CREATE INDEX "ReportExportLocation_export_idx" ON "ReportExportLocation"("report_export_id", "sequence");
CREATE INDEX "ReportExportLocation_customer_id_idx" ON "ReportExportLocation"("customer_id");

ALTER TABLE "ReportExportLocation" ADD CONSTRAINT "ReportExportLocation_report_export_id_fkey"
  FOREIGN KEY ("report_export_id") REFERENCES "ReportExport"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ReportExportLocation" ADD CONSTRAINT "ReportExportLocation_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ReportExportLocation" ADD CONSTRAINT "ReportExportLocation_conversion_id_fkey"
  FOREIGN KEY ("conversion_id") REFERENCES "SampleConversion"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- A conversion revokes the live report link.
ALTER TABLE "SampleReportLink" DROP CONSTRAINT "SampleReportLink_revoked_check";
ALTER TABLE "SampleReportLink" ADD CONSTRAINT "SampleReportLink_revoked_check" CHECK (
  ("revoked_at" IS NULL AND "revoked_by" IS NULL AND "revoked_by_name" IS NULL AND "revoke_reason" IS NULL)
  OR ("revoked_at" IS NOT NULL AND "revoked_by" IS NOT NULL AND "revoked_by_name" IS NOT NULL
      AND "revoke_reason" IN ('staff', 'replaced', 'converted'))
);

ALTER TABLE "SampleConversion" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SampleConversionCopy" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ReportExportLocation" ENABLE ROW LEVEL SECURITY;
CREATE POLICY dd_app_read ON "SampleConversion" FOR SELECT TO dd_app USING (true);
CREATE POLICY dd_app_read ON "SampleConversionCopy" FOR SELECT TO dd_app USING (true);
CREATE POLICY dd_app_read ON "ReportExportLocation" FOR SELECT TO dd_app USING (true);

REVOKE ALL ON TABLE "SampleConversion" FROM PUBLIC, dd_app, dd_portal, dd_portal_reader;
REVOKE ALL ON TABLE "SampleConversionCopy" FROM PUBLIC, dd_app, dd_portal, dd_portal_reader;
REVOKE ALL ON TABLE "ReportExportLocation" FROM PUBLIC, dd_app, dd_portal, dd_portal_reader;
GRANT SELECT ON TABLE "SampleConversion" TO dd_app;
GRANT SELECT ON TABLE "SampleConversionCopy" TO dd_app;
GRANT SELECT ON TABLE "ReportExportLocation" TO dd_app;
REVOKE ALL ON SEQUENCE "ReportExportLocation_sequence_seq" FROM PUBLIC, dd_app, dd_portal, dd_portal_reader;

-- ---------------------------------------------------------------------------------------------------
-- Who may write: the conversion functions, in their own transaction
-- ---------------------------------------------------------------------------------------------------

-- True only inside a conversion function's transaction for this customer: the function marks its conversion row
-- with the current transaction id first. A transaction id is never reused, so a committed mark unlocks nothing.
CREATE FUNCTION sample_conversion_writing(p_customer uuid) RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM "SampleConversion" v
    WHERE p_customer IS NOT NULL AND v.customer_id = p_customer AND v.writer_xid = pg_current_xact_id()
  )
$fn$;

-- The three tables change only through the conversion functions, or the purge of this exact prospect.
CREATE FUNCTION sample_conversion_row_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF public.sample_purging(OLD.customer_id) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION '% rows cannot be deleted.', TG_TABLE_NAME USING ERRCODE = '42501';
  END IF;
  -- A conversion function marks its own row with the current transaction (writer_xid) in the same statement that
  -- changes it; dd_app cannot write these tables at all, so only those functions can.
  -- (NEW.writer_xid is read only for SampleConversion: the other two tables have no such column.)
  IF TG_TABLE_NAME = 'SampleConversion' THEN
    IF (NEW.writer_xid = pg_current_xact_id()) IS NOT TRUE THEN
      RAISE EXCEPTION '% rows change only through the conversion.', TG_TABLE_NAME USING ERRCODE = '42501';
    END IF;
  ELSIF public.sample_conversion_writing(NEW.customer_id) IS NOT TRUE THEN
    RAISE EXCEPTION '% rows change only through the conversion.', TG_TABLE_NAME USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF TG_TABLE_NAME = 'ReportExportLocation' THEN
      RAISE EXCEPTION 'ReportExportLocation rows cannot be changed.' USING ERRCODE = '42501';
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.customer_id IS DISTINCT FROM OLD.customer_id THEN
      RAISE EXCEPTION '% rows keep their id and customer.', TG_TABLE_NAME USING ERRCODE = '42501';
    END IF;
    IF TG_TABLE_NAME = 'SampleConversionCopy'
       AND (to_jsonb(NEW) - ARRAY['staged_version', 'staged_at', 'missing_at', 'moved_at'])
           IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['staged_version', 'staged_at', 'missing_at', 'moved_at']) THEN
      RAISE EXCEPTION 'A conversion copy keeps its keys.' USING ERRCODE = '42501';
    END IF;
    IF TG_TABLE_NAME = 'SampleConversion'
       AND (to_jsonb(NEW) - ARRAY['state', 'attempts', 'lease_token', 'leased_at', 'error', 'ended_by', 'ended_by_name',
                                  'finished_at', 'moved_at', 'staging_cleared_at', 'writer_xid'])
           IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['state', 'attempts', 'lease_token', 'leased_at', 'error', 'ended_by',
                                                   'ended_by_name', 'finished_at', 'moved_at', 'staging_cleared_at', 'writer_xid']) THEN
      RAISE EXCEPTION 'A conversion keeps what staff asked for.' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

-- The conversion row itself is inserted by staff_sample_convert, which marks it in the same statement.
CREATE TRIGGER sample_conversion_row_guard BEFORE INSERT OR UPDATE OR DELETE ON "SampleConversion"
  FOR EACH ROW EXECUTE FUNCTION sample_conversion_row_guard();
CREATE TRIGGER sample_conversion_row_guard BEFORE INSERT OR UPDATE OR DELETE ON "SampleConversionCopy"
  FOR EACH ROW EXECUTE FUNCTION sample_conversion_row_guard();
CREATE TRIGGER sample_conversion_row_guard BEFORE INSERT OR UPDATE OR DELETE ON "ReportExportLocation"
  FOR EACH ROW EXECUTE FUNCTION sample_conversion_row_guard();
-- A location exists only for a customer: the conversion writes it after the kind change, in the same transaction.
CREATE TRIGGER prospect_refused BEFORE INSERT ON "ReportExportLocation"
  FOR EACH ROW EXECUTE FUNCTION prospect_refused('report locations');

-- ---------------------------------------------------------------------------------------------------
-- The prospect state gains 'converting'
-- ---------------------------------------------------------------------------------------------------

-- As before, plus 'converting': a prospect before day 30 with a queued or copying conversion. Day 30 still wins:
-- past it a prospect is 'expired' whatever its conversion says, and the purge goes ahead.
CREATE OR REPLACE FUNCTION sample_prospect_state(p_customer uuid) RETURNS text
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT CASE
    WHEN c.id IS NULL THEN NULL
    WHEN c.kind = 'customer' AND p.customer_id IS NOT NULL THEN 'converted'
    WHEN c.kind = 'customer' THEN 'customer'
    WHEN (s.finalized_at + interval '30 days' > clock_timestamp()) IS NOT TRUE THEN 'expired'
    WHEN EXISTS (SELECT 1 FROM "SampleConversion" v WHERE v.customer_id = c.id AND v.state IN ('queued', 'copying')) THEN 'converting'
    ELSE 'active'
  END
  FROM (SELECT p_customer AS id) AS want
  LEFT JOIN "Customer" c ON c.id = want.id
  LEFT JOIN "SampleProspect" p ON p.customer_id = c.id
  LEFT JOIN "SampleSubmission" s ON s.id = p.submission_id
$fn$;

-- As before, plus: a converting prospect changes only through its own conversion.
CREATE OR REPLACE FUNCTION prospect_write_guard() RETURNS trigger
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
  IF v_state = 'converting' THEN
    IF sample_conversion_writing(v_customer) IS TRUE THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'This sample audit is becoming a customer. Wait for that to finish, or cancel it.' USING ERRCODE = '55000';
  END IF;
  RAISE EXCEPTION 'This sample audit has expired. Its files and data are no longer used.' USING ERRCODE = '55000';
END
$fn$;

-- The change of kind: only the conversion's finish, and only before day 30 on the wall clock while the UPDATE holds
-- the Customer row (sample_prospect_state reads clock_timestamp()). The purge lists a prospect only once it reads it
-- as expired under that same row, so the two never overlap.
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
    IF OLD.kind = 'prospect' AND sample_prospect_state(OLD.id) IS DISTINCT FROM 'active'
       AND sample_prospect_state(OLD.id) IS DISTINCT FROM 'converting' THEN
      RAISE EXCEPTION 'This sample audit has expired. It can no longer become a customer.' USING ERRCODE = '55000';
    END IF;
    IF OLD.kind = 'prospect' AND NEW.kind = 'customer' AND sample_prospect_state(OLD.id) = 'converting'
       AND sample_conversion_writing(OLD.id) IS TRUE THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'A customer''s kind cannot change here.' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

-- As before, plus the conversion: in its finish a prospect's document moves from its kept file to the staged copy
-- of the same bytes, and after it from the staged copy to documents/<customer>/<sha256>.pdf. A customer's document is
-- under samples/ only as its own conversion's staged copy.
CREATE OR REPLACE FUNCTION document_sample_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_kind text;
  v_converting boolean;
BEGIN
  SELECT kind INTO v_kind FROM "Customer" WHERE id = NEW.customer_id;
  v_converting := TG_OP = 'UPDATE' AND sample_conversion_writing(NEW.customer_id) IS TRUE;
  IF v_converting THEN
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.customer_id IS DISTINCT FROM OLD.customer_id OR NEW.sha256 IS DISTINCT FROM OLD.sha256
       OR NOT EXISTS (
         SELECT 1 FROM "SampleConversionCopy" k
         JOIN "SampleConversion" v ON v.id = k.conversion_id
         WHERE k.customer_id = NEW.customer_id AND k.kind = 'document' AND k.source_id = NEW.id AND k.sha256 = NEW.sha256
           AND v.writer_xid = pg_current_xact_id()
           AND (
             (NEW.storage_key = k.stage_key AND NEW.storage_version = k.staged_version)
             OR (NEW.storage_key = k.final_key AND NEW.storage_version IS NULL)
           )
       ) THEN
      RAISE EXCEPTION 'A conversion moves a document only to its own copy.' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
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
  ELSIF NEW.storage_key LIKE 'samples/%' AND NOT (
    TG_OP = 'UPDATE' AND NEW.storage_key IS NOT DISTINCT FROM OLD.storage_key AND NEW.storage_version IS NOT DISTINCT FROM OLD.storage_version
    AND OLD.storage_key LIKE 'samples/converting/%'
  ) THEN
    RAISE EXCEPTION 'A customer document is never stored under samples/.' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.storage_key IS DISTINCT FROM OLD.storage_key OR NEW.storage_version IS DISTINCT FROM OLD.storage_version)
     AND OLD.storage_version IS NOT NULL THEN
    RAISE EXCEPTION 'A sample document''s stored file cannot change here.' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

-- ---------------------------------------------------------------------------------------------------
-- Authorization on file: the D3a-1 authorization, current now
-- ---------------------------------------------------------------------------------------------------

-- True when the customer's latest authorization is current on the wall clock (stored, signed, in its dates, not
-- revoked, signed under the verified legal name). A prospect never has one.
CREATE FUNCTION sample_customer_authorized(p_customer uuid) RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT (customer_authorization_state(p_customer, clock_timestamp())->>'state' = 'current') IS TRUE
$fn$;

-- A prospect never may dispute. A customer that came from a sample audit may only while its authorization is
-- current. Every other customer is unchanged.
CREATE OR REPLACE FUNCTION customer_may_dispute(p_customer uuid) RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT c.kind = 'customer'
         AND (
           NOT EXISTS (SELECT 1 FROM "SampleProspect" p WHERE p.customer_id = c.id)
           OR sample_customer_authorized(c.id)
         )
  FROM "Customer" c WHERE c.id = p_customer
$fn$;

-- ---------------------------------------------------------------------------------------------------
-- Portal money: never from a run made without an authorization
-- ---------------------------------------------------------------------------------------------------

-- True when money from this rules run may count in the portal. Always true for a customer that did not come from a
-- sample audit. For one that did: the settings the run used had an authorization and no check-only carriers, and a
-- signed authorization was recorded before the run started. NULL and missing rows read false.
CREATE FUNCTION portal_run_counts_money(p_customer uuid, p_run uuid) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM "SampleProspect" p WHERE p.customer_id = p_customer) THEN true
    ELSE COALESCE((
      SELECT (c.kind = 'customer'
              AND jsonb_typeof(cv.config->'authorization') = 'object'
              AND COALESCE(cv.config->'audit_parties', '[]'::jsonb) IN ('[]'::jsonb, 'null'::jsonb)
              AND EXISTS (
                SELECT 1 FROM "CustomerAuthorization" a
                WHERE a.customer_id = p_customer AND a.recorded_at <= r.started_at
              )) IS TRUE
      FROM "ProcessingRun" r
      JOIN "Customer" c ON c.id = r.customer_id
      JOIN "CustomerConfigVersion" cv
        ON cv.customer_id = r.customer_id AND cv.version::text = r.page_records->>'settings_version'
      WHERE r.id = p_run AND r.customer_id = p_customer AND r.kind = 'rules'
    ), false)
  END
$fn$;

GRANT CREATE ON SCHEMA public TO dd_portal_reader;

-- As before (20261212140000_portal_money_statuses), plus the run must be one whose money may count.
CREATE OR REPLACE FUNCTION portal_finding_counts(p_customer uuid, p_finding uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT EXISTS (
    SELECT 1
    FROM "Finding" f
    JOIN "ProcessingRun" r ON r.id = f.processing_run_id AND r.customer_id = f.customer_id
    CROSS JOIN LATERAL (SELECT portal_run_item(r.page_records, f.convention, f.invoice_id) AS item) listed
    WHERE f.id = p_finding
      AND f.customer_id = p_customer
      AND portal_run_published(p_customer, r.id)
      AND portal_run_counts_money(p_customer, r.id)
      AND f.convention IN ('day0', 'day1')
      AND (r.page_records->>'time_limit_policy' IS NULL OR f.time_limit IN ('open', 'contract'))
      AND listed.item IS NOT NULL
      AND (listed.item->>'do_not_pursue' IS DISTINCT FROM 'true') IS TRUE
      AND COALESCE(listed.item->>'superseded_by', '') = ''
  );
$fn$;

-- ---------------------------------------------------------------------------------------------------
-- Report files
-- ---------------------------------------------------------------------------------------------------

-- The stored key of one report file ('pdf' or 'csv'): the latest location the conversion recorded, else the
-- export's own key. NULL when the file is gone (expired before conversion) or the export is unknown.
CREATE FUNCTION report_export_file(p_export uuid, p_ext text) RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT CASE
    WHEN p_ext NOT IN ('pdf', 'csv') THEN NULL
    WHEN loc.id IS NOT NULL AND loc.expired THEN NULL
    WHEN loc.id IS NOT NULL THEN CASE p_ext WHEN 'pdf' THEN loc.pdf_key ELSE loc.csv_key END
    ELSE CASE p_ext WHEN 'pdf' THEN e.pdf_key ELSE e.csv_key END
  END
  FROM "ReportExport" e
  LEFT JOIN LATERAL (
    SELECT l.* FROM "ReportExportLocation" l
    WHERE l.report_export_id = e.id
    ORDER BY l.sequence DESC
    LIMIT 1
  ) loc ON true
  WHERE e.id = p_export
$fn$;

-- As before (20261207120000_portal_report_rules_run), with two changes: the keys come from report_export_file, and a
-- report is listed only when its files are under reports/ (a converted customer's report waits until it is moved)
-- and its rules run may count money (a sample report shows check-only carriers as potential overcharges; it never
-- reaches the portal).
CREATE OR REPLACE FUNCTION portal_report_rows()
RETURNS TABLE (
  report_number text,
  issued_on date,
  total_amount numeric,
  currency text,
  storage_key text,
  csv_key text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN QUERY
  SELECT re.report_number::text,
         (re.created_at AT TIME ZONE 'America/New_York')::date,
         (total.item->>'amount')::numeric,
         (total.item->>'currency')::text,
         files.pdf_key,
         files.csv_key
  FROM "ReportExport" re
  CROSS JOIN LATERAL (
    SELECT report_export_file(re.id, 'pdf') AS pdf_key, report_export_file(re.id, 'csv') AS csv_key
  ) files
  JOIN "ProcessingRun" named
    ON named.id = re.processing_run_id
   AND named.customer_id = re.customer_id
  JOIN "ProcessingRun" rules
    ON rules.customer_id = re.customer_id
   AND rules.kind = 'rules'
   AND rules.id::text = CASE named.kind
                          WHEN 'rules' THEN named.id::text
                          WHEN 'report' THEN named.page_records->>'rules_run_id'
                        END
  JOIN LATERAL (
    SELECT item
    FROM jsonb_array_elements(COALESCE(rules.page_records->'total_disputable'->re.convention, '[]'::jsonb)) AS item
    WHERE item->>'amount' ~ '^[0-9]+(\.[0-9]+)?$'
      AND item->>'currency' ~ '^[A-Z]{3}$'
    ORDER BY item->>'currency'
    LIMIT 1
  ) AS total ON true
  WHERE rules.finished_at IS NOT NULL
    AND jsonb_typeof(rules.page_records) = 'object'
    AND (rules.page_records->>'failed' IS DISTINCT FROM 'true') IS TRUE
    AND (rules.page_records->>'money_policy' = 'money-v1') IS TRUE
    AND (files.pdf_key LIKE 'reports/%') IS TRUE
    AND (files.csv_key LIKE 'reports/%') IS TRUE
    AND portal_run_counts_money(re.customer_id, rules.id) IS TRUE
    AND EXISTS (
      SELECT 1 FROM "AuditEvent" e
      WHERE e.customer_id = rules.customer_id
        AND e.action = 'results_published'
        AND e.payload->>'processing_run_id' = rules.id::text
    )
  ORDER BY re.report_number;
END
$fn$;

REVOKE CREATE ON SCHEMA public FROM dd_portal_reader;

-- The sample report link reads the file through report_export_file too. A prospect has no location rows, so this is
-- the export's own key, under samples/reports/<customer>/ as before.
CREATE OR REPLACE FUNCTION portal_sample_report_open(p_token_hash bytea, p_ip_hash text) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_link record;
  v_export record;
  v_key text;
  v_company text;
  v_until timestamptz;
BEGIN
  IF p_ip_hash IS NULL OR p_ip_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'An IP hash is required.' USING ERRCODE = '22023';
  END IF;
  -- Serialize this IP's attempts, so concurrent requests cannot all slip under a limit.
  PERFORM pg_advisory_xact_lock(hashtext('dd-sample-report-ip'), hashtext(p_ip_hash));
  IF (SELECT count(*) FROM "SampleReportOpen"
      WHERE ip_hash = p_ip_hash AND outcome = 'refused' AND at > v_now - interval '1 hour') >= 10
     OR (SELECT count(*) FROM "SampleReportOpen"
         WHERE ip_hash = p_ip_hash AND outcome = 'opened' AND at > v_now - interval '1 hour') >= 60 THEN
    INSERT INTO "SampleReportOpen" (link_id, customer_id, ip_hash, outcome) VALUES (NULL, NULL, p_ip_hash, 'limited');
    RETURN jsonb_build_object('outcome', 'limited');
  END IF;

  -- A NULL or malformed hash matches no row (token_hash is always 32 bytes).
  SELECT * INTO v_link FROM "SampleReportLink" WHERE token_hash = p_token_hash;
  IF v_link.id IS NOT NULL THEN
    -- The purge holds the Customer row while it deletes a prospect. Wait for it, then read the link again: a
    -- purged link is gone, and the attempt is recorded like any unknown token.
    PERFORM 1 FROM "Customer" WHERE id = v_link.customer_id FOR SHARE;
    SELECT * INTO v_link FROM "SampleReportLink" WHERE token_hash = p_token_hash;
  END IF;
  IF v_link.id IS NULL THEN
    INSERT INTO "SampleReportOpen" (link_id, customer_id, ip_hash, outcome) VALUES (NULL, NULL, p_ip_hash, 'refused');
    RETURN jsonb_build_object('outcome', 'refused');
  END IF;

  SELECT e.id, e.customer_id, e.report_number INTO v_export
  FROM "ReportExport" e WHERE e.id = v_link.report_export_id;
  v_key := report_export_file(v_link.report_export_id, 'pdf');
  SELECT s.company INTO v_company FROM "SampleSubmission" s WHERE s.id = v_link.submission_id;
  -- The stored expiry is not trusted alone: it is computed again from the submission and the report.
  v_until := sample_report_link_until(v_link.report_export_id);
  IF (v_link.revoked_at IS NULL) IS NOT TRUE
     OR (v_link.expires_at > v_now) IS NOT TRUE
     OR (v_until > v_now) IS NOT TRUE
     OR (sample_prospect_state(v_link.customer_id) = 'active') IS NOT TRUE
     OR (v_export.customer_id = v_link.customer_id) IS NOT TRUE
     OR (v_key = 'samples/reports/' || v_link.customer_id::text || '/' || v_export.id::text || '.pdf') IS NOT TRUE
     OR (v_company IS NOT NULL) IS NOT TRUE THEN
    INSERT INTO "SampleReportOpen" (link_id, customer_id, ip_hash, outcome) VALUES (v_link.id, v_link.customer_id, p_ip_hash, 'refused');
    RETURN jsonb_build_object('outcome', 'refused');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('dd-sample-report-link'), hashtext(v_link.id::text));
  IF (SELECT count(*) FROM "SampleReportOpen"
      WHERE link_id = v_link.id AND outcome = 'opened' AND at > v_now - interval '24 hours') >= 100 THEN
    INSERT INTO "SampleReportOpen" (link_id, customer_id, ip_hash, outcome) VALUES (v_link.id, v_link.customer_id, p_ip_hash, 'limited');
    RETURN jsonb_build_object('outcome', 'limited');
  END IF;
  INSERT INTO "SampleReportOpen" (link_id, customer_id, ip_hash, outcome) VALUES (v_link.id, v_link.customer_id, p_ip_hash, 'opened');
  RETURN jsonb_build_object('outcome', 'opened', 'key', v_key, 'company', v_company, 'report_number', v_export.report_number);
END
$fn$;

-- As before (20261221120000_sample_report_link), with the report's key read through report_export_file.
CREATE OR REPLACE FUNCTION staff_sample_report_link(p_submission uuid, p_sub text, p_name text, p_recipient text, p_token_hash bytea)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_customer uuid;
  v_email text;
  v_export record;
  v_until timestamptz;
  v_id uuid;
BEGIN
  IF p_sub IS NULL OR btrim(p_sub) = '' OR p_name IS NULL OR btrim(p_name) = '' THEN
    RAISE EXCEPTION 'Sign in again to share a sample report.' USING ERRCODE = '22023';
  END IF;
  IF p_token_hash IS NULL OR octet_length(p_token_hash) <> 32 THEN
    RAISE EXCEPTION 'The link could not be made. Try again.' USING ERRCODE = '22023';
  END IF;
  v_customer := sample_report_prospect(p_submission);
  SELECT email INTO v_email FROM "SampleSubmission" WHERE id = p_submission;
  IF (lower(btrim(p_recipient)) = lower(v_email)) IS NOT TRUE THEN
    RAISE EXCEPTION 'The requester''s email is not the one this page showed. Reload the page.' USING ERRCODE = '22023';
  END IF;
  SELECT e.id, report_export_file(e.id, 'pdf') AS pdf_key INTO v_export
  FROM "ReportExport" e
  WHERE e.customer_id = v_customer
  ORDER BY e.created_at DESC, e.sequence DESC
  LIMIT 1;
  IF v_export.id IS NULL THEN
    RAISE EXCEPTION 'Build the sample report first.' USING ERRCODE = '55000';
  END IF;
  IF (v_export.pdf_key = 'samples/reports/' || v_customer::text || '/' || v_export.id::text || '.pdf') IS NOT TRUE THEN
    RAISE EXCEPTION 'This report cannot be shared.' USING ERRCODE = '55000';
  END IF;
  v_until := sample_report_link_until(v_export.id);
  IF (v_until > clock_timestamp()) IS NOT TRUE THEN
    RAISE EXCEPTION 'This report is too old to share.' USING ERRCODE = '55000';
  END IF;
  UPDATE "SampleReportLink"
  SET revoked_by = p_sub, revoked_by_name = p_name, revoked_at = clock_timestamp(), revoke_reason = 'replaced'
  WHERE customer_id = v_customer AND revoked_at IS NULL;
  INSERT INTO "SampleReportLink" (customer_id, submission_id, report_export_id, token_hash,
                                  created_by, created_by_name, expires_at)
  VALUES (v_customer, p_submission, v_export.id, p_token_hash, p_sub, p_name, v_until)
  RETURNING id INTO v_id;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (v_customer, p_name, 'sample_report_link_created',
          jsonb_build_object('link_id', v_id, 'report_export_id', v_export.id, 'expires_at', v_until));
  RETURN v_id;
END
$fn$;

-- ---------------------------------------------------------------------------------------------------
-- Conversion: what it copies
-- ---------------------------------------------------------------------------------------------------

-- The documents and reports a prospect has now, in a fixed order. Stored at request and rebuilt at finish: the
-- finish refuses unless the two are equal, so nothing the prospect gained or lost in between is left behind.
CREATE FUNCTION sample_conversion_manifest(p_customer uuid) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT jsonb_build_object(
    'documents', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', d.id, 'key', d.storage_key, 'version', d.storage_version, 'sha256', d.sha256)
                       ORDER BY d.id)
      FROM "Document" d WHERE d.customer_id = p_customer
    ), '[]'::jsonb),
    'reports', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', e.id, 'pdf_key', e.pdf_key, 'csv_key', e.csv_key,
                                          'pdf_sha256', e.pdf_sha256, 'csv_sha256', e.csv_sha256)
                       ORDER BY e.id)
      FROM "ReportExport" e WHERE e.customer_id = p_customer
    ), '[]'::jsonb)
  )
$fn$;

-- The S3 key a conversion stages a file at, and the key it is finally moved to.
CREATE FUNCTION sample_conversion_keys(p_submission uuid, p_customer uuid, p_kind text, p_source uuid, p_sha256 text)
RETURNS TABLE (stage_key text, final_key text)
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT CASE p_kind
           WHEN 'document' THEN 'samples/converting/' || p_submission::text || '/documents/' || p_sha256 || '.pdf'
           WHEN 'report_pdf' THEN 'samples/converting/' || p_submission::text || '/reports/' || p_source::text || '.pdf'
           WHEN 'report_csv' THEN 'samples/converting/' || p_submission::text || '/reports/' || p_source::text || '.csv'
         END,
         CASE p_kind
           WHEN 'document' THEN 'documents/' || p_customer::text || '/' || p_sha256 || '.pdf'
           WHEN 'report_pdf' THEN 'reports/' || p_customer::text || '/' || p_source::text || '.pdf'
           WHEN 'report_csv' THEN 'reports/' || p_customer::text || '/' || p_source::text || '.csv'
         END
$fn$;

-- ---------------------------------------------------------------------------------------------------
-- Conversion: staff
-- ---------------------------------------------------------------------------------------------------

-- Lock order everywhere below: the Customer row FOR UPDATE, then the SampleSubmission row, then SampleConversion.
-- That is the order prospect_write_guard (FOR SHARE on Customer), staff_sample_process and the purge already use.

-- Staff: "Make customer". Refuses unless the prospect is active, it is day 26 or earlier on the wall clock, nothing
-- is still being read, checked or built, and no other conversion is open. Returns the conversion id.
CREATE FUNCTION staff_sample_convert(
  p_submission uuid, p_sub text, p_name text, p_display_name text, p_config_id text, p_agreement text, p_agreed boolean
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_customer uuid;
  v_finalized timestamptz;
  v_id uuid;
  v_name text := btrim(coalesce(p_display_name, ''));
  v_config text := btrim(coalesce(p_config_id, ''));
  v_agreement text := btrim(coalesce(p_agreement, ''));
BEGIN
  IF length(btrim(coalesce(p_sub, ''))) NOT BETWEEN 1 AND 200 OR length(btrim(coalesce(p_name, ''))) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'Sign in again.' USING ERRCODE = '22023';
  END IF;
  IF p_agreed IS NOT TRUE THEN
    RAISE EXCEPTION 'Confirm that the prospect agreed to become a customer.' USING ERRCODE = '22023';
  END IF;
  IF length(v_name) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'Enter the customer''s name.' USING ERRCODE = '22023';
  END IF;
  IF v_config !~ '^[a-z][a-z0-9_]{1,62}$' THEN
    RAISE EXCEPTION 'Enter a config id like harbor_home.' USING ERRCODE = '22023';
  END IF;
  IF length(v_agreement) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'Say where the agreement is recorded.' USING ERRCODE = '22023';
  END IF;
  SELECT p.customer_id INTO v_customer
  FROM "SampleProspect" p JOIN "Customer" c ON c.id = p.customer_id
  WHERE p.submission_id = p_submission AND c.kind = 'prospect';
  IF v_customer IS NULL THEN
    RAISE EXCEPTION 'That sample audit has no prospect.' USING ERRCODE = 'P0002';
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = v_customer FOR UPDATE;
  SELECT finalized_at INTO v_finalized FROM "SampleSubmission" WHERE id = p_submission FOR UPDATE;
  IF EXISTS (SELECT 1 FROM "SampleConversion" v WHERE v.customer_id = v_customer AND v.state IN ('queued', 'copying')) THEN
    RAISE EXCEPTION 'This sample audit is already becoming a customer.' USING ERRCODE = '55000';
  END IF;
  IF (sample_prospect_state(v_customer) = 'active') IS NOT TRUE THEN
    RAISE EXCEPTION 'This sample audit has expired. It can no longer become a customer.' USING ERRCODE = '55000';
  END IF;
  IF (v_finalized + interval '26 days' > clock_timestamp()) IS NOT TRUE THEN
    RAISE EXCEPTION 'A sample audit can become a customer only in its first 26 days.' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM "ProcessingRun" r WHERE r.customer_id = v_customer AND r.finished_at IS NULL) THEN
    RAISE EXCEPTION 'Wait until every read, check and report has finished.' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM "SampleIntake" i WHERE i.customer_id = v_customer AND i.state = 'queued') THEN
    RAISE EXCEPTION 'Wait until every sample file has been taken in.' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM "Customer" c WHERE c.config_id = v_config AND c.id <> v_customer)
     OR EXISTS (SELECT 1 FROM "SampleConversion" v WHERE v.config_id = v_config AND v.customer_id <> v_customer
                AND v.state IN ('queued', 'copying')) THEN
    RAISE EXCEPTION 'A customer with that config id already exists.' USING ERRCODE = '22023';
  END IF;
  INSERT INTO "SampleConversion" (customer_id, submission_id, display_name, config_id, agreement,
                                  requested_by, requested_by_name, manifest, writer_xid)
  VALUES (v_customer, p_submission, v_name, v_config, v_agreement, btrim(p_sub), btrim(p_name),
          sample_conversion_manifest(v_customer), pg_current_xact_id())
  RETURNING id INTO v_id;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (v_customer, btrim(p_name), 'sample_conversion_requested',
          jsonb_build_object('conversion_id', v_id, 'config_id', v_config));
  RETURN v_id;
END
$fn$;

-- Lock one conversion for a staff action, in the lock order. Returns the row.
CREATE FUNCTION sample_conversion_lock(p_conversion uuid) RETURNS "SampleConversion"
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_customer uuid;
  v_row "SampleConversion"%ROWTYPE;
BEGIN
  SELECT customer_id INTO v_customer FROM "SampleConversion" WHERE id = p_conversion;
  IF v_customer IS NULL THEN
    RAISE EXCEPTION 'That conversion was not found.' USING ERRCODE = 'P0002';
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = v_customer FOR UPDATE;
  PERFORM 1 FROM "SampleSubmission" s JOIN "SampleConversion" v ON v.submission_id = s.id WHERE v.id = p_conversion FOR UPDATE OF s;
  SELECT * INTO v_row FROM "SampleConversion" WHERE id = p_conversion FOR UPDATE;
  UPDATE "SampleConversion" SET writer_xid = pg_current_xact_id() WHERE id = p_conversion;
  RETURN v_row;
END
$fn$;

-- Staff: cancel a queued or failed conversion. One the worker holds cannot be cancelled until its lease ends
-- (5 minutes). The prospect is active again; staged copies stay under samples/converting/ for the purge.
CREATE FUNCTION staff_sample_conversion_cancel(p_conversion uuid, p_sub text, p_name text) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_row "SampleConversion"%ROWTYPE;
BEGIN
  IF length(btrim(coalesce(p_sub, ''))) NOT BETWEEN 1 AND 200 OR length(btrim(coalesce(p_name, ''))) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'Sign in again.' USING ERRCODE = '22023';
  END IF;
  v_row := sample_conversion_lock(p_conversion);
  IF v_row.state NOT IN ('queued', 'copying', 'failed') THEN
    RAISE EXCEPTION 'Only a conversion that has not finished can be cancelled.' USING ERRCODE = '55000';
  END IF;
  IF v_row.lease_token IS NOT NULL AND (v_row.leased_at > clock_timestamp() - interval '5 minutes') IS TRUE THEN
    RAISE EXCEPTION 'The conversion is copying files right now. Try again in a few minutes.' USING ERRCODE = '55000';
  END IF;
  UPDATE "SampleConversion"
  SET state = 'cancelled', lease_token = NULL, leased_at = NULL, ended_by = btrim(p_sub), ended_by_name = btrim(p_name)
  WHERE id = p_conversion;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (v_row.customer_id, btrim(p_name), 'sample_conversion_cancelled', jsonb_build_object('conversion_id', p_conversion));
END
$fn$;

-- Staff: retry a failed conversion. The same rules as a new request: day 26, nothing open, the prospect active.
CREATE FUNCTION staff_sample_conversion_retry(p_conversion uuid, p_sub text, p_name text) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_row "SampleConversion"%ROWTYPE;
  v_finalized timestamptz;
BEGIN
  IF length(btrim(coalesce(p_sub, ''))) NOT BETWEEN 1 AND 200 OR length(btrim(coalesce(p_name, ''))) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'Sign in again.' USING ERRCODE = '22023';
  END IF;
  v_row := sample_conversion_lock(p_conversion);
  IF v_row.state IS DISTINCT FROM 'failed' THEN
    RAISE EXCEPTION 'Only a failed conversion can be retried.' USING ERRCODE = '55000';
  END IF;
  SELECT finalized_at INTO v_finalized FROM "SampleSubmission" WHERE id = v_row.submission_id;
  IF (sample_prospect_state(v_row.customer_id) = 'active') IS NOT TRUE THEN
    RAISE EXCEPTION 'This sample audit has expired. It can no longer become a customer.' USING ERRCODE = '55000';
  END IF;
  IF (v_finalized + interval '26 days' > clock_timestamp()) IS NOT TRUE THEN
    RAISE EXCEPTION 'A sample audit can become a customer only in its first 26 days.' USING ERRCODE = '55000';
  END IF;
  IF sample_conversion_manifest(v_row.customer_id) IS DISTINCT FROM v_row.manifest THEN
    RAISE EXCEPTION 'The sample audit changed since this conversion was asked for. Cancel it and start again.' USING ERRCODE = '55000';
  END IF;
  UPDATE "SampleConversion" SET state = 'queued', attempts = 0, error = NULL, lease_token = NULL, leased_at = NULL
  WHERE id = p_conversion;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (v_row.customer_id, btrim(p_name), 'sample_conversion_retried', jsonb_build_object('conversion_id', p_conversion));
END
$fn$;

-- Staff read: the conversions of one submission, newest first, with copy progress.
CREATE FUNCTION staff_sample_conversions(p_submission uuid)
RETURNS TABLE (
  id uuid,
  state text,
  display_name text,
  config_id text,
  agreement text,
  requested_by_name text,
  requested_at timestamptz,
  attempts integer,
  error text,
  ended_by_name text,
  finished_at timestamptz,
  moved_at timestamptz,
  files integer,
  staged integer,
  moved integer,
  missing integer,
  holding boolean
)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT v.id, v.state, v.display_name, v.config_id, v.agreement, v.requested_by_name, v.requested_at, v.attempts,
         v.error, v.ended_by_name, v.finished_at, v.moved_at,
         (jsonb_array_length(v.manifest->'documents') + 2 * jsonb_array_length(v.manifest->'reports'))::int,
         (SELECT count(*)::int FROM "SampleConversionCopy" k WHERE k.conversion_id = v.id AND k.staged_at IS NOT NULL),
         (SELECT count(*)::int FROM "SampleConversionCopy" k WHERE k.conversion_id = v.id AND k.moved_at IS NOT NULL),
         (SELECT count(*)::int FROM "SampleConversionCopy" k WHERE k.conversion_id = v.id AND k.missing_at IS NOT NULL),
         (v.lease_token IS NOT NULL AND v.leased_at > clock_timestamp() - interval '5 minutes') IS TRUE
  FROM "SampleConversion" v
  WHERE v.submission_id = p_submission
  ORDER BY v.requested_at DESC, v.id
$fn$;

-- ---------------------------------------------------------------------------------------------------
-- Conversion: the worker
-- ---------------------------------------------------------------------------------------------------

-- Claims one conversion for the worker, or returns NULL. Two kinds of work:
--   stage: a queued or copying conversion with no live lease, fewer than 3 attempts, before day 28 on the wall clock.
--          Its copy rows are written here, all of them, before the worker puts anything in S3.
--   move:  a done conversion whose copies are not all moved (or whose staged copies are not yet deleted). The
--          customer is a customer now, so day 30 does not apply. Retried until it succeeds.
-- A stage conversion that used its 3 attempts and holds no live lease becomes failed here.
CREATE FUNCTION sample_conversion_claim(p_lease uuid) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_row "SampleConversion"%ROWTYPE;
  v_kind text;
  v_copies jsonb;
BEGIN
  IF p_lease IS NULL THEN
    RAISE EXCEPTION 'A lease token is required.' USING ERRCODE = '22023';
  END IF;
  UPDATE "SampleConversion" v
  SET state = 'failed', lease_token = NULL, leased_at = NULL, error = COALESCE(v.error, 'The copy failed three times.'),
      writer_xid = pg_current_xact_id()
  WHERE v.state IN ('queued', 'copying') AND v.attempts >= 3
    AND (v.lease_token IS NULL OR v.leased_at < clock_timestamp() - interval '5 minutes');

  SELECT v.* INTO v_row
  FROM "SampleConversion" v
  JOIN "SampleSubmission" s ON s.id = v.submission_id
  WHERE (
      (
        v.state IN ('queued', 'copying') AND v.attempts < 3
        AND (s.finalized_at + interval '28 days' > clock_timestamp()) IS TRUE
        AND sample_prospect_state(v.customer_id) = 'converting'
      ) OR (
        -- A move that failed waits 5 minutes before it is tried again (its release keeps leased_at), so one
        -- conversion whose move keeps failing does not take every claim from the ones behind it.
        v.state = 'done' AND v.staging_cleared_at IS NULL
        AND (v.leased_at IS NULL OR v.leased_at < clock_timestamp() - interval '5 minutes')
      )
    )
    AND (v.lease_token IS NULL OR v.leased_at < clock_timestamp() - interval '5 minutes')
  ORDER BY v.requested_at, v.id
  FOR UPDATE OF v SKIP LOCKED
  LIMIT 1;
  IF v_row.id IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_row.state = 'done' THEN
    v_kind := 'move';
    UPDATE "SampleConversion" SET lease_token = p_lease, leased_at = clock_timestamp(), writer_xid = pg_current_xact_id()
    WHERE id = v_row.id;
  ELSE
    v_kind := 'stage';
    UPDATE "SampleConversion"
    SET state = 'copying', attempts = attempts + 1, lease_token = p_lease, leased_at = clock_timestamp(),
        writer_xid = pg_current_xact_id()
    WHERE id = v_row.id;
    INSERT INTO "SampleConversionCopy" (conversion_id, customer_id, kind, source_id, source_key, source_version,
                                        stage_key, final_key, sha256)
    SELECT v_row.id, v_row.customer_id, item.kind, item.source_id, item.source_key, item.source_version,
           keys.stage_key, keys.final_key, item.sha256
    FROM (
      SELECT 'document'::text AS kind, (d->>'id')::uuid AS source_id, d->>'key' AS source_key, d->>'version' AS source_version,
             d->>'sha256' AS sha256
      FROM jsonb_array_elements(v_row.manifest->'documents') d
      UNION ALL
      SELECT 'report_pdf', (r->>'id')::uuid, r->>'pdf_key', NULL, r->>'pdf_sha256' FROM jsonb_array_elements(v_row.manifest->'reports') r
      UNION ALL
      SELECT 'report_csv', (r->>'id')::uuid, r->>'csv_key', NULL, r->>'csv_sha256' FROM jsonb_array_elements(v_row.manifest->'reports') r
    ) item
    CROSS JOIN LATERAL sample_conversion_keys(v_row.submission_id, v_row.customer_id, item.kind, item.source_id, item.sha256) keys
    ON CONFLICT (conversion_id, kind, source_id) DO NOTHING;
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id', k.id, 'kind', k.kind, 'source_key', k.source_key, 'source_version', k.source_version,
           'stage_key', k.stage_key, 'staged_version', k.staged_version, 'final_key', k.final_key, 'sha256', k.sha256,
           'staged', k.staged_at IS NOT NULL, 'missing', k.missing_at IS NOT NULL, 'moved', k.moved_at IS NOT NULL
         ) ORDER BY k.kind, k.source_id), '[]'::jsonb)
  INTO v_copies
  FROM "SampleConversionCopy" k WHERE k.conversion_id = v_row.id;
  RETURN jsonb_build_object(
    'id', v_row.id, 'kind', v_kind, 'customer_id', v_row.customer_id, 'submission_id', v_row.submission_id,
    'moved', v_row.moved_at IS NOT NULL, 'copies', v_copies
  );
END
$fn$;

-- Locks the conversion for one worker step and checks the lease. Staging also needs the prospect still converting
-- and the wall clock before day 29, so no staged copy is put once the purge may be running.
CREATE FUNCTION sample_conversion_held(p_conversion uuid, p_lease uuid, p_stage boolean) RETURNS "SampleConversion"
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_row "SampleConversion"%ROWTYPE;
  v_finalized timestamptz;
BEGIN
  SELECT * INTO v_row FROM "SampleConversion" WHERE id = p_conversion;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'That conversion was not found.' USING ERRCODE = 'P0002';
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = v_row.customer_id FOR UPDATE;
  SELECT finalized_at INTO v_finalized FROM "SampleSubmission" WHERE id = v_row.submission_id FOR UPDATE;
  SELECT * INTO v_row FROM "SampleConversion" WHERE id = p_conversion FOR UPDATE;
  IF (v_row.lease_token = p_lease) IS NOT TRUE THEN
    RAISE EXCEPTION 'This conversion is no longer held by this worker.' USING ERRCODE = '55000';
  END IF;
  IF p_stage AND (
       v_row.state IS DISTINCT FROM 'copying'
       OR (sample_prospect_state(v_row.customer_id) = 'converting') IS NOT TRUE
       OR (v_finalized + interval '29 days' > clock_timestamp()) IS NOT TRUE
     ) THEN
    RAISE EXCEPTION 'This sample audit can no longer become a customer.' USING ERRCODE = '55000';
  END IF;
  IF NOT p_stage AND v_row.state IS DISTINCT FROM 'done' THEN
    RAISE EXCEPTION 'This conversion has not finished.' USING ERRCODE = '55000';
  END IF;
  UPDATE "SampleConversion" SET writer_xid = pg_current_xact_id(), leased_at = clock_timestamp() WHERE id = p_conversion;
  RETURN v_row;
END
$fn$;

-- The worker asks this right before each staged PUT. True while the lease is held and staging is still allowed.
CREATE FUNCTION sample_conversion_may_stage(p_conversion uuid, p_lease uuid) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  PERFORM sample_conversion_held(p_conversion, p_lease, true);
  RETURN true;
EXCEPTION WHEN sqlstate '55000' THEN
  RETURN false;
END
$fn$;

-- The worker: one file is staged (its S3 version), or was missing (a sample report past its 14-day lifecycle).
CREATE FUNCTION sample_conversion_staged(p_conversion uuid, p_lease uuid, p_copy uuid, p_version text, p_missing boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_kind text;
BEGIN
  PERFORM sample_conversion_held(p_conversion, p_lease, true);
  SELECT kind INTO v_kind FROM "SampleConversionCopy" WHERE id = p_copy AND conversion_id = p_conversion;
  IF v_kind IS NULL THEN
    RAISE EXCEPTION 'That copy is not part of this conversion.' USING ERRCODE = 'P0002';
  END IF;
  IF p_missing IS TRUE THEN
    IF v_kind = 'document' THEN
      RAISE EXCEPTION 'A sample file is missing. The conversion cannot finish.' USING ERRCODE = '55000';
    END IF;
    UPDATE "SampleConversionCopy" SET missing_at = clock_timestamp(), staged_version = NULL, staged_at = NULL
    WHERE id = p_copy AND staged_at IS NULL;
    RETURN;
  END IF;
  IF p_version IS NULL OR length(p_version) NOT BETWEEN 1 AND 1024 THEN
    RAISE EXCEPTION 'A staged copy needs its stored version.' USING ERRCODE = '22023';
  END IF;
  UPDATE "SampleConversionCopy" SET staged_version = p_version, staged_at = clock_timestamp(), missing_at = NULL
  WHERE id = p_copy AND moved_at IS NULL;
END
$fn$;

-- The worker gives a conversion back after an error: the lease is released and the error kept (no file names, no
-- contents). A stage is claimed again at once and the claim moves it to failed after its third attempt. A move
-- (state done) keeps leased_at as the time of the failure: the claim waits 5 minutes before trying it again.
CREATE FUNCTION sample_conversion_release(p_conversion uuid, p_lease uuid, p_error text) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  UPDATE "SampleConversion"
  SET lease_token = NULL,
      leased_at = CASE WHEN state = 'done' THEN clock_timestamp() END,
      error = left(coalesce(p_error, 'The copy failed.'), 300),
      writer_xid = pg_current_xact_id()
  WHERE id = p_conversion AND lease_token = p_lease;
END
$fn$;

-- The finish: in one transaction under the Customer row lock, before day 30 on the wall clock. Refuses unless the
-- prospect's documents and reports are still exactly the manifest, and every file is staged (or, for a report file,
-- recorded missing). The worker then moves the staged copies (sample_conversion_moved).
CREATE FUNCTION sample_conversion_finish(p_conversion uuid, p_lease uuid) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_row "SampleConversion"%ROWTYPE;
  v_config jsonb;
  v_version integer;
  v_files integer;
  v_staged integer;
BEGIN
  v_row := sample_conversion_held(p_conversion, p_lease, true);
  IF sample_conversion_manifest(v_row.customer_id) IS DISTINCT FROM v_row.manifest THEN
    RAISE EXCEPTION 'The sample audit changed since this conversion was asked for. Cancel it and start again.' USING ERRCODE = '55000';
  END IF;
  v_files := jsonb_array_length(v_row.manifest->'documents') + 2 * jsonb_array_length(v_row.manifest->'reports');
  SELECT count(*) INTO v_staged FROM "SampleConversionCopy"
  WHERE conversion_id = p_conversion AND (staged_at IS NOT NULL OR missing_at IS NOT NULL);
  IF v_staged IS DISTINCT FROM v_files
     OR (SELECT count(*) FROM "SampleConversionCopy" WHERE conversion_id = p_conversion) IS DISTINCT FROM v_files::bigint THEN
    RAISE EXCEPTION 'Not every file is copied yet.' USING ERRCODE = '55000';
  END IF;
  -- A report keeps both files or neither: a PDF without its CSV (or the reverse) is not a report.
  IF EXISTS (
    SELECT 1 FROM "SampleConversionCopy" p JOIN "SampleConversionCopy" c
      ON c.conversion_id = p.conversion_id AND c.source_id = p.source_id AND c.kind = 'report_csv'
    WHERE p.conversion_id = p_conversion AND p.kind = 'report_pdf' AND (p.missing_at IS NULL) <> (c.missing_at IS NULL)
  ) THEN
    UPDATE "SampleConversionCopy" SET missing_at = clock_timestamp(), staged_at = NULL, staged_version = NULL
    WHERE conversion_id = p_conversion AND kind IN ('report_pdf', 'report_csv')
      AND source_id IN (SELECT source_id FROM "SampleConversionCopy" WHERE conversion_id = p_conversion AND missing_at IS NOT NULL);
  END IF;

  -- The customer. customer_kind_guard lets this through only for this conversion, before day 30.
  UPDATE "Customer" SET kind = 'customer', config_id = v_row.config_id, display_name = v_row.display_name
  WHERE id = v_row.customer_id;

  -- Settings under the new config id and name. Everything else is as the prospect had it: no authorization, so
  -- nothing can be disputed until staff record one, and check-only carriers stay check-only.
  SELECT config, version INTO v_config, v_version FROM "CustomerConfigVersion"
  WHERE customer_id = v_row.customer_id ORDER BY version DESC LIMIT 1;
  INSERT INTO "CustomerConfigVersion" (customer_id, version, config, created_by)
  VALUES (v_row.customer_id, v_version + 1,
          v_config || jsonb_build_object('id', v_row.config_id, 'name', v_row.display_name), v_row.requested_by_name);

  -- Documents read the staged copy, at its version, until it is moved.
  UPDATE "Document" d
  SET storage_key = k.stage_key, storage_version = k.staged_version
  FROM "SampleConversionCopy" k
  WHERE k.conversion_id = p_conversion AND k.kind = 'document' AND k.source_id = d.id AND d.customer_id = v_row.customer_id;

  INSERT INTO "ReportExportLocation" (report_export_id, customer_id, conversion_id, pdf_key, csv_key, expired)
  SELECT p.source_id, v_row.customer_id, p_conversion,
         CASE WHEN p.missing_at IS NULL THEN p.stage_key END,
         CASE WHEN p.missing_at IS NULL THEN c.stage_key END,
         p.missing_at IS NOT NULL
  FROM "SampleConversionCopy" p
  JOIN "SampleConversionCopy" c ON c.conversion_id = p.conversion_id AND c.source_id = p.source_id AND c.kind = 'report_csv'
  WHERE p.conversion_id = p_conversion AND p.kind = 'report_pdf'
  ORDER BY p.source_id;

  UPDATE "SampleSubmission" SET customer_id = v_row.customer_id WHERE id = v_row.submission_id;

  UPDATE "SampleReportLink"
  SET revoked_by = v_row.requested_by, revoked_by_name = v_row.requested_by_name, revoked_at = clock_timestamp(),
      revoke_reason = 'converted'
  WHERE customer_id = v_row.customer_id AND revoked_at IS NULL;

  -- moved_at is set now when nothing was staged to move (every report file already gone and no document, which
  -- cannot happen for a real sample, but nothing is left waiting).
  UPDATE "SampleConversion"
  SET state = 'done', finished_at = clock_timestamp(), error = NULL, lease_token = NULL, leased_at = NULL,
      moved_at = CASE WHEN EXISTS (SELECT 1 FROM "SampleConversionCopy" k WHERE k.conversion_id = p_conversion AND k.staged_at IS NOT NULL)
                      THEN NULL ELSE clock_timestamp() END
  WHERE id = p_conversion;

  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES
    (v_row.customer_id, v_row.requested_by_name, 'settings_saved', jsonb_build_object('version', v_version + 1)),
    (v_row.customer_id, v_row.requested_by_name, 'customer_converted',
     jsonb_build_object('conversion_id', p_conversion, 'config_id', v_row.config_id, 'submission_id', v_row.submission_id));
  RETURN 'done';
END
$fn$;

-- After the finish: one staged copy now also exists at its final key, with the same bytes. Its document or report
-- points there from now on. When the last copy is moved the conversion records it, and the worker deletes the
-- staged copies (sample_conversion_staging_cleared).
CREATE FUNCTION sample_conversion_moved(p_conversion uuid, p_lease uuid, p_copy uuid) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_row "SampleConversion"%ROWTYPE;
  v_copy "SampleConversionCopy"%ROWTYPE;
  v_other "SampleConversionCopy"%ROWTYPE;
BEGIN
  v_row := sample_conversion_held(p_conversion, p_lease, false);
  SELECT * INTO v_copy FROM "SampleConversionCopy" WHERE id = p_copy AND conversion_id = p_conversion FOR UPDATE;
  IF v_copy.id IS NULL THEN
    RAISE EXCEPTION 'That copy is not part of this conversion.' USING ERRCODE = 'P0002';
  END IF;
  IF v_copy.moved_at IS NOT NULL THEN
    RETURN;
  END IF;
  IF v_copy.staged_at IS NULL THEN
    RAISE EXCEPTION 'That copy was never staged.' USING ERRCODE = '55000';
  END IF;
  UPDATE "SampleConversionCopy" SET moved_at = clock_timestamp() WHERE id = p_copy;
  IF v_copy.kind = 'document' THEN
    UPDATE "Document" SET storage_key = v_copy.final_key, storage_version = NULL
    WHERE id = v_copy.source_id AND customer_id = v_row.customer_id;
  ELSE
    -- A report is repointed once both of its files are moved.
    SELECT * INTO v_other FROM "SampleConversionCopy"
    WHERE conversion_id = p_conversion AND source_id = v_copy.source_id AND kind <> v_copy.kind;
    IF v_other.moved_at IS NOT NULL THEN
      INSERT INTO "ReportExportLocation" (report_export_id, customer_id, conversion_id, pdf_key, csv_key)
      VALUES (v_copy.source_id, v_row.customer_id, p_conversion,
              CASE WHEN v_copy.kind = 'report_pdf' THEN v_copy.final_key ELSE v_other.final_key END,
              CASE WHEN v_copy.kind = 'report_csv' THEN v_copy.final_key ELSE v_other.final_key END);
    END IF;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "SampleConversionCopy" WHERE conversion_id = p_conversion AND staged_at IS NOT NULL AND moved_at IS NULL
  ) THEN
    UPDATE "SampleConversion" SET moved_at = clock_timestamp() WHERE id = p_conversion;
  END IF;
END
$fn$;

-- After every copy is moved: the worker deleted every version under samples/converting/<submission>/ and listed
-- the prefix again. The conversion is complete and the lease ends.
CREATE FUNCTION sample_conversion_staging_cleared(p_conversion uuid, p_lease uuid) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_row "SampleConversion"%ROWTYPE;
BEGIN
  v_row := sample_conversion_held(p_conversion, p_lease, false);
  IF v_row.moved_at IS NULL THEN
    RAISE EXCEPTION 'Move every copy first.' USING ERRCODE = '55000';
  END IF;
  UPDATE "SampleConversion" SET staging_cleared_at = clock_timestamp(), lease_token = NULL, leased_at = NULL
  WHERE id = p_conversion;
END
$fn$;

-- ---------------------------------------------------------------------------------------------------
-- The sample data purge (20261220120000_sample_purge, extended in 20261221120000_sample_report_link)
-- ---------------------------------------------------------------------------------------------------

-- As before, plus the conversion staging prefix of a prospect: a failed or cancelled conversion leaves its staged
-- copies there, and nothing a prospect ever had is outside samples/.
CREATE OR REPLACE FUNCTION sample_purge_prefixes(p_submission uuid, p_prospect uuid) RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT CASE
    WHEN p_prospect IS NULL THEN ARRAY['samples/kept/' || p_submission::text || '/']
    ELSE ARRAY['samples/kept/' || p_submission::text || '/', 'samples/reports/' || p_prospect::text || '/',
               'samples/converting/' || p_submission::text || '/']
  END
$fn$;

-- As before, plus a prospect's conversion copies and conversions (a copy points at its conversion).
CREATE OR REPLACE FUNCTION sample_purge_tables() RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT ARRAY[
    'SampleReportOpen', 'SampleReportLink', 'SampleConversionCopy', 'SampleConversion', 'ReportExport',
    'SampleIntake', 'DocumentConflict', 'ManualEntry', 'InvoiceReread', 'Finding', 'FindingStatus',
    'ChargeLineLink', 'ChargeAllocation', 'ContainerEvent', 'ContainerTrip', 'Shipment',
    'ChargeLineOrigin', 'ChargeLineVersion', 'ChargeLine', 'ElementValueOrigin', 'ElementValueVersion', 'ElementValue',
    'ElementConflictPick', 'HeaderFieldEvent', 'PageAcknowledgement', 'ReviewTime', 'InvoiceSetAside', 'InvoiceReissue',
    'ProcessingRun', 'Invoice', 'ContractTerm', 'ContractVersion', 'Contract', 'Biller', 'Document',
    'CustomerConfigVersion', 'AuditEvent', 'SampleProspect'
  ]::text[]
$fn$;

-- As before (20261226120000_dispute_packages, which lists D3a-1's and D3a-2's tables), plus ReportExportLocation:
-- written only once the Customer row is a customer, so a prospect has none.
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
    -- D3a-1 (20261219120000_dispute_representation).
    'CustomerLegalName', 'CustomerAuthorization', 'CustomerAuthorizationRevocation', 'DisputeApprover',
    'DisputeApproverRemoval', 'CarrierRepresentationEvidence', 'CarrierRepresentation',
    -- D3a-2 (20261226120000_dispute_packages).
    'DisputeRecipientSelection', 'DisputePackage', 'DisputePackageFinding', 'DisputePackageAttachment',
    'DisputePackageApproval', 'DisputePackageChangeRequest', 'DisputePackageDecline', 'DisputePackageWithdrawal',
    'DisputePackageLapse', 'DisputeCustomerNotice',
    -- E3b-1b (this migration).
    'ReportExportLocation'
  ]::text[]
$fn$;

-- ---------------------------------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------------------------------

REVOKE ALL ON FUNCTION sample_conversion_writing(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_conversion_row_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_customer_authorized(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_run_counts_money(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION report_export_file(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_conversion_manifest(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_conversion_keys(uuid, uuid, text, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_sample_convert(uuid, text, text, text, text, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_conversion_lock(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_sample_conversion_cancel(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_sample_conversion_retry(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_sample_conversions(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_conversion_claim(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_conversion_held(uuid, uuid, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_conversion_may_stage(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_conversion_staged(uuid, uuid, uuid, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_conversion_release(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_conversion_finish(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_conversion_moved(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_conversion_staging_cleared(uuid, uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION sample_customer_authorized(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION portal_run_counts_money(uuid, uuid) TO dd_portal_reader;
GRANT EXECUTE ON FUNCTION report_export_file(uuid, text) TO dd_app, dd_portal_reader;
GRANT EXECUTE ON FUNCTION staff_sample_convert(uuid, text, text, text, text, text, boolean) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_sample_conversion_cancel(uuid, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_sample_conversion_retry(uuid, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_sample_conversions(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION sample_conversion_claim(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION sample_conversion_may_stage(uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION sample_conversion_staged(uuid, uuid, uuid, text, boolean) TO dd_app;
GRANT EXECUTE ON FUNCTION sample_conversion_release(uuid, uuid, text) TO dd_app;
GRANT EXECUTE ON FUNCTION sample_conversion_finish(uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION sample_conversion_moved(uuid, uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION sample_conversion_staging_cleared(uuid, uuid) TO dd_app;
