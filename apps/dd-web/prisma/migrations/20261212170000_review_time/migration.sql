-- Review time: how long staff spend on an invoice's review screen. Informational only.
--
-- Rollout, by hand:
-- 1. Apply this migration.
-- 2. Merge, so dd-web deploys.
-- The worker and the portal do not change.
-- In the window, the old dd-web never reads or writes ReviewTime, so nothing changes for it. A new dd-web
-- that runs before this migration shows no timer and drops its heartbeats (the review screen still works).
--
-- Rules, in short:
-- * Rows are append-only. The browser sends numbered heartbeats (visit + seq) of up to 60 counted seconds.
--   A retry reuses its number and gets the stored result back; nothing is inserted twice.
-- * Each stored heartbeat is credited a real time interval. Intervals for one reviewer on one invoice never
--   overlap and never end more than 5 seconds after the heartbeat arrived, so overlapping tabs can't add up
--   faster than the clock. The total is at most the real time since the first heartbeat, plus that first
--   heartbeat's own seconds and the 5-second margin, once.
-- * Review time stops at approval: no time is stored while the invoice is approved, replaced or set aside.
--   If the approval is cleared, time is stored again.
-- * dd_app reads the table and writes only through record_review_time, which checks the invoice belongs to
--   the customer the caller named.
-- * Nothing here changes approval, review_revision, findings or money. record_review_time never takes the
--   customer lock. Its insert takes only the foreign key's KEY SHARE lock on the invoice row, so it waits at
--   most for one review write on that invoice to commit, and it cannot deadlock with one.

CREATE TABLE "ReviewTime" (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  reviewer_sub text NOT NULL,
  -- One open review screen. Made by the browser when the screen opens.
  visit_id uuid NOT NULL,
  -- The heartbeat's number within the visit. A retry reuses it.
  seq integer NOT NULL,
  -- Seconds stored. Zero when the clock cap left nothing; the row still answers a retry.
  seconds integer NOT NULL,
  credited_from timestamptz NOT NULL,
  credited_until timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (seq >= 1),
  CHECK (seconds BETWEEN 0 AND 60),
  CHECK (credited_until = credited_from + make_interval(secs => seconds)),
  CHECK (char_length(reviewer_sub) BETWEEN 1 AND 200),
  UNIQUE (visit_id, seq),
  FOREIGN KEY (invoice_id, customer_id) REFERENCES "Invoice"(id, customer_id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX "ReviewTime_customer_id_idx" ON "ReviewTime"(customer_id);
CREATE INDEX "ReviewTime_invoice_id_reviewer_sub_idx" ON "ReviewTime"(invoice_id, reviewer_sub);

CREATE FUNCTION review_time_append_only() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'Review time cannot be changed.';
END;
$$;

CREATE TRIGGER review_time_append_only
  BEFORE UPDATE OR DELETE ON "ReviewTime"
  FOR EACH ROW EXECUTE FUNCTION review_time_append_only();

-- The body, with the time passed in so tests can run minutes of heartbeats. dd_app cannot call it; it runs
-- with the owner's rights only from inside record_review_time.
-- Returns the seconds stored for this heartbeat (0 when nothing was stored).
CREATE FUNCTION record_review_time_at(
  p_customer uuid,
  p_invoice uuid,
  p_reviewer text,
  p_visit uuid,
  p_seq integer,
  p_seconds integer,
  p_now timestamptz
) RETURNS integer
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_reviewer text;
  v_existing "ReviewTime"%ROWTYPE;
  v_until timestamptz;
  v_end timestamptz;
  v_start timestamptz;
  v_seconds integer;
BEGIN
  v_reviewer := btrim(p_reviewer);
  IF v_reviewer IS NULL OR v_reviewer = '' OR char_length(v_reviewer) > 200 THEN
    RAISE EXCEPTION 'Review time needs a reviewer.';
  END IF;
  IF p_visit IS NULL OR (p_seq >= 1) IS NOT TRUE THEN
    RAISE EXCEPTION 'Review time needs a visit.';
  END IF;
  IF (p_seconds BETWEEN 1 AND 60) IS NOT TRUE OR p_now IS NULL THEN
    RAISE EXCEPTION 'That review time is not valid.';
  END IF;
  -- Scoped to the customer the caller named: another customer's invoice is not found.
  PERFORM 1 FROM "Invoice" WHERE id = p_invoice AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That invoice was not found.';
  END IF;
  -- One reviewer's heartbeats on one invoice run one at a time. This is an advisory lock on that pair only,
  -- never a row lock on the invoice or customer.
  PERFORM pg_advisory_xact_lock(hashtextextended('review_time:' || p_invoice::text || ':' || v_reviewer, 0));
  IF EXISTS (
    SELECT 1 FROM "ReviewTime"
    WHERE visit_id = p_visit
      AND (invoice_id <> p_invoice OR customer_id <> p_customer OR reviewer_sub <> v_reviewer)
  ) THEN
    RAISE EXCEPTION 'That visit belongs to another invoice or reviewer.';
  END IF;
  -- A retry gets the stored answer back.
  SELECT * INTO v_existing FROM "ReviewTime" WHERE visit_id = p_visit AND seq = p_seq;
  IF FOUND THEN
    RETURN v_existing.seconds;
  END IF;
  -- Review time stops at approval, and never counts on a replaced or set-aside invoice.
  IF invoice_is_approved(p_customer, p_invoice) IS TRUE
     OR invoice_replaced(p_invoice) IS TRUE
     OR invoice_set_aside_id(p_invoice) IS NOT NULL THEN
    RETURN 0;
  END IF;
  -- Credit the heartbeat the interval ending 5 seconds after now, starting no earlier than the end of this
  -- reviewer's last credited interval on this invoice. The margin never accumulates: intervals don't overlap.
  SELECT max(credited_until) INTO v_until FROM "ReviewTime" WHERE invoice_id = p_invoice AND reviewer_sub = v_reviewer;
  v_end := p_now + interval '5 seconds';
  v_start := v_end - make_interval(secs => p_seconds);
  IF v_until IS NOT NULL AND v_until > v_start THEN
    v_start := v_until;
  END IF;
  v_seconds := GREATEST(0, LEAST(p_seconds, floor(extract(epoch FROM v_end - v_start))::integer));
  INSERT INTO "ReviewTime" (customer_id, invoice_id, reviewer_sub, visit_id, seq, seconds, credited_from, credited_until)
  VALUES (p_customer, p_invoice, v_reviewer, p_visit, p_seq, v_seconds, v_start, v_start + make_interval(secs => v_seconds));
  RETURN v_seconds;
END;
$$;

CREATE FUNCTION record_review_time(
  p_customer uuid,
  p_invoice uuid,
  p_reviewer text,
  p_visit uuid,
  p_seq integer,
  p_seconds integer
) RETURNS integer
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT record_review_time_at(p_customer, p_invoice, p_reviewer, p_visit, p_seq, p_seconds, clock_timestamp());
$$;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE "ReviewTime" FROM dd_app;
GRANT SELECT ON TABLE "ReviewTime" TO dd_app;
REVOKE ALL ON FUNCTION record_review_time_at(uuid, uuid, text, uuid, integer, integer, timestamptz) FROM PUBLIC, dd_app;
REVOKE ALL ON FUNCTION record_review_time(uuid, uuid, text, uuid, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_review_time(uuid, uuid, text, uuid, integer, integer) TO dd_app;
