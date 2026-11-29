import { execFileSync } from "node:child_process";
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
import { contractWriteProblem, importCustomerContracts, loadContractCatalog, recordContractChange } from "./contracts";
import { appDatabaseUrl, testDatabaseUrl } from "./db/guard";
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
    const ownerUrl = testDatabaseUrl();
    await ensureDatabase(ownerUrl);
    await ensureAppRole(ownerUrl);
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: webRoot,
      env: { ...process.env, DATABASE_URL: ownerUrl },
      stdio: "inherit",
    });
    owner = new Client({ connectionString: ownerUrl });
    await owner.connect();
    await owner.query("ALTER ROLE dd_app WITH LOGIN PASSWORD 'dd_app_test'");
    app = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    await app.connect();
  }, 60_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
  });

  beforeEach(async () => {
    await owner.query(`TRUNCATE TABLE
      "ChargeAllocation", "ContainerTrip", "Shipment",
      "ReportExport", "Finding", "FindingStatus", "ProcessingRun", "ChargeLine", "ElementValue", "Invoice",
      "ContractTerm", "ContractVersion", "Contract", "Biller", "Document",
      "CaseLine", "Case", "Submission", "LedgerEntry", "FeeInvoice", "AuditEvent", "PortalUser",
      "CustomerConfigVersion", "FirmProfileVersion", "Customer"`);
  });

  it("creates btree_gist so the overlap check can compare a contract id and a date range", async () => {
    const extension = await owner.query<{ extname: string }>(`SELECT extname FROM pg_extension WHERE extname = 'btree_gist'`);
    expect(extension.rows.map((row) => row.extname)).toEqual(["btree_gist"]);
    const sql = fs.readFileSync(path.join(webRoot, "prisma/migrations/20261130050000_contract_versions/migration.sql"), "utf8");
    expect(sql).toContain("CREATE EXTENSION IF NOT EXISTS btree_gist");
  });

  it("imports once and adds nothing the second time, with no term values in the audit", async () => {
    const config = secretConfig();
    const customerId = await customer(config);
    await syncBillers(sql(), customerId, config);
    const first = await importCustomerContracts(sql(), customerId, config);
    const second = await importCustomerContracts(sql(), customerId, config);
    expect(first.versions).toBe(1);
    expect(second).toEqual({ versions: 0, skipped: true });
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
    await importCustomerContracts(sql(), customerId, config);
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
    expect(pickContract(catalog, "sample_line", [{ charged_from: "2026-02-10", charged_to: "2026-02-20" }], "USD")).toMatchObject({
      status: "priced",
      freeDays: 7,
    });
    const kept = await owner.query<{ contract_version_id: string }>(`SELECT contract_version_id FROM "Finding" WHERE id = $1`, [findingId]);
    expect(kept.rows[0]?.contract_version_id).toBe(firstId);
    await expect(
      app.query(`UPDATE "ContractVersion" SET superseded_by = '00000000-0000-4000-8000-000000000099' WHERE id = $1`, [firstId]),
    ).rejects.toThrow("A superseded version cannot be superseded twice.");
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
    await importCustomerContracts(sql(), first, config);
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
    ).rejects.toMatchObject({ code: "23503" });
  });
});

function sql(): SettingsSql {
  return {
    query: async (text, values) => {
      const result = await app.query(text, values === undefined ? undefined : [...values]);
      return { rows: result.rows };
    },
  };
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

async function finding(customerId: string, versionId: string): Promise<string> {
  const document = await owner.query<{ id: string }>(
    `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 1) RETURNING id`,
    [customerId, "a".repeat(64)],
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
       citations, line_ids, expected, actual, disputable_amount, currency, evidence, explain, contract_version_id
     ) VALUES (
       $1, $2, $3, 'R3', 3, 'billing_error',
       '[]'::jsonb, '[]'::jsonb, 'expected', 'actual', 1, 'USD', '[]'::jsonb, 'explain', $4
     ) RETURNING id`,
    [customerId, invoice.rows[0]?.id, run.rows[0]?.id, versionId],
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
  return config;
}

function yearConfig(from: string, to: string, freeDays: number): CustomerConfig {
  const config = structuredClone(loadCustomerConfig(harborPath));
  const term = config.contract_terms?.[0];
  if (term === undefined) throw new Error("harbor_home has terms");
  term.valid_from = from;
  term.valid_to = to;
  term.demurrage.free_days = freeDays;
  return config;
}

async function ensureAppRole(url: string): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const existing = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'dd_app'");
    if ((existing.rowCount ?? 0) > 0) return;
    await client.query(fs.readFileSync(path.join(webRoot, "prisma/create-app-role.sql"), "utf8"));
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
