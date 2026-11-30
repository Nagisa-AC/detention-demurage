import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ELEMENT_KEYS } from "../elements.js";
import { findingSchema, type Finding } from "../schema.js";
import { capStoredFinding, counted, runRules, type RunInvoice, type RunLine } from "./runRules.js";
import type { CustomerConfig } from "../config.js";

const moneyText = /^\d+\.\d{2}$/;

describe("money properties", () => {
  it("keeps findings and counted amounts nonnegative and inside the printed ceilings", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 5000 }), fc.integer({ min: 0, max: 5000 }), fc.integer({ min: 1, max: 3 }), (totalCents, lineCents, count) => {
        const total = cents(totalCents);
        const lines = Array.from({ length: count }, (_, index) => charge(`ln_${index + 1}`, cents(lineCents)));
        const invoice = shell(total, lines);
        const raw = lines.map((line, index) => (index === 0 ? lineFinding(line.id, cents(lineCents + 1000)) : groupFinding(cents(lineCents * count + 500), lines.map((item) => item.id))));
        const stored = raw.flatMap((finding) => {
          const capped = capStoredFinding(invoice, finding);
          return capped === null ? [] : [capped];
        });
        for (const finding of stored) {
          expect(Number(finding.disputable_amount)).toBeGreaterThanOrEqual(0);
          expect(moneyText.test(finding.disputable_amount)).toBe(true);
          if (finding.line_ids.length === 1 && !finding.evidence.some((item) => item.field === "total_due")) {
            expect(Number(finding.disputable_amount)).toBeLessThanOrEqual(Number(cents(lineCents)) + 0.001);
          }
        }
        const amount = counted(invoice, stored);
        expect(amount.greaterThanOrEqualTo(0)).toBe(true);
        expect(amount.lessThanOrEqualTo(totalCents / 100)).toBe(true);
        expect(counted(invoice, [...stored].reverse()).equals(amount)).toBe(true);
      }),
      { numRuns: 40 },
    );
  });

  it("does not count a superseded or do-not-pursue invoice, and totals follow the eligible invoices per currency", () => {
    const usd = dated(shell("40.00", [charge("ln_1", "80.00")], "USD", "SYN-USD"), "2026-02-25");
    const eur = dated(shell("40.00", [charge("ln_1", "80.00")], "EUR", "SYN-EUR"), "2026-02-25");
    const skipped = { ...usd, invoice_number: "SYN-SKIP" };
    const replaced = { ...usd, invoice_number: "SYN-OLD" };
    const successor = { ...eur, invoice_number: "SYN-NEW" };
    const config = customer();
    const parties = {
      "SYN-USD": "sample_line",
      "SYN-EUR": "sample_line",
      "SYN-SKIP": "northbay_line",
      "SYN-OLD": "sample_line",
      "SYN-NEW": "sample_line",
    };
    const report = runRules([usd, eur, skipped, replaced, successor], config, "day1", parties, [
      { invoice_number: "SYN-NEW", reissue_of: "SYN-OLD" },
    ]);
    const eligible = report.invoices.filter((invoice) => !invoice.do_not_pursue && invoice.superseded_by === "");
    const byCurrency = new Map<string, number>();
    for (const invoice of eligible) {
      byCurrency.set(invoice.currency, (byCurrency.get(invoice.currency) ?? 0) + Number(invoice.disputable));
    }
    for (const total of report.total_disputable) {
      expect(Number(total.amount)).toBeCloseTo(byCurrency.get(total.currency) ?? 0, 2);
    }
    expect(report.invoices.find((invoice) => invoice.invoice_id === "SYN-SKIP")?.do_not_pursue).toBe(true);
    expect(report.invoices.find((invoice) => invoice.invoice_id === "SYN-OLD")?.superseded_by).toBe("SYN-NEW");
    expect(report.total_disputable.find((total) => total.currency === "USD")?.amount).not.toBeUndefined();
    const skippedAmount = Number(report.invoices.find((invoice) => invoice.invoice_id === "SYN-SKIP")?.disputable ?? "0");
    const usdTotal = Number(report.total_disputable.find((total) => total.currency === "USD")?.amount ?? "0");
    expect(usdTotal).toBeLessThan(skippedAmount + usdTotal);
  });
});

function customer(): CustomerConfig {
  return {
    id: "money",
    name: "Money",
    fee_pct: "0.25",
    billed_party_role: "direct",
    nvocc: null,
    authorization: {
      document: "auth",
      signed_on: "2024-01-01",
      valid_until: "2027-01-01",
      covers: ["sample_line", "northbay_line"],
    },
    billing_parties: { pursue: ["sample_line"], do_not_pursue: ["northbay_line"] },
    billing_party_kinds: { sample_line: "ocean_carrier", northbay_line: "ocean_carrier" },
    lookback_from: "2022-06-16",
    retention_days_after_close: 30,
    accepts_real_documents: false,
  };
}

function shell(total: string, lines: readonly RunLine[], currency = "USD", invoiceNumber = "SYN-1"): RunInvoice {
  const elements = {} as RunInvoice["elements"];
  for (const key of ELEMENT_KEYS) {
    elements[key] = { state: "present", text: "shown", value: "shown", page: 1 };
  }
  elements.total_due = { state: "present", text: total, value: total, page: 1 };
  elements.invoice_date = { state: "present", text: "2026-02-25", value: "2026-02-25", page: 1 };
  elements.applicable_rule = { state: "present", text: "Sample schedule", value: "Sample schedule", page: 1 };
  return { invoice_number: invoiceNumber, currency, elements, lines, unresolved: [] };
}

function dated(invoice: RunInvoice, iso: string): RunInvoice {
  return { ...invoice, elements: { ...invoice.elements, invoice_date: { state: "present", text: iso, value: iso, page: 1 } } };
}

function charge(id: string, amount: string): RunLine {
  return {
    id,
    container: "SLLU0000048",
    charge: "demurrage",
    charged_from: "2026-02-13",
    charged_to: "2026-02-17",
    days: "5",
    rate: "10.00",
    amount,
    container_page: 1,
    from_page: 1,
    to_page: 1,
    days_page: 1,
    rate_page: 1,
    amount_page: 1,
  };
}

function lineFinding(lineId: string, amount: string): Finding {
  return findingSchema.parse({
    rule: "R4",
    rule_version: 1,
    ground: "billing_error",
    citations: ["schedule"],
    invoice_id: "SYN-1",
    line_ids: [lineId],
    expected: "0.00",
    actual: amount,
    disputable_amount: amount,
    currency: "USD",
    evidence: [{ page: 1, field: "amount" }],
    explain: "The line amount exceeds the rate.",
  });
}

function groupFinding(amount: string, lineIds: string[]): Finding {
  return findingSchema.parse({
    rule: "R3",
    rule_version: 3,
    ground: "billing_error",
    citations: ["schedule"],
    invoice_id: "SYN-1",
    line_ids: lineIds,
    expected: "0.00",
    actual: amount,
    disputable_amount: amount,
    currency: "USD",
    evidence: [{ page: 1, field: "amount" }],
    explain: "Billed more than the schedule.",
    convention: "day1",
  });
}

function cents(value: number): string {
  return (value / 100).toFixed(2);
}
