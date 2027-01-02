import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ELEMENT_KEYS } from "dd-core";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadPortalContainerPage, loadPortalInvoicePage, loadPortalWorkspace, resolvePortalCustomer, type PortalAccount } from "portal";
import { linkFinding, transitionFinding } from "../finding-status";
import { recordPublication } from "../publish";
import { recordApproval, recordBillingParty, type ReviewSql } from "../review-data";
import { insertSettingsVersion } from "../settings";
import { TEST_DELIVERY } from "../test-delivery";
import { sendByHandForTest } from "../test-send";
import { appDatabaseUrl, testDatabaseUrl } from "./guard";
import { testDayAmounts } from "./test-days";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./test-role";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ADA = { name: "Ada", sub: "sub-ada" };
const A = "SLLU0000048";

type Party = "sample_line" | "cobalt_line" | "northbay_line";
type Spec = { party?: Party; containers?: [string, string] | undefined };
type World = { customerId: string; configId: string; account: PortalAccount; invoices: string[]; settingsVersion: number };

/**
 * The reads behind the portal's Overview, Invoices, invoice page and search, end to end: staff steps through
 * the staff app's own functions, the portal's reads as dd_portal through the existing SECURITY DEFINER
 * functions (none is added or changed), and the per-invoice "May not owe" built on the portal server.
 * Each invoice prints two lines of 500.00 (ln_1, ln_2) and a total of 2,050.00.
 */
describe("portal workspace", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let portal: Client;
  let seq = 0;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_portal_workspace_test";
    ownerUrl = base.toString();
    await dropDatabase(ownerUrl);
    await ensureDatabase(ownerUrl);
    await ensureRoles(ownerUrl);
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], { cwd: webRoot, env: { ...process.env, DATABASE_URL: ownerUrl }, stdio: "inherit" });
    owner = new Client({ connectionString: ownerUrl });
    await owner.connect();
    await allowDdAppLogin(owner);
    await owner.query("ALTER ROLE dd_portal WITH LOGIN PASSWORD 'dd_portal_test'");
    app = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    await app.connect();
    portal = new Client({ connectionString: roleUrl(ownerUrl, "dd_portal", "dd_portal_test") });
    await portal.connect();
    process.env.PORTAL_DATABASE_URL = roleUrl(ownerUrl, "dd_portal", "dd_portal_test");
  }, 180_000);

  afterAll(async () => {
    await portal?.end();
    await app?.end();
    await owner?.end();
  });

  it("shows one counted amount per invoice, never two findings added, and links only a container that has a page", async () => {
    const w = await world("ordinary", [{ party: "sample_line" }, { party: "cobalt_line" }]);
    const r3 = await status(w, inv(w, 0), "ln_1", "R3");
    const r4 = await status(w, inv(w, 0), "ln_1", "R4");
    for (const id of [r3, r4]) await validate(w, id);
    await run(w, [
      { invoiceId: inv(w, 0), statusId: r3, amount: "300.00", rule: "R3" },
      { invoiceId: inv(w, 0), statusId: r4, amount: "40.00", rule: "R4" },
    ]);
    const workspace = await loadPortalWorkspace(w.account, { containers: true });
    const first = required(workspace.invoices.find((invoice) => invoice.invoice_id === inv(w, 0)));
    // Both findings are on the same days of one line: the existing calculation counts them once, 300 and never 340.
    expect(first.status).toBe("Validated");
    expect(first.may_not_owe).toEqual({ kind: "amount", amount: "300.00", currency: "USD" });
    expect(first.container_key).toBe(A);
    const second = required(workspace.invoices.find((invoice) => invoice.invoice_id === inv(w, 1)));
    expect(second.status).toBe("No issues found");
    expect(second.may_not_owe).toEqual({ kind: "none" });
    expect(workspace.billed).toEqual({ totals: [{ currency: "USD", amount: "4100.00", invoices: 2 }], missing: 0 });
    expect(workspace.containers?.rows.map((row) => row.container)).toEqual([A]);
    expect(JSON.stringify(workspace.invoices)).not.toContain("340.00");

    const page = required(await loadPortalInvoicePage(w.account, inv(w, 0)));
    expect(page.invoice.may_not_owe).toEqual(first.may_not_owe);
    expect(page.invoice.container_key).toBe(A);
    expect(page.money.validated).toEqual({ kind: "counted", amount: "300.00", currency: "USD" });
    expect(page.money.dispute).toBeNull();
    expect(page.findings.map((finding) => finding.amount).sort()).toEqual(["300.00", "40.00"]);

    // The container's page: its record and its invoices' rows are read together, and agree with the list.
    const container = required(await loadPortalContainerPage(w.account, A));
    expect(container.record.container).toBe(A);
    expect(container.invoices.map((invoice) => invoice.invoice_id).sort()).toEqual(container.record.invoices.map((invoice) => invoice.id).sort());
    expect(required(container.invoices.find((invoice) => invoice.invoice_id === inv(w, 0))).may_not_owe).toEqual(first.may_not_owe);
    expect(JSON.stringify(container.invoices)).not.toContain("340.00");
    expect(await loadPortalContainerPage(w.account, "NBLU7729947")).toBeNull();
    expect(await loadPortalContainerPage(w.account, "not a container")).toBeNull();
  });

  it("says Unknown, never an amount, while checks are stale, and keeps a sent dispute's amount", async () => {
    const w = await world("stale", [{}, {}]);
    const sent = await sentFinding(w, inv(w, 0), "ln_1", "200.00");
    const open = await status(w, inv(w, 1), "ln_2");
    await validate(w, open);
    await run(w, [
      { invoiceId: inv(w, 0), statusId: sent, amount: "200.00" },
      { invoiceId: inv(w, 1), statusId: open, amount: "70.00", lines: ["ln_2"] },
    ]);
    const fresh = await loadPortalWorkspace(w.account, { containers: false });
    const of = (list: typeof fresh, index: number) => required(list.invoices.find((invoice) => invoice.invoice_id === inv(w, index))).may_not_owe;
    expect(of(fresh, 0)).toEqual({ kind: "amount", amount: "200.00", currency: "USD" });
    expect(of(fresh, 1)).toEqual({ kind: "amount", amount: "70.00", currency: "USD" });
    expect(fresh.overview.dispute).toEqual([{ currency: "USD", amount: "200.00", invoices: 1, changed: 0, pending: 0 }]);
    await owner.query(`UPDATE "Customer" SET eligibility_revision = eligibility_revision + 1 WHERE id = $1`, [w.customerId]);
    const stale = await loadPortalWorkspace(w.account, { containers: false });
    expect(of(stale, 0)).toEqual({ kind: "amount", amount: "200.00", currency: "USD" });
    // The unsent finding waits on the new checks: nothing is assessed until they finish, and the old amount is gone.
    expect(of(stale, 1)).toEqual({ kind: "not_assessed" });
    expect(JSON.stringify(stale.invoices)).not.toContain("70.00");
    const page = required(await loadPortalInvoicePage(w.account, inv(w, 1)));
    expect(page.invoice.may_not_owe).toEqual({ kind: "not_assessed" });
    expect(JSON.stringify(page)).not.toContain("70.00");
  });

  it("excludes an invoice we didn't audit, and shows nothing read from one still being checked", async () => {
    const w = await world("h4", [{}]);
    const waiting = await storeInvoice(app, { customerId: w.customerId, documentId: await newDocument(w) }, { complete: true });
    const aside = await storeInvoice(app, { customerId: w.customerId, documentId: await newDocument(w) }, { complete: false });
    await app.query(`SELECT set_invoice_aside($1, $2, $3, $4, $5)`, [w.customerId, aside, "Pages 2 and 3 are unreadable.", ADA.sub, ADA.name]);
    await run(w, []);
    const workspace = await loadPortalWorkspace(w.account, { containers: true });
    const row = (id: string) => required(workspace.invoices.find((invoice) => invoice.invoice_id === id));
    expect(row(aside).status).toBe("Not audited");
    expect(row(aside).may_not_owe).toEqual({ kind: "excluded" });
    expect(row(aside).aside_reason).toBe("Pages 2 and 3 are unreadable.");
    expect([row(aside).billed, row(aside).container, row(aside).container_key]).toEqual([null, null, null]);
    expect(row(waiting).approved).toBe(false);
    expect(row(waiting).may_not_owe).toEqual({ kind: "not_assessed" });
    expect([row(waiting).billed, row(waiting).container, row(waiting).container_key, row(waiting).from_name]).toEqual([null, null, null, null]);
    expect(row(inv(w, 0)).may_not_owe).toEqual({ kind: "none" });
    // Only the approved, audited invoice is in "Billed so far".
    expect(workspace.billed.totals).toEqual([{ currency: "USD", amount: "2050.00", invoices: 1 }]);
    expect(workspace.overview.checking).toBe(1);
  });

  it("gives a customer with no invoices nothing at all", async () => {
    const w = await world("empty", []);
    const workspace = await loadPortalWorkspace(w.account, { containers: true });
    expect(workspace.invoices).toEqual([]);
    expect(workspace.billed).toEqual({ totals: [], missing: 0 });
    expect(workspace.containers?.rows).toEqual([]);
    expect(workspace.overview.dispute).toEqual([]);
    expect(workspace.overview.realized).toEqual([]);
  });

  it("never shows one customer another's invoices, containers or search results", async () => {
    const a = await world("cross-a", [{}]);
    const b = await world("cross-b", [{}, {}]);
    const forA = await loadPortalWorkspace(a.account, { containers: true });
    const forB = await loadPortalWorkspace(b.account, { containers: true });
    expect(forA.invoices.map((invoice) => invoice.invoice_id)).toEqual(a.invoices);
    expect(new Set(forB.invoices.map((invoice) => invoice.invoice_id))).toEqual(new Set(b.invoices));
    // Both have the same container number; each sees only their own invoices on it.
    expect(forA.containers?.rows.map((row) => [row.container, row.invoices])).toEqual([[A, 1]]);
    expect(forB.containers?.rows.map((row) => [row.container, row.invoices])).toEqual([[A, 2]]);
    for (const id of b.invoices) expect(JSON.stringify(forA)).not.toContain(id);
    // Another customer's invoice is "not here", the same as one that doesn't exist.
    expect(await loadPortalInvoicePage(a.account, inv(b, 0))).toBeNull();
    expect(await loadPortalInvoicePage(a.account, randomUUID())).toBeNull();
    expect(await loadPortalInvoicePage(a.account, "SL-00001")).toBeNull();
    expect(required(await loadPortalInvoicePage(b.account, inv(b, 0))).invoice.invoice_id).toBe(inv(b, 0));
    // The same container number: each customer's page holds only their own invoices.
    expect(required(await loadPortalContainerPage(a.account, A)).invoices.map((invoice) => invoice.invoice_id)).toEqual(a.invoices);
    expect(new Set(required(await loadPortalContainerPage(b.account, A)).invoices.map((invoice) => invoice.invoice_id))).toEqual(new Set(b.invoices));
    await expectDenied(loadPortalContainerPage({ ...a.account, sub: subOf(b) }, A));
    // A session for A with B's sub, or a sub that is no user, is refused by the database.
    await expectDenied(loadPortalWorkspace({ ...a.account, sub: subOf(b) }, { containers: true }));
    await expectDenied(loadPortalInvoicePage({ ...a.account, sub: subOf(b) }, inv(a, 0)));
    await expectDenied(loadPortalWorkspace({ ...a.account, sub: "not-a-user" }, { containers: false }));
    await expect(loadPortalWorkspace({ ...a.account, sub: " " }, { containers: false })).rejects.toThrow("The portal session has no sub.");
  });

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  async function world(name: string, specs: Spec[] = [{}]): Promise<World> {
    seq += 1;
    const configId = `workspace_${seq}`;
    const customer = await owner.query<{ id: string }>(`INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`, [
      configId,
      `Workspace ${name}`,
    ]);
    const customerId = required(customer.rows[0]?.id);
    const settings = await insertSettingsVersion(sqlOf(app), { customerId, yaml: settingsYaml(configId), actor: "Ada" });
    if (!settings.ok) throw new Error(JSON.stringify(settings.problems));
    const sub = `sub-${configId}`;
    await owner.query(`INSERT INTO "PortalUser" (customer_id, cognito_sub, email) VALUES ($1, $2, $3)`, [customerId, sub, `${sub}@example.com`]);
    const account = await resolvePortalCustomer("token", { verify: async () => ({ sub, email: null }), lookup: async () => customerId });
    if (account === null) throw new Error("no account");
    const w: World = { customerId, configId, account, invoices: [], settingsVersion: settings.version };
    for (const spec of specs) {
      const invoiceId = await storeInvoice(app, { customerId, documentId: await newDocument(w) }, { complete: true, containers: spec.containers });
      await approveInvoice(w, invoiceId, spec.party ?? "sample_line");
      w.invoices.push(invoiceId);
    }
    return w;
  }

  async function newDocument(w: Pick<World, "customerId">): Promise<string> {
    const hash = (randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "")).slice(0, 64);
    const document = await owner.query<{ id: string }>(
      `INSERT INTO "Document" (customer_id, sha256, byte_size, storage_key) VALUES ($1, $2, 32, $3) RETURNING id`,
      [w.customerId, hash, `documents/${w.customerId}/${hash}.pdf`],
    );
    return required(document.rows[0]?.id);
  }

  async function approveInvoice(w: Pick<World, "customerId" | "settingsVersion">, invoiceId: string, partyId: Party): Promise<void> {
    await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [w.customerId, invoiceId, ADA.sub]);
    await correctParty(w, invoiceId, partyId);
    expect(
      await recordApproval(sqlOf(app), {
        invoiceId,
        reviewer: ADA,
        expectedRevision: Number(await revision(invoiceId)),
        partyId,
        settingsVersion: w.settingsVersion,
      }),
    ).toEqual({ ok: true });
  }

  async function correctParty(w: Pick<World, "customerId">, invoiceId: string, partyId: Party, manual = false): Promise<void> {
    expect(
      await recordBillingParty(sqlOf(app), {
        invoiceId,
        expectedRevision: Number(await revision(invoiceId)),
        partyId,
        actor: ADA.name,
        reviewerSub: ADA.sub,
        at: new Date().toISOString(),
        backfill: false,
        ...(manual ? { manual: true } : {}),
      }),
    ).toEqual({ ok: true });
  }

  function subOf(w: World): string {
    return `sub-${w.configId}`;
  }

  async function status(w: World, invoiceId: string, lineKey: string, rule = "R3"): Promise<string> {
    return linkFinding(sqlOf(app), { customerId: w.customerId, invoiceId, rule, ground: "billing_error", lineIds: [lineKey], evidence: [] });
  }

  type Seed = { invoiceId: string; statusId: string; amount: string; rule?: string; lines?: string[] };

  /** A fresh rules run listing every approved invoice with its current revision, and these findings. */
  async function run(w: World, seeds: Seed[]): Promise<string> {
    const approved = await owner.query<{ id: string; review_revision: string }>(
      `SELECT id, review_revision::text AS review_revision FROM "Invoice" WHERE customer_id = $1 AND invoice_is_approved(customer_id, id) ORDER BY id`,
      [w.customerId],
    );
    const items = approved.rows.map((row) => ({ invoice_id: row.id, disputable: "0.00", do_not_pursue: false, superseded_by: "", hold: null }));
    const eligibility = await owner.query<{ value: string }>(`SELECT eligibility_revision::text AS value FROM "Customer" WHERE id = $1`, [w.customerId]);
    const inserted = await owner.query<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, kind, started_at, finished_at, page_records)
       VALUES ($1, 'rules', clock_timestamp(), clock_timestamp(), $2::jsonb) RETURNING id`,
      [
        w.customerId,
        JSON.stringify({
          failed: false,
          money_policy: "money-v2",
          review_policy: "review-v1",
          eligibility_revision: eligibility.rows[0]?.value,
          inputs_loaded_at: new Date().toISOString(),
          invoice_ids: approved.rows.map((row) => row.id),
          invoice_revisions: Object.fromEntries(approved.rows.map((row) => [row.id, row.review_revision])),
          invoices: { day0: items, day1: items },
          needs_info: { day0: [], day1: [] },
          not_evaluable: { day0: [], day1: [] },
        }),
      ],
    );
    const runId = required(inserted.rows[0]?.id);
    for (const seed of seeds) {
      await owner.query(
        `INSERT INTO "Finding" (
           customer_id, invoice_id, processing_run_id, rule, rule_version, ground, citations, line_ids, expected, actual,
           disputable_amount, currency, evidence, explain, convention, finding_status_id, time_limit, defense_only, party_kind, day_amounts
         )
         SELECT $1, $2, $3, $4, 2, 'billing_error', '["46 CFR 541.7"]'::jsonb, $5::jsonb, 'free', 'billed',
                $6::numeric, 'USD', '[{"field":"amount","page":1}]'::jsonb, 'Charged during free time', 'day1', s.id, 'open', false, 'ocean_carrier', $8::jsonb
         FROM "FindingStatus" s WHERE s.id = $7`,
        [w.customerId, seed.invoiceId, runId, seed.rule ?? "R3", JSON.stringify(seed.lines ?? ["ln_1"]), seed.amount, seed.statusId, await testDayAmounts(owner, seed.statusId, seed.amount)],
      );
    }
    expect(await recordPublication(sqlOf(app), w.customerId, "Ada")).toBe(true);
    return runId;
  }

  async function validate(w: World, statusId: string): Promise<void> {
    await transitionFinding(sqlOf(app), { customerId: w.customerId, findingStatusId: statusId, step: { to: "validated", actor: "Ada" } });
  }

  async function sentFinding(w: World, invoiceId: string, line: string, amount: string): Promise<string> {
    const statusId = await status(w, invoiceId, line);
    await validate(w, statusId);
    const runId = await run(w, [{ invoiceId, statusId, amount, lines: [line] }]);
    await transitionFinding(sqlOf(app), {
      customerId: w.customerId,
      findingStatusId: statusId,
      step: { to: "approved", actor: ADA.name, sub: ADA.sub, runId, source: "customer", convention: "day1", instructionNote: "Email from Harbor" },
    });
    await sendByHandForTest(sqlOf(owner), { delivery: TEST_DELIVERY, customerId: w.customerId, findingStatusId: statusId, actor: "Ada", sub: ADA.sub });
    return statusId;
  }

  async function revision(invoiceId: string): Promise<string> {
    const row = await owner.query<{ value: string }>(`SELECT review_revision::text AS value FROM "Invoice" WHERE id = $1`, [invoiceId]);
    return required(row.rows[0]?.value);
  }
});

async function expectDenied(pending: Promise<unknown>): Promise<void> {
  try {
    await pending;
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
    expect(code).toBe("42501");
    return;
  }
  throw new Error("expected SQLSTATE 42501");
}

function settingsYaml(configId: string): string {
  const yaml = fs.readFileSync(path.resolve(webRoot, "../../fixtures/config/harbor_home.yaml"), "utf8");
  return `${yaml.replace(/^id: harbor_home/m, `id: ${configId}`).trimEnd()}
accepts_real_documents: true
billing_party_kinds:
  sample_line: ocean_carrier
  cobalt_line: terminal
  northbay_line: trucker
`;
}

/** A reviewed read: two lines of 500.00 and a printed total of 2,050.00. Incomplete when its page set is not saved. */
function readyPayload(options: { complete: boolean; containers?: [string, string] | undefined }) {
  const containers = options.containers ?? [A, A];
  const elements = ELEMENT_KEYS.map((key) =>
    key === "earliest_return_date"
      ? { key, state: "not_applicable", page: null, grounded: null }
      : key === "total_due"
        ? { key, state: "present", text: "2,050.00", value: "2050.00", page: 1, grounded: true }
        : key === "container_number"
          ? { key, state: "present", text: A, value: A, page: 1, grounded: true }
          : key === "bl_number"
            ? { key, state: "present", text: "SLLB2602114", page: 1, grounded: true }
            : { key, state: "present", text: "seen", value: "seen", page: 1, grounded: true },
  );
  const extraction = randomUUID();
  return {
    invoice_number: `SL-${extraction.slice(-5)}`,
    billing_party: "Sample",
    billed_party: "Buyer",
    currency: "USD",
    invoice_date: "2026-02-25",
    due_date: null,
    page_count: 1,
    unresolved: [],
    extraction_record: options.complete
      ? {
          extraction_policy: "extract-v1",
          extraction_id: extraction,
          page_set: { complete: true, pages: [1], pdf_page_count: 1, missing: [], duplicate: [], out_of_range: [] },
        }
      : null,
    element_conflicts: [],
    header_fields: {
      invoice_number: { page: 1, grounded: true },
      billing_party: { page: 1, grounded: true },
      billed_party: { page: 1, grounded: true },
      currency: { page: 1, grounded: true },
    },
    elements,
    lines: ["ln_1", "ln_2"].map((lineId, index) => ({
      line_id: lineId,
      container: containers[index],
      charge: "demurrage",
      charged_from: index === 0 ? "2026-02-13" : "2026-02-17",
      charged_to: index === 0 ? "2026-02-16" : "2026-02-20",
      days: 4,
      rate: "125.00",
      amount: "500.00",
      currency: "USD",
      grounded: true,
      container_page: 1,
      charge_page: 1,
      from_page: 1,
      to_page: 1,
      days_page: 1,
      rate_page: 1,
      amount_page: 1,
      field_grounded: { container: true, charge: true, charged_from: true, charged_to: true, days: true, rate: true, amount: true },
      occurrence_ids: null,
      predecessor_line_ids: null,
    })),
  };
}

async function storeInvoice(db: Client, where: { customerId: string; documentId: string }, options: { complete: boolean; containers?: [string, string] | undefined }): Promise<string> {
  const stored = await db.query<{ id: string }>(`SELECT store_extraction($1::jsonb) AS id`, [
    JSON.stringify({ ...readyPayload(options), customer_id: where.customerId, document_id: where.documentId }),
  ]);
  return required(stored.rows[0]?.id);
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

function inv(w: { invoices: string[] }, index: number): string {
  return required(w.invoices[index]);
}

function roleUrl(ownerUrl: string, user: string, password: string): string {
  const url = new URL(ownerUrl);
  url.username = user;
  url.password = password;
  return url.toString();
}

async function ensureRoles(url: string): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await queryIgnoringDuplicateRole(client, `CREATE ROLE dd_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    await queryIgnoringDuplicateRole(client, `CREATE ROLE dd_portal LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    await queryIgnoringDuplicateRole(client, `CREATE ROLE dd_portal_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    await queryIgnoringDuplicateRole(client, `CREATE ROLE dd_portal_lookup NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    await client.query(`GRANT dd_portal_reader TO CURRENT_USER`);
    await client.query(`GRANT dd_portal_lookup TO CURRENT_USER`);
  } finally {
    await client.end();
  }
}

async function dropDatabase(url: string): Promise<void> {
  const admin = new URL(url);
  const name = admin.pathname.slice(1);
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error("Test database name is not a simple identifier.");
  admin.pathname = "/postgres";
  const client = new Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    await client.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]);
    await client.query(`DROP DATABASE IF EXISTS ${name}`);
  } finally {
    await client.end();
  }
}

async function ensureDatabase(url: string): Promise<void> {
  const admin = new URL(url);
  const name = admin.pathname.slice(1);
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

