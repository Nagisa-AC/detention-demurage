-- H2a extraction record and identity-conflict values.
-- An old approval stays in the audit log and no longer counts.

ALTER TABLE "Invoice" ADD COLUMN "extraction_record" JSONB;
ALTER TABLE "Invoice" ADD COLUMN "element_conflicts" JSONB;

ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_extraction_record_check"
  CHECK (
    "extraction_record" IS NULL
    OR (
      jsonb_typeof("extraction_record") = 'object'
      AND "extraction_record" ? 'extraction_policy'
      AND "extraction_record" ? 'extraction_id'
      AND "extraction_record" ? 'page_set'
      AND ("extraction_record"->'page_set') ? 'complete'
      AND "extraction_record"->>'extraction_policy' IS NOT NULL
      AND "extraction_record"->>'extraction_id' IS NOT NULL
      AND "extraction_record"->'page_set' IS NOT NULL
      AND ("extraction_record"->'page_set'->>'complete') IS NOT NULL
      AND "extraction_record"->>'extraction_policy' = 'extract-v1'
      AND "extraction_record"->>'extraction_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      AND jsonb_typeof("extraction_record"->'page_set') = 'object'
      AND ("extraction_record"->'page_set'->>'complete') = 'true'
    )
  );

ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_element_conflicts_check"
  CHECK ("element_conflicts" IS NULL OR jsonb_typeof("element_conflicts") = 'array');

CREATE UNIQUE INDEX "ProcessingRun_id_customer_id_key" ON "ProcessingRun"("id", "customer_id");

CREATE TABLE "DocumentConflict" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "processing_run_id" UUID NOT NULL,
    "field" TEXT NOT NULL,
    "page" INTEGER NOT NULL,
    "value" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DocumentConflict_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "DocumentConflict_customer_id_idx" ON "DocumentConflict"("customer_id");
CREATE INDEX "DocumentConflict_document_id_idx" ON "DocumentConflict"("document_id");

ALTER TABLE "DocumentConflict" ADD CONSTRAINT "DocumentConflict_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DocumentConflict" ADD CONSTRAINT "DocumentConflict_document_id_customer_id_fkey"
  FOREIGN KEY ("document_id", "customer_id") REFERENCES "Document"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DocumentConflict" ADD CONSTRAINT "DocumentConflict_processing_run_id_customer_id_fkey"
  FOREIGN KEY ("processing_run_id", "customer_id") REFERENCES "ProcessingRun"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "DocumentConflict" ADD CONSTRAINT "DocumentConflict_field_check"
  CHECK ("field" IN ('invoice_number', 'billing_party', 'billed_party', 'currency'));
ALTER TABLE "DocumentConflict" ADD CONSTRAINT "DocumentConflict_page_check"
  CHECK ("page" >= 1);
ALTER TABLE "DocumentConflict" ADD CONSTRAINT "DocumentConflict_value_check"
  CHECK (char_length("value") BETWEEN 1 AND 2000);

CREATE FUNCTION document_conflict_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'A saved identity conflict cannot be edited.';
END;
$$;

CREATE TRIGGER document_conflict_guard
  BEFORE UPDATE OR DELETE ON "DocumentConflict"
  FOR EACH ROW EXECUTE FUNCTION document_conflict_guard();

REVOKE ALL ON TABLE "DocumentConflict" FROM PUBLIC;
GRANT SELECT, INSERT ON TABLE "DocumentConflict" TO dd_app;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE "DocumentConflict" FROM dd_app;

CREATE FUNCTION review_v1_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.action = 'review_decision' AND NEW.payload->>'review_policy' = 'review-v1' THEN
    RAISE EXCEPTION 'A review-v1 approval cannot be recorded yet.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER review_v1_guard
  BEFORE INSERT ON "AuditEvent"
  FOR EACH ROW EXECUTE FUNCTION review_v1_guard();

CREATE OR REPLACE FUNCTION invoice_is_approved(customer uuid, invoice uuid) RETURNS boolean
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
      AND e.payload->>'review_policy' = 'review-v1'
  );
$$;
