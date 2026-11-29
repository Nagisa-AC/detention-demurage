-- A version's terms are written only in the transaction that creates the version.
-- One free-time row per charge, and rate tiers for one charge do not overlap.

ALTER TABLE "ContractVersion" ADD COLUMN "creating_txid" BIGINT NOT NULL DEFAULT txid_current();

CREATE OR REPLACE FUNCTION contract_version_guard() RETURNS trigger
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
     OR NEW.creating_txid IS DISTINCT FROM OLD.creating_txid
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

CREATE FUNCTION contract_term_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  created bigint;
BEGIN
  SELECT creating_txid INTO created
  FROM "ContractVersion"
  WHERE id = NEW.version_id AND customer_id = NEW.customer_id;
  IF created IS NULL OR created <> txid_current() THEN
    RAISE EXCEPTION 'A contract term can only be added when its version is created.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER contract_term_insert_guard
  BEFORE INSERT ON "ContractTerm"
  FOR EACH ROW EXECUTE FUNCTION contract_term_insert_guard();

CREATE UNIQUE INDEX "ContractTerm_free_time_key"
  ON "ContractTerm" (version_id, charge)
  WHERE term_type = 'free_time';

ALTER TABLE "ContractTerm" ADD CONSTRAINT "ContractTerm_rates_no_overlap"
  EXCLUDE USING gist (
    version_id WITH =,
    charge WITH =,
    int4range(from_day, CASE WHEN to_day IS NULL THEN NULL ELSE to_day + 1 END, '[)') WITH &&
  ) WHERE (term_type = 'rate');

-- A report for a rules run that recorded no settings version stores none, so the
-- exhibit can say the terms aren't recorded instead of copying a later version.
ALTER TABLE "ReportExport" ALTER COLUMN "settings_version" DROP NOT NULL;
