import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ELEMENT_KEYS } from "dd-core";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadPortalContainer, loadPortalContainers, resolvePortalCustomer, type PortalAccount } from "portal";
import { linkFinding, transitionFinding } from "../finding-status";
import { readManualFile, saveManualValues, startManualEntry } from "../manual-entry";
import { recordPublication } from "../publish";
import type { ReviewCommand } from "../review-actions";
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
const B = "CBLU2201874";

type Party = "sample_line" | "cobalt_line" | "northbay_line";
type Spec = { party?: Party; containers?: [string, string] | undefined };
type World = { customerId: string; configId: string; account: PortalAccount; invoices: string[]; settingsVersion: number };

/**
 * P03 and P04 end to end: staff steps through the staff app's own functions, the portal's reads through
 * dd_portal and the five SECURITY DEFINER functions, and the pages built on the portal server.
 * Each invoice prints two lines of 500.00 (ln_1, ln_2) and a total of 2,050.00.
 */
describe("portal containers", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let portal: Client;
  let seq = 0;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_portal_containers_test";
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

  it("lists a container with invoices from two billers, totals per biller and counted() per invoice", async () => {
    const w = await world("two-billers", [{ party: "sample_line" }, { party: "cobalt_line" }]);
    const r3 = await status(w, inv(w, 0), "ln_1", "R3");
    const r4 = await status(w, inv(w, 0), "ln_1", "R4");
    const hidden = await status(w, inv(w, 1), "ln_2", "R5");
    for (const id of [r3, r4]) await validate(w, id);
    await run(w, [
      { invoiceId: inv(w, 0), statusId: r3, amount: "300.00", rule: "R3" },
      { invoiceId: inv(w, 0), statusId: r4, amount: "40.00", rule: "R4" },
      // Never validated, so it is in no status, line or total.
      { invoiceId: inv(w, 1), statusId: hidden, amount: "450.00", rule: "R5", lines: ["ln_2"] },
    ]);
    const list = await loadPortalContainers(w.account);
    expect(list.rows).toHaveLength(1);
    const row = required(list.rows[0]);
    expect(row.container).toBe(A);
    expect(row.billed.carrier.amounts).toEqual([{ currency: "USD", amount: "2050.00" }]);
    expect(row.billed.terminal.amounts).toEqual([{ currency: "USD", amount: "2050.00" }]);
    // max(300, 40) on the one line: counted() once, never 340 and never the unvalidated 450.
    expect(row.validated).toEqual([{ currency: "USD", amount: "300.00", invoices: 1, changed: 0, pending: 0 }]);
    expect(row.status.primary).toBe("With findings");
    const record = required(await loadPortalContainer(w.account, A));
    expect(record.charges).toHaveLength(4);
    expect(new Set(record.charges.map((charge) => charge.invoiceId))).toEqual(new Set(w.invoices));
    expect(record.charges.filter((charge) => charge.statuses.includes("Validated"))).toHaveLength(1);
    expect(JSON.stringify(record)).not.toMatch(/"(340|450)\.00"/);
    expect(record.lineDates.map((entry) => entry.date)).toEqual(["2026-02-13", "2026-02-13", "2026-02-17", "2026-02-17"]);
  });

  it("adds no whole-invoice money from an invoice that covers two containers", async () => {
    const w = await world("two-containers", [{ containers: [A, B] }]);
    const id = await status(w, inv(w, 0), "ln_1");
    await validate(w, id);
    await run(w, [{ invoiceId: inv(w, 0), statusId: id, amount: "100.00" }]);
    const list = await loadPortalContainers(w.account);
    expect(list.rows.map((row) => row.container).sort()).toEqual([A, B].sort());
    for (const row of list.rows) {
      expect(row.billed.carrier).toEqual({ amounts: [], leftOut: 1 });
      expect(row.validated).toEqual([]);
    }
    const a = required(await loadPortalContainer(w.account, A));
    expect(a.charges.map((charge) => charge.invoiceId)).toEqual([inv(w, 0)]);
    expect(a.charges[0]?.statuses).toEqual(["Validated"]);
    const b = required(await loadPortalContainer(w.account, B));
    expect(b.charges[0]?.statuses).toEqual([]);
    expect(b.findings).toEqual([]);
  });

  it("never shows a replaced original; a set-aside invoice is Not audited, on no container, in nothing", async () => {
    const w = await world("h4", []);
    const original = await storeInvoice(app, { customerId: w.customerId, documentId: await newDocument(w) }, { complete: false });
    const replacement = await replace(w, original);
    await approveInvoice(w, replacement, "sample_line");
    const aside = await storeInvoice(app, { customerId: w.customerId, documentId: await newDocument(w) }, { complete: false });
    await app.query(`SELECT set_invoice_aside($1, $2, $3, $4, $5)`, [w.customerId, aside, "Pages 2 and 3 are unreadable.", ADA.sub, ADA.name]);
    const list = await loadPortalContainers(w.account);
    expect(list.notAudited).toBe(1);
    expect(list.rows.map((row) => [row.container, row.invoices])).toEqual([[A, 1]]);
    const record = required(await loadPortalContainer(w.account, A));
    expect(record.invoices.map((invoice) => invoice.id)).toEqual([replacement]);
    expect(JSON.stringify(record)).not.toContain(original);
    expect(JSON.stringify(record)).not.toContain(aside);
    for (const fn of ["portal_container_lines", "portal_container_facts", "portal_container_findings"]) {
      const ids = (await asPortal(w, `SELECT DISTINCT invoice_id::text AS id FROM ${fn}($1)`)).map((row) => row.id);
      expect(ids).not.toContain(original);
      expect(ids).not.toContain(aside);
    }
  });

  it("hides unsent Validated amounts once checks are stale, and keeps sent disputes and recoveries", async () => {
    const w = await world("stale", [{}, {}]);
    const sent = await sentFinding(w, inv(w, 0), "ln_1", "200.00");
    const open = await status(w, inv(w, 1), "ln_2");
    await validate(w, open);
    await run(w, [
      { invoiceId: inv(w, 0), statusId: sent, amount: "200.00" },
      { invoiceId: inv(w, 1), statusId: open, amount: "70.00", lines: ["ln_2"] },
    ]);
    await owner.query(`UPDATE "Customer" SET eligibility_revision = eligibility_revision + 1 WHERE id = $1`, [w.customerId]);
    const row = required((await loadPortalContainers(w.account)).rows[0]);
    expect(row.validated).toEqual([]);
    expect(row.status.primary).toBe("In dispute");
    expect(row.status.others).toContainEqual({ label: "Being checked", count: 2 });
    const record = required(await loadPortalContainer(w.account, A));
    expect(record.dispute).toEqual([{ currency: "USD", amount: "200.00", invoices: 1, changed: 0, pending: 0 }]);
    expect(JSON.stringify(record)).not.toContain('"70.00"');
  });

  it("does not expose unapproved container values or move a past recovery after a correction", async () => {
    const w = await world("corrected", [{}]);
    const paid = await sentFinding(w, inv(w, 0), "ln_1", "90.00");
    await accept(w, paid, "90.00");
    await ledger(w, paid, "refund_confirmed", "90.00");
    expect(required(await loadPortalContainer(w.account, A)).recovered).toEqual([{ currency: "USD", amount: "90.00" }]);
    // Staff corrects both lines to another container. The approval clears; nothing is approved again.
    await app.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [
      w.customerId,
      JSON.stringify({
        actor: ADA.name,
        reviewer_sub: ADA.sub,
        expected: [{ invoice_id: inv(w, 0), review_revision: Number(await revision(inv(w, 0))) }],
        updates: ["ln_1", "ln_2"].map((line) => ({ invoice_id: inv(w, 0), line_id: line, verification: "correct", container: B, container_page: 1 })),
      }),
    ]);
    const list = await loadPortalContainers(w.account);
    expect(list.rows).toEqual([]);
    expect(list.unplaced).toBe(1);
    expect(await loadPortalContainer(w.account, B)).toBeNull();
    expect(await loadPortalContainer(w.account, A)).toBeNull();
    for (const fn of ["portal_container_lines", "portal_container_facts"]) {
      expect(await asPortal(w, `SELECT * FROM ${fn}($1)`)).toEqual([]);
    }
    // The finding itself stays visible, with no line to hang on.
    const findings = await asPortal(w, `SELECT status, line_ids FROM portal_container_findings($1)`);
    expect(findings).toEqual([{ status: "Recovered", line_ids: null }]);
  });

  it("keeps accepted and recovered money off the new container after a correction and reapproval", async () => {
    const w = await world("reapproved", [{}]);
    const paid = await sentFinding(w, inv(w, 0), "ln_1", "90.00");
    await accept(w, paid, "90.00");
    await ledger(w, paid, "refund_confirmed", "90.00");
    const agreed = await sentFinding(w, inv(w, 0), "ln_2", "50.00");
    await accept(w, agreed, "50.00");
    const before = required(await loadPortalContainer(w.account, A));
    expect(before.recovered).toEqual([{ currency: "USD", amount: "90.00" }]);
    expect(before.accepted).toEqual({ findings: 1, outstanding: [{ currency: "USD", amount: "50.00" }] });
    expect(before.historyLeftOut).toBe(0);
    // Staff corrects both lines to B, and the invoice is approved again at the new revision.
    await app.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [
      w.customerId,
      JSON.stringify({
        actor: ADA.name,
        reviewer_sub: ADA.sub,
        expected: [{ invoice_id: inv(w, 0), review_revision: Number(await revision(inv(w, 0))) }],
        updates: ["ln_1", "ln_2"].map((line) => ({ invoice_id: inv(w, 0), line_id: line, verification: "correct", container: B, container_page: 1 })),
      }),
    ]);
    await approveInvoice(w, inv(w, 0), "sample_line");
    expect(await loadPortalContainer(w.account, A)).toBeNull();
    const after = required(await loadPortalContainer(w.account, B));
    expect(after.invoices.map((invoice) => invoice.shared)).toEqual([false]);
    // The past money was found on A's lines; it is not moved to B, and B says so.
    expect(after.recovered).toEqual([]);
    expect(after.accepted).toEqual({ findings: 0, outstanding: [] });
    expect(after.historyLeftOut).toBe(1);
    // The findings stay on the invoice, as found on an earlier version.
    expect(after.findings.flatMap((group) => group.earlier.map((finding) => finding.status)).sort()).toEqual(["Accepted", "Recovered"]);
    expect((await loadPortalContainers(w.account)).rows.map((row) => row.container)).toEqual([B]);
  });

  it("reads one snapshot, so a review correction that commits meanwhile can't mix revisions", async () => {
    const w = await world("snapshot", [{}]);
    await portal.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    try {
      await portal.query("SELECT set_config('app.customer_id', $1, true)", [w.customerId]);
      const read = async () => [
        (await portal.query(`SELECT * FROM portal_container_lines($1)`, [subOf(w)])).rows,
        (await portal.query(`SELECT * FROM portal_container_facts($1)`, [subOf(w)])).rows,
        (await portal.query(`SELECT invoice_id, review_revision FROM portal_overview($1)`, [subOf(w)])).rows,
      ];
      const before = await read();
      expect(before[0]).toHaveLength(2);
      await correctParty(w, inv(w, 0), "cobalt_line");
      expect(await read()).toEqual(before);
    } finally {
      await portal.query("ROLLBACK");
    }
    expect((await loadPortalContainers(w.account)).rows).toEqual([]);
  });

  it("treats an approved manual-entry invoice exactly like a read one", async () => {
    const w = await world("manual", [{}]);
    const manual = await manualInvoice(w);
    const list = await loadPortalContainers(w.account);
    expect(list.rows.map((row) => row.container)).toEqual([A]);
    const record = required(await loadPortalContainer(w.account, A));
    expect(record.invoices.map((invoice) => invoice.id).sort()).toEqual([inv(w, 0), manual].sort());
    expect(record.billed).toEqual([{ currency: "USD", amount: "3150.00" }]);
    expect(record.charges.filter((charge) => charge.invoiceId === manual).map((charge) => charge.amount)).toEqual(["1100.00"]);
    // Before approval the shell (currency XXX, empty header) never reaches the portal.
    const unapproved = await asPortal(w, `SELECT DISTINCT currency FROM portal_container_lines($1)`);
    expect(unapproved).toEqual([{ currency: "USD" }]);
  });

  it("refuses another customer's sub and a signed-out call, and grants dd_portal EXECUTE only", async () => {
    const a = await world("cross-a", [{}]);
    const b = await world("cross-b", [{}]);
    await expectDenied(loadPortalContainers({ ...a.account, sub: subOf(b) }));
    await expectDenied(loadPortalContainer({ ...a.account, sub: subOf(b) }, A));
    await expectDenied(loadPortalContainers({ ...a.account, sub: "not-a-user" }));
    await expect(loadPortalContainers({ ...a.account, sub: " " })).rejects.toThrow("The portal session has no sub.");
    for (const fn of ["portal_container_lines", "portal_container_facts", "portal_container_findings"]) {
      // No customer on the transaction, then a blank sub.
      await expectDenied(portal.query(`SELECT * FROM ${fn}($1)`, [subOf(a)]));
      await portal.query("BEGIN");
      await portal.query("SELECT set_config('app.customer_id', $1, true)", [a.customerId]);
      await expectDenied(portal.query(`SELECT * FROM ${fn}($1)`, [""]));
      await portal.query("ROLLBACK");
    }
    await expectDenied(portal.query(`SELECT portal_container_invoice_ok($1::uuid, $1::uuid)`, [a.customerId]));
    const owners = await owner.query<{ name: string; owner: string; definer: boolean; portal: boolean; path: string[] | null }>(
      `SELECT p.proname AS name, r.rolname AS owner, p.prosecdef AS definer, has_function_privilege('dd_portal', p.oid, 'EXECUTE') AS portal,
              p.proconfig AS path
       FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner WHERE p.proname LIKE 'portal_container%' ORDER BY p.proname`,
    );
    expect(owners.rows).toEqual([
      { name: "portal_container_facts", owner: "dd_portal_reader", definer: true, portal: true, path: ["search_path=pg_catalog, public"] },
      { name: "portal_container_findings", owner: "dd_portal_reader", definer: true, portal: true, path: ["search_path=pg_catalog, public"] },
      { name: "portal_container_invoice_ok", owner: "dd_portal_reader", definer: false, portal: false, path: ["search_path=pg_catalog, public"] },
      { name: "portal_container_lines", owner: "dd_portal_reader", definer: true, portal: true, path: ["search_path=pg_catalog, public"] },
    ]);
    // A's container through B's session is not B's.
    expect(await loadPortalContainer(b.account, A)).not.toBeNull();
    const bLines = await asPortal(b, `SELECT DISTINCT invoice_id::text AS id FROM portal_container_lines($1)`);
    expect(bLines.map((row) => row.id)).toEqual([inv(b, 0)]);
  });

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  async function world(name: string, specs: Spec[] = [{}]): Promise<World> {
    seq += 1;
    const configId = `containers_${seq}`;
    const customer = await owner.query<{ id: string }>(`INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`, [
      configId,
      `Containers ${name}`,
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

  /** H4's own path: queue a re-read of an incomplete invoice, lease the run, and store a complete read. */
  async function replace(w: World, original: string): Promise<string> {
    const queued = await app.query<{ id: string }>(`SELECT queue_reread($1::uuid, $2::uuid, 'cli:test') AS id`, [w.customerId, original]);
    const runId = required(queued.rows[0]?.id);
    const token = randomUUID();
    await owner.query(`UPDATE "ProcessingRun" SET attempts = attempts + 1, lease_token = $2, leased_at = now() WHERE id = $1`, [runId, token]);
    const stored = await app.query<{ id: string | null }>(
      `SELECT complete_reread($1::uuid, $2::uuid, $3::jsonb, '[{"page":1,"status":"ok","ungrounded":[]}]'::jsonb, 'm', 'p', 's') AS id`,
      [runId, token, JSON.stringify(readyPayload({ complete: true }))],
    );
    return required(stored.rows[0]?.id);
  }

  /** The manual-entry path for a no-text scan: typed header, every element, one line, then approval. */
  async function manualInvoice(w: World): Promise<string> {
    const documentId = await newDocument(w);
    await owner.query(
      `INSERT INTO "ProcessingRun" (customer_id, document_id, kind, finished_at, attempts, page_records) VALUES ($1, $2, 'extract', now(), 1, $3::jsonb)`,
      [w.customerId, documentId, JSON.stringify([1, 2].map((page) => ({ page, status: "no_text_layer", reason: "The page has no text layer.", ungrounded: [] })))],
    );
    const file = await readManualFile(sqlOf(app), documentId);
    if (file?.kind !== "eligible") throw new Error("not eligible");
    const started = await startManualEntry(sqlOf(app), {
      documentId,
      runId: file.source.runId,
      stamp: file.source.stamp,
      header: {
        invoice_number: { value: "SYN-2001", page: 1 },
        billing_party: { value: "Sample Line Logistics", page: 1 },
        billed_party: { value: "Harbor Home Goods", page: 1 },
        currency: { value: "USD", page: 1 },
      },
      reviewer: ADA,
    });
    if (!started.ok) throw new Error(started.message);
    const invoiceId = started.invoiceId;
    const save = async (commands: ReviewCommand[]) =>
      expect(await saveManualValues(sqlOf(app), { invoiceId, expectedRevision: Number(await revision(invoiceId)), commands, reviewer: ADA })).toEqual({ ok: true });
    const typed: Record<string, string> = { bl_number: "SYN-BL-2001", container_number: A, invoice_date: "2026-04-08", total_due: "1,100.00" };
    await save(
      ELEMENT_KEYS.filter((key) => key !== "earliest_return_date").map((key): ReviewCommand => {
        const text = typed[key];
        return text === undefined ? { kind: "element", key, action: "confirm_absent" } : { kind: "element", key, action: "mark_present", text, page: 1 };
      }),
    );
    await save([
      {
        kind: "add_line",
        fields: {
          container: { value: A, page: 2 },
          charge: { value: "demurrage", page: 2 },
          charged_from: { value: "2026-02-20", page: 2 },
          charged_to: { value: "2026-03-02", page: 2 },
          days: { value: "11", page: 2 },
          rate: { value: "100.00", page: 2 },
          amount: { value: "1100.00", page: 2 },
        },
      },
    ]);
    // Not approved yet: nothing of it reaches the portal.
    expect((await asPortal(w, `SELECT invoice_id::text AS id FROM portal_container_lines($1)`)).map((row) => row.id)).not.toContain(invoiceId);
    for (const page of [1, 2]) await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, $4)`, [w.customerId, invoiceId, ADA.sub, page]);
    await correctParty(w, invoiceId, "sample_line", true);
    await app.query(`SELECT approve_invoice($1::uuid, $2::uuid, $3, $4, $5::bigint, $6, $7::integer)`, [
      w.customerId,
      invoiceId,
      ADA.sub,
      ADA.name,
      await revision(invoiceId),
      "sample_line",
      w.settingsVersion,
    ]);
    return invoiceId;
  }

  function subOf(w: World): string {
    return `sub-${w.configId}`;
  }

  async function asPortal(w: World, text: string): Promise<Record<string, unknown>[]> {
    await portal.query("BEGIN");
    try {
      await portal.query("SELECT set_config('app.customer_id', $1, true)", [w.customerId]);
      return (await portal.query(text, [subOf(w)])).rows;
    } finally {
      await portal.query("ROLLBACK");
    }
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

  async function accept(w: World, statusId: string, agreedAmount: string): Promise<void> {
    const row = await owner.query<{ id: string }>(`SELECT id FROM "FindingSubmission" WHERE finding_status_id = $1 ORDER BY sent_at DESC, id DESC LIMIT 1`, [statusId]);
    await transitionFinding(sqlOf(app), {
      customerId: w.customerId,
      findingStatusId: statusId,
      step: { to: "accepted", actor: "Ada", sub: ADA.sub, findingSubmissionId: required(row.rows[0]?.id), replyRef: `reply-${randomUUID()}`, agreedAmount },
    });
  }

  async function ledger(w: World, statusId: string, kind: string, amount: string): Promise<void> {
    await app.query(`SELECT record_ledger_entry($1, $2, $3, $4::numeric, $5, $6, $7, $8)`, [w.customerId, statusId, kind, amount, "USD", `proof-${randomUUID()}`, ADA.sub, ADA.name]);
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
