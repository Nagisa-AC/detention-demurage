import { describe, expect, it } from "vitest";
import type { ContractCatalog } from "../contracts.js";
import { ELEMENT_KEYS, type ElementKey } from "../elements.js";
import { addDays, dayCount } from "../normalize/dates.js";
import { confirmedAbsentFromStore, type ConfirmedAbsent } from "../review.js";
import { counted } from "../rules/counted.js";
import { duplicates } from "../rules/duplicates.js";
import { PRINTED_MISSING } from "../rules/printedFreeTime.js";
import { freeTime } from "../rules/freeTime.js";
import { requiredElements } from "../rules/requiredElements.js";
import type { ElementValue, Finding } from "../schema.js";
import { buildDisputeDraft, printedFindingProblem, PRINTED_RUN_AGAIN, type DisputeDraftInput, type DisputeDraftPayload, type DraftFinding, type DraftInvoice } from "./draft.js";

/**
 * dispute-email-v4: free time read from the invoice itself, and an amount that is not the findings added up. Every
 * finding here comes from the real rules, run on the same invoice the builder gets.
 */

type Line = { from: string; to: string; rate: string };
type Spec = { number: string; date: string; elements: Partial<Record<ElementKey, string | null>>; lines: Line[]; total?: string };

const NEXT = "150.00 USD per day for the first 4 charged days, then 250.00 USD per day";
const CONTAINER = "SLLU0000048";

/** SYN-1004: February 13 to 20 charged, 4 days at 150.00 then 4 at 250.00, free time February 10 to 14. */
function syn1004(change: Spec["elements"] = {}, from = "2026-02-13"): Spec {
  return {
    number: "SYN-1004",
    date: "2026-02-25",
    elements: {
      bl_number: "SYN-BL-1004",
      container_availability_date: "2026-02-10",
      free_time_start: "2026-02-10",
      free_time_end: "2026-02-14",
      free_time_days: "5 days",
      charged_dates: null,
      rates: NEXT,
      ...change,
    },
    lines: [
      { from, to: addDays(from, 3), rate: "150.00" },
      { from: addDays(from, 4), to: addDays(from, 7), rate: "250.00" },
    ],
  };
}

/** An earlier invoice that already charged some of the same days. */
function earlier(from: string, to: string, number = "SYN-0998"): Spec {
  return { number, date: "2026-02-21", elements: {}, lines: [{ from, to, rate: "150.00" }] };
}

const FLAT = "150.00 USD and 250.00 USD per day as billed";
const BEFORE = { free_time_start: "2026-02-14", free_time_days: "1 day" };
const EARLY = { free_time_start: "2026-02-08", free_time_days: "7 days" };
const DAY_ZERO = { free_time_days: "4 days" };

const OPENING = `Hello,

Tidemark writes on behalf of Harbor Home Goods, the billed party for this invoice, who has authorized us to handle this review. The authorization is attached.

We are writing about invoice SYN-1004 dated February 25, 2026, for demurrage on bill of lading SYN-BL-1004, container SLLU0000048. The invoice total is USD 1,600.00.

`;
const ONE = "We reviewed the invoice and ask you to look at the following item.\n\n1. Charges during the free time shown on the invoice\n";
const closing = (amount: string) => `

We request a review and adjustment of USD ${amount} on this invoice. Please send a corrected invoice or a credit note, or let us know if you need more information.

Thank you,`;
const TIERS =
  'The invoice shows free time from February 10 through February 14, 2026. It charges demurrage for container SLLU0000048 for 8 days, February 13 through February 20, 2026, for USD 1,600.00. The charges for February 13 through February 14, 2026 (2 days) are within that free time. The invoice shows these rates: "150.00 USD per day for the first 4 charged days, then 250.00 USD per day". Applying those rates from February 15, 2026, the day after free time ends, gives 4 days at USD 150.00 and 2 days at USD 250.00, a total of USD 1,100.00. Please review the difference.';

describe("the printed free-time email", () => {
  it("sends conflicting rate text to review and refuses to draft even a previously valid billed-rate claim", () => {
    // Six billed days, two free. Without the currency check, fallback would produce a USD 500 claim.
    const sample: Spec = { ...syn1004({ rates: null }), lines: [{ from: "2026-02-13", to: "2026-02-18", rate: "250.00" }] };
    const old = input(sample);
    expect(ok(old).requested_amount).toBe("500.00");
    for (const rates of [
      "USD 250.00 EUR per day", "250.00 per day (EUR)", "Rates in EUR: 250.00 per day",
      "USD 250.00 (EUR) per day", "250.00 per day in EUR", "CA$250 per day", "C$250 per day",
      "HK$250 per day", "A$250 per day", "¥250 per day", "250 euros per day", "250 pounds per day",
      "250 yen per day", "250 yuan per day", "250 pesos per day", "250 Canadian dollars per day",
      "USD 250 per day for the first 4 days, then 300 per day (CAD)",
    ]) {
      const spec = { ...sample, elements: { ...sample.elements, rates } };
      const result = freeTime({ ...ruleInvoice(spec), lines: freeLines(spec) }, [], "line", "day1");
      expect(result, rates).toMatchObject({ outcome: "needs_info", printed: PRINTED_MISSING.currency });
      expect(result, rates).not.toHaveProperty("findings");
      expect(buildDisputeDraft({ ...old, invoice: draftInvoice(spec) }), rates).toMatchObject({ ok: false });
    }
    for (const rates of ["USD 250.00 per day", "$250 per day", "US$250 per day", "Try the top rate of $250 per day"]) {
      const spec = { ...sample, elements: { ...sample.elements, rates } };
      expect(draft(spec).requested_amount, rates).toBe("500.00");
    }
  });

  it("example 1: printed rate tiers, USD 500.00", () => {
    const payload = draft(syn1004());
    expect(payload.requested_amount).toBe("500.00");
    expect(payload.template_version).toBe("dispute-email-v4");
    expect(payload.body).toBe(`${OPENING}${ONE}${TIERS}${closing("500.00")}`);
    expect(payload.evidence.filter((item) => item.kind === "element").map((item) => item.element_key)).toEqual(["free_time_end", "free_time_start", "free_time_days", "rates"]);
    expect(payload.evidence.some((item) => item.kind === "contract_term")).toBe(false);
  });

  it("example 2: tiers not printed, USD 300.00", () => {
    const payload = draft(syn1004({ rates: FLAT }));
    expect(payload.requested_amount).toBe("300.00");
    expect(payload.body).toBe(
      `${OPENING}${ONE}The invoice shows free time from February 10 through February 14, 2026. It charges demurrage for container SLLU0000048 for 8 days, February 13 through February 20, 2026, for USD 1,600.00. The charges for February 13 through February 14, 2026 (2 days) are within that free time: 2 days at USD 150.00, for USD 300.00. Please review the charges for those days.${closing("300.00")}`,
    );
    // The rates text was not used, so it is neither quoted nor evidence.
    expect(payload.body).not.toContain("as billed");
    expect(payload.evidence.some((item) => item.element_key === "rates")).toBe(false);
  });

  it("example 3: free time starts before availability, USD 300.00", () => {
    const payload = draft(syn1004(EARLY));
    expect(payload.requested_amount).toBe("300.00");
    expect(payload.body).toBe(
      `${OPENING}${ONE}The invoice shows free time from February 8 through February 14, 2026. It charges demurrage for container SLLU0000048 for 8 days, February 13 through February 20, 2026, for USD 1,600.00. The charges for February 13 through February 14, 2026 (2 days) are within that free time: 2 days at USD 150.00, for USD 300.00. Please review the charges for those days.
The invoice also shows February 10, 2026 as the container availability date, after that free time starts. Please confirm the free time dates for this container.${closing("300.00")}`,
    );
  });

  it("example 4: a charge before free time starts, USD 150.00", () => {
    const payload = draft(syn1004(BEFORE));
    expect(payload.requested_amount).toBe("150.00");
    expect(payload.body).toBe(
      `${OPENING}${ONE}The invoice shows free time on February 14, 2026. It charges demurrage for container SLLU0000048 for 8 days, February 13 through February 20, 2026, for USD 1,600.00. The charge for February 14, 2026 (1 day) is within that free time: 1 day at USD 150.00, for USD 150.00. Please review the charge for that day.
The invoice also charges February 13, 2026 (1 day), before that free time starts. Please clarify the basis for that charge. It is not part of the amount requested below.${closing("150.00")}`,
    );
  });

  it("example 4 with an overlap on February 13-14: USD 300.00, and the words say why February 13 is in it", () => {
    const payload = draft(syn1004(BEFORE), [earlier("2026-02-13", "2026-02-14")]);
    expect(payload.requested_amount).toBe("300.00");
    expect(payload.body).toBe(
      `${OPENING}We reviewed the invoice and ask you to look at the following items.

1. Charges during the free time shown on the invoice
The invoice shows free time on February 14, 2026. It charges demurrage for container SLLU0000048 for 8 days, February 13 through February 20, 2026, for USD 1,600.00. The charge for February 14, 2026 (1 day) is within that free time: 1 day at USD 150.00, for USD 150.00. Please review the charge for that day.
The invoice also charges February 13, 2026 (1 day), before that free time starts. Please clarify the basis for that charge. That charge is part of the amount requested below only because of the overlapping dates in item 2.

2. Charges for overlapping dates
This invoice charges demurrage for container SLLU0000048 from February 13 through February 16, 2026. Invoice SYN-0998 dated February 21, 2026 also charges demurrage for this container from February 13 through February 14, 2026. The charges cover overlapping dates, February 13 through February 14, 2026 (2 days). Please clarify the basis for both charges.

The amount requested below is USD 300.00: USD 150.00 for item 1 and USD 150.00 that item 1 still leaves as charged for the overlapping dates in item 2. Each day is counted once.${closing("300.00")}`,
    );
    expect(payload.body).not.toContain("not part of the amount");
  });

  it("example 5: the first free day may be day 0, USD 700.00", () => {
    const payload = draft(syn1004(DAY_ZERO, "2026-02-10"));
    expect(payload.requested_amount).toBe("700.00");
    expect(payload.body).toBe(
      `${OPENING}${ONE}The invoice shows 4 days of free time, from February 10 through February 14, 2026. It charges demurrage for container SLLU0000048 for 8 days, February 10 through February 17, 2026, for USD 1,600.00. The charges for February 11 through February 14, 2026 (4 days) are within that free time: 3 days at USD 150.00 and 1 day at USD 250.00, for USD 700.00. Please review the charges for those days.
The dates shown for free time span 5 days, while the invoice shows 4 days of free time. The invoice also charges the first of those dates, February 10, 2026. Please confirm whether that date is a free day. That charge is not part of the amount requested below.${closing("700.00")}`,
    );
  });

  it("example 6: an overlap on days already free adds nothing, and the email says so", () => {
    const payload = draft(syn1004(), [earlier("2026-02-13", "2026-02-14")]);
    expect(payload.requested_amount).toBe("500.00");
    expect(payload.body).toContain(`1. Charges during the free time shown on the invoice\n${TIERS}\n\n2. Charges for overlapping dates\n`);
    expect(payload.body).toContain(
      "\n\nThe amount requested below is USD 500.00, for item 1. Item 2 covers the same charges and adds nothing to it. Each day is counted once.\n\nWe request a review and adjustment of USD 500.00",
    );
  });

  it("explains the amount for overlaps on separate and partly shared days, also when the items add up", () => {
    // The overlap is on the second line's days, billed at 250.00 and still owed at 250.00: 500 + 500.
    const apart = draft(syn1004(), [{ ...earlier("2026-02-19", "2026-02-20") }]);
    expect(apart.requested_amount).toBe("1000.00");
    expect(apart.body).toContain("The amount requested below is USD 1,000.00: USD 500.00 for item 1 and USD 500.00 for item 2. Each day is counted once.");
    const partly = draft(syn1004(), [earlier("2026-02-14", "2026-02-15")]);
    expect(partly.requested_amount).toBe("650.00");
    expect(partly.body).toContain(
      "The amount requested below is USD 650.00: USD 500.00 for item 1 and USD 150.00 that item 1 still leaves as charged for the overlapping dates in item 2. Each day is counted once.",
    );
    // February 17 and 18 are billed at 250.00 and owed at the printed 150.00.
    const tier = draft(syn1004(), [earlier("2026-02-17", "2026-02-18")]);
    expect(tier.requested_amount).toBe("800.00");
    expect(tier.body).toContain("USD 800.00: USD 500.00 for item 1 and USD 300.00 that item 1 still leaves as charged for the overlapping dates in item 2.");
    // Two lines overlapped, so two overlap items share one part.
    const both = draft(syn1004(), [earlier("2026-02-16", "2026-02-17")]);
    expect(both.requested_amount).toBe("800.00");
    expect(both.body).toContain("for the overlapping dates in items 2 and 3.");
  });

  it("reads the smaller variations", () => {
    expect(draft(syn1004({ free_time_start: null, free_time_days: null, rates: FLAT })).body).toContain("\nThe invoice shows February 14, 2026 as the last day of free time. It charges");
    expect(draft(syn1004({ free_time_start: null, rates: FLAT })).body).toContain("\nThe invoice shows 5 days of free time, ending February 14, 2026. It charges");
    // Every charged day is free: no day is left to price, so the printed rates are not quoted.
    const all: Spec = { ...syn1004(), lines: [{ from: "2026-02-13", to: "2026-02-14", rate: "150.00" }] };
    const payload = draft(all);
    expect(payload.requested_amount).toBe("300.00");
    expect(payload.body).toContain("are within that free time: 2 days at USD 150.00, for USD 300.00.");
    expect(payload.body).not.toContain("these rates");
    // One flat printed rate.
    const flat: Spec = { ...syn1004({ rates: "USD 150.00 per day" }), lines: [{ from: "2026-02-13", to: "2026-02-20", rate: "150.00" }] };
    expect(draft(flat).body).toContain("gives 6 days at USD 150.00, a total of USD 900.00. Please review the difference.");
  });

  it("asks about a doubtful day with no word on the amount when none is requested", () => {
    const spec = syn1004(BEFORE);
    const manual: DraftFinding = { ...printed(spec), findingStatusId: "status-manual", findingId: "finding-manual", rule: "manual", ruleVersion: 1, lineIds: ["ln_2"], freeTimeBasis: null, dayAmounts: null };
    const payload = ok({ ...input(spec), findings: [printed(spec), manual] });
    expect(payload.requested_amount).toBeNull();
    expect(payload.body).toContain("Please clarify the basis for that charge.\n\n");
    expect(payload.body).not.toContain("amount requested below");
  });

  it("names no contract or tariff, whatever the invoice's own rule text says", () => {
    for (const payload of [draft(syn1004()), draft(syn1004(EARLY)), draft(syn1004(BEFORE), [earlier("2026-02-13", "2026-02-14")]), draft(syn1004(DAY_ZERO, "2026-02-10"))]) {
      expect(payload.body).not.toMatch(/contract|tariff|terms|agreement|schedule/i);
      expect(payload.subject).not.toMatch(/contract|tariff/i);
      expect(JSON.stringify(payload.facts)).not.toMatch(/ask the customer/i);
    }
  });

  it("sits beside missing information without adding its dollars", () => {
    const spec = syn1004({ dispute_contact: null });
    const r1 = requiredElements(ruleInvoice(spec));
    if (r1.outcome !== "finding") throw new Error("R1 fires");
    const payload = ok({ ...input(spec), findings: [printed(spec), fromRule(r1.finding)], runFigure: "1600.00" });
    expect(payload.requested_amount).toBe("500.00");
    expect(payload.body).toContain("2. Charges during the free time shown on the invoice");
  });
});

describe("the words and the amount agree", () => {
  it("for every overlap beside every kind of printed free time", () => {
    let checked = 0;
    for (const [change, from] of [[{}, "2026-02-13"], [{ rates: FLAT }, "2026-02-13"], [EARLY, "2026-02-13"], [BEFORE, "2026-02-12"], [BEFORE, "2026-02-13"], [DAY_ZERO, "2026-02-10"]] as [Spec["elements"], string][]) {
      const spec = syn1004(change, from);
      const last = addDays(from, 7);
      for (let start = from; start <= last; start = addDays(start, 1)) {
        for (let end = start; end <= last; end = addDays(end, 1)) {
          const payload = draft(spec, [earlier(start, end)]);
          const label = `${JSON.stringify(change)} ${start}..${end}`;
          const r3 = printed(spec);
          const requested = Number(payload.requested_amount);
          // Worked out here day by day: a free day at the full claim, an overlapping day at what R3 still leaves.
          const overlap = new Set(range(start, end));
          const left = (r3.dayAmounts ?? []).filter((item) => overlap.has(item.day)).reduce((sum, item) => sum + Number(item.amount), 0);
          expect(requested, label).toBe(Number(r3.amount) + left);
          expect(requested, label).toBeLessThanOrEqual(1600);
          // The parts in the explaining sentence are the amount, and it is always there: the overlap's own item names no dollars.
          const sentence = /The amount requested below is USD ([\d,.]+)(?:: (.*?)\. Each day|, for)/.exec(payload.body);
          expect(sentence, label).not.toBeNull();
          if (sentence?.[2] !== undefined) {
            const parts = [...sentence[2].matchAll(/USD ([\d,]+\.\d{2})/g)].map((match) => Number((match[1] ?? "").replaceAll(",", "")));
            expect(parts.reduce((sum, part) => sum + part, 0), label).toBe(requested);
          }
          // A doubtful day is said to be left out only when no overlap claims it, and in only when one does.
          const open = (payload.findings[0]?.facts as { days_in_question: string[] }).days_in_question;
          const claimed = open.filter((day) => overlap.has(day));
          expect(/not part of the amount requested below/.test(payload.body), label).toBe(open.length > 0 && claimed.length === 0);
          expect(/part of the amount requested below only because/.test(payload.body), label).toBe(claimed.length > 0 && claimed.length === open.length);
          expect(/includes .* only because .* and does not include/.test(payload.body), label).toBe(claimed.length > 0 && claimed.length < open.length);
          checked += 1;
        }
      }
    }
    expect(checked).toBe(6 * 36);
  });

  it("refuses the draft when the parts can't explain the amount", () => {
    const spec = syn1004();
    const base = input(spec, [earlier("2026-02-14", "2026-02-15")]);
    // The overlap finding loses its days: the money rule holds the invoice, so nothing is written.
    const broken = base.findings.map((finding) => (finding.rule === "R5" ? { ...finding, dayAmounts: [] } : finding));
    expect(buildDisputeDraft({ ...base, findings: broken })).toMatchObject({ ok: false, reason: "facts_unavailable" });
  });
});

describe("printed free time that can't be drafted", () => {
  const conflicts: [string, Spec, string[]][] = [
    ["early and day 0", syn1004({ free_time_start: "2026-02-08", free_time_days: "6 days" }, "2026-02-08"), ["may be day 0", "before the container was available"]],
    ["early and before", syn1004({ free_time_start: "2026-02-09", free_time_days: "6 days" }, "2026-02-08"), ["before its printed free time starts", "before the container was available"]],
    ["before and day 0", syn1004({ free_time_start: "2026-02-12", free_time_days: "2 days" }, "2026-02-11"), ["before its printed free time starts", "may be day 0"]],
    ["all three", syn1004({ free_time_start: "2026-02-09", free_time_days: "5 days" }, "2026-02-08"), ["before its printed free time starts", "may be day 0", "before the container was available"]],
  ];

  it("two or more conflicts: refused with every conflict named, by the draft and by the staff check alike", () => {
    for (const [name, spec, says] of conflicts) {
      const result = buildDisputeDraft(input(spec));
      expect(result, name).toMatchObject({ ok: false, reason: "facts_unavailable" });
      const problem = printedFindingProblem(printed(spec), draftInvoice(spec));
      expect(problem?.kind, name).toBe("conflicts");
      for (const text of says) {
        expect(problem?.text, name).toContain(text);
        if (!result.ok) expect(result.detail, name).toContain(text);
      }
    }
  });

  it("no flag or one flag has no problem", () => {
    for (const spec of [syn1004(), syn1004({ rates: FLAT }), syn1004(EARLY), syn1004(BEFORE), syn1004(DAY_ZERO, "2026-02-10")]) {
      expect(printedFindingProblem(printed(spec), draftInvoice(spec))).toBeNull();
    }
  });

  it("a finding from before a correction is stale, also when the amount is the same", () => {
    const old = printed(syn1004());
    const moved = syn1004({ free_time_start: "2026-02-11", free_time_days: "4 days" });
    // February 13 and 14 are free either way, so the finding would read the same but for its inputs. The rule's own
    // text does not name the start, so the amount and days still match and the wording follows the reviewed invoice.
    expect(printed(moved).amount).toBe(old.amount);
    const changes: [string, Spec][] = [
      ["end", syn1004({ free_time_end: "2026-02-15", free_time_days: "6 days" })],
      ["days", syn1004({ free_time_days: "3 days" })],
      ["start", syn1004({ free_time_start: "2026-02-14", free_time_days: "1 day" })],
      ["rates", syn1004({ rates: FLAT })],
      ["currency", syn1004({ rates: "USD 150.00 EUR per day" })],
      ["availability", syn1004({ container_availability_date: "2026-02-12" })],
      ["charged dates", syn1004({}, "2026-02-14")],
      ["line rate", { ...syn1004(), lines: [{ from: "2026-02-13", to: "2026-02-16", rate: "150.00" }, { from: "2026-02-17", to: "2026-02-20", rate: "150.00" }] }],
      ["a line removed", { ...syn1004(), lines: syn1004().lines.slice(0, 1) }],
    ];
    for (const [name, spec] of changes) {
      expect(printedFindingProblem(old, draftInvoice(spec)), name).toEqual({ kind: "stale", text: "The free time printed on the invoice no longer gives this finding. Run the checks again." });
      const result = buildDisputeDraft({ ...input(syn1004()), invoice: draftInvoice(spec) });
      expect(result, name).toMatchObject({ ok: false });
      // The money rule can refuse first, on the day records. Either way staff are told what to do.
      if (!result.ok) expect(result.detail, name).toMatch(/Run (?:the )?checks again|no longer on the invoice/);
      if (!result.ok && ["end", "days", "start", "rates", "currency", "availability"].includes(name)) expect(result.detail, name).toContain(PRINTED_RUN_AGAIN);
    }
    // Tampered or older findings, on the right invoice.
    const invoice = draftInvoice(syn1004());
    for (const broken of [
      { ...old, ruleVersion: 3 },
      { ...old, amount: "499.00" },
      { ...old, expected: old.expected.replace("6", "5") },
      { ...old, actual: old.actual.replace("8", "7") },
      { ...old, lineIds: ["ln_1"] },
      { ...old, dayAmounts: null },
      { ...old, contractVersionId: "cv-1" },
      { ...old, currency: "EUR" },
    ]) {
      expect(printedFindingProblem(broken, invoice)?.kind).toBe("stale");
      expect(buildDisputeDraft({ ...input(syn1004()), findings: [broken] })).toMatchObject({ ok: false });
    }
  });

  it("other findings have no printed problem", () => {
    const [r5] = input(syn1004(), [earlier("2026-02-13", "2026-02-14")]).findings.filter((finding) => finding.rule === "R5");
    if (r5 === undefined) throw new Error("R5 fires");
    expect(printedFindingProblem(r5, draftInvoice(syn1004()))).toBeNull();
    expect(printedFindingProblem({ ...printed(syn1004()), freeTimeBasis: "contract" }, draftInvoice(syn1004()))).toBeNull();
  });
});

describe("a contract finding whose amount differs from the listed findings", () => {
  const catalog: ContractCatalog = [
    {
      id: "cv-1", contractId: "c-1", partyId: "line", reference: "SC-1", sourceKind: "service_contract", version: 1,
      effectiveFrom: "2026-01-01", effectiveTo: null, supersededBy: null,
      terms: [
        { kind: "free_time", charge: "demurrage", freeDays: 5, dayBasis: "calendar", countsWeekendsHolidays: true, status: "confirmed", sourceSection: "4.2", sourcePage: 3 },
        { kind: "rate", charge: "demurrage", fromDay: 1, toDay: null, perDay: "200.00", currency: "USD", status: "confirmed", sourceSection: "4.3", sourcePage: 3 },
      ],
    },
  ];
  const contract = {
    versionId: "cv-1", reference: "SC-1", sourceKind: "service_contract",
    terms: [{ id: "t", termType: "free_time", charge: "demurrage", freeDays: 5, sourceSection: "4.2", sourcePage: 3, status: "confirmed" }],
  };

  it("is explained too, also when the overlap alone is the larger figure", () => {
    const spec = syn1004();
    const result = freeTime({ ...ruleInvoice(spec), lines: freeLines(spec) }, catalog, "line", "day1");
    if (result.outcome !== "finding") throw new Error("R3 fires");
    const r3 = { ...fromRule(result.findings[0] as Finding), contractVersionId: "cv-1", freeTimeBasis: "contract" };
    // Six days at 200.00 leave 1,200.00 of 1,600.00: the free-time finding is 400.00.
    expect(r3.amount).toBe("400.00");
    const other = input(spec, [earlier("2026-02-14", "2026-02-15")]);
    const payload = ok({ ...other, findings: [r3, ...other.findings.filter((finding) => finding.rule === "R5")], contracts: [contract] });
    expect(payload.requested_amount).toBe("600.00");
    expect(payload.body).toContain("The amount requested below is USD 600.00: USD 400.00 for item 1 and USD 200.00 that item 1 still leaves as charged for the overlapping dates in item 2. Each day is counted once.");
    // Every billed day was billed before: the overlaps are 1,600.00, and so is the free-time amount plus what it leaves.
    const all = input(spec, [earlier("2026-02-13", "2026-02-20")]);
    const whole = ok({ ...all, findings: [r3, ...all.findings.filter((finding) => finding.rule === "R5")], contracts: [contract] });
    expect(whole.requested_amount).toBe("1600.00");
    expect(whole.body).toContain("USD 1,600.00: USD 400.00 for item 1 and USD 1,200.00 that item 1 still leaves as charged for the overlapping dates in items 2 and 3.");
  });
});

// ---------------------------------------------------------------------------

function range(from: string, to: string): string[] {
  return Array.from({ length: dayCount(from, to, "day1") }, (_, index) => addDays(from, index));
}

function rows(spec: Spec) {
  return spec.lines.map((line, index) => {
    const days = dayCount(line.from, line.to, "day1");
    return { ...line, id: `ln_${index + 1}`, days, amount: (Number(line.rate) * days).toFixed(2) };
  });
}

function text(spec: Spec, key: ElementKey): string | null {
  const given = spec.elements[key];
  if (given !== undefined) return given;
  if (key === "invoice_date") return spec.date;
  if (key === "total_due") return spec.total ?? rows(spec).reduce((sum, row) => sum + Number(row.amount), 0).toFixed(2);
  if (key === "earliest_return_date") return null;
  return key === "applicable_rule" ? "Example tariff 12, service contract terms" : "seen";
}

function ruleInvoice(spec: Spec) {
  const elements = {} as Record<ElementKey, ElementValue | ConfirmedAbsent>;
  for (const key of ELEMENT_KEYS) {
    const value = text(spec, key);
    if (key === "earliest_return_date") elements[key] = { state: "not_applicable", page: null };
    else elements[key] = value === null ? confirmedAbsentFromStore() : { state: "present", page: 1, text: value, value };
  }
  return { invoice_number: spec.number, currency: "USD", elements, lines: rows(spec).map((row) => ({ id: row.id, amount: row.amount })) };
}

function freeLines(spec: Spec) {
  return rows(spec).map((row) => ({
    id: row.id, container: CONTAINER, charge: "demurrage", charged_from: row.from, charged_to: row.to, amount: row.amount,
    days: String(row.days), rate: row.rate, from_page: 1, to_page: 1, amount_page: 1, rate_page: 1,
  }));
}

/** The printed free-time finding the rule gives for this invoice, with no contract on file. */
function printed(spec: Spec): DraftFinding {
  const result = freeTime({ ...ruleInvoice(spec), lines: freeLines(spec) }, [], "line", "day1");
  if (result.outcome !== "finding" || result.basis !== "printed") throw new Error(`R3 gives ${JSON.stringify(result)}`);
  return { ...fromRule(result.findings[0] as Finding), freeTimeBasis: "printed" };
}

function overlapsOf(spec: Spec, others: readonly Spec[]): DraftFinding[] {
  if (others.length === 0) return [];
  // An overlap counts the later invoice's days at its own rate, whatever the earlier one charged.
  const result = duplicates([...others, spec].map((item) => ({
    ...ruleInvoice(item), billing_party: "Example Line", unresolved: [],
    lines: rows(item).map((row) => ({
      id: row.id, container: CONTAINER, charge: "demurrage", charged_from: row.from, charged_to: row.to, rate: row.rate, amount: row.amount,
      container_page: 1, from_page: 1, to_page: 1, rate_page: 1,
    })),
  })), []);
  if (result.outcome !== "finding") throw new Error("R5 fires");
  return result.findings.filter((finding) => finding.invoice_id === spec.number).map(fromRule);
}

function input(spec: Spec, others: readonly Spec[] = []): DisputeDraftInput {
  const invoice = draftInvoice(spec);
  const findings = [printed(spec), ...overlapsOf(spec, others)];
  const run = counted(
    { currency: "USD", lines: freeLines(spec), elements: { total_due: ruleInvoice(spec).elements.total_due } } as Parameters<typeof counted>[0],
    findings.map((finding) => ({ rule: finding.rule as Finding["rule"], line_ids: finding.lineIds, disputable_amount: finding.amount, evidence: finding.evidence, day_amounts: finding.dayAmounts ?? null })),
  );
  return { invoice, findings, contracts: [], related: others.map(draftInvoice), customerName: "Harbor Home Goods", legalName: null, runFigure: run.amount.toFixed(2) };
}

function draft(spec: Spec, others: readonly Spec[] = []): DisputeDraftPayload {
  return ok(input(spec, others));
}

function ok(value: DisputeDraftInput): DisputeDraftPayload {
  const result = buildDisputeDraft(value);
  if (!result.ok) throw new Error(`${result.reason}: ${result.detail}`);
  return result.payload;
}

function fromRule(finding: Finding): DraftFinding {
  return {
    findingStatusId: `status-${finding.rule}-${finding.line_ids.join("+")}`,
    findingId: `finding-${finding.rule}-${finding.line_ids.join("+")}`,
    rule: finding.rule,
    ruleVersion: finding.rule_version,
    lineIds: finding.line_ids,
    evidence: finding.evidence,
    expected: finding.expected,
    actual: finding.actual,
    amount: finding.disputable_amount,
    currency: finding.currency,
    convention: finding.convention ?? null,
    contractVersionId: null,
    dayAmounts: finding.day_amounts ?? null,
  };
}

function draftInvoice(spec: Spec): DraftInvoice {
  return {
    id: `invoice-${spec.number}`,
    number: spec.number,
    currency: "USD",
    documentId: `document-${spec.number}`,
    documentSha256: "a".repeat(64),
    lines: rows(spec).map((row) => ({
      id: `${spec.number}-${row.id}`, lineId: row.id, container: CONTAINER, charge: "demurrage", from: row.from, to: row.to,
      days: row.days, rate: row.rate, amount: row.amount, sinceRevision: "0",
    })),
    elements: ELEMENT_KEYS.map((key) => {
      const value = key === "earliest_return_date" ? null : text(spec, key);
      const state = key === "earliest_return_date" ? "not_applicable" : value === null ? "confirmed_absent" : "present";
      return { key, state, text: value, value, page: value === null ? null : 1, verification: value === null ? state : "verified", fieldVersion: "1" };
    }),
  };
}
