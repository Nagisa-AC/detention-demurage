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
  /** "demurrage" or "detention". Absent when the line does not say. */
  charge?: string;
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
  /** What this invoice's pictures must show. When any of it can't be found with certainty, its pages are shown whole. */
  must: Needle[];
  pages: number[];
  /** The charge lines whose amounts must be in the picture, by line id. */
  requiredLines: string[];
  /** True when the invoice's printed total must be in the picture too. */
  requiredTotal: boolean;
  /** True when the calculation ends with the corrected total of the invoice's lines. */
  correctTotal: boolean;
  /** The earlier invoices that billed the same days. Their pages are shown too. */
  extraInvoices: EarlierInvoice[];
  /** Set when a free-time amount is not all for free days: what each part is for. `rate` when later days change rate, `free` when some of it is for free days. */
  split: { text: string; rate: boolean; free: boolean } | null;
};

/** One earlier invoice as a duplicate-billing finding describes it. */
export type EarlierNote = { number: string; container: string; ranges: readonly { from: string; to: string }[] };

/** Finds the invoices a duplicate-billing finding names: one for each note, in order, and the name of the one that billed each day. */
export type EarlierLookup = (finding: ReportFindingInput, notes: readonly EarlierNote[]) => { invoices: EarlierInvoice[]; byDay: ReadonlyMap<string, string> };

const byNumber: EarlierLookup = (_finding, notes) => ({ invoices: notes.map((note) => ({ id: null, label: note.number })), byDay: new Map() });

/** Another invoice a finding names. `id` is null when the report does not hold that invoice. */
export type EarlierInvoice = { id: string | null; label: string; must?: Needle[] };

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

/** `charges` names each charge the invoices bill: "demurrage", "detention" or both. */
export function reviewedParagraph(invoiceCount: number, carrier: string, span: string | null, charges: readonly string[] = []): string {
  const count = countWord(invoiceCount);
  const dated = span === null ? "" : `, dated ${span}`;
  const noun = invoiceCount === 1 ? "invoice" : "invoices";
  const kind = charges.length === 1 ? charges[0] ?? "" : "demurrage and detention";
  return `We have reviewed the ${count} ${kind} ${noun} you sent from ${carrier}${dated}.`;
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

/** An amount with more than one part: "$500.00 charged during free time and $100.00 added to the total above the charges listed". */
export function largestCombined(amount: string, invoice: string, parts: readonly string[]): string {
  return `The largest item is ${amount} on ${invoice}: ${joinParts(parts)}.`;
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
export function noConfirmedAmountSentence(problems = false): string {
  if (problems) return "No amount in this report can be disputed now. See the Scope section for the problems we found and any checks that need more information.";
  return "We identified no confirmed overcharge amount. See the Scope section for findings and checks requiring additional information.";
}

/** In the letter: problems that are not in any amount, and why. `also` when the letter has named other findings. */
export function leftOutSentences(limited: number, dayCount: number, also: boolean): string[] {
  const on = (count: number) => `${countWord(count)} ${count === 1 ? "invoice" : "invoices"}`;
  return [
    ...(limited === 0 ? [] : [`We ${also ? "also " : ""}found a problem on ${on(limited)} that we can't pursue because of a time limit.`]),
    ...(dayCount === 0 ? [] : [`On ${on(dayCount)}, the amount depends on how free days are counted, so this report does not count it.`]),
  ];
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

/** `known` is what was billed in each currency whose totals are all shown. `missing` is how many invoices show no total. */
export function billedNote(known: readonly string[], missing: number): string {
  return [
    ...(known.length === 0 ? [] : [`${known.join(" and ")} billed`]),
    ...(missing === 0 ? [] : [`${missing} ${missing === 1 ? "invoice total" : "invoice totals"} not shown`]),
  ].join(" · ");
}

/** In place of an invoice total that is missing or can't be read, and of any balance worked out from one. Never 0.00. */
export function notShown(): string {
  return "Not shown";
}

export function unknownTotalLabel(): string {
  return "Total. Some invoice totals are not shown.";
}

export function findingsNote(count: number): string {
  return count === 1 ? "1 finding" : `${count} findings`;
}

/** `checks` are the short names of what the amount is made of. `company` is set when the invoice number is shared. */
export function largestNote(checks: readonly string[], amount: string, company: string | null): string {
  const [first = "", ...rest] = checks;
  return [joinLabels([first, ...rest.map((check) => check.toLowerCase())]), amount, ...(company === null ? [] : [company])].join(" · ");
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

/** What both reports call an amount: never "in dispute", because nothing has been sent to a carrier yet. */
export const AMOUNT_LABEL = "Potential overcharge";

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

/** `part` is one otherwisePart. */
export function otherwiseOne(part: string, total: string): string {
  return `${part} and the total ${total}.`;
}

export function otherwiseMany(parts: readonly string[], total: string): string {
  return `${parts.join(", ")}, and the total ${total}.`;
}

/** `what` is "finding 01", or an invoice that has no finding in this report's count. */
export function otherwisePart(what: string, amount: string): string {
  return `${what} is ${amount}`;
}

export function noFindingsTag(): string {
  return "No findings";
}

/** Under an empty findings table. An issue without an established amount is not a row there; Scope names it. */
export function emptyFindingsText(unconfirmed: boolean, problems = false, skipped = false): string {
  if (problems) return "No amount is counted in this report. Scope lists the problems we found.";
  if (unconfirmed) return "No findings with an established amount. Scope lists the rest.";
  // Not "No findings": a check that did not run found nothing because it did not look.
  return skipped ? "The checks that ran found nothing." : "No findings.";
}

/** On the summary page whenever a check could not run, with findings or without. */
export function checksNote(invoices: number): string {
  return `Some checks could not run on ${invoices === 1 ? "1 invoice" : `${invoices} invoices`}. Scope lists each one with the reason.`;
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

/** What was found, by check: "free time and math errors". */
function problemNames(rules: readonly string[]): string {
  const named = CHECKS.filter((rule) => rules.includes(rule)).map((rule) => CHECK_NAME[rule]);
  return named.length === 0 ? "recorded by a reviewer" : joinLabels(named);
}

export type LimitReason = "passed" | "part" | "unknown";

/** A problem that is in no amount because of its time limit. Never "No findings". */
export function limitText(rules: readonly string[], reason: LimitReason): string {
  const why = reason === "passed"
    ? "because the time limit has passed"
    : reason === "part"
      ? "because the time limit has passed for some of the days"
      : "because we can't tell if the time limit has passed";
  return `Problem found: ${problemNames(rules)}. We can't pursue it, ${why}.`;
}

/** A problem that only the other way of counting free days gives an amount for. `amount` is null when that one is held. */
export function dayCountText(rules: readonly string[], amount: string | null): string {
  const other = amount === null ? "" : ` It is ${amount} if they are counted the other way.`;
  return `Problem found: ${problemNames(rules)}. The amount depends on how free days are counted, so it is not counted here.${other}`;
}

/** Beside "Do not pursue" and "Superseded by": the invoice had a problem all the same. */
export function problemText(rules: readonly string[]): string {
  return `Problem found: ${problemNames(rules)}`;
}

export function doNotPursueTag(): string {
  return "Do not pursue";
}

export function supersededTag(invoiceNumber: string): string {
  return `Superseded by ${invoiceNumber}`;
}

export function noAmountTag(): string {
  return "No potential overcharge";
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

/** What an invoice's amount is made of, in the order the report explains it. */
type PartKind = "free" | "lines" | "again" | "total";

type AmountParts = {
  /** Set when a missing item or a late invoice puts the whole invoice in question. It then explains the whole amount. */
  whole: "R1" | "R2" | null;
  parts: { kind: PartKind; amount: string; findings: readonly ReportFindingInput[] }[];
  /** With R3: what it still left charged on each day already billed on another invoice. */
  overlap: readonly DayAmount[];
  /** The free-time finding, when the other findings cover the same days and come to more than it does. */
  smallerFreeTime: ReportFindingInput | null;
  /** How many wrong lines the free-time correction already puts right. */
  linesInFreeTime: number;
};

/** The parts of the amount as the rules run put it together (countedParts). It explains an amount and never works one out. */
function amountParts(findings: readonly ReportFindingInput[], invoiceLines: readonly ReportLine[] = []): AmountParts {
  const of = (rule: string) => findings.filter((finding) => finding.rule === rule);
  const counted = countedParts(
    findings.map((finding) => ({
      rule: finding.rule as CountedFinding["rule"],
      line_ids: finding.lineIds,
      disputable_amount: finding.amount,
      evidence: finding.evidence,
      day_amounts: finding.dayAmounts ?? null,
    })),
  );
  const sum = (items: readonly { amount: string }[]) => plainSum(items.map((item) => item.amount));
  const again = of("R5");
  const total = of("R4").filter(isTotalFinding);
  const lines = of("R4").filter((finding) => !isTotalFinding(finding));
  const free = of("R3");
  const useFree = free.length > 0 && !counted.used_line_findings;
  // The free-time check also catches a line that bills more than its days at its rate. When that is all it found, the
  // amount is the math error's: the same dollars, named for what they are.
  const asLines = useFree && isLineError(free, lines, invoiceLines);
  const all: AmountParts["parts"] = [
    { kind: "free", amount: useFree && !asLines ? sum(free) : "0.00", findings: free },
    { kind: "lines", amount: useFree && !asLines ? "0.00" : sum(lines), findings: lines },
    { kind: "again", amount: useFree ? sum(counted.overlap_days) : sum(again), findings: again },
    { kind: "total", amount: sum(total), findings: total },
  ];
  const parts = all.filter((part) => cents(part.amount) > 0);
  const [missing, late] = [sum(of("R1")), sum(of("R2"))];
  const whole = Math.max(cents(missing), cents(late));
  const isWhole = whole > 0 && whole >= cents(sum(parts));
  return {
    whole: !isWhole ? null : cents(missing) >= cents(late) ? "R1" : "R2",
    parts,
    overlap: useFree ? counted.overlap_days : [],
    smallerFreeTime: useFree ? null : free[0] ?? null,
    linesInFreeTime: useFree && !asLines ? lines.length : 0,
  };
}

/** True when the free-time finding has no free day and no rate change in it, and the line findings come to the same amount. */
function isLineError(free: readonly ReportFindingInput[], lineFindings: readonly ReportFindingInput[], lines: readonly ReportLine[]): boolean {
  const [only] = free;
  if (free.length !== 1 || only === undefined || lineFindings.length === 0) return false;
  const split = freeTimeSplit(only, lines);
  return split !== null && split.free === 0 && split.later === 0 && cents(plainSum(lineFindings.map((finding) => finding.amount))) === cents(only.amount);
}

/** True when an invoice's free-time finding is explained as a math error on a line, so no place calls it free time. */
export function freeTimeIsLineError(findings: readonly ReportFindingInput[], lines: readonly ReportLine[]): boolean {
  const { whole, parts } = amountParts(findings, lines);
  return whole === null && findings.some((finding) => finding.rule === "R3") && !parts.some((part) => part.kind === "free") && parts.some((part) => part.kind === "lines")
    && isLineError(findings.filter((finding) => finding.rule === "R3"), findings.filter((finding) => finding.rule === "R4" && !isTotalFinding(finding)), lines);
}

function isTotalFinding(finding: ReportFindingInput): boolean {
  return finding.evidence.some((item) => item.field === "total_due");
}

function plainSum(amounts: readonly string[]): string {
  return (sumAmounts(amounts) ?? "0.00").replaceAll(",", "");
}

/** The rules behind an invoice's amount, for a short label: R1 alone, or R3 and R4. */
export function amountRules(findings: readonly ReportFindingInput[], lines: readonly ReportLine[] = []): string[] {
  const { whole, parts } = amountParts(findings, lines);
  if (whole !== null) return [whole];
  const rule = { free: "R3", lines: "R4", again: "R5", total: "R4" } as const;
  return parts.length === 0 ? ["manual"] : [...new Set(parts.map((part) => rule[part.kind]))];
}

/** The letter's sentence on the largest item, with every part of its amount. */
export function largestText(
  findings: readonly ReportFindingInput[],
  lines: readonly ReportLine[],
  amount: string,
  invoice: string,
  currency: string,
  earlier: EarlierLookup,
): string {
  const { whole, parts } = amountParts(findings, lines);
  if (whole === "R1") return largestR1(amount, invoice);
  if (whole === "R2") return largestR2(invoice, parseR2(findings.find((finding) => finding.rule === "R2")?.explain ?? "")?.gap ?? null);
  const kinds = parts.map((part) => part.kind);
  const errors = mathErrors(findings);
  const names = (items: readonly ReportFindingInput[]) => earlierOf(items, earlier).map((item) => item.label);
  if (kinds.length === 0) return largestManual(amount, invoice);
  if (kinds.every((kind) => kind === "lines" || kind === "total")) return largestR4(amount, invoice, errors.lines, errors.total);
  const [only] = parts;
  const m: Print = (value) => formatMoney(value, currency);
  const split = splitOf(parts, lines);
  if (split !== null && parts.length === 1) return largestCombined(amount, invoice, splitWords(split, m));
  if (parts.length === 1 && only !== undefined) return only.kind === "free" ? largestR3(amount, invoice) : largestR5(amount, invoice, joinLabels(names(only.findings)));
  return largestCombined(amount, invoice, parts.flatMap((part) => {
    const shown = m(part.amount);
    if (part.kind === "free") return split === null ? [`${shown} charged during free time`] : splitWords(split, m);
    if (part.kind === "again") return [`${shown} for days already billed on ${joinLabels(names(part.findings))}`];
    if (part.kind === "lines") return [`${shown} for ${part.findings.length === 1 ? "a math error on a line" : "math errors on the lines"}`];
    return [`${shown} for a math error on the total`];
  }));
}

/**
 * What a free-time amount is made of, from its stored days and the invoice's lines: the free days at the rate billed
 * for them, the later days billed at another rate than the one that applies, and math errors on its lines. In cents.
 * The three always add up to the finding's own amount.
 */
type FreeTimeSplit = {
  free: number;
  freeDays: string[];
  later: number;
  laterDays: { day: string; billed: number; owed: number }[];
  line: number;
};

/** Null when the whole amount is for free days, or when the days behind it are not stored. */
function splitOf(parts: AmountParts["parts"], lines: readonly ReportLine[]): FreeTimeSplit | null {
  const finding = parts.find((part) => part.kind === "free")?.findings[0];
  return finding === undefined ? null : freeTimeSplit(finding, lines);
}

function freeTimeSplit(finding: ReportFindingInput, lines: readonly ReportLine[]): FreeTimeSplit | null {
  const lastFree = (finding.freeTimeBasis === "printed" ? parsePrintedR3(finding.explain) : parseR3(finding.explain))?.lastFree;
  const days = finding.dayAmounts ?? [];
  if (lastFree === undefined || days.length === 0) return null;
  const own = lines.filter((line) => finding.lineIds.includes(line.id));
  const split: FreeTimeSplit = { free: 0, freeDays: [], later: 0, laterDays: [], line: 0 };
  for (const { day, amount } of [...days].sort((left, right) => (left.day < right.day ? -1 : 1))) {
    const line = own.find((item) => item.chargedFrom <= day && day <= item.chargedTo);
    if (line === undefined) return null;
    const [billed, owed] = [cents(line.rate), cents(amount)];
    if (owed === 0 && day <= lastFree) {
      split.free += billed;
      split.freeDays.push(day);
    } else if (billed !== owed) {
      split.later += billed - owed;
      split.laterDays.push({ day, billed, owed });
    }
  }
  split.line = cents(finding.amount) - split.free - split.later;
  return split.later === 0 && split.line === 0 ? null : split;
}

function fromCents(value: number): string {
  return `${value < 0 ? "-" : ""}${Math.trunc(Math.abs(value) / 100)}.${String(Math.abs(value) % 100).padStart(2, "0")}`;
}

/** Why the later days come to another amount. Counting free days first moves every later day down the rate steps. */
function laterReason(split: FreeTimeSplit): string {
  const many = split.laterDays.length !== 1;
  if (split.free === 0) return `${many ? "days were" : "a day was"} billed at a higher rate than the one that applies`;
  const lower = split.laterDays.every((item) => item.owed < item.billed);
  const higher = split.laterDays.every((item) => item.owed > item.billed);
  if (!lower && !higher) return "the later days move to other rates";
  return `${many ? "the later days move" : "a later day moves"} to the ${lower ? "lower" : "higher"} rate`;
}

/** Each part with what it is for. A part that takes away starts with "less". */
function splitWords(split: FreeTimeSplit, m: Print): string[] {
  const shown = (value: number) => `${value < 0 ? "less " : ""}${m(fromCents(Math.abs(value)))}`;
  return [
    ...(split.free === 0 ? [] : [`${shown(split.free)} for ${countWord(split.freeDays.length)} free ${split.freeDays.length === 1 ? "day" : "days"}`]),
    ...(split.later === 0 ? [] : [`${shown(split.later)} because ${laterReason(split)}`]),
    ...(split.line === 0 ? [] : [`${shown(split.line)} for a math error on a line`]),
  ];
}

/** "a, b and c", with each part that takes away after them: "a and b, less c". */
function joinParts(parts: readonly string[]): string {
  const less = parts.filter((part) => part.startsWith("less "));
  return [joinLabels(parts.filter((part) => !less.includes(part))), ...less].join(", ");
}

/** The same parts as sentences for the card, with their days and rates. */
function splitSentences(split: FreeTimeSplit, m: Print): string[] {
  const money = (value: number) => m(fromCents(Math.abs(value)));
  const verb = (days: readonly unknown[]) => (days.length === 1 ? "was" : "were");
  const rates = [...new Set(split.laterDays.map((item) => `${item.billed} ${item.owed}`))].map((key) => {
    const same = split.laterDays.filter((item) => `${item.billed} ${item.owed}` === key);
    return `${daySpans(same.map((item) => item.day))} ${verb(same)} billed at ${money(same[0]?.billed ?? 0)} a day and should be ${money(same[0]?.owed ?? 0)}`;
  });
  return [
    ...(split.free === 0 ? [] : [`${money(split.free)} is for ${daySpans(split.freeDays)}, which ${split.freeDays.length === 1 ? "is" : "are"} free.`]),
    ...(split.later === 0 ? [] : [`${money(split.later)} is ${split.later < 0 ? "taken off" : "added"} because ${laterReason(split)}: ${joinLabels(rates)}.`]),
    ...(split.line === 0 ? [] : [split.line < 0 ? `${money(split.line)} is taken off for a line that bills less than its days at its rate.` : `${money(split.line)} is for a line that bills more than its days at its rate.`]),
  ];
}

function splitRows(split: FreeTimeSplit, m: Print): CardCopy["calc"] {
  const days = (list: readonly string[]) => dayRuns(list).map((run) => shortRange(run.from, run.to)).join(", ");
  const later = split.later < 0 ? "Later days at the higher rate" : split.free === 0 ? "Billed above the rate that applies" : "Later days at the lower rate";
  return [
    ...(split.free === 0 ? [] : [{ label: `Free days · ${days(split.freeDays)}`, value: m(fromCents(split.free)), tag: false }]),
    ...(split.later === 0 ? [] : [{ label: `${later} · ${days(split.laterDays.map((item) => item.day))}`, value: m(fromCents(split.later)), tag: false }]),
    ...(split.line === 0 ? [] : [{ label: "Math error on a line", value: m(fromCents(split.line)), tag: false }]),
  ];
}

/** What to call the parts: free time, and a higher rate after it when the later days were billed above their rate. */
function freeTitles(split: FreeTimeSplit | null): string[] {
  if (split === null) return ["charges during free time"];
  // Only what has dollars behind it is named.
  const titles = [
    ...(split.free > 0 ? ["charges during free time"] : []),
    ...(split.later > 0 ? [split.free > 0 ? "a higher rate after it" : "days billed at a higher rate than the one that applies"] : []),
    ...(split.line > 0 ? ["a math error on a line"] : []),
  ];
  return titles.length === 0 ? ["charges during free time"] : titles;
}

/** The days of these lines, each once, in order. */
function billedDays(lines: readonly ReportLine[]): string[] {
  const days = new Set<string>();
  for (const line of lines) {
    if (dateParts(line.chargedFrom) === null || dateParts(line.chargedTo) === null) continue;
    for (let day = line.chargedFrom; day <= line.chargedTo; day = addDays(day, 1)) days.add(day);
  }
  return [...days].sort();
}

/**
 * The billed days that stay chargeable: the stored days that still owe something, or the billed days after free time
 * when none are stored. Only days the invoice bills: a day between free time and the first day billed is not one.
 */
function chargeableDays(finding: ReportFindingInput, lines: readonly ReportLine[], lastFree: string): string[] {
  const stored = finding.dayAmounts ?? [];
  if (stored.length > 0) return stored.filter((item) => cents(item.amount) > 0).map((item) => item.day).sort();
  const own = lines.filter((line) => finding.lineIds.includes(line.id));
  return billedDays(own.length > 0 ? own : lines).filter((day) => day > lastFree);
}

/** "February 15, 2026 to February 20 are", "February 17, 2026 is", or each run when the days are not one run. */
function chargeableWords(days: readonly string[]): string {
  const runs = dayRuns(days);
  const [only] = runs;
  if (runs.length === 1 && only !== undefined) return only.from === only.to ? `${longDate(only.from)} is` : `${longDate(only.from)} to ${monthDay(only.to)} are`;
  return `${daySpans(days)} are`;
}

function shortRuns(days: readonly string[]): string {
  return dayRuns(days).map((run) => shortRange(run.from, run.to)).join(", ");
}

/** The rate of each chargeable day as stored, when the days do not start right after free time: 2 × $150.00. */
function dayFormula(finding: ReportFindingInput, expected: string, m: Print): { phrase: string; compact: string } | null {
  const owed = [...(finding.dayAmounts ?? [])].filter((item) => cents(item.amount) > 0).sort((left, right) => (left.day < right.day ? -1 : 1));
  if (owed.length === 0 || owed.reduce((sum, item) => sum + cents(item.amount), 0) !== cents(expected)) return null;
  const groups: { perDay: string; days: string[] }[] = [];
  for (const item of owed) {
    const last = groups[groups.length - 1];
    if (last !== undefined && cents(last.perDay) === cents(item.amount)) last.days.push(item.day);
    else groups.push({ perDay: item.amount, days: [item.day] });
  }
  const compact = groups.map((group) => `${group.days.length} × ${m(group.perDay)}`).join(" + ");
  const [only] = groups;
  if (groups.length === 1 && only !== undefined) return { phrase: `${m(only.perDay)} per day`, compact };
  return { phrase: joinLabels(groups.map((group) => `${m(group.perDay)} a day for ${daySpans(group.days)}`)), compact };
}

/** Days as runs: February 13 to 15, then February 19. */
function dayRuns(days: readonly string[]): { from: string; to: string }[] {
  const runs: { from: string; to: string }[] = [];
  for (const day of [...new Set(days)].sort()) {
    const last = runs[runs.length - 1];
    if (last !== undefined && addDays(last.to, 1) === day) last.to = day;
    else runs.push({ from: day, to: day });
  }
  return runs;
}

function daySpans(days: readonly string[]): string {
  return joinLabels(dayRuns(days).map((run) => monthSpan(run.from, run.to, false)));
}

export function cardCopy(
  findings: readonly ReportFindingInput[],
  lines: readonly ReportLine[],
  bands: readonly RateBand[],
  mark: (citations: readonly string[]) => string,
  /** The invoice's currency. Every amount in the card is printed with it. */
  currency: string,
  termsUnrecorded = false,
  /** The invoice's counted amount, shown under the parts that make it up. */
  amount: string | null = null,
  /** Finds the earlier invoices a duplicate-billing finding names. */
  earlier: EarlierLookup = byNumber,
  /** How the report names this invoice. Null uses the number in the finding. */
  self: string | null = null,
  /** What is left of the invoice's printed total after `amount`. Null when the total is not shown. */
  balance: string | null = null,
): CardCopy {
  const m: Print = (value) => formatMoney(value, currency);
  const made = amountParts(findings, lines);
  if (made.whole === "R1") return r1Card(findings.filter((finding) => finding.rule === "R1"), mark);
  if (made.whole === "R2") return r2Card(findings.filter((finding) => finding.rule === "R2"), mark);
  const kinds = made.parts.map((part) => part.kind);
  if (kinds.length === 0) return manualCard(findings, mark);
  const own = made.parts.flatMap((part) => part.findings);
  let copy: CardCopy;
  if (kinds.every((kind) => kind === "lines" || kind === "total")) copy = r4Card(own, lines, mark, m);
  else if (kinds.length === 1 && kinds[0] === "free") copy = r3Card(own, lines, bands, mark, m, termsUnrecorded);
  else if (own.length === 1) copy = r5Card(own, lines, mark, m, earlier, self);
  else copy = combinedCard(made, lines, bands, mark, m, termsUnrecorded, amount, earlier, self, balance);
  if (made.linesInFreeTime > 0) {
    const one = made.linesInFreeTime === 1;
    return { ...copy, body: `${copy.body} ${one ? "A line also has a math error" : "Some lines also have math errors"}. The free-time correction already covers ${one ? "it, so it is" : "them, so they are"} not added again.` };
  }
  if (made.smallerFreeTime === null) return copy;
  return { ...copy, body: `${copy.body} This invoice also has charges during free time. They come to less and cover the same days, so they are not added.` };
}

/** Prints one amount with the invoice's currency. */
type Print = (amount: string) => string;

/** The earlier invoices these duplicate-billing findings name, each once. */
function earlierOf(findings: readonly ReportFindingInput[], earlier: EarlierLookup): EarlierInvoice[] {
  const found = findings.flatMap((finding) => (finding.rule === "R5" ? earlier(finding, parseR5(finding.explain)?.earlier ?? []).invoices : []));
  return found.length === 0 ? [{ id: null, label: "an earlier invoice" }] : unique(found, invoiceKey);
}

const invoiceKey = (invoice: EarlierInvoice): string => invoice.id ?? invoice.label;

function unique<T>(items: readonly T[], key: (item: T) => string): T[] {
  return [...new Map(items.map((item) => [key(item), item])).values()];
}

/** Days the free-time correction left charged that other invoices had already billed, and which invoice billed each. */
type Overlap = { days: readonly DayAmount[]; on: (day: string) => string };

/** One card for an amount with several parts. Each part has its own sentence and its own line, and the lines add up to the amount. */
function combinedCard(
  made: AmountParts,
  lines: readonly ReportLine[],
  bands: readonly RateBand[],
  mark: (citations: readonly string[]) => string,
  m: Print,
  termsUnrecorded: boolean,
  amount: string | null,
  earlier: EarlierLookup,
  self: string | null,
  balance: string | null,
): CardCopy {
  const overlap = overlapOf(made, earlier);
  const split = splitOf(made.parts, lines);
  const titles: string[] = [];
  const short: string[] = [];
  const details: string[] = [];
  const body: string[] = [];
  const exhibit: string[] = [];
  const calc: CardCopy["calc"] = [];
  const copies: CardCopy[] = [];
  for (const part of made.parts) {
    const value = m(part.amount);
    if (part.kind === "free") {
      const copy = r3Card(part.findings, lines, bands, mark, m, termsUnrecorded, overlap);
      copies.push(copy);
      titles.push(...freeTitles(split));
      short.push(...(split === null || split.later <= 0 ? ["free time"] : split.free === 0 ? ["higher rate"] : ["free time", "higher rate after it"]));
      details.push(...(split === null ? [`Free time ${value}`] : splitWords(split, m)));
      body.push(copy.body);
      exhibit.push(copy.exhibit);
      calc.push(...copy.calc);
    } else if (part.kind === "again") {
      const names = joinLabels(earlierOf(part.findings, earlier).map((item) => item.label));
      const cards = part.findings.map((finding) => r5Card([finding], lines, mark, m, earlier, self));
      copies.push(...cards);
      titles.push("days already billed");
      short.push("days already billed");
      details.push(`days already billed on ${names} ${value}`);
      exhibit.push(...cards.map((copy) => copy.exhibit));
      if (overlap !== null) {
        body.push(overlapSentence(overlap, value));
        calc.push({ label: `Still charged on days already billed on ${names}`, value, tag: false });
      } else {
        body.push(...cards.map((copy) => copy.body));
        for (const finding of part.findings) {
          const parsed = parseR5(finding.explain);
          const on = joinLabels(earlierOf([finding], earlier).map((item) => item.label));
          const days = parsed === null ? "" : ` · ${parsed.container} ${parsed.shortDays} · ${parsed.days} × ${m(parsed.rate)}`;
          calc.push({ label: `Already billed on ${on}${days}`, value: m(finding.amount), tag: false });
        }
      }
    } else {
      const copy = r4Card(part.findings, lines, mark, m);
      copies.push(copy);
      const named = part.kind === "total" ? "a math error on the total" : part.findings.length === 1 ? "a math error on a line" : "math errors on the lines";
      titles.push(named);
      short.push(named.replace(/^a /, ""));
      details.push(`${part.kind === "total" ? "math error on the total" : "math errors on lines"} ${value}`);
      body.push(copy.body);
      if (part.kind === "total") {
        exhibit.push(copy.exhibit);
        calc.push({ label: "Total above the charges listed", value, tag: false });
      } else {
        for (const finding of part.findings) {
          const parsed = parseR4Line(finding.explain);
          exhibit.push(exhibitR4(finding, false, m));
          calc.push({
            label: parsed === null ? "Charged above its days times its rate" : `Line ${lineNumber(finding, lines)} above ${parsed.span} × ${m(parsed.rate)}`,
            value: m(finding.amount),
            tag: false,
          });
        }
      }
    }
  }
  const sum = plainSum(made.parts.map((part) => part.amount));
  if (amount !== null && cents(sum) !== cents(amount)) {
    body.push(`Together these come to ${m(sum)}. The amount is ${m(amount)}, because it is never more than the invoice prints.`);
  }
  if (amount !== null) calc.push({ label: "Amount for this invoice", value: m(amount), tag: false });
  // The free-time correction alone is not what is left: the days billed twice come off too. One balance, the card's own.
  if (overlap !== null && balance !== null) {
    const unresolved = unresolvedCharge(made.parts.flatMap((part) => part.findings));
    body.push(unresolved ? `${m(balance)} remains after identified overcharges.` : `That leaves a correct total of ${m(balance)}.`);
    calc.push({ label: unresolved ? REMAINING_LABEL : "Correct total", value: m(balance), tag: false });
  }
  return {
    title: capitalize(joinLabels(titles)),
    tableTitle: capitalize(joinLabels(short)),
    tableDetail: capitalize([...details].sort((left, right) => Number(left.startsWith("less ")) - Number(right.startsWith("less "))).join(", ")),
    body: body.join(" "),
    exhibit: exhibit.join(" "),
    calc,
    needles: unique(copies.flatMap((copy) => copy.needles), needleKey),
    must: unique(copies.flatMap((copy) => copy.must), needleKey),
    pages: [...new Set(copies.flatMap((copy) => copy.pages))].sort((left, right) => left - right),
    requiredLines: [...new Set(copies.flatMap((copy) => copy.requiredLines))],
    requiredTotal: copies.some((copy) => copy.requiredTotal),
    correctTotal: false,
    extraInvoices: unique(copies.flatMap((copy) => copy.extraInvoices), invoiceKey),
    split: split === null ? null : { text: joinParts(splitWords(split, m)), rate: split.later > 0, free: split.free > 0 },
  };
}

const needleKey = (needle: Needle): string => `${needle.kind}:${needle.value}`;

function overlapOf(made: AmountParts, earlier: EarlierLookup): Overlap | null {
  const again = made.parts.find((part) => part.kind === "again")?.findings ?? [];
  if (made.overlap.length === 0 || again.length === 0) return null;
  const byDay = new Map(again.flatMap((finding) => [...earlier(finding, parseR5(finding.explain)?.earlier ?? []).byDay]));
  const names = joinLabels(earlierOf(again, earlier).map((item) => item.label));
  return { days: made.overlap, on: (day) => byDay.get(day) ?? names };
}

/** "February 13, 2026 on SYN-1001 and February 19, 2026 on SYN-1002", each day with the invoice that billed it. */
function daysOn(days: readonly string[], on: Overlap["on"]): { text: string; one: boolean }[] {
  return [...new Set(days.map(on))].map((name) => {
    const own = days.filter((day) => on(day) === name);
    return { text: `${joinLabels(dayRuns(own).map((run) => dayOrRange(run.from, run.to)))} ${own.length === 1 ? "was" : "were"} also already billed on ${name}`, one: own.length === 1 };
  });
}

/** What the free-time correction leaves charged on days another invoice already billed. */
function overlapSentence({ days, on }: Overlap, added: string): string {
  const billed = daysOn(days.map((item) => item.day), on).map((item) => item.text);
  const [first, last] = [days[0]?.day ?? "", days[days.length - 1]?.day ?? ""];
  // One earlier invoice and more than one day: the days are counted out, as the finding itself does.
  const opening = billed.length > 1 || days.length === 1
    ? capitalize(joinLabels(billed))
    : `${capitalize(countWord(days.length))} days ${addDays(first, days.length - 1) === last ? `from ${longDate(first)} to ${longDate(last)}` : `between ${longDate(first)} and ${longDate(last)}`} were also already billed on ${on(first)}`;
  return `${opening}. The free-time correction still leaves ${added} charged for ${days.length === 1 ? "that day" : "those days"}, so it is added.`;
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
  const body = `Federal rules list what every demurrage or detention invoice must contain.${mark(cites)} This one omits ${omission}. An invoice missing required information does not obligate the billed party to pay.${mark([PAY_CITATION])}`;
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
    // Only what the invoice does print. The missing items are looked for, and are not there to be found.
    must: expected === R1_KNOWN_OMISSION ? [text("Allowed free time")] : [],
    pages: pagesOf(findings),
    requiredLines: [],
    requiredTotal: false,
    correctTotal: false,
    extraInvoices: [],
    split: null,
  };
}

function r2Card(findings: readonly ReportFindingInput[], mark: (citations: readonly string[]) => string): CardCopy {
  const finding = findings[0];
  const parsed = finding === undefined ? null : parseR2(finding.explain);
  const cites = mark(finding?.citations ?? []);
  const body = parsed === null
    ? `A carrier must issue a demurrage or detention invoice within ${ISSUANCE_LIMIT_DAYS} days of the last day charged.${cites} ${moneyInText(finding?.explain ?? "")}`
    : `A carrier must issue a demurrage or detention invoice within ${ISSUANCE_LIMIT_DAYS} days of the last day charged.${cites} These charges ended ${longDate(parsed.last)}; the invoice is dated ${longDate(parsed.invoice)}, ${parsed.gap} ${parsed.gap === 1 ? "day" : "days"} later. You may not owe any of this invoice.`;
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
    must: parsed === null ? [] : [parsed.last, parsed.invoice].map(date),
    pages: pagesOf(findings),
    requiredLines: [],
    requiredTotal: false,
    correctTotal: false,
    extraInvoices: [],
    split: null,
  };
}

function r3Card(
  findings: readonly ReportFindingInput[],
  lines: readonly ReportLine[],
  bands: readonly RateBand[],
  mark: (citations: readonly string[]) => string,
  m: Print,
  termsUnrecorded = false,
  /** Set when days billed twice come off as well. The balance is then the whole card's, so none is given here. */
  overlap: Overlap | null = null,
): CardCopy {
  const finding = findings[0];
  const split = finding === undefined ? null : freeTimeSplit(finding, lines);
  if (finding?.freeTimeBasis === "printed") {
    const printed = printedR3Card(finding, lines, mark, m, split, overlap);
    if (printed !== null) return printed;
  }
  const parsed = finding === undefined ? null : parseR3(finding.explain);
  const chargedFrom = earliest(lines.map((line) => line.chargedFrom));
  const cites = mark(finding?.citations ?? []);
  const chargeableStart = parsed === null ? null : addDays(parsed.lastFree, 1);
  // The days named are the days billed. When billing starts later than the day after free time, the rates come from
  // each day's stored amount, not from counting up from the first chargeable day.
  const charged = parsed === null || finding === undefined ? [] : chargeableDays(finding, lines, parsed.lastFree);
  const fromStart = dayRuns(charged).length === 1 && charged[0] === chargeableStart;
  const formula = termsUnrecorded || parsed === null || finding === undefined
    ? null
    : fromStart ? rateFormula(bands, parsed.chargeable, parsed.expected, m) : dayFormula(finding, parsed.expected, m);
  // No chargeable day: say so, and never print a range that ends before it starts.
  const noneChargeable = parsed !== null && chargeableStart !== null && (parsed.chargeable === 0 || charged.length === 0);
  // The free time is the contract's, counted from the availability date. "Yet" only when a charge falls inside it.
  const freeEnds = parsed === null || chargedFrom === null
    ? ""
    : chargedFrom <= parsed.lastFree
    ? `Under the contract terms on file, free time ends ${longDate(parsed.lastFree)}, yet charges begin ${longDate(chargedFrom)}.`
    : `Under the contract terms on file, free time ends ${longDate(parsed.lastFree)}. Charges begin ${longDate(chargedFrom)}.`;
  const expectedText = parsed === null || overlap !== null ? "" : `, expected ${m(parsed.expected)}`;
  const opening = termsUnrecorded
    ? `The terms used aren't recorded.${cites}`
    : parsed === null || chargedFrom === null || chargeableStart === null
    ? `The invoice bills days inside free time.${cites} ${moneyInText(finding?.explain ?? "")}`
    : noneChargeable
    ? `${freeEnds} ${NO_CHARGEABLE_DAY}${cites}`
    : `${freeEnds} ${chargedFrom <= parsed.lastFree ? "Only " : "Of the days billed, "}${chargeableWords(charged)} chargeable${formula === null ? expectedText : `, at ${formula.phrase}`}.${cites}`;
  const body = [opening, ...(split === null ? [] : splitSentences(split, m))].join(" ");
  const detail = split !== null
    ? capitalize(joinParts(splitWords(split, m)))
    : parsed === null || chargedFrom === null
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
        ...(overlap !== null ? [] : [{
          label: noneChargeable
            ? `Correct · ${NO_CHARGEABLE_LABEL}`
            : `Correct ${shortRuns(charged)}${formula === null ? "" : ` · ${formula.compact}`}`,
          value: m(parsed.expected),
          tag: false,
        }]),
        ...(split === null ? [] : splitRows(split, m)),
        ...(split !== null && overlap !== null ? [] : [{ label: overlap === null ? "Overcharge" : "Charged during free time", value: m(finding?.amount ?? "0.00"), tag: false }]),
      ];
  const needles = parsed === null ? [] : unique([parsed.lastFree, parsed.availability, parsed.chargedTo, chargedFrom ?? ""].filter((item) => item !== "").map(date), needleKey);
  return {
    title: capitalize(joinLabels(freeTitles(split))),
    tableTitle: capitalize(joinLabels(freeTitles(split))),
    tableDetail: detail,
    body,
    exhibit: parsed === null || chargedFrom === null
      ? "Free time and the charged dates."
      : `Free time ends ${monthDay(parsed.lastFree)}; charges begin ${monthDay(chargedFrom)}.`,
    calc,
    needles,
    must: needles,
    pages: pagesOf(findings),
    requiredLines: [...(finding?.lineIds ?? [])],
    requiredTotal: false,
    correctTotal: false,
    extraInvoices: [],
    split: split === null ? null : { text: joinParts(splitWords(split, m)), rate: split.later > 0, free: split.free > 0 },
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
  split: FreeTimeSplit | null,
  overlap: Overlap | null,
): CardCopy | null {
  const parsed = parsePrintedR3(finding.explain);
  const chargedFrom = earliest(lines.map((line) => line.chargedFrom));
  if (parsed === null || chargedFrom === null) return null;
  const cites = mark(finding.citations);
  // The chargeable days form one range after printed free time only when there is at least one and none was
  // charged before the printed start. Otherwise no range is printed, so none can end before it starts.
  const charged = chargeableDays(finding, lines, parsed.lastFree);
  const range = parsed.chargeable !== null && parsed.chargeable > 0 && charged.length > 0 && parsed.before === null;
  const contract = parsed.uncovered ? "The contract terms on file do not cover these dates." : "No contract terms were on file.";
  // A charge kept pending review stays in the balance: it is what remains.
  const unresolved = isUnresolved(parsed);
  const method = unresolved
    ? `Only the days charged inside that free time are removed, at the rates billed for them.${overlap === null ? ` ${m(parsed.expected)} remains after identified overcharges.` : ""}`
    : parsed.chargeable === 0
    ? NO_CHARGEABLE_DAY
    : range && parsed.method === "tiers"
    ? `${chargedFrom <= parsed.lastFree ? "Only " : "Of the days billed, "}${chargeableWords(charged)} chargeable, at the rate tiers printed on the invoice${overlap === null ? `, expected ${m(parsed.expected)}` : ""}.`
    : `Only the days charged inside that free time are removed, at the rates billed for them${overlap === null ? `, leaving ${m(parsed.expected)}` : ""}.`;
  const before = parsed.before === null
    ? ""
    : ` The invoice charges ${dayOrRange(parsed.before.from, parsed.before.to)}, before its printed free time starts on ${longDate(parsed.before.start)}.${flaggedCharge(parsed.before.from, parsed.before.to, overlap)}`;
  const dayZero = parsed.dayZero === null
    ? ""
    : ` The printed free time starts ${longDate(parsed.dayZero.start)}, one day more than its ${parsed.dayZero.days} free ${parsed.dayZero.days === 1 ? "day" : "days"}, so that day may be day 0. The invoice charges it.${flaggedCharge(parsed.dayZero.start, parsed.dayZero.start, overlap)}`;
  const early = parsed.early === null
    ? ""
    : ` The printed free time starts ${longDate(parsed.early.start)}, before the container was available on ${longDate(parsed.early.availability)}. That start date is flagged for review${parsed.chargedTo > parsed.lastFree ? EARLY_MAY_BE_FREE : ""}.`;
  const body = `Based on the free time printed on the invoice, free time ends ${longDate(parsed.lastFree)}${chargedFrom <= parsed.lastFree ? ", yet charges begin" : ". Charges begin"} ${longDate(chargedFrom)}. ${contract} ${[method, ...(split === null ? [] : splitSentences(split, m))].join(" ")}${before}${dayZero}${early}${cites}`;
  const billedDays = billedDayCount(finding.actual);
  const needles = [parsed.lastFree, parsed.chargedTo, chargedFrom].map(date);
  // The free time's start is part of the finding when the explanation rests on it.
  const start = parsed.before?.start ?? parsed.dayZero?.start ?? parsed.early?.start;
  return {
    title: capitalize(joinLabels(freeTitles(split))),
    tableTitle: capitalize(joinLabels(freeTitles(split))),
    tableDetail: split !== null ? capitalize(joinParts(splitWords(split, m))) : `Charged from ${shortMonthDay(chargedFrom)}; printed free time ends ${shortMonthDay(parsed.lastFree)}`,
    body,
    exhibit: `Printed free time ends ${monthDay(parsed.lastFree)}; charges begin ${monthDay(chargedFrom)}.`,
    calc: [
      {
        label: `Billed ${shortRange(chargedFrom, parsed.chargedTo)}${billedDays === null ? "" : ` · ${billedDays} days`}`,
        value: m(parsed.billed),
        tag: false,
      },
      ...(overlap !== null ? [] : [{
        // An unresolved charge stays in this balance, so it is what remains, not a correct amount.
        label: unresolved
          ? `${REMAINING_LABEL} · ${parsed.method === "tiers" ? "printed rate tiers" : "billed rates"}`
          : parsed.chargeable === 0
          ? `Correct · ${NO_CHARGEABLE_LABEL}`
          : `Correct${range ? ` ${shortRuns(charged)}` : ""} · ${parsed.method === "tiers" ? "printed rate tiers" : "billed rates"}`,
        value: m(parsed.expected),
        tag: false,
      }]),
      ...(split === null ? [] : splitRows(split, m)),
      ...(split !== null && overlap !== null ? [] : [{ label: overlap === null ? "Overcharge" : "Charged during free time", value: m(finding.amount), tag: false }]),
    ],
    needles,
    must: start === undefined ? needles : unique([...needles, date(start)], needleKey),
    pages: pagesOf([finding]),
    requiredLines: [...finding.lineIds],
    requiredTotal: false,
    correctTotal: false,
    extraInvoices: [],
    split: split === null ? null : { text: joinParts(splitWords(split, m)), rate: split.later > 0, free: split.free > 0 },
  };
}

/** A charge that waits for review, unless another invoice already billed it: then it is counted, as a day billed twice. */
function flaggedCharge(from: string, to: string, overlap: Overlap | null): string {
  const waits = "flagged for review: no amount is based on it yet, and it may warrant additional recovery once verified.";
  const twice = (overlap?.days ?? []).filter((item) => item.day >= from && item.day <= to && cents(item.amount) > 0).map((item) => item.day);
  if (overlap === null || twice.length === 0) return ` That charge is ${waits}`;
  const whole = addDays(from, twice.length - 1) === to;
  const counted = `${whole ? "That charge is" : `${capitalize(daySpans(twice))} ${twice.length === 1 ? "is" : "are"}`} counted as ${twice.length === 1 ? "a day" : "days"} billed twice, not as free time.`;
  return ` ${counted}${whole ? "" : ` The rest of that charge is ${waits}`}`;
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
    must: needles,
    pages: pagesOf(findings),
    requiredLines: total === null ? lineFindings.flatMap((finding) => [...finding.lineIds]) : lines.map((line) => line.id),
    requiredTotal: total !== null,
    correctTotal: true,
    extraInvoices: [],
    split: null,
  };
}

function r5Card(
  findings: readonly ReportFindingInput[],
  lines: readonly ReportLine[],
  mark: (citations: readonly string[]) => string,
  m: Print,
  earlier: EarlierLookup,
  self: string | null,
): CardCopy {
  const finding = findings[0];
  const parsed = finding === undefined ? null : parseR5(finding.explain);
  const line = lines.find((item) => item.id === finding?.lineIds[0]);
  const cites = mark(finding?.citations ?? []);
  const base = {
    needles: [] as Needle[],
    must: [] as Needle[],
    pages: pagesOf(findings),
    requiredLines: findings.flatMap((item) => [...item.lineIds]),
    requiredTotal: false,
    correctTotal: false,
    extraInvoices: [] as EarlierInvoice[],
    split: null,
  };
  if (parsed === null) {
    return {
      ...base,
      title: "Days already billed on an earlier invoice",
      tableTitle: "Days already billed on an earlier invoice",
      tableDetail: "Days already billed",
      body: `Days on this invoice were already billed.${cites} ${moneyInText(finding?.explain ?? "")}`,
      exhibit: "The same container on both invoices.",
      calc: [
        { label: "Expected", value: moneyInText(finding?.expected ?? ""), tag: false },
        { label: "Actual", value: moneyInText(finding?.actual ?? ""), tag: false },
      ],
    };
  }
  const later = self ?? parsed.later;
  const [from, to] = [line?.chargedFrom ?? parsed.first, line?.chargedTo ?? parsed.last];
  const named = finding === undefined ? [] : earlier(finding, parsed.earlier).invoices;
  const before = parsed.earlier.map((item, at) => ({ ...item, invoice: named[at] ?? { id: null, label: item.number } }));
  const names = joinLabels(before.map((item) => item.invoice.label));
  const first = before.map((item) => `${item.invoice.label} charged container ${parsed.container} for ${joinLabels(item.ranges.map((range) => monthSpan(range.from, range.to, true)))}.`);
  return {
    ...base,
    title: before.length === 1 ? "Days already billed on an earlier invoice" : "Days already billed on earlier invoices",
    tableTitle: `Days already billed on ${names}`,
    tableDetail: `${parsed.longDays}, container ${parsed.container}`,
    body: `${first.join(" ")} ${later} charges it again for ${monthSpan(from, to, false)}. ${parsed.days === 1 ? `${capitalize(parsed.longDays)} is` : `The ${countWord(parsed.days)} days ${parsed.together ? `from ${parsed.longDays}` : `(${parsed.longDays})`} are`} billed twice.${cites}`,
    exhibit: `The same container billed ${[
      ...before.map((item) => `${joinLabels(item.ranges.map((range) => shortRange(range.from, range.to)))} on ${item.invoice.label}`),
      `${shortRange(from, to)} on ${later}`,
    ].join(" and ")}.`,
    calc: [
      { label: "Days billed twice", value: `${parsed.shortDays} · ${parsed.days}`, tag: false },
      { label: "Daily rate", value: m(parsed.rate), tag: false },
      { label: "Overcharge", value: m(finding?.amount ?? "0.00"), tag: false },
    ],
    needles: [text(parsed.container), ...[parsed.first, parsed.last, ...before.flatMap((item) => item.ranges.flatMap((range) => [range.from, range.to]))].map(date)],
    // This invoice prints its own charge. Each earlier invoice's page must show the days it billed (EarlierInvoice.must).
    must: [text(parsed.container), ...[from, to].map(date)],
    extraInvoices: before.map((item) => ({ ...item.invoice, must: [text(parsed.container), ...item.ranges.flatMap((range) => [range.from, range.to]).map(date)] })),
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
    must: [],
    pages: pagesOf(findings),
    requiredLines: findings.flatMap((item) => [...item.lineIds]),
    requiredTotal: false,
    correctTotal: false,
    extraInvoices: [],
    split: null,
  };
}

function lineSentence(finding: ReportFindingInput, lines: readonly ReportLine[], m: Print): string {
  const parsed = parseR4Line(finding.explain);
  if (parsed === null) return moneyInText(finding.explain);
  const number = lineNumber(finding, lines);
  const printed = printedDays(finding.actual) ?? parsed.span;
  return `Line ${number} bills ${printed} ${printed === 1 ? "day" : "days"} at ${m(parsed.rate)} as ${m(parsed.printed)}; ${countWord(parsed.span)} ${parsed.span === 1 ? "day" : "days"} at that rate is ${m(parsed.product)}.`;
}

function lineNumber(finding: ReportFindingInput, lines: readonly ReportLine[]): number {
  const index = lines.findIndex((line) => line.id === finding.lineIds[0]);
  return index >= 0 ? index + 1 : 1;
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

/** The engine's words for days billed twice: one sentence for each earlier invoice, then the days and the rate. */
function parseR5(explain: string): {
  earlier: { number: string; container: string; ranges: { from: string; to: string }[] }[];
  container: string;
  later: string;
  days: number;
  first: string;
  last: string;
  /** False when the days are not one run of days. */
  together: boolean;
  shortDays: string;
  longDays: string;
  rate: string;
} | null {
  const day = String.raw`\d{4}-\d{2}-\d{2}`;
  const at = explain.lastIndexOf(" Overlap on ");
  const tail = new RegExp(String.raw`^ Overlap on (?<later>.+) is (?<days>\d+) days?(?:, (?<first>${day})(?: through (?<last>${day}))?| \((?<list>${day}(?:, ${day})*)\)), at (?<rate>[\d.]+) [A-Z]{3} per day\.$`).exec(explain.slice(at))?.groups;
  if (at < 0 || tail?.later === undefined || tail.days === undefined || tail.rate === undefined) return null;
  let container = "";
  const earlier: { number: string; container: string; ranges: { from: string; to: string }[] }[] = [];
  for (const sentence of explain.slice(0, at).replace(/\.$/, "").split(/(?<=\d{4}-\d{2}-\d{2})\. /)) {
    const match = new RegExp(String.raw`^(.+?) charged (.+) \S+ from (${day} through ${day}(?: and from ${day} through ${day})*)$`).exec(sentence);
    if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) return null;
    container = match[2];
    earlier.push({
      number: match[1],
      container: match[2],
      ranges: match[3].split(" and from ").map((range) => ({ from: range.slice(0, 10), to: range.slice(-10) })),
    });
  }
  const listed = tail.list?.split(", ") ?? [];
  const first = tail.first ?? listed[0] ?? "";
  const last = tail.last ?? listed[listed.length - 1] ?? first;
  const together = listed.length === 0;
  return {
    earlier,
    container,
    later: tail.later,
    days: Number(tail.days),
    first,
    last,
    together,
    shortDays: together ? shortRange(first, last) : listed.map(shortMonthDay).join(", "),
    longDays: together ? monthSpan(first, last, false) : joinLabels(listed.map(monthDay)),
    rate: tail.rate,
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
  if (from === to) return withYear ? longDate(from) : monthDay(from);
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
  if (from === to) return shortMonthDay(from);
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
