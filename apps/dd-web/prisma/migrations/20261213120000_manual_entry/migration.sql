-- Staff manual entry for a scanned invoice (I08).
--
-- When a page has no text layer the worker saves no invoice. Staff type the invoice's values while
-- looking at the page image. This migration adds:
--   1. ManualEntry: one row per document entered by hand. It names the exact finished read that made the
--      file eligible, the manual record's own extraction id, and who started it and when. Immutable.
--   2. start_manual_entry: creates the invoice shell through store_extraction and saves the four typed
--      header values through apply_line_edits, in one transaction. Nothing in the shell is a typed value.
--   3. manual_entry_guard: called by every manual-entry write inside the same transaction, under the same
--      customer and invoice locks. Refuses replaced, set-aside, approved and non-manual invoices.
--   4. Guards that keep the source read as it was: the run that made the file eligible, and every other
--      run of that document, can't be changed, requeued or deleted, and no new read of the document can
--      be queued or stored. This blocks the requeue race without a worker change.
--   5. set_invoice_aside: an incomplete manual invoice can be set aside, with the existing H4 limits.
--
-- No money policy, approval or rules change. Approval stays approve_invoice with the normal blockers.

-- ---------------------------------------------------------------------------
-- 1. ManualEntry.
-- ---------------------------------------------------------------------------
CREATE TABLE "ManualEntry" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "source_run_id" UUID NOT NULL,
    "extraction_id" UUID NOT NULL,
    "started_by_sub" TEXT NOT NULL,
    "started_by_name" TEXT NOT NULL,
    "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ManualEntry_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ManualEntry_document_id_key" ON "ManualEntry"("document_id");
CREATE UNIQUE INDEX "ManualEntry_invoice_id_key" ON "ManualEntry"("invoice_id");
CREATE UNIQUE INDEX "ManualEntry_source_run_id_key" ON "ManualEntry"("source_run_id");
CREATE UNIQUE INDEX "ManualEntry_extraction_id_key" ON "ManualEntry"("extraction_id");
CREATE INDEX "ManualEntry_customer_id_idx" ON "ManualEntry"("customer_id");

-- Every reference carries the customer, so a row can't point across customers.
ALTER TABLE "ManualEntry" ADD CONSTRAINT "ManualEntry_document_fkey"
  FOREIGN KEY ("document_id", "customer_id") REFERENCES "Document"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ManualEntry" ADD CONSTRAINT "ManualEntry_invoice_fkey"
  FOREIGN KEY ("invoice_id", "customer_id") REFERENCES "Invoice"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ManualEntry" ADD CONSTRAINT "ManualEntry_source_run_fkey"
  FOREIGN KEY ("source_run_id", "customer_id") REFERENCES "ProcessingRun"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE FUNCTION manual_entry_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'A manual entry record is kept as it was.';
END;
$$;

CREATE TRIGGER manual_entry_immutable
  BEFORE UPDATE OR DELETE ON "ManualEntry"
  FOR EACH ROW EXECUTE FUNCTION manual_entry_immutable();

-- ---------------------------------------------------------------------------
-- 2. Read helpers.
-- ---------------------------------------------------------------------------

-- The pages of a finished read that saved no invoice, when it qualifies for manual entry: every record
-- names one page, the pages are exactly 1..N with none missing or repeated, each status is one the
-- worker writes per page, and at least one page has no text layer. Null when it does not qualify.
-- A complete list means every page is accounted for, not that any page was reviewed.
CREATE FUNCTION manual_entry_pages(p_records jsonb) RETURNS integer[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_item jsonb;
  v_pages integer[] := ARRAY[]::integer[];
  v_page integer;
  v_blank boolean := false;
BEGIN
  IF p_records IS NULL OR jsonb_typeof(p_records) IS DISTINCT FROM 'array' OR jsonb_array_length(p_records) = 0 THEN
    RETURN NULL;
  END IF;
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_records) LOOP
    IF jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
      RETURN NULL;
    END IF;
    v_page := jsonb_integer(v_item->'page');
    IF v_page IS NULL OR v_page < 1 THEN
      RETURN NULL;
    END IF;
    IF (v_item->>'status' IN ('ok', 'failed', 'no_text_layer')) IS NOT TRUE THEN
      RETURN NULL;
    END IF;
    IF v_item->>'status' = 'no_text_layer' THEN
      v_blank := true;
    END IF;
    IF v_page = ANY (v_pages) THEN
      RETURN NULL;
    END IF;
    v_pages := array_append(v_pages, v_page);
  END LOOP;
  IF v_blank IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  -- Distinct pages from 1 with no gap: the largest page equals the count.
  IF (SELECT max(p) FROM unnest(v_pages) AS p) IS DISTINCT FROM cardinality(v_pages) THEN
    RETURN NULL;
  END IF;
  RETURN ARRAY(SELECT p FROM unnest(v_pages) AS p ORDER BY p);
END;
$$;

-- Identifies one finished read exactly. The entry page sends it back, so a read that was requeued,
-- re-finished or changed after the page was opened is refused.
CREATE FUNCTION manual_entry_run_stamp(p_run uuid) RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT md5(concat_ws('|', r.id::text, r.finished_at::text, r.attempts::text, r.invoice_id::text, r.page_records::text))
  FROM "ProcessingRun" r
  WHERE r.id = p_run;
$$;

-- True while a manual invoice still has an applicable element not entered, or no live charge line.
-- A complete manual invoice is treated like any other complete invoice.
CREATE FUNCTION manual_entry_incomplete(p_invoice uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (SELECT 1 FROM "ManualEntry" m WHERE m.invoice_id = p_invoice)
     AND (
       EXISTS (SELECT 1 FROM "ElementValue" e WHERE e.invoice_id = p_invoice AND e.state = 'suggested_absent')
       OR NOT EXISTS (SELECT 1 FROM "ChargeLine" l WHERE l.invoice_id = p_invoice AND l.retired = false)
     );
$$;

-- ---------------------------------------------------------------------------
-- 3. Keep the source read as it was, and never store a second invoice for the document.
-- ---------------------------------------------------------------------------
CREATE FUNCTION manual_entry_run_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.document_id IS NOT NULL AND EXISTS (SELECT 1 FROM "ManualEntry" m WHERE m.document_id = NEW.document_id) THEN
      RAISE EXCEPTION 'This file is being entered by hand. It is not read again.';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.document_id IS NOT NULL AND EXISTS (SELECT 1 FROM "ManualEntry" m WHERE m.document_id = OLD.document_id) THEN
    RAISE EXCEPTION 'This file is being entered by hand. Its read is kept as it was.';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER manual_entry_run_guard
  BEFORE INSERT OR UPDATE OR DELETE ON "ProcessingRun"
  FOR EACH ROW EXECUTE FUNCTION manual_entry_run_guard();

-- start_manual_entry inserts the invoice before its ManualEntry row, so this refuses only a second one.
CREATE FUNCTION manual_entry_invoice_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "ManualEntry" m WHERE m.document_id = NEW.document_id) THEN
    RAISE EXCEPTION 'This file is being entered by hand. It already has an invoice.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER manual_entry_invoice_guard
  BEFORE INSERT ON "Invoice"
  FOR EACH ROW EXECUTE FUNCTION manual_entry_invoice_guard();

-- ---------------------------------------------------------------------------
-- 4. Writers. Lock order is customer, then document, then its runs (start), or customer, then invoice (writes).
-- ---------------------------------------------------------------------------

-- Creates the invoice shell for one document and saves its typed header. p_run and p_stamp are the
-- read the entry page showed. p_header is {"invoice_number": {"value": "...", "page": n}, "billing_party": ...,
-- "billed_party": ..., "currency": ...}: each value with the page it was typed from. Any refusal, including a
-- refused header value, leaves nothing.
CREATE FUNCTION start_manual_entry(
  p_customer uuid,
  p_document uuid,
  p_run uuid,
  p_stamp text,
  p_header jsonb,
  p_sub text,
  p_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_doc "Document"%ROWTYPE;
  v_run "ProcessingRun"%ROWTYPE;
  v_pages integer[];
  v_flag text;
  v_extraction uuid := gen_random_uuid();
  v_invoice uuid;
  v_page integer;
  v_field text;
  v_header jsonb := '[]'::jsonb;
  v_elements jsonb;
  v_started timestamptz := clock_timestamp();
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  IF p_header IS NULL OR jsonb_typeof(p_header) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Enter the invoice number, carrier, billed party and currency first.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_object_keys(p_header) AS k
    WHERE k NOT IN ('invoice_number', 'billing_party', 'billed_party', 'currency')
  ) THEN
    RAISE EXCEPTION 'That header field is not known.';
  END IF;

  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  SELECT * INTO v_doc FROM "Document" WHERE id = p_document AND customer_id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That file was not found.';
  END IF;
  IF v_doc.storage_key IS NULL
     OR left(v_doc.storage_key, char_length('documents/' || p_customer::text || '/')) <> 'documents/' || p_customer::text || '/'
     OR position('..' IN v_doc.storage_key) > 0 THEN
    RAISE EXCEPTION 'That file is not in storage.';
  END IF;

  -- The same read the worker and staff intake use. NULL fails closed.
  SELECT v.config->>'accepts_real_documents' INTO v_flag
  FROM "CustomerConfigVersion" v
  WHERE v.customer_id = p_customer
  ORDER BY v.version DESC
  LIMIT 1;
  IF (v_flag = 'true') IS NOT TRUE THEN
    RAISE EXCEPTION 'Real documents are off for this customer. Turn them on in settings to enter this file.';
  END IF;

  PERFORM 1 FROM "ProcessingRun" WHERE document_id = p_document ORDER BY id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM "ProcessingRun" WHERE document_id = p_document AND finished_at IS NULL) THEN
    RAISE EXCEPTION 'This file is still being read. Wait for the read to finish.';
  END IF;
  IF EXISTS (SELECT 1 FROM "Invoice" WHERE document_id = p_document) THEN
    RAISE EXCEPTION 'This file already has an invoice.';
  END IF;
  SELECT * INTO v_run
  FROM "ProcessingRun"
  WHERE document_id = p_document AND customer_id = p_customer AND kind = 'extract' AND finished_at IS NOT NULL
  ORDER BY finished_at DESC, id DESC
  LIMIT 1;
  IF NOT FOUND OR v_run.id IS DISTINCT FROM p_run
     OR (manual_entry_run_stamp(v_run.id) = p_stamp) IS NOT TRUE THEN
    RAISE EXCEPTION 'This file changed since you opened it. Reload.';
  END IF;
  IF v_run.invoice_id IS NOT NULL OR EXISTS (SELECT 1 FROM "InvoiceReread" rr WHERE rr.run_id = v_run.id) THEN
    RAISE EXCEPTION 'This file is not waiting for manual entry.';
  END IF;
  v_pages := manual_entry_pages(v_run.page_records);
  IF v_pages IS NULL THEN
    RAISE EXCEPTION 'This file is not waiting for manual entry.';
  END IF;

  -- Every element starts undecided. Applicability follows the import movement the worker reads with:
  -- earliest_return_date applies to exports only. No text, page, region or grounding is stored.
  SELECT jsonb_agg(jsonb_build_object(
           'key', k,
           'state', CASE WHEN k = 'earliest_return_date' THEN 'not_applicable' ELSE 'suggested_absent' END,
           'text', NULL, 'value', NULL, 'page', NULL, 'grounded', NULL
         ) ORDER BY ord)
  INTO v_elements
  FROM unnest(ARRAY[
    'bl_number', 'container_number', 'port_of_discharge', 'billed_party_basis',
    'invoice_date', 'invoice_due_date', 'free_time_days', 'free_time_start', 'free_time_end',
    'container_availability_date', 'earliest_return_date', 'charged_dates', 'total_due',
    'applicable_rule', 'rates', 'dispute_contact', 'dispute_info_link', 'dispute_timeframes',
    'cert_rules_compliance', 'cert_no_contribution'
  ]) WITH ORDINALITY AS t(k, ord);

  -- The header starts empty: nothing was read. XXX is the ISO 4217 code for "no currency".
  v_invoice := store_extraction(jsonb_build_object(
    'customer_id', p_customer,
    'document_id', p_document,
    'invoice_number', '',
    'billing_party', '',
    'billed_party', '',
    'currency', 'XXX',
    'invoice_date', NULL,
    'due_date', NULL,
    'page_count', cardinality(v_pages),
    'unresolved', '[]'::jsonb,
    'extraction_record', jsonb_build_object(
      'extraction_policy', 'extract-v1',
      'extraction_id', v_extraction,
      'source', 'manual_entry',
      'source_run_id', v_run.id,
      'started_by', btrim(p_sub),
      'started_by_name', btrim(p_name),
      'started_at', v_started,
      'page_set', jsonb_build_object(
        'pdf_page_count', cardinality(v_pages),
        'pages', to_jsonb(v_pages),
        'missing', '[]'::jsonb,
        'duplicate', '[]'::jsonb,
        'out_of_range', '[]'::jsonb,
        'complete', true
      )
    ),
    'element_conflicts', NULL,
    'header_fields', '{}'::jsonb,
    'elements', v_elements,
    'lines', '[]'::jsonb
  ));
  -- No automatic header value exists, so the header fields are staff fields from the start.
  UPDATE "Invoice"
  SET header_verification = (
    SELECT jsonb_object_agg(f, (header_verification->f) || jsonb_build_object('status', 'ungrounded', 'source', 'staff'))
    FROM unnest(ARRAY['invoice_number', 'billing_party', 'billed_party', 'currency']) AS f
  )
  WHERE id = v_invoice;

  INSERT INTO "ManualEntry" (customer_id, document_id, invoice_id, source_run_id, extraction_id, started_by_sub, started_by_name, started_at)
  VALUES (p_customer, p_document, v_invoice, v_run.id, v_extraction, btrim(p_sub), btrim(p_name), v_started);

  -- The typed header goes through the review writer, with its page and the reviewer.
  FOREACH v_field IN ARRAY ARRAY['invoice_number', 'billing_party', 'billed_party', 'currency'] LOOP
    IF jsonb_typeof(p_header->v_field) IS DISTINCT FROM 'object'
       OR jsonb_typeof(p_header->v_field->'value') IS DISTINCT FROM 'string'
       OR btrim(p_header->v_field->>'value') = '' THEN
      RAISE EXCEPTION 'Enter the invoice number, carrier, billed party and currency first.';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_object_keys(p_header->v_field) AS k WHERE k NOT IN ('value', 'page')) THEN
      RAISE EXCEPTION 'That header field is not known.';
    END IF;
    -- The page each value was typed from. It has to be a page of this file.
    v_page := jsonb_integer(p_header->v_field->'page');
    IF v_page IS NULL OR NOT (v_page = ANY (v_pages)) THEN
      RAISE EXCEPTION 'That page is not in this file.';
    END IF;
    v_header := v_header || jsonb_build_array(jsonb_build_object(
      'invoice_id', v_invoice, 'field', v_field, 'action', 'correct', 'value', p_header->v_field->>'value', 'page', v_page));
  END LOOP;
  PERFORM manual_entry_guard(p_customer, v_invoice);
  PERFORM apply_line_edits(p_customer, jsonb_build_object(
    'actor', btrim(p_name),
    'reviewer_sub', btrim(p_sub),
    'expected', jsonb_build_array(jsonb_build_object('invoice_id', v_invoice, 'review_revision', 0)),
    'header', v_header
  ));

  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'manual_entry_started', jsonb_build_object(
    'invoice_id', v_invoice, 'document_id', p_document, 'source_run_id', v_run.id,
    'extraction_id', v_extraction, 'reviewer_sub', btrim(p_sub)));
  RETURN v_invoice;
END;
$$;

-- Runs first in every manual-entry write, in the write's own transaction. Takes the customer lock and then
-- the invoice lock, the order every review writer uses, so the checks hold until the write commits.
CREATE FUNCTION manual_entry_guard(p_customer uuid, p_invoice uuid) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  PERFORM 1 FROM "Invoice" WHERE id = p_invoice AND customer_id = p_customer FOR UPDATE;
  IF NOT FOUND
     OR NOT EXISTS (SELECT 1 FROM "ManualEntry" m WHERE m.invoice_id = p_invoice AND m.customer_id = p_customer) THEN
    RAISE EXCEPTION 'That invoice was not found.';
  END IF;
  IF invoice_replaced(p_invoice) IS NOT FALSE THEN
    RAISE EXCEPTION 'This invoice was replaced by a new read. It is view-only.';
  END IF;
  IF invoice_set_aside_id(p_invoice) IS NOT NULL THEN
    RAISE EXCEPTION 'This invoice is set aside. Undo that before entering values.';
  END IF;
  IF invoice_is_approved(p_customer, p_invoice) IS NOT FALSE THEN
    RAISE EXCEPTION 'This invoice is approved. Change it on the review screen.';
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. Set aside. Unchanged for every other invoice. An incomplete manual invoice can be set aside with the
-- same limits: not replaced, no active re-read, no approval, finding or money history.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION set_invoice_aside(p_customer uuid, p_invoice uuid, p_reason text, p_sub text, p_name text) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_reason text := btrim(COALESCE(p_reason, ''));
  v_status text;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  IF v_reason = '' THEN
    RAISE EXCEPTION 'Enter a reason for setting this invoice aside.';
  END IF;
  IF char_length(v_reason) > 500 THEN
    RAISE EXCEPTION 'Keep the reason to 500 characters.';
  END IF;
  PERFORM reread_lock(p_customer, p_invoice);
  IF EXISTS (SELECT 1 FROM "ManualEntry" m WHERE m.invoice_id = p_invoice AND m.customer_id = p_customer) THEN
    IF invoice_replaced(p_invoice) IS NOT FALSE THEN
      v_status := 'replaced';
    ELSIF invoice_set_aside_id(p_invoice) IS NOT NULL THEN
      v_status := 'set_aside';
    ELSIF EXISTS (SELECT 1 FROM "InvoiceReread" r WHERE r.invoice_id = p_invoice AND r.outcome IS NULL) THEN
      v_status := 'pending';
    ELSIF invoice_is_approved(p_customer, p_invoice) IS NOT FALSE OR invoice_has_history(p_invoice) IS NOT FALSE THEN
      v_status := 'history';
    ELSIF manual_entry_incomplete(p_invoice) IS TRUE THEN
      v_status := 'eligible';
    ELSE
      v_status := NULL;
    END IF;
  ELSE
    v_status := invoice_reread_status(p_invoice);
  END IF;
  IF v_status = 'set_aside' THEN
    RAISE EXCEPTION 'This invoice is already set aside.';
  ELSIF v_status = 'replaced' THEN
    RAISE EXCEPTION 'This invoice was replaced by a new read. It cannot be set aside.';
  ELSIF v_status = 'pending' THEN
    RAISE EXCEPTION 'A re-read of this invoice is still running. Wait for it to finish.';
  ELSIF v_status = 'history' THEN
    RAISE EXCEPTION 'This invoice has approval, finding or money history. It cannot be set aside.';
  ELSIF v_status IS NULL THEN
    RAISE EXCEPTION 'Only an invoice whose stored read is incomplete can be set aside.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'invoice_set_aside',
          jsonb_build_object('invoice_id', p_invoice, 'reason', v_reason, 'reviewer_sub', btrim(p_sub)))
  RETURNING id INTO v_event;
  INSERT INTO "InvoiceSetAside" (customer_id, invoice_id, reason, set_by_sub, set_by_name, set_event_id)
  VALUES (p_customer, p_invoice, v_reason, btrim(p_sub), btrim(p_name), v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- Grants. dd_app reads ManualEntry and writes it only through start_manual_entry.
-- ---------------------------------------------------------------------------
REVOKE ALL ON TABLE "ManualEntry" FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE "ManualEntry" FROM dd_app;
GRANT SELECT ON TABLE "ManualEntry" TO dd_app;

REVOKE ALL ON FUNCTION manual_entry_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION manual_entry_pages(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION manual_entry_run_stamp(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION manual_entry_incomplete(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION manual_entry_run_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION manual_entry_invoice_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION start_manual_entry(uuid, uuid, uuid, text, jsonb, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION manual_entry_guard(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION set_invoice_aside(uuid, uuid, text, text, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION manual_entry_immutable() TO dd_app;
GRANT EXECUTE ON FUNCTION manual_entry_pages(jsonb) TO dd_app;
GRANT EXECUTE ON FUNCTION manual_entry_run_stamp(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION manual_entry_incomplete(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION manual_entry_run_guard() TO dd_app;
GRANT EXECUTE ON FUNCTION manual_entry_invoice_guard() TO dd_app;
GRANT EXECUTE ON FUNCTION start_manual_entry(uuid, uuid, uuid, text, jsonb, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION manual_entry_guard(uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION set_invoice_aside(uuid, uuid, text, text, text) TO dd_app;
