import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadCustomerConfig, type CustomerConfig } from "../config.js";
import { catalogFromConfig } from "../contracts.js";
import { ELEMENT_KEYS } from "../elements.js";
import { findingSchema, type Finding } from "../schema.js";
import { AMOUNT_UNDETERMINED, CAP_UNAVAILABLE, NO_PRINTED_TOTAL } from "./moneyPolicy.js";
import { startReview } from "../review.js";
import type { ElementRecord } from "../schema.js";
import { capFindings, capStoredFinding, classifyPrintedTotal, counted, runRules, type RunInvoice, type RunLine } from "./runRules.js";

const harborPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../fixtures/config/harbor_home.yaml");

describe("money ceilings", () => {
  it("caps a stored line finding by the line and by the invoice total", () => {
    const invoice = shell("25.00", [charge({ amount: "80.00" })]);
    const finding = lineFinding("70.00");
    const capped = capStoredFinding(invoice, finding);
    expect(capped?.disputable_amount).toBe("25.00");
    expect(capped?.explain).toContain("8 × 10.00");
    expect(capped?.explain).toContain("The recovery amount is capped at 25.00 USD.");
    // The finding keeps its cap, but nothing is counted: the total is below the line it is about (money-v2).
    expect(counted(invoice, capped === null ? [] : [capped])).toMatchObject({ hold: { code: "short_total", total: "25.00", lines: "80.00" } });
    const priced = shell("80.00", [charge({ amount: "80.00" })]);
    expect(counted(priced, [lineFinding("70.00")]).amount.toFixed(2)).toBe("70.00");
  });

  it("caps a grouped finding by the combined lines and by the invoice total", () => {
    const lines = [charge({ id: "ln_1", amount: "30.00" }), charge({ id: "ln_2", amount: "40.00" })];
    const wide = shell("200.00", lines);
    const tight = shell("50.00", lines);
    const finding = groupFinding("80.00", ["ln_1", "ln_2"]);
    expect(capStoredFinding(wide, finding)?.disputable_amount).toBe("70.00");
    expect(capStoredFinding(tight, finding)?.disputable_amount).toBe("50.00");
  });

  it("caps an invoice-level total finding at the invoice total, not at the single line", () => {
    const invoice = shell("90.00", [charge({ amount: "40.00" })]);
    const line = lineFinding("70.00");
    const total = totalFinding("50.00", ["ln_1"]);
    expect(capStoredFinding(invoice, line)?.disputable_amount).toBe("40.00");
    expect(capStoredFinding(invoice, total)?.disputable_amount).toBe("50.00");
    expect(capStoredFinding(invoice, total)?.explain).not.toContain("capped");
  });

  it("gives a zero printed total zero disputable and defense amounts", () => {
    const invoice = dated(shell("0.00", [charge({ amount: "80.00" })]), "2026-02-25");
    for (const convention of ["day0", "day1"] as const) {
      const open = runRules([invoice], harbor(), convention, { "SYN-1": "sample_line" }, []);
      expect(open.invoices[0]?.disputable).toBe("0.00");
      expect(open.invoices[0]?.defense).toBe("0.00");
      expect(open.total_disputable).toEqual([{ currency: "USD", amount: "0.00" }]);
      expect(open.total_defense).toEqual([{ currency: "USD", amount: "0.00" }]);
      expect(open.findings.every((finding) => finding.disputable_amount === "0.00")).toBe(true);
      expect(open.findings.some((finding) => finding.explain.includes("capped at 0.00 USD"))).toBe(true);
    }
    const terminal = { ...harbor(), billing_party_kinds: { sample_line: "terminal" as const } };
    const defense = runRules([invoice], terminal, "day1", { "SYN-1": "sample_line" }, [], undefined, {
      asOf: "2030-01-01",
      defenseInvoiceIds: ["SYN-1"],
    });
    expect(defense.invoices[0]?.defense).toBe("0.00");
    expect(defense.findings.some((finding) => finding.defense_only)).toBe(true);
    expect(defense.total_defense).toEqual([{ currency: "USD", amount: "0.00" }]);
    expect(defense.total_disputable).toEqual([{ currency: "USD", amount: "0.00" }]);
  });

  it("does not let an unreadable line or a mismatched currency bypass the cap", () => {
    const invoice = shell("100.00", [charge({ amount: "10.00 EUR" })]);
    expect(capStoredFinding(invoice, lineFinding("50.00"))).toBeNull();
    expect(counted(invoice, [lineFinding("50.00")]).amount.toFixed(2)).toBe("0.00");

    const wrongTotal = shell("100.00 EUR", [charge({ amount: "80.00" })]);
    expect(classifyPrintedTotal(wrongTotal).kind).toBe("unresolved");
    expect(counted(wrongTotal, [lineFinding("50.00")]).amount.toFixed(2)).toBe("0.00");

    const negative = shell("-5.00", [charge({ amount: "80.00" })]);
    expect(classifyPrintedTotal(negative).kind).toBe("negative");
    expect(counted(negative, [lineFinding("50.00")]).amount.toFixed(2)).toBe("0.00");
  });

  it("holds an unreadable total and does not call it confirmed absent", () => {
    const invoice = dated(shell("100.00", [charge()]), "2026-02-25");
    invoice.elements.total_due = { state: "unreadable", text: "see attached", page: 1 };
    const report = runRules([invoice], harbor(), "day1", { "SYN-1": "sample_line" }, []);
    expect(report.findings).toEqual([]);
    expect(report.needs_info).toEqual([]);
    expect(report.not_evaluable.map((note) => note.missing)).toEqual([
      "The invoice total could not be read. The checks are held.",
      "The invoice total could not be read. The checks are held.",
      "The invoice total could not be read. The checks are held.",
      "The invoice total could not be read. The checks are held.",
      "The invoice total could not be read. The checks are held.",
    ]);
    expect(JSON.stringify(report)).not.toContain("confirmed absent");
    expect(report.total_disputable).toEqual([{ currency: "USD", amount: "0.00" }]);
  });

  it("marks the rule not evaluable when its finding cannot be capped", () => {
    const invoice = dated(
      shell("5000.00", [
        charge({ id: "ln_1", charged_from: "2026-02-13", charged_to: "2026-02-20", days: "8", rate: "200.00", amount: "2000.00" }),
        charge({ id: "ln_2", charged_from: "2026-02-21", charged_to: "2026-02-22", days: "2", rate: "200.00", amount: "-1.00" }),
      ]),
      "2026-02-25",
    );
    invoice.elements.container_availability_date = { state: "present", text: "2026-02-10", value: "2026-02-10", page: 1 };
    const report = runRules([invoice], harbor(), "day1", { "SYN-1": "sample_line" }, [], catalogFromConfig(harbor()));
    expect(report.findings.some((finding) => finding.rule === "R3")).toBe(false);
    expect(report.invoices[0]?.outcomes.find((item) => item.rule === "R3")).toMatchObject({
      outcome: "not_evaluable",
      missing: CAP_UNAVAILABLE,
    });
    expect(report.not_evaluable).toContainEqual({ invoice_id: "SYN-1", rule: "R3", missing: CAP_UNAVAILABLE });
  });

  it("leaves a visible reason when a manual finding cannot be capped", () => {
    const invoice = shell("100.00", [charge({ amount: "10.00 EUR" })]);
    const manual = findingSchema.parse({
      rule: "manual",
      rule_version: 1,
      ground: "billing_error",
      citations: ["schedule"],
      invoice_id: "SYN-1",
      line_ids: ["ln_1"],
      expected: "0.00",
      actual: "40.00",
      disputable_amount: "40.00",
      currency: "USD",
      evidence: [{ page: 1, field: "amount" }],
      explain: "Staff entered this.",
    });
    const result = capFindings(new Map([[invoice.invoice_number, invoice]]), [manual]);
    expect(result.kept).toEqual([]);
    expect(result.dropped).toEqual([{ invoice_id: "SYN-1", rule: "manual", missing: CAP_UNAVAILABLE }]);
  });

  it("stores no money for a confirmed-absent total, even when the duplicate would otherwise be valid", () => {
    const line = charge({
      container: "SLLU0000099",
      charged_from: "2026-03-01",
      charged_to: "2026-03-10",
      days: "10",
      rate: "200.00",
      amount: "2000.00",
    });
    const early = named(absentTotal(dated(shell("5000.00", [{ ...line, id: "ln_a" }]), "2026-03-01")), "SYN-A");
    const late = named(absentTotal(dated(shell("5000.00", [{ ...line, id: "ln_b" }]), "2026-03-20")), "SYN-B");
    const terminal = { ...harbor(), billing_party_kinds: { sample_line: "terminal" as const } };
    const report = runRules([early, late], terminal, "day1", { "SYN-A": "sample_line", "SYN-B": "sample_line" }, [], catalogFromConfig(terminal), {
      asOf: "2030-01-01",
      defenseInvoiceIds: ["SYN-A", "SYN-B"],
    });
    expect(report.findings).toEqual([]);
    expect(report.invoices.map((invoice) => invoice.disputable)).toEqual(["0.00", "0.00"]);
    expect(report.invoices.map((invoice) => invoice.defense)).toEqual(["0.00", "0.00"]);
    expect(report.total_disputable).toEqual([{ currency: "USD", amount: "0.00" }]);
    expect(report.total_defense).toEqual([{ currency: "USD", amount: "0.00" }]);
    expect(report.needs_info).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ invoice_id: "SYN-B", rule: "R1", missing: expect.stringContaining(`Confirmed absent:`) }),
      ]),
    );
    const reason = report.needs_info.find((note) => note.invoice_id === "SYN-B" && note.rule === "R1")?.missing ?? "";
    expect(reason).toContain(AMOUNT_UNDETERMINED);
    expect(report.not_evaluable).toContainEqual({ invoice_id: "SYN-B", rule: "R5", missing: NO_PRINTED_TOTAL });
    expect(report.findings.some((finding) => finding.disputable_amount === "0.00")).toBe(false);
  });

  it("stores no money for a confirmed-absent total, even when free time was overbilled", () => {
    const invoice = named(
      absentTotal(
        dated(
          shell("1600.00", [
            charge({
              charged_from: "2026-02-13",
              charged_to: "2026-02-20",
              days: "8",
              rate: "200.00",
              amount: "1600.00",
            }),
          ]),
          "2026-02-25",
        ),
      ),
      "SYN-1",
    );
    invoice.elements.container_availability_date = { state: "present", text: "2026-02-10", value: "2026-02-10", page: 1 };
    const terminal = { ...harbor(), billing_party_kinds: { sample_line: "terminal" as const } };
    const report = runRules([invoice], terminal, "day1", { "SYN-1": "sample_line" }, [], catalogFromConfig(terminal), {
      asOf: "2030-01-01",
      defenseInvoiceIds: ["SYN-1"],
    });
    expect(report.findings).toEqual([]);
    expect(report.invoices[0]?.disputable).toBe("0.00");
    expect(report.invoices[0]?.defense).toBe("0.00");
    expect(report.total_disputable).toEqual([{ currency: "USD", amount: "0.00" }]);
    expect(report.total_defense).toEqual([{ currency: "USD", amount: "0.00" }]);
    const reason = report.needs_info.find((note) => note.rule === "R1")?.missing ?? "";
    expect(reason).toContain("Confirmed absent:");
    expect(reason).toContain(AMOUNT_UNDETERMINED);
    expect(report.not_evaluable).toContainEqual({ invoice_id: "SYN-1", rule: "R3", missing: NO_PRINTED_TOTAL });
    expect(JSON.stringify(report.findings)).not.toContain("0.00");
  });

  it("refuses to cap a finding when the printed total is unreadable, negative, or absent", () => {
    const finding = lineFinding("40.00");
    const unreadable = shell("100.00", [charge()]);
    unreadable.elements.total_due = { state: "unreadable", text: "see attached", page: 1 };
    const negative = shell("-5.00", [charge()]);
    const absent = absentTotal(shell("100.00", [charge()]));
    expect(capStoredFinding(unreadable, finding)).toBeNull();
    expect(capStoredFinding(negative, finding)).toBeNull();
    expect(capStoredFinding(absent, finding)).toBeNull();
    expect(counted(unreadable, [finding]).amount.toFixed(2)).toBe("0.00");
    expect(counted(negative, [finding]).amount.toFixed(2)).toBe("0.00");
    expect(counted(absent, [finding]).amount.toFixed(2)).toBe("0.00");
  });

  it("keeps the counted amount when findings are reordered", () => {
    const invoice = shell("500.00", [charge({ amount: "80.00" }), charge({ id: "ln_2", amount: "40.00" })]);
    const findings = [lineFinding("30.00"), groupFinding("90.00", ["ln_1", "ln_2"]), totalFinding("20.00", ["ln_1", "ln_2"])];
    const forward = counted(invoice, findings).amount.toFixed(2);
    expect(counted(invoice, [...findings].reverse()).amount.toFixed(2)).toBe(forward);
    expect(Number(forward)).toBeGreaterThanOrEqual(0);
    expect(Number(forward)).toBeLessThanOrEqual(500);
  });
});

function harbor(): CustomerConfig {
  const config = structuredClone(loadCustomerConfig(harborPath));
  return { ...config, billing_party_kinds: { sample_line: "ocean_carrier" } };
}

function shell(total: string, lines: readonly RunLine[]): RunInvoice {
  const elements = {} as RunInvoice["elements"];
  for (const key of ELEMENT_KEYS) {
    elements[key] = { state: "present", text: "shown", value: "shown", page: 1 };
  }
  elements.total_due = { state: "present", text: total, value: total, page: 1 };
  elements.invoice_date = { state: "present", text: "2026-02-25", value: "2026-02-25", page: 1 };
  elements.applicable_rule = { state: "present", text: "Sample schedule", value: "Sample schedule", page: 1 };
  return { invoice_number: "SYN-1", currency: "USD", elements, lines, unresolved: [] };
}

function named(invoice: RunInvoice, invoiceNumber: string): RunInvoice {
  return { ...invoice, invoice_number: invoiceNumber };
}

function absentTotal(invoice: RunInvoice): RunInvoice {
  const session = startReview({
    documentHash: "hash-absent",
    pages: 1,
    name: "Reviewer",
    at: "2026-11-09T21:13:00Z",
    invoice: { elements: {}, conflicts: [], header_conflicts: [], charge_lines: [], unresolved: [] },
    elements: { ...invoice.elements, total_due: { state: "suggested_absent", page: null } } as ElementRecord,
  });
  session.acknowledge(1);
  session.confirmAbsent("total_due");
  return { ...invoice, elements: session.view().elements };
}

function dated(invoice: RunInvoice, iso: string): RunInvoice {
  return {
    ...invoice,
    elements: { ...invoice.elements, invoice_date: { state: "present", text: iso, value: iso, page: 1 } },
  };
}

function charge(overrides: Partial<RunLine> = {}): RunLine {
  return {
    id: "ln_1",
    container: "SLLU0000048",
    charge: "demurrage",
    charged_from: "2026-02-13",
    charged_to: "2026-02-17",
    days: "5",
    rate: "10.00",
    amount: "80.00",
    container_page: 1,
    from_page: 1,
    to_page: 1,
    days_page: 1,
    rate_page: 1,
    amount_page: 1,
    ...overrides,
  };
}

function lineFinding(amount: string): Finding {
  return findingSchema.parse({
    rule: "R4",
    rule_version: 1,
    ground: "billing_error",
    citations: ["schedule"],
    invoice_id: "SYN-1",
    line_ids: ["ln_1"],
    expected: "50.00 USD",
    actual: "80.00 USD",
    disputable_amount: amount,
    currency: "USD",
    evidence: [{ page: 1, field: "amount" }],
    explain: "2026-02-13 through 2026-02-17 is 5 days. 8 × 10.00 USD is 50.00 USD. The line amount is 80.00 USD.",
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
    expected: "10.00 USD",
    actual: "80.00 USD",
    disputable_amount: amount,
    currency: "USD",
    evidence: [{ page: 1, field: "amount" }],
    explain: "Billed more than the free-time schedule.",
    convention: "day1",
  });
}

function totalFinding(amount: string, lineIds: string[]): Finding {
  return findingSchema.parse({
    rule: "R4",
    rule_version: 1,
    ground: "billing_error",
    citations: ["schedule"],
    invoice_id: "SYN-1",
    line_ids: lineIds,
    expected: "40.00 USD",
    actual: "90.00 USD",
    disputable_amount: amount,
    currency: "USD",
    evidence: [{ page: 1, field: "total_due" }],
    explain: "The charge lines sum to 40.00 USD. The invoice total is 90.00 USD.",
  });
}
