import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Decimal } from "decimal.js";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { loadCustomerConfig, type CustomerConfig } from "../config.js";
import { catalogFromConfig } from "../contracts.js";
import { ELEMENT_KEYS, type ElementKey } from "../elements.js";
import { addDays, dayCount } from "../normalize/dates.js";
import { confirmedAbsentFromStore, type ConfirmedAbsent } from "../review.js";
import type { ElementValue, Finding } from "../schema.js";
import { counted, countedV1, holdText, runRules, type RunInvoice, type RunLine, type RunReport } from "./runRules.js";

/**
 * money-v2, through the real checks: the invoices below are judged by runRules, so the days R3 and R5 record are
 * the rules' own. Everything is a version of SYN-1004: available February 10, five free days, 150.00 for the first
 * four chargeable days and 250.00 after, billed February 13 to 20.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const fixture = JSON.parse(fs.readFileSync(path.join(root, "fixtures/synthetic/free_time_overbill.json"), "utf8")) as { elements: Record<ElementKey, ElementValue> };
const contract: CustomerConfig = {
  ...loadCustomerConfig(path.join(root, "fixtures/config/harbor_home.yaml")),
  billing_party_kinds: { sample_line: "ocean_carrier" },
};
const noContract: CustomerConfig = { ...contract, contract_terms: [] };

type Convention = "day0" | "day1";
/** from, to, rate, and the printed amount when it is not days at the rate. */
type Billed = [from: string, to: string, rate: string, amount?: string | undefined, container?: string];

const STANDARD: Billed[] = [["2026-02-13", "2026-02-16", "150.00"], ["2026-02-17", "2026-02-20", "250.00"]];
const ONE_LINE_OVER: Billed[] = [["2026-02-13", "2026-02-16", "150.00"], ["2026-02-17", "2026-02-20", "250.00", "1100.00"]];

describe("money-v2: each wrongly charged day once", () => {
  const cases: { name: string; lines?: Billed[]; earlier: Billed[][]; findings: Record<Convention, string>; amount: Record<Convention, string> }[] = [
    { name: "separate days", earlier: [[["2026-02-19", "2026-02-20", "250.00"]]], findings: { day1: "R3 500.00, R5 500.00", day0: "R3 750.00, R5 500.00" }, amount: { day1: "1000.00", day0: "1150.00" } },
    { name: "a tier shift", earlier: [[["2026-02-17", "2026-02-18", "250.00"]]], findings: { day1: "R3 500.00, R5 500.00", day0: "R3 750.00, R5 500.00" }, amount: { day1: "800.00", day0: "1050.00" } },
    { name: "partly shared days", earlier: [[["2026-02-14", "2026-02-15", "150.00"]]], findings: { day1: "R3 500.00, R5 300.00", day0: "R3 750.00, R5 300.00" }, amount: { day1: "650.00", day0: "750.00" } },
    { name: "fully shared days", earlier: [[["2026-02-13", "2026-02-14", "150.00"]]], findings: { day1: "R3 500.00, R5 300.00", day0: "R3 750.00, R5 300.00" }, amount: { day1: "500.00", day0: "750.00" } },
    {
      name: "two earlier invoices that share February 18",
      earlier: [[["2026-02-17", "2026-02-18", "250.00"]], [["2026-02-18", "2026-02-19", "250.00"]]],
      findings: { day1: "R3 500.00, R5 750.00", day0: "R3 750.00, R5 750.00" },
      amount: { day1: "1050.00", day0: "1200.00" },
    },
    { name: "the whole invoice billed before", earlier: [STANDARD], findings: { day1: "R3 500.00, R5 600.00, R5 1000.00", day0: "R3 750.00, R5 600.00, R5 1000.00" }, amount: { day1: "1600.00", day0: "1600.00" } },
    { name: "R3 with R4", lines: ONE_LINE_OVER, earlier: [], findings: { day1: "R3 600.00, R4 100.00", day0: "R3 850.00, R4 100.00" }, amount: { day1: "600.00", day0: "850.00" } },
    {
      name: "R3, R4 and R5",
      lines: ONE_LINE_OVER,
      earlier: [[["2026-02-15", "2026-02-16", "150.00"]]],
      findings: { day1: "R3 600.00, R4 100.00, R5 300.00", day0: "R3 850.00, R4 100.00, R5 300.00" },
      amount: { day1: "900.00", day0: "1000.00" },
    },
    {
      name: "a contract price above the billed price: more than the findings added up",
      lines: [["2026-02-13", "2026-02-16", "300.00"], ["2026-02-17", "2026-02-20", "200.00"]],
      earlier: [[["2026-02-19", "2026-02-20", "200.00"]]],
      findings: { day1: "R3 900.00, R5 400.00", day0: "R3 1150.00, R5 400.00" },
      amount: { day1: "1400.00", day0: "1550.00" },
    },
  ];

  for (const item of cases) {
    for (const convention of ["day1", "day0"] as const) {
      it(`${item.name}, ${convention}`, () => {
        const report = check(target(item.lines ?? STANDARD), item.earlier, convention);
        expect(summary(report)).toBe(item.findings[convention]);
        expect(rowOf(report)).toMatchObject({ disputable: item.amount[convention], hold: null });
      });
    }
  }

  it("gives the same amount from the free time and tiers printed on the invoice, in either count", () => {
    for (const convention of ["day1", "day0"] as const) {
      const report = check(target(STANDARD), [[["2026-02-19", "2026-02-20", "250.00"]]], convention, noContract);
      expect(rowOf(report)).toMatchObject({ disputable: "1000.00", hold: null });
    }
  });

  it("does not claim a doubtful day twice: printed free time covers February 14 only", () => {
    const invoice = target(STANDARD, undefined, {
      free_time_start: present("2026-02-13"),
      free_time_end: present("2026-02-14"),
      free_time_days: { state: "present", text: "1 day", page: 1 },
    });
    const report = check(invoice, [[["2026-02-13", "2026-02-14", "150.00"]]], "day1", noContract);
    expect(summary(report)).toBe("R3 150.00, R5 300.00");
    expect(rowOf(report)?.disputable).toBe("300.00");
  });

  it("counts R4 and R5 on two containers line by line, as before", () => {
    const report = check(
      target([["2026-02-17", "2026-02-20", "250.00", "1100.00"], ["2026-02-17", "2026-02-20", "250.00", undefined, "SLLU0000099"]]),
      [[["2026-02-19", "2026-02-20", "250.00", undefined, "SLLU0000099"]]],
      "day1",
    );
    expect(summary(report)).toBe("R4 100.00, R5 500.00");
    expect(rowOf(report)?.disputable).toBe("600.00");
  });

  it("counts only the findings passed in: one left out of the email adds nothing", () => {
    const invoice = target(STANDARD);
    const own = findingsOf(check(invoice, [[["2026-02-19", "2026-02-20", "250.00"]]], "day1"));
    expect(counted(invoice, own).amount.toFixed(2)).toBe("1000.00");
    expect(counted(invoice, own.filter((finding) => finding.rule === "R3")).amount.toFixed(2)).toBe("500.00");
    expect(counted(invoice, own.filter((finding) => finding.rule === "R5")).amount.toFixed(2)).toBe("500.00");
  });

  it("says which days it added and at what amount", () => {
    const invoice = target(STANDARD);
    const { parts } = counted(invoice, findingsOf(check(invoice, [[["2026-02-17", "2026-02-18", "250.00"]]], "day1")));
    expect(parts).toEqual({
      free_time: "500.00",
      overlap_days: [{ day: "2026-02-17", amount: "150.00" }, { day: "2026-02-18", amount: "150.00" }],
      line_findings: "500.00",
      used_line_findings: false,
      total_mismatch: "0.00",
    });
  });
});

describe("money-v2: the price of every day", () => {
  const days = Array.from({ length: 8 }, (_, index) => `2026-02-${13 + index}`);
  const owedOf = (report: RunReport) => findingsOf(report).find((item) => item.rule === "R3")?.day_amounts;
  const priced = (prices: readonly string[]) => days.map((day, index) => ({ day, amount: prices[index] }));

  it("records what the contract charges for each day, in both counts", () => {
    // Day 1: free through February 14, 150.00 through February 18, then 250.00. Day 0 is one day later.
    expect(owedOf(check(target(STANDARD), [], "day1"))).toEqual(priced(["0.00", "0.00", "150.00", "150.00", "150.00", "150.00", "250.00", "250.00"]));
    expect(owedOf(check(target(STANDARD), [], "day0"))).toEqual(priced(["0.00", "0.00", "0.00", "150.00", "150.00", "150.00", "150.00", "250.00"]));
  });

  it("records what the tiers printed on the invoice charge for each day, in both counts", () => {
    for (const convention of ["day1", "day0"] as const) {
      expect(owedOf(check(target(STANDARD), [], convention, noContract)), convention).toEqual(
        priced(["0.00", "0.00", "150.00", "150.00", "150.00", "150.00", "250.00", "250.00"]),
      );
    }
  });

  it("asks for a different amount when the right totals sit on the wrong days, so the days above matter", () => {
    const invoice = target(STANDARD);
    const own = findingsOf(check(invoice, [[["2026-02-19", "2026-02-20", "250.00"]]], "day1"));
    const other: Record<string, string> = { "2026-02-17": "250.00", "2026-02-18": "250.00", "2026-02-19": "150.00", "2026-02-20": "150.00" };
    const swapped = own.map((item) =>
      item.rule === "R3" ? { ...item, day_amounts: (item.day_amounts ?? []).map((entry) => ({ ...entry, amount: other[entry.day] ?? entry.amount })) } : item,
    );
    expect(swapped.map((item) => item.disputable_amount)).toEqual(own.map((item) => item.disputable_amount));
    expect(counted(invoice, own)).toMatchObject({ hold: null });
    expect(counted(invoice, own).amount.toFixed(2)).toBe("1000.00");
    // The days still add up to the finding's 500.00, so only the price of each day can tell them apart.
    expect(counted(invoice, swapped)).toMatchObject({ hold: null });
    expect(counted(invoice, swapped).amount.toFixed(2)).toBe("800.00");
  });

  it("names, for each overlapping day, an earlier invoice that billed it", () => {
    const report = check(target(STANDARD), [[["2026-02-17", "2026-02-18", "250.00"]], [["2026-02-18", "2026-02-19", "250.00"]]], "day1");
    expect(findingsOf(report).find((item) => item.rule === "R5")?.day_amounts).toEqual([
      { day: "2026-02-17", amount: "250.00", earlier_invoice_id: "EARLIER-1" },
      { day: "2026-02-18", amount: "250.00", earlier_invoice_id: "EARLIER-1" },
      { day: "2026-02-19", amount: "250.00", earlier_invoice_id: "EARLIER-2" },
    ]);
  });
});

describe("money-v2: held when the amount can't be proven", () => {
  it("an overlap whose line is not days at its rate, on either side, names the earlier invoice", () => {
    const overbilled = check(target(ONE_LINE_OVER), [[["2026-02-19", "2026-02-20", "250.00"]]], "day1");
    const earlierInexact = check(target(STANDARD), [[["2026-02-19", "2026-02-20", "250.00", "450.00"]]], "day1");
    for (const report of [overbilled, earlierInexact]) {
      expect(rowOf(report)).toMatchObject({ disputable: "0.00", hold: { reasons: [{ code: "overlap_amount", invoices: ["EARLIER-1"] }] } });
      expect(report.invoices.find((row) => row.invoice_id === "EARLIER-1")?.hold).toBeNull();
      expect(report.total_disputable).toEqual([{ currency: "USD", amount: "0.00" }]);
    }
  });

  it("two invoices with the same date that bill the same days are both held, each naming the other", () => {
    const twin = invoiceOf("TWIN", "2026-02-25", [["2026-02-19", "2026-02-20", "250.00"]]);
    const report = run([target(STANDARD), twin], "day1", contract);
    expect(rowOf(report)?.hold?.reasons).toEqual([{ code: "overlap_same_date", invoices: ["TWIN"] }]);
    expect(report.invoices.find((row) => row.invoice_id === "TWIN")?.hold?.reasons).toEqual([{ code: "overlap_same_date", invoices: ["SYN-1004"] }]);
    expect(report.not_evaluable.find((note) => note.invoice_id === "SYN-1004" && note.rule === "R5")?.missing).toContain("same date");
  });

  it("a printed total below the lines is held with R3, R4 or R5 alone, and with R3 and R5", () => {
    const overlap: Billed[][] = [[["2026-02-19", "2026-02-20", "250.00"]]];
    const box: Billed = ["2026-02-17", "2026-02-20", "250.00"];
    const otherBox: Billed = ["2026-02-17", "2026-02-20", "250.00", undefined, "SLLU0000099"];
    const held = [
      { rules: "R3", report: check(target(STANDARD, "1100.00"), [], "day1") },
      { rules: "R3,R5", report: check(target(STANDARD, "1100.00"), overlap, "day1") },
      // Two containers, so R3 can't run.
      { rules: "R4", report: check(target([["2026-02-17", "2026-02-20", "250.00", "1100.00"], otherBox], "2000.00"), [], "day1") },
      { rules: "R5", report: check(target([box, otherBox], "1500.00"), overlap, "day1") },
    ];
    for (const { rules, report } of held) {
      expect([...new Set(findingsOf(report).map((finding) => finding.rule))].join(), rules).toBe(rules);
      expect(rowOf(report)?.disputable, rules).toBe("0.00");
      expect(rowOf(report)?.hold?.reasons.map((reason) => reason.code), rules).toEqual(["short_total"]);
    }
    expect(rowOf(held[0]!.report)?.hold).toEqual({ reasons: [{ code: "short_total", total: "1100.00", lines: "1600.00" }], ceiling: "0.00" });
  });

  it("the same short total with only R1 or only R2 is unchanged", () => {
    const invoice = target(STANDARD, "1100.00");
    for (const rule of ["R1", "R2"] as const) {
      const whole = finding(rule, "1100.00", ["ln_1", "ln_2"]);
      expect(counted(invoice, [whole])).toMatchObject({ hold: null });
      expect(counted(invoice, [whole]).amount.toFixed(2)).toBe("1100.00");
      expect(countedV1(invoice, [whole]).toFixed(2)).toBe("1100.00");
      expect(counted(invoice, [whole, finding("R4", "10.00", ["ln_1"])]).hold?.code).toBe("short_total");
    }
  });

  it("keeps R1's whole-invoice amount as the ceiling once the findings behind a short total are gone", () => {
    const report = check(target(STANDARD, "1100.00", { bl_number: confirmedAbsentFromStore() }), [], "day1");
    expect(summary(report)).toBe("R1 1100.00, R3 500.00");
    expect(rowOf(report)).toMatchObject({ disputable: "0.00", hold: { reasons: [{ code: "short_total" }], ceiling: "1100.00" } });
  });

  it("a total equal to or above the lines is not held, and a line below zero would lower the sum (none can be stored today)", () => {
    expect(rowOf(check(target(STANDARD, "1600.00"), [], "day1"))).toMatchObject({ disputable: "500.00", hold: null });
    expect(rowOf(check(target(STANDARD, "1700.00"), [], "day1"))).toMatchObject({ disputable: "600.00", hold: null });
    const credited = { ...target(STANDARD, "1500.00") };
    const lines = [...credited.lines, { ...credited.lines[0]!, id: "ln_credit", amount: "-100.00" }];
    expect(counted({ ...credited, lines }, [finding("R4", "10.00", ["ln_1"])]).hold).toBeNull();
    expect(counted(credited, [finding("R4", "10.00", ["ln_1"])]).hold?.code).toBe("short_total");
  });

  it("R3 with R5 and no usable day record is held, never counted short", () => {
    const invoice = target(STANDARD);
    const own = findingsOf(check(invoice, [[["2026-02-19", "2026-02-20", "250.00"]]], "day1"));
    const strip = (rule: string) => own.map((item) => (item.rule === rule ? { ...item, day_amounts: null } : item));
    const gap = own.map((item) => (item.rule === "R3" ? { ...item, day_amounts: (item.day_amounts ?? []).filter((day) => day.day !== "2026-02-20") } : item));
    for (const findings of [strip("R3"), strip("R5"), gap]) {
      expect(counted(invoice, findings).hold).toEqual({ code: "day_records" });
      expect(counted(invoice, findings).amount.toFixed(2)).toBe("0.00");
    }
  });

  it("R3 alone, R5 alone or both with day records that do not prove the amount are held; money-v1 is as it was", () => {
    const invoice = target(STANDARD);
    const own = findingsOf(check(invoice, [[["2026-02-19", "2026-02-20", "250.00"]]], "day1"));
    type Days = NonNullable<Finding["day_amounts"]>;
    const broken: { name: string; change: (days: Days) => Days | null }[] = [
      { name: "missing", change: () => null },
      { name: "empty", change: () => [] },
      { name: "a day left out", change: (days) => days.slice(0, -1) },
      { name: "a day twice", change: (days) => [...days, days[days.length - 1]!] },
      { name: "a day twice in place of another", change: (days) => [...days.slice(0, -1), days[days.length - 2]!] },
      { name: "a wrong amount", change: (days) => days.map((item, index) => (index === days.length - 1 ? { ...item, amount: "249.99" } : item)) },
      { name: "a day outside the lines", change: (days) => days.map((item, index) => (index === days.length - 1 ? { ...item, day: "2026-02-21" } : item)) },
    ];
    for (const rule of ["R3", "R5"] as const) {
      for (const { name, change } of broken) {
        const findings = own.map((item) => (item.rule === rule ? { ...item, day_amounts: change(item.day_amounts ?? []) } : item));
        const alone = findings.filter((item) => item.rule === rule);
        for (const list of [alone, findings]) {
          expect(counted(invoice, list).hold, `${rule} ${name}`).toEqual({ code: "day_records" });
          expect(counted(invoice, list).amount.toFixed(2), `${rule} ${name}`).toBe("0.00");
          expect(countedV1(invoice, list).toFixed(2), `${rule} ${name}`).toBe("500.00");
        }
      }
    }
    const unnamed = own.filter((item) => item.rule === "R5").map((item) => ({ ...item, day_amounts: (item.day_amounts ?? []).map(({ day, amount }) => ({ day, amount })) }));
    expect(counted(invoice, unnamed).hold).toEqual({ code: "day_records" });
  });

  it("explains each reason in one sentence, with the other invoice's number", () => {
    expect(holdText({ code: "overlap_amount", invoices: ["A-1"] }, "USD")).toContain("invoice A-1");
    expect(holdText({ code: "overlap_same_date", invoices: ["A-1", "B-2"] }, "USD")).toContain("invoices A-1, B-2");
    expect(holdText({ code: "short_total", total: "1100.00", lines: "1600.00" }, "USD")).toContain("1100.00 USD, is below the printed lines, 1600.00 USD");
    expect(holdText({ code: "day_records" }, "USD")).toContain("Run checks again");
  });
});

describe("money-v2 against a separate day-by-day calculation", () => {
  const day = fc.integer({ min: 0, max: 14 });
  const sample = fc.record({
    // Through February 27: the contract covers February only.
    start: fc.integer({ min: 0, max: 3 }),
    spans: fc.array(fc.integer({ min: 1, max: 5 }), { minLength: 1, maxLength: 3 }),
    rates: fc.array(fc.integer({ min: 100, max: 40_000 }), { minLength: 3, maxLength: 3 }),
    overlaps: fc.array(fc.tuple(day, fc.integer({ min: 1, max: 6 })), { maxLength: 3 }),
    slack: fc.integer({ min: 0, max: 20_000 }),
    order: fc.boolean(),
  });

  it("never counts a day twice or drops one, whatever the finding order, and never passes a limit", () => {
    let both = 0;
    fc.assert(
      fc.property(sample, fc.constantFrom<Convention>("day0", "day1"), (drawn, convention) => {
        const lines: Billed[] = [];
        let from = addDays("2026-02-10", drawn.start);
        drawn.spans.forEach((span, index) => {
          const to = addDays(from, span - 1);
          lines.push([from, to, cents(drawn.rates[index] ?? 100)]);
          from = addDays(to, 1);
        });
        const lineSum = sumOf(lines);
        const invoice = target(lines, lineSum.plus(new Decimal(drawn.slack).div(100)).toFixed(2));
        const earlier = drawn.overlaps.map(([offset, span]): Billed[] => [[addDays("2026-02-10", offset), addDays("2026-02-10", offset + span - 1), "175.00"]]);
        const report = check(invoice, earlier, convention);
        const row = rowOf(report);
        const own = findingsOf(report);
        if (row === undefined || row.hold !== null) throw new Error("This invoice is never held.");
        const byLine = own.filter((item) => item.rule !== "R4");
        for (const item of own.find((one) => one.rule === "R3")?.day_amounts ?? []) expect(item.amount, item.day).toBe(contractPrice(item.day, convention));
        const amount = counted(invoice, drawn.order ? [...own].reverse() : own).amount;
        expect(amount.toFixed(2)).toBe(row.disputable);
        expect(amount.lessThanOrEqualTo(new Decimal(invoiceTotal(invoice)))).toBe(true);
        expect(amount.greaterThanOrEqualTo(countedV1(invoice, own))).toBe(true);

        // The oracle never reads a finding's amount or days: it walks the calendar.
        const repeated = new Set<string>();
        for (const [bill] of earlier) if (bill !== undefined) for (const date of datesOf(bill)) repeated.add(date);
        let billed = new Decimal(0);
        let owed = new Decimal(0);
        let repeats = new Decimal(0);
        let contractOwed = new Decimal(0);
        for (const bill of lines) {
          for (const date of datesOf(bill)) {
            const price = contractPrice(date, convention);
            billed = billed.plus(bill[2]);
            contractOwed = contractOwed.plus(price);
            if (repeated.has(date)) repeats = repeats.plus(bill[2]);
            else owed = owed.plus(price);
          }
        }
        const hasFreeTime = billed.greaterThan(contractOwed);
        // Without a free-time finding nothing is said about the contract, so only repeated days count.
        const expected = hasFreeTime ? Decimal.max(billed.minus(owed), repeats) : repeats;
        expect(counted(invoice, byLine).amount.toFixed(2)).toBe(Decimal.min(expected, billed).toFixed(2));
        if (byLine.some((item) => item.rule === "R3") && byLine.some((item) => item.rule === "R5")) both += 1;
      }),
      { numRuns: 500 },
    );
    expect(both).toBeGreaterThan(50);
  });
});

// ---------------------------------------------------------------------------

function present(value: string): ElementValue {
  return { state: "present", text: value, value, page: 1 };
}

function cents(value: number): string {
  return new Decimal(value).div(100).toFixed(2);
}

function datesOf([from, to]: Billed): string[] {
  return Array.from({ length: dayCount(from, to, "day1") }, (_, index) => addDays(from, index));
}

function sumOf(lines: readonly Billed[]): Decimal {
  return lines.reduce((sum, line) => sum.plus(line[3] ?? new Decimal(line[2]).times(datesOf(line).length)), new Decimal(0));
}

/** The fixture contract, written out again: five free days, four days at 150.00, then 250.00. */
function contractPrice(date: string, convention: Convention): string {
  const index = dayCount("2026-02-10", date, "day1") - (convention === "day0" ? 1 : 0) - 5;
  if (index <= 0) return "0.00";
  return index <= 4 ? "150.00" : "250.00";
}

function invoiceTotal(invoice: RunInvoice): string {
  const total = invoice.elements.total_due;
  if (total.state !== "present" || !("value" in total) || total.value === undefined) throw new Error("The total is printed.");
  return total.value;
}

function invoiceOf(number: string, date: string, billed: readonly Billed[], total?: string, elements: Partial<Record<ElementKey, ElementValue | ConfirmedAbsent>> = {}): RunInvoice {
  const lines = billed.map((line, index): RunLine => {
    const [from, to, rate, amount, container] = line;
    return {
      id: `ln_${index + 1}`,
      container: container ?? "SLLU0000048",
      charge: "demurrage",
      charged_from: from,
      charged_to: to,
      days: String(datesOf(line).length),
      rate,
      amount: amount ?? sumOf([[from, to, rate]]).toFixed(2),
      container_page: 1,
      from_page: 1,
      to_page: 1,
      days_page: 1,
      rate_page: 1,
      amount_page: 1,
    };
  });
  const own = {} as Record<ElementKey, ElementValue>;
  for (const key of ELEMENT_KEYS) {
    const base = structuredClone(fixture.elements[key]);
    if (base.state === "present" && base.text !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(base.text)) base.value = base.text;
    own[key] = base;
  }
  own.total_due = present(total ?? sumOf(billed).toFixed(2));
  own.invoice_date = present(date);
  const starts = billed.map((line) => line[0]).sort();
  const ends = billed.map((line) => line[1]).sort();
  own.charged_dates = { state: "present", text: `${starts[0]} through ${ends[ends.length - 1]}`, page: 1 };
  return { invoice_number: number, currency: "USD", elements: { ...own, ...elements }, lines, unresolved: [] };
}

function target(lines: readonly Billed[], total?: string, elements?: Partial<Record<ElementKey, ElementValue | ConfirmedAbsent>>): RunInvoice {
  return invoiceOf("SYN-1004", "2026-02-25", lines, total, elements);
}

function run(invoices: readonly RunInvoice[], convention: Convention, config: CustomerConfig): RunReport {
  const parties = Object.fromEntries(invoices.map((invoice) => [invoice.invoice_number, "sample_line"]));
  return runRules(invoices, config, convention, parties, [], catalogFromConfig(config), { asOf: "2026-03-20" });
}

function check(invoice: RunInvoice, earlier: readonly Billed[][], convention: Convention, config: CustomerConfig = contract): RunReport {
  const before = earlier.map((lines, index) => invoiceOf(`EARLIER-${index + 1}`, `2026-02-${21 + index}`, lines));
  return run([...before, invoice], convention, config);
}

function rowOf(report: RunReport) {
  return report.invoices.find((row) => row.invoice_id === "SYN-1004");
}

function findingsOf(report: RunReport): Finding[] {
  return report.findings.filter((finding) => finding.invoice_id === "SYN-1004");
}

function summary(report: RunReport): string {
  return findingsOf(report).map((finding) => `${finding.rule} ${finding.disputable_amount}`).join(", ");
}

function finding(rule: Finding["rule"], amount: string, lineIds: string[]) {
  return { rule, line_ids: lineIds, disputable_amount: amount, evidence: [{ field: "amount" }] };
}
