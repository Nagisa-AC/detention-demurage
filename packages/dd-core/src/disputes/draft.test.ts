import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ELEMENT_KEYS, type ElementKey } from "../elements.js";
import { confirmedAbsentFromStore, type ConfirmedAbsent } from "../review.js";
import { arithmetic } from "../rules/arithmetic.js";
import { counted } from "../rules/counted.js";
import { duplicates } from "../rules/duplicates.js";
import { freeTime } from "../rules/freeTime.js";
import { lateIssuance } from "../rules/lateIssuance.js";
import { requiredElements } from "../rules/requiredElements.js";
import type { ContractCatalog } from "../contracts.js";
import type { ElementValue, Finding } from "../schema.js";
import {
  buildDisputeDraft,
  PRINTED_RUN_AGAIN,
  disputeAmounts,
  informationState,
  type DisputeDraftInput,
  type DisputeDraftPayload,
  type DraftContract,
  type DraftFinding,
  type DraftInvoice,
  type DraftLine,
} from "./draft.js";
import {
  DISPUTE_ELEMENT_PHRASES,
  DISPUTE_MONTHS,
  DISPUTE_TEMPLATES,
  DISPUTE_TEMPLATE_VERSION,
  DISPUTE_TEMPLATE_VERSIONS,
  fillTemplate,
  LATE_REQUEST_TEXT,
  LATE_REQUEST_VERSION,
} from "./templates.js";

/**
 * The templates, over real rule output wherever today's rules can produce the case. Each rule function is
 * run on an invoice, and the same invoice (as stored rows) and the rule's own finding go to the builder, so
 * a change to a rule's fixed format fails here instead of writing a wrong sentence.
 */

type Row = { id: string; container: string; charge: string; from: string; to: string; days: number; rate: string; amount: string };
type Spec = {
  number: string;
  date?: string;
  bl?: string;
  total?: string;
  availability?: string;
  absent?: ElementKey[];
  states?: Partial<Record<ElementKey, { state: string; verification: string }>>;
  lines: Row[];
  currency?: string;
};

const CONTRACT: DraftContract = {
  versionId: "cv-1",
  reference: "SC-2291",
  sourceKind: "service_contract",
  terms: [
    { id: "term-free", termType: "free_time", charge: "demurrage", freeDays: 7, sourceSection: "4.2", sourcePage: 3, status: "confirmed" },
    { id: "term-rate", termType: "rate", charge: "demurrage", freeDays: null, sourceSection: "4.3", sourcePage: 3, status: "confirmed" },
  ],
};
const CATALOG: ContractCatalog = [
  {
    id: "cv-1",
    contractId: "c-1",
    partyId: "line",
    reference: "SC-2291",
    sourceKind: "service_contract",
    version: 1,
    effectiveFrom: "2026-01-01",
    effectiveTo: null,
    supersededBy: null,
    terms: [
      { kind: "free_time", charge: "demurrage", freeDays: 7, dayBasis: "calendar", countsWeekendsHolidays: true, status: "confirmed", sourceSection: "4.2", sourcePage: 3 },
      { kind: "rate", charge: "demurrage", fromDay: 1, toDay: null, perDay: "150.00", currency: "USD", status: "confirmed", sourceSection: "4.3", sourcePage: 3 },
    ],
  },
];

describe("dispute email templates", () => {
  it("Example A: several findings on one invoice, each day counted once, USD 1,625.00", () => {
    // Today's R3 needs every line to be demurrage, so no run produces R3 beside a detention R4. The findings
    // are written here in the rules' own fixed formats, as stored rows hold them.
    const invoice = draftInvoice(exampleA());
    const earlier = draftInvoice({
      number: "EXL-240402",
      date: "2026-04-02",
      total: "450.00",
      lines: [{ id: "ln_1", container: "TGHU8123456", charge: "demurrage", from: "2026-03-10", to: "2026-03-12", days: 3, rate: "150.00", amount: "450.00" }],
    });
    const findings: DraftFinding[] = [
      { ...found("R5", 1, ["ln_1"], "450.00", "no overlapping charge with EXL-240402 (2026-03-10 through 2026-03-12)", "3 days, 2026-03-10 through 2026-03-12, at 150.00 USD per day", ["container", "charged_from", "charged_to", "rate"]), dayAmounts: exampleAOverlap },
      found("R4", 1, ["ln_2"], "125.00", "6 days, 750.00 USD", "printed 6 days, 875.00 USD", ["charged_from", "charged_to", "days", "rate", "amount"]),
      { ...found("R3", 3, ["ln_1"], "1050.00", "5 chargeable days, 750.00 USD (counting 2026-03-03 as day 1)", "billed 12 days, 1800.00 USD", ["container_availability_date", "applicable_rule", "charged_from", "charged_to", "amount"]), convention: "day1", contractVersionId: "cv-1", dayAmounts: exampleADays },
    ];
    const payload = ok({ invoice, findings, contracts: [CONTRACT], related: [earlier], customerName: "Harbor Home Goods", legalName: null, runFigure: "1625.00" });
    // Free time ends March 9 and the overlap starts March 10, so no day is in both: 1,050.00 + 450.00 + 125.00.
    expect(payload).toMatchObject({
      original_total: "1625.00",
      original_total_state: "complete",
      requested_amount: "1625.00",
      amount_state: "established",
      amount_reason: null,
    });
    expect(payload.facts.calculation).toMatchObject({
      free_time: "1050.00",
      overlap_days: [
        { day: "2026-03-10", amount: "150.00" },
        { day: "2026-03-11", amount: "150.00" },
        { day: "2026-03-12", amount: "150.00" },
      ],
      findings_added_up: "1625.00",
      differs_from_findings: false,
    });
    expect(payload.subject).toBe("Invoice EXL-240420 (B/L EXLN4471029): request for review");
    expect(payload.body).toBe(`Hello,

Tidemark writes on behalf of Harbor Home Goods, the billed party for this invoice, who has authorized us to handle this review. The authorization is attached.

We are writing about invoice EXL-240420 dated April 20, 2026, for demurrage and detention on bill of lading EXLN4471029, container TGHU8123456. The invoice total is USD 2,675.00.

We reviewed the invoice and ask you to look at the following items.

1. Free time under the contract terms
Service contract SC-2291, section 4.2, provides 7 free days of demurrage. The invoice charges demurrage for container TGHU8123456 for 12 days, March 3 through March 14, 2026, for USD 1,800.00. Counting March 3, 2026, the container availability date, as the first day of free time, 5 of those days are chargeable under the contract terms, for USD 750.00. Please review this difference.

2. Charge amount does not match the days and rate
The invoice charges detention for container TGHU8123456 from March 15 through March 20, 2026: 6 days at USD 125.00 per day, shown as USD 875.00. 6 days at USD 125.00 per day is USD 750.00. Please review this charge.

3. Charges for overlapping dates
This invoice charges demurrage for container TGHU8123456 from March 3 through March 14, 2026. Invoice EXL-240402 dated April 2, 2026 also charges demurrage for this container from March 10 through March 12, 2026. The charges cover overlapping dates, March 10 through March 12, 2026 (3 days). Please clarify the basis for both charges.

We request a review and adjustment of USD 1,625.00 on this invoice. Please send a corrected invoice or a credit note, or let us know if you need more information.

Thank you,`);
    // The free time ends March 9 and the overlap starts March 10: nothing says the two items share days.
    expect(payload.body).not.toMatch(/same days|share/);
    expect(payload.findings.map((item) => item.position)).toEqual([1, 2, 3]);
    expect(payload.attachments).toEqual([
      expect.objectContaining({ role: "invoice", suggested: true, reason: "disputed_invoice" }),
      expect.objectContaining({ role: "related_invoice", suggested: false, reason: "may_disclose_other_charges", source_invoice_id: earlier.id }),
    ]);
    expect(payload.evidence.filter((item) => item.kind === "contract_term")).toEqual([
      { finding_status_id: "status-R3-ln_1", kind: "contract_term", contract_version_id: "cv-1", contract_term_id: "term-free", source_section: "4.2", source_page: 3 },
    ]);
  });

  it("Example B: missing information and invoice date from the real rules, no requested dollars", () => {
    const spec: Spec = {
      number: "EXL-240630",
      date: "2026-06-30",
      bl: "EXLN5520117",
      total: "4200.00",
      absent: ["free_time_start", "free_time_end", "dispute_contact"],
      lines: [{ id: "ln_1", container: "MSCU5550123", charge: "demurrage", from: "2026-04-15", to: "2026-05-12", days: 28, rate: "150.00", amount: "4200.00" }],
    };
    const r1 = requiredElements(ruleInvoice(spec));
    const r2 = lateIssuance({ ...ruleInvoice(spec), lines: ruleLines(spec) }, { clock: "last_charge" }, "day1");
    if (r1.outcome !== "finding" || r2.outcome !== "finding") throw new Error("R1 and R2 fire on this invoice");
    const findings = [fromRule(r2.finding), fromRule(r1.finding)];
    const payload = ok({ invoice: draftInvoice(spec), findings, contracts: [], related: [], customerName: "Harbor Home Goods", legalName: null, runFigure: "4200.00" });
    // Each keeps 4,200.00. The overlap-adjusted total is 4,200.00, not 8,400.00, and no dollars are requested.
    expect(payload).toMatchObject({
      original_total: "4200.00",
      original_total_state: "complete",
      requested_amount: null,
      amount_state: "not_established",
      amount_reason: "whole_invoice_only",
    });
    expect(payload.subject).toBe("Invoice EXL-240630 (B/L EXLN5520117): request for information and review");
    expect(payload.body).toBe(`Hello,

Tidemark writes on behalf of Harbor Home Goods, the billed party for this invoice, who has authorized us to handle this review. The authorization is attached.

We are writing about invoice EXL-240630 dated June 30, 2026, for demurrage on bill of lading EXLN5520117, container MSCU5550123. The invoice total is USD 4,200.00.

We reviewed the invoice and ask you to look at the following items.

1. Information we could not locate
We could not locate the following information on invoice EXL-240630:
- The start date of free time.
- The end date of free time.
- A contact for questions or disputes about this invoice.
Please review the invoice and let us know whether it can be corrected, reduced or withdrawn.

2. Invoice date
Invoice EXL-240630 is dated June 30, 2026. The last charge date shown on the invoice is May 12, 2026, 49 days earlier. Please review the timing of this invoice and consider waiving or adjusting the charges.

We request a review of the items above. Please send the missing information, a corrected invoice or a credit note, or let us know if you need more information.

Thank you,`);
  });

  it("Example C: invoice total against the charge lines, from the real rule", () => {
    const spec: Spec = {
      number: "NVO-88213",
      date: "2026-08-04",
      bl: "NVOS3390021",
      total: "1750.00",
      lines: [{ id: "ln_1", container: "CAIU7781234", charge: "detention", from: "2026-07-01", to: "2026-07-08", days: 8, rate: "200.00", amount: "1600.00" }],
    };
    const result = arithmetic({ ...ruleInvoice(spec), lines: ruleLines(spec), unresolved: [] });
    if (result.outcome !== "finding") throw new Error("R4 fires on this invoice");
    const payload = ok({ invoice: draftInvoice(spec), findings: result.findings.map(fromRule), contracts: [], related: [], customerName: "Harbor Home Goods", legalName: null, runFigure: "150.00" });
    expect(payload).toMatchObject({ original_total: "150.00", requested_amount: "150.00", amount_state: "established" });
    expect(payload.body).toBe(`Hello,

Tidemark writes on behalf of Harbor Home Goods, the billed party for this invoice, who has authorized us to handle this review. The authorization is attached.

We are writing about invoice NVO-88213 dated August 4, 2026, for detention on bill of lading NVOS3390021, container CAIU7781234. The invoice total is USD 1,750.00.

We reviewed the invoice and ask you to look at the following item.

1. Invoice total does not match the charge lines
The charge lines on invoice NVO-88213 add up to USD 1,600.00, while the invoice total is USD 1,750.00. Please review the invoice total.

We request a review and adjustment of USD 150.00 on this invoice. Please send a corrected invoice or a credit note, or let us know if you need more information.

Thank you,`);
  });

  it("Example D: a reviewer-recorded finding beside an overlap, amount not established", () => {
    const spec: Spec = {
      number: "EXL-240915",
      date: "2026-09-15",
      bl: "EXLN6610045",
      total: "2600.00",
      lines: [
        { id: "ln_1", container: "FSCU4410987", charge: "demurrage", from: "2026-08-20", to: "2026-08-31", days: 12, rate: "175.00", amount: "2100.00" },
        { id: "ln_2", container: "FSCU4410987", charge: "detention", from: "2026-09-01", to: "2026-09-05", days: 5, rate: "100.00", amount: "500.00" },
      ],
    };
    const earlierSpec: Spec = {
      number: "EXL-240901",
      date: "2026-09-01",
      total: "1225.00",
      lines: [{ id: "ln_1", container: "FSCU4410987", charge: "demurrage", from: "2026-08-18", to: "2026-08-24", days: 7, rate: "175.00", amount: "1225.00" }],
    };
    const r5 = duplicates([duplicateInvoice(earlierSpec), duplicateInvoice(spec)], []);
    if (r5.outcome !== "finding") throw new Error("R5 fires on the later invoice");
    const manual = found("manual", 1, ["ln_2"], "500.00", "REVIEWER NOTE: carrier promised a waiver", "internal: see ticket 4471", ["amount"]);
    const input: DisputeDraftInput = {
      invoice: draftInvoice(spec),
      findings: [manual, ...r5.findings.map(fromRule)],
      contracts: [],
      related: [draftInvoice(earlierSpec)],
      customerName: "Harbor Home Goods", legalName: null, runFigure: "875.00",
    };
    const payload = ok(input);
    expect(payload).toMatchObject({
      original_total: "875.00",
      original_total_state: "excludes_manual",
      requested_amount: null,
      amount_state: "not_established",
      amount_reason: "manual_finding_not_combined",
    });
    expect(payload.body).toBe(`Hello,

Tidemark writes on behalf of Harbor Home Goods, the billed party for this invoice, who has authorized us to handle this review. The authorization is attached.

We are writing about invoice EXL-240915 dated September 15, 2026, for demurrage and detention on bill of lading EXLN6610045, container FSCU4410987. The invoice total is USD 2,600.00.

We reviewed the invoice and ask you to look at the following items.

1. Charges for overlapping dates
This invoice charges demurrage for container FSCU4410987 from August 20 through August 31, 2026. Invoice EXL-240901 dated September 1, 2026 also charges demurrage for this container from August 18 through August 24, 2026. The charges cover overlapping dates, August 20 through August 24, 2026 (5 days). Please clarify the basis for both charges.

2. Charge for review
The invoice charges detention for container FSCU4410987 from September 1 through September 5, 2026, for USD 500.00. Please review this charge.

We request a review of the items above. Please send a corrected invoice or a credit note, or let us know if you need more information.

Thank you,`);
    // The reviewer's own words and the rule's explanation never reach the email or the stored facts.
    expect(JSON.stringify(payload)).not.toMatch(/REVIEWER NOTE|ticket 4471|Overlap on/);
  });

  it("writes R3 from the real rule, for both day counts", () => {
    const spec: Spec = {
      number: "EXL-1",
      date: "2026-04-20",
      total: "1800.00",
      availability: "2026-03-03",
      lines: [{ id: "ln_1", container: "TGHU8123456", charge: "demurrage", from: "2026-03-03", to: "2026-03-14", days: 12, rate: "150.00", amount: "1800.00" }],
    };
    const day1 = freeTime({ ...ruleInvoice(spec), lines: freeLines(spec) }, CATALOG, "line", "day1");
    const day0 = freeTime({ ...ruleInvoice(spec), lines: freeLines(spec) }, CATALOG, "line", "day0");
    if (day1.outcome !== "finding" || day0.outcome !== "finding") throw new Error("R3 fires");
    const one = ok({ invoice: draftInvoice(spec), findings: day1.findings.map((f) => ({ ...fromRule(f), contractVersionId: "cv-1" })), contracts: [CONTRACT], related: [], customerName: "Harbor Home Goods", legalName: null, runFigure: "1050.00" });
    expect(one.body).toContain(
      "Counting March 3, 2026, the container availability date, as the first day of free time, 5 of those days are chargeable under the contract terms, for USD 750.00.",
    );
    expect(one.requested_amount).toBe("1050.00");
    const zero = ok({ invoice: draftInvoice(spec), findings: day0.findings.map((f) => ({ ...fromRule(f), contractVersionId: "cv-1" })), contracts: [CONTRACT], related: [], customerName: "Harbor Home Goods", legalName: null, runFigure: "1200.00" });
    expect(zero.body).toContain(
      "Counting free time from the day after March 3, 2026, the container availability date, 4 of those days are chargeable under the contract terms, for USD 600.00.",
    );
    expect(zero.requested_amount).toBe("1200.00");

    // A tariff is named as a tariff, a missing section drops its clause, and one free day is singular.
    const tariff: DraftContract = { ...CONTRACT, sourceKind: "carrier_tariff", terms: [{ ...required(CONTRACT.terms[0]), sourceSection: " ", freeDays: 7 }] };
    const named = ok({ invoice: draftInvoice(spec), findings: day1.findings.map((f) => ({ ...fromRule(f), contractVersionId: "cv-1" })), contracts: [tariff], related: [], customerName: "Harbor Home Goods", legalName: null, runFigure: "1050.00" });
    expect(named.body).toContain("Tariff SC-2291 provides 7 free days of demurrage.");
    // A term imported from settings names the settings field as its source. That is not a contract section.
    const imported: DraftContract = { ...CONTRACT, terms: [{ ...required(CONTRACT.terms[0]), sourceSection: "demurrage.free_days" }] };
    const plain = ok({ invoice: draftInvoice(spec), findings: day1.findings.map((f) => ({ ...fromRule(f), contractVersionId: "cv-1" })), contracts: [imported], related: [], customerName: "Harbor Home Goods", legalName: null, runFigure: "1050.00" });
    expect(plain.body).toContain("Service contract SC-2291 provides 7 free days of demurrage.");
    expect(plain.body).not.toContain("free_days");
  });

  it("writes an R4 line from the real rule, and says when the printed days differ from the dates", () => {
    const spec: Spec = {
      number: "EXL-2",
      total: "1000.00",
      lines: [{ id: "ln_1", container: "TGHU8123456", charge: "detention", from: "2026-03-15", to: "2026-03-20", days: 7, rate: "125.00", amount: "1000.00" }],
    };
    const result = arithmetic({ ...ruleInvoice(spec), lines: ruleLines(spec), unresolved: [] });
    if (result.outcome !== "finding") throw new Error("R4 fires");
    const payload = ok({ invoice: draftInvoice(spec), findings: result.findings.map(fromRule), contracts: [], related: [], customerName: "Harbor Home Goods", legalName: null, runFigure: "250.00" });
    expect(payload.body).toContain(
      "The invoice charges detention for container TGHU8123456 from March 15 through March 20, 2026: 6 days at USD 125.00 per day, shown as USD 1,000.00. 6 days at USD 125.00 per day is USD 750.00. The dates span 6 days; the invoice shows 7 days. Please review this charge.",
    );
    expect(payload.requested_amount).toBe("250.00");
    // No invoice date and no B/L on this invoice: both clauses drop, and nothing is invented in their place.
    expect(payload.subject).toBe("Invoice EXL-2: request for review");
    expect(payload.body).toContain("We are writing about invoice EXL-2, for detention, container TGHU8123456. The invoice total is USD 1,000.00.");
  });

  it("writes R5 for several earlier invoices and ranges, counts each overlapping day once, and never says the charge was billed twice", () => {
    const later: Spec = {
      number: "EXL-30",
      date: "2026-05-01",
      total: "3000.00",
      lines: [{ id: "ln_1", container: "TGHU8123456", charge: "demurrage", from: "2026-03-01", to: "2026-03-20", days: 20, rate: "150.00", amount: "3000.00" }],
    };
    const first: Spec = {
      number: "EXL-10",
      date: "2026-03-15",
      total: "1500.00",
      lines: [
        { id: "ln_1", container: "TGHU8123456", charge: "demurrage", from: "2026-03-01", to: "2026-03-04", days: 4, rate: "150.00", amount: "600.00" },
        { id: "ln_2", container: "TGHU8123456", charge: "demurrage", from: "2026-03-10", to: "2026-03-15", days: 6, rate: "150.00", amount: "900.00" },
      ],
    };
    const second: Spec = {
      number: "EXL-20",
      date: "2026-04-01",
      total: "900.00",
      lines: [{ id: "ln_1", container: "TGHU8123456", charge: "demurrage", from: "2026-03-13", to: "2026-03-18", days: 6, rate: "150.00", amount: "900.00" }],
    };
    const result = duplicates([duplicateInvoice(first), duplicateInvoice(second), duplicateInvoice(later)], []);
    if (result.outcome !== "finding") throw new Error("R5 fires");
    const onLater = result.findings.filter((finding) => finding.invoice_id === "EXL-30").map(fromRule);
    expect(onLater).toHaveLength(1);
    // March 1-4 and March 10-18 are 13 days; March 13-15 is covered by two earlier invoices and counted once.
    expect(onLater[0]?.amount).toBe("1950.00");
    const input: DisputeDraftInput = { invoice: draftInvoice(later), findings: onLater, contracts: [], related: [draftInvoice(first), draftInvoice(second)], customerName: "Harbor Home Goods", legalName: null, runFigure: "1950.00" };
    const payload = ok(input);
    expect(payload.body).toContain(
      "This invoice charges demurrage for container TGHU8123456 from March 1 through March 20, 2026. Invoice EXL-10 dated March 15, 2026 also charges demurrage for this container from March 1 through March 4, 2026 and from March 10 through March 15, 2026. Invoice EXL-20 dated April 1, 2026 also charges demurrage for this container from March 13 through March 18, 2026. The charges cover overlapping dates, March 1 through March 4, 2026 and March 10 through March 18, 2026 (13 days). Please clarify the basis for these charges.",
    );
    expect(payload.requested_amount).toBe("1950.00");
    expect(payload.body).not.toMatch(/twice|duplicate/i);
    expect(payload.evidence.filter((item) => item.kind === "related_line")).toHaveLength(3);

    // Each reference has to be found again in the reviewed data. Anything else stops the draft.
    const cases: [string, DisputeDraftInput][] = [
      ["earlier invoice not approved in these checks", { ...input, related: [draftInvoice(first)] }],
      ["two invoices with that number", { ...input, related: [draftInvoice(first), draftInvoice(second), { ...draftInvoice(second), id: "other" }] }],
      ["earlier line changed", { ...input, related: [draftInvoice({ ...first, lines: [required(first.lines[0])] }), draftInvoice(second)] }],
      ["another container", { ...input, related: [draftInvoice(first), draftInvoice({ ...second, lines: [{ ...required(second.lines[0]), container: "OTHR0000001" }] })] }],
      ["another charge", { ...input, related: [draftInvoice(first), draftInvoice({ ...second, lines: [{ ...required(second.lines[0]), charge: "detention" }] })] }],
      ["another currency", { ...input, related: [draftInvoice(first), draftInvoice({ ...second, currency: "EUR" })] }],
      ["not dated before this invoice", { ...input, related: [draftInvoice(first), draftInvoice({ ...second, date: "2026-05-01" })] }],
      ["amount does not match the days", { ...input, findings: [{ ...required(onLater[0]), amount: "2100.00" }] }],
    ];
    for (const [name, broken] of cases) {
      expect(buildDisputeDraft(broken), name).toMatchObject({ ok: false, reason: "facts_unavailable" });
    }
  });

  it("keeps confirmed absent, unreadable, not verified and not applicable apart", () => {
    const spec: Spec = {
      number: "EXL-4",
      date: "2026-03-10",
      bl: "EXLN4471029",
      total: "600.00",
      absent: ["free_time_start", "rates", "cert_rules_compliance", "cert_no_contribution"],
      lines: [{ id: "ln_1", container: "TGHU8123456", charge: "demurrage", from: "2026-03-01", to: "2026-03-04", days: 4, rate: "150.00", amount: "600.00" }],
    };
    const r1 = requiredElements(ruleInvoice(spec));
    if (r1.outcome !== "finding") throw new Error("R1 fires");
    const finding = fromRule(r1.finding);
    const absent = ok({ invoice: draftInvoice(spec), findings: [finding], contracts: [], related: [], customerName: "Harbor Home Goods", legalName: null, runFigure: "600.00" });
    expect(absent.body).toContain(`We could not locate the following information on invoice EXL-4:
- The start date of free time.
- The rate or rates that apply.
- A statement confirming that the charges comply with applicable demurrage and detention regulations.
- A statement confirming that your company's performance did not cause or contribute to the charges.
Please review the invoice and let us know whether it can be corrected, reduced or withdrawn.`);
    expect(absent.body).not.toContain("legible");

    // Approval refuses unreadable and unverified elements today, so these states can't reach a draft yet.
    const mixed = draftInvoice({
      ...spec,
      states: {
        rates: { state: "unreadable", verification: "needs_reground" },
        cert_rules_compliance: { state: "suggested_absent", verification: "needs_reground" },
        cert_no_contribution: { state: "not_applicable", verification: "not_applicable" },
      },
    });
    const payload = ok({ invoice: mixed, findings: [finding], contracts: [], related: [], customerName: "Harbor Home Goods", legalName: null, runFigure: "600.00" });
    expect(payload.body).toContain(`We could not locate the following information on invoice EXL-4:
- The start date of free time.
The following information is not legible on the copy of invoice EXL-4 we received:
- The rate or rates that apply.
Please provide a legible copy.
Please review the invoice and let us know whether it can be corrected, reduced or withdrawn.`);
    // Not verified is left out and recorded; not applicable is not mentioned anywhere.
    expect(payload.body).not.toContain("statement confirming");
    expect(payload.findings[0]?.facts).toMatchObject({
      confirmed_absent: ["free_time_start"],
      unreadable: ["rates"],
      not_verified_left_out: ["cert_rules_compliance"],
    });
    expect(JSON.stringify(payload.findings[0]?.facts)).not.toContain("cert_no_contribution");

    expect(informationState({ state: "present", verification: "verified" })).toBe("present");
    expect(informationState({ state: "present", verification: "ungrounded" })).toBe("not_verified");
    expect(informationState({ state: "suggested_absent", verification: "needs_reground" })).toBe("not_verified");
    expect(informationState({ state: "confirmed_absent", verification: "confirmed_absent" })).toBe("confirmed_absent");
    expect(informationState({ state: "unreadable", verification: "needs_reground" })).toBe("unreadable");
    expect(informationState({ state: "not_applicable", verification: "not_applicable" })).toBe("not_applicable");

    // An unverified header value is never stated: its clause drops, and the preview is told what was left out.
    const unverified = draftInvoice({ ...spec, date: "2026-04-01", bl: "EXLN1", states: { invoice_date: { state: "present", verification: "ungrounded" }, bl_number: { state: "present", verification: "needs_reground" } } });
    const dropped = ok({ invoice: unverified, findings: [finding], contracts: [], related: [], customerName: "Harbor Home Goods", legalName: null, runFigure: "600.00" });
    expect(dropped.body).not.toMatch(/April 1|EXLN1/);
    expect(dropped.facts).toMatchObject({ invoice_date: null, bl_number: null, left_out: ["invoice_date", "bl_number"] });
  });

  it("is deterministic, and stops on a rule version or a format it does not know", () => {
    const input = exampleAInput();
    expect(JSON.stringify(buildDisputeDraft(input))).toBe(JSON.stringify(buildDisputeDraft(structuredClone(input))));
    expect(JSON.stringify(buildDisputeDraft({ ...input, findings: [...input.findings].reverse() }))).toBe(JSON.stringify(buildDisputeDraft(input)));

    const r3 = required(input.findings.find((finding) => finding.rule === "R3"));
    const others = input.findings.filter((finding) => finding.rule !== "R3");
    expect(buildDisputeDraft({ ...input, findings: [...others, { ...r3, ruleVersion: 4 }] })).toEqual({
      ok: false,
      reason: "unknown_rule_version",
      detail: "No template reads R3 version 4.",
    });
    for (const broken of [
      { ...r3, expected: "about 5 chargeable days" },
      { ...r3, actual: "billed 11 days, 1800.00 USD" },
      { ...r3, amount: "1000.00" },
      { ...r3, convention: "day0" },
      { ...r3, contractVersionId: "cv-other" },
      { ...r3, lineIds: ["ln_9"] },
    ]) {
      expect(buildDisputeDraft({ ...input, findings: [...others, broken] }), JSON.stringify(broken)).toMatchObject({ ok: false, reason: "facts_unavailable" });
    }
    // A finding on printed free time has its own version and its own item (printed.test.ts). A contract finding's text
    // under that basis is never read as one.
    expect(buildDisputeDraft({ ...input, findings: [...others, { ...r3, contractVersionId: null, freeTimeBasis: "printed" }] })).toEqual({
      ok: false,
      reason: "unknown_rule_version",
      detail: "No template reads R3 version 3.",
    });
    expect(buildDisputeDraft({ ...input, findings: [...others, { ...r3, ruleVersion: 4, contractVersionId: null, freeTimeBasis: "printed" }] })).toEqual({
      ok: false,
      reason: "facts_unavailable",
      detail: `R3: ${PRINTED_RUN_AGAIN}.`,
    });
    // An R2 in any other form (an upstream clock, say) stops the draft; it is never reworded.
    const r2 = found("R2", 2, ["ln_1", "ln_2"], "2675.00", "issued within 30 days of the upstream invoice", "issued 2026-04-20", ["invoice_date"]);
    expect(buildDisputeDraft({ ...input, findings: [r2] })).toMatchObject({ ok: false, reason: "facts_unavailable" });
  });
});

describe("dispute email money", () => {
  const invoice = draftInvoice(exampleA());
  const r1 = found("R1", 2, ["ln_1", "ln_2"], "2675.00", "", "", ["rates"]);
  const r3 = { ...found("R3", 3, ["ln_1"], "1050.00", "", "", ["amount"]), dayAmounts: exampleADays };
  const r4 = found("R4", 1, ["ln_2"], "125.00", "", "", ["amount"]);
  const r4Total = found("R4", 1, ["ln_1", "ln_2"], "200.00", "", "", ["total_due", "amount"]);
  const r5 = { ...found("R5", 1, ["ln_1"], "450.00", "", "", ["rate"]), dayAmounts: exampleAOverlap };

  it("is exactly counted(): each day once, whole-invoice findings never added on top", () => {
    const lines = invoice.lines.map((line) => ({ id: line.lineId, charged_from: line.from, charged_to: line.to, rate: line.rate, amount: line.amount }));
    const element: ElementValue = { state: "present", text: "2,675.00", value: "2675.00", page: 1 };
    const asCounted = (list: DraftFinding[]) =>
      counted({ currency: "USD", lines, elements: { total_due: element } }, list.map((f) => ({ rule: f.rule as Finding["rule"], line_ids: f.lineIds, disputable_amount: f.amount, evidence: f.evidence, day_amounts: f.dayAmounts ?? null }))).amount.toFixed(2);
    for (const findings of [[r3, r4, r5], [r1, r3], [r1, r3, r4, r4Total, r5], [r4Total, r4], [r5]]) {
      const amounts = disputeAmounts({ invoice, findings, runFigure: "2675.00" });
      expect(amounts.original_total).toBe(asCounted(findings));
      expect(amounts.requested_amount).toBe(asCounted(findings.filter((f) => f.rule !== "R1")));
    }
    // R1 at 2,675.00 beside R3 at 1,050.00: the total is the invoice's, the request is R3's alone.
    expect(disputeAmounts({ invoice, findings: [r1, r3], runFigure: "2675.00" })).toEqual({
      original_total: "2675.00",
      original_total_state: "complete",
      requested_amount: "1050.00",
      amount_state: "established",
      amount_reason: null,
    });
    expect(disputeAmounts({ invoice, findings: [r3, r4, r5], runFigure: "1625.00" }).requested_amount).toBe("1625.00");
  });

  it("leaves an amount it can't establish empty, with the true reason, never 0.00", () => {
    const none = { requested_amount: null, amount_state: "not_established" };
    expect(disputeAmounts({ invoice, findings: [r1], runFigure: "2675.00" })).toMatchObject({ ...none, original_total: "2675.00", amount_reason: "whole_invoice_only" });
    const manual = found("manual", 1, ["ln_2"], "500.00", "", "", ["amount"]);
    expect(disputeAmounts({ invoice, findings: [manual, r3], runFigure: "1050.00" })).toMatchObject({
      ...none,
      original_total: "1050.00",
      original_total_state: "excludes_manual",
      amount_reason: "manual_finding_not_combined",
    });
    expect(disputeAmounts({ invoice, findings: [{ ...r3, currency: "EUR" }], runFigure: "1050.00" })).toMatchObject({
      ...none,
      original_total: null,
      original_total_state: "not_calculable",
      amount_reason: "currency_mismatch",
    });
    // No valid printed total: counted() has no cap, so there is no total and no request.
    for (const total of [{ text: "$2,675.00", value: null }, { text: "-5.00", value: "-5.00" }]) {
      const elements = invoice.elements.map((element) => (element.key === "total_due" ? { ...element, ...total } : element));
      const result = disputeAmounts({ invoice: { ...invoice, elements }, findings: [r3], runFigure: "1050.00" });
      expect(result, total.text).toMatchObject({ ...none, original_total: null, original_total_state: "not_calculable", amount_reason: "printed_total_not_valid" });
    }
    const absentTotal = invoice.elements.map((element) => (element.key === "total_due" ? { ...element, state: "confirmed_absent", text: null, value: null, page: null } : element));
    expect(disputeAmounts({ invoice: { ...invoice, elements: absentTotal }, findings: [r3], runFigure: "1050.00" }).amount_reason).toBe("printed_total_not_valid");
    // The run recorded no figure for the invoice: unknown, not zero.
    expect(disputeAmounts({ invoice, findings: [r3], runFigure: null })).toMatchObject({ ...none, original_total: null, original_total_state: "not_calculable", amount_reason: "calculated_amount_unknown" });
    // counted() comes to 0.00: findings of 0.00, or a line with no valid printed amount.
    const allOwed = exampleADays.map((item) => ({ ...item, amount: "150.00" }));
    expect(disputeAmounts({ invoice, findings: [{ ...r3, amount: "0.00", dayAmounts: allOwed }], runFigure: "0.00" })).toMatchObject({ ...none, original_total: "0.00", original_total_state: "complete", amount_reason: "calculated_amount_zero" });
    const gone = disputeAmounts({ invoice: { ...invoice, lines: invoice.lines.filter((line) => line.lineId !== "ln_2") }, findings: [r4], runFigure: "125.00" });
    expect(gone).toMatchObject({ ...none, original_total: "0.00", amount_reason: "calculated_amount_zero" });
  });
});

describe("dispute email wording", () => {
  const BANNED = [
    "violat", "unlawful", "illegal", "liable", "liability", "entitled", "entitlement", "must refund", "required to refund", "owe",
    "shipping act", "fmc", "federal", "regulation requires", "complaint", "penalt", "litigation", "lawsuit", "attorney", "legal",
    "duplicate", "billed twice", "double bill", "incorrectly", "wrongly", "strong claim", "demand", "30 days", "30-day", "cfr", "u.s.c",
  ];

  it("holds no legal conclusion, threat, entitlement or duplicate-billing claim in any template", () => {
    // Template language only. Reviewed invoice data (a carrier named "FMC Lines", say) is not scanned.
    const language = [...Object.values(DISPUTE_TEMPLATES), ...Object.values(LATE_REQUEST_TEXT), ...Object.values(DISPUTE_ELEMENT_PHRASES)].join("\n").toLowerCase();
    for (const phrase of BANNED) {
      // The two statements are the owner's wording and name "regulations" once; nothing else may.
      // Whole words or word beginnings: "owe" must not be found inside "allowed".
      expect(new RegExp(`\\b${phrase.replace(/\./g, "\\.")}`).test(language), phrase).toBe(false);
    }
    expect(language.match(/regulations/g)).toHaveLength(1);
    expect(language).toContain("cover overlapping dates");
    expect(language).toContain("clarify the basis for both charges");
  });

  it("writes as the customer's authorized representative, and writes nothing without the customer's name", () => {
    const payload = ok(exampleAInput());
    expect(payload.body.split("\n").slice(0, 3)).toEqual([
      "Hello,",
      "",
      "Tidemark writes on behalf of Harbor Home Goods, the billed party for this invoice, who has authorized us to handle this review. The authorization is attached.",
    ]);
    // The authorization is marked as required before submission. Nothing says one is on file or attached.
    expect(payload.facts.customer_name).toBe("Harbor Home Goods");
    expect(payload.facts.authorization).toEqual({ required_before_submission: true, document: null });
    expect(JSON.stringify(payload.facts)).not.toMatch(/on_file|suggested/);
    expect(payload.attachments.every((item) => item.role === "invoice" || item.role === "related_invoice")).toBe(true);
    // The attachment list holds stored documents only. The authorization has no file until D3.
    expect(payload.attachments.map((item) => item.role)).not.toContain("authorization");
    for (const customerName of [null, "", "  \n "]) {
      expect(buildDisputeDraft({ ...exampleAInput(), customerName })).toMatchObject({ ok: false, reason: "facts_unavailable", detail: "The customer's legal name is missing from the customer record." });
    }
    expect(ok({ ...exampleAInput(), customerName: " Harbor\nHome  Goods " }).body).toContain("on behalf of Harbor Home Goods, the billed party");
    expect(DISPUTE_ELEMENT_PHRASES.billed_party_basis).toBe("The basis for billing the billed party for these charges.");
  });

  it("names the verified legal name, and records that none is on file when the display name stands in", () => {
    const named = ok({ ...exampleAInput(), legalName: { id: "ln-1", name: " Harbor Home Goods,\nLLC " } });
    expect(named.template_version).toBe("dispute-email-v4");
    expect(named.body.split("\n")[2]).toBe(
      "Tidemark writes on behalf of Harbor Home Goods, LLC, the billed party for this invoice, who has authorized us to handle this review. The authorization is attached.",
    );
    expect(named.facts.customer_name).toBe("Harbor Home Goods, LLC");
    expect(named.facts.legal_name).toEqual({ id: "ln-1", name: "Harbor Home Goods, LLC" });
    // Without a legal name the draft is still written, with the display name, and says so.
    const display = ok({ ...exampleAInput(), legalName: null });
    expect(display.body).toContain("on behalf of Harbor Home Goods, the billed party");
    expect(display.facts.legal_name).toBeNull();
    // A blank legal name is no legal name.
    expect(ok({ ...exampleAInput(), legalName: { id: "ln-2", name: "  " } }).facts.legal_name).toBeNull();
    expect(buildDisputeDraft({ ...exampleAInput(), customerName: null, legalName: { id: "ln-3", name: "Harbor Home Goods LLC" } })).toMatchObject({ ok: true });
  });

  it("fills the package strings: the signature, the reference footer and the resent subject", () => {
    expect(fillTemplate("footer_reference", { reference: "TM-0123ABCD" })).toBe("Tidemark ref: TM-0123ABCD");
    expect(fillTemplate("subject_resent", { subject: "Invoice 1: request for review" })).toBe("Resent: Invoice 1: request for review");
    expect(fillTemplate("signature", { signer_name: "Ada Park", firm_name: "Tidemark", address: "audits@tidemarkaudit.com", customer: "Harbor Home Goods, LLC" })).toBe(
      "Ada Park\nTidemark\naudits@tidemarkaudit.com\nOn behalf of Harbor Home Goods, LLC",
    );
    // Never in a draft: only a package adds them. The draft ends where the signature begins.
    const payload = ok(exampleAInput());
    expect(payload.body.endsWith("\n\nThank you,")).toBe(true);
    expect(payload.body).not.toContain("Tidemark ref:");
    expect(payload.subject).not.toMatch(/^Resent: /);
  });

  it("uses {{name}} placeholders only, fills every one, and refuses a value with no place", () => {
    for (const [name, text] of Object.entries(DISPUTE_TEMPLATES)) {
      expect(text.replace(/\{\{[a-z_0-9]+\}\}/g, ""), name).not.toMatch(/[{}$<>%[\]]/);
    }
    expect(() => fillTemplate("opening_dated", {})).toThrow(/no value for date/);
    expect(() => fillTemplate("greeting", { name: "x" })).toThrow(/does not use name/);
    // A value is never scanned again.
    expect(fillTemplate("opening_dated", { date: "{{invoice_number}}" })).toBe(" dated {{invoice_number}}");
    for (const payload of [ok(exampleAInput())]) {
      expect(payload.subject + payload.body).not.toMatch(/\{\{|\}\}|\$\{|<%|%>|\[object |undefined|null|NaN/);
    }
    expect(Object.keys(DISPUTE_ELEMENT_PHRASES).sort()).toEqual([...ELEMENT_KEYS].sort());
  });

  it("pins the late paragraph to its own version, apart from the draft template", () => {
    // The owner's exact words (2027-01-01). A change needs a new version here and in dispute_late_text, and never touches a draft.
    expect({ version: LATE_REQUEST_VERSION, ...LATE_REQUEST_TEXT }).toEqual({
      version: "late-request-v1",
      invoice:
        "Your time frame for disputing this invoice has passed. Based on the time frame printed on the invoice, the last day was {{last_day}}. We ask you to review the charges anyway.",
      other: "Your time frame for disputing this invoice has passed. The last day was {{last_day}}. We ask you to review the charges anyway.",
    });
    // The database finds the paragraph's place by these words: a blank line, then the intro, in both its forms.
    for (const intro of [DISPUTE_TEMPLATES.intro_one, DISPUTE_TEMPLATES.intro_many]) expect(intro.startsWith("We reviewed the invoice and ask you to look at the following item")).toBe(true);
  });

  it("pins the template text to its version: change the text, add a version", () => {
    const text = JSON.stringify([DISPUTE_TEMPLATES, DISPUTE_ELEMENT_PHRASES, DISPUTE_MONTHS]);
    const pinned: Record<string, string> = {
      "dispute-email-v1": "1ba3bb50403bafc41b3cc937aef7c91b07269f62cb49c7b194882ded07d5c113",
      "dispute-email-v2": "f6b8655d2edc68944baa6e0fd241fc4f4262ab7c9c60c5f4517cc28c970f81c7",
      "dispute-email-v3": "7561471c7eb73b3285c1dabd76a029a9589b4324d60f5dc584a9f45962b1929b",
      "dispute-email-v4": "d9390e9d0b78f5e60a8740d20c7a741623683fdbcfbf17d7e1317257efb43737",
    };
    expect(DISPUTE_TEMPLATE_VERSION).toBe(DISPUTE_TEMPLATE_VERSIONS[DISPUTE_TEMPLATE_VERSIONS.length - 1]);
    expect(new Set(DISPUTE_TEMPLATE_VERSIONS).size).toBe(DISPUTE_TEMPLATE_VERSIONS.length);
    for (const version of DISPUTE_TEMPLATE_VERSIONS) expect(version).toMatch(/^[a-z0-9-]{1,60}$/);
    // If this fails, the wording changed. Append a new version to DISPUTE_TEMPLATE_VERSIONS and pin it here;
    // never edit the hash of a version that has shipped.
    expect(createHash("sha256").update(text).digest("hex")).toBe(pinned[DISPUTE_TEMPLATE_VERSION]);
    // v4 only adds strings: without them, every word is v3's.
    const added = /^(?:r3p_.*|amount_.*|item_(?:one|many)(?:_first)?)$/;
    const v3 = Object.fromEntries(Object.entries(DISPUTE_TEMPLATES).filter(([name]) => !added.test(name)));
    expect(createHash("sha256").update(JSON.stringify([v3, DISPUTE_ELEMENT_PHRASES, DISPUTE_MONTHS])).digest("hex")).toBe(pinned["dispute-email-v3"]);
  });
});

// ---------------------------------------------------------------------------

function exampleA(): Spec {
  return {
    number: "EXL-240420",
    date: "2026-04-20",
    bl: "EXLN4471029",
    total: "2675.00",
    availability: "2026-03-03",
    lines: [
      { id: "ln_1", container: "TGHU8123456", charge: "demurrage", from: "2026-03-03", to: "2026-03-14", days: 12, rate: "150.00", amount: "1800.00" },
      { id: "ln_2", container: "TGHU8123456", charge: "detention", from: "2026-03-15", to: "2026-03-20", days: 6, rate: "125.00", amount: "875.00" },
    ],
  };
}

/** Example A's days: seven free (March 3-9), then five owed at 150.00. The overlap is March 10-12. */
const exampleADays = Array.from({ length: 12 }, (_, index) => ({ day: `2026-03-${String(index + 3).padStart(2, "0")}`, amount: index < 7 ? "0.00" : "150.00" }));
const exampleAOverlap = ["2026-03-10", "2026-03-11", "2026-03-12"].map((day) => ({ day, amount: "150.00", earlier_invoice_id: "invoice-EXL-240402" }));

function exampleAInput(): DisputeDraftInput {
  const earlier = draftInvoice({
    number: "EXL-240402",
    date: "2026-04-02",
    total: "450.00",
    lines: [{ id: "ln_1", container: "TGHU8123456", charge: "demurrage", from: "2026-03-10", to: "2026-03-12", days: 3, rate: "150.00", amount: "450.00" }],
  });
  return {
    invoice: draftInvoice(exampleA()),
    findings: [
      { ...found("R3", 3, ["ln_1"], "1050.00", "5 chargeable days, 750.00 USD (counting 2026-03-03 as day 1)", "billed 12 days, 1800.00 USD", ["container_availability_date", "applicable_rule", "charged_from", "charged_to", "amount"]), convention: "day1", contractVersionId: "cv-1", dayAmounts: exampleADays },
      found("R4", 1, ["ln_2"], "125.00", "6 days, 750.00 USD", "printed 6 days, 875.00 USD", ["charged_from", "charged_to", "days", "rate", "amount"]),
      { ...found("R5", 1, ["ln_1"], "450.00", "no overlapping charge with EXL-240402 (2026-03-10 through 2026-03-12)", "3 days, 2026-03-10 through 2026-03-12, at 150.00 USD per day", ["container", "charged_from", "charged_to", "rate"]), dayAmounts: exampleAOverlap },
    ],
    contracts: [CONTRACT],
    related: [earlier],
    customerName: "Harbor Home Goods", legalName: null, runFigure: "1625.00",
  };
}

function ok(input: DisputeDraftInput): DisputeDraftPayload {
  const result = buildDisputeDraft(input);
  if (!result.ok) throw new Error(`${result.reason}: ${result.detail}`);
  return result.payload;
}

function found(rule: string, ruleVersion: number, lineIds: string[], amount: string, expected: string, actual: string, fields: string[]): DraftFinding {
  return {
    findingStatusId: `status-${rule}-${lineIds.join("+")}`,
    findingId: `finding-${rule}-${lineIds.join("+")}`,
    rule,
    ruleVersion,
    lineIds,
    evidence: fields.map((field) => ({ page: 1, field })),
    expected,
    actual,
    amount,
    currency: "USD",
    convention: null,
    contractVersionId: null,
  };
}

/** A rule's own finding, as the stored claim holds it. The explanation is deliberately not carried. */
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

function elementText(spec: Spec, key: ElementKey): { text: string; value: string } {
  if (key === "invoice_date") return { text: spec.date ?? "", value: spec.date ?? "" };
  if (key === "bl_number") return { text: spec.bl ?? "", value: spec.bl ?? "" };
  if (key === "total_due") return { text: spec.total ?? "", value: spec.total ?? "" };
  if (key === "container_availability_date") return { text: spec.availability ?? "2026-01-01", value: spec.availability ?? "2026-01-01" };
  if (key === "applicable_rule") return { text: "Service contract SC-2291", value: "Service contract SC-2291" };
  return { text: "seen", value: "seen" };
}

function missing(spec: Spec, key: ElementKey): boolean {
  if ((spec.absent ?? []).includes(key)) return true;
  if (key === "invoice_date") return spec.date === undefined;
  if (key === "bl_number") return spec.bl === undefined;
  if (key === "total_due") return spec.total === undefined;
  return false;
}

/** The invoice as the rules read it. Elements the spec leaves out are confirmed absent only when listed. */
function ruleInvoice(spec: Spec): { invoice_number: string; currency: string; lines: { id: string; amount: string }[]; elements: Record<ElementKey, ElementValue | ConfirmedAbsent> } {
  const elements = {} as Record<ElementKey, ElementValue | ConfirmedAbsent>;
  for (const key of ELEMENT_KEYS) {
    if ((spec.absent ?? []).includes(key)) elements[key] = confirmedAbsentFromStore();
    else if (key === "earliest_return_date" || missing(spec, key)) elements[key] = { state: "not_applicable", page: null };
    else elements[key] = { state: "present", page: 1, ...elementText(spec, key) };
  }
  return { invoice_number: spec.number, currency: spec.currency ?? "USD", lines: spec.lines.map((line) => ({ id: line.id, amount: line.amount })), elements };
}

function ruleLines(spec: Spec) {
  return spec.lines.map((line) => ({
    id: line.id,
    charged_from: line.from,
    charged_to: line.to,
    days: String(line.days),
    rate: line.rate,
    amount: line.amount,
    page: 1,
    from_page: 1,
    to_page: 1,
    days_page: 1,
    rate_page: 1,
    amount_page: 1,
  }));
}

function freeLines(spec: Spec) {
  return spec.lines.map((line) => ({
    id: line.id,
    container: line.container,
    charge: line.charge,
    charged_from: line.from,
    charged_to: line.to,
    amount: line.amount,
    from_page: 1,
    to_page: 1,
    amount_page: 1,
  }));
}

function duplicateInvoice(spec: Spec) {
  return {
    ...ruleInvoice(spec),
    billing_party: "Example Line",
    unresolved: [],
    lines: spec.lines.map((line) => ({
      id: line.id,
      container: line.container,
      charge: line.charge,
      charged_from: line.from,
      charged_to: line.to,
      rate: line.rate,
      amount: line.amount,
      container_page: 1,
      from_page: 1,
      to_page: 1,
      rate_page: 1,
    })),
  };
}

/** The same invoice as stored rows. */
function draftInvoice(spec: Spec): DraftInvoice {
  const lines: DraftLine[] = spec.lines.map((line) => ({
    id: `${spec.number}-${line.id}`,
    lineId: line.id,
    container: line.container,
    charge: line.charge,
    from: line.from,
    to: line.to,
    days: line.days,
    rate: line.rate,
    amount: line.amount,
    sinceRevision: "0",
  }));
  return {
    id: `invoice-${spec.number}`,
    number: spec.number,
    currency: spec.currency ?? "USD",
    documentId: `document-${spec.number}`,
    documentSha256: "a".repeat(64),
    lines,
    elements: ELEMENT_KEYS.map((key) => {
      const override = spec.states?.[key];
      const absent = (spec.absent ?? []).includes(key);
      const none = key === "earliest_return_date" || (!absent && missing(spec, key));
      const state = override?.state ?? (absent ? "confirmed_absent" : none ? "not_applicable" : "present");
      const seen = state === "present" || state === "unreadable";
      return {
        key,
        state,
        text: seen ? elementText(spec, key).text || "smudge" : null,
        value: state === "present" ? elementText(spec, key).value : null,
        page: seen ? 1 : null,
        verification: override?.verification ?? (absent ? "confirmed_absent" : none ? "not_applicable" : "verified"),
        fieldVersion: "1",
      };
    }),
  };
}

function required<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new Error("A required value is missing.");
  return value;
}
