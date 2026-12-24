import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { loadPortalContainer, loadPortalContainers, loadPortalOverview, resolvePortalCustomer, withPortalMoney, type PortalAccount } from "portal";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assembleRead } from "../../../dd-worker/src/read";
import { pagesFromFixture, textOf } from "../../../dd-worker/src/synthetic-pages";
import { transitionFinding } from "../finding-status";
import { recordPublication } from "../publish";
import { recordBillingParty, type ReviewSql } from "../review-data";
import { runCustomerChecks } from "../rules-run";
import { insertSettingsVersion } from "../settings";
import { TEST_DELIVERY } from "../test-delivery";
import { sendByHandForTest } from "../test-send";
import { appDatabaseUrl, testDatabaseUrl } from "./guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./test-role";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const repoRoot = path.resolve(webRoot, "../..");
const MONEY_V2 = "20270103120000_money_v2";
const ADA = { name: "Ada", sub: "sub-ada" };

type World = { customerId: string; account: PortalAccount; invoiceId: string; statuses: { id: string; rule: string }[]; runId: string };

/**
 * The money-v2 rollout as the portal sees it, step by step, on a database that starts without the migration.
 * SYN-1004 is the real fixture: 500.00 of free time, and February 19 and 20 also billed on SYN-1001 (500.00).
 * money-v1 kept the larger one, 500.00. money-v2 adds them: 1,000.00.
 */
describe("the portal during the money-v2 rollout", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let scratch = "";
  let seq = 0;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_portal_rollout_test";
    ownerUrl = base.toString();
    await recreateDatabase(ownerUrl);
    // Everything up to, and not including, money-v2.
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "dd-before-money-v2-"));
    fs.cpSync(path.join(webRoot, "prisma"), scratch, { recursive: true });
    for (const name of fs.readdirSync(path.join(scratch, "migrations"))) {
      if (/^\d/.test(name) && name >= MONEY_V2) fs.rmSync(path.join(scratch, "migrations", name), { recursive: true });
    }
    deploy(path.join(scratch, "schema.prisma"));
    owner = new Client({ connectionString: ownerUrl });
    await owner.connect();
    await allowDdAppLogin(owner);
    app = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    await app.connect();
    process.env.PORTAL_DATABASE_URL = ownerUrl;
  }, 180_000);

  afterAll(async () => {
    delete process.env.PORTAL_DATABASE_URL;
    await app?.end();
    await owner?.end();
    if (scratch !== "") fs.rmSync(scratch, { recursive: true, force: true });
  });

  it("shows 500.00, then being confirmed until fresh checks are published, then 1000.00; a sent dispute stays 500.00", async () => {
    // Both customers are set up under money-v1. One approved its findings; the other's dispute was sent.
    const approved = await setUpUnderV1("approved");
    const sent = await setUpUnderV1("sent");
    const submissionId = required((await owner.query<{ id: string }>(`INSERT INTO "Submission" (customer_id) VALUES ($1) RETURNING id`, [sent.customerId])).rows[0]?.id);
    for (const { id } of sent.statuses) {
      await sendByHandForTest(sqlOf(owner), { customerId: sent.customerId, findingStatusId: id, actor: ADA.name, sub: ADA.sub, delivery: TEST_DELIVERY, submissionId });
    }

    const total = (amount: string) => `USD ${amount} on 1, 0 pending`;
    const own = (status: string, note: string | null) => ["R3", "R5"].map((rule) => `${rule} ${status} ${note ?? "500.00"}`);
    // The invoice page lists each finding at its own amount and has no total. Under both policies each is 500.00.
    const confirming = { validated: "USD 0.00 on 0, 1 pending", dispute: "", invoice: own("Approved", "to_be_confirmed") };
    const underDispute = { validated: "", dispute: total("500.00"), invoice: own("Under dispute", null) };

    // Approved under money-v1.
    await previousPortal(async () => {
      expect(await shown(approved)).toEqual({ validated: total("500.00"), dispute: "", invoice: own("Approved", null) });
      expect(await shown(sent)).toEqual(underDispute);
    });

    // After the migration, before fresh checks.
    deploy(path.join(webRoot, "prisma/schema.prisma"));
    expect(await shown(approved)).toEqual(confirming);
    expect(await shown(sent)).toEqual(underDispute);

    // After fresh money-v2 checks, before they are published. The approvals are current on the new checks.
    for (const w of [approved, sent]) await runCustomerChecks(sqlOf(app), w.customerId);
    const latest = await latestRun(approved.customerId);
    expect(latest).toMatchObject({ policy: "money-v2", failed: "false", disputable: "1000.00" });
    expect(latest.id).not.toBe(approved.runId);
    const state = await owner.query<{ state: string }>(`SELECT DISTINCT authorization_state(customer_id, id, 'day1') AS state FROM "FindingStatus" WHERE id = ANY($1)`, [
      approved.statuses.map((item) => item.id),
    ]);
    expect(state.rows).toEqual([{ state: "current" }]);
    expect(await shown(approved)).toEqual(confirming);
    expect(await shown(sent)).toEqual(underDispute);

    // After publishing.
    for (const w of [approved, sent]) expect(await recordPublication(sqlOf(app), w.customerId, "Ada")).toBe(true);
    expect(await shown(approved)).toEqual({ validated: total("1000.00"), dispute: "", invoice: own("Approved", null) });
    expect(await shown(sent)).toEqual(underDispute);

    // The same rule later on: newer checks that are not published yet hide the amount until they are.
    await runCustomerChecks(sqlOf(app), approved.customerId);
    expect(await shown(approved)).toEqual(confirming);
    expect(await recordPublication(sqlOf(app), approved.customerId, "Ada")).toBe(true);
    expect((await shown(approved)).validated).toBe(total("1000.00"));
  }, 120_000);

  /** What Overview, Containers and the invoice page show. Containers must agree with Overview. */
  async function shown(w: World): Promise<{ validated: string; dispute: string; invoice: string[] }> {
    const text = (totals: readonly { currency: string; amount: string; invoices: number; pending: number }[]) =>
      totals.map((item) => `${item.currency} ${item.amount} on ${item.invoices}, ${item.pending} pending`).join("; ");
    const overview = await loadPortalOverview(w.account);
    const result = { validated: text(overview.validated), dispute: text(overview.dispute) };
    const container = required(await loadPortalContainer(w.account, "SLLU0000048"));
    expect({ validated: text(container.validated), dispute: text(container.dispute) }).toEqual(result);
    const row = required((await loadPortalContainers(w.account)).rows.find((item) => item.container === "SLLU0000048"));
    expect(text(row.validated)).toBe(result.validated);
    const findings = await withPortalMoney(w.account, (reads) => reads.findings(w.invoiceId));
    return { ...result, invoice: findings.map((item) => `${item.rule} ${item.status} ${item.amount ?? item.amount_note ?? "nothing"}`).sort() };
  }

  /**
   * The portal released before money-v2 read portal_overview without line dates or a policy, and counted every
   * finding as countedV1 does. This adds what today's reader needs to that function's own rows, for one step.
   */
  async function previousPortal(step: () => Promise<void>): Promise<void> {
    const columns = `invoice_id uuid, currency text, received_on date, status text, stage text, biller_kind text, billed numeric,
      review_revision text, total_due jsonb, lines jsonb, findings jsonb`;
    await owner.query(`ALTER FUNCTION portal_overview(text) RENAME TO portal_overview_before`);
    await owner.query(`CREATE FUNCTION portal_overview(p_sub text) RETURNS TABLE (${columns}) LANGUAGE sql AS $$
      SELECT o.invoice_id, o.currency, o.received_on, o.status, o.stage, o.biller_kind, o.billed, o.review_revision, o.total_due,
        (SELECT jsonb_agg(line || '{"charged_from": "", "charged_to": "", "rate": ""}') FROM jsonb_array_elements(o.lines) line),
        (SELECT COALESCE(jsonb_agg(item || '{"money_policy": "money-v1"}'), '[]') FROM jsonb_array_elements(o.findings) item)
      FROM portal_overview_before(p_sub) o $$`);
    try {
      await step();
    } finally {
      await owner.query(`DROP FUNCTION portal_overview(text)`);
      await owner.query(`ALTER FUNCTION portal_overview_before(text) RENAME TO portal_overview`);
    }
  }

  /** A customer with SYN-1004 and an earlier SYN-1001, checked and published under money-v1, both findings approved. */
  async function setUpUnderV1(name: string): Promise<World> {
    seq += 1;
    const configId = `rollout_${seq}`;
    const customer = await owner.query<{ id: string }>(`INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`, [configId, `Rollout ${name}`]);
    const customerId = required(customer.rows[0]?.id);
    const settings = await insertSettingsVersion(sqlOf(app), { customerId, yaml: settingsYaml(configId), actor: "Ada" });
    if (!settings.ok) throw new Error(JSON.stringify(settings.problems));
    await addInvoice(customerId, settings.version, "clean");
    const invoiceId = await addInvoice(customerId, settings.version, "free_time_overbill");

    // The checks write day records, which this schema has no column for yet. The column is there only while they run,
    // and the run is then stamped as the previous release stored it: money-v1, 500.00, no word on holds.
    await owner.query(`ALTER TABLE "Finding" ADD COLUMN day_amounts jsonb`);
    await runCustomerChecks(sqlOf(app), customerId);
    await owner.query(`ALTER TABLE "Finding" DROP COLUMN day_amounts`);
    const run = await latestRun(customerId);
    expect(run).toMatchObject({ failed: "false", disputable: "1000.00" });
    await asReplica(async () => {
      await owner.query(
        `UPDATE "ProcessingRun" SET page_records = jsonb_set(jsonb_set(page_records, '{money_policy}', '"money-v1"'), '{invoices,day1}',
           (SELECT jsonb_agg(CASE WHEN item->>'invoice_id' = $2 THEN (item - 'hold') || '{"disputable": "500.00"}' ELSE item - 'hold' END)
            FROM jsonb_array_elements(page_records->'invoices'->'day1') item)) WHERE id = $1`,
        [run.id, invoiceId],
      );
    });
    expect(await recordPublication(sqlOf(app), customerId, "Ada")).toBe(true);

    const statuses = await owner.query<{ id: string; rule: string; amount: string }>(
      `SELECT s.id, f.rule, f.disputable_amount::text AS amount FROM "Finding" f JOIN "FindingStatus" s ON s.id = f.finding_status_id
       WHERE f.processing_run_id = $1 AND f.invoice_id = $2 AND f.convention = 'day1' ORDER BY f.rule`,
      [run.id, invoiceId],
    );
    expect(statuses.rows.map((item) => [item.rule, item.amount])).toEqual([["R3", "500.00"], ["R5", "500.00"]]);
    for (const { id } of statuses.rows) {
      await transitionFinding(sqlOf(app), { customerId, findingStatusId: id, step: { to: "validated", actor: ADA.name } });
      await transitionFinding(sqlOf(app), {
        customerId,
        findingStatusId: id,
        step: { to: "approved", actor: ADA.name, sub: ADA.sub, runId: run.id, source: "customer", convention: "day1", instructionNote: "Email from Harbor" },
      });
    }
    const sub = `sub-${configId}`;
    await owner.query(`INSERT INTO "PortalUser" (customer_id, cognito_sub, email) VALUES ($1, $2, $3)`, [customerId, sub, `${sub}@example.com`]);
    const account = required(await resolvePortalCustomer("token", { verify: async () => ({ sub, email: null }), lookup: async () => customerId }));
    return { customerId, account, invoiceId, statuses: statuses.rows, runId: run.id };
  }

  async function addInvoice(customerId: string, settingsVersion: number, fixture: "clean" | "free_time_overbill"): Promise<string> {
    const hash = (randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "")).slice(0, 64);
    const document = await owner.query<{ id: string }>(`INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 32) RETURNING id`, [customerId, hash]);
    const stored = await app.query<{ id: string }>(`SELECT store_extraction($1::jsonb) AS id`, [
      JSON.stringify({ ...payloadOf(fixture), customer_id: customerId, document_id: document.rows[0]?.id }),
    ]);
    const invoiceId = required(stored.rows[0]?.id);
    const pages = await owner.query<{ page_count: number }>(`SELECT page_count FROM "Invoice" WHERE id = $1`, [invoiceId]);
    for (let page = 1; page <= required(pages.rows[0]?.page_count); page += 1) {
      await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, $4)`, [customerId, invoiceId, ADA.sub, page]);
    }
    expect(
      await recordBillingParty(sqlOf(app), {
        invoiceId, expectedRevision: Number(await revision(invoiceId)), partyId: "sample_line", actor: ADA.name, reviewerSub: ADA.sub, at: new Date().toISOString(), backfill: false,
      }),
    ).toEqual({ ok: true });
    await app.query(`SELECT approve_invoice($1::uuid, $2::uuid, $3, $4, $5::bigint, $6, $7::integer)`, [
      customerId, invoiceId, ADA.sub, ADA.name, await revision(invoiceId), "sample_line", settingsVersion,
    ]);
    return invoiceId;
  }

  async function revision(invoiceId: string): Promise<string> {
    const row = await owner.query<{ value: string }>(`SELECT review_revision::text AS value FROM "Invoice" WHERE id = $1`, [invoiceId]);
    return required(row.rows[0]?.value);
  }

  async function latestRun(customerId: string): Promise<{ id: string; policy: string; failed: string; disputable: string }> {
    const row = await owner.query<{ id: string; policy: string; failed: string; disputable: string }>(
      `SELECT r.id, r.page_records->>'money_policy' AS policy, COALESCE(r.page_records->>'failed', 'false') AS failed,
              (SELECT max((item->>'disputable')::numeric)::text FROM jsonb_array_elements(r.page_records->'invoices'->'day1') item WHERE item->>'disputable' <> '') AS disputable
       FROM "ProcessingRun" r WHERE r.customer_id = $1 AND r.kind = 'rules' ORDER BY r.finished_at DESC, r.id DESC LIMIT 1`,
      [customerId],
    );
    return required(row.rows[0]);
  }

  async function asReplica(work: () => Promise<void>): Promise<void> {
    await owner.query("BEGIN");
    try {
      await owner.query("SET LOCAL session_replication_role = replica");
      await work();
      await owner.query("COMMIT");
    } catch (error) {
      await owner.query("ROLLBACK");
      throw error;
    }
  }

  function deploy(schema: string): void {
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy", "--schema", schema], { cwd: webRoot, env: { ...process.env, DATABASE_URL: ownerUrl }, stdio: "inherit" });
  }
});

/** The fixture as the worker stores it. SYN-1001 is billed on February 24 for SYN-1004's container, February 19 and 20. */
function payloadOf(fixture: "clean" | "free_time_overbill") {
  const pages = pagesFromFixture(fixture);
  const read = assembleRead(pages, pages.map((page) => textOf(page)));
  const earlier = fixture === "clean";
  const values: Record<string, string> = earlier
    ? { invoice_date: "2026-02-24", total_due: "500.00", container_number: "SLLU0000048", charged_dates: "2026-02-19 through 2026-02-20" }
    : {};
  return {
    invoice_number: read.invoiceNumber,
    billing_party: read.billingParty,
    billed_party: read.billedParty,
    currency: read.currency,
    invoice_date: values.invoice_date ?? read.invoiceDate,
    due_date: read.dueDate,
    page_count: read.pageCount,
    unresolved: read.unresolved,
    element_conflicts: read.elementConflicts,
    header_fields: read.headerFields,
    extraction_record: {
      extraction_policy: "extract-v1",
      extraction_id: randomUUID(),
      page_set: { complete: true, pages: Array.from({ length: read.pageCount }, (_, index) => index + 1), pdf_page_count: read.pageCount, missing: [], duplicate: [], out_of_range: [] },
    },
    elements: read.elements.map((element) => ({
      key: element.key,
      state: element.state,
      text: values[element.key] ?? element.text ?? null,
      value: values[element.key] ?? element.value ?? null,
      page: element.page,
      grounded: element.grounded,
    })),
    lines: (earlier ? read.lines.slice(0, 1) : read.lines).map((line) => ({
      line_id: line.lineId,
      container: earlier ? "SLLU0000048" : line.container,
      charge: line.charge,
      charged_from: earlier ? "2026-02-19" : line.chargedFrom,
      charged_to: earlier ? "2026-02-20" : line.chargedTo,
      days: earlier ? 2 : line.days,
      rate: earlier ? "250.00" : line.rate,
      amount: earlier ? "500.00" : line.amount,
      currency: line.currency,
      grounded: line.grounded,
      container_page: line.containerPage,
      charge_page: line.chargePage,
      from_page: line.fromPage,
      to_page: line.toPage,
      days_page: line.daysPage,
      rate_page: line.ratePage,
      amount_page: line.amountPage,
      field_grounded: line.fieldGrounded,
      occurrence_ids: line.occurrenceIds,
      predecessor_line_ids: line.predecessorLineIds,
    })),
  };
}

function settingsYaml(configId: string): string {
  const yaml = fs.readFileSync(path.join(repoRoot, "fixtures/config/harbor_home.yaml"), "utf8");
  return `${yaml.replace(/^id: harbor_home/m, `id: ${configId}`).trimEnd()}
billing_party_kinds:
  sample_line: ocean_carrier
  cobalt_line: ocean_carrier
  northbay_line: ocean_carrier
`;
}

function sqlOf(client: Client): ReviewSql {
  return {
    async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      const result = await client.query(text, values === undefined ? undefined : [...values]);
      return { rows: result.rows as T[] };
    },
  };
}

function required<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new Error("missing row");
  return value;
}

async function recreateDatabase(url: string): Promise<void> {
  const admin = new URL(url);
  const name = admin.pathname.slice(1);
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error("Test database name is not a simple identifier.");
  admin.pathname = "/postgres";
  const client = new Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    await client.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]);
    await client.query(`DROP DATABASE IF EXISTS ${name}`);
    await client.query(`CREATE DATABASE ${name}`);
    for (const role of ["dd_app LOGIN", "dd_portal LOGIN", "dd_portal_reader NOLOGIN", "dd_portal_lookup NOLOGIN"]) {
      await queryIgnoringDuplicateRole(client, `CREATE ROLE ${role} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    }
    await client.query(`GRANT dd_portal_reader TO CURRENT_USER`);
    await client.query(`GRANT dd_portal_lookup TO CURRENT_USER`);
  } finally {
    await client.end();
  }
}
