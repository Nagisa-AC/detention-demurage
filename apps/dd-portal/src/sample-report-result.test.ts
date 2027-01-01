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
  money: [{ currency: "USD", over: "$500.00", billed: "$3,900.00", problem: false }],
  findings: [{ invoice: "SYN-1005", title: "Math errors on a line and the total", detail: null, amount: "$500.00", why: null, notice: null }],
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
    const none = { ...ONE, withFindings: 0, findings: [], money: [{ currency: "USD", over: null, billed: "$3,900.00", problem: false }] };
    expect(words(none)).toContain("We found no overcharges on the 2 invoices we checked.");
    expect(words({ ...none, invoices: 1 })).toContain("We found no overcharges on the invoice we checked.");
    const skipped = words({ ...none, skipped: true });
    expect(skipped).toContain("We found no confirmed overcharge. Some checks could not run. The report lists them.");
    expect(skipped).not.toContain("We found no overcharges");
    for (const text of [words(none), skipped]) expect(text).not.toMatch(/may not owe|get this back/);
  });

  it("names a finding that has no amount, alone and beside one that has", () => {
    const open = { invoice: "SYN-1001", title: "Finding identified, amount unconfirmed", detail: null, amount: null, why: "amount" as const, notice: NOTICE };
    const alone = words({ ...ONE, withFindings: 0, findings: [open], money: [{ currency: "USD", over: null, billed: "$3,900.00", problem: true }] });
    expect(alone).toContain("We found a problem on 1 invoice, but could not confirm an amount.");
    expect(alone).toContain(`SYN-1001: Finding identified, amount unconfirmed ${NOTICE}`);
    expect(alone).not.toMatch(/may not owe|get this back|no overcharge/);
    const beside = words({ ...ONE, findings: [...ONE.findings, open] });
    expect(beside).toContain("1 of 2 invoices has a finding with an amount. We found a problem on 1 more invoice, but could not confirm an amount.");
  });

  const limited = { invoice: "SYN-1004", title: "Problem found: free time. We can't pursue it, because the time limit has passed.", detail: null, amount: null, why: "limit" as const, notice: null };
  const counted = { ...limited, title: "Problem found: free time. The amount depends on how free days are counted, so it is not counted here.", why: "days" as const };

  it("never says no overcharge was found when a problem was left out", () => {
    const USD = { currency: "USD", over: null, billed: "$1,600.00", problem: true };
    const none = { ...ONE, invoices: 1, withFindings: 0, money: [USD] };
    expect(words({ ...none, findings: [limited] })).toContain("We found a problem on 1 invoice, but can't pursue it because of a time limit. SYN-1004: Problem found: free time.");
    expect(words({ ...none, findings: [counted] })).toContain("On 1 invoice, the amount depends on how free days are counted.");
    expect(words({ ...none, findings: [{ ...limited, title: "Problem found: free time.", why: "other" as const }] })).toContain("We found a problem on 1 invoice that this report does not count.");
    for (const finding of [limited, counted]) expect(words({ ...none, findings: [finding] })).not.toMatch(/no (?:confirmed )?overcharge|may not owe/);
    // Beside an amount, in the same currency and in another.
    const both = words({ ...ONE, findings: [...ONE.findings, limited], money: [{ ...ONE.money[0]!, problem: true }] });
    expect(both).toContain("1 of 2 invoices has a finding with an amount. We found a problem on 1 more invoice, but can't pursue it because of a time limit.");
    const other = words({ ...ONE, findings: [...ONE.findings, limited], money: [...ONE.money, { currency: "EUR", over: null, billed: "EUR 450.00", problem: true }] });
    expect(other).toContain("We found a problem but counted no amount in the EUR 450.00 billed.");
    expect(other).not.toContain("no confirmed overcharge");
  });

  it("does not say what was billed in a currency where an invoice shows no total", () => {
    const text = words({ ...ONE, money: [{ currency: "USD", over: "$500.00", billed: null, problem: false }, { currency: "EUR", over: null, billed: null, problem: false }] });
    expect(text).toContain("You may not owe $500.00. We found no confirmed overcharge on the EUR invoices.");
    expect(text).not.toMatch(/billed|0\.00 of|\$0\.00/);
  });

  it("names each part of an amount, and lists two invoices with the same number apart", () => {
    const text = words({
      ...ONE,
      withFindings: 2,
      findings: [
        { ...ONE.findings[0]!, invoice: "INV-7 (Cobalt Line)", title: "Charges during free time and a math error on the total", detail: "Free time $300.00, math error on the total $100.00", amount: "$400.00" },
        { ...ONE.findings[0]!, invoice: "INV-7 (Sample Line)", amount: "$100.00" },
      ],
    });
    expect(text).toContain("INV-7 (Cobalt Line): Charges during free time and a math error on the total $400.00 Free time $300.00, math error on the total $100.00");
    expect(text).toContain("INV-7 (Sample Line): Math errors on a line and the total $100.00");
  });

  it("gives each currency its own sentence and never adds them", () => {
    const text = words({
      ...ONE,
      withFindings: 2,
      money: [
        { currency: "USD", over: "$500.00", billed: "$3,450.00", problem: false },
        { currency: "EUR", over: "EUR 1,100.00", billed: "EUR 1,100.00", problem: false },
        { currency: "CAD", over: null, billed: "CAD 300.00", problem: false },
      ],
      findings: [...ONE.findings, { invoice: "SYN-1003", title: "Invoice issued after the 30-day limit", detail: null, amount: "EUR 1,100.00", why: null, notice: null }],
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
