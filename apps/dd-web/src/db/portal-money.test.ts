import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONTRACT_MISSING, ELEMENT_KEYS } from "dd-core";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolvePortalCustomer, withPortalMoney, withPortalQuery, type PortalAccount, type PortalMoneyReads } from "portal";
import { linkFinding, reauthorizeFinding, transitionFinding } from "../finding-status";
import { recordPublication } from "../publish";
import { recordApproval, recordBillingParty, type ReviewSql } from "../review-data";
import { insertSettingsVersion } from "../settings";
import { TEST_DELIVERY } from "../test-delivery";
import { sendByHandForTest } from "../test-send";
import { appDatabaseUrl, testDatabaseUrl } from "./guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./test-role";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ADA = { name: "Ada", sub: "sub-ada" };

type World = { customerId: string; configId: string; account: PortalAccount; invoices: string[] };
type Seed = { invoiceId: string; statusId: string; amount: string; rule?: string; currency?: string; timeLimit?: string; convention?: "day0" | "day1" };
type Note = { invoiceId: string; rule: string; missing?: string };
type RunOptions = {
  publish?: boolean;
  policy?: boolean;
  doNotPursue?: string[];
  failed?: boolean;
  needsInfo?: Note[];
  notEvaluable?: Note[];
};

/**
 * Every state here is made through the staff app's own functions (validate, approve, send, reply, drop,
 * ledger entries) on a migrated database. Only rules runs and their findings are inserted directly, the way
 * the approve command tests do, so each test controls what a run found.
 */
describe("portal money statuses", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let portal: Client;
  let seq = 0;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_portal_money_test";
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

  it("hides a finding staff have not validated everywhere, including invoice totals and the old views", async () => {
    const w = await world("unvalidated");
    const statusId = await status(w, inv(w, 0), "ln_1");
    await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);
    const shown = await read(w);
    expect(shown.invoices[0]?.status).toBe("Being checked");
    expect(shown.findings).toEqual([]);
    expect(shown.totals).toEqual([]);
    const old = await readOld(w);
    expect(old.invoices[0]).toMatchObject({ status: "Checked", disputable: null });
    expect(old.findings).toEqual([]);
  });

  it("hides a validated finding until its run is published, then shows it as Validated", async () => {
    const w = await world("publish");
    const statusId = await status(w, inv(w, 0), "ln_1");
    await validate(w, statusId);
    await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }], { publish: false });
    expect((await read(w)).findings).toEqual([]);
    expect((await readOld(w)).findings).toEqual([]);

    await publish(w);
    const shown = await read(w);
    expect(shown.findings).toEqual([
      expect.objectContaining({ title: "Free time", rule: "R3", status: "Validated", amount: "100.00", currency: "USD", page: 2, recovered: [] }),
    ]);
    expect(shown.invoices[0]).toMatchObject({ status: "Validated", recovered: [] });
    expect(shown.totals).toEqual([]);
    await expectOldMatches(w);
  });

  it("keeps the time-limit policy and do not pursue", async () => {
    const w = await world("limits", ["USD", "USD"]);
    const first = inv(w, 0);
    const second = inv(w, 1);
    const expired = await status(w, first, "ln_1");
    const open = await status(w, first, "ln_2");
    const refused = await status(w, second, "ln_1");
    for (const id of [expired, open, refused]) await validate(w, id);
    await run(
      w,
      [
        { invoiceId: first, statusId: expired, amount: "70.00", timeLimit: "expired" },
        { invoiceId: first, statusId: open, amount: "30.00" },
        { invoiceId: second, statusId: refused, amount: "55.00" },
      ],
      { policy: true, doNotPursue: [second] },
    );
    const shown = await read(w);
    expect(shown.findings.map((row) => row.amount)).toEqual(["30.00"]);
    expect(await findingsOf(w, second)).toEqual([]);
    expect(shown.invoices.find((row) => row.invoice_id === second)?.status).toBe("Not pursued");
    expect((await readOld(w)).invoices.map((row) => row.disputable)).toEqual([null, null]);
    await expectOldMatches(w);
  });

  it("never shows an authorization from an unpublished run, or its amount, through any view", async () => {
    const w = await world("unpublished-approval");
    const statusId = await status(w, inv(w, 0), "ln_1");
    await validate(w, statusId);
    await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);
    // A newer run finds 150.00 and staff approve from it before anyone publishes it.
    const newer = await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "150.00" }], { publish: false });
    await approve(w, statusId, newer);
    const shown = await read(w);
    expect(JSON.stringify(shown)).not.toContain("150.00");
    expect(shown.findings).toEqual([]);
    expect(JSON.stringify(await readOld(w))).not.toContain("150.00");

    await publish(w);
    const after = await read(w);
    expect(after.findings).toEqual([expect.objectContaining({ status: "Approved", amount: "150.00", amount_note: null })]);
    await expectOldMatches(w);
  });

  it("shows an approval as Being reviewed when it no longer matches the latest checks", async () => {
    const w = await world("being-reviewed");
    const statusId = await status(w, inv(w, 0), "ln_1");
    await validate(w, statusId);
    const first = await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);
    await approve(w, statusId, first);
    expect((await read(w)).findings[0]).toMatchObject({ status: "Approved", amount: "100.00" });
    await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "90.00" }]);
    expect((await read(w)).findings[0]).toMatchObject({ status: "Approved", amount: null, amount_note: "being_reviewed" });
  });

  it("keeps a sent dispute, with the exact sent amount, after newer runs drop it, fail, or authorize a new amount", async () => {
    const w = await world("sent");
    const statusId = await status(w, inv(w, 0), "ln_1");
    await validate(w, statusId);
    const first = await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);
    await approve(w, statusId, first);
    await send(w, statusId);
    const sent = { status: "Under dispute", amount: "100.00", reason: "Charged during free time 100.00" };
    expect((await read(w)).findings).toEqual([expect.objectContaining(sent)]);

    // Authorized again at 80.00 but not sent: the customer still sees what was sent.
    const second = await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "80.00" }]);
    await reauthorizeFinding(sqlOf(app), {
      customerId: w.customerId,
      findingStatusId: statusId,
      runId: second,
      reviewer: ADA,
      source: "staff",
      reference: "Checked with Harbor",
    });
    expect((await read(w)).findings).toEqual([expect.objectContaining(sent)]);

    await run(w, [], { publish: false });
    expect((await read(w)).findings).toEqual([expect.objectContaining(sent)]);
    await run(w, [], { failed: true });
    expect((await read(w)).findings).toEqual([expect.objectContaining(sent)]);
    expect((await read(w)).invoices[0]?.status).toBe("Under dispute");
    await expectOldMatches(w);
  });

  it("shows Accepted with no recovery until the ledger has money, then partial, full, and back to $0 after a reversal", async () => {
    const w = await world("ledger");
    const statusId = await sentFinding(w, "100.00");
    await accept(w, statusId, "90.00");
    let shown = await read(w);
    expect(shown.findings[0]).toMatchObject({ status: "Accepted", amount: "90.00", recovered: [] });
    expect(shown.invoices[0]).toMatchObject({ status: "Accepted", recovered: [] });
    expect(shown.totals).toEqual([]);

    const refund = await ledger(w, statusId, "refund_confirmed", "40.00");
    shown = await read(w);
    expect(shown.findings[0]).toMatchObject({ status: "Partially recovered", recovered: [{ currency: "USD", amount: "40.00" }] });
    expect(shown.invoices[0]).toMatchObject({ status: "Partially recovered", recovered: [{ currency: "USD", amount: "40.00" }] });

    const credit = await ledger(w, statusId, "credit_issued", "50.00");
    shown = await read(w);
    expect(shown.findings[0]).toMatchObject({ status: "Recovered", recovered: [{ currency: "USD", amount: "90.00" }] });
    expect(shown.invoices[0]).toMatchObject({ status: "Recovered" });
    expect(shown.totals).toEqual([{ currency: "USD", recovered: "90.00" }]);

    await reverse(w, statusId, refund, "10.00");
    expect((await read(w)).findings[0]).toMatchObject({ status: "Partially recovered", recovered: [{ currency: "USD", amount: "80.00" }] });
    await reverse(w, statusId, refund, "30.00");
    await reverse(w, statusId, credit, "50.00");
    shown = await read(w);
    // Fully reversed: $0 recovered and the real outcome, not a new dispute.
    expect(shown.findings[0]).toMatchObject({ status: "Accepted", amount: "90.00", recovered: [{ currency: "USD", amount: "0.00" }] });
    expect(shown.invoices[0]).toMatchObject({ status: "Accepted", recovered: [{ currency: "USD", amount: "0.00" }] });
    // The staff total reads the same ledger the same way.
    const staff = await owner.query<{ net: string }>(`SELECT finding_realized_net($1, $2)::text AS net`, [w.customerId, statusId]);
    expect(staff.rows[0]?.net).toBe("0.00");
    await expectOldMatches(w);
  });

  it("shows Partially recovered on an invoice where one finding is recovered and another is still open", async () => {
    const w = await world("mixed");
    const done = await status(w, inv(w, 0), "ln_1");
    const waiting = await status(w, inv(w, 0), "ln_2");
    await validate(w, done);
    await validate(w, waiting);
    const first = await run(w, [
      { invoiceId: inv(w, 0), statusId: done, amount: "100.00" },
      { invoiceId: inv(w, 0), statusId: waiting, amount: "25.00" },
    ]);
    await approve(w, done, first);
    await send(w, done);
    await accept(w, done, "100.00");
    await ledger(w, done, "refund_confirmed", "100.00");
    const shown = await read(w);
    expect(shown.findings.map((row) => [row.status, row.amount])).toEqual([
      ["Recovered", "100.00"],
      ["Validated", "25.00"],
    ]);
    expect(shown.invoices[0]).toMatchObject({ status: "Partially recovered", recovered: [{ currency: "USD", amount: "100.00" }] });
    // Stages of different findings are not added together: open is the 25.00 still open, recovered is 100.00.
    expect(shown.totals).toEqual([{ currency: "USD", recovered: "100.00" }]);
  });

  it("shows Carrier declined, then Closed after a drop; a finding dropped before any send stays hidden", async () => {
    const w = await world("closed", ["USD", "USD"]);
    const statusId = await sentFinding(w, "100.00");
    await reject(w, statusId);
    expect((await findingsOf(w, inv(w, 0))).map((row) => [row.status, row.amount])).toEqual([["Carrier declined", null]]);
    await drop(w, statusId);
    expect((await findingsOf(w, inv(w, 0))).map((row) => [row.status, row.amount])).toEqual([["Closed", null]]);
    expect((await read(w)).invoices.find((row) => row.invoice_id === inv(w, 0))?.status).toBe("Closed");

    const quiet = await world("dropped-before");
    const hidden = await status(quiet, inv(quiet, 0), "ln_1");
    await validate(quiet, hidden);
    await run(quiet, [{ invoiceId: inv(quiet, 0), statusId: hidden, amount: "100.00" }]);
    await drop(quiet, hidden);
    const shown = await read(quiet);
    expect(shown.findings).toEqual([]);
    // Never "No issues found" because a finding was dropped.
    expect(shown.invoices[0]?.status).toBe("Checked");
    const raw = await owner.query<{ drop_reason: string }>(`SELECT drop_reason FROM "FindingStatus" WHERE id = $1`, [statusId]);
    expect(JSON.stringify(await read(w))).not.toContain(raw.rows[0]?.drop_reason ?? "missing");
  });

  it("shows No issues found only for an approved, published invoice with no findings and no history", async () => {
    const w = await world("clean", ["USD", "USD"]);
    const clean = inv(w, 0);
    const other = inv(w, 1);
    const statusId = await status(w, other, "ln_1");
    await run(w, [{ invoiceId: other, statusId, amount: "10.00" }]);
    const shown = await read(w);
    expect(shown.invoices.find((row) => row.invoice_id === clean)?.status).toBe("No issues found");
    expect(shown.invoices.find((row) => row.invoice_id === other)?.status).toBe("Being checked");

    // An unpublished newer run puts the clean invoice back to Being checked.
    await run(w, [{ invoiceId: other, statusId, amount: "10.00" }], { publish: false });
    expect((await read(w)).invoices.find((row) => row.invoice_id === clean)?.status).toBe("Being checked");
  });

  it("says a Checked invoice needs a contract only when R3's missing contract is all that keeps it from No issues found", async () => {
    const w = await world("contract", ["USD", "USD", "USD", "USD", "USD", "USD"]);
    const [noContract, uncovered, alsoR1, notEvaluable, spans, clean] = w.invoices;
    await run(w, [], {
      needsInfo: [
        { invoiceId: required(noContract), rule: "R3", missing: CONTRACT_MISSING.noContract },
        { invoiceId: required(uncovered), rule: "R3", missing: CONTRACT_MISSING.uncovered },
        { invoiceId: required(alsoR1), rule: "R3", missing: CONTRACT_MISSING.noContract },
        { invoiceId: required(alsoR1), rule: "R1", missing: "Total amount due" },
        { invoiceId: required(spans), rule: "R3", missing: CONTRACT_MISSING.span },
      ],
      notEvaluable: [{ invoiceId: required(notEvaluable), rule: "R2" }],
    });
    const rows = new Map((await read(w)).invoices.map((row) => [row.invoice_id, row]));
    const shown = (id: string | undefined) => {
      const row = required(rows.get(required(id)));
      return [row.status, row.needs_contract];
    };
    expect(shown(noContract)).toEqual(["Checked", true]);
    expect(shown(uncovered)).toEqual(["Checked", true]);
    // Anything else that kept it from No issues found: no note.
    expect(shown(alsoR1)).toEqual(["Checked", false]);
    expect(shown(notEvaluable)).toEqual(["Checked", false]);
    expect(shown(spans)).toEqual(["Checked", false]);
    // No issues found does not change.
    expect(shown(clean)).toEqual(["No issues found", false]);

    // The detail read says the same.
    const one = await withPortalMoney(w.account, (reads) => reads.invoice(required(noContract)));
    expect([one?.status, one?.needs_contract]).toEqual(["Checked", true]);
    const other = await withPortalMoney(w.account, (reads) => reads.invoice(required(alsoR1)));
    expect([other?.status, other?.needs_contract]).toEqual(["Checked", false]);
  });

  it("drops the contract note once the invoice is not Checked, or has a finding", async () => {
    const w = await world("contract-later", ["USD", "USD"]);
    const [plain, found] = w.invoices;
    const statusId = await status(w, found, "ln_1");
    const notes = {
      needsInfo: [
        { invoiceId: required(plain), rule: "R3", missing: CONTRACT_MISSING.noContract },
        { invoiceId: required(found), rule: "R3", missing: CONTRACT_MISSING.noContract },
      ],
    };
    await run(w, [{ invoiceId: required(found), statusId, amount: "10.00" }], notes);
    let rows = new Map((await read(w)).invoices.map((row) => [row.invoice_id, row]));
    expect(rows.get(required(plain))?.needs_contract).toBe(true);
    // A finding status on the invoice: never the note, whatever its status says.
    expect(rows.get(required(found))?.needs_contract).toBe(false);

    // A newer run that is not published: Being checked, no note.
    await run(w, [{ invoiceId: required(found), statusId, amount: "10.00" }], { ...notes, publish: false });
    rows = new Map((await read(w)).invoices.map((row) => [row.invoice_id, row]));
    expect([rows.get(required(plain))?.status, rows.get(required(plain))?.needs_contract]).toEqual(["Being checked", false]);

    // Another customer's sub, and a call with no customer on the transaction, are refused.
    const stranger = await world("contract-stranger");
    await portal.query("BEGIN");
    await portal.query("SELECT set_config('app.customer_id', $1, true)", [stranger.customerId]);
    await expectDenied(portal.query(`SELECT * FROM portal_invoices_needing_contract($1)`, [subOf(w)]));
    await portal.query("ROLLBACK");
    await expectDenied(portal.query(`SELECT * FROM portal_invoices_needing_contract($1)`, [subOf(w)]));
  });

  it("counts recovery once per finding status, across authorizations, sends, and Finding rows, and keeps currencies apart", async () => {
    const w = await world("totals", ["USD", "EUR"]);
    const usd = inv(w, 0);
    const eur = inv(w, 1);
    const dollars = await status(w, usd, "ln_1");
    const euros = await status(w, eur, "ln_1");
    await validate(w, dollars);
    await validate(w, euros);
    const first = await run(w, [
      { invoiceId: usd, statusId: dollars, amount: "100.00" },
      { invoiceId: usd, statusId: dollars, amount: "100.00", convention: "day0" },
      { invoiceId: eur, statusId: euros, amount: "40.00", currency: "EUR" },
    ]);
    await approve(w, dollars, first);
    await approve(w, euros, first);
    await send(w, dollars);
    await send(w, euros);
    // A second authorization and a second send of the same finding.
    const second = await run(w, [
      { invoiceId: usd, statusId: dollars, amount: "90.00" },
      { invoiceId: usd, statusId: dollars, amount: "90.00", convention: "day0" },
      { invoiceId: eur, statusId: euros, amount: "40.00", currency: "EUR" },
    ]);
    await reauthorizeFinding(sqlOf(app), {
      customerId: w.customerId,
      findingStatusId: dollars,
      runId: second,
      reviewer: ADA,
      source: "staff",
      reference: "Lower amount",
    });
    await send(w, dollars);
    await accept(w, dollars, "90.00");
    await accept(w, euros, "40.00");
    await ledger(w, dollars, "refund_confirmed", "60.00");
    await ledger(w, dollars, "prepayment_reduction_confirmed", "30.00");
    await ledger(w, euros, "credit_issued", "15.00", "EUR");
    const shown = await read(w);
    expect(shown.totals).toEqual([
      { currency: "EUR", recovered: "15.00" },
      { currency: "USD", recovered: "90.00" },
    ]);
    expect(shown.invoices.find((row) => row.invoice_id === usd)).toMatchObject({ status: "Recovered", recovered: [{ currency: "USD", amount: "90.00" }] });
    expect(shown.invoices.find((row) => row.invoice_id === eur)).toMatchObject({
      status: "Partially recovered",
      recovered: [{ currency: "EUR", amount: "15.00" }],
    });
    expect(await findingsOf(w, usd)).toHaveLength(1);
    await expectOldMatches(w);
  });

  it("refuses another customer's sub and returns nothing for another customer's invoice id", async () => {
    const a = await world("cross-a");
    const b = await world("cross-b");
    const statusId = await status(b, inv(b, 0), "ln_1");
    await validate(b, statusId);
    await run(b, [{ invoiceId: inv(b, 0), statusId, amount: "100.00" }]);
    const crossed: PortalAccount = { ...a.account, sub: subOf(b) };
    await expectDenied(withPortalMoney(crossed, (reads) => reads.invoices()));
    expect(await withPortalMoney(a.account, (reads) => reads.invoice(inv(b, 0)))).toBeNull();
    expect(await withPortalMoney(a.account, (reads) => reads.findings(inv(b, 0)))).toEqual([]);
    expect(JSON.stringify(await read(a))).not.toContain(inv(b, 0));
  });

  it("never sums overlapping findings: R1 and R2 on one invoice, R3 and R4 on one line", async () => {
    const w = await world("overlap");
    const invoice = inv(w, 0);
    const r1 = await status(w, invoice, "ln_1", "R1");
    const r2 = await status(w, invoice, "ln_1", "R2");
    const r3 = await status(w, invoice, "ln_2", "R3");
    const r4 = await status(w, invoice, "ln_2", "R4");
    const hidden = await status(w, invoice, "ln_1", "R5");
    for (const id of [r1, r2, r3, r4]) await validate(w, id);
    await run(w, [
      { invoiceId: invoice, statusId: r1, amount: "111.00", rule: "R1" },
      { invoiceId: invoice, statusId: r2, amount: "222.00", rule: "R2" },
      { invoiceId: invoice, statusId: r3, amount: "300.00", rule: "R3" },
      { invoiceId: invoice, statusId: r4, amount: "40.00", rule: "R4" },
      // Overlaps R1 and R2, and staff never validated it.
      { invoiceId: invoice, statusId: hidden, amount: "777.00", rule: "R5" },
    ]);
    const shown = await read(w);
    // Each finding keeps its own amount.
    expect(shown.findings.map((row) => [row.rule, row.amount]).sort()).toEqual([
      ["R1", "111.00"],
      ["R2", "222.00"],
      ["R3", "300.00"],
      ["R4", "40.00"],
    ]);
    // No invoice row, total, or old view carries a sum of them, and the unvalidated finding is nowhere.
    expect(Object.keys(required(shown.invoices[0])).filter((key) => /amount|disputable|open/.test(key))).toEqual([]);
    expect(shown.totals).toEqual([]);
    const old = await readOld(w);
    expect(old.invoices.map((row) => row.disputable)).toEqual([null]);
    const everything = JSON.stringify({ shown, old });
    for (const sum of ["333.00", "340.00", "673.00", "777.00", "1450.00"]) expect(everything).not.toContain(sum);
    expect(shown.findings.some((row) => row.rule === "R5")).toBe(false);
    expect(old.findings).toHaveLength(4);
  });

  it("shows Being checked, no unsent amount, and never No issues found once checks are stale", async () => {
    // Stale after an eligibility change.
    const a = await world("stale-eligibility", ["USD", "USD"]);
    const flagged = await status(a, inv(a, 0), "ln_1");
    await validate(a, flagged);
    await run(a, [{ invoiceId: inv(a, 0), statusId: flagged, amount: "100.00" }]);
    const before = await read(a);
    expect(before.invoices.map((row) => [row.invoice_id, row.status]).sort()).toEqual(
      [[inv(a, 0), "Validated"], [inv(a, 1), "No issues found"]].sort(),
    );
    await owner.query(`UPDATE "Customer" SET eligibility_revision = eligibility_revision + 1 WHERE id = $1`, [a.customerId]);
    const stale = await read(a);
    expect(stale.invoices.map((row) => row.status)).toEqual(["Being checked", "Being checked"]);
    expect(stale.findings).toEqual([]);
    expect(stale.totals).toEqual([]);
    expect((await readOld(a)).findings).toEqual([]);
    expect((await readOld(a)).invoices.map((row) => row.status)).toEqual(["Being checked", "Being checked"]);

    // Stale after a correction to one invoice: every invoice of the customer waits for the next checks.
    const b = await world("stale-correction", ["USD", "USD"]);
    const other = await status(b, inv(b, 0), "ln_1");
    await validate(b, other);
    await run(b, [{ invoiceId: inv(b, 0), statusId: other, amount: "100.00" }]);
    expect(
      await recordBillingParty(sqlOf(app), {
        invoiceId: inv(b, 1),
        expectedRevision: Number(await revision(inv(b, 1))),
        partyId: "cobalt_line",
        actor: ADA.name,
        reviewerSub: ADA.sub,
        at: new Date().toISOString(),
        backfill: false,
      }),
    ).toEqual({ ok: true });
    const corrected = await read(b);
    expect(corrected.invoices.map((row) => row.status)).toEqual(["Being checked", "Being checked"]);
    expect(corrected.findings).toEqual([]);
    expect(JSON.stringify(corrected)).not.toContain("No issues found");
  });

  it("keeps sent disputes, carrier replies, and recovery visible while checks are stale, and an approval says Being reviewed", async () => {
    const w = await world("stale-history");
    const sent = await sentFinding(w, "500.00");
    const paid = await status(w, inv(w, 0), "ln_2");
    await validate(w, paid);
    const paidRun = await run(w, [
      { invoiceId: inv(w, 0), statusId: sent, amount: "500.00" },
      { invoiceId: inv(w, 0), statusId: paid, amount: "300.00" },
    ]);
    await approve(w, paid, paidRun);
    await send(w, paid);
    await accept(w, paid, "300.00");
    await ledger(w, paid, "refund_confirmed", "300.00");
    const waiting = await status(w, inv(w, 0), "ln_1", "R4");
    await validate(w, waiting);
    const lastRun = await run(w, [
      { invoiceId: inv(w, 0), statusId: sent, amount: "500.00" },
      { invoiceId: inv(w, 0), statusId: paid, amount: "300.00" },
      { invoiceId: inv(w, 0), statusId: waiting, amount: "60.00", rule: "R4" },
    ]);
    await approve(w, waiting, lastRun);
    expect((await read(w)).findings.find((row) => row.rule === "R4")).toMatchObject({ status: "Approved", amount: "60.00" });

    await owner.query(`UPDATE "Customer" SET eligibility_revision = eligibility_revision + 1 WHERE id = $1`, [w.customerId]);
    const stale = await read(w);
    const byStatus = Object.fromEntries(stale.findings.map((row) => [row.status, row]));
    expect(byStatus["Under dispute"]).toMatchObject({ amount: "500.00" });
    expect(byStatus["Recovered"]).toMatchObject({ recovered: [{ currency: "USD", amount: "300.00" }] });
    expect(byStatus["Approved"]).toMatchObject({ amount: null, amount_note: "being_reviewed" });
    expect(stale.totals).toEqual([{ currency: "USD", recovered: "300.00" }]);
    expect(stale.invoices[0]).toMatchObject({ status: "Partially recovered", recovered: [{ currency: "USD", amount: "300.00" }] });
  });

  it("returns nothing that tells a staff-recorded approval from the customer's own", async () => {
    const w = await world("staff-source");
    const statusId = await status(w, inv(w, 0), "ln_1");
    await validate(w, statusId);
    const runId = await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);
    await approve(w, statusId, runId, "staff");
    const shown = await read(w);
    expect(shown.findings).toEqual([expect.objectContaining({ status: "Approved", amount: "100.00" })]);
    const text = JSON.stringify(shown);
    for (const leaked of ["staff", "customer", "Email from Harbor", ADA.name, ADA.sub]) expect(text).not.toContain(leaked);
  });

  it("shows the settings name in From, else the reviewed name printed on the invoice, never a dispute's carrier", async () => {
    const w = await world("from-name");
    expect((await read(w)).invoices[0]).toMatchObject({ from_name: "Sample" });
    await sentFinding(w, "100.00");
    expect((await read(w)).invoices[0]?.from_name).toBe("Sample");
    const named = await insertSettingsVersion(sqlOf(app), {
      customerId: w.customerId,
      yaml: `${settingsYaml(w.configId)}party_names:\n  sample_line: Sample Line Logistics\n`,
      actor: "Ada",
    });
    if (!named.ok) throw new Error(JSON.stringify(named.problems));
    expect((await read(w)).invoices[0]?.from_name).toBe("Sample Line Logistics");
  });

  it("refuses a signed-out call: no sub, an unknown sub, or no customer on the transaction", async () => {
    const w = await world("signed-out");
    await expectDenied(withPortalMoney({ ...w.account, sub: "not-a-user" }, (reads) => reads.totals()));
    await expect(withPortalMoney({ ...w.account, sub: " " }, (reads) => reads.totals())).rejects.toThrow("The portal session has no sub.");
    // The database refuses too: a blank sub on the right customer, and a real sub with no customer on the transaction.
    await portal.query("BEGIN");
    await portal.query("SELECT set_config('app.customer_id', $1, true)", [w.customerId]);
    await expectDenied(portal.query(`SELECT * FROM portal_invoices($1)`, [""]));
    await portal.query("ROLLBACK");
    for (const call of [`SELECT * FROM portal_invoices($1)`, `SELECT * FROM portal_money_totals($1)`]) {
      await expectDenied(portal.query(call, [subOf(w)]));
    }
    await expectDenied(portal.query(`SELECT * FROM portal_invoice_findings($1, $2::uuid)`, [subOf(w), inv(w, 0)]));
    expect(await resolvePortalCustomer(null, { verify: async () => null, lookup: async () => null })).toBeNull();
  });

  it("gives dd_portal no table, and owns every portal function as dd_portal_reader with a fixed search path", async () => {
    for (const table of ["FindingStatus", "FindingAuthorization", "FindingSubmission", "LedgerEntry", "Finding", "Invoice", "Document"]) {
      await expectDenied(portal.query(`SELECT 1 FROM "${table}" LIMIT 1`));
    }
    await expectDenied(portal.query(`SELECT * FROM portal_finding_view($1::uuid)`, [randomUUID()]));
    await expectDenied(portal.query(`SELECT * FROM portal_invoice_view($1::uuid)`, [randomUUID()]));
    const functions = await owner.query<{ name: string; owner: string; definer: boolean; config: string[] | null; portal: boolean }>(
      `SELECT p.proname AS name, r.rolname AS owner, p.prosecdef AS definer, p.proconfig AS config,
              has_function_privilege('dd_portal', p.oid, 'EXECUTE') AS portal
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_roles r ON r.oid = p.proowner
       WHERE n.nspname = 'public' AND p.proname = ANY($1::text[])
       ORDER BY p.proname`,
      [
        [
          "portal_finding_counts",
          "portal_finding_rows",
          "portal_finding_view",
          "portal_invoice_checked",
          "portal_invoice_findings",
          "portal_invoice_rows",
          "portal_invoice_stage",
          "portal_invoice_view",
          "portal_invoices",
          "portal_invoices_needing_contract",
          "portal_money_totals",
          "portal_published_run",
          "portal_reader_customer",
          "portal_rule_title",
          "portal_run_item",
          "portal_run_lists",
          "portal_run_published",
          "portal_status_recovered",
        ],
      ],
    );
    expect(functions.rows).toHaveLength(18);
    const exposed = [
      "portal_finding_rows",
      "portal_invoice_findings",
      "portal_invoice_rows",
      "portal_invoices",
      "portal_invoices_needing_contract",
      "portal_money_totals",
    ];
    for (const row of functions.rows) {
      expect(row.owner, row.name).toBe("dd_portal_reader");
      expect(row.config, row.name).toEqual(["search_path=pg_catalog, public"]);
      expect(row.portal, row.name).toBe(exposed.includes(row.name));
      expect(row.definer, row.name).toBe(exposed.includes(row.name));
    }
  });

  // ---------------------------------------------------------------------------

  async function world(name: string, currencies: string[] = ["USD"]): Promise<World> {
    seq += 1;
    const configId = `money_${seq}`;
    const customer = await owner.query<{ id: string }>(
      `INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`,
      [configId, `Money ${name}`],
    );
    const customerId = required(customer.rows[0]?.id);
    const settings = await insertSettingsVersion(sqlOf(app), { customerId, yaml: settingsYaml(configId), actor: "Ada" });
    if (!settings.ok) throw new Error(JSON.stringify(settings.problems));
    const sub = `sub-${configId}`;
    await owner.query(`INSERT INTO "PortalUser" (customer_id, cognito_sub, email) VALUES ($1, $2, $3)`, [customerId, sub, `${sub}@example.com`]);
    const account = await resolvePortalCustomer("token", { verify: async () => ({ sub, email: null }), lookup: async () => customerId });
    if (account === null) throw new Error("no account");
    const invoices: string[] = [];
    for (const currency of currencies) {
      const hash = (randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "")).slice(0, 64);
      const document = await owner.query<{ id: string }>(
        `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 32) RETURNING id`,
        [customerId, hash],
      );
      const invoiceId = await storeReady(app, { customerId, documentId: required(document.rows[0]?.id) }, currency);
      await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [customerId, invoiceId, ADA.sub]);
      expect(
        await recordBillingParty(sqlOf(app), {
          invoiceId,
          expectedRevision: Number(await revision(invoiceId)),
          partyId: "sample_line",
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
          partyId: "sample_line",
          settingsVersion: settings.version,
        }),
      ).toEqual({ ok: true });
      invoices.push(invoiceId);
    }
    return { customerId, configId, account, invoices };
  }

  function subOf(w: World): string {
    return `sub-${w.configId}`;
  }

  async function status(w: World, invoiceId: string | undefined, lineKey: string, rule = "R3"): Promise<string> {
    return linkFinding(sqlOf(app), {
      customerId: w.customerId,
      invoiceId: required(invoiceId),
      rule,
      ground: "billing_error",
      lineIds: [lineKey],
      evidence: [],
    });
  }

  /** A fresh rules run listing every approved invoice, with these findings. Published unless told otherwise. */
  async function run(w: World, seeds: Seed[], options: RunOptions = {}): Promise<string> {
    if (options.failed === true) {
      const failed = await owner.query<{ id: string }>(
        `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
         VALUES ($1, 'rules', clock_timestamp(), '{"failed":true,"message":"An input was not stored."}'::jsonb) RETURNING id`,
        [w.customerId],
      );
      return required(failed.rows[0]?.id);
    }
    const approved = await owner.query<{ id: string; review_revision: string; currency: string }>(
      `SELECT id, review_revision::text AS review_revision, currency FROM "Invoice"
       WHERE customer_id = $1 AND invoice_is_approved(customer_id, id) ORDER BY id`,
      [w.customerId],
    );
    const items = approved.rows.map((row) => ({
      invoice_id: row.id,
      disputable: "0.00",
      do_not_pursue: (options.doNotPursue ?? []).includes(row.id),
      superseded_by: "",
      hold: null,
    }));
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
          ...(options.policy === true ? { time_limit_policy: "time-limits-v1" } : {}),
          eligibility_revision: eligibility.rows[0]?.value,
          inputs_loaded_at: new Date().toISOString(),
          invoice_ids: approved.rows.map((row) => row.id),
          invoice_revisions: Object.fromEntries(approved.rows.map((row) => [row.id, row.review_revision])),
          invoices: { day0: items, day1: items },
          needs_info: { day0: notesOf(options.needsInfo), day1: notesOf(options.needsInfo) },
          not_evaluable: { day0: notesOf(options.notEvaluable), day1: notesOf(options.notEvaluable) },
        }),
      ],
    );
    const runId = required(inserted.rows[0]?.id);
    for (const seed of seeds) {
      await owner.query(
        `INSERT INTO "Finding" (
           customer_id, invoice_id, processing_run_id, rule, rule_version, ground, citations, line_ids, expected, actual,
           disputable_amount, currency, evidence, explain, convention, finding_status_id, time_limit, defense_only, party_kind
         )
         SELECT $1, $2, $3, $10, 2, 'billing_error', '["46 CFR 541.7"]'::jsonb, to_jsonb(ARRAY[s.line_key]), 'free', 'billed',
                $5::numeric, $6, '[{"field":"amount","page":2},{"field":"charged_dates","page":3}]'::jsonb,
                $7, $8, s.id, $9, false, 'ocean_carrier'
         FROM "FindingStatus" s WHERE s.id = $4`,
        [
          w.customerId,
          seed.invoiceId,
          runId,
          seed.statusId,
          seed.amount,
          seed.currency ?? "USD",
          `Charged during free time ${seed.amount}`,
          seed.convention ?? "day1",
          seed.timeLimit ?? "open",
          seed.rule ?? "R3",
        ],
      );
    }
    if (options.publish !== false) await publish(w);
    return runId;
  }

  async function publish(w: World): Promise<void> {
    expect(await recordPublication(sqlOf(app), w.customerId, "Ada")).toBe(true);
  }

  async function validate(w: World, statusId: string): Promise<void> {
    await transitionFinding(sqlOf(app), { customerId: w.customerId, findingStatusId: statusId, step: { to: "validated", actor: "Ada" } });
  }

  async function approve(w: World, statusId: string, runId: string, source: "customer" | "staff" = "customer"): Promise<void> {
    await transitionFinding(sqlOf(app), {
      customerId: w.customerId,
      findingStatusId: statusId,
      step: { to: "approved", actor: ADA.name, sub: ADA.sub, runId, source, convention: "day1", instructionNote: "Email from Harbor" },
    });
  }

  async function send(w: World, statusId: string): Promise<void> {
    await sendByHandForTest(sqlOf(owner), { delivery: TEST_DELIVERY, customerId: w.customerId, findingStatusId: statusId, actor: "Ada", sub: ADA.sub });
  }

  async function sentFinding(w: World, amount: string): Promise<string> {
    const statusId = await status(w, inv(w, 0), "ln_1");
    await validate(w, statusId);
    const runId = await run(w, [{ invoiceId: inv(w, 0), statusId, amount }]);
    await approve(w, statusId, runId);
    await send(w, statusId);
    return statusId;
  }

  async function latestSend(statusId: string): Promise<string> {
    const row = await owner.query<{ id: string }>(
      `SELECT id FROM "FindingSubmission" WHERE finding_status_id = $1 ORDER BY sent_at DESC, id DESC LIMIT 1`,
      [statusId],
    );
    return required(row.rows[0]?.id);
  }

  async function accept(w: World, statusId: string, agreedAmount: string): Promise<void> {
    await transitionFinding(sqlOf(app), {
      customerId: w.customerId,
      findingStatusId: statusId,
      step: { to: "accepted", actor: "Ada", sub: ADA.sub, findingSubmissionId: await latestSend(statusId), replyRef: `reply-${randomUUID()}`, agreedAmount },
    });
  }

  async function reject(w: World, statusId: string): Promise<void> {
    await transitionFinding(sqlOf(app), {
      customerId: w.customerId,
      findingStatusId: statusId,
      step: { to: "rejected", actor: "Ada", sub: ADA.sub, findingSubmissionId: await latestSend(statusId), replyRef: "Carrier email 12" },
    });
  }

  async function drop(w: World, statusId: string): Promise<void> {
    await transitionFinding(sqlOf(app), {
      customerId: w.customerId,
      findingStatusId: statusId,
      step: { to: "dropped", actor: "Ada", reason: `Internal: account manager asked ${randomUUID()}` },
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

  async function read(w: World) {
    return withPortalMoney(w.account, async (reads: PortalMoneyReads) => {
      const invoices = await reads.invoices();
      const findings = [];
      for (const invoice of invoices) findings.push(...(await reads.findings(invoice.invoice_id)));
      return { invoices, findings, totals: await reads.totals() };
    });
  }

  async function findingsOf(w: World, invoiceId: string | undefined) {
    return withPortalMoney(w.account, (reads) => reads.findings(required(invoiceId)));
  }

  async function readOld(w: World) {
    return withPortalQuery(w.account.customer, async (views) => ({ invoices: await views.invoices(), findings: await views.findings() }));
  }

  /** The old views show the same findings as the new reads, and never a summed disputable amount. */
  async function expectOldMatches(w: World): Promise<void> {
    const fresh = await read(w);
    const old = await readOld(w);
    const numbers = new Map(fresh.invoices.map((row) => [row.invoice_id, row.invoice_number]));
    const expected: { invoice_number: string; title: string; plain_text: string }[] = [];
    for (const invoice of fresh.invoices) {
      for (const finding of await findingsOf(w, invoice.invoice_id)) {
        expected.push({ invoice_number: required(numbers.get(invoice.invoice_id)), title: finding.title, plain_text: finding.reason });
      }
    }
    const sort = (rows: { invoice_number: string; plain_text: string }[]) =>
      [...rows].sort((a, b) => `${a.invoice_number}${a.plain_text}`.localeCompare(`${b.invoice_number}${b.plain_text}`));
    expect(sort(old.findings.map(({ invoice_number, title, plain_text }) => ({ invoice_number, title, plain_text })))).toEqual(sort(expected));
    for (const row of old.invoices) expect(row.disputable).toBeNull();
  }

  async function revision(invoiceId: string): Promise<string> {
    const row = await owner.query<{ value: string }>(`SELECT review_revision::text AS value FROM "Invoice" WHERE id = $1`, [invoiceId]);
    return required(row.rows[0]?.value);
  }
});

/** Rule notes as the rules run stores them: the rule, the printed number, the invoice id, and why. */
function notesOf(notes: Note[] | undefined): unknown[] {
  return (notes ?? []).map((note) => ({
    rule: note.rule,
    ...(note.missing === undefined ? {} : { missing: note.missing }),
    invoice_id: "SYN-1006",
    invoice_db_id: note.invoiceId,
  }));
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
  cobalt_line: ocean_carrier
  northbay_line: ocean_carrier
`;
}

async function storeReady(db: Client, where: { customerId: string; documentId: string }, currency: string): Promise<string> {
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
  const stored = await db.query<{ id: string }>(`SELECT store_extraction($1::jsonb) AS id`, [
    JSON.stringify({
      customer_id: where.customerId,
      document_id: where.documentId,
      invoice_number: `SL-${extraction.slice(-5)}`,
      billing_party: "Sample",
      billed_party: "Buyer",
      currency,
      invoice_date: "2026-02-25",
      due_date: null,
      page_count: 1,
      unresolved: [],
      extraction_record: {
        extraction_policy: "extract-v1",
        extraction_id: extraction,
        page_set: { complete: true, pages: [1], pdf_page_count: 1, missing: [], duplicate: [], out_of_range: [] },
      },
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
    }),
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
