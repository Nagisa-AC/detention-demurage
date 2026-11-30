import { Decimal } from "decimal.js";
import type { ContractCatalog } from "../contracts.js";
import { billingPartyListed, type CustomerConfig } from "../config.js";
import { ELEMENT_KEYS, type ElementKey } from "../elements.js";
import { isUnreadable, parseDate, type DayConvention } from "../normalize/dates.js";
import { parseMoney } from "../normalize/money.js";
import { forRules, type Movement } from "../presence.js";
import { isConfirmedAbsent, type ConfirmedAbsent } from "../review.js";
import type { ElementValue, Finding } from "../schema.js";
import { arithmetic, type ArithmeticInvoice, type ArithmeticResult } from "./arithmetic.js";
import { duplicates, type DuplicateInvoice, type DuplicateNeedsInfo, type ReissueLink } from "./duplicates.js";
import { OSRA_2022_ELEMENTS, part541Elements, type ListedElement } from "./elementLists.js";
import { freeTime, type FreeInvoice, type FreeResult } from "./freeTime.js";
import { lateIssuance, type LateInvoice, type LateResult } from "./lateIssuance.js";
import { requiredElements, type RequiredElementsResult, type RuleInvoice } from "./requiredElements.js";
import {
  CAP_UNAVAILABLE,
  FRAGMENTS_UNRESOLVED,
  NO_PRINTED_TOTAL,
  SET_BILLER_KIND,
  TOTAL_NEGATIVE,
  TOTAL_UNREADABLE,
  TOTAL_UNRESOLVED,
} from "./moneyPolicy.js";
import { ruleSetFor, type BillerKind, type RuleSetId, type RuleSetPlan } from "./ruleSet.js";
import {
  classifyWindow,
  newYorkDate,
  recordedPartyKind,
  selectChargeDays,
  type TimeLimit,
  type TimeLimitStamp,
  type UnknownReason,
} from "./timeLimits.js";

export type RunLine = {
  id: string;
  container: string;
  charge: string;
  charged_from: string;
  charged_to: string;
  days: string;
  rate: string;
  amount: string;
  container_page: number;
  from_page: number;
  to_page: number;
  days_page: number;
  rate_page: number;
  amount_page: number;
};

/** Reviewed invoice. The printed billing-party name is not an input. */
export type RunInvoice = {
  invoice_number: string;
  currency: string;
  /** Set by the CLI. The report covers every run, so each invoice names its run. */
  run_id?: string;
  elements: Record<ElementKey, ElementValue | ConfirmedAbsent>;
  lines: readonly RunLine[];
  unresolved: readonly { page: number }[];
  /** Import until a shipment says otherwise. Export changes which elements the 13-item list requires. */
  movement?: Movement;
};

export type RuleName = Finding["rule"];

export type ReportFinding = Finding & {
  do_not_pursue: boolean;
  /** Reissue invoice number when this finding's invoice was superseded. Empty otherwise. */
  superseded_by: string;
  /** Null only when a caller builds a finding outside runRules. A rules run always sets it. */
  time_limit: TimeLimit;
  /** Estimated file-by for an open terminal finding. Empty for every other result. */
  file_by: string | null;
  /** True when the invoice is marked still unpaid and the time limit is expired. The time limit stays expired. */
  defense_only: boolean;
  unknown_reason: UnknownReason | null;
  /** The kind stored in settings. Null when none was stored. */
  party_kind: BillerKind | null;
};

export type RuleOutcome = {
  rule: "R1" | "R2" | "R3" | "R4" | "R5";
  outcome: "finding" | "none" | "not_evaluable" | "not_applicable" | "needs_info";
  convention_sensitive?: boolean;
  not_evaluable?: true;
  /** Why this rule stopped, or why its amount is not a recovery. It names no term value. */
  missing?: string;
};

export type ReportElement = {
  state: string;
  page: number | null;
  text: string | null;
};

export type ReportInvoice = {
  invoice_id: string;
  /** Null when the invoice date is unresolved and the charge dates do not place the invoice. */
  rule_set: RuleSetId | null;
  /** The run that ingested this invoice. Absent when a caller does not name one. */
  run_id?: string;
  elements: Record<ElementKey, ReportElement>;
  outcomes: RuleOutcome[];
  /** `counted()` for this invoice, two decimals. Kept even when the total leaves it out. */
  disputable: string;
  /** `counted()` of the defense-only findings. Kept even when the defense total leaves it out. */
  defense: string;
  currency: string;
  do_not_pursue: boolean;
  /** Reissue invoice number when this invoice was superseded. Empty otherwise. */
  superseded_by: string;
};

export type NotEvaluable = {
  invoice_id: string;
  /** Database id. Absent on a run saved before this field. Matching uses it when present. */
  invoice_db_id?: string;
  rule: Finding["rule"];
  missing?: string;
};

export type RunReport = {
  convention: DayConvention;
  total_disputable: { currency: string; amount: string }[];
  /** Defense-only findings, with the same overlap rules as the disputable total. Not savings. */
  total_defense: { currency: string; amount: string }[];
  findings: ReportFinding[];
  not_evaluable: NotEvaluable[];
  needs_info: NotEvaluable[];
  invoices: ReportInvoice[];
};

export type RulesRunOptions = {
  /** America/New_York calendar day. Both conventions of one run must pass the same date. */
  asOf?: string;
  /** Invoice numbers marked still unpaid. Their expired findings stay expired and become defense-only. */
  defenseInvoiceIds?: readonly string[];
};

const RULES: readonly Finding["rule"][] = ["R1", "R2", "R3", "R4", "R5", "manual"];
const zero = new Decimal(0);

/**
 * Run R1–R5 on reviewed invoices.
 * One call is one day-count convention. The printed billing-party name is never read.
 * Party ids and reissue pairs are caller decisions.
 */
export function runRules(
  invoices: readonly RunInvoice[],
  config: CustomerConfig,
  convention: DayConvention,
  parties: Readonly<Record<string, string>>,
  reissues: readonly ReissueLink[],
  contracts?: ContractCatalog,
  options?: RulesRunOptions,
): RunReport {
  if (convention !== "day0" && convention !== "day1") throw new TypeError("convention must be day0 or day1");
  const asOf = options?.asOf ?? newYorkDate();
  const defenseIds = new Set(options?.defenseInvoiceIds ?? []);

  const refused = new Set(config.billing_parties.do_not_pursue);
  const superseded = supersededBy(reissues);
  const repeated = repeatedNumbers(invoices);
  const selections = new Map(invoices.map((invoice) => [invoice.invoice_number, selectionFor(invoice, config, parties)]));
  const held = new Set(
    invoices.filter((invoice) => selections.get(invoice.invoice_number)?.held === true).map((invoice) => invoice.invoice_number),
  );
  const duplicateResult = duplicates(
    invoices
      .filter((invoice) => !held.has(invoice.invoice_number))
      .map((invoice) => toDuplicate(invoice, parties[invoice.invoice_number] ?? "")),
    reissues,
  );
  const r5Findings = duplicateResult.outcome === "finding" ? duplicateResult.findings : [];
  const r5Blocked = new Set(duplicateResult.not_evaluable);

  const catalog = contracts ?? [];
  const judged = invoices.map((invoice) =>
    judgeInvoice(invoice, invoices, config, catalog, convention, parties, reissues, repeated.has(invoice.invoice_number)),
  );

  const rawFindings: Finding[] = [];
  for (const row of judged) rawFindings.push(...row.findings);
  for (const finding of r5Findings) {
    const set = judged.find((row) => row.invoiceNumber === finding.invoice_id)?.ruleSet;
    if (set === undefined || set === null) continue;
    rawFindings.push(stamp(finding, set));
  }

  const byInvoice = new Map(invoices.map((invoice) => [invoice.invoice_number, invoice]));
  const capped = capFindings(byInvoice, rawFindings);
  const capHolds = capped.dropped;
  const findings = capped.kept;
  const stamps = new Map<Finding, TimeLimitStamp & { defense_only: boolean }>();
  for (const finding of findings) {
    const stamp = limitOf(finding, byInvoice.get(finding.invoice_id), config, parties[finding.invoice_id] ?? "", asOf);
    stamps.set(finding, {
      ...stamp,
      defense_only: stamp.time_limit === "expired" && defenseIds.has(finding.invoice_id),
    });
  }

  const totals = new Map<string, Decimal>();
  const defenseTotals = new Map<string, Decimal>();
  for (const invoice of invoices) {
    totals.set(invoice.currency, totals.get(invoice.currency) ?? zero);
    defenseTotals.set(invoice.currency, defenseTotals.get(invoice.currency) ?? zero);
  }
  const countedRows = invoices.map((invoice) => {
    const own = findings.filter((finding) => finding.invoice_id === invoice.invoice_number);
    const amount = counted(invoice, own.filter((finding) => countsInDisputable(stamps.get(finding))));
    const defenseAmount = counted(invoice, own.filter((finding) => stamps.get(finding)?.defense_only === true));
    const doNotPursue = isRefused(invoice.invoice_number, parties, refused);
    const supersededByInvoice = superseded.get(invoice.invoice_number) ?? "";
    if (!doNotPursue && supersededByInvoice === "") {
      const current = totals.get(invoice.currency) ?? zero;
      totals.set(invoice.currency, current.plus(amount));
      const defenseCurrent = defenseTotals.get(invoice.currency) ?? zero;
      defenseTotals.set(invoice.currency, defenseCurrent.plus(defenseAmount));
    }
    return {
      disputable: amount.toFixed(2),
      defense: defenseAmount.toFixed(2),
      currency: invoice.currency,
      do_not_pursue: doNotPursue,
      superseded_by: supersededByInvoice,
    };
  });

  const notEvaluable: NotEvaluable[] = [];
  const needsInfo: NotEvaluable[] = [];
  const reportInvoices: ReportInvoice[] = invoices.map((invoice, index) => {
    const row = judged[index];
    const countedRow = countedRows[index];
    if (row === undefined || countedRow === undefined) throw new Error("Every invoice is judged.");
    const holds = capHolds.filter((note) => note.invoice_id === invoice.invoice_number);
    const outcomes = withCapHolds(
      [...row.outcomes, r5Outcome(invoice, r5Findings, r5Blocked, selections.get(invoice.invoice_number), duplicateResult.needs_info)],
      holds,
    );
    for (const outcome of outcomes) {
      if (outcome.outcome === "not_evaluable" || outcome.not_evaluable === true) {
        notEvaluable.push({
          invoice_id: invoice.invoice_number,
          rule: outcome.rule,
          ...(outcome.missing === undefined ? {} : { missing: outcome.missing }),
        });
      }
      if (outcome.outcome === "needs_info") {
        needsInfo.push({
          invoice_id: invoice.invoice_number,
          rule: outcome.rule,
          ...(outcome.missing === undefined ? {} : { missing: outcome.missing }),
        });
      }
    }
    for (const note of duplicateResult.needs_info) {
      if (note.invoice_id !== invoice.invoice_number) continue;
      if (needsInfo.some((item) => item.invoice_id === invoice.invoice_number && item.rule === "R5")) continue;
      needsInfo.push({ invoice_id: invoice.invoice_number, rule: "R5", missing: note.missing });
    }
    for (const note of holds) {
      if (note.rule !== "manual") continue;
      notEvaluable.push(note);
    }
    return toReportInvoice(invoice, outcomes, countedRow, row.ruleSet);
  });

  return present({
    convention,
    total_disputable: [...totals.entries()].map(([currency, amount]) => ({ currency, amount: amount.toFixed(2) })),
    total_defense: [...defenseTotals.entries()].map(([currency, amount]) => ({ currency, amount: amount.toFixed(2) })),
    findings: findings.map((finding) =>
      toReportFinding(
        finding,
        isRefused(finding.invoice_id, parties, refused),
        superseded.get(finding.invoice_id) ?? "",
        stamps.get(finding),
      ),
    ),
    not_evaluable: notEvaluable,
    needs_info: needsInfo,
    invoices: reportInvoices,
  });
}

/** Sort every list so two renders of one report are the same bytes. Amounts sort as decimals. */
export function present(report: RunReport): RunReport {
  return {
    convention: report.convention,
    total_disputable: [...report.total_disputable].sort((left, right) => cmp(left.currency, right.currency)),
    total_defense: [...report.total_defense].sort((left, right) => cmp(left.currency, right.currency)),
    findings: [...report.findings].sort(compareFindings),
    not_evaluable: [...report.not_evaluable].sort(compareNotes),
    needs_info: [...report.needs_info].sort(compareNotes),
    invoices: [...report.invoices].sort(
      (left, right) => cmp(left.invoice_id, right.invoice_id) || cmp(left.run_id ?? "", right.run_id ?? ""),
    ),
  };
}

type Judged = {
  invoiceNumber: string;
  ruleSet: RuleSetId | null;
  findings: Finding[];
  outcomes: RuleOutcome[];
};

function judgeInvoice(
  invoice: RunInvoice,
  invoices: readonly RunInvoice[],
  config: CustomerConfig,
  catalog: ContractCatalog,
  convention: DayConvention,
  parties: Readonly<Record<string, string>>,
  reissues: readonly ReissueLink[],
  repeated: boolean,
): Judged {
  if (repeated) {
    const selected = selectionFor(invoice, config, parties);
    return {
      invoiceNumber: invoice.invoice_number,
      ruleSet: selected.held ? null : selected.plan.id,
      findings: [],
      outcomes: heldOutcomes(),
    };
  }

  const selected = selectionFor(invoice, config, parties);
  if (selected.held) {
    return {
      invoiceNumber: invoice.invoice_number,
      ruleSet: null,
      findings: [],
      outcomes: heldOutcomes(selected.reason),
    };
  }

  const plan = selected.plan;
  const movement = invoice.movement ?? "import";
  const required = plan.r1 === "none"
    ? { outcome: "not_applicable" as const }
    : requiredElements(toRequired(invoice), elementList(plan), movement);
  const free = plan.r3
    ? freeTime(toFree(invoice), catalog, parties[invoice.invoice_number] ?? "", convention)
    : { outcome: "not_applicable" as const, convention_sensitive: false as const };
  const arith = arithmetic(toArithmetic(invoice));
  const late = r2ForPlan(plan, selected.inferred, invoice, invoices, convention, reissues);

  const findings: Finding[] = [];
  if (required.outcome === "finding") findings.push(stamp(required.finding, plan.id));
  if (late.finding !== undefined) findings.push(stamp(late.finding, plan.id));
  if (free.outcome === "finding") {
    for (const finding of free.findings) findings.push(stamp(finding, plan.id));
  }
  if (arith.outcome === "finding") {
    for (const finding of arith.findings) findings.push(stamp(finding, plan.id));
  }

  return {
    invoiceNumber: invoice.invoice_number,
    ruleSet: plan.id,
    findings,
    outcomes: [
      fromRequired(required),
      late.outcome,
      r3Outcome(free),
      fromArithmetic(arith),
    ],
  };
}

type Selection =
  | { held: true; reason?: string }
  | { held: false; plan: RuleSetPlan; inferred: boolean };

function r3Outcome(free: FreeResult | { outcome: "not_applicable"; convention_sensitive: false }): RuleOutcome {
  if (free.outcome === "needs_info") {
    return { rule: "R3", outcome: "needs_info", convention_sensitive: false, missing: free.missing };
  }
  if (free.outcome === "not_evaluable") {
    return {
      rule: "R3",
      outcome: "not_evaluable",
      convention_sensitive: false,
      ...(free.missing === undefined ? {} : { missing: free.missing }),
    };
  }
  if (free.outcome === "finding" || free.outcome === "none") {
    return { rule: "R3", outcome: free.outcome, convention_sensitive: free.convention_sensitive };
  }
  return { rule: "R3", outcome: free.outcome, convention_sensitive: false };
}

function selectionFor(
  invoice: RunInvoice,
  config: CustomerConfig,
  parties: Readonly<Record<string, string>>,
): Selection {
  const partyId = parties[invoice.invoice_number] ?? "";
  if (!billingPartyListed(config, partyId)) return { held: true };
  const kind = recordedPartyKind(config, partyId);
  if (kind === null) return { held: true, reason: SET_BILLER_KIND };
  const date = readInvoiceDate(invoice);
  if (date.kind === "dated") return holdForTotal(invoice, { held: false, plan: ruleSetFor(kind, date.date), inferred: false });
  if (date.kind === "absent") {
    const latest = latestChargedTo(invoice);
    if (latest !== null) return holdForTotal(invoice, { held: false, plan: ruleSetFor(kind, latest), inferred: true });
  }
  return { held: true };
}

/** A bad printed total holds the invoice. Confirmed absent does not: R1 reports that itself. */
function holdForTotal(invoice: RunInvoice, ready: { held: false; plan: RuleSetPlan; inferred: boolean }): Selection {
  const total = classifyPrintedTotal(invoice);
  if (total.kind === "unreadable") return { held: true, reason: TOTAL_UNREADABLE };
  if (total.kind === "negative") return { held: true, reason: TOTAL_NEGATIVE };
  if (total.kind === "unresolved") return { held: true, reason: TOTAL_UNRESOLVED };
  return ready;
}

function readInvoiceDate(invoice: RunInvoice): { kind: "dated"; date: string } | { kind: "absent" } | { kind: "unresolved" } {
  const view = forRules(invoice.elements.invoice_date);
  if (isConfirmedAbsent(view)) return { kind: "absent" };
  if (view.state === "present") {
    const value = view.value ?? view.text;
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return { kind: "dated", date: value };
  }
  return { kind: "unresolved" };
}

/**
 * The latest charged-to date when every charged date parses.
 * An invoice cannot be dated before its last charge, and later rule sets are stricter,
 * so this date picks the least demanding set the invoice could fall under.
 * An empty invoice, or any unparseable charged date, cannot support that.
 */
function latestChargedTo(invoice: RunInvoice): string | null {
  if (invoice.lines.length === 0) return null;
  let latest: string | null = null;
  for (const line of invoice.lines) {
    const from = parseDate(line.charged_from);
    const to = parseDate(line.charged_to);
    if (isUnreadable(from) || isUnreadable(to)) return null;
    if (latest === null || to > latest) latest = to;
  }
  return latest;
}

function elementList(plan: RuleSetPlan): readonly ListedElement[] {
  if (plan.r1 === "osra_2022") return OSRA_2022_ELEMENTS;
  return part541Elements();
}

function r2ForPlan(
  plan: RuleSetPlan,
  inferred: boolean,
  invoice: RunInvoice,
  invoices: readonly RunInvoice[],
  convention: DayConvention,
  reissues: readonly ReissueLink[],
): { outcome: RuleOutcome; finding?: Finding } {
  if (plan.id === "contract_only") return { outcome: { rule: "R2", outcome: "not_applicable", convention_sensitive: false } };
  if (inferred || plan.r2 === "upstream") return { outcome: { rule: "R2", outcome: "needs_info", convention_sensitive: false } };
  if (plan.r2 === "no") return { outcome: { rule: "R2", outcome: "not_applicable", convention_sensitive: false } };
  return r2Outcome(invoice, invoices, convention, reissues);
}

/**
 * Open item: counsel has not decided which invoice date governs a reissue.
 * Until then, R2 is reported on the reissue only when the original is late
 * against the original's last charged-to and the reissue is late against the
 * reissue's own last charged-to. The finding is the reissue's, for the
 * reissue's printed total. Otherwise neither invoice gets an R2 finding.
 */
function r2Outcome(
  invoice: RunInvoice,
  invoices: readonly RunInvoice[],
  convention: DayConvention,
  reissues: readonly ReissueLink[],
): { outcome: RuleOutcome; finding?: Finding } {
  const links = reissues.filter((link) => link.invoice_number === invoice.invoice_number);
  const isOriginal = reissues.some((link) => link.reissue_of === invoice.invoice_number);
  if (links.length > 1) return { outcome: { rule: "R2", outcome: "not_evaluable", convention_sensitive: false } };
  const link = links[0];
  if (link !== undefined && !isOriginal) return judgeReissue(invoice, link.reissue_of, invoices, convention);
  if (isOriginal) return suppressOriginal(invoice, convention);
  return fromLate(lateIssuance(toLate(invoice), { clock: "last_charge" }, convention));
}

function judgeReissue(
  reissue: RunInvoice,
  originalNumber: string,
  invoices: readonly RunInvoice[],
  convention: DayConvention,
): { outcome: RuleOutcome; finding?: Finding } {
  const original = invoices.find((invoice) => invoice !== reissue && invoice.invoice_number === originalNumber);
  if (original === undefined) return { outcome: { rule: "R2", outcome: "not_evaluable", convention_sensitive: false } };
  const judged = pairedLate(original, reissue, convention);
  const other = pairedLate(original, reissue, convention === "day0" ? "day1" : "day0");
  if (judged.kind !== "judged") {
    return {
      outcome: {
        rule: "R2",
        outcome: judged.kind,
        convention_sensitive: false,
        ...(judged.missing === undefined ? {} : { missing: judged.missing }),
      },
    };
  }
  const sensitive = other.kind === "judged" && judged.late !== other.late;
  if (!judged.late) return { outcome: { rule: "R2", outcome: "none", convention_sensitive: sensitive } };
  return {
    outcome: { rule: "R2", outcome: "finding", convention_sensitive: sensitive },
    finding: judged.finding,
  };
}

function suppressOriginal(invoice: RunInvoice, convention: DayConvention): { outcome: RuleOutcome } {
  const judged = lateIssuance(toLate(invoice), { clock: "last_charge" }, convention);
  if (judged.outcome === "not_evaluable") {
    return {
      outcome: {
        rule: "R2",
        outcome: "not_evaluable",
        convention_sensitive: false,
        ...(judged.missing === undefined ? {} : { missing: judged.missing }),
      },
    };
  }
  return { outcome: { rule: "R2", outcome: "none", convention_sensitive: false } };
}

type Paired =
  | { kind: "not_evaluable"; missing?: string }
  | { kind: "judged"; late: false }
  | { kind: "judged"; late: true; finding: Finding };

function pairedLate(original: RunInvoice, reissue: RunInvoice, convention: DayConvention): Paired {
  const originalResult = lateIssuance(toLate(original), { clock: "last_charge" }, convention);
  const reissueResult = lateIssuance(toLate(reissue), { clock: "last_charge" }, convention);
  if (originalResult.outcome === "not_evaluable" || reissueResult.outcome === "not_evaluable") {
    const missing = originalResult.outcome === "not_evaluable" ? originalResult.missing : undefined;
    const other = reissueResult.outcome === "not_evaluable" ? reissueResult.missing : undefined;
    const reason = missing ?? other;
    return reason === undefined ? { kind: "not_evaluable" } : { kind: "not_evaluable", missing: reason };
  }
  if (originalResult.outcome === "finding" && reissueResult.outcome === "finding") {
    return { kind: "judged", late: true, finding: reissueResult.finding };
  }
  return { kind: "judged", late: false };
}

function fromLate(result: LateResult): { outcome: RuleOutcome; finding?: Finding } {
  if (result.outcome === "finding") {
    return { outcome: { rule: "R2", outcome: "finding", convention_sensitive: result.convention_sensitive }, finding: result.finding };
  }
  if (result.outcome === "none") return { outcome: { rule: "R2", outcome: "none", convention_sensitive: result.convention_sensitive } };
  return {
    outcome: {
      rule: "R2",
      outcome: "not_evaluable",
      convention_sensitive: false,
      ...(result.missing === undefined ? {} : { missing: result.missing }),
    },
  };
}

function fromRequired(result: RequiredElementsResult | { outcome: "not_applicable" }): RuleOutcome {
  if (result.outcome === "needs_info") return { rule: "R1", outcome: "needs_info", missing: result.missing };
  if (result.outcome === "not_evaluable") {
    return { rule: "R1", outcome: "not_evaluable", ...(result.missing === undefined ? {} : { missing: result.missing }) };
  }
  return { rule: "R1", outcome: result.outcome };
}

function fromArithmetic(result: ArithmeticResult): RuleOutcome {
  if (result.outcome === "not_evaluable") {
    return { rule: "R4", outcome: "not_evaluable", ...(result.missing === undefined ? {} : { missing: result.missing }) };
  }
  return { rule: "R4", outcome: result.outcome };
}

function heldOutcomes(reason?: string): RuleOutcome[] {
  const missing = reason === undefined ? {} : { missing: reason };
  return [
    { rule: "R1", outcome: "not_evaluable", ...missing },
    { rule: "R2", outcome: "not_evaluable", convention_sensitive: false, ...missing },
    { rule: "R3", outcome: "not_evaluable", convention_sensitive: false, ...missing },
    { rule: "R4", outcome: "not_evaluable", ...missing },
  ];
}

function r5Outcome(
  invoice: RunInvoice,
  findings: readonly Finding[],
  blockedIds: ReadonlySet<string>,
  selection: Selection | undefined,
  needsInfo: readonly DuplicateNeedsInfo[],
): RuleOutcome {
  const invoiceId = invoice.invoice_number;
  if (selection?.held === true) {
    return { rule: "R5", outcome: "not_evaluable", ...(selection.reason === undefined ? {} : { missing: selection.reason }) };
  }
  const hasFinding = findings.some((finding) => finding.invoice_id === invoiceId);
  const blockedId = blockedIds.has(invoiceId);
  const fragment = invoice.unresolved.length > 0 ? FRAGMENTS_UNRESOLVED : undefined;
  if (hasFinding && blockedId) {
    return { rule: "R5", outcome: "finding", not_evaluable: true, ...(fragment === undefined ? {} : { missing: fragment }) };
  }
  if (hasFinding) return { rule: "R5", outcome: "finding" };
  const needs = needsInfo.find((note) => note.invoice_id === invoiceId);
  if (needs !== undefined && !blockedId) return { rule: "R5", outcome: "needs_info", missing: needs.missing };
  if (blockedId) {
    return { rule: "R5", outcome: "not_evaluable", ...(fragment === undefined ? {} : { missing: fragment }) };
  }
  return { rule: "R5", outcome: "none" };
}

/**
 * R4's excess and R5's days are different dollars. R3 is computed from the printed sum, so it already
 * contains the excess and may contain the same days as R5. The total keeps the larger of those two views.
 * R1 and R2 claim the whole printed total, so they do not add on top of the line count.
 * R3 emits at most one finding per invoice, so this reduction does not depend on finding order.
 * A valid printed total caps the result. Any other total, including a confirmed absence, contributes nothing.
 */
export function counted(invoice: RunInvoice, findings: readonly Finding[]): Decimal {
  const r3 = findings.filter((finding) => finding.rule === "R3");
  const r4Line = findings.filter((finding) => finding.rule === "R4" && !isTotal(finding));
  const r4Total = findings.filter((finding) => finding.rule === "R4" && isTotal(finding));
  const r5 = findings.filter((finding) => finding.rule === "R5");
  const used = new Set<Finding>();
  let lines = zero;

  for (const finding of r3) {
    const ids = new Set(finding.line_ids);
    const lineFindings = [...r4Line, ...r5].filter((item) => !used.has(item) && overlaps(item, ids));
    for (const item of lineFindings) used.add(item);
    const lineSum = sumAmounts(lineFindings);
    let group = maxDecimal(amountOf(finding), lineSum);
    if (ids.size > 0) {
      const printed = printedSum(invoice, [...ids]);
      if (printed === null) continue;
      group = minDecimal(group, printed);
    }
    lines = lines.plus(group);
  }

  const extras = new Map<string, Decimal>();
  for (const finding of [...r4Line, ...r5]) {
    if (used.has(finding)) continue;
    const lineId = finding.line_ids[0];
    if (lineId === undefined) continue;
    extras.set(lineId, (extras.get(lineId) ?? zero).plus(amountOf(finding)));
  }
  for (const [lineId, amount] of extras) {
    const printed = nonnegativePrinted(invoice, lineId);
    if (printed === null) continue;
    lines = lines.plus(minDecimal(amount, printed));
  }
  lines = lines.plus(sumAmounts(r4Total));

  const whole = maxDecimal(
    sumAmounts(findings.filter((finding) => finding.rule === "R1")),
    sumAmounts(findings.filter((finding) => finding.rule === "R2")),
  );
  const raw = maxDecimal(maxDecimal(whole, lines), zero);
  const total = classifyPrintedTotal(invoice);
  if (total.kind !== "valid") return zero;
  return minDecimal(raw, total.amount);
}

/** Keep findings that fit their ceilings. A finding that cannot be capped is a visible hold, including a manual one. */
export function capFindings(
  invoices: ReadonlyMap<string, RunInvoice>,
  findings: readonly Finding[],
): { kept: Finding[]; dropped: NotEvaluable[] } {
  const kept: Finding[] = [];
  const dropped: NotEvaluable[] = [];
  for (const finding of findings) {
    const invoice = invoices.get(finding.invoice_id);
    if (invoice === undefined) continue;
    const capped = capStoredFinding(invoice, finding);
    if (capped === null) {
      const missing = classifyPrintedTotal(invoice).kind === "valid" ? CAP_UNAVAILABLE : NO_PRINTED_TOTAL;
      dropped.push({ invoice_id: finding.invoice_id, rule: finding.rule, missing });
      continue;
    }
    kept.push(capped);
  }
  return { kept, dropped };
}

function withCapHolds(outcomes: readonly RuleOutcome[], holds: readonly NotEvaluable[]): RuleOutcome[] {
  const dropped = new Map(holds.map((hold) => [hold.rule, hold.missing]));
  return outcomes.map((outcome) => {
    const missing = dropped.get(outcome.rule);
    if (missing === undefined || outcome.outcome !== "finding") return outcome;
    return { ...outcome, outcome: "not_evaluable", missing, not_evaluable: true };
  });
}

/**
 * Cap one stored finding at every ceiling that applies to it.
 * Returns null when the invoice has no valid printed total, or when another ceiling cannot be read.
 * The uncapped amount is not stored.
 * R3 produces one grouped finding per invoice; this does not allocate one total across several findings.
 */
export function capStoredFinding(invoice: RunInvoice, finding: Finding): Finding | null {
  const total = classifyPrintedTotal(invoice);
  if (total.kind !== "valid") return null;
  const invoiceCap = total.amount;
  const shape = findingShape(finding);
  let ceiling: Decimal | null;
  if (shape === "invoice") {
    ceiling = invoiceCap;
  } else if (shape === "line") {
    const lineId = finding.line_ids[0];
    const line = lineId === undefined ? null : nonnegativePrinted(invoice, lineId);
    if (line === null) return null;
    ceiling = minDecimal(line, invoiceCap);
  } else {
    const lines = nonnegativeSum(invoice, finding.line_ids);
    if (lines === null) return null;
    ceiling = minDecimal(lines, invoiceCap);
  }
  if (ceiling.lessThan(0)) return null;
  const amount = amountOf(finding);
  if (amount.lessThan(0)) return null;
  if (amount.lessThanOrEqualTo(ceiling)) return finding;
  const capped = ceiling.toFixed(2);
  if (!/^\d+\.\d{2}$/.test(capped)) return null;
  return {
    ...finding,
    disputable_amount: capped,
    explain: `${finding.explain} The recovery amount is capped at ${capped} ${finding.currency}.`,
  };
}

function findingShape(finding: Finding): "invoice" | "line" | "group" {
  if (finding.rule === "R1" || finding.rule === "R2" || isTotal(finding)) return "invoice";
  if (finding.line_ids.length > 1) return "group";
  return "line";
}

type PrintedTotal =
  | { kind: "valid"; amount: Decimal }
  | { kind: "confirmed_absent" }
  | { kind: "unreadable" }
  | { kind: "negative" }
  | { kind: "unresolved" };

/** An unreadable total is never reported as confirmed absent. */
export function classifyPrintedTotal(invoice: RunInvoice): PrintedTotal {
  const view = forRules(invoice.elements.total_due);
  if (view.state === "unreadable") return { kind: "unreadable" };
  if (isConfirmedAbsent(view)) return { kind: "confirmed_absent" };
  if (view.state !== "present") return { kind: "unresolved" };
  const parsed = parseMoney(view.value ?? view.text);
  if ("status" in parsed) return { kind: "unreadable" };
  if (parsed.currency !== null && parsed.currency !== invoice.currency) return { kind: "unresolved" };
  if (parsed.amount.lessThan(0)) return { kind: "negative" };
  return { kind: "valid", amount: parsed.amount };
}

function isTotal(finding: Finding): boolean {
  return finding.evidence.some((item) => item.field === "total_due");
}

function overlaps(finding: Finding, ids: ReadonlySet<string>): boolean {
  return finding.line_ids.some((id) => ids.has(id));
}

function sumAmounts(findings: readonly Finding[]): Decimal {
  let sum = zero;
  for (const finding of findings) sum = sum.plus(amountOf(finding));
  return sum;
}

function amountOf(finding: Finding): Decimal {
  return new Decimal(finding.disputable_amount);
}

function printedSum(invoice: RunInvoice, ids: readonly string[]): Decimal | null {
  return nonnegativeSum(invoice, ids);
}

function nonnegativeSum(invoice: RunInvoice, ids: readonly string[]): Decimal | null {
  let sum = zero;
  for (const id of ids) {
    const printed = nonnegativePrinted(invoice, id);
    if (printed === null) return null;
    sum = sum.plus(printed);
  }
  return sum;
}

function nonnegativePrinted(invoice: RunInvoice, id: string): Decimal | null {
  const line = invoice.lines.find((item) => item.id === id);
  if (line === undefined) return null;
  const parsed = parseMoney(line.amount);
  if ("status" in parsed) return null;
  if (parsed.currency !== null && parsed.currency !== invoice.currency) return null;
  if (parsed.amount.lessThan(0)) return null;
  return parsed.amount;
}

function minDecimal(left: Decimal, right: Decimal): Decimal {
  return left.comparedTo(right) <= 0 ? left : right;
}

function maxDecimal(left: Decimal, right: Decimal): Decimal {
  return left.comparedTo(right) >= 0 ? left : right;
}

function stamp(finding: Finding, ruleSet: RuleSetId): Finding {
  return { ...finding, rule_set: ruleSet };
}

function isRefused(invoiceId: string, parties: Readonly<Record<string, string>>, refused: ReadonlySet<string>): boolean {
  const party = parties[invoiceId];
  return party !== undefined && refused.has(party);
}

/**
 * An original named by a confirmed reissue link is superseded.
 * Its findings stay on the report and stay out of the total.
 * Whether a reissue cures an R1 finding is still open: that finding is kept and marked, like the others.
 * Two reissues of one original label it with the first reissue number in sort order.
 */
function supersededBy(reissues: readonly ReissueLink[]): Map<string, string> {
  const map = new Map<string, string>();
  const links = [...reissues].sort((left, right) => cmp(left.invoice_number, right.invoice_number) || cmp(left.reissue_of, right.reissue_of));
  for (const link of links) {
    if (link.invoice_number.trim() === "" || link.reissue_of.trim() === "" || link.invoice_number === link.reissue_of) continue;
    if (!map.has(link.reissue_of)) map.set(link.reissue_of, link.invoice_number);
  }
  return map;
}

function toReportFinding(
  finding: Finding,
  doNotPursue: boolean,
  supersededByInvoice: string,
  stamp: (TimeLimitStamp & { defense_only: boolean }) | undefined,
): ReportFinding {
  const limit = stamp ?? {
    time_limit: "unknown" as const,
    file_by: null,
    unknown_reason: "no_lines" as const,
    party_kind: null,
    defense_only: false,
  };
  const report: ReportFinding = {
    rule: finding.rule,
    rule_version: finding.rule_version,
    ...(finding.rule_set === undefined ? {} : { rule_set: finding.rule_set }),
    ground: finding.ground,
    citations: finding.citations,
    invoice_id: finding.invoice_id,
    line_ids: finding.line_ids,
    expected: finding.expected,
    actual: finding.actual,
    disputable_amount: finding.disputable_amount,
    currency: finding.currency,
    do_not_pursue: doNotPursue,
    superseded_by: supersededByInvoice,
    time_limit: limit.time_limit,
    file_by: limit.file_by,
    defense_only: limit.defense_only,
    unknown_reason: limit.unknown_reason,
    party_kind: limit.party_kind,
    evidence: finding.evidence,
    explain: finding.explain,
  };
  if (finding.convention !== undefined) report.convention = finding.convention;
  return report;
}

function limitOf(
  finding: Finding,
  invoice: RunInvoice | undefined,
  config: CustomerConfig,
  partyId: string,
  asOf: string,
): TimeLimitStamp {
  const window = selectChargeDays(invoice?.lines ?? [], finding.line_ids);
  return classifyWindow({ kind: recordedPartyKind(config, partyId), window, asOf });
}

function countsInDisputable(stamp: (TimeLimitStamp & { defense_only: boolean }) | undefined): boolean {
  return stamp?.time_limit === "open" || stamp?.time_limit === "contract";
}

function toReportInvoice(
  invoice: RunInvoice,
  outcomes: RuleOutcome[],
  countedAmount: { disputable: string; defense: string; currency: string; do_not_pursue: boolean; superseded_by: string },
  ruleSet: RuleSetId | null,
): ReportInvoice {
  const shared = {
    rule_set: ruleSet,
    elements: reportElements(invoice),
    outcomes,
    disputable: countedAmount.disputable,
    defense: countedAmount.defense,
    currency: countedAmount.currency,
    do_not_pursue: countedAmount.do_not_pursue,
    superseded_by: countedAmount.superseded_by,
  };
  if (invoice.run_id === undefined) return { invoice_id: invoice.invoice_number, ...shared };
  return { invoice_id: invoice.invoice_number, run_id: invoice.run_id, ...shared };
}

function reportElements(invoice: RunInvoice): Record<ElementKey, ReportElement> {
  const elements = {} as Record<ElementKey, ReportElement>;
  for (const key of ELEMENT_KEYS) {
    elements[key] = reportElement(invoice.elements[key]);
  }
  return elements;
}

/** Named here so this file does not assign the confirmed-absent state. Only review.ts may do that. */
function confirmedAbsentLabel(): string {
  return "confirmed_absent";
}

function reportElement(element: ElementValue | ConfirmedAbsent): ReportElement {
  const view = forRules(element);
  if (view.state === "present") return { state: "present", page: view.page, text: view.text };
  if (view.state === "unreadable") return { state: "unreadable", page: view.page, text: null };
  if (isConfirmedAbsent(view)) return { state: confirmedAbsentLabel(), page: null, text: view.text ?? null };
  if (view.state === "suggested_absent") return { state: "suggested_absent", page: null, text: null };
  return { state: "not_applicable", page: null, text: null };
}

function toRequired(invoice: RunInvoice): RuleInvoice {
  return {
    invoice_number: invoice.invoice_number,
    currency: invoice.currency,
    elements: invoice.elements,
    unresolved: invoice.unresolved,
    lines: invoice.lines.map((line) => ({ id: line.id, amount: line.amount })),
  };
}

function toLate(invoice: RunInvoice): LateInvoice {
  return {
    invoice_number: invoice.invoice_number,
    currency: invoice.currency,
    elements: invoice.elements,
    unresolved: invoice.unresolved,
    lines: invoice.lines.map((line) => ({ id: line.id, charged_to: line.charged_to, page: line.to_page })),
  };
}

function toFree(invoice: RunInvoice): FreeInvoice {
  return {
    invoice_number: invoice.invoice_number,
    currency: invoice.currency,
    elements: invoice.elements,
    unresolved: invoice.unresolved,
    lines: invoice.lines.map((line) => ({
      id: line.id,
      container: line.container,
      charge: line.charge,
      charged_from: line.charged_from,
      charged_to: line.charged_to,
      amount: line.amount,
      from_page: line.from_page,
      to_page: line.to_page,
      amount_page: line.amount_page,
    })),
  };
}

function toArithmetic(invoice: RunInvoice): ArithmeticInvoice {
  return {
    invoice_number: invoice.invoice_number,
    currency: invoice.currency,
    elements: invoice.elements,
    unresolved: invoice.unresolved,
    lines: invoice.lines.map((line) => ({
      id: line.id,
      charged_from: line.charged_from,
      charged_to: line.charged_to,
      days: line.days,
      rate: line.rate,
      amount: line.amount,
      from_page: line.from_page,
      to_page: line.to_page,
      days_page: line.days_page,
      rate_page: line.rate_page,
      amount_page: line.amount_page,
    })),
  };
}

function toDuplicate(invoice: RunInvoice, partyId: string): DuplicateInvoice {
  return {
    invoice_number: invoice.invoice_number,
    billing_party: partyId,
    currency: invoice.currency,
    elements: invoice.elements,
    unresolved: invoice.unresolved,
    lines: invoice.lines.map((line) => ({
      id: line.id,
      container: line.container,
      charge: line.charge,
      charged_from: line.charged_from,
      charged_to: line.charged_to,
      rate: line.rate,
      amount: line.amount,
      container_page: line.container_page,
      from_page: line.from_page,
      to_page: line.to_page,
      rate_page: line.rate_page,
    })),
  };
}

function repeatedNumbers(values: readonly RunInvoice[]): Set<string> {
  const counts = new Map<string, number>();
  for (const invoice of values) counts.set(invoice.invoice_number, (counts.get(invoice.invoice_number) ?? 0) + 1);
  const repeated = new Set<string>();
  for (const [number, count] of counts) {
    if (count > 1) repeated.add(number);
  }
  return repeated;
}

function compareFindings(left: ReportFinding, right: ReportFinding): number {
  const invoice = cmp(left.invoice_id, right.invoice_id);
  if (invoice !== 0) return invoice;
  const rule = RULES.indexOf(left.rule) - RULES.indexOf(right.rule);
  if (rule !== 0) return rule;
  const lines = cmp(left.line_ids.join("|"), right.line_ids.join("|"));
  if (lines !== 0) return lines;
  const amount = new Decimal(left.disputable_amount).comparedTo(right.disputable_amount);
  if (amount !== 0 && amount !== null) return amount;
  return cmp(left.explain, right.explain);
}

function compareNotes(left: NotEvaluable, right: NotEvaluable): number {
  const invoice = cmp(left.invoice_id, right.invoice_id);
  if (invoice !== 0) return invoice;
  return RULES.indexOf(left.rule) - RULES.indexOf(right.rule);
}

function cmp(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}
