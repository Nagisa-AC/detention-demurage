-- A reissue link says invoice B replaces invoice A.
-- History is append-only. Withdrawing a link is a new row whose supersedes_id names the link.
-- A live link is a row with no successor.
-- FOR UPDATE needs UPDATE on Customer. dd_app already has that grant from the init migration.
-- The lock is taken before the graph check, so a second insert at READ COMMITTED sees the row the first committed.

CREATE TABLE "InvoiceReissue" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "original_invoice_id" UUID NOT NULL,
    "reissue_invoice_id" UUID NOT NULL,
    "note" TEXT NOT NULL,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "supersedes_id" UUID,

    CONSTRAINT "InvoiceReissue_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "InvoiceReissue_id_customer_id_key" ON "InvoiceReissue"("id", "customer_id");
CREATE UNIQUE INDEX "InvoiceReissue_supersedes_id_key"
  ON "InvoiceReissue"("supersedes_id") WHERE "supersedes_id" IS NOT NULL;
CREATE INDEX "InvoiceReissue_customer_id_idx" ON "InvoiceReissue"("customer_id");
CREATE INDEX "InvoiceReissue_original_invoice_id_idx" ON "InvoiceReissue"("original_invoice_id");
CREATE INDEX "InvoiceReissue_reissue_invoice_id_idx" ON "InvoiceReissue"("reissue_invoice_id");

ALTER TABLE "InvoiceReissue" ADD CONSTRAINT "InvoiceReissue_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "InvoiceReissue" ADD CONSTRAINT "InvoiceReissue_original_invoice_id_customer_id_fkey"
  FOREIGN KEY ("original_invoice_id", "customer_id") REFERENCES "Invoice"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "InvoiceReissue" ADD CONSTRAINT "InvoiceReissue_reissue_invoice_id_customer_id_fkey"
  FOREIGN KEY ("reissue_invoice_id", "customer_id") REFERENCES "Invoice"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "InvoiceReissue" ADD CONSTRAINT "InvoiceReissue_supersedes_id_customer_id_fkey"
  FOREIGN KEY ("supersedes_id", "customer_id") REFERENCES "InvoiceReissue"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "InvoiceReissue" ADD CONSTRAINT "InvoiceReissue_distinct_check"
  CHECK ("original_invoice_id" <> "reissue_invoice_id");
ALTER TABLE "InvoiceReissue" ADD CONSTRAINT "InvoiceReissue_not_self_check"
  CHECK ("supersedes_id" IS DISTINCT FROM "id");
ALTER TABLE "InvoiceReissue" ADD CONSTRAINT "InvoiceReissue_note_check"
  CHECK (char_length(btrim("note")) BETWEEN 1 AND 500);
ALTER TABLE "InvoiceReissue" ADD CONSTRAINT "InvoiceReissue_created_by_check"
  CHECK (char_length(btrim("created_by")) BETWEEN 1 AND 200);

CREATE FUNCTION invoice_is_approved(customer uuid, invoice uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM "Invoice" i
    JOIN "Document" d ON d.id = i.document_id AND d.customer_id = i.customer_id
    JOIN "AuditEvent" e ON e.customer_id = i.customer_id AND e.action = 'review_decision'
    WHERE i.id = invoice
      AND i.customer_id = customer
      AND e.payload->>'document_hash' = d.sha256
      AND e.payload->>'outcome' = 'approved'
  );
$$;

CREATE FUNCTION invoice_reissue_before_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  original_customer uuid;
  reissue_customer uuid;
  original_biller uuid;
  reissue_biller uuid;
  prior_customer uuid;
  prior_original uuid;
  prior_reissue uuid;
  prior_supersedes uuid;
  next_id uuid;
  successor uuid;
  steps integer;
BEGIN
  PERFORM 1 FROM "Customer" WHERE id = NEW.customer_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;

  IF NEW.original_invoice_id = NEW.reissue_invoice_id THEN
    RAISE EXCEPTION 'An invoice cannot replace itself.';
  END IF;

  IF NEW.supersedes_id IS NOT NULL THEN
    IF NEW.supersedes_id = NEW.id THEN
      RAISE EXCEPTION 'An invoice cannot replace itself.';
    END IF;
    SELECT customer_id, original_invoice_id, reissue_invoice_id, supersedes_id
      INTO prior_customer, prior_original, prior_reissue, prior_supersedes
    FROM "InvoiceReissue"
    WHERE id = NEW.supersedes_id;
    IF NOT FOUND OR prior_customer IS DISTINCT FROM NEW.customer_id THEN
      RAISE EXCEPTION 'An undo withdraws a link.';
    END IF;
    IF prior_supersedes IS NOT NULL THEN
      RAISE EXCEPTION 'An undo withdraws a link.';
    END IF;
    IF prior_original IS DISTINCT FROM NEW.original_invoice_id
       OR prior_reissue IS DISTINCT FROM NEW.reissue_invoice_id THEN
      RAISE EXCEPTION 'An undo names the same invoices as the link it withdraws.';
    END IF;
    IF EXISTS (SELECT 1 FROM "InvoiceReissue" WHERE supersedes_id = NEW.supersedes_id) THEN
      RAISE EXCEPTION 'That link was already withdrawn.';
    END IF;
    RETURN NEW;
  END IF;

  SELECT customer_id, biller_id INTO original_customer, original_biller
  FROM "Invoice" WHERE id = NEW.original_invoice_id;
  SELECT customer_id, biller_id INTO reissue_customer, reissue_biller
  FROM "Invoice" WHERE id = NEW.reissue_invoice_id;

  IF original_customer IS DISTINCT FROM NEW.customer_id
     OR reissue_customer IS DISTINCT FROM NEW.customer_id THEN
    RAISE EXCEPTION 'Both invoices belong to this customer.';
  END IF;

  IF original_biller IS NULL OR reissue_biller IS NULL OR original_biller IS DISTINCT FROM reissue_biller THEN
    RAISE EXCEPTION 'Both invoices need the same chosen billing party.';
  END IF;

  IF NOT invoice_is_approved(NEW.customer_id, NEW.original_invoice_id)
     OR NOT invoice_is_approved(NEW.customer_id, NEW.reissue_invoice_id) THEN
    RAISE EXCEPTION 'Both invoices must be approved.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "InvoiceReissue" live
    WHERE live.customer_id = NEW.customer_id
      AND live.supersedes_id IS NULL
      AND live.original_invoice_id = NEW.original_invoice_id
      AND NOT EXISTS (SELECT 1 FROM "InvoiceReissue" undo WHERE undo.supersedes_id = live.id)
  ) THEN
    RAISE EXCEPTION 'That invoice was already replaced.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "InvoiceReissue" live
    WHERE live.customer_id = NEW.customer_id
      AND live.supersedes_id IS NULL
      AND live.reissue_invoice_id = NEW.reissue_invoice_id
      AND NOT EXISTS (SELECT 1 FROM "InvoiceReissue" undo WHERE undo.supersedes_id = live.id)
  ) THEN
    RAISE EXCEPTION 'That invoice already replaces another.';
  END IF;

  next_id := NEW.reissue_invoice_id;
  steps := 0;
  WHILE next_id IS NOT NULL LOOP
    steps := steps + 1;
    IF steps > 1000 THEN
      RAISE EXCEPTION 'That link would cycle.';
    END IF;
    SELECT live.reissue_invoice_id INTO successor
    FROM "InvoiceReissue" live
    WHERE live.customer_id = NEW.customer_id
      AND live.supersedes_id IS NULL
      AND live.original_invoice_id = next_id
      AND NOT EXISTS (SELECT 1 FROM "InvoiceReissue" undo WHERE undo.supersedes_id = live.id);
    IF NOT FOUND THEN
      EXIT;
    END IF;
    IF successor = NEW.original_invoice_id OR successor = NEW.reissue_invoice_id THEN
      RAISE EXCEPTION 'That link would cycle.';
    END IF;
    next_id := successor;
  END LOOP;

  RETURN NEW;
END;
$$;

CREATE TRIGGER invoice_reissue_before_insert
  BEFORE INSERT ON "InvoiceReissue"
  FOR EACH ROW EXECUTE FUNCTION invoice_reissue_before_insert();

CREATE FUNCTION invoice_reissue_audit() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (
    NEW.customer_id,
    NEW.created_by,
    'invoice_reissue',
    jsonb_build_object(
      'id', NEW.id,
      'original_invoice_id', NEW.original_invoice_id,
      'reissue_invoice_id', NEW.reissue_invoice_id,
      'supersedes_id', NEW.supersedes_id
    )
  );
  RETURN NULL;
END;
$$;

CREATE TRIGGER invoice_reissue_audit
  AFTER INSERT ON "InvoiceReissue"
  FOR EACH ROW EXECUTE FUNCTION invoice_reissue_audit();

CREATE FUNCTION invoice_reissue_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'A reissue link cannot be edited.';
END;
$$;

CREATE TRIGGER invoice_reissue_guard
  BEFORE UPDATE OR DELETE ON "InvoiceReissue"
  FOR EACH ROW EXECUTE FUNCTION invoice_reissue_guard();

REVOKE ALL ON TABLE "InvoiceReissue" FROM PUBLIC;
GRANT SELECT, INSERT ON TABLE "InvoiceReissue" TO dd_app;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE "InvoiceReissue" FROM dd_app;

REVOKE ALL ON FUNCTION invoice_is_approved(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION invoice_reissue_before_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION invoice_reissue_audit() FROM PUBLIC;
REVOKE ALL ON FUNCTION invoice_reissue_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION invoice_is_approved(uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION invoice_reissue_before_insert() TO dd_app;
GRANT EXECUTE ON FUNCTION invoice_reissue_audit() TO dd_app;
GRANT EXECUTE ON FUNCTION invoice_reissue_guard() TO dd_app;
