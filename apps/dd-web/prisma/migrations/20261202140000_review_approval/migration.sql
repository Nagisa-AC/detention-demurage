-- H2b part 2. Approval stays paused. Rollout, by hand:
-- 1. Stop the worker.
-- 2. Close the staff app.
-- 3. Apply this migration.
-- 4. Merge, so the web app deploys.
-- 5. Deploy the worker.
-- 6. Confirm a fresh upload, a staff decision, approval still paused,
--    and real per-field grounding values on the new invoice's lines.
-- store_extraction requires a grounding boolean for each printed line field.
-- A line currency that differs from the invoice currency is refused.

-- ---------------------------------------------------------------------------
-- Columns
-- ---------------------------------------------------------------------------

ALTER TABLE "Invoice" ADD COLUMN approved_revision bigint;
ALTER TABLE "Invoice" ADD COLUMN approved_by text;
ALTER TABLE "Invoice" ADD COLUMN approved_at timestamptz;
ALTER TABLE "Invoice" ADD COLUMN header_verification jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE "ElementValue" ADD COLUMN verification_status text NOT NULL DEFAULT 'needs_reground';
ALTER TABLE "ElementValue" ADD COLUMN field_version bigint NOT NULL DEFAULT 1;
ALTER TABLE "ElementValue" ADD COLUMN verification_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE "ElementValue" ADD CONSTRAINT "ElementValue_verification_status_check"
  CHECK (verification_status IN (
    'automatic', 'verified', 'corrected', 'confirmed_absent', 'not_applicable', 'ungrounded', 'needs_reground'
  ));

ALTER TABLE "ChargeLine" ADD COLUMN charge_page integer;
ALTER TABLE "ChargeLine" ADD COLUMN container_grounded boolean;
ALTER TABLE "ChargeLine" ADD COLUMN charge_grounded boolean;
ALTER TABLE "ChargeLine" ADD COLUMN from_grounded boolean;
ALTER TABLE "ChargeLine" ADD COLUMN to_grounded boolean;
ALTER TABLE "ChargeLine" ADD COLUMN days_grounded boolean;
ALTER TABLE "ChargeLine" ADD COLUMN rate_grounded boolean;
ALTER TABLE "ChargeLine" ADD COLUMN amount_grounded boolean;
-- Null lineage means the provenance is unknown. An empty array is a real claim that there were none.
ALTER TABLE "ChargeLine" ADD COLUMN occurrence_ids text[];
ALTER TABLE "ChargeLine" ADD COLUMN predecessor_line_ids text[];
ALTER TABLE "ChargeLine" ADD COLUMN field_verification jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE "ChargeLineOrigin" ADD COLUMN charge_page integer;
ALTER TABLE "ChargeLineOrigin" ADD COLUMN container_grounded boolean;
ALTER TABLE "ChargeLineOrigin" ADD COLUMN charge_grounded boolean;
ALTER TABLE "ChargeLineOrigin" ADD COLUMN from_grounded boolean;
ALTER TABLE "ChargeLineOrigin" ADD COLUMN to_grounded boolean;
ALTER TABLE "ChargeLineOrigin" ADD COLUMN days_grounded boolean;
ALTER TABLE "ChargeLineOrigin" ADD COLUMN rate_grounded boolean;
ALTER TABLE "ChargeLineOrigin" ADD COLUMN amount_grounded boolean;
ALTER TABLE "ChargeLineOrigin" ADD COLUMN occurrence_ids text[];
ALTER TABLE "ChargeLineOrigin" ADD COLUMN predecessor_line_ids text[];

ALTER TABLE "ChargeLineVersion" ADD COLUMN charge_page integer;
ALTER TABLE "ChargeLineVersion" ADD COLUMN field_verification jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE "ElementValueVersion" ADD COLUMN verification_status text;
ALTER TABLE "ElementValueVersion" ADD COLUMN field_version bigint;
ALTER TABLE "ElementValueVersion" ADD COLUMN verification_snapshot jsonb;

ALTER TABLE "FindingStatus" ADD COLUMN mismatch_note text;

-- ---------------------------------------------------------------------------
-- Helpers. Automatic and ungrounded come only from a real grounding boolean.
-- ---------------------------------------------------------------------------

CREATE FUNCTION field_verification(
  p_grounded boolean,
  p_value text,
  p_page integer,
  p_extraction text
) RETURNS jsonb
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT jsonb_build_object(
    'status', CASE
      WHEN p_grounded IS TRUE THEN 'automatic'
      WHEN p_grounded IS FALSE THEN 'ungrounded'
      ELSE 'needs_reground'
    END,
    'field_version', 1,
    'page', CASE WHEN p_page IS NULL THEN 'null'::jsonb ELSE to_jsonb(p_page) END,
    'snapshot', jsonb_build_object(
      'value', COALESCE(p_value, ''),
      'page', CASE WHEN p_page IS NULL THEN 'null'::jsonb ELSE to_jsonb(p_page) END,
      'field_version', 1,
      'extraction_id', p_extraction
    )
  );
$$;

CREATE FUNCTION money_text(p_amount numeric) RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT (p_amount::numeric(12, 2))::text;
$$;

CREATE FUNCTION element_normalized_value(p_state text, p_text text, p_value text) RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_state IN ('confirmed_absent', 'not_applicable', 'suggested_absent') THEN p_state
    ELSE COALESCE(p_value, p_text, '')
  END;
$$;

-- Backfill only. A null grounded flag is needs_reground. The line-level flag is not an input.
CREATE FUNCTION element_backfill_status(p_policy text, p_grounded boolean) RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_policy = 'extract-v1' AND p_grounded IS TRUE THEN 'automatic'
    WHEN p_policy = 'extract-v1' AND p_grounded IS FALSE THEN 'ungrounded'
    ELSE 'needs_reground'
  END;
$$;

-- New extractions. not_applicable is the stored state, not a later correction.
CREATE FUNCTION element_stored_status(p_state text, p_grounded boolean) RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_state = 'not_applicable' THEN 'not_applicable'
    -- Printed text on an unreadable element is not a verification.
    WHEN p_state = 'unreadable' THEN 'needs_reground'
    WHEN p_grounded IS TRUE THEN 'automatic'
    WHEN p_grounded IS FALSE THEN 'ungrounded'
    ELSE 'needs_reground'
  END;
$$;

CREATE FUNCTION jsonb_integer(p_value jsonb) RETURNS integer
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_value IS NULL OR jsonb_typeof(p_value) <> 'number' OR p_value::text !~ '^[0-9]+$' THEN NULL
    ELSE (p_value::text)::integer
  END;
$$;

CREATE FUNCTION field_snapshot_matches(
  p_snapshot jsonb,
  p_value text,
  p_page integer,
  p_field_version bigint,
  p_extraction text
) RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(
    p_snapshot IS NOT NULL
    AND jsonb_typeof(p_snapshot) = 'object'
    AND jsonb_typeof(p_snapshot->'value') = 'string'
    AND p_snapshot->>'value' = p_value
    AND (
      (p_page IS NULL AND p_snapshot->'page' = 'null'::jsonb)
      OR (p_page IS NOT NULL AND jsonb_integer(p_snapshot->'page') = p_page)
    )
    AND p_field_version IS NOT NULL
    AND jsonb_integer(p_snapshot->'field_version') = p_field_version
    AND (
      (p_extraction IS NULL AND p_snapshot->'extraction_id' = 'null'::jsonb)
      OR (p_extraction IS NOT NULL AND jsonb_typeof(p_snapshot->'extraction_id') = 'string' AND p_snapshot->>'extraction_id' = p_extraction)
    ),
    false
  );
$$;

CREATE FUNCTION line_field_ready(
  p_field jsonb,
  p_value text,
  p_page integer,
  p_extraction text,
  p_page_count integer
) RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(
    p_field IS NOT NULL
    AND jsonb_typeof(p_field) = 'object'
    AND jsonb_typeof(p_field->'status') = 'string'
    AND p_field->>'status' IN ('automatic', 'verified', 'corrected')
    AND jsonb_integer(p_field->'field_version') IS NOT NULL
    AND COALESCE(btrim(p_value), '') <> ''
    AND p_page IS NOT NULL
    AND p_page_count IS NOT NULL
    AND p_page >= 1
    AND p_page <= p_page_count
    AND field_snapshot_matches(
      p_field->'snapshot',
      p_value,
      p_page,
      jsonb_integer(p_field->'field_version')::bigint,
      p_extraction
    ),
    false
  );
$$;

CREATE FUNCTION header_field_ready(p_field jsonb, p_value text, p_extraction text, p_page_count integer) RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT line_field_ready(
    p_field,
    p_value,
    jsonb_integer(p_field->'page'),
    p_extraction,
    p_page_count
  );
$$;

-- The page list is exactly 1..page_count, once each, and pdf_page_count agrees.
CREATE FUNCTION page_set_is_exact(p_pages jsonb, p_page_count integer, p_pdf_count jsonb) RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_item jsonb;
  v_seen integer[] := ARRAY[]::integer[];
  v_page integer;
BEGIN
  IF p_page_count IS NULL OR p_page_count < 1 THEN
    RETURN false;
  END IF;
  IF jsonb_integer(p_pdf_count) IS DISTINCT FROM p_page_count THEN
    RETURN false;
  END IF;
  IF p_pages IS NULL OR jsonb_typeof(p_pages) <> 'array' OR jsonb_array_length(p_pages) <> p_page_count THEN
    RETURN false;
  END IF;
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_pages)
  LOOP
    v_page := jsonb_integer(v_item);
    IF v_page IS NULL OR v_page < 1 OR v_page > p_page_count OR v_page = ANY (v_seen) THEN
      RETURN false;
    END IF;
    v_seen := array_append(v_seen, v_page);
  END LOOP;
  RETURN cardinality(v_seen) = p_page_count;
END;
$$;

-- Every customer is an importer until a shipment says otherwise.
CREATE FUNCTION element_review_ready(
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
) RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_applies boolean;
  v_page integer;
BEGIN
  v_applies := p_key IS DISTINCT FROM 'earliest_return_date';
  v_page := CASE
    WHEN p_state IN ('confirmed_absent', 'not_applicable', 'suggested_absent') THEN NULL
    ELSE p_page
  END;
  IF field_snapshot_matches(
    p_snapshot,
    element_normalized_value(p_state, p_text, p_value),
    v_page,
    p_field_version,
    p_extraction
  ) IS NOT TRUE THEN
    RETURN false;
  END IF;
  IF p_state = 'not_applicable' THEN
    RETURN v_applies IS NOT TRUE AND p_status = 'not_applicable';
  END IF;
  IF p_state = 'confirmed_absent' THEN
    RETURN v_applies IS TRUE AND p_status = 'confirmed_absent';
  END IF;
  IF p_state = 'unreadable' THEN
    RETURN false;
  END IF;
  IF p_state = 'present' THEN
    RETURN v_applies IS TRUE
      AND p_status IN ('automatic', 'verified', 'corrected')
      AND p_page IS NOT NULL
      AND p_page_count IS NOT NULL
      AND p_page >= 1
      AND p_page <= p_page_count;
  END IF;
  RETURN false;
END;
$$;

CREATE FUNCTION bump_changed_fields(p_current jsonb, p_fields text[]) RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_field text;
  v_next jsonb := COALESCE(p_current, '{}'::jsonb);
BEGIN
  IF p_fields IS NULL THEN
    RETURN v_next;
  END IF;
  FOREACH v_field IN ARRAY p_fields LOOP
    IF v_field IS NULL OR v_field = '' THEN
      CONTINUE;
    END IF;
    v_next := jsonb_set(
      v_next,
      ARRAY[v_field, 'field_version'],
      to_jsonb(COALESCE((v_next->v_field->>'field_version')::bigint, 0) + 1),
      true
    );
  END LOOP;
  RETURN v_next;
END;
$$;

-- Null means the lineage was not recorded. Never invent an empty list.
CREATE FUNCTION text_array_or_unknown(p_value jsonb) RETURNS text[]
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_value IS NULL OR jsonb_typeof(p_value) = 'null' OR jsonb_typeof(p_value) <> 'array' THEN NULL
    ELSE ARRAY(SELECT jsonb_array_elements_text(p_value))
  END;
$$;

-- ---------------------------------------------------------------------------
-- Backfill. A status of automatic or ungrounded is used only when the current
-- field still matches its ElementValueOrigin on an extract-v1 invoice.
-- A field changed after that origin starts as needs_reground.
-- An unreadable element is never automatic. Grounded flags are not rewritten.
-- Line fields are needs_reground. The line-level grounded flag is not an input.
-- ---------------------------------------------------------------------------

UPDATE "ElementValue" e
SET verification_status = CASE
      WHEN e.state = 'unreadable' THEN 'needs_reground'
      WHEN EXISTS (
        SELECT 1
        FROM "ElementValueOrigin" o
        WHERE o.customer_id = e.customer_id
          AND o.invoice_id = e.invoice_id
          AND o.element_key = e.element_key
          AND o.state IS NOT DISTINCT FROM e.state
          AND o.text IS NOT DISTINCT FROM e.text
          AND o.value IS NOT DISTINCT FROM e.value
          AND o.page IS NOT DISTINCT FROM e.page
      ) THEN element_backfill_status(i.extraction_record->>'extraction_policy', e.grounded)
      ELSE 'needs_reground'
    END,
    field_version = 1,
    verification_snapshot = jsonb_build_object(
      'value', element_normalized_value(e.state, e.text, e.value),
      'page', CASE WHEN e.page IS NULL THEN 'null'::jsonb ELSE to_jsonb(e.page) END,
      'field_version', 1,
      'extraction_id', i.extraction_record->>'extraction_id'
    )
FROM "Invoice" i
WHERE i.id = e.invoice_id
  AND i.customer_id = e.customer_id;

UPDATE "ChargeLine" l
SET field_verification = jsonb_build_object(
  'container', field_verification(NULL, l.container, l.container_page, i.extraction_record->>'extraction_id'),
  'charge', field_verification(NULL, l.charge, NULL, i.extraction_record->>'extraction_id'),
  'charged_from', field_verification(NULL, l.charged_from::text, l.from_page, i.extraction_record->>'extraction_id'),
  'charged_to', field_verification(NULL, l.charged_to::text, l.to_page, i.extraction_record->>'extraction_id'),
  'days', field_verification(NULL, l.days::text, l.days_page, i.extraction_record->>'extraction_id'),
  'rate', field_verification(NULL, money_text(l.rate), l.rate_page, i.extraction_record->>'extraction_id'),
  'amount', field_verification(NULL, money_text(l.amount), l.amount_page, i.extraction_record->>'extraction_id')
)
FROM "Invoice" i
WHERE i.id = l.invoice_id;

UPDATE "Invoice"
SET header_verification = jsonb_build_object(
  'invoice_number', field_verification(NULL, invoice_number, NULL, extraction_record->>'extraction_id'),
  'billing_party', field_verification(NULL, billing_party, NULL, extraction_record->>'extraction_id'),
  'billed_party', field_verification(NULL, billed_party, NULL, extraction_record->>'extraction_id'),
  'currency', field_verification(NULL, currency, NULL, extraction_record->>'extraction_id')
);

-- ---------------------------------------------------------------------------
-- Picks, acknowledgements, authorization history
-- ---------------------------------------------------------------------------

CREATE TABLE "ElementConflictPick" (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  element_key text NOT NULL,
  page integer NOT NULL,
  value text NOT NULL,
  picked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (page >= 1),
  CHECK (char_length(value) BETWEEN 1 AND 2000),
  UNIQUE (invoice_id, element_key),
  FOREIGN KEY (invoice_id, customer_id) REFERENCES "Invoice"(id, customer_id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX "ElementConflictPick_customer_id_idx" ON "ElementConflictPick"(customer_id);

CREATE TABLE "PageAcknowledgement" (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  extraction_id uuid NOT NULL,
  reviewer_sub text NOT NULL,
  page integer NOT NULL,
  acknowledged_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (page >= 1),
  CHECK (char_length(reviewer_sub) BETWEEN 1 AND 200),
  UNIQUE (extraction_id, reviewer_sub, page),
  FOREIGN KEY (invoice_id, customer_id) REFERENCES "Invoice"(id, customer_id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX "PageAcknowledgement_customer_id_idx" ON "PageAcknowledgement"(customer_id);
CREATE INDEX "PageAcknowledgement_invoice_id_idx" ON "PageAcknowledgement"(invoice_id);

CREATE TABLE "FindingAuthorization" (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  finding_status_id uuid NOT NULL,
  authorized_run_id uuid NOT NULL,
  authorized_finding_id uuid NOT NULL,
  authorized_convention text NOT NULL,
  authorized_amount numeric(12, 2),
  authorized_currency varchar(3),
  authorized_claim jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (finding_status_id, customer_id) REFERENCES "FindingStatus"(id, customer_id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX "FindingAuthorization_customer_id_idx" ON "FindingAuthorization"(customer_id);
CREATE INDEX "FindingAuthorization_finding_status_id_idx" ON "FindingAuthorization"(finding_status_id);

CREATE FUNCTION element_conflicts_immutable() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.element_conflicts IS DISTINCT FROM OLD.element_conflicts THEN
    RAISE EXCEPTION 'A stored conflict cannot be changed.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER element_conflicts_immutable
  BEFORE UPDATE ON "Invoice"
  FOR EACH ROW EXECUTE FUNCTION element_conflicts_immutable();

CREATE FUNCTION conflict_pick_immutable() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'A conflict pick cannot be changed.';
END;
$$;

CREATE TRIGGER conflict_pick_immutable
  BEFORE UPDATE OR DELETE ON "ElementConflictPick"
  FOR EACH ROW EXECUTE FUNCTION conflict_pick_immutable();

CREATE FUNCTION finding_authorization_immutable() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'An authorization decision cannot be changed.';
END;
$$;

CREATE TRIGGER finding_authorization_immutable
  BEFORE UPDATE OR DELETE ON "FindingAuthorization"
  FOR EACH ROW EXECUTE FUNCTION finding_authorization_immutable();

-- ---------------------------------------------------------------------------
-- Version triggers keep the original grounding and the new charge page.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION element_value_before_update() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.element_key IS DISTINCT FROM OLD.element_key
     OR NEW.customer_id IS DISTINCT FROM OLD.customer_id OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id THEN
    RAISE EXCEPTION 'An element identity cannot change.';
  END IF;
  IF NEW.grounded IS DISTINCT FROM OLD.grounded THEN
    RAISE EXCEPTION 'The original grounding cannot be rewritten.';
  END IF;
  IF NEW.state IS NOT DISTINCT FROM OLD.state
     AND NEW.text IS NOT DISTINCT FROM OLD.text
     AND NEW.value IS NOT DISTINCT FROM OLD.value
     AND NEW.page IS NOT DISTINCT FROM OLD.page
     AND NEW.verification_status IS NOT DISTINCT FROM OLD.verification_status
     AND NEW.field_version IS NOT DISTINCT FROM OLD.field_version
     AND NEW.verification_snapshot IS NOT DISTINCT FROM OLD.verification_snapshot THEN
    RETURN NEW;
  END IF;
  IF NEW.since_revision <= OLD.since_revision THEN
    RAISE EXCEPTION 'A version needs a later revision.';
  END IF;
  INSERT INTO "ElementValueVersion" (
    element_value_id, customer_id, invoice_id, element_key, state, text, value, page, grounded,
    region_x, region_y, region_w, region_h, effective_from, effective_to,
    verification_status, field_version, verification_snapshot
  ) VALUES (
    OLD.id, OLD.customer_id, OLD.invoice_id, OLD.element_key, OLD.state, OLD.text, OLD.value, OLD.page, OLD.grounded,
    OLD.region_x, OLD.region_y, OLD.region_w, OLD.region_h, OLD.since_revision, NEW.since_revision,
    OLD.verification_status, OLD.field_version, OLD.verification_snapshot
  );
  UPDATE "Invoice"
  SET review_revision = NEW.since_revision
  WHERE id = NEW.invoice_id
    AND customer_id = NEW.customer_id
    AND review_revision < NEW.since_revision;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION charge_line_before_update() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.line_id IS DISTINCT FROM OLD.line_id
     OR NEW.customer_id IS DISTINCT FROM OLD.customer_id OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id THEN
    RAISE EXCEPTION 'A charge line identity cannot change.';
  END IF;
  IF NEW.grounded IS DISTINCT FROM OLD.grounded
     OR NEW.container_grounded IS DISTINCT FROM OLD.container_grounded
     OR NEW.charge_grounded IS DISTINCT FROM OLD.charge_grounded
     OR NEW.from_grounded IS DISTINCT FROM OLD.from_grounded
     OR NEW.to_grounded IS DISTINCT FROM OLD.to_grounded
     OR NEW.days_grounded IS DISTINCT FROM OLD.days_grounded
     OR NEW.rate_grounded IS DISTINCT FROM OLD.rate_grounded
     OR NEW.amount_grounded IS DISTINCT FROM OLD.amount_grounded THEN
    RAISE EXCEPTION 'The original grounding cannot be rewritten.';
  END IF;
  IF NEW.occurrence_ids IS DISTINCT FROM OLD.occurrence_ids
     OR NEW.predecessor_line_ids IS DISTINCT FROM OLD.predecessor_line_ids THEN
    RAISE EXCEPTION 'Lineage cannot be rewritten.';
  END IF;
  IF NEW.container IS NOT DISTINCT FROM OLD.container
     AND NEW.charge IS NOT DISTINCT FROM OLD.charge
     AND NEW.charged_from IS NOT DISTINCT FROM OLD.charged_from
     AND NEW.charged_to IS NOT DISTINCT FROM OLD.charged_to
     AND NEW.days IS NOT DISTINCT FROM OLD.days
     AND NEW.rate IS NOT DISTINCT FROM OLD.rate
     AND NEW.amount IS NOT DISTINCT FROM OLD.amount
     AND NEW.currency IS NOT DISTINCT FROM OLD.currency
     AND NEW.retired IS NOT DISTINCT FROM OLD.retired
     AND NEW.container_page IS NOT DISTINCT FROM OLD.container_page
     AND NEW.charge_page IS NOT DISTINCT FROM OLD.charge_page
     AND NEW.from_page IS NOT DISTINCT FROM OLD.from_page
     AND NEW.to_page IS NOT DISTINCT FROM OLD.to_page
     AND NEW.days_page IS NOT DISTINCT FROM OLD.days_page
     AND NEW.rate_page IS NOT DISTINCT FROM OLD.rate_page
     AND NEW.amount_page IS NOT DISTINCT FROM OLD.amount_page
     AND NEW.field_verification IS NOT DISTINCT FROM OLD.field_verification THEN
    RETURN NEW;
  END IF;
  IF NEW.since_revision <= OLD.since_revision THEN
    RAISE EXCEPTION 'A version needs a later revision.';
  END IF;
  INSERT INTO "ChargeLineVersion" (
    charge_line_id, customer_id, invoice_id, line_id, container, charge, charged_from, charged_to,
    days, rate, amount, currency, grounded, container_page, from_page, to_page, days_page, rate_page,
    amount_page, retired, effective_from, effective_to, charge_page, field_verification
  ) VALUES (
    OLD.id, OLD.customer_id, OLD.invoice_id, OLD.line_id, OLD.container, OLD.charge, OLD.charged_from, OLD.charged_to,
    OLD.days, OLD.rate, OLD.amount, OLD.currency, OLD.grounded, OLD.container_page, OLD.from_page, OLD.to_page,
    OLD.days_page, OLD.rate_page, OLD.amount_page, OLD.retired, OLD.since_revision, NEW.since_revision,
    OLD.charge_page, OLD.field_verification
  );
  UPDATE "Invoice"
  SET review_revision = NEW.since_revision
  WHERE id = NEW.invoice_id
    AND customer_id = NEW.customer_id
    AND review_revision < NEW.since_revision;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Controlled functions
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
BEGIN
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'The extraction payload is missing.';
  END IF;
  v_extraction := CASE
    WHEN p_payload->'extraction_record' IS NULL OR p_payload->'extraction_record' = 'null'::jsonb THEN NULL
    ELSE NULLIF(p_payload->'extraction_record'->>'extraction_id', '')
  END;
  INSERT INTO "Invoice" (
    customer_id, document_id, invoice_number, billing_party, billed_party, currency,
    invoice_date, due_date, page_count, unresolved, extraction_record, element_conflicts, header_verification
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
    '{}'::jsonb
  ) RETURNING id INTO v_invoice;

  UPDATE "Invoice"
  SET header_verification = jsonb_build_object(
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
  )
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
      element_stored_status(v_state, v_grounded),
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
      jsonb_build_object(
        'container', field_verification((v_item->'field_grounded'->>'container')::boolean, v_item->>'container', NULLIF(v_item->>'container_page', '')::integer, v_extraction),
        'charge', field_verification((v_item->'field_grounded'->>'charge')::boolean, v_item->>'charge', NULLIF(v_item->>'charge_page', '')::integer, v_extraction),
        'charged_from', field_verification((v_item->'field_grounded'->>'charged_from')::boolean, v_item->>'charged_from', NULLIF(v_item->>'from_page', '')::integer, v_extraction),
        'charged_to', field_verification((v_item->'field_grounded'->>'charged_to')::boolean, v_item->>'charged_to', NULLIF(v_item->>'to_page', '')::integer, v_extraction),
        'days', field_verification((v_item->'field_grounded'->>'days')::boolean, v_item->>'days', NULLIF(v_item->>'days_page', '')::integer, v_extraction),
        'rate', field_verification((v_item->'field_grounded'->>'rate')::boolean, money_text((v_item->>'rate')::numeric), NULLIF(v_item->>'rate_page', '')::integer, v_extraction),
        'amount', field_verification((v_item->'field_grounded'->>'amount')::boolean, money_text((v_item->>'amount')::numeric), NULLIF(v_item->>'amount_page', '')::integer, v_extraction)
      )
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

DROP FUNCTION record_element_state(uuid, uuid, bigint, text, text, text, text, integer, text, text);

CREATE FUNCTION record_element_state(
  p_customer uuid,
  p_invoice uuid,
  p_expected bigint,
  p_key text,
  p_state text,
  p_text text,
  p_value text,
  p_page integer,
  p_actor text,
  p_at text,
  p_pick jsonb DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_revision bigint;
  v_next bigint;
  v_hash text;
  v_actor text;
  v_old_state text;
  v_old_text text;
  v_old_value text;
  v_old_page integer;
  v_changed boolean;
  v_picked boolean;
  v_payload jsonb;
  v_extraction text;
BEGIN
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  SELECT i.review_revision, d.sha256, i.extraction_record->>'extraction_id'
    INTO v_revision, v_hash, v_extraction
  FROM "Invoice" i
  JOIN "Document" d ON d.id = i.document_id AND d.customer_id = i.customer_id
  WHERE i.id = p_invoice AND i.customer_id = p_customer
  FOR UPDATE OF i;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That invoice was not found.';
  END IF;
  IF v_revision IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'This invoice changed. Reload it and try again.';
  END IF;
  v_actor := btrim(p_actor);
  IF v_actor IS NULL OR v_actor = '' THEN
    RAISE EXCEPTION 'A review needs a name.';
  END IF;
  SELECT state, text, value, page
    INTO v_old_state, v_old_text, v_old_value, v_old_page
  FROM "ElementValue"
  WHERE invoice_id = p_invoice AND customer_id = p_customer AND element_key = p_key
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That element was not found.';
  END IF;
  v_picked := p_pick IS NOT NULL AND p_pick <> 'null'::jsonb;
  IF v_picked THEN
    IF jsonb_typeof(p_pick) IS DISTINCT FROM 'object'
       OR jsonb_integer(p_pick->'page') IS NULL
       OR jsonb_typeof(p_pick->'value') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'That conflict candidate is not on the invoice.';
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM "Invoice" i
      CROSS JOIN LATERAL jsonb_array_elements(i.element_conflicts) AS conflict
      CROSS JOIN LATERAL jsonb_array_elements(conflict->'values') AS sighting
      WHERE i.id = p_invoice
        AND conflict->>'key' = p_key
        AND jsonb_integer(sighting->'page') = jsonb_integer(p_pick->'page')
        AND sighting->>'text' = p_pick->>'value'
    ) THEN
      RAISE EXCEPTION 'That conflict candidate is not on the invoice.';
    END IF;
    IF p_text IS DISTINCT FROM p_pick->>'value'
       OR p_page IS DISTINCT FROM jsonb_integer(p_pick->'page') THEN
      RAISE EXCEPTION 'A conflict pick has to be the saved text and page.';
    END IF;
    IF EXISTS (
      SELECT 1 FROM "ElementConflictPick"
      WHERE invoice_id = p_invoice AND element_key = p_key
    ) THEN
      RAISE EXCEPTION 'That conflict was already picked.';
    END IF;
  END IF;
  v_changed := v_old_state IS DISTINCT FROM p_state
    OR v_old_text IS DISTINCT FROM p_text
    OR v_old_value IS DISTINCT FROM p_value
    OR v_old_page IS DISTINCT FROM p_page;
  v_next := v_revision + 1;
  IF v_changed OR v_picked THEN
    IF v_changed THEN
      UPDATE "ElementValue"
      SET state = p_state,
          text = p_text,
          value = p_value,
          page = p_page,
          since_revision = v_next,
          field_version = field_version + 1,
          verification_status = CASE
            WHEN p_state = 'confirmed_absent' THEN 'confirmed_absent'
            WHEN p_state = 'not_applicable' THEN 'not_applicable'
            ELSE verification_status
          END,
          verification_snapshot = CASE
            WHEN p_state IN ('confirmed_absent', 'not_applicable') THEN jsonb_build_object(
              'value', p_state,
              'page', 'null'::jsonb,
              'field_version', field_version + 1,
              'extraction_id', v_extraction
            )
            ELSE verification_snapshot
          END
      WHERE invoice_id = p_invoice AND customer_id = p_customer AND element_key = p_key;
    END IF;
    IF v_picked THEN
      INSERT INTO "ElementConflictPick" (customer_id, invoice_id, element_key, page, value)
      VALUES (p_customer, p_invoice, p_key, (p_pick->>'page')::integer, p_pick->>'value');
    END IF;
    UPDATE "Invoice" SET review_revision = v_next WHERE id = p_invoice;
    UPDATE "Customer" SET eligibility_revision = eligibility_revision + 1 WHERE id = p_customer;
  END IF;
  v_payload := jsonb_build_object(
    'document_hash', v_hash,
    'element_key', p_key,
    'extracted_text', v_old_text,
    'outcome', p_state,
    'page', p_page,
    'decided_by', v_actor,
    'decided_at', p_at
  );
  IF p_text IS NOT NULL AND btrim(p_text) <> '' THEN
    v_payload := v_payload || jsonb_build_object('text', p_text);
  END IF;
  IF p_value IS NOT NULL AND btrim(p_value) <> '' THEN
    v_payload := v_payload || jsonb_build_object('value', p_value);
  END IF;
  IF v_picked THEN
    v_payload := v_payload || jsonb_build_object('conflict_pick', p_pick);
  END IF;
  INSERT INTO "AuditEvent" (customer_id, at, actor, action, payload)
  VALUES (p_customer, p_at::timestamptz, v_actor, 'review_decision', v_payload);
END;
$$;

CREATE OR REPLACE FUNCTION apply_line_edits(p_customer uuid, p_edits jsonb) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_item jsonb;
  v_merged jsonb := '{}'::jsonb;
  v_key text;
  v_invoice uuid;
  v_expected bigint;
  v_revision bigint;
  v_next bigint;
  v_suffix integer;
  v_new_id text;
  v_affected uuid[] := ARRAY[]::uuid[];
  v_changed uuid[] := ARRAY[]::uuid[];
  v_id uuid;
  v_diff boolean;
  v_stale boolean;
  v_money boolean;
  v_seen boolean;
  v_notes jsonb := '[]'::jsonb;
  v_extraction text;
BEGIN
  IF p_edits IS NULL OR jsonb_typeof(p_edits) <> 'object' THEN
    RAISE EXCEPTION 'Line edits are missing.';
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;

  FOR v_item IN
    SELECT value FROM jsonb_array_elements(COALESCE(p_edits->'updates', '[]'::jsonb))
    UNION ALL
    SELECT value FROM jsonb_array_elements(COALESCE(p_edits->'retire', '[]'::jsonb))
    UNION ALL
    SELECT value FROM jsonb_array_elements(COALESCE(p_edits->'insert', '[]'::jsonb))
  LOOP
    v_invoice := (v_item->>'invoice_id')::uuid;
    v_seen := false;
    IF v_affected IS NOT NULL THEN
      FOREACH v_id IN ARRAY v_affected LOOP
        IF v_id = v_invoice THEN
          v_seen := true;
        END IF;
      END LOOP;
    END IF;
    IF NOT v_seen THEN
      v_affected := array_append(v_affected, v_invoice);
    END IF;
  END LOOP;

  IF cardinality(v_affected) = 0 THEN
    RAISE EXCEPTION 'Line edits are missing.';
  END IF;

  PERFORM 1
  FROM "Invoice"
  WHERE customer_id = p_customer AND id = ANY(v_affected)
  ORDER BY id
  FOR UPDATE;

  FOREACH v_invoice IN ARRAY v_affected LOOP
    SELECT review_revision INTO v_revision
    FROM "Invoice"
    WHERE id = v_invoice AND customer_id = p_customer;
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
    IF v_expected IS NULL OR v_expected IS DISTINCT FROM v_revision THEN
      RAISE EXCEPTION 'This invoice changed. Reload it and try again.';
    END IF;
  END LOOP;

  PERFORM 1
  FROM "FindingStatus"
  WHERE customer_id = p_customer AND invoice_id = ANY(v_affected)
  ORDER BY id
  FOR UPDATE;

  FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_edits->'updates', '[]'::jsonb))
  LOOP
    v_key := (v_item->>'invoice_id') || ':' || (v_item->>'line_id');
    v_merged := jsonb_set(v_merged, ARRAY[v_key], COALESCE(v_merged->v_key, '{}'::jsonb) || v_item, true);
  END LOOP;

  PERFORM 1
  FROM "ChargeAllocation" a
  JOIN "ChargeLine" l ON l.id = a.charge_line_id AND l.customer_id = a.customer_id
  WHERE a.customer_id = p_customer
    AND a.stale = false
    AND (v_merged ? (l.invoice_id::text || ':' || l.line_id))
    AND (
      (v_merged->(l.invoice_id::text || ':' || l.line_id)) ? 'container'
      OR (v_merged->(l.invoice_id::text || ':' || l.line_id)) ? 'charge'
      OR (v_merged->(l.invoice_id::text || ':' || l.line_id)) ? 'charged_from'
      OR (v_merged->(l.invoice_id::text || ':' || l.line_id)) ? 'charged_to'
    )
  ORDER BY a.id
  FOR UPDATE OF a;

  FOR v_key, v_item IN SELECT key, value FROM jsonb_each(v_merged)
  LOOP
    v_invoice := (v_item->>'invoice_id')::uuid;
    SELECT (item->>'review_revision')::bigint + 1 INTO v_next
    FROM jsonb_array_elements(COALESCE(p_edits->'expected', '[]'::jsonb)) AS item
    WHERE (item->>'invoice_id')::uuid = v_invoice;
    SELECT (
      (CASE WHEN v_item ? 'container' THEN v_item->>'container' ELSE container END) IS DISTINCT FROM container
      OR (CASE WHEN v_item ? 'charge' THEN v_item->>'charge' ELSE charge END) IS DISTINCT FROM charge
      OR (CASE WHEN v_item ? 'charged_from' THEN (v_item->>'charged_from')::date ELSE charged_from END) IS DISTINCT FROM charged_from
      OR (CASE WHEN v_item ? 'charged_to' THEN (v_item->>'charged_to')::date ELSE charged_to END) IS DISTINCT FROM charged_to
      OR (CASE WHEN v_item ? 'days' THEN (v_item->>'days')::integer ELSE days END) IS DISTINCT FROM days
      OR (CASE WHEN v_item ? 'rate' THEN (v_item->>'rate')::numeric ELSE rate END) IS DISTINCT FROM rate
      OR (CASE WHEN v_item ? 'amount' THEN (v_item->>'amount')::numeric ELSE amount END) IS DISTINCT FROM amount
      OR (CASE WHEN v_item ? 'currency' THEN v_item->>'currency' ELSE currency END) IS DISTINCT FROM currency
    ),
    (
      (v_item ? 'container' AND (v_item->>'container') IS DISTINCT FROM container)
      OR (v_item ? 'charge' AND (v_item->>'charge') IS DISTINCT FROM charge)
      OR (v_item ? 'charged_from' AND (v_item->>'charged_from')::date IS DISTINCT FROM charged_from)
      OR (v_item ? 'charged_to' AND (v_item->>'charged_to')::date IS DISTINCT FROM charged_to)
    ),
    (
      (v_item ? 'amount' AND (v_item->>'amount')::numeric IS DISTINCT FROM amount)
      OR (v_item ? 'rate' AND (v_item->>'rate')::numeric IS DISTINCT FROM rate)
      OR (v_item ? 'charged_from' AND (v_item->>'charged_from')::date IS DISTINCT FROM charged_from)
      OR (v_item ? 'charged_to' AND (v_item->>'charged_to')::date IS DISTINCT FROM charged_to)
    )
    INTO v_diff, v_stale, v_money
    FROM "ChargeLine"
    WHERE customer_id = p_customer
      AND invoice_id = v_invoice
      AND line_id = v_item->>'line_id'
      AND retired = false;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'That charge line was not found.';
    END IF;
    IF (
      SELECT (CASE WHEN v_item ? 'currency' THEN v_item->>'currency' ELSE l.currency END)
             IS DISTINCT FROM i.currency
      FROM "ChargeLine" l
      JOIN "Invoice" i ON i.id = l.invoice_id AND i.customer_id = l.customer_id
      WHERE l.customer_id = p_customer
        AND l.invoice_id = v_invoice
        AND l.line_id = v_item->>'line_id'
        AND l.retired = false
    ) IS NOT FALSE THEN
      RAISE EXCEPTION 'A line currency has to match the invoice currency.';
    END IF;
    IF v_diff THEN
      UPDATE "ChargeLine"
      SET container = CASE WHEN v_item ? 'container' THEN v_item->>'container' ELSE container END,
          charge = CASE WHEN v_item ? 'charge' THEN v_item->>'charge' ELSE charge END,
          charged_from = CASE WHEN v_item ? 'charged_from' THEN (v_item->>'charged_from')::date ELSE charged_from END,
          charged_to = CASE WHEN v_item ? 'charged_to' THEN (v_item->>'charged_to')::date ELSE charged_to END,
          days = CASE WHEN v_item ? 'days' THEN (v_item->>'days')::integer ELSE days END,
          rate = CASE WHEN v_item ? 'rate' THEN (v_item->>'rate')::numeric ELSE rate END,
          amount = CASE WHEN v_item ? 'amount' THEN (v_item->>'amount')::numeric ELSE amount END,
          currency = CASE WHEN v_item ? 'currency' THEN v_item->>'currency' ELSE currency END,
          since_revision = v_next,
          field_verification = bump_changed_fields(field_verification, ARRAY[
            CASE WHEN v_item ? 'container' AND (v_item->>'container') IS DISTINCT FROM container THEN 'container' END,
            CASE WHEN v_item ? 'charge' AND (v_item->>'charge') IS DISTINCT FROM charge THEN 'charge' END,
            CASE WHEN v_item ? 'charged_from' AND (v_item->>'charged_from')::date IS DISTINCT FROM charged_from THEN 'charged_from' END,
            CASE WHEN v_item ? 'charged_to' AND (v_item->>'charged_to')::date IS DISTINCT FROM charged_to THEN 'charged_to' END,
            CASE WHEN v_item ? 'days' AND (v_item->>'days')::integer IS DISTINCT FROM days THEN 'days' END,
            CASE WHEN v_item ? 'rate' AND (v_item->>'rate')::numeric IS DISTINCT FROM rate THEN 'rate' END,
            CASE WHEN v_item ? 'amount' AND (v_item->>'amount')::numeric IS DISTINCT FROM amount THEN 'amount' END
          ])
      WHERE customer_id = p_customer
        AND invoice_id = v_invoice
        AND line_id = v_item->>'line_id'
        AND retired = false;
      IF v_stale THEN
        UPDATE "ChargeAllocation" a
        SET stale = true
        FROM "ChargeLine" l
        WHERE a.charge_line_id = l.id
          AND a.customer_id = p_customer
          AND l.invoice_id = v_invoice
          AND l.line_id = v_item->>'line_id'
          AND a.stale = false;
      END IF;
      IF v_money THEN
        v_notes := v_notes || jsonb_build_array(jsonb_build_object('invoice_id', v_invoice, 'line_id', v_item->>'line_id'));
      END IF;
      v_seen := false;
      FOREACH v_id IN ARRAY v_changed LOOP
        IF v_id = v_invoice THEN
          v_seen := true;
        END IF;
      END LOOP;
      IF NOT v_seen THEN
        v_changed := array_append(v_changed, v_invoice);
      END IF;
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

  FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_edits->'retire', '[]'::jsonb))
  LOOP
    v_invoice := (v_item->>'invoice_id')::uuid;
    SELECT (item->>'review_revision')::bigint + 1 INTO v_next
    FROM jsonb_array_elements(COALESCE(p_edits->'expected', '[]'::jsonb)) AS item
    WHERE (item->>'invoice_id')::uuid = v_invoice;
    UPDATE "ChargeLine"
    SET retired = true, since_revision = v_next
    WHERE customer_id = p_customer
      AND invoice_id = v_invoice
      AND line_id = v_item->>'line_id'
      AND retired = false;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'That charge line was not found.';
    END IF;
    v_seen := false;
    FOREACH v_id IN ARRAY v_changed LOOP
      IF v_id = v_invoice THEN
        v_seen := true;
      END IF;
    END LOOP;
    IF NOT v_seen THEN
      v_changed := array_append(v_changed, v_invoice);
    END IF;
  END LOOP;

  FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_edits->'insert', '[]'::jsonb))
  LOOP
    v_invoice := (v_item->>'invoice_id')::uuid;
    SELECT (item->>'review_revision')::bigint + 1 INTO v_next
    FROM jsonb_array_elements(COALESCE(p_edits->'expected', '[]'::jsonb)) AS item
    WHERE (item->>'invoice_id')::uuid = v_invoice;
    SELECT extraction_record->>'extraction_id' INTO v_extraction FROM "Invoice" WHERE id = v_invoice;
    IF v_item->>'currency' IS DISTINCT FROM (
      SELECT currency FROM "Invoice" WHERE id = v_invoice AND customer_id = p_customer
    ) THEN
      RAISE EXCEPTION 'A line currency has to match the invoice currency.';
    END IF;
    SELECT COALESCE(MAX(substring(line_id FROM '^ln_([0-9]+)$')::integer), 0)
      INTO v_suffix
    FROM "ChargeLine"
    WHERE invoice_id = v_invoice;
    v_new_id := 'ln_' || (v_suffix + 1)::text;
    INSERT INTO "ChargeLine" (
      customer_id, invoice_id, line_id, container, charge, charged_from, charged_to,
      days, rate, amount, currency, grounded, container_page, charge_page, from_page, to_page, days_page,
      rate_page, amount_page, retired, since_revision, occurrence_ids, predecessor_line_ids, field_verification
    ) VALUES (
      p_customer,
      v_invoice,
      v_new_id,
      v_item->>'container',
      v_item->>'charge',
      (v_item->>'charged_from')::date,
      (v_item->>'charged_to')::date,
      (v_item->>'days')::integer,
      (v_item->>'rate')::numeric,
      (v_item->>'amount')::numeric,
      v_item->>'currency',
      NULL,
      NULLIF(v_item->>'container_page', '')::integer,
      NULLIF(v_item->>'charge_page', '')::integer,
      NULLIF(v_item->>'from_page', '')::integer,
      NULLIF(v_item->>'to_page', '')::integer,
      NULLIF(v_item->>'days_page', '')::integer,
      NULLIF(v_item->>'rate_page', '')::integer,
      NULLIF(v_item->>'amount_page', '')::integer,
      false,
      v_next,
      text_array_or_unknown(v_item->'occurrence_ids'),
      text_array_or_unknown(v_item->'predecessor_line_ids'),
      jsonb_build_object(
        'container', field_verification(NULL, v_item->>'container', NULLIF(v_item->>'container_page', '')::integer, v_extraction),
        'charge', field_verification(NULL, v_item->>'charge', NULLIF(v_item->>'charge_page', '')::integer, v_extraction),
        'charged_from', field_verification(NULL, v_item->>'charged_from', NULLIF(v_item->>'from_page', '')::integer, v_extraction),
        'charged_to', field_verification(NULL, v_item->>'charged_to', NULLIF(v_item->>'to_page', '')::integer, v_extraction),
        'days', field_verification(NULL, v_item->>'days', NULLIF(v_item->>'days_page', '')::integer, v_extraction),
        'rate', field_verification(NULL, money_text((v_item->>'rate')::numeric), NULLIF(v_item->>'rate_page', '')::integer, v_extraction),
        'amount', field_verification(NULL, money_text((v_item->>'amount')::numeric), NULLIF(v_item->>'amount_page', '')::integer, v_extraction)
      )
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
    v_seen := false;
    FOREACH v_id IN ARRAY v_changed LOOP
      IF v_id = v_invoice THEN
        v_seen := true;
      END IF;
    END LOOP;
    IF NOT v_seen THEN
      v_changed := array_append(v_changed, v_invoice);
    END IF;
  END LOOP;

  IF cardinality(v_changed) = 0 THEN
    RETURN;
  END IF;

  FOREACH v_invoice IN ARRAY v_changed LOOP
    UPDATE "Invoice"
    SET review_revision = (
      SELECT (item->>'review_revision')::bigint + 1
      FROM jsonb_array_elements(COALESCE(p_edits->'expected', '[]'::jsonb)) AS item
      WHERE (item->>'invoice_id')::uuid = v_invoice
    )
    WHERE id = v_invoice AND customer_id = p_customer;
    INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
    VALUES (
      p_customer,
      'review',
      'review_decision',
      jsonb_build_object('invoice_id', v_invoice, 'outcome', 'edited')
    );
  END LOOP;
  UPDATE "Customer" SET eligibility_revision = eligibility_revision + 1 WHERE id = p_customer;
END;
$$;

CREATE OR REPLACE FUNCTION set_finding_authorization(
  p_customer uuid,
  p_status uuid,
  p_run uuid,
  p_finding uuid,
  p_convention text,
  p_amount numeric,
  p_currency text,
  p_claim jsonb
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_invoice uuid;
  v_run uuid;
  v_finding uuid;
  v_convention text;
  v_amount numeric;
  v_currency text;
  v_claim jsonb;
BEGIN
  -- p_convention, p_amount, p_currency, and p_claim are ignored.
  -- The stored finding is the only source of the amount, the currency, and the claim.
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  SELECT invoice_id INTO v_invoice
  FROM "FindingStatus"
  WHERE id = p_status AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That finding status was not found.';
  END IF;
  v_run := assert_fresh_rules_run(p_customer, p_run, 'Run the checks again first', p_status);
  PERFORM 1 FROM "Invoice" WHERE id = v_invoice AND customer_id = p_customer FOR UPDATE;
  PERFORM 1 FROM "FindingStatus" WHERE id = p_status AND customer_id = p_customer FOR UPDATE;
  SELECT id, convention, disputable_amount, currency,
         jsonb_build_object(
           'line_ids', line_ids,
           'evidence', evidence,
           'expected', expected,
           'actual', actual,
           'contract_version_id', contract_version_id,
           'time_limit', time_limit,
           'file_by', file_by
         )
    INTO v_finding, v_convention, v_amount, v_currency, v_claim
  FROM "Finding"
  WHERE id = p_finding
    AND customer_id = p_customer
    AND processing_run_id = v_run
    AND finding_status_id = p_status;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That finding is not in the latest checks.';
  END IF;
  UPDATE "FindingStatus"
  SET authorized_run_id = v_run,
      authorized_finding_id = v_finding,
      authorized_convention = v_convention,
      authorized_amount = v_amount,
      authorized_currency = v_currency,
      authorized_claim = v_claim
  WHERE id = p_status AND customer_id = p_customer;
  INSERT INTO "FindingAuthorization" (
    customer_id, finding_status_id, authorized_run_id, authorized_finding_id,
    authorized_convention, authorized_amount, authorized_currency, authorized_claim
  ) VALUES (
    p_customer, p_status, v_run, v_finding, v_convention, v_amount, v_currency, v_claim
  );
END;
$$;

CREATE FUNCTION acknowledge_invoice_page(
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
  v_pages jsonb;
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
    extraction_record->'page_set'->'pages'
    INTO v_extraction, v_pages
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
  IF p_page IS NULL OR p_page < 1 THEN
    RAISE EXCEPTION 'That page is not in this extraction.';
  END IF;
  IF jsonb_typeof(v_pages) IS DISTINCT FROM 'array'
     OR NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(v_pages) AS item
       WHERE jsonb_typeof(item) = 'number' AND (item::text)::integer = p_page
     ) THEN
    RAISE EXCEPTION 'That page is not in this extraction.';
  END IF;
  INSERT INTO "PageAcknowledgement" (customer_id, invoice_id, extraction_id, reviewer_sub, page)
  VALUES (p_customer, p_invoice, v_extraction, v_reviewer, p_page);
END;
$$;

CREATE FUNCTION invoice_review_ready(p_invoice uuid, p_reviewer text) RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_invoice "Invoice"%ROWTYPE;
  v_extraction text;
  v_pages jsonb;
  v_page jsonb;
  v_key text;
  v_element "ElementValue"%ROWTYPE;
  v_line "ChargeLine"%ROWTYPE;
  v_live integer := 0;
  v_keys text[] := ARRAY[
    'bl_number', 'container_number', 'port_of_discharge', 'billed_party_basis',
    'invoice_date', 'invoice_due_date', 'free_time_days', 'free_time_start', 'free_time_end',
    'container_availability_date', 'earliest_return_date', 'charged_dates', 'total_due',
    'applicable_rule', 'rates', 'dispute_contact', 'dispute_info_link', 'dispute_timeframes',
    'cert_rules_compliance', 'cert_no_contribution'
  ];
BEGIN
  SELECT * INTO v_invoice FROM "Invoice" WHERE id = p_invoice;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF v_invoice.unresolved IS NULL
     OR jsonb_typeof(v_invoice.unresolved) <> 'array'
     OR jsonb_array_length(v_invoice.unresolved) <> 0 THEN
    RETURN false;
  END IF;
  v_extraction := v_invoice.extraction_record->>'extraction_id';
  IF v_invoice.extraction_record IS NULL
     OR v_invoice.extraction_record->>'extraction_policy' IS DISTINCT FROM 'extract-v1'
     OR v_extraction IS NULL
     OR v_extraction !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR v_invoice.extraction_record->'page_set'->>'complete' IS DISTINCT FROM 'true' THEN
    RETURN false;
  END IF;
  v_pages := v_invoice.extraction_record->'page_set'->'pages';
  IF page_set_is_exact(v_pages, v_invoice.page_count, v_invoice.extraction_record->'page_set'->'pdf_page_count') IS NOT TRUE THEN
    RETURN false;
  END IF;
  FOR v_page IN SELECT value FROM jsonb_array_elements(v_pages)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM "PageAcknowledgement" a
      WHERE a.invoice_id = p_invoice
        AND a.extraction_id = v_extraction::uuid
        AND a.reviewer_sub = p_reviewer
        AND a.page = jsonb_integer(v_page)
    ) THEN
      RETURN false;
    END IF;
  END LOOP;
  IF header_field_ready(v_invoice.header_verification->'invoice_number', v_invoice.invoice_number, v_extraction, v_invoice.page_count) IS NOT TRUE
     OR header_field_ready(v_invoice.header_verification->'billing_party', v_invoice.billing_party, v_extraction, v_invoice.page_count) IS NOT TRUE
     OR header_field_ready(v_invoice.header_verification->'billed_party', v_invoice.billed_party, v_extraction, v_invoice.page_count) IS NOT TRUE
     OR header_field_ready(v_invoice.header_verification->'currency', v_invoice.currency, v_extraction, v_invoice.page_count) IS NOT TRUE THEN
    RETURN false;
  END IF;
  FOREACH v_key IN ARRAY v_keys LOOP
    SELECT * INTO v_element
    FROM "ElementValue"
    WHERE invoice_id = p_invoice AND element_key = v_key;
    IF NOT FOUND THEN
      RETURN false;
    END IF;
    IF element_review_ready(
      v_element.element_key,
      v_element.state,
      v_element.text,
      v_element.value,
      v_element.page,
      v_element.verification_status,
      v_element.field_version,
      v_element.verification_snapshot,
      v_extraction,
      v_invoice.page_count
    ) IS NOT TRUE THEN
      RETURN false;
    END IF;
  END LOOP;
  FOR v_line IN
    SELECT * FROM "ChargeLine"
    WHERE invoice_id = p_invoice AND retired = false
  LOOP
    v_live := v_live + 1;
    IF v_line.currency IS DISTINCT FROM v_invoice.currency
       OR line_field_ready(v_line.field_verification->'container', v_line.container, v_line.container_page, v_extraction, v_invoice.page_count) IS NOT TRUE
       OR line_field_ready(v_line.field_verification->'charge', v_line.charge, v_line.charge_page, v_extraction, v_invoice.page_count) IS NOT TRUE
       OR line_field_ready(v_line.field_verification->'charged_from', v_line.charged_from::text, v_line.from_page, v_extraction, v_invoice.page_count) IS NOT TRUE
       OR line_field_ready(v_line.field_verification->'charged_to', v_line.charged_to::text, v_line.to_page, v_extraction, v_invoice.page_count) IS NOT TRUE
       OR line_field_ready(v_line.field_verification->'days', v_line.days::text, v_line.days_page, v_extraction, v_invoice.page_count) IS NOT TRUE
       OR line_field_ready(v_line.field_verification->'rate', money_text(v_line.rate), v_line.rate_page, v_extraction, v_invoice.page_count) IS NOT TRUE
       OR line_field_ready(v_line.field_verification->'amount', money_text(v_line.amount), v_line.amount_page, v_extraction, v_invoice.page_count) IS NOT TRUE THEN
      RETURN false;
    END IF;
  END LOOP;
  IF v_live < 1 THEN
    RETURN false;
  END IF;
  IF v_invoice.element_conflicts IS NOT NULL AND jsonb_typeof(v_invoice.element_conflicts) = 'array' THEN
    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements(v_invoice.element_conflicts) AS conflict
      WHERE jsonb_typeof(conflict) IS DISTINCT FROM 'object'
         OR jsonb_typeof(conflict->'values') IS DISTINCT FROM 'array'
         OR NOT EXISTS (
        SELECT 1
        FROM "ElementConflictPick" pick
        CROSS JOIN LATERAL jsonb_array_elements(conflict->'values') AS sighting
        WHERE pick.invoice_id = p_invoice
          AND pick.element_key = conflict->>'key'
          AND jsonb_typeof(sighting) = 'object'
          AND pick.page = jsonb_integer(sighting->'page')
          AND jsonb_typeof(sighting->'text') = 'string'
          AND pick.value = sighting->>'text'
      )
    ) THEN
      RETURN false;
    END IF;
  END IF;
  RETURN true;
END;
$$;

-- The database guarantees that an approval is inserted only by approve_invoice,
-- and only when invoice_review_ready returns true. It cannot prove that a person
-- looked at the PDF. Every staff member connects as dd_app, and the reviewer id
-- is a value the application sends.
CREATE FUNCTION approve_invoice(p_customer uuid, p_invoice uuid, p_reviewer text) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_hash text;
  v_revision bigint;
  v_reviewer text;
BEGIN
  RAISE EXCEPTION 'Approval is paused while review checks are updated.';
  v_reviewer := btrim(p_reviewer);
  IF v_reviewer IS NULL OR v_reviewer = '' THEN
    RAISE EXCEPTION 'A review needs a name.';
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  SELECT d.sha256, i.review_revision INTO v_hash, v_revision
  FROM "Invoice" i
  JOIN "Document" d ON d.id = i.document_id AND d.customer_id = i.customer_id
  WHERE i.id = p_invoice AND i.customer_id = p_customer
  FOR UPDATE OF i;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That invoice was not found.';
  END IF;
  IF invoice_review_ready(p_invoice, v_reviewer) IS NOT TRUE THEN
    RAISE EXCEPTION 'This invoice is not ready for approval.';
  END IF;
  UPDATE "Invoice"
  SET approved_revision = v_revision,
      approved_by = v_reviewer,
      approved_at = clock_timestamp()
  WHERE id = p_invoice AND customer_id = p_customer;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (
    p_customer,
    v_reviewer,
    'review_decision',
    jsonb_build_object(
      'document_hash', v_hash,
      'element_key', 'charge_lines',
      'extracted_text', NULL,
      'outcome', 'approved',
      'page', NULL,
      'decided_by', v_reviewer,
      'decided_at', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'review_policy', 'review-v1',
      'invoice_id', p_invoice
    )
  );
END;
$$;

COMMENT ON FUNCTION approve_invoice(uuid, uuid, text) IS
  'The database guarantees that an approval is inserted only by approve_invoice, and only when invoice_review_ready returns true. It cannot prove that a person looked at the PDF. Every staff member connects as dd_app, and the reviewer id is a value the application sends.';

-- Current approval is the stored revision plus a review-v1 event. A later correction clears it.
CREATE OR REPLACE FUNCTION invoice_is_approved(customer uuid, invoice uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM "Invoice" i
    JOIN "Document" d ON d.id = i.document_id AND d.customer_id = i.customer_id
    WHERE i.id = invoice
      AND i.customer_id = customer
      AND i.approved_revision IS NOT NULL
      AND i.approved_revision = i.review_revision
      AND EXISTS (
        SELECT 1
        FROM "AuditEvent" e
        WHERE e.customer_id = i.customer_id
          AND e.action = 'review_decision'
          AND e.payload->>'document_hash' = d.sha256
          AND e.payload->>'outcome' = 'approved'
          AND e.payload->>'review_policy' = 'review-v1'
          AND (
            NOT (e.payload ? 'invoice_id')
            OR e.payload->>'invoice_id' IS NULL
            OR e.payload->>'invoice_id' = i.id::text
          )
      )
  );
$$;

CREATE OR REPLACE FUNCTION review_v1_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_owner text;
BEGIN
  IF NEW.action = 'review_decision' AND NEW.payload->>'review_policy' = 'review-v1' THEN
    SELECT r.rolname INTO v_owner
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_roles r ON r.oid = p.proowner
    WHERE n.nspname = 'public' AND p.proname = 'approve_invoice';
    IF current_user IS DISTINCT FROM v_owner THEN
      RAISE EXCEPTION 'A review-v1 approval is recorded only by approve_invoice.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Grants. Owner-only columns stay off dd_app for INSERT and UPDATE.
-- ---------------------------------------------------------------------------

REVOKE INSERT, UPDATE ON TABLE "FindingStatus" FROM dd_app;
GRANT INSERT (customer_id, invoice_id, rule, ground, part, line_key)
  ON TABLE "FindingStatus" TO dd_app;
GRANT UPDATE (
  status, approved_convention, approved_by, approval_source, instruction_note,
  submission_id, reply_ref, agreed_amount, agreed_currency, drop_reason, line_key
) ON TABLE "FindingStatus" TO dd_app;

REVOKE INSERT, UPDATE, DELETE ON TABLE "ElementConflictPick" FROM dd_app;
REVOKE INSERT, UPDATE, DELETE ON TABLE "PageAcknowledgement" FROM dd_app;
REVOKE INSERT, UPDATE, DELETE ON TABLE "FindingAuthorization" FROM dd_app;

REVOKE ALL ON FUNCTION field_verification(boolean, text, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION money_text(numeric) FROM PUBLIC;
REVOKE ALL ON FUNCTION element_normalized_value(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION element_backfill_status(text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION element_stored_status(text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION jsonb_integer(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION field_snapshot_matches(jsonb, text, integer, bigint, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION line_field_ready(jsonb, text, integer, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION header_field_ready(jsonb, text, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION page_set_is_exact(jsonb, integer, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION element_review_ready(text, text, text, text, integer, text, bigint, jsonb, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION bump_changed_fields(jsonb, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION text_array_or_unknown(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION invoice_is_approved(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION element_conflicts_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION conflict_pick_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION finding_authorization_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION record_element_state(uuid, uuid, bigint, text, text, text, text, integer, text, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION acknowledge_invoice_page(uuid, uuid, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION invoice_review_ready(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION approve_invoice(uuid, uuid, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION field_verification(boolean, text, integer, text) TO dd_app;
GRANT EXECUTE ON FUNCTION money_text(numeric) TO dd_app;
GRANT EXECUTE ON FUNCTION element_normalized_value(text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION element_backfill_status(text, boolean) TO dd_app;
GRANT EXECUTE ON FUNCTION element_stored_status(text, boolean) TO dd_app;
GRANT EXECUTE ON FUNCTION jsonb_integer(jsonb) TO dd_app;
GRANT EXECUTE ON FUNCTION field_snapshot_matches(jsonb, text, integer, bigint, text) TO dd_app;
GRANT EXECUTE ON FUNCTION line_field_ready(jsonb, text, integer, text, integer) TO dd_app;
GRANT EXECUTE ON FUNCTION header_field_ready(jsonb, text, text, integer) TO dd_app;
GRANT EXECUTE ON FUNCTION page_set_is_exact(jsonb, integer, jsonb) TO dd_app;
GRANT EXECUTE ON FUNCTION element_review_ready(text, text, text, text, integer, text, bigint, jsonb, text, integer) TO dd_app;
GRANT EXECUTE ON FUNCTION bump_changed_fields(jsonb, text[]) TO dd_app;
GRANT EXECUTE ON FUNCTION text_array_or_unknown(jsonb) TO dd_app;
GRANT EXECUTE ON FUNCTION invoice_is_approved(uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION record_element_state(uuid, uuid, bigint, text, text, text, text, integer, text, text, jsonb) TO dd_app;
GRANT EXECUTE ON FUNCTION acknowledge_invoice_page(uuid, uuid, text, integer) TO dd_app;
GRANT EXECUTE ON FUNCTION invoice_review_ready(uuid, text) TO dd_app;
GRANT EXECUTE ON FUNCTION approve_invoice(uuid, uuid, text) TO dd_app;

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
