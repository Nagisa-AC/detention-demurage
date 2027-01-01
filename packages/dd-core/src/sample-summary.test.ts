import { describe, expect, it } from "vitest";
import { decodeSampleSummary, encodeSampleSummary, readSampleSummary, SAMPLE_SUMMARY_KEY, type SampleSummary } from "./sample-summary.js";

const GOOD: SampleSummary = {
  version: 1,
  report: "TMR-2026-001",
  invoices: 3,
  withFindings: 2,
  money: [
    { currency: "USD", over: "$500.00", billed: "$3,900.00", problem: true },
    { currency: "EUR", over: "EUR 1,100.00", billed: "EUR 1,100.00", problem: false },
  ],
  findings: [
    { invoice: "SYN-1005", title: "Math errors on a line and the total", detail: null, amount: "$500.00", why: null, notice: null },
    { invoice: "SYN-1003", title: "Invoice issued after the 30-day limit", detail: "Issued late", amount: "EUR 1,100.00", why: null, notice: "Old." },
    { invoice: "SYN-1001", title: "Finding identified, amount unconfirmed", detail: null, amount: null, why: "amount", notice: null },
  ],
  skipped: false,
  notAudited: null,
};

const hexOf = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("hex");
const pdfWith = (info: string, extra = "") =>
  new TextEncoder().encode(`%PDF-1.7\n${extra}1 0 obj\n<<\n${info}\n>>\nendobj\n\nxref\n0 2\ntrailer\n<<\n/Size 2\n/Info 1 0 R\n>>\n\nstartxref\n9\n%%EOF`);

describe("the sample report's own result", () => {
  it("reads back exactly what was written, with any characters in the text", () => {
    const odd = { ...GOOD, findings: GOOD.findings.map((finding) => ({ ...finding, title: `${finding.title} <b>é ✓</b> ) > endobj` })) };
    const hex = encodeSampleSummary(odd);
    expect(decodeSampleSummary(hex ?? "")).toEqual(odd);
    expect(readSampleSummary(pdfWith(`/${SAMPLE_SUMMARY_KEY} <${hex ?? ""}>`), "TMR-2026-001")).toEqual(odd);
  });

  it("gives nothing for a missing, damaged or doubled summary, or another report's", () => {
    const hex = encodeSampleSummary(GOOD) ?? "";
    const entry = `/${SAMPLE_SUMMARY_KEY} <${hex}>`;
    expect(readSampleSummary(pdfWith("/Title <00>"), GOOD.report)).toBeNull();
    expect(readSampleSummary(pdfWith(`/${SAMPLE_SUMMARY_KEY} <${hex.slice(0, -2)}>`), GOOD.report)).toBeNull();
    expect(readSampleSummary(pdfWith(`/${SAMPLE_SUMMARY_KEY} <zz>`), GOOD.report)).toBeNull();
    expect(readSampleSummary(pdfWith(`${entry}\n${entry}`), GOOD.report)).toBeNull();
    expect(readSampleSummary(pdfWith(entry), "TMR-2026-002")).toBeNull();
    // Only the document information counts, not the same words elsewhere in the file.
    expect(readSampleSummary(pdfWith("/Title <00>", `7 0 obj\n<<\n${entry}\n>>\nendobj\n`), GOOD.report)).toBeNull();
    expect(readSampleSummary(new Uint8Array(), GOOD.report)).toBeNull();
    expect(readSampleSummary(new TextEncoder().encode("%PDF-1.7 nothing here"), GOOD.report)).toBeNull();
  });

  it("keeps a total that is not shown apart from zero, and takes an amount beside it", () => {
    const unknown: SampleSummary = { ...GOOD, money: [{ currency: "USD", over: "$500.00", billed: null, problem: true }, { currency: "EUR", over: "EUR 1,100.00", billed: null, problem: false }] };
    expect(decodeSampleSummary(encodeSampleSummary(unknown) ?? "")).toEqual(unknown);
  });

  it("gives nothing when its numbers do not agree with each other, and is never written that way", () => {
    const bad: unknown[] = [
      { ...GOOD, version: 2 },
      { ...GOOD, money: [{ ...GOOD.money[0], over: "$600.00" }, GOOD.money[1]] },
      { ...GOOD, money: [{ ...GOOD.money[0], billed: "$400.00" }, GOOD.money[1]] },
      { ...GOOD, money: [{ ...GOOD.money[0], over: null }, GOOD.money[1]] },
      { ...GOOD, money: [{ ...GOOD.money[0], currency: "EUR" }, GOOD.money[1]] },
      { ...GOOD, money: [{ over: "$500.00", billed: "$3,900.00" }, GOOD.money[1]] },
      { ...GOOD, findings: GOOD.findings.map((finding) => ({ ...finding, why: null })) },
      { ...GOOD, findings: GOOD.findings.map((finding) => ({ ...finding, why: "limit" })) },
      { ...GOOD, findings: GOOD.findings.map((finding) => (finding.why === null ? finding : { ...finding, why: "later" })) },
      { ...GOOD, money: [GOOD.money[0], GOOD.money[0]] },
      { ...GOOD, money: [{ ...GOOD.money[0], over: "EUR 500.00" }, GOOD.money[1]] },
      { ...GOOD, money: [{ ...GOOD.money[0], over: "500.00", billed: "3900.00" }, GOOD.money[1]] },
      { ...GOOD, money: "$500.00" },
      { ...GOOD, withFindings: 3 },
      { ...GOOD, invoices: 2 },
      { ...GOOD, invoices: 2.5 },
      { ...GOOD, findings: [{ invoice: "", title: "x", detail: null, amount: null, why: "amount", notice: null }] },
      { ...GOOD, skipped: "no" },
      null,
      [],
    ];
    for (const value of bad) {
      expect(decodeSampleSummary(hexOf(value)), JSON.stringify(value)).toBeNull();
      if (value !== null) expect(encodeSampleSummary(value as SampleSummary)).toBeNull();
    }
    expect(decodeSampleSummary(hexOf(GOOD))).toEqual(GOOD);
  });
});
