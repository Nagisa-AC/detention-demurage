-- E3b-1a: the sample audit report and its private link.
--
-- A prospect (E3a) may now have report runs and report exports, but only while it is active and only up to day
-- 16 after its submission was received, on the wall clock. That is checked when staff queue the report (the
-- ProcessingRun insert) and again when the worker writes it (the ReportExport insert). A prospect's report files
-- live under samples/reports/<customer>/, which the bucket lifecycle deletes after 14 days.
--
-- Staff share a report with a private link: a random token whose sha256 alone is stored. The portal's one public
-- route looks the link up by that hash and returns one PDF key, or a refusal that is the same for every reason.
-- Every attempt is recorded and rate limited by the same salted IP hash the sample audit form uses.
--
-- This migration sorts after 20261219120000_dispute_representation and does not depend on it.

-- ---------------------------------------------------------------------------------------------------
-- The day-16 report window
-- ---------------------------------------------------------------------------------------------------

-- True when a report may be built for this customer now. Always true for a customer that is not a prospect.
-- A prospect must be active and before day 16 after its submission was received, on the wall clock.
-- False for a customer id that does not exist. VOLATILE: it reads clock_timestamp().
CREATE FUNCTION sample_report_allowed(p_customer uuid) RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT CASE
    WHEN c.id IS NULL THEN false
    WHEN c.kind IS DISTINCT FROM 'prospect' THEN true
    ELSE (sample_prospect_state(c.id) = 'active' AND s.finalized_at + interval '16 days' > clock_timestamp()) IS TRUE
  END
  FROM (SELECT p_customer AS id) AS want
  LEFT JOIN "Customer" c ON c.id = want.id
  LEFT JOIN "SampleProspect" p ON p.customer_id = c.id
  LEFT JOIN "SampleSubmission" s ON s.id = p.submission_id
$fn$;

-- Replaces E3a's refusal of every prospect report run. A prospect's report run is allowed inside the window.
-- The Customer row is locked FOR SHARE first, as prospect_write_guard does, so the check serializes with
-- anything that takes the row FOR UPDATE.
CREATE OR REPLACE FUNCTION prospect_report_run_refused() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF NEW.kind IS DISTINCT FROM 'report' OR (SELECT kind FROM "Customer" WHERE id = NEW.customer_id) IS DISTINCT FROM 'prospect' THEN
    RETURN NEW;
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = NEW.customer_id FOR SHARE;
  IF sample_report_allowed(NEW.customer_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'A sample audit report can only be built in the first 16 days.' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$fn$;

-- A prospect's report export: inside the window at the moment the worker writes it, and its files only under
-- samples/reports/<customer>/<export id>. A customer's report files are never under samples/.
CREATE FUNCTION sample_report_export_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_prefix text;
BEGIN
  IF (SELECT kind FROM "Customer" WHERE id = NEW.customer_id) IS DISTINCT FROM 'prospect' THEN
    IF NEW.pdf_key LIKE 'samples/%' OR NEW.csv_key LIKE 'samples/%' THEN
      RAISE EXCEPTION 'A customer''s report is not stored under samples/.' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = NEW.customer_id FOR SHARE;
  IF sample_report_allowed(NEW.customer_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'A sample audit report can only be built in the first 16 days.' USING ERRCODE = '55000';
  END IF;
  v_prefix := 'samples/reports/' || NEW.customer_id::text || '/' || NEW.id::text;
  IF (NEW.pdf_key = v_prefix || '.pdf') IS NOT TRUE OR (NEW.csv_key = v_prefix || '.csv') IS NOT TRUE THEN
    RAISE EXCEPTION 'A sample audit report is stored only under samples/reports/.' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

DROP TRIGGER prospect_refused ON "ReportExport";
CREATE TRIGGER prospect_write_guard BEFORE INSERT OR UPDATE ON "ReportExport"
  FOR EACH ROW EXECUTE FUNCTION prospect_write_guard();
-- Named to run before report_export_guard (triggers fire in name order), so a wrong key is refused as such.
CREATE TRIGGER prospect_report_export_guard BEFORE INSERT ON "ReportExport"
  FOR EACH ROW EXECUTE FUNCTION sample_report_export_guard();

-- ---------------------------------------------------------------------------------------------------
-- Private report links
-- ---------------------------------------------------------------------------------------------------

-- One private link to one prospect report. Only the sha256 of the token is stored. Append-only, except that
-- sent (the staff Mark sent attestation) and revoked can each be set once. At most one live link per prospect.
CREATE TABLE "SampleReportLink" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "customer_id" UUID NOT NULL,
  "submission_id" UUID NOT NULL,
  "report_export_id" UUID NOT NULL,
  "token_hash" BYTEA NOT NULL,
  "recipient" TEXT NOT NULL,
  "created_by" TEXT NOT NULL,
  "created_by_name" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "sent_by" TEXT,
  "sent_by_name" TEXT,
  "sent_at" TIMESTAMPTZ(6),
  "revoked_by" TEXT,
  "revoked_by_name" TEXT,
  "revoked_at" TIMESTAMPTZ(6),
  "revoke_reason" TEXT,
  CONSTRAINT "SampleReportLink_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SampleReportLink_token_hash_check" CHECK (octet_length("token_hash") = 32),
  CONSTRAINT "SampleReportLink_sent_check" CHECK (
    ("sent_at" IS NULL AND "sent_by" IS NULL AND "sent_by_name" IS NULL)
    OR ("sent_at" IS NOT NULL AND "sent_by" IS NOT NULL AND "sent_by_name" IS NOT NULL)
  ),
  CONSTRAINT "SampleReportLink_revoked_check" CHECK (
    ("revoked_at" IS NULL AND "revoked_by" IS NULL AND "revoked_by_name" IS NULL AND "revoke_reason" IS NULL)
    OR ("revoked_at" IS NOT NULL AND "revoked_by" IS NOT NULL AND "revoked_by_name" IS NOT NULL
        AND "revoke_reason" IN ('staff', 'replaced'))
  )
);

CREATE UNIQUE INDEX "SampleReportLink_token_hash_key" ON "SampleReportLink"("token_hash");
CREATE UNIQUE INDEX "SampleReportLink_live_key" ON "SampleReportLink"("customer_id") WHERE "revoked_at" IS NULL;
CREATE INDEX "SampleReportLink_submission_idx" ON "SampleReportLink"("submission_id");

ALTER TABLE "SampleReportLink" ADD CONSTRAINT "SampleReportLink_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "SampleReportLink" ADD CONSTRAINT "SampleReportLink_prospect_fkey"
  FOREIGN KEY ("submission_id") REFERENCES "SampleProspect"("submission_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "SampleReportLink" ADD CONSTRAINT "SampleReportLink_report_export_id_fkey"
  FOREIGN KEY ("report_export_id") REFERENCES "ReportExport"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Every request to the public route: which link (null when the token matched none), the salted IP hash,
-- and what happened. Nothing else about the request is kept. Append-only.
CREATE TABLE "SampleReportOpen" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "link_id" UUID,
  "ip_hash" TEXT NOT NULL,
  "outcome" TEXT NOT NULL,
  "at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "SampleReportOpen_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SampleReportOpen_ip_hash_check" CHECK ("ip_hash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "SampleReportOpen_outcome_check" CHECK ("outcome" IN ('opened', 'refused', 'limited'))
);

CREATE INDEX "SampleReportOpen_ip_idx" ON "SampleReportOpen"("ip_hash", "at");
CREATE INDEX "SampleReportOpen_link_idx" ON "SampleReportOpen"("link_id", "at");

ALTER TABLE "SampleReportOpen" ADD CONSTRAINT "SampleReportOpen_link_id_fkey"
  FOREIGN KEY ("link_id") REFERENCES "SampleReportLink"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- sent and revoked are set once each. Nothing else ever changes, and no row is deleted.
CREATE FUNCTION sample_report_link_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_once text[] := ARRAY['sent_by', 'sent_by_name', 'sent_at', 'revoked_by', 'revoked_by_name', 'revoked_at', 'revoke_reason'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'SampleReportLink rows cannot be deleted.' USING ERRCODE = '42501';
  END IF;
  IF (to_jsonb(NEW) - v_once) IS DISTINCT FROM (to_jsonb(OLD) - v_once)
     OR (OLD.sent_at IS NOT NULL AND (NEW.sent_by, NEW.sent_by_name, NEW.sent_at) IS DISTINCT FROM (OLD.sent_by, OLD.sent_by_name, OLD.sent_at))
     OR (OLD.revoked_at IS NOT NULL
         AND (NEW.revoked_by, NEW.revoked_by_name, NEW.revoked_at, NEW.revoke_reason)
             IS DISTINCT FROM (OLD.revoked_by, OLD.revoked_by_name, OLD.revoked_at, OLD.revoke_reason)) THEN
    RAISE EXCEPTION 'A report link only records when it was sent and when it was revoked, once each.' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER sample_report_link_guard BEFORE UPDATE OR DELETE ON "SampleReportLink"
  FOR EACH ROW EXECUTE FUNCTION sample_report_link_guard();
CREATE TRIGGER sample_report_open_immutable BEFORE UPDATE OR DELETE ON "SampleReportOpen"
  FOR EACH ROW EXECUTE FUNCTION sample_row_immutable();

-- When a link to this export may be opened until: day 29 after the submission was received, and 13 days after
-- the report was built, whichever is first. Both come before the files' lifecycle (day 30 for the kept files,
-- 14 days for samples/reports/). Null when the export is not a prospect's.
CREATE FUNCTION sample_report_link_until(p_export uuid) RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT least(s.finalized_at + interval '29 days', e.created_at + interval '13 days')
  FROM "ReportExport" e
  JOIN "SampleProspect" p ON p.customer_id = e.customer_id
  JOIN "SampleSubmission" s ON s.id = p.submission_id
  WHERE e.id = p_export
$fn$;

-- Lock the prospect behind a sample submission and check it is active. Returns the customer id.
CREATE FUNCTION sample_report_prospect(p_submission uuid) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_customer uuid;
BEGIN
  SELECT p.customer_id INTO v_customer
  FROM "SampleProspect" p JOIN "Customer" c ON c.id = p.customer_id
  WHERE p.submission_id = p_submission AND c.kind = 'prospect';
  IF v_customer IS NULL THEN
    RAISE EXCEPTION 'That sample audit has no prospect.' USING ERRCODE = 'P0002';
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = v_customer FOR UPDATE;
  IF (sample_prospect_state(v_customer) = 'active') IS NOT TRUE THEN
    RAISE EXCEPTION 'This sample audit has expired. Its files and data are no longer used.' USING ERRCODE = '55000';
  END IF;
  RETURN v_customer;
END
$fn$;

-- Staff: a new private link to the prospect's latest report. p_recipient is the address staff ticked "I will
-- send this only to"; it must be the submission's email, as the page showed it. Revokes the live link, if any.
-- The token is made by the app and only its sha256 arrives here.
CREATE FUNCTION staff_sample_report_link(p_submission uuid, p_sub text, p_name text, p_recipient text, p_token_hash bytea)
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
  SELECT e.id, e.pdf_key INTO v_export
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
  INSERT INTO "SampleReportLink" (customer_id, submission_id, report_export_id, token_hash, recipient,
                                  created_by, created_by_name, expires_at)
  VALUES (v_customer, p_submission, v_export.id, p_token_hash, v_email, p_sub, p_name, v_until)
  RETURNING id INTO v_id;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (v_customer, p_name, 'sample_report_link_created',
          jsonb_build_object('link_id', v_id, 'report_export_id', v_export.id, 'expires_at', v_until));
  RETURN v_id;
END
$fn$;

-- Staff: the link was sent from their own mailbox to the submission's email. Set once; a second call changes nothing.
CREATE FUNCTION staff_sample_report_link_sent(p_link uuid, p_sub text, p_name text) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_link record;
BEGIN
  IF p_sub IS NULL OR btrim(p_sub) = '' OR p_name IS NULL OR btrim(p_name) = '' THEN
    RAISE EXCEPTION 'Sign in again to share a sample report.' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_link FROM "SampleReportLink" WHERE id = p_link;
  IF v_link.id IS NULL THEN
    RAISE EXCEPTION 'That link was not found.' USING ERRCODE = 'P0002';
  END IF;
  PERFORM sample_report_prospect(v_link.submission_id);
  SELECT * INTO v_link FROM "SampleReportLink" WHERE id = p_link FOR UPDATE;
  IF v_link.sent_at IS NOT NULL THEN
    RETURN;
  END IF;
  IF v_link.revoked_at IS NOT NULL OR (v_link.expires_at > clock_timestamp()) IS NOT TRUE THEN
    RAISE EXCEPTION 'This link no longer opens. Make a new one.' USING ERRCODE = '55000';
  END IF;
  UPDATE "SampleReportLink" SET sent_by = p_sub, sent_by_name = p_name, sent_at = clock_timestamp() WHERE id = p_link;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (v_link.customer_id, p_name, 'sample_report_link_sent', jsonb_build_object('link_id', p_link, 'recipient', v_link.recipient));
END
$fn$;

-- Staff: the link stops opening now, for good. A second call changes nothing. Allowed after expiry too.
CREATE FUNCTION staff_sample_report_link_revoke(p_link uuid, p_sub text, p_name text) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_link record;
BEGIN
  IF p_sub IS NULL OR btrim(p_sub) = '' OR p_name IS NULL OR btrim(p_name) = '' THEN
    RAISE EXCEPTION 'Sign in again to share a sample report.' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_link FROM "SampleReportLink" WHERE id = p_link FOR UPDATE;
  IF v_link.id IS NULL THEN
    RAISE EXCEPTION 'That link was not found.' USING ERRCODE = 'P0002';
  END IF;
  IF v_link.revoked_at IS NOT NULL THEN
    RETURN;
  END IF;
  UPDATE "SampleReportLink"
  SET revoked_by = p_sub, revoked_by_name = p_name, revoked_at = clock_timestamp(), revoke_reason = 'staff'
  WHERE id = p_link;
END
$fn$;

-- The public route (dd_portal). Looks a link up by its token hash alone and returns one PDF key, or a refusal
-- that is the same for every reason. Every attempt is recorded. Limits, by the salted IP hash:
--   10 refused attempts per IP per hour, 60 opens per IP per hour, 100 opens per link per 24 hours.
-- Every condition is IS NOT TRUE, so a NULL refuses.
CREATE FUNCTION portal_sample_report_open(p_token_hash bytea, p_ip_hash text) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_link record;
  v_export record;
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
    INSERT INTO "SampleReportOpen" (link_id, ip_hash, outcome) VALUES (NULL, p_ip_hash, 'limited');
    RETURN jsonb_build_object('outcome', 'limited');
  END IF;

  -- A NULL or malformed hash matches no row (token_hash is always 32 bytes).
  SELECT * INTO v_link FROM "SampleReportLink" WHERE token_hash = p_token_hash;
  IF v_link.id IS NULL THEN
    INSERT INTO "SampleReportOpen" (link_id, ip_hash, outcome) VALUES (NULL, p_ip_hash, 'refused');
    RETURN jsonb_build_object('outcome', 'refused');
  END IF;

  SELECT e.id, e.customer_id, e.pdf_key, e.report_number INTO v_export
  FROM "ReportExport" e WHERE e.id = v_link.report_export_id;
  SELECT s.company INTO v_company FROM "SampleSubmission" s WHERE s.id = v_link.submission_id;
  -- The stored expiry is not trusted alone: it is computed again from the submission and the report.
  v_until := sample_report_link_until(v_link.report_export_id);
  IF (v_link.revoked_at IS NULL) IS NOT TRUE
     OR (v_link.expires_at > v_now) IS NOT TRUE
     OR (v_until > v_now) IS NOT TRUE
     OR (sample_prospect_state(v_link.customer_id) = 'active') IS NOT TRUE
     OR (v_export.customer_id = v_link.customer_id) IS NOT TRUE
     OR (v_export.pdf_key = 'samples/reports/' || v_link.customer_id::text || '/' || v_export.id::text || '.pdf') IS NOT TRUE
     OR (v_company IS NOT NULL) IS NOT TRUE THEN
    INSERT INTO "SampleReportOpen" (link_id, ip_hash, outcome) VALUES (v_link.id, p_ip_hash, 'refused');
    RETURN jsonb_build_object('outcome', 'refused');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('dd-sample-report-link'), hashtext(v_link.id::text));
  IF (SELECT count(*) FROM "SampleReportOpen"
      WHERE link_id = v_link.id AND outcome = 'opened' AND at > v_now - interval '24 hours') >= 100 THEN
    INSERT INTO "SampleReportOpen" (link_id, ip_hash, outcome) VALUES (v_link.id, p_ip_hash, 'limited');
    RETURN jsonb_build_object('outcome', 'limited');
  END IF;
  INSERT INTO "SampleReportOpen" (link_id, ip_hash, outcome) VALUES (v_link.id, p_ip_hash, 'opened');
  RETURN jsonb_build_object('outcome', 'opened', 'key', v_export.pdf_key, 'company', v_company, 'report_number', v_export.report_number);
END
$fn$;

-- Staff read the links of one submission, with how often each was opened. The token hash is never returned.
CREATE FUNCTION staff_sample_report_links(p_submission uuid)
RETURNS TABLE (
  id uuid,
  report_export_id uuid,
  report_number text,
  recipient text,
  created_by_name text,
  created_at timestamptz,
  expires_at timestamptz,
  sent_by_name text,
  sent_at timestamptz,
  revoked_by_name text,
  revoked_at timestamptz,
  revoke_reason text,
  opens integer,
  first_open timestamptz,
  live boolean
)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT l.id, l.report_export_id, e.report_number, l.recipient, l.created_by_name, l.created_at, l.expires_at,
         l.sent_by_name, l.sent_at, l.revoked_by_name, l.revoked_at, l.revoke_reason,
         (SELECT count(*)::int FROM "SampleReportOpen" o WHERE o.link_id = l.id AND o.outcome = 'opened'),
         (SELECT min(o.at) FROM "SampleReportOpen" o WHERE o.link_id = l.id AND o.outcome = 'opened'),
         (l.revoked_at IS NULL AND l.expires_at > clock_timestamp() AND sample_prospect_state(l.customer_id) = 'active') IS TRUE
  FROM "SampleReportLink" l
  JOIN "ReportExport" e ON e.id = l.report_export_id
  WHERE l.submission_id = p_submission
  ORDER BY l.created_at DESC, l.id
$fn$;

REVOKE ALL ON TABLE "SampleReportLink" FROM PUBLIC, dd_app, dd_portal, dd_portal_reader;
REVOKE ALL ON TABLE "SampleReportOpen" FROM PUBLIC, dd_app, dd_portal, dd_portal_reader;

REVOKE ALL ON FUNCTION sample_report_allowed(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_report_export_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_report_link_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_report_link_until(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sample_report_prospect(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_sample_report_link(uuid, text, text, text, bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_sample_report_link_sent(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_sample_report_link_revoke(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_sample_report_links(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_sample_report_open(bytea, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION sample_report_allowed(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_sample_report_link(uuid, text, text, text, bytea) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_sample_report_link_sent(uuid, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_sample_report_link_revoke(uuid, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_sample_report_links(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION portal_sample_report_open(bytea, text) TO dd_portal;
