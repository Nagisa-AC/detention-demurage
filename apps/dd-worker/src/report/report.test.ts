import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  addDays,
  AMOUNT_UNDETERMINED,
  ELEMENT_KEYS,
  PRINTED_MISSING,
  R5_OVERLAP_UNDETERMINED,
  assignPresence,
  fixtureTruthSchema,
  catalogFromConfig,
  dayCount,
  holdText,
  loadCustomerConfig,
  pageExtractionSchema,
  isRuleSetId,
  ruleSetLabel,
  runRules,
  startReview,
  stitch,
  type FixtureTruth,
  type PageExtraction,
  type PrintedChargeLine,
  type RunInvoice,
  type RunReport,
  type StitchedInvoice,
} from "dd-core";
import { decodeSampleSummary, encodeSampleSummary, readSampleSummary } from "dd-core/sample-summary";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { renderReport } from "./assemble.js";
import { renderFront, renderScope } from "./pdf.js";
import { drawInvoice, type Cell } from "./drawn-invoice.testing.js";
import { clipInvoicePage, picturesOf, renderClip } from "./exhibits.js";
import { findOnPage } from "./find.js";
import { printedLines } from "./page-text.js";
import { printableText } from "./fonts.js";
import { moneyInText, sumAmounts } from "./format.js";
import { runOutcomes } from "./load.js";
import { REPORT_FAILURES, ReportJobError } from "./reasons.js";
import { cardCopy, citationFootnote, dateSpan, notCheckedReason, oldInvoiceNotice, PRINTED_METHOD, reviewedParagraph, type Needle } from "./wording.js";
import { buildReport, csvCell, csvInvoiceTotals, exhibitLetter, NOT_AUDITED_TITLE, notAuditedSummary, parseCsv, type ConventionSource, type ReportOutcome, type SourceInvoice } from "./model.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const fixtureDir = path.join(repoRoot, "fixtures/synthetic");
const harborPath = path.join(repoRoot, "fixtures/config/harbor_home.yaml");
const removed = ["free_time_start", "free_time_end", "cert_rules_compliance", "cert_no_contribution"] as const;
const files: Record<string, string> = {
  "SYN-1001": "clean.pdf",
  "SYN-1002": "missing_elements.pdf",
  "SYN-1003": "late_37.pdf",
  "SYN-1004": "free_time_overbill.pdf",
  "SYN-1005": "arithmetic.pdf",
  "SYN-1006": "duplicate_a.pdf",
  "SYN-1007": "duplicate_b.pdf",
  "SYN-1008": "split_row.pdf",
};
/** SYN-1001's free-time check when the contract does not cover its dates and its printed free time is in business days. */
const NOT_COVERED = "Not checked: free time (the contract terms on file do not cover these dates, and free time is printed in business days)";
const ids = ["clean", "missing_elements", "late_37", "free_time_overbill", "arithmetic", "duplicate_a", "duplicate_b", "split_row"] as const;

describe("report export", () => {

  it("matches the run totals in the PDF and the CSV, and the same run renders the same bytes", async () => {
    const model = harborReport();
    expect(model.convention).toBe("day1");
    expect(model.headline).toEqual([{ currency: "USD", amount: "3000.00" }]);
    expect(model.other).toEqual([{ currency: "USD", amount: "3250.00" }]);
    expect(model.rows.map((row) => row.invoice)).toEqual(["SYN-1003", "SYN-1007", "SYN-1004", "SYN-1005", "SYN-1002"]);
    expect(model.rows.map((row) => row.dispute)).toEqual(["$1,100.00", "$600.00", "$500.00", "$500.00", "$300.00"]);
    expect(model.rows.find((row) => row.invoice === "SYN-1004")?.amber).toBe(true);
    // SYN-1001's free time falls outside the contract's February 2026 dates, so its free-time check used the
    // free time printed on the invoice instead, and found nothing charged inside it.
    expect(model.scope.find((row) => row.invoice === "SYN-1001")?.result).toBe("No findings · Free time: checked against the free time printed on the invoice");

    const day1 = csvInvoiceTotals(model.csv, "potential overcharge (day 1)");
    const day0 = csvInvoiceTotals(model.csv, "potential overcharge (day 0)");
    expect(plain(sumAmounts([...day1.values()]))).toBe("3000.00");
    expect(plain(sumAmounts([...day0.values()]))).toBe("3250.00");
    expect(day1.get("SYN-1005")).toBe("500.00");
    // One row for each invoice, whatever number of checks found something on it.
    expect(model.csv.match(/SYN-1005/g)?.length).toBe(1);

    const late = fs.readFileSync(path.join(fixtureDir, "late_37.pdf"));
    const lateClip = await renderClip(new Uint8Array(late), 1, [needle("date", "2026-04-08"), needle("date", "2026-03-02")]);
    expect(lateClip).not.toBeNull();
    const lateText = await pdfText(lateClip ?? new Uint8Array());
    expect(lateText).toContain("2026-04-08");
    expect(lateText).toContain("2026-03-02");
    expect(lateText).not.toContain("SYN-1002");
    const bounds = await clipInvoicePage(new Uint8Array(late), 1, [needle("date", "2026-04-08"), needle("date", "2026-03-02")]);
    expect(bounds?.page).toBe(1);
    expect(bounds?.left).toBe(0);
    expect(bounds?.right).toBe(612);
    expect(bounds?.whole).toBe(false);
    const lateHeight = (bounds?.top ?? 0) - (bounds?.bottom ?? 0);
    expect(lateHeight).toBeGreaterThan(200);
    expect(lateHeight).toBeLessThan(700);
    const chargeRow = bounds?.boxes.filter((box) => box.y < 320) ?? [];
    expect(chargeRow).toHaveLength(1);
    expect(chargeRow[0]?.x).toBeGreaterThan(280);
    const missingPdf = new Uint8Array(fs.readFileSync(path.join(fixtureDir, "missing_elements.pdf")));
    const missingBounds = await clipInvoicePage(missingPdf, 1, ["Allowed free time", "Free-time start", "rules compliance", "no contribution"].map((value) => needle("text", value)));
    expect([missingBounds?.left, missingBounds?.right]).toEqual([bounds?.left, bounds?.right]);
    expect((missingBounds?.top ?? 0) - (missingBounds?.bottom ?? 0)).toBeLessThan(80);

    expect(model.footnotes.map((note) => note.text)).toContain("46 CFR 541.6(b)(4), (b)(5), (e)(1), (e)(2)");
    const missingCard = model.cards.find((card) => card.invoice === "SYN-1002");
    expect(missingCard?.body.split("This one omits")[0]?.match(/[⁰¹²³⁴⁵⁶⁷⁸⁹]+/g)).toHaveLength(1);
    expect(model.stats[0]?.note).toBe("$3,250.00 if free days are counted the other way (see Scope)");
    expect(model.totals[0]?.label).toBe("Billed $7,450.00 → correct $4,450.00");

    const exhibit = model.exhibits.find((item) => item.who.startsWith("SYN-1003"));
    expect(exhibit?.clips.map((clip) => clip.page)).toEqual([1]);
    expect(exhibit?.clips[0]?.pdf.byteLength).toBe(late.byteLength);

    const first = await renderReport(model);
    const second = await renderReport(model);
    expect(Buffer.from(second).equals(Buffer.from(first))).toBe(true);
    const text = await pdfText(first);
    expect(text).toContain("$3,000.00");
    expect(text).toContain("$3,250.00");
    expect(text).toContain("TMR-2026-001");
    expect(text).toContain("Ibrahim Kebbeh");
    expect(text).toContain("20-item rules, invoice dated on or after May 28, 2024");
    expect(text).toContain("Invoice issued after the 30-day limit");
    expect(text).toContain("Billed $7,450.00 → correct $4,450.00");
    expect(text).toContain("46 CFR 541.6(b)(4), (b)(5), (e)(1), (e)(2)");
    const peakKb = process.resourceUsage().maxRSS;
    expect(peakKb, `peak rss ${peakKb} KiB`).toBeLessThan(512 * 1024);
    fs.writeFileSync("/tmp/harbor-report.pdf", first);
  }, 60_000);

  it("labels an equal day count and the billed-to-correct total on the three-invoice report", async () => {
    const model = harborReport(["clean", "missing_elements", "late_37"]);
    expect(model.headline).toEqual([{ currency: "USD", amount: "1400.00" }]);
    expect(model.other).toEqual([{ currency: "USD", amount: "1400.00" }]);
    expect(model.stats[0]?.note).toBe("");
    expect(model.totals[0]?.label).toBe("Billed $1,400.00 → correct $0.00");
    const pdf = await renderReport(model);
    fs.writeFileSync("/tmp/live-style-report.pdf", pdf);
    const text = await pdfText(pdf);
    expect(text).toContain("Both counts give the same total");
    expect(text).toContain("Billed $1,400.00 → correct $0.00");
    expect(text).not.toContain("day 0 gives");
  }, 60_000);

  it("shows the February rates on a February finding after a later version", () => {
    const config = recordedCarriers(loadCustomerConfig(harborPath));
    const entry = load("free_time_overbill");
    const parties = { [entry.invoice.invoice_number]: "sample_line" };
    const catalog = catalogFromConfig(config);
    const day1 = runRules([entry.invoice], config, "day1", parties, [], catalog);
    const day0 = runRules([entry.invoice], config, "day0", parties, [], catalog);
    const versionId = "00000000-0000-4000-8000-0000000000aa";
    const chosen = convention(day1);
    const model = buildReport({
      firmName: "Tidemark",
      cityState: "New Haven, CT",
      replyTo: "audits@tidemarkaudit.com",
      signerName: "Ibrahim Kebbeh",
      signerTitle: "Founder",
      customerName: "Harbor Home Goods",
      reportNumber: "TMR-2026-001",
      runId: "8f3c1a20-6b14-4d55-9c0e-1a2b3c4d5e6f",
      finishedAt: "2026-11-18T16:00:00.000Z",
      coveredAt: "2026-11-18T18:35:00.000Z",
      feeLabel: "25%",
      rates: [{ partyId: "sample_line", bands: [{ fromDay: 1, perDay: "400.00" }] }],
      versionRates: [{ versionId, bands: [{ fromDay: 1, toDay: 4, perDay: "150.00" }, { fromDay: 5, perDay: "250.00" }] }],
      day0: convention(day0),
      day1: {
        ...chosen,
        findings: chosen.findings.map((finding) => (finding.rule === "R3" ? { ...finding, contractVersionId: versionId } : finding)),
      },
      invoices: [sourceInvoice(entry.invoice, entry.truth.billing_party)],
    });
    const shown = JSON.stringify(model.cards) + JSON.stringify(model.exhibits);
    expect(shown).toContain("$150.00");
    expect(shown).not.toContain("400.00");

    const fallback = buildReport({
      firmName: "Tidemark",
      cityState: "New Haven, CT",
      replyTo: "audits@tidemarkaudit.com",
      signerName: "Ibrahim Kebbeh",
      signerTitle: "Founder",
      customerName: "Harbor Home Goods",
      reportNumber: "TMR-2026-001",
      runId: "8f3c1a20-6b14-4d55-9c0e-1a2b3c4d5e6f",
      finishedAt: "2026-11-18T16:00:00.000Z",
      coveredAt: "2026-11-18T18:35:00.000Z",
      feeLabel: "25%",
      rates: [{ partyId: "sample_line", bands: [{ fromDay: 1, toDay: 4, perDay: "150.00" }, { fromDay: 5, perDay: "250.00" }] }],
      versionRates: [{ versionId, bands: [{ fromDay: 1, perDay: "400.00" }] }],
      day0: convention(day0),
      day1: chosen,
      invoices: [sourceInvoice(entry.invoice, entry.truth.billing_party)],
    });
    const latest = JSON.stringify(fallback.cards) + JSON.stringify(fallback.exhibits);
    expect(latest).toContain("$150.00");
    expect(latest).not.toContain("400.00");

    const unrecorded = buildReport({
      firmName: "Tidemark",
      cityState: "New Haven, CT",
      replyTo: "audits@tidemarkaudit.com",
      signerName: "Ibrahim Kebbeh",
      signerTitle: "Founder",
      customerName: "Harbor Home Goods",
      reportNumber: "TMR-2026-001",
      runId: "8f3c1a20-6b14-4d55-9c0e-1a2b3c4d5e6f",
      finishedAt: "2026-11-18T16:00:00.000Z",
      coveredAt: "2026-11-18T18:35:00.000Z",
      feeLabel: "25%",
      rates: [{ partyId: "sample_line", bands: [{ fromDay: 1, perDay: "400.00" }] }],
      ratesRecorded: false,
      day0: convention(day0),
      day1: chosen,
      invoices: [sourceInvoice(entry.invoice, entry.truth.billing_party)],
    });
    const missing = JSON.stringify(unrecorded.cards) + JSON.stringify(unrecorded.exhibits);
    expect(missing).toContain("The terms used aren't recorded.");
    expect(missing).not.toContain("400.00");
  });

  it("keeps an old run's findings and totals, and hides closed findings only after a policy", () => {
    const shared = {
      firmName: "Tidemark",
      cityState: "New Haven, CT",
      replyTo: "audits@tidemarkaudit.com",
      signerName: "Ibrahim Kebbeh",
      signerTitle: "Founder",
      customerName: "Harbor Home Goods",
      reportNumber: "TMR-2026-001",
      runId: "8f3c1a20-6b14-4d55-9c0e-1a2b3c4d5e6f",
      finishedAt: "2026-11-18T16:00:00.000Z",
      coveredAt: "2026-11-18T18:35:00.000Z",
      feeLabel: "25%",
      rates: [],
      day0: storedConvention(),
      day1: storedConvention(),
      invoices: [{
        id: "SYN-1",
        number: "SYN-1",
        carrier: "Sample",
        container: "SLLU0000048",
        billed: "$100.00",
        currency: "USD",
        invoiceDate: "2026-02-25",
        partyId: "sample_line",
        lines: [],
        pdf: null,
      }],
    };
    const old = buildReport(shared);
    const next = buildReport({ ...shared, timeLimitPolicy: "time-limits-v1" });
    expect(old.headline).toEqual(next.headline);
    expect(old.csv).toContain("OPEN-CITE");
    expect(old.csv).toContain("EXPIRED-CITE");
    expect(next.csv).toContain("OPEN-CITE");
    expect(next.csv).not.toContain("EXPIRED-CITE");
  });
});

describe("sample report fixes", () => {
  it("prints the firm profile's letterhead and refuses a placeholder address, so no .example address is ever in a built report", async () => {
    const model = harborReport(undefined, { sample: true });
    // Every page the report writes itself: the letter, summary, findings and scope. The exhibits are
    // clips of the invoices as received (the synthetic fixtures print a carrier contact at .example).
    const text = squash(`${await pdfText(await renderFront(model))} ${await pdfText(await renderScope(model))}`);
    expect(text).toContain("TIDEMARK");
    expect(text).toContain("audits@tidemarkaudit.com");
    expect(text).toContain("Founder, Tidemark");
    expect(text).not.toContain("Tidemark Recovery");
    const { exhibits: _clips, ...written } = model;
    for (const shown of [text, model.csv, JSON.stringify(written), JSON.stringify(_clips.map((item) => [item.who, item.caption]))]) {
      expect(shown).not.toMatch(/\.example\b/i);
    }
    const whole = await pdfText(await renderReport(model));
    expect(whole).not.toContain("tidemark.example");
    for (const replyTo of ["disputes@tidemark.example", "ops@example.com", "a@firm.test"]) {
      expect(() => harborReport(["clean"], { replyTo })).toThrow(ReportJobError);
      expect(() => harborReport(["clean"], { replyTo })).toThrow(REPORT_FAILURES.firm);
    }
    expect(() => harborReport(["clean"], { cityState: "Write to x@tidemark.example" })).toThrow(REPORT_FAILURES.firm);
  }, 60_000);

  it("says Not checked for an invoice whose free-time check was skipped, and leaves that check out of Method when it ran nowhere", async () => {
    // SYN-1001's free time is in January; the only contract version covers February 2026, and its printed free time
    // reads business days here, so R3 does not run.
    const skipped = harborReport(["clean"], { sample: true }, [], [], { printedBusinessDays: ["SYN-1001"] });
    expect(skipped.scope).toEqual([expect.objectContaining({ invoice: "SYN-1001", result: NOT_COVERED })]);
    expect(skipped.scope[0]?.result).not.toContain("No findings");
    expect(skipped.method).not.toContain("free time");
    expect(skipped.method).toContain("The invoices were checked for the information the federal billing rules require, invoice timing, math errors, and days billed twice.");
    expect(skipped.method).toContain("marked Not checked above");
    const text = squash(await pdfText(await renderReport(skipped)));
    expect(text).toContain(NOT_COVERED);
    expect(text).not.toContain("charges during free time");

    // With SYN-1004 (February) the free-time check ran on one invoice: Method names it, SYN-1001 still says Not checked.
    const both = harborReport(["clean", "free_time_overbill"], {}, [], [], { printedBusinessDays: ["SYN-1001"] });
    expect(both.method).toContain("charges during free time");
    expect(both.method).toContain("The invoices were checked for");
    expect(both.scope.find((row) => row.invoice === "SYN-1001")?.result).toBe(NOT_COVERED);
    expect(both.scope.find((row) => row.invoice === "SYN-1004")?.result).toBe("Finding 01");
  }, 60_000);

  it("keeps the full Method sentence when every check ran on every invoice", () => {
    const model = harborReport(["free_time_overbill"]);
    expect(model.method).toBe(
      "Each invoice was checked for the information the federal billing rules require, invoice timing, charges during free time, math errors, and days billed twice. Every value used was read from the invoice and confirmed by a reviewer against the page before any check ran.",
    );
    expect(model.scope.map((row) => row.result)).toEqual(["Finding 01"]);
  });

  it("says no contract is on file only when there is none, and that the dates are not covered when a contract is", () => {
    expect(notCheckedReason("R3", "needs_info", "no contract for this biller")).toBe("no contract terms on file");
    expect(notCheckedReason("R3", "needs_info", "no contract version covers this free-time period")).toBe("the contract terms on file do not cover these dates");
    expect(notCheckedReason("R3", "needs_info", "this free-time period spans two contract versions")).toBe("the period spans two contract versions");
  });

  it("says when R3 also could not use the free time printed on the invoice, and prints only the engine's own reasons", () => {
    expect(notCheckedReason("R3", "needs_info", "no contract for this biller", PRINTED_MISSING.none)).toBe(
      "no contract terms on file, and the invoice does not print its free time",
    );
    expect(notCheckedReason("R3", "needs_info", "no contract version covers this free-time period", PRINTED_MISSING.conflict)).toBe(
      "the contract terms on file do not cover these dates, and the free time printed on the invoice does not add up",
    );
    expect(notCheckedReason("R3", "needs_info", "no contract for this biller", PRINTED_MISSING.currency)).toBe(
      "no contract terms on file, and the rates printed name another currency",
    );
    expect(notCheckedReason("R3", "needs_info", "no contract for this biller", "anything else")).toBe("no contract terms on file");
  });

  it("calls the balance remaining, never correct or chargeable, while a possible day 0 charge is unresolved", async () => {
    // SYN-1004 charged from its printed start Feb 10 with 4 free days printed for Feb 10 to 14: Feb 10 may be day 0.
    // Feb 11 to 14 are clearly free (700.00); Feb 10 stays in the balance, flagged. Amounts are the round 3 ones.
    const model = harborReport(["free_time_overbill", "clean"], {}, [], [], { noContract: true, dayZero: ["SYN-1004"] });
    expect(model.rows.map((row) => [row.invoice, row.billed, row.correct, row.dispute])).toEqual([["SYN-1004", "$1,600.00", "$900.00", "$700.00"]]);
    expect(model.balanceHeader).toBe("Billed → remaining");
    expect(model.totals[0]?.label).toBe("Billed $1,600.00 → remaining after identified overcharges $900.00");
    const card = model.cards.find((item) => item.invoice === "SYN-1004");
    expect(card?.correctLabel).toBe("Remaining after identified overcharges");
    expect(card?.calc.map((item) => item.label)).toEqual(["Billed Feb 10–17 · 8 days", "Remaining after identified overcharges · billed rates", "Overcharge"]);
    expect(card?.body).toContain("Only the days charged inside that free time are removed, at the rates billed for them. $900.00 remains after identified overcharges.");
    expect(card?.body).toContain(
      "The printed free time starts February 10, 2026, one day more than its 4 free days, so that day may be day 0. The invoice charges it. That charge is flagged for review: no amount is based on it yet, and it may warrant additional recovery once verified.",
    );
    for (const words of [/\bcorrect\b/i, /chargeable/i]) {
      expect(card?.body).not.toMatch(words);
      for (const item of card?.calc ?? []) expect(item.label).not.toMatch(words);
    }
    const text = squash(await pdfText(await renderReport(model)));
    // Table headings and card labels print in capitals.
    expect(text).toContain("BILLED → REMAINING");
    expect(text).toContain("REMAINING AFTER IDENTIFIED OVERCHARGES $900.00");
    expect(text).toContain("Billed $1,600.00 → remaining after identified overcharges $900.00");
    expect(text).toContain("may warrant additional recovery once verified");
    expect(text).not.toMatch(/\bcorrect\b/i);
    expect(text).not.toMatch(/chargeable/i);

    // The same invoice without the day 0 charge keeps "correct".
    const plain = harborReport(["free_time_overbill", "clean"], {}, [], [], { noContract: true });
    expect(plain.balanceHeader).toBe("Billed → correct");
    expect(plain.totals[0]?.label).toBe("Billed $1,600.00 → correct $1,100.00");
    expect(plain.cards.find((item) => item.invoice === "SYN-1004")?.correctLabel).toBe("Correct");
  }, 60_000);

  it("reports a free-time finding from the free time printed on the invoice, from a real run with no contract", async () => {
    const model = harborReport(["free_time_overbill", "clean"], {}, [], [], { noContract: true, printedBusinessDays: [] });
    // SYN-1004 prints its rate tiers, so both counts give 500.00 and the day count makes no difference.
    expect(model.headline).toEqual([{ currency: "USD", amount: "500.00" }]);
    expect(model.other).toEqual([{ currency: "USD", amount: "500.00" }]);
    expect(model.rows.map((row) => [row.invoice, row.dispute, row.amber])).toEqual([["SYN-1004", "$500.00", false]]);
    const card = model.cards.find((item) => item.invoice === "SYN-1004");
    expect(card?.body).toContain(
      "Based on the free time printed on the invoice, free time ends February 14, 2026, yet charges begin February 13, 2026. No contract terms were on file. Only February 15, 2026 to February 20 are chargeable, at the rate tiers printed on the invoice, expected $1,100.00.",
    );
    expect(card?.calc.map((item) => item.label)).toContain("Correct Feb 15–20 · printed rate tiers");
    expect(card?.body).not.toContain("terms used aren't recorded");
    expect(model.scope.map((row) => row.result)).toEqual([
      "No findings · Free time: checked against the free time printed on the invoice",
      "Finding 01 · Free time: checked against the free time printed on the invoice",
    ]);
    expect(model.method).toContain(PRINTED_METHOD);
    const text = squash(await pdfText(await renderReport(model)));
    expect(text).toContain("Based on the free time printed on the invoice");
    expect(text).toContain("checked against the free time printed on the invoice");

    // With the contract, the same invoice keeps its contract wording and no printed note.
    const contract = harborReport(["free_time_overbill"]);
    expect(contract.method).not.toContain(PRINTED_METHOD);
    expect(contract.scope.map((row) => row.result)).toEqual(["Finding 01"]);
  }, 60_000);

  it("says which method priced a printed finding, flags free time that starts before availability, and calls the balance remaining", async () => {
    const lines = [
      { id: "ln_1", container: "SLLU0000048", chargedFrom: "2026-02-13", chargedTo: "2026-02-16", days: 4, rate: "150.00", amount: "600.00" },
      { id: "ln_2", container: "SLLU0000048", chargedFrom: "2026-02-17", chargedTo: "2026-02-20", days: 4, rate: "250.00", amount: "1000.00" },
    ];
    const finding = {
      rule: "R3",
      citations: [],
      lineIds: ["ln_1", "ln_2"],
      expected: "1300.00 USD remaining after identified overcharges (last free day printed 2026-02-14; the printed start 2026-02-08, before availability on 2026-02-10, is unresolved)",
      actual: "billed 8 days, 1600.00 USD",
      amount: "300.00",
      // The engine's own explanation (freeTime.test.ts, the start-before-availability test).
      explain:
        "Based on the free time printed on the invoice, last free day 2026-02-14. No contract terms are on file. Charged through 2026-02-20, 1300.00 USD remains after the identified overcharges, removing only the days charged inside the printed free time, at the rates billed for them. Billed 1600.00 USD. The printed free time starts 2026-02-08, before the container was available on 2026-02-10. That start date is flagged for review: some of the days charged after the printed free time may also be free once it is verified.",
      evidence: [],
      freeTimeBasis: "printed" as const,
    };
    const copy = cardCopy([finding], lines, [{ fromDay: 1, perDay: "999.00" }], () => "", "USD", true);
    expect(copy.body).toBe(
      "Based on the free time printed on the invoice, free time ends February 14, 2026, yet charges begin February 13, 2026. No contract terms were on file. Only the days charged inside that free time are removed, at the rates billed for them. $1,300.00 remains after identified overcharges. The printed free time starts February 8, 2026, before the container was available on February 10, 2026. That start date is flagged for review: some of the days charged after the printed free time may also be free once it is verified.",
    );
    expect(copy.calc.map((item) => item.label)).toContain("Remaining after identified overcharges · billed rates");
    for (const words of [/\bcorrect\b/i, /chargeable/i]) {
      expect(copy.body).not.toMatch(words);
      for (const item of copy.calc) expect(item.label).not.toMatch(words);
    }

    // The same case from a real rules run, through the report and the PDF: SYN-1004 printing free time from
    // Feb 8 (7 days), before the container was available on Feb 10. Same amounts as the engine test.
    const model = harborReport(["free_time_overbill", "clean"], {}, [], [], {
      noContract: true,
      printedWindow: { "SYN-1004": { start: "2026-02-08", days: "7 days" } },
    });
    expect(model.rows.map((row) => [row.invoice, row.billed, row.correct, row.dispute])).toEqual([["SYN-1004", "$1,600.00", "$1,300.00", "$300.00"]]);
    expect(model.balanceHeader).toBe("Billed → remaining");
    expect(model.totals[0]?.label).toBe("Billed $1,600.00 → remaining after identified overcharges $1,300.00");
    const card = model.cards.find((item) => item.invoice === "SYN-1004");
    expect(card?.correctLabel).toBe("Remaining after identified overcharges");
    const text = squash(await pdfText(await renderReport(model)));
    expect(text).toContain("BILLED → REMAINING");
    expect(text).toContain("REMAINING AFTER IDENTIFIED OVERCHARGES $1,300.00");
    expect(text).toContain("may also be free once it is verified");
    expect(text).not.toMatch(/\bcorrect\b/i);
    expect(text).not.toMatch(/chargeable/i);
    expect(text).not.toContain("no amount is based on it");
  }, 60_000);

  it("reads every combination of an early start, day 0 and charges before the start from a real rules run", () => {
    const early = (start: string) => `The printed free time starts ${start}, before the container was available on February 10, 2026. That start date is flagged for review`;
    const later = ": some of the days charged after the printed free time may also be free once it is verified.";
    const before = (day: string, start: string) => `The invoice charges ${day}, before its printed free time starts on ${start}.`;
    const dayZero = (start: string, days: number) => `The printed free time starts ${start}, one day more than its ${days} free days, so that day may be day 0.`;
    // The amounts are the engine test's (freeTime.test.ts). Free time ends Feb 14 in each.
    const cases: { name: string; window: PrintedWindow; row: string[]; says: string[] }[] = [
      {
        name: "early and day 0", window: { start: "2026-02-08", days: "6 days", chargedFrom: "2026-02-08" },
        row: ["$1,600.00", "$400.00", "$1,200.00"], says: [dayZero("February 8, 2026", 6), `${early("February 8, 2026")}${later}`],
      },
      {
        name: "early and before", window: { start: "2026-02-09", days: "6 days", chargedFrom: "2026-02-08" },
        row: ["$1,600.00", "$400.00", "$1,200.00"], says: [before("February 8, 2026", "February 9, 2026"), `${early("February 9, 2026")}${later}`],
      },
      {
        name: "all three", window: { start: "2026-02-09", days: "5 days", chargedFrom: "2026-02-08" },
        row: ["$1,600.00", "$550.00", "$1,050.00"],
        says: [before("February 8, 2026", "February 9, 2026"), dayZero("February 9, 2026", 5), `${early("February 9, 2026")}${later}`],
      },
      {
        name: "before and day 0, not early", window: { start: "2026-02-10", days: "4 days", chargedFrom: "2026-02-09" },
        row: ["$1,600.00", "$800.00", "$800.00"], says: [before("February 9, 2026", "February 10, 2026"), dayZero("February 10, 2026", 4)],
      },
      {
        name: "early, nothing charged after the end", window: { start: "2026-02-07", days: "8 days", chargedFrom: "2026-02-07" },
        row: ["$1,600.00", "$0.00", "$1,600.00"], says: [`${early("February 7, 2026")}.`],
      },
    ];
    for (const { name, window, row, says } of cases) {
      const model = harborReport(["free_time_overbill", "clean"], {}, [], [], { noContract: true, printedWindow: { "SYN-1004": window } });
      expect(model.rows.map((item) => [item.billed, item.correct, item.dispute]), name).toEqual([row]);
      expect(model.balanceHeader, name).toBe("Billed → remaining");
      const card = model.cards.find((item) => item.invoice === "SYN-1004");
      expect(card?.correctLabel, name).toBe("Remaining after identified overcharges");
      expect(card?.calc[1]?.label, name).toBe("Remaining after identified overcharges · billed rates");
      expect(card?.body, name).toContain(`${row[1]} remains after identified overcharges.`);
      for (const sentence of says) expect(card?.body, name).toContain(sentence);
      if (!says.some((sentence) => sentence.endsWith(later))) expect(card?.body, name).not.toContain("may also be free");
      for (const words of [/\bcorrect\b/i, /chargeable/i]) expect(card?.body, name).not.toMatch(words);
    }
  });

  it("says when days were charged before the printed free time starts, prints no range for them, and calls the balance remaining", async () => {
    const lines = [
      { id: "ln_1", container: "SLLU0000048", chargedFrom: "2026-02-13", chargedTo: "2026-02-16", days: 4, rate: "150.00", amount: "600.00" },
      { id: "ln_2", container: "SLLU0000048", chargedFrom: "2026-02-17", chargedTo: "2026-02-20", days: 4, rate: "250.00", amount: "1000.00" },
    ];
    const copy = cardCopy([{
      rule: "R3",
      citations: [],
      lineIds: ["ln_1", "ln_2"],
      expected: "1450.00 USD remaining after identified overcharges (last free day printed 2026-02-14; the 2026-02-13 charge before the printed start is unresolved)",
      actual: "billed 8 days, 1600.00 USD",
      amount: "150.00",
      // The engine's own explanation (freeTime.test.ts, the charges-before-a-printed-start test).
      explain:
        "Based on the free time printed on the invoice, last free day 2026-02-14. No contract terms are on file. Charged through 2026-02-20, 1450.00 USD remains after the identified overcharges, removing only the days charged inside the printed free time, at the rates billed for them. Billed 1600.00 USD. The invoice charges 2026-02-13 to 2026-02-13, before its printed free time starts on 2026-02-14. That charge is flagged for review: no amount is based on it yet, and it may warrant additional recovery once verified.",
      evidence: [],
      freeTimeBasis: "printed",
    }], lines, [], () => "", "USD");
    expect(copy.body).toContain(
      "Only the days charged inside that free time are removed, at the rates billed for them. $1,450.00 remains after identified overcharges. The invoice charges February 13, 2026, before its printed free time starts on February 14, 2026. That charge is flagged for review: no amount is based on it yet, and it may warrant additional recovery once verified.",
    );
    // The kept days are not one range after printed free time, so the table names no range, and Feb 13 stays in
    // the balance pending review, so it is not called correct.
    expect(copy.calc.map((item) => item.label)).toContain("Remaining after identified overcharges · billed rates");
    for (const words of [/\bcorrect\b/i, /chargeable/i]) {
      expect(copy.body).not.toMatch(words);
      for (const item of copy.calc) expect(item.label).not.toMatch(words);
    }

    // The same case from a real rules run, through the report and the PDF: SYN-1004 printing free time Feb 14
    // only (start Feb 14, 1 day), with Feb 13 charged. Same amounts as the engine test.
    const model = harborReport(["free_time_overbill", "clean"], {}, [], [], { noContract: true, printedStartFeb14: ["SYN-1004"] });
    expect(model.rows.map((row) => [row.invoice, row.billed, row.correct, row.dispute])).toEqual([["SYN-1004", "$1,600.00", "$1,450.00", "$150.00"]]);
    expect(model.balanceHeader).toBe("Billed → remaining");
    expect(model.totals[0]?.label).toBe("Billed $1,600.00 → remaining after identified overcharges $1,450.00");
    expect(model.cards.find((item) => item.invoice === "SYN-1004")?.correctLabel).toBe("Remaining after identified overcharges");
    const text = squash(await pdfText(await renderReport(model)));
    expect(text).toContain("BILLED → REMAINING");
    expect(text).toContain("REMAINING AFTER IDENTIFIED OVERCHARGES $1,450.00");
    expect(text).toContain("may warrant additional recovery once verified");
    expect(text).not.toMatch(/\bcorrect\b/i);
    expect(text).not.toMatch(/chargeable/i);
  }, 60_000);

  it("says when the charged start day may be day 0, and prints no range that would include it", () => {
    const lines = [
      { id: "ln_1", container: "SLLU0000048", chargedFrom: "2026-02-10", chargedTo: "2026-02-13", days: 4, rate: "150.00", amount: "600.00" },
      { id: "ln_2", container: "SLLU0000048", chargedFrom: "2026-02-14", chargedTo: "2026-02-17", days: 4, rate: "250.00", amount: "1000.00" },
    ];
    const copy = cardCopy([{
      rule: "R3",
      citations: [],
      lineIds: ["ln_1", "ln_2"],
      expected: "900.00 USD remaining after identified overcharges (last free day printed 2026-02-14; the 2026-02-10 charge may be day 0)",
      actual: "billed 8 days, 1600.00 USD",
      amount: "700.00",
      // The engine's own explanation (freeTime.test.ts, the day 0 window test).
      explain:
        "Based on the free time printed on the invoice, last free day 2026-02-14. No contract terms are on file. Charged through 2026-02-17, 900.00 USD remains after the identified overcharges, removing only the days charged inside the printed free time, at the rates billed for them. Billed 1600.00 USD. The printed free time starts 2026-02-10, one day more than its 4 free days, so that day may be day 0. The invoice charges it. That charge is flagged for review: no amount is based on it yet, and it may warrant additional recovery once verified.",
      evidence: [],
      freeTimeBasis: "printed",
    }], lines, [], () => "", "USD");
    expect(copy.title).toBe("Charges during free time");
    expect(copy.body).toBe(
      "Based on the free time printed on the invoice, free time ends February 14, 2026, yet charges begin February 10, 2026. No contract terms were on file. Only the days charged inside that free time are removed, at the rates billed for them. $900.00 remains after identified overcharges. The printed free time starts February 10, 2026, one day more than its 4 free days, so that day may be day 0. The invoice charges it. That charge is flagged for review: no amount is based on it yet, and it may warrant additional recovery once verified.",
    );
    // The kept days (Feb 10 and Feb 15 to 17) are not one range, so the table names none, and the balance still
    // holds the possible day 0 charge, so it is not called correct.
    expect(copy.calc.map((item) => item.label)).toContain("Remaining after identified overcharges · billed rates");
  });

  it("says no day is chargeable, and never prints a reversed range, when every charged day is inside free time", () => {
    const lines = [
      { id: "ln_1", container: "SLLU0000048", chargedFrom: "2026-02-13", chargedTo: "2026-02-14", days: 2, rate: "150.00", amount: "300.00" },
    ];
    const reversed = /Feb 15[–-]14|February 15, 2026 to Feb(?:ruary)? 14/;
    const printed = cardCopy([{
      rule: "R3",
      citations: [],
      lineIds: ["ln_1"],
      expected: "0 chargeable days, 0.00 USD (after the last free day printed, 2026-02-14)",
      actual: "billed 2 days, 300.00 USD",
      amount: "300.00",
      explain:
        "Based on the free time printed on the invoice, last free day 2026-02-14. No contract terms are on file. Charged through 2026-02-14 is 0 chargeable days, expected 0.00 USD at the rate tiers printed on the invoice. Billed 300.00 USD.",
      evidence: [],
      freeTimeBasis: "printed",
    }], lines, [], () => "", "USD");
    expect(printed.body).toBe(
      "Based on the free time printed on the invoice, free time ends February 14, 2026, yet charges begin February 13, 2026. No contract terms were on file. None of the charged days is chargeable.",
    );
    expect(printed.calc.map((item) => [item.label, item.value])).toEqual([
      ["Billed Feb 13–14 · 2 days", "$300.00"],
      ["Correct · no chargeable days", "$0.00"],
      ["Overcharge", "$300.00"],
    ]);
    // The contract wording too.
    const contract = cardCopy([{
      rule: "R3",
      citations: [],
      lineIds: ["ln_1"],
      expected: "0 chargeable days, 0.00 USD (counting 2026-02-10 as day 1)",
      actual: "billed 2 days, 300.00 USD",
      amount: "300.00",
      explain: "Availability 2026-02-10, 5 free days, last free day 2026-02-14. Charged through 2026-02-14 is 0 chargeable days, expected 0.00 USD. Billed 300.00 USD.",
      evidence: [],
    }], lines, [{ fromDay: 1, toDay: 4, perDay: "150.00" }, { fromDay: 5, perDay: "250.00" }], () => "", "USD");
    expect(contract.body).toBe("Under the contract terms on file, free time ends February 14, 2026, yet charges begin February 13, 2026. None of the charged days is chargeable.");
    expect(contract.calc.map((item) => item.label)).toContain("Correct · no chargeable days");
    for (const copy of [printed, contract]) {
      expect(`${copy.body} ${copy.calc.map((item) => item.label).join(" ")}`).not.toMatch(reversed);
    }
  });

  it("reads a stored run's outcomes and refuses a run saved before outcomes were stored", () => {
    const invoices = [{ id: "inv-1", number: "SYN-1001" }, { id: "inv-2", number: "SYN-1002" }];
    const base = {
      failed: false,
      invoice_ids: ["inv-1", "inv-2"],
      total_disputable: { day0: [], day1: [] },
      invoices: { day0: [], day1: [] },
      not_evaluable: { day0: [], day1: [] },
      needs_info: {
        day0: [],
        day1: [{ invoice_id: "SYN-1001", invoice_db_id: "inv-1", rule: "R3", missing: "no contract for this biller" }],
      },
    };
    const stored = runOutcomes({
      ...base,
      outcomes: {
        day0: [],
        day1: [
          { invoice_id: "inv-1", rule: "R2", outcome: "not_applicable" },
          { invoice_id: "inv-1", rule: "R3", outcome: "needs_info", missing: "no contract for this biller" },
          { invoice_id: "inv-2", rule: "R3", outcome: "none" },
        ],
      },
    }, "day1", invoices);
    expect(stored).toEqual([
      { invoiceId: "inv-1", rule: "R2", outcome: "not_applicable" },
      { invoiceId: "inv-1", rule: "R3", outcome: "needs_info", missing: "no contract for this biller" },
      { invoiceId: "inv-2", rule: "R3", outcome: "none" },
    ]);
    // R3's basis and printed reason are read when stored, and a malformed one refuses the run.
    const printed = runOutcomes({
      ...base,
      outcomes: {
        day0: [],
        day1: [
          { invoice_id: "inv-1", rule: "R3", outcome: "needs_info", missing: "no contract for this biller", printed: PRINTED_MISSING.none },
          { invoice_id: "inv-2", rule: "R3", outcome: "none", basis: "printed" },
        ],
      },
    }, "day1", invoices);
    expect(printed).toEqual([
      { invoiceId: "inv-1", rule: "R3", outcome: "needs_info", missing: "no contract for this biller", printed: PRINTED_MISSING.none },
      { invoiceId: "inv-2", rule: "R3", outcome: "none", basis: "printed" },
    ]);
    expect(runOutcomes({ ...base, outcomes: { day0: [], day1: [{ invoice_id: "inv-2", rule: "R3", outcome: "none", basis: "tariff" }] } }, "day1", invoices)).toBeNull();
    // An older run has notes but no outcomes. Its notes are not read: nothing is assumed about which checks ran.
    expect(runOutcomes(base, "day1", invoices)).toBeNull();
    expect(runOutcomes({ ...base, outcomes: { day1: [] } }, "day1", invoices)).toBeNull();
    expect(runOutcomes({ ...base, outcomes: { day0: [], day1: [{ invoice_id: "inv-1", rule: "R3", outcome: "skipped" }] } }, "day1", invoices)).toBeNull();
    expect(runOutcomes({ ...base, outcomes: { day0: [], day1: [{ invoice_id: "inv-1", rule: "R3", outcome: "unknown" }] } }, "day1", invoices)).toBeNull();
  });

  for (const [rule, missing] of [
    ["R1", `Confirmed absent: bill of lading number. ${AMOUNT_UNDETERMINED}`],
    ["R5", R5_OVERLAP_UNDETERMINED],
  ] as const) {
    it(`says Finding identified, amount unconfirmed when ${rule} identifies an issue without an amount, and counts nothing for it`, async () => {
      // SYN-1004 has a counted free-time finding; SYN-1001 has none. The run stores needs_info for the rule on
      // SYN-1001 and no amount, as runRules does for an issue whose amount it cannot establish.
      const printedBusinessDays = { printedBusinessDays: ["SYN-1001"] };
      const plain = harborReport(["free_time_overbill", "clean"], {}, [], [], printedBusinessDays);
      const unconfirmed = harborReport(["free_time_overbill", "clean"], {}, [{ invoice: "SYN-1001", rule, outcome: "needs_info", missing }], [], printedBusinessDays);
      const row = unconfirmed.scope.find((item) => item.invoice === "SYN-1001");
      expect(row?.result).toBe(`Finding identified, amount unconfirmed · ${oldInvoiceNotice()} · ${NOT_COVERED}`);
      expect(row?.result).not.toContain("No findings");
      // Nothing is counted for it: totals, findings rows, the CSV and the letter's figures are the same.
      expect(unconfirmed.totals).toEqual(plain.totals);
      expect(unconfirmed.rows).toEqual(plain.rows);
      expect(unconfirmed.stats).toEqual(plain.stats);
      // The CSV names it in a row of its own, with blank amounts.
      const [row1, ...others] = unconfirmed.csv.split("\n").filter((line) => !plain.csv.split("\n").includes(line));
      expect(others).toEqual([]);
      expect(row1).toBe(`SYN-1001,Sample Line Logistics,SLLU0000011,Amount unconfirmed,,USD,450.00,,,2026-01-20,"Finding identified, amount unconfirmed · ${NOT_COVERED}"`);
      // The check ran, so Method still names it.
      expect(unconfirmed.method).toBe(plain.method);

      // Alone, with every other check run: the row is the unconfirmed finding, and no amount appears anywhere.
      const alone = harborReport(["clean"], {}, [
        { invoice: "SYN-1001", rule, outcome: "needs_info", missing },
        { invoice: "SYN-1001", rule: "R3", outcome: "none" },
      ]);
      expect(alone.scope.map((item) => item.result)).toEqual([`Finding identified, amount unconfirmed · ${oldInvoiceNotice()}`]);
      expect(alone.totals).toEqual([]);
      expect(alone.rows).toEqual([]);
      expect(alone.emptyFindings).toBe("No findings with an established amount. Scope lists the rest.");
      const text = squash(await pdfText(await renderReport(alone)));
      expect(text).toContain("Finding identified, amount unconfirmed");
      expect(text).not.toContain("No findings.");
      expect(harborReport(["clean"], {}, [{ invoice: "SYN-1001", rule: "R3", outcome: "none" }]).scope.map((item) => item.result)).toEqual(["No findings"]);
    }, 60_000);
  }

  it("keeps Not checked for a free-time check skipped for date coverage beside an unconfirmed finding, from a real rules run", () => {
    // No outcome staged. SYN-1001 goes to runRules with its printed total confirmed absent, so runRules itself reports R1 as
    // needs_info (an issue with no established amount). Its free time is in January and the contract covers
    // February only, so R3 is still skipped for date coverage.
    const model = harborReport(["clean", "free_time_overbill"], {}, [], ["SYN-1001"], { printedBusinessDays: ["SYN-1001"] });
    const row = model.scope.find((item) => item.invoice === "SYN-1001");
    expect(row?.result).toContain(`Finding identified, amount unconfirmed · ${oldInvoiceNotice()} · Not checked:`);
    expect(row?.result).toContain("free time (the contract terms on file do not cover these dates, and free time is printed in business days)");
    expect(row?.result).not.toContain("No findings");
    // Nothing is counted for SYN-1001: the total is SYN-1004's finding alone.
    expect(model.totals[0]?.dispute).toBe("$500.00");
    expect(model.rows.map((item) => item.invoice)).toEqual(["SYN-1004"]);
    // And the plain real run of the full set still marks both date-coverage skips.
    const full = harborReport(undefined, {}, [], [], { printedBusinessDays: ["SYN-1001", "SYN-1006"] });
    for (const number of ["SYN-1001", "SYN-1006"]) {
      expect(full.scope.find((item) => item.invoice === number)?.result).toBe(NOT_COVERED);
    }
  });

  it("does not tell the customer the invoices are clear, or invite a dispute, when no finding has an amount but something is open", async () => {
    const open = "We identified no confirmed overcharge amount. See the Scope section for findings and checks requiring additional information.";
    const cleared = "None contain charges that can be disputed";
    // A skipped check (real run: SYN-1001's free time is not covered by the contract), an unconfirmed R1
    // finding from a real run (total confirmed absent), and an unconfirmed finding alone (stored outcome).
    const printedBusinessDays = { printedBusinessDays: ["SYN-1001"] };
    const cases = [
      harborReport(["clean"], { sample: true }, [], [], printedBusinessDays),
      harborReport(["clean"], {}, [], [], printedBusinessDays),
      harborReport(["clean"], { sample: true }, [], ["SYN-1001"], printedBusinessDays),
      harborReport(["clean"], {}, [
        { invoice: "SYN-1001", rule: "R5", outcome: "needs_info", missing: R5_OVERLAP_UNDETERMINED },
        { invoice: "SYN-1001", rule: "R3", outcome: "none" },
      ]),
    ];
    for (const model of cases) {
      expect(model.rows).toEqual([]);
      expect(model.letter[0]).toContain(open);
      const written = [...model.letter, ...model.steps].join(" ");
      expect(written).not.toContain(cleared);
      expect(written).not.toContain("None of these invoices contain a charge that can be disputed");
      expect(written).not.toContain("these charges");
      expect(written).not.toContain("these disputes");
      expect(model.steps).toEqual([]);
      const text = squash(await pdfText(await renderFront(model)));
      expect(text).toContain(open);
      expect(text).not.toContain(cleared);
      expect(text).not.toContain("these charges");
      expect(text).not.toContain("Next steps");
    }
    expect(cases[0]?.letter[2]).toBe("We have not contacted Sample Line Logistics, and no amount has been disputed or recovered.");
    expect(cases[1]?.letter[2]).toBe("");

    // Every check ran and none identified an issue: the letter still says so, and still invites no dispute.
    const clear = harborReport(["clean"], { sample: true }, [{ invoice: "SYN-1001", rule: "R3", outcome: "none" }]);
    expect(clear.letter[0]).toContain(cleared);
    expect(clear.letter[0]).not.toContain(open);
    expect(clear.letter[1]).toBe("None of these invoices contain a charge that can be disputed under those rules.");
    expect([...clear.letter, ...clear.steps].join(" ")).not.toContain("these charges");

    // With a quantified finding the letter and the invitation are unchanged.
    const found = harborReport(["clean", "free_time_overbill"], { sample: true });
    expect(found.letter[0]).toContain("One contains charges that can be disputed");
    expect(found.letter[2]).toContain("If you would like us to dispute these charges for you");
    expect(found.steps).toHaveLength(3);
  }, 60_000);

  it("writes one invoice in the singular and a single date as a date, not a range", async () => {
    expect(reviewedParagraph(1, "Sample Line Logistics", "January 20, 2026", ["demurrage"])).toBe(
      "We have reviewed the one demurrage invoice you sent from Sample Line Logistics, dated January 20, 2026.",
    );
    expect(reviewedParagraph(8, "Sample Line Logistics", null, ["demurrage"])).toBe("We have reviewed the eight demurrage invoices you sent from Sample Line Logistics.");
    expect(reviewedParagraph(2, "Sample Line Logistics", null, ["demurrage"])).toContain("the two demurrage invoices");

    expect(dateSpan(["2026-01-20"])).toBe("January 20, 2026");
    expect(dateSpan(["2026-01-20", "2026-01-20", "2026-01-20"])).toBe("January 20, 2026");
    expect(dateSpan(["2026-01-25", "2026-01-20"])).toBe("January 20 to 25, 2026");
    expect(dateSpan(["2026-01-20", "2026-06-20", "2026-03-15"])).toBe("January 20 to June 20, 2026");
    expect(dateSpan(["2025-12-30", "2026-01-20"])).toBe("December 30, 2025 to January 20, 2026");
    expect(dateSpan([])).toBeNull();
    expect(dateSpan(["", "not a date"])).toBeNull();

    // One invoice, from a real run, in the model and in the printed letter.
    const one = harborReport(["free_time_overbill"], { sample: true });
    expect(one.letter[0]).toContain("We have reviewed the one demurrage invoice you sent from Sample Line Logistics, dated February 25, 2026.");
    const text = squash(await pdfText(await renderFront(one)));
    expect(text).toContain("the one demurrage invoice you sent");
    expect(text).not.toContain("one demurrage invoices");
    expect(text).not.toContain("February 25 to February 25");

    // Eight invoices across one year keep the plural and the range.
    expect(harborReport().letter[0]).toContain("We have reviewed the eight demurrage invoices you sent from Sample Line Logistics, dated January 20 to June 20, 2026.");
  }, 60_000);

  it("explains free time and days already billed in one card that adds up to the invoice's amount", async () => {
    const model = harborReport(["clean", "free_time_overbill"], {}, [], [], { billedBefore: { from: "2026-02-19", to: "2026-02-20" } });
    expect(model.rows.map((item) => [item.invoice, item.dispute])).toEqual([["SYN-1004", "$1,000.00"]]);
    expect(model.letter[1]).toContain("The largest item is $1,000.00 on SYN-1004: $300.00 for two free days, $200.00 because the later days move to the lower rate and $500.00 for days already billed on SYN-1001.");
    const card = model.cards.find((item) => item.invoice === "SYN-1004");
    expect(card?.title).toBe("Charges during free time, a higher rate after it and days already billed");
    expect(card?.body).toContain("Two days from February 19, 2026 to February 20, 2026 were also already billed on SYN-1001. The free-time correction still leaves $500.00 charged for those days, so it is added.");
    expect(card?.calc.slice(-3).map((item) => [item.label, item.value])).toEqual([
      ["Still charged on days already billed on SYN-1001", "$500.00"],
      ["Amount for this invoice", "$1,000.00"],
      ["Correct total", "$600.00"],
    ]);
    const text = squash(await pdfText(await renderFront(model)));
    expect(text).toContain("$1,000.00");
    expect(text).not.toContain("NaN");

    // Days billed twice that are free anyway add nothing: the card reads as a free-time card.
    const shared = harborReport(["clean", "free_time_overbill"], {}, [], [], { billedBefore: { from: "2026-02-13", to: "2026-02-14" } });
    expect(shared.rows.map((item) => [item.invoice, item.dispute])).toEqual([["SYN-1004", "$500.00"]]);
    expect(shared.cards[0]?.body).not.toContain("already billed");
  }, 60_000);

  it("lists an invoice whose amount can't be proven with its reason, never as no findings and never with an amount", async () => {
    const unclear = "The days also billed on invoice SYN-1001 can't be priced: a line's amount is not its days at its rate.";
    const short = "The printed total, 1500.00 USD, is below the printed lines, 1600.00 USD. The difference may already cover the charge in question.";
    for (const [reason, model] of [
      [unclear, harborReport(["clean", "free_time_overbill"], {}, [], [], { billedBefore: { from: "2026-02-19", to: "2026-02-20" }, lineOver: true })],
      [short, harborReport(["free_time_overbill"], {}, [], [], { printedTotal: "1500.00" })],
    ] as const) {
      expect(model.rows).toEqual([]);
      expect(model.letter[0]).toContain("We identified no confirmed overcharge amount.");
      expect(model.letter.join(" ")).not.toContain("None of these invoices contain a charge that can be disputed");
      expect(model.steps).toEqual([]);
      const line = model.csv.split("\n").find((item) => item.startsWith("SYN-1004"));
      expect(line).toContain("Amount held");
      expect(line).toContain(reason.slice(0, 20));
      expect(line).not.toContain("0.00,0.00");
      const text = squash(await pdfText(await renderScope(model)));
      expect(text).toContain(`Amount held. ${moneyInText(reason)}`);
    }
  }, 60_000);

  it("lists held amounts and files closed as not audited in one report, each its own way and neither in a total", async () => {
    const short = "The printed total, 1500.00 USD, is below the printed lines, 1600.00 USD. The difference may already cover the charge in question.";
    const only = ["free_time_overbill", "duplicate_a", "duplicate_b"] as const;
    const held = harborReport(only, {}, [], [], { printedTotal: "1500.00" });
    const model = harborReport(
      only,
      { notAudited: [{ invoice: "scan.pdf", reason: "Too faint to read.", file: true }, { invoice: "SYN-9", reason: "Pages are cut off" }] },
      [],
      [],
      { printedTotal: "1500.00" },
    );
    expect(model.rows.map((item) => [item.invoice, item.dispute])).toEqual([["SYN-1007", "$600.00"]]);
    // The files change no amount, and the held invoice is still audited: it stays in the counts.
    expect([model.stats, model.callout, model.rows, model.totals, model.scope]).toEqual([held.stats, held.callout, held.rows, held.totals, held.scope]);
    expect(model.notAuditedSummary).toContain("1 invoice and 1 file were not audited.");
    const [, header, ...rows] = parseCsv(model.csv);
    expect(rows.every((row) => row.length === header?.length)).toBe(true);
    // Findings, then held amounts, then what was not audited. Amounts in dispute are blank on the last three.
    expect(rows.map((row) => [row[0], row[3], row[7], row[8]])).toEqual([
      ["SYN-1007", expect.any(String), "600.00", "600.00"],
      ["SYN-1004", "Amount held", "", ""],
      ["SYN-9", NOT_AUDITED_TITLE, "", ""],
      ["File: scan.pdf", NOT_AUDITED_TITLE, "", ""],
    ]);
    expect(rows.slice(1).map((row) => row.at(-1))).toEqual([short, "Reason recorded: Pages are cut off", "Reason recorded: Too faint to read."]);
    const text = squash(await pdfText(await renderReport(model)));
    expect(text).toContain(`Amount held. ${moneyInText(short)}`);
    expect(text).toContain("File: scan.pdf");
    expect(text).toContain("Reason recorded: Too faint to read.");
  }, 60_000);

  it("names each source once in a footnote", () => {
    const schedule = "Sample Line Logistics demurrage schedule SL-1";
    expect(citationFootnote([schedule, schedule])).toBe(`${schedule}, as cited on the invoice`);
    expect(citationFootnote(["46 CFR 541.5", "46 CFR 541.5"])).toBe("46 CFR 541.5");
    expect(citationFootnote(["46 CFR 541.6(b)(4)", "46 CFR 541.6(b)(4)", "46 CFR 541.6(e)(1)"])).toBe("46 CFR 541.6(b)(4), (e)(1)");
    const model = harborReport();
    for (const note of model.footnotes) {
      const parts = note.text.split(", as cited on the invoice").filter((part) => part.trim() !== "");
      expect(new Set(parts).size, note.text).toBe(parts.length);
    }
    expect(model.footnotes.map((note) => note.text)).not.toContain(`${schedule}, as cited on the invoice, ${schedule}, as cited on the invoice`);
  });

  it("names the invoice that carries the largest item first", () => {
    const duplicate = harborReport(["duplicate_a", "duplicate_b"]);
    expect(duplicate.letter[1]).toContain("The largest item is $600.00 on SYN-1007 for days already billed on SYN-1006.");
    const late = harborReport();
    expect(late.letter[1]).toContain("The largest item is SYN-1003, issued 37 days after the charges ended, beyond the 30 days the rules allow.");
    const free = harborReport(["free_time_overbill"]);
    expect(free.letter[1]).toContain("The largest item is $500.00 on SYN-1004: $300.00 for two free days and $200.00 because the later days move to the lower rate.");
  });
});

// 18:35 UTC on November 18, 2026 is 1:35 PM Eastern (EST).
const COVERAGE = "Covers invoices approved as of November 18, 2026, 1:35 PM ET. Invoices received after that will be in a later report.";

describe("plain words before real prospects", () => {
  const FEE = (rate: string) => `Our fee is ${rate} of what we recover or stop. You pay only for a refund, a final and unconditional credit you can use, or a reduction or waiver of an unpaid charge.`;

  it("names a refund, a credit, and a reduction or waiver in the fee, at the customer's own percentage, in both reports", async () => {
    for (const sample of [true, false]) {
      for (const rate of ["25%", "17.5%"]) {
        const model = harborReport(["arithmetic"], { sample, feeLabel: rate });
        expect(model.steps[2]).toBe(`We report each outcome. ${FEE(rate)}`);
        expect(model.callout.find((tile) => tile.label === "Our fee")).toMatchObject({ value: rate, unit: "of what we recover or stop" });
        const text = squash(await pdfText(await renderReport(model)));
        expect(text).toContain(FEE(rate));
        expect(text).toContain("If we recover or stop nothing, there is no fee.");
        expect(text).toContain("We follow up until the carrier answers.");
        for (const gone of ["refunded or credited", "If nothing is recovered", "days to respond", "You confirm by email", "rithmetic", "do not support"]) {
          expect(text, gone).not.toContain(gone);
        }
      }
    }
  }, 60_000);

  it("tells a customer each dispute is emailed when ready and approved in the portal, and a prospect to reply", () => {
    const letter = harborReport(["arithmetic"]).letter.join(" ");
    expect(letter).toContain("We'll email you when each dispute is ready. You review and approve it in the customer portal before we send anything.");
    expect(letter).not.toContain("reply to this letter");
    expect(harborReport(["arithmetic"], { sample: true }).letter.join(" ")).toContain("reply to this letter and we will send our service agreement");
  });

  it("says an invoice is more than 30 days old from day 31, counted to the Eastern day the report was requested", () => {
    const notice = "This invoice is more than 30 days old. The carrier's dispute window may have passed, and the carrier may refuse to review it.";
    // SYN-1005 is dated April 25, 2026. May 25 is day 30. 03:59Z on May 26 is still May 25 in New York.
    const at = (coveredAt: string) => harborReport(["arithmetic"], { coveredAt, finishedAt: coveredAt }).cards[0]?.oldNotice;
    expect(at("2026-05-25T16:00:00.000Z")).toBeNull();
    expect(at("2026-05-26T03:59:00.000Z")).toBeNull();
    expect(at("2026-05-26T04:01:00.000Z")).toBe(notice);
    // An invoice with no readable date is never called old.
    const undated = { ...sourceInvoice(load("arithmetic").invoice, "Sample Line Logistics"), invoiceDate: null };
    expect(harborReport(["arithmetic"], { invoices: [undated] }).cards[0]?.oldNotice).toBeNull();
  });

  it("shows every charge line and the total when the total is wrong on two lines, as on SYN-1005", async () => {
    const clip = harborReport(["arithmetic"]).exhibits[0]?.clips[0];
    expect(clip?.required).toEqual(["1750.00", "1450.00", "3450.00"]);
    const shown = clip === undefined ? null : await clipInvoicePage(clip.pdf, clip.page, clip.needles, clip.required);
    expect(shown?.whole).toBe(false);
    const words = await pdfText((await renderClip(clip?.pdf ?? new Uint8Array(), 1, clip?.needles ?? [])) ?? new Uint8Array());
    for (const value of ["1750.00", "1450.00", "3450.00"]) expect(words).toContain(value);
    // The picture reaches below the last line of the table and above the printed total.
    const ys = shown?.boxes.map((box) => box.y) ?? [];
    expect(shown?.bottom).toBeLessThan(Math.min(...ys));
    expect(shown?.top).toBeGreaterThan(Math.max(...ys) + 8);
  });

  it("shows every one of 70 charge lines across two pages and the total, each number whole, from a real rules run", async () => {
    const amounts = Array.from({ length: 70 }, (_, at) => ({ amount: `${100 + at}.00`, page: at < 35 ? 1 : 2 }));
    const sum = amounts.reduce((total, line) => total + Number(line.amount), 0);
    const rows = (page: number) => amounts.filter((line) => line.page === page).flatMap((line, at) => [
      { text: `Line for WWW Mill ${line.amount.slice(0, 3)}`, x: 50, y: 720 - at * 20 },
      { text: `$${line.amount}`, x: 480, y: 720 - at * 20 },
    ]);
    const total = `${sum + 500}.00`;
    const shownTotal = `$${total.replace(/^(\d)(\d{3})/, "$1,$2")}`;
    const { pdf, drawn } = await drawInvoice([rows(1), [...rows(2), { text: shownTotal, x: 470, y: 20 }]]);
    const model = harborReport(["arithmetic"], {}, [], [], { charges: { amounts, total, totalPage: 2, pdf } });
    expect(model.rows.map((row) => [row.invoice, row.dispute])).toEqual([["SYN-1005", "$500.00"]]);
    const clips = model.exhibits[0]?.clips ?? [];
    expect(clips.map((clip) => [clip.page, clip.required?.length])).toEqual([[1, 35], [2, 36]]);
    expect(model.exhibits[0]?.who).toBe("SYN-1005 · p.1, 2");
    for (const clip of clips) {
      const shown = await clipInvoicePage(clip.pdf, clip.page, clip.needles, clip.required);
      const numbers = drawn.filter((item) => item.page === clip.page && item.text.startsWith("$"));
      expect(shown?.boxes).toHaveLength(numbers.length);
      for (const number of numbers) {
        const box = shown?.boxes.find((item) => item.y < number.y && item.y + item.h > number.y);
        expect(box?.x, number.text).toBeLessThanOrEqual(number.x0);
        expect((box?.x ?? 0) + (box?.w ?? 0), number.text).toBeGreaterThanOrEqual(number.x1);
        expect(number.y).toBeGreaterThan(shown?.bottom ?? Infinity);
      }
    }
    // Every line is in the finished report too, and its card's many rows lose none of them.
    const text = await pdfText(await renderReport(model));
    for (const line of amounts) expect(text.split(`$${line.amount}`).length, line.amount).toBeGreaterThan(2);
  }, 60_000);

  it("keeps two currencies apart everywhere: totals, tiles, letter and the sample page's result", async () => {
    const model = harborReport(["late_37", "arithmetic", "clean"], { sample: true }, [], [], { currency: { "SYN-1003": "EUR" } });
    expect(model.headline).toEqual(expect.arrayContaining([{ currency: "EUR", amount: "1100.00" }, { currency: "USD", amount: "500.00" }]));
    // US dollars first, whatever the size.
    expect(model.rows.map((row) => [row.invoice, row.dispute])).toEqual([["SYN-1005", "$500.00"], ["SYN-1003", "EUR 1,100.00"]]);
    expect(model.totals.map((total) => [total.label, total.dispute])).toEqual([
      ["Billed $3,450.00 → correct $2,950.00", "$500.00"],
      ["Billed EUR 1,100.00 → correct EUR 0.00", "EUR 1,100.00"],
    ]);
    expect(model.callout[0]?.value).toBe("$500.00\nEUR 1,100.00");
    expect(model.letter.join(" ")).not.toContain("largest item");
    expect(model.summary?.money).toEqual([
      { currency: "USD", over: "$500.00", billed: "$3,900.00", problem: false },
      { currency: "EUR", over: "EUR 1,100.00", billed: "EUR 1,100.00", problem: false },
    ]);
    const text = squash(await pdfText(await renderReport(model)));
    // Never one sum of both.
    for (const wrong of ["1,600.00", "4,550.00", "5,000.00"]) expect(text).not.toContain(wrong);
  }, 60_000);

  it("carries a sample report's result in its PDF, only text printed in that report, and none in a customer's", async () => {
    const model = harborReport(["clean", "arithmetic", "free_time_overbill"], { sample: true });
    const pdf = await renderReport(model);
    const summary = readSampleSummary(pdf, "TMR-2026-001");
    expect(summary).toEqual(model.summary);
    expect(summary).toMatchObject({ invoices: 3, withFindings: 2, money: [{ over: "$1,000.00", billed: "$5,500.00" }] });
    const text = squash(await pdfText(pdf));
    for (const money of summary?.money ?? []) {
      expect(text).toContain(money.over);
      expect(text).toContain(`${money.billed} billed`);
    }
    for (const finding of summary?.findings ?? []) {
      for (const value of [finding.invoice, finding.title, finding.amount, finding.notice]) expect(text).toContain(value);
    }
    // Another report's number, or a customer's report, gives none.
    expect(readSampleSummary(pdf, "TMR-2026-002")).toBeNull();
    const customer = harborReport(["clean", "arithmetic"]);
    expect(customer.summary).toBeNull();
    expect(Buffer.from(await renderReport(customer)).toString("latin1")).not.toContain("TidemarkSummary");
  }, 60_000);

  it("carries no finding, and a finding with no amount, as they are printed", async () => {
    const none = harborReport(["clean"], { sample: true }, [{ invoice: "SYN-1001", rule: "R3", outcome: "none" }]);
    expect(readSampleSummary(await renderReport(none), "TMR-2026-001")).toMatchObject({
      invoices: 1, withFindings: 0, money: [{ over: null, billed: "$450.00" }], findings: [], skipped: false,
    });
    const open = harborReport(["clean"], { sample: true }, [], ["SYN-1001"], { printedBusinessDays: ["SYN-1001"] });
    expect(open.summary?.findings).toEqual([{ invoice: "SYN-1001", title: "Finding identified, amount unconfirmed", detail: null, amount: null, why: "amount", notice: oldInvoiceNotice() }]);
    const held = harborReport(["free_time_overbill"], { sample: true }, [], [], { printedTotal: "1500.00" });
    const heldPdf = await renderReport(held);
    const read = readSampleSummary(heldPdf, "TMR-2026-001");
    expect(read?.findings[0]?.title).toBe("Amount held");
    // Every title is printed in its own report.
    expect(squash(await pdfText(heldPdf))).toContain("Amount held");
    expect(squash(await pdfText(await renderReport(open)))).toContain("Finding identified, amount unconfirmed");
    expect(read).toMatchObject({ withFindings: 0, money: [{ over: null, billed: "$1,500.00" }], findings: [{ invoice: "SYN-1004", amount: null }] });
    expect(encodeSampleSummary(read ?? never())).not.toBeNull();
    expect(decodeSampleSummary(encodeSampleSummary(read ?? never()) ?? "")).toEqual(read);
  }, 60_000);
});

function never(): never {
  throw new Error("no summary");
}

describe("not audited", () => {
  const base = {
    firmName: "Tidemark",
    cityState: "New Haven, CT",
    replyTo: "audits@tidemarkaudit.com",
    signerName: "Signer",
    signerTitle: "Founder",
    customerName: "Harbor Home Goods",
    reportNumber: "TMR-2026-001",
    runId: "8f3c1a20-6b14-4d55-9c0e-1a2b3c4d5e6f",
    finishedAt: "2026-11-18T16:00:00.000Z",
    coveredAt: "2026-11-18T18:35:00.000Z",
    feeLabel: "25%",
    rates: [],
    day0: storedConvention(),
    day1: storedConvention(),
    invoices: [{
      id: "SYN-1",
      number: "SYN-1",
      carrier: "Sample",
      container: "SLLU0000048",
      billed: "$100.00",
      currency: "USD",
      invoiceDate: "2026-02-25",
      partyId: "sample_line",
      lines: [],
      pdf: null,
    }],
  };

  it("lists set-aside invoices apart and keeps them out of every count, billed total and amount", () => {
    const without = buildReport(base);
    const withAside = buildReport({ ...base, notAudited: [{ invoice: "SYN-9", reason: "Pages are cut off" }] });
    expect(withAside.notAudited).toEqual([{ invoice: "SYN-9", reason: "Pages are cut off" }]);
    expect(withAside.notAuditedTitle).toBe(NOT_AUDITED_TITLE);
    expect(withAside.notAuditedNote).not.toMatch(/no issues|\$0|0\.00|checked|approved/i);
    expect(withAside.stats).toEqual(without.stats);
    expect(withAside.callout).toEqual(without.callout);
    expect(withAside.headline).toEqual(without.headline);
    expect(withAside.rows).toEqual(without.rows);
    expect(withAside.scope).toEqual(without.scope);
    expect(withAside.letter).toEqual(without.letter);
    expect(JSON.stringify([withAside.cards, withAside.scope, withAside.rows])).not.toContain("SYN-9");
    const [coverage, header, ...rows] = parseCsv(withAside.csv);
    expect(coverage).toEqual([COVERAGE]);
    expect(rows.every((row) => row.length === header?.length)).toBe(true);
    expect(withAside.csv.trim().split("\n").at(-1)).toBe("SYN-9,,,Not audited,,,,,,,Reason recorded: Pages are cut off");
    expect(csvInvoiceTotals(withAside.csv, "potential overcharge (day 1)").get("SYN-9")).toBe("");
  });

  it("escapes staff text a spreadsheet would run as a formula, and leaves plain numbers alone", () => {
    for (const value of ["=1+1", "+cmd", "-2+3", "@SUM(A1)", "\tx", "\rx"]) expect(csvCell(value).replace(/^"/, "").startsWith("'")).toBe(true);
    expect(csvCell("-12.50")).toBe("-12.50");
    expect(csvCell("10.00")).toBe("10.00");
    expect(csvCell("a,b")).toBe("\"a,b\"");
    expect(csvCell("=HYPERLINK(\"x\")")).toBe("\"'=HYPERLINK(\"\"x\"\")\"");
    // The reason cell starts with fixed text, so a formula in it is never at the start of a cell.
    // An invoice number that looks like a formula is escaped.
    const report = buildReport({ ...base, notAudited: [{ invoice: "=SYN-9", reason: "=cmd|' /C calc'!A0" }] });
    expect(report.csv.trim().split("\n").at(-1)).toBe("'=SYN-9,,,Not audited,,,,,,,Reason recorded: =cmd|' /C calc'!A0");
  });

  it("keeps reasons with commas, quotes and line breaks in one cell of a consistent row", () => {
    const reasons = ["Cut off, pages 2 and 3", "Carrier wrote \"see attached\"", "Line one\nLine two\r\nLine three", "A, \"B\",\nC"];
    const report = buildReport({ ...base, notAudited: reasons.map((reason, index) => ({ invoice: `SYN-9${index}`, reason })) });
    const [coverage, header, ...rows] = parseCsv(report.csv);
    expect(coverage).toEqual([COVERAGE]);
    const width = header?.length;
    expect(rows.every((row) => row.length === width)).toBe(true);
    const notAudited = rows.filter((row) => row[3] === NOT_AUDITED_TITLE);
    expect(notAudited.map((row) => row.at(-1))).toEqual(reasons.map((reason) => `Reason recorded: ${reason}`));
    expect(notAudited.map((row) => row.slice(4, 10))).toEqual(reasons.map(() => ["", "", "", "", "", ""]));
  });

  it("a sample audit report says potential overcharge and never in dispute; a customer's report has the same amounts and its own words", async () => {
    const regular = buildReport(base);
    const sample = buildReport({ ...base, sample: true });
    expect(regular).toMatchObject({ sample: false, amountLabel: "Potential overcharge", notice: null, kicker: "Demurrage and detention audit" });
    expect(sample).toMatchObject({ sample: true, amountLabel: "Potential overcharge", kicker: "Sample demurrage and detention audit" });
    expect(sample.notice).toContain("Nothing has been disputed with the carrier and nothing has been recovered.");
    // The same findings and amounts; only the words around them change.
    expect(sample.cards.map((card) => [card.invoice, card.dispute])).toEqual(regular.cards.map((card) => [card.invoice, card.dispute]));
    expect(sample.headline).toEqual(regular.headline);
    expect(sample.callout[0]).toEqual(regular.callout[0]);
    expect(sample.letter[2]).not.toContain("With your approval");
    expect(sample.letter[2]).toContain("no amount has been disputed or recovered");
    expect(sample.steps[0]).toContain("You sign our service agreement");
    expect(sample.limits).toContain("No dispute has been filed.");
    expect(sample.csv).toBe(regular.csv);
    const text = (await pdfText(await renderReport(sample))).replace(/\s+/g, " ");
    expect(text.toUpperCase()).not.toContain("IN DISPUTE");
    expect(text).toContain("POTENTIAL OVERCHARGE");
    const plain = (await pdfText(await renderReport(regular))).replace(/\s+/g, " ");
    // Nothing has been sent for a customer either, so nothing is called in dispute there.
    expect(plain).toContain("POTENTIAL OVERCHARGE");
    expect(plain.toUpperCase()).not.toContain("IN DISPUTE");
    expect(regular.csv).not.toMatch(/in dispute/i);
    expect(plain).not.toContain("Free sample audit");
  });

  it("states the queue time on the cover and atop the CSV", async () => {
    const report = buildReport(base);
    expect(report.coverage).toBe(COVERAGE);
    expect(report.csv.split("\n")[0]).toBe(`"${COVERAGE}"`);
    // Summer time: 17:35 UTC on July 1 is 1:35 PM EDT.
    expect(buildReport({ ...base, coveredAt: "2026-07-01T17:35:00.000Z" }).coverage).toContain("July 1, 2026, 1:35 PM ET.");
    const text = await pdfText(await renderReport(report));
    expect(text.replace(/\s+/g, " ")).toContain(COVERAGE);
  });


  it("lists files closed as not audited after the invoices, names them as files, counts them near the top, and keeps their amounts out", () => {
    const without = buildReport(base);
    const report = buildReport({
      ...base,
      notAudited: [
        { invoice: "scan.pdf", reason: "Too faint to read.", file: true },
        { invoice: "SYN-9", reason: "Pages are cut off" },
        { invoice: "SL-100 part 2.pdf", reason: "Page 2 is blank.", file: true },
      ],
    });
    // Invoices first, then files, each by name.
    expect(report.notAudited.map((item) => item.invoice)).toEqual(["SYN-9", "scan.pdf", "SL-100 part 2.pdf"]);
    expect(report.notAuditedSummary).toBe("1 invoice and 2 files were not audited. See Not audited at the end for the list and the reasons recorded. The amounts are unknown and are not counted in this report.");
    expect(report.notAuditedSummary).not.toMatch(/\$|0\.00/);
    expect(report.notAuditedNote).toMatch(/files/);
    expect(report.notAuditedNote).toMatch(/unknown, not zero/);
    // Nothing a file would add: the counts, totals, cards, rows and letter are the report without them.
    expect(report.stats).toEqual(without.stats);
    expect(report.callout).toEqual(without.callout);
    expect(report.headline).toEqual(without.headline);
    expect(report.rows).toEqual(without.rows);
    expect(report.scope).toEqual(without.scope);
    expect(report.letter).toEqual(without.letter);
    expect(JSON.stringify([report.cards, report.scope, report.rows])).not.toMatch(/scan\.pdf|SL-100/);
    // The CSV names each file in the invoice column, with blank amounts.
    const [coverage, header, ...rows] = parseCsv(report.csv);
    expect(coverage).toEqual([COVERAGE]);
    expect(rows.every((row) => row.length === header?.length)).toBe(true);
    const listed = rows.filter((row) => row[3] === NOT_AUDITED_TITLE);
    expect(listed.map((row) => [row[0], row.at(-1)])).toEqual([
      ["SYN-9", "Reason recorded: Pages are cut off"],
      ["File: scan.pdf", "Reason recorded: Too faint to read."],
      ["File: SL-100 part 2.pdf", "Reason recorded: Page 2 is blank."],
    ]);
    expect(listed.every((row) => row.slice(1, 3).concat(row.slice(4, 10)).every((cell) => cell === ""))).toBe(true);
    expect(csvInvoiceTotals(report.csv, "potential overcharge (day 1)").get("File: scan.pdf")).toBe("");
    // The summary wording for each shape, and none when nothing was closed or set aside.
    expect(without.notAuditedSummary).toBeNull();
    expect(notAuditedSummary(0, 1)).toMatch(/^1 file was not audited\./);
    expect(notAuditedSummary(2, 0)).toMatch(/^2 invoices were not audited\./);
    expect(notAuditedSummary(1, 1)).toMatch(/^1 invoice and 1 file were not audited\./);
  });

  it("prints the not-audited count on the cover and the file names in the list", async () => {
    const report = buildReport({ ...base, notAudited: [{ invoice: "scan.pdf", reason: "Too faint to read.", file: true }] });
    const text = (await pdfText(await renderReport(report))).replace(/\s+/g, " ");
    expect(text).toContain("1 file was not audited.");
    expect(text).toContain("File: scan.pdf");
    expect(text).toContain("Too faint to read.");
  });

  it("renders every Not audited row across pages when there are many with long reasons", async () => {
    const long = "The carrier sent a scan with the charge table cut off at the right margin, the totals missing, and two pages out of order, so the amounts could not be read reliably.";
    const notAudited = Array.from({ length: 60 }, (_, index) => ({ invoice: `NA-${String(index + 1).padStart(3, "0")}`, reason: `${long} (${index + 1})` }));
    const few = await renderReport(buildReport(base));
    const many = await renderReport(buildReport({ ...base, notAudited }));
    expect(await pdfPages(many)).toBeGreaterThan((await pdfPages(few)) + 1);
    const text = (await pdfText(many)).replace(/\s+/g, " ");
    for (const item of notAudited) {
      expect(text).toContain(item.invoice);
      expect(text).toContain(`(${item.invoice.slice(3).replace(/^0+/, "")})`);
    }
  });
});

/** The report's words for one invoice everywhere it has them, as printed text and not as its parts. */
async function wordsOf(model: ReturnType<typeof harborReport>): Promise<string> {
  return squash(await pdfText(await renderReport(model)));
}

describe("two invoices with the same number", () => {
  const COBALT = { id: "cobalt_line", name: "Cobalt Line" };
  const file = (name: string) => fs.readFileSync(path.join(fixtureDir, name));

  it("keeps a finding on its own invoice, currency and PDF when another company used the same number", async () => {
    // SYN-1004 (Sample Line, USD) has the finding. SYN-1001 (Cobalt Line, EUR) has none. Both print INV-7.
    const model = harborReport(["clean", "free_time_overbill"], { sample: true }, [], [], {
      numbers: { "SYN-1001": "INV-7", "SYN-1004": "INV-7" },
      parties: { "SYN-1001": COBALT },
      currency: { "SYN-1001": "EUR" },
    });
    expect(model.rows.map((row) => [row.invoice, row.billed, row.correct, row.dispute])).toEqual([["INV-7 (Sample Line Logistics)", "$1,600.00", "$1,100.00", "$500.00"]]);
    expect(model.cards.map((card) => [card.invoice, card.title, card.billed])).toEqual([["INV-7 (Sample Line Logistics)", "Charges during free time and a higher rate after it", "$1,600.00"]]);
    expect(model.scope.map((row) => [row.invoice, row.date, row.billed])).toEqual([
      ["INV-7 (Cobalt Line)", "2026-01-20", "EUR 450.00"],
      ["INV-7 (Sample Line Logistics)", "2026-02-25", "$1,600.00"],
    ]);
    expect(model.scope[0]?.result).toContain("Not checked: free time");
    expect(model.scope[0]?.result).not.toContain("Finding");
    expect(model.scope[1]?.result).toBe("Finding 01");
    expect(model.exhibits.map((item) => [item.letter, item.who, item.clips.length])).toEqual([["A", "INV-7 (Sample Line Logistics) · p.1", 1]]);
    expect(Buffer.from(model.exhibits[0]?.clips[0]?.pdf ?? []).equals(file("free_time_overbill.pdf"))).toBe(true);
    expect(model.letter[1]).toContain("$500.00 on INV-7 (Sample Line Logistics)");
    const rows = parseCsv(model.csv).slice(2);
    expect(rows.map((row) => [row[0], row[1], row[2], row[5], row[6], row[7], row[9]])).toEqual([["INV-7", "Sample Line Logistics", "SLLU0000048", "USD", "1600.00", "500.00", "2026-02-25"]]);
    expect(model.summary).toMatchObject({
      invoices: 2,
      withFindings: 1,
      money: [{ currency: "USD", over: "$500.00", billed: "$1,600.00" }, { currency: "EUR", over: null, billed: "EUR 450.00" }],
      findings: [{ invoice: "INV-7 (Sample Line Logistics)", amount: "$500.00" }],
    });
    const text = await wordsOf(model);
    expect(text).toContain("INV-7 (Cobalt Line)");
    expect(text).toContain("SLLU0000048");
    expect(text).not.toContain("SLLU0000011");
  }, 60_000);

  it("keeps both findings apart when both companies' invoices have one", async () => {
    const model = harborReport(["late_37", "arithmetic"], { sample: true }, [], [], {
      numbers: { "SYN-1003": "INV-7", "SYN-1005": "INV-7" },
      parties: { "SYN-1005": COBALT },
      currency: { "SYN-1003": "EUR" },
    });
    expect(model.rows.map((row) => [row.invoice, row.title, row.billed, row.dispute])).toEqual([
      ["INV-7 (Cobalt Line)", "Math errors · 2", "$3,450.00", "$500.00"],
      ["INV-7 (Sample Line Logistics)", "Invoice issued after the 30-day limit", "EUR 1,100.00", "EUR 1,100.00"],
    ]);
    expect(model.exhibits.map((item) => [item.letter, item.who])).toEqual([["A", "INV-7 (Cobalt Line) · p.1"], ["B", "INV-7 (Sample Line Logistics) · p.1"]]);
    expect(Buffer.from(model.exhibits[0]?.clips[0]?.pdf ?? []).equals(file("arithmetic.pdf"))).toBe(true);
    expect(Buffer.from(model.exhibits[1]?.clips[0]?.pdf ?? []).equals(file("late_37.pdf"))).toBe(true);
    expect(model.scope.map((row) => [row.invoice, row.result.split(" · ")[0]])).toEqual([["INV-7 (Cobalt Line)", "Finding 01"], ["INV-7 (Sample Line Logistics)", "Finding 02"]]);
    // One row for each invoice, each in its own currency.
    expect(parseCsv(model.csv).slice(2).map((row) => [row[1], row[3], row[5], row[6], row[7]])).toEqual([
      ["Cobalt Line", "Math errors", "USD", "3450.00", "500.00"],
      ["Sample Line Logistics", "Late invoice", "EUR", "1100.00", "1100.00"],
    ]);
    expect(model.summary?.findings.map((finding) => [finding.invoice, finding.amount])).toEqual([["INV-7 (Cobalt Line)", "$500.00"], ["INV-7 (Sample Line Logistics)", "EUR 1,100.00"]]);
    // Each picture comes from its own file: the finished report shows both containers.
    const text = await wordsOf(model);
    expect(text).toContain("SLLU0000053");
    expect(text).toContain("SLLU0000032");
  }, 60_000);

  it("shows the same company's earlier invoice for days billed twice, and tells two invoices of one company apart by date", () => {
    const other = harborReport(["clean", "duplicate_a", "duplicate_b"], {}, [], [], { numbers: { "SYN-1001": "SYN-1006" }, parties: { "SYN-1001": COBALT } });
    expect(other.rows.map((row) => [row.invoice, row.title])).toEqual([["SYN-1007", "Days already billed on SYN-1006 (Sample Line Logistics)"]]);
    expect(other.exhibits[0]?.clips.map((clip) => Buffer.from(clip.pdf).equals(file("duplicate_a.pdf")))).toEqual([true, false]);
    const same = harborReport(["duplicate_a", "duplicate_b"], {}, [], [], { numbers: { "SYN-1006": "INV-7", "SYN-1007": "INV-7" } });
    expect(same.scope.map((row) => row.invoice)).toEqual(["INV-7 (Sample Line Logistics, 2026-03-15)", "INV-7 (Sample Line Logistics, 2026-03-20)"]);
    expect(same.rows.map((row) => [row.invoice, row.title, row.dispute])).toEqual([
      ["INV-7 (Sample Line Logistics, 2026-03-20)", "Days already billed on INV-7 (Sample Line Logistics, 2026-03-15)", "$600.00"],
    ]);
  });

  it("names the company on a set-aside invoice that shares its number, and only then", () => {
    const model = harborReport(["clean"], { notAudited: [{ invoice: "SYN-1001", reason: "Cut off", carrier: "Cobalt Line", invoiceDate: null }, { invoice: "SYN-9", reason: "Faint", carrier: "Cobalt Line", invoiceDate: null }] });
    expect(model.notAudited.map((item) => item.invoice)).toEqual(["SYN-1001 (Cobalt Line)", "SYN-9"]);
    expect(model.scope.map((row) => row.invoice)).toEqual(["SYN-1001 (Sample Line Logistics)"]);
    expect(parseCsv(model.csv).slice(-2).map((row) => row.slice(0, 2))).toEqual([["SYN-1001", "Cobalt Line"], ["SYN-9", ""]]);
  });
});

describe("an explanation that adds up to its amount", () => {
  /** Every part is named wherever the amount is explained, and the parts come to the amount. */
  async function explains(model: ReturnType<typeof harborReport>, amount: string, parts: readonly string[], words: readonly string[]): Promise<void> {
    const [card] = model.cards;
    const [row] = model.rows;
    expect([card?.amount, row?.dispute]).toEqual([amount, amount]);
    const cents = (value: string) => Math.round(Number(value.replace(/[$,]/g, "")) * 100);
    expect(parts.reduce((sum, part) => sum + cents(part), 0)).toBe(cents(amount));
    const calc = card?.calc.map((item) => item.value) ?? [];
    for (const part of parts) {
      expect(row?.detail, part).toContain(part);
      expect(model.letter[1], part).toContain(part);
      expect(calc, part).toContain(part);
      expect(model.summary?.findings[0]?.detail, part).toContain(part);
    }
    // The amount closes the steps. Where days billed twice are added, one more row gives what is left of the invoice.
    expect(card?.calc.filter((item) => !["Correct total", "Remaining after identified overcharges"].includes(item.label)).at(-1)).toMatchObject({ label: "Amount for this invoice", value: amount });
    const text = await wordsOf(model);
    for (const word of words) expect(text, word).toContain(word);
  }
  const TOTAL = "The total is more than the lines add up to.";

  it("explains $500.00 of free time and a $100.00 total error on SYN-1004 billed at $1,700.00, and the reverse", async () => {
    for (const [total, error, amount] of [["1700.00", "$100.00", "$600.00"], ["2300.00", "$700.00", "$1,200.00"]] as const) {
      const model = harborReport(["free_time_overbill"], { sample: true }, [], [], { printedTotal: total });
      expect(model.cards[0]?.title).toBe("Charges during free time, a higher rate after it and a math error on the total");
      await explains(model, amount, ["$300.00", "$200.00", error], [TOTAL, "but the charges listed add up to $1,600.00."]);
      expect(model.exhibits[0]?.caption).toBe(`Free time ends February 14; charges begin February 13. ${TOTAL}`);
      // The picture must show every line and the total.
      expect(model.exhibits[0]?.clips[0]?.required).toEqual(["600.00", "1000.00", total]);
      expect(model.stats[3]?.note).toBe(`Free time, rate and math errors · ${amount}`);
    }
  }, 60_000);

  it("explains free time, days billed twice and a total error together", async () => {
    const model = harborReport(["clean", "free_time_overbill"], { sample: true }, [], [], { printedTotal: "1700.00", billedBefore: { from: "2026-02-19", to: "2026-02-20" } });
    expect(model.cards[0]?.title).toBe("Charges during free time, a higher rate after it, days already billed and a math error on the total");
    await explains(model, "$1,100.00", ["$300.00", "$200.00", "$500.00", "$100.00"], [TOTAL, "were also already billed on SYN-1001"]);
  }, 60_000);

  it("explains a line error beside days billed twice, and days billed twice beside a total error", async () => {
    const line = harborReport(["clean", "free_time_overbill"], { sample: true }, [], [], {
      lineOver: true, noContract: true, printedBusinessDays: ["SYN-1004"], billedBefore: { from: "2026-02-13", to: "2026-02-14" },
    });
    await explains(line, "$400.00", ["$100.00", "$300.00"], ["four days at that rate is $1,000.00", "are billed twice"]);
    const total = harborReport(["duplicate_a", "duplicate_b"], { sample: true }, [], [], { totals: { "SYN-1007": "1100.00" } });
    await explains(total, "$700.00", ["$600.00", "$100.00"], [TOTAL, "are billed twice"]);
    expect(total.letter[1]).toContain("$600.00 for days already billed on SYN-1006");
  }, 60_000);

  it("says a line error is already inside the free-time correction, and counts it once beside a total error", async () => {
    const model = harborReport(["free_time_overbill"], { sample: true }, [], [], { lineOver: true, totals: { "SYN-1004": "1800.00" } });
    await explains(model, "$700.00", ["$300.00", "$200.00", "$100.00", "$100.00"], ["A line also has a math error. The free-time correction already covers it, so it is not added again."]);
  }, 60_000);

  it("explains line and total errors together, and a smaller free-time finding beside larger line findings", () => {
    const math = harborReport(["arithmetic"]).cards[0];
    expect(math?.body).toContain("six days at that rate is $1,500.00. Separately, the total is $3,450.00, but the charges listed add up to $3,200.00.");
    const line = (id: string, explain: string, amount: string, rule = "R4") => ({ rule, citations: [], lineIds: [id], expected: "", actual: "", amount, explain, evidence: [], dayAmounts: null });
    const lines = [{ id: "ln_1", container: "SLLU0000048", chargedFrom: "2026-02-13", chargedTo: "2026-02-16", days: 4, rate: "150.00", amount: "900.00" }];
    const copy = cardCopy([
      line("ln_1", "2026-02-13 through 2026-02-16 is 4 days. 4 × 150.00 USD is 600.00 USD. The line amount is 900.00 USD.", "300.00"),
      line("ln_1", "Free time.", "200.00", "R3"),
    ], lines, [], () => "", "USD", false, "300.00");
    expect(copy.title).toBe("A math error on a line");
    expect(copy.body).toContain("This invoice also has charges during free time. They come to less and cover the same days, so they are not added.");
  });
});

describe("a problem found is never called clean", () => {
  const WINDOW = { start: "2026-02-10", days: "5 days", chargedFrom: "2026-02-15" };
  const limits = { sample: true, timeLimitPolicy: "time-limits-v1" };

  for (const [limit, why] of [
    ["expired", "the time limit has passed."],
    ["straddles", "the time limit has passed for some of the days."],
    ["unknown", "we can't tell if the time limit has passed."],
  ] as const) {
    it(`says a problem was found that can't be pursued when its time limit is ${limit}`, async () => {
      const text = `Problem found: free time. We can't pursue it, because ${why}`;
      const model = harborReport(["free_time_overbill"], limits, [], [], { timeLimits: { "SYN-1004": limit } });
      expect(model.scope.map((row) => row.result)).toEqual([`${text} · ${oldInvoiceNotice()}`]);
      expect(model.letter[0]).toContain("No amount in this report can be disputed now.");
      expect(model.letter[0]).toContain("We found a problem on one invoice that we can't pursue because of a time limit.");
      expect(model.emptyFindings).toBe("No amount is counted in this report. Scope lists the problems we found.");
      // No amount of it is in a total, a tile or the CSV.
      expect(model.headline).toEqual([{ currency: "USD", amount: "0.00" }]);
      expect(parseCsv(model.csv).slice(2).map((row) => [row[0], row[3], row[7], row[8], row[10]])).toEqual([["SYN-1004", "Free time", "", "", text]]);
      expect(model.summary).toMatchObject({ withFindings: 0, money: [{ over: null, problem: true }], findings: [{ invoice: "SYN-1004", title: text, amount: null, why: "limit" }] });
      const shown = await wordsOf(model);
      expect(shown).toContain(text);
      expect(shown).not.toMatch(/No findings(?! or)/);
      expect(shown).not.toContain("None contain charges");
      expect(shown).not.toContain("$500.00");
      expect(readSampleSummary(await renderReport(model), "TMR-2026-001")).toEqual(model.summary);
    }, 60_000);
  }

  it("names it beside another invoice's finding, in the letter and the sample result too", () => {
    const model = harborReport(["free_time_overbill", "duplicate_a", "duplicate_b"], limits, [], [], { timeLimits: { "SYN-1004": "expired" } });
    expect(model.rows.map((row) => [row.invoice, row.dispute])).toEqual([["SYN-1007", "$600.00"]]);
    expect(model.headline).toEqual([{ currency: "USD", amount: "600.00" }]);
    expect(model.letter[0]).toContain("We also found a problem on one invoice that we can't pursue because of a time limit.");
    expect(model.scope.find((row) => row.invoice === "SYN-1004")?.result).toContain("Problem found: free time.");
    expect(model.summary?.findings.map((finding) => [finding.invoice, finding.why])).toEqual([["SYN-1007", null], ["SYN-1004", "limit"]]);
  });

  it("says the amount depends on how free days are counted when only the other count gives one", async () => {
    // Charged from Feb 15: counting the availability day as free, nothing is wrong. Not counting it, $250.00 is.
    const text = "Problem found: free time. The amount depends on how free days are counted, so it is not counted here. It is $250.00 if they are counted the other way.";
    const model = harborReport(["free_time_overbill", "duplicate_a", "duplicate_b"], { sample: true }, [], [], { printedWindow: { "SYN-1004": WINDOW } });
    expect(model.headline).toEqual([{ currency: "USD", amount: "600.00" }]);
    expect(model.other).toEqual([{ currency: "USD", amount: "850.00" }]);
    expect(model.rows.map((row) => row.invoice)).toEqual(["SYN-1007"]);
    expect(model.scope.find((row) => row.invoice === "SYN-1004")?.result).toBe(`${text} · ${oldInvoiceNotice()}`);
    expect(model.letter[0]).toContain("On one invoice, the amount depends on how free days are counted, so this report does not count it.");
    // The parts explain the other total.
    expect(model.scopeNote).toContain("Otherwise SYN-1004 is $250.00 and the total $850.00.");
    expect(parseCsv(model.csv).slice(2).map((row) => [row[0], row[7], row[8], row[10]])).toEqual([["SYN-1007", "600.00", "600.00", ""], ["SYN-1004", "", "250.00", text]]);
    // Each count's column adds up to that count's total in the PDF: $600.00 counted this way, $850.00 the other way.
    expect(model.convention).toBe("day1");
    expect(plain(sumAmounts([...csvInvoiceTotals(model.csv, "potential overcharge (day 1)").values()].filter((cell) => cell !== "")))).toBe("600.00");
    expect(plain(sumAmounts([...csvInvoiceTotals(model.csv, "potential overcharge (day 0)").values()].filter((cell) => cell !== "")))).toBe("850.00");
    expect(model.summary?.findings[1]).toMatchObject({ invoice: "SYN-1004", title: text, amount: null, why: "days" });
    expect(await wordsOf(model)).toContain(text);
    const alone = harborReport(["free_time_overbill"], { sample: true }, [], [], { printedWindow: { "SYN-1004": WINDOW } });
    expect(alone.letter[0]).not.toContain("None contain charges");
    expect(alone.emptyFindings).not.toContain("No findings");
    expect(alone.summary).toMatchObject({ withFindings: 0, findings: [{ why: "days" }] });
  }, 60_000);

  it("keeps the problem named beside Do not pursue, with no amount", () => {
    const plain = harborReport(["free_time_overbill"]);
    const day = (source: ConventionSource): ConventionSource => ({ ...source, total: [{ currency: "USD", amount: "0.00" }], invoices: source.invoices.map((invoice) => ({ ...invoice, doNotPursue: true })) });
    const run = runRules([load("free_time_overbill").invoice], recordedCarriers(loadCustomerConfig(harborPath)), "day1", { "SYN-1004": "sample_line" }, [], catalogFromConfig(loadCustomerConfig(harborPath)));
    const model = harborReport(["free_time_overbill"], { day0: day(convention(run)), day1: day(convention(run)) });
    expect(plain.scope[0]?.result).toBe("Finding 01");
    expect(model.scope[0]?.result).toBe("Do not pursue · Problem found: free time.");
    expect(model.csv).toContain("Problem found: free time.");
    expect(model.csv).not.toContain("500.00");
  });
});

describe("an invoice total that is not shown", () => {
  for (const [currency, same] of [["USD", true], ["EUR", false]] as const) {
    it(`is never $0.00 beside a finding with an amount in ${same ? "the same currency" : "another currency"}`, async () => {
      const model = harborReport(["clean", "free_time_overbill"], { sample: true }, [], ["SYN-1001"], { currency: { "SYN-1001": currency } });
      expect(model.rows.map((row) => [row.invoice, row.dispute])).toEqual([["SYN-1004", "$500.00"]]);
      expect(model.scope.map((row) => [row.invoice, row.billed])).toEqual([["SYN-1001", "Not shown"], ["SYN-1004", "$1,600.00"]]);
      expect(model.stats[1]?.note).toBe(same ? "1 invoice total not shown" : "$1,600.00 billed · 1 invoice total not shown");
      expect(model.summary?.money).toEqual(same
        ? [{ currency: "USD", over: "$500.00", billed: null, problem: true }]
        : [{ currency: "USD", over: "$500.00", billed: "$1,600.00", problem: false }, { currency: "EUR", over: null, billed: null, problem: true }]);
      const row = parseCsv(model.csv).find((item) => item[0] === "SYN-1001");
      expect([row?.[3], row?.[6], row?.[7], row?.[8]]).toEqual(["Amount unconfirmed", "Not shown", "", ""]);
      const text = await wordsOf(model);
      expect(text).toContain("Not shown");
      expect(text).not.toMatch(/(?:\$|EUR )0\.00/);
    }, 60_000);
  }

  it("works out no correct balance for a finding whose own invoice shows no total", async () => {
    // No rules run gives an amount without a total today. The report would not turn one into a balance if it did.
    const entry = load("free_time_overbill");
    const source = sourceInvoice(entry.invoice, "Sample Line Logistics");
    const model = harborReport(["free_time_overbill", "duplicate_a", "duplicate_b"], {
      sample: true,
      invoices: [{ ...source, billed: null }, ...(["duplicate_a", "duplicate_b"] as const).map((id) => sourceInvoice(load(id).invoice, "Sample Line Logistics"))],
    });
    expect(model.rows.map((row) => [row.invoice, row.billed, row.correct, row.dispute])).toEqual([["SYN-1007", "$1,000.00", "$400.00", "$600.00"], ["SYN-1004", "Not shown", "Not shown", "$500.00"]]);
    expect(model.totals).toEqual([{ label: "Total. Some invoice totals are not shown.", billed: "Not shown", correct: "Not shown", dispute: "$1,100.00" }]);
    expect(model.cards[1]).toMatchObject({ billed: "Not shown", correct: "Not shown" });
    expect(model.cards[1]?.calc.map((item) => item.label)).not.toContain("Correct total");
    expect(await wordsOf(model)).toContain("Some invoice totals are not shown.");
  }, 60_000);
});

describe("small report fixes", () => {
  it("names the charges the invoices bill, not demurrage for every one", () => {
    const entry = load("free_time_overbill");
    const source = sourceInvoice(entry.invoice, "Sample Line Logistics");
    const detention = { ...source, lines: source.lines.map((line) => ({ ...line, charge: "detention" })) };
    expect(harborReport(["free_time_overbill"], { invoices: [detention] }).letter[0]).toContain("the one detention invoice you sent");
    const both = harborReport(["free_time_overbill", "clean"], { invoices: [detention, sourceInvoice(load("clean").invoice, "Sample Line Logistics")] });
    expect(both.letter[0]).toContain("the two demurrage and detention invoices you sent");
    expect(harborReport(["late_37"]).cards[0]?.body).toContain("A carrier must issue a demurrage or detention invoice within 30 days");
  });

  it("leaves out the Findings in detail page when it would be empty", async () => {
    const none = await renderReport(harborReport(["clean"], { sample: true }, [{ invoice: "SYN-1001", rule: "R3", outcome: "none" }]));
    expect(await pdfPages(none)).toBe(3);
    expect(squash(await pdfText(none))).not.toContain("Findings in detail");
    expect(await wordsOf(harborReport(["free_time_overbill"]))).toContain("Findings in detail");
  }, 60_000);

  it("names the invoices in a duplicate's caption, never the top or the bottom picture", () => {
    const caption = harborReport(["duplicate_a", "duplicate_b"]).exhibits[0]?.caption;
    expect(caption).toBe("The same container billed Mar 1–10 on SYN-1006 and Mar 8–12 on SYN-1007.");
  });

  it("continues after Exhibit Z with AA, AB and so on, each letter once", () => {
    expect([0, 25, 26, 27, 51, 52, 701, 702].map(exhibitLetter)).toEqual(["A", "Z", "AA", "AB", "AZ", "BA", "ZZ", "AAA"]);
    const base = sourceInvoice(load("free_time_overbill").invoice, "Sample Line Logistics");
    const ids = Array.from({ length: 28 }, (_, at) => `INV-${String(at + 1).padStart(2, "0")}`);
    const one = harborReport(["free_time_overbill"]);
    const run = runRules([load("free_time_overbill").invoice], recordedCarriers(loadCustomerConfig(harborPath)), "day1", { "SYN-1004": "sample_line" }, [], catalogFromConfig(loadCustomerConfig(harborPath)));
    const source = convention(run);
    const many: ConventionSource = {
      total: [{ currency: "USD", amount: "14000.00" }],
      invoices: ids.flatMap((id) => source.invoices.map((invoice) => ({ ...invoice, invoiceId: id }))),
      findings: ids.flatMap((id) => source.findings.map((finding) => ({ ...finding, invoiceId: id }))),
      outcomes: ids.flatMap((id) => source.outcomes.map((item) => ({ ...item, invoiceId: id }))),
    };
    const model = harborReport(["free_time_overbill"], { day0: many, day1: many, invoices: ids.map((id) => ({ ...base, id, number: id })) });
    expect(one.exhibits.map((item) => item.letter)).toEqual(["A"]);
    expect(model.exhibits.slice(24).map((item) => item.letter)).toEqual(["Y", "Z", "AA", "AB"]);
    expect(new Set(model.exhibits.map((item) => item.letter)).size).toBe(28);
    expect(model.cards.find((card) => card.invoice === "INV-27")?.exhibitRef).toBe("Exhibit AA");
  });
});

describe("review round 3", () => {
  const SL = "SLLU0000069";

  it("shows each earlier invoice's own PDF once when two from one company share a number", async () => {
    // SYN-1001 prints "SYN-1006", as the real SYN-1006 does, and bills March 11 to 12 for the same container.
    const model = harborReport(["clean", "duplicate_a", "duplicate_b"], { sample: true }, [], [], {
      numbers: { "SYN-1001": "SYN-1006" },
      billedBefore: { from: "2026-03-11", to: "2026-03-12", container: SL, rate: "200.00", date: "2026-03-16" },
    });
    expect(model.rows.map((row) => [row.invoice, row.dispute])).toEqual([["SYN-1007", "$1,000.00"]]);
    const [exhibit] = model.exhibits;
    // Each duplicate day names its earlier invoice by id: one picture of each, never the first file twice.
    expect(exhibit?.clips.map((clip) => clip.invoiceId)).toEqual(["SYN-1006", "SYN-1001", "SYN-1007"]);
    const file = (name: string) => fs.readFileSync(path.join(fixtureDir, name));
    expect(exhibit?.clips.map((clip) => Buffer.from(clip.pdf).equals(file("duplicate_a.pdf")))).toEqual([true, false, false]);
    expect(Buffer.from(exhibit?.clips[1]?.pdf ?? []).equals(file("clean.pdf"))).toBe(true);
    // Each is named with its own days, and looked for with its own dates.
    const first = "SYN-1006 (Sample Line Logistics, 2026-03-15)";
    const second = "SYN-1006 (Sample Line Logistics, 2026-03-16)";
    expect(exhibit?.who).toBe(`${first} / ${second} / SYN-1007`);
    expect(exhibit?.caption).toContain(`Mar 1–10 on ${first}`);
    expect(exhibit?.caption).toContain(`Mar 11–12 on ${second}`);
    expect(exhibit?.clips[1]?.must).toEqual([needle("text", SL), needle("date", "2026-03-11"), needle("date", "2026-03-12")]);
    expect(model.cards[0]?.body).toContain(`${first} charged container ${SL} for March 1 to 10, 2026. ${second} charged container ${SL} for March 11 to 12, 2026.`);
  });

  it("keeps the text, the steps and the balance the same when a day before printed free time is billed twice", async () => {
    // Printed free time is February 14 only. February 13 is charged before it, and SYN-1001 billed February 13 too.
    const model = harborReport(["clean", "free_time_overbill"], { sample: true }, [], [], {
      noContract: true, printedStartFeb14: ["SYN-1004"], billedBefore: { from: "2026-02-13", to: "2026-02-13" },
    });
    const [card] = model.cards;
    const [row] = model.rows;
    expect([row?.billed, row?.dispute, row?.correct]).toEqual(["$1,600.00", "$300.00", "$1,300.00"]);
    // The day is counted once, as a day billed twice, and the text says so. It never says no amount is based on it.
    expect(card?.body).toContain("The invoice charges February 13, 2026, before its printed free time starts on February 14, 2026. That charge is counted as a day billed twice, not as free time.");
    expect(card?.body).toContain("February 13, 2026 was also already billed on SYN-1001. The free-time correction still leaves $150.00 charged for that day, so it is added.");
    expect(card?.body).not.toContain("no amount is based on it");
    // One balance, the same in the text, the steps and the card.
    expect(card?.body).toContain("$1,300.00 remains after identified overcharges.");
    expect(card?.correct).toBe("$1,300.00");
    expect(card?.calc.map((item) => [item.label, item.value])).toEqual([
      ["Billed Feb 13–20 · 8 days", "$1,600.00"],
      ["Charged during free time", "$150.00"],
      ["Still charged on days already billed on SYN-1001", "$150.00"],
      ["Amount for this invoice", "$300.00"],
      ["Remaining after identified overcharges", "$1,300.00"],
    ]);
    const text = await wordsOf(model);
    expect(text).not.toContain("$1,450.00");
    expect(text).not.toContain("no amount is based on it");
    expect(text).toContain("$1,300.00 remains after identified overcharges.");

    // With no earlier invoice the day stays flagged, and nothing is based on it.
    const alone = harborReport(["free_time_overbill"], { sample: true }, [], [], { noContract: true, printedStartFeb14: ["SYN-1004"] });
    expect(alone.cards[0]?.body).toContain("no amount is based on it yet");
    expect(alone.cards[0]?.body).toContain("$1,450.00 remains after identified overcharges.");
    expect(alone.cards[0]?.correct).toBe("$1,450.00");
  }, 60_000);

  it("says SYN-1004's $500.00 is $300.00 for two free days and $200.00 for the lower rate, wherever it is explained", async () => {
    const FREE = "$300.00 for two free days";
    const RATE = "$200.00 because the later days move to the lower rate";
    for (const extra of [{}, { noContract: true }]) {
      const model = harborReport(["free_time_overbill"], { sample: true }, [], [], extra);
      const [card] = model.cards;
      expect(card?.amount).toBe("$500.00");
      expect(card?.title).toBe("Charges during free time and a higher rate after it");
      // The letter, the findings table, the tile, the card and the sample page's result.
      expect(model.letter[1]).toContain(`The largest item is $500.00 on SYN-1004: ${FREE} and ${RATE}.`);
      expect(model.rows[0]?.detail).toBe(`${FREE} and ${RATE}`);
      expect(model.stats[3]?.note).toBe("Free time and rate · $500.00");
      expect(card?.body).toContain("$300.00 is for February 13 to 14, which are free. $200.00 is added because the later days move to the lower rate: February 17 to 18 were billed at $250.00 a day and should be $150.00.");
      expect(card?.calc.slice(-3).map((item) => [item.label, item.value])).toEqual([
        ["Free days · Feb 13–14", "$300.00"],
        ["Later days at the lower rate · Feb 17–18", "$200.00"],
        ["Overcharge", "$500.00"],
      ]);
      expect(model.summary?.findings[0]).toMatchObject({ title: "Charges during free time and a higher rate after it", detail: `${FREE} and ${RATE}`, amount: "$500.00" });
      const text = await wordsOf(model);
      expect(text).toContain(FREE);
      expect(text).toContain(RATE);
      // Nowhere is the whole amount said to be charged during free time.
      for (const place of [model.letter.join(" "), card?.body ?? "", model.rows[0]?.detail ?? "", text]) {
        expect(place).not.toContain("$500.00 charged during free time");
        expect(place).not.toContain("$500.00 on SYN-1004 charged during free time");
      }
    }
    // An amount that is free days only is still said to be charged during free time.
    const printed = harborReport(["free_time_overbill"], { sample: true }, [], [], { noContract: true, printedStartFeb14: ["SYN-1004"] });
    expect(printed.cards[0]?.title).toBe("Charges during free time");
    expect(printed.letter[1]).toContain("The largest item is $150.00 on SYN-1004 charged during free time.");
  }, 60_000);

  it("never says No findings when a check could not run, and keeps Not checked on replaced and not pursued invoices", async () => {
    const SKIPPED = { printedBusinessDays: ["SYN-1001"] };
    const model = harborReport(["clean"], {}, [], [], SKIPPED);
    expect(model.rows).toEqual([]);
    expect(model.emptyFindings).toBe("The checks that ran found nothing.");
    expect(model.checksNote).toBe("Some checks could not run on 1 invoice. Scope lists each one with the reason.");
    const text = squash(await pdfText(await renderFront(model)));
    expect(text).not.toContain("No findings");
    expect(text).toContain("The checks that ran found nothing.");
    expect(text).toContain("Some checks could not run on 1 invoice.");
    // Every check ran: nothing changes.
    const ran = harborReport(["duplicate_a"]);
    expect([ran.emptyFindings, ran.checksNote]).toEqual(["No findings.", null]);
    // With findings too, the summary page says a check could not run.
    const mixed = harborReport(["clean", "free_time_overbill"], {}, [], [], SKIPPED);
    expect(mixed.rows).toHaveLength(1);
    expect(squash(await pdfText(await renderFront(mixed)))).toContain("Some checks could not run on 1 invoice.");

    // An invoice that is not pursued, or was replaced, keeps its reason.
    const run = runRules([reviewedBusinessDays()], recordedCarriers(loadCustomerConfig(harborPath)), "day1", { "SYN-1001": "sample_line" }, [], catalogFromConfig(loadCustomerConfig(harborPath)));
    const marked = (change: { doNotPursue?: boolean; supersededBy?: string }) => {
      const day = (source: ConventionSource): ConventionSource => ({ ...source, invoices: source.invoices.map((invoice) => ({ ...invoice, ...change })) });
      return harborReport(["clean"], { day0: day(convention(run)), day1: day(convention(run)) }, [], [], SKIPPED);
    };
    const dropped = marked({ doNotPursue: true });
    expect(dropped.scope[0]?.result).toBe(`Do not pursue · ${NOT_COVERED}`);
    const replaced = marked({ supersededBy: "SYN-1001-R" });
    expect(replaced.scope[0]?.result).toBe(`Superseded by SYN-1001-R · ${NOT_COVERED}`);
    expect(squash(await pdfText(await renderScope(replaced)))).toContain(NOT_COVERED);
  }, 60_000);

  it("writes one CSV row for each invoice, so each amount appears once and a column adds up to the report's total", () => {
    const model = harborReport();
    const [, header = [], ...rows] = parseCsv(model.csv);
    // The column names stay. Currency is new, before the amounts.
    expect(header).toEqual(["invoice", "carrier", "container", "check", "citation", "currency", "billed", "potential overcharge (day 1)", "potential overcharge (day 0)", "invoice date", "note"]);
    expect(rows.every((row) => row.length === header.length)).toBe(true);
    expect(new Set(rows.map((row) => row[0])).size).toBe(rows.length);
    // Adding up a column as a spreadsheet would gives the report's own totals.
    const column = (name: string) => plain(sumAmounts(rows.map((row) => row[header.indexOf(name)] ?? "").filter((cell) => cell !== "")));
    expect(column("potential overcharge (day 1)")).toBe(model.headline[0]?.amount);
    expect(column("potential overcharge (day 0)")).toBe(model.other[0]?.amount);
    expect([column("potential overcharge (day 1)"), column("potential overcharge (day 0)")]).toEqual(["3000.00", "3250.00"]);
    expect(rows.map((row) => row[5])).toEqual(rows.map(() => "USD"));
    // SYN-1002 has four citations for one check, SYN-1005 two findings of one check: each is one row.
    expect(rows.find((row) => row[0] === "SYN-1002")?.slice(3, 9)).toEqual(["Missing info", "46 CFR 541.6(b)(4); 46 CFR 541.6(b)(5); 46 CFR 541.6(e)(1); 46 CFR 541.6(e)(2)", "USD", "300.00", "300.00", "300.00"]);
    expect(rows.filter((row) => row[0] === "SYN-1005").map((row) => row.slice(3, 9))).toEqual([["Math errors", "Sample Line Logistics demurrage schedule SL-1", "USD", "3450.00", "500.00", "500.00"]]);
    // Two checks on one invoice share its row.
    const both = harborReport(["clean", "free_time_overbill"], {}, [], [], { billedBefore: { from: "2026-02-19", to: "2026-02-20" } });
    expect(parseCsv(both.csv).slice(2).map((row) => [row[0], row[3], row[5], row[7], row[8]])).toEqual([["SYN-1004", "Free time; Duplicate", "USD", "1000.00", "1150.00"]]);
  });

  it("prints a name with letters the built-in PDF fonts lack in the headers, footers and pictures, and never fails on one", async () => {
    const edges = async (bytes: Uint8Array) => {
      const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs") as unknown as {
        getDocument: (input: { data: Uint8Array; verbosity?: number }) => { promise: Promise<{ numPages: number; getPage: (page: number) => Promise<{ view: number[]; getTextContent: () => Promise<{ items: { str: string; width: number; transform: number[] }[] }> }> }> };
      };
      const doc = await pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 }).promise;
      const pages: { text: string; right: number; width: number; lines: Map<number, string> }[] = [];
      for (let number = 1; number <= doc.numPages; number += 1) {
        const page = await doc.getPage(number);
        const { items } = await page.getTextContent();
        const lines = new Map<number, string>();
        for (const item of items) lines.set(Math.round(item.transform[5] ?? 0), `${lines.get(Math.round(item.transform[5] ?? 0)) ?? ""}${item.str}`);
        pages.push({ text: squash(items.map((item) => item.str).join(" ")), right: Math.max(...items.map((item) => (item.transform[4] ?? 0) + item.width)), width: page.view[2] ?? 0, lines });
      }
      return pages;
    };
    const named = harborReport(undefined, { customerName: "Łódź Imports", firmName: "Tidemark Ś" });
    const pages = await edges(await renderReport(named));
    expect(pages.length).toBeGreaterThan(5);
    for (const page of pages) {
      // The footer of every page, and the header of every page after the letter.
      expect(page.text).toContain("Tidemark Ś · Confidential · prepared for Łódź Imports");
      expect(page.right).toBeLessThanOrEqual(page.width - 40);
    }
    expect(pages.filter((page) => page.text.includes("TIDEMARK Ś") && page.text.includes("Łódź Imports · TMR-2026-001")).length).toBeGreaterThanOrEqual(pages.length - 2);
    // The CSV and the sample page's result keep the name as given.
    expect(named.customerName).toBe("Łódź Imports");
    // Every letter and sign of the report's own wording is in its fonts: nothing of an ordinary report is replaced.
    const ordinary = harborReport(undefined, { sample: true });
    expect(printableText(ordinary)).toEqual(ordinary);

    // Letters neither font has: the report is still made, with "?" in their place, and nothing else changes.
    const unknown = await edges(await renderReport(harborReport(["free_time_overbill"], { customerName: "山田商事 🙂 Imports" })));
    expect(unknown.length).toBeGreaterThan(3);
    for (const page of unknown) expect(page.text).toContain("prepared for ???? ? Imports");

    // A very long name, with spaces or without, stays on the page: it wraps where there is room and is cut with "…" in the one-line header and footer.
    for (const long of ["Przedsiębiorstwo Handlowo-Usługowe Łódź ".repeat(6).trim(), "Ł".repeat(200)]) {
      const wide = await edges(await renderReport(harborReport(["free_time_overbill"], { customerName: long, firmName: long })));
      for (const page of wide) {
        expect(page.right).toBeLessThanOrEqual(page.width - 40);
        // The footer is one line that ends before the page number.
        const footer = [...page.lines.values()].filter((line) => line.includes("Confidential") || line.includes("…"));
        expect(footer.length).toBeGreaterThan(0);
      }
      expect(wide.some((page) => page.text.includes("…"))).toBe(true);
      // The name is whole where it can wrap: in the letter and on the summary page. Its words are kept whole, as they
      // are in a report made after one that printed "Ź" and "Ś", as this one is. Only a word too long for a line is broken.
      const written = wide.map((page) => page.text).join(" ");
      if (long.includes(" ")) expect(written).toContain(long);
      else expect(written.replace(/[ -]/g, "")).toContain(long);
    }
  }, 120_000);
});

describe("free-time wording", () => {
  const only = (extra: NonNullable<Parameters<typeof harborReport>[4]>) => {
    const model = harborReport(["free_time_overbill"], { sample: true }, [], [], extra);
    const card = model.cards.find((item) => item.invoice === "SYN-1004");
    if (card === undefined) throw new Error("no card");
    const row = model.rows.find((item) => item.invoice === "SYN-1004");
    const csv = parseCsv(model.csv).slice(2).find((item) => item[0] === "SYN-1004");
    const everywhere = [card.title, card.body, ...card.calc.map((item) => item.label), row?.title ?? "", row?.detail ?? "", model.stats[3]?.note ?? "", ...model.letter, csv?.[3] ?? ""].join(" | ");
    return { model, card, row, csv, everywhere };
  };

  it("says the free time comes from the contract when it does, and from the invoice only when it is printed there", () => {
    const contract = only({});
    expect(contract.card.body).toMatch(/^Under the contract terms on file, free time ends February 14, 2026, yet charges begin February 13, 2026\./);
    expect(contract.everywhere).not.toContain("The invoice states");
    const printed = only({ noContract: true });
    expect(printed.card.body).toMatch(/^Based on the free time printed on the invoice, free time ends February 14, 2026, yet charges begin February 13, 2026\. No contract terms were on file\./);
    expect(printed.everywhere).not.toContain("contract terms on file, free time");
  });

  it("names the days actually billed when billing starts after free time ends", () => {
    // Free time ends February 14. Only February 17 and 18 are billed, at $250.00 where $150.00 applies.
    const { card, everywhere, model } = only({ lines: { "SYN-1004": [{ from: "2026-02-17", to: "2026-02-18", rate: "250.00" }] } });
    expect(card.body).toBe(
      "Under the contract terms on file, free time ends February 14, 2026. Charges begin February 17, 2026. Of the days billed, February 17, 2026 to February 18 are chargeable, at $150.00 per day.¹ $200.00 is added because days were billed at a higher rate than the one that applies: February 17 to 18 were billed at $250.00 a day and should be $150.00.",
    );
    expect(card.calc.map((item) => `${item.label} = ${item.value}`)).toContain("Correct Feb 17–18 · 2 × $150.00 = $300.00");
    // February 15 and 16 were not billed and are not free: nothing names them.
    expect(everywhere).not.toMatch(/Feb(ruary)? 1[56]/);
    expect(everywhere).not.toContain("yet charges begin");
    expect(card.title).toBe("Days billed at a higher rate than the one that applies");
    expect(card.amount).toBe("$200.00");
    expect(model.stats[3]?.note).toContain("Rate · $200.00");
  });

  it("calls a difference that is all a math error on a line that, in the title, the tile, the table, the letter and the CSV", () => {
    // Four chargeable days at the right rate. The line bills $100.00 more than its days at its rate.
    const { card, row, csv, everywhere, model } = only({ lines: { "SYN-1004": [{ from: "2026-02-15", to: "2026-02-18", rate: "150.00", over: 100 }] } });
    expect(card.amount).toBe("$100.00");
    expect(card.title).toBe("A math error on a line");
    expect(card.body).toBe("Line 1 bills 4 days at $150.00 as $700.00; four days at that rate is $600.00. ¹");
    expect([row?.title, row?.detail]).toEqual(["Math error", "A line does not add up"]);
    expect(model.stats[3]?.note).toContain("Math errors · $100.00");
    expect(model.letter[1]).toContain("The largest item is $100.00 on SYN-1004, where a charge is more than its days times its daily rate.");
    expect(csv?.[3]).toBe("Math errors");
    expect(everywhere).not.toMatch(/during free time|Free time ·|Free time \$|for .* free days?/i);
  });
});

describe("every combination", () => {
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const cents = (value: string): number => {
    const found = /-?[\d,]+\.\d{2}/.exec(value)?.[0];
    if (found === undefined) throw new Error(`no amount in ${value}`);
    return pennies(found.replace("-", "")) * (found.startsWith("-") ? -1 : 1);
  };
  const amountsIn = (text: string): number[] => [...text.matchAll(/(less )?(?:\$|[A-Z]{3} )([\d,]+\.\d{2})/g)].map((match) => pennies(match[2] ?? "") * (match[1] === undefined ? 1 : -1));
  const iso = (month: number, day: number) => `2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const between = (from: string, to: string): string[] => {
    const days: string[] = [];
    for (let day = from; day <= to && days.length < 400; day = addDays(day, 1)) days.push(day);
    return days;
  };
  /** Every day a text names, ranges included: "February 13, 2026 to February 20", "February 17 to 18", "Feb 13–20", "2026-02-13". */
  const daysNamed = (text: string): string[] => {
    const name = `(${MONTHS.join("|")}|${MONTHS.map((month) => month.slice(0, 3)).join("|")})`;
    const month = (word: string) => MONTHS.findIndex((item) => item.startsWith(word.slice(0, 3))) + 1;
    const days: string[] = [];
    for (const match of text.matchAll(new RegExp(`${name}\\.? (\\d{1,2})(?!\\d)(?:, \\d{4})?(?:(?: to |–)(?:${name}\\.? )?(\\d{1,2})(?!\\d))?`, "g"))) {
      const [, first = "", day = "", second, last] = match;
      const from = iso(month(first), Number(day));
      days.push(...(last === undefined ? [from] : between(from, iso(month(second ?? first), Number(last)))));
    }
    for (const match of text.matchAll(/\d{4}-\d{2}-\d{2}/g)) days.push(match[0]);
    return days;
  };
  const present = (element: { state: string; value?: string; text?: string }): string | null => (element.state === "present" ? element.value ?? element.text ?? null : null);

  /** The invoice as a page: its dates at the top, its charge lines and total at the very bottom. */
  async function drawRun(invoice: RunInvoice): Promise<Uint8Array> {
    const { elements } = invoice;
    const top: [string, string | null][] = [
      ["Invoice date", present(elements.invoice_date)],
      ["Free-time start date", present(elements.free_time_start)],
      ["Free-time end date", present(elements.free_time_end)],
      ["Container availability date", present(elements.container_availability_date)],
      ["Allowed free time", present(elements.free_time_days)],
    ];
    const cells: Cell[] = [{ text: `Invoice ${invoice.invoice_number}`, x: 50, y: 750, size: 14 }];
    top.forEach(([label, value], at) => {
      if (value !== null) cells.push({ text: `${label}: ${value}`, x: 50, y: 725 - at * 16 });
    });
    invoice.lines.forEach((line, at) => {
      cells.push({ text: `${line.container}   ${line.charge}   ${line.charged_from}   ${line.charged_to}   ${line.days} days   ${line.rate} a day   ${line.amount}`, x: 50, y: 90 + (invoice.lines.length - at) * 16 });
    });
    const total = present(elements.total_due);
    if (total !== null) cells.push({ text: `Total amount due: ${total} ${invoice.currency}`, x: 50, y: 70 });
    return (await drawInvoice([cells])).pdf;
  }

  type Model = ReturnType<typeof harborReport>;

  /** What the checks found wrong, each with the report it was in. Every report is checked before the test fails. */
  const problems: string[] = [];
  const holds = (ok: boolean, at: string): void => {
    if (!ok) problems.push(at);
  };
  const same = (got: unknown, want: unknown, at: string): void => holds(JSON.stringify(got) === JSON.stringify(want), `${at}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);

  /** The steps of a card add up: the parts come to each amount below them, and billed less the amount is what is left. */
  /** "Billed Feb 13–20 · 8 days": the row that gives what the lines bill. */
  const isBilled = (label: string): boolean => /^Billed [A-Z][a-z]{2} \d/.test(label);

  function stepsAddUp(card: Model["cards"][number], where: string): void {
    let billed: number | null = null;
    let parts = 0;
    let closed: number | null = null;
    const twice: { days: number | null; rate: number | null } = { days: null, rate: null };
    for (const row of card.calc) {
      const at = `${where}: ${row.label} = ${row.value}`;
      if (isBilled(row.label)) billed = cents(row.value);
      else if (row.label === "Days billed twice") twice.days = Number(/· (\d+)$/.exec(row.value)?.[1] ?? NaN);
      else if (row.label === "Daily rate") twice.rate = cents(row.value);
      else if (row.label === "Overcharge" || row.label === "Amount for this invoice") {
        if (twice.days !== null && twice.rate !== null) same(twice.days * twice.rate, cents(row.value), at);
        else if (parts !== 0) same(parts, cents(row.value), at);
        else if (billed !== null && closed !== null) same(billed - closed, cents(row.value), at);
        // What follows is added to this amount.
        parts = cents(row.value);
        if (row.label === "Amount for this invoice") same(cents(row.value), cents(card.amount), at);
      } else if (/^(Correct|Remaining)/.test(row.label)) {
        closed = cents(row.value);
        // Billed less what is wrong is what is right.
        if (billed !== null && row.label !== "Correct total") holds(closed <= billed, at);
      } else if (/^(Line \d|Expected|Actual|Last day charged|Invoice date|Days between|Free time|Certification)/.test(row.label) || !/\d\.\d{2}/.test(row.value)) continue;
      else {
        parts += cents(row.value);
        // The lines' sum is the billed row. What the printed total adds to it is billed too.
        if (row.label === "Total above the charges listed" && billed !== null) billed += cents(row.value);
      }
    }
    // One balance: the card's own, the last balance row of the steps, and billed less the amount.
    if (billed !== null && closed !== null) {
      same(billed - cents(card.amount), closed, `${where}: billed less the amount`);
      same(cents(card.correct), closed, `${where}: the card's balance`);
    }
  }

  /** The text never says the same thing twice. */
  function textAgreesWithItself(card: Model["cards"][number], where: string): void {
    // No sentence twice.
    const sentences = card.body.split(/(?<=[.!?])\s+/).map((sentence) => sentence.replace(/[¹²³⁴⁵⁶⁷⁸⁹⁰ ]+$/, "")).filter((sentence) => sentence.length > 12);
    same(new Set(sentences).size, sentences.length, `${where}: a sentence is repeated`);
  }

  /** A title names only what has dollars in the steps. */
  function titleHasDollars(card: Model["cards"][number], where: string): void {
    const title = card.title.toLowerCase();
    const row = (test: (label: string) => boolean) => card.calc.some((item) => test(item.label) && /\d\.\d{2}/.test(item.value) && cents(item.value) > 0);
    const split = row((label) => /^(Free days|Later days|Billed above|Math error on a line)/.test(label));
    if (title.includes("during free time")) same(row((label) => label.startsWith("Free days") || label === "Charged during free time") || (!split && row((label) => label === "Overcharge")), true, `${where}: free time in "${card.title}"`);
    if (title.includes("higher rate")) same(row((label) => label.startsWith("Later days at the lower rate") || label.startsWith("Billed above the rate")), true, `${where}: rate in "${card.title}"`);
    if (title.includes("already billed")) same(row((label) => label.startsWith("Still charged on days already billed") || label.startsWith("Already billed on")) || card.calc.some((item) => item.label === "Days billed twice"), true, `${where}: billed twice in "${card.title}"`);
    if (title.includes("on the total") || title.includes("and the total")) same(row((label) => label === "Total above the charges listed") || /^(a )?math error/.test(title), true, `${where}: total in "${card.title}"`);
    if (title.includes("on a line")) same(row((label) => label === "Math error on a line") || card.calc.some((item) => /^Line \d+ corrected/.test(item.label)), true, `${where}: line in "${card.title}"`);
  }

  const lineCache = new Map<Uint8Array, Promise<Awaited<ReturnType<typeof printedLines>>>>();
  const linesOf = (pdf: Uint8Array) => {
    const known = lineCache.get(pdf) ?? printedLines(pdf, 1);
    lineCache.set(pdf, known);
    return known;
  };

  /** Everything a picture must show is inside it, or the page is shown whole. */
  async function picturesHold(model: Model, where: string): Promise<{ whole: number; cut: number }> {
    const count = { whole: 0, cut: 0 };
    for (const exhibit of model.exhibits) {
      const pictures = await picturesOf(await PDFDocument.create(), exhibit.clips);
      same(pictures.length, exhibit.clips.length, `${where}: a picture for every page`);
      for (const [at, source] of exhibit.clips.entries()) {
        const clip = pictures[at]?.clip;
        if (clip !== undefined) count[clip.whole ? "whole" : "cut"] += 1;
        if (clip === undefined || clip.whole) continue;
        const lines = await linesOf(source.pdf);
        for (const must of source.must) {
          const found = findOnPage(lines, [must]);
          holds(found.length > 0, `${where}: ${must.value} is on the page of ${source.invoiceId}`);
          for (const match of found) {
            const chars = match.line.chars.slice(match.from, match.to).flatMap((char) => (char === null ? [] : [char]));
            holds(Math.min(...chars.map((char) => char.y0)) >= clip.bottom, `${where}: ${must.value} inside the picture of ${source.invoiceId}`);
            holds(Math.max(...chars.map((char) => char.y1)) <= clip.top, `${where}: ${must.value} inside the picture of ${source.invoiceId}`);
          }
        }
      }
    }
    return count;
  }

  function check(model: Model, run: readonly RunInvoice[], where: string): void {
    // The days the invoices bill, their free time (to the day after its printed end, for the other way of counting),
    // and their own dates. A report names no other day.
    const allowed = new Set<string>();
    for (const invoice of run) {
      for (const line of invoice.lines) for (const day of between(line.charged_from, line.charged_to)) allowed.add(day);
      const { elements } = invoice;
      const [start, end, available, dated] = [present(elements.free_time_start), present(elements.free_time_end), present(elements.container_availability_date), present(elements.invoice_date)];
      const from = [start, available].filter((day): day is string => day !== null).sort()[0];
      if (from !== undefined && end !== null) for (const day of between(from, addDays(end, 1))) allowed.add(day);
      for (const day of [start, available, dated]) if (day !== null) allowed.add(day);
    }
    const found = new Map<string, number>();
    for (const [at, card] of model.cards.entries()) {
      const here = `${where} · ${card.invoice}`;
      const row = model.rows[at];
      stepsAddUp(card, here);
      textAgreesWithItself(card, here);
      titleHasDollars(card, here);
      // The table, the card and the sample page agree.
      same([row?.invoice, row?.dispute, row?.billed], [card.invoice, card.amount, card.billed], `${here}: table`);
      same(card.dispute, card.amount, `${here}: card`);
      same(row?.correct, card.correct, `${here}: balance`);
      const listed = model.summary?.findings.find((finding) => finding.invoice === card.invoice);
      same([listed?.title, listed?.amount], [card.title, card.amount], `${here}: sample page`);
      if (listed?.detail !== null && listed?.detail !== undefined) same(listed.detail, row?.detail, `${here}: sample page detail`);
      // Parts named in a line of the table come to the amount.
      const parts = amountsIn(row?.detail ?? "");
      if (parts.length > 1) same(parts.reduce((sum, part) => sum + part, 0), cents(card.amount), `${here}: table parts in "${row?.detail ?? ""}"`);
      for (const text of [card.body, row?.detail ?? "", ...card.calc.map((item) => `${item.label} ${item.value}`)]) {
        for (const day of daysNamed(text)) same(allowed.has(day), true, `${here}: ${day} is not billed and not free time, in "${text}"`);
      }
      const currency = /^[A-Z]{3}/.exec(card.amount)?.[0] ?? "USD";
      found.set(currency, (found.get(currency) ?? 0) + cents(card.amount));
    }
    for (const exhibit of model.exhibits) for (const day of daysNamed(exhibit.caption)) same(allowed.has(day), true, `${where}: ${day} in "${exhibit.caption}"`);
    // The findings come to the report's total, in each currency.
    for (const total of model.headline) same(found.get(total.currency) ?? 0, pennies(total.amount), `${where}: findings in ${total.currency}`);
    same(model.totals.length, found.size, `${where}: a total row for each currency`);
    // The letter's largest item is the first card's, and its parts come to it.
    const [lead] = model.cards;
    if (lead !== undefined && model.headline.length === 1) {
      const sentence = /The largest item is [^]*?\.(?= Each finding)/.exec(model.letter.join(" "))?.[0] ?? "";
      holds(sentence.includes(lead.invoice), `${where}: letter`);
      const [first, ...rest] = amountsIn(sentence);
      if (first !== undefined) same(first, cents(lead.amount), `${where}: letter "${sentence}"`);
      if (rest.length > 1) same(rest.reduce((sum, part) => sum + part, 0), cents(lead.amount), `${where}: letter parts "${sentence}"`);
      holds(model.stats[3]?.note.includes(lead.amount) === true, `${where}: tile`);
      same(model.stats[3]?.value, lead.invoice, `${where}: tile`);
    }
    // Each CSV column comes to the PDF's total for that count, in each currency.
    const [, header = [], ...rows] = parseCsv(model.csv);
    for (const [column, totals] of [["potential overcharge (day 1)", model.convention === "day1" ? model.headline : model.other], ["potential overcharge (day 0)", model.convention === "day0" ? model.headline : model.other]] as const) {
      const sums = new Map<string, number>();
      for (const cells of rows) {
        const cell = cells[header.indexOf(column)] ?? "";
        if (cell !== "") sums.set(cells[header.indexOf("currency")] ?? "", (sums.get(cells[header.indexOf("currency")] ?? "") ?? 0) + pennies(cell));
      }
      for (const total of totals) same(sums.get(total.currency) ?? 0, pennies(total.amount), `${where}: CSV ${column} in ${total.currency}`);
      for (const [currency, sum] of sums) same(pennies(totals.find((total) => total.currency === currency)?.amount ?? "0.00"), sum, `${where}: PDF total in ${currency} for ${column}`);
    }
  }

  const STARTS = { "inside free time": "2026-02-13", "the day after free time": "2026-02-15", "after a gap": "2026-02-17" };
  const RATES = {
    "rate change": (from: string) => [{ from, to: addDays(from, 3), rate: "150.00" }, { from: addDays(from, 4), to: addDays(from, 7), rate: "250.00" }],
    "high rate": (from: string) => [{ from, to: addDays(from, 3), rate: "250.00" }],
    "low rate": (from: string) => [{ from, to: addDays(from, 5), rate: "150.00" }],
  };

  const combinations = Object.entries(STARTS).flatMap(([startName, start]) =>
    Object.entries(RATES).flatMap(([rateName, rates]) =>
      [false, true].flatMap((lineError) =>
        (["printed", "over", "absent"] as const).flatMap((total) =>
          [false, true].flatMap((noContract) =>
            [false, true].flatMap((twice) =>
              [false, true].flatMap((second) =>
                [false, true].flatMap((expired) => [false, true].map((otherCount) => ({
                  name: [otherCount ? "free days counted the other way" : "", noContract ? "printed free time" : "contract", `billed ${startName}`, rateName, lineError ? "line error" : "", `total ${total}`, twice ? "days billed twice" : "", second ? "two currencies" : "", expired ? "time limit passed" : ""].filter((part) => part !== "").join(", "),
                  start, rates, lineError, total, noContract, twice, second, expired, otherCount,
                }))))))))));

  function build(combination: (typeof combinations)[number], pdfs?: ReadonlyMap<string, Uint8Array>): { model: Model; run: readonly RunInvoice[] } {
    const lines = combination.rates(combination.start).map((line, at, all) => (combination.lineError && at === all.length - 1 ? { ...line, over: 100 } : line));
    const last = lines[lines.length - 1];
    const sum = lines.reduce((value, line) => value + pennies(line.rate) * dayCount(line.from, line.to, "day1") + ("over" in line ? 10000 : 0), 0);
    let run: readonly RunInvoice[] = [];
    const model = harborReport(
      [...(combination.twice ? ["clean" as const] : []), ...(combination.second ? ["late_37" as const] : []), "free_time_overbill"],
      { sample: true, ...(combination.expired ? { timeLimitPolicy: "time-limits-v1" } : {}) },
      [],
      combination.total === "absent" ? ["SYN-1004"] : [],
      {
        lines: { "SYN-1004": lines },
        ...(combination.total === "over" ? { totals: { "SYN-1004": money(sum + 10000) } } : {}),
        ...(combination.noContract ? { noContract: true } : {}),
        // The earlier invoice billed the last two days, at the rate this one bills them.
        ...(combination.twice && last !== undefined ? { billedBefore: { from: addDays(last.to, -1), to: last.to, rate: last.rate } } : {}),
        ...(combination.second ? { currency: { "SYN-1003": "EUR" } } : {}),
        ...(combination.expired ? { timeLimits: { "SYN-1004": "expired" } } : {}),
        ...(pdfs === undefined ? {} : { pdfs }),
        ...(combination.otherCount ? { otherCount: true } : {}),
        seen: (invoices) => { run = invoices; },
      },
    );
    return { model, run };
  }

  it("builds many reports and checks each one's arithmetic, agreement, dates, titles, CSV and pictures", async () => {
    expect(combinations.length).toBe(1728);
    const seen = { cards: 0, printed: 0, twice: 0, rate: 0, gap: 0, line: 0, total: 0, currencies: 0, problems: 0, unknown: 0, whole: 0, cut: 0 };
    const drawn = new Map<string, Promise<Uint8Array>>();
    for (const combination of combinations) {
      const first = build(combination);
      // Each invoice is drawn as it was given to the checks, so a picture can be cut from it.
      const pdfs = new Map<string, Uint8Array>();
      for (const invoice of first.run) {
        const key = JSON.stringify([invoice.invoice_number, invoice.lines, invoice.elements, invoice.currency]);
        const page = drawn.get(key) ?? drawRun(invoice);
        drawn.set(key, page);
        pdfs.set(invoice.invoice_number, await page);
      }
      const { model, run } = build(combination, pdfs);
      check(model, run, combination.name);
      // Where the free time comes from is said as it is: the contract on file, or the invoice's own print.
      for (const card of model.cards) {
        if (!/free time ends/.test(card.body)) continue;
        same(/^Under the contract terms on file, /.test(card.body), !combination.noContract, `${combination.name} · ${card.invoice}: the free time's source in "${card.body.slice(0, 60)}"`);
        holds(!card.body.includes("The invoice states"), `${combination.name} · ${card.invoice}: "The invoice states"`);
      }
      const pictures = await picturesHold(model, combination.name);
      seen.whole += pictures.whole;
      seen.cut += pictures.cut;
      seen.cards += model.cards.length;
      const titles = model.cards.map((card) => card.title.toLowerCase()).join(" | ");
      if (model.cards.some((card) => card.body.startsWith("Based on the free time printed"))) seen.printed += 1;
      if (titles.includes("already billed")) seen.twice += 1;
      if (titles.includes("higher rate")) seen.rate += 1;
      if (model.cards.some((card) => card.body.includes("Of the days billed,"))) seen.gap += 1;
      if (titles.includes("on a line")) seen.line += 1;
      if (titles.includes("on the total")) seen.total += 1;
      if (model.headline.length > 1) seen.currencies += 1;
      if (model.summary?.findings.some((finding) => finding.why !== null) === true) seen.problems += 1;
      if (model.scope.some((row) => row.billed === "Not shown")) seen.unknown += 1;
    }
    // The combinations reach what they are meant to: no kind of report is left out by accident.
    // Each kind of problem once, with how many reports have it and the first of them.
    const kinds = new Map<string, { count: number; first: string }>();
    for (const problem of problems) {
      const kind = problem.replace(/^.*? · /, "").replace(/[\d,]+\.\d{2}|\d{4}-\d{2}-\d{2}|\d+/g, "#").slice(0, 90);
      const known = kinds.get(kind) ?? { count: 0, first: problem };
      kinds.set(kind, { count: known.count + 1, first: known.first });
    }
    expect([...kinds.values()].map((kind) => `${kind.count} × ${kind.first}`)).toEqual([]);
    // The combinations reach what they are meant to: no kind of report is left out by accident.
    expect(seen.cards).toBeGreaterThan(800);
    for (const [kind, count] of Object.entries(seen)) expect(count, kind).toBeGreaterThan(0);
  }, 600_000);
});

/** SYN-1001 as reviewed, printing its free time in business days, so its free-time check cannot run. */
function reviewedBusinessDays(): RunInvoice {
  const { invoice } = load("clean");
  const page = invoice.elements.free_time_days.page ?? 1;
  return { ...invoice, elements: { ...invoice.elements, free_time_days: { state: "present", text: "5 business days", page } } };
}

function storedConvention(): ConventionSource {
  const finding = (explain: string, timeLimit: string) => ({
    invoiceId: "SYN-1",
    rule: "R3",
    citations: [timeLimit === "open" ? "OPEN-CITE" : "EXPIRED-CITE"],
    lineIds: ["ln_1"],
    expected: "$0.00",
    actual: "$10.00",
    amount: "10.00",
    explain,
    evidence: [{ page: 1, field: "amount" }],
    timeLimit,
  });
  return {
    total: [{ currency: "USD", amount: "10.00" }],
    invoices: [{ invoiceId: "SYN-1", disputable: "10.00", currency: "USD", doNotPursue: false, supersededBy: "" }],
    findings: [finding("Open line", "open"), finding("Expired line", "expired")],
    outcomes: ["R1", "R2", "R3", "R4", "R5"].map((rule) => ({ invoiceId: "SYN-1", rule, outcome: rule === "R3" ? "finding" as const : "none" as const })),
  };
}

/** Printed free time and first charged day given to runRules. Free time still ends on the fixture's printed end. */
type PrintedWindow = { start: string; days: string; chargedFrom?: string };

/** `stored` replaces the run's outcome for an invoice and rule in both counts, as a stored run would hold it. */
function harborReport(
  only?: readonly (typeof ids)[number][],
  overrides: Partial<Parameters<typeof buildReport>[0]> = {},
  stored: readonly { invoice: string; rule: string; outcome: ReportOutcome["outcome"]; missing?: string }[] = [],
  /**
   * Invoices given to runRules with the printed total recorded as confirmed absent (the fixture PDFs all print
   * one, so the reviewed element is set here). No outcome is staged: runRules decides them all.
   */
  totalAbsent: readonly string[] = [],
  extra: {
    /**
     * Invoices given to runRules with their printed free time reading "5 business days", so the printed free time
     * cannot be used either (counting business days needs a holiday calendar). Every required element stays present.
     */
    printedBusinessDays?: readonly string[];
    /** Run with no contract terms at all, so R3 can only use the free time printed on the invoice. */
    noContract?: boolean;
    /**
     * Invoices given to runRules charged from their printed free-time start (every line three days earlier) and
     * printing one free day fewer, so the charged start day may be day 0. Amounts and rates are unchanged.
     */
    dayZero?: readonly string[];
    /** Invoices given to runRules printing free time Feb 14 only (start Feb 14, "1 day"), so Feb 13 is charged before it. */
    printedStartFeb14?: readonly string[];
    /** Invoices given to runRules with this printed free-time start and days, every line moved to start on `chargedFrom`. */
    printedWindow?: Readonly<Record<string, PrintedWindow>>;
    /**
     * SYN-1001 given to runRules as an earlier invoice for SYN-1004's container: these February days at 250.00 a day.
     * Or for another container, at another rate, with another invoice date.
     */
    billedBefore?: { from: string; to: string; container?: string; rate?: string; date?: string };
    /** SYN-1004 given to runRules with its last line printed 100.00 above its days at its rate, and the total with it. */
    lineOver?: boolean;
    /** SYN-1004 given to runRules with this printed total. */
    printedTotal?: string;
    /** SYN-1005 given to runRules with these charge lines, on these pages, and this printed total. `pdf` is its file. */
    charges?: { amounts: readonly { amount: string; page: number }[]; total: string; totalPage: number; pdf: Uint8Array };
    /** Invoices given to runRules with this printed total. */
    totals?: Readonly<Record<string, string>>;
    /** The number an invoice prints, when it is not its own id. The run names invoices by id and its text by number, as a stored run does. */
    numbers?: Readonly<Record<string, string>>;
    /** Another billing party for an invoice: its id in the run and its name in the report. */
    parties?: Readonly<Record<string, { id: string; name: string }>>;
    /** The stored time limit of every finding on an invoice, in both counts. An invoice not named here has open ones. */
    timeLimits?: Readonly<Record<string, string>>;
    /** Invoices given to runRules in another currency. */
    currency?: Readonly<Record<string, string>>;
    /**
     * Invoices given to runRules with these charge lines in place of their own, for the same container. Each amount is
     * its days at its rate, plus `over`. The printed total is their sum and the dates charged are their first to last day.
     */
    lines?: Readonly<Record<string, readonly { from: string; to: string; rate: string; over?: number }[]>>;
    /** Gives each count the other's run, so the report explains the findings of the count it would not choose. */
    otherCount?: boolean;
    /** Receives the invoices as given to runRules. */
    seen?: (invoices: readonly RunInvoice[]) => void;
    /** The PDF of an invoice, in place of its fixture file. */
    pdfs?: ReadonlyMap<string, Uint8Array>;
  } = {},
) {
  const loadedConfig = recordedCarriers(loadCustomerConfig(harborPath));
  const config = extra.noContract === true ? { ...loadedConfig, contract_terms: [] } : loadedConfig;
  const chosen = only === undefined ? [...ids] : ids.filter((id) => only.includes(id));
  const loaded = chosen.map((id) => load(id));
  const reviewed = (entry: ReturnType<typeof load>): RunInvoice => {
    let invoice = entry.invoice.invoice_number === "SYN-1002" ? reviewedMissing(entry) : entry.invoice;
    // A reviewer's real confirmed-absent decision (from SYN-1002's review), recorded on this invoice's element.
    const absent = () => reviewedMissing(load("missing_elements")).elements.free_time_start;
    if (totalAbsent.includes(invoice.invoice_number)) invoice = { ...invoice, elements: { ...invoice.elements, total_due: absent() } };
    if (extra.printedBusinessDays?.includes(invoice.invoice_number) === true) {
      const page = invoice.elements.free_time_days.page ?? 1;
      invoice = { ...invoice, elements: { ...invoice.elements, free_time_days: { state: "present", text: "5 business days", page } } };
    }
    if (extra.printedStartFeb14?.includes(invoice.invoice_number) === true) {
      const start = invoice.elements.free_time_start;
      const days = invoice.elements.free_time_days;
      if (start.state !== "present" || days.state !== "present") throw new Error("the fixture prints its free-time start and days");
      invoice = { ...invoice, elements: { ...invoice.elements, free_time_start: { ...start, value: "2026-02-14", text: "2026-02-14" }, free_time_days: { ...days, text: "1 day" } } };
    }
    const window = extra.printedWindow?.[invoice.invoice_number];
    if (window !== undefined) {
      const { free_time_start: start, free_time_days: days, charged_dates: charged } = invoice.elements;
      const first = invoice.lines[0]?.charged_from;
      if (start.state !== "present" || days.state !== "present" || charged.state !== "present" || first === undefined) {
        throw new Error("the fixture prints its free time and dates charged");
      }
      const shift = dayCount(first, window.chargedFrom ?? first, "day0");
      const lines = invoice.lines.map((line) => ({ ...line, charged_from: addDays(line.charged_from, shift), charged_to: addDays(line.charged_to, shift) }));
      invoice = {
        ...invoice,
        lines,
        elements: {
          ...invoice.elements,
          free_time_start: { ...start, value: window.start, text: window.start },
          free_time_days: { ...days, text: window.days },
          charged_dates: { ...charged, text: `${lines[0]?.charged_from ?? ""} through ${lines[lines.length - 1]?.charged_to ?? ""}` },
        },
      };
    }
    const replaced = extra.lines?.[invoice.invoice_number];
    if (replaced !== undefined) {
      const [first] = invoice.lines;
      const charged = invoice.elements.charged_dates;
      if (first === undefined || charged.state !== "present") throw new Error("the fixture has a line and prints its dates charged");
      const lines = replaced.map((item, at) => {
        const days = dayCount(item.from, item.to, "day1");
        return { ...first, id: `ln_${at + 1}`, charged_from: item.from, charged_to: item.to, days: String(days), rate: item.rate, amount: money(pennies(item.rate) * days + (item.over ?? 0) * 100) };
      });
      const total = money(lines.reduce((sum, line) => sum + pennies(line.amount), 0));
      invoice = {
        ...invoice,
        lines,
        elements: {
          ...invoice.elements,
          total_due: invoice.elements.total_due.state === "present" ? printed(invoice.elements.total_due, total) : invoice.elements.total_due,
          charged_dates: { ...charged, text: `${replaced[0]?.from ?? ""} through ${replaced[replaced.length - 1]?.to ?? ""}` },
        },
      };
    }
    if (extra.billedBefore !== undefined && invoice.invoice_number === "SYN-1001") {
      const [line] = invoice.lines;
      const { from, to, rate = "250.00" } = extra.billedBefore;
      if (line === undefined) throw new Error("the fixture has a line");
      const days = dayCount(from, to, "day1");
      const amount = `${days * Number(rate)}.00`;
      invoice = {
        ...invoice,
        lines: [{ ...line, container: extra.billedBefore.container ?? load("free_time_overbill").invoice.lines[0]?.container ?? "", charged_from: from, charged_to: to, days: String(days), rate, amount }],
        elements: {
          ...invoice.elements,
          total_due: printed(invoice.elements.total_due, amount),
          invoice_date: printed(invoice.elements.invoice_date, extra.billedBefore.date ?? "2026-02-22"),
          container_availability_date: printed(invoice.elements.container_availability_date, "2026-02-01"),
        },
      };
    }
    if (invoice.invoice_number === "SYN-1004" && extra.lineOver === true) {
      const last = invoice.lines.length - 1;
      const lines = invoice.lines.map((line, at) => (at === last ? { ...line, amount: `${Number(line.amount) + 100}.00` } : line));
      const total = `${lines.reduce((sum, line) => sum + Number(line.amount), 0)}.00`;
      invoice = { ...invoice, lines, elements: { ...invoice.elements, total_due: printed(invoice.elements.total_due, total) } };
    }
    if (invoice.invoice_number === "SYN-1004" && extra.printedTotal !== undefined) {
      invoice = { ...invoice, elements: { ...invoice.elements, total_due: printed(invoice.elements.total_due, extra.printedTotal) } };
    }
    if (invoice.invoice_number === "SYN-1005" && extra.charges !== undefined) {
      const [line] = invoice.lines;
      if (line === undefined) throw new Error("the fixture has a line");
      const due = invoice.elements.total_due;
      if (due.state !== "present") throw new Error("the fixture prints its total");
      invoice = {
        ...invoice,
        lines: extra.charges.amounts.map(({ amount, page }, at) => ({
          ...line,
          id: `ln_${at + 1}`,
          charged_from: addDays(line.charged_from, at),
          charged_to: addDays(line.charged_from, at),
          days: "1",
          rate: amount,
          amount,
          amount_page: page,
        })),
        elements: { ...invoice.elements, total_due: { ...due, text: extra.charges.total, value: extra.charges.total, page: extra.charges.totalPage } },
      };
    }
    const total = extra.totals?.[invoice.invoice_number];
    if (total !== undefined) invoice = { ...invoice, elements: { ...invoice.elements, total_due: printed(invoice.elements.total_due, total) } };
    const currency = extra.currency?.[invoice.invoice_number];
    if (currency !== undefined) invoice = { ...invoice, currency };
    if (extra.dayZero?.includes(invoice.invoice_number) === true) {
      const lines = invoice.lines.map((line) => ({ ...line, charged_from: addDays(line.charged_from, -3), charged_to: addDays(line.charged_to, -3) }));
      const days = invoice.elements.free_time_days;
      const charged = invoice.elements.charged_dates;
      if (days.state !== "present" || charged.state !== "present") throw new Error("day 0 fixture needs printed days and dates");
      const free = Number(/^\d+/.exec(days.text ?? "")?.[0] ?? "NaN");
      invoice = {
        ...invoice,
        lines,
        elements: {
          ...invoice.elements,
          free_time_days: { ...days, text: `${free - 1} days` },
          charged_dates: { ...charged, text: `${lines[0]?.charged_from ?? ""} through ${lines[lines.length - 1]?.charged_to ?? ""}` },
        },
      };
    }
    return invoice;
  };
  const invoices = loaded.map(reviewed);
  extra.seen?.(invoices);
  const parties = Object.fromEntries(invoices.map((invoice) => [invoice.invoice_number, extra.parties?.[invoice.invoice_number]?.id ?? "sample_line"]));
  const catalog = catalogFromConfig(config);
  const day1 = runRules(invoices, config, "day1", parties, [], catalog);
  const day0 = runRules(invoices, config, "day0", parties, [], catalog);
  const numberOf = (id: string) => extra.numbers?.[id] ?? id;
  // What the database holds: the run's ids stay ids, and the numbers in a finding's words are the printed ones.
  // A time limit that is not open leaves that invoice's amount at zero, as the rules run does.
  const stamped = (source: ConventionSource): ConventionSource => ({
    ...source,
    ...(extra.timeLimits === undefined ? {} : limited(source, extra.timeLimits)),
    findings: source.findings.map((finding) => ({
      ...finding,
      explain: finding.explain.replace(/SYN-\d{4}/g, numberOf),
      ...(extra.timeLimits === undefined ? {} : { timeLimit: extra.timeLimits[finding.invoiceId] ?? "open" }),
    })),
  });
  const rates = (config.contract_terms ?? []).map((term) => ({
    partyId: term.billing_party,
    bands: term.rates.filter((rate) => rate.charge === "demurrage").map((rate) => ({
      fromDay: rate.from_day,
      perDay: rate.per_day,
      ...(rate.to_day === undefined ? {} : { toDay: rate.to_day }),
    })),
  }));
  return buildReport({
    firmName: "Tidemark",
    cityState: "New Haven, CT",
    replyTo: "audits@tidemarkaudit.com",
    signerName: "Ibrahim Kebbeh",
    signerTitle: "Founder",
    customerName: "Harbor Home Goods",
    reportNumber: "TMR-2026-001",
    runId: "8f3c1a20-6b14-4d55-9c0e-1a2b3c4d5e6f",
    finishedAt: "2026-11-18T16:00:00.000Z",
    coveredAt: "2026-11-18T18:35:00.000Z",
    feeLabel: "25%",
    rates,
    day0: stamped(withOutcomes(convention(extra.otherCount === true ? day1 : day0), stored)),
    day1: stamped(withOutcomes(convention(extra.otherCount === true ? day0 : day1), stored)),
    invoices: loaded.map((entry) => {
      const source = sourceInvoice(reviewed(entry), entry.truth.billing_party);
      const party = extra.parties?.[source.id];
      return {
        ...source,
        number: numberOf(source.id),
        ...(party === undefined ? {} : { carrier: party.name, partyId: party.id }),
        ...(source.id === "SYN-1005" && extra.charges !== undefined ? { pdf: extra.charges.pdf } : {}),
        ...(extra.pdfs?.has(source.id) === true ? { pdf: extra.pdfs.get(source.id) ?? null } : {}),
      };
    }),
    ...overrides,
  });
}

function limited(source: ConventionSource, limits: Readonly<Record<string, string>>): Pick<ConventionSource, "invoices" | "total"> {
  const invoices = source.invoices.map((invoice) => (["open", "contract", undefined].includes(limits[invoice.invoiceId]) ? invoice : { ...invoice, disputable: "0.00" }));
  const currencies = [...new Set(source.total.map((total) => total.currency))];
  return {
    invoices,
    total: currencies.map((currency) => ({
      currency,
      amount: plain(sumAmounts(invoices.filter((invoice) => invoice.currency === currency && !invoice.doNotPursue).map((invoice) => invoice.disputable))),
    })),
  };
}

/** The same printed element with another value. */
function printed<T extends { state: string }>(element: T, value: string): T {
  if (element.state !== "present") throw new Error("the fixture prints this");
  return { ...element, text: value, value };
}

function withOutcomes(
  source: ConventionSource,
  stored: readonly { invoice: string; rule: string; outcome: ReportOutcome["outcome"]; missing?: string }[],
): ConventionSource {
  return {
    ...source,
    outcomes: source.outcomes.map((row) => {
      const swap = stored.find((item) => item.invoice === row.invoiceId && item.rule === row.rule);
      if (swap === undefined) return row;
      return { invoiceId: row.invoiceId, rule: row.rule, outcome: swap.outcome, ...(swap.missing === undefined ? {} : { missing: swap.missing }) };
    }),
  };
}

function convention(report: RunReport): ConventionSource {
  return {
    total: report.total_disputable,
    invoices: report.invoices.map((invoice) => ({
      invoiceId: invoice.invoice_id,
      disputable: invoice.disputable,
      currency: invoice.currency,
      doNotPursue: invoice.do_not_pursue,
      supersededBy: invoice.superseded_by,
      held: (invoice.hold?.reasons ?? []).map((reason) => holdText(reason, invoice.currency)),
    })),
    findings: report.findings.map((finding) => ({
      invoiceId: finding.invoice_id,
      rule: finding.rule,
      ...(finding.rule_set !== undefined && isRuleSetId(finding.rule_set) ? { ruleSet: ruleSetLabel(finding.rule_set) } : {}),
      citations: [...finding.citations],
      lineIds: [...finding.line_ids],
      expected: finding.expected,
      actual: finding.actual,
      amount: finding.disputable_amount,
      explain: finding.explain,
      evidence: finding.evidence.map((item) => ({ page: item.page, field: item.field })),
      // As the rules run stores it: R3's basis from the invoice's R3 outcome.
      freeTimeBasis: finding.rule === "R3" ? r3Basis(report, finding.invoice_id) : null,
      dayAmounts: finding.day_amounts ?? null,
    })),
    outcomes: report.invoices.flatMap((invoice) => invoice.outcomes.map((item) => ({
      invoiceId: invoice.invoice_id,
      rule: item.rule,
      outcome: item.outcome,
      ...(item.missing === undefined ? {} : { missing: item.missing }),
      ...(item.basis === undefined ? {} : { basis: item.basis }),
      ...(item.printed === undefined ? {} : { printed: item.printed }),
    }))),
  };
}

function r3Basis(report: RunReport, invoiceId: string): "contract" | "printed" | null {
  const basis = report.invoices.find((invoice) => invoice.invoice_id === invoiceId)?.outcomes.find((item) => item.rule === "R3")?.basis;
  return basis ?? null;
}

function sourceInvoice(invoice: RunInvoice, carrier: string): SourceInvoice {
  const file = files[invoice.invoice_number];
  if (file === undefined) throw new Error(invoice.invoice_number);
  return {
    id: invoice.invoice_number,
    number: invoice.invoice_number,
    carrier,
    container: invoice.lines[0]?.container ?? "",
    billed: moneyElement(invoice.elements.total_due),
    currency: invoice.currency,
    invoiceDate: dateElement(invoice.elements.invoice_date),
    partyId: "sample_line",
    pdf: new Uint8Array(fs.readFileSync(path.join(fixtureDir, file))),
    lines: invoice.lines.map((line) => ({
      id: line.id,
      container: line.container,
      chargedFrom: line.charged_from,
      chargedTo: line.charged_to,
      days: Number(line.days),
      rate: line.rate,
      amount: line.amount,
      charge: line.charge,
      page: line.amount_page,
    })),
  };
}

function reviewedMissing(entry: { invoice: RunInvoice; stitched: StitchedInvoice; elements: ReturnType<typeof assignPresence>; truth: FixtureTruth }): RunInvoice {
  const session = startReview({
    documentHash: "hash-missing",
    invoice: entry.stitched,
    elements: entry.elements,
    pages: entry.truth.pages,
    name: "Reviewer",
    at: "2026-11-09T21:13:00Z",
  });
  for (let page = 1; page <= entry.truth.pages; page += 1) session.acknowledge(page);
  for (const key of removed) session.confirmAbsent(key);
  session.approveLines();
  return toRun(entry.stitched, session.finish().elements);
}

function moneyElement(element: { state: string; text?: string; value?: string }): string | null {
  if (element.state !== "present") return null;
  if (element.value !== undefined && /^\d+\.\d{2}$/.test(element.value)) return element.value;
  const match = element.text?.match(/(\d+\.\d{2})/);
  return match?.[1] ?? null;
}

function dateElement(element: { state: string; text?: string; value?: string }): string | null {
  if (element.state !== "present") return null;
  const value = element.value ?? element.text ?? "";
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

function load(id: string): { invoice: RunInvoice; stitched: StitchedInvoice; elements: ReturnType<typeof assignPresence>; truth: FixtureTruth } {
  const truth = fixtureTruthSchema.parse(JSON.parse(fs.readFileSync(path.join(fixtureDir, `${id}.json`), "utf8"))) as FixtureTruth;
  const stitched = stitch(pagesFromTruth(truth));
  const elements = assignPresence(stitched, "import");
  return { invoice: toRun(stitched, elements), stitched, elements, truth };
}

function toRun(stitched: StitchedInvoice, elements: RunInvoice["elements"]): RunInvoice {
  return {
    invoice_number: stitched.invoice_number?.text ?? "",
    currency: stitched.currency?.text ?? "",
    elements,
    unresolved: stitched.unresolved,
    lines: stitched.charge_lines.map((entry) => ({
      id: entry.id,
      container: entry.container.text,
      charge: entry.charge?.text ?? "",
      charged_from: entry.charged_from?.text ?? "",
      charged_to: entry.charged_to?.text ?? "",
      days: entry.days?.text ?? "",
      rate: entry.rate?.text ?? "",
      amount: entry.amount.text,
      container_page: entry.container.page,
      from_page: entry.charged_from?.page ?? 0,
      to_page: entry.charged_to?.page ?? 0,
      days_page: entry.days?.page ?? 0,
      rate_page: entry.rate?.page ?? 0,
      amount_page: entry.amount.page,
    })),
  };
}

function pagesFromTruth(truth: FixtureTruth): PageExtraction[] {
  const buckets = new Map<number, { elements: PageExtraction["elements"]; charge_lines: PrintedChargeLine[] }>();
  for (let number = 1; number <= truth.pages; number += 1) buckets.set(number, { elements: {}, charge_lines: [] });
  for (const key of ELEMENT_KEYS) {
    const element = truth.elements[key];
    if (element.state !== "present" || element.page === null || element.text === undefined || element.text === "") continue;
    const bucket = buckets.get(element.page);
    if (bucket !== undefined) bucket.elements[key] = { text: element.text, page: element.page };
  }
  for (const entry of truth.charge_lines) {
    if (entry.placement.kind === "row") {
      buckets.get(entry.placement.page)?.charge_lines.push({
        page: entry.placement.page,
        container: entry.container,
        charge: entry.charge,
        charged_from: entry.charged_from,
        charged_to: entry.charged_to,
        days: entry.days,
        rate: entry.rate,
        amount: entry.amount,
      });
      continue;
    }
    buckets.get(entry.placement.head_page)?.charge_lines.push({
      page: entry.placement.head_page,
      container: entry.container,
      charge: entry.charge,
      charged_from: entry.charged_from,
      charged_to: entry.charged_to,
      days: entry.days,
      rate: entry.rate,
    });
    buckets.get(entry.placement.tail_page)?.charge_lines.push({ page: entry.placement.tail_page, amount: entry.amount });
  }
  return [...buckets.entries()].sort((left, right) => left[0] - right[0]).map(([number, bucket]) => {
    const value: Record<string, unknown> = { page: number, elements: bucket.elements, charge_lines: bucket.charge_lines };
    if (number === 1) {
      value.invoice_number = truth.invoice_number;
      value.billing_party = truth.billing_party;
      value.billed_party = truth.billed_party;
      value.currency = truth.currency;
    }
    return pageExtractionSchema.parse(value);
  });
}

/** PDF text with runs of spaces collapsed: monospaced tags come out of the extractor with wide gaps. */
function needle(kind: Needle["kind"], value: string): Needle {
  return { kind, value };
}

/** Test only: "150.00" as 15000, and back. Whole cents, so no fraction is ever rounded. */
function pennies(amount: string): number {
  const [whole = "0", part = ""] = amount.replace(/[$,]/g, "").split(".");
  return Number(whole) * 100 + Number(part.padEnd(2, "0").slice(0, 2));
}

function money(value: number): string {
  return `${Math.trunc(value / 100)}.${String(value % 100).padStart(2, "0")}`;
}

function squash(text: string): string {
  return text.replace(/\s+/g, " ");
}

async function pdfText(bytes: Uint8Array): Promise<string> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs") as unknown as {
    getDocument: (input: { data: Uint8Array; verbosity?: number }) => { promise: Promise<{ numPages: number; getPage: (page: number) => Promise<{ getTextContent: () => Promise<{ items: unknown[] }> }> }> };
  };
  const doc = await pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 }).promise;
  let text = "";
  for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
    const page = await doc.getPage(pageNumber);
    const content = await page.getTextContent();
    for (const item of content.items) {
      if (typeof item === "object" && item !== null && "str" in item && typeof item.str === "string") text += `${item.str} `;
    }
  }
  return text;
}

function plain(amount: string | null): string {
  return amount?.replaceAll(",", "") ?? "";
}

/** The saved harbor file stores no kinds. These report fixtures record ocean carrier explicitly. */
function recordedCarriers(config: ReturnType<typeof loadCustomerConfig>): ReturnType<typeof loadCustomerConfig> {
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

async function pdfPages(bytes: Uint8Array): Promise<number> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs") as unknown as {
    getDocument: (input: { data: Uint8Array; verbosity?: number }) => { promise: Promise<{ numPages: number }> };
  };
  return (await pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 }).promise).numPages;
}
