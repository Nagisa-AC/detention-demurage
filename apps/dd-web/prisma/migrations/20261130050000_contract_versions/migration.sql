-- Contract versions. A saved version is kept forever. The only writes to one are
-- closing its end date and marking it superseded, once. Term values are never updated.
-- Nothing here is backfilled. The import command copies today's settings.

CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE "Contract" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "biller_id" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "source_kind" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Contract_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Contract_id_customer_id_key" ON "Contract"("id", "customer_id");
CREATE UNIQUE INDEX "Contract_customer_biller_reference_key"
  ON "Contract"("customer_id", "biller_id", "reference");
CREATE INDEX "Contract_customer_id_idx" ON "Contract"("customer_id");

ALTER TABLE "Contract" ADD CONSTRAINT "Contract_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "Contract" ADD CONSTRAINT "Contract_biller_id_customer_id_fkey"
  FOREIGN KEY ("biller_id", "customer_id") REFERENCES "Biller"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "Contract" ADD CONSTRAINT "Contract_source_kind_check"
  CHECK (source_kind IN ('service_contract', 'carrier_tariff', 'nvocc_terms', 'terminal_schedule'));
ALTER TABLE "Contract" ADD CONSTRAINT "Contract_reference_check"
  CHECK (length(btrim(reference)) > 0);

CREATE TABLE "ContractVersion" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "contract_id" UUID NOT NULL,
    "version_number" INTEGER NOT NULL,
    "effective_from" DATE NOT NULL,
    "effective_to" DATE,
    "note" TEXT NOT NULL DEFAULT '',
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "superseded_by" UUID,

    CONSTRAINT "ContractVersion_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ContractVersion_id_customer_id_key" ON "ContractVersion"("id", "customer_id");
CREATE UNIQUE INDEX "ContractVersion_number_key"
  ON "ContractVersion"("customer_id", "contract_id", "version_number");
CREATE INDEX "ContractVersion_customer_id_idx" ON "ContractVersion"("customer_id");

ALTER TABLE "ContractVersion" ADD CONSTRAINT "ContractVersion_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ContractVersion" ADD CONSTRAINT "ContractVersion_contract_id_customer_id_fkey"
  FOREIGN KEY ("contract_id", "customer_id") REFERENCES "Contract"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ContractVersion" ADD CONSTRAINT "ContractVersion_superseded_by_customer_id_fkey"
  FOREIGN KEY ("superseded_by", "customer_id") REFERENCES "ContractVersion"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ContractVersion" ADD CONSTRAINT "ContractVersion_number_check"
  CHECK (version_number > 0);
ALTER TABLE "ContractVersion" ADD CONSTRAINT "ContractVersion_window_check"
  CHECK (effective_to IS NULL OR effective_to >= effective_from);
ALTER TABLE "ContractVersion" ADD CONSTRAINT "ContractVersion_created_by_check"
  CHECK (length(btrim(created_by)) > 0);

-- A superseded version stays in the table and drops out of this check, so a correction
-- can reuse the same dates. Deferred so the new row can be inserted before the old one
-- is marked superseded. btree_gist supplies equality on the contract id beside the date range.
ALTER TABLE "ContractVersion" ADD CONSTRAINT "ContractVersion_no_overlap"
  EXCLUDE USING gist (
    contract_id WITH =,
    daterange(effective_from, COALESCE(effective_to, 'infinity'::date), '[]') WITH &&
  ) WHERE (superseded_by IS NULL)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE "ContractTerm" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "version_id" UUID NOT NULL,
    "term_type" TEXT NOT NULL,
    "charge" TEXT NOT NULL,
    "free_days" INTEGER,
    "day_basis" TEXT,
    "counts_weekends_holidays" BOOLEAN,
    "from_day" INTEGER,
    "to_day" INTEGER,
    "per_day" DECIMAL(12,2),
    "currency" VARCHAR(3),
    "source_section" TEXT NOT NULL,
    "source_page" INTEGER,
    "status" TEXT NOT NULL,
    "confirmed_by" TEXT NOT NULL,
    "confirmed_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "ContractTerm_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ContractTerm_id_customer_id_key" ON "ContractTerm"("id", "customer_id");
CREATE INDEX "ContractTerm_customer_id_idx" ON "ContractTerm"("customer_id");
CREATE INDEX "ContractTerm_version_id_idx" ON "ContractTerm"("version_id");

ALTER TABLE "ContractTerm" ADD CONSTRAINT "ContractTerm_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ContractTerm" ADD CONSTRAINT "ContractTerm_version_id_customer_id_fkey"
  FOREIGN KEY ("version_id", "customer_id") REFERENCES "ContractVersion"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ContractTerm" ADD CONSTRAINT "ContractTerm_type_check"
  CHECK (term_type IN ('free_time', 'rate'));
ALTER TABLE "ContractTerm" ADD CONSTRAINT "ContractTerm_charge_check"
  CHECK (charge IN ('demurrage', 'detention'));
ALTER TABLE "ContractTerm" ADD CONSTRAINT "ContractTerm_status_check"
  CHECK (status IN ('confirmed', 'needs_second_look'));
ALTER TABLE "ContractTerm" ADD CONSTRAINT "ContractTerm_basis_check"
  CHECK (day_basis IS NULL OR day_basis IN ('calendar', 'business'));
ALTER TABLE "ContractTerm" ADD CONSTRAINT "ContractTerm_page_check"
  CHECK (source_page IS NULL OR source_page > 0);
ALTER TABLE "ContractTerm" ADD CONSTRAINT "ContractTerm_currency_check"
  CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$');
ALTER TABLE "ContractTerm" ADD CONSTRAINT "ContractTerm_shape_check"
  CHECK (
    (
      term_type = 'free_time'
      AND free_days IS NOT NULL AND free_days >= 0
      AND day_basis IS NOT NULL
      AND counts_weekends_holidays IS NOT NULL
      AND from_day IS NULL AND to_day IS NULL AND per_day IS NULL AND currency IS NULL
    )
    OR
    (
      term_type = 'rate'
      AND from_day IS NOT NULL AND from_day >= 1
      AND per_day IS NOT NULL AND per_day >= 0
      AND currency IS NOT NULL
      AND (to_day IS NULL OR to_day >= from_day)
      AND free_days IS NULL AND day_basis IS NULL AND counts_weekends_holidays IS NULL
    )
  );

ALTER TABLE "Finding" ADD COLUMN "contract_version_id" UUID;
CREATE INDEX "Finding_contract_version_id_idx" ON "Finding"("contract_version_id");
ALTER TABLE "Finding" ADD CONSTRAINT "Finding_contract_version_id_customer_id_fkey"
  FOREIGN KEY ("contract_version_id", "customer_id") REFERENCES "ContractVersion"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE FUNCTION contract_version_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
     OR NEW.contract_id IS DISTINCT FROM OLD.contract_id
     OR NEW.version_number IS DISTINCT FROM OLD.version_number
     OR NEW.effective_from IS DISTINCT FROM OLD.effective_from
     OR NEW.note IS DISTINCT FROM OLD.note
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'A saved contract version cannot be edited.';
  END IF;
  IF NEW.superseded_by IS DISTINCT FROM OLD.superseded_by THEN
    IF OLD.superseded_by IS NOT NULL THEN
      RAISE EXCEPTION 'A superseded version cannot be superseded twice.';
    END IF;
    IF NEW.superseded_by IS NULL THEN
      RAISE EXCEPTION 'A saved contract version cannot be edited.';
    END IF;
  END IF;
  IF NEW.effective_to IS DISTINCT FROM OLD.effective_to THEN
    IF NEW.effective_to IS NULL OR (OLD.effective_to IS NOT NULL AND NEW.effective_to > OLD.effective_to) THEN
      RAISE EXCEPTION 'A contract version end date cannot be extended.';
    END IF;
    IF NEW.effective_to < NEW.effective_from THEN
      RAISE EXCEPTION 'A contract version end date cannot move before it starts.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER contract_version_guard
  BEFORE UPDATE ON "ContractVersion"
  FOR EACH ROW EXECUTE FUNCTION contract_version_guard();

CREATE FUNCTION contract_term_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'A saved contract term cannot be edited.';
END;
$$;

CREATE TRIGGER contract_term_guard
  BEFORE UPDATE OR DELETE ON "ContractTerm"
  FOR EACH ROW EXECUTE FUNCTION contract_term_guard();

CREATE FUNCTION contract_row_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'A saved contract cannot be edited.';
END;
$$;

CREATE TRIGGER contract_row_guard
  BEFORE UPDATE OR DELETE ON "Contract"
  FOR EACH ROW EXECUTE FUNCTION contract_row_guard();

GRANT SELECT, INSERT ON "Contract" TO dd_app;
GRANT SELECT, INSERT, UPDATE ON "ContractVersion" TO dd_app;
GRANT SELECT, INSERT ON "ContractTerm" TO dd_app;
REVOKE UPDATE, DELETE, TRUNCATE ON "Contract" FROM dd_app;
REVOKE DELETE, TRUNCATE ON "ContractVersion" FROM dd_app;
REVOKE UPDATE, DELETE, TRUNCATE ON "ContractTerm" FROM dd_app;
REVOKE ALL ON "Contract" FROM PUBLIC;
REVOKE ALL ON "ContractVersion" FROM PUBLIC;
REVOKE ALL ON "ContractTerm" FROM PUBLIC;
