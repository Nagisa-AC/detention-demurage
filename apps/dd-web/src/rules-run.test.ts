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
      { invoice_id: clean.id, disputable: "0.00", do_not_pursue: false, superseded_by: "" },
      { invoice_id: missing.id, disputable: "300.00", do_not_pursue: false, superseded_by: "" },
    ];
    expect(success.summary.invoices.day0).toEqual(counted);
    expect(success.summary.invoices.day1).toEqual(counted);
    expect(success.summary.reissue_link_ids).toEqual([]);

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

  it("allows one printed number per live chain and per biller", async () => {
    const originalId = "00000000-0000-4000-8000-000000000011";
    const reissueId = "00000000-0000-4000-8000-000000000012";
    const otherId = "00000000-0000-4000-8000-000000000013";
    const otherBiller = "00000000-0000-4000-8000-0000000000b2";
    const linkId = "00000000-0000-4000-8000-0000000000d1";
    const original = storedInvoice("duplicate_a", originalId);
    const reissue = storedInvoice("duplicate_b", reissueId);
    original.billerId = BILLER;
    reissue.billerId = BILLER;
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
    expect(originalAmount?.superseded_by).toBe(original.number);
    expect(reissueAmount?.superseded_by).toBe("");
    expect(success.summary.invoices.day0.find((invoice) => invoice.invoice_id === originalId)?.superseded_by).toBe(original.number);
    const shown = [
      ...success.findings.flatMap((finding) => [finding.explain, finding.expected, finding.actual]),
      ...success.summary.invoices.day0.map((invoice) => invoice.superseded_by),
      ...success.summary.invoices.day1.map((invoice) => invoice.superseded_by),
      JSON.stringify(success.summary.not_evaluable),
      JSON.stringify(success.summary.needs_info),
    ].join("\n");
    expect(shown).not.toContain(originalId);
    expect(shown).not.toContain(reissueId);

    const again = storedInvoice("clean", otherId);
    again.number = original.number;
    again.billerId = BILLER;
    const blocked = recording(harbor(), [original, again]);
    await runCustomerChecks(blocked.sql, customerId);
    expect(blocked.read().summary).toEqual({ failed: true, message: "Two approved invoices share a number." });

    again.billerId = otherBiller;
    const separate = recording(harbor(), [original, again]);
    await runCustomerChecks(separate.sql, customerId);
    expect(separate.read().summary.failed).toBe(false);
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
      elements: read.elements.map((element) => ({
        elementKey: element.key,
        state: element.state,
        text: element.text,
        value: element.value,
        page: element.page,
        grounded: element.grounded,
      })),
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
      unresolved: read.unresolved,
      decisions: review.decisions,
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
  billerId?: string;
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
    decision.outcome === "approved" ? { ...decision, party_id: "sample_line", settings_version: 1 } : decision,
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
        });
        return { rows: [] as T[] };
      }
      if (text.includes('FROM "CustomerConfigVersion"')) return { rows: [{ version: 1, config } as unknown as T] };
      if (text.includes('FROM "ElementValue"')) {
        return {
          rows: invoices.flatMap((invoice) =>
            invoice.elements.map((element) => ({
              invoice_id: invoice.id,
              element_key: element.key,
              state: element.state,
              text: element.text,
              value: element.value,
              page: element.page,
              grounded: element.grounded,
            })),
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
            biller_id: invoice.billerId ?? BILLER,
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

function confirmedKeys(truth: FixtureTruth): readonly ElementKey[] {
  return truth.review_cases?.after_review.confirmed_absent ?? [];
}

function truthOf(id: FixtureId): FixtureTruth {
  return fixtureTruthSchema.parse(JSON.parse(fs.readFileSync(path.join(repoRoot, "fixtures/synthetic", `${id}.json`), "utf8")));
}

function harbor(): CustomerConfig {
  return parseCustomerConfig(fs.readFileSync(path.join(repoRoot, "fixtures/config/harbor_home.yaml"), "utf8"), "harbor_home.yaml");
}

function documentHash(id: string): string {
  return createHash("sha256").update(id).digest("hex");
}
