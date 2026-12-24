import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DISPUTE_TEMPLATE_VERSION, ELEMENT_KEYS, type ElementKey } from "dd-core";
import { Client } from "pg";
import { loadPortalOverview, resolvePortalCustomer } from "portal";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { previewStatus } from "../app/(signed-in)/customers/dispute-draft-preview-view";
import { draftRow } from "../app/(signed-in)/customers/dispute-drafts-view";
import { readDraftPreview } from "../dispute-draft-preview";
import { DISPUTE_BATCH, DRAFT_WRITER, draftCandidates, draftStates, generateDisputeDrafts, type DraftResult, type DraftTrigger, type DraftWriter } from "../dispute-drafts";
import { reconcileDisputeDrafts } from "../dispute-drafts-command";
import { addDisputeContact } from "../dispute-contacts";
import { recordLegalName } from "../dispute-representation";
import { transitionFinding } from "../finding-status";
import { readFindingsBoard, type ConventionSlice, type FindingsBoard } from "../findings-data";
import { recordPublication } from "../publish";
import { recordApproval, recordBillingParty, type ReviewSql } from "../review-data";
import { runCustomerChecks } from "../rules-run";
import { insertSettingsVersion } from "../settings";
import { checkDigit } from "../../../../fixtures/synthetic/iso6346.mjs";
import { prepareReport } from "../../../dd-worker/src/report/load";
import { appDatabaseUrl, testDatabaseUrl } from "./guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./test-role";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ADA = { name: "Ada", sub: "sub-ada" };

type Line = { id: string; charge?: string; from: string; to: string; days: number; rate: string; amount: string; container?: string };
type Spec = {
  number: string;
  date?: string;
  total: string;
  availability?: string;
  absent?: ElementKey[];
  lines: Line[];
  currency?: string;
  /** The printed dispute deadline. */
  deadline?: string;
};
type World = { customerId: string; configId: string; invoices: string[] };
type Finding = { id: string; status_id: string; rule: string; amount: string; expected: string; actual: string; status: string; invoice_id: string };
type Version = {
  id: string;
  version_number: number;
  subject: string;
  body: string;
  template_version: string;
  trigger: string;
  original_total: string | null;
  original_total_state: string;
  requested_amount: string | null;
  amount_state: string;
  amount_reason: string | null;
  change_reasons: string[];
};

/**
 * D1b's generator on a migrated database, with dd_app's own login. The checks are the real ones
 * (runCustomerChecks), so every finding, its fixed wording and the run's own money-v2 figure come from the
 * rules, and the amounts in a stored draft come from counted() through the store function's limits.
 */
describe("dispute draft generation (D1b)", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let seq = 0;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_dispute_generation_test";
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
    app = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    await app.connect();
  }, 180_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
  });

  const MIXED: Spec = { number: "EXL-1", total: "1000.00", availability: "2026-02-12", absent: ["rates", "cert_no_contribution"], lines: LINES };
  const EARLIER: Spec = {
    number: "EXL-A",
    date: "2026-02-18",
    total: "250.00",
    availability: "2026-02-01",
    lines: [{ id: "ln_1", from: "2026-02-13", to: "2026-02-14", days: 2, rate: "125.00", amount: "250.00" }],
  };
  /** R3 (500.00), R4 (100.00) and R5 (250.00) on the same lines: 850.00 added up, 500.00 counted, since every overlapping day is free. */
  const OVERLAPPING: Spec = { number: "EXL-B", total: "1100.00", availability: "2026-02-12", lines: [required(LINES[0]), { ...required(LINES[1]), amount: "600.00" }] };
  const ARITHMETIC: Spec = { number: "EXL-4", total: "1100.00", availability: "2026-02-01", lines: [required(LINES[0]), { ...required(LINES[1]), amount: "600.00" }] };

  // -------------------------------------------------------------------------
  describe("one draft per invoice, from the real checks", () => {
    it("writes R1 beside R3 as one email: the invoice total stays R1's, the request is R3's alone", async () => {
      const w = await world("mixed", [MIXED]);
      const found = await check(w);
      expect(found.map((f) => [f.rule, f.amount])).toEqual([
        ["R1", "1000.00"],
        ["R3", "400.00"],
      ]);
      // The run's own money-v2 figure for the invoice: R1 claims the whole total, so it is 1,000.00, not 1,400.00.
      expect(await runFigure(w, inv(w, 0))).toBe("1000.00");
      expect(await generate(w)).toEqual([{ invoiceId: inv(w, 0), outcome: "created", reason: null, detail: null }]);

      const version = required(await latest(inv(w, 0)));
      expect(version).toMatchObject({
        version_number: 1,
        template_version: DISPUTE_TEMPLATE_VERSION,
        trigger: "publish",
        original_total: "1000.00",
        original_total_state: "complete",
        requested_amount: "400.00",
        amount_state: "established",
        amount_reason: null,
      });
      expect(version.subject).toBe("Invoice EXL-1 (B/L EXLN4471029): request for information and review");
      expect(version.body).toBe(`Hello,

Tidemark writes on behalf of Harbor Home Goods, the billed party for this invoice, who has authorized us to handle this review. The authorization is attached.

We are writing about invoice EXL-1 dated February 25, 2026, for demurrage on bill of lading EXLN4471029, container SLLU0000048. The invoice total is USD 1,000.00.

We reviewed the invoice and ask you to look at the following items.

1. Information we could not locate
We could not locate the following information on invoice EXL-1:
- The rate or rates that apply.
- A statement confirming that your company's performance did not cause or contribute to the charges.
Please review the invoice and let us know whether it can be corrected, reduced or withdrawn.

2. Free time under the contract terms
Service contract SC-SYNTH-001 provides 5 free days of demurrage. The invoice charges demurrage for container SLLU0000048 for 8 days, February 13 through February 20, 2026, for USD 1,000.00. Counting February 12, 2026, the container availability date, as the first day of free time, 4 of those days are chargeable under the contract terms, for USD 600.00. Please review this difference.

We request a review and adjustment of USD 400.00 on this invoice. Please send a corrected invoice or a credit note, or let us know if you need more information.

Thank you,`);
      // The finding's explanation is never copied.
      for (const finding of found) expect(version.body).not.toContain(finding.expected);
      const explain = await owner.query<{ explain: string }>(`SELECT explain FROM "Finding" WHERE invoice_id = $1`, [inv(w, 0)]);
      for (const row of explain.rows) expect(version.body).not.toContain(row.explain);

      const stored = await owner.query<{ rule: string; position: number; amount_role: string; original_amount: string }>(
        `SELECT rule, position, amount_role, original_amount::text AS original_amount FROM "DisputeDraftFinding" WHERE version_id = $1 ORDER BY position`,
        [version.id],
      );
      expect(stored.rows).toEqual([
        { rule: "R1", position: 1, amount_role: "whole_invoice", original_amount: "1000.00" },
        { rule: "R3", position: 2, amount_role: "counted", original_amount: "400.00" },
      ]);
      const evidence = await owner.query<{ kind: string; n: number }>(
        `SELECT kind, count(*)::int AS n FROM "DisputeDraftEvidence" WHERE version_id = $1 GROUP BY kind ORDER BY kind`,
        [version.id],
      );
      expect(evidence.rows.map((row) => row.kind)).toEqual(expect.arrayContaining(["charge_line", "contract_term", "element"]));
      const attachments = await owner.query<{ role: string; suggested: boolean }>(`SELECT role, suggested FROM "DisputeDraftAttachment" WHERE version_id = $1`, [version.id]);
      expect(attachments.rows).toEqual([{ role: "invoice", suggested: true }]);
      expect(await events(inv(w, 0))).toEqual([{ outcome: "created", reason_code: "first_version", detail: "First draft for this invoice.", trigger: "publish" }]);
    });

    it("is idempotent: the same inputs write nothing more, on any trigger, and at the same moment", async () => {
      const w = await world("idempotent", [MIXED]);
      await check(w);
      const both = await Promise.all([generate(w), generate(w, "reconcile", w.invoices, owner)]);
      expect(both.map((results) => results[0]?.outcome).sort()).toEqual(["created", "unchanged"]);
      expect(await countRows("DisputeDraftVersion", inv(w, 0))).toBe(1);
      const before = await snapshot();
      for (const trigger of ["publish", "finding_status", "contact", "staff_retry", "reconcile"] as const) {
        expect((await generate(w, trigger))[0]?.outcome).toBe("unchanged");
      }
      expect(await snapshot()).toEqual(before);
    });

    it("counts overlapping R3, R4 and R5 once, exactly as the run did, and names the earlier invoice without suggesting it", async () => {
      const w = await world("overlap", [EARLIER, OVERLAPPING]);
      const found = (await check(w)).filter((f) => f.invoice_id === inv(w, 1));
      expect(found.map((f) => [f.rule, f.amount])).toEqual([
        ["R3", "500.00"],
        ["R4", "100.00"],
        ["R5", "250.00"],
      ]);
      const results = await generate(w);
      expect(results.map((r) => r.outcome)).toEqual(["not_eligible", "created"]);
      const version = required(await latest(inv(w, 1)));
      // 500.00 + 100.00 + 250.00 is 850.00. counted() gives 500.00, the figure the run itself recorded.
      expect(await runFigure(w, inv(w, 1))).toBe("500.00");
      expect(version).toMatchObject({ original_total: "500.00", original_total_state: "complete", requested_amount: "500.00", amount_state: "established" });
      expect(version.body).toContain("1. Free time under the contract terms\n");
      expect(version.body).toContain(
        "2. Charge amount does not match the days and rate\nThe invoice charges demurrage for container SLLU0000048 from February 17 through February 20, 2026: 4 days at USD 125.00 per day, shown as USD 600.00. 4 days at USD 125.00 per day is USD 500.00. Please review this charge.",
      );
      expect(version.body).toContain(
        "3. Charges for overlapping dates\nThis invoice charges demurrage for container SLLU0000048 from February 13 through February 16, 2026. Invoice EXL-A dated February 18, 2026 also charges demurrage for this container from February 13 through February 14, 2026. The charges cover overlapping dates, February 13 through February 14, 2026 (2 days). Please clarify the basis for both charges.",
      );
      expect(version.body).toContain("We request a review and adjustment of USD 500.00 on this invoice.");
      expect(version.body).not.toMatch(/twice|duplicate|850/i);
      const attachments = await owner.query<{ role: string; suggested: boolean; reason: string; source_invoice_id: string }>(
        `SELECT role, suggested, reason, source_invoice_id FROM "DisputeDraftAttachment" WHERE version_id = $1 ORDER BY role`,
        [version.id],
      );
      expect(attachments.rows).toEqual([
        { role: "invoice", suggested: true, reason: "disputed_invoice", source_invoice_id: inv(w, 1) },
        { role: "related_invoice", suggested: false, reason: "may_disclose_other_charges", source_invoice_id: inv(w, 0) },
      ]);
    });

    it("asks for no dollars when only R1 was found, and writes for an NVOCC invoice too", async () => {
      const w = await world("r1", [{ ...MIXED, availability: "2026-02-01" }], "nvocc");
      const found = await check(w);
      expect(found.map((f) => f.rule)).toEqual(["R1"]);
      expect((await generate(w))[0]?.outcome).toBe("created");
      const version = required(await latest(inv(w, 0)));
      expect(version).toMatchObject({ original_total: "1000.00", original_total_state: "complete", requested_amount: null, amount_state: "not_established", amount_reason: "whole_invoice_only" });
      expect(version.body).toContain("Please review the invoice and let us know whether it can be corrected, reduced or withdrawn.");
      expect(version.body).not.toContain("We request a review and adjustment of");
      expect(version.body).not.toMatch(/USD 0\.00/);
    });

    it("stores no dollars when the run recorded no figure for the invoice, and never 0.00", async () => {
      const w = await world("unknown", [ARITHMETIC]);
      expect((await check(w, { publish: false })).map((f) => [f.rule, f.amount])).toEqual([["R4", "100.00"]]);
      // A run that recorded no money-v2 figure for this invoice.
      await asReplica(async () => {
        await owner.query(
          `UPDATE "ProcessingRun" r SET page_records = jsonb_set(jsonb_set(r.page_records,
               '{invoices,day0}', (SELECT jsonb_agg(item - 'disputable') FROM jsonb_array_elements(r.page_records->'invoices'->'day0') item)),
               '{invoices,day1}', (SELECT jsonb_agg(item - 'disputable') FROM jsonb_array_elements(r.page_records->'invoices'->'day1') item))
           WHERE r.customer_id = $1 AND r.kind = 'rules'`,
          [w.customerId],
        );
      });
      await publish(w);
      expect(await runFigure(w, inv(w, 0))).toBeNull();
      expect((await generate(w))[0]?.outcome).toBe("created");
      const version = required(await latest(inv(w, 0)));
      expect(version).toMatchObject({ original_total: null, original_total_state: "not_calculable", requested_amount: null, amount_state: "not_established", amount_reason: "calculated_amount_unknown" });
      expect(version.body).toContain("Please review this charge.");
      expect(version.body).not.toContain("We request a review and adjustment of");
    });

    it("is refused by the database when its amount is above the run's figure, and the refusal is recorded", async () => {
      const w = await world("refused", [ARITHMETIC]);
      await check(w);
      expect(await runFigure(w, inv(w, 0))).toBe("100.00");
      // The generator's own figure is the run's. A payload changed on the way is stopped by the store function.
      const tampered = intercept(app, async (values) => {
        values[3] = String(values[3]).replace('"requested_amount":"100.00"', '"requested_amount":"100.01"');
      });
      const done = await generateDisputeDrafts(tampered, { customerId: w.customerId, invoiceIds: w.invoices, trigger: "publish", actor: "system" });
      expect(done.results[0]).toMatchObject({ outcome: "failed", reason: "store_refused" });
      expect(await latest(inv(w, 0))).toBeNull();
      expect((await events(inv(w, 0))).map((e) => [e.outcome, e.reason_code])).toEqual([["failed", "store_refused"]]);
      expect((await generate(w))[0]?.outcome).toBe("created");
      expect(required(await latest(inv(w, 0)))).toMatchObject({ original_total: "100.00", requested_amount: "100.00" });
    });
  });

  // -------------------------------------------------------------------------
  describe("each wrongly charged day once, and holds (money-v2)", () => {
    /** Free time through February 16 (400.00), and February 19 and 20 also billed on EXL-C at 125.00. */
    const BOTH: Spec = { number: "EXL-D", total: "1000.00", availability: "2026-02-12", lines: LINES };
    const LATE_DAYS: Spec = {
      number: "EXL-C",
      date: "2026-02-22",
      total: "250.00",
      availability: "2026-02-01",
      lines: [{ id: "ln_1", from: "2026-02-19", to: "2026-02-20", days: 2, rate: "125.00", amount: "250.00" }],
    };

    it("asks for free time and the overlap on other days in one amount, the same everywhere, and the database takes no other", async () => {
      const w = await world("both", [LATE_DAYS, BOTH]);
      const found = (await check(w)).filter((f) => f.invoice_id === inv(w, 1));
      expect(found.map((f) => [f.rule, f.amount])).toEqual([
        ["R3", "400.00"],
        ["R5", "250.00"],
      ]);
      // The contract price of February 19 and 20 is 150.00 a day, not the 125.00 billed: 400.00 + 300.00.
      expect(await runFigure(w, inv(w, 1))).toBe("700.00");
      for (const other of ["699.99", "700.01", "650.00"]) {
        const tampered = intercept(app, async (values) => {
          values[3] = String(values[3]).replace('"requested_amount":"700.00"', `"requested_amount":"${other}"`);
        });
        const done = await generateDisputeDrafts(tampered, { customerId: w.customerId, invoiceIds: [inv(w, 1)], trigger: "publish", actor: "system" });
        expect(done.results[0], other).toMatchObject({ outcome: "failed", reason: "store_refused" });
      }
      // Leaving the amount out is refused too: the days give one.
      for (const reason of ["calculated_amount_unknown", "calculated_amount_zero"]) {
        const emptied = intercept(app, async (values) => {
          values[3] = JSON.stringify({ ...(JSON.parse(String(values[3])) as object), requested_amount: null, amount_state: "not_established", amount_reason: reason });
        });
        const done = await generateDisputeDrafts(emptied, { customerId: w.customerId, invoiceIds: [inv(w, 1)], trigger: "publish", actor: "system" });
        expect(done.results[0], reason).toMatchObject({ outcome: "failed", reason: "store_refused" });
      }
      expect(await latest(inv(w, 1))).toBeNull();
      expect((await generate(w, "staff_retry", [inv(w, 1)]))[0]?.outcome).toBe("created");
      const version = required(await latest(inv(w, 1)));
      expect(version).toMatchObject({ original_total: "700.00", requested_amount: "700.00", amount_state: "established" });
      expect(version.body).toContain("We request a review and adjustment of USD 700.00 on this invoice.");

      // Staff see how it was made.
      const preview = required(required(await readDraftPreview(sqlOf(app), w.customerId, inv(w, 1))).version);
      expect(preview).toMatchObject({ requestedAmount: "700.00", calculation: "400.00 free time + 300.00 already billed on invoice EXL-C" });
      // The email says so itself (v4): its listed findings add up to 650.00.
      expect(version.body).toContain(
        "The amount requested below is USD 700.00: USD 400.00 for item 1 and USD 300.00 that item 1 still leaves as charged for the overlapping dates in item 2. Each day is counted once.",
      );
      const slice = await boardSlice(w, inv(w, 1));
      expect(slice).toMatchObject({ disputable: "700.00", held: null, calculation: "400.00 free time + 300.00 already billed on an earlier invoice" });
      expect(await portalValidated(w)).toEqual([{ currency: "USD", amount: "700.00", invoices: 1, changed: 0, pending: 0 }]);
    });

    it("counts only the findings in the email: with the overlap dropped only free time is asked for, and the reverse", async () => {
      const w = await world("dropped-overlap", [LATE_DAYS, BOTH]);
      const found = (await check(w)).filter((f) => f.invoice_id === inv(w, 1));
      await drop(w, required(found.find((f) => f.rule === "R5")).status_id);
      expect((await generate(w, "finding_status", [inv(w, 1)]))[0]?.outcome).toBe("created");
      expect(required(await latest(inv(w, 1)))).toMatchObject({ requested_amount: "400.00" });

      const v = await world("dropped-free-time", [LATE_DAYS, BOTH]);
      const other = (await check(v)).filter((f) => f.invoice_id === inv(v, 1));
      await drop(v, required(other.find((f) => f.rule === "R3")).status_id);
      expect((await generate(v, "finding_status", [inv(v, 1)]))[0]?.outcome).toBe("created");
      expect(required(await latest(inv(v, 1)))).toMatchObject({ requested_amount: "250.00" });
    });

    const PAID_UP = "2026-02-01";

    it("asks for one finding alone while the other is not validated, which is the only way staff leave one out today", async () => {
      for (const [rule, amount] of [["R3", "400.00"], ["R5", "250.00"]] as const) {
        const w = await world(`only-${rule}`, [LATE_DAYS, BOTH]);
        const found = (await check(w, { validate: false })).filter((f) => f.invoice_id === inv(w, 1));
        await validate(w, required(found.find((f) => f.rule === rule)).status_id);
        expect((await generate(w, "finding_status", [inv(w, 1)]))[0]?.outcome, rule).toBe("created");
        expect(required(await latest(inv(w, 1))), rule).toMatchObject({ requested_amount: amount, original_total: amount });
        expect((await findings(w)).filter((f) => f.invoice_id === inv(w, 1)).map((f) => `${f.rule} ${f.status}`).sort(), rule).toEqual(
          rule === "R3" ? ["R3 validated", "R5 identified"] : ["R3 identified", "R5 validated"],
        );
        expect(await portalValidated(w), rule).toEqual([{ currency: "USD", amount, invoices: 1, changed: 0, pending: 0 }]);
      }
    });

    it("holds an invoice for a finding nobody has validated, on the staff page and for the email alike", async () => {
      const w = await world("short-identified", [{ ...BOTH, total: "900.00", absent: ["cert_no_contribution"] }]);
      const found = await check(w, { validate: false });
      expect(found.map((f) => f.rule)).toEqual(["R1", "R3"]);
      await validate(w, required(found.find((f) => f.rule === "R1")).status_id);
      expect((await boardSlice(w, inv(w, 0))).held?.reasons).toHaveLength(1);
      expect(await basisOf(w, inv(w, 0))).toMatchObject({ reason: "amount_held", holds: [{ code: "short_total" }] });
      expect((await generate(w))[0]).toMatchObject({ outcome: "not_eligible", reason: "amount_held" });
      expect(await portalValidated(w)).toEqual([{ currency: "USD", amount: "0.00", invoices: 0, changed: 0, pending: 1 }]);
    });

    /** Changes the stored day records of one finding, past every check, and says what each reader makes of it. */
    async function withDays(w: World, target: string, findingId: string, days: unknown): Promise<{ basis: string; held: boolean; total: string | undefined; portal: string; report: string }> {
      const before = await owner.query<{ days: unknown }>(`SELECT day_amounts AS days FROM "Finding" WHERE id = $1`, [findingId]);
      const set = async (value: unknown) =>
        asReplica(async () => {
          await owner.query(`UPDATE "Finding" SET day_amounts = $2::jsonb WHERE id = $1`, [findingId, value === null ? null : JSON.stringify(value)]);
        });
      await set(days);
      try {
        return await readers(w, target);
      } finally {
        await set(before.rows[0]?.days ?? null);
      }
    }

    async function readers(w: World, target: string) {
      const basis = await basisOf(w, target);
      const held = (await boardSlice(w, target)).held;
      const total = (await board(w)).day1Total?.amount;
      const [portal] = await portalValidated(w);
      const run = await owner.query<{ id: string }>(`SELECT id FROM "ProcessingRun" WHERE customer_id = $1 AND kind = 'rules' ORDER BY finished_at DESC, id DESC LIMIT 1`, [w.customerId]);
      const firm = await owner.query<{ version: number }>(`SELECT max(version) AS version FROM "FirmProfileVersion"`);
      const report = await prepareReport(sqlOf(app), w.customerId, { rulesRunId: required(run.rows[0]).id, firmVersion: required(firm.rows[0]).version, actor: "Ada" }, async () => new Uint8Array()).then(
        () => "built",
        (error: unknown) => (error instanceof Error ? error.message : "failed"),
      );
      return {
        basis: basis.eligible === true ? "ok" : (basis.holds as { code: string }[] | undefined ?? []).map((item) => item.code).join(),
        held: held !== null && held !== undefined,
        total,
        portal: portal === undefined ? "none" : portal.pending > 0 ? "pending" : portal.amount,
        report,
      };
    }

    const UNPROVEN = { basis: "day_records", held: true, total: "0.00", portal: "pending", report: "The days behind an amount do not add up. Run checks again." };

    for (const rule of ["R3", "R5"] as const) {
      it(`agrees everywhere that day records which prove nothing hold the invoice: ${rule} alone`, async () => {
        const amount = rule === "R3" ? "400.00" : "250.00";
        const w = await world(`days-${rule}`, rule === "R3" ? [BOTH] : [LATE_DAYS, { ...BOTH, availability: PAID_UP }]);
        const target = required(w.invoices.at(-1));
        const [finding, ...others] = (await check(w)).filter((f) => f.invoice_id === target);
        expect([finding?.rule, finding?.amount, others]).toEqual([rule, amount, []]);
        const id = required(finding).id;
        const stored = await owner.query<{ days: { day: string; amount: string; earlier_invoice_id?: string }[] }>(`SELECT day_amounts AS days FROM "Finding" WHERE id = $1`, [id]);
        const days = required(stored.rows[0]).days;
        const last = required(days.at(-1));
        expect(await withDays(w, target, id, days)).toEqual({ basis: "ok", held: false, total: amount, portal: amount, report: "built" });
        for (const [name, broken] of [
          ["missing", null],
          ["a day twice", [...days, last]],
          ["a day twice in place of another", [...days.slice(0, -1), required(days.at(-2))]],
          ["a wrong amount", [...days.slice(0, -1), { ...last, amount: "1.00" }]],
          ["a day outside the lines", [...days.slice(0, -1), { ...last, day: "2026-02-21" }]],
        ] as const) {
          expect(await withDays(w, target, id, broken), `${rule} ${name}`).toEqual(UNPROVEN);
        }
      }, 60_000);
    }

    it("checks each overlapping day against the earlier invoice itself: customer, carrier, date, container, charge and day", async () => {
      const w = await world("earlier-checked", [
        LATE_DAYS,
        { ...BOTH, availability: PAID_UP },
        elsewhere({ ...LATE_DAYS, number: "EXL-BOX" }),
        { ...LATE_DAYS, number: "EXL-DAYS", lines: [{ ...required(LATE_DAYS.lines[0]), from: "2026-02-21", to: "2026-02-22" }] },
        { ...LATE_DAYS, number: "EXL-FREE", lines: [{ ...required(LATE_DAYS.lines[0]), charge: "detention" }] },
        elsewhere({ ...LATE_DAYS, number: "EXL-NEXT", date: "2026-02-26" }, "SLLU0000011"),
      ]);
      const other = await world("earlier-elsewhere", [LATE_DAYS]);
      const target = inv(w, 1);
      const finding = required((await check(w)).find((f) => f.invoice_id === target));
      expect([finding.rule, finding.amount]).toEqual(["R5", "250.00"]);
      const naming = (id: string | undefined) => ["2026-02-19", "2026-02-20"].map((day) => ({ day, amount: "125.00", ...(id === undefined ? {} : { earlier_invoice_id: id }) }));
      const good = { basis: "ok", held: false, total: "250.00", portal: "250.00", report: "built" };
      expect(await withDays(w, target, finding.id, naming(inv(w, 0)))).toEqual(good);
      for (const [name, id] of [
        ["none named", undefined],
        ["not an invoice", "EXL-C"],
        ["unknown", randomUUID()],
        ["itself", target],
        ["another customer's", inv(other, 0)],
        ["another container", inv(w, 2)],
        ["other days", inv(w, 3)],
        ["another charge", inv(w, 4)],
        ["a later invoice", inv(w, 5)],
      ] as const) {
        expect(await withDays(w, target, finding.id, naming(id)), name).toEqual(UNPROVEN);
      }
      // One wrong day is enough.
      expect(await withDays(w, target, finding.id, [required(naming(inv(w, 0))[0]), required(naming(inv(w, 3))[1])])).toEqual(UNPROVEN);

      // The right invoice, changed underneath: another carrier, the same date, or a line that was waived.
      const changes: [string, string, string][] = [
        [
          "another carrier",
          `UPDATE "AuditEvent" SET payload = jsonb_set(payload, '{party_id}', '"other_line"') WHERE id = (SELECT approved_event_id FROM "Invoice" WHERE id = $1)`,
          `UPDATE "AuditEvent" SET payload = jsonb_set(payload, '{party_id}', '"sample_line"') WHERE id = (SELECT approved_event_id FROM "Invoice" WHERE id = $1)`,
        ],
        [
          "the same date",
          `UPDATE "ElementValue" SET value = '2026-02-25' WHERE invoice_id = $1 AND element_key = 'invoice_date'`,
          `UPDATE "ElementValue" SET value = '2026-02-22' WHERE invoice_id = $1 AND element_key = 'invoice_date'`,
        ],
        ["a waived line", `UPDATE "ChargeLine" SET amount = 0 WHERE invoice_id = $1`, `UPDATE "ChargeLine" SET amount = 250 WHERE invoice_id = $1`],
      ];
      for (const [name, change, undo] of changes) {
        await asReplica(async () => void (await owner.query(change, [inv(w, 0)])));
        expect(await basisOf(w, target), name).toMatchObject({ reason: "amount_held", holds: [{ code: "day_records" }] });
        expect((await boardSlice(w, target)).held, name).not.toBeNull();
        await asReplica(async () => void (await owner.query(undo, [inv(w, 0)])));
      }
      expect(await basisOf(w, target)).toMatchObject({ eligible: true });
    }, 90_000);

    const SHORT: { name: string; rules: string[]; specs: Spec[]; lines: string }[] = [
      { name: "free time alone", rules: ["R3"], specs: [{ ...BOTH, total: "999.99" }], lines: "1000.00" },
      { name: "arithmetic alone", rules: ["R4"], specs: [{ ...ARITHMETIC, total: "1099.99" }], lines: "1100.00" },
      { name: "an overlap alone", rules: ["R5"], specs: [LATE_DAYS, { ...BOTH, availability: PAID_UP, total: "999.99" }], lines: "1000.00" },
      { name: "free time with an overlap", rules: ["R3", "R5"], specs: [LATE_DAYS, { ...BOTH, total: "999.99" }], lines: "1000.00" },
    ];
    for (const item of SHORT) {
      it(`holds an invoice whose printed total is below its lines: ${item.name}`, async () => {
        const w = await world("short", item.specs);
        const target = inv(w, item.specs.length - 1);
        const total = required(item.specs.at(-1)).total;
        expect((await check(w)).filter((f) => f.invoice_id === target).map((f) => f.rule)).toEqual(item.rules);
        expect(await basisOf(w, target)).toMatchObject({ eligible: false, reason: "amount_held", holds: [{ code: "short_total", total, lines: item.lines }] });
        await generate(w);
        expect(await latest(target)).toBeNull();
        const reason = `The printed total, ${total} USD, is below the printed lines, ${item.lines} USD. The difference may already cover the charge in question.`;
        const slice = await boardSlice(w, target);
        expect(slice.disputable).toBe("0.00");
        expect(slice.held?.reasons).toEqual([reason]);
        expect(draftRow(required((await draftStates(sqlOf(app), w.customerId)).find((row) => row.invoiceId === target)))).toMatchObject({ label: "Amount held", action: null });
        expect(draftRow(required((await draftStates(sqlOf(app), w.customerId)).find((row) => row.invoiceId === target)))?.note).toContain(reason);
      });
    }

    it("leaves missing information and a late invoice on their own unchanged when the printed total is below the lines", async () => {
      for (const [rule, spec] of [
        ["R1", { ...BOTH, availability: PAID_UP, total: "900.00", absent: ["cert_no_contribution"] }],
        ["R2", { ...BOTH, availability: PAID_UP, total: "900.00", date: "2026-04-15" }],
      ] as const satisfies readonly (readonly [string, Spec])[]) {
        const w = await world("whole", [{ ...spec }]);
        expect((await check(w)).map((f) => [f.rule, f.amount])).toEqual([[rule, "900.00"]]);
        expect(await runFigure(w, inv(w, 0))).toBe("900.00");
        expect((await generate(w))[0]?.outcome).toBe("created");
        expect(required(await latest(inv(w, 0)))).toMatchObject({ original_total: "900.00", requested_amount: null, amount_reason: "whole_invoice_only" });
      }
    });

    it("does not hold a printed total equal to the lines or above them", async () => {
      const equal = await world("equal", [BOTH]);
      await check(equal);
      expect(await runFigure(equal, inv(equal, 0))).toBe("400.00");
      const above = await world("above", [{ ...BOTH, total: "1100.00" }]);
      expect((await check(above)).map((f) => [f.rule, f.amount])).toEqual([
        ["R3", "400.00"],
        ["R4", "100.00"],
      ]);
      expect(await runFigure(above, inv(above, 0))).toBe("500.00");
      expect((await generate(above))[0]?.outcome).toBe("created");
      expect(required(await latest(inv(above, 0)))).toMatchObject({ requested_amount: "500.00" });
    });

    it("ends the short-total hold once every finding it is about is dropped and missing information is left", async () => {
      const w = await world("short-dropped", [{ ...BOTH, total: "900.00", absent: ["cert_no_contribution"] }]);
      const found = await check(w);
      expect(found.map((f) => f.rule)).toEqual(["R1", "R3"]);
      expect(await basisOf(w, inv(w, 0))).toMatchObject({ reason: "amount_held" });
      await drop(w, required(found.find((f) => f.rule === "R3")).status_id);
      expect((await boardSlice(w, inv(w, 0))).held).toBeNull();
      expect((await generate(w, "finding_status"))[0]?.outcome).toBe("created");
      expect(required(await latest(inv(w, 0)))).toMatchObject({ original_total: "900.00", requested_amount: null });
    });

    it("holds an overlap it can't price, names the earlier invoice, and shows the dispute deadline to staff", async () => {
      const w = await world("unclear", [LATE_DAYS, { ...BOTH, total: "1100.00", lines: [required(LINES[0]), { ...required(LINES[1]), amount: "600.00" }], deadline: "Within 30 days of the invoice date" }]);
      await check(w);
      expect(await basisOf(w, inv(w, 1))).toMatchObject({ eligible: false, reason: "amount_held", holds: [{ code: "overlap_amount", invoices: ["EXL-C"] }] });
      const held = required((await boardSlice(w, inv(w, 1))).held);
      expect(held.reasons).toEqual(["The days also billed on invoice EXL-C can't be priced: a line's amount is not its days at its rate."]);
      expect(held.deadline).toBe("Dispute deadline on the invoice: Within 30 days of the invoice date (page 1).");
      await generate(w);
      expect(await latest(inv(w, 1))).toBeNull();
    });

    it("holds two invoices with the same date that bill the same days, each naming the other, and says when no deadline is known", async () => {
      const w = await world("same-date", [BOTH, { ...BOTH, number: "EXL-E", absent: ["dispute_timeframes"] }]);
      await check(w);
      expect(await basisOf(w, inv(w, 0))).toMatchObject({ reason: "amount_held", holds: [{ code: "overlap_same_date", invoices: ["EXL-E"] }] });
      expect(await basisOf(w, inv(w, 1))).toMatchObject({ reason: "amount_held", holds: [{ code: "overlap_same_date", invoices: ["EXL-D"] }] });
      const held = required((await boardSlice(w, inv(w, 1))).held);
      expect(held.reasons[0]).toContain("invoice EXL-D with the same invoice date");
      expect(held.deadline).toBe("No dispute deadline is known.");
      expect(await portalValidated(w)).toEqual([{ currency: "USD", amount: "0.00", invoices: 0, changed: 0, pending: 2 }]);
    });

    it("lists the affected invoices with the rollout's read-only query, before and after the new checks", async () => {
      // The overlap on EXL-P: only the earlier invoice's line is wrong (2 days at 125.00 shown as 260.00).
      const priced = elsewhere({ ...LATE_DAYS, number: "EXL-O", total: "260.00", lines: [{ ...required(LATE_DAYS.lines[0]), amount: "260.00" }] }, "SLLU0000011");
      const w = await world("query", [
        LATE_DAYS, BOTH, elsewhere({ ...BOTH, number: "EXL-S", total: "999.99" }), priced,
        elsewhere({ ...BOTH, number: "EXL-P", availability: "2026-02-01" }, "SLLU0000011"),
      ]);
      await check(w);
      expect(await listed(w)).toMatchObject([
        { invoice: "EXL-D", checks: "money-v2", email: "none", why: "free time and overlap", checks_amount: "700.00", missing_at_most: null, missing_exact: null, compared: null },
        { invoice: "EXL-P", why: "overlap amount, held by the new checks" },
        { invoice: "EXL-S", why: "short total, held by the new checks", checks_amount: "0.00" },
      ]);
      // As it reads before the rollout: the same checks stamped money-v1, with no word on holds.
      await asReplica(async () => {
        await owner.query(
          `UPDATE "ProcessingRun" SET page_records = jsonb_set(jsonb_set(page_records, '{money_policy}', '"money-v1"'),
             '{invoices,day1}', (SELECT jsonb_agg(item - 'hold') FROM jsonb_array_elements(page_records->'invoices'->'day1') item))
           WHERE customer_id = $1 AND kind = 'rules'`,
          [w.customerId],
        );
      });
      expect(await listed(w)).toMatchObject([
        { invoice: "EXL-D", checks: "money-v1", why: "free time and overlap", missing_at_most: "300.00", missing_exact: null },
        { invoice: "EXL-P", why: "overlap amount" },
        { invoice: "EXL-S", why: "short total" },
      ]);
    });

    it("counts the two missing-citation cases apart in the read-only query", async () => {
      // EXL-C cites no rule: it gets no checks, and EXL-D's overlap with it is never seen.
      const w = await world("citations", [{ ...LATE_DAYS, absent: ["applicable_rule"] }, BOTH]);
      const found = await check(w);
      expect(found.filter((f) => f.invoice_id === inv(w, 1)).map((f) => f.rule)).toEqual(["R3"]);
      expect(await counts(w)).toMatchObject({ approved_invoices: "2", earlier_left_out: "1", checks_skipped: "1" });
      // The later invoice without a citation: its own checks are skipped, and nothing is left out of another's.
      const v = await world("citations-later", [LATE_DAYS, { ...BOTH, absent: ["applicable_rule"] }]);
      expect((await check(v)).filter((f) => f.invoice_id === inv(v, 1)).map((f) => f.rule)).toEqual(["R1"]);
      expect(await counts(v)).toMatchObject({ approved_invoices: "2", earlier_left_out: "0", checks_skipped: "1" });
    });

    async function affected(): Promise<Record<string, unknown>[]> {
      const query = fs.readFileSync(path.join(webRoot, "../../docs/queries/overlap-money-v2.sql"), "utf8");
      return ((await owner.query(query)) as unknown as { rows: Record<string, unknown>[] }[]).flatMap((result) => result.rows);
    }

    async function listed(w: World) {
      return (await affected()).filter((row) => "missing_exact" in row && w.invoices.includes(String(row.invoice_id)));
    }

    /** Query 2 has one row per customer, and every world is called the same, so this one gets a name of its own. */
    async function counts(w: World) {
      await owner.query(`UPDATE "Customer" SET display_name = $2 WHERE id = $1`, [w.customerId, w.configId]);
      return (await affected()).find((row) => "checks_skipped" in row && row.customer === w.configId);
    }

    it("works out the same amount in the database as the checks did, over many mixed invoices", async () => {
      const specs: Spec[] = [];
      const random = generator(20261224);
      const pick = <T,>(items: readonly T[]): T => required(items[Math.floor(random() * items.length)]);
      const date = (n: number) => `2026-02-${String(n).padStart(2, "0")}`;
      const line = (id: string, from: number, to: number, rate: number, extra: number, container: string): Line => ({
        id, from: date(from), to: date(to), days: to - from + 1, rate: `${rate}.00`, amount: `${(to - from + 1) * rate + extra}.00`, container,
      });
      for (let n = 0; n < 24; n += 1) {
        const body = `SLLU${String(100000 + n)}`;
        const container = `${body}${checkDigit(body)}`;
        // Three lines, February 11 to 22, with one wrong line amount at times.
        const lines = [
          line("ln_1", 11, 14, pick([125, 150, 300]), pick([0, 0, 75]), container),
          line("ln_2", 15, 18, pick([125, 150, 300]), 0, container),
          line("ln_3", 19, 22, pick([125, 250, 400]), 0, container),
        ];
        const sum = lines.reduce((total, item) => total + Number(item.amount), 0);
        // One or two earlier invoices on the last two lines, at times for the same days.
        for (let k = 0; k < pick([1, 1, 2]); k += 1) {
          const from = pick([15, 16, 17, 18, 19, 20]);
          const to = Math.min(22, from + pick([0, 1, 3]));
          const billed = line("ln_1", from, to, 125, 0, container);
          specs.push({ number: `EARLY-${n}-${k}`, date: `2026-02-${23 + k}`, total: billed.amount, availability: PAID_UP, lines: [billed] });
        }
        specs.push({ number: `LATE-${n}`, date: "2026-02-27", total: `${sum + pick([0, 0, 40])}.00`, availability: date(pick([8, 10, 11])), lines });
      }
      const w = await world("compare", specs);
      await check(w);
      const compared = await owner.query<{ invoice: string; convention: string; run: string; database: string | null; added: string }>(
        `SELECT i.invoice_number AS invoice, c.convention, item->>'disputable' AS run,
                dispute_counted_amount(i.customer_id, i.id, (SELECT value::numeric FROM "ElementValue" e WHERE e.invoice_id = i.id AND e.element_key = 'total_due'), f.ids)::text AS database,
                f.added::text AS added
         FROM "ProcessingRun" r
         CROSS JOIN (VALUES ('day0'), ('day1')) c(convention)
         CROSS JOIN LATERAL jsonb_array_elements(r.page_records->'invoices'->c.convention) item
         JOIN "Invoice" i ON i.id::text = item->>'invoice_id'
         CROSS JOIN LATERAL (SELECT array_agg(x.id) AS ids, array_agg(DISTINCT x.rule) AS rules, sum(x.disputable_amount) AS added FROM "Finding" x
                             WHERE x.processing_run_id = r.id AND x.invoice_id = i.id AND x.convention = c.convention) f
         WHERE r.customer_id = $1 AND r.kind = 'rules' AND item->'hold' = 'null'::jsonb AND f.rules @> ARRAY['R3', 'R5']
           AND r.finished_at = (SELECT max(finished_at) FROM "ProcessingRun" WHERE customer_id = $1 AND kind = 'rules')
         ORDER BY 1, 2`,
        [w.customerId],
      );
      // Enough of them, and not all simple sums.
      expect(compared.rows.length).toBeGreaterThan(24);
      expect(compared.rows.filter((row) => row.run !== row.added).length).toBeGreaterThan(10);
      for (const row of compared.rows) expect(row.database, `${row.invoice} ${row.convention}`).toBe(row.run);
    });
  });

  // -------------------------------------------------------------------------
  describe("failures, retries and isolation", () => {
    it("records a failure on the invoice, leaves the publication and the other invoice alone, and retries", async () => {
      const w = await world("failure", [ARITHMETIC, elsewhere({ ...ARITHMETIC, number: "EXL-5" })]);
      const found = await check(w, { publish: false });
      const broken = required(found.find((f) => f.invoice_id === inv(w, 0)));
      // A wording the R4 reader does not know: the email states nothing it can't confirm.
      await asReplica(async () => {
        await owner.query(`UPDATE "Finding" SET expected = 'about 500 USD' WHERE finding_status_id = $1`, [broken.status_id]);
      });
      await publish(w);
      const results = await generate(w);
      expect(results.map((r) => [r.outcome, r.reason])).toEqual([
        ["failed", "facts_unavailable"],
        ["created", null],
      ]);
      expect(await latest(inv(w, 0))).toBeNull();
      expect(await latest(inv(w, 1))).not.toBeNull();
      // The publish stands.
      const published = await owner.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM "AuditEvent" WHERE customer_id = $1 AND action = 'results_published'`,
        [w.customerId],
      );
      expect(published.rows[0]?.n).toBe(1);
      expect((await app.query<{ b: { eligible: boolean } }>(`SELECT dispute_draft_basis($1, $2) AS b`, [w.customerId, inv(w, 0)])).rows[0]?.b.eligible).toBe(true);

      let states = await draftStates(sqlOf(app), w.customerId);
      expect(states.find((row) => row.invoiceId === inv(w, 0))).toMatchObject({ state: "failed", work: true, failure: { reason: "facts_unavailable" }, versionId: null });
      expect(states.find((row) => row.invoiceId === inv(w, 1))).toMatchObject({ state: "available", work: false, failure: null });
      expect(await draftCandidates(sqlOf(app), w.customerId)).toEqual([inv(w, 0)]);

      // An automatic run failing the same way adds no second row; a staff retry does.
      await generate(w, "reconcile");
      expect(await events(inv(w, 0))).toHaveLength(1);
      await generate(w, "staff_retry", [inv(w, 0)]);
      expect((await events(inv(w, 0))).map((e) => [e.outcome, e.reason_code, e.trigger])).toEqual([
        ["failed", "facts_unavailable", "publish"],
        ["failed", "facts_unavailable", "staff_retry"],
      ]);

      // Fixed, then retried: the draft is written and the failure no longer shows.
      await asReplica(async () => {
        await owner.query(`UPDATE "Finding" SET expected = '4 days, 500.00 USD' WHERE finding_status_id = $1`, [broken.status_id]);
      });
      expect((await generate(w, "staff_retry", [inv(w, 0)]))[0]?.outcome).toBe("created");
      states = await draftStates(sqlOf(app), w.customerId);
      expect(states.find((row) => row.invoiceId === inv(w, 0))).toMatchObject({ state: "available", work: false, failure: null });
      expect(required(await latest(inv(w, 0))).trigger).toBe("staff_retry");
    });

    it("writes nothing when the customer record has no name to write on behalf of", async () => {
      const w = await world("nameless", [ARITHMETIC]);
      await check(w);
      expect((await generate(w))[0]).toMatchObject({ outcome: "failed", reason: "facts_unavailable", detail: "The customer's legal name is missing from the customer record." });
      expect(await latest(inv(w, 0))).toBeNull();
      await owner.query(`UPDATE "Customer" SET display_name = 'Harbor Home Goods' WHERE id = $1`, [w.customerId]);
      expect((await generate(w, "staff_retry"))[0]?.outcome).toBe("created");
      const version = required(await latest(inv(w, 0)));
      expect(version.body).toContain("Tidemark writes on behalf of Harbor Home Goods, the billed party for this invoice, who has authorized us to handle this review. The authorization is attached.");
      const facts = await owner.query<{ facts: { authorization: unknown } }>(`SELECT facts FROM "DisputeDraftVersion" WHERE id = $1`, [version.id]);
      // Required before submission, not present: no document, and no attachment row stands in for one.
      expect(facts.rows[0]?.facts.authorization).toEqual({ required_before_submission: true, document: null });
      const roles = await owner.query<{ role: string }>(`SELECT role FROM "DisputeDraftAttachment" WHERE version_id = $1`, [version.id]);
      expect(roles.rows).toEqual([{ role: "invoice" }]);
    });

    it("writes the verified legal name once one is recorded, and records which one (D3a-1)", async () => {
      const w = await world("legal", [ARITHMETIC]);
      await check(w);
      expect((await generate(w))[0]?.outcome).toBe("created");
      const first = required(await latest(inv(w, 0)));
      expect(first.body).toContain("Tidemark writes on behalf of Harbor Home Goods, the billed party");
      const facts1 = await owner.query<{ facts: { legal_name: unknown; customer_name: string } }>(`SELECT facts FROM "DisputeDraftVersion" WHERE id = $1`, [first.id]);
      expect(facts1.rows[0]?.facts).toMatchObject({ legal_name: null, customer_name: "Harbor Home Goods" });

      const saved = await recordLegalName(sqlOf(app), {
        customerId: w.customerId, replaces: null, legalName: "Harbor Home Goods Holdings, LLC", aliases: "", source: "Delaware registry", staff: { name: "Ada", sub: "sub-ada" },
      });
      if (!saved.ok) throw new Error(saved.message);
      // The legal name is in the basis: the stored draft is out of date until it is written again.
      expect((await draftStates(sqlOf(app), w.customerId))[0]).toMatchObject({ state: "stale", reason: "inputs_changed" });
      expect((await generate(w, "reconcile"))[0]?.outcome).toBe("created");
      const second = required(await latest(inv(w, 0)));
      expect(second).toMatchObject({ version_number: 2, template_version: "dispute-email-v4", change_reasons: ["representation_changed"] });
      expect(second.body).toContain("Tidemark writes on behalf of Harbor Home Goods Holdings, LLC, the billed party");
      const facts2 = await owner.query<{ facts: { legal_name: unknown; customer_name: string } }>(`SELECT facts FROM "DisputeDraftVersion" WHERE id = $1`, [second.id]);
      expect(facts2.rows[0]?.facts).toMatchObject({ legal_name: { id: saved.id, name: "Harbor Home Goods Holdings, LLC" }, customer_name: "Harbor Home Goods Holdings, LLC" });
    });

    it("refuses an authorization attachment with no document: the attachment table holds an invoice's own document only", async () => {
      const w = await world("authorization", [ARITHMETIC]);
      await check(w);
      const withEntry = intercept(app, async (values) => {
        const payload = JSON.parse(String(values[3])) as { attachments: Record<string, unknown>[] };
        payload.attachments.push({ role: "authorization", suggested: true, reason: "authorization", finding_status_ids: payload.attachments[0]?.finding_status_ids });
        values[3] = JSON.stringify(payload);
      });
      const done = await generateDisputeDrafts(withEntry, { customerId: w.customerId, invoiceIds: w.invoices, trigger: "publish", actor: "system" });
      expect(done.results[0]).toMatchObject({ outcome: "failed", reason: "store_refused" });
      expect(await latest(inv(w, 0))).toBeNull();
    });

    it("fails closed on a rule version the templates don't know", async () => {
      const w = await world("version", [ARITHMETIC]);
      await check(w, { publish: false });
      await asReplica(async () => {
        await owner.query(`UPDATE "Finding" SET rule_version = 99 WHERE customer_id = $1`, [w.customerId]);
      });
      await publish(w);
      expect((await generate(w))[0]).toMatchObject({ outcome: "failed", reason: "unknown_rule_version" });
      expect(await latest(inv(w, 0))).toBeNull();
    });

    it("reads again once when the inputs move under it, and records a failure when they keep moving", async () => {
      const w = await world("moving", [ARITHMETIC]);
      await check(w);
      let moves = 0;
      const once = intercept(app, async () => {
        moves += 1;
        if (moves === 1) await addContact(w, "disputes@sample-line.example");
      });
      const done = await generateDisputeDrafts(once, { customerId: w.customerId, invoiceIds: w.invoices, trigger: "publish", actor: "system" });
      expect(done.results[0]?.outcome).toBe("created");
      expect(moves).toBe(2);
      expect(await countRows("DisputeDraftVersion", inv(w, 0))).toBe(1);

      const v = await world("still-moving", [ARITHMETIC]);
      await check(v);
      let n = 0;
      const always = intercept(app, async () => {
        n += 1;
        await addContact(v, `disputes${n}@sample-line.example`);
      });
      const failed = await generateDisputeDrafts(always, { customerId: v.customerId, invoiceIds: v.invoices, trigger: "publish", actor: "system" });
      expect(failed.results[0]).toMatchObject({ outcome: "failed", reason: "inputs_changed" });
      expect(n).toBe(2);
      expect(await latest(inv(v, 0))).toBeNull();
      expect((await draftStates(sqlOf(app), v.customerId))[0]).toMatchObject({ state: "failed", work: true, failure: { reason: "inputs_changed" } });
      expect((await generate(v, "reconcile"))[0]?.outcome).toBe("created");
    });

    it("writes a new version when a contact changes, and withdraws once when nothing is eligible", async () => {
      const w = await world("contact", [ARITHMETIC]);
      const found = await check(w);
      await generate(w);
      expect(await draftCandidates(sqlOf(app), w.customerId)).toEqual([]);
      await addContact(w, "disputes@sample-line.example");
      expect((await draftStates(sqlOf(app), w.customerId))[0]).toMatchObject({ state: "stale", reason: "inputs_changed", work: true });
      expect(await draftCandidates(sqlOf(app), w.customerId)).toEqual([inv(w, 0)]);
      expect((await generate(w, "contact"))[0]?.outcome).toBe("created");
      const second = required(await latest(inv(w, 0)));
      expect(second).toMatchObject({ version_number: 2, trigger: "contact" });
      expect(second.change_reasons).toContain("contact_changed");

      await drop(w, required(found[0]).status_id);
      expect((await draftStates(sqlOf(app), w.customerId))[0]).toMatchObject({ state: "none", work: true });
      expect((await generate(w, "finding_status"))[0]).toMatchObject({ outcome: "withdrawn", reason: "no_eligible_findings" });
      expect(await draftCandidates(sqlOf(app), w.customerId)).toEqual([]);
      const before = await snapshot();
      expect((await generate(w, "reconcile"))[0]?.outcome).toBe("withdrawn");
      expect(await snapshot()).toEqual(before);
      expect((await events(inv(w, 0))).map((e) => e.outcome)).toEqual(["created", "created", "withdrawn"]);
      expect(await countRows("DisputeDraftVersion", inv(w, 0))).toBe(2);
    });

    it("waits, and writes nothing, while the latest checks are unpublished or older than a review change", async () => {
      const w = await world("waiting", [ARITHMETIC]);
      await check(w, { publish: false });
      expect((await generate(w))[0]).toMatchObject({ outcome: "waiting", reason: "checks_not_published" });
      expect((await draftStates(sqlOf(app), w.customerId))[0]).toMatchObject({ state: "none", reason: "checks_not_published", work: false });
      await publish(w);
      expect((await generate(w))[0]?.outcome).toBe("created");
      await owner.query(`UPDATE "Customer" SET eligibility_revision = eligibility_revision + 1 WHERE id = $1`, [w.customerId]);
      const before = await snapshot();
      expect((await generate(w))[0]).toMatchObject({ outcome: "waiting", reason: "checks_stale" });
      expect((await draftStates(sqlOf(app), w.customerId))[0]).toMatchObject({ state: "stale", reason: "checks_stale", work: false });
      expect(await snapshot()).toEqual(before);
    });

    it("works on one batch per call and looks at nothing past it", async () => {
      const w = await world("batch", [ARITHMETIC]);
      await check(w);
      const ids = [...Array.from({ length: DISPUTE_BATCH }, () => randomUUID()), inv(w, 0)];
      const done = await generateDisputeDrafts(sqlOf(app), { customerId: w.customerId, invoiceIds: ids, trigger: "publish", actor: "system" });
      expect(done.results).toHaveLength(DISPUTE_BATCH);
      expect(done.results.every((r) => r.outcome === "not_eligible" && r.reason === "invoice_not_found")).toBe(true);
      expect(done.deferred).toEqual([inv(w, 0)]);
      expect(await latest(inv(w, 0))).toBeNull();
      // Another customer's invoice is never written through this customer.
      const other = await world("other", [ARITHMETIC]);
      await check(other);
      const crossed = await generateDisputeDrafts(sqlOf(app), { customerId: w.customerId, invoiceIds: other.invoices, trigger: "publish", actor: "system" });
      expect(crossed.results[0]).toMatchObject({ outcome: "not_eligible", reason: "invoice_not_found" });
      expect(await latest(inv(other, 0))).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  describe("template versions", () => {
    // A build newer than this one (this build writes dispute-email-v4).
    const NEXT = "dispute-email-v5";
    const nextWriter: DraftWriter = {
      templateVersion: NEXT,
      knownVersions: [...DRAFT_WRITER.knownVersions, NEXT],
      build: (input) => {
        const built = DRAFT_WRITER.build(input);
        return built.ok ? { ok: true, payload: { ...built.payload, template_version: NEXT, body: built.payload.body.replace("Hello,", "Good day,") } } : built;
      },
    };
    const brokenWriter: DraftWriter = { ...nextWriter, build: () => ({ ok: false, reason: "facts_unavailable", detail: "the new wording can't state this finding" }) };

    it("shows a failed regeneration after a template change, never the old draft as current", async () => {
      const w = await world("template", [ARITHMETIC]);
      await check(w);
      await generate(w);
      const first = required(await latest(inv(w, 0)));

      // A build with a new template is deployed. Every read by it shows the old draft as out of date at once.
      expect((await draftStates(sqlOf(app), w.customerId, nextWriter))[0]).toMatchObject({ state: "stale", reason: "template_changed", work: true, failure: null });
      // Its regeneration fails. The status still reads stale (an older draft exists); the failure is shown with it.
      const failed = await generateDisputeDrafts(sqlOf(app), { customerId: w.customerId, invoiceIds: w.invoices, trigger: "reconcile", actor: "reconcile" }, brokenWriter);
      expect(failed.results[0]).toMatchObject({ outcome: "failed", reason: "facts_unavailable" });
      const state = required((await draftStates(sqlOf(app), w.customerId, nextWriter))[0]);
      expect(state).toMatchObject({ state: "stale", reason: "template_changed", versionId: first.id, work: true, failure: { reason: "facts_unavailable", detail: "the new wording can't state this finding" } });
      expect(draftRow(state)).toMatchObject({ label: "Generation failed", tone: "bad", action: "Try again" });
      expect(required(draftRow(state)).note).toContain("The earlier draft is kept and is out of date.");
      expect(await countRows("DisputeDraftVersion", inv(w, 0))).toBe(1);

      // Fixed: the new template writes version 2 on the same inputs.
      const done = await generateDisputeDrafts(sqlOf(app), { customerId: w.customerId, invoiceIds: w.invoices, trigger: "reconcile", actor: "reconcile" }, nextWriter);
      expect(done.results[0]?.outcome).toBe("created");
      const second = required(await latest(inv(w, 0)));
      expect(second).toMatchObject({ version_number: 2, template_version: NEXT, change_reasons: ["template_changed"] });
      expect(second.body.startsWith("Good day,")).toBe(true);
      expect((await draftStates(sqlOf(app), w.customerId, nextWriter))[0]).toMatchObject({ state: "available", work: false, failure: null });
    });

    it("never writes an older template over a newer build's draft", async () => {
      const w = await world("downgrade", [ARITHMETIC]);
      await check(w);
      await generateDisputeDrafts(sqlOf(app), { customerId: w.customerId, invoiceIds: w.invoices, trigger: "publish", actor: "system" }, nextWriter);
      expect(required(await latest(inv(w, 0))).template_version).toBe(NEXT);

      // This build (an old instance still running, or a rollback) does not know that version.
      const before = await snapshot();
      for (const trigger of ["publish", "finding_status", "contact", "staff_retry", "reconcile"] as const) {
        expect((await generate(w, trigger))[0]).toMatchObject({ outcome: "newer_template", reason: NEXT });
      }
      const totals = await reconcileDisputeDrafts(sqlOf(app), { configId: w.configId, dryRun: false });
      expect(totals.invoices).toBe(0);
      expect(await snapshot()).toEqual(before);
      const state = required((await draftStates(sqlOf(app), w.customerId))[0]);
      expect(state).toMatchObject({ newerTemplate: true, work: false, failure: null });
      expect(draftRow(state)).toMatchObject({ label: "Written by a newer version", action: null });

      // New inputs don't change that: the old build still leaves the invoice to the newer one.
      await addContact(w, "disputes@sample-line.example");
      expect((await generate(w, "contact"))[0]?.outcome).toBe("newer_template");
      expect(await countRows("DisputeDraftVersion", inv(w, 0))).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  describe("reconcile and the staff list", () => {
    it("backfills what is missing, says so first on a dry run, and writes nothing the second time", async () => {
      const w = await world("reconcile", [MIXED, elsewhere(ARITHMETIC), { ...EARLIER, number: "EXL-NONE" }]);
      await check(w);
      const start = await snapshot();
      const dry = await reconcileDisputeDrafts(sqlOf(app), { configId: w.configId, dryRun: true });
      expect(dry).toMatchObject({ customers: 1, invoices: 2, counts: {} });
      expect(await snapshot()).toEqual(start);

      const first = await reconcileDisputeDrafts(sqlOf(app), { configId: w.configId, dryRun: false });
      expect(first).toMatchObject({ customers: 1, invoices: 2, counts: { created: 2 }, failures: [] });
      expect(required(await latest(inv(w, 0))).trigger).toBe("reconcile");
      expect(await latest(inv(w, 2))).toBeNull();

      const after = await snapshot();
      const second = await reconcileDisputeDrafts(sqlOf(app), { configId: w.configId, dryRun: false });
      expect(second).toMatchObject({ invoices: 0, counts: {} });
      expect(await snapshot()).toEqual(after);
      await expect(reconcileDisputeDrafts(sqlOf(app), { configId: "no_such_customer", dryRun: false })).rejects.toThrow("That customer was not found.");
    });

    it("lists missing drafts without writing anything", async () => {
      const w = await world("list", [MIXED, elsewhere(ARITHMETIC)]);
      await check(w);
      const before = await snapshot();
      const states = await draftStates(sqlOf(app), w.customerId);
      expect(states.map((row) => [row.invoiceNumber, row.state, row.work])).toEqual([
        ["EXL-1", "awaiting", true],
        ["EXL-4", "awaiting", true],
      ]);
      expect(states.map(draftRow).map((row) => [row?.label, row?.action])).toEqual([
        ["No draft yet", "Generate now"],
        ["No draft yet", "Generate now"],
      ]);
      expect(await draftCandidates(sqlOf(app), w.customerId)).toEqual(w.invoices);
      expect(await draftStates(sqlOf(app), randomUUID())).toEqual([]);
      expect(await snapshot()).toEqual(before);
    });
  });

  // -------------------------------------------------------------------------
  describe("the staff preview (D1c)", () => {
    it("shows the stored draft exactly as written, with its findings, amounts, evidence and attachments, and writes nothing", async () => {
      const w = await world("preview", [MIXED]);
      await check(w);
      await generate(w);
      const stored = required(await latest(inv(w, 0)));
      const before = await snapshot();

      const preview = required(await readDraftPreview(sqlOf(app), w.customerId, inv(w, 0)));
      const version = required(preview.version);
      expect(preview.invoiceNumber).toBe("EXL-1");
      // The fixture invoice's dispute contact text is "seen": instructions with no address. The email is current,
      // and since E7 review round 1 a draft with no recipient is never labelled simply "Draft ready".
      expect(previewStatus(preview)).toMatchObject({ label: "Email ready · recipient to confirm", current: true });
      expect(version).toMatchObject({
        id: stored.id,
        number: 1,
        subject: stored.subject,
        body: stored.body,
        templateVersion: DISPUTE_TEMPLATE_VERSION,
        trigger: "publish",
        originalTotal: "1000.00",
        originalTotalState: "complete",
        requestedAmount: "400.00",
        currency: "USD",
        amountState: "established",
        authorizationRequired: true,
      });
      expect(version.findings.map((f) => [f.position, f.rule, f.amount, f.currency, f.role, f.status])).toEqual([
        [1, "R1", "1000.00", "USD", "whole_invoice", "validated"],
        [2, "R3", "400.00", "USD", "counted", "validated"],
      ]);
      // The fixture invoice's contact text ("seen") is instructions with no address: no recipient is selected,
      // and the draft says a person must confirm it.
      expect(version.contact).toMatchObject({
        channel: "unknown",
        recipientEmail: null,
        portalUrl: null,
        source: "none",
        chosen: null,
        invoiceContact: "instructions",
        invoiceInstructions: "seen",
        needsConfirmation: true,
        notes: ["invoice_contact_instructions"],
      });
      expect(version.deadline).toMatchObject({ state: "printed", text: "seen" });
      // Evidence belongs to the draft's own findings; only the disputed invoice is a suggested attachment.
      expect(version.evidence.length).toBeGreaterThan(0);
      const ids = version.findings.map((f) => f.findingStatusId);
      expect(version.evidence.every((item) => ids.includes(item.findingStatusId))).toBe(true);
      expect(version.evidence.some((item) => item.kind === "contract_term")).toBe(true);
      expect(version.attachments.map((item) => [item.role, item.suggested, item.invoiceNumber])).toEqual([["invoice", true, "EXL-1"]]);
      expect(preview.history.map((item) => [item.number, item.summary])).toEqual([[1, "First draft for this invoice."]]);
      expect(preview.events).toEqual([]);

      // Opening it again changes nothing, in any table.
      await readDraftPreview(sqlOf(app), w.customerId, inv(w, 0));
      expect(await snapshot()).toEqual(before);
    });

    it("shows a draft as out of date the moment its inputs move, keeps what it said, and lists why each version was replaced or withdrawn", async () => {
      const w = await world("preview-stale", [MIXED]);
      const found = await check(w);
      await generate(w);
      await addContact(w, "disputes@sample-line.example");

      // Not written again yet: the status is live, and the draft is still version 1, which knew no contact on file.
      const stale = required(await readDraftPreview(sqlOf(app), w.customerId, inv(w, 0)));
      expect(previewStatus(stale)).toMatchObject({ label: "Out of date", current: false });
      expect(required(stale.version)).toMatchObject({ number: 1, contact: { channel: "unknown", recipientEmail: null, others: [] } });

      await generate(w, "contact");
      const fresh = required(await readDraftPreview(sqlOf(app), w.customerId, inv(w, 0)));
      expect(previewStatus(fresh)).toMatchObject({ label: "Email ready · recipient to confirm", current: true });
      expect(required(fresh.version)).toMatchObject({
        number: 2,
        trigger: "contact",
        // The invoice gives its own instructions, so the contact on file is kept as a candidate, not the recipient.
        contact: {
          channel: "unknown",
          recipientEmail: null,
          source: "none",
          chosen: null,
          needsConfirmation: true,
          others: [{ channel: "email", destination: "disputes@sample-line.example", scope: "all_invoices", verifiedBy: "Ada", sourceRef: "Carrier website, disputes page" }],
        },
      });
      expect(fresh.history.map((item) => [item.number, item.summary])).toEqual([
        [2, "Dispute contact changed."],
        [1, "First draft for this invoice."],
      ]);

      for (const finding of found) await drop(w, finding.status_id);
      await generate(w, "finding_status");
      const before = await snapshot();
      const gone = required(await readDraftPreview(sqlOf(app), w.customerId, inv(w, 0)));
      expect(previewStatus(gone)).toMatchObject({ label: "Withdrawn", current: false });
      // The withdrawn draft is still shown, unchanged, for the record.
      expect(required(gone.version)).toMatchObject({ number: 2, body: required(fresh.version).body });
      expect(gone.events.map((event) => [event.outcome, event.reason])).toEqual([["withdrawn", "no_eligible_findings"]]);
      expect(await snapshot()).toEqual(before);
    });

    it("reads one snapshot: a contact change and a new version saved between its queries change nothing it shows", async () => {
      const w = await world("preview-snapshot", [MIXED]);
      await check(w);
      await generate(w);
      const first = required(await latest(inv(w, 0)));

      // The status is read first. Just before the version query, another session saves a contact and writes
      // version 2. Without a shared snapshot the preview would pair version 1's status with version 2's text.
      const statements: string[] = [];
      let moved = false;
      const racing: ReviewSql = {
        query: async (text, values) => {
          if (!moved && /FROM "DisputeDraftVersion" v\s+JOIN "DisputeCommunication"/.test(text) && text.includes("v.change_summary")) {
            moved = true;
            await addContact(w, "disputes@sample-line.example");
            expect(await generate(w, "contact", w.invoices, owner)).toMatchObject([{ outcome: "created" }]);
          }
          statements.push(text.trim().split("\n")[0] ?? "");
          return sqlOf(app).query(text, values);
        },
      };
      const before = await snapshot();
      const preview = required(await readDraftPreview(racing, w.customerId, inv(w, 0)));
      expect(moved).toBe(true);
      expect(required(await latest(inv(w, 0))).version_number).toBe(2);
      // Every part is the moment before the change: ready, version 1, one version in the history, no contact on file.
      expect(previewStatus(preview)).toMatchObject({ label: "Email ready · recipient to confirm", current: true });
      expect(required(preview.state).versionId).toBe(first.id);
      expect(required(preview.version)).toMatchObject({ id: first.id, number: 1, body: first.body, contact: { others: [] } });
      expect(preview.history.map((item) => item.number)).toEqual([1]);
      // The whole read sat inside one read-only transaction, which the database would have ended on any write.
      expect(statements[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      expect(statements.at(-1)).toBe("COMMIT");
      expect(statements.filter((text) => /^(BEGIN|COMMIT|ROLLBACK)/.test(text))).toHaveLength(2);
      // Only the other session's one version was added.
      const after = await snapshot();
      expect(after.DisputeDraftVersion).toBe((before.DisputeDraftVersion ?? 0) + 1);
      expect(after.DisputeDraftEvent).toBe((before.DisputeDraftEvent ?? 0) + 1);

      // The next read sees the new state, whole.
      const next = required(await readDraftPreview(sqlOf(app), w.customerId, inv(w, 0)));
      expect(required(next.state).versionId).toBe(required(next.version).id);
      expect(next.history.map((item) => item.number)).toEqual([2, 1]);
    });

    it("leaves no transaction open when a query fails", async () => {
      const w = await world("preview-rollback", [MIXED]);
      await check(w);
      await generate(w);
      const statements: string[] = [];
      const failing: ReviewSql = {
        query: async (text, values) => {
          statements.push(text.trim().split("\n")[0] ?? "");
          if (text.includes(`FROM "DisputeDraftEvent"`) && text.includes("'withdrawn'")) throw new Error("connection lost");
          return sqlOf(app).query(text, values);
        },
      };
      await expect(readDraftPreview(failing, w.customerId, inv(w, 0))).rejects.toThrow("connection lost");
      expect(statements.at(-1)).toBe("ROLLBACK");
      // The connection is usable and outside a transaction again.
      expect(required(await readDraftPreview(sqlOf(app), w.customerId, inv(w, 0))).version).not.toBeNull();
    });

    it("never reads another customer's draft, and shows an invoice with nothing to dispute as having no draft", async () => {
      const w = await world("preview-own", [MIXED, { ...EARLIER, number: "EXL-NONE" }]);
      const other = await world("preview-other", [MIXED]);
      await check(w);
      await check(other);
      await generate(w);
      await generate(other);
      expect(await readDraftPreview(sqlOf(app), other.customerId, inv(w, 0))).toBeNull();
      expect(await readDraftPreview(sqlOf(app), w.customerId, inv(other, 0))).toBeNull();
      expect(await readDraftPreview(sqlOf(app), w.customerId, randomUUID())).toBeNull();
      expect(await readDraftPreview(sqlOf(app), w.customerId, "not-an-id")).toBeNull();

      const none = required(await readDraftPreview(sqlOf(app), w.customerId, inv(w, 1)));
      expect(none).toMatchObject({ invoiceNumber: "EXL-NONE", state: null, version: null, history: [], events: [] });
      expect(previewStatus(none)).toMatchObject({ label: "No draft", current: false });
    });
  });

  // ---------------------------------------------------------------------------

  async function world(name: string, specs: Spec[], kind = "ocean_carrier"): Promise<World> {
    seq += 1;
    const configId = `generation_${seq}`;
    const customer = await owner.query<{ id: string }>(`INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`, [
      configId,
      name === "nameless" ? " " : "Harbor Home Goods",
    ]);
    const customerId = required(customer.rows[0]?.id);
    const settings = await insertSettingsVersion(sqlOf(app), { customerId, yaml: settingsYaml(configId, kind), actor: "Ada" });
    if (!settings.ok) throw new Error(JSON.stringify(settings.problems));
    const invoices: string[] = [];
    for (const spec of specs) invoices.push(await addInvoice(customerId, settings.version, spec));
    return { customerId, configId, invoices };
  }

  /** A reviewed, approved invoice. Elements named absent are confirmed absent by the reviewer, as staff do it. */
  async function addInvoice(customerId: string, settingsVersion: number, spec: Spec): Promise<string> {
    const hash = (randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "")).slice(0, 64);
    const document = await owner.query<{ id: string }>(`INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 32) RETURNING id`, [
      customerId,
      hash,
    ]);
    const invoiceId = await storeInvoice(app, { customerId, documentId: required(document.rows[0]?.id) }, spec);
    for (const key of spec.absent ?? []) {
      await app.query(
        `SELECT record_element_state($1::uuid, $2::uuid, $3::bigint, $4, 'confirm_absent', NULL, NULL, NULL, NULL, NULL, $5, $6)`,
        [customerId, invoiceId, await revision(invoiceId), key, ADA.sub, ADA.name],
      );
    }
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
      await recordApproval(sqlOf(app), { invoiceId, reviewer: ADA, expectedRevision: Number(await revision(invoiceId)), partyId: "sample_line", settingsVersion }),
    ).toEqual({ ok: true });
    return invoiceId;
  }

  /** The real checks, then every finding status validated. Returns the chosen convention's findings on the latest run. */
  async function check(w: World, options: { validate?: boolean; publish?: boolean } = {}): Promise<Finding[]> {
    await runCustomerChecks(sqlOf(app), w.customerId);
    const failed = await owner.query<{ message: string | null }>(
      `SELECT page_records->>'message' AS message FROM "ProcessingRun"
       WHERE customer_id = $1 AND kind = 'rules' AND page_records->>'failed' = 'true' ORDER BY finished_at DESC LIMIT 1`,
      [w.customerId],
    );
    expect(failed.rows[0]?.message ?? null).toBeNull();
    if (options.validate !== false) {
      const identified = await owner.query<{ id: string }>(`SELECT id FROM "FindingStatus" WHERE customer_id = $1 AND status = 'identified' ORDER BY id`, [
        w.customerId,
      ]);
      for (const row of identified.rows) await validate(w, row.id);
    }
    if (options.publish !== false) await publish(w);
    return findings(w);
  }

  async function findings(w: World): Promise<Finding[]> {
    const rows = await owner.query<Finding>(
      `SELECT f.id, f.finding_status_id AS status_id, f.rule, f.disputable_amount::text AS amount, f.expected, f.actual, s.status, f.invoice_id
       FROM "Finding" f JOIN "FindingStatus" s ON s.id = f.finding_status_id
       WHERE f.customer_id = $1
         AND f.processing_run_id = (SELECT id FROM "ProcessingRun" WHERE customer_id = $1 AND kind = 'rules' ORDER BY finished_at DESC, id DESC LIMIT 1)
         AND f.convention = portal_chosen_convention((SELECT page_records FROM "ProcessingRun" WHERE customer_id = $1 AND kind = 'rules' ORDER BY finished_at DESC, id DESC LIMIT 1))
       ORDER BY f.rule, f.id`,
      [w.customerId],
    );
    return rows.rows;
  }

  async function publish(w: World): Promise<void> {
    expect(await recordPublication(sqlOf(app), w.customerId, "Ada")).toBe(true);
  }

  async function validate(w: World, statusId: string): Promise<void> {
    await transitionFinding(sqlOf(app), { customerId: w.customerId, findingStatusId: statusId, step: { to: "validated", actor: "Ada" } });
  }

  async function drop(w: World, statusId: string): Promise<void> {
    await transitionFinding(sqlOf(app), { customerId: w.customerId, findingStatusId: statusId, step: { to: "dropped", actor: "Ada", reason: "Not pursued" } });
  }

  async function generate(w: World, trigger: DraftTrigger = "publish", invoiceIds: readonly string[] = w.invoices, client: Client = app): Promise<DraftResult[]> {
    const done = await generateDisputeDrafts(sqlOf(client), { customerId: w.customerId, invoiceIds, trigger, actor: trigger === "staff_retry" ? "Ada" : "system" });
    return done.results;
  }

  async function latest(invoiceId: string): Promise<Version | null> {
    const row = await owner.query<Version>(
      `SELECT id, version_number, subject, body, template_version, trigger, original_total::text AS original_total, original_total_state,
              requested_amount::text AS requested_amount, amount_state, amount_reason, change_reasons
       FROM "DisputeDraftVersion" WHERE invoice_id = $1 ORDER BY version_number DESC LIMIT 1`,
      [invoiceId],
    );
    return row.rows[0] ?? null;
  }

  async function countRows(table: string, invoiceId: string): Promise<number> {
    const row = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${table}" WHERE invoice_id = $1`, [invoiceId]);
    return row.rows[0]?.n ?? 0;
  }

  async function events(invoiceId: string): Promise<{ outcome: string; reason_code: string; detail: string | null; trigger: string }[]> {
    const rows = await owner.query<{ outcome: string; reason_code: string; detail: string | null; trigger: string }>(
      `SELECT outcome, reason_code, detail, trigger FROM "DisputeDraftEvent" WHERE invoice_id = $1 ORDER BY at, id`,
      [invoiceId],
    );
    return rows.rows;
  }

  async function basisOf(w: World, invoiceId: string): Promise<Record<string, unknown>> {
    const row = await app.query<{ b: Record<string, unknown> }>(`SELECT dispute_draft_basis($1, $2) AS b`, [w.customerId, invoiceId]);
    return required(row.rows[0]).b;
  }

  /** The staff findings page's own figures for one invoice, counting the availability date as day 1. */
  async function boardSlice(w: World, invoiceId: string): Promise<ConventionSlice> {
    return required((await board(w)).rows.find((item) => item.invoiceId === invoiceId)).day1;
  }

  async function board(w: World): Promise<FindingsBoard> {
    process.env.DATABASE_URL = appDatabaseUrl(ownerUrl);
    try {
      return required(await readFindingsBoard(w.customerId));
    } finally {
      delete process.env.DATABASE_URL;
    }
  }

  /** The customer's Overview, Validated. */
  async function portalValidated(w: World) {
    const sub = `sub-${w.configId}`;
    await owner.query(`INSERT INTO "PortalUser" (customer_id, cognito_sub, email) SELECT $1, $2, $3
       WHERE NOT EXISTS (SELECT 1 FROM "PortalUser" WHERE cognito_sub = $2)`, [w.customerId, sub, `${sub}@example.com`]);
    process.env.PORTAL_DATABASE_URL = ownerUrl;
    try {
      const account = await resolvePortalCustomer("token", { verify: async () => ({ sub, email: null }), lookup: async () => w.customerId });
      return (await loadPortalOverview(required(account))).validated;
    } finally {
      delete process.env.PORTAL_DATABASE_URL;
    }
  }

  async function runFigure(w: World, invoiceId: string): Promise<string | null> {
    const row = await app.query<{ b: { basis?: { run: { disputable: string | null } } } }>(`SELECT dispute_draft_basis($1, $2) AS b`, [w.customerId, invoiceId]);
    return row.rows[0]?.b.basis?.run.disputable ?? null;
  }

  /** dd_app's connection, with a hook run just before each store call. The hook may change the call's values. */
  function intercept(client: Client, beforeStore: (values: unknown[]) => Promise<void>): ReviewSql {
    return {
      async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
        const args = values === undefined ? undefined : [...values];
        if (text.includes("store_dispute_draft_version") && args !== undefined) await beforeStore(args);
        const result = await client.query(text, args);
        return { rows: result.rows as T[] };
      },
    };
  }

  async function addContact(w: World, email: string): Promise<void> {
    const biller = await owner.query<{ id: string }>(`SELECT id FROM "Biller" WHERE customer_id = $1 AND party_id = 'sample_line'`, [w.customerId]);
    const saved = await addDisputeContact(sqlOf(owner), {
      customerId: w.customerId,
      billerId: required(biller.rows[0]?.id),
      replaces: null,
      channel: "email",
      email,
      portalUrl: null,
      scope: "all_invoices",
      scopeNote: null,
      sourceRef: "Carrier website, disputes page",
      staff: ADA,
    });
    expect(saved.ok).toBe(true);
  }

  async function snapshot(): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const table of ["DisputeCommunication", "DisputeDraftVersion", "DisputeDraftFinding", "DisputeDraftEvidence", "DisputeDraftAttachment", "DisputeDraftEvent", "AuditEvent", "FindingStatus", "Finding", "ProcessingRun"]) {
      const row = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${table}"`);
      counts[table] = row.rows[0]?.n ?? 0;
    }
    return counts;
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

  async function revision(invoiceId: string): Promise<string> {
    const row = await owner.query<{ value: string }>(`SELECT review_revision::text AS value FROM "Invoice" WHERE id = $1`, [invoiceId]);
    return required(row.rows[0]?.value);
  }
});

/** Two demurrage lines for one container, 13 through 20 February 2026: 8 days at 125.00. */
const LINES: Line[] = [
  { id: "ln_1", from: "2026-02-13", to: "2026-02-16", days: 4, rate: "125.00", amount: "500.00" },
  { id: "ln_2", from: "2026-02-17", to: "2026-02-20", days: 4, rate: "125.00", amount: "500.00" },
];

/** The same numbers on every run (mulberry32). */
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The same invoice for another container, so the two do not bill the same days. */
function elsewhere(spec: Spec, container = "SLLU0000027"): Spec {
  return { ...spec, lines: spec.lines.map((line) => ({ ...line, container })) };
}

function elementOf(spec: Spec, key: ElementKey): Record<string, unknown> {
  if (key === "earliest_return_date") return { key, state: "not_applicable", page: null, grounded: null };
  if ((spec.absent ?? []).includes(key)) return { key, state: "suggested_absent", page: null, grounded: null };
  const date = spec.date ?? "2026-02-25";
  const values: Partial<Record<ElementKey, [string, string]>> = {
    total_due: [Number(spec.total).toLocaleString("en-US", { minimumFractionDigits: 2 }), spec.total],
    container_number: [spec.lines[0]?.container ?? "SLLU0000048", spec.lines[0]?.container ?? "SLLU0000048"],
    bl_number: ["EXLN4471029", "EXLN4471029"],
    invoice_date: [date, date],
    container_availability_date: [spec.availability ?? "2026-02-12", spec.availability ?? "2026-02-12"],
    applicable_rule: ["Service contract SC-SYNTH-001", "Service contract SC-SYNTH-001"],
    ...(spec.deadline === undefined ? {} : { dispute_timeframes: [spec.deadline, spec.deadline] as [string, string] }),
  };
  const [text, value] = values[key] ?? ["seen", "seen"];
  return { key, state: "present", text, value, page: 1, grounded: true };
}

async function storeInvoice(db: Client, where: { customerId: string; documentId: string }, spec: Spec): Promise<string> {
  const currency = spec.currency ?? "USD";
  const extraction = randomUUID();
  const stored = await db.query<{ id: string }>(`SELECT store_extraction($1::jsonb) AS id`, [
    JSON.stringify({
      customer_id: where.customerId,
      document_id: where.documentId,
      invoice_number: spec.number,
      billing_party: "Sample",
      billed_party: "Buyer",
      currency,
      invoice_date: spec.date ?? "2026-02-25",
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
      elements: ELEMENT_KEYS.map((key) => elementOf(spec, key)),
      lines: spec.lines.map((line) => ({
        line_id: line.id,
        container: line.container ?? "SLLU0000048",
        charge: line.charge ?? "demurrage",
        charged_from: line.from,
        charged_to: line.to,
        days: line.days,
        rate: line.rate,
        amount: line.amount,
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

function settingsYaml(configId: string, kind: string): string {
  const yaml = fs.readFileSync(path.resolve(webRoot, "../../fixtures/config/harbor_home.yaml"), "utf8");
  return `${yaml.replace(/^id: harbor_home/m, `id: ${configId}`).trimEnd()}
billing_party_kinds:
  sample_line: ${kind}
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

function inv(w: { invoices: string[] }, index: number): string {
  return required(w.invoices[index]);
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
