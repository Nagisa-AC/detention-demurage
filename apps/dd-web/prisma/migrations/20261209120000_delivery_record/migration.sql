-- Workstream 3: how and where each dispute was sent by hand. A delivery record is tied to one
-- FindingSubmission (one send) and is written only by the functions below. dd_app reads the table and
-- cannot insert, update, or delete. A correction is a new row that names the row it corrects.
--
-- Rollout, by hand:
-- 1. Close the staff app.
-- 2. Apply this migration.
-- 3. Merge, so the web app deploys. Wait for the deploy.
-- 4. Reopen the staff app.
-- The worker does not change and never reads or writes "FindingDelivery".
-- In the window, an old web build's Send calls record_finding_send, which dd_app can no longer
-- execute, so the send is refused with "The finding could not be saved." and nothing changes.
-- Old web code never reads "FindingDelivery". Every other step works as before.

-- ---------------------------------------------------------------------------
-- The table
-- ---------------------------------------------------------------------------

CREATE TABLE "FindingDelivery" (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  finding_status_id uuid NOT NULL,
  finding_submission_id uuid NOT NULL,
  channel text NOT NULL,
  recipient text NOT NULL,
  sent_on date NOT NULL,
  reference text NOT NULL,
  note text,
  -- A correction names the record it corrects, on the same send. The corrected row stays.
  corrects_id uuid,
  recorded_by text NOT NULL,
  recorded_by_name text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (channel IN ('email', 'carrier_portal', 'mail', 'other')),
  CHECK (char_length(btrim(recipient)) BETWEEN 1 AND 1000),
  CHECK (char_length(btrim(reference)) BETWEEN 1 AND 2000),
  CHECK (note IS NULL OR char_length(btrim(note)) BETWEEN 1 AND 2000),
  CHECK (char_length(btrim(recorded_by)) BETWEEN 1 AND 200),
  CHECK (char_length(btrim(recorded_by_name)) BETWEEN 1 AND 200),
  CHECK (corrects_id IS NULL OR corrects_id <> id),
  -- The exact send, of this finding and this customer.
  FOREIGN KEY (finding_submission_id, customer_id, finding_status_id)
    REFERENCES "FindingSubmission"(id, customer_id, finding_status_id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE UNIQUE INDEX "FindingDelivery_id_customer_submission_key"
  ON "FindingDelivery"(id, customer_id, finding_submission_id);
ALTER TABLE "FindingDelivery" ADD CONSTRAINT "FindingDelivery_corrects_fkey"
  FOREIGN KEY (corrects_id, customer_id, finding_submission_id)
  REFERENCES "FindingDelivery"(id, customer_id, finding_submission_id) ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE INDEX "FindingDelivery_customer_id_idx" ON "FindingDelivery"(customer_id);
CREATE INDEX "FindingDelivery_finding_submission_id_idx" ON "FindingDelivery"(finding_submission_id);
CREATE INDEX "FindingDelivery_finding_status_id_idx" ON "FindingDelivery"(finding_status_id);

-- Rows are never changed or removed, by anyone, so a correction can only add a row.
CREATE FUNCTION finding_delivery_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'A delivery record cannot be changed. Record a correction instead.';
END;
$$;

CREATE TRIGGER finding_delivery_immutable
  BEFORE UPDATE OR DELETE ON "FindingDelivery"
  FOR EACH ROW EXECUTE FUNCTION finding_delivery_immutable();

-- ---------------------------------------------------------------------------
-- The field rules, checked before anything is written.
-- ---------------------------------------------------------------------------

CREATE FUNCTION finding_delivery_fields(
  p_channel text,
  p_recipient text,
  p_sent_on date,
  p_reference text,
  p_note text
) RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_channel IS NULL OR p_channel NOT IN ('email', 'carrier_portal', 'mail', 'other') THEN
    RAISE EXCEPTION 'Choose how it was sent: email, carrier portal, mail, or other.';
  END IF;
  IF p_recipient IS NULL OR char_length(btrim(p_recipient)) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'Enter who it was sent to.';
  END IF;
  IF p_sent_on IS NULL THEN
    RAISE EXCEPTION 'Enter the date it was sent.';
  END IF;
  -- The database's New York date, as the send rules use. NULL fails closed above.
  IF (p_sent_on <= (now() AT TIME ZONE 'America/New_York')::date) IS NOT TRUE THEN
    RAISE EXCEPTION 'The date sent cannot be in the future.';
  END IF;
  IF p_reference IS NULL OR char_length(btrim(p_reference)) NOT BETWEEN 1 AND 2000 THEN
    RAISE EXCEPTION 'Enter a reference: the email subject or message id, the portal ticket, or the tracking number.';
  END IF;
  IF p_note IS NOT NULL AND char_length(btrim(p_note)) > 2000 THEN
    RAISE EXCEPTION 'The note is too long.';
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Record how one send was delivered, or correct an earlier record of it.
-- ---------------------------------------------------------------------------

CREATE FUNCTION record_finding_delivery(
  p_customer uuid,
  p_status uuid,
  p_finding_submission uuid,
  p_channel text,
  p_recipient text,
  p_sent_on date,
  p_reference text,
  p_note text,
  p_corrects uuid,
  p_recorder_sub text,
  p_recorder_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_invoice uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_recorder_sub, p_recorder_name);
  PERFORM finding_delivery_fields(p_channel, p_recipient, p_sent_on, p_reference, p_note);
  -- Lock order is customer, invoice, finding status, the same as every finding step.
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That finding status was not found.';
  END IF;
  SELECT invoice_id INTO v_invoice FROM "FindingStatus" WHERE id = p_status AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That finding status was not found.';
  END IF;
  PERFORM 1 FROM "Invoice" WHERE id = v_invoice AND customer_id = p_customer FOR UPDATE;
  PERFORM 1 FROM "FindingStatus" WHERE id = p_status AND customer_id = p_customer FOR UPDATE;
  -- The send must be a send of this finding and this customer. The foreign key says the same.
  PERFORM 1 FROM "FindingSubmission"
  WHERE id = p_finding_submission AND customer_id = p_customer AND finding_status_id = p_status;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That send was not found on this finding.';
  END IF;
  IF p_corrects IS NOT NULL THEN
    PERFORM 1 FROM "FindingDelivery"
    WHERE id = p_corrects AND customer_id = p_customer AND finding_submission_id = p_finding_submission;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'A correction names a delivery record of the same send.';
    END IF;
  END IF;
  INSERT INTO "FindingDelivery" (
    customer_id, finding_status_id, finding_submission_id, channel, recipient, sent_on, reference, note,
    corrects_id, recorded_by, recorded_by_name
  ) VALUES (
    p_customer, p_status, p_finding_submission, p_channel, btrim(p_recipient), p_sent_on, btrim(p_reference),
    NULLIF(btrim(p_note), ''), p_corrects, btrim(p_recorder_sub), btrim(p_recorder_name)
  ) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- Send and record its delivery together. If either is refused, nothing is written.
-- This is the only send dd_app can call: record_finding_send is revoked below.
-- ---------------------------------------------------------------------------

CREATE FUNCTION record_finding_send_delivery(
  p_customer uuid,
  p_status uuid,
  p_submission uuid,
  p_reviewer_sub text,
  p_reviewer_name text,
  p_channel text,
  p_recipient text,
  p_sent_on date,
  p_reference text,
  p_note text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_send uuid;
BEGIN
  -- The delivery fields first, so a blank recipient refuses before the send rules run.
  PERFORM review_reviewer(p_reviewer_sub, p_reviewer_name);
  PERFORM finding_delivery_fields(p_channel, p_recipient, p_sent_on, p_reference, p_note);
  PERFORM record_finding_send(p_customer, p_status, p_submission, p_reviewer_sub, p_reviewer_name);
  SELECT id INTO v_send
  FROM "FindingSubmission"
  WHERE customer_id = p_customer AND finding_status_id = p_status AND submission_id = p_submission
  ORDER BY sent_at DESC, id DESC
  LIMIT 1;
  IF v_send IS NULL THEN
    RAISE EXCEPTION 'The send was not saved.';
  END IF;
  PERFORM record_finding_delivery(
    p_customer, p_status, v_send, p_channel, p_recipient, p_sent_on, p_reference, p_note, NULL,
    p_reviewer_sub, p_reviewer_name
  );
  RETURN v_send;
END;
$$;

-- ---------------------------------------------------------------------------
-- Grants. Only the functions write the table.
-- ---------------------------------------------------------------------------

REVOKE ALL ON TABLE "FindingDelivery" FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE "FindingDelivery" FROM dd_app;
GRANT SELECT ON TABLE "FindingDelivery" TO dd_app;

REVOKE ALL ON FUNCTION finding_delivery_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION finding_delivery_fields(text, text, date, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_finding_delivery(uuid, uuid, uuid, text, text, date, text, text, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_finding_send_delivery(uuid, uuid, uuid, text, text, text, text, date, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_finding_delivery(uuid, uuid, uuid, text, text, date, text, text, uuid, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION record_finding_send_delivery(uuid, uuid, uuid, text, text, text, text, date, text, text) TO dd_app;

-- A new send always carries its delivery record. Sends made before this migration keep none,
-- and staff add one with record_finding_delivery.
REVOKE ALL ON FUNCTION record_finding_send(uuid, uuid, uuid, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION record_finding_send(uuid, uuid, uuid, text, text) FROM dd_app;
