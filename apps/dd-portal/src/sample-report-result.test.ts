import { encodeSampleSummary, readSampleSummary, type SampleSummary } from "dd-core/sample-summary";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SampleReportResult } from "./sample-report-result";

const NOTICE = "This invoice is more than 30 days old. The carrier's dispute window may have passed, and the carrier may refuse to review it.";
const ONE: SampleSummary = {
  version: 1,
  report: "TMR-2026-001",
  invoices: 2,
  withFindings: 1,
  money: [{ over: "$500.00", billed: "$3,900.00" }],
  findings: [{ invoice: "SYN-1005", title: "Math errors on a line and the total", amount: "$500.00", notice: null }],
  skipped: false,
  notAudited: null,
};

function markup(summary: SampleSummary | null): string {
  return renderToStaticMarkup(createElement(SampleReportResult, { company: "Acme Imports, Inc.", file: "TMR-2026-001.pdf", url: "blob:x", summary }));
}

function words(summary: SampleSummary | null): string {
  // Every summary shown here is one the worker could have written.
  if (summary !== null) expect(encodeSampleSummary(summary)).not.toBeNull();
  return markup(summary).replace(/<[^>]+>/g, " ").replaceAll("&#x27;", "'").replace(/\s+/g, " ").trim();
}

describe("the sample report page's result", () => {
  it("shows the result first, one line for each finding, then the buttons", () => {
    const text = words(ONE);
    expect(text).toBe(
      "Acme Imports, Inc. You may not owe $500.00 of the $3,900.00 billed. If you already paid, you may be able to get this back, but the carrier decides. 1 of 2 invoices has a finding. SYN-1005: Math errors on a line and the total $500.00 The amounts in this report are potential overcharges. Nothing has been disputed with a carrier and nothing has been recovered. Open the report Save the PDF This link is private. Please do not forward it.",
    );
    expect(words({ ...ONE, findings: ONE.findings.map((finding) => ({ ...finding, notice: NOTICE })) })).toContain(NOTICE);
  });

  it("says there is nothing to recover only when every check ran", () => {
    const none = { ...ONE, withFindings: 0, findings: [], money: [{ over: null, billed: "$3,900.00" }] };
    expect(words(none)).toContain("We found no overcharges on the 2 invoices we checked.");
    expect(words({ ...none, invoices: 1 })).toContain("We found no overcharges on the invoice we checked.");
    const skipped = words({ ...none, skipped: true });
    expect(skipped).toContain("We found no confirmed overcharge. Some checks could not run. The report lists them.");
    expect(skipped).not.toContain("We found no overcharges");
    for (const text of [words(none), skipped]) expect(text).not.toMatch(/may not owe|get this back/);
  });

  it("names a finding that has no amount, alone and beside one that has", () => {
    const open = { invoice: "SYN-1001", title: "Finding identified, amount unconfirmed", amount: null, notice: NOTICE };
    const alone = words({ ...ONE, withFindings: 0, findings: [open], money: [{ over: null, billed: "$3,900.00" }] });
    expect(alone).toContain("We found a problem on 1 invoice, but could not confirm an amount.");
    expect(alone).toContain(`SYN-1001: Finding identified, amount unconfirmed ${NOTICE}`);
    expect(alone).not.toMatch(/may not owe|get this back|no overcharge/);
    const beside = words({ ...ONE, findings: [...ONE.findings, open] });
    expect(beside).toContain("1 of 2 invoices has a finding. We found a problem on 1 more, but could not confirm an amount.");
  });

  it("gives each currency its own sentence and never adds them", () => {
    const text = words({
      ...ONE,
      withFindings: 2,
      money: [{ over: "$500.00", billed: "$3,450.00" }, { over: "EUR 1,100.00", billed: "EUR 1,100.00" }, { over: null, billed: "CAD 300.00" }],
      findings: [...ONE.findings, { invoice: "SYN-1003", title: "Invoice issued after the 30-day limit", amount: "EUR 1,100.00", notice: null }],
      invoices: 3,
    });
    expect(text).toContain("You may not owe $500.00 of the $3,450.00 billed. You may not owe EUR 1,100.00 of the EUR 1,100.00 billed. We found no confirmed overcharge in the CAD 300.00 billed.");
    expect(text).toContain("2 of 3 invoices have findings.");
    expect(text).not.toContain("1,600.00");
  });

  it("shows today's page, with only the PDF buttons, for a PDF with no summary or a damaged one", () => {
    const today = "Acme Imports, Inc. The amounts in this report are potential overcharges. Nothing has been disputed with a carrier and nothing has been recovered. Open the report Save the PDF This link is private. Please do not forward it.";
    for (const info of ["/Title <00>", "/TidemarkSummary <7b7d>", "/TidemarkSummary <zz>"]) {
      const pdf = new TextEncoder().encode(`%PDF-1.7\n1 0 obj\n<<\n${info}\n>>\nendobj\ntrailer\n<<\n/Info 1 0 R\n>>\n`);
      expect(words(readSampleSummary(pdf, "TMR-2026-001"))).toBe(today);
    }
  });

  it("shows the PDF's text as plain text, never as markup", () => {
    const html = markup({ ...ONE, findings: [{ ...ONE.findings[0]!, title: '<img src=x onerror="alert(1)">' }] });
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x");
  });
});
