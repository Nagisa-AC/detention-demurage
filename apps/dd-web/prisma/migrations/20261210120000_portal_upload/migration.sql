-- Customer portal upload.
-- The portal confirms a file it presigned under uploads/<customer>/<upload id>.pdf and records it here as queued.
-- dd_portal cannot write this table. It calls portal_confirm_upload, which resolves the customer
-- from the Cognito sub through portal_customer_id and refuses anything else.
-- The worker (dd_app) downloads the file, checks it again, stores those exact bytes under documents/, and then writes the same
-- Document, extract ProcessingRun and upload_received AuditEvent that staff intake writes.
-- Nothing in this migration changes Document, ProcessingRun or AuditEvent.

CREATE TABLE "PortalUpload" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "portal_user_id" UUID NOT NULL,
    "file_name" TEXT NOT NULL,
    "byte_size" INTEGER NOT NULL,
    "storage_key" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'queued',
    "reason" TEXT,
    "document_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(6),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lease_token" UUID,
    "leased_at" TIMESTAMPTZ(6),

    CONSTRAINT "PortalUpload_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "PortalUpload_customer_id_idx" ON "PortalUpload"("customer_id");
CREATE INDEX "PortalUpload_queued_idx" ON "PortalUpload"("created_at") WHERE state = 'queued';

ALTER TABLE "PortalUpload"
  ADD CONSTRAINT "PortalUpload_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "PortalUpload"
  ADD CONSTRAINT "PortalUpload_portal_user_id_fkey"
  FOREIGN KEY ("portal_user_id") REFERENCES "PortalUser"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- The document must belong to the same customer.
ALTER TABLE "PortalUpload"
  ADD CONSTRAINT "PortalUpload_document_customer_fkey"
  FOREIGN KEY ("document_id", "customer_id") REFERENCES "Document"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "PortalUpload" ADD CONSTRAINT "PortalUpload_key_check"
  CHECK (storage_key = 'uploads/' || customer_id::text || '/' || id::text || '.pdf');
ALTER TABLE "PortalUpload" ADD CONSTRAINT "PortalUpload_size_check"
  CHECK (byte_size BETWEEN 5 AND 26214400);
ALTER TABLE "PortalUpload" ADD CONSTRAINT "PortalUpload_name_check"
  CHECK (length(btrim(file_name)) BETWEEN 1 AND 200);
ALTER TABLE "PortalUpload" ADD CONSTRAINT "PortalUpload_state_check"
  CHECK (
    (state = 'queued' AND document_id IS NULL AND reason IS NULL AND finished_at IS NULL)
    OR (state = 'accepted' AND document_id IS NOT NULL AND reason IS NULL AND finished_at IS NOT NULL)
    OR (state = 'rejected' AND document_id IS NULL AND reason IS NOT NULL AND finished_at IS NOT NULL)
  );

ALTER TABLE "PortalUpload" ENABLE ROW LEVEL SECURITY;

-- The worker and staff app. dd_app may move an upload out of queued; it cannot insert or delete one.
CREATE POLICY dd_app_all ON "PortalUpload" FOR ALL TO dd_app USING (true) WITH CHECK (true);
CREATE POLICY dd_portal_customer ON "PortalUpload"
  FOR SELECT TO dd_portal_reader
  USING (customer_id = app_customer_id());

REVOKE ALL ON TABLE "PortalUpload" FROM PUBLIC, dd_app, dd_portal, dd_portal_reader;
GRANT SELECT, UPDATE ON TABLE "PortalUpload" TO dd_app;
GRANT SELECT ON TABLE "PortalUpload" TO dd_portal_reader;

-- The customer for a portal call. NULL unless the sub resolves and matches the transaction's customer.
CREATE FUNCTION portal_upload_customer(p_sub text) RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  found_customer uuid;
BEGIN
  found_customer := portal_customer_id(p_sub);
  IF found_customer IS NULL OR (found_customer = app_customer_id()) IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  RETURN found_customer;
END
$fn$;

-- True only when the latest settings version turned real documents on. The same read staff intake and the worker use.
CREATE FUNCTION portal_accepts_uploads(p_sub text) RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  found_customer uuid;
  flag text;
BEGIN
  found_customer := portal_upload_customer(p_sub);
  IF found_customer IS NULL THEN
    RETURN false;
  END IF;
  SELECT v.config->>'accepts_real_documents' INTO flag
  FROM "CustomerConfigVersion" v
  WHERE v.customer_id = found_customer
  ORDER BY v.version DESC
  LIMIT 1;
  RETURN (flag = 'true') IS TRUE;
END
$fn$;

-- Records one checked upload as queued for the worker. Returns the upload id.
-- Refuses a sub that does not resolve, a customer with real documents off, and a key that is not this customer's.
-- Confirming the same upload twice, even at the same moment, records it once.
CREATE FUNCTION portal_confirm_upload(p_sub text, p_upload_id uuid, p_byte_size integer, p_file_name text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  found_customer uuid;
  found_user uuid;
  existing_customer uuid;
  inserted uuid;
BEGIN
  found_customer := portal_upload_customer(p_sub);
  IF found_customer IS NULL THEN
    RAISE EXCEPTION 'The portal session did not resolve.' USING ERRCODE = '42501';
  END IF;
  IF portal_accepts_uploads(p_sub) IS NOT TRUE THEN
    RAISE EXCEPTION 'This customer does not accept real documents.' USING ERRCODE = '42501';
  END IF;
  IF p_upload_id IS NULL THEN
    RAISE EXCEPTION 'The upload id is missing.' USING ERRCODE = '22023';
  END IF;

  SELECT u.id INTO found_user FROM "PortalUser" u WHERE u.cognito_sub = p_sub AND u.customer_id = found_customer;
  IF found_user IS NULL THEN
    RAISE EXCEPTION 'The portal user was not found.' USING ERRCODE = '42501';
  END IF;

  INSERT INTO "PortalUpload" (id, customer_id, portal_user_id, file_name, byte_size, storage_key)
  VALUES (
    p_upload_id,
    found_customer,
    found_user,
    btrim(p_file_name),
    p_byte_size,
    'uploads/' || found_customer::text || '/' || p_upload_id::text || '.pdf'
  )
  ON CONFLICT (id) DO NOTHING
  RETURNING id INTO inserted;

  IF inserted IS NULL THEN
    -- Another call recorded it first. It must be this customer's.
    SELECT u.customer_id INTO existing_customer FROM "PortalUpload" u WHERE u.id = p_upload_id;
    IF (existing_customer = found_customer) IS NOT TRUE THEN
      RAISE EXCEPTION 'The upload was not found.' USING ERRCODE = '42501';
    END IF;
    RETURN p_upload_id;
  END IF;

  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (
    found_customer,
    'portal:' || found_user::text,
    'portal_upload_queued',
    jsonb_build_object('portal_upload_id', p_upload_id, 'portal_user_id', found_user, 'byte_size', p_byte_size)
  );
  RETURN p_upload_id;
END
$fn$;

-- Records a refused confirm, with the same upload_rejected action and reason codes staff intake writes,
-- so the refusal shows on the staff customer page.
CREATE FUNCTION portal_reject_upload(p_sub text, p_reason text) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  found_customer uuid;
  found_user uuid;
BEGIN
  found_customer := portal_upload_customer(p_sub);
  IF found_customer IS NULL THEN
    RAISE EXCEPTION 'The portal session did not resolve.' USING ERRCODE = '42501';
  END IF;
  IF p_reason IS NULL OR p_reason NOT IN ('missing', 'too_large', 'malformed', 'not_synthetic') THEN
    RAISE EXCEPTION 'The reason is not known.' USING ERRCODE = '22023';
  END IF;
  SELECT u.id INTO found_user FROM "PortalUser" u WHERE u.cognito_sub = p_sub AND u.customer_id = found_customer;
  IF found_user IS NULL THEN
    RAISE EXCEPTION 'The portal user was not found.' USING ERRCODE = '42501';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (
    found_customer,
    'portal:' || found_user::text,
    'upload_rejected',
    jsonb_build_object('reason', p_reason, 'portal_user_id', found_user)
  );
END
$fn$;

-- A reason code the customer may see. Anything else, including worker errors, is "failed".
CREATE FUNCTION portal_upload_reason(p_reason text) RETURNS text
LANGUAGE sql
IMMUTABLE
AS $fn$
  SELECT CASE
    WHEN p_reason IN ('missing', 'too_large', 'too_many_pages', 'malformed', 'encrypted', 'not_synthetic', 'several_invoices')
      THEN p_reason
    ELSE 'failed'
  END
$fn$;

-- The customer's own uploads with a simple status. No findings, no money, no page text, no staff conflicts.
-- Received: waiting. Being read: a worker holds it. In review: an invoice was read, or the file went to
-- staff for manual reading (a page with no text layer). Couldn't process: refused at intake, or the read
-- finished without an invoice, with a reason code from portal_upload_reason.
CREATE FUNCTION portal_upload_rows()
RETURNS TABLE (upload_id uuid, file_name text, received_at timestamptz, status text, reason text)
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
           CASE
             WHEN u.state = 'rejected' THEN 'refused'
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
           END AS raw_reason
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
    WHERE u.customer_id = app_customer_id()
  )
  SELECT o.id,
         o.file_name,
         o.created_at,
         (CASE o.outcome
           WHEN 'waiting' THEN 'Received'
           WHEN 'reading' THEN 'Being read'
           WHEN 'read' THEN 'In review'
           WHEN 'manual' THEN 'In review'
           ELSE 'Couldn''t process'
         END)::text,
         (CASE WHEN o.outcome IN ('refused', 'failed') THEN portal_upload_reason(o.raw_reason) ELSE NULL END)::text
  FROM outcome o
  ORDER BY o.created_at DESC, o.id DESC
  LIMIT 200;
END
$fn$;

GRANT CREATE ON SCHEMA public TO dd_portal_reader;
ALTER FUNCTION portal_upload_rows() OWNER TO dd_portal_reader;
REVOKE CREATE ON SCHEMA public FROM dd_portal_reader;

CREATE VIEW portal_upload WITH (security_invoker = true) AS
SELECT upload_id, file_name, received_at, status, reason FROM portal_upload_rows();

REVOKE ALL ON FUNCTION portal_upload_customer(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_accepts_uploads(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_confirm_upload(text, uuid, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_reject_upload(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_upload_rows() FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_upload_reason(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION portal_upload_reason(text) TO dd_portal_reader;
REVOKE ALL ON portal_upload FROM PUBLIC;

GRANT EXECUTE ON FUNCTION portal_accepts_uploads(text) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_confirm_upload(text, uuid, integer, text) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_reject_upload(text, text) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_upload_rows() TO dd_portal;
GRANT SELECT ON portal_upload TO dd_portal;
