import {
  CONTRACT_REVIEW_LABEL,
  DEFENSE_ONLY_LABEL,
  ESTIMATED_DEADLINE_PASSED,
  NOT_CHECKED_LABEL,
  deadlineSoonText,
  deadlineState,
  estimatedFileByText,
  findingGroup,
  unknownReasonText,
  type FindingGroup,
  type TimeLimit,
  type UnknownReason,
} from "dd-core/time-limits";

/** Display of stored finding fields. No rule is run again here. */

export type StoredFindingView = {
  id: string;
  invoiceId: string;
  rule: string;
  ruleVersion: number;
  citations: string[];
  lineIds: string[];
  expected: string;
  actual: string;
  amount: string;
  currency: string;
  explain: string;
  convention: string;
  evidence: { page: number | null; field: string }[];
  timeLimit?: string | null;
  fileBy?: string | null;
  defenseOnly?: boolean | null;
  unknownReason?: string | null;
  partyKind?: string | null;
  /** The FindingStatus this finding is tied to, when one exists. */
  findingStatusId?: string | null;
  /** R3 and R5 under money-v2: the days behind the amount. Null when none are stored. */
  dayAmounts?: { day: string; amount: string }[] | null;
};

export type FindingLimitView = {
  findingId: string;
  timeLimit: string | null;
  fileBy: string | null;
  defenseOnly: boolean;
  unknownReason: string | null;
  partyKind: string | null;
};

const TIME_LIMITS = new Set<string>(["open", "expired", "straddles", "unknown", "contract"]);
const UNKNOWN_REASONS = new Set<string>([
  "no_kind",
  "no_lines",
  "missing_line",
  "missing_date",
  "unparseable_date",
  "reversed_dates",
]);

export function limitView(finding: StoredFindingView): FindingLimitView {
  return {
    findingId: finding.id,
    timeLimit: finding.timeLimit ?? null,
    fileBy: finding.fileBy ?? null,
    defenseOnly: finding.defenseOnly === true,
    unknownReason: finding.unknownReason ?? null,
    partyKind: finding.partyKind ?? null,
  };
}

export function groupOf(limit: Pick<FindingLimitView, "timeLimit" | "defenseOnly">): FindingGroup {
  const timeLimit = TIME_LIMITS.has(limit.timeLimit ?? "") ? (limit.timeLimit as TimeLimit) : null;
  return findingGroup({ timeLimit, defenseOnly: limit.defenseOnly });
}

/** Lines shown under a finding. A null result is Not checked and is never called open. */
export function limitLines(limit: FindingLimitView, today: string): string[] {
  const lines: string[] = [];
  if (limit.defenseOnly) lines.push(DEFENSE_ONLY_LABEL);
  if (limit.timeLimit === null) {
    lines.push(NOT_CHECKED_LABEL);
    return lines;
  }
  if (limit.timeLimit === "contract") {
    lines.push(CONTRACT_REVIEW_LABEL);
    return lines;
  }
  if (limit.timeLimit === "unknown") {
    const reason = UNKNOWN_REASONS.has(limit.unknownReason ?? "") ? (limit.unknownReason as UnknownReason) : null;
    lines.push(reason === null ? "The time limit could not be checked." : unknownReasonText(reason));
    return lines;
  }
  if (limit.timeLimit === "straddles") {
    lines.push("Charge dates fall on both sides of a boundary.");
    return lines;
  }
  if (limit.timeLimit === "expired") {
    lines.push("Expired");
    return lines;
  }
  lines.push("Open");
  if (limit.partyKind === "terminal") {
    const fileBy = limit.fileBy?.slice(0, 10) ?? "";
    if (fileBy !== "") lines.push(estimatedFileByText(fileBy));
    const state = fileBy === "" ? "passed" : deadlineState(fileBy, today);
    if (state === "soon") lines.push(deadlineSoonText(fileBy));
    if (state === "passed") lines.push(ESTIMATED_DEADLINE_PASSED);
  }
  return lines;
}

/**
 * limitLines worded as a status for the customer findings table: "Dispute window open" rather than a bare
 * "Open" that reads as an action. Same result as limitLines, only the status line is reworded.
 */
export function windowLines(limit: FindingLimitView, today: string): string[] {
  const lines = limitLines(limit, today);
  const at = limit.defenseOnly ? 1 : 0;
  const status = lines[at];
  if (status !== undefined) lines[at] = windowStatusText(status);
  return lines;
}

function windowStatusText(line: string): string {
  if (line === "Open") return "Dispute window open";
  if (line === "Expired") return "Dispute window closed";
  if (line === NOT_CHECKED_LABEL) return "Dispute window not checked";
  if (line === CONTRACT_REVIEW_LABEL) return line;
  return `Dispute window unknown · ${line}`;
}

const RULE_LABELS: Record<string, string> = {
  R1: "Missing info",
  R2: "Late invoice",
  R3: "Free time",
  R4: "Arithmetic",
  R5: "Duplicate",
  manual: "Manual",
};

export function ruleLabel(rule: string): string {
  return RULE_LABELS[rule] ?? rule;
}

/** A one-line reason from expected and actual. The rule name is the fallback. */
export function findingReason(finding: Pick<StoredFindingView, "rule" | "expected" | "actual">): string {
  const actual = finding.actual.trim();
  const expected = finding.expected.trim();
  if (actual !== "" && actual !== "confirmed absent") return actual;
  if (expected !== "") return expected;
  return finding.rule;
}

/** One rule's findings on an invoice. findingIds lists each finding, in stored order, so each can be opened. */
export type CheckCell = { label: string; reason: string; findingIds: string[] };

export function checkCells(findings: readonly StoredFindingView[]): CheckCell[] {
  const groups: { rule: string; rows: StoredFindingView[] }[] = [];
  for (const finding of findings) {
    const existing = groups.find((group) => group.rule === finding.rule);
    if (existing === undefined) groups.push({ rule: finding.rule, rows: [finding] });
    else existing.rows.push(finding);
  }
  return groups.map((group) => ({
    label: checkLabel(group.rule, group.rows),
    reason: joinReasons(group.rows),
    findingIds: group.rows.map((row) => row.id),
  }));
}

export function amountsDiffer(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return true;
  const orderedLeft = [...left].sort();
  const orderedRight = [...right].sort();
  return orderedLeft.some((amount, index) => amount !== orderedRight[index]);
}

/** The finding detail to open: the largest stored amount, then the first id. */
export function leadFinding(findings: readonly StoredFindingView[]): StoredFindingView | null {
  let lead: StoredFindingView | null = null;
  for (const finding of findings) {
    if (lead === null || compareAmount(finding.amount, lead.amount) > 0) lead = finding;
  }
  return lead;
}

function checkLabel(rule: string, findings: readonly StoredFindingView[]): string {
  const name = ruleLabel(rule);
  if (findings.length > 1) return `${name} · ${findings.length}`;
  const citations = findings[0]?.citations.length ?? 0;
  if (citations > 1) return `${name} · ${citations}`;
  return name;
}

function joinReasons(findings: readonly StoredFindingView[]): string {
  const reasons: string[] = [];
  for (const finding of findings) {
    const reason = findingReason(finding);
    if (!reasons.includes(reason)) reasons.push(reason);
  }
  return reasons.join(" · ");
}

function compareAmount(left: string, right: string): number {
  const leftCents = cents(left);
  const rightCents = cents(right);
  if (leftCents === null || rightCents === null) return left.localeCompare(right);
  return leftCents - rightCents;
}

function cents(amount: string): number | null {
  const match = /^(-?)(\d+)\.(\d{2})$/.exec(amount.trim());
  if (match === null) return null;
  const sign = match[1] === "-" ? -1 : 1;
  return sign * (Number(match[2]) * 100 + Number(match[3]));
}
