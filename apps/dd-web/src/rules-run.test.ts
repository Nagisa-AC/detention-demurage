import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import {
  assignPresence,
  fixtureTruthSchema,
  parseCustomerConfig,
  catalogFromConfig,
  runRules,
  startReview,
  stitch,
  type CustomerConfig,
  type ElementKey,
  type FixtureTruth,
  type RunReport,
  type SavedDecision,
} from "dd-core";
import { describe, expect, it } from "vitest";
import { toRunInvoice } from "../../dd-cli/src/rules-command";
import { assembleRead } from "../../dd-worker/src/read";
import { pagesFromFixture, textOf } from "../../dd-worker/src/synthetic-pages";
import { invoiceNeedsInfo } from "./findings-data";
import type { ReviewSql } from "./review-data";
import { buildRunInvoice } from "./rules-input";
import { formatChecksLine, formatDisputable, runCustomerChecks, type RulesFailure, type RulesSummary } from "./rules-run";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const fixtureIds = ["clean", "missing_elements", "late_37", "free_time_overbill", "arithmetic", "duplicate_a", "duplicate_b", "split_row"] as const;
const reviewedAt = "2026-11-10T16:00:00Z";
const customerId = "00000000-0000-4000-8000-0000000000aa";
const runId = "00000000-0000-4000-8000-0000000000bb";
const BILLER = "00000000-0000-4000-8000-0000000000b1";

type FixtureId = (typeof fixtureIds)[number];

describe("rules run", () => {
  it("matches dd-cli findings, totals, and per-invoice amounts for the eight synthetic fixtures", () => {
    const config = harbor();
    const reviewed = fixtureIds.map((id) => reviewFixture(id));
    reviewed.sort((left, right) => left.number.localeCompare(right.number));
    const parties = Object.fromEntries(reviewed.map((invoice) => [invoice.number, "sample_line"]));
    for (const convention of ["day0", "day1"] as const) {
      const catalog = catalogFromConfig(config);
      const cli = runRules(reviewed.map((invoice) => invoice.cli), config, convention, parties, [], catalog);
      const web = runRules(reviewed.map((invoice) => invoice.web), config, convention, parties, [], catalog);
      expect(slice(web), convention).toEqual(slice(cli));
    }
  });

  it("stores SYN-1004's free-time finding with a printed basis and no contract version when no contract is on file", async () => {
    const overbill = storedInvoice("free_time_overbill", "00000000-0000-4000-8000-000000000004");
    const saved = recording(harbor(), [overbill]);
    await runCustomerChecks(saved.sql, customerId);
    const success = saved.read();
    const r3 = success.findings.filter((row) => row.rule === "R3");
    expect(r3.map((row) => [row.convention, row.amount, row.freeTimeBasis, row.contractVersionId]).sort()).toEqual([
      ["day0", "500.00", "printed", null],
      ["day1", "500.00", "printed", null],
    ]);
    expect(r3.every((row) => row.explain.startsWith("Based on the free time printed on the invoice"))).toBe(true);
    // Every other rule's finding stores no basis.
    expect(success.findings.filter((row) => row.rule !== "R3").every((row) => row.freeTimeBasis === null)).toBe(true);
    if (success.summary.failed) throw new Error("the run succeeds");
    expect(success.summary.outcomes.day1.find((row) => row.rule === "R3")).toEqual({
      invoice_id: overbill.id,
      rule: "R3",
      outcome: "finding",
      basis: "printed",
    });
  });

  it("saves both conventions on one rules run and leaves a failed run when an input was not stored", async () => {
    const config = harbor();
    const clean = storedInvoice("clean", "00000000-0000-4000-8000-000000000001");
    const missing = storedInvoice("missing_elements", "00000000-0000-4000-8000-000000000002");
    const saved = recording(config, [clean, missing]);
    await runCustomerChecks(saved.sql, customerId);
    const success = saved.read();
    expect(success.findings).toHaveLength(2);
    expect(success.findings.map((row) => row.convention).sort()).toEqual(["day0", "day1"]);
    expect(success.findings.every((row) => row.rule === "R1" && row.amount === "300.00" && row.invoiceId === missing.id)).toBe(true);
    expect(success.summary.failed).toBe(false);
    if (success.summary.failed) return;
    expect(success.summary.settings_version).toBe(1);
    expect(success.summary.invoice_ids).toEqual([clean.id, missing.id]);
    expect(success.summary.total_disputable.day0).toEqual([{ currency: "USD", amount: "300.00" }]);
    expect(success.summary.total_disputable.day1).toEqual([{ currency: "USD", amount: "300.00" }]);
    const counted = [
      { invoice_id: clean.id, disputable: "0.00", do_not_pursue: false, superseded_by: "", hold: null },
      { invoice_id: missing.id, disputable: "300.00", do_not_pursue: false, superseded_by: "", hold: null },
    ];
    expect(success.summary.invoices.day0).toEqual(counted);
    expect(success.summary.invoices.day1).toEqual(counted);
    expect(success.summary.reissue_link_ids).toEqual([]);
    expect(success.summary.run_date).toBe("2026-11-30");
    expect(success.summary.time_limit_policy).toBe("time-limits-v1");
    expect(success.summary.money_policy).toBe("money-v2");
    expect(success.summary.date_basis).toBe("charge_days");
    expect(success.summary.inputs_loaded_at).toBe("2026-11-30T16:00:00.000Z");
    expect(success.summary.eligibility_revision).toBe("0");
    expect(success.summary.unpaid_decision_ids).toEqual([]);
    // Every invoice's R1–R5 outcome, by database id, so a report can say which checks ran.
    for (const convention of ["day0", "day1"] as const) {
      const outcomes = success.summary.outcomes[convention];
      expect(outcomes.map((row) => `${row.invoice_id} ${row.rule}`)).toEqual(
        [clean.id, missing.id].flatMap((id) => ["R1", "R2", "R3", "R4", "R5"].map((rule) => `${id} ${rule}`)),
      );
      // This test catalog holds no contract for the biller, so R3 uses the free time printed on each invoice.
      // SYN-1001 charges nothing inside it. SYN-1002's printed free-time end is confirmed absent, so R3 keeps
      // the contract reason and says why the printed free time could not be used either.
      expect(outcomes.filter((row) => row.rule === "R3")).toEqual([
        { invoice_id: clean.id, rule: "R3", outcome: "none", basis: "printed" },
        {
          invoice_id: missing.id,
          rule: "R3",
          outcome: "needs_info",
          missing: "no contract for this biller",
          printed: "the invoice does not print its free time",
        },
      ]);
      expect(outcomes.find((row) => row.invoice_id === missing.id && row.rule === "R1")?.outcome).toBe("finding");
    }
    expect(success.summary.total_defense.day0).toEqual(success.summary.total_defense.day1);
    const day0Limits = success.findings.filter((finding) => finding.convention === "day0").map((finding) => finding.timeLimit);
    const day1Limits = success.findings.filter((finding) => finding.convention === "day1").map((finding) => finding.timeLimit);
    expect(day0Limits).toEqual(day1Limits);
    expect(day1Limits.every((limit) => limit === "open" || limit === "contract")).toBe(true);

    const blank = storedInvoice("clean", clean.id);
    blank.unresolved = null;
    const failed = recording(config, [blank]);
    await runCustomerChecks(failed.sql, customerId);
    expect(failed.read()).toEqual({
      findings: [],
      summary: { failed: true, message: "Unresolved fragments were not saved. Requeue the invoice." },
    });

    const unpaged = storedInvoice("clean", clean.id);
    const line = unpaged.lines[0];
    if (line === undefined) throw new Error("missing line");
    line.containerPage = null;
    const missingPages = recording(config, [unpaged]);
    await runCustomerChecks(missingPages.sql, customerId);
    expect(missingPages.read()).toEqual({
      findings: [],
      summary: { failed: true, message: "Charge line pages were not saved. Requeue the invoice." },
    });
  });

  it("stops when two approved invoices share a number and a party, even with no biller row", async () => {
    const first = storedInvoice("duplicate_a", "00000000-0000-4000-8000-000000000011");
    const second = storedInvoice("duplicate_b", "00000000-0000-4000-8000-000000000012");
    second.number = first.number;
    first.billerId = null;
    second.billerId = null;
    const blocked = recording(harbor(), [first, second]);
    await runCustomerChecks(blocked.sql, customerId);
    expect(blocked.read().summary).toEqual({ failed: true, message: "Two approved invoices share a number." });
  });

  it("allows the same printed number from different parties", async () => {
    const first = storedInvoice("duplicate_a", "00000000-0000-4000-8000-000000000011");
    const second = storedInvoice("duplicate_b", "00000000-0000-4000-8000-000000000012");
    second.number = first.number;
    first.billerId = null;
    second.billerId = null;
    withParty(second, "cobalt_line");
    const separate = recording(harbor(), [first, second]);
    await runCustomerChecks(separate.sql, customerId);
    expect(separate.read().summary.failed).toBe(false);
  });

  it("allows one printed number inside a live chain and refuses an outsider", async () => {
    const originalId = "00000000-0000-4000-8000-000000000011";
    const reissueId = "00000000-0000-4000-8000-000000000012";
    const linkId = "00000000-0000-4000-8000-0000000000d1";
    const original = storedInvoice("duplicate_a", originalId);
    const reissue = storedInvoice("duplicate_b", reissueId);
    original.billerId = null;
    reissue.billerId = null;
    reissue.number = original.number;
    const linked = recording(harbor(), [original, reissue], [
      { id: linkId, original_invoice_id: originalId, reissue_invoice_id: reissueId },
    ]);
    await runCustomerChecks(linked.sql, customerId);
    const success = linked.read();
    expect(success.summary.failed).toBe(false);
    if (success.summary.failed) return;
    expect(success.summary.reissue_link_ids).toEqual([linkId]);
    expect(success.findings.some((finding) => finding.rule === "R5")).toBe(false);
    const originalAmount = success.summary.invoices.day1.find((invoice) => invoice.invoice_id === originalId);
    const reissueAmount = success.summary.invoices.day1.find((invoice) => invoice.invoice_id === reissueId);
    expect(originalAmount?.superseded_by).toBe(reissue.number);
    expect(reissueAmount?.superseded_by).toBe("");
    expect(success.summary.invoices.day0.map((invoice) => invoice.superseded_by)).toEqual(
      success.summary.invoices.day1.map((invoice) => invoice.superseded_by),
    );
    const shown = [
      ...success.findings.flatMap((finding) => [finding.explain, finding.expected, finding.actual]),
      ...success.summary.invoices.day0.map((invoice) => invoice.superseded_by),
      ...success.summary.invoices.day1.map((invoice) => invoice.superseded_by),
      ...printedNoteIds(success.summary.not_evaluable),
      ...printedNoteIds(success.summary.needs_info),
    ].join("\n");
    expect(shown).not.toContain(originalId);
    expect(shown).not.toContain(reissueId);

    const outsider = storedInvoice("clean", "00000000-0000-4000-8000-000000000013");
    outsider.number = original.number;
    outsider.billerId = null;
    const blocked = recording(harbor(), [original, reissue, outsider], [
      { id: linkId, original_invoice_id: originalId, reissue_invoice_id: reissueId },
    ]);
    await runCustomerChecks(blocked.sql, customerId);
    expect(blocked.read().summary).toEqual({ failed: true, message: "Two approved invoices share a number." });
  });

  it("ignores a link whose reissue is not in the run and keeps the original in the totals", async () => {
    const originalId = "00000000-0000-4000-8000-000000000031";
    const missingId = "00000000-0000-4000-8000-000000000099";
    const original = storedInvoice("duplicate_a", originalId);
    const dangling = recording(harbor(), [original], [
      { id: "00000000-0000-4000-8000-0000000000d9", original_invoice_id: originalId, reissue_invoice_id: missingId },
    ]);
    const alone = recording(harbor(), [original]);
    await runCustomerChecks(dangling.sql, customerId);
    await runCustomerChecks(alone.sql, customerId);
    const withLink = dangling.read();
    const without = alone.read();
    expect(withLink.summary.failed).toBe(false);
    expect(without.summary.failed).toBe(false);
    if (withLink.summary.failed || without.summary.failed) return;
    expect(withLink.summary.reissue_link_ids).toEqual([]);
    expect(withLink.summary.invoice_ids).toEqual([originalId]);
    expect(withLink.summary.invoices.day0.map((invoice) => invoice.invoice_id)).toEqual(withLink.summary.invoices.day1.map((invoice) => invoice.invoice_id));
    expect(withLink.summary.invoices.day0.map((invoice) => invoice.superseded_by)).toEqual([""]);
    expect(withLink.summary.invoices.day1.map((invoice) => invoice.superseded_by)).toEqual([""]);
    expect(withLink.summary.total_disputable).toEqual(without.summary.total_disputable);
    expect(withLink.summary.invoices.day0).toEqual(without.summary.invoices.day0);
    expect(withLink.summary.invoices.day1).toEqual(without.summary.invoices.day1);
  });

  it("keeps the database id on needs info when two invoices share a printed number", async () => {
    const originalId = "00000000-0000-4000-8000-000000000041";
    const reissueId = "00000000-0000-4000-8000-000000000042";
    const otherId = "00000000-0000-4000-8000-000000000043";
    const linkId = "00000000-0000-4000-8000-0000000000d4";
    const original = storedInvoice("free_time_overbill", originalId);
    const reissue = storedInvoice("late_37", reissueId);
    reissue.number = original.number;
    markDateAbsent(reissue);
    const linked = recording(harbor(), [original, reissue], [
      { id: linkId, original_invoice_id: originalId, reissue_invoice_id: reissueId },
    ]);
    await runCustomerChecks(linked.sql, customerId);
    const chain = linked.read();
    expect(chain.summary.failed).toBe(false);
    if (chain.summary.failed) return;
    expect(r2Notes(chain.summary.needs_info.day0, reissue.number)).toEqual([reissueId]);
    expect(r2Notes(chain.summary.needs_info.day1, reissue.number)).toEqual([reissueId]);
    expect(invoiceNeedsInfo(r2Entries(chain.summary.needs_info.day0), { id: reissueId, number: reissue.number })).toBe(true);
    expect(invoiceNeedsInfo(r2Entries(chain.summary.needs_info.day1), { id: reissueId, number: reissue.number })).toBe(true);
    expect(invoiceNeedsInfo(r2Entries(chain.summary.needs_info.day0), { id: originalId, number: original.number })).toBe(false);
    expect(invoiceNeedsInfo(r2Entries(chain.summary.needs_info.day1), { id: originalId, number: original.number })).toBe(false);

    const dated = storedInvoice("free_time_overbill", originalId);
    const missing = storedInvoice("late_37", otherId);
    missing.number = dated.number;
    missing.billerId = null;
    dated.billerId = null;
    withParty(missing, "cobalt_line");
    markDateAbsent(missing);
    const separate = recording(harbor(), [dated, missing]);
    await runCustomerChecks(separate.sql, customerId);
    const parties = separate.read();
    expect(parties.summary.failed).toBe(false);
    if (parties.summary.failed) return;
    expect(r2Notes(parties.summary.needs_info.day0, missing.number)).toEqual([otherId]);
    expect(r2Notes(parties.summary.needs_info.day1, missing.number)).toEqual([otherId]);
    expect(invoiceNeedsInfo(r2Entries(parties.summary.needs_info.day0), { id: otherId, number: missing.number })).toBe(true);
    expect(invoiceNeedsInfo(r2Entries(parties.summary.needs_info.day1), { id: otherId, number: missing.number })).toBe(true);
    expect(invoiceNeedsInfo(r2Entries(parties.summary.needs_info.day0), { id: originalId, number: dated.number })).toBe(false);
    expect(invoiceNeedsInfo(r2Entries(parties.summary.needs_info.day1), { id: originalId, number: dated.number })).toBe(false);
  });

  it("passes a chain in order and leaves every replaced invoice out of R5", async () => {
    const first = "00000000-0000-4000-8000-000000000021";
    const second = "00000000-0000-4000-8000-000000000022";
    const third = "00000000-0000-4000-8000-000000000023";
    const linkFirst = "00000000-0000-4000-8000-0000000000e1";
    const linkSecond = "00000000-0000-4000-8000-0000000000e2";
    const invoices = [storedInvoice("duplicate_a", first), storedInvoice("duplicate_b", second), storedInvoice("duplicate_b", third)];
    for (const invoice of invoices) invoice.billerId = BILLER;
    const saved = recording(harbor(), invoices, [
      { id: linkSecond, original_invoice_id: second, reissue_invoice_id: third },
      { id: linkFirst, original_invoice_id: first, reissue_invoice_id: second },
    ]);
    await runCustomerChecks(saved.sql, customerId);
    const success = saved.read();
    expect(success.summary.failed).toBe(false);
    if (success.summary.failed) return;
    expect(success.summary.reissue_link_ids).toEqual([linkFirst, linkSecond]);
    expect(success.findings.some((finding) => finding.rule === "R5")).toBe(false);
  });

  it("formats the two disputable totals", () => {
    expect(formatDisputable([])).toBe("none");
    expect(formatDisputable([{ currency: "USD", amount: "300.00" }])).toBe("300.00 USD");
    expect(
      formatChecksLine({
        status: "ok",
        ranAt: "2026-11-18T17:00:00.000Z",
        day0Findings: 1,
        day1Findings: 1,
        day0: "300.00 USD",
        day1: "300.00 USD",
      }),
    ).toBe("1 finding · day 1 300.00 USD");
    expect(
      formatChecksLine({
        status: "ok",
        ranAt: "2026-11-18T17:00:00.000Z",
        day0Findings: 2,
        day1Findings: 1,
        day0: "3,250.00 USD",
        day1: "3,000.00 USD",
      }),
    ).toBe("day 1 1 finding · 3,000.00 USD · day 0 2 findings · 3,250.00 USD");
  });
});

function slice(report: RunReport): {
  findings: RunReport["findings"];
  total_disputable: RunReport["total_disputable"];
  not_evaluable: RunReport["not_evaluable"];
  needs_info: RunReport["needs_info"];
  invoices: Pick<RunReport["invoices"][number], "invoice_id" | "disputable" | "currency" | "do_not_pursue" | "superseded_by">[];
} {
  return {
    findings: report.findings,
    total_disputable: report.total_disputable,
    not_evaluable: report.not_evaluable,
    needs_info: report.needs_info,
    invoices: report.invoices.map((invoice) => ({
      invoice_id: invoice.invoice_id,
      disputable: invoice.disputable,
      currency: invoice.currency,
      do_not_pursue: invoice.do_not_pursue,
      superseded_by: invoice.superseded_by,
    })),
  };
}

function reviewFixture(id: FixtureId): {
  number: string;
  cli: ReturnType<typeof toRunInvoice>;
  web: ReturnType<typeof buildRunInvoice>;
} {
  const truth = truthOf(id);
  const pages = pagesFromFixture(id);
  const read = assembleRead(pages, pages.map((page) => textOf(page)));
  const stitched = stitch([...pages]);
  const presence = assignPresence(stitched, "import");
  const hash = documentHash(id);
  const session = startReview({
    documentHash: hash,
    invoice: stitched,
    elements: presence,
    pages: truth.pages,
    name: "Reviewer",
    at: reviewedAt,
  });
  for (let page = 1; page <= truth.pages; page += 1) session.acknowledge(page);
  for (const key of confirmedKeys(truth)) {
    if (presence[key].state === "suggested_absent") session.confirmAbsent(key);
  }
  session.approveLines();
  while (session.view().unresolved.length > 0) session.dismissFragment(0, "The continuation is not confirmed.");
  const review = session.finish();
  return {
    number: truth.invoice_number,
    cli: toRunInvoice(review, "batch"),
    web: buildRunInvoice({
      invoiceNumber: read.invoiceNumber,
      billingParty: read.billingParty,
      billedParty: read.billedParty,
      currency: read.currency,
      pageCount: read.pageCount,
      documentHash: hash,
      elements: read.elements.map((element) => storedElement(element, review.decisions)),
      lines: read.lines.map((line) => ({
        lineId: line.lineId,
        container: line.container,
        charge: line.charge,
        chargedFrom: line.chargedFrom,
        chargedTo: line.chargedTo,
        days: line.days,
        rate: line.rate,
        amount: line.amount,
        containerPage: line.containerPage,
        fromPage: line.fromPage,
        toPage: line.toPage,
        daysPage: line.daysPage,
        ratePage: line.ratePage,
        amountPage: line.amountPage,
      })),
      unresolved: [],
      decisions: review.decisions.filter((decision) => decision.outcome !== "dismissed"),
    }),
  };
}

type StoredLine = {
  lineId: string;
  container: string;
  charge: string;
  chargedFrom: string;
  chargedTo: string;
  days: number;
  rate: string;
  amount: string;
  containerPage: number | null;
  fromPage: number | null;
  toPage: number | null;
  daysPage: number | null;
  ratePage: number | null;
  amountPage: number | null;
};

type Stored = {
  id: string;
  hash: string;
  number: string;
  billingParty: string;
  billedParty: string;
  currency: string;
  pageCount: number;
  unresolved: unknown;
  elements: ReturnType<typeof assembleRead>["elements"];
  lines: StoredLine[];
  decisions: SavedDecision[];
  billerId?: string | null;
};

type RecordedLink = { id: string; original_invoice_id: string; reissue_invoice_id: string };

function storedInvoice(id: FixtureId, invoiceId: string): Stored {
  const truth = truthOf(id);
  const pages = pagesFromFixture(id);
  const read = assembleRead(pages, pages.map((page) => textOf(page)));
  return {
    id: invoiceId,
    hash: documentHash(id),
    number: truth.invoice_number,
    billingParty: read.billingParty,
    billedParty: read.billedParty,
    currency: read.currency,
    pageCount: read.pageCount,
    unresolved: read.unresolved,
    elements: read.elements,
    lines: read.lines.map((line) => ({ ...line })),
    decisions: approvedDecisions(id),
  };
}

function approvedDecisions(id: FixtureId): SavedDecision[] {
  const truth = truthOf(id);
  const pages = pagesFromFixture(id);
  const stitched = stitch([...pages]);
  const presence = assignPresence(stitched, "import");
  const session = startReview({
    documentHash: documentHash(id),
    invoice: stitched,
    elements: presence,
    pages: truth.pages,
    name: "Reviewer",
    at: reviewedAt,
  });
  for (let page = 1; page <= truth.pages; page += 1) session.acknowledge(page);
  for (const key of confirmedKeys(truth)) {
    if (presence[key].state === "suggested_absent") session.confirmAbsent(key);
  }
  session.approveLines();
  return session.finish().decisions.map((decision) =>
    decision.outcome === "approved" ? { ...decision, party_id: "sample_line", settings_version: 1, review_policy: "review-v1" } : decision,
  );
}

type RecordedFinding = {
  convention: string;
  rule: string;
  amount: string;
  invoiceId: string;
  explain: string;
  expected: string;
  actual: string;
  timeLimit?: string;
  contractVersionId?: unknown;
  freeTimeBasis?: unknown;
};

function recording(
  config: CustomerConfig,
  invoices: readonly Stored[],
  links: readonly RecordedLink[] = [],
): { sql: ReviewSql; read: () => { summary: RulesSummary | RulesFailure; findings: RecordedFinding[] } } {
  let summary: RulesSummary | RulesFailure | null = null;
  const findings: RecordedFinding[] = [];
  const sql: ReviewSql = {
    async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      if (text === "BEGIN" || text === "COMMIT" || text === "ROLLBACK") return { rows: [] as T[] };
      if (text.startsWith('INSERT INTO "FindingStatus"')) {
        return { rows: [{ id: "00000000-0000-4000-8000-0000000000cc" } as unknown as T] };
      }
      if (text.startsWith('INSERT INTO "ProcessingRun"')) {
        summary = JSON.parse(String(values?.[1])) as RulesSummary | RulesFailure;
        return { rows: [{ id: runId } as unknown as T] };
      }
      if (text.startsWith('INSERT INTO "Finding"')) {
        findings.push({
          invoiceId: String(values?.[1]),
          rule: String(values?.[3]),
          amount: String(values?.[10]),
          convention: String(values?.[14]),
          expected: String(values?.[8]),
          actual: String(values?.[9]),
          explain: String(values?.[13]),
          timeLimit: String(values?.[18]),
          contractVersionId: values?.[17],
          freeTimeBasis: values?.[23],
        });
        return { rows: [] as T[] };
      }
      if (text.includes('FROM "CustomerConfigVersion"')) return { rows: [{ version: 1, config } as unknown as T] };
      if (text.includes('FROM "ElementValue"')) {
        return {
          rows: invoices.flatMap((invoice) =>
            invoice.elements.map((element) => {
              const stored = storedElement(element, invoice.decisions);
              return {
                invoice_id: invoice.id,
                element_key: stored.elementKey,
                state: stored.state,
                text: stored.text,
                value: stored.value,
                page: stored.page,
                grounded: stored.grounded,
              };
            }),
          ) as unknown as T[],
        };
      }
      if (text.includes('FROM "ChargeLine"')) {
        return {
          rows: invoices.flatMap((invoice) =>
            invoice.lines.map((line) => ({
              invoice_id: invoice.id,
              line_id: line.lineId,
              container: line.container,
              charge: line.charge,
              charged_from: line.chargedFrom,
              charged_to: line.chargedTo,
              days: line.days,
              rate: line.rate,
              amount: line.amount,
              container_page: line.containerPage,
              from_page: line.fromPage,
              to_page: line.toPage,
              days_page: line.daysPage,
              rate_page: line.ratePage,
              amount_page: line.amountPage,
            })),
          ) as unknown as T[],
        };
      }
      if (text.includes("review_decision")) {
        return { rows: invoices.flatMap((invoice) => invoice.decisions.map((decision) => ({ payload: decision }))) as unknown as T[] };
      }
      if (text.includes("billing_party_set")) return { rows: [] as T[] };
      if (text.includes('FROM "ContractVersion"') || text.includes('FROM "ContractTerm"')) return { rows: [] as T[] };
      if (text.includes("clock_timestamp")) {
        return { rows: [{ loaded_at: new Date("2026-11-30T16:00:00.000Z"), eligibility_revision: "0" } as unknown as T] };
      }
      if (text.includes('FROM "Customer"')) {
        return { rows: [{ eligibility_revision: "0" } as unknown as T] };
      }
      if (text.includes('"InvoiceUnpaid"')) return { rows: [] as T[] };
      if (text.includes('"InvoiceReissue"')) return { rows: links.map((link) => ({ ...link })) as unknown as T[] };
      if (text.includes('FROM "Invoice"')) {
        return {
          rows: invoices.map((invoice) => ({
            id: invoice.id,
            invoice_number: invoice.number,
            billing_party: invoice.billingParty,
            billed_party: invoice.billedParty,
            currency: invoice.currency,
            page_count: invoice.pageCount,
            unresolved: invoice.unresolved,
            sha256: invoice.hash,
            biller_id: invoice.billerId === undefined ? BILLER : invoice.billerId,
            review_revision: "0",
            approved: invoice.decisions.some((decision) => decision.outcome === "approved" && decision.review_policy === "review-v1"),
            approval:
              invoice.decisions.find((decision) => decision.outcome === "approved" && decision.review_policy === "review-v1") ?? null,
          })) as unknown as T[],
        };
      }
      throw new Error(text);
    },
  };
  return {
    sql,
    read: () => {
      if (summary === null) throw new Error("no rules run was saved");
      return { summary, findings };
    },
  };
}

function storedElement(
  element: { key: string; state: string; text: string | null; value: string | null; page: number | null; grounded: boolean | null },
  decisions: readonly SavedDecision[],
): { elementKey: string; state: string; text: string | null; value: string | null; page: number | null; grounded: boolean | null } {
  const confirmed = decisions.some((decision) => decision.element_key === element.key && decision.outcome === "confirmed_absent");
  if (!confirmed) {
    return {
      elementKey: element.key,
      state: element.state,
      text: element.text,
      value: element.value,
      page: element.page,
      grounded: element.grounded,
    };
  }
  return { elementKey: element.key, state: "confirmed_absent", text: null, value: null, page: null, grounded: null };
}

function withParty(invoice: Stored, partyId: string): void {
  invoice.decisions = invoice.decisions.map((decision) =>
    decision.outcome === "approved" ? { ...decision, party_id: partyId, review_policy: "review-v1" } : decision,
  );
}

function markDateAbsent(invoice: Stored): void {
  const element = invoice.elements.find((item) => item.key === "invoice_date");
  if (element === undefined) throw new Error("missing invoice date");
  element.state = "suggested_absent";
  element.text = null;
  element.value = null;
  element.page = null;
  element.grounded = null;
  invoice.decisions.push({
    document_hash: invoice.hash,
    element_key: "invoice_date",
    extracted_text: null,
    outcome: "confirmed_absent",
    page: null,
    decided_by: "Reviewer",
    decided_at: reviewedAt,
  });
}

function printedNoteIds(notes: { day0: { invoice_id: string }[]; day1: { invoice_id: string }[] }): string[] {
  return [...notes.day0, ...notes.day1].map((item) => item.invoice_id);
}

function r2Entries(entries: readonly { invoice_id: string; invoice_db_id?: string; rule: string }[]): { invoice_id: string; invoice_db_id?: string; rule: string }[] {
  return entries.filter((item) => item.rule === "R2");
}

function r2Notes(entries: readonly { invoice_id: string; invoice_db_id?: string; rule: string }[], printed: string): string[] {
  return r2Entries(entries).filter((item) => item.invoice_id === printed).map((item) => item.invoice_db_id ?? "");
}

function confirmedKeys(truth: FixtureTruth): readonly ElementKey[] {
  return truth.review_cases?.after_review.confirmed_absent ?? [];
}

function truthOf(id: FixtureId): FixtureTruth {
  return fixtureTruthSchema.parse(JSON.parse(fs.readFileSync(path.join(repoRoot, "fixtures/synthetic", `${id}.json`), "utf8")));
}

function harbor(): CustomerConfig {
  const config = parseCustomerConfig(fs.readFileSync(path.join(repoRoot, "fixtures/config/harbor_home.yaml"), "utf8"), "harbor_home.yaml");
  const ids = [
    ...(config.authorization?.covers ?? []),
    ...config.billing_parties.pursue,
    ...config.billing_parties.do_not_pursue,
  ];
  const kinds = { ...(config.billing_party_kinds ?? {}) };
  for (const id of ids) {
    if (kinds[id] === undefined) kinds[id] = "ocean_carrier";
  }
  return { ...config, billing_party_kinds: kinds };
}

function documentHash(id: string): string {
  return createHash("sha256").update(id).digest("hex");
}
