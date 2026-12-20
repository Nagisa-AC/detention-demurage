-- Where an R3 (free time) finding took its free time from.
-- 'contract': a stored contract version, named by contract_version_id.
-- 'printed': the free time printed on the invoice, used only when no contract terms cover the dates.
-- Null on a row stored before this migration, and on every rule other than R3.
ALTER TABLE "Finding" ADD COLUMN "free_time_basis" TEXT;

ALTER TABLE "Finding" ADD CONSTRAINT "Finding_free_time_basis_check"
  CHECK (
    "free_time_basis" IS NULL
    OR ("rule" = 'R3' AND "free_time_basis" = 'contract' AND "contract_version_id" IS NOT NULL)
    OR ("rule" = 'R3' AND "free_time_basis" = 'printed' AND "contract_version_id" IS NULL)
  );
