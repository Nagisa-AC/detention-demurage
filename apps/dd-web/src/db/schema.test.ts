import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CHECKS_WAITING,
  CustomerConfigError,
  DECIDED_FINDING_MISMATCH,
  ELEMENT_KEYS,
  carryDecisions,
  isConfirmedAbsent,
  parseCustomerConfig,
  realizedNet,
  savedDecisionSchema,
  type ElementRecord,
} from "dd-core";
import { linkFinding, recordLedgerEntry, transitionFinding } from "../finding-status";
import { readQueue } from "../review-data";
import type { PrismaClient } from "@prisma/client";
import { appDatabaseUrl, testDatabaseUrl } from "./guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./test-role";
import { seedApproval } from "./test-approval";
import { allocateCustomer, matchingQueue } from "../allocate";
import { replayReview } from "../review-store";
import { insertSettingsVersion, type SettingsSql } from "../settings";
import { runCustomerChecks } from "../rules-run";
import { TEST_DELIVERY } from "../test-delivery";
import { sendByHandForTest } from "../test-send";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** Harbor's fixture stores no kinds. A save that plans contracts needs them written down. */
function withRecordedKinds(yaml: string): string {
  return `${yaml.trimEnd()}\nbilling_party_kinds:\n  sample_line: ocean_carrier\n  cobalt_line: ocean_carrier\n  northbay_line: ocean_carrier\n`;
}
const documentHash = createHash("sha256").update("synthetic-db-fixture").digest("hex");
const appendOnly = ["Submission", "LedgerEntry", "FindingDelivery", "AuditEvent", "CustomerConfigVersion", "FirmProfileVersion", "ReportExport", "PortalUser", "Contract", "ContractTerm", "ContainerEvent", "Evidence", "EvidenceTrip", "InvoiceReissue", "InvoiceUnpaid", "DocumentConflict", "InvoiceReread", "InvoiceSetAside", "ManualEntry", "ReviewTime", "ChargeLineLink", "CarrierDisputeContact", "DisputeCommunication", "DisputeDraftVersion", "DisputeDraftFinding", "DisputeDraftEvidence", "DisputeDraftAttachment", "DisputeDraftAttachmentFinding", "DisputeDraftEvent", "CustomerLegalName", "CustomerAuthorization", "CustomerAuthorizationRevocation", "DisputeApprover", "DisputeApproverRemoval", "CarrierRepresentationEvidence", "CarrierRepresentation", "DisputeRecipientSelection", "DisputePackage", "DisputePackageFinding", "DisputePackageAttachment", "DisputePackageApproval", "DisputePackageChangeRequest", "DisputePackageDecline", "DisputePackageWithdrawal", "DisputePackageLapse", "DisputeCustomerNotice", "DisputeSendAttempt", "DisputeResendAcknowledgment", "DisputeSendEvidence", "DisputeCorrespondence", "DisputeBounceResolution", "DisputeNextAction", "DisputeNextActionDone", "DisputeNoticeRecipient", "DisputeNoticeClaim", "DisputeApprovalNoticeClaim", "DisputeNoticeResolution", "DisputeUpdateChange", "FileClosure", "FileReplacement"] as const;
const laterTables = ["Case", "CaseLine", "Submission", "LedgerEntry", "FeeInvoice", "ReportExport"] as const;
const customerTables = [
  "AuditEvent",
  "Biller",
  "CarrierDisputeContact",
  "CarrierRepresentation",
  "Case",
  "CaseLine",
  "ChargeAllocation",
  "ChargeLine",
  "ChargeLineLink",
  "ChargeLineOrigin",
  "ChargeLineVersion",
  "ContainerEvent",
  "ContainerTrip",
  "Contract",
  "ContractTerm",
  "ContractVersion",
  "Customer",
  "CustomerAuthorization",
  "CustomerAuthorizationRevocation",
  "CustomerConfigVersion",
  "CustomerLegalName",
  "DisputeApprover",
  "DisputeApproverRemoval",
  "DisputeCommunication",
  "DisputeCustomerNotice",
  "DisputeResendAcknowledgment",
  "DisputeSendAttempt",
  "DisputeSendEvidence",
  "DisputeCorrespondence",
  "DisputeBounceResolution",
  "DisputeNextAction",
  "DisputeNextActionDone",
  "DisputeNoticeRecipient",
  "DisputeNoticeClaim",
  "DisputeApprovalNoticeClaim",
  "DisputeNoticeResolution",
  "DisputeUpdateChange",
  "DisputeDraftAttachment",
  "DisputeDraftAttachmentFinding",
  "DisputeDraftEvent",
  "DisputeDraftEvidence",
  "DisputeDraftFinding",
  "DisputeDraftVersion",
  "DisputePackage",
  "DisputePackageApproval",
  "DisputePackageAttachment",
  "DisputePackageChangeRequest",
  "DisputePackageDecline",
  "DisputePackageFinding",
  "DisputePackageLapse",
  "DisputePackageWithdrawal",
  "DisputeRecipientSelection",
  "Document",
  "DocumentConflict",
  "ElementValue",
  "ElementValueOrigin",
  "ElementValueVersion",
  "Evidence",
  "EvidenceTrip",
  "FeeInvoice",
  "FileClosure",
  "FileReplacement",
  "Finding",
  "FindingStatus",
  "Invoice",
  "InvoiceReissue",
  "InvoiceReread",
  "InvoiceSetAside",
  "InvoiceUnpaid",
  "LedgerEntry",
  "ManualEntry",
  "PortalUpload",
  "PortalUser",
  "ProcessingRun",
  "ReportExport",
  "Shipment",
  "Submission",
] as const;

describe("database", () => {
  let ownerUrl = "";
  let owner!: Client;
  let app!: Client;
  let prisma!: PrismaClient;

  beforeAll(async () => {
    ownerUrl = testDatabaseUrl();
    await ensureDatabase(ownerUrl);
    await ensureAppRole(ownerUrl);
    await ensurePortalRoles(ownerUrl);
    execFileSync("pnpm", ["exec", "prisma", "generate"], {
      cwd: webRoot,
      env: { ...process.env, DATABASE_URL: ownerUrl },
      stdio: "inherit",
    });
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: webRoot,
      env: { ...process.env, DATABASE_URL: ownerUrl },
      stdio: "inherit",
    });
    owner = new Client({ connectionString: ownerUrl });
    await owner.connect();
    await allowDdAppLogin(owner);
    app = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    sharedApp = app;
    sharedOwner = owner;
    await app.connect();
    const { PrismaClient: ClientCtor } = await import("@prisma/client");
    prisma = new ClientCtor({ datasources: { db: { url: ownerUrl } } });

    const tables = await owner.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    );
    const names = tables.rows.map((row) => row.table_name).sort();
    for (const table of customerTables) expect(names).toContain(table);

    for (const table of laterTables) {
      const count = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${quoteTable(table)}`);
      expect(count.rows[0]?.n).toBe(0);
    }
  }, 60_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await app?.end();
    await owner?.end();
  });

  beforeEach(async () => {
    await owner.query(`TRUNCATE TABLE
      "DisputeNoticeResolution", "DisputeNoticeClaim", "DisputeApprovalNoticeClaim", "DisputeNoticeRecipient", "DisputeUpdateChange", "DisputeNextActionDone", "DisputeNextAction", "DisputeBounceResolution", "DisputeCorrespondence",
      "DisputeSendEvidence", "DisputeResendAcknowledgment", "DisputeSendAttempt",
      "DisputeCustomerNotice", "DisputePackageLapse", "DisputePackageWithdrawal", "DisputePackageDecline", "DisputePackageChangeRequest", "DisputePackageApproval",
      "DisputePackageAttachment", "DisputePackageFinding", "DisputePackage", "DisputeRecipientSelection",
      "DisputeDraftEvent", "DisputeDraftAttachmentFinding", "DisputeDraftAttachment", "DisputeDraftEvidence", "DisputeDraftFinding", "DisputeDraftVersion", "DisputeCommunication", "CarrierDisputeContact",
      "CarrierRepresentation", "CarrierRepresentationEvidence", "DisputeApproverRemoval", "DisputeApprover", "CustomerAuthorizationRevocation", "CustomerAuthorization", "CustomerLegalName",
      "FileReplacement", "FileClosure", "ManualEntry", "InvoiceReread", "InvoiceSetAside", "InvoiceUnpaid", "InvoiceReissue", "DocumentConflict", "ContainerEvent", "EvidenceTrip", "Evidence",
      "ChargeLineLink", "ChargeAllocation", "ContainerTrip", "Shipment",
      "FindingDelivery", "FindingSubmission", "FindingAuthorization", "ReviewTime", "PageAcknowledgement", "ElementConflictPick", "HeaderFieldEvent",
      "ReportExport", "Finding", "FindingStatus", "ProcessingRun",
      "ChargeLineVersion", "ChargeLineOrigin", "ElementValueVersion", "ElementValueOrigin",
      "ChargeLine", "ElementValue", "Invoice",
      "ContractTerm", "ContractVersion", "Contract", "Biller", "Document",
      "CaseLine", "Case", "Submission", "LedgerEntry", "FeeInvoice", "AuditEvent", "PortalUpload", "PortalUser",
      "ReportExportLocation", "SampleConversionCopy", "SampleConversion", "SampleReportOpen", "SampleReportLink", "SampleIntake", "SampleDecision", "SampleProspect", "SampleFile", "SampleSubmission", "CustomerConfigVersion", "FirmProfileVersion", "Customer"`);
  });

  it("gives dd_app no update, delete, or truncate on the append-only tables", async () => {
    const privileges = await owner.query<{
      table_name: string;
      can_update: boolean;
      can_delete: boolean;
      can_truncate: boolean;
    }>(
      `SELECT table_name,
              has_table_privilege('dd_app', format('%I', table_name)::regclass, 'UPDATE') AS can_update,
              has_table_privilege('dd_app', format('%I', table_name)::regclass, 'DELETE') AS can_delete,
              has_table_privilege('dd_app', format('%I', table_name)::regclass, 'TRUNCATE') AS can_truncate
       FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    );
    for (const row of privileges.rows) {
      expect(row.can_truncate, row.table_name).toBe(false);
      if ((appendOnly as readonly string[]).includes(row.table_name)) {
        expect(row.can_update, row.table_name).toBe(false);
        expect(row.can_delete, row.table_name).toBe(false);
      }
    }

    const customerId = await insertCustomer();
    await app.query(
      `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
       VALUES ($1, 'Reviewer', 'note', '{}'::jsonb)`,
      [customerId],
    );
    await app.query(
      `INSERT INTO "Submission" (customer_id) VALUES ($1)`,
      [customerId],
    );
    const chargeLineId = await insertPlainChargeLine(customerId);
    // dd_app cannot write the ledger directly. record_ledger_entry and reverse_ledger_entry are the only writers.
    await expectSqlState(
      app.query(
        `INSERT INTO "LedgerEntry" (customer_id, charge_line_id, amount, currency, kind, recorded_by)
         VALUES ($1, $2, numeric '1.00', 'USD', 'claimed', 'Reviewer')`,
        [customerId, chargeLineId],
      ),
      "42501",
    );
    const kept = await app.query<{ actor: string }>(`SELECT actor FROM "AuditEvent" WHERE customer_id = $1`, [
      customerId,
    ]);
    expect(kept.rows[0]?.actor).toBe("Reviewer");

    for (const table of appendOnly) {
      const column = table === "FirmProfileVersion" ? "version" : "customer_id";
      await expectSqlState(app.query(`UPDATE ${quoteTable(table)} SET ${column} = ${column}`), "42501");
      await expectSqlState(app.query(`DELETE FROM ${quoteTable(table)}`), "42501");
      await expectSqlState(app.query(`TRUNCATE ${quoteTable(table)}`), "42501");
    }
    const still = await app.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "AuditEvent" WHERE customer_id = $1`,
      [customerId],
    );
    expect(still.rows[0]?.n).toBe(1);
  });

  it("refuses to delete or rekey a customer that has audit rows", async () => {
    const customerId = await insertCustomer();
    await app.query(
      `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
       VALUES ($1, 'Reviewer', 'note', '{}'::jsonb)`,
      [customerId],
    );

    await expectSqlState(app.query(`DELETE FROM "Customer" WHERE id = $1`, [customerId]), "23503");
    await expectSqlState(
      app.query(`UPDATE "Customer" SET id = gen_random_uuid() WHERE id = $1`, [customerId]),
      "23503",
    );

    const rows = await app.query<{ customer_id: string }>(
      `SELECT customer_id FROM "AuditEvent" WHERE customer_id = $1`,
      [customerId],
    );
    expect(rows.rows.map((row) => row.customer_id)).toEqual([customerId]);
    const customer = await app.query<{ n: number }>(`SELECT count(*)::int AS n FROM "Customer" WHERE id = $1`, [
      customerId,
    ]);
    expect(customer.rows[0]?.n).toBe(1);
  });

  it("keeps foreign keys on the append-only tables restrict", async () => {
    const rules = await owner.query<{ from_table: string; to_table: string; delete_rule: string; update_rule: string }>(
      `SELECT tc.table_name AS from_table,
              ccu.table_name AS to_table,
              rc.delete_rule,
              rc.update_rule
       FROM information_schema.referential_constraints rc
       JOIN information_schema.table_constraints tc
         ON tc.constraint_schema = rc.constraint_schema
        AND tc.constraint_name = rc.constraint_name
       JOIN information_schema.constraint_column_usage ccu
         ON ccu.constraint_schema = rc.constraint_schema
        AND ccu.constraint_name = rc.constraint_name
       WHERE tc.table_schema = 'public'
         AND (tc.table_name = ANY ($1::text[]) OR ccu.table_name = ANY ($1::text[]))`,
      [appendOnly],
    );
    expect(rules.rows.length).toBeGreaterThanOrEqual(appendOnly.length - 1);
    for (const table of appendOnly) {
      if (table === "FirmProfileVersion") continue;
      expect(rules.rows.some((row) => row.from_table === table)).toBe(true);
    }
    for (const row of rules.rows) {
      expect(row.delete_rule, `${row.from_table} -> ${row.to_table}`).toBe("RESTRICT");
      expect(row.update_rule, `${row.from_table} -> ${row.to_table}`).toBe("RESTRICT");
    }
  });

  it("grants the same privileges to a table created by a later migration", async () => {
    await owner.query(`DROP TABLE IF EXISTS "PrivilegeProbe"`);
    try {
      await owner.query(`CREATE TABLE "PrivilegeProbe" (id uuid PRIMARY KEY DEFAULT gen_random_uuid())`);
      const probe = await owner.query<{
        can_select: boolean;
        can_insert: boolean;
        can_update: boolean;
        can_delete: boolean;
        can_truncate: boolean;
      }>(
        `SELECT has_table_privilege('dd_app', '"PrivilegeProbe"', 'SELECT') AS can_select,
                has_table_privilege('dd_app', '"PrivilegeProbe"', 'INSERT') AS can_insert,
                has_table_privilege('dd_app', '"PrivilegeProbe"', 'UPDATE') AS can_update,
                has_table_privilege('dd_app', '"PrivilegeProbe"', 'DELETE') AS can_delete,
                has_table_privilege('dd_app', '"PrivilegeProbe"', 'TRUNCATE') AS can_truncate`,
      );
      expect(probe.rows[0]).toEqual({
        can_select: true,
        can_insert: true,
        can_update: true,
        can_delete: true,
        can_truncate: false,
      });
    } finally {
      await owner.query(`DROP TABLE IF EXISTS "PrivilegeProbe"`);
    }
  });

  it("stores a confirmed absence with the original grounding left null", async () => {
    const invoiceId = await insertInvoice();
    await owner.query(
      `INSERT INTO "ElementValue" (customer_id, invoice_id, element_key, state, text, value, page)
       SELECT customer_id, id, 'bl_number', 'confirmed_absent', NULL, NULL, NULL FROM "Invoice" WHERE id = $1`,
      [invoiceId],
    );
    const stored = await owner.query<{ state: string; grounded: boolean | null }>(
      `SELECT state, grounded FROM "ElementValue" WHERE invoice_id = $1 AND element_key = 'bl_number'`,
      [invoiceId],
    );
    expect(stored.rows[0]).toEqual({ state: "confirmed_absent", grounded: null });
  });

  it("stores money as an exact decimal and dates as calendar dates", async () => {
    const invoiceId = await insertInvoice();
    await owner.query(
      `INSERT INTO "ChargeLine" (
         customer_id, invoice_id, line_id, container, charge,
         charged_from, charged_to, days, rate, amount, currency
       )
       SELECT customer_id, id, 'ln_1', 'SLLU0000027', 'demurrage',
              DATE '2026-01-01', DATE '2026-01-02', 2, numeric '10.00', numeric '1.10', 'USD'
       FROM "Invoice" WHERE id = $1`,
      [invoiceId],
    );
    const summed = await owner.query<{ amount: string }>(
      `UPDATE "ChargeLine"
       SET amount = amount + numeric '0.20', since_revision = since_revision + 1
       WHERE invoice_id = $1 RETURNING amount::text`,
      [invoiceId],
    );
    expect(summed.rows[0]?.amount).toBe("1.30");

    const line = await prisma.chargeLine.findFirstOrThrow({ where: { invoiceId } });
    expect(typeof line.amount).toBe("object");
    expect(line.amount.toFixed(2)).toBe("1.30");

    await owner.query("BEGIN");
    try {
      await owner.query("SET LOCAL TIME ZONE 'America/New_York'");
      const zoned = await owner.query<{ invoice_date: string; due_date: string }>(
        `SELECT invoice_date::text AS invoice_date, due_date::text AS due_date FROM "Invoice" WHERE id = $1`,
        [invoiceId],
      );
      expect(zoned.rows[0]).toEqual({ invoice_date: "2026-02-25", due_date: "2026-03-27" });
    } finally {
      await owner.query("ROLLBACK");
    }

    const stored = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    expect(stored.invoiceDate?.toISOString().slice(0, 10)).toBe("2026-02-25");
    expect(stored.dueDate?.toISOString().slice(0, 10)).toBe("2026-03-27");

    const floats = await owner.query(
      `SELECT table_name, column_name, data_type
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND data_type IN ('real', 'double precision')`,
    );
    expect(floats.rows).toEqual([]);
  });

  it("puts customer_id on every customer table except Customer", async () => {
    const columns = await owner.query<{ table_name: string; column_name: string | null; is_nullable: string | null }>(
      `SELECT t.table_name, c.column_name, c.is_nullable
       FROM information_schema.tables t
       LEFT JOIN information_schema.columns c
         ON c.table_schema = t.table_schema
        AND c.table_name = t.table_name
        AND c.column_name = 'customer_id'
       WHERE t.table_schema = 'public'
         AND t.table_type = 'BASE TABLE'
         AND t.table_name <> '_prisma_migrations'`,
    );
    const byTable = new Map(columns.rows.map((row) => [row.table_name, row]));
    expect(byTable.get("Customer")?.column_name).toBeNull();
    for (const table of customerTables) {
      if (table === "Customer") continue;
      expect(byTable.get(table)?.column_name, table).toBe("customer_id");
      expect(byTable.get(table)?.is_nullable, table).toBe("NO");
    }
  });

  it("replays append-only decisions through loadReview", async () => {
    const invoiceId = await insertInvoice();
    const customer = await app.query<{ customer_id: string }>(
      `SELECT customer_id FROM "Invoice" WHERE id = $1`,
      [invoiceId],
    );
    const customerId = customer.rows[0]?.customer_id;
    if (customerId === undefined) throw new Error("missing customer");

    for (const key of ELEMENT_KEYS) {
      const suggested = key === "free_time_start" || key === "free_time_end";
      await owner.query(
        `INSERT INTO "ElementValue" (customer_id, invoice_id, element_key, state, page)
         VALUES ($1, $2, $3, $4, NULL)`,
        [customerId, invoiceId, key, suggested ? "suggested_absent" : "not_applicable"],
      );
    }

    const when = ["2026-11-15T20:00:00Z", "2026-11-15T20:00:01Z"];
    for (const [index, key] of ["free_time_start", "free_time_end"].entries()) {
      await app.query(
        `INSERT INTO "AuditEvent" (customer_id, at, actor, action, payload)
         VALUES ($1, $2::timestamptz, 'Reviewer', 'review_decision', $3::jsonb)`,
        [
          customerId,
          when[index],
          JSON.stringify({
            document_hash: documentHash,
            element_key: key,
            extracted_text: null,
            outcome: "confirmed_absent",
            page: null,
            decided_by: "Reviewer",
            decided_at: "2026-11-15T20:00:00Z",
          }),
        ],
      );
    }

    const stored = await prisma.elementValue.findMany({ where: { invoiceId } });
    expect(stored.every((row) => row.state !== "confirmed_absent")).toBe(true);
    const events = await app.query<{ payload: unknown }>(
      `SELECT payload FROM "AuditEvent"
       WHERE customer_id = $1 AND action = 'review_decision'
       ORDER BY at, id`,
      [customerId],
    );
    expect(events.rows).toHaveLength(2);
    for (const event of events.rows) expect(isConfirmedAbsent(event.payload)).toBe(false);

    const decisions = events.rows.map((event) => {
      const parsed = savedDecisionSchema.safeParse(event.payload);
      if (!parsed.success) throw new Error("decision payload failed");
      return parsed.data;
    });
    const elements = {} as ElementRecord;
    for (const key of ELEMENT_KEYS) {
      elements[key] =
        key === "free_time_start" || key === "free_time_end"
          ? { state: "suggested_absent", page: null }
          : { state: "not_applicable", page: null };
    }
    const invoice = {
      invoice_number: { text: "SYN-1002", page: 1 },
      billing_party: { text: "Sample Line Logistics", page: 1 },
      billed_party: { text: "Harbor Home Goods", page: 1 },
      currency: { text: "USD", page: 1 },
      elements: {},
      conflicts: [],
      header_conflicts: [],
      charge_lines: [],
      unresolved: [],
    };
    const carried = carryDecisions(documentHash, decisions, elements, invoice);
    expect(isConfirmedAbsent(carried.elements.free_time_start)).toBe(false);
    expect(isConfirmedAbsent(carried.elements.free_time_end)).toBe(false);

    const header = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    const reviewed = replayReview({
      documentHash,
      acknowledgedPages: [1],
      invoice: {
        invoiceNumber: header.invoiceNumber,
        billingParty: header.billingParty,
        billedParty: header.billedParty,
        currency: header.currency,
        pageCount: header.pageCount,
      },
      elements: stored.map((row) => ({
        elementKey: row.elementKey,
        state: row.state,
        text: row.text,
        value: row.value,
        page: row.page,
      })),
      decisions: events.rows.map((event) => event.payload),
      lineApproval: { decided_by: "Reviewer", decided_at: "2026-11-15T20:00:00Z" },
    });
    expect(isConfirmedAbsent(reviewed.elements.free_time_start)).toBe(true);
    expect(isConfirmedAbsent(reviewed.elements.free_time_end)).toBe(true);
    expect(reviewed.decisions).toHaveLength(2);
  });

  it("saves settings as a new version and leaves the previous version in place", async () => {
    const customerId = await insertHarbor();
    const yaml = withRecordedKinds(fs.readFileSync(path.resolve(webRoot, "../../fixtures/config/harbor_home.yaml"), "utf8"));
    const first = await insertSettingsVersion(settingsSql(), { customerId, yaml, actor: "Ada" });
    expect(first).toEqual({ ok: true, version: 1 });
    const second = await insertSettingsVersion(settingsSql(), {
      customerId,
      yaml: yaml.replace('fee_pct: "0.25"', 'fee_pct: "0.30"'),
      actor: "Bea",
    });
    expect(second).toEqual({ ok: true, version: 2 });

    const stored = await app.query<{ version: number; config: { fee_pct: string }; created_by: string }>(
      `SELECT version, config, created_by
       FROM "CustomerConfigVersion"
       WHERE customer_id = $1
       ORDER BY version`,
      [customerId],
    );
    expect(stored.rows.map((row) => row.version)).toEqual([1, 2]);
    expect(stored.rows.map((row) => row.created_by)).toEqual(["Ada", "Bea"]);
    expect(stored.rows[0]?.config.fee_pct).toBe("0.25");
    expect(stored.rows[1]?.config.fee_pct).toBe("0.30");

    const audits = await app.query<{ payload: unknown }>(
      `SELECT payload FROM "AuditEvent"
       WHERE customer_id = $1 AND action = 'settings_saved'
       ORDER BY (payload->>'version')::int`,
      [customerId],
    );
    expect(audits.rows.map((row) => row.payload)).toEqual([{ version: 1 }, { version: 2 }]);
    expect(JSON.stringify(audits.rows)).not.toContain("fee_pct");
  });

  it("refuses invalid YAML with each problem and saves nothing", async () => {
    const customerId = await insertHarbor();
    const yaml = fs.readFileSync(path.resolve(webRoot, "../../fixtures/config/harbor_home.yaml"), "utf8");
    const bad = `${yaml}nickname: nope\nextra: also\n`;
    const result = await insertSettingsVersion(settingsSql(), { customerId, yaml: bad, actor: "Ada" });
    expect(result).toEqual({ ok: false, problems: problemsOf(bad) });
    expect(problemsOf(bad).length).toBeGreaterThan(1);
    await expectNothingSaved(customerId);
  });

  it("refuses a config id that does not match the customer", async () => {
    const customerId = await insertHarbor();
    const yaml = fs
      .readFileSync(path.resolve(webRoot, "../../fixtures/config/harbor_home.yaml"), "utf8")
      .replace(/^id: harbor_home$/m, "id: other_home");
    const result = await insertSettingsVersion(settingsSql(), { customerId, yaml, actor: "Ada" });
    expect(result).toEqual({ ok: false, problems: [{ path: "id", message: "must be harbor_home" }] });
    await expectNothingSaved(customerId);
  });

  it("keeps one document per customer and hash and starts a run with no page text", async () => {
    const customerId = await insertCustomer();
    const inserted = await app.query<{ id: string }>(
      `INSERT INTO "Document" (customer_id, sha256, byte_size, storage_key)
       VALUES ($1, $2, 128, $3)
       RETURNING id`,
      [customerId, documentHash, `documents/${customerId}/${documentHash}.pdf`],
    );
    const documentId = inserted.rows[0]?.id;
    if (documentId === undefined) throw new Error("missing document id");
    await expectSqlState(
      app.query(`INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 128)`, [
        customerId,
        documentHash,
      ]),
      "23505",
    );
    const count = await app.query<{ n: number }>(`SELECT count(*)::int AS n FROM "Document" WHERE customer_id = $1`, [
      customerId,
    ]);
    expect(count.rows[0]?.n).toBe(1);
    const run = await app.query<{ attempts: number; page_records: unknown }>(
      `INSERT INTO "ProcessingRun" (customer_id, document_id, kind)
       VALUES ($1, $2, 'extract')
       RETURNING attempts, page_records`,
      [customerId, documentId],
    );
    expect(run.rows[0]).toEqual({ attempts: 0, page_records: null });
  });

  it("leaves charge-line pages and unresolved fragments null until a read records them", async () => {
    const columns = await owner.query<{ column_name: string; is_nullable: string }>(
      `SELECT column_name, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'ChargeLine'
         AND column_name IN ('container_page', 'from_page', 'to_page', 'days_page', 'rate_page', 'amount_page')
       ORDER BY column_name`,
    );
    expect(columns.rows).toEqual([
      { column_name: "amount_page", is_nullable: "YES" },
      { column_name: "container_page", is_nullable: "YES" },
      { column_name: "days_page", is_nullable: "YES" },
      { column_name: "from_page", is_nullable: "YES" },
      { column_name: "rate_page", is_nullable: "YES" },
      { column_name: "to_page", is_nullable: "YES" },
    ]);
    const unresolved = await owner.query<{ is_nullable: string; column_default: string | null }>(
      `SELECT is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'Invoice' AND column_name = 'unresolved'`,
    );
    expect(unresolved.rows).toEqual([{ is_nullable: "YES", column_default: null }]);

    const invoiceId = await insertInvoice();
    await owner.query(
      `INSERT INTO "ChargeLine" (
         customer_id, invoice_id, line_id, container, charge,
         charged_from, charged_to, days, rate, amount, currency
       )
       SELECT customer_id, id, 'ln_1', 'SLLU0000027', 'demurrage',
              DATE '2026-01-01', DATE '2026-01-02', 2, numeric '10.00', numeric '20.00', 'USD'
       FROM "Invoice" WHERE id = $1`,
      [invoiceId],
    );
    const stored = await app.query<{
      container_page: number | null;
      unresolved: unknown;
    }>(
      `SELECT l.container_page, i.unresolved
       FROM "ChargeLine" l
       JOIN "Invoice" i ON i.id = l.invoice_id
       WHERE l.invoice_id = $1`,
      [invoiceId],
    );
    expect(stored.rows).toEqual([{ container_page: null, unresolved: null }]);
    await expectSqlState(
      owner.query(
        `UPDATE "ChargeLine" SET container_page = 0, since_revision = since_revision + 1 WHERE invoice_id = $1`,
        [invoiceId],
      ),
      "23514",
    );
  });

  it("keeps billers, shipments, trips, and allocations on their own customer", async () => {
    const left = await seedLinkedCustomer("left_home", "Left");
    const right = await seedLinkedCustomer("right_home", "Right");
    for (const table of ["Biller", "Shipment", "ContainerTrip", "ChargeAllocation"] as const) {
      const rows = await app.query<{ customer_id: string }>(
        `SELECT customer_id FROM ${quoteTable(table)} WHERE customer_id = $1`,
        [left.customerId],
      );
      expect(rows.rows.map((row) => row.customer_id)).toEqual([left.customerId]);
    }
    await expectSqlState(
      app.query(`UPDATE "Invoice" SET biller_id = $2 WHERE id = $1`, [left.invoiceId, right.billerId]),
      "23503",
    );
    const extra = await owner.query<{ id: string }>(
      `INSERT INTO "ChargeLine" (
         customer_id, invoice_id, line_id, container, charge, charged_from, charged_to, days, rate, amount, currency
       ) VALUES (
         $1, $2, 'ln2', 'SLLU0000027', 'detention', DATE '2026-02-01', DATE '2026-02-04', 4, 10, 40, 'USD'
       ) RETURNING id`,
      [left.customerId, left.invoiceId],
    );
    const extraLineId = extra.rows[0]?.id;
    if (extraLineId === undefined) throw new Error("missing charge line");
    await expectSqlState(
      app.query(
        `INSERT INTO "ChargeAllocation" (customer_id, charge_line_id, trip_id, "match")
         VALUES ($1, $2, $3, 'suggested')`,
        [left.customerId, extraLineId, right.tripId],
      ),
      "23503",
    );
  });

  it("updates the biller kind when settings are saved again", async () => {
    const customerId = await insertHarbor();
    const yaml = fs.readFileSync(path.resolve(webRoot, "../../fixtures/config/harbor_home.yaml"), "utf8");
    const first = await insertSettingsVersion(settingsSql(), { customerId, yaml: withRecordedKinds(yaml), actor: "Ada" });
    expect(first.ok).toBe(true);
    const changed = `${yaml.trimEnd()}\nbilling_party_kinds:\n  sample_line: terminal\n`;
    const second = await insertSettingsVersion(settingsSql(), { customerId, yaml: changed, actor: "Bea" });
    expect(second.ok).toBe(true);
    const billers = await app.query<{ party_id: string; kind: string }>(
      `SELECT party_id, kind FROM "Biller" WHERE customer_id = $1 ORDER BY party_id`,
      [customerId],
    );
    expect(billers.rows).toEqual([
      { party_id: "cobalt_line", kind: "ocean_carrier" },
      { party_id: "northbay_line", kind: "ocean_carrier" },
      { party_id: "sample_line", kind: "terminal" },
    ]);
  });

  it("allocates approved lines and leaves the rest for a second run to skip", async () => {
    const customerId = await insertHarbor();
    const yaml = withRecordedKinds(fs.readFileSync(path.resolve(webRoot, "../../fixtures/config/harbor_home.yaml"), "utf8"));
    await insertSettingsVersion(settingsSql(), { customerId, yaml, actor: "Ada" });
    const first = await seedReviewedInvoice(customerId, {
      number: "SYN-A",
      hash: "a".repeat(64),
      bl: "MAEU1",
      approved: true,
      lines: [
        { lineId: "dem", container: "SLLU0000027", charge: "demurrage", from: "2026-01-01", to: "2026-01-05" },
        { lineId: "det", container: "SLLU0000027", charge: "detention", from: "2026-06-01", to: "2026-06-05" },
      ],
    });
    const second = await seedReviewedInvoice(customerId, {
      number: "SYN-B",
      hash: "b".repeat(64),
      bl: "MAEU2",
      approved: true,
      lines: [{ lineId: "one", container: "SLLU0000027", charge: "demurrage", from: "2026-01-01", to: "2026-01-04" }],
    });
    const waiting = await seedReviewedInvoice(customerId, {
      number: "SYN-C",
      hash: "c".repeat(64),
      bl: null,
      approved: false,
      lines: [{ lineId: "open", container: "SLLU0000027", charge: "demurrage", from: "2026-01-01", to: "2026-01-04" }],
    });

    const linked = await allocateCustomer(settingsSql(), customerId);
    expect(linked).toEqual({ suggested: 3, queued: 0 });
    const trips = await app.query<{ invoice_id: string; n: number }>(
      `SELECT s.source_invoice_id AS invoice_id, count(DISTINCT t.id)::int AS n
       FROM "ContainerTrip" t
       JOIN "Shipment" s ON s.id = t.shipment_id
       WHERE t.customer_id = $1
       GROUP BY s.source_invoice_id
       ORDER BY invoice_id`,
      [customerId],
    );
    const byInvoice = new Map(trips.rows.map((row) => [row.invoice_id, row.n]));
    expect(byInvoice.get(first)).toBe(1);
    expect(byInvoice.get(second)).toBe(1);
    expect(byInvoice.has(waiting)).toBe(false);

    const sameTrip = await app.query<{ n: number }>(
      `SELECT count(DISTINCT a.trip_id)::int AS n
       FROM "ChargeAllocation" a
       JOIN "ChargeLine" l ON l.id = a.charge_line_id
       WHERE l.invoice_id = $1`,
      [first],
    );
    expect(sameTrip.rows[0]?.n).toBe(1);

    const waitingLines = await app.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "ChargeAllocation" a
       JOIN "ChargeLine" l ON l.id = a.charge_line_id
       WHERE l.invoice_id = $1`,
      [waiting],
    );
    expect(waitingLines.rows[0]?.n).toBe(0);

    const again = await allocateCustomer(settingsSql(), customerId);
    expect(again).toEqual({ suggested: 0, queued: 0 });
    const allocations = await app.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "ChargeAllocation" WHERE customer_id = $1`,
      [customerId],
    );
    expect(allocations.rows[0]?.n).toBe(3);

    const biller = await app.query<{ party_id: string }>(
      `SELECT b.party_id
       FROM "Invoice" i
       JOIN "Biller" b ON b.id = i.biller_id
       WHERE i.id = $1`,
      [first],
    );
    expect(biller.rows[0]?.party_id).toBe("sample_line");
    expect((await matchingQueue(settingsSql(), customerId)).length).toBe(0);
  });

  it("queues a line that overlaps two trips and suggests one overlap", async () => {
    const customerId = await insertHarbor();
    const yaml = fs.readFileSync(path.resolve(webRoot, "../../fixtures/config/harbor_home.yaml"), "utf8");
    await insertSettingsVersion(settingsSql(), { customerId, yaml, actor: "Ada" });
    await seedReviewedInvoice(customerId, {
      number: "SYN-JAN",
      hash: "d".repeat(64),
      bl: null,
      approved: true,
      lines: [{ lineId: "jan", container: "SLLU0000027", charge: "demurrage", from: "2026-01-01", to: "2026-01-10" }],
    });
    await seedReviewedInvoice(customerId, {
      number: "SYN-MAR",
      hash: "e".repeat(64),
      bl: null,
      approved: true,
      lines: [{ lineId: "mar", container: "SLLU0000027", charge: "demurrage", from: "2026-03-01", to: "2026-03-10" }],
    });
    await allocateCustomer(settingsSql(), customerId);
    const overlap = await seedReviewedInvoice(customerId, {
      number: "SYN-SPAN",
      hash: "f".repeat(64),
      bl: null,
      approved: true,
      lines: [{ lineId: "span", container: "SLLU0000027", charge: "detention", from: "2026-01-08", to: "2026-03-05" }],
    });
    const one = await seedReviewedInvoice(customerId, {
      number: "SYN-MID",
      hash: "1".repeat(64),
      bl: null,
      approved: true,
      lines: [{ lineId: "mid", container: "SLLU0000027", charge: "demurrage", from: "2026-01-04", to: "2026-01-06" }],
    });
    const result = await allocateCustomer(settingsSql(), customerId);
    expect(result).toEqual({ suggested: 1, queued: 1 });
    const queue = await matchingQueue(settingsSql(), customerId);
    expect(queue.map((row) => row.invoiceId)).toEqual([overlap]);
    const midTrip = await app.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "ChargeAllocation" a
       JOIN "ChargeLine" l ON l.id = a.charge_line_id
       WHERE l.invoice_id = $1 AND a."match" = 'suggested' AND a.confirmed_by IS NULL`,
      [one],
    );
    expect(midTrip.rows[0]?.n).toBe(1);
  });

  it("keeps one status across both conventions and a later run", async () => {
    const seeded = await seedStatusFinding("300.00", "400.00");
    const again = await linkFinding(appSql(), {
      customerId: seeded.customerId,
      invoiceId: seeded.invoiceId,
      rule: "R3",
      ground: "billing_error",
      lineIds: ["ln_1"],
      evidence: [],
    });
    expect(again).toBe(seeded.statusId);
    const rows = await appQuery<{ n: number }>(
      `SELECT count(*)::int AS n FROM "FindingStatus" WHERE customer_id = $1`,
      [seeded.customerId],
    );
    expect(rows.rows[0]?.n).toBe(1);
    await transitionFinding(appSql(), {
      customerId: seeded.customerId,
      findingStatusId: seeded.statusId,
      step: { to: "validated", actor: "Ada" },
    });
    await transitionFinding(appSql(), {
      customerId: seeded.customerId,
      findingStatusId: seeded.statusId,
      step: {
        to: "approved",
        actor: "Ada",
        sub: "sub-ada",
        runId: seeded.runId,
        source: "customer",
        convention: "day0",
        instructionNote: "Email from Harbor",
      },
    });
    const rerun = await appQuery<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
       VALUES ($1, 'rules', now(), $2::jsonb) RETURNING id`,
      [seeded.customerId, JSON.stringify({ failed: false, invoice_ids: [seeded.invoiceId] })],
    );
    const runId = requiredId(rerun.rows[0]?.id, "rerun");
    await insertLinkedFinding(seeded, runId, "day0", "250.00");
    const status = await appQuery<{ status: string; agreed_amount: string | null; approved_convention: string }>(
      `SELECT status, agreed_amount::text AS agreed_amount, approved_convention
       FROM "FindingStatus" WHERE id = $1`,
      [seeded.statusId],
    );
    expect(status.rows[0]).toEqual({ status: "approved", agreed_amount: null, approved_convention: "day0" });
  });

  it("walks the allowed steps, refuses the jumps, and keeps the reason out of the audit", async () => {
    const seeded = await seedStatusFinding("300.00", "400.00");
    const sql = appSql();
    await transitionFinding(sql, {
      customerId: seeded.customerId,
      findingStatusId: seeded.statusId,
      step: { to: "validated", actor: "Ada" },
    });
    await expect(
      transitionFinding(sql, { customerId: seeded.customerId, findingStatusId: seeded.statusId, step: { to: "disputed" } }),
    ).rejects.toThrow("Only the send gate can mark a finding disputed.");
    await expect(
      recordLedgerEntry(sql, {
        customerId: seeded.customerId,
        findingStatusId: seeded.statusId,
        amount: "300.00",
        currency: "USD",
        kind: "credit_issued",
        recordedBy: "Ada",
        recordedBySub: "sub-ada",
        proofRef: "credit-1",
      }),
    ).rejects.toThrow("A finding cannot go from validated to realized.");
    await transitionFinding(sql, {
      customerId: seeded.customerId,
      findingStatusId: seeded.statusId,
      step: { to: "dropped", actor: "Ada", reason: "Not worth sending" },
    });
    const audit = await appQuery<{ payload: { from: string; to: string; reason?: string } }>(
      `SELECT payload FROM "AuditEvent" WHERE customer_id = $1 AND action = 'finding_status' ORDER BY at, id`,
      [seeded.customerId],
    );
    expect(audit.rows.map((row) => `${row.payload.from}>${row.payload.to}`)).toEqual(["identified>validated", "validated>dropped"]);
    expect(JSON.stringify(audit.rows)).not.toContain("Not worth sending");

    const second = await seedStatusFinding("300.00", "400.00");
    await transitionFinding(sql, {
      customerId: second.customerId,
      findingStatusId: second.statusId,
      step: { to: "validated", actor: "Ada" },
    });
    await transitionFinding(sql, {
      customerId: second.customerId,
      findingStatusId: second.statusId,
      step: {
        to: "approved",
        actor: "Ada",
        sub: "sub-ada",
        runId: second.runId,
        source: "staff",
        convention: "day0",
        instructionNote: "Email on May 2",
      },
    });
    const submission = await appQuery<{ id: string }>(
      `INSERT INTO "Submission" (customer_id) VALUES ($1) RETURNING id`,
      [second.customerId],
    );
    const submissionId = requiredId(submission.rows[0]?.id, "submission");
    await sendByHandForTest(ownerSql(), {
      delivery: TEST_DELIVERY,
      customerId: second.customerId,
      findingStatusId: second.statusId,
      actor: "Send gate",
      sub: "sub-send-gate",
      submissionId,
    });
    await expect(
      transitionFinding(sql, {
        customerId: second.customerId,
        findingStatusId: second.statusId,
        step: { to: "accepted", actor: "Ada", sub: "sub-ada", findingSubmissionId: await latestSend(second.statusId), replyRef: "reply-1", agreedAmount: "350.00" },
      }),
    ).rejects.toThrow("The agreed amount cannot exceed the disputable amount.");
    await transitionFinding(sql, {
      customerId: second.customerId,
      findingStatusId: second.statusId,
      step: { to: "rejected", actor: "Ada", sub: "sub-ada", findingSubmissionId: await latestSend(second.statusId), replyRef: "reply-2" },
    });
    await sendByHandForTest(ownerSql(), {
      delivery: TEST_DELIVERY,
      customerId: second.customerId,
      findingStatusId: second.statusId,
      actor: "Send gate",
      sub: "sub-send-gate",
      submissionId,
    });
    await transitionFinding(sql, {
      customerId: second.customerId,
      findingStatusId: second.statusId,
      step: { to: "accepted", actor: "Ada", sub: "sub-ada", findingSubmissionId: await latestSend(second.statusId), replyRef: "reply-3", agreedAmount: "300.00" },
    });
    await transitionFinding(sql, {
      customerId: second.customerId,
      findingStatusId: second.statusId,
      step: { to: "dropped", actor: "Ada", reason: "Customer walked away" },
    });
    const staffNote = await appQuery<{ instruction_note: string; payload: unknown }>(
      `SELECT s.instruction_note, a.payload
       FROM "FindingStatus" s
       JOIN "AuditEvent" a ON a.customer_id = s.customer_id AND a.action = 'finding_status'
       WHERE s.id = $1 AND a.payload->>'to' = 'approved'`,
      [second.statusId],
    );
    expect(staffNote.rows[0]?.instruction_note).toBe("Email on May 2");
    expect(JSON.stringify(staffNote.rows[0]?.payload)).not.toContain("Email on May 2");
  });

  it("realizes from the ledger, allows a split up to the agreement, and nets a reversal to zero", async () => {
    const seeded = await seedStatusFinding("500.00", "500.00");
    const sql = appSql();
    await reachAccepted(seeded, "500.00");
    await recordLedgerEntry(sql, {
      customerId: seeded.customerId,
      findingStatusId: seeded.statusId,
      amount: "450.00",
      currency: "USD",
      kind: "credit_issued",
      recordedBy: "Ada",
      recordedBySub: "sub-ada",
      proofRef: "credit-450",
    });
    const partial = await ledgerOf(seeded);
    expect(partial.status).toBe("realized");
    expect(partial.agreed).toBe("500.00");
    expect(realizedNet(partial.entries)).toBe("450.00");

    const split = await seedStatusFinding("500.00", "500.00");
    await reachAccepted(split, "500.00");
    await recordLedgerEntry(sql, {
      customerId: split.customerId,
      findingStatusId: split.statusId,
      amount: "300.00",
      currency: "USD",
      kind: "refund_confirmed",
      recordedBy: "Ada",
      recordedBySub: "sub-ada",
      proofRef: "stmt-300",
    });
    await recordLedgerEntry(sql, {
      customerId: split.customerId,
      findingStatusId: split.statusId,
      amount: "200.00",
      currency: "USD",
      kind: "prepayment_reduction_confirmed",
      recordedBy: "Ada",
      recordedBySub: "sub-ada",
      proofRef: "pay-200",
    });
    await expect(
      recordLedgerEntry(sql, {
        customerId: split.customerId,
        findingStatusId: split.statusId,
        amount: "1.00",
        currency: "USD",
        kind: "credit_issued",
        recordedBy: "Ada",
        recordedBySub: "sub-ada",
        proofRef: "credit-extra",
      }),
    ).rejects.toThrow("Recorded entries would pass the agreed amount.");
    const filled = await ledgerOf(split);
    expect(filled.status).toBe("realized");
    expect(realizedNet(filled.entries)).toBe("500.00");
    expect(filled.entries).toHaveLength(2);

    const reversed = await seedStatusFinding("500.00", "500.00");
    await reachAccepted(reversed, "500.00");
    const creditId = await recordLedgerEntry(sql, {
      customerId: reversed.customerId,
      findingStatusId: reversed.statusId,
      amount: "500.00",
      currency: "USD",
      kind: "credit_issued",
      recordedBy: "Ada",
      recordedBySub: "sub-ada",
      proofRef: "credit-500",
    });
    await recordLedgerEntry(sql, {
      customerId: reversed.customerId,
      findingStatusId: reversed.statusId,
      amount: "500.00",
      currency: "USD",
      kind: "reversed",
      recordedBy: "Ada",
      recordedBySub: "sub-ada",
      reason: "Carrier took the credit back",
      reversesEntryId: creditId,
    });
    const net = await ledgerOf(reversed);
    expect(net.status).toBe("realized");
    expect(realizedNet(net.entries)).toBe("0.00");

    const replaced = await seedStatusFinding("500.00", "500.00");
    await reachAccepted(replaced, "500.00");
    const replacedCredit = await recordLedgerEntry(sql, {
      customerId: replaced.customerId,
      findingStatusId: replaced.statusId,
      amount: "500.00",
      currency: "USD",
      kind: "credit_issued",
      recordedBy: "Ada",
      recordedBySub: "sub-ada",
      proofRef: "credit-replaced",
    });
    await recordLedgerEntry(sql, {
      customerId: replaced.customerId,
      findingStatusId: replaced.statusId,
      amount: "500.00",
      currency: "USD",
      kind: "reversed",
      recordedBy: "Ada",
      recordedBySub: "sub-ada",
      reason: "Carrier took the credit back",
      reversesEntryId: replacedCredit,
    });
    await recordLedgerEntry(sql, {
      customerId: replaced.customerId,
      findingStatusId: replaced.statusId,
      amount: "500.00",
      currency: "USD",
      kind: "credit_issued",
      recordedBy: "Ada",
      recordedBySub: "sub-ada",
      proofRef: "credit-replaced-again",
    });
    expect(realizedNet((await ledgerOf(replaced)).entries)).toBe("500.00");

    const topped = await seedStatusFinding("500.00", "500.00");
    await reachAccepted(topped, "500.00");
    const toppedCredit = await recordLedgerEntry(sql, {
      customerId: topped.customerId,
      findingStatusId: topped.statusId,
      amount: "500.00",
      currency: "USD",
      kind: "credit_issued",
      recordedBy: "Ada",
      recordedBySub: "sub-ada",
      proofRef: "credit-topped",
    });
    await recordLedgerEntry(sql, {
      customerId: topped.customerId,
      findingStatusId: topped.statusId,
      amount: "200.00",
      currency: "USD",
      kind: "reversed",
      recordedBy: "Ada",
      recordedBySub: "sub-ada",
      reason: "Carrier took the credit back",
      reversesEntryId: toppedCredit,
    });
    await recordLedgerEntry(sql, {
      customerId: topped.customerId,
      findingStatusId: topped.statusId,
      amount: "200.00",
      currency: "USD",
      kind: "credit_issued",
      recordedBy: "Ada",
      recordedBySub: "sub-ada",
      proofRef: "credit-topped-again",
    });
    expect(realizedNet((await ledgerOf(topped)).entries)).toBe("500.00");

    const over = await seedStatusFinding("500.00", "500.00");
    await reachAccepted(over, "500.00");
    const overCredit = await recordLedgerEntry(sql, {
      customerId: over.customerId,
      findingStatusId: over.statusId,
      amount: "500.00",
      currency: "USD",
      kind: "credit_issued",
      recordedBy: "Ada",
      recordedBySub: "sub-ada",
      proofRef: "credit-over",
    });
    await recordLedgerEntry(sql, {
      customerId: over.customerId,
      findingStatusId: over.statusId,
      amount: "200.00",
      currency: "USD",
      kind: "reversed",
      recordedBy: "Ada",
      recordedBySub: "sub-ada",
      reason: "Carrier took the credit back",
      reversesEntryId: overCredit,
    });
    await expect(
      recordLedgerEntry(sql, {
        customerId: over.customerId,
        findingStatusId: over.statusId,
        amount: "300.00",
        currency: "USD",
        kind: "credit_issued",
        recordedBy: "Ada",
        recordedBySub: "sub-ada",
        proofRef: "credit-over-again",
      }),
    ).rejects.toThrow("Recorded entries would pass the agreed amount.");
    expect(realizedNet((await ledgerOf(over)).entries)).toBe("300.00");
    await expectSqlState(
      appQuery(`UPDATE "LedgerEntry" SET amount = amount WHERE finding_status_id = $1`, [reversed.statusId]),
      "42501",
    );
    await expectSqlState(appQuery(`DELETE FROM "LedgerEntry" WHERE finding_status_id = $1`, [reversed.statusId]), "42501");
  });

  it("flags an invoice when a later run no longer produces a decided finding", async () => {
    const seeded = await seedStatusFinding("300.00", "400.00");
    await transitionFinding(appSql(), {
      customerId: seeded.customerId,
      findingStatusId: seeded.statusId,
      step: { to: "validated", actor: "Ada" },
    });
    await approveStatusInvoice(seeded);
    await appQuery(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
       VALUES ($1, 'rules', clock_timestamp() + interval '1 minute', $2::jsonb)`,
      [seeded.customerId, JSON.stringify(freshRecords([seeded.invoiceId]))],
    );
    const flagged = await readQueue(appSql());
    expect(flagged.mismatches).toEqual([
      { customerId: seeded.customerId, invoiceId: seeded.invoiceId, message: DECIDED_FINDING_MISMATCH },
    ]);

    const quiet = await seedStatusFinding("300.00", "300.00");
    await approveStatusInvoice(quiet);
    await appQuery(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
       VALUES ($1, 'rules', clock_timestamp() + interval '1 minute', $2::jsonb)`,
      [quiet.customerId, JSON.stringify(freshRecords([quiet.invoiceId]))],
    );
    const identified = await readQueue(appSql());
    expect(identified.mismatches.find((row) => row.invoiceId === quiet.invoiceId)).toBeUndefined();

    // A failed latest run never falls back to an older one. The decided finding waits for the checks.
    await appQuery(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
       VALUES ($1, 'rules', clock_timestamp() + interval '2 minutes', '{"failed":true}'::jsonb)`,
      [seeded.customerId],
    );
    const waiting = await readQueue(appSql());
    expect(waiting.mismatches.filter((row) => row.customerId === seeded.customerId)).toEqual([
      { customerId: seeded.customerId, invoiceId: seeded.invoiceId, message: CHECKS_WAITING },
    ]);
  });

  it("refuses a status or a ledger row that points at another customer", async () => {
    const left = await seedStatusFinding("300.00", "300.00");
    const right = await seedStatusFinding("300.00", "300.00");
    await expectSqlState(
      appQuery(
        `INSERT INTO "Finding" (
           customer_id, invoice_id, processing_run_id, rule, rule_version, ground,
           citations, line_ids, expected, actual, disputable_amount, currency, evidence, explain, convention, finding_status_id
         ) VALUES (
           $1, $2, $3, 'R3', 1, 'billing_error',
           '[]'::jsonb, '["ln_9"]'::jsonb, '1', '2', numeric '1.00', 'USD', '[]'::jsonb, 'cross', 'day0', $4
         )`,
        [right.customerId, right.invoiceId, right.runId, left.statusId],
      ),
      "23503",
    );
    const portal = await owner.query<{ allowed: boolean }>(
      `SELECT has_table_privilege('dd_portal', '"FindingStatus"', 'SELECT') AS allowed`,
    );
    expect(portal.rows[0]?.allowed).toBe(false);
  });

  it("refuses a fabricated review-v1 approval and an incomplete extraction record", async () => {
    const customerId = await insertHarbor();
    await expectSqlState(
      appQuery(
        `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
         VALUES ($1, 'Ada', 'review_decision', '{"outcome":"approved","review_policy":"review-v1"}'::jsonb)`,
        [customerId],
      ),
      "P0001",
    );
    const document = await appQuery<{ id: string }>(
      `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 8) RETURNING id`,
      [customerId, "b".repeat(64)],
    );
    const invoice = await ownerQuery<{ id: string }>(
      `INSERT INTO "Invoice" (
         customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count
       ) VALUES ($1, $2, 'SYN-CHECK', 'A', 'B', 'USD', 1) RETURNING id`,
      [customerId, requiredId(document.rows[0]?.id, "document")],
    );
    const invoiceId = requiredId(invoice.rows[0]?.id, "invoice");
    const valid = {
      extraction_policy: "extract-v1",
      extraction_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      page_set: { complete: true },
    };
    const malformed = [
      {},
      { extraction_id: valid.extraction_id, page_set: { complete: true } },
      { extraction_policy: "extract-v1", page_set: { complete: true } },
      { extraction_policy: "extract-v1", extraction_id: valid.extraction_id },
      { extraction_policy: "extract-v1", extraction_id: valid.extraction_id, page_set: {} },
      { extraction_policy: "extract-v0", extraction_id: valid.extraction_id, page_set: { complete: true } },
      { extraction_policy: "extract-v1", extraction_id: "not-a-uuid", page_set: { complete: true } },
      { extraction_policy: "extract-v1", extraction_id: valid.extraction_id, page_set: { complete: false } },
    ];
    for (const record of malformed) {
      await expectSqlState(
        ownerQuery(`UPDATE "Invoice" SET extraction_record = $2::jsonb WHERE id = $1`, [invoiceId, JSON.stringify(record)]),
        "23514",
      );
    }
    await ownerQuery(`UPDATE "Invoice" SET extraction_record = $2::jsonb WHERE id = $1`, [invoiceId, JSON.stringify(valid)]);
    const stored = await appQuery<{ extraction_record: { extraction_policy?: string } }>(
      `SELECT extraction_record FROM "Invoice" WHERE id = $1`,
      [invoiceId],
    );
    expect(stored.rows[0]?.extraction_record.extraction_policy).toBe("extract-v1");
  });

  it("refuses a send unless the latest checks still leave the finding open", async () => {
    // D3a-3: the app's early send checks are gone with "Mark sent", so each rule is checked by the database. The
    // time limit is part of the authorized claim, so each case is set before approval, as the on-time case below.
    const cases: [string | null, boolean, string | null, string | null, string][] = [
      ["expired", false, null, null, "outside the time limit"],
      ["straddles", false, null, null, "both sides of a boundary"],
      ["unknown", false, null, null, "could not be checked"],
      ["contract", false, null, null, "FMC eligibility not assessed"],
      ["expired", true, null, null, "Defense only — for review."],
      [null, false, null, null, "Not checked."],
      ["open", false, "terminal", null, "Estimated file-by is missing."],
      ["open", false, "terminal", "2026-11-29", "Estimated deadline passed."],
    ];
    for (const [limit, defense, kind, fileBy, message] of cases) {
      const seeded = await seedStatusFinding("300.00", "300.00");
      await setLimit(seeded, limit, defense, kind, fileBy);
      await reachApproved(seeded);
      await expect(send(seeded), message).rejects.toThrow(message);
    }
    // Changed after approval, the claim no longer matches whatever the change was.
    const changed = await seedStatusFinding("300.00", "300.00");
    await reachApproved(changed);
    await setLimit(changed, "expired", false, null, null);
    await expect(send(changed)).rejects.toThrow("This finding no longer matches the authorized claim.");

    const failed = await seedStatusFinding("300.00", "300.00");
    await reachApproved(failed);
    await appQuery(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
       VALUES ($1, 'rules', clock_timestamp(), '{"failed":true}'::jsonb)`,
      [failed.customerId],
    );
    // D3a-3: "Run the checks again first" was the removed app gate's message. The database refuses on the claim.
    await expect(send(failed)).rejects.toThrow("This finding no longer matches the authorized claim.");

    const approvedLater = await seedStatusFinding("300.00", "300.00");
    await reachApproved(approvedLater);
    await appQuery(
      `UPDATE "ProcessingRun" SET page_records = jsonb_set(page_records, '{inputs_loaded_at}', '"2000-01-01T00:00:00.000Z"')
       WHERE id = $1`,
      [approvedLater.runId],
    );
    await appQuery(
      `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
       VALUES ($1, 'Ada', 'review_decision', '{"outcome":"approved","document_hash":"abc"}'::jsonb)`,
      [approvedLater.customerId],
    );
    await expect(send(approvedLater)).rejects.toThrow("This finding no longer matches the authorized claim.");

    const missing = await seedStatusFinding("300.00", "300.00");
    await reachApproved(missing);
    await appQuery(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
       VALUES ($1, 'rules', clock_timestamp(), $2::jsonb)`,
      // A fresh run over the approved invoice that no longer produces this finding.
      [missing.customerId, JSON.stringify(freshRecords([missing.invoiceId]))],
    );
    // D3a-3: the removed app gate said "not in the latest checks"; the database refuses on the claim first.
    await expect(send(missing)).rejects.toThrow("This finding no longer matches the authorized claim.");

    const replaced = await seedStatusFinding("300.00", "300.00");
    await reachApproved(replaced);
    await setInvoiceAmounts(replaced, { superseded_by: "SYN-9", do_not_pursue: false });
    await expect(send(replaced)).rejects.toThrow("That invoice was replaced.");

    const refusedParty = await seedStatusFinding("300.00", "300.00");
    await reachApproved(refusedParty);
    await setInvoiceAmounts(refusedParty, { superseded_by: "", do_not_pursue: true });
    await expect(send(refusedParty)).rejects.toThrow("That invoice is do not pursue.");

    const onTime = await seedStatusFinding("300.00", "300.00");
    // The time limit is part of the authorized claim, so it is set before approval.
    // The deadline day is still allowed. record_finding_send reads the date from the database, in New York.
    const today = await appQuery<{ day: string }>(`SELECT ((now() AT TIME ZONE 'America/New_York')::date)::text AS day`);
    const day = requiredId(today.rows[0]?.day, "today");
    await setLimit(onTime, "open", false, "terminal", day);
    await reachApproved(onTime);
    await send(onTime);
    const status = await appQuery<{ status: string }>(`SELECT status FROM "FindingStatus" WHERE id = $1`, [onTime.statusId]);
    expect(status.rows[0]?.status).toBe("disputed");
  });

  it("refuses send outside the time limit or on a changed claim, refuses acceptance before a send, and leaves the finding approved", async () => {
    // D3a-3: the time limit is part of the authorized claim, so an expired one is set before approval (the app's
    // early check that read it after approval is gone with "Mark sent").
    const expired = await seedStatusFinding("300.00", "300.00");
    await setLimit(expired, "expired", false, null, null);
    await reachApproved(expired);
    await expect(send(expired)).rejects.toThrow("That finding is outside the time limit.");
    const seeded = await seedStatusFinding("300.00", "300.00");
    await reachApproved(seeded);
    // The database finds the time limit differs from the authorized claim.
    await setLimit(seeded, "open", false, "terminal", "2026-11-30");
    await expect(send(seeded)).rejects.toThrow("This finding no longer matches the authorized claim.");
    await setLimit(seeded, "open", false, "ocean_carrier", null);
    const status = await appQuery<{ status: string }>(`SELECT status FROM "FindingStatus" WHERE id = $1`, [seeded.statusId]);
    expect(status.rows[0]?.status).toBe("approved");
    await expect(
      transitionFinding(appSql(), {
        customerId: seeded.customerId,
        findingStatusId: seeded.statusId,
        step: { to: "accepted", actor: "Ada", sub: "sub-ada", findingSubmissionId: await latestSend(seeded.statusId), replyRef: "reply-unsent", agreedAmount: "100.00" },
      }),
    ).rejects.toThrow("That reply does not answer a send of this finding.");
  });

  it("refuses a pre-H1 run for send and acceptance, and still records a payment", async () => {
    const seeded = await seedStatusFinding("300.00", "300.00");
    // Approval authorizes from a money-v1 run. The run loses its money policy after that.
    await reachApproved(seeded);
    await appQuery(`UPDATE "ProcessingRun" SET page_records = page_records - 'money_policy' WHERE id = $1`, [seeded.runId]);
    const before = await appQuery<{ page_records: unknown }>(`SELECT page_records FROM "ProcessingRun" WHERE id = $1`, [seeded.runId]);
    // D3a-3: the run's money policy is part of the authorized claim; the database refuses the send on the claim
    // (the app gate that said "Run the checks again before authorizing an amount." is gone).
    await expect(send(seeded)).rejects.toThrow("This finding no longer matches the authorized claim.");
    await expect(
    transitionFinding(appSql(), {
      customerId: seeded.customerId,
      findingStatusId: seeded.statusId,
      step: { to: "accepted", actor: "Ada", sub: "sub-ada", findingSubmissionId: await latestSend(seeded.statusId), replyRef: "reply-old", agreedAmount: "100.00" },
    }),
    ).rejects.toThrow("Run the checks again before authorizing an amount.");

    // An acceptance recorded before H1, written as the owner: dd_app cannot set a money status directly.
    await ownerQuery(
    `UPDATE "FindingStatus" SET status = 'accepted', reply_ref = 'already', agreed_amount = 100, agreed_currency = 'USD' WHERE id = $1`,
    [seeded.statusId],
    );
    const entryId = await recordLedgerEntry(appSql(), {
    customerId: seeded.customerId,
    findingStatusId: seeded.statusId,
    amount: "40.00",
    currency: "USD",
    kind: "credit_issued",
    recordedBy: "Ada",
    recordedBySub: "sub-ada",
    proofRef: "old-credit",
    });
    const after = await appQuery<{ page_records: unknown }>(`SELECT page_records FROM "ProcessingRun" WHERE id = $1`, [seeded.runId]);
    expect(after.rows[0]?.page_records).toEqual(before.rows[0]?.page_records);
    expect(JSON.stringify(after.rows[0]?.page_records)).not.toContain("money-v1");
    const ledger = await appQuery<{ id: string; amount: string }>(
    `SELECT id, amount::text AS amount FROM "LedgerEntry" WHERE id = $1`,
    [entryId],
    );
    expect(ledger.rows[0]).toEqual({ id: entryId, amount: "40.00" });

    await appQuery(
    `UPDATE "ProcessingRun" SET page_records = jsonb_set(page_records, '{money_policy}', '"money-v0"') WHERE id = $1`,
    [seeded.runId],
    );
    await ownerQuery(`UPDATE "FindingStatus" SET status = 'approved' WHERE id = $1`, [seeded.statusId]);
    await expect(send(seeded)).rejects.toThrow("This finding no longer matches the authorized claim.");

    await appQuery(
    `UPDATE "ProcessingRun" SET page_records = jsonb_set(page_records, '{money_policy}', '"money-v1"') WHERE id = $1`,
    [seeded.runId],
    );
    await send(seeded);
    const restored = await appQuery<{ status: string }>(`SELECT status FROM "FindingStatus" WHERE id = $1`, [seeded.statusId]);
    expect(restored.rows[0]?.status).toBe("disputed");
  });

  it("refuses a pre-H1 send and still records a payment", async () => {
    const seeded = await seedStatusFinding("300.00", "300.00");
    await reachApproved(seeded);
    await appQuery(`UPDATE "ProcessingRun" SET page_records = page_records - 'money_policy' WHERE id = $1`, [seeded.runId]);
    // D3a-3: refused by the database on the claim (the removed app gate said "Run the checks again ...").
    await expect(send(seeded)).rejects.toThrow("This finding no longer matches the authorized claim.");
    // An acceptance recorded before H1, written as the owner: dd_app cannot set a money status directly.
    await ownerQuery(
      `UPDATE "FindingStatus" SET status = 'accepted', reply_ref = 'already', agreed_amount = 100, agreed_currency = 'USD' WHERE id = $1`,
      [seeded.statusId],
    );
    const entryId = await recordLedgerEntry(appSql(), {
      customerId: seeded.customerId,
      findingStatusId: seeded.statusId,
      amount: "40.00",
      currency: "USD",
      kind: "credit_issued",
      recordedBy: "Ada",
      recordedBySub: "sub-ada",
      proofRef: "pre-h1-credit",
    });
    const ledger = await appQuery<{ amount: string }>(`SELECT amount::text AS amount FROM "LedgerEntry" WHERE id = $1`, [entryId]);
    expect(ledger.rows[0]?.amount).toBe("40.00");
  });

  it("sends and accepts a new rules run and leaves the stored pre-H1 run unchanged", async () => {
    const customerId = await insertHarbor();
    const yaml = withRecordedKinds(fs.readFileSync(path.resolve(webRoot, "../../fixtures/config/harbor_home.yaml"), "utf8"));
    const saved = await insertSettingsVersion(settingsSql(), { customerId, yaml, actor: "Ada" });
    expect(saved.ok).toBe(true);
    await seedSendableInvoice(customerId);
    const old = await appQuery<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, kind, started_at, finished_at, page_records)
       VALUES ($1, 'rules', clock_timestamp() - interval '2 hours', clock_timestamp() - interval '1 hour', '{"failed":false,"eligibility_revision":"0"}'::jsonb)
       RETURNING id`,
      [customerId],
    );
    const oldId = requiredId(old.rows[0]?.id, "old run");
    const before = await appQuery(`SELECT id, kind, page_records, finished_at FROM "ProcessingRun" WHERE id = $1`, [oldId]);
    await runCustomerChecks(appSql(), customerId);
    const afterChecks = await appQuery(`SELECT id, kind, page_records, finished_at FROM "ProcessingRun" WHERE id = $1`, [oldId]);
    expect(afterChecks.rows).toEqual(before.rows);

    const runs = await appQuery<{ id: string; money_policy: string | null; failed: string | null; message: string | null }>(
      `SELECT id, page_records->>'money_policy' AS money_policy, page_records->>'failed' AS failed, page_records->>'message' AS message
       FROM "ProcessingRun" WHERE customer_id = $1 AND kind = 'rules' ORDER BY finished_at, id`,
      [customerId],
    );
    const created = runs.rows.find((row) => row.id !== oldId);
    expect(created?.failed, created?.message ?? "").toBe("false");
    expect(created?.money_policy).toBe("money-v1");
    const status = await appQuery<{ id: string; amount: string }>(
      `SELECT s.id, min(f.disputable_amount)::text AS amount
       FROM "FindingStatus" s
       JOIN "Finding" f ON f.finding_status_id = s.id AND f.processing_run_id = $2
       WHERE s.customer_id = $1
       GROUP BY s.id
       ORDER BY min(f.disputable_amount)
       LIMIT 1`,
      [customerId, created?.id],
    );
    const statusId = requiredId(status.rows[0]?.id, "status");
    expect(Number(status.rows[0]?.amount)).toBeGreaterThan(0);
    const seeded = { customerId, statusId };
    await reachApproved(seeded);
    await send(seeded);
    await transitionFinding(appSql(), {
      customerId,
      findingStatusId: statusId,
      step: { to: "accepted", actor: "Ada", sub: "sub-ada", findingSubmissionId: await latestSend(statusId), replyRef: "reply-new", agreedAmount: "1.00" },
    });
    const accepted = await appQuery<{ status: string }>(`SELECT status FROM "FindingStatus" WHERE id = $1`, [statusId]);
    expect(accepted.rows[0]?.status).toBe("accepted");
    const after = await appQuery(`SELECT id, kind, page_records, finished_at FROM "ProcessingRun" WHERE id = $1`, [oldId]);
    expect(after.rows).toEqual(before.rows);
    expect(JSON.stringify(after.rows[0]?.page_records)).not.toContain("money-v1");
  });

  it("sends a new rules run once its invoice is approved", async () => {
    const customerId = await insertHarbor();
    const yaml = withRecordedKinds(fs.readFileSync(path.resolve(webRoot, "../../fixtures/config/harbor_home.yaml"), "utf8"));
    const saved = await insertSettingsVersion(settingsSql(), { customerId, yaml, actor: "Ada" });
    expect(saved.ok).toBe(true);
    await seedSendableInvoice(customerId);
    await runCustomerChecks(appSql(), customerId);
    const status = await appQuery<{ id: string }>(
      `SELECT id FROM "FindingStatus" WHERE customer_id = $1 ORDER BY id LIMIT 1`,
      [customerId],
    );
    const statusId = requiredId(status.rows[0]?.id, "status");
    await reachApproved({ customerId, statusId });
    await send({ customerId, statusId });
    const row = await appQuery<{ status: string }>(`SELECT status FROM "FindingStatus" WHERE id = $1`, [statusId]);
    expect(row.rows[0]?.status).toBe("disputed");
  });

  it("keeps an unpaid mark append-only, id-only in the audit, and one withdrawal", async () => {
    const seeded = await seedStatusFinding("300.00", "300.00");
    const hash = await appQuery<{ sha256: string }>(
      `SELECT d.sha256 FROM "Invoice" i JOIN "Document" d ON d.id = i.document_id WHERE i.id = $1`,
      [seeded.invoiceId],
    );
    await insertCountingApproval(seeded.customerId, {
      document_hash: hash.rows[0]?.sha256,
      outcome: "approved",
      review_policy: "review-v1",
    });
    const other = await seedStatusFinding("300.00", "300.00");
    await expect(
      appQuery(
        `INSERT INTO "InvoiceUnpaid" (customer_id, invoice_id, note, created_by) VALUES ($1, $2, 'Ada said the portal still shows it open', 'Ada')`,
        [other.customerId, seeded.invoiceId],
      ),
    ).rejects.toThrow(/must be approved|foreign key|InvoiceUnpaid_invoice_id/i);
    const crossed = await owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "InvoiceUnpaid" WHERE customer_id = $1`,
      [other.customerId],
    );
    expect(crossed.rows[0]?.n).toBe(0);

    const marked = await appQuery<{ id: string }>(
      `INSERT INTO "InvoiceUnpaid" (customer_id, invoice_id, note, created_by)
       VALUES ($1, $2, 'Ada said the portal still shows it open', 'Ada') RETURNING id`,
      [seeded.customerId, seeded.invoiceId],
    );
    const markId = requiredId(marked.rows[0]?.id, "mark");
    const otherHash = await appQuery<{ sha256: string }>(
      `SELECT d.sha256 FROM "Invoice" i JOIN "Document" d ON d.id = i.document_id WHERE i.id = $1`,
      [other.invoiceId],
    );
    await insertCountingApproval(other.customerId, {
      document_hash: otherHash.rows[0]?.sha256,
      outcome: "approved",
      review_policy: "review-v1",
    });
    await expect(
      appQuery(
        `INSERT INTO "InvoiceUnpaid" (customer_id, invoice_id, note, created_by, supersedes_id)
         VALUES ($1, $2, 'Bea said it was paid', 'Bea', $3)`,
        [other.customerId, other.invoiceId, markId],
      ),
    ).rejects.toThrow(/not for this customer|foreign key|InvoiceUnpaid_supersedes/i);
    const audit = await appQuery<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM "AuditEvent" WHERE customer_id = $1 AND action = 'invoice_unpaid'`,
      [seeded.customerId],
    );
    expect(Object.keys(audit.rows[0]?.payload ?? {}).sort()).toEqual(["id", "invoice_id", "supersedes_id"]);
    expect(JSON.stringify(audit.rows)).not.toContain("portal");

    await owner.query(`
      CREATE OR REPLACE FUNCTION fail_unpaid_audit() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'invoice_unpaid' THEN
          RAISE EXCEPTION 'audit failed';
        END IF;
        RETURN NEW;
      END;
      $$`);
    await owner.query(`CREATE TRIGGER fail_unpaid_audit BEFORE INSERT ON "AuditEvent" FOR EACH ROW EXECUTE FUNCTION fail_unpaid_audit()`);
    try {
      await expect(
        appQuery(
          `INSERT INTO "InvoiceUnpaid" (customer_id, invoice_id, note, created_by, supersedes_id)
           VALUES ($1, $2, 'Ada withdrew it after checking the portal', 'Ada', $3)`,
          [seeded.customerId, seeded.invoiceId, markId],
        ),
      ).rejects.toThrow(/audit failed/);
      const left = await owner.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM "InvoiceUnpaid" WHERE supersedes_id = $1`,
        [markId],
      );
      expect(left.rows[0]?.n).toBe(0);
    } finally {
      await owner.query(`DROP TRIGGER IF EXISTS fail_unpaid_audit ON "AuditEvent"`);
      await owner.query(`DROP FUNCTION IF EXISTS fail_unpaid_audit()`);
    }

    const right = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    await right.connect();
    try {
      await app.query("BEGIN");
      await right.query("BEGIN");
      await app.query(
        `INSERT INTO "InvoiceUnpaid" (customer_id, invoice_id, note, created_by, supersedes_id)
         VALUES ($1, $2, 'Ada withdrew it after checking the portal', 'Ada', $3)`,
        [seeded.customerId, seeded.invoiceId, markId],
      );
      const pending = right.query(
        `INSERT INTO "InvoiceUnpaid" (customer_id, invoice_id, note, created_by, supersedes_id)
         VALUES ($1, $2, 'Bea withdrew it after checking the portal', 'Bea', $3)`,
        [seeded.customerId, seeded.invoiceId, markId],
      ).then(
        () => ({ failed: false as const }),
        (error: unknown) => ({ failed: true as const, error }),
      );
      await app.query("COMMIT");
      const result = await pending;
      await right.query("ROLLBACK").catch(() => undefined);
      expect(result.failed).toBe(true);
    } finally {
      await right.end();
    }
    const winners = await owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "InvoiceUnpaid" WHERE supersedes_id = $1`,
      [markId],
    );
    expect(winners.rows[0]?.n).toBe(1);
  }, 20_000);

  it("keeps a FindingStatus identity on the customer, invoice, rule, ground, part, and line", async () => {
    const index = await owner.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE tablename = 'FindingStatus' AND indexdef ILIKE '%UNIQUE%'`,
    );
    const identity = index.rows.map((row) => row.indexdef).find((text) => text.includes("line_key"));
    expect(identity).toContain("customer_id");
    expect(identity).toContain("invoice_id");
    expect(identity).toContain("rule");
    expect(identity).toContain("ground");
    expect(identity).toContain("part");
    expect(identity).toContain("line_key");
  });
});

function settingsSql(): SettingsSql {
  return {
    async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      const result = await appQuery<T>(text, values === undefined ? undefined : [...values]);
      return { rows: result.rows };
    },
  };
}

function problemsOf(yaml: string): { path: string; message: string }[] {
  try {
    parseCustomerConfig(yaml, "settings");
  } catch (error) {
    expect(error).toBeInstanceOf(CustomerConfigError);
    if (error instanceof CustomerConfigError) return [...error.problems];
  }
  throw new Error("expected the YAML to fail");
}

async function expectNothingSaved(customerId: string): Promise<void> {
  const versions = await appQuery<{ n: number }>(
    `SELECT count(*)::int AS n FROM "CustomerConfigVersion" WHERE customer_id = $1`,
    [customerId],
  );
  const audits = await appQuery<{ n: number }>(
    `SELECT count(*)::int AS n FROM "AuditEvent" WHERE customer_id = $1 AND action = 'settings_saved'`,
    [customerId],
  );
  expect(versions.rows[0]?.n).toBe(0);
  expect(audits.rows[0]?.n).toBe(0);
}

async function insertHarbor(): Promise<string> {
  const inserted = await appQuery<{ id: string }>(
    `INSERT INTO "Customer" (config_id, display_name)
     VALUES ('harbor_home', 'Harbor Home Goods')
     RETURNING id`,
  );
  const id = inserted.rows[0]?.id;
  if (id === undefined) throw new Error("missing customer id");
  return id;
}

let findingSeq = 0;

async function seedStatusFinding(day0Amount: string, day1Amount: string): Promise<{
  customerId: string;
  invoiceId: string;
  statusId: string;
  runId: string;
}> {
  findingSeq += 1;
  const customer = await appQuery<{ id: string }>(
    `INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`,
    [`status_${findingSeq}`, `Status ${findingSeq}`],
  );
  const customerId = requiredId(customer.rows[0]?.id, "customer");
  const document = await appQuery<{ id: string }>(
    `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 64) RETURNING id`,
    [customerId, createHash("sha256").update(`status-${findingSeq}`).digest("hex")],
  );
  const documentId = requiredId(document.rows[0]?.id, "document");
  const invoice = await ownerQuery<{ id: string }>(
    `INSERT INTO "Invoice" (
       customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count
     ) VALUES ($1, $2, $3, 'Sample', 'Buyer', 'USD', 1) RETURNING id`,
    [customerId, documentId, `SYN-${findingSeq}`],
  );
  const invoiceId = requiredId(invoice.rows[0]?.id, "invoice");
  // record_finding_send needs a currently approved invoice whose carrier the current settings pursue.
  // The settings row and the approval are seeded as the owner, so the eligibility revision stays 0.
  await ownerQuery(
    `INSERT INTO "CustomerConfigVersion" (customer_id, version, config, created_by)
     VALUES ($1, 1, '{"billing_parties":{"pursue":["sample_line"],"do_not_pursue":[]}}'::jsonb, 'seed')`,
    [customerId],
  );
  await approveStatusInvoice({ customerId, invoiceId });
  const run = await appQuery<{ id: string }>(
    `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
     VALUES ($1, 'rules', clock_timestamp(), $2::jsonb) RETURNING id`,
    [customerId, JSON.stringify(freshRecords([invoiceId]))],
  );
  const runId = requiredId(run.rows[0]?.id, "run");
  const seeded = { customerId, invoiceId, statusId: "", runId };
  seeded.statusId = await linkFinding(appSql(), {
    customerId,
    invoiceId,
    rule: "R3",
    ground: "billing_error",
    lineIds: ["ln_1"],
    evidence: [],
  });
  await insertLinkedFinding(seeded, runId, "day0", day0Amount);
  await insertLinkedFinding(seeded, runId, "day1", day1Amount);
  return seeded;
}

/** A fresh run's records for approved invoices that were never corrected. */
/** The latest finished rules run, the one a finding page shows. */
async function latestRulesRun(customerId: string): Promise<string> {
  const run = await appQuery<{ id: string }>(
    `SELECT id FROM "ProcessingRun" WHERE customer_id = $1 AND kind = 'rules' AND finished_at IS NOT NULL
     ORDER BY finished_at DESC, id DESC LIMIT 1`,
    [customerId],
  );
  return requiredId(run.rows[0]?.id, "rules run");
}

function freshRecords(invoiceIds: string[]): Record<string, unknown> {
  return {
    failed: false,
    invoice_ids: invoiceIds,
    invoice_revisions: Object.fromEntries(invoiceIds.map((id) => [id, "0"])),
    review_policy: "review-v1",
    inputs_loaded_at: new Date().toISOString(),
    eligibility_revision: "0",
    money_policy: "money-v1",
  };
}

async function approveStatusInvoice(seeded: { customerId: string; invoiceId: string }): Promise<void> {
  const hash = await appQuery<{ sha256: string }>(
    `SELECT d.sha256 FROM "Invoice" i JOIN "Document" d ON d.id = i.document_id WHERE i.id = $1`,
    [seeded.invoiceId],
  );
  await insertCountingApproval(seeded.customerId, {
    document_hash: hash.rows[0]?.sha256,
    element_key: "charge_lines",
    extracted_text: null,
    outcome: "approved",
    review_policy: "review-v1",
    page: null,
    decided_by: "Ada",
    decided_at: "2026-11-29T12:00:00.000Z",
    invoice_id: seeded.invoiceId,
    party_id: "sample_line",
  });
}

async function insertLinkedFinding(
  seeded: { customerId: string; invoiceId: string; statusId: string },
  runId: string,
  convention: "day0" | "day1",
  amount: string,
): Promise<void> {
  await appQuery(
    `INSERT INTO "Finding" (
       customer_id, invoice_id, processing_run_id, rule, rule_version, ground,
       citations, line_ids, expected, actual, disputable_amount, currency, evidence, explain, convention, finding_status_id,
       time_limit, defense_only, party_kind
     ) VALUES (
       $1, $2, $3, 'R3', 1, 'billing_error',
       '["46 CFR 541.7"]'::jsonb, '["ln_1"]'::jsonb, 'free', 'billed', $4::numeric, 'USD', '[]'::jsonb, $5, $6, $7,
       'open', false, 'ocean_carrier'
     )`,
    [seeded.customerId, seeded.invoiceId, runId, amount, convention, convention, seeded.statusId],
  );
}

async function reachApproved(seeded: { customerId: string; statusId: string }): Promise<void> {
  const sql = appSql();
  await transitionFinding(sql, {
    customerId: seeded.customerId,
    findingStatusId: seeded.statusId,
    step: { to: "validated", actor: "Ada" },
  });
  await transitionFinding(sql, {
    customerId: seeded.customerId,
    findingStatusId: seeded.statusId,
    step: {
      to: "approved",
      actor: "Ada",
      sub: "sub-ada",
      runId: await latestRulesRun(seeded.customerId),
      source: "customer",
      convention: "day0",
      instructionNote: "Email from Harbor",
    },
  });
}

async function send(seeded: { customerId: string; statusId: string }): Promise<void> {
  const submission = await appQuery<{ id: string }>(
    `INSERT INTO "Submission" (customer_id) VALUES ($1) RETURNING id`,
    [seeded.customerId],
  );
  await sendByHandForTest(ownerSql(), {
    delivery: TEST_DELIVERY,
    customerId: seeded.customerId,
    findingStatusId: seeded.statusId,
    actor: "Send gate",
    sub: "sub-send-gate",
    submissionId: requiredId(submission.rows[0]?.id, "submission"),
  });
}

async function setLimit(
  seeded: { customerId: string; statusId: string },
  timeLimit: string | null,
  defenseOnly: boolean,
  partyKind: string | null,
  fileBy: string | null,
): Promise<void> {
  await appQuery(
    `UPDATE "Finding" SET time_limit = $2, defense_only = $3, party_kind = $4, file_by = $5::date
     WHERE customer_id = $1 AND finding_status_id = $6`,
    [seeded.customerId, timeLimit, defenseOnly, partyKind, fileBy, seeded.statusId],
  );
}

async function setInvoiceAmounts(
  seeded: { runId: string; invoiceId: string },
  amount: { superseded_by: string; do_not_pursue: boolean },
): Promise<void> {
  const row = { invoice_id: seeded.invoiceId, disputable: "300.00", ...amount };
  await appQuery(
    `UPDATE "ProcessingRun" SET page_records = page_records || $2::jsonb WHERE id = $1`,
    [seeded.runId, JSON.stringify({ invoices: { day0: [row], day1: [row] } })],
  );
}

async function reachAccepted(
  seeded: { customerId: string; statusId: string },
  agreed: string,
): Promise<void> {
  const sql = appSql();
  await transitionFinding(sql, {
    customerId: seeded.customerId,
    findingStatusId: seeded.statusId,
    step: { to: "validated", actor: "Ada" },
  });
  await transitionFinding(sql, {
    customerId: seeded.customerId,
    findingStatusId: seeded.statusId,
    step: {
    to: "approved",
    actor: "Ada",
    sub: "sub-ada",
    runId: await latestRulesRun(seeded.customerId),
    source: "customer",
    convention: "day0",
    instructionNote: "Email from Harbor",
  },
  });
  const submission = await appQuery<{ id: string }>(
    `INSERT INTO "Submission" (customer_id) VALUES ($1) RETURNING id`,
    [seeded.customerId],
  );
  await sendByHandForTest(ownerSql(), {
    delivery: TEST_DELIVERY,
    customerId: seeded.customerId,
    findingStatusId: seeded.statusId,
    actor: "Send gate",
    sub: "sub-send-gate",
    submissionId: requiredId(submission.rows[0]?.id, "submission"),
  });
  await transitionFinding(sql, {
    customerId: seeded.customerId,
    findingStatusId: seeded.statusId,
    step: { to: "accepted", actor: "Ada", sub: "sub-ada", findingSubmissionId: await latestSend(seeded.statusId), replyRef: "reply", agreedAmount: agreed },
  });
}

async function insertCountingApproval(customerId: string, payload: unknown): Promise<void> {
  if (sharedOwner === undefined) throw new Error("owner client is not connected");
  await seedApproval(sharedOwner, customerId, payload);
}

async function ledgerOf(seeded: { customerId: string; statusId: string }): Promise<{
  status: string;
  agreed: string;
  entries: { id: string; kind: string; amount: string; reversesId: string | null }[];
}> {
  const status = await appQuery<{ status: string; agreed_amount: string }>(
    `SELECT status, agreed_amount::text AS agreed_amount FROM "FindingStatus" WHERE id = $1`,
    [seeded.statusId],
  );
  const entries = await appQuery<{ id: string; kind: string; amount: string; reverses_entry_id: string | null }>(
    `SELECT id, kind, amount::text AS amount, reverses_entry_id
     FROM "LedgerEntry" WHERE finding_status_id = $1 ORDER BY created_at, id`,
    [seeded.statusId],
  );
  return {
    status: status.rows[0]?.status ?? "",
    agreed: status.rows[0]?.agreed_amount ?? "",
    entries: entries.rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      amount: row.amount,
      reversesId: row.reverses_entry_id,
    })),
  };
}

/** The owner's connection: dd_app can no longer send by hand (D3a-3). */
function ownerSql() {
  return {
    async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      const result = await ownerQuery<T>(text, values === undefined ? undefined : [...values]);
      return { rows: result.rows };
    },
  };
}

function appSql() {
  return {
    async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      const result = await appQuery<T>(text, values === undefined ? undefined : [...values]);
      return { rows: result.rows };
    },
  };
}

async function insertPlainChargeLine(customerId: string): Promise<string> {
  const document = await appQuery<{ id: string }>(
    `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 64) RETURNING id`,
    [customerId, "b".repeat(64)],
  );
  const documentId = requiredId(document.rows[0]?.id, "document");
  const invoice = await ownerQuery<{ id: string }>(
    `INSERT INTO "Invoice" (
       customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count
     ) VALUES ($1, $2, 'SYN-LEDGER', 'Sample', 'Buyer', 'USD', 1) RETURNING id`,
    [customerId, documentId],
  );
  const invoiceId = requiredId(invoice.rows[0]?.id, "invoice");
  const charge = await ownerQuery<{ id: string }>(
    `INSERT INTO "ChargeLine" (
       customer_id, invoice_id, line_id, container, charge, charged_from, charged_to, days, rate, amount, currency
     ) VALUES (
       $1, $2, 'ln', 'SLLU0000027', 'demurrage', DATE '2026-01-01', DATE '2026-01-02', 2, 10, 20, 'USD'
     ) RETURNING id`,
    [customerId, invoiceId],
  );
  return requiredId(charge.rows[0]?.id, "charge line");
}

async function insertCustomer(): Promise<string> {
  const inserted = await appQuery<{ id: string }>(
    `INSERT INTO "Customer" (config_id, display_name)
     VALUES ('sample_line', 'Sample Line Logistics')
     RETURNING id`,
  );
  const id = inserted.rows[0]?.id;
  if (id === undefined) throw new Error("missing customer id");
  return id;
}

async function insertInvoice(): Promise<string> {
  const customerId = await insertCustomer();
  const document = await appQuery<{ id: string }>(
    `INSERT INTO "Document" (customer_id, sha256, byte_size)
     VALUES ($1, $2, 128)
     RETURNING id`,
    [customerId, documentHash],
  );
  const documentId = document.rows[0]?.id;
  if (documentId === undefined) throw new Error("missing document id");
  const invoice = await ownerQuery<{ id: string }>(
    `INSERT INTO "Invoice" (
       customer_id, document_id, invoice_number, billing_party, billed_party,
       currency, invoice_date, due_date, page_count
     ) VALUES (
       $1, $2, 'SYN-1002', 'Sample Line Logistics', 'Harbor Home Goods',
       'USD', DATE '2026-02-25', DATE '2026-03-27', 1
     )
     RETURNING id`,
    [customerId, documentId],
  );
  const invoiceId = invoice.rows[0]?.id;
  if (invoiceId === undefined) throw new Error("missing invoice id");
  return invoiceId;
}

function appQuery<T extends Record<string, unknown>>(text: string, values?: unknown[]) {
  if (sharedApp === undefined) throw new Error("app client is not connected");
  return sharedApp.query<T>(text, values);
}

function ownerQuery<T extends Record<string, unknown>>(text: string, values?: unknown[]) {
  if (sharedOwner === undefined) throw new Error("owner client is not connected");
  return sharedOwner.query<T>(text, values);
}

let sharedApp: Client | undefined;
let sharedOwner: Client | undefined;

async function seedLinkedCustomer(configId: string, name: string): Promise<{
  customerId: string;
  invoiceId: string;
  billerId: string;
  chargeLineId: string;
  tripId: string;
}> {
  const customer = await appQuery<{ id: string }>(
    `INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`,
    [configId, name],
  );
  const customerId = requiredId(customer.rows[0]?.id, "customer");
  const biller = await appQuery<{ id: string }>(
    `INSERT INTO "Biller" (customer_id, party_id, kind) VALUES ($1, 'sample_line', 'ocean_carrier') RETURNING id`,
    [customerId],
  );
  const billerId = requiredId(biller.rows[0]?.id, "biller");
  const document = await appQuery<{ id: string }>(
    `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 128) RETURNING id`,
    [customerId, createHash("sha256").update(configId).digest("hex")],
  );
  const documentId = requiredId(document.rows[0]?.id, "document");
  const invoice = await ownerQuery<{ id: string }>(
    `INSERT INTO "Invoice" (
       customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count, biller_id
     ) VALUES ($1, $2, 'INV', 'Sample', 'Buyer', 'USD', 1, $3)
     RETURNING id`,
    [customerId, documentId, billerId],
  );
  const invoiceId = requiredId(invoice.rows[0]?.id, "invoice");
  const charge = await ownerQuery<{ id: string }>(
    `INSERT INTO "ChargeLine" (
       customer_id, invoice_id, line_id, container, charge, charged_from, charged_to, days, rate, amount, currency
     ) VALUES (
       $1, $2, 'ln', 'SLLU0000027', 'demurrage', DATE '2026-01-01', DATE '2026-01-04', 4, 10, 40, 'USD'
     ) RETURNING id`,
    [customerId, invoiceId],
  );
  const chargeLineId = requiredId(charge.rows[0]?.id, "charge line");
  const shipment = await appQuery<{ id: string }>(
    `INSERT INTO "Shipment" (customer_id, source_invoice_id) VALUES ($1, $2) RETURNING id`,
    [customerId, invoiceId],
  );
  const shipmentId = requiredId(shipment.rows[0]?.id, "shipment");
  const trip = await appQuery<{ id: string }>(
    `INSERT INTO "ContainerTrip" (customer_id, shipment_id, container) VALUES ($1, $2, 'SLLU0000027') RETURNING id`,
    [customerId, shipmentId],
  );
  const tripId = requiredId(trip.rows[0]?.id, "trip");
  await appQuery(
    `INSERT INTO "ChargeAllocation" (customer_id, charge_line_id, trip_id, "match") VALUES ($1, $2, $3, 'suggested')`,
    [customerId, chargeLineId, tripId],
  );
  return { customerId, invoiceId, billerId, chargeLineId, tripId };
}

async function seedSendableInvoice(customerId: string): Promise<string> {
  const hash = "9".repeat(64);
  const document = await appQuery<{ id: string }>(
    `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 128) RETURNING id`,
    [customerId, hash],
  );
  const documentId = requiredId(document.rows[0]?.id, "document");
  const invoice = await ownerQuery<{ id: string }>(
    `INSERT INTO "Invoice" (
       customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count, unresolved
     ) VALUES ($1, $2, 'SYN-SEND', 'Sample Line Logistics', 'Harbor Home Goods', 'USD', 1, '[]'::jsonb)
     RETURNING id`,
    [customerId, documentId],
  );
  const invoiceId = requiredId(invoice.rows[0]?.id, "invoice");
  const values: Record<string, string> = {
    invoice_date: "2026-02-25",
    total_due: "500.00",
    container_availability_date: "2026-02-10",
    applicable_rule: "Sample schedule",
  };
  for (const key of ELEMENT_KEYS) {
    const value = values[key] ?? "shown";
    await ownerQuery(
      `INSERT INTO "ElementValue" (customer_id, invoice_id, element_key, state, text, value, page, grounded)
       VALUES ($1, $2, $3, 'present', $4, $4, 1, true)`,
      [customerId, invoiceId, key, value],
    );
  }
  await ownerQuery(
    `INSERT INTO "ChargeLine" (
       customer_id, invoice_id, line_id, container, charge, charged_from, charged_to, days, rate, amount, currency,
       container_page, from_page, to_page, days_page, rate_page, amount_page
     ) VALUES (
       $1, $2, 'ln_1', 'SLLU0000048', 'demurrage', DATE '2026-02-13', DATE '2026-02-17', 5, 10, 80, 'USD',
       1, 1, 1, 1, 1, 1
     )`,
    [customerId, invoiceId],
  );
  await insertCountingApproval(customerId, {
    document_hash: hash,
    element_key: "charge_lines",
    extracted_text: null,
    outcome: "approved",
    review_policy: "review-v1",
    page: null,
    decided_by: "Ada",
    decided_at: "2026-11-29T12:00:00.000Z",
    party_id: "sample_line",
    settings_version: 1,
  });
  return invoiceId;
}

async function seedReviewedInvoice(
  customerId: string,
  input: {
    number: string;
    hash: string;
    bl: string | null;
    approved: boolean;
    lines: { lineId: string; container: string; charge: string; from: string; to: string }[];
  },
): Promise<string> {
  const document = await appQuery<{ id: string }>(
    `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 128) RETURNING id`,
    [customerId, input.hash],
  );
  const documentId = requiredId(document.rows[0]?.id, "document");
  const invoice = await ownerQuery<{ id: string }>(
    `INSERT INTO "Invoice" (
       customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count
     ) VALUES ($1, $2, $3, 'Sample Line Logistics', 'Harbor Home Goods', 'USD', 1)
     RETURNING id`,
    [customerId, documentId, input.number],
  );
  const invoiceId = requiredId(invoice.rows[0]?.id, "invoice");
  for (const key of ELEMENT_KEYS) {
    const present = key === "bl_number" && input.bl !== null;
    await ownerQuery(
      `INSERT INTO "ElementValue" (customer_id, invoice_id, element_key, state, text, page, grounded)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        customerId,
        invoiceId,
        key,
        present ? "present" : "not_applicable",
        present ? input.bl : null,
        present ? 1 : null,
        present ? true : null,
      ],
    );
  }
  for (const line of input.lines) {
    await ownerQuery(
      `INSERT INTO "ChargeLine" (
         customer_id, invoice_id, line_id, container, charge, charged_from, charged_to, days, rate, amount, currency
       ) VALUES ($1, $2, $3, $4, $5, $6::date, $7::date, 1, 10, 10, 'USD')`,
      [customerId, invoiceId, line.lineId, line.container, line.charge, line.from, line.to],
    );
  }
  if (input.approved) {
    await insertCountingApproval(customerId, {
      document_hash: input.hash,
      element_key: "charge_lines",
      extracted_text: null,
      outcome: "approved",
      review_policy: "review-v1",
      page: null,
      decided_by: "Ada",
      decided_at: "2026-11-29T12:00:00.000Z",
      party_id: "sample_line",
      settings_version: 1,
    });
  }
  return invoiceId;
}

function requiredId(id: string | undefined, label: string): string {
  if (id === undefined) throw new Error(`missing ${label}`);
  return id;
}

function quoteTable(table: string): string {
  if (!/^[A-Za-z]+$/.test(table)) throw new Error("unexpected table name");
  return `"${table}"`;
}

async function expectSqlState(run: Promise<unknown>, code: string): Promise<void> {
  try {
    await run;
  } catch (error) {
    expect(error).toMatchObject({ code });
    return;
  }
  throw new Error(`expected SQLSTATE ${code}`);
}

async function ensurePortalRoles(url: string): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const existing = await client.query<{ rolname: string }>(
      `SELECT rolname FROM pg_roles WHERE rolname IN ('dd_portal', 'dd_portal_reader', 'dd_portal_lookup')`,
    );
    const names = new Set(existing.rows.map((row) => row.rolname));
    if (!names.has("dd_portal")) await createRole(client, `CREATE ROLE dd_portal LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    if (!names.has("dd_portal_reader")) {
      await createRole(client, `CREATE ROLE dd_portal_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    }
    if (!names.has("dd_portal_lookup")) {
      await createRole(client, `CREATE ROLE dd_portal_lookup NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    }
    await client.query(`GRANT dd_portal_reader TO CURRENT_USER`);
    await client.query(`GRANT dd_portal_lookup TO CURRENT_USER`);
  } finally {
    await client.end();
  }
}

async function createRole(client: Client, sql: string): Promise<void> {
  try {
    await client.query(sql);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && (error.code === "42710" || error.code === "23505")) {
      return;
    }
    throw error;
  }
}

async function ensureAppRole(url: string): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const existing = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'dd_app'");
    if ((existing.rowCount ?? 0) > 0) return;
    await queryIgnoringDuplicateRole(client, fs.readFileSync(path.join(webRoot, "prisma/create-app-role.sql"), "utf8"));
  } finally {
    await client.end();
  }
}

async function ensureDatabase(url: string): Promise<void> {
  const parsed = new URL(url);
  const name = parsed.pathname.replace(/^\//, "");
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error("Test database name is not a simple identifier.");
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const client = new Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    const existing = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (existing.rowCount === 0) await client.query(`CREATE DATABASE ${name}`);
  } finally {
    await client.end();
  }
}

/** The finding's latest send. A random id when it was never sent, so the refusal comes from an earlier check. */
async function latestSend(statusId: string): Promise<string> {
  const rows = await appQuery<{ id: string }>(
    `SELECT id FROM "FindingSubmission" WHERE finding_status_id = $1 ORDER BY sent_at DESC, id DESC LIMIT 1`,
    [statusId],
  );
  return rows.rows[0]?.id ?? randomUUID();
}
