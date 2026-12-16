-- Public sample audit intake (E2).
-- Someone with no account sends 1 to 10 invoice PDFs from the portal's public /sample-audit page.
-- dd_portal cannot read or write these tables. It calls the SECURITY DEFINER functions below, and every
-- call after portal_sample_open must carry the sha256 of the submission's token. An id alone opens nothing.
-- Nothing here reads or writes Customer, Document or any other customer table. customer_id stays NULL
-- until E3 converts a submission into a customer.

CREATE TABLE "SampleSubmission" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "token_hash" BYTEA NOT NULL,
    "email" TEXT NOT NULL,
    "contact_name" TEXT NOT NULL,
    "company" TEXT NOT NULL,
    "ip_hash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "statement_version" TEXT NOT NULL,
    "statement_accepted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finalized_at" TIMESTAMPTZ(6),
    "finalize_lease" UUID,
    "finalize_leased_at" TIMESTAMPTZ(6),
    "notify_status" TEXT NOT NULL DEFAULT 'none',
    "notify_attempted_at" TIMESTAMPTZ(6),
    "confirm_status" TEXT NOT NULL DEFAULT 'none',
    "confirm_attempted_at" TIMESTAMPTZ(6),
    "customer_id" UUID,

    CONSTRAINT "SampleSubmission_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SampleSubmission_token_hash_key" ON "SampleSubmission"("token_hash");
CREATE INDEX "SampleSubmission_created_at_idx" ON "SampleSubmission"("created_at");
CREATE INDEX "SampleSubmission_ip_hash_idx" ON "SampleSubmission"("ip_hash", "created_at");
CREATE INDEX "SampleSubmission_email_idx" ON "SampleSubmission"("email", "created_at");

ALTER TABLE "SampleSubmission"
  ADD CONSTRAINT "SampleSubmission_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "SampleSubmission" ADD CONSTRAINT "SampleSubmission_token_check"
  CHECK (octet_length(token_hash) = 32);
ALTER TABLE "SampleSubmission" ADD CONSTRAINT "SampleSubmission_contact_check"
  CHECK (
    email = lower(btrim(email)) AND length(email) BETWEEN 3 AND 254
    AND length(btrim(contact_name)) BETWEEN 1 AND 100
    AND length(btrim(company)) BETWEEN 1 AND 150
  );
ALTER TABLE "SampleSubmission" ADD CONSTRAINT "SampleSubmission_ip_hash_check"
  CHECK (ip_hash ~ '^[0-9a-f]{64}$');
ALTER TABLE "SampleSubmission" ADD CONSTRAINT "SampleSubmission_statement_check"
  CHECK (length(btrim(statement_version)) BETWEEN 1 AND 60);
ALTER TABLE "SampleSubmission" ADD CONSTRAINT "SampleSubmission_status_check"
  CHECK (
    (status = 'open' AND finalized_at IS NULL AND finalize_lease IS NULL)
    OR (status = 'finalizing' AND finalized_at IS NULL)
    OR (status IN ('received', 'rejected') AND finalized_at IS NOT NULL AND finalize_lease IS NULL)
  );
ALTER TABLE "SampleSubmission" ADD CONSTRAINT "SampleSubmission_notify_check"
  CHECK (
    notify_status IN ('none', 'pending', 'sending', 'sent', 'failed')
    AND (notify_status = 'none' OR status = 'received')
    AND (notify_status IN ('none', 'pending') OR notify_attempted_at IS NOT NULL)
  );
ALTER TABLE "SampleSubmission" ADD CONSTRAINT "SampleSubmission_confirm_check"
  CHECK (
    confirm_status IN ('none', 'off', 'pending', 'sending', 'sent', 'failed')
    AND (confirm_status = 'none' OR status = 'received')
    AND (confirm_status IN ('none', 'off', 'pending') OR confirm_attempted_at IS NOT NULL)
  );

CREATE TABLE "SampleFile" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "submission_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "file_name" TEXT NOT NULL,
    "declared_size" INTEGER NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'open',
    "reason" TEXT,
    "byte_size" INTEGER,
    "incoming_version" TEXT,
    "storage_key" TEXT,
    "kept_version" TEXT,
    "sign_count" INTEGER NOT NULL DEFAULT 0,
    "checked_at" TIMESTAMPTZ(6),

    CONSTRAINT "SampleFile_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SampleFile_submission_position_key" ON "SampleFile"("submission_id", "position");

ALTER TABLE "SampleFile"
  ADD CONSTRAINT "SampleFile_submission_id_fkey"
  FOREIGN KEY ("submission_id") REFERENCES "SampleSubmission"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "SampleFile" ADD CONSTRAINT "SampleFile_name_check"
  CHECK (length(btrim(file_name)) BETWEEN 1 AND 200);
ALTER TABLE "SampleFile" ADD CONSTRAINT "SampleFile_declared_check"
  CHECK (declared_size BETWEEN 5 AND 26214400);
ALTER TABLE "SampleFile" ADD CONSTRAINT "SampleFile_position_check"
  CHECK (position BETWEEN 1 AND 10);
ALTER TABLE "SampleFile" ADD CONSTRAINT "SampleFile_sign_check"
  CHECK (sign_count BETWEEN 0 AND 3);
-- A passed file names the exact checked copy: its key under samples/kept/ and both S3 version ids.
-- E3 reads storage_key at kept_version. It never reads "the latest object at the key".
-- The kept key ends in an attempt id that is new for every copy, and the copy is sent with If-None-Match,
-- so the recorded key is written exactly once. A late copy from a request that lost its lease goes to its
-- own key, which no row names, and can never make the recorded version noncurrent.
ALTER TABLE "SampleFile" ADD CONSTRAINT "SampleFile_state_check"
  CHECK (
    (state = 'open' AND reason IS NULL AND byte_size IS NULL AND incoming_version IS NULL
      AND storage_key IS NULL AND kept_version IS NULL AND checked_at IS NULL)
    OR (state = 'passed' AND reason IS NULL AND byte_size BETWEEN 5 AND declared_size
      AND length(incoming_version) BETWEEN 1 AND 1024 AND length(kept_version) BETWEEN 1 AND 1024
      AND storage_key ~ ('^samples/kept/' || submission_id::text || '/' || id::text
                         || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.]pdf$')
      AND checked_at IS NOT NULL)
    OR (state = 'rejected' AND reason IN ('missing', 'too_large', 'malformed') AND storage_key IS NULL
      AND kept_version IS NULL AND checked_at IS NOT NULL)
  );

ALTER TABLE "SampleSubmission" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SampleFile" ENABLE ROW LEVEL SECURITY;

-- Staff (dd_app) may read. E3 adds what conversion needs. The portal roles get nothing on the tables.
CREATE POLICY dd_app_read ON "SampleSubmission" FOR SELECT TO dd_app USING (true);
CREATE POLICY dd_app_read ON "SampleFile" FOR SELECT TO dd_app USING (true);

REVOKE ALL ON TABLE "SampleSubmission" FROM PUBLIC, dd_app, dd_portal, dd_portal_reader;
REVOKE ALL ON TABLE "SampleFile" FROM PUBLIC, dd_app, dd_portal, dd_portal_reader;
GRANT SELECT ON TABLE "SampleSubmission" TO dd_app;
GRANT SELECT ON TABLE "SampleFile" TO dd_app;

-- Opens a submission and its files. Returns { outcome, submission_id, files: [{ id, name, size }] }.
-- outcome: opened | limited_ip | limited_email | limited_global.
-- One advisory lock for all intake, taken first, then the three counts, then the insert: parallel opens
-- run one at a time, so no two can both see room under a limit. The limits are a rolling 24 hours and
-- count every submission, finished or not.
CREATE FUNCTION portal_sample_open(
  p_token_hash bytea,
  p_email text,
  p_name text,
  p_company text,
  p_ip_hash text,
  p_statement_version text,
  p_files jsonb,
  p_daily_limit integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  clean_email text := lower(btrim(coalesce(p_email, '')));
  file_count integer;
  total_size bigint;
  since timestamptz := clock_timestamp() - interval '24 hours';
  new_id uuid;
  made jsonb;
BEGIN
  IF p_token_hash IS NULL OR octet_length(p_token_hash) <> 32 THEN
    RAISE EXCEPTION 'The token hash is not a sha256.' USING ERRCODE = '22023';
  END IF;
  IF p_ip_hash IS NULL OR p_ip_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'The IP hash is missing.' USING ERRCODE = '22023';
  END IF;
  IF clean_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' OR length(clean_email) > 254 THEN
    RAISE EXCEPTION 'The email is not valid.' USING ERRCODE = '22023';
  END IF;
  IF length(btrim(coalesce(p_name, ''))) NOT BETWEEN 1 AND 100
     OR length(btrim(coalesce(p_company, ''))) NOT BETWEEN 1 AND 150 THEN
    RAISE EXCEPTION 'The name or company is missing or too long.' USING ERRCODE = '22023';
  END IF;
  IF length(btrim(coalesce(p_statement_version, ''))) NOT BETWEEN 1 AND 60 THEN
    RAISE EXCEPTION 'The confidentiality statement version is missing.' USING ERRCODE = '22023';
  END IF;
  IF p_daily_limit IS NULL OR p_daily_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'The daily limit must be 1 to 1000.' USING ERRCODE = '22023';
  END IF;
  IF p_files IS NULL OR jsonb_typeof(p_files) <> 'array' THEN
    RAISE EXCEPTION 'The files are missing.' USING ERRCODE = '22023';
  END IF;
  file_count := jsonb_array_length(p_files);
  IF file_count NOT BETWEEN 1 AND 10 THEN
    RAISE EXCEPTION 'A submission has 1 to 10 files.' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_files) f
    WHERE jsonb_typeof(f) <> 'object'
       OR jsonb_typeof(f->'name') IS DISTINCT FROM 'string'
       OR jsonb_typeof(f->'size') IS DISTINCT FROM 'number'
       OR length(btrim(f->>'name')) NOT BETWEEN 1 AND 200
       OR (f->>'size') !~ '^[0-9]{1,9}$'
  ) THEN
    RAISE EXCEPTION 'A file has no name or size.' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_files) f WHERE (f->>'size')::bigint NOT BETWEEN 5 AND 26214400) THEN
    RAISE EXCEPTION 'A file is outside the size limits.' USING ERRCODE = '22023';
  END IF;
  SELECT sum((f->>'size')::bigint) INTO total_size FROM jsonb_array_elements(p_files) f;
  IF total_size > 104857600 THEN
    RAISE EXCEPTION 'The files are over 100 MB together.' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(7220261217);

  IF (SELECT count(*) FROM "SampleSubmission" s WHERE s.created_at > since) >= p_daily_limit THEN
    RETURN jsonb_build_object('outcome', 'limited_global');
  END IF;
  IF (SELECT count(*) FROM "SampleSubmission" s WHERE s.ip_hash = p_ip_hash AND s.created_at > since) >= 3 THEN
    RETURN jsonb_build_object('outcome', 'limited_ip');
  END IF;
  IF (SELECT count(*) FROM "SampleSubmission" s WHERE s.email = clean_email AND s.created_at > since) >= 3 THEN
    RETURN jsonb_build_object('outcome', 'limited_email');
  END IF;

  INSERT INTO "SampleSubmission" (token_hash, email, contact_name, company, ip_hash, statement_version,
                                  statement_accepted_at, created_at)
  VALUES (p_token_hash, clean_email, btrim(p_name), btrim(p_company), p_ip_hash, btrim(p_statement_version),
          clock_timestamp(), clock_timestamp())
  RETURNING id INTO new_id;

  WITH inserted AS (
    INSERT INTO "SampleFile" (submission_id, position, file_name, declared_size)
    SELECT new_id, f.ordinality::integer, btrim(f.value->>'name'), (f.value->>'size')::integer
    FROM jsonb_array_elements(p_files) WITH ORDINALITY AS f(value, ordinality)
    RETURNING id, position, file_name, declared_size
  )
  SELECT jsonb_agg(jsonb_build_object('id', i.id, 'name', i.file_name, 'size', i.declared_size) ORDER BY i.position)
  INTO made FROM inserted i;

  RETURN jsonb_build_object('outcome', 'opened', 'submission_id', new_id, 'files', made);
END
$fn$;

-- Counts one signature for one file. Returns ok (with the declared size), unknown, closed or limit.
-- unknown: the id and token do not match a submission, or the file is not in it.
-- closed: finalization has started, or the submission is over an hour old.
-- The submission row is locked first, so a sign and a finalize claim cannot both go through.
CREATE FUNCTION portal_sample_sign(p_submission uuid, p_token_hash bytea, p_file uuid)
RETURNS TABLE (outcome text, declared_size integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  sub "SampleSubmission"%ROWTYPE;
  size integer;
BEGIN
  SELECT * INTO sub FROM "SampleSubmission" s
  WHERE s.id = p_submission AND s.token_hash = p_token_hash
  FOR UPDATE;
  IF sub.id IS NULL THEN
    RETURN QUERY SELECT 'unknown'::text, NULL::integer;
    RETURN;
  END IF;
  IF sub.status IS DISTINCT FROM 'open' OR (sub.created_at > clock_timestamp() - interval '1 hour') IS NOT TRUE THEN
    RETURN QUERY SELECT 'closed'::text, NULL::integer;
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM "SampleFile" f WHERE f.id = p_file AND f.submission_id = sub.id) IS NOT TRUE THEN
    RETURN QUERY SELECT 'unknown'::text, NULL::integer;
    RETURN;
  END IF;
  UPDATE "SampleFile" f SET sign_count = f.sign_count + 1
  WHERE f.id = p_file AND f.submission_id = sub.id AND f.state = 'open' AND f.sign_count < 3
  RETURNING f.declared_size INTO size;
  IF size IS NULL THEN
    RETURN QUERY SELECT 'limit'::text, NULL::integer;
    RETURN;
  END IF;
  RETURN QUERY SELECT 'ok'::text, size;
END
$fn$;

-- Claims finalization. Returns claimed (with a lease), busy, done, expired or unknown.
-- Exactly one caller gets the lease. From here portal_sample_sign answers closed.
-- A finalization that stopped part way is claimed again once its lease is released or two minutes old.
--
-- What a token does in each state (the id and token must both match, or the answer is unknown):
--   open, under 1 hour old   sign: ok                finalize: claimed
--   open, over 1 hour old    sign: closed            finalize: expired
--   finalizing               sign: closed            finalize: busy while another request holds a fresh lease,
--                                                    claimed once the lease is released or 2 minutes old
--   received or rejected     sign: closed            finalize: done (the stored result, nothing checked again)
--   any state, 24 hours old  sign: closed            finalize: expired. The token does nothing more.
CREATE FUNCTION portal_sample_claim_finalize(p_submission uuid, p_token_hash bytea)
RETURNS TABLE (outcome text, lease uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  sub "SampleSubmission"%ROWTYPE;
  new_lease uuid := gen_random_uuid();
BEGIN
  SELECT * INTO sub FROM "SampleSubmission" s
  WHERE s.id = p_submission AND s.token_hash = p_token_hash
  FOR UPDATE;
  IF sub.id IS NULL THEN
    RETURN QUERY SELECT 'unknown'::text, NULL::uuid;
    RETURN;
  END IF;
  IF (sub.created_at > clock_timestamp() - interval '24 hours') IS NOT TRUE THEN
    RETURN QUERY SELECT 'expired'::text, NULL::uuid;
    RETURN;
  END IF;
  IF sub.status IN ('received', 'rejected') THEN
    RETURN QUERY SELECT 'done'::text, NULL::uuid;
    RETURN;
  END IF;
  IF sub.status = 'open' AND (sub.created_at > clock_timestamp() - interval '1 hour') IS NOT TRUE THEN
    RETURN QUERY SELECT 'expired'::text, NULL::uuid;
    RETURN;
  END IF;
  IF sub.status = 'finalizing' AND sub.finalize_lease IS NOT NULL
     AND (sub.finalize_leased_at < clock_timestamp() - interval '2 minutes') IS NOT TRUE THEN
    RETURN QUERY SELECT 'busy'::text, NULL::uuid;
    RETURN;
  END IF;
  UPDATE "SampleSubmission" s
  SET status = 'finalizing', finalize_lease = new_lease, finalize_leased_at = clock_timestamp()
  WHERE s.id = sub.id;
  RETURN QUERY SELECT 'claimed'::text, new_lease;
END
$fn$;

-- The files the lease holder still has to check. Empty for anyone else.
CREATE FUNCTION portal_sample_unchecked_files(p_submission uuid, p_token_hash bytea, p_lease uuid)
RETURNS TABLE (file_id uuid, declared_size integer)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT f.id, f.declared_size
  FROM "SampleFile" f
  JOIN "SampleSubmission" s ON s.id = f.submission_id
  WHERE s.id = p_submission AND s.token_hash = p_token_hash
    AND s.status = 'finalizing' AND s.finalize_lease = p_lease
    AND f.state = 'open'
  ORDER BY f.position
$fn$;

-- Records one file's check. Only the lease holder, and only while the file has no result: a result is
-- never overwritten. Returns false when nothing was recorded. Each record renews the lease.
-- p_kept_attempt is the id in the kept key this caller copied to. A caller that lost its lease records
-- nothing, so its copy is never named by a row.
CREATE FUNCTION portal_sample_record_file(
  p_submission uuid,
  p_token_hash bytea,
  p_lease uuid,
  p_file uuid,
  p_reason text,
  p_byte_size integer,
  p_incoming_version text,
  p_kept_version text,
  p_kept_attempt uuid
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  sub_id uuid;
  recorded uuid;
BEGIN
  IF p_lease IS NULL THEN
    RETURN false;
  END IF;
  SELECT s.id INTO sub_id FROM "SampleSubmission" s
  WHERE s.id = p_submission AND s.token_hash = p_token_hash
    AND s.status = 'finalizing' AND s.finalize_lease = p_lease
  FOR UPDATE;
  IF sub_id IS NULL THEN
    RETURN false;
  END IF;
  IF p_reason IS NULL AND p_kept_attempt IS NULL THEN
    RAISE EXCEPTION 'A passed file needs the id of its kept copy.' USING ERRCODE = '22023';
  END IF;
  IF p_reason IS NULL THEN
    UPDATE "SampleFile" f
    SET state = 'passed', byte_size = p_byte_size, incoming_version = p_incoming_version,
        kept_version = p_kept_version,
        storage_key = 'samples/kept/' || f.submission_id::text || '/' || f.id::text || '/' || p_kept_attempt::text || '.pdf',
        checked_at = clock_timestamp()
    WHERE f.id = p_file AND f.submission_id = sub_id AND f.state = 'open'
    RETURNING f.id INTO recorded;
  ELSE
    UPDATE "SampleFile" f
    SET state = 'rejected', reason = p_reason, byte_size = p_byte_size, incoming_version = p_incoming_version,
        checked_at = clock_timestamp()
    WHERE f.id = p_file AND f.submission_id = sub_id AND f.state = 'open'
    RETURNING f.id INTO recorded;
  END IF;
  IF recorded IS NULL THEN
    RETURN false;
  END IF;
  UPDATE "SampleSubmission" s SET finalize_leased_at = clock_timestamp() WHERE s.id = sub_id;
  RETURN true;
END
$fn$;

-- Gives the lease back after an error that may pass (S3 unreachable). The next finalize call claims again.
CREATE FUNCTION portal_sample_release_finalize(p_submission uuid, p_token_hash bytea, p_lease uuid) RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  UPDATE "SampleSubmission" s
  SET finalize_lease = NULL, finalize_leased_at = NULL
  WHERE s.id = p_submission AND s.token_hash = p_token_hash
    AND s.status = 'finalizing' AND p_lease IS NOT NULL AND s.finalize_lease = p_lease
$fn$;

-- Ends finalization once every file has a result: received when at least one passed, rejected when none.
-- Returns the status, or NULL when the caller does not hold the lease or a file is still unchecked.
-- A received submission gets its staff notification queued, and its confirmation when p_confirm is true.
CREATE FUNCTION portal_sample_finish(p_submission uuid, p_token_hash bytea, p_lease uuid, p_confirm boolean) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  sub_id uuid;
  passed integer;
  unchecked integer;
  next_status text;
BEGIN
  IF p_lease IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT s.id INTO sub_id FROM "SampleSubmission" s
  WHERE s.id = p_submission AND s.token_hash = p_token_hash
    AND s.status = 'finalizing' AND s.finalize_lease = p_lease
  FOR UPDATE;
  IF sub_id IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT count(*) FILTER (WHERE f.state = 'passed'), count(*) FILTER (WHERE f.state = 'open')
  INTO passed, unchecked
  FROM "SampleFile" f WHERE f.submission_id = sub_id;
  IF unchecked > 0 THEN
    RETURN NULL;
  END IF;
  next_status := CASE WHEN passed > 0 THEN 'received' ELSE 'rejected' END;
  UPDATE "SampleSubmission" s
  SET status = next_status, finalized_at = clock_timestamp(), finalize_lease = NULL, finalize_leased_at = NULL,
      notify_status = CASE WHEN passed > 0 THEN 'pending' ELSE 'none' END,
      confirm_status = CASE WHEN passed > 0 AND p_confirm IS TRUE THEN 'pending' WHEN passed > 0 THEN 'off' ELSE 'none' END
  WHERE s.id = sub_id;
  RETURN next_status;
END
$fn$;

-- What the page shows: the status and each file's result. NULL without the right token.
CREATE FUNCTION portal_sample_result(p_submission uuid, p_token_hash bytea) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT jsonb_build_object(
    'status', s.status,
    'files', (
      SELECT coalesce(jsonb_agg(jsonb_build_object('id', f.id, 'name', f.file_name, 'state', f.state, 'reason', f.reason)
                                ORDER BY f.position), '[]'::jsonb)
      FROM "SampleFile" f WHERE f.submission_id = s.id
    )
  )
  FROM "SampleSubmission" s
  WHERE s.id = p_submission AND s.token_hash = p_token_hash
$fn$;

-- Shared by the portal and staff claims below. Not granted to any role.
CREATE FUNCTION portal_sample_email_details(p_submission uuid) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT jsonb_build_object(
    'submission_id', s.id,
    'email', s.email,
    'name', s.contact_name,
    'company', s.company,
    'received_at', s.finalized_at,
    'files_passed', (SELECT count(*) FROM "SampleFile" f WHERE f.submission_id = s.id AND f.state = 'passed'),
    'files_rejected', (SELECT count(*) FROM "SampleFile" f WHERE f.submission_id = s.id AND f.state = 'rejected')
  )
  FROM "SampleSubmission" s WHERE s.id = p_submission
$fn$;

-- Claims one email for sending: p_kind is notify (to staff) or confirm (to the submitter).
-- Only a pending email is claimed, so each is attempted once from the portal. Returns what the fixed
-- template needs, or NULL when there is nothing to send.
CREATE FUNCTION portal_sample_claim_email(p_submission uuid, p_token_hash bytea, p_kind text) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  claimed uuid;
BEGIN
  IF p_kind = 'notify' THEN
    UPDATE "SampleSubmission" s
    SET notify_status = 'sending', notify_attempted_at = clock_timestamp()
    WHERE s.id = p_submission AND s.token_hash = p_token_hash AND s.status = 'received' AND s.notify_status = 'pending'
    RETURNING s.id INTO claimed;
  ELSIF p_kind = 'confirm' THEN
    UPDATE "SampleSubmission" s
    SET confirm_status = 'sending', confirm_attempted_at = clock_timestamp()
    WHERE s.id = p_submission AND s.token_hash = p_token_hash AND s.status = 'received' AND s.confirm_status = 'pending'
    RETURNING s.id INTO claimed;
  ELSE
    RAISE EXCEPTION 'The email kind is not known.' USING ERRCODE = '22023';
  END IF;
  IF claimed IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN portal_sample_email_details(claimed);
END
$fn$;

-- Records how a claimed email went. Only an email that is being sent changes.
CREATE FUNCTION portal_sample_record_email(p_submission uuid, p_token_hash bytea, p_kind text, p_sent boolean) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF p_kind = 'notify' THEN
    UPDATE "SampleSubmission" s
    SET notify_status = CASE WHEN p_sent IS TRUE THEN 'sent' ELSE 'failed' END
    WHERE s.id = p_submission AND s.token_hash = p_token_hash AND s.notify_status = 'sending';
  ELSIF p_kind = 'confirm' THEN
    UPDATE "SampleSubmission" s
    SET confirm_status = CASE WHEN p_sent IS TRUE THEN 'sent' ELSE 'failed' END
    WHERE s.id = p_submission AND s.token_hash = p_token_hash AND s.confirm_status = 'sending';
  ELSE
    RAISE EXCEPTION 'The email kind is not known.' USING ERRCODE = '22023';
  END IF;
END
$fn$;

-- Staff retry of the staff notification (`pnpm dd samples notify <id>`). dd_app only.
-- Claims a failed notification, or one stuck in sending or pending for ten minutes. The confirmation to
-- the submitter is never retried: it goes out at most once.
CREATE FUNCTION staff_sample_claim_notification(p_submission uuid) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  claimed uuid;
BEGIN
  UPDATE "SampleSubmission" s
  SET notify_status = 'sending', notify_attempted_at = clock_timestamp()
  WHERE s.id = p_submission AND s.status = 'received'
    AND (
      s.notify_status = 'failed'
      OR (s.notify_status = 'sending' AND s.notify_attempted_at < clock_timestamp() - interval '10 minutes')
      OR (s.notify_status = 'pending' AND s.finalized_at < clock_timestamp() - interval '10 minutes')
    )
  RETURNING s.id INTO claimed;
  IF claimed IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN portal_sample_email_details(claimed);
END
$fn$;

CREATE FUNCTION staff_sample_record_notification(p_submission uuid, p_sent boolean) RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  UPDATE "SampleSubmission" s
  SET notify_status = CASE WHEN p_sent IS TRUE THEN 'sent' ELSE 'failed' END
  WHERE s.id = p_submission AND s.notify_status = 'sending'
$fn$;

REVOKE ALL ON FUNCTION portal_sample_open(bytea, text, text, text, text, text, jsonb, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_sample_sign(uuid, bytea, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_sample_claim_finalize(uuid, bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_sample_unchecked_files(uuid, bytea, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_sample_record_file(uuid, bytea, uuid, uuid, text, integer, text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_sample_release_finalize(uuid, bytea, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_sample_finish(uuid, bytea, uuid, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_sample_result(uuid, bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_sample_email_details(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_sample_claim_email(uuid, bytea, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_sample_record_email(uuid, bytea, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_sample_claim_notification(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_sample_record_notification(uuid, boolean) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION portal_sample_open(bytea, text, text, text, text, text, jsonb, integer) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_sample_sign(uuid, bytea, uuid) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_sample_claim_finalize(uuid, bytea) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_sample_unchecked_files(uuid, bytea, uuid) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_sample_record_file(uuid, bytea, uuid, uuid, text, integer, text, text, uuid) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_sample_release_finalize(uuid, bytea, uuid) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_sample_finish(uuid, bytea, uuid, boolean) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_sample_result(uuid, bytea) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_sample_claim_email(uuid, bytea, text) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_sample_record_email(uuid, bytea, text, boolean) TO dd_portal;
GRANT EXECUTE ON FUNCTION staff_sample_claim_notification(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_sample_record_notification(uuid, boolean) TO dd_app;
