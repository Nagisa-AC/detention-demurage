-- Late dispute requests (docs/d3-dispute-sending.md 3.6 and decision 3). A dispute whose window has passed can be sent
-- only as a late request: staff record the missed last day, where it comes from and why it is worth sending, the email
-- says the time frame has passed, and the customer approves it as late. A normal dispute is still never sent at or after
-- its cutoff, and never becomes a late request by itself.
--
-- A late request is an 'initial' package (never a resend) with deadline_kind 'late_request'. The missed deadline is in
-- deadline_last_day and deadline_closed_at; deadline_cutoff_at stays empty, because that is when an approval ends, and a
-- late approval ends after 30 days or with the authorization.
--
-- Every package also keeps the time frame the invoice printed and the invoice date it was prepared with. When either
-- changes later the package ends and the send is refused: staff prepare it again and the customer approves again.
--
-- Rows already stored are not changed. A package from before this migration has no such facts saved and is never ended
-- because of them.

-- ---------------------------------------------------------------------------
-- 1. Columns.
-- ---------------------------------------------------------------------------
ALTER TABLE "DisputePackage"
  -- Where the missed last day comes from. Shown to the customer.
  ADD COLUMN "deadline_source" TEXT,
  -- When the window had certainly closed. The late request could not be prepared before it.
  ADD COLUMN "deadline_closed_at" TIMESTAMPTZ(6),
  -- The version of the late paragraph in the body.
  ADD COLUMN "late_wording" TEXT,
  -- Staff only, never in the material, the audit event, the portal or an email: why it is worth sending, and for an
  -- invoice with no date, the tick and how staff checked that the window has passed.
  ADD COLUMN "late_reason" TEXT,
  ADD COLUMN "late_no_invoice_date" BOOLEAN,
  ADD COLUMN "late_no_invoice_date_check" TEXT,
  -- The time frame the invoice printed and the invoice date when the package was prepared (dispute_deadline_facts).
  -- Empty for a package from before this migration: nothing to compare, so it is never ended because of them.
  ADD COLUMN "deadline_facts" JSONB,
  -- Staff only: with "No deadline found", why the last day an earlier package of this invoice recorded was wrong.
  ADD COLUMN "no_deadline_reason" TEXT;

-- IS TRUE: a missing value fails the check instead of passing it as NULL.
ALTER TABLE "DisputePackage" DROP CONSTRAINT "DisputePackage_deadline_check";
ALTER TABLE "DisputePackage" ADD CONSTRAINT "DisputePackage_deadline_check" CHECK ((
  (deadline_kind IN ('printed_open', 'conflicting_resolved', 'carrier_open') AND deadline_last_day IS NOT NULL AND deadline_cutoff_at IS NOT NULL)
  OR (deadline_kind = 'no_deadline_found' AND deadline_last_day IS NULL AND deadline_time_zone IS NULL AND deadline_cutoff_at IS NULL)
  OR (deadline_kind = 'late_request' AND deadline_last_day IS NOT NULL AND deadline_cutoff_at IS NULL)
) IS TRUE);
ALTER TABLE "DisputePackage" ADD CONSTRAINT "DisputePackage_late_check" CHECK ((
  CASE WHEN deadline_kind = 'late_request' THEN
    deadline_source IN ('invoice', 'carrier_terms', 'carrier_told_us', 'other')
    AND deadline_closed_at IS NOT NULL
    AND late_wording = 'late-request-v1'
    AND char_length(btrim(deadline_note)) BETWEEN 3 AND 1000
    AND char_length(btrim(late_reason)) BETWEEN 3 AND 1000
    AND CASE WHEN late_no_invoice_date IS NULL THEN late_no_invoice_date_check IS NULL
             ELSE late_no_invoice_date AND char_length(btrim(late_no_invoice_date_check)) BETWEEN 3 AND 1000 END
  ELSE
    -- An open deadline that is not printed on the invoice names the carrier's terms or the carrier, with the details.
    CASE WHEN deadline_kind = 'carrier_open'
         THEN deadline_source IN ('carrier_terms', 'carrier_told_us') AND char_length(btrim(deadline_note)) BETWEEN 3 AND 1000
         ELSE deadline_source IS NULL END
    AND deadline_closed_at IS NULL AND late_wording IS NULL AND late_reason IS NULL
    AND late_no_invoice_date IS NULL AND late_no_invoice_date_check IS NULL
  END
) IS TRUE);
ALTER TABLE "DisputePackage" ADD CONSTRAINT "DisputePackage_no_deadline_reason_check" CHECK ((
  no_deadline_reason IS NULL
  OR (deadline_kind = 'no_deadline_found' AND char_length(btrim(no_deadline_reason)) BETWEEN 3 AND 1000)
) IS TRUE);

-- A package ends when the printed time frame or the invoice date it was prepared with changes.
ALTER TABLE "DisputePackageLapse" DROP CONSTRAINT "DisputePackageLapse_reason_check";
ALTER TABLE "DisputePackageLapse" ADD CONSTRAINT "DisputePackageLapse_reason_check" CHECK (reason IN (
  'material_changed', 'draft_withdrawn', 'finding_changed', 'authorization_changed', 'recipient_changed',
  'legal_name_changed', 'approver_removed', 'template_changed', 'dispute_withdrawn', 'deadline_changed'
));

-- True when the customer ticked that the window has passed and the carrier may refuse. Empty for a normal email.
ALTER TABLE "DisputePackageApproval" ADD COLUMN "late_acknowledged" BOOLEAN;
ALTER TABLE "DisputePackageApproval" ADD CONSTRAINT "DisputePackageApproval_late_check" CHECK (late_acknowledged IS NOT FALSE);

-- ---------------------------------------------------------------------------
-- 2. Small rules, each in one place.
-- ---------------------------------------------------------------------------
-- When the window has closed for certain: the end of the last day where the carrier is, or with no zone noon UTC the day
-- after, when that day has ended in every time zone.
CREATE FUNCTION dispute_window_closes(p_last date, p_zone text) RETURNS timestamptz
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE WHEN p_zone IS NOT NULL THEN ((p_last + 1)::timestamp AT TIME ZONE p_zone)
              ELSE ((p_last + 1)::timestamp + interval '12 hours') AT TIME ZONE 'UTC' END
$$;

-- "Jan 8, 2027, 7:00 AM ET"
CREATE FUNCTION dispute_eastern_text(p_at timestamptz) RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT to_char(p_at AT TIME ZONE 'America/New_York', 'FMMon FMDD, YYYY, FMHH12:MI AM') || ' ET'
$$;

-- Why a normal dispute at or after its cutoff is refused. Late is offered only once the window has closed for certain.
CREATE FUNCTION dispute_cutoff_message(p_last date, p_zone text, p_at timestamptz) RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE WHEN p_at >= dispute_window_closes(p_last, p_zone)
    THEN 'The dispute window has passed. Nothing was sent. To ask the carrier anyway, prepare a late request for the customer to approve.'
    ELSE 'It is too close to the deadline to send this safely. Enter the carrier''s time zone if it states one, and prepare the email again.' END
$$;

-- 46 CFR 541.8: at least 30 calendar days from the invoice date to ask for a fee adjustment. 46 CFR 541.3: the billing
-- party is an ocean common carrier, a marine terminal operator or an NVOCC. Part 541 took effect May 28, 2024. A last
-- day sooner than that is more likely a wrong date than a missed deadline. False when the invoice has no date: staff
-- say how they checked (late_no_invoice_date).
CREATE FUNCTION dispute_window_too_short(p_customer uuid, p_invoice uuid, p_last date) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM "Invoice" i
    WHERE i.id = p_invoice AND i.customer_id = p_customer
      AND i.invoice_date >= DATE '2024-05-28' AND (p_last >= i.invoice_date + 30) IS NOT TRUE
      AND (SELECT c.config FROM "CustomerConfigVersion" c WHERE c.customer_id = p_customer ORDER BY c.version DESC LIMIT 1)
            ->'billing_party_kinds'->>(current_approval(p_customer, p_invoice)->>'party_id') IN ('ocean_carrier', 'nvocc', 'terminal')
  )
$$;

-- The late paragraph, late-request-v1. The same words are in packages/dd-core/src/disputes/templates.ts; a test compares them.
CREATE FUNCTION dispute_late_text(p_last date, p_source text) RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT 'Your time frame for disputing this invoice has passed. '
    || CASE WHEN p_source = 'invoice' THEN 'Based on the time frame printed on the invoice, the last day was ' ELSE 'The last day was ' END
    || to_char(p_last, 'FMMonth FMDD, YYYY') || '. We ask you to review the charges anyway.'
$$;

-- The draft's body with the late paragraph after the opening, before "We reviewed the invoice". NULL when that place is
-- not there exactly once: a package is then refused, and a stored one no longer matches the draft.
CREATE FUNCTION dispute_late_body(p_body text, p_last date, p_source text) RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE WHEN array_length(parts, 1) = 2
              THEN parts[1] || E'\n\n' || dispute_late_text(p_last, p_source) || mark || parts[2] END
  FROM (VALUES (E'\n\nWe reviewed the invoice and ask you to look at the following item')) m(mark),
       LATERAL (SELECT string_to_array(p_body, mark) AS parts) x
$$;

-- What a deadline decision rests on: the time frame the invoice prints, as reviewed, and the invoice date. The page and
-- the field version are left out, so confirming the same words again changes nothing.
CREATE FUNCTION dispute_deadline_facts(p_customer uuid, p_invoice uuid) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'time_frame', CASE d->>'state'
      WHEN 'printed' THEN jsonb_build_object('state', 'printed', 'text', d->'text')
      WHEN 'conflicting' THEN jsonb_build_object('state', 'conflicting', 'values', d->'values')
      ELSE jsonb_build_object('state', 'unknown') END,
    'invoice_date', (SELECT i.invoice_date FROM "Invoice" i WHERE i.id = p_invoice AND i.customer_id = p_customer)
  )
  FROM (SELECT dispute_deadline(p_customer, p_invoice) AS d) x
$$;

-- What changed since the package was prepared, as a sentence, or NULL. NULL also for a package with no facts saved.
-- A fact that cannot be read now counts as changed.
CREATE FUNCTION dispute_deadline_change(p_package uuid) RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN p.deadline_facts IS NULL THEN NULL
    WHEN (p.deadline_facts->'time_frame' = x.f->'time_frame') IS NOT TRUE THEN 'The dispute time frame printed on the invoice changed.'
    WHEN (p.deadline_facts->'invoice_date' = x.f->'invoice_date') IS NOT TRUE THEN 'The invoice date changed.'
  END
  FROM "DisputePackage" p
  CROSS JOIN LATERAL (SELECT dispute_deadline_facts(p.customer_id, p.invoice_id) AS f) x
  WHERE p.id = p_package
$$;

-- The deadline decision (3.6), in one place: prepare_dispute_package runs it under its locks, and check_dispute_deadline
-- runs it before any file is copied. Every moment is computed here; staff never type one. An email is sent late only as
-- a late request: staff record the missed last day, its source and why it is worth sending, and the customer approves it
-- as late. Raises what is wrong; returns what the package stores.
CREATE FUNCTION dispute_deadline_decision(p_customer uuid, p_invoice uuid, p_deadline jsonb, p_now timestamptz) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_invoice_date date;
  v_ny_today date := (p_now AT TIME ZONE 'America/New_York')::date;
  v_kind text := p_deadline->>'kind';
  v_late boolean;
  v_printed jsonb;
  v_last date;
  v_zone text;
  v_cutoff timestamptz;
  v_deadline_note text;
  v_source_kind text;
  v_closes timestamptz;
  v_late_reason text;
  v_no_date_check text;
  v_earlier date;
  v_no_deadline_reason text;
BEGIN
  IF p_now IS NULL THEN
    RAISE EXCEPTION 'The deadline decision needs a moment.';
  END IF;
  SELECT i.invoice_date INTO v_invoice_date FROM "Invoice" i WHERE i.id = p_invoice AND i.customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That draft was not found.';
  END IF;
  v_late := v_kind IS NOT DISTINCT FROM 'late_request';
  v_printed := dispute_deadline(p_customer, p_invoice);
  IF (v_kind IN ('printed_open', 'conflicting_resolved', 'carrier_open', 'no_deadline_found', 'late_request')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Choose what the deadline is.';
  END IF;
  -- A last day is never dropped: "No deadline found" with a day is refused before anything else is read.
  IF v_kind = 'no_deadline_found' AND NULLIF(btrim(COALESCE(p_deadline->>'last_day', '')), '') IS NOT NULL THEN
    RAISE EXCEPTION 'You entered a last day, so a deadline was found. Choose the deadline type that fits it. If the day has passed, choose Passed.';
  END IF;
  v_deadline_note := dispute_staff_text(p_deadline->>'note', CASE WHEN v_kind = 'printed_open' THEN 0 ELSE 3 END, 1000,
    CASE WHEN v_late OR v_kind = 'carrier_open' THEN 'Say where the last day comes from, 3 to 1,000 characters.'
         ELSE 'Say which sources you checked and what you followed, 3 to 1,000 characters.' END);
  IF v_kind <> 'no_deadline_found' THEN
    BEGIN
      v_last := (p_deadline->>'last_day')::date;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'Enter the last day to dispute as a date.';
    END;
    IF v_last IS NULL OR NOT isfinite(v_last) OR v_last > v_ny_today + 730
       OR (v_invoice_date IS NOT NULL AND v_last < v_invoice_date) THEN
      RAISE EXCEPTION 'The last day must be on or after the invoice date and within two years.';
    END IF;
    v_zone := NULLIF(btrim(COALESCE(p_deadline->>'time_zone', '')), '');
    IF v_zone IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = v_zone AND name ~ '^[A-Za-z_]+(/[A-Za-z0-9_+-]+)+$') THEN
      RAISE EXCEPTION 'Enter the time zone the carrier states, such as America/Los_Angeles, or leave it empty.';
    END IF;
  END IF;
  IF v_kind IN ('printed_open', 'conflicting_resolved', 'carrier_open') THEN
    -- "Printed on the invoice" needs a printed time frame on file. An open deadline from elsewhere names its source.
    IF v_kind = 'printed_open' AND (v_printed->>'state' IN ('printed', 'conflicting')) IS NOT TRUE THEN
      RAISE EXCEPTION 'We couldn''t find a dispute time frame on this invoice. Choose another source.';
    END IF;
    IF v_kind = 'carrier_open' THEN
      v_source_kind := p_deadline->>'source';
      IF (v_source_kind IN ('carrier_terms', 'carrier_told_us')) IS NOT TRUE THEN
        RAISE EXCEPTION 'Choose where the last day comes from.';
      END IF;
    END IF;
    -- End of the last day where the carrier says; with no zone, the start of the last day in New York, which is
    -- before the end of that day anywhere.
    v_cutoff := CASE WHEN v_zone IS NOT NULL THEN dispute_window_closes(v_last, v_zone)
                     ELSE (v_last::timestamp AT TIME ZONE 'America/New_York') END;
    IF (p_now < v_cutoff) IS NOT TRUE THEN
      RAISE EXCEPTION '%', dispute_cutoff_message(v_last, v_zone, p_now);
    END IF;
  ELSIF v_late THEN
    v_source_kind := p_deadline->>'source';
    IF (v_source_kind IN ('invoice', 'carrier_terms', 'carrier_told_us', 'other')) IS NOT TRUE THEN
      RAISE EXCEPTION 'Choose where the last day comes from.';
    END IF;
    IF v_source_kind = 'invoice' AND (v_printed->>'state' IN ('printed', 'conflicting')) IS NOT TRUE THEN
      RAISE EXCEPTION 'We couldn''t find a dispute time frame on this invoice. Choose another source.';
    END IF;
    v_late_reason := dispute_staff_text(p_deadline->>'late_reason', 3, 1000, 'Say why this is worth sending late, 3 to 1,000 characters.');
    v_closes := dispute_window_closes(v_last, v_zone);
    IF (p_now >= v_closes) IS NOT TRUE THEN
      RAISE EXCEPTION '%', CASE WHEN v_zone IS NULL AND p_now >= (v_last::timestamp AT TIME ZONE 'America/New_York')
        THEN 'The window may still be open where the carrier is. Enter the carrier''s time zone if it states one, or prepare the late request after '
             || dispute_eastern_text(v_closes) || '.'
        ELSE 'That last day has not passed yet. Prepare the normal dispute email instead.' END;
    END IF;
    IF v_invoice_date IS NULL THEN
      IF (p_deadline->>'no_invoice_date') IS DISTINCT FROM 'true' THEN
        RAISE EXCEPTION 'This invoice has no date. Tick the box to confirm you checked another way that the dispute window has passed.';
      END IF;
      v_no_date_check := dispute_staff_text(p_deadline->>'no_invoice_date_check', 3, 1000,
        'Say how you checked that the dispute window has passed, 3 to 1,000 characters.');
    END IF;
    IF dispute_window_too_short(p_customer, p_invoice, v_last) THEN
      RAISE EXCEPTION 'That last day is less than 30 days after the invoice date. Check the deadline. The billing rule gives at least 30 days.';
    END IF;
  ELSE
    -- The invoice prints a time frame, so staff say it gives no last day. A passed deadline is never recorded as none.
    IF v_printed->>'state' IS DISTINCT FROM 'unknown' AND (p_deadline->>'printed_gives_no_day') IS DISTINCT FROM 'true' THEN
      RAISE EXCEPTION 'This invoice prints a time frame for disputes. Tick the box if it does not give a last day. If the deadline has passed, choose Passed.';
    END IF;
    -- An earlier package of this invoice recorded a last day: that day is not dropped without staff saying why it was wrong.
    SELECT q.deadline_last_day INTO v_earlier FROM "DisputePackage" q
    WHERE q.customer_id = p_customer AND q.invoice_id = p_invoice AND q.deadline_last_day IS NOT NULL
    ORDER BY q.prepared_at DESC, q.id DESC LIMIT 1;
    IF v_earlier IS NOT NULL THEN
      v_no_deadline_reason := dispute_staff_text(p_deadline->>'earlier_day_reason', 3, 1000,
        'An earlier package for this invoice recorded ' || to_char(v_earlier, 'FMMon FMDD, YYYY')
        || ' as the last day to dispute. Say why that day was wrong, 3 to 1,000 characters.');
      IF v_no_deadline_reason IS NULL THEN
        RAISE EXCEPTION 'An earlier package for this invoice recorded % as the last day to dispute. Say why that day was wrong, 3 to 1,000 characters.',
          to_char(v_earlier, 'FMMon FMDD, YYYY');
      END IF;
    END IF;
  END IF;
  RETURN jsonb_build_object(
    'kind', v_kind, 'last_day', v_last, 'time_zone', v_zone, 'cutoff_at', v_cutoff, 'note', v_deadline_note,
    'source', v_source_kind, 'closed_at', v_closes, 'late_reason', v_late_reason, 'no_invoice_date_check', v_no_date_check,
    'no_deadline_reason', v_no_deadline_reason,
    'printed_gives_no_day', v_kind = 'no_deadline_found' AND v_printed->>'state' IS DISTINCT FROM 'unknown'
  );
END;
$$;

-- For the staff app, before it copies any file into a package: the same decision prepare_dispute_package makes again
-- under its locks. Writes nothing.
CREATE FUNCTION check_dispute_deadline(p_customer uuid, p_invoice uuid, p_deadline jsonb, p_sub text, p_name text) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  PERFORM dispute_deadline_decision(p_customer, p_invoice, p_deadline, clock_timestamp());
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION dispute_deadline_facts(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_deadline_change(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_deadline_decision(uuid, uuid, jsonb, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION check_dispute_deadline(uuid, uuid, jsonb, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION check_dispute_deadline(uuid, uuid, jsonb, text, text) TO dd_app;
REVOKE ALL ON FUNCTION dispute_window_closes(date, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_eastern_text(timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_cutoff_message(date, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_window_too_short(uuid, uuid, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_late_text(date, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_late_body(text, date, text) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 3. Material and preparing.
-- ---------------------------------------------------------------------------

-- As in 20270101120000_dispute_correspondence. A late request's body holds the late paragraph, and its policy is v3; every
-- other package's material is the same JSON, and so the same hash, as before.
CREATE OR REPLACE FUNCTION dispute_version_material(p_version uuid, p_choices jsonb) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v "DisputeDraftVersion"%ROWTYPE;
  v_recipient text;
  v_findings jsonb;
  v_attachments jsonb;
  v_auth uuid;
  v_auth_sha text;
  v_related text[];
  v_signature jsonb := CASE WHEN jsonb_typeof(p_choices->'signature') = 'object' THEN p_choices->'signature' END;
  v_late boolean := (p_choices->'deadline'->>'kind') IS NOT DISTINCT FROM 'late_request';
BEGIN
  SELECT * INTO v FROM "DisputeDraftVersion" WHERE id = p_version;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF jsonb_typeof(p_choices->'recipient'->'bounced') = 'array' AND dispute_selection_fits(
       v.contact, p_choices->'recipient'->>'kind', (p_choices->'recipient'->>'contact_id')::uuid,
       p_choices->'recipient'->>'email', ARRAY(SELECT jsonb_array_elements_text(p_choices->'recipient'->'bounced'))) THEN
    v_recipient := lower(p_choices->'recipient'->>'email');
  ELSIF v.channel = 'email' THEN
    v_recipient := lower(v.recipient_email);
  ELSIF v.channel = 'unknown' AND dispute_selection_fits(
          v.contact, p_choices->'recipient'->>'kind', (p_choices->'recipient'->>'contact_id')::uuid,
          p_choices->'recipient'->>'email') THEN
    v_recipient := lower(p_choices->'recipient'->>'email');
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'finding_status_id', f.finding_status_id,
           'authorization_id', f.authorization_id,
           'claim', f.claim,
           'original_amount', f.original_amount
         ) ORDER BY f.finding_status_id), '[]'::jsonb)
  INTO v_findings
  FROM "DisputeDraftFinding" f WHERE f.version_id = v.id;
  SELECT COALESCE(array_agg(x #>> '{}'), '{}') INTO v_related
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_choices->'related_document_ids') = 'array'
                                 THEN p_choices->'related_document_ids' ELSE '[]'::jsonb END) x;
  v_auth := NULLIF(v.basis->'representation'->>'authorization_id', '')::uuid;
  SELECT document_sha256 INTO v_auth_sha FROM "CustomerAuthorization" WHERE id = v_auth AND customer_id = v.customer_id;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('role', a.role, 'sha256', a.sha) ORDER BY a.role COLLATE "C", a.sha COLLATE "C"), '[]'::jsonb)
  INTO v_attachments
  FROM (
    SELECT d.role, d.document_sha256::text AS sha FROM "DisputeDraftAttachment" d
    WHERE d.version_id = v.id AND (d.role = 'invoice' OR d.document_id::text = ANY (v_related))
    UNION ALL
    SELECT 'authorization', v_auth_sha WHERE v_auth_sha IS NOT NULL
  ) a;
  RETURN jsonb_build_object(
    'policy', CASE WHEN v_late THEN 'dispute-material-v3' WHEN v_signature IS NULL THEN 'dispute-material-v1' ELSE 'dispute-material-v2' END,
    'reference', p_choices->>'reference',
    'subject', v.subject,
    'body', CASE WHEN v_late THEN dispute_late_body(v.body, (p_choices->'deadline'->>'last_day')::date, p_choices->'deadline'->>'source')
                 ELSE v.body END || CASE WHEN v_signature IS NULL THEN '' ELSE E'\n' || dispute_signature_text(v_signature) END || E'\n\n' || 'Tidemark ref: ' || (p_choices->>'reference'),
    'channel', CASE WHEN v_recipient IS NULL THEN v.channel ELSE 'email' END,
    'recipient_email', v_recipient,
    'findings', v_findings,
    'requested_amount', v.requested_amount,
    'requested_currency', v.requested_currency,
    'amount_state', v.amount_state,
    'amount_reason', v.amount_reason,
    'attachments', v_attachments,
    'legal_name_id', v.basis->'representation'->'legal_name_id',
    'authorization_id', v.basis->'representation'->'authorization_id',
    'deadline', p_choices->'deadline'
  ) || CASE WHEN v_signature IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('signature', v_signature) END;
END;
$$;

-- As in 20270101120000_dispute_correspondence; the deadline section, its choices and the late columns changed.
CREATE OR REPLACE FUNCTION prepare_dispute_package(
  p_package uuid,
  p_customer uuid,
  p_invoice uuid,
  p_version uuid,
  p_template text,
  p_related uuid[],
  p_deadline jsonb,
  p_attachments jsonb,
  p_note text,
  p_sub text,
  p_name text,
  p_from text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_comm uuid;
  v "DisputeDraftVersion"%ROWTYPE;
  v_status jsonb;
  v_statuses uuid[];
  v_now timestamptz;
  v_ny_today date;
  v_invoice "Invoice"%ROWTYPE;
  v_legal uuid;
  v_auth uuid;
  v_auth_row "CustomerAuthorization"%ROWTYPE;
  v_recipient_state text;
  v_options jsonb;
  v_source text;
  v_contact uuid;
  v_selection "DisputeRecipientSelection"%ROWTYPE;
  v_recipient jsonb;
  v_kind text;
  v_last date;
  v_zone text;
  v_cutoff timestamptz;
  v_deadline_note text;
  v_late boolean;
  v_decision jsonb;
  v_source_kind text;
  v_closes timestamptz;
  v_late_reason text;
  v_no_date_check text;
  v_note text;
  v_related text[];
  v_choices jsonb;
  v_material jsonb;
  v_sha text;
  v_reference text;
  v_latest_package uuid;
  v_event uuid;
  v_bad text;
  v_firm "FirmProfileVersion"%ROWTYPE;
  v_problem text;
  a jsonb;
  i integer := 0;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  IF p_package IS NULL THEN
    RAISE EXCEPTION 'The package needs an id.';
  END IF;
  -- An app from before dispute-email-v3 has no signature to approve and does not say what address it sends from.
  IF (dispute_template_number(p_template) >= 3) IS NOT TRUE THEN
    RAISE EXCEPTION 'This page is from an earlier release. Reload after the deploy.';
  END IF;
  SELECT COALESCE(array_agg(finding_status_id ORDER BY finding_status_id), '{}') INTO v_statuses
  FROM "DisputeDraftFinding" WHERE version_id = p_version AND customer_id = p_customer;
  v_comm := dispute_package_locks(p_customer, p_invoice, v_statuses);
  v_now := clock_timestamp();
  v_ny_today := (v_now AT TIME ZONE 'America/New_York')::date;
  IF customer_may_dispute(p_customer) IS NOT TRUE THEN
    RAISE EXCEPTION 'This customer cannot dispute yet.';
  END IF;
  SELECT * INTO v FROM "DisputeDraftVersion" WHERE id = p_version AND customer_id = p_customer AND invoice_id = p_invoice;
  IF NOT FOUND OR v.communication_id IS DISTINCT FROM v_comm THEN
    RAISE EXCEPTION 'That draft was not found.';
  END IF;
  v_status := dispute_draft_status(p_customer, p_invoice, p_template);
  IF (v_status->>'state') IS DISTINCT FROM 'available' OR (v_status->>'version_id')::uuid IS DISTINCT FROM v.id
     OR v.template_version IS DISTINCT FROM p_template THEN
    RAISE EXCEPTION 'This draft is not current. Wait for it to be written again.';
  END IF;

  -- Every finding approved by staff with a current authorization, and the draft names that authorization.
  SELECT string_agg(f.finding_status_id::text, ', ') INTO v_bad
  FROM "DisputeDraftFinding" f
  JOIN "FindingStatus" s ON s.id = f.finding_status_id
  WHERE f.version_id = v.id AND (
    s.status IS DISTINCT FROM 'approved' OR f.status_at_generation IS DISTINCT FROM 'approved'
    OR f.authorization_id IS DISTINCT FROM current_authorization_id(f.finding_status_id)
    OR authorization_state(p_customer, f.finding_status_id, v.convention) IS DISTINCT FROM 'current'
  );
  IF v_bad IS NOT NULL OR cardinality(v_statuses) = 0 THEN
    RAISE EXCEPTION 'Every finding in the email must be approved by the customer first.';
  END IF;

  -- The verified legal name and the current authorization, both the ones the draft was written with.
  v_legal := customer_legal_name_id(p_customer);
  v_auth := customer_authorization_id(p_customer);
  IF v_legal IS NULL OR v.facts->'legal_name' IS NULL OR jsonb_typeof(v.facts->'legal_name') <> 'object'
     OR (v.facts->'legal_name'->>'id')::uuid IS DISTINCT FROM v_legal
     OR (v.basis->'representation'->>'legal_name_id')::uuid IS DISTINCT FROM v_legal THEN
    RAISE EXCEPTION 'Record the customer''s verified legal name, then wait for the draft to be written again.';
  END IF;
  IF v_auth IS NULL OR (customer_authorization_state(p_customer, v_now)->>'state') IS DISTINCT FROM 'current'
     OR (v.basis->'representation'->>'authorization_id')::uuid IS DISTINCT FROM v_auth THEN
    RAISE EXCEPTION 'The customer''s authorization is not current.';
  END IF;
  SELECT * INTO v_auth_row FROM "CustomerAuthorization" WHERE id = v_auth;
  SELECT * INTO v_invoice FROM "Invoice" WHERE id = p_invoice;

  -- The invoice is billed to the verified legal name or an alias, as the send gate also requires.
  v_problem := dispute_billed_party_problem(p_customer, p_invoice);
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION '%', v_problem;
  END IF;

  -- The signature: the newest firm profile, read once here and frozen in the choices.
  SELECT * INTO v_firm FROM "FirmProfileVersion" ORDER BY version DESC LIMIT 1;
  v_problem := dispute_sender_problem(v_firm, p_from);
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION '%', v_problem;
  END IF;

  -- Recipient (3.4). While every address the invoice gives is blocked by a bounce, the choice staff made instead.
  v_recipient_state := dispute_recipient_state(v.contact);
  v_options := dispute_recipient_options(v.contact, dispute_blocked_addresses(p_customer, v.contact));
  IF v_recipient_state = 'set' AND v.channel = 'carrier_portal' THEN
    RAISE EXCEPTION 'This carrier takes disputes through its portal. Tidemark sends by email only for now.';
  ELSIF v_recipient_state = 'set' AND v.channel = 'email' AND v_options->>'mode' = 'none' THEN
    v_source := CASE WHEN v.contact->>'source' = 'directory' THEN 'directory' ELSE 'invoice' END;
    v_contact := CASE WHEN v_source = 'directory' THEN (v.contact->>'contact_id')::uuid END;
    IF v_source = 'directory' AND v_contact IS NULL THEN
      RAISE EXCEPTION 'The draft''s recipient has no contact on file.';
    END IF;
    IF v_options->>'blocked_recipient' IS NOT NULL THEN
      RAISE EXCEPTION '%', dispute_bounced_message('initial', v_source, false);
    END IF;
    v_recipient := jsonb_build_object('source', v_source, 'kind', NULL, 'contact_id', v_contact, 'email', lower(v.recipient_email));
  ELSIF v_options->>'mode' IN ('invoice_addresses', 'directory') THEN
    SELECT s.* INTO v_selection FROM "DisputeRecipientSelection" s
    WHERE s.communication_id = v_comm AND s.draft_version_id = v.id
      AND NOT EXISTS (SELECT 1 FROM "DisputeRecipientSelection" n WHERE n.supersedes_id = s.id);
    IF v_selection.id IS NULL THEN
      RAISE EXCEPTION '%', CASE
        WHEN v_options->'after_bounce' IS DISTINCT FROM 'true'::jsonb THEN 'Choose the recipient first.'
        WHEN jsonb_array_length(v_options->'options') = 0
          THEN 'Every address the invoice gives bounced, and no dispute contact on file fits this invoice. Add and verify one, then choose it here.'
        ELSE 'Every address the invoice gives bounced. Choose a dispute contact on file first.'
      END;
    END IF;
    IF v_selection.contact_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "CarrierDisputeContact" c WHERE c.id = v_selection.contact_id AND NOT c.retired
        AND NOT EXISTS (SELECT 1 FROM "CarrierDisputeContact" n WHERE n.supersedes_id = c.id)
    ) THEN
      RAISE EXCEPTION 'The chosen contact changed. Choose the recipient again.';
    END IF;
    IF dispute_address_bounced(p_customer, v_selection.email) IS NOT FALSE THEN
      RAISE EXCEPTION 'An email to the chosen address bounced. Choose the recipient again.';
    END IF;
    IF v_selection.kind = 'directory' AND v_options->>'mode' = 'invoice_addresses' THEN
      RAISE EXCEPTION 'An address on the invoice has not bounced or was verified. Choose the recipient again.';
    END IF;
    v_source := 'selection';
    v_recipient := jsonb_build_object('source', 'selection', 'kind', v_selection.kind, 'contact_id', v_selection.contact_id,
                                      'email', v_selection.email)
      || CASE WHEN v_options->'after_bounce' = 'true'::jsonb
              THEN jsonb_build_object('bounced', to_jsonb(dispute_invoice_addresses(v.contact))) ELSE '{}'::jsonb END;
  ELSE
    RAISE EXCEPTION 'No dispute contact on file fits this invoice. Add and verify one first.';
  END IF;

  -- Deadline decision (3.6), read here under the locks, whatever check_dispute_deadline said before the files were copied.
  v_decision := dispute_deadline_decision(p_customer, p_invoice, p_deadline, v_now);
  v_kind := v_decision->>'kind';
  v_late := v_kind = 'late_request';
  v_last := (v_decision->>'last_day')::date;
  v_zone := v_decision->>'time_zone';
  v_cutoff := (v_decision->>'cutoff_at')::timestamptz;
  v_deadline_note := v_decision->>'note';
  v_source_kind := v_decision->>'source';
  v_closes := (v_decision->>'closed_at')::timestamptz;
  v_late_reason := v_decision->>'late_reason';
  v_no_date_check := v_decision->>'no_invoice_date_check';

  -- An open package whose address bounced can never be sent as it is, and this one goes to an address that works:
  -- preparing ends it, and the customer approves the new one. This is the way back to the draft's own recipient, which
  -- needs no choice. (Choosing another recipient ends it too, in dispute_lapse_on_selection.)
  PERFORM lapse_dispute_packages(ARRAY(
    SELECT p.id FROM "DisputePackage" p
    WHERE p.communication_id = v_comm AND dispute_address_bounced(p.customer_id, p.recipient_email)
  ), 'recipient_changed', 'prepared again to another address');

  -- One open package per communication. After a decline, a new one needs a staff note.
  IF EXISTS (
    SELECT 1 FROM "DisputePackage" p WHERE p.communication_id = v_comm
      AND (dispute_package_state(p.id, v_now)->>'state') IN ('awaiting_approval', 'approved', 'on_hold')
  ) THEN
    RAISE EXCEPTION 'This invoice already has a package open. Withdraw it or wait for it to end.';
  END IF;
  v_note := dispute_staff_text(p_note, 0, 1000, 'Keep the note to 3 to 1,000 characters.');
  IF v_note IS NOT NULL AND char_length(v_note) < 3 THEN
    RAISE EXCEPTION 'Keep the note to 3 to 1,000 characters.';
  END IF;
  SELECT p.id INTO v_latest_package FROM "DisputePackage" p WHERE p.communication_id = v_comm
  ORDER BY p.prepared_at DESC, p.id DESC LIMIT 1;
  IF v_latest_package IS NOT NULL AND EXISTS (SELECT 1 FROM "DisputePackageDecline" d WHERE d.package_id = v_latest_package)
     AND v_note IS NULL THEN
    RAISE EXCEPTION 'The customer declined the last package. Add a note saying why a new one is right.';
  END IF;

  -- Related invoices: only ones the draft lists (never suggested by default).
  SELECT COALESCE(array_agg(DISTINCT x::text ORDER BY x::text), '{}') INTO v_related FROM unnest(COALESCE(p_related, '{}')) x;
  IF EXISTS (
    SELECT 1 FROM unnest(v_related) r
    WHERE NOT EXISTS (SELECT 1 FROM "DisputeDraftAttachment" d WHERE d.version_id = v.id AND d.role = 'related_invoice' AND d.document_id::text = r)
  ) THEN
    RAISE EXCEPTION 'That related invoice is not in this draft.';
  END IF;

  v_reference := dispute_package_reference(p_package);
  v_choices := jsonb_build_object(
    'reference', v_reference,
    'recipient', v_recipient,
    'related_document_ids', to_jsonb(v_related),
    -- For a late request, what the customer approves: the last day, its source, and the version of the late paragraph.
    -- Why it is worth sending, the source's details and how a missing invoice date was checked stay in the staff columns.
    'deadline', CASE WHEN v_late
      THEN jsonb_build_object('kind', v_kind, 'last_day', v_last, 'time_zone', v_zone, 'source', v_source_kind,
                              'closed_at', v_closes, 'wording', 'late-request-v1')
      ELSE jsonb_build_object('kind', v_kind, 'last_day', v_last, 'time_zone', v_zone, 'cutoff_at', v_cutoff,
                              'note', v_deadline_note)
           || CASE WHEN v_kind = 'carrier_open' THEN jsonb_build_object('source', v_source_kind) ELSE '{}'::jsonb END END,
    'signature', jsonb_build_object(
      'firm_profile_id', v_firm.id,
      'signer_name', dispute_one_line(v_firm.signer_name),
      'firm_name', dispute_one_line(v_firm.firm_name),
      'address', dispute_one_line(v_firm.reply_to),
      'legal_name', dispute_one_line(customer_legal_name_text(p_customer, v_legal))
    )
  );
  v_material := dispute_version_material(v.id, v_choices);
  IF v_material->>'recipient_email' IS NULL OR v_material->>'channel' IS DISTINCT FROM 'email' THEN
    RAISE EXCEPTION 'The chosen recipient does not fit this draft. Choose the recipient again.';
  END IF;
  IF v_material->>'body' IS NULL THEN
    RAISE EXCEPTION 'We couldn''t add the late-request wording to this email. Nothing was prepared.';
  END IF;
  v_sha := dispute_material_sha(v_material);

  -- The copies must be exactly the material's attachments, one row each, the authorization included.
  IF jsonb_typeof(p_attachments) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'The package needs its attachments.';
  END IF;
  IF (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('role', x->>'role', 'sha256', x->>'source_sha256')
                    ORDER BY x->>'role' COLLATE "C", x->>'source_sha256' COLLATE "C"), '[]'::jsonb)
    FROM jsonb_array_elements(p_attachments) x
  ) IS DISTINCT FROM v_material->'attachments' THEN
    RAISE EXCEPTION 'The attachments do not match the draft. Reload and try again.';
  END IF;

  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_package_prepared', jsonb_build_object(
    'package_id', p_package, 'invoice_id', p_invoice, 'draft_version_id', v.id, 'reference', v_reference,
    'material_sha256', v_sha, 'recipient', v_recipient, 'deadline', v_choices->'deadline', 'note', v_note,
    'staff_sub', btrim(p_sub)
  ) || CASE WHEN v_decision->'printed_gives_no_day' = 'true'::jsonb
            THEN jsonb_build_object('printed_gives_no_day', true) ELSE '{}'::jsonb END)
  RETURNING id INTO v_event;
  INSERT INTO "DisputePackage" (
    id, customer_id, invoice_id, communication_id, draft_version_id, template_version, kind, root_package_id, reference,
    subject, body, channel, recipient_email, recipient_source, recipient_contact_id, recipient_selection_id,
    requested_amount, requested_currency, amount_state, amount_reason,
    legal_name_id, legal_name_text, billed_party_text, authorization_id,
    deadline_kind, deadline_last_day, deadline_time_zone, deadline_cutoff_at, deadline_note,
    choices, material, material_sha256, staff_note, prepared_by_sub, prepared_by_name, audit_event_id,
    deadline_source, deadline_closed_at, late_reason, late_wording, late_no_invoice_date, late_no_invoice_date_check,
    deadline_facts, no_deadline_reason
  ) VALUES (
    p_package, p_customer, p_invoice, v_comm, v.id, v.template_version, 'initial', p_package, v_reference,
    v_material->>'subject', v_material->>'body', 'email', v_material->>'recipient_email', v_source,
    CASE WHEN v_source = 'directory' THEN v_contact END, v_selection.id,
    v.requested_amount, v.requested_currency, v.amount_state, v.amount_reason,
    v_legal, customer_legal_name_text(p_customer, v_legal), v_invoice.billed_party, v_auth,
    v_kind, v_last, v_zone, v_cutoff, v_deadline_note,
    v_choices, v_material, v_sha, v_note, btrim(p_sub), btrim(p_name), v_event,
    v_source_kind, v_closes, v_late_reason, CASE WHEN v_late THEN 'late-request-v1' END,
    CASE WHEN v_no_date_check IS NOT NULL THEN true END, v_no_date_check,
    dispute_deadline_facts(p_customer, p_invoice), v_decision->>'no_deadline_reason'
  );
  INSERT INTO "DisputePackageFinding" (package_id, customer_id, invoice_id, finding_status_id, authorization_id)
  SELECT p_package, p_customer, p_invoice, f.finding_status_id, f.authorization_id
  FROM "DisputeDraftFinding" f WHERE f.version_id = v.id;

  FOR a IN SELECT x FROM jsonb_array_elements(p_attachments) x ORDER BY x->>'role' COLLATE "C", x->>'source_sha256' COLLATE "C" LOOP
    i := i + 1;
    IF a->>'role' = 'authorization' THEN
      IF (a->>'authorization_id')::uuid IS DISTINCT FROM v_auth OR a->>'source_sha256' IS DISTINCT FROM v_auth_row.document_sha256
         OR (a->>'bytes')::integer IS DISTINCT FROM v_auth_row.document_bytes THEN
        RAISE EXCEPTION 'The authorization copy does not match the authorization on file.';
      END IF;
    ELSIF NOT EXISTS (
      SELECT 1 FROM "DisputeDraftAttachment" d
      WHERE d.version_id = v.id AND d.role = a->>'role' AND d.document_id = (a->>'source_document_id')::uuid
        AND d.document_sha256 = a->>'source_sha256'
        AND (d.role = 'invoice' OR d.document_id::text = ANY (v_related))
    ) THEN
      RAISE EXCEPTION 'That attachment is not in this draft.';
    END IF;
    IF a->>'copy_sha256' IS DISTINCT FROM a->>'source_sha256' THEN
      RAISE EXCEPTION 'A copied file does not match its source. Try again.';
    END IF;
    INSERT INTO "DisputePackageAttachment" (
      package_id, customer_id, position, role, source_document_id, authorization_id, source_sha256,
      copy_key, copy_version_id, copy_sha256, filename, bytes
    ) VALUES (
      p_package, p_customer, i, a->>'role',
      CASE WHEN a->>'role' <> 'authorization' THEN (a->>'source_document_id')::uuid END,
      CASE WHEN a->>'role' = 'authorization' THEN v_auth END,
      a->>'source_sha256', a->>'copy_key', a->>'copy_version_id', a->>'copy_sha256', a->>'filename', (a->>'bytes')::integer
    );
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM "DisputePackageAttachment" WHERE package_id = p_package AND role = 'authorization') THEN
    RAISE EXCEPTION 'The package needs the authorization attached.';
  END IF;
  RETURN jsonb_build_object('package_id', p_package, 'reference', v_reference, 'material_sha256', v_sha);
END;
$$;

-- Every reason a resend is refused that does not depend on the copied files, in one place and in the order they were
-- always checked. prepare_dispute_resend_package runs it under its locks, and check_dispute_resend runs it before the
-- app copies any file. Not STABLE, so each check reads the newest committed rows, as it did inside the function that stores the
-- resend. Returns the draft version the resend is made from.
CREATE FUNCTION dispute_resend_checks(p_customer uuid, p_attempt uuid, p_template text, p_at timestamptz) RETURNS uuid
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  a "DisputeSendAttempt"%ROWTYPE;
  r "DisputePackage"%ROWTYPE;
  v_refusal text;
  v_status jsonb;
  v_version uuid;
BEGIN
  SELECT * INTO a FROM "DisputeSendAttempt" WHERE id = p_attempt AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That send was not found.';
  END IF;
  SELECT * INTO r FROM "DisputePackage" WHERE id = a.package_id;
  IF r.kind IS DISTINCT FROM 'initial' THEN
    RAISE EXCEPTION 'A resend cannot be resent.';
  END IF;
  v_refusal := dispute_resend_refusal(a.id, p_at);
  IF v_refusal IS NOT NULL THEN
    RAISE EXCEPTION '%', v_refusal;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "DisputeResendAcknowledgment" k WHERE k.attempt_id = a.id) THEN
    RAISE EXCEPTION 'Acknowledge the duplicate risk first.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "DisputePackage" q WHERE q.resend_of_attempt_id = a.id
      AND (dispute_package_state(q.id, p_at)->>'state') IN ('awaiting_approval', 'approved', 'on_hold')
  ) THEN
    RAISE EXCEPTION 'A resend is already prepared for this send. Withdraw it or wait for it to end.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "DisputePackageWithdrawal" w JOIN "DisputePackage" o ON o.id = w.package_id
    WHERE o.communication_id = r.communication_id AND w.after_send_started
  ) THEN
    RAISE EXCEPTION 'The customer withdrew this dispute. Nothing more is sent to the carrier.';
  END IF;
  IF p_template IS DISTINCT FROM r.template_version THEN
    RAISE EXCEPTION 'This email was written with another template version than this build. Reload after the deploy.';
  END IF;
  -- A resend rests on the first send's deadline decision, so the facts behind it must still be the same.
  IF dispute_deadline_change(r.id) IS NOT NULL THEN
    RAISE EXCEPTION 'The invoice''s dispute time frame or date changed since the first send. Nothing was prepared. Check the deadline before continuing.';
  END IF;
  IF (dispute_authorization_state(r.authorization_id, p_at)->>'state') IS DISTINCT FROM 'current'
     OR r.authorization_id IS DISTINCT FROM customer_authorization_id(p_customer)
     OR r.legal_name_id IS DISTINCT FROM customer_legal_name_id(p_customer) THEN
    RAISE EXCEPTION 'On hold: the customer''s authorization or legal name changed since the first send.';
  END IF;
  v_status := dispute_draft_status(p_customer, r.invoice_id, r.template_version);
  v_version := (v_status->>'version_id')::uuid;
  IF (v_status->>'state') IS DISTINCT FROM 'available'
     OR dispute_material_sha(dispute_version_material(v_version, r.choices)) IS DISTINCT FROM r.material_sha256 THEN
    RAISE EXCEPTION 'The latest checks changed this email since the first send. A resend must be the same email.';
  END IF;
  RETURN v_version;
END;
$$;

-- The app asks this before it copies the first package's files for a resend. It writes nothing and takes no locks, so
-- prepare_dispute_resend_package still checks everything again under its locks.
CREATE FUNCTION check_dispute_resend(p_customer uuid, p_attempt uuid, p_template text, p_sub text, p_name text) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  PERFORM dispute_resend_checks(p_customer, p_attempt, p_template, clock_timestamp());
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION dispute_resend_checks(uuid, uuid, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION check_dispute_resend(uuid, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION check_dispute_resend(uuid, uuid, text, text, text) TO dd_app;

-- As in 20261229120000_dispute_sending, with the late columns copied. A late resend is approved again, with both boxes.
CREATE OR REPLACE FUNCTION prepare_dispute_resend_package(
  p_package uuid,
  p_customer uuid,
  p_attempt uuid,
  p_attachments jsonb,
  p_template text,
  p_sub text,
  p_name text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  a "DisputeSendAttempt"%ROWTYPE;
  r "DisputePackage"%ROWTYPE;
  v_now timestamptz;
  v_version uuid;
  v_material jsonb;
  v_sha text;
  v_event uuid;
  x jsonb;
  i integer := 0;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  IF p_package IS NULL THEN
    RAISE EXCEPTION 'The package needs an id.';
  END IF;
  SELECT * INTO a FROM "DisputeSendAttempt" WHERE id = p_attempt AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That send was not found.';
  END IF;
  PERFORM dispute_send_locks(p_customer, a.package_id);
  v_now := clock_timestamp();
  SELECT * INTO r FROM "DisputePackage" WHERE id = a.package_id;
  -- Every check that needs no copied file, here under the locks, whatever check_dispute_resend said before the copies.
  v_version := dispute_resend_checks(p_customer, a.id, p_template, v_now);
  v_material := dispute_version_material(v_version, r.choices)
    || jsonb_build_object('subject', 'Resent: ' || r.subject, 'resend_of_attempt_id', a.id);
  v_sha := dispute_material_sha(v_material);

  -- The copies: one for each of the root's attachments, same role, source and hash.
  IF jsonb_typeof(p_attachments) IS DISTINCT FROM 'array' OR (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('role', y->>'role', 'sha256', y->>'source_sha256')
                    ORDER BY y->>'role' COLLATE "C", y->>'source_sha256' COLLATE "C"), '[]'::jsonb)
    FROM jsonb_array_elements(p_attachments) y
  ) IS DISTINCT FROM v_material->'attachments' THEN
    RAISE EXCEPTION 'The attachments do not match the first send. Reload and try again.';
  END IF;

  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_package_prepared', jsonb_build_object(
    'package_id', p_package, 'invoice_id', r.invoice_id, 'draft_version_id', v_version, 'reference', r.reference,
    'material_sha256', v_sha, 'kind', 'resend', 'root_package_id', r.id, 'resend_of_attempt_id', a.id,
    'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputePackage" (
    id, customer_id, invoice_id, communication_id, draft_version_id, template_version, kind, root_package_id, reference,
    subject, body, channel, recipient_email, recipient_source, recipient_contact_id, recipient_selection_id,
    requested_amount, requested_currency, amount_state, amount_reason,
    legal_name_id, legal_name_text, billed_party_text, authorization_id,
    deadline_kind, deadline_last_day, deadline_time_zone, deadline_cutoff_at, deadline_note,
    choices, material, material_sha256, staff_note, prepared_by_sub, prepared_by_name, audit_event_id, resend_of_attempt_id,
    deadline_source, deadline_closed_at, late_reason, late_wording, late_no_invoice_date, late_no_invoice_date_check,
    deadline_facts, no_deadline_reason
  ) VALUES (
    p_package, p_customer, r.invoice_id, r.communication_id, v_version, r.template_version, 'resend', r.id, r.reference,
    v_material->>'subject', v_material->>'body', 'email', r.recipient_email, r.recipient_source, r.recipient_contact_id,
    r.recipient_selection_id, r.requested_amount, r.requested_currency, r.amount_state, r.amount_reason,
    r.legal_name_id, r.legal_name_text, r.billed_party_text, r.authorization_id,
    r.deadline_kind, r.deadline_last_day, r.deadline_time_zone, r.deadline_cutoff_at, r.deadline_note,
    r.choices, v_material, v_sha, 'Resend of an uncertain send.', btrim(p_sub), btrim(p_name), v_event, a.id,
    r.deadline_source, r.deadline_closed_at, r.late_reason, r.late_wording, r.late_no_invoice_date, r.late_no_invoice_date_check,
    r.deadline_facts, r.no_deadline_reason
  );
  INSERT INTO "DisputePackageFinding" (package_id, customer_id, invoice_id, finding_status_id, authorization_id)
  SELECT p_package, p_customer, r.invoice_id, f.finding_status_id, f.authorization_id
  FROM "DisputePackageFinding" f WHERE f.package_id = r.id;

  FOR x IN SELECT y FROM jsonb_array_elements(p_attachments) y ORDER BY y->>'role' COLLATE "C", y->>'source_sha256' COLLATE "C" LOOP
    i := i + 1;
    IF NOT EXISTS (
      SELECT 1 FROM "DisputePackageAttachment" s
      WHERE s.package_id = r.id AND s.role = x->>'role' AND s.copy_sha256 = x->>'source_sha256'
        AND s.source_document_id IS NOT DISTINCT FROM (x->>'source_document_id')::uuid
        AND s.authorization_id IS NOT DISTINCT FROM (x->>'authorization_id')::uuid
        AND s.bytes = (x->>'bytes')::integer
    ) THEN
      RAISE EXCEPTION 'That attachment is not in the first send.';
    END IF;
    IF x->>'copy_sha256' IS DISTINCT FROM x->>'source_sha256' THEN
      RAISE EXCEPTION 'A copied file does not match its source. Try again.';
    END IF;
    INSERT INTO "DisputePackageAttachment" (
      package_id, customer_id, position, role, source_document_id, authorization_id, source_sha256,
      copy_key, copy_version_id, copy_sha256, filename, bytes
    ) VALUES (
      p_package, p_customer, i, x->>'role', (x->>'source_document_id')::uuid, (x->>'authorization_id')::uuid,
      x->>'source_sha256', x->>'copy_key', x->>'copy_version_id', x->>'copy_sha256', x->>'filename', (x->>'bytes')::integer
    );
  END LOOP;
  RETURN jsonb_build_object('package_id', p_package, 'reference', r.reference, 'material_sha256', v_sha);
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Approval and the send gate.
-- ---------------------------------------------------------------------------
-- As in 20261226120000_dispute_packages, with the late box. It is one function with a default, so the four-argument call
-- of an older portal still works for a normal email and is refused for a late request.
DROP FUNCTION portal_approve_dispute_package(text, uuid, text, boolean);
CREATE FUNCTION portal_approve_dispute_package(p_sub text, p_package uuid, p_material_sha256 text, p_confirmed boolean, p_late_acknowledged boolean DEFAULT false) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor jsonb;
  v_event uuid;
  v_id uuid;
  v_late boolean;
BEGIN
  v_actor := dispute_portal_action(p_sub, p_package, p_material_sha256);
  IF p_confirmed IS NOT TRUE THEN
    RAISE EXCEPTION 'Tick the box to approve this email.';
  END IF;
  IF (v_actor->'state'->>'state') IS DISTINCT FROM 'awaiting_approval' THEN
    RAISE EXCEPTION 'This email can no longer be approved.';
  END IF;
  SELECT deadline_kind = 'late_request' INTO v_late FROM "DisputePackage" WHERE id = p_package;
  IF v_late IS NOT FALSE AND p_late_acknowledged IS NOT TRUE THEN
    RAISE EXCEPTION 'This is a late request. Reload the page, then tick both boxes to approve it.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES ((v_actor->>'customer_id')::uuid, v_actor->>'email', 'dispute_package_approved', jsonb_build_object(
    'package_id', p_package, 'material_sha256', p_material_sha256, 'portal_user_id', v_actor->>'portal_user_id',
    'approver_id', v_actor->>'approver_id'
  ) || CASE WHEN v_late THEN jsonb_build_object('late_acknowledged', true) ELSE '{}'::jsonb END)
  RETURNING id INTO v_event;
  INSERT INTO "DisputePackageApproval" (package_id, customer_id, material_sha256, portal_user_id, approver_id, cognito_sub, email, at, audit_event_id, late_acknowledged)
  VALUES (p_package, (v_actor->>'customer_id')::uuid, p_material_sha256, (v_actor->>'portal_user_id')::uuid,
          (v_actor->>'approver_id')::uuid, p_sub, v_actor->>'email', (v_actor->>'now')::timestamptz, v_event,
          CASE WHEN v_late THEN true END)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION portal_approve_dispute_package(text, uuid, text, boolean, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION portal_approve_dispute_package(text, uuid, text, boolean, boolean) TO dd_portal;

-- As in 20270101120000_dispute_correspondence; the deadline check changed, and a late request needs the late box.
CREATE OR REPLACE FUNCTION dispute_common_checks(p_package uuid, p_at timestamptz, p_hashes jsonb, p_template text) RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  p "DisputePackage"%ROWTYPE;
  v_auth jsonb;
  v_party text;
  v_config jsonb;
  v_kind text;
  v_legal "CustomerLegalName"%ROWTYPE;
  v_billed text;
  v_biller uuid;
  v_rep jsonb;
  v_state jsonb;
  v_approval "DisputePackageApproval"%ROWTYPE;
  v_expected jsonb;
  v_given jsonb;
  v_newest integer;
  v_late boolean;
BEGIN
  IF p_at IS NULL THEN
    RAISE EXCEPTION 'The send checks need a moment.';
  END IF;
  SELECT * INTO p FROM "DisputePackage" WHERE id = p_package;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That package was not found.';
  END IF;

  -- Customer may dispute.
  IF customer_may_dispute(p.customer_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'This customer cannot dispute yet.';
  END IF;

  -- Authorization: the package's, current now, covering the carrier, as the settings also say. A hold (3.10).
  v_party := current_approval(p.customer_id, p.invoice_id)->>'party_id';
  v_auth := dispute_authorization_state(p.authorization_id, p_at);
  IF (v_auth->>'state') IS DISTINCT FROM 'current' OR p.authorization_id IS DISTINCT FROM customer_authorization_id(p.customer_id)
     OR dispute_authorization_hold(p.customer_id, p.invoice_id, p_at) IS NOT FALSE THEN
    RAISE EXCEPTION 'On hold: the customer''s authorization is not current. Nothing can be sent to the carrier.';
  END IF;
  SELECT config INTO v_config FROM "CustomerConfigVersion" WHERE customer_id = p.customer_id ORDER BY version DESC LIMIT 1;
  IF v_party IS NULL OR NOT COALESCE((v_auth->'covers') ? v_party, false)
     OR NOT COALESCE((v_config->'authorization'->'covers') ? v_party, false) THEN
    RAISE EXCEPTION 'The customer''s authorization does not cover this carrier.';
  END IF;

  -- Carrier: pursued, not do-not-pursue, an ocean carrier or NVOCC.
  v_kind := v_config->'billing_party_kinds'->>v_party;
  IF NOT COALESCE((v_config->'billing_parties'->'pursue') ? v_party, false)
     OR COALESCE((v_config->'billing_parties'->'do_not_pursue') ? v_party, false) THEN
    RAISE EXCEPTION 'That billing party is not pursued in the current settings.';
  END IF;
  IF (v_kind IN ('ocean_carrier', 'nvocc')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Disputes go to ocean carriers and NVOCCs only.';
  END IF;

  -- Legal name: current, the package's, and the invoice's billed party is that name or an alias.
  SELECT * INTO v_legal FROM "CustomerLegalName" WHERE id = customer_legal_name_id(p.customer_id);
  IF v_legal.id IS NULL OR v_legal.id IS DISTINCT FROM p.legal_name_id THEN
    RAISE EXCEPTION 'The customer''s legal name changed. Prepare the email again.';
  END IF;
  SELECT billed_party INTO v_billed FROM "Invoice" WHERE id = p.invoice_id AND customer_id = p.customer_id;
  IF dispute_party_name_norm(v_billed) = '' OR NOT (
    dispute_party_name_norm(v_billed) = dispute_party_name_norm(v_legal.legal_name)
    OR EXISTS (SELECT 1 FROM unnest(v_legal.aliases) x WHERE dispute_party_name_norm(x) = dispute_party_name_norm(v_billed))
  ) THEN
    RAISE EXCEPTION 'The invoice is billed to "%", which is not the customer''s legal name or an alias on file.', left(v_billed, 200);
  END IF;

  -- Carrier representation for this customer, carrier and email; customer registration needs customer evidence.
  SELECT id INTO v_biller FROM "Biller" WHERE customer_id = p.customer_id AND party_id = v_party;
  v_rep := carrier_representation_state(p.customer_id, v_biller, 'email');
  IF v_biller IS NULL OR (v_rep->>'state') IS DISTINCT FROM 'accepted'
     OR ((v_rep->>'requirement') = 'customer_registration' AND (v_rep->>'evidence_scope') IS DISTINCT FROM 'customer_specific') THEN
    RAISE EXCEPTION 'This carrier has not accepted Tidemark representing this customer by email. Record its confirmation first.';
  END IF;

  -- Recipient: email, and the contact or choice it came from still current.
  IF p.channel IS DISTINCT FROM 'email' THEN
    RAISE EXCEPTION 'Tidemark sends by email only.';
  END IF;
  IF p.recipient_contact_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "CarrierDisputeContact" c WHERE c.id = p.recipient_contact_id AND NOT c.retired
      AND NOT EXISTS (SELECT 1 FROM "CarrierDisputeContact" n WHERE n.supersedes_id = c.id)
  ) THEN
    RAISE EXCEPTION 'The recipient contact changed. Prepare the email again.';
  END IF;
  IF p.recipient_selection_id IS NOT NULL AND (
    EXISTS (SELECT 1 FROM "DisputeRecipientSelection" n WHERE n.supersedes_id = p.recipient_selection_id)
    OR EXISTS (
      SELECT 1 FROM "DisputeRecipientSelection" s
      WHERE s.id = p.recipient_selection_id AND s.contact_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM "CarrierDisputeContact" c WHERE c.id = s.contact_id AND NOT c.retired
          AND NOT EXISTS (SELECT 1 FROM "CarrierDisputeContact" n WHERE n.supersedes_id = c.id)
      )
    )
  ) THEN
    RAISE EXCEPTION 'The recipient changed. Prepare the email again.';
  END IF;
  IF dispute_address_bounced(p.customer_id, p.recipient_email) IS NOT FALSE THEN
    RAISE EXCEPTION '%', dispute_bounced_message(p.kind, p.recipient_source, true);
  END IF;

  -- Attachments: the hashes the app read back now equal the pinned copies', one for each.
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', a.id, 'sha256', a.copy_sha256) ORDER BY a.id), '[]'::jsonb)
  INTO v_expected FROM "DisputePackageAttachment" a WHERE a.package_id = p.id;
  IF jsonb_typeof(p_hashes) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'A file in this email does not match its pinned copy. Nothing was sent.';
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', (x->>'id')::uuid, 'sha256', x->>'sha256') ORDER BY (x->>'id')::uuid), '[]'::jsonb)
  INTO v_given FROM jsonb_array_elements(p_hashes) x;
  IF v_given IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'A file in this email does not match its pinned copy. Nothing was sent.';
  END IF;

  -- Deadline. A normal dispute is never sent at or after its cutoff. A late request is sent only once the window has
  -- closed, and the 30-day and missing-date rules are read again here. Anything else has no deadline decision.
  v_late := p.deadline_kind IS NOT DISTINCT FROM 'late_request';
  -- The printed time frame and the invoice date are the ones the package was prepared with, for a normal email too.
  IF dispute_deadline_change(p.id) IS NOT NULL THEN
    RAISE EXCEPTION 'The invoice''s dispute time frame or date changed after this email was prepared. Nothing was sent. Prepare it again.';
  END IF;
  IF v_late THEN
    IF (p_at >= p.deadline_closed_at) IS NOT TRUE OR p.deadline_last_day IS NULL
       OR dispute_window_too_short(p.customer_id, p.invoice_id, p.deadline_last_day)
       OR (p.late_no_invoice_date IS NOT TRUE
           AND (SELECT i.invoice_date FROM "Invoice" i WHERE i.id = p.invoice_id AND i.customer_id = p.customer_id) IS NULL) THEN
      RAISE EXCEPTION 'We can no longer verify that the deadline has passed. Nothing was sent. Check the deadline before continuing.';
    END IF;
  ELSIF p.deadline_kind IN ('printed_open', 'conflicting_resolved', 'carrier_open') THEN
    IF (p_at < p.deadline_cutoff_at) IS NOT TRUE THEN
      RAISE EXCEPTION '%', dispute_cutoff_message(p.deadline_last_day, p.deadline_time_zone, p_at);
    END IF;
  ELSIF p.deadline_kind IS DISTINCT FROM 'no_deadline_found' OR p.deadline_cutoff_at IS NOT NULL THEN
    RAISE EXCEPTION 'This email has no deadline decision. Nothing was sent. Prepare it again.';
  END IF;

  -- Approved by an approver who is still active, and nothing ended the package.
  v_state := dispute_package_state(p.id, p_at);
  SELECT * INTO v_approval FROM "DisputePackageApproval" WHERE package_id = p.id;
  IF (v_state->>'state') IS DISTINCT FROM 'approved' THEN
    RAISE EXCEPTION 'This email is not approved for sending (%).', replace(COALESCE(v_state->>'state', 'unknown'), '_', ' ');
  END IF;
  IF v_approval.id IS NULL OR dispute_approver_active(p.customer_id, v_approval.portal_user_id, p_at) IS NOT TRUE
     OR EXISTS (SELECT 1 FROM "DisputeApproverRemoval" r WHERE r.approver_id = v_approval.approver_id) THEN
    RAISE EXCEPTION 'The person who approved this email is no longer an active approver.';
  END IF;
  IF v_late AND v_approval.late_acknowledged IS NOT TRUE THEN
    RAISE EXCEPTION 'The customer has not approved this email as a late request. Nothing was sent.';
  END IF;
  -- A withdrawal after an earlier send of this dispute stops every later email to the carrier.
  IF dispute_withdrawn(p.communication_id) IS NOT FALSE THEN
    RAISE EXCEPTION 'The customer withdrew this dispute. Nothing more is sent to the carrier.';
  END IF;

  -- No template downgrade: the package's template is this build's and the newest any draft of the customer used.
  SELECT max(dispute_template_number(v.template_version)) INTO v_newest FROM "DisputeDraftVersion" v WHERE v.customer_id = p.customer_id;
  IF p_template IS DISTINCT FROM p.template_version OR dispute_template_number(p.template_version) IS NULL
     OR dispute_template_number(p.template_version) < COALESCE(v_newest, 0) THEN
    RAISE EXCEPTION 'This email was written with another template version than this build. Reload after the deploy.';
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. Readers. Each says late in so many words, because a late request has no cutoff and would read as "no deadline".
-- ---------------------------------------------------------------------------
-- As in 20270101120000_dispute_correspondence, with late.
CREATE OR REPLACE FUNCTION claim_dispute_approval_notice(p_customer uuid, p_package uuid, p_portal_user uuid, p_actor text) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz;
  v_cutoff timestamptz;
  v_late boolean;
  v_email text;
  v_status text;
  v_event uuid;
  v_claim uuid;
BEGIN
  IF p_actor IS NULL OR char_length(btrim(p_actor)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'A notice needs an actor.';
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  v_now := clock_timestamp();
  SELECT deadline_cutoff_at, deadline_kind = 'late_request' INTO v_cutoff, v_late FROM "DisputePackage" WHERE id = p_package AND customer_id = p_customer;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'closed');
  END IF;
  v_status := dispute_approval_notice_state(p_package, p_portal_user, v_now)->>'status';
  IF (v_status IN ('not_sent', 'failed', 'interrupted')) IS NOT TRUE THEN
    RETURN jsonb_build_object('status', v_status);
  END IF;
  SELECT email INTO v_email FROM "PortalUser" WHERE id = p_portal_user AND customer_id = p_customer;
  IF v_email IS NULL OR dispute_approver_active(p_customer, p_portal_user, v_now) IS NOT TRUE THEN
    RETURN jsonb_build_object('status', 'inactive');
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_actor), 'dispute_notice_claimed', jsonb_build_object(
    'package_id', p_package, 'kind', 'approval_requested', 'portal_user_id', p_portal_user, 'was', v_status))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeApprovalNoticeClaim" (customer_id, package_id, portal_user_id, actor, audit_event_id)
  VALUES (p_customer, p_package, p_portal_user, btrim(p_actor), v_event) RETURNING id INTO v_claim;
  RETURN jsonb_build_object('status', 'claimed', 'claim_id', v_claim, 'email', v_email, 'cutoff_at', v_cutoff, 'late', v_late);
END;
$$;

-- As in 20270105120000_dispute_update_changes, with late and the source. The staff-only late columns are never here.
CREATE OR REPLACE FUNCTION dispute_portal_package_json(p_package uuid, p_at timestamptz, p_full boolean) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'id', p.id,
    'reference', p.reference,
    'invoice_number', i.invoice_number,
    'carrier', i.billing_party,
    'prepared_at', p.prepared_at,
    'state', dispute_package_state(p.id, p_at),
    'requested_amount', p.requested_amount,
    'requested_currency', p.requested_currency,
    'amount_state', p.amount_state,
    'late', p.deadline_kind = 'late_request'
  ) || CASE WHEN p_full THEN jsonb_build_object(
    'subject', p.subject,
    'body', p.body,
    'recipient_email', p.recipient_email,
    'legal_name', p.legal_name_text,
    'deadline', jsonb_build_object('kind', p.deadline_kind, 'last_day', p.deadline_last_day,
                                   'time_zone', p.deadline_time_zone, 'cutoff_at', p.deadline_cutoff_at,
                                   'source', p.deadline_source),
    'material_sha256', p.material_sha256,
    'attachments', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', a.id, 'role', a.role, 'filename', a.filename, 'bytes', a.bytes) ORDER BY a.position)
      FROM "DisputePackageAttachment" a WHERE a.package_id = p.id
    ), '[]'::jsonb),
    'approval', (SELECT jsonb_build_object('email', x.email, 'at', x.at) FROM "DisputePackageApproval" x WHERE x.package_id = p.id),
    'change_request', (SELECT jsonb_build_object('email', x.email, 'at', x.at, 'note', x.note) FROM "DisputePackageChangeRequest" x WHERE x.package_id = p.id),
    'decline', (SELECT jsonb_build_object('email', x.email, 'at', x.at, 'reason', x.reason) FROM "DisputePackageDecline" x WHERE x.package_id = p.id),
    'withdrawal', (SELECT jsonb_build_object('email', x.email, 'by_staff', x.staff_sub IS NOT NULL, 'at', x.at,
                                             'after_send_started', dispute_withdrawal_after_send(x.id))
                   FROM "DisputePackageWithdrawal" x WHERE x.package_id = p.id),
    'send_state', (SELECT dispute_send_word(array_agg(dispute_attempt_effective_state(a.state, a.started_at, p_at)))
                   FROM "DisputeSendAttempt" a WHERE a.package_id = p.id),
    'other_send_state', (SELECT dispute_send_word(array_agg(dispute_attempt_effective_state(a.state, a.started_at, p_at)))
                         FROM "DisputeSendAttempt" a WHERE a.communication_id = p.communication_id AND a.package_id <> p.id),
    -- The latest version of each update and nothing older. A withdrawn one keeps no words.
    'updates', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', c.id, 'at', v.shown_at, 'state', CASE WHEN v.kind IN ('corrected', 'withdrawn') THEN v.kind ELSE 'current' END,
        'changed_at', CASE WHEN v.kind IN ('corrected', 'withdrawn') THEN v.at END,
        'update', v.customer_update, 'action', v.customer_action, 'due_on', v.customer_due_on
      ) ORDER BY v.shown_at DESC, c.id)
      FROM "DisputeCorrespondence" c CROSS JOIN LATERAL dispute_update_versions(c.id) v
      WHERE c.package_id = p.id AND v.latest
    ), '[]'::jsonb)
  ) ELSE '{}'::jsonb END
  FROM "DisputePackage" p
  JOIN "Invoice" i ON i.id = p.invoice_id AND i.customer_id = p.customer_id
  WHERE p.id = p_package
$$;

-- As in 20270101120000_dispute_correspondence, with the staff-only late columns.
CREATE OR REPLACE FUNCTION staff_dispute_packages(p_customer uuid, p_invoice uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'selection', (
      SELECT jsonb_build_object('id', s.id, 'draft_version_id', s.draft_version_id, 'kind', s.kind, 'contact_id', s.contact_id,
                                'email', s.email, 'reason', s.reason, 'by', s.selected_by_name, 'at', s.selected_at)
      FROM "DisputeRecipientSelection" s
      WHERE s.customer_id = p_customer AND s.invoice_id = p_invoice
        AND NOT EXISTS (SELECT 1 FROM "DisputeRecipientSelection" n WHERE n.supersedes_id = s.id)
    ),
    -- A late request for an invoice with no date needs staff to say how they checked that the window has passed.
    'invoice_undated', (SELECT i.invoice_date IS NULL FROM "Invoice" i WHERE i.id = p_invoice AND i.customer_id = p_customer),
    -- The last day the newest earlier package recorded: "No deadline found" then needs staff to say why it was wrong.
    'earlier_last_day', (SELECT q.deadline_last_day FROM "DisputePackage" q
                         WHERE q.customer_id = p_customer AND q.invoice_id = p_invoice AND q.deadline_last_day IS NOT NULL
                         ORDER BY q.prepared_at DESC, q.id DESC LIMIT 1),
    'blocked_addresses', to_jsonb(dispute_blocked_addresses(p_customer, (
      SELECT v.contact FROM "DisputeDraftVersion" v
      WHERE v.customer_id = p_customer AND v.invoice_id = p_invoice ORDER BY v.version_number DESC LIMIT 1
    ))),
    'follow_up', (
      SELECT jsonb_build_object('id', n.id, 'follow_up_on', n.follow_up_on, 'action', n.action, 'by', n.staff_name, 'at', n.at,
                                'done', (SELECT jsonb_build_object('by', d.staff_name, 'at', d.at) FROM "DisputeNextActionDone" d WHERE d.next_action_id = n.id))
      FROM "DisputeNextAction" n
      WHERE n.customer_id = p_customer AND n.invoice_id = p_invoice
        AND NOT EXISTS (SELECT 1 FROM "DisputeNextAction" s WHERE s.supersedes_id = n.id)
    ),
    'packages', COALESCE((
      SELECT jsonb_agg(dispute_portal_package_json(p.id, p_at, true) || jsonb_build_object(
        'draft_version_id', p.draft_version_id,
        'recipient_source', p.recipient_source,
        'staff_note', p.staff_note,
        'deadline_note', p.deadline_note,
        'late_reason', p.late_reason,
        'no_invoice_date_check', p.late_no_invoice_date_check,
        'no_deadline_reason', p.no_deadline_reason,
        'prepared_by', p.prepared_by_name,
        'kind', p.kind,
        'root_package_id', p.root_package_id,
        'resend_of_attempt_id', p.resend_of_attempt_id,
        'template_version', p.template_version,
        'withdrawal_ref', (SELECT w.instruction_ref FROM "DisputePackageWithdrawal" w WHERE w.package_id = p.id),
        'attempts', dispute_staff_attempts(p.id, p_at),
        'recipient_bounced', dispute_address_bounced(p_customer, p.recipient_email),
        'correspondence', dispute_staff_correspondence(p.id, p_at),
        'notices', COALESCE((
          SELECT jsonb_agg(jsonb_build_object('id', n.id, 'portal_user_id', n.portal_user_id, 'email', n.email, 'state', n.state,
                                              'error', n.error, 'at', n.at,
                                              'resend', x.state->>'status' = 'failed' AND x.state->>'notice_id' = n.id::text
                                                AND dispute_approver_active(p_customer, n.portal_user_id, p_at) IS TRUE) ORDER BY n.at, n.id)
          FROM "DisputeCustomerNotice" n
          CROSS JOIN LATERAL (SELECT dispute_approval_notice_state(p.id, n.portal_user_id, p_at) AS state) x
          WHERE n.package_id = p.id AND n.kind = 'approval_requested'
        ), '[]'::jsonb),
        'unnotified', COALESCE((
          SELECT jsonb_agg(a ORDER BY a->>'email', a->>'portal_user_id')
          FROM jsonb_array_elements(staff_dispute_notice_recipients(p_customer, p.id, p_at)->'approvers') a
          WHERE dispute_approval_notice_state(p.id, (a->>'portal_user_id')::uuid, p_at)->>'status' = 'not_sent'
        ), '[]'::jsonb),
        -- Tries that have no result: under way, or stopped. Only a person's latest one may be tried again.
        'unfinished_notices', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'id', k.id, 'portal_user_id', k.portal_user_id, 'email', u.email, 'at', k.at,
            'status', CASE WHEN p_at < k.at + interval '5 minutes' THEN 'sending' ELSE 'interrupted' END,
            'can_send', x.state->>'status' = 'interrupted' AND x.state->>'claim_id' = k.id::text
              AND dispute_approver_active(p_customer, k.portal_user_id, p_at) IS TRUE) ORDER BY k.at, k.id)
          FROM "DisputeApprovalNoticeClaim" k
          JOIN "PortalUser" u ON u.id = k.portal_user_id
          CROSS JOIN LATERAL (SELECT dispute_approval_notice_state(p.id, k.portal_user_id, p_at) AS state) x
          WHERE k.package_id = p.id AND NOT EXISTS (SELECT 1 FROM "DisputeCustomerNotice" n WHERE n.approval_claim_id = k.id)
        ), '[]'::jsonb)
      ) ORDER BY p.prepared_at DESC, p.id DESC)
      FROM "DisputePackage" p WHERE p.customer_id = p_customer AND p.invoice_id = p_invoice
    ), '[]'::jsonb)
  )
$$;

-- As in 20270105120000_dispute_update_changes, with late and the last day.
CREATE OR REPLACE FUNCTION staff_dispute_lists(p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_today date;
BEGIN
  IF p_at IS NULL THEN
    RAISE EXCEPTION 'The dispute lists need a moment.';
  END IF;
  v_today := (p_at AT TIME ZONE 'America/New_York')::date;
  RETURN jsonb_build_object(
    'follow_ups', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'type', x.type, 'id', x.id, 'customer_id', x.customer_id, 'customer', cu.display_name, 'invoice_id', x.invoice_id,
        'invoice_number', i.invoice_number, 'carrier', i.billing_party, 'due_on', x.due_on, 'text', x.text,
        'address_blocked', x.type = 'bounce' AND dispute_address_bounced(x.customer_id, x.text),
        'cutoff_at', p.deadline_cutoff_at, 'deadline_state', dispute_deadline_state(p.deadline_cutoff_at, p_at),
        'late', COALESCE(p.deadline_kind = 'late_request', false), 'last_day', p.deadline_last_day
      ) ORDER BY x.due_on, x.id)
      FROM (
        SELECT 'next_action' AS type, n.id, n.customer_id, n.invoice_id, n.communication_id, NULL::uuid AS package_id, n.follow_up_on AS due_on, n.action AS text
        FROM "DisputeNextAction" n
        WHERE n.follow_up_on <= v_today
          AND NOT EXISTS (SELECT 1 FROM "DisputeNextAction" s WHERE s.supersedes_id = n.id)
          AND NOT EXISTS (SELECT 1 FROM "DisputeNextActionDone" d WHERE d.next_action_id = n.id)
        UNION ALL
        SELECT 'bounce', b.id, b.customer_id, b.invoice_id, b.communication_id, b.package_id, b.received_on, b.bounced_email
        FROM "DisputeCorrespondence" b
        WHERE b.kind = 'bounce'
          AND NOT EXISTS (SELECT 1 FROM "DisputeBounceResolution" r WHERE r.correspondence_id = b.id AND r.kind = 'dispute_handled')
      ) x
      JOIN "Customer" cu ON cu.id = x.customer_id
      JOIN "Invoice" i ON i.id = x.invoice_id AND i.customer_id = x.customer_id
      -- A bounce's own package; for a follow-up the dispute's sent package, else its newest.
      LEFT JOIN LATERAL (
        SELECT q.deadline_cutoff_at, q.deadline_kind, q.deadline_last_day FROM "DisputePackage" q
        WHERE q.communication_id = x.communication_id AND (x.package_id IS NULL OR q.id = x.package_id)
        ORDER BY dispute_send_started(q.id) DESC, q.prepared_at DESC, q.id DESC LIMIT 1
      ) p ON true
    ), '[]'::jsonb),
    'uncertain', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', a.id, 'customer_id', a.customer_id, 'customer', cu.display_name, 'invoice_id', a.invoice_id,
        'invoice_number', i.invoice_number, 'carrier', i.billing_party, 'reference', p.reference,
        'recipient_email', a.recipient_email, 'started_at', a.started_at, 'confirmed', x.confirmed,
        'cutoff_at', p.deadline_cutoff_at, 'deadline_state', x.deadline,
        'late', p.deadline_kind = 'late_request', 'last_day', p.deadline_last_day
      ) ORDER BY x.confirmed, x.deadline <> 'close', p.deadline_cutoff_at NULLS LAST, a.started_at, a.id)
      FROM "DisputeSendAttempt" a
      JOIN "DisputePackage" p ON p.id = a.package_id
      JOIN "Customer" cu ON cu.id = a.customer_id
      JOIN "Invoice" i ON i.id = a.invoice_id AND i.customer_id = a.customer_id
      CROSS JOIN LATERAL (SELECT dispute_submission_written(a.customer_id, a.submission_id) AS confirmed,
                                 dispute_deadline_state(p.deadline_cutoff_at, p_at) AS deadline) x
      WHERE dispute_attempt_effective_state(a.state, a.started_at, p_at) = 'outcome_unknown'
    ), '[]'::jsonb),
    'notices', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'notice_id', x.notice_id, 'claim_id', x.claim_id, 'recipient_id', x.recipient_id, 'status', x.status, 'kind', x.kind,
        'correspondence_id', x.correspondence_id, 'package_id', x.package_id, 'portal_user_id', x.portal_user_id,
        'email', x.email, 'error', x.error, 'at', x.at, 'can_send', x.can_send, 'reached', x.reached, 'addable', x.addable, 'version', x.version,
        'customer_id', x.customer_id, 'customer', cu.display_name, 'invoice_id', p.invoice_id,
        'invoice_number', i.invoice_number, 'carrier', i.billing_party,
        'late', p.deadline_kind = 'late_request', 'last_day', p.deadline_last_day
      ) ORDER BY x.at, x.notice_id, x.claim_id, x.recipient_id)
      FROM (
        -- One row per approver and package: the failed notice, or the try that has no result.
        SELECT n.id AS notice_id, k.id AS claim_id, NULL::text AS recipient_id, z.state->>'status' AS status, 'approval_requested' AS kind,
               NULL::uuid AS correspondence_id, q.package_id, q.portal_user_id, u.email, n.error, COALESCE(k.at, n.at) AS at, q.customer_id,
               z.state->>'status' <> 'sending' AND dispute_approver_active(q.customer_id, q.portal_user_id, p_at) AS can_send, '[]'::jsonb AS addable, 0 AS version, false AS reached
        FROM (
          SELECT f.customer_id, f.package_id, f.portal_user_id FROM "DisputeCustomerNotice" f WHERE f.kind = 'approval_requested' AND f.state = 'failed'
          UNION SELECT c.customer_id, c.package_id, c.portal_user_id FROM "DisputeApprovalNoticeClaim" c
        ) q
        JOIN "PortalUser" u ON u.id = q.portal_user_id
        CROSS JOIN LATERAL (SELECT dispute_approval_notice_state(q.package_id, q.portal_user_id, p_at) AS state) z
        LEFT JOIN "DisputeApprovalNoticeClaim" k ON k.id = (z.state->>'claim_id')::uuid
        LEFT JOIN "DisputeCustomerNotice" n ON k.id IS NULL AND n.id = (z.state->>'notice_id')::uuid
        WHERE z.state->>'status' IN ('failed', 'sending', 'interrupted')
        UNION ALL
        SELECT NULL, NULL, r->>'id', r->>'status', dispute_notice_kind((r->>'id')::uuid), c.id, c.package_id,
               NULL, r->>'email', r->>'error', (r->>'at')::timestamptz, c.customer_id, (r->>'can_send')::boolean, dispute_update_addable(c.id, p_at), (r->>'version')::integer, (r->>'reached')::boolean
        FROM "DisputeCorrespondence" c, jsonb_array_elements(dispute_update_recipients(c.id, p_at)) r
        WHERE (r->>'outstanding')::boolean
      ) x
      JOIN "DisputePackage" p ON p.id = x.package_id
      JOIN "Customer" cu ON cu.id = x.customer_id
      JOIN "Invoice" i ON i.id = p.invoice_id AND i.customer_id = p.customer_id
    ), '[]'::jsonb),
    'authorizations', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'customer_id', x.id, 'customer', x.display_name, 'state', x.auth->>'state', 'valid_until', x.auth->>'valid_until',
        'open_disputes', x.open_disputes
      ) ORDER BY (x.auth->>'state') IN ('current', 'not_yet_valid'), x.auth->>'valid_until', x.display_name, x.id)
      FROM (
        SELECT cu.id, cu.display_name, customer_authorization_state(cu.id, p_at) AS auth, (
          SELECT count(DISTINCT o.invoice_id) FROM (
            SELECT s.invoice_id FROM "FindingStatus" s
            WHERE s.customer_id = cu.id
              AND (s.status = 'disputed' OR (s.status IN ('accepted', 'realized') AND finding_realized_net(cu.id, s.id) < s.agreed_amount))
            UNION ALL
            SELECT a.invoice_id FROM "DisputeSendAttempt" a
            WHERE a.customer_id = cu.id AND a.state IN ('sending', 'outcome_unknown')
              AND dispute_submission_written(a.customer_id, a.submission_id) IS NOT TRUE
          ) o
        ) AS open_disputes
        FROM "Customer" cu WHERE cu.kind = 'customer' AND customer_authorization_id(cu.id) IS NOT NULL
      ) x
      WHERE ((x.auth->>'state') IN ('current', 'not_yet_valid') AND (x.auth->>'valid_until')::date <= v_today + 30)
         OR ((x.auth->>'state') NOT IN ('current', 'not_yet_valid') AND x.open_disputes > 0)
    ), '[]'::jsonb)
  );
END;
$$;

-- As in 20270102180000_sent_disputes, with late.
CREATE OR REPLACE FUNCTION staff_sent_disputes(p_customer uuid, p_search text, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_blank text := E' \t\r\n\u00a0';
  v_search text;
BEGIN
  IF p_at IS NULL THEN
    RAISE EXCEPTION 'The sent disputes need a moment.';
  END IF;
  v_search := lower(btrim(regexp_replace(btrim(COALESCE(p_search, ''), v_blank), '^tidemark\s+ref\s*:', '', 'i'), v_blank));
  RETURN (
    WITH started AS (
      SELECT DISTINCT ON (a.communication_id)
             a.communication_id, a.customer_id, a.invoice_id, a.recipient_email, a.started_at, p.reference, p.deadline_kind = 'late_request' AS late
      FROM "DisputeSendAttempt" a
      JOIN "DisputePackage" p ON p.id = a.package_id
      WHERE a.state <> 'failed' AND (p_customer IS NULL OR a.customer_id = p_customer)
      ORDER BY a.communication_id, a.started_at, a.id
    ), matched AS (
      SELECT s.*, cu.display_name AS customer, i.invoice_number, i.billing_party AS carrier
      FROM started s
      JOIN "Customer" cu ON cu.id = s.customer_id AND cu.kind = 'customer'
      JOIN "Invoice" i ON i.id = s.invoice_id AND i.customer_id = s.customer_id
      WHERE v_search = '' OR EXISTS (
        SELECT 1 FROM unnest(ARRAY[s.reference, i.invoice_number, cu.display_name, i.billing_party, s.recipient_email]) t(value)
        WHERE position(v_search IN lower(t.value)) > 0
      )
    ), shown AS (
      SELECT * FROM matched ORDER BY started_at DESC, communication_id LIMIT 50
    )
    SELECT jsonb_build_object(
      'total', (SELECT count(*) FROM matched),
      'rows', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'id', s.communication_id, 'customer_id', s.customer_id, 'customer', s.customer, 'invoice_id', s.invoice_id,
          'invoice_number', s.invoice_number, 'carrier', s.carrier, 'reference', s.reference, 'late', s.late,
          'recipient_email', s.recipient_email, 'sent_on', (s.started_at AT TIME ZONE 'America/New_York')::date,
          'status', CASE
            WHEN dispute_withdrawn(s.communication_id) THEN 'withdrawn'
            WHEN EXISTS (
              SELECT 1 FROM "DisputeCorrespondence" b
              WHERE b.customer_id = s.customer_id AND b.communication_id = s.communication_id AND b.kind = 'bounce'
                AND NOT EXISTS (SELECT 1 FROM "DisputeBounceResolution" r WHERE r.correspondence_id = b.id AND r.kind = 'dispute_handled')
            ) THEN 'bounced'
            WHEN x.written THEN 'sent'
            ELSE x.word END,
          'latest', (
            SELECT jsonb_build_object('kind', c.kind, 'received_on', c.received_on)
            FROM "DisputeCorrespondence" c
            WHERE c.customer_id = s.customer_id AND c.communication_id = s.communication_id
            ORDER BY c.received_on DESC, c.recorded_at DESC, c.id DESC LIMIT 1
          )
        ) ORDER BY s.started_at DESC, s.communication_id)
        FROM shown s
        CROSS JOIN LATERAL (
          SELECT dispute_send_word(array_agg(dispute_attempt_effective_state(a.state, a.started_at, p_at))) AS word,
                 bool_or(dispute_submission_written(a.customer_id, a.submission_id)) AS written
          FROM "DisputeSendAttempt" a
          WHERE a.customer_id = s.customer_id AND a.communication_id = s.communication_id AND a.state <> 'failed'
        ) x
      ), '[]'::jsonb)
    )
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. A changed deadline ends the package, and a resend never follows a passed deadline.
-- ---------------------------------------------------------------------------
-- As in 20261229120000_dispute_sending. An open package whose printed time frame or invoice date is no longer the
-- one it was prepared with reads as lapsed, reason deadline_changed, from the moment the fact changes: the customer can
-- no longer approve it, the gate refuses it, and staff can prepare the next one. The lapse row itself is written when
-- the draft is stored again (dispute_lapse_on_draft_event).
CREATE OR REPLACE FUNCTION dispute_package_state(p_package uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  p "DisputePackage"%ROWTYPE;
  v_approval "DisputePackageApproval"%ROWTYPE;
  v_lapse "DisputePackageLapse"%ROWTYPE;
  v_attempt "DisputeSendAttempt"%ROWTYPE;
  v_attempt_state text;
  v_valid_until date;
  v_expires timestamptz;
  v_auth text;
  v_status jsonb;
  v_waiting boolean := false;
  v_state text;
  v_hold boolean;
  v_changed text;
BEGIN
  IF p_at IS NULL THEN
    RAISE EXCEPTION 'The package state needs a moment.';
  END IF;
  SELECT * INTO p FROM "DisputePackage" WHERE id = p_package;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_approval FROM "DisputePackageApproval" WHERE package_id = p.id;
  SELECT * INTO v_lapse FROM "DisputePackageLapse" WHERE package_id = p.id;
  SELECT * INTO v_attempt FROM "DisputeSendAttempt" a WHERE a.package_id = p.id AND a.state <> 'failed'
  ORDER BY (a.state = 'submitted') DESC, a.started_at DESC, a.id DESC LIMIT 1;
  v_attempt_state := CASE WHEN v_attempt.id IS NOT NULL
                          THEN dispute_attempt_effective_state(v_attempt.state, v_attempt.started_at, p_at) END;
  SELECT valid_until INTO v_valid_until FROM "CustomerAuthorization" WHERE id = p.authorization_id;
  v_expires := LEAST(
    COALESCE(v_approval.at, p.prepared_at) + interval '30 days',
    ((v_valid_until + 1)::timestamp AT TIME ZONE 'America/New_York'),
    p.deadline_cutoff_at
  );
  v_auth := dispute_authorization_state(p.authorization_id, p_at)->>'state';
  v_hold := dispute_authorization_hold(p.customer_id, p.invoice_id, p_at);
  v_state := CASE
    WHEN v_attempt_state IS NOT NULL THEN v_attempt_state
    WHEN EXISTS (SELECT 1 FROM "DisputePackageWithdrawal" w WHERE w.package_id = p.id) THEN 'withdrawn'
    WHEN EXISTS (SELECT 1 FROM "DisputePackageDecline" d WHERE d.package_id = p.id) THEN 'declined'
    WHEN EXISTS (SELECT 1 FROM "DisputePackageChangeRequest" r WHERE r.package_id = p.id) THEN 'changes_requested'
    WHEN v_lapse.id IS NOT NULL THEN 'lapsed'
    WHEN p_at >= v_expires THEN 'expired'
    WHEN v_auth IS DISTINCT FROM 'current' THEN 'on_hold'
    WHEN v_approval.id IS NOT NULL THEN 'approved'
    ELSE 'awaiting_approval'
  END;
  IF v_state IN ('approved', 'awaiting_approval', 'on_hold') THEN
    v_changed := dispute_deadline_change(p.id);
    IF v_changed IS NOT NULL THEN
      v_state := 'lapsed';
    END IF;
  END IF;
  IF v_state IN ('approved', 'awaiting_approval', 'on_hold') THEN
    v_status := dispute_draft_status(p.customer_id, p.invoice_id, p.template_version);
    v_waiting := (v_status->>'state') IS DISTINCT FROM 'available'
      OR (v_status->>'version_id')::uuid IS DISTINCT FROM p.draft_version_id
         AND dispute_package_material_matches(p.id, (v_status->>'version_id')::uuid) IS NOT TRUE;
  END IF;
  RETURN jsonb_build_object(
    'state', v_state,
    'waiting_for_checks', v_waiting,
    'expires_at', v_expires,
    'authorization_state', v_auth,
    'lapse_reason', CASE WHEN v_changed IS NOT NULL THEN 'deadline_changed' ELSE v_lapse.reason END,
    'lapse_detail', COALESCE(v_changed, v_lapse.detail),
    'lapsed_at', v_lapse.at,
    'approved_at', v_approval.at,
    'kind', p.kind,
    'hold', v_hold,
    'attempt_id', v_attempt.id,
    'attempt_started_at', v_attempt.started_at,
    'submission_written', CASE WHEN v_attempt.id IS NOT NULL THEN dispute_submission_written(p.customer_id, v_attempt.submission_id) ELSE false END
  );
END;
$$;

-- As in 20261231120000_dispute_signature. Storing the draft again, after a corrected time frame or invoice date, writes
-- the lapse for every open package of the invoice that was prepared with the old fact, before the material is compared:
-- the same words would otherwise keep the old approval.
CREATE OR REPLACE FUNCTION dispute_lapse_on_draft_event() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_template text;
  q record;
BEGIN
  IF NEW.communication_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF NEW.outcome = 'withdrawn' THEN
    PERFORM lapse_dispute_packages(ARRAY(
      SELECT p.id FROM "DisputePackage" p WHERE p.communication_id = NEW.communication_id
    ), 'draft_withdrawn', NEW.reason_code);
  ELSIF NEW.outcome = 'created' THEN
    SELECT template_version INTO v_template FROM "DisputeDraftVersion" WHERE id = NEW.version_id;
    PERFORM lapse_dispute_packages(ARRAY(
      SELECT p.id FROM "DisputePackage" p
      WHERE p.customer_id = NEW.customer_id
        AND dispute_template_number(p.template_version) < dispute_template_number(v_template)
    ), 'template_changed', v_template);
    FOR q IN
      SELECT p.id, dispute_deadline_change(p.id) AS changed FROM "DisputePackage" p
      WHERE p.communication_id = NEW.communication_id AND dispute_package_open(p.id)
      ORDER BY p.id
    LOOP
      IF q.changed IS NOT NULL THEN
        PERFORM lapse_dispute_packages(ARRAY[q.id], 'deadline_changed', q.changed);
      END IF;
    END LOOP;
    PERFORM lapse_dispute_packages(ARRAY(
      SELECT p.id FROM "DisputePackage" p
      WHERE p.communication_id = NEW.communication_id AND p.draft_version_id <> NEW.version_id
        AND dispute_package_open(p.id)
        AND dispute_package_material_matches(p.id, NEW.version_id) IS NOT TRUE
    ), 'material_changed', NULL);
  END IF;
  RETURN NULL;
END;
$$;

-- As in 20270101120000_dispute_correspondence. After an uncertain normal send, a resend is not offered, acknowledged, prepared
-- or sent once the deadline has passed: it would reach the carrier late, as a normal dispute. Confirming the first send
-- does not read this.
CREATE OR REPLACE FUNCTION dispute_resend_refusal(p_attempt uuid, p_at timestamptz) RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  a "DisputeSendAttempt"%ROWTYPE;
  v_cutoff timestamptz;
BEGIN
  SELECT * INTO a FROM "DisputeSendAttempt" WHERE id = p_attempt;
  IF NOT FOUND THEN
    RETURN 'That send was not found.';
  END IF;
  IF a.resend_of_attempt_id IS NOT NULL THEN
    RETURN 'A resend cannot be resent.';
  END IF;
  IF dispute_attempt_effective_state(a.state, a.started_at, p_at) IS DISTINCT FROM 'outcome_unknown' THEN
    RETURN 'Only a send whose outcome is uncertain can be resent.';
  END IF;
  IF dispute_submission_written(a.customer_id, a.submission_id) THEN
    RETURN 'This dispute was already confirmed as sent.';
  END IF;
  IF dispute_withdrawn(a.communication_id) IS NOT FALSE THEN
    RETURN 'The customer withdrew this dispute. Nothing more is sent to the carrier.';
  END IF;
  SELECT p.deadline_cutoff_at INTO v_cutoff FROM "DisputePackage" p WHERE p.id = a.package_id;
  IF v_cutoff IS NOT NULL AND (p_at < v_cutoff) IS NOT TRUE THEN
    RETURN 'The cutoff for resending this email has passed. You can still confirm the first send.';
  END IF;
  IF p_at < a.started_at + interval '24 hours' THEN
    RETURN 'A resend is possible 24 hours after the first send started. Keep searching audits@ meanwhile.';
  END IF;
  IF EXISTS (SELECT 1 FROM "DisputeSendAttempt" r WHERE r.resend_of_attempt_id = a.id) THEN
    RETURN 'This send was already resent once.';
  END IF;
  RETURN NULL;
END;
$$;
