-- Finding statuses and ledger kinds. The status is its own row, so a new rules run
-- does not reset it. Day 0 and day 1 share the row. Nothing here is backfilled.
-- The ledger stays insert-only. The realized total is not copied onto the status.

CREATE UNIQUE INDEX "Submission_id_customer_id_key" ON "Submission"("id", "customer_id");

CREATE TABLE "FindingStatus" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "rule" TEXT NOT NULL,
    "ground" TEXT NOT NULL,
    "part" TEXT NOT NULL,
    "line_key" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'identified',
    "approved_convention" TEXT,
    "approved_by" TEXT,
    "approval_source" TEXT,
    "instruction_note" TEXT,
    "submission_id" UUID,
    "reply_ref" TEXT,
    "agreed_amount" DECIMAL(12,2),
    "agreed_currency" VARCHAR(3),
    "drop_reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FindingStatus_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "FindingStatus_id_customer_id_key" ON "FindingStatus"("id", "customer_id");
CREATE UNIQUE INDEX "FindingStatus_identity_key"
  ON "FindingStatus"("customer_id", "invoice_id", "rule", "ground", "part", "line_key");
CREATE INDEX "FindingStatus_customer_id_idx" ON "FindingStatus"("customer_id");
CREATE INDEX "FindingStatus_invoice_id_idx" ON "FindingStatus"("invoice_id");

ALTER TABLE "FindingStatus" ADD CONSTRAINT "FindingStatus_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "FindingStatus" ADD CONSTRAINT "FindingStatus_invoice_id_customer_id_fkey"
  FOREIGN KEY ("invoice_id", "customer_id") REFERENCES "Invoice"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "FindingStatus" ADD CONSTRAINT "FindingStatus_submission_id_customer_id_fkey"
  FOREIGN KEY ("submission_id", "customer_id") REFERENCES "Submission"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "FindingStatus" ADD CONSTRAINT "FindingStatus_rule_check"
  CHECK (rule IN ('R1', 'R2', 'R3', 'R4', 'R5', 'manual'));
ALTER TABLE "FindingStatus" ADD CONSTRAINT "FindingStatus_ground_check"
  CHECK (ground IN ('missing_information', 'late_invoice', 'billing_error', 'duplicate_charge', 'unreasonable_charge'));
ALTER TABLE "FindingStatus" ADD CONSTRAINT "FindingStatus_part_check"
  CHECK (part IN ('lines', 'total'));
ALTER TABLE "FindingStatus" ADD CONSTRAINT "FindingStatus_status_check"
  CHECK (status IN ('identified', 'validated', 'approved', 'disputed', 'accepted', 'rejected', 'realized', 'dropped'));
ALTER TABLE "FindingStatus" ADD CONSTRAINT "FindingStatus_convention_check"
  CHECK (approved_convention IS NULL OR approved_convention IN ('day0', 'day1'));
ALTER TABLE "FindingStatus" ADD CONSTRAINT "FindingStatus_source_check"
  CHECK (approval_source IS NULL OR approval_source IN ('customer', 'staff'));
ALTER TABLE "FindingStatus" ADD CONSTRAINT "FindingStatus_approved_check"
  CHECK (
    status NOT IN ('approved', 'disputed', 'accepted', 'rejected', 'realized')
    OR (approved_convention IS NOT NULL AND approved_by IS NOT NULL AND approval_source IS NOT NULL)
  );
ALTER TABLE "FindingStatus" ADD CONSTRAINT "FindingStatus_staff_note_check"
  CHECK (approval_source IS DISTINCT FROM 'staff' OR length(btrim(instruction_note)) > 0);
ALTER TABLE "FindingStatus" ADD CONSTRAINT "FindingStatus_customer_note_check"
  CHECK (approval_source IS DISTINCT FROM 'customer' OR instruction_note IS NULL);
ALTER TABLE "FindingStatus" ADD CONSTRAINT "FindingStatus_disputed_check"
  CHECK (status <> 'disputed' OR submission_id IS NOT NULL);
ALTER TABLE "FindingStatus" ADD CONSTRAINT "FindingStatus_accepted_check"
  CHECK (
    status NOT IN ('accepted', 'realized')
    OR (length(btrim(reply_ref)) > 0 AND agreed_amount > 0 AND agreed_currency ~ '^[A-Z]{3}$')
  );
ALTER TABLE "FindingStatus" ADD CONSTRAINT "FindingStatus_rejected_check"
  CHECK (status <> 'rejected' OR length(btrim(reply_ref)) > 0);
ALTER TABLE "FindingStatus" ADD CONSTRAINT "FindingStatus_dropped_check"
  CHECK (status <> 'dropped' OR length(btrim(drop_reason)) > 0);
ALTER TABLE "FindingStatus" ADD CONSTRAINT "FindingStatus_agreed_check"
  CHECK (agreed_amount IS NULL OR agreed_amount > 0);

ALTER TABLE "Finding" ADD COLUMN "finding_status_id" UUID;
CREATE INDEX "Finding_finding_status_id_idx" ON "Finding"("finding_status_id");
ALTER TABLE "Finding" ADD CONSTRAINT "Finding_finding_status_id_customer_id_fkey"
  FOREIGN KEY ("finding_status_id", "customer_id") REFERENCES "FindingStatus"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "LedgerEntry" ADD COLUMN "finding_status_id" UUID;
ALTER TABLE "LedgerEntry" ADD COLUMN "charge_line_id" UUID;
ALTER TABLE "LedgerEntry" ADD COLUMN "recorded_by" TEXT;
ALTER TABLE "LedgerEntry" ADD COLUMN "proof_ref" TEXT;
ALTER TABLE "LedgerEntry" ADD COLUMN "reverses_entry_id" UUID;

ALTER TABLE "LedgerEntry" ALTER COLUMN "recorded_by" SET NOT NULL;

CREATE UNIQUE INDEX "LedgerEntry_id_customer_id_key" ON "LedgerEntry"("id", "customer_id");
CREATE INDEX "LedgerEntry_finding_status_id_idx" ON "LedgerEntry"("finding_status_id");
CREATE INDEX "LedgerEntry_charge_line_id_idx" ON "LedgerEntry"("charge_line_id");

ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_finding_status_id_customer_id_fkey"
  FOREIGN KEY ("finding_status_id", "customer_id") REFERENCES "FindingStatus"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_charge_line_id_customer_id_fkey"
  FOREIGN KEY ("charge_line_id", "customer_id") REFERENCES "ChargeLine"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_reverses_entry_id_customer_id_fkey"
  FOREIGN KEY ("reverses_entry_id", "customer_id") REFERENCES "LedgerEntry"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_kind_check"
  CHECK (kind IN (
    'claimed', 'waived', 'refund_confirmed', 'credit_issued', 'credit_applied',
    'reversed', 'written_off', 'prepayment_reduction_confirmed'
  ));
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_amount_check"
  CHECK (amount > 0);
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_recorded_by_check"
  CHECK (length(btrim(recorded_by)) > 0);
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_link_check"
  CHECK (finding_status_id IS NOT NULL OR charge_line_id IS NOT NULL);
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_proof_check"
  CHECK (kind NOT IN ('refund_confirmed', 'credit_issued', 'prepayment_reduction_confirmed') OR length(btrim(proof_ref)) > 0);
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_reversal_check"
  CHECK (kind <> 'reversed' OR reverses_entry_id IS NOT NULL);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "FindingStatus" TO dd_app;
REVOKE ALL ON TABLE "FindingStatus" FROM PUBLIC;
