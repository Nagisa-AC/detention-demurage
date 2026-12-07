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
-- * Rows are append-only. The browser sends a heartbeat of 1 to 60 counted seconds per visit; totals are sums.
-- * dd_app reads the table and writes only through record_review_time, which checks the invoice belongs to
--   the customer the caller named.
-- * Nothing here reads or changes approval, review_revision, findings or money. record_review_time never
--   takes the customer lock. Its insert takes only the foreign key's KEY SHARE lock on the invoice row, so it
--   waits at most for one review write on that invoice to commit, and it cannot deadlock with one.

CREATE TABLE "ReviewTime" (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  reviewer_sub text NOT NULL,
  -- One open review screen. Made by the browser when the screen opens.
  visit_id uuid NOT NULL,
  seconds integer NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (seconds BETWEEN 1 AND 60),
  CHECK (char_length(reviewer_sub) BETWEEN 1 AND 200),
  FOREIGN KEY (invoice_id, customer_id) REFERENCES "Invoice"(id, customer_id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX "ReviewTime_customer_id_idx" ON "ReviewTime"(customer_id);
CREATE INDEX "ReviewTime_invoice_id_reviewer_sub_idx" ON "ReviewTime"(invoice_id, reviewer_sub);
CREATE INDEX "ReviewTime_visit_id_idx" ON "ReviewTime"(visit_id);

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

-- Appends one heartbeat. Returns the seconds stored (0 when the clock check left nothing to store).
CREATE FUNCTION record_review_time(
  p_customer uuid,
  p_invoice uuid,
  p_reviewer text,
  p_visit uuid,
  p_seconds integer
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_reviewer text;
  v_last timestamptz;
  v_seconds integer;
BEGIN
  v_reviewer := btrim(p_reviewer);
  IF v_reviewer IS NULL OR v_reviewer = '' OR char_length(v_reviewer) > 200 THEN
    RAISE EXCEPTION 'Review time needs a reviewer.';
  END IF;
  IF p_visit IS NULL THEN
    RAISE EXCEPTION 'Review time needs a visit.';
  END IF;
  IF (p_seconds BETWEEN 1 AND 60) IS NOT TRUE THEN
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
  -- One reviewer never stores time on one invoice faster than the clock, across all their visits (two open
  -- tabs count once): each heartbeat is capped at the seconds since their last one, plus 5 for network delay.
  SELECT max(recorded_at) INTO v_last FROM "ReviewTime" WHERE invoice_id = p_invoice AND reviewer_sub = v_reviewer;
  v_seconds := p_seconds;
  IF v_last IS NOT NULL THEN
    v_seconds := LEAST(p_seconds, ceil(extract(epoch FROM clock_timestamp() - v_last))::integer + 5);
  END IF;
  IF v_seconds < 1 THEN
    RETURN 0;
  END IF;
  INSERT INTO "ReviewTime" (customer_id, invoice_id, reviewer_sub, visit_id, seconds)
  VALUES (p_customer, p_invoice, v_reviewer, p_visit, v_seconds);
  RETURN v_seconds;
END;
$$;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE "ReviewTime" FROM dd_app;
GRANT SELECT ON TABLE "ReviewTime" TO dd_app;
REVOKE ALL ON FUNCTION record_review_time(uuid, uuid, text, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_review_time(uuid, uuid, text, uuid, integer) TO dd_app;
