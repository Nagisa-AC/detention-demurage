import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ELEMENT_KEYS } from "dd-core";
import { Client } from "pg";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadPortalOverview, loadPortalWorkspace, resolvePortalCustomer, withPortalMoney, type PortalAccount, type PortalOverview } from "portal";
import { OverviewView } from "../../../dd-portal/src/overview-view";
import { linkFinding, transitionFinding } from "../finding-status";
import { recordPublication } from "../publish";
import { recordApproval, recordBillingParty, type ReviewSql } from "../review-data";
import { insertSettingsVersion } from "../settings";
import { TEST_DELIVERY } from "../test-delivery";
import { sendByHandForTest } from "../test-send";
import { appDatabaseUrl, testDatabaseUrl } from "./guard";
import { earlierInvoice, testDayAmounts } from "./test-days";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./test-role";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ADA = { name: "Ada", sub: "sub-ada" };

type Party = "sample_line" | "cobalt_line" | "northbay_line";
type Spec = { currency?: string; party?: Party };
type World = { customerId: string; configId: string; account: PortalAccount; invoices: string[]; settingsVersion: number };
type Seed = {
  invoiceId: string;
  statusId: string;
  amount: string;
  rule?: string;
  lines?: string[];
  total?: boolean;
  currency?: string;
  convention?: "day0" | "day1";
  /** The day record behind an R3 or R5 amount. */
  days?: { day: string; amount: string }[];
};
type RunOptions = { publish?: boolean; hold?: { reasons: Record<string, unknown>[]; ceiling: string } };

/**
 * The Overview's totals, end to end: staff steps through the staff app's own functions, the portal's
 * reads through dd_portal, and every total through dd-core's counted() on the portal server.
 * Each invoice prints two lines of 500.00 (ln_1, ln_2) and a total of 2,050.00.
 */
describe("portal overview totals", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let portal: Client;
  let seq = 0;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_portal_overview_test";
    ownerUrl = base.toString();
    await dropDatabase(ownerUrl);
    await ensureDatabase(ownerUrl);
    await ensureRoles(ownerUrl);
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: webRoot,
      env: { ...process.env, DATABASE_URL: ownerUrl },
      stdio: "inherit",
    });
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

  // -------------------------------------------------------------------------
  // The owner's eight
  // -------------------------------------------------------------------------

  it("counts overlapping R1 + R2 and R3 + R4 once, in Validated and in Under dispute", async () => {
    const w = await world("overlap", [{}, {}]);
    const r1 = await status(w, inv(w, 0), "whole", "R1");
    const r2 = await status(w, inv(w, 0), "whole", "R2");
    const r3 = await status(w, inv(w, 1), "ln_1", "R3");
    const r4 = await status(w, inv(w, 1), "ln_1", "R4");
    for (const id of [r1, r2, r3, r4]) await validate(w, id);
    const runId = await run(w, [
      { invoiceId: inv(w, 0), statusId: r1, amount: "111.00", rule: "R1", lines: [], total: true },
      { invoiceId: inv(w, 0), statusId: r2, amount: "222.00", rule: "R2", lines: [], total: true },
      { invoiceId: inv(w, 1), statusId: r3, amount: "300.00", rule: "R3", lines: ["ln_1"] },
      { invoiceId: inv(w, 1), statusId: r4, amount: "40.00", rule: "R4", lines: ["ln_1"] },
    ]);
    let overview = await overviewOf(w);
    // max(111, 222) on the first invoice, max(300, 40) on the second. A raw sum would be 673.00.
    expect(overview.validated).toEqual([stage("USD", "522.00", 1 + 1)]);

    for (const id of [r1, r2]) {
      await approve(w, id, runId);
      await send(w, id);
    }
    overview = await overviewOf(w);
    expect(overview.dispute).toEqual([stage("USD", "222.00", 1)]);
    expect(overview.validated).toEqual([stage("USD", "300.00", 1)]);
    expect(JSON.stringify(overview)).not.toMatch(/"(333|673|340)\.00"/);
  });

  it("never lets an unvalidated finding contribute", async () => {
    const w = await world("unvalidated", [{}, {}]);
    const shown = await status(w, inv(w, 0), "ln_1");
    const hidden = await status(w, inv(w, 0), "ln_2", "R5");
    await validate(w, shown);
    await run(w, [
      { invoiceId: inv(w, 0), statusId: shown, amount: "100.00" },
      { invoiceId: inv(w, 0), statusId: hidden, amount: "250.00", rule: "R5", lines: ["ln_2"] },
    ]);
    const overview = await overviewOf(w);
    expect(overview.validated).toEqual([stage("USD", "100.00", 1)]);
    expect(JSON.stringify(overview)).not.toContain("350.00");
  });

  it("hides unsent Validated amounts once checks are stale, and keeps sent and recovered", async () => {
    const w = await world("stale", [{}, {}]);
    const sent = await sentFinding(w, inv(w, 0), "ln_1", "200.00");
    const paid = await sentFinding(w, inv(w, 1), "ln_1", "90.00");
    await accept(w, paid, "90.00");
    await ledger(w, paid, "refund_confirmed", "90.00");
    const open = await status(w, inv(w, 1), "ln_2");
    await validate(w, open);
    await run(w, [
      { invoiceId: inv(w, 0), statusId: sent, amount: "200.00" },
      { invoiceId: inv(w, 1), statusId: paid, amount: "90.00" },
      { invoiceId: inv(w, 1), statusId: open, amount: "70.00", lines: ["ln_2"] },
    ]);
    expect((await overviewOf(w)).validated).toEqual([stage("USD", "70.00", 1)]);

    await owner.query(`UPDATE "Customer" SET eligibility_revision = eligibility_revision + 1 WHERE id = $1`, [w.customerId]);
    const stale = await overviewOf(w);
    expect(stale.validated).toEqual([]);
    expect(stale.checking).toBe(2);
    expect(stale.dispute).toEqual([stage("USD", "200.00", 1)]);
    expect(stale.realized).toEqual([{ currency: "USD", amount: "90.00" }]);
    const page = render(w, stale);
    expect(page).toContain("2 invoices are still being checked.");
    expect(page).not.toContain("70.00");
  });

  it("matches Realized to the ledger after a reversal, per currency", async () => {
    const w = await world("ledger", [{}, { currency: "EUR" }]);
    const usd = await status(w, inv(w, 0), "ln_1");
    const eur = await status(w, inv(w, 1), "ln_1");
    for (const id of [usd, eur]) await validate(w, id);
    const runId = await run(w, [
      { invoiceId: inv(w, 0), statusId: usd, amount: "100.00" },
      { invoiceId: inv(w, 1), statusId: eur, amount: "80.00", currency: "EUR" },
    ]);
    for (const id of [usd, eur]) {
      await approve(w, id, runId);
      await send(w, id);
    }
    await accept(w, usd, "100.00");
    await accept(w, eur, "80.00");
    const refund = await ledger(w, usd, "refund_confirmed", "60.00");
    await ledger(w, usd, "credit_issued", "40.00");
    await reverse(w, usd, refund, "25.00");
    await ledger(w, eur, "credit_issued", "30.00", "EUR");
    const overview = await overviewOf(w);
    expect(overview.realized).toEqual([
      { currency: "USD", amount: "75.00" },
      { currency: "EUR", amount: "30.00" },
    ]);
    const staff = await owner.query<{ usd: string; eur: string }>(
      `SELECT finding_realized_net($1, $2)::text AS usd, finding_realized_net($1, $3)::text AS eur`,
      [w.customerId, usd, eur],
    );
    expect(staff.rows[0]).toEqual({ usd: "75.00", eur: "30.00" });
    const headline = render(w, overview);
    // Each currency by itself, never added: the "Confirmed savings" figure.
    expect(headline).toContain('<dt>Confirmed savings</dt><dd class="w-amount w-green w-words">$75 · EUR 30</dd><dd>Backed by proof</dd>');
  });

  it("never shows a replaced original in any list, detail, finding or total; the replacement shows", async () => {
    const w = await world("replaced");
    const documentId = await newDocument(w);
    const original = await storeInvoice(app, { customerId: w.customerId, documentId }, "USD", { complete: false });
    const replacement = await replace(w, original);
    await approveInvoice(w, replacement, "sample_line");
    const finding = await status(w, replacement, "ln_1");
    await validate(w, finding);
    await run(w, [{ invoiceId: replacement, statusId: finding, amount: "100.00" }]);

    const listed = await withPortalMoney(w.account, async (reads) => ({
      invoices: (await reads.invoices()).map((row) => row.invoice_id),
      original: await reads.invoice(original),
      findings: await reads.findings(original),
    }));
    expect(listed.invoices).toContain(replacement);
    expect(listed.invoices).not.toContain(original);
    expect(listed.original).toBeNull();
    expect(listed.findings).toEqual([]);
    const rows = await overviewRows(w);
    expect(rows.map((row) => row.invoice_id)).not.toContain(original);
    expect((await overviewOf(w)).validated).toEqual([stage("USD", "100.00", 1)]);
  });

  it("shows a set-aside invoice as Not audited with its reason, and counts it in nothing", async () => {
    const w = await world("aside");
    const documentId = await newDocument(w);
    const aside = await storeInvoice(app, { customerId: w.customerId, documentId }, "USD", { complete: false });
    await app.query(`SELECT set_invoice_aside($1, $2, $3, $4, $5)`, [w.customerId, aside, "Pages 2 and 3 are unreadable.", ADA.sub, ADA.name]);
    const finding = await status(w, inv(w, 0), "ln_1");
    await validate(w, finding);
    await run(w, [{ invoiceId: inv(w, 0), statusId: finding, amount: "100.00" }]);

    const shown = await withPortalMoney(w.account, async (reads) => ({ list: await reads.invoices(), one: await reads.invoice(aside) }));
    const row = shown.list.find((item) => item.invoice_id === aside);
    expect(row).toMatchObject({ status: "Not audited", aside_reason: "Pages 2 and 3 are unreadable.", billed: null });
    expect(shown.one).toMatchObject({ status: "Not audited", aside_reason: "Pages 2 and 3 are unreadable." });
    expect(JSON.stringify(shown)).not.toContain(ADA.name);
    expect(JSON.stringify(shown)).not.toContain("No issues found");
    const overview = await overviewOf(w);
    expect(overview.validated).toEqual([stage("USD", "100.00", 1)]);
    expect(overview.billerTypes[0]?.total.billed).toBe("2050.00");
    const asideRow = (await overviewRows(w)).find((item) => item.invoice_id === aside);
    expect(asideRow).toMatchObject({ status: "Not audited", billed: null, findings: [], lines: null, total_due: null });
  });

  it("keeps currencies apart in every total and never adds them", async () => {
    const w = await world("currencies", [{}, { currency: "EUR" }, { currency: "EUR" }]);
    const ids = [];
    for (const [index, line] of [[0, "ln_1"], [1, "ln_1"], [2, "ln_2"]] as const) {
      const id = await status(w, inv(w, index), line);
      await validate(w, id);
      ids.push(id);
    }
    await run(w, [
      { invoiceId: inv(w, 0), statusId: required(ids[0]), amount: "100.00" },
      { invoiceId: inv(w, 1), statusId: required(ids[1]), amount: "30.00", currency: "EUR" },
      { invoiceId: inv(w, 2), statusId: required(ids[2]), amount: "45.00", currency: "EUR", lines: ["ln_2"] },
    ]);
    const overview = await overviewOf(w);
    expect(overview.validated).toEqual([stage("USD", "100.00", 1), stage("EUR", "75.00", 2)]);
    expect(overview.billerTypes.map((table) => [table.currency, table.total.billed, table.total.validated.amount])).toEqual([
      ["USD", "2050.00", "100.00"],
      ["EUR", "4100.00", "75.00"],
    ]);
    expect(JSON.stringify(overview)).not.toContain("175.00");
  });

  it("refuses another customer's sub and a signed-out call", async () => {
    const a = await world("cross-a");
    const b = await world("cross-b");
    // B's sub on A's transaction, an unknown sub, a blank sub, and no customer on the transaction.
    await expectDenied(loadPortalOverview({ ...a.account, sub: subOf(b) }));
    await expectDenied(loadPortalOverview({ ...a.account, sub: "not-a-user" }));
    await expect(loadPortalOverview({ ...a.account, sub: " " })).rejects.toThrow("The portal session has no sub.");
    await expectDenied(portal.query(`SELECT * FROM portal_overview($1)`, [subOf(a)]));
    await portal.query("BEGIN");
    await portal.query("SELECT set_config('app.customer_id', $1, true)", [a.customerId]);
    await expectDenied(portal.query(`SELECT * FROM portal_overview($1)`, [""]));
    await portal.query("ROLLBACK");
    // dd_portal can call the function, never the tables behind it.
    for (const table of ["InvoiceReread", "InvoiceSetAside", "ChargeLine", "ElementValue"]) {
      await expectDenied(portal.query(`SELECT 1 FROM "${table}" LIMIT 1`));
    }
    const owners = await owner.query<{ owner: string; definer: boolean; portal: boolean }>(
      `SELECT r.rolname AS owner, p.prosecdef AS definer, has_function_privilege('dd_portal', p.oid, 'EXECUTE') AS portal
       FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner WHERE p.proname = 'portal_overview'`,
    );
    expect(owners.rows).toEqual([{ owner: "dd_portal_reader", definer: true, portal: true }]);
  });

  // -------------------------------------------------------------------------
  // The seven added with the plan
  // -------------------------------------------------------------------------

  it("does not combine findings from incompatible runs or conventions", async () => {
    // Runs: A is sent from the first run. The second run finds A at a new amount (not sent again) and B.
    const w = await world("runs");
    const a = await status(w, inv(w, 0), "ln_1");
    const b = await status(w, inv(w, 0), "ln_2");
    await validate(w, a);
    await validate(w, b);
    const first = await run(w, [{ invoiceId: inv(w, 0), statusId: a, amount: "100.00" }]);
    await approve(w, a, first);
    await send(w, a);
    const second = await run(w, [
      { invoiceId: inv(w, 0), statusId: a, amount: "90.00" },
      { invoiceId: inv(w, 0), statusId: b, amount: "50.00", lines: ["ln_2"] },
    ]);
    await approve(w, b, second);
    await send(w, b);
    const overview = await overviewOf(w);
    expect(overview.dispute).toEqual([{ currency: "USD", amount: "0.00", invoices: 0, changed: 0, pending: 1 }]);

    // Conventions: two findings sent from one run, one under day0 and one under day1.
    const c = await world("conventions");
    const day1 = await status(c, inv(c, 0), "ln_1");
    const day0 = await status(c, inv(c, 0), "ln_2");
    await validate(c, day1);
    await validate(c, day0);
    const runId = await run(c, [
      { invoiceId: inv(c, 0), statusId: day1, amount: "100.00" },
      { invoiceId: inv(c, 0), statusId: day0, amount: "50.00", lines: ["ln_2"], convention: "day0" },
    ]);
    await approve(c, day1, runId);
    await approve(c, day0, runId, "day0");
    await send(c, day1);
    await send(c, day0);
    expect((await overviewOf(c)).dispute).toEqual([{ currency: "USD", amount: "0.00", invoices: 0, changed: 0, pending: 1 }]);
  });

  it("does not double-count overlapping grouped R3 findings from different runs", async () => {
    const w = await world("r3-groups");
    const wide = await status(w, inv(w, 0), "ln_1+ln_2");
    const narrow = await status(w, inv(w, 0), "ln_2");
    await validate(w, wide);
    await validate(w, narrow);
    const first = await run(w, [{ invoiceId: inv(w, 0), statusId: wide, amount: "600.00", lines: ["ln_1", "ln_2"] }]);
    await approve(w, wide, first);
    await send(w, wide);
    const second = await run(w, [{ invoiceId: inv(w, 0), statusId: narrow, amount: "400.00", lines: ["ln_2"] }]);
    await approve(w, narrow, second);
    await send(w, narrow);
    const overview = await overviewOf(w);
    // 600 + 400 would count ln_2 twice. The two runs can't be combined, so the invoice is left out and said so.
    expect(overview.dispute).toEqual([{ currency: "USD", amount: "0.00", invoices: 0, changed: 0, pending: 1 }]);
    expect(JSON.stringify(overview)).not.toContain("1000.00");
    expect(render(w, overview)).toContain(UNKNOWN_WITH_CARRIER);
    expect(render(w, overview)).toContain("1 amount is being confirmed.");
  });

  it("discloses an incomplete total and never shows it as $0", async () => {
    const w = await world("incomplete", [{}, {}]);
    const ok = await status(w, inv(w, 0), "ln_1");
    const waiting = await status(w, inv(w, 1), "ln_1");
    await validate(w, ok);
    await validate(w, waiting);
    const first = await run(w, [
      { invoiceId: inv(w, 0), statusId: ok, amount: "100.00" },
      { invoiceId: inv(w, 1), statusId: waiting, amount: "60.00" },
    ]);
    await approve(w, waiting, first);
    // A newer run changes the approved finding: its approval is Being reviewed, with no amount.
    await run(w, [
      { invoiceId: inv(w, 0), statusId: ok, amount: "100.00" },
      { invoiceId: inv(w, 1), statusId: waiting, amount: "55.00" },
    ]);
    const overview = await overviewOf(w);
    expect(overview.validated).toEqual([{ currency: "USD", amount: "100.00", invoices: 1, changed: 0, pending: 1 }]);
    const page = render(w, overview);
    // The Overview no longer totals unsent findings. Each invoice says its own on the Invoices list: one counted, one Unknown.
    expect(page).not.toContain("$100");
    expect((await loadPortalWorkspace(w.account, { containers: false })).invoices.map((invoice) => invoice.may_not_owe.kind).sort()).toEqual(["amount", "unknown"]);

    // Nothing can be established: "Amount being confirmed", never $0.
    const none = await world("incomplete-none");
    const only = await status(none, inv(none, 0), "ln_1");
    await validate(none, only);
    const runId = await run(none, [{ invoiceId: inv(none, 0), statusId: only, amount: "60.00" }]);
    await approve(none, only, runId);
    await run(none, [{ invoiceId: inv(none, 0), statusId: only, amount: "55.00" }]);
    const empty = await overviewOf(none);
    expect(empty.validated).toEqual([{ currency: "USD", amount: "0.00", invoices: 0, changed: 0, pending: 1 }]);
    const emptyPage = render(none, empty);
    expect(emptyPage).not.toMatch(/\$(55|60)/);
    expect((await loadPortalWorkspace(none.account, { containers: false })).invoices.map((invoice) => invoice.may_not_owe)).toEqual([{ kind: "unknown" }]);
  });

  it("keeps a sent dispute visible after an invoice correction, even when its total can't be established", async () => {
    const w = await world("corrected");
    const sent = await sentFinding(w, inv(w, 0), "ln_1", "150.00");
    expect((await overviewOf(w)).dispute).toEqual([stage("USD", "150.00", 1)]);
    // A correction after the send: the stored lines are no longer the ones the sent run read.
    expect(
      await recordBillingParty(sqlOf(app), {
        invoiceId: inv(w, 0),
        expectedRevision: Number(await revision(inv(w, 0))),
        partyId: "cobalt_line",
        actor: ADA.name,
        reviewerSub: ADA.sub,
        at: new Date().toISOString(),
        backfill: false,
      }),
    ).toEqual({ ok: true });
    const overview = await overviewOf(w);
    expect(overview.dispute).toEqual([{ currency: "USD", amount: "0.00", invoices: 0, changed: 1, pending: 0 }]);
    const findings = await withPortalMoney(w.account, (reads) => reads.findings(inv(w, 0)));
    expect(findings).toEqual([expect.objectContaining({ status: "Under dispute", amount: "150.00" })]);
    const page = render(w, overview);
    expect(page).toContain(UNKNOWN_WITH_CARRIER);
    expect(page).toContain("1 amount is being confirmed.");
    void sent;
  });

  it("keeps accepted, unrecovered findings out of Under dispute and Realized, and notes them", async () => {
    const w = await world("accepted", [{}, {}]);
    const one = await sentFinding(w, inv(w, 0), "ln_1", "100.00");
    await accept(w, one, "90.00");
    let overview = await overviewOf(w);
    expect(overview.dispute).toEqual([]);
    expect(overview.realized).toEqual([]);
    expect(overview.accepted).toEqual({ findings: 1, outstanding: [{ currency: "USD", amount: "90.00" }] });
    expect(render(w, overview)).toContain("$90 agreed by the carrier, still awaiting proof.");

    // Partly recovered: what is owed is kept apart from what came back.
    await ledger(w, one, "refund_confirmed", "30.00");
    overview = await overviewOf(w);
    expect(overview.accepted).toEqual({ findings: 1, outstanding: [{ currency: "USD", amount: "60.00" }] });
    expect(overview.realized).toEqual([{ currency: "USD", amount: "30.00" }]);

    // Two accepted findings on one invoice can overlap, so only a count is shown.
    const r1 = await status(w, inv(w, 1), "whole", "R1");
    const r2 = await status(w, inv(w, 1), "whole", "R2");
    await validate(w, r1);
    await validate(w, r2);
    const runId = await run(w, [
      { invoiceId: inv(w, 1), statusId: r1, amount: "300.00", rule: "R1", lines: [], total: true },
      { invoiceId: inv(w, 1), statusId: r2, amount: "300.00", rule: "R2", lines: [], total: true },
    ]);
    for (const id of [r1, r2]) {
      await approve(w, id, runId);
      await send(w, id);
      await accept(w, id, "300.00");
    }
    overview = await overviewOf(w);
    expect(overview.accepted).toEqual({ findings: 3, outstanding: null });
    const page = render(w, overview);
    expect(page).toContain("3 findings agreed by the carrier, still awaiting proof.");
    expect(page).not.toContain("660.00");
  });

  it("adds the biller-type Validated rows up exactly to the Validated bar", async () => {
    const w = await world("biller-types", [{ party: "sample_line" }, { party: "cobalt_line" }, { party: "northbay_line" }, { party: "sample_line" }]);
    const amounts = ["123.45", "67.89", "10.01", "0.65"];
    const seeds: Seed[] = [];
    for (const [index, amount] of amounts.entries()) {
      const id = await status(w, inv(w, index), "ln_1");
      await validate(w, id);
      seeds.push({ invoiceId: inv(w, index), statusId: id, amount });
    }
    await run(w, seeds);
    const overview = await overviewOf(w);
    expect(overview.validated).toEqual([stage("USD", "202.00", 4)]);
    const table = required(overview.billerTypes[0]);
    expect(table.rows.map((row) => [row.type, row.billed, row.validated.amount])).toEqual([
      ["carrier", "4100.00", "124.10"],
      ["terminal", "2050.00", "67.89"],
      ["drayage", "2050.00", "10.01"],
    ]);
    const sum = table.rows.reduce((cents, row) => cents + Number(row.validated.amount.replace(".", "")), 0);
    expect(sum).toBe(20200);
    expect(table.total.validated).toEqual(required(overview.validated[0]));
    const page = render(w, overview);
    // The Overview lists what each kind of biller charged; it no longer has a per-biller Validated table.
    expect(page).toContain("<dt>Trucker bills</dt>");
    expect(page).not.toMatch(/not audited/i);
  });

  it("reads one snapshot, so a review change that commits meanwhile can't mix inputs", async () => {
    const w = await world("snapshot");
    const id = await status(w, inv(w, 0), "ln_1");
    await validate(w, id);
    await run(w, [{ invoiceId: inv(w, 0), statusId: id, amount: "100.00" }]);
    await portal.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    try {
      await portal.query("SELECT set_config('app.customer_id', $1, true)", [w.customerId]);
      const before = await portal.query(`SELECT review_revision, lines, total_due, findings FROM portal_overview($1)`, [subOf(w)]);
      // A correction commits on another connection while the read is open.
      expect(
        await recordBillingParty(sqlOf(app), {
          invoiceId: inv(w, 0),
          expectedRevision: Number(await revision(inv(w, 0))),
          partyId: "cobalt_line",
          actor: ADA.name,
          reviewerSub: ADA.sub,
          at: new Date().toISOString(),
          backfill: false,
        }),
      ).toEqual({ ok: true });
      const during = await portal.query(`SELECT review_revision, lines, total_due, findings FROM portal_overview($1)`, [subOf(w)]);
      expect(during.rows).toEqual(before.rows);
    } finally {
      await portal.query("ROLLBACK");
    }
    // A fresh read sees the change as a whole: new revision, stale checks, nothing unsent counted.
    const after = await overviewOf(w);
    expect(after.validated).toEqual([]);
    expect(after.checking).toBe(1);
  });

  // -------------------------------------------------------------------------
  // money-v2: free time and an overlap on different days
  // -------------------------------------------------------------------------

  /** Free time through February 16 (500.00), and two of the four chargeable days also billed earlier (250.00). */
  async function bothFindings(w: World, options: RunOptions = {}): Promise<{ ids: [string, string]; runId: string }> {
    const day = (n: number, amount: string) => ({ day: `2026-02-${n}`, amount });
    const r3 = await linkFinding(sqlOf(app), { customerId: w.customerId, invoiceId: inv(w, 0), rule: "R3", ground: "billing_error", lineIds: ["ln_1", "ln_2"], evidence: [] });
    const r5 = await status(w, inv(w, 0), "ln_2", "R5");
    for (const id of [r3, r5]) await validate(w, id);
    const earlier = await earlierInvoice(owner, r5);
    const runId = await run(
      w,
      [
        {
          invoiceId: inv(w, 0),
          statusId: r3,
          amount: "500.00",
          lines: ["ln_1", "ln_2"],
          days: [...[13, 14, 15, 16].map((n) => day(n, "0.00")), ...[17, 18, 19, 20].map((n) => day(n, "125.00"))],
        },
        { invoiceId: inv(w, 0), statusId: r5, amount: "250.00", rule: "R5", lines: ["ln_2"], days: [19, 20].map((n) => ({ ...day(n, "125.00"), earlier_invoice_id: earlier })) },
      ],
      options,
    );
    return { ids: [r3, r5], runId };
  }

  it("counts the overlapping days beside free time, and keeps a dispute sent under money-v1 at the amount its email asked for", async () => {
    const w = await world("both-days", [{}, {}]);
    const { ids, runId } = await bothFindings(w);
    expect((await overviewOf(w)).validated).toEqual([stage("USD", "750.00", 1)]);
    for (const id of ids) {
      await approve(w, id, runId);
      await send(w, id);
    }
    expect((await overviewOf(w)).dispute).toEqual([stage("USD", "750.00", 1)]);
    // The same dispute as it was stored and sent before this change: no day records, no word on holds.
    await owner.query("BEGIN");
    await owner.query("SET LOCAL session_replication_role = replica");
    await owner.query(`UPDATE "Finding" SET day_amounts = NULL WHERE processing_run_id = $1`, [runId]);
    await owner.query(
      `UPDATE "ProcessingRun" SET page_records = jsonb_set(jsonb_set(page_records, '{money_policy}', '"money-v1"'),
         '{invoices,day1}', (SELECT jsonb_agg(item - 'hold') FROM jsonb_array_elements(page_records->'invoices'->'day1') item)) WHERE id = $1`,
      [runId],
    );
    await owner.query("COMMIT");
    expect((await overviewOf(w)).dispute).toEqual([stage("USD", "500.00", 1)]);
  });

  it("shows a held amount as pending, never as 0.00 counted", async () => {
    const pending = [{ currency: "USD", amount: "0.00", invoices: 0, changed: 0, pending: 1 }];
    const unclear = await world("held-overlap", [{}, {}]);
    await bothFindings(unclear, { hold: { reasons: [{ code: "overlap_same_date", invoices: ["SL-9"] }], ceiling: "750.00" } });
    expect((await overviewOf(unclear)).validated).toEqual(pending);

    const missing = await world("held-days", [{}, {}]);
    const { runId } = await bothFindings(missing);
    await owner.query("BEGIN");
    await owner.query("SET LOCAL session_replication_role = replica");
    await owner.query(`UPDATE "Finding" SET day_amounts = NULL WHERE processing_run_id = $1`, [runId]);
    await owner.query("COMMIT");
    expect((await overviewOf(missing)).validated).toEqual(pending);

    const short = await world("held-total", [{}, {}]);
    await bothFindings(short);
    await owner.query("BEGIN");
    await owner.query("SET LOCAL session_replication_role = replica");
    await owner.query(`UPDATE "ElementValue" SET text = '999.99', value = '999.99' WHERE invoice_id = $1 AND element_key = 'total_due'`, [inv(short, 0)]);
    await owner.query("COMMIT");
    expect((await overviewOf(short)).validated).toEqual(pending);
  });

  // -------------------------------------------------------------------------
  // Review round 1
  // -------------------------------------------------------------------------

  it("leaves out an invoice whose sent findings come from different revisions, even with published equivalents", async () => {
    const w = await world("revisions");
    const a = await status(w, inv(w, 0), "ln_1");
    const b = await status(w, inv(w, 0), "ln_2");
    await validate(w, a);
    await validate(w, b);
    const first = await run(w, [{ invoiceId: inv(w, 0), statusId: a, amount: "100.00" }]);
    await approve(w, a, first);
    await send(w, a);
    const sentAt = await revision(inv(w, 0));
    // A correction and a new approval move the invoice to a later revision.
    await correctParty(w, inv(w, 0), "cobalt_line");
    await approveInvoice(w, inv(w, 0), "cobalt_line");
    expect(await revision(inv(w, 0))).not.toBe(sentAt);
    const later = await run(w, [
      { invoiceId: inv(w, 0), statusId: a, amount: "100.00" },
      { invoiceId: inv(w, 0), statusId: b, amount: "50.00", lines: ["ln_2"] },
    ]);
    await approve(w, b, later);
    await send(w, b);
    // The latest published run holds an equivalent of each sent finding, at the current revision.
    await run(w, [
      { invoiceId: inv(w, 0), statusId: a, amount: "100.00" },
      { invoiceId: inv(w, 0), statusId: b, amount: "50.00", lines: ["ln_2"] },
    ]);
    const rows = await overviewRows(w);
    const items = (rows[0]?.findings ?? []) as { bucket: string; published_equivalent: boolean; run_revision: string }[];
    expect(items.filter((item) => item.bucket === "dispute").map((item) => item.published_equivalent)).toEqual([true, true]);
    expect(new Set(items.map((item) => item.run_revision)).size).toBe(2);
    const overview = await overviewOf(w);
    expect(overview.dispute).toEqual([{ currency: "USD", amount: "0.00", invoices: 0, changed: 1, pending: 0 }]);
    expect(JSON.stringify(overview.dispute)).not.toContain("150.00");
  });

  it("combines compatible findings from different runs at the same unchanged revision", async () => {
    const w = await world("equivalent");
    const a = await status(w, inv(w, 0), "ln_1");
    const b = await status(w, inv(w, 0), "ln_2");
    await validate(w, a);
    await validate(w, b);
    const first = await run(w, [{ invoiceId: inv(w, 0), statusId: a, amount: "100.00" }]);
    await approve(w, a, first);
    await send(w, a);
    const second = await run(w, [
      { invoiceId: inv(w, 0), statusId: a, amount: "100.00" },
      { invoiceId: inv(w, 0), statusId: b, amount: "50.00", lines: ["ln_2"] },
    ]);
    await approve(w, b, second);
    await send(w, b);
    expect((await overviewOf(w)).dispute).toEqual([stage("USD", "150.00", 1)]);
  });

  it("returns no unapproved financial inputs to dd_portal after a correction, and keeps the sent dispute", async () => {
    const w = await world("boundary");
    await sentFinding(w, inv(w, 0), "ln_1", "150.00");
    const before = required((await overviewRows(w))[0]);
    expect(before.lines).not.toBeNull();
    expect(before.total_due).not.toBeNull();
    await correctParty(w, inv(w, 0), "cobalt_line");
    const after = required((await overviewRows(w))[0]);
    expect(after.lines).toBeNull();
    expect(after.total_due).toBeNull();
    expect(after.billed).toBeNull();
    expect(after.findings).toEqual([expect.objectContaining({ bucket: "dispute", amount: "150.00", currency: "USD" })]);
    expect(JSON.stringify(after)).not.toContain("2050");
  });

  it("keeps a sent dispute's own currency after the invoice currency is corrected", async () => {
    const w = await world("currency-fix");
    await sentFinding(w, inv(w, 0), "ln_1", "150.00");
    await app.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [
      w.customerId,
      JSON.stringify({
        actor: ADA.name,
        reviewer_sub: ADA.sub,
        expected: [{ invoice_id: inv(w, 0), review_revision: Number(await revision(inv(w, 0))) }],
        header: [{ invoice_id: inv(w, 0), field: "currency", action: "correct", value: "EUR", page: 1 }],
      }),
    ]);
    const overview = await overviewOf(w);
    expect(overview.dispute).toEqual([{ currency: "USD", amount: "0.00", invoices: 0, changed: 1, pending: 0 }]);
    expect(overview.unallocated).toEqual({ validated: 0, dispute: 0 });
    const page = render(w, overview);
    expect(page).toContain(UNKNOWN_WITH_CARRIER);
    expect(page).not.toContain("EUR");
  });

  it("shows Not audited in the legacy invoice list for a set-aside invoice", async () => {
    const w = await world("legacy-aside");
    const documentId = await newDocument(w);
    const aside = await storeInvoice(app, { customerId: w.customerId, documentId }, "USD", { complete: false });
    await app.query(`SELECT set_invoice_aside($1, $2, $3, $4, $5)`, [w.customerId, aside, "Pages 2 and 3 are unreadable.", ADA.sub, ADA.name]);
    const number = await owner.query<{ value: string }>(`SELECT invoice_number AS value FROM "Invoice" WHERE id = $1`, [aside]);
    await portal.query("BEGIN");
    try {
      await portal.query("SELECT set_config('app.customer_id', $1, true)", [w.customerId]);
      const rows = await portal.query<{ invoice_number: string; status: string }>(`SELECT invoice_number, status FROM portal_invoice_rows()`);
      expect(rows.rows).toContainEqual({ invoice_number: required(number.rows[0]?.value), status: "Not audited" });
      expect(rows.rows.filter((row) => row.status !== "Not audited").length).toBe(1);
    } finally {
      await portal.query("ROLLBACK");
    }
  });

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  async function world(name: string, specs: Spec[] = [{}]): Promise<World> {
    seq += 1;
    const configId = `overview_${seq}`;
    const customer = await owner.query<{ id: string }>(
      `INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`,
      [configId, `Overview ${name}`],
    );
    const customerId = required(customer.rows[0]?.id);
    const settings = await insertSettingsVersion(sqlOf(app), { customerId, yaml: settingsYaml(configId), actor: "Ada" });
    if (!settings.ok) throw new Error(JSON.stringify(settings.problems));
    const sub = `sub-${configId}`;
    await owner.query(`INSERT INTO "PortalUser" (customer_id, cognito_sub, email) VALUES ($1, $2, $3)`, [customerId, sub, `${sub}@example.com`]);
    const account = await resolvePortalCustomer("token", { verify: async () => ({ sub, email: null }), lookup: async () => customerId });
    if (account === null) throw new Error("no account");
    const w: World = { customerId, configId, account, invoices: [], settingsVersion: settings.version };
    for (const spec of specs) {
      const documentId = await newDocument(w);
      const invoiceId = await storeInvoice(app, { customerId, documentId }, spec.currency ?? "USD", { complete: true });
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
    expect(
      await recordBillingParty(sqlOf(app), {
        invoiceId,
        expectedRevision: Number(await revision(invoiceId)),
        partyId,
        actor: ADA.name,
        reviewerSub: ADA.sub,
        at: new Date().toISOString(),
        backfill: false,
      }),
    ).toEqual({ ok: true });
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

  /** H4's own path: queue a re-read of an incomplete invoice, lease the run, and store a complete read. */
  async function replace(w: World, original: string): Promise<string> {
    const queued = await app.query<{ id: string }>(`SELECT queue_reread($1::uuid, $2::uuid, 'cli:test') AS id`, [w.customerId, original]);
    const runId = required(queued.rows[0]?.id);
    const token = randomUUID();
    await owner.query(`UPDATE "ProcessingRun" SET attempts = attempts + 1, lease_token = $2, leased_at = now() WHERE id = $1`, [runId, token]);
    const stored = await app.query<{ id: string | null }>(
      `SELECT complete_reread($1::uuid, $2::uuid, $3::jsonb, '[{"page":1,"status":"ok","ungrounded":[]}]'::jsonb, 'm', 'p', 's') AS id`,
      [runId, token, JSON.stringify(readyPayload("USD", true))],
    );
    return required(stored.rows[0]?.id);
  }

  async function correctParty(w: World, invoiceId: string, partyId: Party): Promise<void> {
    expect(
      await recordBillingParty(sqlOf(app), {
        invoiceId,
        expectedRevision: Number(await revision(invoiceId)),
        partyId,
        actor: ADA.name,
        reviewerSub: ADA.sub,
        at: new Date().toISOString(),
        backfill: false,
      }),
    ).toEqual({ ok: true });
  }

  function subOf(w: World): string {
    return `sub-${w.configId}`;
  }

  async function status(w: World, invoiceId: string, lineKey: string, rule = "R3"): Promise<string> {
    return linkFinding(sqlOf(app), {
      customerId: w.customerId,
      invoiceId,
      rule,
      ground: "billing_error",
      lineIds: [lineKey],
      evidence: [],
    });
  }

  /** A fresh rules run listing every approved invoice with its current revision, and these findings. */
  async function run(w: World, seeds: Seed[], options: RunOptions = {}): Promise<string> {
    const approved = await owner.query<{ id: string; review_revision: string }>(
      `SELECT id, review_revision::text AS review_revision FROM "Invoice"
       WHERE customer_id = $1 AND invoice_is_approved(customer_id, id) ORDER BY id`,
      [w.customerId],
    );
    const items = approved.rows.map((row) => ({ invoice_id: row.id, disputable: "0.00", do_not_pursue: false, superseded_by: "", hold: options.hold ?? null }));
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
      const evidence = seed.total === true
        ? [{ field: "total_due", page: 1 }]
        : [{ field: "amount", page: 1 }, { field: "charged_dates", page: 1 }];
      await owner.query(
        `INSERT INTO "Finding" (
           customer_id, invoice_id, processing_run_id, rule, rule_version, ground, citations, line_ids, expected, actual,
           disputable_amount, currency, evidence, explain, convention, finding_status_id, time_limit, defense_only, party_kind, day_amounts
         )
         SELECT $1, $2, $3, $4, 2, 'billing_error', '["46 CFR 541.7"]'::jsonb, $5::jsonb, 'free', 'billed',
                $6::numeric, $7, $8::jsonb, $9, $10, s.id, 'open', false, 'ocean_carrier', $12::jsonb
         FROM "FindingStatus" s WHERE s.id = $11`,
        [
          w.customerId,
          seed.invoiceId,
          runId,
          seed.rule ?? "R3",
          JSON.stringify(seed.lines ?? ["ln_1"]),
          seed.amount,
          seed.currency ?? "USD",
          JSON.stringify(evidence),
          `Charged during free time ${seed.amount}`,
          seed.convention ?? "day1",
          seed.statusId,
          seed.days === undefined ? await testDayAmounts(owner, seed.statusId, seed.amount) : JSON.stringify(seed.days),
        ],
      );
    }
    if (options.publish !== false) expect(await recordPublication(sqlOf(app), w.customerId, "Ada")).toBe(true);
    return runId;
  }

  async function validate(w: World, statusId: string): Promise<void> {
    await transitionFinding(sqlOf(app), { customerId: w.customerId, findingStatusId: statusId, step: { to: "validated", actor: "Ada" } });
  }

  async function approve(w: World, statusId: string, runId: string, convention: "day0" | "day1" = "day1"): Promise<void> {
    await transitionFinding(sqlOf(app), {
      customerId: w.customerId,
      findingStatusId: statusId,
      step: { to: "approved", actor: ADA.name, sub: ADA.sub, runId, source: "customer", convention, instructionNote: "Email from Harbor" },
    });
  }

  async function send(w: World, statusId: string): Promise<void> {
    await sendByHandForTest(sqlOf(owner), { delivery: TEST_DELIVERY, customerId: w.customerId, findingStatusId: statusId, actor: "Ada", sub: ADA.sub });
  }

  async function sentFinding(w: World, invoiceId: string, line: string, amount: string, currency = "USD"): Promise<string> {
    const statusId = await status(w, invoiceId, line);
    await validate(w, statusId);
    const runId = await run(w, [{ invoiceId, statusId, amount, currency, lines: [line] }]);
    await approve(w, statusId, runId);
    await send(w, statusId);
    return statusId;
  }

  async function accept(w: World, statusId: string, agreedAmount: string): Promise<void> {
    const row = await owner.query<{ id: string }>(
      `SELECT id FROM "FindingSubmission" WHERE finding_status_id = $1 ORDER BY sent_at DESC, id DESC LIMIT 1`,
      [statusId],
    );
    await transitionFinding(sqlOf(app), {
      customerId: w.customerId,
      findingStatusId: statusId,
      step: { to: "accepted", actor: "Ada", sub: ADA.sub, findingSubmissionId: required(row.rows[0]?.id), replyRef: `reply-${randomUUID()}`, agreedAmount },
    });
  }

  async function ledger(w: World, statusId: string, kind: string, amount: string, currency = "USD"): Promise<string> {
    const row = await app.query<{ id: string }>(`SELECT record_ledger_entry($1, $2, $3, $4::numeric, $5, $6, $7, $8) AS id`, [
      w.customerId,
      statusId,
      kind,
      amount,
      currency,
      `proof-${randomUUID()}`,
      ADA.sub,
      ADA.name,
    ]);
    return required(row.rows[0]?.id);
  }

  async function reverse(w: World, statusId: string, entryId: string, amount: string): Promise<void> {
    await app.query(`SELECT reverse_ledger_entry($1, $2, $3, $4::numeric, $5, $6, $7)`, [
      w.customerId,
      statusId,
      entryId,
      amount,
      "Carrier took it back",
      ADA.sub,
      ADA.name,
    ]);
  }

  async function overviewOf(w: World): Promise<PortalOverview> {
    return loadPortalOverview(w.account);
  }

  async function overviewRows(w: World) {
    await portal.query("BEGIN");
    try {
      await portal.query("SELECT set_config('app.customer_id', $1, true)", [w.customerId]);
      const rows = await portal.query<{ invoice_id: string; status: string; billed: string | null; findings: unknown; lines: unknown; total_due: unknown }>(
        `SELECT invoice_id::text AS invoice_id, status, billed::text AS billed, findings, lines, total_due FROM portal_overview($1)`,
        [subOf(w)],
      );
      return rows.rows;
    } finally {
      await portal.query("ROLLBACK");
    }
  }

  function render(w: World, overview: PortalOverview): string {
    // The page's money comes from `overview`; the invoice rows and dispute approvals have their own tests.
    const model = { displayName: `Overview ${w.configId}`, overview, billed: { totals: [], missing: 0 }, recent: [], invoices: 1, approvals: { approver: false, waiting: [], cutOff: false }, firstDay: null };
    return renderToStaticMarkup(createElement(OverviewView, { model, hour: 9, year: 2026 }));
  }

  async function revision(invoiceId: string): Promise<string> {
    const row = await owner.query<{ value: string }>(`SELECT review_revision::text AS value FROM "Invoice" WHERE id = $1`, [invoiceId]);
    return required(row.rows[0]?.value);
  }
});

/** A dispute is with the carrier and its amount can't be proven: the Overview says Unknown, never $0. */
const UNKNOWN_WITH_CARRIER = '<dt>With the carrier</dt><dd class="w-amount w-words">Unknown</dd><dd>1 invoice awaiting a reply</dd>';

function stage(currency: string, amount: string, invoices: number) {
  return { currency, amount, invoices, changed: 0, pending: 0 };
}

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
billing_party_kinds:
  sample_line: ocean_carrier
  cobalt_line: terminal
  northbay_line: trucker
`;
}

/** A reviewed read: two lines of 500.00 and a printed total of 2,050.00. Incomplete when its page set is not saved. */
function readyPayload(currency: string, complete: boolean) {
  const elements = ELEMENT_KEYS.map((key) =>
    key === "earliest_return_date"
      ? { key, state: "not_applicable", page: null, grounded: null }
      : key === "total_due"
        ? { key, state: "present", text: "2,050.00", value: "2050.00", page: 1, grounded: true }
        : key === "container_number"
          ? { key, state: "present", text: "SLLU0000048", value: "SLLU0000048", page: 1, grounded: true }
          : { key, state: "present", text: "seen", value: "seen", page: 1, grounded: true },
  );
  const extraction = randomUUID();
  return {
    invoice_number: `SL-${extraction.slice(-5)}`,
    billing_party: "Sample",
    billed_party: "Buyer",
    currency,
    invoice_date: "2026-02-25",
    due_date: null,
    page_count: 1,
    unresolved: [],
    extraction_record: complete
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
      container: "SLLU0000048",
      charge: "demurrage",
      charged_from: index === 0 ? "2026-02-13" : "2026-02-17",
      charged_to: index === 0 ? "2026-02-16" : "2026-02-20",
      days: 4,
      rate: "125.00",
      amount: "500.00",
      currency,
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

async function storeInvoice(db: Client, where: { customerId: string; documentId: string }, currency: string, options: { complete: boolean }): Promise<string> {
  const stored = await db.query<{ id: string }>(`SELECT store_extraction($1::jsonb) AS id`, [
    JSON.stringify({ ...readyPayload(currency, options.complete), customer_id: where.customerId, document_id: where.documentId }),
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
