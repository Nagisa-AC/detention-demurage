-- H2c-1. Staff review actions. Approval stays paused.
-- Rollout, by hand:
-- 1. Stop the worker. Close the staff app.
-- 2. Apply this migration.
-- 3. Start the worker. It has no code change; store_extraction changed.
-- 4. Merge, so the web app deploys. Wait for the deploy.
-- 5. Reopen the staff app. Staff sign in again to get a reviewer id.
-- The 11-argument record_element_state is dropped, and apply_line_edits now
-- refuses a call without a reviewer and a verification. Old review commands
-- stop working in the window; the staff app is closed for it.

-- ---------------------------------------------------------------------------
-- Columns and history
-- ---------------------------------------------------------------------------

ALTER TABLE "Invoice" ADD COLUMN header_origin jsonb;
ALTER TABLE "Invoice" ADD COLUMN fragments_origin jsonb;
ALTER TABLE "Invoice" ADD COLUMN fragment_decisions jsonb NOT NULL DEFAULT '[]'::jsonb;

-- No header writer exists before this migration, so the current columns are the extracted values.
UPDATE "Invoice" SET
  header_origin = jsonb_build_object(
    'invoice_number', jsonb_build_object('value', invoice_number, 'page', COALESCE(header_verification->'invoice_number'->'page', 'null'::jsonb)),
    'billing_party', jsonb_build_object('value', billing_party, 'page', COALESCE(header_verification->'billing_party'->'page', 'null'::jsonb)),
    'billed_party', jsonb_build_object('value', billed_party, 'page', COALESCE(header_verification->'billed_party'->'page', 'null'::jsonb)),
    'currency', jsonb_build_object('value', currency, 'page', COALESCE(header_verification->'currency'->'page', 'null'::jsonb))
  ),
  -- Nothing has changed unresolved since extraction.
  fragments_origin = COALESCE(unresolved, '[]'::jsonb);

ALTER TABLE "Invoice" ALTER COLUMN header_origin SET NOT NULL;
ALTER TABLE "Invoice" ALTER COLUMN fragments_origin SET NOT NULL;

ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_fragment_decisions_array"
  CHECK (jsonb_typeof(fragment_decisions) = 'array');

CREATE FUNCTION invoice_history_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_old integer;
BEGIN
  IF NEW.header_origin IS DISTINCT FROM OLD.header_origin THEN
    RAISE EXCEPTION 'The extracted header cannot be changed.';
  END IF;
  IF NEW.fragments_origin IS DISTINCT FROM OLD.fragments_origin THEN
    RAISE EXCEPTION 'The original line pieces cannot be changed.';
  END IF;
  IF NEW.fragment_decisions IS DISTINCT FROM OLD.fragment_decisions THEN
    v_old := jsonb_array_length(OLD.fragment_decisions);
    IF jsonb_typeof(NEW.fragment_decisions) IS DISTINCT FROM 'array'
       OR jsonb_array_length(NEW.fragment_decisions) < v_old
       OR EXISTS (
         SELECT 1
         FROM generate_series(0, v_old - 1) AS i
         WHERE NEW.fragment_decisions->i IS DISTINCT FROM OLD.fragment_decisions->i
       ) THEN
      RAISE EXCEPTION 'A line piece decision cannot be changed.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER invoice_history_guard
  BEFORE UPDATE ON "Invoice"
  FOR EACH ROW EXECUTE FUNCTION invoice_history_guard();

-- store_extraction passes both originals. Any other insert keeps the values it was given.
CREATE FUNCTION invoice_origin_on_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.header_origin IS NULL THEN
    NEW.header_origin := jsonb_build_object(
      'invoice_number', jsonb_build_object('value', NEW.invoice_number, 'page', COALESCE(NEW.header_verification->'invoice_number'->'page', 'null'::jsonb)),
      'billing_party', jsonb_build_object('value', NEW.billing_party, 'page', COALESCE(NEW.header_verification->'billing_party'->'page', 'null'::jsonb)),
      'billed_party', jsonb_build_object('value', NEW.billed_party, 'page', COALESCE(NEW.header_verification->'billed_party'->'page', 'null'::jsonb)),
      'currency', jsonb_build_object('value', NEW.currency, 'page', COALESCE(NEW.header_verification->'currency'->'page', 'null'::jsonb))
    );
  END IF;
  IF NEW.fragments_origin IS NULL THEN
    NEW.fragments_origin := COALESCE(NEW.unresolved, '[]'::jsonb);
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER invoice_origin_on_insert
  BEFORE INSERT ON "Invoice"
  FOR EACH ROW EXECUTE FUNCTION invoice_origin_on_insert();

ALTER TABLE "ElementConflictPick" ADD COLUMN reason text;
ALTER TABLE "ElementConflictPick" ADD COLUMN picked_by text;
ALTER TABLE "ElementConflictPick" ADD COLUMN picked_by_name text;
ALTER TABLE "ElementConflictPick" ADD CONSTRAINT "ElementConflictPick_reviewed"
  CHECK (
    reason IS NOT NULL AND btrim(reason) <> ''
    AND picked_by IS NOT NULL AND btrim(picked_by) <> ''
    AND picked_by_name IS NOT NULL AND btrim(picked_by_name) <> ''
  ) NOT VALID;

-- A reissue link names the reviewer's sub. Rows written before H2c-1 have none.
ALTER TABLE "InvoiceReissue" ADD COLUMN created_by_sub text;
ALTER TABLE "InvoiceReissue" ADD CONSTRAINT "InvoiceReissue_created_by_sub_check"
  CHECK (created_by_sub IS NOT NULL AND char_length(btrim(created_by_sub)) BETWEEN 1 AND 200) NOT VALID;

COMMENT ON TABLE "ChargeLineOrigin" IS
  'The values of a charge line when the line was created. For a line read from the invoice, the values as read. '
  'For a line created by "Add a missed line" or by a join, the values at creation, which may be staff-entered. '
  'Staff-entered fields are identified by source = staff in ChargeLine.field_verification and in the review_action audit record, not here.';

CREATE TABLE "HeaderFieldEvent" (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  field text NOT NULL,
  action text NOT NULL,
  old_value text,
  new_value text NOT NULL,
  old_page integer,
  new_page integer NOT NULL,
  snapshot jsonb NOT NULL,
  reviewer_sub text NOT NULL,
  reviewer_name text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  review_revision bigint NOT NULL,
  CHECK (field IN ('invoice_number', 'billing_party', 'billed_party', 'currency')),
  CHECK (action IN ('verify', 'correct')),
  CHECK (char_length(reviewer_sub) BETWEEN 1 AND 200),
  CHECK (char_length(reviewer_name) BETWEEN 1 AND 200),
  FOREIGN KEY (invoice_id, customer_id) REFERENCES "Invoice"(id, customer_id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX "HeaderFieldEvent_customer_id_idx" ON "HeaderFieldEvent"(customer_id);
CREATE INDEX "HeaderFieldEvent_invoice_id_idx" ON "HeaderFieldEvent"(invoice_id);

CREATE FUNCTION header_field_event_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'A header record cannot be changed.';
END;
$$;

CREATE TRIGGER header_field_event_immutable
  BEFORE UPDATE OR DELETE ON "HeaderFieldEvent"
  FOR EACH ROW EXECUTE FUNCTION header_field_event_immutable();

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE "HeaderFieldEvent" FROM dd_app;
GRANT SELECT ON TABLE "HeaderFieldEvent" TO dd_app;

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

-- On an extract-v1 invoice a missing grounding result is ungrounded, so staff can check it.
-- needs_reground is kept for invoices read before extract-v1.
CREATE FUNCTION fresh_status(p_policy text, p_status text) RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_policy = 'extract-v1' AND p_status = 'needs_reground' THEN 'ungrounded'
    ELSE p_status
  END;
$$;

CREATE FUNCTION fresh_fields(p_policy text, p_fields jsonb) RETURNS jsonb
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(
    (
      SELECT jsonb_object_agg(
        key,
        CASE
          WHEN jsonb_typeof(value) = 'object' AND value->>'status' = 'needs_reground' AND p_policy = 'extract-v1'
          THEN jsonb_set(value, '{status}', '"ungrounded"'::jsonb)
          ELSE value
        END
      )
      FROM jsonb_each(p_fields)
    ),
    '{}'::jsonb
  );
$$;

CREATE FUNCTION header_origin_of(p_payload jsonb) RETURNS jsonb
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT jsonb_object_agg(
    f,
    jsonb_build_object(
      'value', p_payload->>f,
      'page', CASE
        WHEN jsonb_typeof(p_payload->'header_fields'->f->'page') = 'number' THEN p_payload->'header_fields'->f->'page'
        ELSE 'null'::jsonb
      END
    )
  )
  FROM unnest(ARRAY['invoice_number', 'billing_party', 'billed_party', 'currency']) AS f;
$$;

-- A source page has to be in the current extraction's page set.
CREATE FUNCTION page_in_extraction(p_record jsonb, p_page integer) RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(
    p_page IS NOT NULL
    AND jsonb_typeof(p_record->'page_set'->'pages') = 'array'
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_record->'page_set'->'pages') AS item
      WHERE jsonb_integer(item) = p_page
    ),
    false
  );
$$;

CREATE FUNCTION review_date_ok(p_value text) RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  IF p_value IS NULL OR p_value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
    RETURN false;
  END IF;
  RETURN to_char(p_value::date, 'YYYY-MM-DD') = p_value;
EXCEPTION WHEN others THEN
  RETURN false;
END;
$$;

-- A line field value, checked and in its stored text form. Null means it does not parse.
-- Normalizing is limited to case, spaces, thousands separators, and a leading $.
CREATE FUNCTION line_field_clean(p_field text, p_value text) RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v text;
BEGIN
  IF p_value IS NULL THEN
    RETURN NULL;
  END IF;
  v := btrim(p_value);
  IF p_field = 'container' THEN
    v := upper(regexp_replace(v, '[\s-]', '', 'g'));
    RETURN CASE WHEN v ~ '^[A-Z]{4}[0-9]{7}$' THEN v ELSE NULL END;
  ELSIF p_field = 'charge' THEN
    v := lower(v);
    RETURN CASE WHEN v IN ('demurrage', 'detention') THEN v ELSE NULL END;
  ELSIF p_field IN ('charged_from', 'charged_to') THEN
    RETURN CASE WHEN review_date_ok(v) THEN v ELSE NULL END;
  ELSIF p_field = 'days' THEN
    RETURN CASE WHEN v ~ '^[0-9]{1,5}$' THEN (v::integer)::text ELSE NULL END;
  ELSIF p_field IN ('rate', 'amount') THEN
    v := regexp_replace(v, '^\$', '');
    v := replace(v, ',', '');
    RETURN CASE WHEN v ~ '^[0-9]{1,10}(\.[0-9]{1,2})?$' THEN money_text(v::numeric) ELSE NULL END;
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION line_field_page_column(p_field text) RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE p_field
    WHEN 'container' THEN 'container_page'
    WHEN 'charge' THEN 'charge_page'
    WHEN 'charged_from' THEN 'from_page'
    WHEN 'charged_to' THEN 'to_page'
    WHEN 'days' THEN 'days_page'
    WHEN 'rate' THEN 'rate_page'
    WHEN 'amount' THEN 'amount_page'
  END;
$$;

CREATE FUNCTION line_field_text(p_line "ChargeLine", p_field text) RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE p_field
    WHEN 'container' THEN p_line.container
    WHEN 'charge' THEN p_line.charge
    WHEN 'charged_from' THEN p_line.charged_from::text
    WHEN 'charged_to' THEN p_line.charged_to::text
    WHEN 'days' THEN p_line.days::text
    WHEN 'rate' THEN money_text(p_line.rate)
    WHEN 'amount' THEN money_text(p_line.amount)
  END;
$$;

CREATE FUNCTION line_field_page(p_line "ChargeLine", p_field text) RETURNS integer
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE p_field
    WHEN 'container' THEN p_line.container_page
    WHEN 'charge' THEN p_line.charge_page
    WHEN 'charged_from' THEN p_line.from_page
    WHEN 'charged_to' THEN p_line.to_page
    WHEN 'days' THEN p_line.days_page
    WHEN 'rate' THEN p_line.rate_page
    WHEN 'amount' THEN p_line.amount_page
  END;
$$;

-- One field's verification record. Extra keys say who checked it and where it came from.
CREATE FUNCTION field_check(
  p_status text,
  p_value text,
  p_page integer,
  p_version bigint,
  p_extraction text,
  p_extra jsonb
) RETURNS jsonb
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT jsonb_build_object(
    'status', p_status,
    'field_version', p_version,
    'page', CASE WHEN p_page IS NULL THEN 'null'::jsonb ELSE to_jsonb(p_page) END,
    'snapshot', jsonb_build_object(
      'value', COALESCE(p_value, ''),
      'page', CASE WHEN p_page IS NULL THEN 'null'::jsonb ELSE to_jsonb(p_page) END,
      'field_version', p_version,
      'extraction_id', CASE WHEN p_extraction IS NULL THEN 'null'::jsonb ELSE to_jsonb(p_extraction) END
    )
  ) || COALESCE(p_extra, '{}'::jsonb);
$$;

CREATE FUNCTION review_reviewer(p_sub text, p_name text) RETURNS void
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  IF p_sub IS NULL OR btrim(p_sub) = '' OR char_length(p_sub) > 200
     OR p_name IS NULL OR btrim(p_name) = '' OR char_length(p_name) > 200 THEN
    RAISE EXCEPTION 'A review needs a name.';
  END IF;
END;
$$;

CREATE FUNCTION review_note_ok(p_note text) RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(char_length(btrim(p_note)) BETWEEN 10 AND 2000, false);
$$;

-- ---------------------------------------------------------------------------
-- Fresh extract-v1 fields are checkable. Pre-extract-v1 invoices stay needs_reground.
-- The version triggers are off for this one conversion. It is not a review change,
-- so it writes no version and no revision. Nothing is approved while frozen.
-- ---------------------------------------------------------------------------

ALTER TABLE "ElementValue" DISABLE TRIGGER element_value_before_update;
ALTER TABLE "ChargeLine" DISABLE TRIGGER charge_line_before_update;

UPDATE "ElementValue" e
SET verification_status = 'ungrounded'
FROM "Invoice" i
WHERE i.id = e.invoice_id
  AND i.customer_id = e.customer_id
  AND i.extraction_record->>'extraction_policy' = 'extract-v1'
  AND e.verification_status = 'needs_reground';

UPDATE "ChargeLine" l
SET field_verification = fresh_fields('extract-v1', l.field_verification)
FROM "Invoice" i
WHERE i.id = l.invoice_id
  AND i.customer_id = l.customer_id
  AND i.extraction_record->>'extraction_policy' = 'extract-v1'
  AND l.field_verification::text LIKE '%needs_reground%';

ALTER TABLE "ElementValue" ENABLE TRIGGER element_value_before_update;
ALTER TABLE "ChargeLine" ENABLE TRIGGER charge_line_before_update;

UPDATE "Invoice"
SET header_verification = fresh_fields('extract-v1', header_verification)
WHERE extraction_record->>'extraction_policy' = 'extract-v1'
  AND header_verification::text LIKE '%needs_reground%';


-- ---------------------------------------------------------------------------
-- store_extraction keeps the extracted header and line pieces, and stores a
-- missing grounding result on an extract-v1 read as ungrounded.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION store_extraction(p_payload jsonb) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_invoice uuid;
  v_element uuid;
  v_line uuid;
  v_item jsonb;
  v_extraction text;
  v_state text;
  v_text text;
  v_value text;
  v_page integer;
  v_grounded boolean;
  v_policy text;
BEGIN
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'The extraction payload is missing.';
  END IF;
  v_extraction := CASE
    WHEN p_payload->'extraction_record' IS NULL OR p_payload->'extraction_record' = 'null'::jsonb THEN NULL
    ELSE NULLIF(p_payload->'extraction_record'->>'extraction_id', '')
  END;
  -- On an extract-v1 read, a missing grounding result is ungrounded, so staff can check it.
  v_policy := CASE
    WHEN jsonb_typeof(p_payload->'extraction_record') = 'object' THEN p_payload->'extraction_record'->>'extraction_policy'
    ELSE NULL
  END;
  INSERT INTO "Invoice" (
    customer_id, document_id, invoice_number, billing_party, billed_party, currency,
    invoice_date, due_date, page_count, unresolved, extraction_record, element_conflicts, header_verification,
    header_origin, fragments_origin
  ) VALUES (
    (p_payload->>'customer_id')::uuid,
    (p_payload->>'document_id')::uuid,
    p_payload->>'invoice_number',
    p_payload->>'billing_party',
    p_payload->>'billed_party',
    p_payload->>'currency',
    NULLIF(p_payload->>'invoice_date', '')::date,
    NULLIF(p_payload->>'due_date', '')::date,
    (p_payload->>'page_count')::integer,
    COALESCE(p_payload->'unresolved', '[]'::jsonb),
    CASE WHEN p_payload->'extraction_record' IS NULL OR p_payload->'extraction_record' = 'null'::jsonb THEN NULL
         ELSE p_payload->'extraction_record' END,
    CASE WHEN p_payload->'element_conflicts' IS NULL OR p_payload->'element_conflicts' = 'null'::jsonb THEN NULL
         WHEN jsonb_array_length(p_payload->'element_conflicts') = 0 THEN NULL
         ELSE p_payload->'element_conflicts' END,
    '{}'::jsonb,
    header_origin_of(p_payload),
    COALESCE(p_payload->'unresolved', '[]'::jsonb)
  ) RETURNING id INTO v_invoice;

  UPDATE "Invoice"
  SET header_verification = fresh_fields(v_policy, jsonb_build_object(
    'invoice_number', field_verification(
      CASE WHEN jsonb_typeof(p_payload->'header_fields'->'invoice_number'->'grounded') = 'boolean'
           THEN (p_payload->'header_fields'->'invoice_number'->>'grounded')::boolean ELSE NULL END,
      invoice_number,
      CASE WHEN jsonb_typeof(p_payload->'header_fields'->'invoice_number'->'page') = 'number'
           THEN (p_payload->'header_fields'->'invoice_number'->>'page')::integer ELSE NULL END,
      v_extraction
    ),
    'billing_party', field_verification(
      CASE WHEN jsonb_typeof(p_payload->'header_fields'->'billing_party'->'grounded') = 'boolean'
           THEN (p_payload->'header_fields'->'billing_party'->>'grounded')::boolean ELSE NULL END,
      billing_party,
      CASE WHEN jsonb_typeof(p_payload->'header_fields'->'billing_party'->'page') = 'number'
           THEN (p_payload->'header_fields'->'billing_party'->>'page')::integer ELSE NULL END,
      v_extraction
    ),
    'billed_party', field_verification(
      CASE WHEN jsonb_typeof(p_payload->'header_fields'->'billed_party'->'grounded') = 'boolean'
           THEN (p_payload->'header_fields'->'billed_party'->>'grounded')::boolean ELSE NULL END,
      billed_party,
      CASE WHEN jsonb_typeof(p_payload->'header_fields'->'billed_party'->'page') = 'number'
           THEN (p_payload->'header_fields'->'billed_party'->>'page')::integer ELSE NULL END,
      v_extraction
    ),
    'currency', field_verification(
      CASE WHEN jsonb_typeof(p_payload->'header_fields'->'currency'->'grounded') = 'boolean'
           THEN (p_payload->'header_fields'->'currency'->>'grounded')::boolean ELSE NULL END,
      currency,
      CASE WHEN jsonb_typeof(p_payload->'header_fields'->'currency'->'page') = 'number'
           THEN (p_payload->'header_fields'->'currency'->>'page')::integer ELSE NULL END,
      v_extraction
    )
  ))
  WHERE id = v_invoice;

  FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_payload->'elements', '[]'::jsonb))
  LOOP
    v_state := v_item->>'state';
    v_text := NULLIF(v_item->>'text', '');
    v_value := NULLIF(v_item->>'value', '');
    v_page := NULLIF(v_item->>'page', '')::integer;
    v_grounded := CASE WHEN v_item->'grounded' IS NULL OR v_item->'grounded' = 'null'::jsonb THEN NULL
                       ELSE (v_item->>'grounded')::boolean END;
    INSERT INTO "ElementValue" (
      customer_id, invoice_id, element_key, state, text, value, page, grounded,
      region_x, region_y, region_w, region_h, since_revision,
      verification_status, field_version, verification_snapshot
    ) VALUES (
      (p_payload->>'customer_id')::uuid,
      v_invoice,
      v_item->>'key',
      v_state,
      v_text,
      v_value,
      v_page,
      v_grounded,
      NULLIF(v_item->>'region_x', '')::numeric,
      NULLIF(v_item->>'region_y', '')::numeric,
      NULLIF(v_item->>'region_w', '')::numeric,
      NULLIF(v_item->>'region_h', '')::numeric,
      0,
      fresh_status(v_policy, element_stored_status(v_state, v_grounded)),
      1,
      jsonb_build_object(
        'value', element_normalized_value(v_state, v_text, v_value),
        'page', CASE
          WHEN v_state IN ('confirmed_absent', 'not_applicable', 'suggested_absent') OR v_page IS NULL THEN 'null'::jsonb
          ELSE to_jsonb(v_page)
        END,
        'field_version', 1,
        'extraction_id', v_extraction
      )
    ) RETURNING id INTO v_element;
    INSERT INTO "ElementValueOrigin" (
      element_value_id, customer_id, invoice_id, element_key, state, text, value, page, grounded,
      region_x, region_y, region_w, region_h
    )
    SELECT id, customer_id, invoice_id, element_key, state, text, value, page, grounded,
           region_x, region_y, region_w, region_h
    FROM "ElementValue" WHERE id = v_element;
  END LOOP;

  FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_payload->'lines', '[]'::jsonb))
  LOOP
    IF v_item->'field_grounded' IS NULL
       OR jsonb_typeof(v_item->'field_grounded') <> 'object'
       OR jsonb_typeof(v_item->'field_grounded'->'container') IS DISTINCT FROM 'boolean'
       OR jsonb_typeof(v_item->'field_grounded'->'charge') IS DISTINCT FROM 'boolean'
       OR jsonb_typeof(v_item->'field_grounded'->'charged_from') IS DISTINCT FROM 'boolean'
       OR jsonb_typeof(v_item->'field_grounded'->'charged_to') IS DISTINCT FROM 'boolean'
       OR jsonb_typeof(v_item->'field_grounded'->'days') IS DISTINCT FROM 'boolean'
       OR jsonb_typeof(v_item->'field_grounded'->'rate') IS DISTINCT FROM 'boolean'
       OR jsonb_typeof(v_item->'field_grounded'->'amount') IS DISTINCT FROM 'boolean' THEN
      RAISE EXCEPTION 'Each line field needs a grounding result.';
    END IF;
    IF v_item->>'currency' IS DISTINCT FROM p_payload->>'currency' THEN
      RAISE EXCEPTION 'A line currency has to match the invoice currency.';
    END IF;
    INSERT INTO "ChargeLine" (
      customer_id, invoice_id, line_id, container, charge, charged_from, charged_to,
      days, rate, amount, currency, grounded, container_page, charge_page, from_page, to_page, days_page,
      rate_page, amount_page, retired, since_revision,
      container_grounded, charge_grounded, from_grounded, to_grounded, days_grounded, rate_grounded, amount_grounded,
      occurrence_ids, predecessor_line_ids, field_verification
    ) VALUES (
      (p_payload->>'customer_id')::uuid,
      v_invoice,
      v_item->>'line_id',
      v_item->>'container',
      v_item->>'charge',
      (v_item->>'charged_from')::date,
      (v_item->>'charged_to')::date,
      (v_item->>'days')::integer,
      (v_item->>'rate')::numeric,
      (v_item->>'amount')::numeric,
      v_item->>'currency',
      CASE WHEN v_item->'grounded' IS NULL OR v_item->'grounded' = 'null'::jsonb THEN NULL
           ELSE (v_item->>'grounded')::boolean END,
      NULLIF(v_item->>'container_page', '')::integer,
      NULLIF(v_item->>'charge_page', '')::integer,
      NULLIF(v_item->>'from_page', '')::integer,
      NULLIF(v_item->>'to_page', '')::integer,
      NULLIF(v_item->>'days_page', '')::integer,
      NULLIF(v_item->>'rate_page', '')::integer,
      NULLIF(v_item->>'amount_page', '')::integer,
      false,
      0,
      (v_item->'field_grounded'->>'container')::boolean,
      (v_item->'field_grounded'->>'charge')::boolean,
      (v_item->'field_grounded'->>'charged_from')::boolean,
      (v_item->'field_grounded'->>'charged_to')::boolean,
      (v_item->'field_grounded'->>'days')::boolean,
      (v_item->'field_grounded'->>'rate')::boolean,
      (v_item->'field_grounded'->>'amount')::boolean,
      text_array_or_unknown(v_item->'occurrence_ids'),
      text_array_or_unknown(v_item->'predecessor_line_ids'),
      fresh_fields(v_policy, jsonb_build_object(
        'container', field_verification((v_item->'field_grounded'->>'container')::boolean, v_item->>'container', NULLIF(v_item->>'container_page', '')::integer, v_extraction),
        'charge', field_verification((v_item->'field_grounded'->>'charge')::boolean, v_item->>'charge', NULLIF(v_item->>'charge_page', '')::integer, v_extraction),
        'charged_from', field_verification((v_item->'field_grounded'->>'charged_from')::boolean, v_item->>'charged_from', NULLIF(v_item->>'from_page', '')::integer, v_extraction),
        'charged_to', field_verification((v_item->'field_grounded'->>'charged_to')::boolean, v_item->>'charged_to', NULLIF(v_item->>'to_page', '')::integer, v_extraction),
        'days', field_verification((v_item->'field_grounded'->>'days')::boolean, v_item->>'days', NULLIF(v_item->>'days_page', '')::integer, v_extraction),
        'rate', field_verification((v_item->'field_grounded'->>'rate')::boolean, money_text((v_item->>'rate')::numeric), NULLIF(v_item->>'rate_page', '')::integer, v_extraction),
        'amount', field_verification((v_item->'field_grounded'->>'amount')::boolean, money_text((v_item->>'amount')::numeric), NULLIF(v_item->>'amount_page', '')::integer, v_extraction)
      ))
    ) RETURNING id INTO v_line;
    INSERT INTO "ChargeLineOrigin" (
      charge_line_id, customer_id, invoice_id, line_id, container, charge, charged_from, charged_to,
      days, rate, amount, currency, grounded, container_page, from_page, to_page, days_page, rate_page,
      amount_page, retired, charge_page, occurrence_ids, predecessor_line_ids,
      container_grounded, charge_grounded, from_grounded, to_grounded, days_grounded, rate_grounded, amount_grounded
    )
    SELECT id, customer_id, invoice_id, line_id, container, charge, charged_from, charged_to,
           days, rate, amount, currency, grounded, container_page, from_page, to_page, days_page,
           rate_page, amount_page, retired, charge_page, occurrence_ids, predecessor_line_ids,
           container_grounded, charge_grounded, from_grounded, to_grounded, days_grounded, rate_grounded, amount_grounded
    FROM "ChargeLine" WHERE id = v_line;
  END LOOP;

  RETURN v_invoice;
END;
$$;



-- ---------------------------------------------------------------------------
-- record_element_state. The 11-argument version is dropped: every call names
-- an action and a reviewer, and every write sets a verification status.
-- ---------------------------------------------------------------------------

DROP FUNCTION record_element_state(uuid, uuid, bigint, text, text, text, text, integer, text, text, jsonb);

CREATE FUNCTION element_value_clean(p_key text, p_value text) RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  IF p_key = 'container_number' THEN
    RETURN CASE WHEN p_value ~ '^[A-Z]{4}[0-9]{7}$' THEN p_value ELSE NULL END;
  ELSIF p_key IN ('invoice_date', 'invoice_due_date', 'free_time_start', 'free_time_end',
                  'container_availability_date', 'earliest_return_date') THEN
    RETURN CASE WHEN review_date_ok(p_value) THEN p_value ELSE NULL END;
  ELSIF p_key = 'total_due' THEN
    RETURN CASE WHEN p_value ~ '^-?[0-9]{1,10}\.[0-9]{2}$' THEN p_value ELSE NULL END;
  END IF;
  -- Every other element is text only.
  RETURN CASE WHEN p_value IS NULL THEN '' ELSE NULL END;
END;
$$;

CREATE FUNCTION element_value_needed(p_key text) RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT p_key IN (
    'container_number', 'invoice_date', 'invoice_due_date', 'free_time_start', 'free_time_end',
    'container_availability_date', 'earliest_return_date', 'total_due'
  );
$$;

CREATE FUNCTION record_element_state(
  p_customer uuid,
  p_invoice uuid,
  p_expected bigint,
  p_key text,
  p_action text,
  p_text text,
  p_value text,
  p_page integer,
  p_pick jsonb,
  p_reason text,
  p_reviewer_sub text,
  p_reviewer_name text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_invoice "Invoice"%ROWTYPE;
  v_hash text;
  v_extraction text;
  v_old "ElementValue"%ROWTYPE;
  v_next bigint;
  v_state text;
  v_text text;
  v_value text;
  v_page integer;
  v_status text;
  v_version bigint;
  v_changed boolean;
  v_snapshot jsonb;
BEGIN
  PERFORM review_reviewer(p_reviewer_sub, p_reviewer_name);
  IF p_action IS NULL OR p_action NOT IN (
       'verify', 'correct', 'confirm_absent', 'mark_present', 'pick', 'remove_value', 'attest_not_printed'
     ) THEN
    RAISE EXCEPTION 'That review action is not known.';
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  SELECT i.* INTO v_invoice
  FROM "Invoice" i
  WHERE i.id = p_invoice AND i.customer_id = p_customer
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That invoice was not found.';
  END IF;
  SELECT d.sha256 INTO v_hash
  FROM "Document" d
  WHERE d.id = v_invoice.document_id AND d.customer_id = p_customer;
  IF v_invoice.review_revision IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'This invoice changed. Reload it and try again.';
  END IF;
  IF v_invoice.extraction_record IS NULL
     OR v_invoice.extraction_record->>'extraction_policy' IS DISTINCT FROM 'extract-v1' THEN
    RAISE EXCEPTION 'This invoice was read before the new checks. It has to be read again before it can be approved.';
  END IF;
  v_extraction := v_invoice.extraction_record->>'extraction_id';
  v_next := v_invoice.review_revision + 1;

  -- Lock order: customer, invoice, allocations, then the element row.
  IF p_key IN ('bl_number', 'port_of_discharge') THEN
    PERFORM 1
    FROM "ChargeAllocation" a
    JOIN "ChargeLine" l ON l.id = a.charge_line_id AND l.customer_id = a.customer_id
    WHERE a.customer_id = p_customer AND l.invoice_id = p_invoice AND a.stale = false
    ORDER BY a.id
    FOR UPDATE OF a;
  END IF;

  SELECT * INTO v_old
  FROM "ElementValue"
  WHERE invoice_id = p_invoice AND customer_id = p_customer AND element_key = p_key
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That element was not found.';
  END IF;
  IF v_old.verification_status = 'needs_reground' THEN
    RAISE EXCEPTION 'This invoice was read before the new checks. It has to be read again before it can be approved.';
  END IF;
  IF v_old.state = 'not_applicable' THEN
    RAISE EXCEPTION 'That element does not apply to this invoice.';
  END IF;

  v_state := v_old.state;
  v_text := v_old.text;
  v_value := v_old.value;
  v_page := v_old.page;
  v_version := v_old.field_version;

  IF p_action = 'verify' THEN
    IF v_old.state <> 'present' THEN
      RAISE EXCEPTION 'Only a value on the page can be verified.';
    END IF;
    IF p_text IS NOT NULL OR p_value IS NOT NULL THEN
      RAISE EXCEPTION 'Verifying does not change the value. Use Correct.';
    END IF;
    IF v_old.page IS NULL THEN
      IF p_page IS NULL THEN
        RAISE EXCEPTION 'Add the page this was read from.';
      END IF;
      v_page := p_page;
    ELSIF p_page IS NOT NULL AND p_page IS DISTINCT FROM v_old.page THEN
      RAISE EXCEPTION 'Verifying does not change the page. Use Correct.';
    END IF;
    IF NOT page_in_extraction(v_invoice.extraction_record, v_page) THEN
      RAISE EXCEPTION 'That page is not in this extraction.';
    END IF;
    v_status := 'verified';
  ELSIF p_action IN ('correct', 'mark_present') THEN
    -- A confirmed absence can be reopened with a value and its page.
    IF p_action = 'mark_present' AND v_old.state NOT IN ('suggested_absent', 'confirmed_absent') THEN
      RAISE EXCEPTION 'That element is not marked missing.';
    END IF;
    IF p_action = 'correct' AND v_old.state NOT IN ('present', 'unreadable') THEN
      RAISE EXCEPTION 'That element is not on the page. Mark it present instead.';
    END IF;
    v_text := btrim(p_text);
    IF v_text IS NULL OR v_text = '' OR char_length(v_text) > 2000 THEN
      RAISE EXCEPTION 'The value is empty or too long.';
    END IF;
    IF NOT page_in_extraction(v_invoice.extraction_record, p_page) THEN
      RAISE EXCEPTION 'That page is not in this extraction.';
    END IF;
    IF element_value_needed(p_key) THEN
      v_value := element_value_clean(p_key, p_value);
      IF v_value IS NULL THEN
        RAISE EXCEPTION 'The value does not parse.';
      END IF;
    ELSIF p_value IS NOT NULL THEN
      RAISE EXCEPTION 'The value does not parse.';
    ELSE
      v_value := NULL;
    END IF;
    v_state := 'present';
    v_page := p_page;
    v_status := 'corrected';
  ELSIF p_action IN ('confirm_absent', 'remove_value', 'attest_not_printed') THEN
    -- confirm_absent: a suggested absence. remove_value: a value the read invented, with a note.
    -- attest_not_printed: an unreadable item where nothing is printed, with a note. Something printed
    -- but illegible is corrected instead.
    IF p_action = 'confirm_absent' AND v_old.state <> 'suggested_absent' THEN
      IF v_old.state = 'unreadable' THEN
        RAISE EXCEPTION 'Something unreadable is corrected. If nothing is printed for it, say so with a note.';
      END IF;
      RAISE EXCEPTION 'That element is not suggested missing.';
    END IF;
    IF p_action = 'remove_value' AND v_old.state <> 'present' THEN
      RAISE EXCEPTION 'That element has no value to remove.';
    END IF;
    IF p_action = 'attest_not_printed' AND v_old.state <> 'unreadable' THEN
      RAISE EXCEPTION 'That element is not unreadable.';
    END IF;
    IF p_action IN ('remove_value', 'attest_not_printed')
       AND (p_reason IS NULL OR char_length(btrim(p_reason)) < 10 OR char_length(btrim(p_reason)) > 2000) THEN
      RAISE EXCEPTION 'This needs a note of at least 10 characters.';
    END IF;
    IF p_key = 'earliest_return_date' THEN
      RAISE EXCEPTION 'That element does not apply to this invoice.';
    END IF;
    v_state := 'confirmed_absent';
    v_text := NULL;
    v_value := NULL;
    v_page := NULL;
    v_status := 'confirmed_absent';
  ELSE
    -- pick
    IF p_reason IS NULL OR btrim(p_reason) = '' THEN
      RAISE EXCEPTION 'A pick needs a reason.';
    END IF;
    IF p_pick IS NULL OR jsonb_typeof(p_pick) IS DISTINCT FROM 'object'
       OR jsonb_integer(p_pick->'page') IS NULL
       OR jsonb_typeof(p_pick->'value') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'That conflict candidate is not on the invoice.';
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(COALESCE(v_invoice.element_conflicts, '[]'::jsonb)) AS conflict
      CROSS JOIN LATERAL jsonb_array_elements(conflict->'values') AS sighting
      WHERE conflict->>'key' = p_key
        AND jsonb_integer(sighting->'page') = jsonb_integer(p_pick->'page')
        AND sighting->>'text' = p_pick->>'value'
    ) THEN
      RAISE EXCEPTION 'That conflict candidate is not on the invoice.';
    END IF;
    IF p_text IS DISTINCT FROM p_pick->>'value' OR p_page IS DISTINCT FROM jsonb_integer(p_pick->'page') THEN
      RAISE EXCEPTION 'A conflict pick has to be the saved text and page.';
    END IF;
    IF EXISTS (SELECT 1 FROM "ElementConflictPick" WHERE invoice_id = p_invoice AND element_key = p_key) THEN
      RAISE EXCEPTION 'That conflict was already picked.';
    END IF;
    IF NOT page_in_extraction(v_invoice.extraction_record, p_page) THEN
      RAISE EXCEPTION 'That page is not in this extraction.';
    END IF;
    IF element_value_needed(p_key) THEN
      v_value := element_value_clean(p_key, p_value);
      IF v_value IS NULL THEN
        RAISE EXCEPTION 'The value does not parse.';
      END IF;
    ELSIF p_value IS NOT NULL THEN
      RAISE EXCEPTION 'The value does not parse.';
    ELSE
      v_value := NULL;
    END IF;
    v_state := 'present';
    v_text := p_text;
    v_page := p_page;
    v_status := 'verified';
  END IF;

  v_changed := v_state IS DISTINCT FROM v_old.state
    OR v_text IS DISTINCT FROM v_old.text
    OR v_value IS DISTINCT FROM v_old.value
    OR v_page IS DISTINCT FROM v_old.page;
  IF v_changed THEN
    v_version := v_old.field_version + 1;
  END IF;
  v_snapshot := jsonb_build_object(
    'value', element_normalized_value(v_state, v_text, v_value),
    'page', CASE WHEN v_state IN ('confirmed_absent', 'not_applicable', 'suggested_absent') OR v_page IS NULL
                 THEN 'null'::jsonb ELSE to_jsonb(v_page) END,
    'field_version', v_version,
    'extraction_id', v_extraction
  );

  -- A verify of a field already verified at this snapshot changes nothing.
  IF NOT v_changed
     AND v_status IS NOT DISTINCT FROM v_old.verification_status
     AND v_snapshot IS NOT DISTINCT FROM v_old.verification_snapshot
     AND p_action <> 'pick' THEN
    RETURN;
  END IF;

  UPDATE "ElementValue"
  SET state = v_state,
      text = v_text,
      value = v_value,
      page = v_page,
      since_revision = v_next,
      field_version = v_version,
      verification_status = v_status,
      verification_snapshot = v_snapshot
  WHERE id = v_old.id;

  IF p_action = 'pick' THEN
    INSERT INTO "ElementConflictPick" (customer_id, invoice_id, element_key, page, value, reason, picked_by, picked_by_name)
    VALUES (p_customer, p_invoice, p_key, p_page, p_text, btrim(p_reason), btrim(p_reviewer_sub), btrim(p_reviewer_name));
  END IF;

  -- Copied columns follow their element.
  IF v_changed AND p_key = 'invoice_date' THEN
    UPDATE "Invoice" SET invoice_date = CASE WHEN v_state = 'present' THEN v_value::date ELSE NULL END
    WHERE id = p_invoice;
  ELSIF v_changed AND p_key = 'invoice_due_date' THEN
    UPDATE "Invoice" SET due_date = CASE WHEN v_state = 'present' THEN v_value::date ELSE NULL END
    WHERE id = p_invoice;
  END IF;

  -- A BL or port change means the invoice's trips have to be matched again.
  IF v_changed AND p_key IN ('bl_number', 'port_of_discharge') THEN
    UPDATE "ChargeAllocation" a
    SET stale = true
    FROM "ChargeLine" l
    WHERE a.charge_line_id = l.id
      AND a.customer_id = p_customer
      AND l.invoice_id = p_invoice
      AND a.stale = false;
  END IF;

  UPDATE "Invoice" SET review_revision = v_next WHERE id = p_invoice AND review_revision < v_next;
  UPDATE "Customer" SET eligibility_revision = eligibility_revision + 1 WHERE id = p_customer;

  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (
    p_customer,
    btrim(p_reviewer_name),
    'review_action',
    jsonb_build_object(
      'invoice_id', p_invoice,
      'document_hash', v_hash,
      'target', 'element',
      'element_key', p_key,
      'action', p_action,
      'old', jsonb_build_object('state', v_old.state, 'text', v_old.text, 'value', v_old.value, 'page', v_old.page,
                                'status', v_old.verification_status),
      'new', jsonb_build_object('state', v_state, 'text', v_text, 'value', v_value, 'page', v_page, 'status', v_status),
      'snapshot', v_snapshot,
      'reason', CASE WHEN p_reason IS NULL THEN 'null'::jsonb ELSE to_jsonb(btrim(p_reason)) END,
      'reviewer_sub', btrim(p_reviewer_sub),
      'reviewer_name', btrim(p_reviewer_name),
      'review_revision', v_next
    )
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- Page acknowledgement. Idempotent, scoped to the extraction, no revision bump.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION acknowledge_invoice_page(
  p_customer uuid,
  p_invoice uuid,
  p_reviewer text,
  p_page integer
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_extraction uuid;
  v_record jsonb;
  v_reviewer text;
BEGIN
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  SELECT
    CASE
      WHEN extraction_record->>'extraction_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      THEN (extraction_record->>'extraction_id')::uuid
      ELSE NULL
    END,
    extraction_record
    INTO v_extraction, v_record
  FROM "Invoice"
  WHERE id = p_invoice AND customer_id = p_customer
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That invoice was not found.';
  END IF;
  v_reviewer := btrim(p_reviewer);
  IF v_reviewer IS NULL OR v_reviewer = '' THEN
    RAISE EXCEPTION 'A page acknowledgement needs a reviewer.';
  END IF;
  IF v_extraction IS NULL THEN
    RAISE EXCEPTION 'This invoice has no extraction to acknowledge.';
  END IF;
  IF NOT page_in_extraction(v_record, p_page) THEN
    RAISE EXCEPTION 'That page is not in this extraction.';
  END IF;
  INSERT INTO "PageAcknowledgement" (customer_id, invoice_id, extraction_id, reviewer_sub, page)
  VALUES (p_customer, p_invoice, v_extraction, v_reviewer, p_page)
  ON CONFLICT (extraction_id, reviewer_sub, page) DO NOTHING;
END;
$$;

-- ---------------------------------------------------------------------------
-- apply_line_edits. Every call names the reviewer, and every change to a line
-- field sets its verification. Header fields, line pieces, added lines, and
-- removed lines all go through here.
-- ---------------------------------------------------------------------------

CREATE FUNCTION line_fields_of(p_line "ChargeLine") RETURNS jsonb
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT jsonb_object_agg(f, jsonb_build_object(
    'value', CASE WHEN line_field_text(p_line, f) IS NULL THEN 'null'::jsonb ELSE to_jsonb(line_field_text(p_line, f)) END,
    'page', CASE WHEN line_field_page(p_line, f) IS NULL THEN 'null'::jsonb ELSE to_jsonb(line_field_page(p_line, f)) END
  ))
  FROM unnest(ARRAY['container', 'charge', 'charged_from', 'charged_to', 'days', 'rate', 'amount']) AS f;
$$;

-- Live line ids and the occurrence ids they carry, for checking a dismissal's reference.
CREATE FUNCTION fragment_reference_ok(p_invoice uuid, p_ref text, p_allow_piece boolean) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(
    p_ref IS NOT NULL AND (
      EXISTS (
        SELECT 1 FROM "ChargeLine" l
        WHERE l.invoice_id = p_invoice AND l.retired = false AND l.line_id = p_ref
      )
      OR (
        p_allow_piece AND (
          EXISTS (
            SELECT 1
            FROM "Invoice" i
            CROSS JOIN LATERAL jsonb_array_elements(
              CASE WHEN jsonb_typeof(i.unresolved) = 'array' THEN i.unresolved ELSE '[]'::jsonb END
            ) AS piece
            WHERE i.id = p_invoice AND piece->>'occurrence_id' = p_ref
          )
          OR EXISTS (
            SELECT 1 FROM "ChargeLine" l
            WHERE l.invoice_id = p_invoice AND l.retired = false AND p_ref = ANY (l.occurrence_ids)
          )
        )
      )
    ),
    false
  );
$$;

-- Dismissals and removals whose reference no longer points at a live line or piece.
CREATE FUNCTION fragment_reference_problems(p_invoice uuid) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  WITH entries AS (
    SELECT e
    FROM "Invoice" i
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(i.fragment_decisions) = 'array' THEN i.fragment_decisions ELSE '[]'::jsonb END
    ) AS e
    WHERE i.id = p_invoice
  ),
  active AS (
    SELECT a.e
    FROM entries a
    WHERE a.e->>'kind' IN ('dismiss', 'remove_line')
      AND NOT EXISTS (
        SELECT 1 FROM entries r
        WHERE r.e->>'kind' = 'restore' AND r.e->'target_seq' = a.e->'seq'
      )
  ),
  current_ref AS (
    -- The latest repoint wins, including one that changed the basis to "not a charge" (no reference).
    SELECT a.e,
           CASE
             WHEN latest.e IS NULL THEN a.e->>'basis_ref'
             ELSE latest.e->>'basis_ref'
           END AS ref
    FROM active a
    LEFT JOIN LATERAL (
      SELECT r.e
      FROM entries r
      WHERE r.e->>'kind' = 'repoint' AND r.e->'target_seq' = a.e->'seq'
      ORDER BY (r.e->>'seq')::integer DESC
      LIMIT 1
    ) latest ON true
  )
  SELECT COALESCE(jsonb_agg((c.e->'seq') ORDER BY (c.e->>'seq')::integer), '[]'::jsonb)
  FROM current_ref c
  WHERE c.ref IS NOT NULL
    AND NOT fragment_reference_ok(p_invoice, c.ref, c.e->>'kind' = 'dismiss' AND c.e->>'basis' = 'printed_twice');
$$;

CREATE OR REPLACE FUNCTION apply_line_edits(p_customer uuid, p_edits jsonb) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_fields text[] := ARRAY['container', 'charge', 'charged_from', 'charged_to', 'days', 'rate', 'amount'];
  v_sub text;
  v_name text;
  v_item jsonb;
  v_entry jsonb;
  v_merged jsonb := '{}'::jsonb;
  v_verify jsonb := '{}'::jsonb;
  v_key text;
  v_field text;
  v_invoice uuid;
  v_inv "Invoice"%ROWTYPE;
  v_line "ChargeLine"%ROWTYPE;
  v_expected bigint;
  v_next bigint;
  v_nexts jsonb := '{}'::jsonb;
  v_affected uuid[] := ARRAY[]::uuid[];
  v_changed uuid[] := ARRAY[]::uuid[];
  v_touched text[] := ARRAY[]::text[];
  v_log jsonb := '{}'::jsonb;
  v_notes jsonb := '[]'::jsonb;
  v_extraction text;
  v_cur jsonb;
  v_new jsonb;
  v_fv jsonb;
  v_check jsonb;
  v_value text;
  v_page integer;
  v_status text;
  v_version bigint;
  v_any boolean;
  v_stale boolean;
  v_money boolean;
  v_suffix integer;
  v_new_id text;
  v_id uuid;
  v_old_value text;
  v_old_page integer;
  v_hv jsonb;
  v_head jsonb;
  v_tail jsonb;
  v_basis text;
  v_ref text;
  v_seq integer;
  v_target jsonb;
  v_extra jsonb;
  v_source text;
  v_currency text;
  v_hash text;
BEGIN
  IF p_edits IS NULL OR jsonb_typeof(p_edits) <> 'object' THEN
    RAISE EXCEPTION 'Line edits are missing.';
  END IF;
  v_sub := btrim(p_edits->>'reviewer_sub');
  v_name := btrim(p_edits->>'actor');
  PERFORM review_reviewer(v_sub, v_name);
  IF EXISTS (
    SELECT 1 FROM jsonb_object_keys(p_edits) AS k
    WHERE k NOT IN ('actor', 'reviewer_sub', 'expected', 'updates', 'verify', 'header', 'retire', 'insert', 'fragments')
  ) THEN
    RAISE EXCEPTION 'That line edit is not known.';
  END IF;
  v_extra := jsonb_build_object('by', v_sub, 'by_name', v_name);

  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;

  FOR v_item IN
    SELECT value FROM jsonb_array_elements(COALESCE(p_edits->'updates', '[]'::jsonb))
    UNION ALL SELECT value FROM jsonb_array_elements(COALESCE(p_edits->'verify', '[]'::jsonb))
    UNION ALL SELECT value FROM jsonb_array_elements(COALESCE(p_edits->'header', '[]'::jsonb))
    UNION ALL SELECT value FROM jsonb_array_elements(COALESCE(p_edits->'retire', '[]'::jsonb))
    UNION ALL SELECT value FROM jsonb_array_elements(COALESCE(p_edits->'insert', '[]'::jsonb))
    UNION ALL SELECT value FROM jsonb_array_elements(COALESCE(p_edits->'fragments', '[]'::jsonb))
  LOOP
    v_invoice := (v_item->>'invoice_id')::uuid;
    IF v_invoice IS NULL THEN
      RAISE EXCEPTION 'That invoice was not found.';
    END IF;
    IF NOT (v_invoice = ANY (v_affected)) THEN
      v_affected := array_append(v_affected, v_invoice);
    END IF;
  END LOOP;
  IF cardinality(v_affected) = 0 THEN
    RAISE EXCEPTION 'Line edits are missing.';
  END IF;

  PERFORM 1
  FROM "Invoice"
  WHERE customer_id = p_customer AND id = ANY (v_affected)
  ORDER BY id
  FOR UPDATE;

  FOREACH v_invoice IN ARRAY v_affected LOOP
    SELECT * INTO v_inv FROM "Invoice" WHERE id = v_invoice AND customer_id = p_customer;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'That invoice was not found.';
    END IF;
    v_expected := NULL;
    FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_edits->'expected', '[]'::jsonb))
    LOOP
      IF (v_item->>'invoice_id')::uuid = v_invoice THEN
        v_expected := (v_item->>'review_revision')::bigint;
      END IF;
    END LOOP;
    IF v_expected IS NULL OR v_expected IS DISTINCT FROM v_inv.review_revision THEN
      RAISE EXCEPTION 'This invoice changed. Reload it and try again.';
    END IF;
    IF v_inv.extraction_record IS NULL
       OR v_inv.extraction_record->>'extraction_policy' IS DISTINCT FROM 'extract-v1' THEN
      RAISE EXCEPTION 'This invoice was read before the new checks. It has to be read again before it can be approved.';
    END IF;
    v_nexts := v_nexts || jsonb_build_object(v_invoice::text, v_expected + 1);
    v_log := v_log || jsonb_build_object(v_invoice::text, '[]'::jsonb);
  END LOOP;

  -- Lock order: customer, invoices, finding statuses, allocations, then rows.
  PERFORM 1
  FROM "FindingStatus"
  WHERE customer_id = p_customer AND invoice_id = ANY (v_affected)
  ORDER BY id
  FOR UPDATE;

  PERFORM 1
  FROM "ChargeAllocation" a
  JOIN "ChargeLine" l ON l.id = a.charge_line_id AND l.customer_id = a.customer_id
  WHERE a.customer_id = p_customer AND a.stale = false AND l.invoice_id = ANY (v_affected)
  ORDER BY a.id
  FOR UPDATE OF a;

  -- -------------------------------------------------------------------------
  -- Header fields
  -- -------------------------------------------------------------------------
  FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_edits->'header', '[]'::jsonb))
  LOOP
    v_invoice := (v_item->>'invoice_id')::uuid;
    v_field := v_item->>'field';
    IF v_field IS NULL OR v_field NOT IN ('invoice_number', 'billing_party', 'billed_party', 'currency') THEN
      RAISE EXCEPTION 'That header field is not known.';
    END IF;
    SELECT * INTO v_inv FROM "Invoice" WHERE id = v_invoice;
    v_next := (v_nexts->>v_invoice::text)::bigint;
    v_extraction := v_inv.extraction_record->>'extraction_id';
    v_page := jsonb_integer(v_item->'page');
    IF NOT page_in_extraction(v_inv.extraction_record, v_page) THEN
      RAISE EXCEPTION 'That page is not in this extraction.';
    END IF;
    v_hv := v_inv.header_verification->v_field;
    IF v_hv->>'status' = 'needs_reground' THEN
      RAISE EXCEPTION 'This invoice was read before the new checks. It has to be read again before it can be approved.';
    END IF;
    v_old_value := CASE v_field
      WHEN 'invoice_number' THEN v_inv.invoice_number
      WHEN 'billing_party' THEN v_inv.billing_party
      WHEN 'billed_party' THEN v_inv.billed_party
      ELSE v_inv.currency
    END;
    v_old_page := jsonb_integer(v_hv->'page');
    v_version := COALESCE(jsonb_integer(v_hv->'field_version'), 1);
    v_source := COALESCE(v_hv->>'source', 'extracted');
    IF v_item->>'action' = 'verify' THEN
      IF v_item ? 'value' THEN
        RAISE EXCEPTION 'Verifying does not change the value. Use Correct.';
      END IF;
      IF v_old_page IS NOT NULL AND v_old_page IS DISTINCT FROM v_page THEN
        RAISE EXCEPTION 'Verifying does not change the page. Use Correct.';
      END IF;
      IF v_old_page IS NULL THEN
        v_version := v_version + 1;
      END IF;
      v_value := v_old_value;
      v_status := 'verified';
    ELSIF v_item->>'action' = 'correct' THEN
      v_value := btrim(v_item->>'value');
      IF v_field = 'currency' THEN
        v_value := upper(v_value);
        IF v_value IS NULL OR v_value !~ '^[A-Z]{3}$' THEN
          RAISE EXCEPTION 'A currency is three letters.';
        END IF;
      ELSIF v_value IS NULL OR v_value = '' OR char_length(v_value) > 2000 THEN
        RAISE EXCEPTION 'The value is empty or too long.';
      END IF;
      IF v_value IS NOT DISTINCT FROM v_old_value AND v_page IS NOT DISTINCT FROM v_old_page THEN
        RAISE EXCEPTION 'That is the value already saved. Use Verify.';
      END IF;
      v_version := v_version + 1;
      v_status := 'corrected';
    ELSE
      RAISE EXCEPTION 'That review action is not known.';
    END IF;
    v_check := field_check(v_status, v_value, v_page, v_version, v_extraction,
                           v_extra || jsonb_build_object('source', v_source));
    IF v_check->'snapshot' IS NOT DISTINCT FROM v_hv->'snapshot'
       AND v_hv->>'status' = v_status THEN
      CONTINUE;
    END IF;
    UPDATE "Invoice"
    SET header_verification = jsonb_set(header_verification, ARRAY[v_field], v_check, true),
        invoice_number = CASE WHEN v_field = 'invoice_number' THEN v_value ELSE invoice_number END,
        billing_party = CASE WHEN v_field = 'billing_party' THEN v_value ELSE billing_party END,
        billed_party = CASE WHEN v_field = 'billed_party' THEN v_value ELSE billed_party END,
        currency = CASE WHEN v_field = 'currency' THEN v_value ELSE currency END
    WHERE id = v_invoice;
    INSERT INTO "HeaderFieldEvent" (
      customer_id, invoice_id, field, action, old_value, new_value, old_page, new_page,
      snapshot, reviewer_sub, reviewer_name, review_revision
    ) VALUES (
      p_customer, v_invoice, v_field, v_item->>'action', v_old_value, v_value, v_old_page, v_page,
      v_check->'snapshot', v_sub, v_name, v_next
    );
    -- A currency change makes every live line's amount and rate stale.
    IF v_field = 'currency' AND v_value IS DISTINCT FROM v_old_value THEN
      FOR v_line IN
        SELECT * FROM "ChargeLine"
        WHERE invoice_id = v_invoice AND customer_id = p_customer AND retired = false
        ORDER BY id
      LOOP
        v_key := v_invoice::text || ':' || v_line.line_id;
        IF v_key = ANY (v_touched) THEN
          RAISE EXCEPTION 'A line can change once per save.';
        END IF;
        v_touched := array_append(v_touched, v_key);
        UPDATE "ChargeLine"
        SET currency = v_value,
            since_revision = v_next,
            field_verification = bump_changed_fields(field_verification, ARRAY['amount', 'rate'])
        WHERE id = v_line.id;
      END LOOP;
    END IF;
    IF NOT (v_invoice = ANY (v_changed)) THEN
      v_changed := array_append(v_changed, v_invoice);
    END IF;
    v_log := jsonb_set(v_log, ARRAY[v_invoice::text], (v_log->v_invoice::text) || jsonb_build_array(jsonb_build_object(
      'kind', 'header', 'field', v_field, 'action', v_item->>'action',
      'old', v_old_value, 'new', v_value, 'old_page', v_old_page, 'page', v_page)));
  END LOOP;

  -- -------------------------------------------------------------------------
  -- Line corrections. Updates to one line in one call are merged into one write.
  -- -------------------------------------------------------------------------
  FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_edits->'updates', '[]'::jsonb))
  LOOP
    IF v_item->>'verification' IS DISTINCT FROM 'correct' THEN
      RAISE EXCEPTION 'A line edit has to be a correction.';
    END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_object_keys(v_item) AS k
      WHERE k NOT IN ('invoice_id', 'line_id', 'verification', 'currency',
                      'container', 'charge', 'charged_from', 'charged_to', 'days', 'rate', 'amount',
                      'container_page', 'charge_page', 'from_page', 'to_page', 'days_page', 'rate_page', 'amount_page')
    ) THEN
      RAISE EXCEPTION 'That line edit is not known.';
    END IF;
    v_key := (v_item->>'invoice_id') || ':' || (v_item->>'line_id');
    v_merged := jsonb_set(v_merged, ARRAY[v_key], COALESCE(v_merged->v_key, '{}'::jsonb) || v_item, true);
  END LOOP;

  FOR v_key, v_item IN SELECT key, value FROM jsonb_each(v_merged)
  LOOP
    v_invoice := (v_item->>'invoice_id')::uuid;
    SELECT * INTO v_inv FROM "Invoice" WHERE id = v_invoice;
    v_next := (v_nexts->>v_invoice::text)::bigint;
    v_extraction := v_inv.extraction_record->>'extraction_id';
    SELECT * INTO v_line
    FROM "ChargeLine"
    WHERE customer_id = p_customer AND invoice_id = v_invoice AND line_id = v_item->>'line_id' AND retired = false
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'That charge line was not found.';
    END IF;
    IF v_item ? 'currency' AND v_item->>'currency' IS DISTINCT FROM v_inv.currency THEN
      RAISE EXCEPTION 'A line currency has to match the invoice currency.';
    END IF;
    IF v_line.currency IS DISTINCT FROM v_inv.currency THEN
      RAISE EXCEPTION 'A line currency has to match the invoice currency.';
    END IF;
    v_cur := line_fields_of(v_line);
    v_new := v_cur;
    v_fv := v_line.field_verification;
    v_any := false;
    v_stale := false;
    v_money := false;
    FOREACH v_field IN ARRAY v_fields LOOP
      IF NOT (v_item ? v_field) AND NOT (v_item ? line_field_page_column(v_field)) THEN
        CONTINUE;
      END IF;
      IF v_item ? v_field THEN
        IF NOT (v_item ? line_field_page_column(v_field)) THEN
          RAISE EXCEPTION 'A correction needs the page it was read from.';
        END IF;
        v_value := line_field_clean(v_field, v_item->>v_field);
        IF v_value IS NULL THEN
          RAISE EXCEPTION 'That % does not parse.', replace(v_field, '_', ' ');
        END IF;
      ELSE
        v_value := v_cur->v_field->>'value';
      END IF;
      v_page := jsonb_integer(v_item->line_field_page_column(v_field));
      IF NOT page_in_extraction(v_inv.extraction_record, v_page) THEN
        RAISE EXCEPTION 'That page is not in this extraction.';
      END IF;
      IF v_value IS NULL OR v_value = '' THEN
        RAISE EXCEPTION 'A correction needs a value.';
      END IF;
      IF v_value IS NOT DISTINCT FROM v_cur->v_field->>'value'
         AND v_page IS NOT DISTINCT FROM jsonb_integer(v_cur->v_field->'page') THEN
        CONTINUE;
      END IF;
      v_any := true;
      IF v_field IN ('container', 'charge', 'charged_from', 'charged_to')
         AND v_value IS DISTINCT FROM v_cur->v_field->>'value' THEN
        v_stale := true;
      END IF;
      IF v_field IN ('amount', 'rate', 'charged_from', 'charged_to')
         AND v_value IS DISTINCT FROM v_cur->v_field->>'value' THEN
        v_money := true;
      END IF;
      v_version := COALESCE(jsonb_integer(v_fv->v_field->'field_version'), 1) + 1;
      v_new := jsonb_set(v_new, ARRAY[v_field], jsonb_build_object('value', v_value, 'page', v_page));
      v_fv := jsonb_set(v_fv, ARRAY[v_field], field_check(
        'corrected', v_value, v_page, v_version, v_extraction,
        (COALESCE(v_fv->v_field, '{}'::jsonb) - 'status' - 'field_version' - 'page' - 'snapshot') || v_extra
          || jsonb_build_object('source', COALESCE(v_fv->v_field->>'source', 'extracted'))
      ), true);
    END LOOP;
    IF NOT v_any THEN
      CONTINUE;
    END IF;
    IF v_key = ANY (v_touched) THEN
      RAISE EXCEPTION 'A line can change once per save.';
    END IF;
    v_touched := array_append(v_touched, v_key);
    UPDATE "ChargeLine"
    SET container = v_new->'container'->>'value',
        charge = v_new->'charge'->>'value',
        charged_from = (v_new->'charged_from'->>'value')::date,
        charged_to = (v_new->'charged_to'->>'value')::date,
        days = (v_new->'days'->>'value')::integer,
        rate = (v_new->'rate'->>'value')::numeric,
        amount = (v_new->'amount'->>'value')::numeric,
        container_page = jsonb_integer(v_new->'container'->'page'),
        charge_page = jsonb_integer(v_new->'charge'->'page'),
        from_page = jsonb_integer(v_new->'charged_from'->'page'),
        to_page = jsonb_integer(v_new->'charged_to'->'page'),
        days_page = jsonb_integer(v_new->'days'->'page'),
        rate_page = jsonb_integer(v_new->'rate'->'page'),
        amount_page = jsonb_integer(v_new->'amount'->'page'),
        since_revision = v_next,
        field_verification = v_fv
    WHERE id = v_line.id;
    IF v_stale THEN
      UPDATE "ChargeAllocation" a
      SET stale = true
      WHERE a.charge_line_id = v_line.id AND a.customer_id = p_customer AND a.stale = false;
    END IF;
    IF v_money THEN
      v_notes := v_notes || jsonb_build_array(jsonb_build_object('invoice_id', v_invoice, 'line_id', v_line.line_id));
    END IF;
    IF NOT (v_invoice = ANY (v_changed)) THEN
      v_changed := array_append(v_changed, v_invoice);
    END IF;
    v_log := jsonb_set(v_log, ARRAY[v_invoice::text], (v_log->v_invoice::text) || jsonb_build_array(jsonb_build_object(
      'kind', 'correct', 'line_id', v_line.line_id, 'old', v_cur, 'new', v_new)));
  END LOOP;

  -- -------------------------------------------------------------------------
  -- Line verification. Entries for one line are merged into one write.
  -- -------------------------------------------------------------------------
  FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_edits->'verify', '[]'::jsonb))
  LOOP
    IF NOT ((v_item->>'field') = ANY (v_fields)) THEN
      RAISE EXCEPTION 'That line field is not known.';
    END IF;
    v_key := (v_item->>'invoice_id') || ':' || (v_item->>'line_id');
    v_verify := jsonb_set(
      v_verify, ARRAY[v_key],
      COALESCE(v_verify->v_key, jsonb_build_object('invoice_id', v_item->'invoice_id', 'line_id', v_item->'line_id', 'fields', '{}'::jsonb))
        || jsonb_build_object('fields',
             COALESCE(v_verify->v_key->'fields', '{}'::jsonb)
               || jsonb_build_object(v_item->>'field', COALESCE(v_item->'page', 'null'::jsonb))),
      true
    );
  END LOOP;

  FOR v_key, v_item IN SELECT key, value FROM jsonb_each(v_verify)
  LOOP
    v_invoice := (v_item->>'invoice_id')::uuid;
    SELECT * INTO v_inv FROM "Invoice" WHERE id = v_invoice;
    v_next := (v_nexts->>v_invoice::text)::bigint;
    v_extraction := v_inv.extraction_record->>'extraction_id';
    SELECT * INTO v_line
    FROM "ChargeLine"
    WHERE customer_id = p_customer AND invoice_id = v_invoice AND line_id = v_item->>'line_id' AND retired = false
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'That charge line was not found.';
    END IF;
    v_cur := line_fields_of(v_line);
    v_new := v_cur;
    v_fv := v_line.field_verification;
    v_any := false;
    FOR v_field, v_target IN SELECT key, value FROM jsonb_each(v_item->'fields')
    LOOP
      IF v_fv->v_field->>'status' = 'needs_reground' THEN
        RAISE EXCEPTION 'This invoice was read before the new checks. It has to be read again before it can be approved.';
      END IF;
      v_value := v_cur->v_field->>'value';
      IF v_value IS NULL OR v_value = '' THEN
        RAISE EXCEPTION 'That field has no value. Use Correct.';
      END IF;
      v_old_page := jsonb_integer(v_cur->v_field->'page');
      v_page := jsonb_integer(v_target);
      v_version := COALESCE(jsonb_integer(v_fv->v_field->'field_version'), 1);
      IF v_old_page IS NULL THEN
        IF v_page IS NULL THEN
          RAISE EXCEPTION 'Add the page this was read from.';
        END IF;
        v_version := v_version + 1;
      ELSIF v_page IS NOT NULL AND v_page IS DISTINCT FROM v_old_page THEN
        RAISE EXCEPTION 'Verifying does not change the page. Use Correct.';
      ELSE
        v_page := v_old_page;
      END IF;
      IF NOT page_in_extraction(v_inv.extraction_record, v_page) THEN
        RAISE EXCEPTION 'That page is not in this extraction. Use Correct.';
      END IF;
      v_check := field_check(
        'verified', v_value, v_page, v_version, v_extraction,
        (COALESCE(v_fv->v_field, '{}'::jsonb) - 'status' - 'field_version' - 'page' - 'snapshot') || v_extra
          || jsonb_build_object('source', COALESCE(v_fv->v_field->>'source', 'extracted'))
      );
      IF v_fv->v_field->>'status' = 'verified' AND v_check->'snapshot' IS NOT DISTINCT FROM v_fv->v_field->'snapshot' THEN
        CONTINUE;
      END IF;
      v_any := true;
      v_new := jsonb_set(v_new, ARRAY[v_field], jsonb_build_object('value', v_value, 'page', v_page));
      v_fv := jsonb_set(v_fv, ARRAY[v_field], v_check, true);
    END LOOP;
    IF NOT v_any THEN
      CONTINUE;
    END IF;
    IF v_key = ANY (v_touched) THEN
      RAISE EXCEPTION 'A line can change once per save.';
    END IF;
    v_touched := array_append(v_touched, v_key);
    UPDATE "ChargeLine"
    SET container_page = jsonb_integer(v_new->'container'->'page'),
        charge_page = jsonb_integer(v_new->'charge'->'page'),
        from_page = jsonb_integer(v_new->'charged_from'->'page'),
        to_page = jsonb_integer(v_new->'charged_to'->'page'),
        days_page = jsonb_integer(v_new->'days'->'page'),
        rate_page = jsonb_integer(v_new->'rate'->'page'),
        amount_page = jsonb_integer(v_new->'amount'->'page'),
        since_revision = v_next,
        field_verification = v_fv
    WHERE id = v_line.id;
    IF NOT (v_invoice = ANY (v_changed)) THEN
      v_changed := array_append(v_changed, v_invoice);
    END IF;
    v_log := jsonb_set(v_log, ARRAY[v_invoice::text], (v_log->v_invoice::text) || jsonb_build_array(jsonb_build_object(
      'kind', 'verify', 'line_id', v_line.line_id, 'fields', v_item->'fields')));
  END LOOP;

  -- -------------------------------------------------------------------------
  -- Remove a line that is not a charge. The row stays, retired.
  -- -------------------------------------------------------------------------
  FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_edits->'retire', '[]'::jsonb))
  LOOP
    v_invoice := (v_item->>'invoice_id')::uuid;
    v_next := (v_nexts->>v_invoice::text)::bigint;
    v_basis := v_item->>'basis';
    v_ref := NULLIF(btrim(v_item->>'basis_ref'), '');
    IF v_basis IS NULL OR v_basis NOT IN ('not_a_charge', 'printed_twice') THEN
      RAISE EXCEPTION 'Say why this line is not a charge.';
    END IF;
    IF NOT review_note_ok(v_item->>'note') THEN
      RAISE EXCEPTION 'A removal needs a note of at least 10 characters.';
    END IF;
    SELECT * INTO v_line
    FROM "ChargeLine"
    WHERE customer_id = p_customer AND invoice_id = v_invoice AND line_id = v_item->>'line_id' AND retired = false
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'That charge line was not found.';
    END IF;
    IF v_basis = 'not_a_charge' AND v_ref IS NOT NULL THEN
      RAISE EXCEPTION 'That reason does not name another line.';
    END IF;
    IF v_basis = 'printed_twice' AND (
      v_ref IS NULL OR v_ref = v_line.line_id OR NOT fragment_reference_ok(v_invoice, v_ref, false)
    ) THEN
      RAISE EXCEPTION 'Name a different line that is still on this invoice.';
    END IF;
    v_key := v_invoice::text || ':' || v_line.line_id;
    IF v_key = ANY (v_touched) THEN
      RAISE EXCEPTION 'A line can change once per save.';
    END IF;
    v_touched := array_append(v_touched, v_key);
    UPDATE "ChargeLine" SET retired = true, since_revision = v_next WHERE id = v_line.id;
    SELECT jsonb_array_length(fragment_decisions) + 1 INTO v_seq FROM "Invoice" WHERE id = v_invoice;
    UPDATE "Invoice"
    SET fragment_decisions = fragment_decisions || jsonb_build_array(jsonb_build_object(
      'seq', v_seq, 'kind', 'remove_line', 'line_id', v_line.line_id,
      'amount', money_text(v_line.amount), 'currency', v_line.currency, 'page', v_line.amount_page,
      'basis', v_basis, 'basis_ref', v_ref, 'note', btrim(v_item->>'note'),
      'reviewer_sub', v_sub, 'reviewer_name', v_name,
      'at', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'review_revision', v_next))
    WHERE id = v_invoice;
    IF NOT (v_invoice = ANY (v_changed)) THEN
      v_changed := array_append(v_changed, v_invoice);
    END IF;
    v_log := jsonb_set(v_log, ARRAY[v_invoice::text], (v_log->v_invoice::text) || jsonb_build_array(jsonb_build_object(
      'kind', 'remove_line', 'line_id', v_line.line_id, 'basis', v_basis, 'basis_ref', v_ref)));
  END LOOP;

  -- -------------------------------------------------------------------------
  -- Add a missed line. Every field is staff-entered, with its page.
  -- -------------------------------------------------------------------------
  FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_edits->'insert', '[]'::jsonb))
  LOOP
    IF v_item->>'verification' IS DISTINCT FROM 'correct' THEN
      RAISE EXCEPTION 'An added line has to be a correction.';
    END IF;
    IF v_item ? 'occurrence_ids' OR v_item ? 'predecessor_line_ids' THEN
      RAISE EXCEPTION 'Use a join for line pieces.';
    END IF;
    v_invoice := (v_item->>'invoice_id')::uuid;
    SELECT * INTO v_inv FROM "Invoice" WHERE id = v_invoice;
    v_next := (v_nexts->>v_invoice::text)::bigint;
    v_extraction := v_inv.extraction_record->>'extraction_id';
    IF v_item ? 'currency' AND v_item->>'currency' IS DISTINCT FROM v_inv.currency THEN
      RAISE EXCEPTION 'A line currency has to match the invoice currency.';
    END IF;
    v_new := '{}'::jsonb;
    v_fv := '{}'::jsonb;
    FOREACH v_field IN ARRAY v_fields LOOP
      v_value := line_field_clean(v_field, v_item->>v_field);
      IF v_value IS NULL THEN
        RAISE EXCEPTION 'That % does not parse.', replace(v_field, '_', ' ');
      END IF;
      v_page := jsonb_integer(v_item->line_field_page_column(v_field));
      IF NOT page_in_extraction(v_inv.extraction_record, v_page) THEN
        RAISE EXCEPTION 'That page is not in this extraction.';
      END IF;
      v_new := v_new || jsonb_build_object(v_field, jsonb_build_object('value', v_value, 'page', v_page));
      v_fv := v_fv || jsonb_build_object(v_field, field_check('corrected', v_value, v_page, 1, v_extraction,
        v_extra || jsonb_build_object('source', 'staff', 'entered_by', v_sub, 'entered_by_name', v_name)));
    END LOOP;
    SELECT COALESCE(MAX(substring(line_id FROM '^ln_([0-9]+)$')::integer), 0) INTO v_suffix
    FROM "ChargeLine" WHERE invoice_id = v_invoice;
    v_new_id := 'ln_' || (v_suffix + 1)::text;
    INSERT INTO "ChargeLine" (
      customer_id, invoice_id, line_id, container, charge, charged_from, charged_to,
      days, rate, amount, currency, grounded, container_page, charge_page, from_page, to_page, days_page,
      rate_page, amount_page, retired, since_revision, occurrence_ids, predecessor_line_ids, field_verification
    ) VALUES (
      p_customer, v_invoice, v_new_id,
      v_new->'container'->>'value', v_new->'charge'->>'value',
      (v_new->'charged_from'->>'value')::date, (v_new->'charged_to'->>'value')::date,
      (v_new->'days'->>'value')::integer, (v_new->'rate'->>'value')::numeric, (v_new->'amount'->>'value')::numeric,
      v_inv.currency, NULL,
      jsonb_integer(v_new->'container'->'page'), jsonb_integer(v_new->'charge'->'page'),
      jsonb_integer(v_new->'charged_from'->'page'), jsonb_integer(v_new->'charged_to'->'page'),
      jsonb_integer(v_new->'days'->'page'), jsonb_integer(v_new->'rate'->'page'), jsonb_integer(v_new->'amount'->'page'),
      false, v_next, NULL, NULL, v_fv
    ) RETURNING id INTO v_id;
    INSERT INTO "ChargeLineOrigin" (
      charge_line_id, customer_id, invoice_id, line_id, container, charge, charged_from, charged_to,
      days, rate, amount, currency, grounded, container_page, from_page, to_page, days_page, rate_page,
      amount_page, retired, charge_page, occurrence_ids, predecessor_line_ids,
      container_grounded, charge_grounded, from_grounded, to_grounded, days_grounded, rate_grounded, amount_grounded
    )
    SELECT id, customer_id, invoice_id, line_id, container, charge, charged_from, charged_to,
           days, rate, amount, currency, grounded, container_page, from_page, to_page, days_page,
           rate_page, amount_page, retired, charge_page, occurrence_ids, predecessor_line_ids,
           container_grounded, charge_grounded, from_grounded, to_grounded, days_grounded, rate_grounded, amount_grounded
    FROM "ChargeLine" WHERE id = v_id;
    IF NOT (v_invoice = ANY (v_changed)) THEN
      v_changed := array_append(v_changed, v_invoice);
    END IF;
    v_log := jsonb_set(v_log, ARRAY[v_invoice::text], (v_log->v_invoice::text) || jsonb_build_array(jsonb_build_object(
      'kind', 'add_line', 'line_id', v_new_id, 'new', v_new)));
  END LOOP;

  -- -------------------------------------------------------------------------
  -- Line pieces: join, dismiss, restore, repoint.
  -- -------------------------------------------------------------------------
  FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_edits->'fragments', '[]'::jsonb))
  LOOP
    v_invoice := (v_item->>'invoice_id')::uuid;
    SELECT * INTO v_inv FROM "Invoice" WHERE id = v_invoice;
    v_next := (v_nexts->>v_invoice::text)::bigint;
    v_extraction := v_inv.extraction_record->>'extraction_id';
    IF jsonb_typeof(v_inv.unresolved) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'This invoice''s stored read is incomplete. It has to be read again before it can be approved.';
    END IF;
    v_seq := jsonb_array_length(v_inv.fragment_decisions) + 1;

    IF v_item->>'action' = 'join' THEN
      SELECT piece INTO v_head FROM jsonb_array_elements(v_inv.unresolved) AS piece
      WHERE piece->>'occurrence_id' = v_item->>'head' LIMIT 1;
      SELECT piece INTO v_tail FROM jsonb_array_elements(v_inv.unresolved) AS piece
      WHERE piece->>'occurrence_id' = v_item->>'tail' LIMIT 1;
      IF v_head IS NULL OR v_tail IS NULL OR v_item->>'head' = v_item->>'tail' THEN
        RAISE EXCEPTION 'That line piece is not on this revision. Reload it and try again.';
      END IF;
      IF v_head->>'kind' <> 'open_head' OR NOT (v_head ? 'container') OR v_head ? 'amount' THEN
        RAISE EXCEPTION 'The first piece has to be the start of a line.';
      END IF;
      IF v_tail->>'kind' <> 'orphan_tail' OR v_tail ? 'container' OR NOT (v_tail ? 'amount') THEN
        RAISE EXCEPTION 'The second piece has to be the end of a line.';
      END IF;
      v_new := '{}'::jsonb;
      v_fv := '{}'::jsonb;
      FOREACH v_field IN ARRAY v_fields LOOP
        IF v_item->'fill' ? v_field THEN
          v_value := line_field_clean(v_field, v_item->'fill'->v_field->>'value');
          v_page := jsonb_integer(v_item->'fill'->v_field->'page');
          IF v_value IS NULL THEN
            RAISE EXCEPTION 'That % does not parse.', replace(v_field, '_', ' ');
          END IF;
          v_status := 'corrected';
          v_source := 'staff';
        ELSE
          IF v_item->'choose'->>v_field = 'head' THEN
            v_target := v_head;
          ELSIF v_item->'choose'->>v_field = 'tail' THEN
            v_target := v_tail;
          ELSIF v_head ? v_field AND v_tail ? v_field THEN
            IF line_field_clean(v_field, v_head->>v_field) IS DISTINCT FROM line_field_clean(v_field, v_tail->>v_field)
               OR line_field_clean(v_field, v_head->>v_field) IS NULL THEN
              RAISE EXCEPTION 'The line pieces disagree on %. Choose one or enter a value.', replace(v_field, '_', ' ');
            END IF;
            v_target := v_head;
          ELSIF v_head ? v_field THEN
            v_target := v_head;
          ELSIF v_tail ? v_field THEN
            v_target := v_tail;
          ELSE
            RAISE EXCEPTION 'The joined line needs a %. Enter it with its page.', replace(v_field, '_', ' ');
          END IF;
          IF NOT (v_target ? v_field) THEN
            RAISE EXCEPTION 'That piece has no %.', replace(v_field, '_', ' ');
          END IF;
          v_value := line_field_clean(v_field, v_target->>v_field);
          IF v_value IS NULL THEN
            RAISE EXCEPTION 'The % on the line piece does not parse. Enter it with its page.', replace(v_field, '_', ' ');
          END IF;
          v_page := jsonb_integer(v_target->'page');
          v_status := 'ungrounded';
          v_source := 'extracted';
        END IF;
        IF NOT page_in_extraction(v_inv.extraction_record, v_page) THEN
          RAISE EXCEPTION 'That page is not in this extraction.';
        END IF;
        v_new := v_new || jsonb_build_object(v_field, jsonb_build_object('value', v_value, 'page', v_page));
        v_fv := v_fv || jsonb_build_object(v_field, field_check(v_status, v_value, v_page, 1, v_extraction,
          CASE WHEN v_source = 'staff'
               THEN v_extra || jsonb_build_object('source', 'staff', 'entered_by', v_sub, 'entered_by_name', v_name)
               ELSE jsonb_build_object('source', 'extracted') END));
      END LOOP;
      SELECT COALESCE(MAX(substring(line_id FROM '^ln_([0-9]+)$')::integer), 0) INTO v_suffix
      FROM "ChargeLine" WHERE invoice_id = v_invoice;
      v_new_id := 'ln_' || (v_suffix + 1)::text;
      INSERT INTO "ChargeLine" (
        customer_id, invoice_id, line_id, container, charge, charged_from, charged_to,
        days, rate, amount, currency, grounded, container_page, charge_page, from_page, to_page, days_page,
        rate_page, amount_page, retired, since_revision, occurrence_ids, predecessor_line_ids, field_verification
      ) VALUES (
        p_customer, v_invoice, v_new_id,
        v_new->'container'->>'value', v_new->'charge'->>'value',
        (v_new->'charged_from'->>'value')::date, (v_new->'charged_to'->>'value')::date,
        (v_new->'days'->>'value')::integer, (v_new->'rate'->>'value')::numeric, (v_new->'amount'->>'value')::numeric,
        v_inv.currency, NULL,
        jsonb_integer(v_new->'container'->'page'), jsonb_integer(v_new->'charge'->'page'),
        jsonb_integer(v_new->'charged_from'->'page'), jsonb_integer(v_new->'charged_to'->'page'),
        jsonb_integer(v_new->'days'->'page'), jsonb_integer(v_new->'rate'->'page'), jsonb_integer(v_new->'amount'->'page'),
        false, v_next, ARRAY[v_item->>'head', v_item->>'tail'], NULL, v_fv
      ) RETURNING id INTO v_id;
      INSERT INTO "ChargeLineOrigin" (
        charge_line_id, customer_id, invoice_id, line_id, container, charge, charged_from, charged_to,
        days, rate, amount, currency, grounded, container_page, from_page, to_page, days_page, rate_page,
        amount_page, retired, charge_page, occurrence_ids, predecessor_line_ids,
        container_grounded, charge_grounded, from_grounded, to_grounded, days_grounded, rate_grounded, amount_grounded
      )
      SELECT id, customer_id, invoice_id, line_id, container, charge, charged_from, charged_to,
             days, rate, amount, currency, grounded, container_page, from_page, to_page, days_page,
             rate_page, amount_page, retired, charge_page, occurrence_ids, predecessor_line_ids,
             container_grounded, charge_grounded, from_grounded, to_grounded, days_grounded, rate_grounded, amount_grounded
      FROM "ChargeLine" WHERE id = v_id;
      UPDATE "Invoice"
      SET unresolved = (
            SELECT COALESCE(jsonb_agg(piece ORDER BY ord), '[]'::jsonb)
            FROM jsonb_array_elements(unresolved) WITH ORDINALITY AS t(piece, ord)
            WHERE piece->>'occurrence_id' IS NULL
               OR piece->>'occurrence_id' NOT IN (v_item->>'head', v_item->>'tail')
          ),
          fragment_decisions = fragment_decisions || jsonb_build_array(jsonb_build_object(
            'seq', v_seq, 'kind', 'join', 'head', v_item->>'head', 'tail', v_item->>'tail', 'line_id', v_new_id,
            'reviewer_sub', v_sub, 'reviewer_name', v_name,
            'at', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'review_revision', v_next))
      WHERE id = v_invoice;
      v_log := jsonb_set(v_log, ARRAY[v_invoice::text], (v_log->v_invoice::text) || jsonb_build_array(jsonb_build_object(
        'kind', 'join', 'head', v_item->>'head', 'tail', v_item->>'tail', 'line_id', v_new_id, 'new', v_new)));

    ELSIF v_item->>'action' = 'dismiss' THEN
      SELECT piece INTO v_head FROM jsonb_array_elements(v_inv.unresolved) AS piece
      WHERE piece->>'occurrence_id' = v_item->>'occurrence' LIMIT 1;
      IF v_head IS NULL THEN
        RAISE EXCEPTION 'That line piece is not on this revision. Reload it and try again.';
      END IF;
      v_basis := v_item->>'basis';
      v_ref := NULLIF(btrim(v_item->>'basis_ref'), '');
      IF v_basis IS NULL OR v_basis NOT IN ('not_a_charge', 'already_counted', 'printed_twice') THEN
        RAISE EXCEPTION 'Say why this piece is not a charge.';
      END IF;
      IF NOT review_note_ok(v_item->>'note') THEN
        RAISE EXCEPTION 'A dismissal needs a note of at least 10 characters.';
      END IF;
      IF v_basis = 'not_a_charge' AND v_ref IS NOT NULL THEN
        RAISE EXCEPTION 'That reason does not name another line.';
      END IF;
      IF v_basis IN ('already_counted', 'printed_twice') AND (
        v_ref IS NULL
        OR v_ref = v_item->>'occurrence'
        OR NOT fragment_reference_ok(v_invoice, v_ref, v_basis = 'printed_twice')
      ) THEN
        RAISE EXCEPTION 'Name a different line or piece that is still on this invoice.';
      END IF;
      UPDATE "Invoice"
      SET unresolved = (
            SELECT COALESCE(jsonb_agg(piece ORDER BY ord), '[]'::jsonb)
            FROM jsonb_array_elements(unresolved) WITH ORDINALITY AS t(piece, ord)
            WHERE piece->>'occurrence_id' IS DISTINCT FROM v_item->>'occurrence'
          ),
          fragment_decisions = fragment_decisions || jsonb_build_array(jsonb_build_object(
            'seq', v_seq, 'kind', 'dismiss', 'occurrence_id', v_item->>'occurrence', 'piece', v_head,
            'page', v_head->'page', 'amount', v_head->'amount',
            'basis', v_basis, 'basis_ref', v_ref, 'note', btrim(v_item->>'note'),
            'reviewer_sub', v_sub, 'reviewer_name', v_name,
            'at', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'review_revision', v_next))
      WHERE id = v_invoice;
      v_log := jsonb_set(v_log, ARRAY[v_invoice::text], (v_log->v_invoice::text) || jsonb_build_array(jsonb_build_object(
        'kind', 'dismiss', 'occurrence_id', v_item->>'occurrence', 'basis', v_basis, 'basis_ref', v_ref)));

    ELSIF v_item->>'action' = 'restore' THEN
      SELECT e INTO v_entry FROM jsonb_array_elements(v_inv.fragment_decisions) AS e
      WHERE e->'seq' = v_item->'seq' AND e->>'kind' = 'dismiss' LIMIT 1;
      IF v_entry IS NULL OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(v_inv.fragment_decisions) AS e
        WHERE e->>'kind' = 'restore' AND e->'target_seq' = v_entry->'seq'
      ) THEN
        RAISE EXCEPTION 'That dismissal is not on this revision. Reload it and try again.';
      END IF;
      IF jsonb_typeof(v_item->'note') IS DISTINCT FROM 'string' OR char_length(btrim(v_item->>'note')) < 10
         OR char_length(btrim(v_item->>'note')) > 2000 THEN
        RAISE EXCEPTION 'Restoring a piece needs a note of at least 10 characters.';
      END IF;
      SELECT piece INTO v_head FROM jsonb_array_elements(v_inv.fragments_origin) AS piece
      WHERE piece->>'occurrence_id' = v_entry->>'occurrence_id' LIMIT 1;
      IF v_head IS NULL THEN
        RAISE EXCEPTION 'That line piece is not in the original read.';
      END IF;
      UPDATE "Invoice"
      SET unresolved = unresolved || jsonb_build_array(v_head),
          fragment_decisions = fragment_decisions || jsonb_build_array(jsonb_build_object(
            'seq', v_seq, 'kind', 'restore', 'target_seq', v_entry->'seq', 'occurrence_id', v_entry->>'occurrence_id',
            'note', btrim(v_item->>'note'), 'reviewer_sub', v_sub, 'reviewer_name', v_name,
            'at', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'review_revision', v_next))
      WHERE id = v_invoice;
      v_log := jsonb_set(v_log, ARRAY[v_invoice::text], (v_log->v_invoice::text) || jsonb_build_array(jsonb_build_object(
        'kind', 'restore', 'target_seq', v_entry->'seq')));

    ELSIF v_item->>'action' = 'repoint' THEN
      SELECT e INTO v_entry FROM jsonb_array_elements(v_inv.fragment_decisions) AS e
      WHERE e->'seq' = v_item->'seq' AND e->>'kind' IN ('dismiss', 'remove_line') LIMIT 1;
      IF v_entry IS NULL OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(v_inv.fragment_decisions) AS e
        WHERE e->>'kind' = 'restore' AND e->'target_seq' = v_entry->'seq'
      ) THEN
        RAISE EXCEPTION 'That dismissal is not on this revision. Reload it and try again.';
      END IF;
      v_basis := v_entry->>'basis';
      v_ref := NULLIF(btrim(v_item->>'basis_ref'), '');
      IF v_item ? 'basis' THEN
        -- No line fits any more: the decision becomes "not a charge", with a note. The entry it changes stays.
        IF v_item->>'basis' IS DISTINCT FROM 'not_a_charge' OR v_ref IS NOT NULL THEN
          RAISE EXCEPTION 'That reason does not name another line.';
        END IF;
        IF jsonb_typeof(v_item->'note') IS DISTINCT FROM 'string' OR char_length(btrim(v_item->>'note')) < 10
           OR char_length(btrim(v_item->>'note')) > 2000 THEN
          RAISE EXCEPTION 'Changing the reason needs a note of at least 10 characters.';
        END IF;
        v_basis := 'not_a_charge';
      ELSE
        IF v_basis = 'not_a_charge' THEN
          RAISE EXCEPTION 'That reason does not name another line.';
        END IF;
        IF v_ref IS NULL
           OR v_ref = v_entry->>'occurrence_id'
           OR v_ref = v_entry->>'line_id'
           OR NOT fragment_reference_ok(v_invoice, v_ref, v_entry->>'kind' = 'dismiss' AND v_basis = 'printed_twice') THEN
          RAISE EXCEPTION 'Name a different line or piece that is still on this invoice.';
        END IF;
      END IF;
      UPDATE "Invoice"
      SET fragment_decisions = fragment_decisions || jsonb_build_array(jsonb_build_object(
            'seq', v_seq, 'kind', 'repoint', 'target_seq', v_entry->'seq', 'basis_ref', v_ref,
            'basis', v_basis, 'note', CASE WHEN v_item ? 'note' THEN to_jsonb(btrim(v_item->>'note')) ELSE 'null'::jsonb END,
            'reviewer_sub', v_sub, 'reviewer_name', v_name,
            'at', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'review_revision', v_next))
      WHERE id = v_invoice;
      v_log := jsonb_set(v_log, ARRAY[v_invoice::text], (v_log->v_invoice::text) || jsonb_build_array(jsonb_build_object(
        'kind', 'repoint', 'target_seq', v_entry->'seq', 'basis_ref', v_ref)));
    ELSE
      RAISE EXCEPTION 'That line piece action is not known.';
    END IF;
    v_head := NULL;
    v_tail := NULL;
    v_entry := NULL;
    IF NOT (v_invoice = ANY (v_changed)) THEN
      v_changed := array_append(v_changed, v_invoice);
    END IF;
  END LOOP;

  IF jsonb_array_length(v_notes) > 0 THEN
    UPDATE "FindingStatus" s
    SET mismatch_note = 'A line on this finding was corrected after it was disputed.'
    WHERE s.customer_id = p_customer
      AND s.status <> 'identified'
      AND EXISTS (
        SELECT 1
        FROM jsonb_array_elements(v_notes) AS note
        WHERE (note->>'invoice_id')::uuid = s.invoice_id
          AND note->>'line_id' = ANY (string_to_array(s.line_key, '|'))
      );
  END IF;

  IF cardinality(v_changed) = 0 THEN
    RETURN;
  END IF;

  FOREACH v_invoice IN ARRAY v_changed LOOP
    v_next := (v_nexts->>v_invoice::text)::bigint;
    UPDATE "Invoice" SET review_revision = v_next WHERE id = v_invoice AND customer_id = p_customer;
    SELECT d.sha256 INTO v_hash
    FROM "Invoice" i JOIN "Document" d ON d.id = i.document_id AND d.customer_id = i.customer_id
    WHERE i.id = v_invoice;
    INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
    VALUES (
      p_customer,
      v_name,
      'review_action',
      jsonb_build_object(
        'invoice_id', v_invoice,
        'document_hash', v_hash,
        'target', 'lines',
        'changes', v_log->v_invoice::text,
        'reviewer_sub', v_sub,
        'reviewer_name', v_name,
        'review_revision', v_next
      )
    );
  END LOOP;
  UPDATE "Customer" SET eligibility_revision = eligibility_revision + 1 WHERE id = p_customer;
END;
$$;

-- ---------------------------------------------------------------------------
-- Readiness reasons. invoice_review_blockers keeps every check that
-- invoice_review_ready had, in the same order, and says which one failed.
-- review-ready.ts reviewBlockers is the tested mirror.
-- ---------------------------------------------------------------------------

-- Why a header or line field is not ready. Null means it is ready, exactly when line_field_ready is true.
CREATE FUNCTION field_blocker(
  p_field jsonb,
  p_value text,
  p_page integer,
  p_extraction text,
  p_page_count integer
) RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN line_field_ready(p_field, p_value, p_page, p_extraction, p_page_count) IS TRUE THEN NULL
    WHEN p_field IS NULL OR jsonb_typeof(p_field) IS DISTINCT FROM 'object'
         OR jsonb_typeof(p_field->'status') IS DISTINCT FROM 'string'
         OR jsonb_integer(p_field->'field_version') IS NULL THEN 'malformed'
    WHEN p_field->>'status' = 'needs_reground' THEN 'needs_reground'
    WHEN p_field->>'status' = 'ungrounded' THEN 'ungrounded'
    WHEN p_field->>'status' NOT IN ('automatic', 'verified', 'corrected') THEN 'malformed'
    WHEN COALESCE(btrim(p_value), '') = '' THEN 'no_value'
    WHEN p_page IS NULL THEN 'no_page'
    WHEN p_page_count IS NULL OR p_page < 1 OR p_page > p_page_count THEN 'bad_page'
    ELSE 'changed'
  END;
$$;

-- Why an element is not ready. Null means it is ready, exactly when element_review_ready is true.
CREATE FUNCTION element_blocker(
  p_key text,
  p_state text,
  p_text text,
  p_value text,
  p_page integer,
  p_status text,
  p_field_version bigint,
  p_snapshot jsonb,
  p_extraction text,
  p_page_count integer
) RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  IF element_review_ready(p_key, p_state, p_text, p_value, p_page, p_status, p_field_version,
                          p_snapshot, p_extraction, p_page_count) IS TRUE THEN
    RETURN NULL;
  END IF;
  IF p_status = 'needs_reground' THEN
    RETURN 'needs_reground';
  END IF;
  IF p_state = 'unreadable' THEN
    RETURN 'unreadable';
  END IF;
  IF p_state = 'suggested_absent' THEN
    RETURN 'suggested_absent';
  END IF;
  IF field_snapshot_matches(
    p_snapshot,
    element_normalized_value(p_state, p_text, p_value),
    CASE WHEN p_state IN ('confirmed_absent', 'not_applicable', 'suggested_absent') THEN NULL ELSE p_page END,
    p_field_version,
    p_extraction
  ) IS NOT TRUE THEN
    RETURN 'changed';
  END IF;
  IF p_state = 'present' AND p_key IS DISTINCT FROM 'earliest_return_date' THEN
    IF p_status = 'ungrounded' THEN
      RETURN 'ungrounded';
    END IF;
    IF p_status IN ('automatic', 'verified', 'corrected') AND p_page IS NULL THEN
      RETURN 'no_page';
    END IF;
    IF p_status IN ('automatic', 'verified', 'corrected') THEN
      RETURN 'bad_page';
    END IF;
  END IF;
  RETURN 'malformed';
END;
$$;

CREATE FUNCTION invoice_review_blockers(p_invoice uuid, p_reviewer text) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_invoice "Invoice"%ROWTYPE;
  v_out jsonb := '[]'::jsonb;
  v_extraction text;
  v_pages jsonb;
  v_missing jsonb;
  v_key text;
  v_field text;
  v_status text;
  v_element "ElementValue"%ROWTYPE;
  v_line "ChargeLine"%ROWTYPE;
  v_live integer := 0;
  v_problems jsonb;
  v_conflict jsonb;
  v_corrected timestamptz;
  v_chosen timestamptz;
  v_keys text[] := ARRAY[
    'bl_number', 'container_number', 'port_of_discharge', 'billed_party_basis',
    'invoice_date', 'invoice_due_date', 'free_time_days', 'free_time_start', 'free_time_end',
    'container_availability_date', 'earliest_return_date', 'charged_dates', 'total_due',
    'applicable_rule', 'rates', 'dispute_contact', 'dispute_info_link', 'dispute_timeframes',
    'cert_rules_compliance', 'cert_no_contribution'
  ];
  v_headers text[] := ARRAY['invoice_number', 'billing_party', 'billed_party', 'currency'];
  v_fields text[] := ARRAY['container', 'charge', 'charged_from', 'charged_to', 'days', 'rate', 'amount'];
BEGIN
  SELECT * INTO v_invoice FROM "Invoice" WHERE id = p_invoice;
  IF NOT FOUND THEN
    RETURN jsonb_build_array(jsonb_build_object('kind', 'malformed_record'));
  END IF;

  IF v_invoice.unresolved IS NULL OR jsonb_typeof(v_invoice.unresolved) <> 'array' THEN
    v_out := v_out || jsonb_build_array(jsonb_build_object('kind', 'malformed_record'));
  ELSIF jsonb_array_length(v_invoice.unresolved) <> 0 THEN
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'kind', 'fragment_unresolved', 'count', jsonb_array_length(v_invoice.unresolved)));
  END IF;

  v_extraction := v_invoice.extraction_record->>'extraction_id';
  IF v_invoice.extraction_record IS NULL
     OR jsonb_typeof(v_invoice.extraction_record) IS DISTINCT FROM 'object'
     OR v_invoice.extraction_record->>'extraction_policy' IS DISTINCT FROM 'extract-v1' THEN
    -- Nothing else can be checked on a read from before the new checks.
    RETURN v_out || jsonb_build_array(jsonb_build_object('kind', 'invoice_not_extract_v1'));
  END IF;
  IF v_extraction IS NULL
     OR v_extraction !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
    RETURN v_out || jsonb_build_array(jsonb_build_object('kind', 'malformed_record'));
  END IF;
  v_pages := v_invoice.extraction_record->'page_set'->'pages';
  IF v_invoice.extraction_record->'page_set'->>'complete' IS DISTINCT FROM 'true'
     OR page_set_is_exact(v_pages, v_invoice.page_count, v_invoice.extraction_record->'page_set'->'pdf_page_count') IS NOT TRUE THEN
    RETURN v_out || jsonb_build_array(jsonb_build_object('kind', 'page_set_incomplete'));
  END IF;

  SELECT COALESCE(jsonb_agg(to_jsonb(jsonb_integer(item)) ORDER BY jsonb_integer(item)), '[]'::jsonb)
  INTO v_missing
  FROM jsonb_array_elements(v_pages) AS item
  WHERE NOT EXISTS (
    SELECT 1 FROM "PageAcknowledgement" a
    WHERE a.invoice_id = p_invoice
      AND a.extraction_id = v_extraction::uuid
      AND a.reviewer_sub = p_reviewer
      AND a.page = jsonb_integer(item)
  );
  IF jsonb_array_length(v_missing) > 0 THEN
    v_out := v_out || jsonb_build_array(jsonb_build_object('kind', 'page_not_acknowledged', 'pages', v_missing));
  END IF;

  FOREACH v_field IN ARRAY v_headers LOOP
    v_status := field_blocker(
      v_invoice.header_verification->v_field,
      CASE v_field
        WHEN 'invoice_number' THEN v_invoice.invoice_number
        WHEN 'billing_party' THEN v_invoice.billing_party
        WHEN 'billed_party' THEN v_invoice.billed_party
        ELSE v_invoice.currency
      END,
      jsonb_integer(v_invoice.header_verification->v_field->'page'),
      v_extraction,
      v_invoice.page_count
    );
    IF v_status IS NOT NULL THEN
      v_out := v_out || jsonb_build_array(jsonb_build_object('kind', 'header_field', 'target', v_field, 'status', v_status));
    END IF;
  END LOOP;

  FOREACH v_key IN ARRAY v_keys LOOP
    SELECT * INTO v_element
    FROM "ElementValue"
    WHERE invoice_id = p_invoice AND element_key = v_key;
    IF NOT FOUND THEN
      v_out := v_out || jsonb_build_array(jsonb_build_object('kind', 'element_missing_row', 'target', v_key));
      CONTINUE;
    END IF;
    v_status := element_blocker(
      v_element.element_key, v_element.state, v_element.text, v_element.value, v_element.page,
      v_element.verification_status, v_element.field_version, v_element.verification_snapshot,
      v_extraction, v_invoice.page_count
    );
    IF v_status IS NOT NULL THEN
      v_out := v_out || jsonb_build_array(jsonb_build_object('kind', 'element_field', 'target', v_key, 'status', v_status));
    END IF;
  END LOOP;

  FOR v_line IN
    SELECT * FROM "ChargeLine"
    WHERE invoice_id = p_invoice AND retired = false
    ORDER BY line_id
  LOOP
    v_live := v_live + 1;
    IF v_line.currency IS DISTINCT FROM v_invoice.currency THEN
      v_out := v_out || jsonb_build_array(jsonb_build_object('kind', 'line_currency', 'target', v_line.line_id));
    END IF;
    FOREACH v_field IN ARRAY v_fields LOOP
      v_status := field_blocker(
        v_line.field_verification->v_field,
        line_field_text(v_line, v_field),
        line_field_page(v_line, v_field),
        v_extraction,
        v_invoice.page_count
      );
      IF v_status IS NOT NULL THEN
        v_out := v_out || jsonb_build_array(jsonb_build_object(
          'kind', 'line_field', 'target', v_line.line_id || '.' || v_field, 'status', v_status));
      END IF;
    END LOOP;
  END LOOP;
  IF v_live < 1 THEN
    v_out := v_out || jsonb_build_array(jsonb_build_object('kind', 'no_live_lines'));
  END IF;

  IF v_invoice.element_conflicts IS NOT NULL THEN
    IF jsonb_typeof(v_invoice.element_conflicts) IS DISTINCT FROM 'array' THEN
      v_out := v_out || jsonb_build_array(jsonb_build_object('kind', 'malformed_record'));
    ELSE
      FOR v_conflict IN SELECT value FROM jsonb_array_elements(v_invoice.element_conflicts)
      LOOP
        IF jsonb_typeof(v_conflict) IS DISTINCT FROM 'object'
           OR jsonb_typeof(v_conflict->'values') IS DISTINCT FROM 'array' THEN
          v_out := v_out || jsonb_build_array(jsonb_build_object('kind', 'malformed_record'));
        ELSIF NOT EXISTS (
          SELECT 1
          FROM "ElementConflictPick" pick
          CROSS JOIN LATERAL jsonb_array_elements(v_conflict->'values') AS sighting
          WHERE pick.invoice_id = p_invoice
            AND pick.element_key = v_conflict->>'key'
            AND jsonb_typeof(sighting) = 'object'
            AND pick.page = jsonb_integer(sighting->'page')
            AND jsonb_typeof(sighting->'text') = 'string'
            AND pick.value = sighting->>'text'
        ) THEN
          v_out := v_out || jsonb_build_array(jsonb_build_object('kind', 'conflict_unpicked', 'target', v_conflict->>'key'));
        END IF;
      END LOOP;
    END IF;
  END IF;

  v_problems := fragment_reference_problems(p_invoice);
  IF jsonb_array_length(v_problems) > 0 THEN
    v_out := v_out || jsonb_build_array(jsonb_build_object('kind', 'dismissal_reference_invalid', 'seqs', v_problems));
  END IF;

  SELECT max(at) INTO v_corrected
  FROM "HeaderFieldEvent"
  WHERE invoice_id = p_invoice AND field = 'billing_party' AND action = 'correct';
  IF v_corrected IS NOT NULL THEN
    SELECT max(at) INTO v_chosen
    FROM "AuditEvent"
    WHERE customer_id = v_invoice.customer_id
      AND action = 'billing_party_set'
      AND payload->>'invoice_id' = p_invoice::text;
    IF v_chosen IS NULL OR v_chosen <= v_corrected THEN
      v_out := v_out || jsonb_build_array(jsonb_build_object('kind', 'carrier_unconfirmed'));
    END IF;
  END IF;

  RETURN v_out;
END;
$$;

CREATE OR REPLACE FUNCTION invoice_review_ready(p_invoice uuid, p_reviewer text) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(jsonb_array_length(invoice_review_blockers(p_invoice, p_reviewer)) = 0, false);
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION invoice_history_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION invoice_origin_on_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION header_field_event_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION fresh_status(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION fresh_fields(text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION header_origin_of(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION page_in_extraction(jsonb, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION review_date_ok(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION line_field_clean(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION line_field_page_column(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION line_field_text("ChargeLine", text) FROM PUBLIC;
REVOKE ALL ON FUNCTION line_field_page("ChargeLine", text) FROM PUBLIC;
REVOKE ALL ON FUNCTION field_check(text, text, integer, bigint, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION review_reviewer(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION review_note_ok(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION element_value_clean(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION element_value_needed(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION line_fields_of("ChargeLine") FROM PUBLIC;
REVOKE ALL ON FUNCTION fragment_reference_ok(uuid, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION fragment_reference_problems(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION field_blocker(jsonb, text, integer, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION element_blocker(text, text, text, text, integer, text, bigint, jsonb, text, integer) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION fresh_status(text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION fresh_fields(text, jsonb) TO dd_app;
GRANT EXECUTE ON FUNCTION page_in_extraction(jsonb, integer) TO dd_app;
GRANT EXECUTE ON FUNCTION review_date_ok(text) TO dd_app;
GRANT EXECUTE ON FUNCTION line_field_clean(text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION field_blocker(jsonb, text, integer, text, integer) TO dd_app;
GRANT EXECUTE ON FUNCTION element_blocker(text, text, text, text, integer, text, bigint, jsonb, text, integer) TO dd_app;

-- Every security-definer function loses PUBLIC execute. Staff functions are
-- granted to dd_app. Portal functions keep the portal roles they already have.
DO $$
DECLARE
  v_row record;
BEGIN
  FOR v_row IN
    SELECT p.oid::regprocedure AS signature, p.proname AS name
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prosecdef
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_row.signature);
    IF v_row.name NOT LIKE 'portal%' AND v_row.name <> 'app_customer_id' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO dd_app', v_row.signature);
    END IF;
  END LOOP;
END;
$$;
