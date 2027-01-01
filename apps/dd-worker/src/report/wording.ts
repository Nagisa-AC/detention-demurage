/**
 * Counsel wording for the client report.
 * Every sentence in the letter, the summary, the findings, the exhibits, and the scope page is in this file.
 * Callers fill numbers, dates, invoice numbers, and names. They do not write sentences.
 * An amount given to a function here is already printed with its currency ("$500.00").
 */

import {
  addDays,
  CAP_UNAVAILABLE,
  CONTRACT_MISSING,
  countedParts,
  FRAGMENTS_UNRESOLVED,
  NO_PRINTED_TOTAL,
  PRINTED_MISSING,
  R5_SAME_DATE,
  SET_BILLER_KIND,
  TOTAL_NEGATIVE,
  TOTAL_UNREADABLE,
  TOTAL_UNRESOLVED,
  type CountedFinding,
  type CountedParts,
  type DayAmount,
} from "dd-core";
import { formatMoney, moneyInText, sumAmounts } from "./format.js";

export const REPORT_SERIES = "TMR";
export const ISSUANCE_LIMIT_DAYS = 30;
/** A finding says so when its invoice is older than this many days. */
export const OLD_INVOICE_DAYS = 30;

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

const COUNT_WORDS = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
] as const;

const R1_KNOWN_OMISSION =
  "Free time start; Free time end; Rules certification; No-contribution certification";

const ABSENT_SEARCH: Record<string, string> = {
  "Free time start": "Free-time start",
  "Free time end": "Free-time end",
  "Rules certification": "rules compliance",
  "No-contribution certification": "no contribution",
};

export type RateBand = { fromDay: number; toDay?: number; perDay: string };

export type ReportLine = {
  id: string;
  container: string;
  chargedFrom: string;
  chargedTo: string;
  days: number;
  rate: string;
  amount: string;
  /** The page the amount is printed on. Null or absent when the read did not record it. */
  page?: number | null;
};

export type ReportFindingInput = {
  rule: string;
  /** Display label for the rule set. Absent on a finding stored before rule sets. */
  ruleSet?: string;
  citations: readonly string[];
  lineIds: readonly string[];
  expected: string;
  actual: string;
  amount: string;
  explain: string;
  evidence: readonly { page: number | null; field: string }[];
  /** R3: "printed" when the free time came from the invoice itself. Absent or null otherwise. */
  freeTimeBasis?: "contract" | "printed" | null;
  /** R3 and R5: the days behind the amount. Null when none are stored. */
  dayAmounts?: readonly DayAmount[] | null;
};

/** Something to mark in an invoice picture. An amount is unformatted ("3450.00") and a date is ISO. */
export type Needle = { kind: "text" | "amount" | "date"; value: string };

export type CardCopy = {
  title: string;
  tableTitle: string;
  tableDetail: string;
  body: string;
  exhibit: string;
  calc: { label: string; value: string; tag: boolean }[];
  needles: Needle[];
  pages: number[];
  /** True when every charge line must be in the picture, because the finding is about their sum. */
  everyLine: boolean;
  /** True when the calculation ends with the corrected total of the invoice's lines. */
  correctTotal: boolean;
  extraInvoices: string[];
};

export function countWord(count: number): string {
  return COUNT_WORDS[count] ?? String(count);
}

export function capitalize(text: string): string {
  if (text === "") return text;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function longDate(iso: string): string {
  const parts = dateParts(iso);
  if (parts === null) return iso;
  return `${MONTHS[parts.month - 1]} ${parts.day}, ${parts.year}`;
}

export function monthDay(iso: string): string {
  const parts = dateParts(iso);
  if (parts === null) return iso;
  return `${MONTHS[parts.month - 1]} ${parts.day}`;
}

export function shortMonthDay(iso: string): string {
  const parts = dateParts(iso);
  if (parts === null) return iso;
  return `${SHORT_MONTHS[parts.month - 1]} ${parts.day}`;
}

/** "January 20 to June 20, 2026" when the year is shared. */
export function dateSpan(dates: readonly string[]): string | null {
  const usable = dates.filter((date) => dateParts(date) !== null).sort();
  const first = usable[0];
  const last = usable[usable.length - 1];
  if (first === undefined || last === undefined) return null;
  // One date (one invoice, or every invoice dated the same day) is a date, not a range.
  if (first === last) return longDate(first);
  // "January 20 to 25, 2026" in one month, "January 20 to June 20, 2026" in one year, both years otherwise.
  return monthSpan(first, last, true);
}

export function carrierPhrase(names: readonly string[]): string {
  const unique = [...new Set(names.map((name) => name.trim()).filter((name) => name !== ""))].sort();
  if (unique.length === 0) return "the carriers named on the invoices";
  if (unique.length === 1) return unique[0] ?? "the carrier";
  if (unique.length === 2) return `${unique[0]} and ${unique[1]}`;
  return `${unique.slice(0, -1).join(", ")}, and ${unique[unique.length - 1]}`;
}

export function reviewedParagraph(invoiceCount: number, carrier: string, span: string | null): string {
  const count = countWord(invoiceCount);
  const dated = span === null ? "" : `, dated ${span}`;
  const noun = invoiceCount === 1 ? "invoice" : "invoices";
  return `We have reviewed the ${count} demurrage ${noun} you sent from ${carrier}${dated}.`;
}

export function containSentence(findingInvoices: number): string {
  if (findingInvoices === 0) {
    return "None contain charges that can be disputed under the Federal Maritime Commission's billing rules or the carrier's own schedule.";
  }
  const opening = findingInvoices === 1 ? "One contains" : `${capitalize(countWord(findingInvoices))} contain`;
  return `${opening} charges that can be disputed under the Federal Maritime Commission's billing rules or the carrier's own schedule.`;
}

export function largestParagraph(text: string | null): string {
  const closer = "Each finding is set out in the enclosed report with the calculation and a copy of the relevant part of the invoice.";
  if (text === null) return closer;
  return `${text} ${closer}`;
}

// Each "largest item" sentence names the invoice that carries the finding first. R5 then names the earlier invoice.

/** `gap` is null when the days between are not recorded. */
export function largestR2(invoice: string, gap: number | null): string {
  if (gap === null) return `The largest item is ${invoice}, issued after the charges ended, beyond the ${ISSUANCE_LIMIT_DAYS} days the rules allow.`;
  const word = gap === 1 ? "day" : "days";
  return `The largest item is ${invoice}, issued ${gap} ${word} after the charges ended, beyond the ${ISSUANCE_LIMIT_DAYS} days the rules allow.`;
}

export function largestR3(amount: string, invoice: string): string {
  return `The largest item is ${amount} on ${invoice} charged during free time.`;
}

export function largestR3AndR5(amount: string, invoice: string, earlier: readonly string[]): string {
  return `The largest item is ${amount} on ${invoice}, for charges during free time and days already billed on ${joinLabels(earlier)}.`;
}

/** `lines` is how many charge lines are wrong, `total` whether the printed total is. */
export function largestR4(amount: string, invoice: string, lines: number, total: boolean): string {
  const why = lines === 0
    ? "the total is more than the charges add up to"
    : total
      ? `${lines === 1 ? "a charge" : "some charges"} and the total are ${lines === 1 ? "both" : "all"} too high`
      : lines === 1
        ? "a charge is more than its days times its daily rate"
        : "some charges are more than their days times the daily rate";
  return `The largest item is ${amount} on ${invoice}, where ${why}.`;
}

/** How many line findings and whether a total finding are among an invoice's math errors. */
export function mathErrors(findings: readonly Pick<ReportFindingInput, "rule" | "explain">[]): { lines: number; total: boolean } {
  const math = findings.filter((finding) => finding.rule === "R4");
  return { lines: math.filter((finding) => parseR4Line(finding.explain) !== null).length, total: math.some((finding) => parseR4Total(finding.explain) !== null) };
}

export function largestR5(amount: string, invoice: string, earlier: string): string {
  return `The largest item is ${amount} on ${invoice} for days already billed on ${earlier}.`;
}

export function largestR1(amount: string, invoice: string): string {
  return `The largest item is ${amount} on ${invoice}, an invoice missing required information.`;
}

export function largestManual(amount: string, invoice: string): string {
  return `The largest item is ${amount} on ${invoice}, recorded by a reviewer.`;
}

const NO_FEE = "If we recover or stop nothing, there is no fee.";

/** In the letter: the three words an accounts payable reader may not know. */
export function termsParagraph(): string {
  return "Demurrage is what a carrier or terminal charges when a container stays at the port too long. Detention is what a carrier charges when its container is kept away from the port too long. Free time is the number of days you get before either charge starts.";
}

/** Next to a finding whose invoice was more than 30 days old when the report was requested. */
export function oldInvoiceNotice(): string {
  return `This invoice is more than ${OLD_INVOICE_DAYS} days old. The carrier's dispute window may have passed, and the carrier may refuse to review it.`;
}

export function approvalParagraph(carrier: string): string {
  return `With your approval, we will submit these disputes to ${carrier} on your behalf and handle the correspondence. ${NO_FEE} We'll email you when each dispute is ready. You review and approve it in the customer portal before we send anything.`;
}

/**
 * In place of "None contain charges that can be disputed" when no finding has an amount but a finding is
 * unconfirmed or a check could not run: the invoices are not cleared, so the letter does not say they are.
 */
export function noConfirmedAmountSentence(): string {
  return "We identified no confirmed overcharge amount. See the Scope section for findings and checks requiring additional information.";
}

export function noFindingsParagraph(): string {
  return "None of these invoices contain a charge that can be disputed under those rules.";
}

export function enclosureLine(reportNumber: string): string {
  return `Enclosure: Demurrage and Detention Audit, report ${reportNumber}`;
}

export function reLine(reportNumber: string): string {
  return `Re: Demurrage and detention audit · report ${reportNumber}`;
}

export function attentionLine(customerName: string): string {
  return `${customerName}\nAttention: Accounts Payable`;
}

export function summarySub(carrier: string, span: string | null, issued: string): string {
  const dated = span === null ? `Invoices from ${carrier}` : `Invoices from ${carrier} dated ${span}`;
  return `${dated} · issued ${issued}`;
}

/** Under the amount when the two ways of counting free days give different totals. Nothing when they match. */
export function conventionNote(otherAmount: string | null): string {
  return otherAmount === null ? "" : `${otherAmount} if free days are counted the other way (see Scope)`;
}

export function findingsTotalLabel(billed: string, correct: string, remaining = false): string {
  return remaining ? `Billed ${billed} → remaining after identified overcharges ${correct}` : `Billed ${billed} → correct ${correct}`;
}

/** The balance column's heading and card label: "remaining" whenever unresolvedCharge() is true. */
export function balanceLabels(remaining: boolean): { header: string; card: string } {
  return remaining
    ? { header: "Billed → remaining", card: REMAINING_LABEL }
    : { header: "Billed → correct", card: "Correct" };
}

/**
 * True when an R3 finding keeps a charge pending review: one that may be day 0, one charged before the printed
 * free-time start, or any kept when the printed free time starts before availability. Its balance may hold
 * further recovery.
 */
export function unresolvedCharge(findings: readonly Pick<ReportFindingInput, "rule" | "explain" | "freeTimeBasis">[]): boolean {
  return findings.some((finding) => {
    if (finding.rule !== "R3" || finding.freeTimeBasis !== "printed") return false;
    const parsed = parsePrintedR3(finding.explain);
    return parsed !== null && isUnresolved(parsed);
  });
}

export function billedNote(amount: string): string {
  return `${amount} billed`;
}

export function findingsNote(count: number): string {
  return count === 1 ? "1 finding" : `${count} findings`;
}

export function largestNote(ruleLabel: string, amount: string): string {
  return `${ruleLabel} · ${amount}`;
}

export function amberNote(): string {
  return "Amber: the amount depends on how free-time days are counted (see Scope). Each dollar is counted once.";
}

/** The fee tile's words after the percentage. */
export const FEE_UNIT = "of what we recover or stop";

/** What the fee is charged on. `fee` is the customer's own percentage, or a dash when the run recorded no settings. */
export function feeSentence(fee: string): string {
  const rate = /^\d/.test(fee) ? `${fee} ${FEE_UNIT}` : `a share ${FEE_UNIT}, set in your agreement`;
  return `Our fee is ${rate}. You pay only for a refund, a final and unconditional credit you can use, or a reduction or waiver of an unpaid charge.`;
}

export function nextSteps(carrier: string, fee: string): string[] {
  return [
    `You review and approve each dispute in the customer portal. We send nothing to ${carrier} before you approve it.`,
    `We send each dispute to the carrier's dispute contact with the invoice pages attached. We follow up until the carrier answers.`,
    `We report each outcome. ${feeSentence(fee)}`,
  ];
}

/** What a sample audit report calls an amount: never "in dispute", because nothing has been disputed. */
export const AMOUNT_LABEL = "In dispute";
export const SAMPLE_AMOUNT_LABEL = "Potential overcharge";

/** Under the coverage line on the cover and atop the summary of a sample audit report. */
export function sampleNotice(): string {
  return "Free sample audit. The amounts in this report are potential overcharges our checks found on the invoices you sent. Nothing has been disputed with the carrier and nothing has been recovered.";
}

export function sampleCloseParagraph(carrier: string): string {
  return `We have not contacted ${carrier}, and no amount has been disputed or recovered. If you would like us to dispute these charges for you, reply to this letter and we will send our service agreement. ${NO_FEE}`;
}

/** The sample close when no finding has an amount: there are no charges to offer to dispute. */
export function sampleNoChargesCloseParagraph(carrier: string): string {
  return `We have not contacted ${carrier}, and no amount has been disputed or recovered.`;
}

export function sampleEnclosureLine(reportNumber: string): string {
  return `Enclosure: Sample demurrage and detention audit, report ${reportNumber}`;
}

export function sampleNextSteps(carrier: string, fee: string): string[] {
  return [
    `You sign our service agreement and authorize us to dispute these charges with ${carrier} for you.`,
    `We send each dispute to the carrier's dispute contact with the invoice pages attached. We follow up until the carrier answers.`,
    `We report each outcome. ${feeSentence(fee)}`,
  ];
}

export function sampleLimitationsParagraph(): string {
  return "These amounts are potential overcharges, not money recovered. No dispute has been filed. If one is, the carrier may accept, reduce or reject it, and the amount recovered may differ. This report is not legal advice.";
}

export function sampleNoAmountTag(): string {
  return "No potential overcharge";
}

export function exhibitIntro(): string {
  return "Each exhibit is part of the invoice as received. Outlines mark the items discussed.";
}

/** The five checks, in the order the Method paragraph and the scope table name them. */
export const CHECKS = ["R1", "R2", "R3", "R4", "R5"] as const;
export type CheckRule = (typeof CHECKS)[number];

/** What each check looks for, as the Method paragraph says it. */
const CHECK_METHOD: Record<CheckRule, string> = {
  R1: "the information the federal billing rules require",
  R2: "invoice timing",
  R3: "charges during free time",
  R4: "math errors",
  R5: "days billed twice",
};

/** A check's short name in a scope table "Not checked" note. */
const CHECK_NAME: Record<CheckRule, string> = {
  R1: "required information",
  R2: "invoice timing",
  R3: "free time",
  R4: "math errors",
  R5: "days billed twice",
};

/**
 * The Method paragraph. It names only the checks that ran on at least one invoice.
 * `every` is true when every listed check ran on every invoice; `skipped` when one could not run on some invoice.
 */
export function methodParagraph(ran: readonly CheckRule[] = CHECKS, every = true, skipped = false, printed = false): string {
  const confirmed = "Every value used was read from the invoice and confirmed by a reviewer against the page before any check ran.";
  const listed = CHECKS.filter((rule) => ran.includes(rule)).map((rule) => CHECK_METHOD[rule]);
  if (listed.length === 0) return "None of the checks could run on these invoices. Each one is marked Not checked above.";
  const named = listed.length === 1
    ? listed[0] ?? ""
    : listed.length === 2
      ? `${listed[0]} and ${listed[1]}`
      : `${listed.slice(0, -1).join(", ")}, and ${listed[listed.length - 1]}`;
  const opening = every && !skipped ? `Each invoice was checked for ${named}.` : `The invoices were checked for ${named}.`;
  const marked = skipped ? " A check that could not run on an invoice is marked Not checked above." : "";
  const basis = printed && ran.includes("R3") ? ` ${PRINTED_METHOD}` : "";
  return `${opening}${marked}${basis} ${confirmed}`;
}

/** Method sentence when any invoice's free time came from the invoice itself, not from contract terms. */
export const PRINTED_METHOD =
  "Where no contract terms covered an invoice, free time was checked against the free time printed on the invoice. That check finds charges inside the carrier's own stated free time. It does not confirm the free time a contract allows.";

/** Scope note for an invoice whose free-time check used the free time printed on it. */
export function printedBasisNote(): string {
  return "Free time: checked against the free time printed on the invoice";
}

/** Why a check could not run, in a few plain words. A reason the rules engine did not give gets a general one. */
export function notCheckedReason(rule: CheckRule, outcome: string, missing: string | undefined, printed?: string): string {
  const contract = contractReason(missing);
  // R3 fell back to the free time printed on the invoice and could not use that either.
  if (rule === "R3" && contract !== null && isPrintedReason(printed)) return `${contract}, and ${printed}`;
  if (contract !== null) return contract;
  return otherReason(rule, outcome, missing);
}

/** Only the engine's own printed-free-time reasons are printed. Anything else is left out. */
function isPrintedReason(value: string | undefined): value is string {
  return Object.values(PRINTED_MISSING).some((reason) => reason === value);
}

function contractReason(missing: string | undefined): string | null {
  switch (missing) {
    case CONTRACT_MISSING.noContract:
      return "no contract terms on file";
    // A contract is on file, but no version of it covers this invoice's free-time period.
    case CONTRACT_MISSING.uncovered:
      return "the contract terms on file do not cover these dates";
    case CONTRACT_MISSING.span:
      return "the period spans two contract versions";
    case CONTRACT_MISSING.several:
      return "more than one contract applies";
    default:
      return null;
  }
}

function otherReason(rule: CheckRule, outcome: string, missing: string | undefined): string {
  switch (missing) {
    case FRAGMENTS_UNRESOLVED:
      return "a charge line could not be read";
    case TOTAL_UNREADABLE:
      return "the invoice total could not be read";
    case TOTAL_NEGATIVE:
      return "the invoice total is negative";
    case TOTAL_UNRESOLVED:
      return "the invoice total could not be confirmed";
    case SET_BILLER_KIND:
      return "the carrier's type is not set";
    case NO_PRINTED_TOTAL:
    case CAP_UNAVAILABLE:
      return "no printed total to limit the amount";
    case R5_SAME_DATE:
      return "another invoice with the same date bills the same days";
    default:
      if (rule === "R2" && outcome === "needs_info") return "the date the time limit runs from is not on file";
      return "the invoice does not show what this check needs";
  }
}

/** The scope table note for checks that could not run, grouped by reason: "Not checked: free time (no contract terms on file)". */
export function notCheckedText(items: readonly { rule: CheckRule; reason: string }[]): string {
  const byReason = new Map<string, CheckRule[]>();
  for (const item of items) {
    const rules = byReason.get(item.reason) ?? [];
    if (!rules.includes(item.rule)) rules.push(item.rule);
    byReason.set(item.reason, rules);
  }
  const parts = [...byReason.entries()].map(([reason, rules]) => {
    const names = CHECKS.filter((rule) => rules.includes(rule)).map((rule) => CHECK_NAME[rule]);
    const joined = names.length <= 2 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
    return `${joined} (${reason})`;
  });
  return `Not checked: ${parts.join("; ")}`;
}

export function limitationsParagraph(): string {
  return "These amounts are claims. The carrier may accept, reduce or reject them, and the amount recovered may differ. This report is not legal advice.";
}

export function scopeNote(input: {
  chosen: "day0" | "day1";
  /** How this report's count compares with the other one. "mixed" when one currency is lower and another higher. */
  compared: "lower" | "same" | "mixed";
  otherwise: string | null;
}): string {
  const counts = input.chosen === "day1" ? "This report counts it" : "This report does not count it";
  const comparison = input.compared === "lower"
    ? `${counts}, which gives the lower amount.`
    : input.compared === "same"
      ? `${counts}. Both counts give the same total.`
      : `${counts}.`;
  const tail = input.otherwise === null ? "" : ` Otherwise ${input.otherwise}`;
  return `The rules do not settle whether the day a container becomes available counts as the first free day. ${comparison}${tail}`;
}

export function otherwiseOne(number: string, amount: string, total: string): string {
  return `finding ${number} is ${amount} and the total ${total}.`;
}

export function otherwiseMany(parts: readonly string[], total: string): string {
  return `${parts.join(", ")}, and the total ${total}.`;
}

export function otherwisePart(number: string, amount: string): string {
  return `finding ${number} is ${amount}`;
}

export function noFindingsTag(): string {
  return "No findings";
}

/** Under an empty findings table. An issue without an established amount is not a row there; Scope names it. */
export function emptyFindingsText(unconfirmed: boolean): string {
  return unconfirmed ? "No findings with an established amount. Scope lists the rest." : "No findings.";
}

/** An R1 or R5 issue the rules identified whose amount could not be established. Never counted in a total. */
export function unconfirmedTag(): string {
  return "Finding identified, amount unconfirmed";
}

export function heldTitle(): string {
  return "Amount held";
}

/** An issue whose amount can't be proven. Never "No findings", and never counted in a total. */
export function heldText(reasons: readonly string[]): string {
  return `${heldTitle()}. ${moneyInText(reasons.join(" "))}`;
}

export function doNotPursueTag(): string {
  return "Do not pursue";
}

export function supersededTag(invoiceNumber: string): string {
  return `Superseded by ${invoiceNumber}`;
}

export function noAmountTag(): string {
  return "No amount in dispute";
}

export function findingResult(number: string): string {
  return `Finding ${number}`;
}

/** In place of the caption when no page of the invoice can be shown. */
export function missingFileCaption(): string {
  return "There is no picture here, because the invoice page is not available.";
}

/** After the caption when some of an exhibit's pages can be shown and others can't. */
export function missingPageNote(): string {
  return "One or more pages are not available, so they are not shown.";
}

/** The Scope page's line on which rules were used, by rule set, for the invoices with findings. */
export function rulesUsed(sets: ReadonlyMap<string, readonly string[]>): string {
  return [...sets.entries()].map(([label, invoices]) => `${label}: ${invoices.join(", ")}.`).join(" ");
}

export function footnoteText(citation: string): string {
  if (citation.startsWith("46 CFR")) return citation;
  return `${citation}, as cited on the invoice`;
}

/** One footnote for a finding's citations. Shared CFR stems keep a single section number. */
export function citationFootnote(citations: readonly string[]): string {
  const parts: string[] = [];
  const grouped = new Map<string, string[]>();
  // One footnote names each source once, however many findings on the invoice cite it.
  for (const citation of new Set(citations.map((item) => item.trim()).filter((item) => item !== ""))) {
    const match = /^46 CFR (\d+(?:\.\d+)?)((?:\([^)]+\))+)$/.exec(citation);
    if (match?.[1] === undefined || match[2] === undefined) {
      parts.push(footnoteText(citation));
      continue;
    }
    const tails = grouped.get(match[1]);
    if (tails === undefined) {
      grouped.set(match[1], [match[2]]);
      parts.push(match[1]);
      continue;
    }
    if (!tails.includes(match[2])) tails.push(match[2]);
  }
  return parts.map((part) => {
    const tails = grouped.get(part);
    if (tails === undefined) return part;
    return `46 CFR ${part}${tails[0] ?? ""}${tails.slice(1).map((tail) => `, ${tail}`).join("")}`;
  }).join(", ");
}

const PAY_CITATION = "46 CFR 541.5";

export function cardCopy(
  findings: readonly ReportFindingInput[],
  lines: readonly ReportLine[],
  bands: readonly RateBand[],
  mark: (citations: readonly string[]) => string,
  /** The invoice's currency. Every amount in the card is printed with it. */
  currency: string,
  termsUnrecorded = false,
  /** The invoice's counted amount, to explain an amount made of free time and days billed twice. */
  amount: string | null = null,
): CardCopy {
  const largest = largestFinding(findings);
  // With both, the invoice's amount starts from free time and adds the days billed twice, whichever is larger.
  const free = largest === null || ["R1", "R2", "manual"].includes(largest.rule) || !findings.some((finding) => finding.rule === "R5")
    ? undefined
    : findings.find((finding) => finding.rule === "R3");
  const lead = free ?? largest;
  const rule = lead?.rule ?? "manual";
  const m: Print = (value) => formatMoney(value, currency);
  return rule === "R1"
    ? r1Card(findings, mark)
    : rule === "R2"
      ? r2Card(findings, mark)
      : rule === "R3"
        ? free === undefined
          ? r3Card(findings, lines, bands, mark, m, termsUnrecorded)
          : withOverlap(r3Card([free], lines, bands, mark, m, termsUnrecorded), findings, amount, m)
        : rule === "R4"
          ? r4Card(findings, lines, mark, m)
          : rule === "R5"
            ? r5Card(findings, lines, mark, m)
            : manualCard(findings, mark);
}

/** Prints one amount with the invoice's currency. */
type Print = (amount: string) => string;

/** The earlier invoices whose days add to this invoice's free-time amount. Empty when they add nothing. */
export function overlapInvoices(findings: readonly ReportFindingInput[]): string[] {
  if (!findings.some((finding) => finding.rule === "R3")) return [];
  const parts = partsOf(findings);
  if (!parts.used_line_findings && parts.overlap_days.every((item) => cents(item.amount) === 0)) return [];
  return [...new Set(findings.flatMap((finding) => (finding.rule === "R5" ? [parseR5(finding.explain)?.earlier ?? "an earlier invoice"] : [])))];
}

function partsOf(findings: readonly ReportFindingInput[]): CountedParts {
  return countedParts(
    findings.map((finding) => ({
      rule: finding.rule as CountedFinding["rule"],
      line_ids: finding.lineIds,
      disputable_amount: finding.amount,
      evidence: finding.evidence,
      day_amounts: finding.dayAmounts ?? null,
    })),
  );
}

/** Adds to a free-time card what the days already billed on another invoice add to the amount, so the card adds up. */
function withOverlap(copy: CardCopy, findings: readonly ReportFindingInput[], amount: string | null, m: Print): CardCopy {
  const parts = partsOf(findings);
  const earlier = overlapInvoices(findings);
  if (earlier.length === 0) return copy;
  const names = joinLabels(earlier);
  const days = parts.overlap_days;
  const added = m(sumAmounts(days.map((item) => item.amount)) ?? "0.00");
  const first = days[0]?.day ?? "";
  const last = days[days.length - 1]?.day ?? "";
  const calc = parts.used_line_findings
    ? [{ label: `Math errors and days already billed on ${names}`, value: m(parts.line_findings), tag: false }]
    : [...copy.calc, { label: `Still charged on days already billed on ${names}`, value: added, tag: false }];
  const sentence = parts.used_line_findings
    ? `Days on this invoice were also already billed on ${names}. Those days and any line that does not match its rate come to ${m(parts.line_findings)}, more than the free-time correction, so that amount is used.`
    : `${days.length === 1 ? `${longDate(first)} was` : `${capitalize(countWord(days.length))} days from ${longDate(first)} to ${longDate(last)} were`} also already billed on ${names}. The free-time correction still leaves ${added} charged for ${days.length === 1 ? "that day" : "those days"}, so it is added.`;
  if (cents(parts.total_mismatch) > 0) calc.push({ label: "Total above the invoice's own lines", value: m(parts.total_mismatch), tag: false });
  if (amount !== null) calc.push({ label: "Amount for this invoice", value: m(amount), tag: false });
  return {
    ...copy,
    title: "Charges during free time and days already billed",
    tableTitle: "Free time and days already billed",
    tableDetail: `${copy.tableDetail}; also billed on ${names}`,
    body: `${copy.body} ${sentence}`,
    calc,
    everyLine: false,
    extraInvoices: earlier.filter((item) => item !== "an earlier invoice"),
  };
}

const text = (value: string): Needle => ({ kind: "text", value });
const date = (value: string): Needle => ({ kind: "date", value });
const amountNeedle = (value: string): Needle => ({ kind: "amount", value });

export function r1SearchNeedles(expected: string): string[] {
  const labels = expected.split(";").map((part) => part.trim()).filter((part) => part !== "");
  const needles = labels.map((label) => ABSENT_SEARCH[label] ?? label);
  needles.push("Allowed free time");
  return needles;
}

function r1Card(findings: readonly ReportFindingInput[], mark: (citations: readonly string[]) => string): CardCopy {
  const finding = findings[0];
  const expected = finding?.expected ?? "";
  const labels = expected.split(";").map((part) => part.trim()).filter((part) => part !== "");
  const omission = expected === R1_KNOWN_OMISSION
    ? "the start and end dates of free time and both required certifications"
    : joinLabels(labels);
  const cites = finding?.citations ?? [];
  const body = `Federal rules list what every demurrage invoice must contain.${mark(cites)} This one omits ${omission}. An invoice missing required information does not obligate the billed party to pay.${mark([PAY_CITATION])}`;
  return {
    title: "Required information missing",
    tableTitle: labels.length > 1 ? `Required information missing · ${labels.length}` : "Required information missing",
    tableDetail: expected === R1_KNOWN_OMISSION ? "No free-time dates, no certifications" : `Missing ${omission}`,
    body,
    exhibit: expected === R1_KNOWN_OMISSION
      ? "Free time is stated, but no start or end date appears; neither certification appears."
      : "The cited items are not on the page.",
    calc: (expected === R1_KNOWN_OMISSION
      ? ["Free time start date", "Free time end date", "Certification of compliance", "Certification of no contribution"]
      : labels
    ).map((label) => ({ label, value: "Not shown", tag: true })),
    needles: r1SearchNeedles(expected).map(text),
    pages: pagesOf(findings),
    everyLine: false,
    correctTotal: false,
    extraInvoices: [],
  };
}

function r2Card(findings: readonly ReportFindingInput[], mark: (citations: readonly string[]) => string): CardCopy {
  const finding = findings[0];
  const parsed = finding === undefined ? null : parseR2(finding.explain);
  const cites = mark(finding?.citations ?? []);
  const body = parsed === null
    ? `A carrier must issue a demurrage invoice within ${ISSUANCE_LIMIT_DAYS} days of the last day charged.${cites} ${moneyInText(finding?.explain ?? "")}`
    : `A carrier must issue a demurrage invoice within ${ISSUANCE_LIMIT_DAYS} days of the last day charged.${cites} These charges ended ${longDate(parsed.last)}; the invoice is dated ${longDate(parsed.invoice)}, ${parsed.gap} ${parsed.gap === 1 ? "day" : "days"} later. You may not owe any of this invoice.`;
  const detail = parsed === null ? "Issued after the limit" : `Issued ${parsed.gap} ${parsed.gap === 1 ? "day" : "days"} after charges ended`;
  return {
    title: `Invoice issued after the ${ISSUANCE_LIMIT_DAYS}-day limit`,
    tableTitle: `Invoice issued after the ${ISSUANCE_LIMIT_DAYS}-day limit`,
    tableDetail: detail,
    body,
    exhibit: parsed === null
      ? "The invoice date and the last day charged."
      : `Dated ${monthDay(parsed.invoice)} for charges ending ${monthDay(parsed.last)}.`,
    calc: parsed === null
      ? [
          { label: "Expected", value: moneyInText(finding?.expected ?? ""), tag: false },
          { label: "Actual", value: moneyInText(finding?.actual ?? ""), tag: false },
        ]
      : [
          { label: "Last day charged", value: parsed.last, tag: false },
          { label: "Invoice date", value: parsed.invoice, tag: false },
          { label: "Days between", value: `${parsed.gap} · limit ${ISSUANCE_LIMIT_DAYS}`, tag: false },
        ],
    needles: parsed === null ? [] : [parsed.last, parsed.invoice].map(date),
    pages: pagesOf(findings),
    everyLine: false,
    correctTotal: false,
    extraInvoices: [],
  };
}

function r3Card(
  findings: readonly ReportFindingInput[],
  lines: readonly ReportLine[],
  bands: readonly RateBand[],
  mark: (citations: readonly string[]) => string,
  m: Print,
  termsUnrecorded = false,
): CardCopy {
  const finding = findings[0];
  if (finding?.freeTimeBasis === "printed") {
    const printed = printedR3Card(finding, lines, mark, m);
    if (printed !== null) return printed;
  }
  const parsed = finding === undefined ? null : parseR3(finding.explain);
  const chargedFrom = earliest(lines.map((line) => line.chargedFrom));
  const cites = mark(finding?.citations ?? []);
  const formula = termsUnrecorded || parsed === null ? null : rateFormula(bands, parsed.chargeable, parsed.expected, m);
  const chargeableStart = parsed === null ? null : addDays(parsed.lastFree, 1);
  // No chargeable day: say so, and never print a range that ends before it starts.
  const noneChargeable = parsed !== null && chargeableStart !== null && (parsed.chargeable === 0 || chargeableStart > parsed.chargedTo);
  const body = termsUnrecorded
    ? `The terms used aren't recorded.${cites}`
    : parsed === null || chargedFrom === null || chargeableStart === null
    ? `The invoice bills days inside free time.${cites} ${moneyInText(finding?.explain ?? "")}`
    : noneChargeable
    ? `The invoice states free time ending ${longDate(parsed.lastFree)}, yet charges begin ${longDate(chargedFrom)}. ${NO_CHARGEABLE_DAY}${cites}`
    : `The invoice states free time ending ${longDate(parsed.lastFree)}, yet charges begin ${longDate(chargedFrom)}. Only ${longDate(chargeableStart)} to ${monthDay(parsed.chargedTo)} are chargeable${formula === null ? `, expected ${m(parsed.expected)}` : `, at ${formula.phrase}`}.${cites}`;
  const detail = parsed === null || chargedFrom === null
    ? "Charges during free time"
    : `Charged from ${shortMonthDay(chargedFrom)}; free time ends ${shortMonthDay(parsed.lastFree)}`;
  const billedDays = billedDayCount(finding?.actual ?? "");
  const calc = parsed === null || chargedFrom === null || chargeableStart === null
    ? [
        { label: "Expected", value: moneyInText(finding?.expected ?? ""), tag: false },
        { label: "Actual", value: moneyInText(finding?.actual ?? ""), tag: false },
      ]
    : [
        {
          label: `Billed ${shortRange(chargedFrom, parsed.chargedTo)}${billedDays === null ? "" : ` · ${billedDays} days`}`,
          value: m(parsed.billed),
          tag: false,
        },
        {
          label: noneChargeable
            ? `Correct · ${NO_CHARGEABLE_LABEL}`
            : `Correct ${shortRange(chargeableStart, parsed.chargedTo)}${formula === null ? "" : ` · ${formula.compact}`}`,
          value: m(parsed.expected),
          tag: false,
        },
        { label: "Overcharge", value: m(finding?.amount ?? "0.00"), tag: false },
      ];
  return {
    title: "Charges during free time",
    tableTitle: "Charges during free time",
    tableDetail: detail,
    body,
    exhibit: parsed === null || chargedFrom === null
      ? "Free time and the charged dates."
      : `Free time ends ${monthDay(parsed.lastFree)}; charges begin ${monthDay(chargedFrom)}.`,
    calc,
    needles: parsed === null ? [] : [parsed.lastFree, parsed.availability, parsed.chargedTo, chargedFrom ?? ""].filter((item) => item !== "").map(date),
    pages: pagesOf(findings),
    everyLine: false,
    correctTotal: false,
    extraInvoices: [],
  };
}

/** R3 with every charged day inside free time. No range is printed: there is no chargeable day to start one. */
const NO_CHARGEABLE_DAY = "None of the charged days is chargeable.";
const NO_CHARGEABLE_LABEL = "no chargeable days";
/** The balance left when a charge is unresolved (see unresolvedCharge): never called correct or chargeable. */
const REMAINING_LABEL = "Remaining after identified overcharges";

/** One day as a date, two or more as a range. Never a range that ends before it starts. */
function dayOrRange(from: string, to: string): string {
  if (to <= from) return longDate(from);
  return `${longDate(from)} to ${longDate(to)}`;
}

/**
 * R3 priced from the free time printed on the invoice. Says so, and says whether the invoice's printed
 * rate tiers or only its billed rates were used. Null when the explanation is not in the engine's form.
 */
function printedR3Card(
  finding: ReportFindingInput,
  lines: readonly ReportLine[],
  mark: (citations: readonly string[]) => string,
  m: Print,
): CardCopy | null {
  const parsed = parsePrintedR3(finding.explain);
  const chargedFrom = earliest(lines.map((line) => line.chargedFrom));
  if (parsed === null || chargedFrom === null) return null;
  const cites = mark(finding.citations);
  const chargeableStart = addDays(parsed.lastFree, 1);
  // The chargeable days form one range after printed free time only when there is at least one and none was
  // charged before the printed start. Otherwise no range is printed, so none can end before it starts.
  const range = parsed.chargeable !== null && parsed.chargeable > 0 && chargeableStart <= parsed.chargedTo && parsed.before === null;
  const contract = parsed.uncovered ? "The contract terms on file do not cover these dates." : "No contract terms were on file.";
  // A charge kept pending review stays in the balance: it is what remains.
  const unresolved = isUnresolved(parsed);
  const method = unresolved
    ? `Only the days charged inside that free time are removed, at the rates billed for them. ${m(parsed.expected)} remains after identified overcharges.`
    : parsed.chargeable === 0
    ? NO_CHARGEABLE_DAY
    : range && parsed.method === "tiers"
    ? `Only ${longDate(chargeableStart)} to ${monthDay(parsed.chargedTo)} are chargeable, at the rate tiers printed on the invoice, expected ${m(parsed.expected)}.`
    : `Only the days charged inside that free time are removed, at the rates billed for them, leaving ${m(parsed.expected)}.`;
  const before = parsed.before === null
    ? ""
    : ` The invoice charges ${dayOrRange(parsed.before.from, parsed.before.to)}, before its printed free time starts on ${longDate(parsed.before.start)}. That charge is flagged for review: no amount is based on it yet, and it may warrant additional recovery once verified.`;
  const dayZero = parsed.dayZero === null
    ? ""
    : ` The printed free time starts ${longDate(parsed.dayZero.start)}, one day more than its ${parsed.dayZero.days} free ${parsed.dayZero.days === 1 ? "day" : "days"}, so that day may be day 0. The invoice charges it. That charge is flagged for review: no amount is based on it yet, and it may warrant additional recovery once verified.`;
  const early = parsed.early === null
    ? ""
    : ` The printed free time starts ${longDate(parsed.early.start)}, before the container was available on ${longDate(parsed.early.availability)}. That start date is flagged for review${parsed.chargedTo > parsed.lastFree ? EARLY_MAY_BE_FREE : ""}.`;
  const body = `Based on the free time printed on the invoice, free time ends ${longDate(parsed.lastFree)}, yet charges begin ${longDate(chargedFrom)}. ${contract} ${method}${before}${dayZero}${early}${cites}`;
  const billedDays = billedDayCount(finding.actual);
  return {
    title: "Charges during free time",
    tableTitle: "Charges during free time",
    tableDetail: `Charged from ${shortMonthDay(chargedFrom)}; printed free time ends ${shortMonthDay(parsed.lastFree)}`,
    body,
    exhibit: `Printed free time ends ${monthDay(parsed.lastFree)}; charges begin ${monthDay(chargedFrom)}.`,
    calc: [
      {
        label: `Billed ${shortRange(chargedFrom, parsed.chargedTo)}${billedDays === null ? "" : ` · ${billedDays} days`}`,
        value: m(parsed.billed),
        tag: false,
      },
      {
        // An unresolved charge stays in this balance, so it is what remains, not a correct amount.
        label: unresolved
          ? `${REMAINING_LABEL} · ${parsed.method === "tiers" ? "printed rate tiers" : "billed rates"}`
          : parsed.chargeable === 0
          ? `Correct · ${NO_CHARGEABLE_LABEL}`
          : `Correct${range ? ` ${shortRange(chargeableStart, parsed.chargedTo)}` : ""} · ${parsed.method === "tiers" ? "printed rate tiers" : "billed rates"}`,
        value: m(parsed.expected),
        tag: false,
      },
      { label: "Overcharge", value: m(finding.amount), tag: false },
    ],
    needles: [parsed.lastFree, parsed.chargedTo, chargedFrom].map(date),
    pages: pagesOf([finding]),
    everyLine: false,
    correctTotal: false,
    extraInvoices: [],
  };
}

function r4Card(
  findings: readonly ReportFindingInput[],
  lines: readonly ReportLine[],
  mark: (citations: readonly string[]) => string,
  m: Print,
): CardCopy {
  const lineFindings = findings.filter((finding) => parseR4Line(finding.explain) !== null);
  const totalFinding = findings.find((finding) => parseR4Total(finding.explain) !== null);
  const cites = mark(findings.flatMap((finding) => finding.citations));
  const sentences = lineFindings.map((finding) => lineSentence(finding, lines, m));
  const total = totalFinding === undefined ? null : parseR4Total(totalFinding.explain);
  const both = lineFindings.length > 0 && total !== null;
  const body = [
    sentences.join(" "),
    total === null ? "" : `${both ? "Separately, the" : "The"} total is ${m(total.printed)}, but the charges listed add up to ${m(total.sum)}.`,
    cites,
  ].filter((part) => part !== "").join(" ");
  const title = both
    ? "Math errors on a line and the total"
    : total !== null
      ? "A math error on the total"
      : lineFindings.length > 1
        ? "Math errors on the lines"
        : "A math error on a line";
  const tableTitle = findings.length > 1 ? `Math errors · ${findings.length}` : "Math error";
  const tableDetail = both
    ? "A line and the total do not add up"
    : total !== null
      ? "The total does not add up"
      : "A line does not add up";
  const calc: CardCopy["calc"] = [];
  const ordered = [...lines];
  ordered.forEach((line, index) => {
    const finding = lineFindings.find((item) => item.lineIds.length === 1 && item.lineIds[0] === line.id);
    const parsed = finding === undefined ? null : parseR4Line(finding.explain);
    if (parsed === null) {
      calc.push({ label: `Line ${index + 1} · ${line.days} × ${m(line.rate)}`, value: m(line.amount), tag: false });
      return;
    }
    calc.push({
      label: `Line ${index + 1} corrected · ${parsed.span} × ${m(parsed.rate)}`,
      value: m(parsed.product),
      tag: false,
    });
  });
  if (lineFindings.length === 0 && total !== null) {
    calc.push({ label: "Sum of the lines", value: m(total.sum), tag: false });
    calc.push({ label: "Invoice total", value: m(total.printed), tag: false });
  }
  const exhibit = both && lineFindings[0] !== undefined
    ? exhibitR4(lineFindings[0], total !== null, m)
    : total !== null
      ? "The total is more than the lines add up to."
      : "A line amount does not match its rate.";
  // What the invoice prints: a wrong line's rate and amount and, for a wrong total, every line's amount and the total.
  const needles = [
    ...lineFindings.flatMap((finding) => {
      const parsed = parseR4Line(finding.explain);
      return parsed === null ? [] : [parsed.rate, parsed.printed];
    }),
    ...(total === null ? [] : [...lines.map((line) => line.amount), total.printed]),
  ].map(amountNeedle);
  return {
    title,
    tableTitle,
    tableDetail,
    body: body === "" ? `The invoice figures do not agree.${cites}` : body,
    exhibit,
    calc,
    needles,
    pages: pagesOf(findings),
    everyLine: total !== null,
    correctTotal: true,
    extraInvoices: [],
  };
}

function r5Card(
  findings: readonly ReportFindingInput[],
  lines: readonly ReportLine[],
  mark: (citations: readonly string[]) => string,
  m: Print,
): CardCopy {
  const finding = findings[0];
  const parsed = finding === undefined ? null : parseR5(finding.explain);
  const laterLine = parsed === null
    ? undefined
    : lines.find((line) => line.container === parsed.container && line.chargedFrom <= parsed.overlapEnd && line.chargedTo >= parsed.overlapStart);
  const cites = mark(finding?.citations ?? []);
  const body = parsed === null
    ? `Days on this invoice were already billed.${cites} ${moneyInText(finding?.explain ?? "")}`
    : `${parsed.earlier} charged container ${parsed.container} for ${monthSpan(parsed.earlierFrom, parsed.earlierTo, true)}. ${parsed.later} charges it again for ${monthSpan(laterLine?.chargedFrom ?? parsed.overlapStart, laterLine?.chargedTo ?? parsed.overlapEnd, false)}. The ${countWord(parsed.days)} ${parsed.days === 1 ? "day" : "days"} from ${monthSpan(parsed.overlapStart, parsed.overlapEnd, false)} ${parsed.days === 1 ? "is" : "are"} billed twice.${cites}`;
  const detail = parsed === null
    ? "Days already billed"
    : `${monthSpan(parsed.overlapStart, parsed.overlapEnd, false)}, container ${parsed.container}`;
  const calc = parsed === null
    ? [
        { label: "Expected", value: moneyInText(finding?.expected ?? ""), tag: false },
        { label: "Actual", value: moneyInText(finding?.actual ?? ""), tag: false },
      ]
    : [
        { label: "Days billed twice", value: `${shortRange(parsed.overlapStart, parsed.overlapEnd)} · ${parsed.days}`, tag: false },
        { label: "Daily rate", value: m(parsed.rate), tag: false },
        { label: "Overcharge", value: m(finding?.amount ?? parsed.amount), tag: false },
      ];
  return {
    title: "Days already billed on an earlier invoice",
    tableTitle: parsed === null ? "Days already billed on an earlier invoice" : `Days already billed on ${parsed.earlier}`,
    tableDetail: detail,
    body,
    exhibit: parsed === null
      ? "The same container on both invoices."
      : `The same container billed ${shortRange(parsed.earlierFrom, parsed.earlierTo)} (top) and ${shortRange(laterLine?.chargedFrom ?? parsed.overlapStart, laterLine?.chargedTo ?? parsed.overlapEnd)} (bottom).`,
    calc,
    needles: parsed === null ? [] : [text(parsed.container), ...[parsed.overlapStart, parsed.overlapEnd, parsed.earlierFrom, parsed.earlierTo].map(date)],
    pages: pagesOf(findings),
    everyLine: false,
    correctTotal: false,
    extraInvoices: parsed === null ? [] : [parsed.earlier],
  };
}

function manualCard(findings: readonly ReportFindingInput[], mark: (citations: readonly string[]) => string): CardCopy {
  const finding = findings[0];
  return {
    title: "Recorded by a reviewer",
    tableTitle: findings.length > 1 ? `Manual · ${findings.length}` : "Manual",
    tableDetail: "Recorded by a reviewer",
    body: `A reviewer recorded this finding.${mark(finding?.citations ?? [])}`,
    exhibit: "The cited lines.",
    calc: [
      { label: "Expected", value: moneyInText(finding?.expected ?? ""), tag: false },
      { label: "Actual", value: moneyInText(finding?.actual ?? ""), tag: false },
    ],
    needles: [],
    pages: pagesOf(findings),
    everyLine: false,
    correctTotal: false,
    extraInvoices: [],
  };
}

function lineSentence(finding: ReportFindingInput, lines: readonly ReportLine[], m: Print): string {
  const parsed = parseR4Line(finding.explain);
  if (parsed === null) return moneyInText(finding.explain);
  const index = lines.findIndex((line) => line.id === finding.lineIds[0]);
  const number = index >= 0 ? index + 1 : 1;
  const printed = printedDays(finding.actual) ?? parsed.span;
  return `Line ${number} bills ${printed} ${printed === 1 ? "day" : "days"} at ${m(parsed.rate)} as ${m(parsed.printed)}; ${countWord(parsed.span)} ${parsed.span === 1 ? "day" : "days"} at that rate is ${m(parsed.product)}.`;
}

function exhibitR4(finding: ReportFindingInput, withTotal: boolean, m: Print): string {
  const parsed = parseR4Line(finding.explain);
  if (parsed === null) return "The figures that do not add up.";
  const days = `${parsed.span} ${parsed.span === 1 ? "day" : "days"} at ${m(parsed.rate)} billed as ${m(parsed.printed)}`;
  return withTotal ? `${days}; total is more than the lines add up to.` : `${days}.`;
}

function pagesOf(findings: readonly ReportFindingInput[]): number[] {
  const pages = new Set<number>();
  for (const finding of findings) {
    for (const item of finding.evidence) {
      if (item.page !== null) pages.add(item.page);
    }
  }
  return [...pages].sort((left, right) => left - right);
}

function largestFinding(findings: readonly ReportFindingInput[]): ReportFindingInput | null {
  let lead: ReportFindingInput | null = null;
  for (const finding of findings) {
    if (lead === null || cents(finding.amount) > cents(lead.amount)) lead = finding;
  }
  return lead;
}

function joinLabels(labels: readonly string[]): string {
  if (labels.length === 0) return "required information";
  if (labels.length === 1) return labels[0] ?? "required information";
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}

function parseR2(explain: string): { last: string; invoice: string; gap: number } | null {
  const match = /^Charges were last incurred on (\d{4}-\d{2}-\d{2})\. The invoice is dated (\d{4}-\d{2}-\d{2}), (\d+) days? later\.$/.exec(explain);
  if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) return null;
  return { last: match[1], invoice: match[2], gap: Number(match[3]) };
}

function parseR3(explain: string): { availability: string; lastFree: string; chargedTo: string; chargeable: number; expected: string; billed: string } | null {
  const match = /^Availability (\d{4}-\d{2}-\d{2}), (\d+) free days?(?:, last free day (\d{4}-\d{2}-\d{2}))?\. Charged through (\d{4}-\d{2}-\d{2}) is (\d+) chargeable days?, expected ([\d.]+) [A-Z]{3}\. Billed ([\d.]+) [A-Z]{3}\.$/.exec(explain);
  if (match?.[1] === undefined || match[4] === undefined || match[5] === undefined || match[6] === undefined || match[7] === undefined) return null;
  return {
    availability: match[1],
    lastFree: match[3] ?? match[1],
    chargedTo: match[4],
    chargeable: Number(match[5]),
    expected: match[6],
    billed: match[7],
  };
}

/** The engine's words for an early printed start, said only when a day was charged after the printed end. */
const EARLY_MAY_BE_FREE = ": some of the days charged after the printed free time may also be free once it is verified";

/** The one rule for "remaining" instead of "correct": day 0, before the printed start, or a start before availability. */
function isUnresolved(parsed: { dayZero: unknown; before: unknown; early: unknown }): boolean {
  return parsed.dayZero !== null || parsed.before !== null || parsed.early !== null;
}

function parsePrintedR3(explain: string): {
  lastFree: string;
  uncovered: boolean;
  chargedTo: string;
  /** Null when an unresolved charge keeps the balance from being counted as chargeable days. */
  chargeable: number | null;
  expected: string;
  billed: string;
  method: "tiers" | "billed";
  before: { from: string; to: string; start: string } | null;
  dayZero: { start: string; days: number } | null;
  early: { start: string; availability: string } | null;
} | null {
  const date = String.raw`\d{4}-\d{2}-\d{2}`;
  const pattern = new RegExp(
    String.raw`^Based on the free time printed on the invoice, last free day (?<lastFree>${date})\. (?<contract>No contract terms are on file|The contract terms on file do not cover these dates)\. Charged through (?<chargedTo>${date})` +
      String.raw`(?: is (?<chargeable>\d+) chargeable days?, expected (?<expected>[\d.]+) [A-Z]{3}|, (?<remaining>[\d.]+) [A-Z]{3} remains after the identified overcharges,)` +
      String.raw` (?<method>at the rate tiers printed on the invoice|removing only the days charged inside the printed free time, at the rates billed for them)\. Billed (?<billed>[\d.]+) [A-Z]{3}\.` +
      String.raw`(?: The invoice charges (?<beforeFrom>${date}) to (?<beforeTo>${date}), before its printed free time starts on (?<beforeStart>${date})\. That charge is flagged for review: no amount is based on it yet, and it may warrant additional recovery once verified\.)?` +
      String.raw`(?: The printed free time starts (?<zeroStart>${date}), one day more than its (?<zeroDays>\d+) free days?, so that day may be day 0\. The invoice charges it\. That charge is flagged for review: no amount is based on it yet, and it may warrant additional recovery once verified\.)?` +
      String.raw`(?: The printed free time starts (?<earlyStart>${date}), before the container was available on (?<earlyAvailability>${date})\. That start date is flagged for review(?<earlyMayBeFree>${EARLY_MAY_BE_FREE})?\.)?$`,
  );
  const group = pattern.exec(explain)?.groups;
  if (group === undefined) return null;
  const { lastFree, contract, chargedTo, chargeable, expected, remaining, method, billed } = group;
  if (lastFree === undefined || contract === undefined || chargedTo === undefined || method === undefined || billed === undefined) return null;
  const zero = group.zeroStart !== undefined && group.zeroDays !== undefined ? { start: group.zeroStart, days: Number(group.zeroDays) } : null;
  const before = group.beforeFrom !== undefined && group.beforeTo !== undefined && group.beforeStart !== undefined
    ? { from: group.beforeFrom, to: group.beforeTo, start: group.beforeStart }
    : null;
  const early = group.earlyStart !== undefined && group.earlyAvailability !== undefined
    ? { start: group.earlyStart, availability: group.earlyAvailability }
    : null;
  // The remaining-balance form goes with an unresolved charge, and only with one.
  if ((remaining !== undefined) !== isUnresolved({ dayZero: zero, before, early })) return null;
  // Later days "may also be free" is said exactly when a day was charged after the printed end.
  if (early !== null && (group.earlyMayBeFree !== undefined) !== (chargedTo > lastFree)) return null;
  const balance = expected ?? remaining;
  if (balance === undefined) return null;
  return {
    lastFree,
    uncovered: contract !== "No contract terms are on file",
    chargedTo,
    chargeable: chargeable === undefined ? null : Number(chargeable),
    expected: balance,
    billed,
    method: method.startsWith("at the rate tiers") ? "tiers" : "billed",
    before,
    dayZero: zero,
    early,
  };
}

function parseR4Line(explain: string): { span: number; rate: string; product: string; printed: string } | null {
  const match = /^\d{4}-\d{2}-\d{2} through \d{4}-\d{2}-\d{2} is (\d+) days?\. (?:The line says \d+ days?\. )?(\d+) × ([\d.]+) [A-Z]{3} is ([\d.]+) [A-Z]{3}\. The line amount is ([\d.]+) [A-Z]{3}\.$/.exec(explain);
  if (match?.[1] === undefined || match[3] === undefined || match[4] === undefined || match[5] === undefined) return null;
  return { span: Number(match[1]), rate: match[3], product: match[4], printed: match[5] };
}

function parseR4Total(explain: string): { sum: string; printed: string } | null {
  const match = /^The charge lines sum to ([\d.]+) [A-Z]{3}\. The invoice total is ([\d.]+) [A-Z]{3}\.$/.exec(explain);
  if (match?.[1] === undefined || match[2] === undefined) return null;
  return { sum: match[1], printed: match[2] };
}

function parseR5(explain: string): {
  earlier: string;
  container: string;
  earlierFrom: string;
  earlierTo: string;
  later: string;
  days: number;
  overlapStart: string;
  overlapEnd: string;
  rate: string;
  amount: string;
} | null {
  const match = /^(\S+) charged (\S+) \S+ from (\d{4}-\d{2}-\d{2}) through (\d{4}-\d{2}-\d{2})\. Overlap on (\S+) is (\d+) days?, (\d{4}-\d{2}-\d{2}) through (\d{4}-\d{2}-\d{2}), at ([\d.]+) [A-Z]{3} per day\.$/.exec(explain);
  if (
    match?.[1] === undefined
    || match[2] === undefined
    || match[3] === undefined
    || match[4] === undefined
    || match[5] === undefined
    || match[6] === undefined
    || match[7] === undefined
    || match[8] === undefined
    || match[9] === undefined
  ) {
    return null;
  }
  const days = Number(match[6]);
  const rate = match[9];
  return {
    earlier: match[1],
    container: match[2],
    earlierFrom: match[3],
    earlierTo: match[4],
    later: match[5],
    days,
    overlapStart: match[7],
    overlapEnd: match[8],
    rate,
    amount: ((cents(rate) * days) / 100).toFixed(2),
  };
}

function rateFormula(bands: readonly RateBand[], days: number, expected: string, m: Print): { phrase: string; compact: string } | null {
  if (bands.length === 0 || days <= 0) return null;
  const used: { count: number; perDay: string; open: boolean }[] = [];
  let total = 0;
  for (const band of bands) {
    const lastDay = band.toDay ?? days;
    const first = Math.max(1, band.fromDay);
    const last = Math.min(days, lastDay);
    const count = last >= first ? last - first + 1 : 0;
    if (count === 0) continue;
    const per = cents(band.perDay);
    if (per === 0 && band.perDay !== "0.00") return null;
    total += count * per;
    used.push({ count, perDay: band.perDay, open: band.toDay === undefined });
  }
  if ((total / 100).toFixed(2) !== expected) return null;
  const compact = used.map((band) => `${band.count} × ${m(band.perDay)}`).join(" + ");
  if (used.length === 1) {
    const only = used[0];
    if (only === undefined) return null;
    return { phrase: `${m(only.perDay)} per day`, compact };
  }
  if (used.length === 2 && used[1]?.open === true) {
    const first = used[0];
    const second = used[1];
    if (first === undefined) return null;
    const word = first.count === 1 ? "day" : "days";
    return {
      phrase: `${m(first.perDay)} for the first ${countWord(first.count)} ${word} and ${m(second.perDay)} after`,
      compact,
    };
  }
  return null;
}

function billedDayCount(actual: string): number | null {
  const match = /^billed (\d+) days?/.exec(actual);
  if (match?.[1] === undefined) return null;
  return Number(match[1]);
}

function printedDays(actual: string): number | null {
  const match = /^printed (\d+) days?/.exec(actual);
  if (match?.[1] === undefined) return null;
  return Number(match[1]);
}

function earliest(dates: readonly string[]): string | null {
  const usable = dates.filter((date) => dateParts(date) !== null).sort();
  return usable[0] ?? null;
}

function monthSpan(from: string, to: string, withYear: boolean): string {
  const start = dateParts(from);
  const end = dateParts(to);
  if (start === null || end === null) return `${from} to ${to}`;
  if (start.year === end.year && start.month === end.month) {
    const tail = withYear ? `, ${start.year}` : "";
    return `${MONTHS[start.month - 1]} ${start.day} to ${end.day}${tail}`;
  }
  if (start.year === end.year) {
    const tail = withYear ? `, ${end.year}` : "";
    return `${monthDay(from)} to ${monthDay(to)}${tail}`;
  }
  return `${longDate(from)} to ${longDate(to)}`;
}

function shortRange(from: string, to: string): string {
  const start = dateParts(from);
  const end = dateParts(to);
  if (start === null || end === null) return `${from}–${to}`;
  if (start.year === end.year && start.month === end.month) return `${SHORT_MONTHS[start.month - 1]} ${start.day}–${end.day}`;
  return `${shortMonthDay(from)}–${shortMonthDay(to)}`;
}

function dateParts(iso: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) return null;
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

function cents(amount: string): number {
  const match = /^(-?)(\d+)\.(\d{2})$/.exec(amount);
  if (match?.[2] === undefined || match[3] === undefined) return 0;
  const sign = match[1] === "-" ? -1 : 1;
  return sign * (Number(match[2]) * 100 + Number(match[3]));
}
