-- H4a: re-read invoices whose stored read is incomplete.
--
-- A re-read is a new extract run on the same document. When it stores a structurally complete
-- read, the new invoice replaces the original through one InvoiceReread row. The original
-- invoice, its runs, its review decisions and its audit history are never edited.
--
-- InvoiceReread is written only through the functions below. These guards hold as soon as the
-- migration is applied, before the new web app or worker is deployed.

-- ---------------------------------------------------------------------------
-- Keys that let the new rows name invoice, customer, document and run together.
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX "Invoice_id_customer_id_document_id_key" ON "Invoice"("id", "customer_id", "document_id");
CREATE UNIQUE INDEX "ProcessingRun_id_customer_id_document_id_key" ON "ProcessingRun"("id", "customer_id", "document_id");

CREATE TABLE "InvoiceReread" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "customer_id" UUID NOT NULL,
  "invoice_id" UUID NOT NULL,
  "document_id" UUID NOT NULL,
  "run_id" UUID NOT NULL,
  "queued_by" TEXT NOT NULL,
  "queued_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "outcome" TEXT,
  "replacement_invoice_id" UUID,
  "reason" TEXT,
  "finished_at" TIMESTAMPTZ(6),
  CONSTRAINT "InvoiceReread_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "InvoiceReread_outcome_check" CHECK ("outcome" IS NULL OR "outcome" IN ('replaced', 'failed')),
  CONSTRAINT "InvoiceReread_finished_check" CHECK (("outcome" IS NULL) = ("finished_at" IS NULL)),
  CONSTRAINT "InvoiceReread_replacement_check" CHECK (("outcome" IS NOT DISTINCT FROM 'replaced') = ("replacement_invoice_id" IS NOT NULL)),
  CONSTRAINT "InvoiceReread_not_self_check" CHECK ("replacement_invoice_id" IS DISTINCT FROM "invoice_id"),
  CONSTRAINT "InvoiceReread_original_fkey" FOREIGN KEY ("invoice_id", "customer_id", "document_id")
    REFERENCES "Invoice"("id", "customer_id", "document_id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "InvoiceReread_replacement_fkey" FOREIGN KEY ("replacement_invoice_id", "customer_id", "document_id")
    REFERENCES "Invoice"("id", "customer_id", "document_id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "InvoiceReread_run_fkey" FOREIGN KEY ("run_id", "customer_id", "document_id")
    REFERENCES "ProcessingRun"("id", "customer_id", "document_id") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX "InvoiceReread_run_id_key" ON "InvoiceReread"("run_id");
CREATE UNIQUE INDEX "InvoiceReread_replacement_invoice_id_key" ON "InvoiceReread"("replacement_invoice_id");
-- At most one active re-read, and at most one replacement, per invoice.
CREATE UNIQUE INDEX "InvoiceReread_active_key" ON "InvoiceReread"("invoice_id") WHERE "outcome" IS NULL;
CREATE UNIQUE INDEX "InvoiceReread_replaced_key" ON "InvoiceReread"("invoice_id") WHERE "outcome" = 'replaced';
CREATE INDEX "InvoiceReread_customer_id_idx" ON "InvoiceReread"("customer_id");


-- ---------------------------------------------------------------------------
-- Read helpers. Every reader uses these, never its own check.
-- ---------------------------------------------------------------------------

-- True when a finished re-read stored a replacement for this invoice.
CREATE FUNCTION invoice_replaced(invoice uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (SELECT 1 FROM "InvoiceReread" r WHERE r.invoice_id = invoice AND r.outcome = 'replaced');
$$;


-- True when the stored read itself is incomplete: the SQL blocker codes that say it has to be read again.
-- Ordinary review work (pages to mark, ungrounded values, line pieces, the carrier) does not count.
CREATE FUNCTION invoice_read_incomplete(invoice uuid) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(invoice_review_blockers(invoice, '')) AS b
    WHERE b->>'kind' IN ('invoice_not_extract_v1', 'page_set_incomplete', 'malformed_record', 'element_missing_row')
       OR (b->>'kind' IN ('header_field', 'element_field', 'line_field')
           AND b->>'status' IN ('needs_reground', 'malformed', 'bad_page'))
  );
$$;

-- True when the invoice was ever approved, or has finding, send, ledger, reissue or unpaid history.
CREATE FUNCTION invoice_has_history(invoice uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM "Invoice" i
    JOIN "Document" d ON d.id = i.document_id
    WHERE i.id = invoice
      AND (
        i.approved_revision IS NOT NULL OR i.approved_event_id IS NOT NULL OR i.approved_at IS NOT NULL
        OR EXISTS (
          SELECT 1 FROM "AuditEvent" e
          WHERE e.customer_id = i.customer_id AND e.action = 'review_decision'
            AND e.payload->>'outcome' = 'approved'
            AND (e.payload->>'invoice_id' = i.id::text OR e.payload->>'document_hash' = d.sha256)
        )
        OR EXISTS (SELECT 1 FROM "Finding" f WHERE f.invoice_id = i.id)
        OR EXISTS (SELECT 1 FROM "FindingStatus" s WHERE s.invoice_id = i.id)
        OR EXISTS (
          SELECT 1 FROM "LedgerEntry" le JOIN "ChargeLine" cl ON cl.id = le.charge_line_id WHERE cl.invoice_id = i.id
        )
        OR EXISTS (SELECT 1 FROM "InvoiceReissue" x WHERE x.original_invoice_id = i.id OR x.reissue_invoice_id = i.id)
        OR EXISTS (SELECT 1 FROM "InvoiceUnpaid" u WHERE u.invoice_id = i.id)
      )
  );
$$;

-- Where an incomplete invoice stands for a re-read. Null when its read is complete or it is approved.
-- eligible, replaced, pending, history, no_document. (H4b adds set_aside.)
CREATE FUNCTION invoice_reread_status(invoice uuid) RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_customer uuid;
  v_key text;
BEGIN
  SELECT i.customer_id, d.storage_key INTO v_customer, v_key
  FROM "Invoice" i JOIN "Document" d ON d.id = i.document_id
  WHERE i.id = invoice;
  IF v_customer IS NULL THEN
    RETURN NULL;
  END IF;
  IF invoice_replaced(invoice) THEN
    RETURN 'replaced';
  END IF;
  IF invoice_is_approved(v_customer, invoice) IS NOT FALSE OR invoice_read_incomplete(invoice) IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM "InvoiceReread" r WHERE r.invoice_id = invoice AND r.outcome IS NULL) THEN
    RETURN 'pending';
  END IF;
  IF invoice_has_history(invoice) IS NOT FALSE THEN
    RETURN 'history';
  END IF;
  IF v_key IS NULL THEN
    RETURN 'no_document';
  END IF;
  RETURN 'eligible';
END;
$$;


-- ---------------------------------------------------------------------------
-- Approval guard. A replaced invoice cannot be approved. The approval rules do not change.
-- ---------------------------------------------------------------------------
CREATE FUNCTION invoice_approval_scope_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.approved_revision IS NOT NULL
     AND (NEW.approved_revision IS DISTINCT FROM OLD.approved_revision
          OR NEW.approved_event_id IS DISTINCT FROM OLD.approved_event_id) THEN
    IF invoice_replaced(NEW.id) IS NOT FALSE THEN
      RAISE EXCEPTION 'This invoice was replaced by a new read. Approve the new read instead.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER invoice_approval_scope_guard
  BEFORE UPDATE OF approved_revision, approved_event_id ON "Invoice"
  FOR EACH ROW EXECUTE FUNCTION invoice_approval_scope_guard();

-- Guards a re-read run against direct writes, in both directions:
-- * Before it finishes, its invoice_id can only be set to the replacement its re-read names, in the
--   same update that finishes the run (complete_reread does both). An older worker that stores an
--   unlinked copy is refused.
-- * Once it has finished, the run cannot be changed: its invoice_id cannot be cleared or moved, and
--   it cannot be reopened.
CREATE FUNCTION reread_run_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_row "InvoiceReread"%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM "InvoiceReread" WHERE run_id = OLD.id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  IF OLD.finished_at IS NOT NULL THEN
    IF NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'A finished re-read run cannot be changed.';
    END IF;
    RETURN NEW;
  END IF;
  -- NULL fails closed: an unsettled re-read never allows a link.
  IF NEW.invoice_id IS DISTINCT FROM OLD.invoice_id
     AND (v_row.outcome IS NOT DISTINCT FROM 'replaced'
          AND NEW.invoice_id IS NOT DISTINCT FROM v_row.replacement_invoice_id
          AND NEW.finished_at IS NOT NULL) IS NOT TRUE THEN
    RAISE EXCEPTION 'A re-read run is linked only through its replacement.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER reread_run_guard
  BEFORE UPDATE ON "ProcessingRun"
  FOR EACH ROW EXECUTE FUNCTION reread_run_guard();

-- Checked at commit when a re-read is settled: its run has finished, a replacement is the invoice that
-- run names, it was stored after the re-read was queued, and it is unapproved with no finding or money history. So a link cannot be
-- committed without its finished run, even by a direct write.
CREATE FUNCTION reread_settled_check() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_row "InvoiceReread"%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM "InvoiceReread" WHERE id = NEW.id;
  IF v_row.outcome IS NULL THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "ProcessingRun" p
    WHERE p.id = v_row.run_id AND p.finished_at IS NOT NULL
      AND p.invoice_id IS NOT DISTINCT FROM v_row.replacement_invoice_id
  ) THEN
    RAISE EXCEPTION 'A re-read is settled only together with its finished run.';
  END IF;
  -- An invoice that existed before this re-read was queued was not stored by it.
  IF v_row.outcome = 'replaced' AND NOT EXISTS (
    SELECT 1 FROM "Invoice" i WHERE i.id = v_row.replacement_invoice_id AND i.created_at >= v_row.queued_at
  ) THEN
    RAISE EXCEPTION 'The replacement must be the invoice this re-read stored.';
  END IF;
  IF v_row.outcome = 'replaced'
     AND (invoice_is_approved(v_row.customer_id, v_row.replacement_invoice_id) IS NOT FALSE
          OR invoice_has_history(v_row.replacement_invoice_id) IS NOT FALSE) THEN
    RAISE EXCEPTION 'The replacement must be a new, unapproved invoice for the same customer and document.';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER reread_settled_check
  AFTER INSERT OR UPDATE ON "InvoiceReread"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION reread_settled_check();

-- A replaced original is view-only. Every review write lands in one of these tables, so a write from
-- any path (a review function, a stale tab, a direct dd_app statement) is refused once the invoice is
-- replaced. complete_reread never writes the original, and reads are unaffected. The trigger names
-- start with a_ so they fire before the tables' other row triggers and give this message first.
CREATE FUNCTION replaced_invoice_view_only() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_invoice uuid;
BEGIN
  IF TG_TABLE_NAME = 'Invoice' THEN
    v_invoice := OLD.id;
    IF NEW IS NOT DISTINCT FROM OLD THEN
      RETURN NEW;
    END IF;
  ELSIF TG_OP = 'DELETE' THEN
    v_invoice := OLD.invoice_id;
  ELSE
    v_invoice := NEW.invoice_id;
  END IF;
  IF invoice_replaced(v_invoice) IS NOT FALSE AND v_invoice IS NOT NULL THEN
    RAISE EXCEPTION 'This invoice was replaced by a new read. It is view-only.';
  END IF;
  -- Nested, not ANDed: PL/pgSQL resolves OLD.invoice_id before it evaluates the
  -- condition, and "Invoice" has no such column.
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME <> 'Invoice' THEN
    IF OLD.invoice_id IS DISTINCT FROM NEW.invoice_id AND invoice_replaced(OLD.invoice_id) IS NOT FALSE THEN
      RAISE EXCEPTION 'This invoice was replaced by a new read. It is view-only.';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER a_replaced_invoice_view_only BEFORE UPDATE ON "Invoice"
  FOR EACH ROW EXECUTE FUNCTION replaced_invoice_view_only();
CREATE TRIGGER a_replaced_invoice_view_only BEFORE INSERT OR UPDATE OR DELETE ON "ElementValue"
  FOR EACH ROW EXECUTE FUNCTION replaced_invoice_view_only();
CREATE TRIGGER a_replaced_invoice_view_only BEFORE INSERT OR UPDATE OR DELETE ON "ChargeLine"
  FOR EACH ROW EXECUTE FUNCTION replaced_invoice_view_only();
CREATE TRIGGER a_replaced_invoice_view_only BEFORE INSERT OR UPDATE OR DELETE ON "HeaderFieldEvent"
  FOR EACH ROW EXECUTE FUNCTION replaced_invoice_view_only();
CREATE TRIGGER a_replaced_invoice_view_only BEFORE INSERT OR UPDATE OR DELETE ON "ElementConflictPick"
  FOR EACH ROW EXECUTE FUNCTION replaced_invoice_view_only();
CREATE TRIGGER a_replaced_invoice_view_only BEFORE INSERT OR UPDATE OR DELETE ON "PageAcknowledgement"
  FOR EACH ROW EXECUTE FUNCTION replaced_invoice_view_only();

-- The review functions check a stale review revision and the old-read state before they write, so on
-- their own they would refuse a replaced original with a less useful message. Each one now runs
-- behind a guard that takes the customer lock (the same first lock complete_reread takes, so the
-- check cannot race a replacement) and refuses with the view-only message. The original bodies are
-- renamed, unchanged, and only these guards can call them. The trigger above stays the backstop.
CREATE FUNCTION review_refuse_replaced(p_customer uuid, p_invoices uuid[]) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_invoice uuid;
BEGIN
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  FOREACH v_invoice IN ARRAY COALESCE(p_invoices, ARRAY[]::uuid[]) LOOP
    IF v_invoice IS NOT NULL AND invoice_replaced(v_invoice) IS NOT FALSE THEN
      RAISE EXCEPTION 'This invoice was replaced by a new read. It is view-only.';
    END IF;
  END LOOP;
END;
$$;

ALTER FUNCTION record_element_state(uuid, uuid, bigint, text, text, text, text, integer, jsonb, text, text, text)
  RENAME TO record_element_state_unguarded;
ALTER FUNCTION apply_line_edits(uuid, jsonb) RENAME TO apply_line_edits_unguarded;
ALTER FUNCTION acknowledge_invoice_page(uuid, uuid, text, integer) RENAME TO acknowledge_invoice_page_unguarded;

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
BEGIN
  PERFORM review_refuse_replaced(p_customer, ARRAY[p_invoice]);
  PERFORM record_element_state_unguarded(
    p_customer, p_invoice, p_expected, p_key, p_action, p_text, p_value, p_page, p_pick, p_reason,
    p_reviewer_sub, p_reviewer_name
  );
END;
$$;

CREATE FUNCTION apply_line_edits(p_customer uuid, p_edits jsonb) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  -- The same item lists apply_line_edits reads its invoices from.
  PERFORM review_refuse_replaced(p_customer, ARRAY(
    SELECT (item->>'invoice_id')::uuid
    FROM jsonb_array_elements(
      COALESCE(p_edits->'updates', '[]'::jsonb) || COALESCE(p_edits->'verify', '[]'::jsonb)
      || COALESCE(p_edits->'header', '[]'::jsonb) || COALESCE(p_edits->'retire', '[]'::jsonb)
      || COALESCE(p_edits->'insert', '[]'::jsonb) || COALESCE(p_edits->'fragments', '[]'::jsonb)
    ) AS item
  ));
  PERFORM apply_line_edits_unguarded(p_customer, p_edits);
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
BEGIN
  PERFORM review_refuse_replaced(p_customer, ARRAY[p_invoice]);
  PERFORM acknowledge_invoice_page_unguarded(p_customer, p_invoice, p_reviewer, p_page);
END;
$$;

REVOKE ALL ON FUNCTION review_refuse_replaced(uuid, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_element_state_unguarded(uuid, uuid, bigint, text, text, text, text, integer, jsonb, text, text, text) FROM PUBLIC, dd_app;
REVOKE ALL ON FUNCTION apply_line_edits_unguarded(uuid, jsonb) FROM PUBLIC, dd_app;
REVOKE ALL ON FUNCTION acknowledge_invoice_page_unguarded(uuid, uuid, text, integer) FROM PUBLIC, dd_app;
REVOKE ALL ON FUNCTION record_element_state(uuid, uuid, bigint, text, text, text, text, integer, jsonb, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION apply_line_edits(uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION acknowledge_invoice_page(uuid, uuid, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_element_state(uuid, uuid, bigint, text, text, text, text, integer, jsonb, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION apply_line_edits(uuid, jsonb) TO dd_app;
GRANT EXECUTE ON FUNCTION acknowledge_invoice_page(uuid, uuid, text, integer) TO dd_app;

-- ---------------------------------------------------------------------------
-- Writers. Lock order is customer, then invoice, then run.
-- ---------------------------------------------------------------------------
CREATE FUNCTION reread_lock(p_customer uuid, p_invoice uuid) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  PERFORM 1 FROM "Invoice" WHERE id = p_invoice AND customer_id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That invoice was not found.';
  END IF;
END;
$$;

-- Queues one re-read through the normal extract queue. Returns the new run id.
CREATE FUNCTION queue_reread(p_customer uuid, p_invoice uuid, p_actor text) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status text;
  v_document uuid;
  v_run uuid;
BEGIN
  IF p_actor IS NULL OR btrim(p_actor) = '' OR char_length(p_actor) > 200 THEN
    RAISE EXCEPTION 'A re-read needs a name.';
  END IF;
  PERFORM reread_lock(p_customer, p_invoice);
  v_status := invoice_reread_status(p_invoice);
  IF v_status IS DISTINCT FROM 'eligible' THEN
    RAISE EXCEPTION 'This invoice cannot be re-read (%).', COALESCE(v_status, 'complete');
  END IF;
  SELECT document_id INTO v_document FROM "Invoice" WHERE id = p_invoice;
  INSERT INTO "ProcessingRun" (customer_id, document_id, kind)
  VALUES (p_customer, v_document, 'extract')
  RETURNING id INTO v_run;
  INSERT INTO "InvoiceReread" (customer_id, invoice_id, document_id, run_id, queued_by)
  VALUES (p_customer, p_invoice, v_document, v_run, btrim(p_actor));
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_actor), 'invoice_reread_queued',
          jsonb_build_object('invoice_id', p_invoice, 'document_id', v_document, 'run_id', v_run));
  RETURN v_run;
END;
$$;

-- The worker locks customer, original invoice, then its run with the lease token, before it stores a re-read.
-- Returns false when the lease is lost or the re-read is no longer active.
CREATE FUNCTION reread_claim_lock(p_run uuid, p_lease uuid) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_row "InvoiceReread"%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM "InvoiceReread" WHERE run_id = p_run;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  PERFORM reread_lock(v_row.customer_id, v_row.invoice_id);
  PERFORM 1 FROM "ProcessingRun"
  WHERE id = p_run AND customer_id = v_row.customer_id AND lease_token = p_lease AND finished_at IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM "InvoiceReread" WHERE id = v_row.id AND outcome IS NULL FOR UPDATE;
  RETURN FOUND;
END;
$$;

-- True while the original can still be replaced: not replaced, not approved, its read still incomplete,
-- and no approval, finding or money history. Checked again when a re-read completes.
CREATE FUNCTION invoice_reread_open(invoice uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT invoice_replaced(i.id) IS FALSE
     AND invoice_is_approved(i.customer_id, i.id) IS FALSE
     AND invoice_read_incomplete(i.id) IS TRUE
     AND invoice_has_history(i.id) IS FALSE
  FROM "Invoice" i
  WHERE i.id = invoice;
$$;

-- Ends a re-read run that read its document. In one operation, under the customer, invoice and run
-- locks and the lease token, it:
--   1. checks the original can still be replaced (else the re-read fails as original_changed),
--   2. stores the new read through store_extraction, for the re-read's own customer and document,
--      so the replacement is always the invoice this exact run created,
--   3. keeps nothing if the new read is still incomplete (the re-read fails as reread_incomplete),
--   4. checks the replacement is unapproved with no finding or money history,
--   5. links the replacement and finishes the run with invoice_id set to it.
-- Returns the replacement id, or null when the re-read failed. The original is never edited.
CREATE FUNCTION complete_reread(
  p_run uuid, p_lease uuid, p_extraction jsonb, p_pages jsonb,
  p_model text, p_prompt text, p_schema text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_row "InvoiceReread"%ROWTYPE;
  v_new uuid;
  v_failure text;
BEGIN
  IF reread_claim_lock(p_run, p_lease) IS NOT TRUE THEN
    RAISE EXCEPTION 'The run lease was lost.';
  END IF;
  SELECT * INTO v_row FROM "InvoiceReread" WHERE run_id = p_run;
  IF invoice_reread_open(v_row.invoice_id) IS NOT TRUE THEN
    v_failure := 'original_changed';
  ELSE
    BEGIN
      v_new := store_extraction(
        p_extraction || jsonb_build_object('customer_id', v_row.customer_id, 'document_id', v_row.document_id)
      );
      IF invoice_read_incomplete(v_new) IS NOT FALSE THEN
        RAISE EXCEPTION USING ERRCODE = 'H4R01', MESSAGE = 'reread_incomplete';
      END IF;
    EXCEPTION WHEN SQLSTATE 'H4R01' THEN
      -- Rolls back everything this block stored.
      v_new := NULL;
      v_failure := 'reread_incomplete';
    END;
  END IF;
  IF v_failure IS NULL THEN
    IF invoice_is_approved(v_row.customer_id, v_new) IS NOT FALSE OR invoice_has_history(v_new) IS NOT FALSE
       OR NOT EXISTS (
         SELECT 1 FROM "Invoice"
         WHERE id = v_new AND customer_id = v_row.customer_id AND document_id = v_row.document_id
           AND approved_revision IS NULL AND approved_event_id IS NULL
       ) THEN
      RAISE EXCEPTION 'The replacement must be a new, unapproved invoice for the same customer and document.';
    END IF;
    UPDATE "InvoiceReread"
    SET outcome = 'replaced', replacement_invoice_id = v_new, finished_at = clock_timestamp()
    WHERE id = v_row.id;
    UPDATE "ProcessingRun"
    SET finished_at = now(), lease_token = NULL, leased_at = NULL, invoice_id = v_new,
        page_records = COALESCE(p_pages, '[]'::jsonb),
        model_version = p_model, prompt_version = p_prompt, schema_version = p_schema
    WHERE id = p_run AND lease_token = p_lease;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'The run lease was lost.';
    END IF;
    INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
    VALUES (v_row.customer_id, 'worker', 'invoice_replaced',
            jsonb_build_object('invoice_id', v_row.invoice_id, 'replacement_invoice_id', v_new, 'run_id', p_run));
    RETURN v_new;
  END IF;
  UPDATE "InvoiceReread"
  SET outcome = 'failed', reason = v_failure, finished_at = clock_timestamp()
  WHERE id = v_row.id;
  UPDATE "ProcessingRun"
  SET finished_at = now(), lease_token = NULL, leased_at = NULL,
      page_records = jsonb_build_array(jsonb_build_object('page', 1, 'status', 'failed', 'reason', v_failure, 'ungrounded', '[]'::jsonb)),
      model_version = p_model, prompt_version = p_prompt, schema_version = p_schema
  WHERE id = p_run AND lease_token = p_lease;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (v_row.customer_id, 'worker', 'invoice_reread_failed',
          jsonb_build_object('invoice_id', v_row.invoice_id, 'run_id', p_run, 'reason', v_failure));
  RETURN NULL;
END;
$$;

-- Records a re-read that ended without a replacement. The original stays as it was.
CREATE FUNCTION fail_reread(p_run uuid, p_lease uuid, p_reason text) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_row "InvoiceReread"%ROWTYPE;
BEGIN
  IF reread_claim_lock(p_run, p_lease) IS NOT TRUE THEN
    RETURN;
  END IF;
  SELECT * INTO v_row FROM "InvoiceReread" WHERE run_id = p_run;
  UPDATE "InvoiceReread"
  SET outcome = 'failed', reason = left(COALESCE(p_reason, 'failed'), 64), finished_at = clock_timestamp()
  WHERE id = v_row.id;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (v_row.customer_id, 'worker', 'invoice_reread_failed',
          jsonb_build_object('invoice_id', v_row.invoice_id, 'run_id', p_run, 'reason', left(COALESCE(p_reason, 'failed'), 64)));
END;
$$;

-- Ends re-reads the worker can no longer finish: out of attempts with an expired lease (a crash on the
-- final attempt), or a run that finished without settling its re-read (only possible before H4a's worker). Returns how many it ended.
CREATE FUNCTION fail_abandoned_rereads(p_lease_seconds double precision) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_row "InvoiceReread"%ROWTYPE;
  v_count integer := 0;
BEGIN
  FOR v_row IN
    SELECT r.* FROM "InvoiceReread" r
    JOIN "ProcessingRun" p ON p.id = r.run_id
    WHERE r.outcome IS NULL
      AND (p.finished_at IS NOT NULL
           OR (p.attempts >= 3 AND (p.lease_token IS NULL OR p.leased_at < now() - make_interval(secs => p_lease_seconds))))
    ORDER BY r.customer_id, r.invoice_id
  LOOP
    PERFORM reread_lock(v_row.customer_id, v_row.invoice_id);
    UPDATE "ProcessingRun"
    SET finished_at = now(), lease_token = NULL, leased_at = NULL,
        page_records = '[{"page": 1, "status": "failed", "reason": "worker_stopped", "ungrounded": []}]'::jsonb
    WHERE id = v_row.run_id AND finished_at IS NULL AND attempts >= 3
      AND (lease_token IS NULL OR leased_at < now() - make_interval(secs => p_lease_seconds));
    UPDATE "InvoiceReread"
    SET outcome = 'failed', reason = 'worker_stopped', finished_at = clock_timestamp()
    WHERE id = v_row.id AND outcome IS NULL
      AND EXISTS (SELECT 1 FROM "ProcessingRun" p WHERE p.id = v_row.run_id AND p.finished_at IS NOT NULL);
    IF FOUND THEN
      v_count := v_count + 1;
      INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
      VALUES (v_row.customer_id, 'worker', 'invoice_reread_failed',
              jsonb_build_object('invoice_id', v_row.invoice_id, 'run_id', v_row.run_id, 'reason', 'worker_stopped'));
    END IF;
  END LOOP;
  RETURN v_count;
END;
$$;


-- ---------------------------------------------------------------------------
-- Grants. dd_app reads InvoiceReread and writes it only through the functions.
-- ---------------------------------------------------------------------------
REVOKE ALL ON TABLE "InvoiceReread" FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE "InvoiceReread" FROM dd_app;
GRANT SELECT ON TABLE "InvoiceReread" TO dd_app;

REVOKE ALL ON FUNCTION invoice_replaced(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION invoice_read_incomplete(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION invoice_has_history(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION invoice_reread_status(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION invoice_approval_scope_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION reread_run_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION replaced_invoice_view_only() FROM PUBLIC;
REVOKE ALL ON FUNCTION reread_lock(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION queue_reread(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION reread_claim_lock(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION invoice_reread_open(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION reread_settled_check() FROM PUBLIC;
REVOKE ALL ON FUNCTION complete_reread(uuid, uuid, jsonb, jsonb, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION fail_reread(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION fail_abandoned_rereads(double precision) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION invoice_replaced(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION invoice_read_incomplete(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION invoice_has_history(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION invoice_reread_status(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION invoice_approval_scope_guard() TO dd_app;
GRANT EXECUTE ON FUNCTION reread_run_guard() TO dd_app;
GRANT EXECUTE ON FUNCTION replaced_invoice_view_only() TO dd_app;
GRANT EXECUTE ON FUNCTION queue_reread(uuid, uuid, text) TO dd_app;
GRANT EXECUTE ON FUNCTION reread_claim_lock(uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION invoice_reread_open(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION reread_settled_check() TO dd_app;
GRANT EXECUTE ON FUNCTION complete_reread(uuid, uuid, jsonb, jsonb, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION fail_reread(uuid, uuid, text) TO dd_app;
GRANT EXECUTE ON FUNCTION fail_abandoned_rereads(double precision) TO dd_app;
