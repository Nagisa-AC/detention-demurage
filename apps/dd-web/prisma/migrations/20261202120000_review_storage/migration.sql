-- Part 1 storage. Apply this while the worker is stopped and the staff app is closed.
-- It creates the origin and version tables, the controlled functions, and the
-- allocation index. It does not revoke direct INSERT or UPDATE.
-- After it is applied, merge and deploy the worker. A newly read invoice has an
-- origin row for every stored element and every charge line.

ALTER TABLE "Invoice" ADD COLUMN review_revision bigint NOT NULL DEFAULT 0;

ALTER TABLE "ElementValue" ADD COLUMN since_revision bigint NOT NULL DEFAULT 0;

ALTER TABLE "ChargeLine" ADD COLUMN retired boolean NOT NULL DEFAULT false;
ALTER TABLE "ChargeLine" ADD COLUMN since_revision bigint NOT NULL DEFAULT 0;

ALTER TABLE "ElementValue" DROP CONSTRAINT "ElementValue_state_check";
ALTER TABLE "ElementValue" ADD CONSTRAINT "ElementValue_state_check"
  CHECK (state IN ('present', 'unreadable', 'suggested_absent', 'not_applicable', 'confirmed_absent'));

ALTER TABLE "ElementValue" DROP CONSTRAINT "ElementValue_page_check";
ALTER TABLE "ElementValue" ADD CONSTRAINT "ElementValue_page_check"
  CHECK (
    (state IN ('present', 'unreadable') AND page IS NOT NULL)
    OR (state IN ('suggested_absent', 'not_applicable', 'confirmed_absent') AND page IS NULL)
  );

ALTER TABLE "ElementValue" ADD CONSTRAINT "ElementValue_confirmed_check"
  CHECK (state <> 'confirmed_absent' OR (text IS NULL AND value IS NULL));

-- Grounding records the original extraction. A later review can change the state
-- without supplying a new grounded value, so this check lives on the origin row.
ALTER TABLE "ElementValue" DROP CONSTRAINT "ElementValue_grounded_check";

ALTER TABLE "ChargeAllocation" ADD COLUMN stale boolean NOT NULL DEFAULT false;
DROP INDEX "ChargeAllocation_charge_line_id_key";
DROP INDEX "ChargeAllocation_charge_line_id_customer_id_key";
CREATE UNIQUE INDEX "ChargeAllocation_current_line_key"
  ON "ChargeAllocation" (charge_line_id)
  WHERE stale = false;

ALTER TABLE "FindingStatus" ADD COLUMN authorized_run_id uuid;
ALTER TABLE "FindingStatus" ADD COLUMN authorized_finding_id uuid;
ALTER TABLE "FindingStatus" ADD COLUMN authorized_convention text;
ALTER TABLE "FindingStatus" ADD COLUMN authorized_amount numeric(12, 2);
ALTER TABLE "FindingStatus" ADD COLUMN authorized_currency varchar(3);
ALTER TABLE "FindingStatus" ADD COLUMN authorized_claim jsonb;

CREATE TABLE "ElementValueOrigin" (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  element_value_id uuid NOT NULL UNIQUE REFERENCES "ElementValue"(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  customer_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  element_key text NOT NULL,
  state text NOT NULL,
  text text,
  value text,
  page integer,
  grounded boolean,
  region_x numeric(10, 8),
  region_y numeric(10, 8),
  region_w numeric(10, 8),
  region_h numeric(10, 8),
  CONSTRAINT "ElementValueOrigin_grounded_check" CHECK (
    (state IN ('suggested_absent', 'not_applicable', 'confirmed_absent') AND grounded IS NULL)
    OR (state IN ('present', 'unreadable') AND grounded IS NOT NULL)
  )
);

CREATE TABLE "ElementValueVersion" (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  element_value_id uuid NOT NULL REFERENCES "ElementValue"(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  customer_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  element_key text NOT NULL,
  state text NOT NULL,
  text text,
  value text,
  page integer,
  grounded boolean,
  region_x numeric(10, 8),
  region_y numeric(10, 8),
  region_w numeric(10, 8),
  region_h numeric(10, 8),
  effective_from bigint NOT NULL,
  effective_to bigint NOT NULL,
  CHECK (effective_from < effective_to),
  UNIQUE (element_value_id, effective_to)
);

CREATE TABLE "ChargeLineOrigin" (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  charge_line_id uuid NOT NULL UNIQUE REFERENCES "ChargeLine"(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  customer_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  line_id text NOT NULL,
  container text NOT NULL,
  charge text NOT NULL,
  charged_from date NOT NULL,
  charged_to date NOT NULL,
  days integer NOT NULL,
  rate numeric(12, 2) NOT NULL,
  amount numeric(12, 2) NOT NULL,
  currency varchar(3) NOT NULL,
  grounded boolean,
  container_page integer,
  from_page integer,
  to_page integer,
  days_page integer,
  rate_page integer,
  amount_page integer,
  retired boolean NOT NULL
);

CREATE TABLE "ChargeLineVersion" (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  charge_line_id uuid NOT NULL REFERENCES "ChargeLine"(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  customer_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  line_id text NOT NULL,
  container text NOT NULL,
  charge text NOT NULL,
  charged_from date NOT NULL,
  charged_to date NOT NULL,
  days integer NOT NULL,
  rate numeric(12, 2) NOT NULL,
  amount numeric(12, 2) NOT NULL,
  currency varchar(3) NOT NULL,
  grounded boolean,
  container_page integer,
  from_page integer,
  to_page integer,
  days_page integer,
  rate_page integer,
  amount_page integer,
  retired boolean NOT NULL,
  effective_from bigint NOT NULL,
  effective_to bigint NOT NULL,
  CHECK (effective_from < effective_to),
  UNIQUE (charge_line_id, effective_to)
);

-- Rows that already exist keep the extraction information held at migration time.
-- Old corrections stay in the audit log and are not copied onto the current row.
INSERT INTO "ElementValueOrigin" (
  element_value_id, customer_id, invoice_id, element_key, state, text, value, page, grounded,
  region_x, region_y, region_w, region_h
)
SELECT id, customer_id, invoice_id, element_key, state, text, value, page, grounded,
       region_x, region_y, region_w, region_h
FROM "ElementValue";

INSERT INTO "ChargeLineOrigin" (
  charge_line_id, customer_id, invoice_id, line_id, container, charge, charged_from, charged_to,
  days, rate, amount, currency, grounded, container_page, from_page, to_page, days_page, rate_page,
  amount_page, retired
)
SELECT id, customer_id, invoice_id, line_id, container, charge, charged_from, charged_to,
       days, rate, amount, currency, grounded, container_page, from_page, to_page, days_page, rate_page,
       amount_page, retired
FROM "ChargeLine";

CREATE FUNCTION element_value_before_update() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.element_key IS DISTINCT FROM OLD.element_key
     OR NEW.customer_id IS DISTINCT FROM OLD.customer_id OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id THEN
    RAISE EXCEPTION 'An element identity cannot change.';
  END IF;
  IF NEW.state IS NOT DISTINCT FROM OLD.state
     AND NEW.text IS NOT DISTINCT FROM OLD.text
     AND NEW.value IS NOT DISTINCT FROM OLD.value
     AND NEW.page IS NOT DISTINCT FROM OLD.page THEN
    RETURN NEW;
  END IF;
  IF NEW.since_revision <= OLD.since_revision THEN
    RAISE EXCEPTION 'A version needs a later revision.';
  END IF;
  INSERT INTO "ElementValueVersion" (
    element_value_id, customer_id, invoice_id, element_key, state, text, value, page, grounded,
    region_x, region_y, region_w, region_h, effective_from, effective_to
  ) VALUES (
    OLD.id, OLD.customer_id, OLD.invoice_id, OLD.element_key, OLD.state, OLD.text, OLD.value, OLD.page, OLD.grounded,
    OLD.region_x, OLD.region_y, OLD.region_w, OLD.region_h, OLD.since_revision, NEW.since_revision
  );
  RETURN NEW;
END;
$$;

CREATE TRIGGER element_value_before_update
  BEFORE UPDATE ON "ElementValue"
  FOR EACH ROW EXECUTE FUNCTION element_value_before_update();

CREATE FUNCTION element_value_before_delete() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'An element cannot be deleted.';
END;
$$;

CREATE TRIGGER element_value_before_delete
  BEFORE DELETE ON "ElementValue"
  FOR EACH ROW EXECUTE FUNCTION element_value_before_delete();

CREATE FUNCTION charge_line_before_update() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.line_id IS DISTINCT FROM OLD.line_id
     OR NEW.customer_id IS DISTINCT FROM OLD.customer_id OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id THEN
    RAISE EXCEPTION 'A charge line identity cannot change.';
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
     AND NEW.from_page IS NOT DISTINCT FROM OLD.from_page
     AND NEW.to_page IS NOT DISTINCT FROM OLD.to_page
     AND NEW.days_page IS NOT DISTINCT FROM OLD.days_page
     AND NEW.rate_page IS NOT DISTINCT FROM OLD.rate_page
     AND NEW.amount_page IS NOT DISTINCT FROM OLD.amount_page THEN
    RETURN NEW;
  END IF;
  IF NEW.since_revision <= OLD.since_revision THEN
    RAISE EXCEPTION 'A version needs a later revision.';
  END IF;
  INSERT INTO "ChargeLineVersion" (
    charge_line_id, customer_id, invoice_id, line_id, container, charge, charged_from, charged_to,
    days, rate, amount, currency, grounded, container_page, from_page, to_page, days_page, rate_page,
    amount_page, retired, effective_from, effective_to
  ) VALUES (
    OLD.id, OLD.customer_id, OLD.invoice_id, OLD.line_id, OLD.container, OLD.charge, OLD.charged_from, OLD.charged_to,
    OLD.days, OLD.rate, OLD.amount, OLD.currency, OLD.grounded, OLD.container_page, OLD.from_page, OLD.to_page,
    OLD.days_page, OLD.rate_page, OLD.amount_page, OLD.retired, OLD.since_revision, NEW.since_revision
  );
  RETURN NEW;
END;
$$;

CREATE TRIGGER charge_line_before_update
  BEFORE UPDATE ON "ChargeLine"
  FOR EACH ROW EXECUTE FUNCTION charge_line_before_update();

CREATE FUNCTION charge_line_before_delete() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'A charge line cannot be deleted.';
END;
$$;

CREATE TRIGGER charge_line_before_delete
  BEFORE DELETE ON "ChargeLine"
  FOR EACH ROW EXECUTE FUNCTION charge_line_before_delete();

CREATE FUNCTION origin_immutable() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'Extraction origin rows cannot be changed.';
END;
$$;

CREATE TRIGGER element_origin_immutable
  BEFORE UPDATE OR DELETE ON "ElementValueOrigin"
  FOR EACH ROW EXECUTE FUNCTION origin_immutable();

CREATE TRIGGER charge_origin_immutable
  BEFORE UPDATE OR DELETE ON "ChargeLineOrigin"
  FOR EACH ROW EXECUTE FUNCTION origin_immutable();

CREATE FUNCTION charge_allocation_before_update() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  owner_name text;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
     OR NEW.charge_line_id IS DISTINCT FROM OLD.charge_line_id
     OR NEW.trip_id IS DISTINCT FROM OLD.trip_id
     OR NEW.match IS DISTINCT FROM OLD.match
     OR NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by
     OR NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'A charge allocation is immutable.';
  END IF;
  IF OLD.stale IS TRUE OR NEW.stale IS NOT TRUE THEN
    RAISE EXCEPTION 'A charge allocation is immutable.';
  END IF;
  SELECT r.rolname INTO owner_name
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_roles r ON r.oid = p.proowner
  WHERE n.nspname = 'public' AND p.proname = 'apply_line_edits';
  IF current_user IS DISTINCT FROM owner_name THEN
    RAISE EXCEPTION 'A charge allocation is immutable.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER charge_allocation_before_update
  BEFORE UPDATE ON "ChargeAllocation"
  FOR EACH ROW EXECUTE FUNCTION charge_allocation_before_update();

CREATE FUNCTION charge_allocation_before_delete() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'A charge allocation cannot be deleted.';
END;
$$;

CREATE TRIGGER charge_allocation_before_delete
  BEFORE DELETE ON "ChargeAllocation"
  FOR EACH ROW EXECUTE FUNCTION charge_allocation_before_delete();

CREATE FUNCTION store_extraction(p_payload jsonb) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_invoice uuid;
  v_element uuid;
  v_line uuid;
  v_item jsonb;
BEGIN
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'The extraction payload is missing.';
  END IF;
  INSERT INTO "Invoice" (
    customer_id, document_id, invoice_number, billing_party, billed_party, currency,
    invoice_date, due_date, page_count, unresolved, extraction_record, element_conflicts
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
         ELSE p_payload->'element_conflicts' END
  ) RETURNING id INTO v_invoice;

  FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_payload->'elements', '[]'::jsonb))
  LOOP
    INSERT INTO "ElementValue" (
      customer_id, invoice_id, element_key, state, text, value, page, grounded,
      region_x, region_y, region_w, region_h, since_revision
    ) VALUES (
      (p_payload->>'customer_id')::uuid,
      v_invoice,
      v_item->>'key',
      v_item->>'state',
      NULLIF(v_item->>'text', ''),
      NULLIF(v_item->>'value', ''),
      NULLIF(v_item->>'page', '')::integer,
      CASE WHEN v_item->'grounded' IS NULL OR v_item->'grounded' = 'null'::jsonb THEN NULL
           ELSE (v_item->>'grounded')::boolean END,
      NULLIF(v_item->>'region_x', '')::numeric,
      NULLIF(v_item->>'region_y', '')::numeric,
      NULLIF(v_item->>'region_w', '')::numeric,
      NULLIF(v_item->>'region_h', '')::numeric,
      0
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
    INSERT INTO "ChargeLine" (
      customer_id, invoice_id, line_id, container, charge, charged_from, charged_to,
      days, rate, amount, currency, grounded, container_page, from_page, to_page, days_page,
      rate_page, amount_page, retired, since_revision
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
      NULLIF(v_item->>'from_page', '')::integer,
      NULLIF(v_item->>'to_page', '')::integer,
      NULLIF(v_item->>'days_page', '')::integer,
      NULLIF(v_item->>'rate_page', '')::integer,
      NULLIF(v_item->>'amount_page', '')::integer,
      false,
      0
    ) RETURNING id INTO v_line;
    INSERT INTO "ChargeLineOrigin" (
      charge_line_id, customer_id, invoice_id, line_id, container, charge, charged_from, charged_to,
      days, rate, amount, currency, grounded, container_page, from_page, to_page, days_page, rate_page,
      amount_page, retired
    )
    SELECT id, customer_id, invoice_id, line_id, container, charge, charged_from, charged_to,
           days, rate, amount, currency, grounded, container_page, from_page, to_page, days_page,
           rate_page, amount_page, retired
    FROM "ChargeLine" WHERE id = v_line;
  END LOOP;

  RETURN v_invoice;
END;
$$;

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
  p_at text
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
  v_payload jsonb;
BEGIN
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  SELECT i.review_revision, d.sha256 INTO v_revision, v_hash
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
  v_changed := v_old_state IS DISTINCT FROM p_state
    OR v_old_text IS DISTINCT FROM p_text
    OR v_old_value IS DISTINCT FROM p_value
    OR v_old_page IS DISTINCT FROM p_page;
  v_next := v_revision + 1;
  IF v_changed THEN
    UPDATE "ElementValue"
    SET state = p_state,
        text = p_text,
        value = p_value,
        page = p_page,
        since_revision = v_next
    WHERE invoice_id = p_invoice AND customer_id = p_customer AND element_key = p_key;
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
  INSERT INTO "AuditEvent" (customer_id, at, actor, action, payload)
  VALUES (p_customer, p_at::timestamptz, v_actor, 'review_decision', v_payload);
END;
$$;

CREATE FUNCTION apply_line_edits(p_customer uuid, p_edits jsonb) RETURNS void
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
  v_seen boolean;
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
    SELECT review_revision + 1 INTO v_next FROM "Invoice" WHERE id = v_invoice;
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
    )
    INTO v_diff, v_stale
    FROM "ChargeLine"
    WHERE customer_id = p_customer
      AND invoice_id = v_invoice
      AND line_id = v_item->>'line_id'
      AND retired = false;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'That charge line was not found.';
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
          since_revision = v_next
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

  FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_edits->'retire', '[]'::jsonb))
  LOOP
    v_invoice := (v_item->>'invoice_id')::uuid;
    SELECT review_revision + 1 INTO v_next FROM "Invoice" WHERE id = v_invoice;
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
    SELECT review_revision + 1 INTO v_next FROM "Invoice" WHERE id = v_invoice;
    SELECT COALESCE(MAX(substring(line_id FROM '^ln_([0-9]+)$')::integer), 0)
      INTO v_suffix
    FROM "ChargeLine"
    WHERE invoice_id = v_invoice;
    v_new_id := 'ln_' || (v_suffix + 1)::text;
    INSERT INTO "ChargeLine" (
      customer_id, invoice_id, line_id, container, charge, charged_from, charged_to,
      days, rate, amount, currency, grounded, container_page, from_page, to_page, days_page,
      rate_page, amount_page, retired, since_revision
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
      NULLIF(v_item->>'from_page', '')::integer,
      NULLIF(v_item->>'to_page', '')::integer,
      NULLIF(v_item->>'days_page', '')::integer,
      NULLIF(v_item->>'rate_page', '')::integer,
      NULLIF(v_item->>'amount_page', '')::integer,
      false,
      v_next
    ) RETURNING id INTO v_id;
    INSERT INTO "ChargeLineOrigin" (
      charge_line_id, customer_id, invoice_id, line_id, container, charge, charged_from, charged_to,
      days, rate, amount, currency, grounded, container_page, from_page, to_page, days_page, rate_page,
      amount_page, retired
    )
    SELECT id, customer_id, invoice_id, line_id, container, charge, charged_from, charged_to,
           days, rate, amount, currency, grounded, container_page, from_page, to_page, days_page,
           rate_page, amount_page, retired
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
    UPDATE "Invoice" SET review_revision = review_revision + 1 WHERE id = v_invoice AND customer_id = p_customer;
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

CREATE FUNCTION set_finding_authorization(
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
  v_check uuid;
BEGIN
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
  PERFORM 1 FROM "Invoice" WHERE id = v_invoice AND customer_id = p_customer FOR UPDATE;
  SELECT invoice_id INTO v_check
  FROM "FindingStatus"
  WHERE id = p_status AND customer_id = p_customer
  FOR UPDATE;
  IF v_check IS DISTINCT FROM v_invoice THEN
    RAISE EXCEPTION 'That finding status was not found.';
  END IF;
  UPDATE "FindingStatus"
  SET authorized_run_id = p_run,
      authorized_finding_id = p_finding,
      authorized_convention = p_convention,
      authorized_amount = p_amount,
      authorized_currency = p_currency,
      authorized_claim = p_claim
  WHERE id = p_status AND customer_id = p_customer;
END;
$$;

CREATE FUNCTION rules_run_is_fresh(p_customer uuid, p_run uuid) RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_latest uuid;
  v_records jsonb;
  v_failed boolean;
  v_eligibility text;
  v_approved uuid[];
  v_recorded uuid[];
  v_id uuid;
  v_revision text;
BEGIN
  SELECT id INTO v_latest
  FROM "ProcessingRun"
  WHERE customer_id = p_customer AND kind = 'rules' AND finished_at IS NOT NULL
  ORDER BY finished_at DESC, id DESC
  LIMIT 1;
  IF v_latest IS NULL OR v_latest IS DISTINCT FROM p_run THEN
    RETURN false;
  END IF;
  SELECT page_records INTO v_records FROM "ProcessingRun" WHERE id = p_run;
  IF v_records IS NULL OR jsonb_typeof(v_records) <> 'object' THEN
    RETURN false;
  END IF;
  v_failed := COALESCE(v_records->>'failed', 'false') = 'true';
  IF v_failed THEN
    RETURN false;
  END IF;
  IF v_records->>'review_policy' IS DISTINCT FROM 'review-v1'
     OR v_records->>'eligibility_revision' IS NULL
     OR v_records->'invoice_ids' IS NULL
     OR jsonb_typeof(v_records->'invoice_ids') <> 'array'
     OR v_records->'invoice_revisions' IS NULL
     OR jsonb_typeof(v_records->'invoice_revisions') <> 'object' THEN
    RETURN false;
  END IF;
  SELECT eligibility_revision::text INTO v_eligibility FROM "Customer" WHERE id = p_customer;
  IF v_eligibility IS DISTINCT FROM v_records->>'eligibility_revision' THEN
    RETURN false;
  END IF;
  SELECT COALESCE(array_agg(i.id ORDER BY i.id), ARRAY[]::uuid[]) INTO v_approved
  FROM "Invoice" i
  WHERE i.customer_id = p_customer AND invoice_is_approved(p_customer, i.id);
  SELECT COALESCE(array_agg(value::uuid ORDER BY value::uuid), ARRAY[]::uuid[]) INTO v_recorded
  FROM jsonb_array_elements_text(v_records->'invoice_ids') AS value;
  IF v_approved IS DISTINCT FROM v_recorded THEN
    RETURN false;
  END IF;
  FOREACH v_id IN ARRAY v_approved LOOP
    SELECT review_revision::text INTO v_revision FROM "Invoice" WHERE id = v_id;
    IF v_revision IS DISTINCT FROM v_records->'invoice_revisions'->>v_id::text THEN
      RETURN false;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM jsonb_object_keys(v_records->'invoice_revisions')) <> cardinality(v_approved) THEN
    RETURN false;
  END IF;
  RETURN true;
END;
$$;

CREATE FUNCTION assert_fresh_rules_run(
  p_customer uuid,
  p_run uuid,
  p_sentence text,
  p_finding_status uuid
) RETURNS uuid
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_latest uuid;
  v_records jsonb;
  v_ids uuid[];
BEGIN
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION '%', p_sentence;
  END IF;
  SELECT id, page_records INTO v_latest, v_records
  FROM "ProcessingRun"
  WHERE customer_id = p_customer AND kind = 'rules' AND finished_at IS NOT NULL
  ORDER BY finished_at DESC, id DESC
  LIMIT 1;
  IF p_run IS NOT NULL AND v_latest IS DISTINCT FROM p_run THEN
    RAISE EXCEPTION '%', p_sentence;
  END IF;
  IF v_latest IS NULL THEN
    RAISE EXCEPTION '%', p_sentence;
  END IF;
  SELECT COALESCE(array_agg(id ORDER BY id), ARRAY[]::uuid[]) INTO v_ids
  FROM (
    SELECT i.id
    FROM "Invoice" i
    WHERE i.customer_id = p_customer AND invoice_is_approved(p_customer, i.id)
    UNION
    SELECT value::uuid
    FROM jsonb_array_elements_text(COALESCE(v_records->'invoice_ids', '[]'::jsonb)) AS value
  ) locked;
  PERFORM 1 FROM "Invoice" WHERE id = ANY(v_ids) ORDER BY id FOR UPDATE;
  IF NOT rules_run_is_fresh(p_customer, v_latest) THEN
    RAISE EXCEPTION '%', p_sentence;
  END IF;
  IF v_records->>'money_policy' IS DISTINCT FROM 'money-v1' THEN
    RAISE EXCEPTION 'Run the checks again before authorizing an amount.';
  END IF;
  IF p_finding_status IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "Finding"
    WHERE customer_id = p_customer AND processing_run_id = v_latest AND finding_status_id = p_finding_status
  ) THEN
    RAISE EXCEPTION 'That finding is not in the latest checks.';
  END IF;
  RETURN v_latest;
END;
$$;

REVOKE ALL ON FUNCTION element_value_before_update() FROM PUBLIC;
REVOKE ALL ON FUNCTION element_value_before_delete() FROM PUBLIC;
REVOKE ALL ON FUNCTION charge_line_before_update() FROM PUBLIC;
REVOKE ALL ON FUNCTION charge_line_before_delete() FROM PUBLIC;
REVOKE ALL ON FUNCTION origin_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION charge_allocation_before_update() FROM PUBLIC;
REVOKE ALL ON FUNCTION charge_allocation_before_delete() FROM PUBLIC;
REVOKE ALL ON FUNCTION store_extraction(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_element_state(uuid, uuid, bigint, text, text, text, text, integer, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION apply_line_edits(uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION set_finding_authorization(uuid, uuid, uuid, uuid, text, numeric, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION rules_run_is_fresh(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION assert_fresh_rules_run(uuid, uuid, text, uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION store_extraction(jsonb) TO dd_app;
GRANT EXECUTE ON FUNCTION record_element_state(uuid, uuid, bigint, text, text, text, text, integer, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION apply_line_edits(uuid, jsonb) TO dd_app;
GRANT EXECUTE ON FUNCTION set_finding_authorization(uuid, uuid, uuid, uuid, text, numeric, text, jsonb) TO dd_app;
GRANT EXECUTE ON FUNCTION rules_run_is_fresh(uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION assert_fresh_rules_run(uuid, uuid, text, uuid) TO dd_app;
