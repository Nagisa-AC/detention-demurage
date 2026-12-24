import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  loadCustomerConfig,
  pickContract,
  stringifyCustomerConfig,
  type CustomerConfig,
} from "dd-core";
import { syncBillers } from "./billers";
import { contractWriteProblem, IMPORT_NOTE, importCustomerContracts, loadContractCatalog, recordContractChange, STALE_TERMS } from "./contracts";
import { appDatabaseUrl, testDatabaseUrl } from "./db/guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./db/test-role";
import { insertSettingsVersion, type SettingsSql } from "./settings";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(webRoot, "../..");
const harborPath = path.join(repoRoot, "fixtures/config/harbor_home.yaml");
const SECRET_RATE = "987.65";
const SECRET_REFERENCE = "SC-SECRET-987";

let owner: Client;
let app: Client;

describe("contract versions", () => {

  beforeAll(async () => {
    const ownerUrl = contractDatabaseUrl();
    await ensureDatabase(ownerUrl);
    await ensureAppRole(ownerUrl);
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: webRoot,
      env: { ...process.env, DATABASE_URL: ownerUrl },
      stdio: "inherit",
    });
    owner = new Client({ connectionString: ownerUrl });
    await owner.connect();
    await allowDdAppLogin(owner);
    app = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    await app.connect();
  }, 60_000);

  afterAll(async () => {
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

  it("creates btree_gist so the overlap check can compare a contract id and a date range", async () => {
    const extension = await owner.query<{ extname: string }>(`SELECT extname FROM pg_extension WHERE extname = 'btree_gist'`);
    expect(extension.rows.map((row) => row.extname)).toEqual(["btree_gist"]);
    const sql = fs.readFileSync(path.join(webRoot, "prisma/migrations/20261130050000_contract_versions/migration.sql"), "utf8");
    expect(sql).toContain("CREATE EXTENSION IF NOT EXISTS btree_gist");
  });

  it("stores the inserting transaction id when dd_app supplies a fake creating_txid", async () => {
    const customerId = await customer(secretConfig(), "txid_harbor");
    const biller = await app.query<{ id: string }>(
      `INSERT INTO "Biller" (customer_id, party_id, kind) VALUES ($1, 'sample_line', 'ocean_carrier') RETURNING id`,
      [customerId],
    );
    const billerId = biller.rows[0]?.id;
    if (billerId === undefined) throw new Error("no biller");
    const contract = await app.query<{ id: string }>(
      `INSERT INTO "Contract" (customer_id, biller_id, reference, source_kind)
       VALUES ($1, $2, 'SC-TXID', 'service_contract') RETURNING id`,
      [customerId, billerId],
    );
    const contractId = contract.rows[0]?.id;
    if (contractId === undefined) throw new Error("no contract");
    await app.query("BEGIN");
    const inserted = await app.query<{ id: string; creating_txid: string }>(
      `INSERT INTO "ContractVersion" (
         customer_id, contract_id, version_number, effective_from, created_by, creating_txid
       ) VALUES ($1, $2, 1, DATE '2026-01-01', 'Ada', 1)
       RETURNING id, creating_txid::text`,
      [customerId, contractId],
    );
    const current = await app.query<{ tx: string }>(`SELECT txid_current()::text AS tx`);
    const versionId = inserted.rows[0]?.id;
    const storedTx = inserted.rows[0]?.creating_txid;
    if (versionId === undefined || storedTx === undefined) throw new Error("no version");
    expect(storedTx).toBe(current.rows[0]?.tx);
    expect(storedTx).not.toBe("1");
    await app.query(
      `INSERT INTO "ContractTerm" (
         customer_id, version_id, term_type, charge, free_days, day_basis, counts_weekends_holidays,
         source_section, status, confirmed_by, confirmed_at
       ) VALUES ($1, $2, 'free_time', 'demurrage', 4, 'calendar', true, 'demurrage.free_days', 'confirmed', 'Ada', now())`,
      [customerId, versionId],
    );
    await app.query("COMMIT");
    await expect(
      app.query(
        `INSERT INTO "ContractTerm" (
           customer_id, version_id, term_type, charge, free_days, day_basis, counts_weekends_holidays,
           source_section, status, confirmed_by, confirmed_at
         ) VALUES ($1, $2, 'free_time', 'detention', 2, 'calendar', true, 'detention.free_days', 'confirmed', 'Ada', now())`,
        [customerId, versionId],
      ),
    ).rejects.toThrow(/A contract term can only be added when its version is created/);
  });

  it("imports once and adds nothing the second time, with no term values in the audit", async () => {
    const config = secretConfig();
    const customerId = await customer(config);
    await syncBillers(sql(), customerId, config);
    const first = await committed(() => importCustomerContracts(sql(), customerId, config, "Ada"));
    const second = await committed(() => importCustomerContracts(sql(), customerId, config, "Ada"));
    expect(first.versions).toBe(1);
    expect(second.versions).toBe(0);
    expect(second.drifted).toBe(false);
    const stored = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "ContractVersion" WHERE customer_id = $1`, [customerId]);
    expect(stored.rows[0]?.n).toBe(1);
    const audit = await owner.query<{ payload: string }>(`SELECT payload::text AS payload FROM "AuditEvent"`);
    const text = audit.rows.map((row) => row.payload).join("\n");
    expect(text).not.toContain(SECRET_RATE);
    expect(text).not.toContain(SECRET_REFERENCE);
  });

  it("refuses terms without consent and refuses an overlapping or edited version", async () => {
    const config = secretConfig();
    const customerId = await customer(config);
    await syncBillers(sql(), customerId, config);
    await committed(() => importCustomerContracts(sql(), customerId, config, "Ada"));
    const refused = await recordContractChange(sql(), customerId, { ...config, store_contract_terms: false }, "Ada", null);
    expect(refused.problems.map((problem) => problem.message).join(" ")).toContain("consent");
    expect(refused.problems.map((problem) => problem.message).join(" ")).not.toContain(SECRET_RATE);

    const version = await owner.query<{ id: string }>(`SELECT id FROM "ContractVersion" WHERE customer_id = $1`, [customerId]);
    const versionId = version.rows[0]?.id;
    if (versionId === undefined) throw new Error("missing version");
    await expect(app.query(`UPDATE "ContractVersion" SET note = 'changed' WHERE id = $1`, [versionId])).rejects.toThrow(
      "A saved contract version cannot be edited.",
    );
    await expect(owner.query(`UPDATE "ContractTerm" SET free_days = 1 WHERE version_id = $1`, [versionId])).rejects.toThrow(
      "A saved contract term cannot be edited.",
    );
    let overlap: unknown;
    try {
      await app.query(
        `INSERT INTO "ContractVersion" (customer_id, contract_id, version_number, effective_from, effective_to, note, created_by)
         SELECT customer_id, contract_id, version_number + 1, effective_from, effective_to, '', 'Ada'
         FROM "ContractVersion" WHERE id = $1`,
        [versionId],
      );
    } catch (error) {
      overlap = error;
    }
    expect(contractWriteProblem(overlap).message).toBe("Contract versions overlap.");
    expect(contractWriteProblem(overlap).message).not.toContain(SECRET_RATE);
  });

  it("replaces the version used by R3 and keeps the superseded id on an old finding", async () => {
    const config = yearConfig("2026-02-01", "2026-02-28", 5);
    const customerId = await customer(config);
    await save(customerId, config, null);
    const first = await owner.query<{ id: string }>(
      `SELECT id FROM "ContractVersion" WHERE customer_id = $1 AND superseded_by IS NULL`,
      [customerId],
    );
    const firstId = first.rows[0]?.id;
    if (firstId === undefined) throw new Error("missing version");
    const findingId = await finding(customerId, firstId);
    const corrected = yearConfig("2026-03-01", "2026-03-31", 7);
    await save(customerId, corrected, "correction");
    const stored = await owner.query<{ config: CustomerConfig }>(
      `SELECT config FROM "CustomerConfigVersion" WHERE customer_id = $1 ORDER BY version DESC LIMIT 1`,
      [customerId],
    );
    expect(stored.rows[0]?.config.contract_terms?.[0]?.valid_from).toBe("2026-02-01");
    expect(stored.rows[0]?.config.contract_terms?.[0]?.valid_to).toBe("2026-02-28");
    expect(stored.rows[0]?.config.contract_terms?.[0]?.demurrage.free_days).toBe(7);
    const catalog = await loadContractCatalog(sql(), customerId);
    expect(pickContract(catalog, "sample_line", { from: "2026-02-10", to: "2026-02-20" }, "USD")).toMatchObject({
      status: "priced",
      freeDays: 7,
    });
    const kept = await owner.query<{ contract_version_id: string }>(`SELECT contract_version_id FROM "Finding" WHERE id = $1`, [findingId]);
    expect(kept.rows[0]?.contract_version_id).toBe(firstId);
    await expect(
      app.query(`UPDATE "ContractVersion" SET superseded_by = '00000000-0000-4000-8000-000000000099' WHERE id = $1`, [firstId]),
    ).rejects.toThrow("A superseded version cannot be superseded twice.");
  });

  it("stores a free-time basis only on R3, contract with its version and printed with none", async () => {
    const config = yearConfig("2026-02-01", "2026-02-28", 5);
    const customerId = await customer(config);
    await save(customerId, config, null);
    const version = await owner.query<{ id: string }>(`SELECT id FROM "ContractVersion" WHERE customer_id = $1`, [customerId]);
    const versionId = version.rows[0]?.id;
    if (versionId === undefined) throw new Error("missing version");
    // Allowed: an older row with no basis, a contract basis with its version, a printed basis with none.
    await finding(customerId, versionId);
    await finding(customerId, versionId, "contract");
    await finding(customerId, null, "printed");
    // Refused: a contract basis without a version, a printed basis with one, an unknown basis, a basis on another rule.
    await expect(finding(customerId, null, "contract")).rejects.toThrow(/Finding_free_time_basis_check/);
    await expect(finding(customerId, versionId, "printed")).rejects.toThrow(/Finding_free_time_basis_check/);
    await expect(finding(customerId, null, "tariff")).rejects.toThrow(/Finding_free_time_basis_check/);
    await expect(finding(customerId, null, "printed", "R4")).rejects.toThrow(/Finding_free_time_basis_check/);
  });

  it("ends a Jan 1–Dec 31 version on Mar 2 when the next version starts Mar 3", async () => {
    const customerId = await customer(yearConfig("2026-01-01", "2026-12-31", 5));
    await save(customerId, yearConfig("2026-01-01", "2026-12-31", 5), null);
    await save(customerId, yearConfig("2026-03-03", "2026-12-31", 5), "amendment");
    const closed = await owner.query<{ effective_to: string }>(
      `SELECT effective_to::text AS effective_to FROM "ContractVersion" WHERE customer_id = $1 AND version_number = 1`,
      [customerId],
    );
    expect(closed.rows[0]?.effective_to).toBe("2026-03-02");
    const version = await owner.query<{ id: string }>(
      `SELECT id FROM "ContractVersion" WHERE customer_id = $1 AND version_number = 1`,
      [customerId],
    );
    await expect(app.query(`UPDATE "ContractVersion" SET effective_to = '2026-12-31' WHERE id = $1`, [version.rows[0]?.id])).rejects.toThrow(
      "A contract version end date cannot be extended.",
    );
  });

  it("does not show one customer's contract to another", async () => {
    const config = secretConfig();
    const first = await customer(config);
    const second = await customer(config, "other_home");
    await syncBillers(sql(), first, config);
    await committed(() => importCustomerContracts(sql(), first, config, "Ada"));
    const catalog = await loadContractCatalog(sql(), second);
    expect(catalog).toEqual([]);
    const foreign = await owner.query<{ id: string }>(`SELECT id FROM "ContractVersion" WHERE customer_id = $1`, [first]);
    await expect(
      app.query(
        `INSERT INTO "ContractTerm"
           (customer_id, version_id, term_type, charge, free_days, day_basis, counts_weekends_holidays,
            source_section, status, confirmed_by, confirmed_at)
         VALUES ($1, $2, 'free_time', 'demurrage', 1, 'calendar', true, 'demurrage.free_days', 'confirmed', 'Ada', now())`,
        [second, foreign.rows[0]?.id],
      ),
    ).rejects.toThrow("A contract term can only be added when its version is created.");
  });

  it("refuses a term added to a committed version", async () => {
    const config = secretConfig();
    const customerId = await customer(config);
    await save(customerId, config, null);
    const version = await owner.query<{ id: string }>(`SELECT id FROM "ContractVersion" WHERE customer_id = $1`, [customerId]);
    const versionId = version.rows[0]?.id;
    if (versionId === undefined) throw new Error("missing version");
    await expect(
      app.query(
        `INSERT INTO "ContractTerm"
           (customer_id, version_id, term_type, charge, free_days, day_basis, counts_weekends_holidays,
            source_section, status, confirmed_by, confirmed_at)
         VALUES ($1, $2, 'free_time', 'detention', 1, 'calendar', true, 'detention.free_days', 'confirmed', 'Ada', now())`,
        [customerId, versionId],
      ),
    ).rejects.toThrow("A contract term can only be added when its version is created.");
  });

  it("refuses a second free-time row and overlapping rate tiers", async () => {
    const config = secretConfig();
    const customerId = await customer(config);
    await save(customerId, config, null);
    const version = await owner.query<{ contract_id: string }>(
      `SELECT contract_id FROM "ContractVersion" WHERE customer_id = $1`,
      [customerId],
    );
    const contractId = version.rows[0]?.contract_id;
    if (contractId === undefined) throw new Error("missing contract");
    await owner.query("BEGIN");
    try {
      const created = await owner.query<{ id: string }>(
        `INSERT INTO "ContractVersion" (customer_id, contract_id, version_number, effective_from, effective_to, note, created_by)
         VALUES ($1, $2, 2, '2026-03-01', '2026-03-31', '', 'Ada') RETURNING id`,
        [customerId, contractId],
      );
      const versionId = created.rows[0]?.id;
      await owner.query(
        `INSERT INTO "ContractTerm"
           (customer_id, version_id, term_type, charge, free_days, day_basis, counts_weekends_holidays,
            source_section, status, confirmed_by, confirmed_at)
         VALUES ($1, $2, 'free_time', 'demurrage', 5, 'calendar', true, 'demurrage.free_days', 'confirmed', 'Ada', now())`,
        [customerId, versionId],
      );
      await expect(
        owner.query(
          `INSERT INTO "ContractTerm"
             (customer_id, version_id, term_type, charge, free_days, day_basis, counts_weekends_holidays,
              source_section, status, confirmed_by, confirmed_at)
           VALUES ($1, $2, 'free_time', 'demurrage', 7, 'calendar', true, 'demurrage.free_days', 'confirmed', 'Ada', now())`,
          [customerId, versionId],
        ),
      ).rejects.toMatchObject({ code: "23505" });
    } finally {
      await owner.query("ROLLBACK");
    }
    await owner.query("BEGIN");
    try {
      const created = await owner.query<{ id: string }>(
        `INSERT INTO "ContractVersion" (customer_id, contract_id, version_number, effective_from, effective_to, note, created_by)
         VALUES ($1, $2, 2, '2026-03-01', '2026-03-31', '', 'Ada') RETURNING id`,
        [customerId, contractId],
      );
      const versionId = created.rows[0]?.id;
      await owner.query(
        `INSERT INTO "ContractTerm"
           (customer_id, version_id, term_type, charge, from_day, to_day, per_day, currency, source_section, status, confirmed_by, confirmed_at)
         VALUES ($1, $2, 'rate', 'demurrage', 1, 4, 10, 'USD', 'rates.0', 'confirmed', 'Ada', now())`,
        [customerId, versionId],
      );
      await expect(
        owner.query(
          `INSERT INTO "ContractTerm"
             (customer_id, version_id, term_type, charge, from_day, to_day, per_day, currency, source_section, status, confirmed_by, confirmed_at)
           VALUES ($1, $2, 'rate', 'demurrage', 4, 8, 20, 'USD', 'rates.1', 'confirmed', 'Ada', now())`,
          [customerId, versionId],
        ),
      ).rejects.toMatchObject({ code: "23P01" });
    } finally {
      await owner.query("ROLLBACK");
    }
  });

  it("refuses a stale save and leaves the tables and the config unchanged", async () => {
    const config = yearConfig("2026-02-01", "2026-02-28", 5);
    const customerId = await customer(config);
    await save(customerId, config, null);
    const versionsBefore = await count(customerId, "ContractVersion");
    const configBefore = await count(customerId, "CustomerConfigVersion");
    const changed = yearConfig("2026-03-01", "2026-03-31", 7);
    const result = await insertSettingsVersion(sql(), {
      customerId,
      yaml: stringifyCustomerConfig(changed),
      actor: "Ada",
      termChange: "amendment",
      opened: [{ partyId: "sample_line", reference: "SC-SYNTH-001", versionId: "00000000-0000-4000-8000-000000000099" }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((problem) => problem.message)).toContain(STALE_TERMS);
    expect(await count(customerId, "ContractVersion")).toBe(versionsBefore);
    expect(await count(customerId, "CustomerConfigVersion")).toBe(configBefore);
  });

  it("rolls a failed correction back to the previous version", async () => {
    const config = yearConfig("2026-02-01", "2026-02-28", 5);
    const customerId = await customer(config);
    await save(customerId, config, null);
    const opened = await owner.query<{ id: string }>(
      `SELECT id FROM "ContractVersion" WHERE customer_id = $1 AND superseded_by IS NULL`,
      [customerId],
    );
    const openedId = opened.rows[0]?.id;
    if (openedId === undefined) throw new Error("missing version");
    const corrected = yearConfig("2026-02-01", "2026-02-28", 9);
    await app.query("BEGIN");
    await recordContractChange(sql(), customerId, corrected, "Ada", "correction", [
      { partyId: "sample_line", reference: "SC-SYNTH-001", versionId: openedId },
    ]);
    await app.query("ROLLBACK");
    expect(await count(customerId, "ContractVersion")).toBe(1);
    const live = await owner.query<{ superseded_by: string | null }>(
      `SELECT superseded_by FROM "ContractVersion" WHERE customer_id = $1`,
      [customerId],
    );
    expect(live.rows[0]?.superseded_by).toBeNull();
  });

  it("lets only one of two concurrent corrections succeed", async () => {
    const config = yearConfig("2026-02-01", "2026-02-28", 5);
    const customerId = await customer(config);
    await save(customerId, config, null);
    const opened = await owner.query<{ id: string }>(
      `SELECT id FROM "ContractVersion" WHERE customer_id = $1 AND superseded_by IS NULL`,
      [customerId],
    );
    const openedId = opened.rows[0]?.id;
    if (openedId === undefined) throw new Error("missing version");
    const corrected = yearConfig("2026-02-01", "2026-02-28", 9);
    const yaml = stringifyCustomerConfig(corrected);
    const left = new Client({ connectionString: contractDatabaseUrl() });
    const right = new Client({ connectionString: contractDatabaseUrl() });
    await left.connect();
    await right.connect();
    try {
      const run = (client: Client) =>
        insertSettingsVersion(clientSql(client), {
          customerId,
          yaml,
          actor: "Ada",
          termChange: "correction",
          opened: [{ partyId: "sample_line", reference: "SC-SYNTH-001", versionId: openedId }],
        });
      const [first, second] = await Promise.all([run(left), run(right)]);
      const refused = [first, second].filter((result) => !result.ok);
      expect([first, second].filter((result) => result.ok)).toHaveLength(1);
      expect(refused).toHaveLength(1);
      const failure = refused[0];
      if (failure === undefined || failure.ok) throw new Error("expected a refusal");
      expect(failure.problems.map((problem) => problem.message)).toContain(STALE_TERMS);
    } finally {
      await left.end();
      await right.end();
    }
    expect(await count(customerId, "ContractVersion")).toBe(2);
    const live = await owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "ContractVersion" WHERE customer_id = $1 AND superseded_by IS NULL`,
      [customerId],
    );
    expect(live.rows[0]?.n).toBe(1);
  });

  it("names the settings author, skips a party with no biller, and reports drift by customer", async () => {
    const config = secretConfig();
    const customerId = await customer(config);
    const missing = await committed(() => importCustomerContracts(sql(), customerId, config, "Ada"));
    expect(missing.versions).toBe(0);
    expect(missing.skippedParties).toEqual(["sample_line"]);
    await syncBillers(sql(), customerId, config);
    const imported = await committed(() => importCustomerContracts(sql(), customerId, config, "Ada"));
    expect(imported.versions).toBe(1);
    expect(imported.drifted).toBe(false);
    const author = await owner.query<{ confirmed_by: string; note: string }>(
      `SELECT t.confirmed_by, v.note
       FROM "ContractTerm" t
       JOIN "ContractVersion" v ON v.id = t.version_id
       WHERE t.customer_id = $1
       LIMIT 1`,
      [customerId],
    );
    expect(author.rows[0]?.confirmed_by).toBe("Ada");
    expect(author.rows[0]?.note).toBe(IMPORT_NOTE);
    const changed = secretConfig();
    const term = changed.contract_terms?.[0];
    if (term === undefined) throw new Error("harbor_home has terms");
    term.demurrage.free_days = 9;
    const drift = await committed(() => importCustomerContracts(sql(), customerId, changed, "Ada"));
    expect(drift.versions).toBe(0);
    expect(drift.drifted).toBe(true);
    expect(await count(customerId, "ContractVersion")).toBe(1);
  });
});

function contractDatabaseUrl(): string {
  const url = new URL(testDatabaseUrl());
  url.pathname = "/dd_contract_test";
  return url.toString();
}

function sql(): SettingsSql {
  return clientSql(app);
}

async function committed<T>(run: () => Promise<T>): Promise<T> {
  await app.query("BEGIN");
  try {
    const value = await run();
    await app.query("COMMIT");
    return value;
  } catch (error) {
    await app.query("ROLLBACK");
    throw error;
  }
}

function clientSql(client: Client): SettingsSql {
  return {
    query: async (text, values) => {
      const result = await client.query(text, values === undefined ? undefined : [...values]);
      return { rows: result.rows };
    },
  };
}

async function count(customerId: string, table: "ContractVersion" | "CustomerConfigVersion"): Promise<number> {
  const result = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${table}" WHERE customer_id = $1`, [customerId]);
  return result.rows[0]?.n ?? 0;
}

async function customer(config: CustomerConfig, configId = config.id): Promise<string> {
  const inserted = await owner.query<{ id: string }>(
    `INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`,
    [configId, config.name],
  );
  const id = inserted.rows[0]?.id;
  if (id === undefined) throw new Error("no customer");
  return id;
}

async function save(customerId: string, config: CustomerConfig, change: "amendment" | "correction" | null): Promise<void> {
  const result = await insertSettingsVersion(sql(), {
    customerId,
    yaml: stringifyCustomerConfig(config),
    actor: "Ada",
    termChange: change,
  });
  if (!result.ok) throw new Error(result.problems.map((problem) => problem.message).join("; "));
}

async function finding(
  customerId: string,
  versionId: string | null,
  basis: string | null = null,
  rule = "R3",
): Promise<string> {
  const document = await owner.query<{ id: string }>(
    `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 1) RETURNING id`,
    [customerId, randomBytes(32).toString("hex")],
  );
  const invoice = await owner.query<{ id: string }>(
    `INSERT INTO "Invoice" (customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count)
     VALUES ($1, $2, 'SYN-1004', 'Sample', 'Harbor', 'USD', 1) RETURNING id`,
    [customerId, document.rows[0]?.id],
  );
  const run = await owner.query<{ id: string }>(
    `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
     VALUES ($1, 'rules', now(), '{}'::jsonb) RETURNING id`,
    [customerId],
  );
  const inserted = await owner.query<{ id: string }>(
    `INSERT INTO "Finding" (
       customer_id, invoice_id, processing_run_id, rule, rule_version, ground,
       citations, line_ids, expected, actual, disputable_amount, currency, evidence, explain, contract_version_id, free_time_basis
     ) VALUES (
       $1, $2, $3, $6, 3, 'billing_error',
       '[]'::jsonb, '[]'::jsonb, 'expected', 'actual', 1, 'USD', '[]'::jsonb, 'explain', $4, $5
     ) RETURNING id`,
    [customerId, invoice.rows[0]?.id, run.rows[0]?.id, versionId, basis, rule],
  );
  const id = inserted.rows[0]?.id;
  if (id === undefined) throw new Error("no finding");
  return id;
}

function secretConfig(): CustomerConfig {
  const config = structuredClone(loadCustomerConfig(harborPath));
  const term = config.contract_terms?.[0];
  if (term === undefined) throw new Error("harbor_home has terms");
  term.service_contract = SECRET_REFERENCE;
  const rate = term.rates[0];
  if (rate === undefined) throw new Error("harbor_home has a rate");
  rate.per_day = SECRET_RATE;
  return withFixtureKinds(config);
}

function yearConfig(from: string, to: string, freeDays: number): CustomerConfig {
  const config = structuredClone(loadCustomerConfig(harborPath));
  const term = config.contract_terms?.[0];
  if (term === undefined) throw new Error("harbor_home has terms");
  term.valid_from = from;
  term.valid_to = to;
  term.demurrage.free_days = freeDays;
  return withFixtureKinds(config);
}

function withFixtureKinds(config: CustomerConfig): CustomerConfig {
  return {
    ...config,
    billing_party_kinds: {
      sample_line: "ocean_carrier",
      cobalt_line: "ocean_carrier",
      northbay_line: "ocean_carrier",
      ...(config.billing_party_kinds ?? {}),
    },
  };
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
