-- Customer portal upload: remove before reading.
-- A customer may remove an upload while it is still queued and no worker holds a lease on it.
-- dd_portal still cannot write the table. It calls portal_remove_upload, which resolves the customer
-- from the Cognito sub through portal_customer_id, marks the upload removed and writes an audit event.
-- Nothing is deleted from S3: the portal key has no delete permission, and the 7-day uploads/ lifecycle removes the object.
-- The worker only claims state = 'queued', so it never reads a removed upload.

ALTER TABLE "PortalUpload" DROP CONSTRAINT "PortalUpload_state_check";
ALTER TABLE "PortalUpload" ADD CONSTRAINT "PortalUpload_state_check"
  CHECK (
    (state = 'queued' AND document_id IS NULL AND reason IS NULL AND finished_at IS NULL)
    OR (state = 'accepted' AND document_id IS NOT NULL AND reason IS NULL AND finished_at IS NOT NULL)
    OR (state = 'rejected' AND document_id IS NULL AND reason IS NOT NULL AND finished_at IS NOT NULL)
    OR (state = 'removed' AND document_id IS NULL AND reason IS NULL AND finished_at IS NOT NULL AND lease_token IS NULL)
  );

-- Removes one upload for the signed-in customer. Returns 'removed', or 'started' when a worker has claimed
-- or finished it. Any lease, live or expired, counts as claimed: the database does not know the worker's
-- lease length, and the portal shows such an upload as "Being read".
-- The update re-checks state and lease under the row lock, so a remove racing a claim ends in exactly one of them.
-- Removing an upload that is already removed returns 'removed' again and writes no second event.
-- Another customer's upload, or an unknown id, is refused as not found.
CREATE FUNCTION portal_remove_upload(p_sub text, p_upload_id uuid) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  found_customer uuid;
  found_user uuid;
  moved uuid;
  current_state text;
BEGIN
  found_customer := portal_upload_customer(p_sub);
  IF found_customer IS NULL THEN
    RAISE EXCEPTION 'The portal session did not resolve.' USING ERRCODE = '42501';
  END IF;
  IF p_upload_id IS NULL THEN
    RAISE EXCEPTION 'The upload id is missing.' USING ERRCODE = '22023';
  END IF;
  SELECT u.id INTO found_user FROM "PortalUser" u WHERE u.cognito_sub = p_sub AND u.customer_id = found_customer;
  IF found_user IS NULL THEN
    RAISE EXCEPTION 'The portal user was not found.' USING ERRCODE = '42501';
  END IF;

  UPDATE "PortalUpload" AS upload
  SET state = 'removed', finished_at = now()
  WHERE upload.id = p_upload_id
    AND upload.customer_id = found_customer
    AND upload.state = 'queued'
    AND upload.lease_token IS NULL
  RETURNING upload.id INTO moved;

  IF moved IS NOT NULL THEN
    INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
    VALUES (
      found_customer,
      'portal:' || found_user::text,
      'portal_upload_removed',
      jsonb_build_object('portal_upload_id', p_upload_id, 'portal_user_id', found_user)
    );
    RETURN 'removed';
  END IF;

  SELECT u.state INTO current_state FROM "PortalUpload" u WHERE u.id = p_upload_id AND u.customer_id = found_customer;
  IF current_state IS NULL THEN
    RAISE EXCEPTION 'The upload was not found.' USING ERRCODE = '42501';
  END IF;
  IF current_state = 'removed' THEN
    RETURN 'removed';
  END IF;
  RETURN 'started';
END
$fn$;

-- The list gains Removed and a removable flag. The flag uses the same test as portal_remove_upload.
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
           WHEN 'removed' THEN 'Removed'
           WHEN 'waiting' THEN 'Received'
           WHEN 'reading' THEN 'Being read'
           WHEN 'read' THEN 'In review'
           WHEN 'manual' THEN 'In review'
           ELSE 'Couldn''t process'
         END)::text,
         (CASE WHEN o.outcome IN ('refused', 'failed') THEN portal_upload_reason(o.raw_reason) ELSE NULL END)::text,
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

REVOKE ALL ON FUNCTION portal_remove_upload(text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_upload_rows() FROM PUBLIC;
REVOKE ALL ON portal_upload FROM PUBLIC;

GRANT EXECUTE ON FUNCTION portal_remove_upload(text, uuid) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_upload_rows() TO dd_portal;
GRANT SELECT ON portal_upload TO dd_portal;
