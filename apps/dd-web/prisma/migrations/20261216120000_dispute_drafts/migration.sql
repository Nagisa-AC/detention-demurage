-- D1a. Dispute drafts: storage, integrity, eligibility, freshness, and carrier dispute contacts.
--
-- Tidemark will draft a factual dispute email per carrier invoice. This migration adds only the data layer:
--   1. Carrier dispute contacts, kept per customer and carrier (Biller), append-only, with who verified each.
--   2. A stable communication per invoice and immutable draft versions with their findings, evidence,
--      suggested attachments and a generation log. Every reference carries the customer, and the invoice
--      where the row must belong to the draft's invoice.
--   3. dispute_draft_basis: the one eligibility and freshness rule. It reuses the existing run, approval,
--      authorization, H4 and portal finding checks. dispute_draft_status reads it live on every call.
--   4. store_dispute_draft_version and record_dispute_draft_event: the only writers of draft rows.
--
-- Nothing existing changes behavior. Six unique indexes are added to existing tables so composite foreign
-- keys can pin a draft to its exact finding, finding status, document hash, contract version and invoice.
-- No money policy, rule, finding status, authorization, send, delivery or ledger change.
--
-- Each index build holds a short write lock on its table (Finding, FindingStatus, Document, ContractTerm,
-- ChargeLine, Biller). The tables are small; apply at a quiet moment.
--
-- Rollout, by hand: apply this migration, then merge. No worker change and no worker stop.
-- This is the only D1a migration. Review fixes were folded into this file, so it must not have been applied
-- anywhere in an earlier form.
-- Old app on the new schema: nothing old reads or writes these objects.
-- New app before this migration: the Dispute contacts page shows an error. Apply the migration first.
--
-- Known limitation: rules_run_is_fresh is customer-wide, so any approval change for a customer makes every
-- draft for that customer stale until the next published run. D3 has to handle this.

-- ---------------------------------------------------------------------------
-- 0. Unique indexes on existing tables, for composite foreign keys. id is already unique on each.
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX "Finding_id_customer_invoice_status_key"
  ON "Finding"(id, customer_id, invoice_id, finding_status_id);
CREATE UNIQUE INDEX "FindingStatus_id_customer_invoice_key"
  ON "FindingStatus"(id, customer_id, invoice_id);
CREATE UNIQUE INDEX "Document_id_customer_sha256_key"
  ON "Document"(id, customer_id, sha256);
CREATE UNIQUE INDEX "ContractTerm_id_version_customer_key"
  ON "ContractTerm"(id, version_id, customer_id);
-- Invoice(id, customer_id, document_id) is already unique (20261212120000_reread_replacement).
CREATE UNIQUE INDEX "ChargeLine_id_customer_invoice_key"
  ON "ChargeLine"(id, customer_id, invoice_id);
CREATE UNIQUE INDEX "Biller_id_customer_party_key"
  ON "Biller"(id, customer_id, party_id);

-- ---------------------------------------------------------------------------
-- 1. CarrierDisputeContact. Append-only. A replace or retire is a new row naming the row it follows.
--    A current row has no successor and is not a retire row.
-- ---------------------------------------------------------------------------
CREATE TABLE "CarrierDisputeContact" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "biller_id" UUID NOT NULL,
    "channel" TEXT NOT NULL,
    "email" TEXT,
    "portal_url" TEXT,
    "scope" TEXT NOT NULL,
    "scope_note" TEXT,
    "source_ref" TEXT NOT NULL,
    "verified_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "verified_by_sub" TEXT NOT NULL,
    "verified_by_name" TEXT NOT NULL,
    "supersedes_id" UUID,
    "retired" BOOLEAN NOT NULL DEFAULT false,
    "retire_reason" TEXT,
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "CarrierDisputeContact_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CarrierDisputeContact_channel_check" CHECK (
      (channel = 'email' AND email IS NOT NULL AND portal_url IS NULL
        AND email ~ '^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$' AND char_length(email) <= 254)
      OR (channel = 'carrier_portal' AND portal_url IS NOT NULL AND email IS NULL
        AND portal_url ~ '^https://[^\s]+$' AND char_length(portal_url) <= 2000)
    ),
    CONSTRAINT "CarrierDisputeContact_scope_check" CHECK (
      (scope = 'all_invoices' AND scope_note IS NULL)
      OR (scope = 'limited' AND scope_note IS NOT NULL AND char_length(btrim(scope_note)) BETWEEN 3 AND 500)
    ),
    CONSTRAINT "CarrierDisputeContact_source_check" CHECK (char_length(btrim(source_ref)) BETWEEN 3 AND 2000),
    CONSTRAINT "CarrierDisputeContact_retired_check" CHECK (
      (retired AND supersedes_id IS NOT NULL AND retire_reason IS NOT NULL AND char_length(btrim(retire_reason)) BETWEEN 3 AND 500)
      OR (NOT retired AND retire_reason IS NULL)
    ),
    CONSTRAINT "CarrierDisputeContact_staff_check" CHECK (
      char_length(btrim(verified_by_sub)) BETWEEN 1 AND 200 AND char_length(btrim(verified_by_name)) BETWEEN 1 AND 200
    )
);

CREATE INDEX "CarrierDisputeContact_customer_id_idx" ON "CarrierDisputeContact"("customer_id");
CREATE INDEX "CarrierDisputeContact_biller_id_idx" ON "CarrierDisputeContact"("biller_id");
CREATE UNIQUE INDEX "CarrierDisputeContact_id_customer_biller_key" ON "CarrierDisputeContact"(id, customer_id, biller_id);
-- One successor per row: a contact is replaced or retired once.
CREATE UNIQUE INDEX "CarrierDisputeContact_supersedes_id_key" ON "CarrierDisputeContact"("supersedes_id");

ALTER TABLE "CarrierDisputeContact" ADD CONSTRAINT "CarrierDisputeContact_biller_fkey"
  FOREIGN KEY ("biller_id", "customer_id") REFERENCES "Biller"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "CarrierDisputeContact" ADD CONSTRAINT "CarrierDisputeContact_supersedes_fkey"
  FOREIGN KEY ("supersedes_id", "customer_id", "biller_id")
  REFERENCES "CarrierDisputeContact"("id", "customer_id", "biller_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- 2. DisputeCommunication: the stable identity of one communication on one invoice.
--    D1 has one purpose. Follow-ups and later disputes on the same invoice get their own rows later.
-- ---------------------------------------------------------------------------
CREATE TABLE "DisputeCommunication" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "purpose" TEXT NOT NULL,
    "parent_communication_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT "DisputeCommunication_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputeCommunication_purpose_check" CHECK (purpose = 'initial_dispute'),
    CONSTRAINT "DisputeCommunication_parent_check" CHECK (parent_communication_id IS NULL OR parent_communication_id <> id)
);

CREATE INDEX "DisputeCommunication_customer_id_idx" ON "DisputeCommunication"("customer_id");
CREATE UNIQUE INDEX "DisputeCommunication_id_customer_invoice_key" ON "DisputeCommunication"(id, customer_id, invoice_id);
CREATE UNIQUE INDEX "DisputeCommunication_initial_key" ON "DisputeCommunication"(customer_id, invoice_id)
  WHERE purpose = 'initial_dispute';

ALTER TABLE "DisputeCommunication" ADD CONSTRAINT "DisputeCommunication_invoice_fkey"
  FOREIGN KEY ("invoice_id", "customer_id") REFERENCES "Invoice"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeCommunication" ADD CONSTRAINT "DisputeCommunication_parent_fkey"
  FOREIGN KEY ("parent_communication_id", "customer_id", "invoice_id")
  REFERENCES "DisputeCommunication"("id", "customer_id", "invoice_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- 3. DisputeDraftVersion: one immutable snapshot of the whole proposed email.
--    Children may be inserted only in the transaction that inserted the version (creating_txid).
-- ---------------------------------------------------------------------------
-- Brackets, braces and angle brackets are allowed: reviewed identifiers and later customer wording may hold
-- them. What is refused is an unresolved placeholder. D1b's templates use {{name}} and nothing else, so a
-- leftover is always {{ or }}; the other patterns catch common template leftovers. A subject is one line.
CREATE FUNCTION dispute_text_unresolved(p_text text) RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT p_text ~ '(\{\{|\}\}|\$\{|<%|%>|\[object )';
$$;

CREATE TABLE "DisputeDraftVersion" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "communication_id" UUID NOT NULL,
    "version_number" INTEGER NOT NULL,
    "parent_version_id" UUID,
    "baseline_version_id" UUID,
    "author_type" TEXT NOT NULL,
    "author_ref" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "triggered_by" TEXT NOT NULL,
    "change_reasons" TEXT[] NOT NULL,
    "change_summary" TEXT NOT NULL,
    "template_version" TEXT NOT NULL,
    "basis_policy" TEXT NOT NULL,
    "money_policy" TEXT NOT NULL,
    "convention" TEXT NOT NULL,
    "rules_run_id" UUID NOT NULL,
    "invoice_review_revision" BIGINT NOT NULL,
    "invoice_approved_event_id" UUID NOT NULL,
    "basis" JSONB NOT NULL,
    "basis_sha256" CHAR(64) NOT NULL,
    "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "recipient_email" TEXT,
    "portal_url" TEXT,
    "contact" JSONB NOT NULL,
    "deadline" JSONB NOT NULL,
    "facts" JSONB NOT NULL,
    "original_total" DECIMAL(12,2),
    "original_total_state" TEXT NOT NULL,
    "requested_amount" DECIMAL(12,2),
    "requested_currency" CHAR(3) NOT NULL,
    "amount_state" TEXT NOT NULL,
    "amount_reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "creating_txid" BIGINT NOT NULL DEFAULT txid_current(),
    CONSTRAINT "DisputeDraftVersion_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputeDraftVersion_number_check" CHECK (
      version_number >= 1 AND ((version_number = 1) = (parent_version_id IS NULL))
    ),
    CONSTRAINT "DisputeDraftVersion_author_check" CHECK (
      author_type = 'tidemark' AND baseline_version_id IS NULL AND author_ref ~ '^template:[a-z0-9-]+$'
    ),
    CONSTRAINT "DisputeDraftVersion_trigger_check" CHECK (
      trigger IN ('publish', 'finding_status', 'contact', 'staff_retry', 'reconcile')
      AND char_length(btrim(triggered_by)) BETWEEN 1 AND 200
    ),
    CONSTRAINT "DisputeDraftVersion_policy_check" CHECK (
      money_policy = 'money-v1' AND basis_policy = 'dispute-basis-v1' AND convention IN ('day0', 'day1')
      AND template_version ~ '^[a-z0-9-]{1,60}$' AND basis_sha256 ~ '^[0-9a-f]{64}$'
      AND cardinality(change_reasons) >= 1 AND char_length(change_summary) BETWEEN 1 AND 2000
    ),
    CONSTRAINT "DisputeDraftVersion_text_check" CHECK (
      char_length(btrim(subject)) BETWEEN 1 AND 300
      AND position(E'\n' IN subject) = 0 AND position(E'\r' IN subject) = 0
      AND char_length(btrim(body)) BETWEEN 1 AND 20000
      AND dispute_text_unresolved(subject) IS FALSE AND dispute_text_unresolved(body) IS FALSE
    ),
    CONSTRAINT "DisputeDraftVersion_channel_check" CHECK (
      (channel = 'email' AND recipient_email IS NOT NULL AND portal_url IS NULL)
      OR (channel = 'carrier_portal' AND portal_url IS NOT NULL AND recipient_email IS NULL)
      OR (channel = 'unknown' AND recipient_email IS NULL AND portal_url IS NULL)
    ),
    CONSTRAINT "DisputeDraftVersion_original_check" CHECK (
      (original_total_state IN ('complete', 'excludes_manual') AND original_total IS NOT NULL AND original_total >= 0)
      OR (original_total_state = 'not_calculable' AND original_total IS NULL)
    ),
    CONSTRAINT "DisputeDraftVersion_amount_check" CHECK (
      (amount_state = 'established' AND requested_amount IS NOT NULL AND requested_amount > 0 AND amount_reason IS NULL
        AND original_total_state = 'complete' AND requested_amount <= original_total)
      OR (amount_state = 'not_established' AND requested_amount IS NULL AND amount_reason IN (
        'whole_invoice_only', 'manual_finding_not_combined', 'currency_mismatch', 'printed_total_not_valid',
        'calculated_amount_zero', 'calculated_amount_unknown'
      ))
    ),
    CONSTRAINT "DisputeDraftVersion_currency_check" CHECK (requested_currency ~ '^[A-Z]{3}$')
);

CREATE INDEX "DisputeDraftVersion_customer_id_idx" ON "DisputeDraftVersion"("customer_id");
CREATE INDEX "DisputeDraftVersion_invoice_id_idx" ON "DisputeDraftVersion"("invoice_id");
CREATE UNIQUE INDEX "DisputeDraftVersion_number_key" ON "DisputeDraftVersion"(communication_id, version_number);
CREATE UNIQUE INDEX "DisputeDraftVersion_id_communication_key" ON "DisputeDraftVersion"(id, communication_id);
CREATE UNIQUE INDEX "DisputeDraftVersion_id_customer_invoice_key" ON "DisputeDraftVersion"(id, customer_id, invoice_id);

ALTER TABLE "DisputeDraftVersion" ADD CONSTRAINT "DisputeDraftVersion_communication_fkey"
  FOREIGN KEY ("communication_id", "customer_id", "invoice_id")
  REFERENCES "DisputeCommunication"("id", "customer_id", "invoice_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeDraftVersion" ADD CONSTRAINT "DisputeDraftVersion_parent_fkey"
  FOREIGN KEY ("parent_version_id", "communication_id")
  REFERENCES "DisputeDraftVersion"("id", "communication_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeDraftVersion" ADD CONSTRAINT "DisputeDraftVersion_baseline_fkey"
  FOREIGN KEY ("baseline_version_id", "communication_id")
  REFERENCES "DisputeDraftVersion"("id", "communication_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeDraftVersion" ADD CONSTRAINT "DisputeDraftVersion_run_fkey"
  FOREIGN KEY ("rules_run_id", "customer_id") REFERENCES "ProcessingRun"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- 4. DisputeDraftFinding: each finding in a version, pinned to its exact Finding row and status.
-- ---------------------------------------------------------------------------
CREATE TABLE "DisputeDraftFinding" (
    "version_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "finding_status_id" UUID NOT NULL,
    "finding_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "rule" TEXT NOT NULL,
    "ground" TEXT NOT NULL,
    "part" TEXT NOT NULL,
    "status_at_generation" TEXT NOT NULL,
    "authorization_id" UUID,
    "original_amount" DECIMAL(12,2),
    "currency" CHAR(3) NOT NULL,
    "amount_role" TEXT NOT NULL,
    "claim" JSONB NOT NULL,
    "facts" JSONB NOT NULL,
    CONSTRAINT "DisputeDraftFinding_pkey" PRIMARY KEY ("version_id", "finding_status_id"),
    CONSTRAINT "DisputeDraftFinding_position_check" CHECK (position >= 1),
    CONSTRAINT "DisputeDraftFinding_status_check" CHECK (
      (status_at_generation = 'validated' AND authorization_id IS NULL)
      OR (status_at_generation = 'approved' AND authorization_id IS NOT NULL)
    ),
    CONSTRAINT "DisputeDraftFinding_role_check" CHECK (
      (rule IN ('R1', 'R2') AND amount_role = 'whole_invoice')
      OR (rule IN ('R3', 'R4', 'R5') AND amount_role = 'counted')
      OR (rule = 'manual' AND amount_role = 'manual_not_combined')
    ),
    CONSTRAINT "DisputeDraftFinding_amount_check" CHECK (original_amount IS NULL OR original_amount >= 0)
);

CREATE INDEX "DisputeDraftFinding_customer_id_idx" ON "DisputeDraftFinding"("customer_id");
CREATE INDEX "DisputeDraftFinding_finding_status_id_idx" ON "DisputeDraftFinding"("finding_status_id");
CREATE UNIQUE INDEX "DisputeDraftFinding_position_key" ON "DisputeDraftFinding"(version_id, position);

ALTER TABLE "DisputeDraftFinding" ADD CONSTRAINT "DisputeDraftFinding_version_fkey"
  FOREIGN KEY ("version_id", "customer_id", "invoice_id")
  REFERENCES "DisputeDraftVersion"("id", "customer_id", "invoice_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- The exact finding row, and it must be that finding status's row on that invoice for that customer.
ALTER TABLE "DisputeDraftFinding" ADD CONSTRAINT "DisputeDraftFinding_finding_fkey"
  FOREIGN KEY ("finding_id", "customer_id", "invoice_id", "finding_status_id")
  REFERENCES "Finding"("id", "customer_id", "invoice_id", "finding_status_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeDraftFinding" ADD CONSTRAINT "DisputeDraftFinding_status_fkey"
  FOREIGN KEY ("finding_status_id", "customer_id", "invoice_id")
  REFERENCES "FindingStatus"("id", "customer_id", "invoice_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeDraftFinding" ADD CONSTRAINT "DisputeDraftFinding_authorization_fkey"
  FOREIGN KEY ("authorization_id", "customer_id", "finding_status_id")
  REFERENCES "FindingAuthorization"("id", "customer_id", "finding_status_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- 5. DisputeDraftEvidence: what supports a finding in the version. Durable ids only, never URLs.
-- ---------------------------------------------------------------------------
CREATE TABLE "DisputeDraftEvidence" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "version_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "finding_status_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "source_invoice_id" UUID,
    "document_id" UUID,
    "document_sha256" VARCHAR(64),
    "page" INTEGER,
    "charge_line_id" UUID,
    "line_since_revision" BIGINT,
    "element_key" TEXT,
    "element_field_version" BIGINT,
    "contract_version_id" UUID,
    "contract_term_id" UUID,
    "source_section" TEXT,
    "source_page" INTEGER,
    CONSTRAINT "DisputeDraftEvidence_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputeDraftEvidence_kind_check" CHECK (
      (kind = 'invoice_page' AND source_invoice_id = invoice_id AND document_id IS NOT NULL AND document_sha256 IS NOT NULL
        AND page >= 1 AND charge_line_id IS NULL AND element_key IS NULL AND contract_term_id IS NULL)
      OR (kind = 'charge_line' AND source_invoice_id = invoice_id AND charge_line_id IS NOT NULL AND line_since_revision IS NOT NULL
        AND document_id IS NULL AND element_key IS NULL AND contract_term_id IS NULL)
      OR (kind = 'element' AND source_invoice_id = invoice_id AND element_key IS NOT NULL AND element_field_version IS NOT NULL
        AND document_id IS NULL AND charge_line_id IS NULL AND contract_term_id IS NULL)
      OR (kind = 'contract_term' AND source_invoice_id IS NULL AND contract_version_id IS NOT NULL AND contract_term_id IS NOT NULL
        AND source_section IS NOT NULL AND document_id IS NULL AND charge_line_id IS NULL AND element_key IS NULL)
      OR (kind = 'related_invoice' AND source_invoice_id IS NOT NULL AND source_invoice_id <> invoice_id
        AND document_id IS NOT NULL AND document_sha256 IS NOT NULL AND charge_line_id IS NULL AND element_key IS NULL
        AND contract_term_id IS NULL)
      OR (kind = 'related_line' AND source_invoice_id IS NOT NULL AND source_invoice_id <> invoice_id
        AND charge_line_id IS NOT NULL AND line_since_revision IS NOT NULL AND document_id IS NULL AND element_key IS NULL
        AND contract_term_id IS NULL)
    ),
    CONSTRAINT "DisputeDraftEvidence_page_check" CHECK ((page IS NULL OR page >= 1) AND (source_page IS NULL OR source_page >= 1))
);

CREATE INDEX "DisputeDraftEvidence_customer_id_idx" ON "DisputeDraftEvidence"("customer_id");
CREATE INDEX "DisputeDraftEvidence_version_id_idx" ON "DisputeDraftEvidence"("version_id");
CREATE UNIQUE INDEX "DisputeDraftEvidence_position_key" ON "DisputeDraftEvidence"(version_id, finding_status_id, position);

ALTER TABLE "DisputeDraftEvidence" ADD CONSTRAINT "DisputeDraftEvidence_version_fkey"
  FOREIGN KEY ("version_id", "customer_id", "invoice_id")
  REFERENCES "DisputeDraftVersion"("id", "customer_id", "invoice_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- Evidence only for a finding included in the same version.
ALTER TABLE "DisputeDraftEvidence" ADD CONSTRAINT "DisputeDraftEvidence_finding_fkey"
  FOREIGN KEY ("version_id", "finding_status_id")
  REFERENCES "DisputeDraftFinding"("version_id", "finding_status_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeDraftEvidence" ADD CONSTRAINT "DisputeDraftEvidence_source_invoice_fkey"
  FOREIGN KEY ("source_invoice_id", "customer_id") REFERENCES "Invoice"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- The document hash must be the stored document's, and the document must be the source invoice's.
ALTER TABLE "DisputeDraftEvidence" ADD CONSTRAINT "DisputeDraftEvidence_document_fkey"
  FOREIGN KEY ("document_id", "customer_id", "document_sha256")
  REFERENCES "Document"("id", "customer_id", "sha256") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeDraftEvidence" ADD CONSTRAINT "DisputeDraftEvidence_invoice_document_fkey"
  FOREIGN KEY ("source_invoice_id", "customer_id", "document_id")
  REFERENCES "Invoice"("id", "customer_id", "document_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeDraftEvidence" ADD CONSTRAINT "DisputeDraftEvidence_line_fkey"
  FOREIGN KEY ("charge_line_id", "customer_id", "source_invoice_id")
  REFERENCES "ChargeLine"("id", "customer_id", "invoice_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeDraftEvidence" ADD CONSTRAINT "DisputeDraftEvidence_element_fkey"
  FOREIGN KEY ("source_invoice_id", "element_key")
  REFERENCES "ElementValue"("invoice_id", "element_key") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeDraftEvidence" ADD CONSTRAINT "DisputeDraftEvidence_contract_version_fkey"
  FOREIGN KEY ("contract_version_id", "customer_id")
  REFERENCES "ContractVersion"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- A contract term must belong to the named contract version.
ALTER TABLE "DisputeDraftEvidence" ADD CONSTRAINT "DisputeDraftEvidence_contract_term_fkey"
  FOREIGN KEY ("contract_term_id", "contract_version_id", "customer_id")
  REFERENCES "ContractTerm"("id", "version_id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- 6. DisputeDraftAttachment: proposed outgoing files. Separate from evidence. Linked to findings.
-- ---------------------------------------------------------------------------
CREATE TABLE "DisputeDraftAttachment" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "version_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "source_invoice_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "document_sha256" VARCHAR(64) NOT NULL,
    "role" TEXT NOT NULL,
    "suggested" BOOLEAN NOT NULL,
    "reason" TEXT NOT NULL,
    CONSTRAINT "DisputeDraftAttachment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputeDraftAttachment_role_check" CHECK (
      (role = 'invoice' AND source_invoice_id = invoice_id AND reason = 'disputed_invoice')
      OR (role = 'related_invoice' AND source_invoice_id <> invoice_id AND suggested = false
        AND reason = 'may_disclose_other_charges')
    )
);

CREATE INDEX "DisputeDraftAttachment_customer_id_idx" ON "DisputeDraftAttachment"("customer_id");
CREATE UNIQUE INDEX "DisputeDraftAttachment_document_key" ON "DisputeDraftAttachment"(version_id, document_id);
CREATE UNIQUE INDEX "DisputeDraftAttachment_id_version_key" ON "DisputeDraftAttachment"(id, version_id, customer_id);

ALTER TABLE "DisputeDraftAttachment" ADD CONSTRAINT "DisputeDraftAttachment_version_fkey"
  FOREIGN KEY ("version_id", "customer_id", "invoice_id")
  REFERENCES "DisputeDraftVersion"("id", "customer_id", "invoice_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeDraftAttachment" ADD CONSTRAINT "DisputeDraftAttachment_document_fkey"
  FOREIGN KEY ("document_id", "customer_id", "document_sha256")
  REFERENCES "Document"("id", "customer_id", "sha256") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeDraftAttachment" ADD CONSTRAINT "DisputeDraftAttachment_invoice_document_fkey"
  FOREIGN KEY ("source_invoice_id", "customer_id", "document_id")
  REFERENCES "Invoice"("id", "customer_id", "document_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "DisputeDraftAttachmentFinding" (
    "attachment_id" UUID NOT NULL,
    "version_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "finding_status_id" UUID NOT NULL,
    CONSTRAINT "DisputeDraftAttachmentFinding_pkey" PRIMARY KEY ("attachment_id", "finding_status_id")
);

ALTER TABLE "DisputeDraftAttachmentFinding" ADD CONSTRAINT "DisputeDraftAttachmentFinding_attachment_fkey"
  FOREIGN KEY ("attachment_id", "version_id", "customer_id")
  REFERENCES "DisputeDraftAttachment"("id", "version_id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE INDEX "DisputeDraftAttachmentFinding_customer_id_idx" ON "DisputeDraftAttachmentFinding"("customer_id");
ALTER TABLE "DisputeDraftAttachmentFinding" ADD CONSTRAINT "DisputeDraftAttachmentFinding_finding_fkey"
  FOREIGN KEY ("version_id", "finding_status_id")
  REFERENCES "DisputeDraftFinding"("version_id", "finding_status_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- 7. DisputeDraftEvent: append-only generation log.
-- ---------------------------------------------------------------------------
CREATE TABLE "DisputeDraftEvent" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "communication_id" UUID,
    "version_id" UUID,
    "basis_sha256" CHAR(64),
    "outcome" TEXT NOT NULL,
    "reason_code" TEXT NOT NULL,
    "detail" TEXT,
    "trigger" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT "DisputeDraftEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputeDraftEvent_outcome_check" CHECK (
      (outcome IN ('created', 'unchanged') AND version_id IS NOT NULL AND basis_sha256 IS NOT NULL)
      OR (outcome = 'failed' AND version_id IS NULL)
      OR (outcome = 'withdrawn' AND version_id IS NULL AND basis_sha256 IS NULL)
    ),
    CONSTRAINT "DisputeDraftEvent_reason_check" CHECK (reason_code ~ '^[a-z_]{1,60}$'),
    CONSTRAINT "DisputeDraftEvent_detail_check" CHECK (detail IS NULL OR char_length(detail) <= 500),
    CONSTRAINT "DisputeDraftEvent_trigger_check" CHECK (
      trigger IN ('publish', 'finding_status', 'contact', 'staff_retry', 'reconcile')
      AND char_length(btrim(actor)) BETWEEN 1 AND 200
    )
);

CREATE INDEX "DisputeDraftEvent_customer_id_idx" ON "DisputeDraftEvent"("customer_id");
CREATE INDEX "DisputeDraftEvent_invoice_id_idx" ON "DisputeDraftEvent"("invoice_id", "at");

ALTER TABLE "DisputeDraftEvent" ADD CONSTRAINT "DisputeDraftEvent_invoice_fkey"
  FOREIGN KEY ("invoice_id", "customer_id") REFERENCES "Invoice"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeDraftEvent" ADD CONSTRAINT "DisputeDraftEvent_communication_fkey"
  FOREIGN KEY ("communication_id", "customer_id", "invoice_id")
  REFERENCES "DisputeCommunication"("id", "customer_id", "invoice_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeDraftEvent" ADD CONSTRAINT "DisputeDraftEvent_version_fkey"
  FOREIGN KEY ("version_id", "customer_id", "invoice_id")
  REFERENCES "DisputeDraftVersion"("id", "customer_id", "invoice_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- 8. Immutability. Every role is refused; TRUNCATE is revoked below.
-- ---------------------------------------------------------------------------
CREATE FUNCTION dispute_row_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'Dispute draft history is kept as it was.';
END;
$$;

CREATE TRIGGER dispute_row_immutable BEFORE UPDATE OR DELETE ON "CarrierDisputeContact"
  FOR EACH ROW EXECUTE FUNCTION dispute_row_immutable();
CREATE TRIGGER dispute_row_immutable BEFORE UPDATE OR DELETE ON "DisputeCommunication"
  FOR EACH ROW EXECUTE FUNCTION dispute_row_immutable();
CREATE TRIGGER dispute_row_immutable BEFORE UPDATE OR DELETE ON "DisputeDraftVersion"
  FOR EACH ROW EXECUTE FUNCTION dispute_row_immutable();
CREATE TRIGGER dispute_row_immutable BEFORE UPDATE OR DELETE ON "DisputeDraftFinding"
  FOR EACH ROW EXECUTE FUNCTION dispute_row_immutable();
CREATE TRIGGER dispute_row_immutable BEFORE UPDATE OR DELETE ON "DisputeDraftEvidence"
  FOR EACH ROW EXECUTE FUNCTION dispute_row_immutable();
CREATE TRIGGER dispute_row_immutable BEFORE UPDATE OR DELETE ON "DisputeDraftAttachment"
  FOR EACH ROW EXECUTE FUNCTION dispute_row_immutable();
CREATE TRIGGER dispute_row_immutable BEFORE UPDATE OR DELETE ON "DisputeDraftAttachmentFinding"
  FOR EACH ROW EXECUTE FUNCTION dispute_row_immutable();
CREATE TRIGGER dispute_row_immutable BEFORE UPDATE OR DELETE ON "DisputeDraftEvent"
  FOR EACH ROW EXECUTE FUNCTION dispute_row_immutable();

-- A version's children are written in the transaction that wrote the version, and never later.
CREATE FUNCTION dispute_version_child_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "DisputeDraftVersion" v
    WHERE v.id = NEW.version_id AND v.creating_txid = txid_current()
  ) THEN
    RAISE EXCEPTION 'A completed draft version cannot be changed.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER dispute_version_child_guard BEFORE INSERT ON "DisputeDraftFinding"
  FOR EACH ROW EXECUTE FUNCTION dispute_version_child_guard();
CREATE TRIGGER dispute_version_child_guard BEFORE INSERT ON "DisputeDraftEvidence"
  FOR EACH ROW EXECUTE FUNCTION dispute_version_child_guard();
CREATE TRIGGER dispute_version_child_guard BEFORE INSERT ON "DisputeDraftAttachment"
  FOR EACH ROW EXECUTE FUNCTION dispute_version_child_guard();
CREATE TRIGGER dispute_version_child_guard BEFORE INSERT ON "DisputeDraftAttachmentFinding"
  FOR EACH ROW EXECUTE FUNCTION dispute_version_child_guard();

-- At commit, a version has at least one finding and its findings are numbered 1..N with no gap.
CREATE FUNCTION dispute_version_complete() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_count integer;
  v_max integer;
BEGIN
  SELECT count(*), max(position) INTO v_count, v_max FROM "DisputeDraftFinding" WHERE version_id = NEW.id;
  IF v_count = 0 OR v_max IS DISTINCT FROM v_count THEN
    RAISE EXCEPTION 'A draft version needs its findings.';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER dispute_version_complete
  AFTER INSERT ON "DisputeDraftVersion"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION dispute_version_complete();

-- ---------------------------------------------------------------------------
-- 9. Contacts and deadline, from reviewed invoice elements and the staff directory.
-- ---------------------------------------------------------------------------

-- A reviewed element: present, and either verified by staff or grounded on its page.
CREATE FUNCTION dispute_element_reviewed(p_state text, p_status text) RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT p_state = 'present' AND p_status IN ('automatic', 'verified', 'corrected');
$$;

-- Reads the email addresses in a reviewed dispute_contact value. The text is cut into tokens at white space
-- and at , ; < > ( ) [ ] |. A token with an @ must be one whole address, after a trailing full stop, one pair
-- of quotation marks around the whole token and a leading "mailto:" are removed. Nothing is ever taken from
-- inside a token, so "a@b@line.com", "Email:ar@line.com" or "ops@line.com/disputes" are reported as
-- unsupported, never read as a shorter address.
-- An apostrophe or a double quote is never a place to cut: "o'brien@line.com" is read whole (an apostrophe is
-- allowed inside the name, not at either end of it), and "'o'brien@line.com" or "\"ar\"@line.com" are
-- unsupported. Cutting there would turn o'brien@line.com into brien@line.com.
CREATE FUNCTION dispute_invoice_emails(p_text text) RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_token text;
  v_emails text[] := ARRAY[]::text[];
  v_unsupported boolean := false;
BEGIN
  FOR v_token IN SELECT t FROM regexp_split_to_table(COALESCE(p_text, ''), '[\s,;<>()\[\]|]+') AS t LOOP
    CONTINUE WHEN position('@' IN v_token) = 0;
    v_token := regexp_replace(v_token, '\.+$', '');
    IF v_token ~ '^''.*''$' OR v_token ~ '^".*"$' THEN
      v_token := substr(v_token, 2, char_length(v_token) - 2);
    END IF;
    v_token := regexp_replace(v_token, '^mailto:', '', 'i');
    v_token := regexp_replace(v_token, '\.+$', '');
    IF char_length(v_token) <= 254
       AND v_token ~ '^[A-Za-z0-9._%+''-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$'
       AND v_token !~ '(^\.|\.\.|\.@|@-|-\.|\.-|^''|''@)' THEN
      IF NOT (lower(v_token) = ANY (v_emails)) THEN
        v_emails := array_append(v_emails, lower(v_token));
      END IF;
    ELSE
      v_unsupported := true;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('emails', to_jsonb(v_emails), 'unsupported', v_unsupported);
END;
$$;

-- True when the text is only a telephone number: digits (at least 7) with + ( ) . - / x and spaces, with or
-- without one of a few labels (tel, telephone, phone, ph, fax, call, ext). Anything else is not interpreted.
CREATE FUNCTION dispute_phone_only(p_text text) RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT lower(COALESCE(p_text, '')) ~ '^(\s|[0-9+().:/x-]|tel|telephone|phone|ph|fax|call|ext)+$'
     AND char_length(regexp_replace(COALESCE(p_text, ''), '[^0-9]', '', 'g')) >= 7;
$$;

-- Where the dispute goes. invoice_contact says what the reviewed invoice gives:
--   none         no reviewed dispute contact on the invoice. A directory contact may be used.
--   phone_only   reviewed text that is only a telephone number. A directory contact may be used.
--   instructions reviewed text with no address that is more than a telephone number: "Submit through the
--                carrier portal only", a postal address, a name. It may say how the dispute must be sent, and
--                this function does not interpret it. Nothing is selected, so an email from the directory
--                can never silently override it. The text is returned as invoice_instructions.
--   one_email    exactly one address. It is used, and a differing directory row becomes a note.
--   ambiguous    more than one address. Nothing is selected.
--   unsupported  something that looks like an address but is not a whole one. Nothing is selected.
-- For instructions, ambiguous and unsupported, invoice_emails and the directory rows are kept as candidates
-- and needs_confirmation is true. D1a selects nothing for them; a person confirms the recipient in a later step.
CREATE FUNCTION dispute_contact_resolution(p_customer uuid, p_invoice uuid, p_party text) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_contact "ElementValue"%ROWTYPE;
  v_link "ElementValue"%ROWTYPE;
  v_biller uuid;
  v_emails text[] := ARRAY[]::text[];
  v_read jsonb;
  v_invoice_contact text := 'none';
  v_invoice_email text;
  v_instructions text;
  v_candidates jsonb := '[]'::jsonb;
  v_history jsonb := '[]'::jsonb;
  v_all jsonb;
  v_destinations integer;
  v_limited integer;
  v_notes text[] := ARRAY[]::text[];
  v_pick jsonb;
  v_element jsonb := NULL;
  v_link_out jsonb := NULL;
BEGIN
  SELECT * INTO v_contact FROM "ElementValue"
  WHERE invoice_id = p_invoice AND customer_id = p_customer AND element_key = 'dispute_contact';
  SELECT * INTO v_link FROM "ElementValue"
  WHERE invoice_id = p_invoice AND customer_id = p_customer AND element_key = 'dispute_info_link';

  IF v_contact.id IS NOT NULL THEN
    v_element := jsonb_build_object(
      'state', v_contact.state, 'verification_status', v_contact.verification_status,
      'field_version', v_contact.field_version, 'page', v_contact.page
    );
    IF dispute_element_reviewed(v_contact.state, v_contact.verification_status) IS TRUE THEN
      v_read := dispute_invoice_emails(COALESCE(v_contact.value, v_contact.text, ''));
      SELECT COALESCE(array_agg(e ORDER BY e), ARRAY[]::text[]) INTO v_emails FROM jsonb_array_elements_text(v_read->'emails') e;
      IF (v_read->>'unsupported')::boolean THEN
        -- Something on the invoice looks like an address but is not one this function can read whole.
        v_invoice_contact := 'unsupported';
        v_notes := array_append(v_notes, 'invoice_contact_unsupported');
      ELSIF cardinality(v_emails) = 1 THEN
        v_invoice_contact := 'one_email';
        v_invoice_email := v_emails[1];
      ELSIF cardinality(v_emails) > 1 THEN
        v_invoice_contact := 'ambiguous';
        v_notes := array_append(v_notes, 'invoice_contact_ambiguous');
      ELSIF dispute_phone_only(COALESCE(v_contact.value, v_contact.text, '')) THEN
        v_invoice_contact := 'phone_only';
        v_notes := array_append(v_notes, 'invoice_contact_phone_only');
      ELSIF btrim(COALESCE(v_contact.value, v_contact.text, '')) <> '' THEN
        v_invoice_contact := 'instructions';
        v_instructions := btrim(COALESCE(v_contact.value, v_contact.text, ''));
        v_notes := array_append(v_notes, 'invoice_contact_instructions');
      END IF;
    END IF;
  END IF;
  IF v_link.id IS NOT NULL AND dispute_element_reviewed(v_link.state, v_link.verification_status) IS TRUE THEN
    v_link_out := jsonb_build_object(
      'text', COALESCE(v_link.value, v_link.text), 'page', v_link.page, 'field_version', v_link.field_version
    );
  END IF;

  SELECT b.id INTO v_biller FROM "Biller" b WHERE b.customer_id = p_customer AND b.party_id = p_party;
  IF v_biller IS NOT NULL THEN
    SELECT COALESCE(jsonb_agg(c.id ORDER BY c.id), '[]'::jsonb) INTO v_history
    FROM "CarrierDisputeContact" c WHERE c.customer_id = p_customer AND c.biller_id = v_biller;
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id', c.id, 'channel', c.channel, 'email', c.email, 'portal_url', c.portal_url,
             'scope', c.scope, 'scope_note', c.scope_note, 'source_ref', c.source_ref,
             'verified_at', c.verified_at, 'verified_by_name', c.verified_by_name
           ) ORDER BY c.id), '[]'::jsonb)
    INTO v_candidates
    FROM "CarrierDisputeContact" c
    WHERE c.customer_id = p_customer AND c.biller_id = v_biller AND c.retired = false
      AND NOT EXISTS (SELECT 1 FROM "CarrierDisputeContact" n WHERE n.supersedes_id = c.id);
  END IF;

  SELECT COALESCE(jsonb_agg(c ORDER BY c->>'id'), '[]'::jsonb) INTO v_all
  FROM jsonb_array_elements(v_candidates) c WHERE c->>'scope' = 'all_invoices';
  SELECT count(DISTINCT concat_ws('|', c->>'channel', lower(c->>'email'), c->>'portal_url')) INTO v_destinations
  FROM jsonb_array_elements(v_all) c;
  SELECT count(*) INTO v_limited FROM jsonb_array_elements(v_candidates) c WHERE c->>'scope' = 'limited';
  IF v_limited > 0 THEN
    v_notes := array_append(v_notes, 'limited_scope_candidates');
  END IF;

  IF v_invoice_email IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_all) c
      WHERE NOT (c->>'channel' = 'email' AND lower(c->>'email') = v_invoice_email)
    ) THEN
      v_notes := array_append(v_notes, 'directory_differs');
    END IF;
    RETURN jsonb_build_object(
      'channel', 'email', 'recipient_email', v_invoice_email, 'portal_url', NULL,
      'source', 'invoice', 'contact_id', NULL, 'invoice_element', v_element, 'instructions_link', v_link_out,
      'invoice_contact', v_invoice_contact, 'invoice_emails', to_jsonb(v_emails),
      'candidates', v_candidates, 'history_ids', v_history, 'notes', to_jsonb(v_notes)
    );
  END IF;

  -- The invoice names more than one address, one that cannot be read whole, or gives instructions with no
  -- address. The directory must not decide for it: nothing is selected, the invoice text and directory rows
  -- stay as candidates, and a person confirms the recipient later.
  IF v_invoice_contact IN ('ambiguous', 'unsupported', 'instructions') THEN
    RETURN jsonb_build_object(
      'channel', 'unknown', 'recipient_email', NULL, 'portal_url', NULL,
      'source', 'none', 'contact_id', NULL, 'invoice_element', v_element, 'instructions_link', v_link_out,
      'invoice_contact', v_invoice_contact, 'invoice_emails', to_jsonb(v_emails), 'needs_confirmation', true,
      'invoice_instructions', v_instructions,
      'candidates', v_candidates, 'history_ids', v_history, 'notes', to_jsonb(v_notes)
    );
  END IF;

  IF v_destinations = 1 THEN
    SELECT c INTO v_pick FROM jsonb_array_elements(v_all) c ORDER BY c->>'verified_at' DESC, c->>'id' LIMIT 1;
    RETURN jsonb_build_object(
      'channel', v_pick->>'channel', 'recipient_email', v_pick->>'email', 'portal_url', v_pick->>'portal_url',
      'source', 'directory', 'contact_id', v_pick->>'id', 'invoice_element', v_element, 'instructions_link', v_link_out,
      'invoice_contact', v_invoice_contact, 'invoice_emails', to_jsonb(v_emails),
      'candidates', v_candidates, 'history_ids', v_history, 'notes', to_jsonb(v_notes)
    );
  END IF;

  IF v_destinations > 1 THEN
    v_notes := array_append(v_notes, 'conflicting');
  ELSIF v_limited = 0 THEN
    v_notes := array_append(v_notes, 'no_contact');
  END IF;
  RETURN jsonb_build_object(
    'channel', 'unknown', 'recipient_email', NULL, 'portal_url', NULL,
    'source', 'none', 'contact_id', NULL, 'invoice_element', v_element, 'instructions_link', v_link_out,
    'invoice_contact', v_invoice_contact, 'invoice_emails', to_jsonb(v_emails),
      'candidates', v_candidates, 'history_ids', v_history, 'notes', to_jsonb(v_notes)
  );
END;
$$;

-- The dispute deadline as the invoice states it. Text only: no date is computed from it.
-- printed: reviewed text, with page. conflicting: pages disagree and no pick was made. unknown: otherwise.
CREATE FUNCTION dispute_deadline(p_customer uuid, p_invoice uuid) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_element "ElementValue"%ROWTYPE;
  v_conflicts jsonb;
  v_conflict jsonb;
BEGIN
  SELECT * INTO v_element FROM "ElementValue"
  WHERE invoice_id = p_invoice AND customer_id = p_customer AND element_key = 'dispute_timeframes';
  SELECT element_conflicts INTO v_conflicts FROM "Invoice" WHERE id = p_invoice AND customer_id = p_customer;
  IF jsonb_typeof(v_conflicts) = 'array' THEN
    SELECT c INTO v_conflict FROM jsonb_array_elements(v_conflicts) c WHERE c->>'key' = 'dispute_timeframes' LIMIT 1;
  END IF;
  IF v_conflict IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "ElementConflictPick" p WHERE p.invoice_id = p_invoice AND p.element_key = 'dispute_timeframes'
  ) THEN
    RETURN jsonb_build_object('state', 'conflicting', 'values', v_conflict->'values',
                              'field_version', v_element.field_version);
  END IF;
  IF v_element.id IS NOT NULL AND dispute_element_reviewed(v_element.state, v_element.verification_status) IS TRUE THEN
    RETURN jsonb_build_object('state', 'printed', 'text', COALESCE(v_element.value, v_element.text),
                              'page', v_element.page, 'field_version', v_element.field_version);
  END IF;
  RETURN jsonb_build_object(
    'state', 'unknown',
    'element_state', v_element.state,
    'verification_status', v_element.verification_status,
    'field_version', v_element.field_version
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- 10. Eligibility and the basis. The one rule every reader uses.
-- ---------------------------------------------------------------------------

-- {eligible, reason, basis, sha256, excluded}. The basis holds the exact run and finding ids, so each
-- published run gives a new version; and only values that never go back (revisions, event ids, field
-- versions, contact history), so an invalidated version can never match again.
CREATE FUNCTION dispute_draft_basis(p_customer uuid, p_invoice uuid) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_invoice "Invoice"%ROWTYPE;
  v_run "ProcessingRun"%ROWTYPE;
  v_eligibility text;
  v_convention text;
  v_item jsonb;
  v_approval jsonb;
  v_party text;
  v_kind text;
  v_findings jsonb;
  v_excluded jsonb;
  v_contracts jsonb;
  v_basis jsonb;
BEGIN
  SELECT * INTO v_invoice FROM "Invoice" WHERE id = p_invoice AND customer_id = p_customer;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'invoice_not_found');
  END IF;
  IF invoice_replaced(p_invoice) IS NOT FALSE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'invoice_replaced');
  END IF;
  IF invoice_set_aside_id(p_invoice) IS NOT NULL THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'invoice_set_aside');
  END IF;
  IF invoice_is_approved(p_customer, p_invoice) IS NOT TRUE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'invoice_not_approved');
  END IF;

  -- The latest finished rules run only, ordered as rules_run_is_fresh orders it. Never an older run.
  SELECT * INTO v_run FROM "ProcessingRun"
  WHERE customer_id = p_customer AND kind = 'rules' AND finished_at IS NOT NULL
  ORDER BY finished_at DESC, id DESC
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'no_checks');
  END IF;
  IF jsonb_typeof(v_run.page_records) IS DISTINCT FROM 'object'
     OR COALESCE(v_run.page_records->>'failed', 'false') <> 'false' THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'checks_failed');
  END IF;
  IF (v_run.page_records->>'money_policy' = 'money-v1') IS NOT TRUE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'checks_not_money_v1');
  END IF;
  IF rules_run_is_fresh(p_customer, v_run.id) IS NOT TRUE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'checks_stale');
  END IF;
  IF portal_run_published(p_customer, v_run.id) IS NOT TRUE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'checks_not_published');
  END IF;
  IF portal_run_lists(v_run.page_records, p_invoice) IS NOT TRUE
     OR (v_run.page_records->'invoice_revisions'->>p_invoice::text) IS DISTINCT FROM v_invoice.review_revision::text THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'invoice_not_in_checks');
  END IF;

  v_convention := portal_chosen_convention(v_run.page_records);
  v_item := portal_run_item(v_run.page_records, v_convention, p_invoice);
  IF v_item IS NULL THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'invoice_not_in_checks');
  END IF;
  IF (v_item->>'do_not_pursue' IS DISTINCT FROM 'true') IS NOT TRUE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'do_not_pursue');
  END IF;
  IF COALESCE(v_item->>'superseded_by', '') <> '' THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'superseded_by_reissue');
  END IF;

  -- Carrier invoices only: the kind stored for the approved carrier in the settings the run used.
  v_approval := current_approval(p_customer, p_invoice);
  v_party := v_approval->>'party_id';
  SELECT cv.config->'billing_party_kinds'->>v_party INTO v_kind
  FROM "CustomerConfigVersion" cv
  WHERE cv.customer_id = p_customer AND cv.version::text = v_run.page_records->>'settings_version';
  IF v_party IS NULL OR (v_kind IN ('ocean_carrier', 'nvocc')) IS NOT TRUE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'not_a_carrier_invoice');
  END IF;

  WITH candidates AS (
    SELECT f.id AS finding_id, f.finding_status_id, f.rule, f.disputable_amount, f.currency, f.contract_version_id,
           f.party_kind, s.status, s.sent_authorization_id,
           portal_finding_counts(p_customer, f.id) AS counts,
           EXISTS (SELECT 1 FROM "FindingSubmission" fs WHERE fs.finding_status_id = s.id AND fs.customer_id = p_customer) AS ever_sent,
           CASE WHEN s.status = 'approved' THEN authorization_state(p_customer, s.id, v_convention) END AS auth_state
    FROM "Finding" f
    JOIN "FindingStatus" s ON s.id = f.finding_status_id AND s.customer_id = f.customer_id AND s.invoice_id = f.invoice_id
    WHERE f.customer_id = p_customer AND f.invoice_id = p_invoice AND f.processing_run_id = v_run.id
      AND f.convention = v_convention
  ),
  judged AS (
    SELECT c.*,
           CASE
             WHEN c.counts IS NOT TRUE THEN 'not_counted'
             WHEN c.party_kind IS NOT NULL AND c.party_kind NOT IN ('ocean_carrier', 'nvocc') THEN 'not_a_carrier_finding'
             WHEN c.rule NOT IN ('R1', 'R2', 'R3', 'R4', 'R5', 'manual') THEN 'unknown_rule'
             WHEN c.ever_sent OR c.sent_authorization_id IS NOT NULL THEN 'already_sent'
             WHEN c.status = 'validated' THEN NULL
             WHEN c.status = 'approved' AND c.auth_state = 'current' THEN NULL
             WHEN c.status = 'approved' THEN 'authorization_' || COALESCE(c.auth_state, 'unknown')
             ELSE 'status_' || c.status
           END AS excluded_reason
    FROM candidates c
  )
  SELECT
    COALESCE(jsonb_agg(jsonb_build_object(
      'finding_status_id', j.finding_status_id,
      'finding_id', j.finding_id,
      'status', j.status,
      'authorization_id', CASE WHEN j.status = 'approved' THEN current_authorization_id(j.finding_status_id) END,
      'claim', finding_claim(j.finding_id)
    ) ORDER BY j.finding_status_id) FILTER (WHERE j.excluded_reason IS NULL), '[]'::jsonb),
    COALESCE(jsonb_agg(jsonb_build_object(
      'finding_status_id', j.finding_status_id, 'finding_id', j.finding_id, 'reason', j.excluded_reason
    ) ORDER BY j.finding_status_id) FILTER (WHERE j.excluded_reason IS NOT NULL), '[]'::jsonb),
    COALESCE(jsonb_agg(DISTINCT j.contract_version_id) FILTER (WHERE j.excluded_reason IS NULL AND j.contract_version_id IS NOT NULL), '[]'::jsonb)
  INTO v_findings, v_excluded, v_contracts
  FROM judged j;

  IF jsonb_array_length(v_findings) = 0 THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'no_eligible_findings', 'excluded', v_excluded);
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id', cv.id, 'effective_to', cv.effective_to, 'superseded_by', cv.superseded_by
         ) ORDER BY cv.id), '[]'::jsonb)
  INTO v_contracts
  FROM "ContractVersion" cv
  WHERE cv.customer_id = p_customer AND cv.id IN (SELECT (x #>> '{}')::uuid FROM jsonb_array_elements(v_contracts) x);

  SELECT eligibility_revision::text INTO v_eligibility FROM "Customer" WHERE id = p_customer;

  v_basis := jsonb_build_object(
    'policy', 'dispute-basis-v1',
    'customer_id', p_customer,
    'eligibility_revision', v_eligibility,
    'invoice', jsonb_build_object(
      'id', v_invoice.id,
      'document_id', v_invoice.document_id,
      'review_revision', v_invoice.review_revision::text,
      'approved_event_id', v_invoice.approved_event_id,
      'party_id', v_party,
      'party_kind', v_kind,
      'currency', v_invoice.currency
    ),
    'run', jsonb_build_object(
      'id', v_run.id,
      'convention', v_convention,
      'money_policy', v_run.page_records->>'money_policy',
      'settings_version', v_run.page_records->>'settings_version',
      'disputable', v_item->>'disputable'
    ),
    'findings', v_findings,
    'contract_versions', v_contracts,
    'contact', dispute_contact_resolution(p_customer, p_invoice, v_party),
    'deadline', dispute_deadline(p_customer, p_invoice)
  );
  RETURN jsonb_build_object(
    'eligible', true,
    'reason', NULL,
    'basis', v_basis,
    'sha256', encode(sha256(convert_to(v_basis::text, 'UTF8')), 'hex'),
    'excluded', v_excluded
  );
END;
$$;

-- Read live on every call. p_template_version is the template the calling app would write with now (D1b keeps
-- it as one constant beside the templates). A stored version counts as current only when its basis AND its
-- template match. Deploying a corrected template therefore makes every older draft stale at the first read,
-- with no wait for regeneration, and an old draft can never be shown as current by the new app.
CREATE FUNCTION dispute_draft_status(p_customer uuid, p_invoice uuid, p_template_version text) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_basis jsonb;
  v_latest "DisputeDraftVersion"%ROWTYPE;
  v_event "DisputeDraftEvent"%ROWTYPE;
  v_sha text;
BEGIN
  IF p_template_version IS NULL OR p_template_version !~ '^[a-z0-9-]{1,60}$' THEN
    RAISE EXCEPTION 'The draft status needs the template version in use.';
  END IF;
  v_basis := dispute_draft_basis(p_customer, p_invoice);
  SELECT v.* INTO v_latest
  FROM "DisputeDraftVersion" v
  JOIN "DisputeCommunication" c ON c.id = v.communication_id
  WHERE v.customer_id = p_customer AND v.invoice_id = p_invoice AND c.purpose = 'initial_dispute'
    AND v.author_type = 'tidemark'
  ORDER BY v.version_number DESC
  LIMIT 1;
  SELECT * INTO v_event FROM "DisputeDraftEvent"
  WHERE customer_id = p_customer AND invoice_id = p_invoice
  ORDER BY at DESC, id DESC
  LIMIT 1;

  -- The latest checks are not usable yet (not published, failed, or older than the latest review change for this
  -- customer). A stored version waits as stale until the next publish; nothing is shown as current meanwhile.
  IF (v_basis->>'eligible') IS DISTINCT FROM 'true' AND v_latest.id IS NOT NULL
     AND v_basis->>'reason' IN ('no_checks', 'checks_failed', 'checks_not_money_v1', 'checks_stale', 'checks_not_published') THEN
    RETURN jsonb_build_object('state', 'stale', 'reason', v_basis->>'reason', 'version_id', v_latest.id,
                              'excluded', COALESCE(v_basis->'excluded', '[]'::jsonb));
  END IF;
  IF (v_basis->>'eligible') IS DISTINCT FROM 'true' THEN
    RETURN jsonb_build_object('state', 'none', 'reason', v_basis->>'reason', 'version_id', v_latest.id,
                              'excluded', COALESCE(v_basis->'excluded', '[]'::jsonb));
  END IF;
  v_sha := v_basis->>'sha256';
  -- A version written by another template is never current, even on the same basis. The moment an app with a
  -- corrected template is deployed, its reads stop showing the old wording; regeneration follows.
  IF v_latest.id IS NOT NULL AND v_latest.basis_sha256 = v_sha AND v_latest.template_version IS DISTINCT FROM p_template_version THEN
    RETURN jsonb_build_object('state', 'stale', 'reason', 'template_changed', 'version_id', v_latest.id,
                              'basis_sha256', v_sha, 'excluded', v_basis->'excluded');
  END IF;
  IF v_latest.id IS NOT NULL AND v_latest.basis_sha256 = v_sha THEN
    RETURN jsonb_build_object('state', 'available', 'reason', NULL, 'version_id', v_latest.id, 'basis_sha256', v_sha,
                              'excluded', v_basis->'excluded');
  END IF;
  IF v_event.id IS NOT NULL AND v_event.outcome = 'failed' AND v_event.basis_sha256 = v_sha THEN
    RETURN jsonb_build_object('state', 'failed', 'reason', v_event.reason_code, 'detail', v_event.detail,
                              'failed_at', v_event.at, 'version_id', v_latest.id, 'basis_sha256', v_sha,
                              'excluded', v_basis->'excluded');
  END IF;
  IF v_latest.id IS NOT NULL THEN
    RETURN jsonb_build_object('state', 'stale', 'reason', 'inputs_changed', 'version_id', v_latest.id,
                              'basis_sha256', v_sha, 'excluded', v_basis->'excluded');
  END IF;
  RETURN jsonb_build_object('state', 'awaiting', 'reason', NULL, 'version_id', NULL, 'basis_sha256', v_sha,
                            'excluded', v_basis->'excluded');
END;
$$;

-- ---------------------------------------------------------------------------
-- 11. Writers.
-- ---------------------------------------------------------------------------

CREATE FUNCTION dispute_trigger_ok(p_trigger text, p_actor text) RETURNS void
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  IF (p_trigger IN ('publish', 'finding_status', 'contact', 'staff_retry', 'reconcile')) IS NOT TRUE
     OR p_actor IS NULL OR char_length(btrim(p_actor)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'A draft needs a known trigger and actor.';
  END IF;
END;
$$;

-- Why a new version was made, from the previous version's basis and template.
CREATE FUNCTION dispute_change_reasons(p_old jsonb, p_new jsonb, p_old_template text, p_new_template text) RETURNS text[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_reasons text[] := ARRAY[]::text[];
  v_old_ids text[];
  v_new_ids text[];
BEGIN
  IF p_old IS NULL THEN
    RETURN ARRAY['first_version'];
  END IF;
  SELECT COALESCE(array_agg(x->>'finding_status_id' ORDER BY 1), ARRAY[]::text[]) INTO v_old_ids FROM jsonb_array_elements(p_old->'findings') x;
  SELECT COALESCE(array_agg(x->>'finding_status_id' ORDER BY 1), ARRAY[]::text[]) INTO v_new_ids FROM jsonb_array_elements(p_new->'findings') x;
  IF EXISTS (SELECT unnest(v_new_ids) EXCEPT SELECT unnest(v_old_ids)) THEN
    v_reasons := array_append(v_reasons, 'findings_added');
  END IF;
  IF EXISTS (SELECT unnest(v_old_ids) EXCEPT SELECT unnest(v_new_ids)) THEN
    v_reasons := array_append(v_reasons, 'findings_removed');
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_old->'findings') o
    JOIN jsonb_array_elements(p_new->'findings') n ON n->>'finding_status_id' = o->>'finding_status_id'
    WHERE ((n->'claim') - 'party_id') IS DISTINCT FROM ((o->'claim') - 'party_id')
       OR n->>'status' IS DISTINCT FROM o->>'status'
       OR n->>'authorization_id' IS DISTINCT FROM o->>'authorization_id'
  ) THEN
    v_reasons := array_append(v_reasons, 'finding_changed');
  END IF;
  IF p_old->'invoice' IS DISTINCT FROM p_new->'invoice' THEN
    v_reasons := array_append(v_reasons, 'invoice_revised');
  END IF;
  IF p_old->'run'->>'id' IS DISTINCT FROM p_new->'run'->>'id' THEN
    v_reasons := array_append(v_reasons, 'new_checks_published');
  END IF;
  IF p_old->'contract_versions' IS DISTINCT FROM p_new->'contract_versions' THEN
    v_reasons := array_append(v_reasons, 'contract_changed');
  END IF;
  IF p_old->'contact' IS DISTINCT FROM p_new->'contact' THEN
    v_reasons := array_append(v_reasons, 'contact_changed');
  END IF;
  IF p_old->'deadline' IS DISTINCT FROM p_new->'deadline' THEN
    v_reasons := array_append(v_reasons, 'deadline_changed');
  END IF;
  IF p_old_template IS DISTINCT FROM p_new_template THEN
    v_reasons := array_append(v_reasons, 'template_changed');
  END IF;
  IF cardinality(v_reasons) = 0 THEN
    v_reasons := ARRAY['inputs_changed'];
  END IF;
  RETURN v_reasons;
END;
$$;

CREATE FUNCTION dispute_change_summary(p_reasons text[]) RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT string_agg(CASE r
    WHEN 'first_version' THEN 'First draft for this invoice.'
    WHEN 'findings_added' THEN 'Findings were added.'
    WHEN 'findings_removed' THEN 'Findings were removed.'
    WHEN 'finding_changed' THEN 'A finding changed.'
    WHEN 'invoice_revised' THEN 'The invoice review changed.'
    WHEN 'new_checks_published' THEN 'New checks were published.'
    WHEN 'contract_changed' THEN 'Contract terms changed.'
    WHEN 'contact_changed' THEN 'Dispute contact changed.'
    WHEN 'deadline_changed' THEN 'Dispute deadline changed.'
    WHEN 'template_changed' THEN 'The email template changed.'
    ELSE 'Inputs changed.'
  END, ' ' ORDER BY ord)
  FROM unnest(p_reasons) WITH ORDINALITY AS t(r, ord);
$$;

-- Logs a failure or a withdrawal. Never writes a version. A failure names the basis it was for.
CREATE FUNCTION record_dispute_draft_event(
  p_customer uuid,
  p_invoice uuid,
  p_outcome text,
  p_reason text,
  p_detail text,
  p_basis_sha256 text,
  p_trigger text,
  p_actor text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id uuid;
  v_basis jsonb;
  v_comm uuid;
  v_last "DisputeDraftEvent"%ROWTYPE;
BEGIN
  PERFORM dispute_trigger_ok(p_trigger, p_actor);
  IF (p_outcome IN ('failed', 'withdrawn')) IS NOT TRUE OR p_reason IS NULL OR p_reason !~ '^[a-z_]{1,60}$' THEN
    RAISE EXCEPTION 'That draft event is not known.';
  END IF;
  IF p_detail IS NOT NULL AND char_length(p_detail) > 500 THEN
    RAISE EXCEPTION 'That detail is too long.';
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  PERFORM 1 FROM "Invoice" WHERE id = p_invoice AND customer_id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That invoice was not found.';
  END IF;
  SELECT id INTO v_comm FROM "DisputeCommunication"
  WHERE customer_id = p_customer AND invoice_id = p_invoice AND purpose = 'initial_dispute';
  IF p_outcome = 'withdrawn' THEN
    v_basis := dispute_draft_basis(p_customer, p_invoice);
    IF (v_basis->>'eligible') = 'true' THEN
      RAISE EXCEPTION 'This invoice still has eligible findings.';
    END IF;
    IF v_comm IS NULL THEN
      RETURN NULL;
    END IF;
    SELECT * INTO v_last FROM "DisputeDraftEvent"
    WHERE customer_id = p_customer AND invoice_id = p_invoice ORDER BY at DESC, id DESC LIMIT 1;
    IF v_last.outcome = 'withdrawn' AND v_last.reason_code = (v_basis->>'reason') THEN
      RETURN v_last.id;
    END IF;
    INSERT INTO "DisputeDraftEvent" (customer_id, invoice_id, communication_id, outcome, reason_code, detail, trigger, actor)
    VALUES (p_customer, p_invoice, v_comm, 'withdrawn', v_basis->>'reason', NULL, p_trigger, btrim(p_actor))
    RETURNING id INTO v_id;
    RETURN v_id;
  END IF;
  IF p_basis_sha256 IS NOT NULL AND p_basis_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'That basis is not known.';
  END IF;
  INSERT INTO "DisputeDraftEvent" (customer_id, invoice_id, communication_id, basis_sha256, outcome, reason_code, detail, trigger, actor)
  VALUES (p_customer, p_invoice, v_comm, p_basis_sha256, 'failed', p_reason, p_detail, p_trigger, btrim(p_actor))
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Checks the caller's aggregate amounts against limits. It does not compute them. D1b computes the exact
-- original total and requested amount with dd-core counted() (money-v1), the same code the checks and the
-- portal use, and this function validates the result: never above the run's own figure for the invoice,
-- never above the valid printed total, and the requested amount never above the sum of the R3, R4 and R5
-- findings. money-v1 is not written a second time in SQL.
CREATE FUNCTION dispute_money_check(p_basis jsonb, p_payload jsonb, p_findings jsonb) RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_currency text := p_basis->'invoice'->>'currency';
  v_state text := p_payload->>'original_total_state';
  v_amount_state text := p_payload->>'amount_state';
  v_reason text := p_payload->>'amount_reason';
  v_original numeric;
  v_requested numeric;
  v_run_figure numeric;
  v_total_text text;
  v_printed numeric;
  v_mixed boolean;
  v_manual boolean;
  v_counted boolean;
  v_counted_sum numeric;
  v_counted_unknown boolean;
BEGIN
  v_mixed := EXISTS (SELECT 1 FROM jsonb_array_elements(p_findings) f WHERE f->>'currency' IS DISTINCT FROM v_currency);
  v_manual := EXISTS (SELECT 1 FROM jsonb_array_elements(p_findings) f WHERE f->>'rule' = 'manual');
  v_counted := EXISTS (SELECT 1 FROM jsonb_array_elements(p_findings) f WHERE f->>'rule' IN ('R3', 'R4', 'R5'));
  IF p_payload->'original_total' IS NOT NULL AND jsonb_typeof(p_payload->'original_total') <> 'null' THEN
    IF (p_payload->>'original_total') !~ '^(0|[1-9][0-9]{0,9})\.[0-9]{2}$' THEN
      RAISE EXCEPTION 'An amount must be written with two decimals.';
    END IF;
    v_original := (p_payload->>'original_total')::numeric;
  END IF;
  IF p_payload->'requested_amount' IS NOT NULL AND jsonb_typeof(p_payload->'requested_amount') <> 'null' THEN
    IF (p_payload->>'requested_amount') !~ '^(0|[1-9][0-9]{0,9})\.[0-9]{2}$' THEN
      RAISE EXCEPTION 'An amount must be written with two decimals.';
    END IF;
    v_requested := (p_payload->>'requested_amount')::numeric;
  END IF;

  -- A total that leaves out findings is never complete.
  IF v_mixed AND v_state IS DISTINCT FROM 'not_calculable' THEN
    RAISE EXCEPTION 'Findings in another currency leave the total not calculable.';
  END IF;
  IF v_manual AND v_state = 'complete' THEN
    RAISE EXCEPTION 'A total that leaves out a manual finding is not complete.';
  END IF;
  IF NOT v_manual AND v_state = 'excludes_manual' THEN
    RAISE EXCEPTION 'There is no manual finding to leave out.';
  END IF;

  -- The ceilings: the run's own money-v1 figure for this invoice and the valid printed total.
  v_run_figure := CASE WHEN (p_basis->'run'->>'disputable') ~ '^[0-9]+\.[0-9]{2}$' THEN (p_basis->'run'->>'disputable')::numeric END;
  -- The printed total is read only from ElementValue.value, the canonical amount the review layer stores
  -- (parseMoney(...).toFixed(2), checked by element_value_clean on every review write). The printed text
  -- ("$1,175.00", "USD 1,175", "1175") is never parsed here: SQL has no second money parser. A present total
  -- with no canonical value gives no printed total, so no amount is established (money-v1: no valid printed
  -- total, no money). portal_overview reads the total the same way.
  SELECT e.value INTO v_total_text FROM "ElementValue" e
  WHERE e.customer_id = (p_basis->>'customer_id')::uuid
    AND e.invoice_id = (p_basis->'invoice'->>'id')::uuid AND e.element_key = 'total_due' AND e.state = 'present'
    AND e.value ~ '^[0-9]{1,10}\.[0-9]{2}$';
  IF v_total_text IS NOT NULL THEN
    v_printed := v_total_text::numeric;
  END IF;
  -- The most the R3, R4 and R5 findings could ever add up to. counted() can only return this or less
  -- (overlapping findings are counted once). R1, R2 and manual findings never add requested dollars.
  SELECT COALESCE(sum((f->>'amount')::numeric), 0), COALESCE(bool_or(f->>'amount' IS NULL), false)
  INTO v_counted_sum, v_counted_unknown
  FROM jsonb_array_elements(p_findings) f WHERE f->>'rule' IN ('R3', 'R4', 'R5');
  IF v_original IS NOT NULL AND ((v_run_figure IS NOT NULL AND v_original > v_run_figure) OR (v_printed IS NOT NULL AND v_original > v_printed)) THEN
    RAISE EXCEPTION 'The total is above what the checks found for this invoice.';
  END IF;

  IF v_amount_state = 'established' THEN
    IF v_mixed OR v_manual OR NOT v_counted OR v_requested IS NULL OR v_printed IS NULL OR v_run_figure IS NULL THEN
      RAISE EXCEPTION 'The requested amount cannot be established for these findings.';
    END IF;
    IF v_requested > v_run_figure OR v_requested > v_printed THEN
      RAISE EXCEPTION 'The requested amount is above what the checks found for this invoice.';
    END IF;
    IF v_counted_unknown OR v_requested > v_counted_sum THEN
      RAISE EXCEPTION 'The requested amount is above the findings that carry an amount.';
    END IF;
  ELSIF v_amount_state = 'not_established' THEN
    IF v_requested IS NOT NULL THEN
      RAISE EXCEPTION 'An amount that is not established is left empty.';
    END IF;
    IF (v_mixed AND v_reason <> 'currency_mismatch')
       OR (NOT v_mixed AND v_manual AND v_reason <> 'manual_finding_not_combined')
       OR (NOT v_mixed AND NOT v_manual AND NOT v_counted AND v_reason <> 'whole_invoice_only')
       OR (NOT v_mixed AND NOT v_manual AND v_counted AND (v_reason IN (
             'printed_total_not_valid', 'calculated_amount_zero', 'calculated_amount_unknown')) IS NOT TRUE) THEN
      RAISE EXCEPTION 'That reason does not match these findings.';
    END IF;
    -- R3, R4 and R5 findings with no requested dollars. Asking for no dollars is always inside money-v1, so
    -- this is never refused for being too low; only the reason has to be true to what the database can see.
    --   printed_total_not_valid    the invoice has no valid printed total. It is the only reason allowed then,
    --                              and never allowed when the printed total is valid.
    --   calculated_amount_zero     counted() came to 0.00: findings of 0.00, or lines with no valid printed
    --                              amount. Needs the run's own figure for the invoice.
    --   calculated_amount_unknown  the amount could not be calculated, for example no run figure.
    IF NOT v_mixed AND NOT v_manual AND v_counted THEN
      IF (v_printed IS NULL) IS DISTINCT FROM (v_reason = 'printed_total_not_valid') THEN
        RAISE EXCEPTION 'That reason does not match the printed total.';
      END IF;
      IF v_reason = 'calculated_amount_zero' AND v_run_figure IS NULL THEN
        RAISE EXCEPTION 'An amount with no figure from the checks is unknown, not zero.';
      END IF;
    END IF;
  ELSE
    RAISE EXCEPTION 'The amount state is not known.';
  END IF;
END;
$$;

-- The only writer of draft versions. Locks the customer, then the invoice, then the communication, and
-- recomputes the basis under those locks. Returns:
--   {outcome: 'created', version_id, version_number}   a new version and all its children were written
--   {outcome: 'unchanged', version_id}                  the latest version already has this basis and template
--   {outcome: 'inputs_changed', basis_sha256}           the basis moved since the caller read it; nothing written
--   {outcome: 'not_eligible', reason}                   nothing to draft; nothing written
CREATE FUNCTION store_dispute_draft_version(
  p_customer uuid,
  p_invoice uuid,
  p_expected_sha256 text,
  p_payload jsonb,
  p_trigger text,
  p_actor text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_result jsonb;
  v_basis jsonb;
  v_sha text;
  v_comm uuid;
  v_latest "DisputeDraftVersion"%ROWTYPE;
  v_template text;
  v_version uuid;
  v_number integer;
  v_reasons text[];
  v_findings jsonb;
  v_entry jsonb;
  v_basis_finding jsonb;
  v_status "FindingStatus"%ROWTYPE;
  v_finding "Finding"%ROWTYPE;
  v_contact jsonb;
  v_evidence jsonb;
  v_attachment jsonb;
  v_attachment_id uuid;
  v_source "Invoice"%ROWTYPE;
  v_run_ids jsonb;
  v_party text;
  v_count integer;
  v_last "DisputeDraftEvent"%ROWTYPE;
BEGIN
  PERFORM dispute_trigger_ok(p_trigger, p_actor);
  IF p_payload IS NULL OR jsonb_typeof(p_payload) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'The draft is missing.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_object_keys(p_payload) k
    WHERE k NOT IN ('template_version', 'subject', 'body', 'facts', 'findings', 'evidence', 'attachments',
                    'original_total', 'original_total_state', 'requested_amount', 'amount_state', 'amount_reason')
  ) THEN
    RAISE EXCEPTION 'That draft field is not known.';
  END IF;
  v_template := p_payload->>'template_version';
  IF v_template IS NULL OR v_template !~ '^[a-z0-9-]{1,60}$' THEN
    RAISE EXCEPTION 'The draft needs its template version.';
  END IF;
  IF jsonb_typeof(p_payload->'findings') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_payload->'evidence') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_payload->'attachments') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_payload->'facts') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'The draft is missing its findings, evidence, attachments or facts.';
  END IF;

  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  PERFORM 1 FROM "Invoice" WHERE id = p_invoice AND customer_id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That invoice was not found.';
  END IF;

  v_result := dispute_draft_basis(p_customer, p_invoice);
  IF (v_result->>'eligible') IS DISTINCT FROM 'true' THEN
    RETURN jsonb_build_object('outcome', 'not_eligible', 'reason', v_result->>'reason');
  END IF;
  v_basis := v_result->'basis';
  v_sha := v_result->>'sha256';
  IF p_expected_sha256 IS DISTINCT FROM v_sha THEN
    RETURN jsonb_build_object('outcome', 'inputs_changed', 'basis_sha256', v_sha);
  END IF;

  INSERT INTO "DisputeCommunication" (customer_id, invoice_id, purpose)
  VALUES (p_customer, p_invoice, 'initial_dispute')
  ON CONFLICT (customer_id, invoice_id) WHERE purpose = 'initial_dispute' DO NOTHING;
  SELECT id INTO v_comm FROM "DisputeCommunication"
  WHERE customer_id = p_customer AND invoice_id = p_invoice AND purpose = 'initial_dispute'
  FOR UPDATE;

  SELECT * INTO v_latest FROM "DisputeDraftVersion"
  WHERE communication_id = v_comm ORDER BY version_number DESC LIMIT 1;
  IF v_latest.id IS NOT NULL AND v_latest.author_type = 'tidemark'
     AND v_latest.basis_sha256 = v_sha AND v_latest.template_version = v_template THEN
    SELECT * INTO v_last FROM "DisputeDraftEvent"
    WHERE customer_id = p_customer AND invoice_id = p_invoice ORDER BY at DESC, id DESC LIMIT 1;
    IF v_last.id IS NULL OR v_last.version_id IS DISTINCT FROM v_latest.id THEN
      INSERT INTO "DisputeDraftEvent" (customer_id, invoice_id, communication_id, version_id, basis_sha256, outcome, reason_code, trigger, actor)
      VALUES (p_customer, p_invoice, v_comm, v_latest.id, v_sha, 'unchanged', 'same_inputs', p_trigger, btrim(p_actor));
    END IF;
    RETURN jsonb_build_object('outcome', 'unchanged', 'version_id', v_latest.id);
  END IF;

  -- The findings: exactly the basis's findings, each once, positions 1..N. Amounts and identities come
  -- from the database, never from the caller.
  IF jsonb_array_length(p_payload->'findings') <> jsonb_array_length(v_basis->'findings') THEN
    RAISE EXCEPTION 'The draft must hold every eligible finding.';
  END IF;
  v_findings := '[]'::jsonb;
  FOR v_entry IN SELECT value FROM jsonb_array_elements(p_payload->'findings') LOOP
    IF jsonb_typeof(v_entry) IS DISTINCT FROM 'object'
       OR EXISTS (SELECT 1 FROM jsonb_object_keys(v_entry) k WHERE k NOT IN ('finding_status_id', 'finding_id', 'position', 'facts'))
       OR jsonb_typeof(v_entry->'facts') IS DISTINCT FROM 'object'
       OR jsonb_typeof(v_entry->'position') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'A draft finding is not complete.';
    END IF;
    SELECT b INTO v_basis_finding FROM jsonb_array_elements(v_basis->'findings') b
    WHERE b->>'finding_status_id' = v_entry->>'finding_status_id' AND b->>'finding_id' = v_entry->>'finding_id';
    IF v_basis_finding IS NULL THEN
      RAISE EXCEPTION 'That finding is not eligible for this draft.';
    END IF;
    SELECT * INTO v_finding FROM "Finding" WHERE id = (v_entry->>'finding_id')::uuid;
    SELECT * INTO v_status FROM "FindingStatus" WHERE id = (v_entry->>'finding_status_id')::uuid;
    v_findings := v_findings || jsonb_build_array(jsonb_build_object(
      'finding_status_id', v_status.id, 'finding_id', v_finding.id, 'position', (v_entry->>'position')::integer,
      'rule', v_finding.rule, 'ground', v_status.ground, 'part', v_status.part, 'status', v_basis_finding->>'status',
      'authorization_id', v_basis_finding->>'authorization_id', 'amount', v_finding.disputable_amount,
      'currency', v_finding.currency, 'claim', v_basis_finding->'claim', 'facts', v_entry->'facts'
    ));
  END LOOP;
  IF (SELECT count(DISTINCT f->>'finding_status_id') FROM jsonb_array_elements(v_findings) f) <> jsonb_array_length(v_findings)
     OR (SELECT count(DISTINCT (f->>'position')::integer) FROM jsonb_array_elements(v_findings) f) <> jsonb_array_length(v_findings)
     OR (SELECT min((f->>'position')::integer) FROM jsonb_array_elements(v_findings) f) <> 1
     OR (SELECT max((f->>'position')::integer) FROM jsonb_array_elements(v_findings) f) <> jsonb_array_length(v_findings) THEN
    RAISE EXCEPTION 'Each finding appears once, numbered from 1.';
  END IF;

  PERFORM dispute_money_check(v_basis, p_payload, v_findings);

  v_contact := v_basis->'contact';
  v_reasons := dispute_change_reasons(v_latest.basis, v_basis, v_latest.template_version, v_template);
  v_number := COALESCE(v_latest.version_number, 0) + 1;
  v_run_ids := (SELECT r.page_records->'invoice_ids' FROM "ProcessingRun" r WHERE r.id = (v_basis->'run'->>'id')::uuid);
  v_party := v_basis->'invoice'->>'party_id';

  INSERT INTO "DisputeDraftVersion" (
    customer_id, invoice_id, communication_id, version_number, parent_version_id, author_type, author_ref,
    trigger, triggered_by, change_reasons, change_summary, template_version, basis_policy, money_policy, convention,
    rules_run_id, invoice_review_revision, invoice_approved_event_id, basis, basis_sha256, subject, body,
    channel, recipient_email, portal_url, contact, deadline, facts, original_total, original_total_state,
    requested_amount, requested_currency, amount_state, amount_reason
  ) VALUES (
    p_customer, p_invoice, v_comm, v_number, v_latest.id, 'tidemark', 'template:' || v_template,
    p_trigger, btrim(p_actor), v_reasons, dispute_change_summary(v_reasons), v_template, 'dispute-basis-v1',
    v_basis->'run'->>'money_policy', v_basis->'run'->>'convention',
    (v_basis->'run'->>'id')::uuid, (v_basis->'invoice'->>'review_revision')::bigint,
    (v_basis->'invoice'->>'approved_event_id')::uuid, v_basis, v_sha, p_payload->>'subject', p_payload->>'body',
    v_contact->>'channel', v_contact->>'recipient_email', v_contact->>'portal_url', v_contact, v_basis->'deadline',
    p_payload->'facts', NULLIF(p_payload->>'original_total', '')::numeric, p_payload->>'original_total_state',
    NULLIF(p_payload->>'requested_amount', '')::numeric, v_basis->'invoice'->>'currency',
    p_payload->>'amount_state', p_payload->>'amount_reason'
  ) RETURNING id INTO v_version;

  INSERT INTO "DisputeDraftFinding" (
    version_id, customer_id, invoice_id, finding_status_id, finding_id, position, rule, ground, part,
    status_at_generation, authorization_id, original_amount, currency, amount_role, claim, facts
  )
  SELECT v_version, p_customer, p_invoice, (f->>'finding_status_id')::uuid, (f->>'finding_id')::uuid,
         (f->>'position')::integer, f->>'rule', f->>'ground', f->>'part', f->>'status',
         NULLIF(f->>'authorization_id', '')::uuid, (f->>'amount')::numeric, f->>'currency',
         CASE WHEN f->>'rule' IN ('R1', 'R2') THEN 'whole_invoice'
              WHEN f->>'rule' = 'manual' THEN 'manual_not_combined'
              ELSE 'counted' END,
         f->'claim', f->'facts'
  FROM jsonb_array_elements(v_findings) f;

  -- Evidence. Each item is checked against the stored rows as they stand now.
  v_count := 0;
  FOR v_evidence IN SELECT value FROM jsonb_array_elements(p_payload->'evidence') LOOP
    v_count := v_count + 1;
    IF jsonb_typeof(v_evidence) IS DISTINCT FROM 'object' OR EXISTS (
      SELECT 1 FROM jsonb_object_keys(v_evidence) k
      WHERE k NOT IN ('finding_status_id', 'kind', 'source_invoice_id', 'document_id', 'document_sha256', 'page',
                      'charge_line_id', 'line_since_revision', 'element_key', 'element_field_version',
                      'contract_version_id', 'contract_term_id', 'source_section', 'source_page')
    ) THEN
      RAISE EXCEPTION 'An evidence item is not known.';
    END IF;
    IF v_evidence->>'source_invoice_id' IS NOT NULL THEN
      SELECT * INTO v_source FROM "Invoice"
      WHERE id = (v_evidence->>'source_invoice_id')::uuid AND customer_id = p_customer;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'That evidence invoice was not found.';
      END IF;
      IF v_source.id <> p_invoice AND (
           (v_run_ids ? v_source.id::text) IS NOT TRUE
           OR invoice_is_approved(p_customer, v_source.id) IS NOT TRUE
           OR current_approval(p_customer, v_source.id)->>'party_id' IS DISTINCT FROM v_party
           OR v_source.currency IS DISTINCT FROM (v_basis->'invoice'->>'currency')
         ) THEN
        RAISE EXCEPTION 'A related invoice must be approved in the same checks, for the same carrier and currency.';
      END IF;
      IF v_evidence->>'page' IS NOT NULL AND (v_evidence->>'page')::integer > v_source.page_count THEN
        RAISE EXCEPTION 'That page is not in the invoice.';
      END IF;
    END IF;
    IF v_evidence->>'charge_line_id' IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "ChargeLine" l
      WHERE l.id = (v_evidence->>'charge_line_id')::uuid AND l.customer_id = p_customer
        AND l.invoice_id = (v_evidence->>'source_invoice_id')::uuid AND l.retired = false
        AND l.since_revision::text = v_evidence->>'line_since_revision'
    ) THEN
      RAISE EXCEPTION 'That charge line changed or is not on that invoice.';
    END IF;
    IF v_evidence->>'element_key' IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "ElementValue" e
      WHERE e.invoice_id = (v_evidence->>'source_invoice_id')::uuid AND e.customer_id = p_customer
        AND e.element_key = v_evidence->>'element_key'
        AND e.field_version::text = v_evidence->>'element_field_version'
    ) THEN
      RAISE EXCEPTION 'That invoice element changed.';
    END IF;
    IF v_evidence->>'kind' = 'contract_term' AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_findings) f
      WHERE f->>'finding_status_id' = v_evidence->>'finding_status_id'
        AND f->'claim'->>'contract_version_id' = v_evidence->>'contract_version_id'
    ) THEN
      RAISE EXCEPTION 'That contract version is not the one the finding used.';
    END IF;
    INSERT INTO "DisputeDraftEvidence" (
      version_id, customer_id, invoice_id, finding_status_id, position, kind, source_invoice_id, document_id,
      document_sha256, page, charge_line_id, line_since_revision, element_key, element_field_version,
      contract_version_id, contract_term_id, source_section, source_page
    ) VALUES (
      v_version, p_customer, p_invoice, (v_evidence->>'finding_status_id')::uuid, v_count, v_evidence->>'kind',
      (v_evidence->>'source_invoice_id')::uuid, (v_evidence->>'document_id')::uuid, v_evidence->>'document_sha256',
      (v_evidence->>'page')::integer, (v_evidence->>'charge_line_id')::uuid, (v_evidence->>'line_since_revision')::bigint,
      v_evidence->>'element_key', (v_evidence->>'element_field_version')::bigint,
      (v_evidence->>'contract_version_id')::uuid, (v_evidence->>'contract_term_id')::uuid,
      v_evidence->>'source_section', (v_evidence->>'source_page')::integer
    );
  END LOOP;

  -- Suggested attachments, separate from evidence. Only the disputed invoice may be suggested.
  FOR v_attachment IN SELECT value FROM jsonb_array_elements(p_payload->'attachments') LOOP
    IF jsonb_typeof(v_attachment) IS DISTINCT FROM 'object' OR EXISTS (
      SELECT 1 FROM jsonb_object_keys(v_attachment) k
      WHERE k NOT IN ('source_invoice_id', 'document_id', 'document_sha256', 'role', 'suggested', 'reason', 'finding_status_ids')
    ) OR jsonb_typeof(v_attachment->'finding_status_ids') IS DISTINCT FROM 'array'
      OR jsonb_array_length(v_attachment->'finding_status_ids') = 0
      OR jsonb_typeof(v_attachment->'suggested') IS DISTINCT FROM 'boolean' THEN
      RAISE EXCEPTION 'A suggested attachment is not complete.';
    END IF;
    IF v_attachment->>'role' = 'related_invoice' AND NOT EXISTS (
      SELECT 1 FROM "DisputeDraftEvidence" e
      WHERE e.version_id = v_version AND e.kind = 'related_invoice'
        AND e.source_invoice_id = (v_attachment->>'source_invoice_id')::uuid
    ) THEN
      RAISE EXCEPTION 'A related invoice is listed only when it is evidence.';
    END IF;
    INSERT INTO "DisputeDraftAttachment" (
      version_id, customer_id, invoice_id, source_invoice_id, document_id, document_sha256, role, suggested, reason
    ) VALUES (
      v_version, p_customer, p_invoice, (v_attachment->>'source_invoice_id')::uuid, (v_attachment->>'document_id')::uuid,
      v_attachment->>'document_sha256', v_attachment->>'role', (v_attachment->>'suggested')::boolean, v_attachment->>'reason'
    ) RETURNING id INTO v_attachment_id;
    INSERT INTO "DisputeDraftAttachmentFinding" (attachment_id, version_id, customer_id, finding_status_id)
    SELECT v_attachment_id, v_version, p_customer, (x #>> '{}')::uuid
    FROM jsonb_array_elements(v_attachment->'finding_status_ids') x;
  END LOOP;

  INSERT INTO "DisputeDraftEvent" (customer_id, invoice_id, communication_id, version_id, basis_sha256, outcome, reason_code, detail, trigger, actor)
  VALUES (p_customer, p_invoice, v_comm, v_version, v_sha, 'created', v_reasons[1], dispute_change_summary(v_reasons), p_trigger, btrim(p_actor));

  RETURN jsonb_build_object('outcome', 'created', 'version_id', v_version, 'version_number', v_number);
END;
$$;

-- ---------------------------------------------------------------------------
-- 12. Carrier dispute contacts: the only writers.
-- ---------------------------------------------------------------------------

-- Add a contact, or replace a current one (p_replaces). A replace is refused when that row is no longer
-- current, so two staff members can't silently overwrite each other.
CREATE FUNCTION record_carrier_dispute_contact(
  p_customer uuid,
  p_biller uuid,
  p_replaces uuid,
  p_channel text,
  p_email text,
  p_portal_url text,
  p_scope text,
  p_scope_note text,
  p_source_ref text,
  p_sub text,
  p_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_event uuid;
  v_id uuid;
  v_party text;
  v_kind text;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  SELECT party_id, kind INTO v_party, v_kind FROM "Biller" WHERE id = p_biller AND customer_id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That carrier was not found for this customer.';
  END IF;
  -- Drafts are written for ocean carrier and NVOCC invoices only, so only those take a contact. NULL fails closed.
  IF (v_kind IN ('ocean_carrier', 'nvocc')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Dispute contacts are kept for ocean carriers and NVOCCs only.';
  END IF;
  IF p_replaces IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "CarrierDisputeContact" c
    WHERE c.id = p_replaces AND c.customer_id = p_customer AND c.biller_id = p_biller AND c.retired = false
      AND NOT EXISTS (SELECT 1 FROM "CarrierDisputeContact" n WHERE n.supersedes_id = c.id)
  ) THEN
    RAISE EXCEPTION 'This changed since you opened it. Reload.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_contact_recorded', jsonb_build_object(
    'biller_id', p_biller, 'party_id', v_party, 'replaces', p_replaces, 'channel', p_channel,
    'email', NULLIF(btrim(COALESCE(p_email, '')), ''), 'portal_url', NULLIF(btrim(COALESCE(p_portal_url, '')), ''),
    'scope', p_scope, 'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "CarrierDisputeContact" (
    customer_id, biller_id, channel, email, portal_url, scope, scope_note, source_ref,
    verified_by_sub, verified_by_name, supersedes_id, audit_event_id
  ) VALUES (
    p_customer, p_biller, p_channel, lower(NULLIF(btrim(COALESCE(p_email, '')), '')),
    NULLIF(btrim(COALESCE(p_portal_url, '')), ''), p_scope, NULLIF(btrim(COALESCE(p_scope_note, '')), ''),
    btrim(COALESCE(p_source_ref, '')), btrim(p_sub), btrim(p_name), p_replaces, v_event
  ) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Retire a current contact. The retire row keeps the retired values and the reason.
CREATE FUNCTION retire_carrier_dispute_contact(
  p_customer uuid,
  p_contact uuid,
  p_reason text,
  p_sub text,
  p_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_row "CarrierDisputeContact"%ROWTYPE;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  SELECT * INTO v_row FROM "CarrierDisputeContact" c
  WHERE c.id = p_contact AND c.customer_id = p_customer AND c.retired = false
    AND NOT EXISTS (SELECT 1 FROM "CarrierDisputeContact" n WHERE n.supersedes_id = c.id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This changed since you opened it. Reload.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_contact_retired', jsonb_build_object(
    'contact_id', p_contact, 'biller_id', v_row.biller_id, 'reason', btrim(COALESCE(p_reason, '')), 'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "CarrierDisputeContact" (
    customer_id, biller_id, channel, email, portal_url, scope, scope_note, source_ref,
    verified_by_sub, verified_by_name, supersedes_id, retired, retire_reason, audit_event_id
  ) VALUES (
    p_customer, v_row.biller_id, v_row.channel, v_row.email, v_row.portal_url, v_row.scope, v_row.scope_note,
    v_row.source_ref, btrim(p_sub), btrim(p_name), v_row.id, true, btrim(COALESCE(p_reason, '')), v_event
  ) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 13. Grants. dd_app reads; writes go only through the definer functions. The portal roles get nothing.
-- ---------------------------------------------------------------------------
REVOKE ALL ON TABLE "CarrierDisputeContact", "DisputeCommunication", "DisputeDraftVersion", "DisputeDraftFinding",
  "DisputeDraftEvidence", "DisputeDraftAttachment", "DisputeDraftAttachmentFinding", "DisputeDraftEvent" FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE "CarrierDisputeContact", "DisputeCommunication", "DisputeDraftVersion",
  "DisputeDraftFinding", "DisputeDraftEvidence", "DisputeDraftAttachment", "DisputeDraftAttachmentFinding",
  "DisputeDraftEvent" FROM dd_app;
GRANT SELECT ON TABLE "CarrierDisputeContact", "DisputeCommunication", "DisputeDraftVersion", "DisputeDraftFinding",
  "DisputeDraftEvidence", "DisputeDraftAttachment", "DisputeDraftAttachmentFinding", "DisputeDraftEvent" TO dd_app;

REVOKE ALL ON FUNCTION dispute_row_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_version_child_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_version_complete() FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_element_reviewed(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_contact_resolution(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_deadline(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_draft_basis(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_draft_status(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_invoice_emails(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_phone_only(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_text_unresolved(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_trigger_ok(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_change_reasons(jsonb, jsonb, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_change_summary(text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_dispute_draft_event(uuid, uuid, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_money_check(jsonb, jsonb, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION store_dispute_draft_version(uuid, uuid, text, jsonb, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_carrier_dispute_contact(uuid, uuid, uuid, text, text, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION retire_carrier_dispute_contact(uuid, uuid, text, text, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION dispute_row_immutable() TO dd_app;
GRANT EXECUTE ON FUNCTION dispute_version_child_guard() TO dd_app;
GRANT EXECUTE ON FUNCTION dispute_version_complete() TO dd_app;
GRANT EXECUTE ON FUNCTION dispute_element_reviewed(text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION dispute_contact_resolution(uuid, uuid, text) TO dd_app;
GRANT EXECUTE ON FUNCTION dispute_deadline(uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION dispute_draft_basis(uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION dispute_draft_status(uuid, uuid, text) TO dd_app;
GRANT EXECUTE ON FUNCTION dispute_invoice_emails(text) TO dd_app;
GRANT EXECUTE ON FUNCTION dispute_phone_only(text) TO dd_app;
GRANT EXECUTE ON FUNCTION dispute_text_unresolved(text) TO dd_app;
GRANT EXECUTE ON FUNCTION record_dispute_draft_event(uuid, uuid, text, text, text, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION store_dispute_draft_version(uuid, uuid, text, jsonb, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION record_carrier_dispute_contact(uuid, uuid, uuid, text, text, text, text, text, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION retire_carrier_dispute_contact(uuid, uuid, text, text, text) TO dd_app;
