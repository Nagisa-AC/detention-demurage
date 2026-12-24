-- Close or replace a stored file that could not be read.
--
-- A stored file with no invoice blocks its customer's reports until something resolves it. Until now the only
-- resolutions were a successful read or manual entry. This adds two staff decisions on such a file:
--
-- * replaced: other stored files of the same customer cover everything in it (staff confirm that), so it is
--   left out of the audit. Each replacement blocks reports in its own right until it is approved, set aside
--   or closed.
-- * not_audited: it is left out of the audit with a reason the customer will see. The report lists it under
--   Not audited by file name with that reason. Its amount is unknown, never $0, and it never counts in any total.
--
-- A closure can be undone once. Undo returns the file to the state it was in (Could not be read, or Needs
-- manual entry) and starts nothing by itself. A crashed run that the closure ended is reopened as it was: not
-- finished, no tries left, no worker holding it. Nothing about a run is ever judged from an old closure, so a
-- later "Read again" of the same run is an ordinary read. Undo never changes a report already issued; new reports are
-- blocked again until the file is resolved.
--
-- What can be closed is decided here (file_read_state), on the same facts as the staff pages' readStatus()
-- (apps/dd-web/src/read-status.ts): a file whose read failed, or a scan with no text layer, with no invoice.
-- A file that is still being read, or that has an invoice (a hand-entered one included), cannot be closed.
-- Closing a run that crashed on its last try ends that run in the same transaction (lease cleared, records
-- kept), so a sample audit's conversion is not held up by it, and a slow worker that finishes later is refused.
--
-- FileClosure and FileReplacement are written only through close_file and undo_file_closure. These guards hold
-- as soon as the migration is applied, before the new web app or worker is deployed.
--
-- Rollout: stop the worker, apply this migration, merge, deploy the worker. report_scope() gains a key, so a
-- report queued before the migration and built after it is refused once ("Export again").

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
CREATE TABLE "FileClosure" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "customer_id" UUID NOT NULL,
  "document_id" UUID NOT NULL,
  -- replaced or not_audited.
  "outcome" TEXT NOT NULL,
  -- The reason the customer sees. Required for not_audited, absent for replaced.
  "reason" TEXT,
  -- Staff only. Never in the report, the CSV, the portal or the issued report record.
  "staff_note" TEXT,
  -- What the staff pages showed before closing: failed (Could not be read) or manual (Needs manual entry).
  "prior_state" TEXT NOT NULL,
  -- The extract run that had crashed on its last try and was ended by this closure, if any.
  "ended_run_id" UUID,
  "closed_by_sub" TEXT NOT NULL,
  "closed_by_name" TEXT NOT NULL,
  "closed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "closed_event_id" UUID NOT NULL,
  "undone_by_sub" TEXT,
  "undone_by_name" TEXT,
  "undone_at" TIMESTAMPTZ(6),
  "undone_event_id" UUID,
  CONSTRAINT "FileClosure_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "FileClosure_outcome_check" CHECK ("outcome" IN ('replaced', 'not_audited')),
  CONSTRAINT "FileClosure_prior_state_check" CHECK ("prior_state" IN ('failed', 'manual')),
  CONSTRAINT "FileClosure_reason_check" CHECK (
    ("reason" IS NOT NULL) = ("outcome" = 'not_audited')
    AND ("reason" IS NULL OR char_length(btrim("reason")) BETWEEN 1 AND 500)
  ),
  CONSTRAINT "FileClosure_staff_note_check" CHECK ("staff_note" IS NULL OR char_length(btrim("staff_note")) BETWEEN 1 AND 2000),
  CONSTRAINT "FileClosure_undo_check" CHECK (
    ("undone_at" IS NULL) = ("undone_by_sub" IS NULL)
    AND ("undone_at" IS NULL) = ("undone_by_name" IS NULL)
    AND ("undone_at" IS NULL) = ("undone_event_id" IS NULL)
  ),
  CONSTRAINT "FileClosure_customer_fkey" FOREIGN KEY ("customer_id")
    REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "FileClosure_document_fkey" FOREIGN KEY ("document_id", "customer_id")
    REFERENCES "Document"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "FileClosure_ended_run_fkey" FOREIGN KEY ("ended_run_id", "customer_id")
    REFERENCES "ProcessingRun"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT
);
-- One live decision per file.
CREATE UNIQUE INDEX "FileClosure_current_key" ON "FileClosure"("document_id") WHERE "undone_at" IS NULL;
CREATE INDEX "FileClosure_customer_id_idx" ON "FileClosure"("customer_id");
CREATE INDEX "FileClosure_ended_run_id_idx" ON "FileClosure"("ended_run_id");

-- The files that replace a closed file. Rows belong to their closure and share its lifetime: once the
-- closure is undone they are history.
CREATE TABLE "FileReplacement" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "customer_id" UUID NOT NULL,
  "closure_id" UUID NOT NULL,
  -- The replaced file: the closure's document.
  "document_id" UUID NOT NULL,
  "replacement_document_id" UUID NOT NULL,
  CONSTRAINT "FileReplacement_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "FileReplacement_self_check" CHECK ("document_id" <> "replacement_document_id"),
  CONSTRAINT "FileReplacement_closure_key" UNIQUE ("closure_id", "replacement_document_id"),
  CONSTRAINT "FileReplacement_customer_fkey" FOREIGN KEY ("customer_id")
    REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "FileReplacement_closure_fkey" FOREIGN KEY ("closure_id")
    REFERENCES "FileClosure"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "FileReplacement_document_fkey" FOREIGN KEY ("document_id", "customer_id")
    REFERENCES "Document"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "FileReplacement_replacement_fkey" FOREIGN KEY ("replacement_document_id", "customer_id")
    REFERENCES "Document"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX "FileReplacement_customer_id_idx" ON "FileReplacement"("customer_id");
CREATE INDEX "FileReplacement_replacement_idx" ON "FileReplacement"("replacement_document_id");

-- A decision keeps its reason and note. Undo fills the undo columns once and changes nothing else.
-- A sample data purge deletes a prospect's rows in its own transaction (sample_purging). Nothing else may.
CREATE FUNCTION file_closure_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF sample_purging(OLD.customer_id) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'A file closure is kept.';
  END IF;
  IF OLD.undone_at IS NOT NULL
     OR NEW.id IS DISTINCT FROM OLD.id OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
     OR NEW.document_id IS DISTINCT FROM OLD.document_id OR NEW.outcome IS DISTINCT FROM OLD.outcome
     OR NEW.reason IS DISTINCT FROM OLD.reason OR NEW.staff_note IS DISTINCT FROM OLD.staff_note
     OR NEW.prior_state IS DISTINCT FROM OLD.prior_state OR NEW.ended_run_id IS DISTINCT FROM OLD.ended_run_id
     OR NEW.closed_by_sub IS DISTINCT FROM OLD.closed_by_sub OR NEW.closed_by_name IS DISTINCT FROM OLD.closed_by_name
     OR NEW.closed_at IS DISTINCT FROM OLD.closed_at OR NEW.closed_event_id IS DISTINCT FROM OLD.closed_event_id THEN
    RAISE EXCEPTION 'A file closure is kept.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER file_closure_immutable
  BEFORE UPDATE OR DELETE ON "FileClosure"
  FOR EACH ROW EXECUTE FUNCTION file_closure_immutable();

CREATE FUNCTION file_replacement_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  -- A sample data purge deletes this prospect's rows in its own transaction (sample_purging). Nothing else may.
  IF TG_OP = 'DELETE' AND sample_purging(OLD.customer_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'A file replacement is kept.';
END;
$$;

CREATE TRIGGER file_replacement_immutable
  BEFORE UPDATE OR DELETE ON "FileReplacement"
  FOR EACH ROW EXECUTE FUNCTION file_replacement_immutable();

-- An expired sample audit's files are never closed or reopened (E3a's guard, as on every prospect table).
CREATE TRIGGER prospect_write_guard BEFORE INSERT OR UPDATE ON "FileClosure"
  FOR EACH ROW EXECUTE FUNCTION prospect_write_guard();
CREATE TRIGGER prospect_write_guard BEFORE INSERT OR UPDATE ON "FileReplacement"
  FOR EACH ROW EXECUTE FUNCTION prospect_write_guard();

-- ---------------------------------------------------------------------------
-- Read helpers
-- ---------------------------------------------------------------------------

-- The live closure of a file, or null.
CREATE FUNCTION file_closure_id(p_document uuid) RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT id FROM "FileClosure" WHERE document_id = p_document AND undone_at IS NULL;
$$;

-- Where a stored file's read stands, on the facts readStatus() (apps/dd-web/src/read-status.ts) uses, so the
-- database and the staff pages agree on which files can be closed. The constants match MAX_READ_TRIES and
-- STOPPED_AFTER_SECONDS there; the worker's extraction lease is 900 seconds and is not renewed.
--
--   invoice  the file has an invoice (read, or started by hand). Not closable.
--   reading  a run is waiting or being read, or the file has no run yet. Not closable.
--   manual   the current run finished and a page has no text layer: a scan for manual entry. Closable.
--   failed   the current run finished without an invoice, or crashed on its last try. Closable.
--
-- The current run is one still open, else the one that ended last: a crashed run has no end time and ended
-- after any run that finished before it could be claimed.
CREATE FUNCTION file_read_state(p_document uuid) RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_run record;
BEGIN
  IF EXISTS (SELECT 1 FROM "Invoice" i WHERE i.document_id = p_document) THEN
    RETURN 'invoice';
  END IF;
  SELECT * INTO v_run
  FROM (
    SELECT r.id, r.finished_at, r.started_at, r.page_records,
           (r.finished_at IS NULL AND r.attempts >= 3
            AND (r.lease_token IS NULL OR r.leased_at IS NULL OR r.leased_at < now() - interval '1200 seconds')) AS stopped
    FROM "ProcessingRun" r
    WHERE r.document_id = p_document AND r.kind = 'extract'
  ) AS runs
  -- An open run first; then a crashed run, then the latest to finish, with ties as readStatus() meets them.
  ORDER BY (runs.finished_at IS NULL AND NOT runs.stopped) DESC, runs.finished_at IS NULL DESC, runs.finished_at DESC,
           runs.started_at DESC, runs.id DESC
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN 'reading';
  END IF;
  IF v_run.finished_at IS NULL AND v_run.stopped IS NOT TRUE THEN
    RETURN 'reading';
  END IF;
  IF v_run.finished_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(v_run.page_records) = 'array' THEN v_run.page_records ELSE '[]'::jsonb END
    ) AS page
    WHERE page->>'status' = 'no_text_layer'
  ) THEN
    RETURN 'manual';
  END IF;
  RETURN 'failed';
END;
$$;

-- ---------------------------------------------------------------------------
-- Guards. A closed file is not read again and gets no invoice until the closure is undone.
-- ---------------------------------------------------------------------------
CREATE FUNCTION file_closure_run_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_document uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.document_id ELSE NEW.document_id END;
BEGIN
  IF TG_OP = 'DELETE' AND sample_purging(OLD.customer_id) THEN
    RETURN OLD;
  END IF;
  IF v_document IS NOT NULL AND file_closure_id(v_document) IS NOT NULL THEN
    RAISE EXCEPTION 'This file is closed as replaced or not audited. Undo that before it is read again.' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER file_closure_run_guard
  BEFORE INSERT OR UPDATE OR DELETE ON "ProcessingRun"
  FOR EACH ROW EXECUTE FUNCTION file_closure_run_guard();

CREATE FUNCTION file_closure_invoice_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.document_id IS NOT NULL AND file_closure_id(NEW.document_id) IS NOT NULL THEN
    RAISE EXCEPTION 'This file is closed as replaced or not audited. Undo that before it gets an invoice.' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER file_closure_invoice_guard
  BEFORE INSERT ON "Invoice"
  FOR EACH ROW EXECUTE FUNCTION file_closure_invoice_guard();

-- ---------------------------------------------------------------------------
-- Report scope: live closures are part of what a report is built on. A closure made or undone after a report
-- is queued changes the scope, and the worker refuses the build (export.ts, report/run.ts).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION report_scope(p_customer uuid) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'approved', COALESCE((
      SELECT jsonb_agg(jsonb_build_array(i.id, i.approved_event_id, i.approved_revision) ORDER BY i.id)
      FROM "Invoice" i
      WHERE i.customer_id = p_customer AND invoice_export_state(p_customer, i.id) = 'approved'
    ), '[]'::jsonb),
    'set_aside', COALESCE((
      SELECT jsonb_agg(jsonb_build_array(s.invoice_id, s.id) ORDER BY s.invoice_id)
      FROM "InvoiceSetAside" s
      WHERE s.customer_id = p_customer AND s.undone_at IS NULL AND invoice_export_state(p_customer, s.invoice_id) = 'set_aside'
    ), '[]'::jsonb),
    'replaced', COALESCE((
      SELECT jsonb_agg(jsonb_build_array(r.invoice_id, r.replacement_invoice_id) ORDER BY r.invoice_id)
      FROM "InvoiceReread" r
      WHERE r.customer_id = p_customer AND r.outcome = 'replaced'
    ), '[]'::jsonb),
    'closed', COALESCE((
      SELECT jsonb_agg(jsonb_build_array(f.document_id, f.id, f.outcome) ORDER BY f.document_id)
      FROM "FileClosure" f
      WHERE f.customer_id = p_customer AND f.undone_at IS NULL
    ), '[]'::jsonb)
  );
$$;

-- ---------------------------------------------------------------------------
-- Writers. Lock order is customer, then document, then its runs.
-- ---------------------------------------------------------------------------

-- Closes one stored file. p_outcome is 'replaced' (p_replacements names the files that cover it, and
-- p_covers_all is staff's confirmation that they cover everything in it) or 'not_audited' (p_reason is what the
-- customer sees). p_staff_note is optional and staff-only. Returns the closure id.
CREATE FUNCTION close_file(
  p_customer uuid,
  p_document uuid,
  p_outcome text,
  p_reason text,
  p_staff_note text,
  p_replacements uuid[],
  p_covers_all boolean,
  p_sub text,
  p_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_reason text := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_note text := NULLIF(btrim(COALESCE(p_staff_note, '')), '');
  v_replacements uuid[] := ARRAY(SELECT DISTINCT r FROM unnest(COALESCE(p_replacements, '{}'::uuid[])) AS r ORDER BY r);
  v_kind text;
  v_submission uuid;
  v_state text;
  v_replacement uuid;
  v_ended uuid;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  IF p_outcome IS NULL OR p_outcome NOT IN ('replaced', 'not_audited') THEN
    RAISE EXCEPTION 'Choose Replaced or Not audited.';
  END IF;
  IF p_outcome = 'not_audited' THEN
    IF v_reason IS NULL THEN
      RAISE EXCEPTION 'Enter the reason the customer will see.';
    END IF;
    IF char_length(v_reason) > 500 THEN
      RAISE EXCEPTION 'Keep the reason to 500 characters.';
    END IF;
    IF cardinality(v_replacements) > 0 THEN
      RAISE EXCEPTION 'A file closed as not audited has no replacement.';
    END IF;
  ELSE
    IF v_reason IS NOT NULL THEN
      RAISE EXCEPTION 'A replaced file has no customer reason. Use the staff note.';
    END IF;
    IF cardinality(v_replacements) = 0 THEN
      RAISE EXCEPTION 'Choose at least one file that replaces this one.';
    END IF;
    IF p_covers_all IS NOT TRUE THEN
      RAISE EXCEPTION 'Confirm that the chosen files cover everything in the original.';
    END IF;
  END IF;
  IF v_note IS NOT NULL AND char_length(v_note) > 2000 THEN
    RAISE EXCEPTION 'Keep the staff note to 2,000 characters.';
  END IF;

  SELECT kind INTO v_kind FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  PERFORM 1 FROM "Document" WHERE id = p_document AND customer_id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That file was not found.';
  END IF;
  PERFORM 1 FROM "ProcessingRun" WHERE document_id = p_document ORDER BY id FOR UPDATE;

  IF file_closure_id(p_document) IS NOT NULL THEN
    RAISE EXCEPTION 'This file is already closed.';
  END IF;
  v_state := file_read_state(p_document);
  IF v_state = 'invoice' THEN
    RAISE EXCEPTION 'This file already has an invoice. It cannot be closed.';
  ELSIF v_state = 'reading' THEN
    RAISE EXCEPTION 'This file is still being read. Wait for the read to finish.';
  END IF;

  -- A sample audit's replacements come from the same request. Nothing new is uploaded to a sample.
  IF v_kind = 'prospect' THEN
    SELECT submission_id INTO v_submission FROM "SampleIntake" WHERE document_id = p_document AND customer_id = p_customer;
  END IF;
  FOREACH v_replacement IN ARRAY v_replacements LOOP
    IF v_replacement = p_document THEN
      RAISE EXCEPTION 'A file cannot replace itself.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM "Document" WHERE id = v_replacement AND customer_id = p_customer) THEN
      RAISE EXCEPTION 'That replacement file was not found.';
    END IF;
    IF v_kind = 'prospect' AND NOT EXISTS (
      SELECT 1 FROM "SampleIntake" WHERE document_id = v_replacement AND customer_id = p_customer AND submission_id = v_submission
    ) THEN
      RAISE EXCEPTION 'A sample audit file can be replaced only by another file from the same request.';
    END IF;
    -- No circle: following live replacements from the chosen file must never reach this file.
    IF EXISTS (
      WITH RECURSIVE chain(document_id, depth) AS (
        SELECT v_replacement, 0
        UNION
        SELECT fr.replacement_document_id, chain.depth + 1
        FROM chain
        JOIN "FileClosure" fc ON fc.document_id = chain.document_id AND fc.undone_at IS NULL
        JOIN "FileReplacement" fr ON fr.closure_id = fc.id
        WHERE chain.depth < 100
      )
      SELECT 1 FROM chain WHERE chain.document_id = p_document
    ) THEN
      RAISE EXCEPTION 'That would make a circle: this file already stands in for the chosen one.';
    END IF;
    IF file_closure_id(v_replacement) IS NOT NULL THEN
      RAISE EXCEPTION 'A replacement cannot be a file that is itself closed. Undo its closure first, or choose another file.';
    END IF;
  END LOOP;

  -- A run that crashed on its last try ends now: lease cleared, its records kept. A worker that still holds
  -- the old lease is refused when it finishes (finishRun), and the run guard refuses any later change.
  UPDATE "ProcessingRun"
  SET finished_at = clock_timestamp(), lease_token = NULL, leased_at = NULL
  WHERE id = (
    SELECT id FROM "ProcessingRun"
    WHERE document_id = p_document AND kind = 'extract' AND finished_at IS NULL
    ORDER BY started_at DESC, id DESC
    LIMIT 1
  )
  RETURNING id INTO v_ended;

  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'file_closed',
          jsonb_build_object(
            'document_id', p_document, 'outcome', p_outcome, 'reason', v_reason, 'prior_state', v_state,
            'replacements', to_jsonb(v_replacements), 'ended_run_id', v_ended, 'has_staff_note', v_note IS NOT NULL,
            'reviewer_sub', btrim(p_sub)))
  RETURNING id INTO v_event;
  INSERT INTO "FileClosure" (customer_id, document_id, outcome, reason, staff_note, prior_state, ended_run_id,
                             closed_by_sub, closed_by_name, closed_event_id)
  VALUES (p_customer, p_document, p_outcome, v_reason, v_note, v_state, v_ended, btrim(p_sub), btrim(p_name), v_event)
  RETURNING id INTO v_id;
  INSERT INTO "FileReplacement" (customer_id, closure_id, document_id, replacement_document_id)
  SELECT p_customer, v_id, p_document, r FROM unnest(v_replacements) AS r;
  RETURN v_id;
END;
$$;

-- p_closure is the closure the reviewer saw. If it is no longer the live one (undone, or undone and closed
-- again), the undo is refused, so a stale tab cannot undo a newer decision.
--
-- The run this closure ended goes back to not finished, with its tries and records as they were. The run guard
-- kept it unchanged while the file was closed. It has no tries left, so no worker claims it, and its lease stays
-- cleared, so a slow worker is still refused: nothing is read again until someone asks.
CREATE FUNCTION undo_file_closure(p_customer uuid, p_document uuid, p_closure uuid, p_sub text, p_name text) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id uuid;
  v_ended uuid;
  v_event uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  PERFORM 1 FROM "Document" WHERE id = p_document AND customer_id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That file was not found.';
  END IF;
  SELECT id, ended_run_id INTO v_id, v_ended FROM "FileClosure"
  WHERE document_id = p_document AND customer_id = p_customer AND undone_at IS NULL
  FOR UPDATE;
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'This file is not closed.';
  END IF;
  IF (v_id = p_closure) IS NOT TRUE THEN
    RAISE EXCEPTION 'This changed since you opened it. Reload.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'file_closure_undone',
          jsonb_build_object('document_id', p_document, 'closure_id', v_id, 'reviewer_sub', btrim(p_sub)))
  RETURNING id INTO v_event;
  UPDATE "FileClosure"
  SET undone_by_sub = btrim(p_sub), undone_by_name = btrim(p_name), undone_at = clock_timestamp(), undone_event_id = v_event
  WHERE id = v_id;
  -- After the closure is undone, because the run guard refuses any change to a closed file's run.
  UPDATE "ProcessingRun" SET finished_at = NULL WHERE id = v_ended;
END;
$$;

-- ---------------------------------------------------------------------------
-- Portal: the customer's upload list shows Not audited with the reason, or Replaced. The replacement is named
-- only when the customer uploaded it. Staff notes and run details never appear.
-- ---------------------------------------------------------------------------
DROP VIEW portal_upload;
DROP FUNCTION portal_upload_rows();

CREATE FUNCTION portal_upload_rows()
RETURNS TABLE (upload_id uuid, file_name text, received_at timestamptz, status text, reason text, removable boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN QUERY
  WITH outcome AS (
    SELECT u.id,
           u.file_name,
           u.created_at,
           (u.state = 'queued' AND u.lease_token IS NULL) AS removable,
           CASE
             WHEN u.state = 'removed' THEN 'removed'
             WHEN u.state = 'rejected' THEN 'refused'
             WHEN closure.outcome = 'not_audited' THEN 'not_audited'
             WHEN closure.outcome = 'replaced' THEN 'replaced'
             WHEN u.state = 'queued' AND u.lease_token IS NOT NULL THEN 'reading'
             WHEN u.state = 'queued' OR run.id IS NULL THEN 'waiting'
             WHEN run.finished_at IS NULL AND run.lease_token IS NOT NULL THEN 'reading'
             WHEN run.finished_at IS NULL THEN 'waiting'
             WHEN run.invoice_id IS NOT NULL THEN 'read'
             WHEN EXISTS (
               SELECT 1 FROM jsonb_array_elements(
                 CASE WHEN jsonb_typeof(run.page_records) = 'array' THEN run.page_records ELSE '[]'::jsonb END
               ) AS page
               WHERE page->>'status' = 'no_text_layer'
             ) THEN 'manual'
             ELSE 'failed'
           END AS outcome,
           CASE
             WHEN u.state = 'rejected' THEN u.reason
             ELSE (
               SELECT CASE WHEN page->>'reason' = 'identity_conflict' THEN 'several_invoices' ELSE page->>'reason' END
               FROM jsonb_array_elements(
                 CASE WHEN jsonb_typeof(run.page_records) = 'array' THEN run.page_records ELSE '[]'::jsonb END
               ) AS page
               WHERE page->>'status' = 'failed'
               LIMIT 1
             )
           END AS raw_reason,
           closure.reason AS closure_reason,
           closure.id AS closure_id
    FROM "PortalUpload" u
    LEFT JOIN LATERAL (
      SELECT r.id, r.finished_at, r.lease_token, r.invoice_id, r.page_records
      FROM "ProcessingRun" r
      WHERE r.customer_id = u.customer_id
        AND r.document_id = u.document_id
        AND r.kind = 'extract'
      ORDER BY r.started_at DESC, r.id DESC
      LIMIT 1
    ) AS run ON true
    LEFT JOIN LATERAL (
      SELECT fc.id, fc.outcome, fc.reason
      FROM "FileClosure" fc
      WHERE fc.customer_id = u.customer_id
        AND fc.document_id = u.document_id
        AND fc.undone_at IS NULL
    ) AS closure ON true
    WHERE u.customer_id = app_customer_id()
  )
  SELECT o.id,
         o.file_name,
         o.created_at,
         (CASE o.outcome
           WHEN 'removed' THEN 'Removed'
           WHEN 'waiting' THEN 'Received'
           WHEN 'reading' THEN 'Being read'
           WHEN 'read' THEN 'In review'
           WHEN 'manual' THEN 'In review'
           WHEN 'not_audited' THEN 'Not audited'
           WHEN 'replaced' THEN 'Replaced'
           ELSE 'Couldn''t process'
         END)::text,
         (CASE
           WHEN o.outcome IN ('refused', 'failed') THEN portal_upload_reason(o.raw_reason)
           WHEN o.outcome = 'not_audited' THEN o.closure_reason
           WHEN o.outcome = 'replaced' THEN (
             -- The replacing files the customer uploaded, by name. Staff uploads are not named.
             SELECT string_agg(name, ', ' ORDER BY name)
             FROM (
               SELECT DISTINCT pu.file_name AS name
               FROM "FileReplacement" fr
               JOIN "PortalUpload" pu
                 ON pu.document_id = fr.replacement_document_id AND pu.customer_id = fr.customer_id AND pu.state <> 'removed'
               WHERE fr.closure_id = o.closure_id
             ) AS names
           )
           ELSE NULL
         END)::text,
         (o.removable IS TRUE)
  FROM outcome o
  ORDER BY o.created_at DESC, o.id DESC
  LIMIT 200;
END
$fn$;

GRANT CREATE ON SCHEMA public TO dd_portal_reader;
ALTER FUNCTION portal_upload_rows() OWNER TO dd_portal_reader;
REVOKE CREATE ON SCHEMA public FROM dd_portal_reader;

CREATE VIEW portal_upload WITH (security_invoker = true) AS
SELECT upload_id, file_name, received_at, status, reason, removable FROM portal_upload_rows();

-- ---------------------------------------------------------------------------
-- Sample data purge: the new tables go with the prospect. FileClosure points at the file's run, so both are
-- deleted before ProcessingRun. The must-be-empty list (sample_purge_empty_tables) is unchanged.
-- ---------------------------------------------------------------------------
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
    'FileReplacement', 'FileClosure',
    'ProcessingRun', 'Invoice', 'ContractTerm', 'ContractVersion', 'Contract', 'Biller', 'Document',
    'CustomerConfigVersion', 'AuditEvent', 'SampleProspect'
  ]::text[]
$fn$;

-- ---------------------------------------------------------------------------
-- Grants. dd_app reads the new tables and writes them only through the functions. The portal reader reads
-- them for the upload list, on the customer's own rows.
-- ---------------------------------------------------------------------------
ALTER TABLE "FileClosure" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FileReplacement" ENABLE ROW LEVEL SECURITY;
CREATE POLICY dd_app_all ON "FileClosure" FOR ALL TO dd_app USING (true) WITH CHECK (true);
CREATE POLICY dd_app_all ON "FileReplacement" FOR ALL TO dd_app USING (true) WITH CHECK (true);
CREATE POLICY dd_portal_customer ON "FileClosure"
  FOR SELECT TO dd_portal_reader
  USING (customer_id = app_customer_id());
CREATE POLICY dd_portal_customer ON "FileReplacement"
  FOR SELECT TO dd_portal_reader
  USING (customer_id = app_customer_id());

REVOKE ALL ON TABLE "FileClosure", "FileReplacement" FROM PUBLIC, dd_portal, dd_portal_reader;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE "FileClosure", "FileReplacement" FROM dd_app;
GRANT SELECT ON TABLE "FileClosure", "FileReplacement" TO dd_app;
GRANT SELECT ON TABLE "FileClosure", "FileReplacement" TO dd_portal_reader;

REVOKE ALL ON FUNCTION file_closure_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION file_replacement_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION file_closure_id(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION file_read_state(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION file_closure_run_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION file_closure_invoice_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION close_file(uuid, uuid, text, text, text, uuid[], boolean, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION undo_file_closure(uuid, uuid, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_upload_rows() FROM PUBLIC;
REVOKE ALL ON portal_upload FROM PUBLIC;

GRANT EXECUTE ON FUNCTION file_closure_immutable() TO dd_app;
GRANT EXECUTE ON FUNCTION file_replacement_immutable() TO dd_app;
GRANT EXECUTE ON FUNCTION file_closure_id(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION file_read_state(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION file_closure_run_guard() TO dd_app;
GRANT EXECUTE ON FUNCTION file_closure_invoice_guard() TO dd_app;
GRANT EXECUTE ON FUNCTION close_file(uuid, uuid, text, text, text, uuid[], boolean, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION undo_file_closure(uuid, uuid, uuid, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION portal_upload_rows() TO dd_portal;
GRANT SELECT ON portal_upload TO dd_portal;
