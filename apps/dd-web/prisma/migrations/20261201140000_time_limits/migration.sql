-- Time-limit fields on a finding. Null on a row stored before this migration.
-- file_by is the estimated terminal deadline. It is not attorney-confirmed.
ALTER TABLE "Finding" ADD COLUMN "time_limit" TEXT;
ALTER TABLE "Finding" ADD COLUMN "file_by" DATE;
ALTER TABLE "Finding" ADD COLUMN "defense_only" BOOLEAN;
ALTER TABLE "Finding" ADD COLUMN "unknown_reason" TEXT;
ALTER TABLE "Finding" ADD COLUMN "party_kind" TEXT;

ALTER TABLE "Finding" ADD CONSTRAINT "Finding_time_limit_check"
  CHECK ("time_limit" IS NULL OR "time_limit" IN ('open', 'expired', 'straddles', 'unknown', 'contract'));
ALTER TABLE "Finding" ADD CONSTRAINT "Finding_unknown_reason_check"
  CHECK (
    "unknown_reason" IS NULL
    OR "unknown_reason" IN (
      'no_kind', 'no_lines', 'missing_line', 'missing_date', 'unparseable_date', 'reversed_dates'
    )
  );

-- Counts each change that can change a check result. A run stores the number it read.
-- now() is the start of a transaction, so a timestamp comparison can miss a change
-- that started before the run read its inputs and committed after.
ALTER TABLE "Customer" ADD COLUMN "eligibility_revision" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "Finding" ADD CONSTRAINT "Finding_party_kind_check"
  CHECK (
    "party_kind" IS NULL
    OR "party_kind" IN ('ocean_carrier', 'nvocc', 'terminal', 'trucker', 'chassis_provider')
  );

-- A mark says an approved invoice is still unpaid, and who said so.
-- History is append-only. Withdrawing a mark is a new row whose supersedes_id names the mark.
-- A live mark is a row with no successor. One live mark per invoice.
-- FOR UPDATE needs UPDATE on Customer. dd_app already has that grant from the init migration.

CREATE TABLE "InvoiceUnpaid" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "note" TEXT NOT NULL,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "supersedes_id" UUID,

    CONSTRAINT "InvoiceUnpaid_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "InvoiceUnpaid_id_customer_id_key" ON "InvoiceUnpaid"("id", "customer_id");
CREATE UNIQUE INDEX "InvoiceUnpaid_supersedes_id_key"
  ON "InvoiceUnpaid"("supersedes_id") WHERE "supersedes_id" IS NOT NULL;
CREATE INDEX "InvoiceUnpaid_customer_id_idx" ON "InvoiceUnpaid"("customer_id");
CREATE INDEX "InvoiceUnpaid_invoice_id_idx" ON "InvoiceUnpaid"("invoice_id");

ALTER TABLE "InvoiceUnpaid" ADD CONSTRAINT "InvoiceUnpaid_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "InvoiceUnpaid" ADD CONSTRAINT "InvoiceUnpaid_invoice_id_customer_id_fkey"
  FOREIGN KEY ("invoice_id", "customer_id") REFERENCES "Invoice"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "InvoiceUnpaid" ADD CONSTRAINT "InvoiceUnpaid_supersedes_id_customer_id_fkey"
  FOREIGN KEY ("supersedes_id", "customer_id") REFERENCES "InvoiceUnpaid"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "InvoiceUnpaid" ADD CONSTRAINT "InvoiceUnpaid_not_self_check"
  CHECK ("supersedes_id" IS DISTINCT FROM "id");
ALTER TABLE "InvoiceUnpaid" ADD CONSTRAINT "InvoiceUnpaid_note_check"
  CHECK (char_length(btrim("note")) BETWEEN 1 AND 500);
ALTER TABLE "InvoiceUnpaid" ADD CONSTRAINT "InvoiceUnpaid_created_by_check"
  CHECK (char_length(btrim("created_by")) BETWEEN 1 AND 200);

CREATE FUNCTION invoice_unpaid_before_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  prior_invoice uuid;
  prior_supersedes uuid;
BEGIN
  PERFORM 1 FROM "Customer" WHERE id = NEW.customer_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer does not exist.';
  END IF;
  IF NOT invoice_is_approved(NEW.customer_id, NEW.invoice_id) THEN
    RAISE EXCEPTION 'That invoice must be approved.';
  END IF;
  IF NEW.supersedes_id IS NULL THEN
    IF EXISTS (
      SELECT 1
      FROM "InvoiceUnpaid" mark
      WHERE mark.customer_id = NEW.customer_id
        AND mark.invoice_id = NEW.invoice_id
        AND mark.supersedes_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM "InvoiceUnpaid" undo WHERE undo.supersedes_id = mark.id
        )
    ) THEN
      RAISE EXCEPTION 'That invoice is already marked unpaid.';
    END IF;
  ELSE
    SELECT invoice_id, supersedes_id
      INTO prior_invoice, prior_supersedes
      FROM "InvoiceUnpaid"
      WHERE id = NEW.supersedes_id AND customer_id = NEW.customer_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'That mark is not for this customer.';
    END IF;
    IF prior_supersedes IS NOT NULL THEN
      RAISE EXCEPTION 'That row is already a withdrawal.';
    END IF;
    IF prior_invoice IS DISTINCT FROM NEW.invoice_id THEN
      RAISE EXCEPTION 'A withdrawal names the same invoice.';
    END IF;
    IF EXISTS (SELECT 1 FROM "InvoiceUnpaid" WHERE supersedes_id = NEW.supersedes_id) THEN
      RAISE EXCEPTION 'That mark was already withdrawn.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER invoice_unpaid_before_insert
  BEFORE INSERT ON "InvoiceUnpaid"
  FOR EACH ROW EXECUTE FUNCTION invoice_unpaid_before_insert();

CREATE FUNCTION invoice_unpaid_audit() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (
    NEW.customer_id,
    NEW.created_by,
    'invoice_unpaid',
    jsonb_build_object(
      'id', NEW.id,
      'invoice_id', NEW.invoice_id,
      'supersedes_id', NEW.supersedes_id
    )
  );
  RETURN NULL;
END;
$$;

CREATE TRIGGER invoice_unpaid_audit
  AFTER INSERT ON "InvoiceUnpaid"
  FOR EACH ROW EXECUTE FUNCTION invoice_unpaid_audit();

CREATE FUNCTION invoice_unpaid_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'An unpaid mark cannot be edited.';
END;
$$;

CREATE TRIGGER invoice_unpaid_guard
  BEFORE UPDATE OR DELETE ON "InvoiceUnpaid"
  FOR EACH ROW EXECUTE FUNCTION invoice_unpaid_guard();

REVOKE ALL ON TABLE "InvoiceUnpaid" FROM PUBLIC;
GRANT SELECT, INSERT ON TABLE "InvoiceUnpaid" TO dd_app;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE "InvoiceUnpaid" FROM dd_app;

REVOKE ALL ON FUNCTION invoice_unpaid_before_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION invoice_unpaid_audit() FROM PUBLIC;
REVOKE ALL ON FUNCTION invoice_unpaid_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION invoice_unpaid_before_insert() TO dd_app;
GRANT EXECUTE ON FUNCTION invoice_unpaid_audit() TO dd_app;
GRANT EXECUTE ON FUNCTION invoice_unpaid_guard() TO dd_app;

-- An approval, a reissue link or withdrawal, an unpaid mark or withdrawal, and a settings
-- save each insert one of these audit rows in the same transaction as the change.
-- A contract version has no audit row of its own, so its insert bumps the counter directly.
CREATE FUNCTION eligibility_revision_on_audit() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF (
    NEW.action = 'review_decision' AND NEW.payload->>'outcome' = 'approved'
  ) OR NEW.action IN ('invoice_reissue', 'invoice_unpaid', 'settings_saved') THEN
    UPDATE "Customer"
    SET eligibility_revision = eligibility_revision + 1
    WHERE id = NEW.customer_id;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER audit_event_eligibility_revision
  AFTER INSERT ON "AuditEvent"
  FOR EACH ROW EXECUTE FUNCTION eligibility_revision_on_audit();

CREATE FUNCTION eligibility_revision_on_contract() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  UPDATE "Customer"
  SET eligibility_revision = eligibility_revision + 1
  WHERE id = NEW.customer_id;
  RETURN NULL;
END;
$$;

CREATE TRIGGER contract_version_eligibility_revision
  AFTER INSERT ON "ContractVersion"
  FOR EACH ROW EXECUTE FUNCTION eligibility_revision_on_contract();

REVOKE ALL ON FUNCTION eligibility_revision_on_audit() FROM PUBLIC;
REVOKE ALL ON FUNCTION eligibility_revision_on_contract() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eligibility_revision_on_audit() TO dd_app;
GRANT EXECUTE ON FUNCTION eligibility_revision_on_contract() TO dd_app;

-- Portal findings stay as they were when the run recorded no time-limit policy.
-- A run that recorded one shows only open and contract findings.
GRANT CREATE ON SCHEMA public TO dd_portal_reader;

CREATE OR REPLACE FUNCTION portal_finding_rows()
RETURNS TABLE (invoice_number text, title text, plain_text text, currency text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN QUERY
  WITH published AS (
    SELECT DISTINCT ON (r.customer_id) r.customer_id, r.id, r.page_records
    FROM "ProcessingRun" r
    WHERE r.kind = 'rules'
      AND r.finished_at IS NOT NULL
      AND COALESCE(r.page_records->>'failed', 'false') <> 'true'
      AND EXISTS (
        SELECT 1 FROM "AuditEvent" e
        WHERE e.customer_id = r.customer_id
          AND e.action = 'results_published'
          AND e.payload->>'processing_run_id' = r.id::text
      )
    ORDER BY r.customer_id, r.started_at DESC, r.id DESC
  )
  SELECT i.invoice_number::text,
         CASE f.rule
           WHEN 'R1' THEN 'Missing information'
           WHEN 'R2' THEN 'Late invoice'
           WHEN 'R3' THEN 'Free time'
           WHEN 'R4' THEN 'Arithmetic'
           WHEN 'R5' THEN 'Duplicate charge'
           WHEN 'manual' THEN 'Reviewer note'
           ELSE 'Invoice correction'
         END::text,
         regexp_replace(f.explain, '\mR[1-5]\M', '', 'g')::text,
         f.currency::text
  FROM "Finding" f
  JOIN published p ON p.customer_id = f.customer_id AND p.id = f.processing_run_id
  JOIN "Invoice" i ON i.id = f.invoice_id AND i.customer_id = f.customer_id
  WHERE f.convention = portal_chosen_convention(p.page_records)
    AND (
      p.page_records->>'time_limit_policy' IS NULL
      OR f.time_limit IN ('open', 'contract')
    )
    AND EXISTS (
      SELECT 1
      FROM jsonb_array_elements(
        COALESCE(p.page_records->'invoices'->portal_chosen_convention(p.page_records), '[]'::jsonb)
      ) AS item
      WHERE item->>'invoice_id' = f.invoice_id::text
        AND item->>'do_not_pursue' IS DISTINCT FROM 'true'
        AND COALESCE(item->>'superseded_by', '') = ''
    )
  ORDER BY i.invoice_number, f.explain, f.id;
END
$fn$;

ALTER FUNCTION portal_finding_rows() OWNER TO dd_portal_reader;
REVOKE CREATE ON SCHEMA public FROM dd_portal_reader;
