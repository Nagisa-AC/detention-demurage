import { Decimal } from "decimal.js";
import type { DayConvention } from "./normalize/dates.js";

/**
 * A finding row is new on every rules run. The status lives on one row per
 * customer, invoice, rule, ground, part, and sorted line ids. Day 0 and day 1
 * share that row. The convention in effect at approval is stored on it.
 * A realized total is the ledger net of reversals, never a column on the status.
 */

export class FindingStatusError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FindingStatusError";
  }
}

export const FINDING_STATUSES = [
  "identified",
  "validated",
  "approved",
  "disputed",
  "accepted",
  "rejected",
  "realized",
  "dropped",
] as const;

export type FindingStatusName = (typeof FINDING_STATUSES)[number];

export const LEDGER_KINDS = [
  "claimed",
  "waived",
  "refund_confirmed",
  "credit_issued",
  "credit_applied",
  "reversed",
  "written_off",
  "prepayment_reduction_confirmed",
] as const;

export type LedgerKind = (typeof LEDGER_KINDS)[number];

/** These three are the only way a finding becomes realized. */
export const QUALIFYING_LEDGER_KINDS = [
  "refund_confirmed",
  "credit_issued",
  "prepayment_reduction_confirmed",
] as const;

export type QualifyingLedgerKind = (typeof QUALIFYING_LEDGER_KINDS)[number];

export const DECIDED_FINDING_MISMATCH = "a decided finding no longer matches; review it";
export const CHECKS_WAITING = "These checks are out of date. Run them again.";
export const APPROVAL_REFERENCE = "An approval needs a reference for where the instruction came from.";

const MONEY = /^(?:0|[1-9]\d*)\.\d{2}$/;
const STAFF_EDGES: Readonly<Record<FindingStatusName, readonly FindingStatusName[]>> = {
  identified: ["validated", "dropped"],
  validated: ["approved", "dropped"],
  approved: ["dropped"],
  disputed: ["accepted", "rejected"],
  accepted: ["dropped"],
  rejected: ["dropped"],
  realized: [],
  dropped: [],
};
const SEND_EDGES: Readonly<Record<FindingStatusName, readonly FindingStatusName[]>> = {
  identified: [],
  validated: [],
  approved: ["disputed"],
  disputed: ["disputed"],
  accepted: [],
  rejected: ["disputed"],
  realized: [],
  dropped: [],
};

export type FindingPart = "lines" | "total";

export type FindingIdentity = {
  rule: string;
  ground: string;
  part: FindingPart;
  lineKey: string;
};

export function findingIdentity(input: {
  rule: string;
  ground: string;
  lineIds: readonly string[];
  evidence: readonly { field: string }[];
}): FindingIdentity {
  const lineIds = input.lineIds.map((id) => id.trim());
  if (lineIds.some((id) => id === "" || id.includes("|"))) {
    throw new FindingStatusError("A charge line id cannot be blank or contain a bar.");
  }
  const part: FindingPart =
    input.rule === "R4" && input.evidence.some((item) => item.field === "total_due") ? "total" : "lines";
  return {
    rule: input.rule,
    ground: input.ground,
    part,
    lineKey: [...lineIds].sort().join("|"),
  };
}

export type StaffStep =
  | { to: "validated"; actor: string }
  | { to: "dropped"; actor: string; reason: string }
  | {
      to: "approved";
      actor: string;
      source: "customer" | "staff";
      convention: DayConvention;
      instructionNote?: string;
    }
  | {
      to: "accepted";
      actor: string;
      replyRef: string;
      agreedAmount: string;
      disputableAmount: string;
      currency: string;
    }
  | { to: "rejected"; actor: string; replyRef: string };

export type StatusWrite = {
  status: FindingStatusName;
  approvedConvention?: DayConvention;
  approvedBy?: string;
  approvalSource?: "customer" | "staff";
  instructionNote?: string | null;
  replyRef?: string;
  agreedAmount?: string;
  agreedCurrency?: string;
  dropReason?: string;
};

export function planStaffTransition(from: FindingStatusName, step: StaffStep): StatusWrite {
  assertEdge(STAFF_EDGES, from, step.to);
  named(step.actor);
  if (step.to === "validated") return { status: "validated" };
  if (step.to === "dropped") {
    const reason = requiredText(step.reason, "A dropped finding needs a reason.");
    return { status: "dropped", dropReason: reason };
  }
  if (step.to === "approved") return planApproval(step);
  if (step.to === "accepted") return planAcceptance(step);
  const replyRef = requiredText(step.replyRef, "The biller's reply needs a reference.");
  return { status: "rejected", replyRef };
}

export function planSendTransition(from: FindingStatusName): StatusWrite {
  assertEdge(SEND_EDGES, from, "disputed");
  return { status: "disputed" };
}

export type LedgerView = {
  id: string;
  kind: string;
  amount: string;
  reversesId: string | null;
};

/**
 * Realized money from these entries, net of reversals that point at a qualifying entry.
 * A total of realized money, or of fees, is this kind of net. It is not stored on the status.
 */
export function realizedNet(entries: readonly LedgerView[]): string {
  return netOf(entries, QUALIFYING_LEDGER_KINDS);
}

export function netOf(entries: readonly LedgerView[], kinds: readonly string[]): string {
  const counted = new Set(kinds);
  const targets = new Map(entries.filter((entry) => counted.has(entry.kind)).map((entry) => [entry.id, entry.kind]));
  let net = new Decimal(0);
  for (const entry of entries) {
    if (counted.has(entry.kind)) net = net.plus(money(entry.amount));
  }
  for (const entry of entries) {
    if (entry.kind !== "reversed" || entry.reversesId === null) continue;
    if (!targets.has(entry.reversesId)) continue;
    net = net.minus(money(entry.amount));
  }
  return net.toFixed(2);
}

/**
 * The first qualifying entry moves accepted to realized. A later one stays realized.
 * Room under the agreement is the agreed amount minus the net realized total.
 */
export function planQualifyingEntry(
  status: FindingStatusName,
  agreed: string,
  entries: readonly LedgerView[],
  amount: string,
): FindingStatusName {
  if (status !== "accepted" && status !== "realized") {
    throw new FindingStatusError(`A finding cannot go from ${status} to realized.`);
  }
  const next = money(amount);
  const cap = money(agreed);
  if (next.greaterThan(cap)) throw new FindingStatusError("A qualifying entry cannot exceed the agreed amount.");
  if (nonNegative(realizedNet(entries)).plus(next).greaterThan(cap)) {
    throw new FindingStatusError("Recorded entries would pass the agreed amount.");
  }
  return "realized";
}

export function planReversal(remainingOnTarget: string, amount: string): void {
  if (money(amount).greaterThan(nonNegative(remainingOnTarget))) {
    throw new FindingStatusError("A reversal cannot exceed the realized total.");
  }
}

/** What is left of one qualifying entry after the reversals that point at it. */
export function reversalRoom(targetAmount: string, alreadyReversed: readonly string[]): string {
  let room = decimal(targetAmount);
  for (const amount of alreadyReversed) room = room.minus(decimal(amount));
  if (room.lessThan(0)) return "0.00";
  return room.toFixed(2);
}

export function isQualifyingKind(kind: string): kind is QualifyingLedgerKind {
  return (QUALIFYING_LEDGER_KINDS as readonly string[]).includes(kind);
}

export type MismatchStatus = { id: string; customerId: string; invoiceId: string; status: string };
export type MismatchRun = {
  customerId: string;
  invoiceIds: readonly string[];
  statusIds: readonly string[];
  /** The latest finished run failed or is out of date. Nothing is compared against an older run. */
  waiting?: boolean;
};

export function findingMismatches(
  statuses: readonly MismatchStatus[],
  runs: readonly MismatchRun[],
): { customerId: string; invoiceId: string; message: typeof DECIDED_FINDING_MISMATCH | typeof CHECKS_WAITING }[] {
  const byCustomer = new Map(runs.map((run) => [run.customerId, run]));
  const flagged: { customerId: string; invoiceId: string; message: typeof DECIDED_FINDING_MISMATCH | typeof CHECKS_WAITING }[] = [];
  const seen = new Set<string>();
  for (const status of statuses) {
    if (status.status === "identified") continue;
    const run = byCustomer.get(status.customerId);
    if (run === undefined) continue;
    if (seen.has(status.invoiceId)) continue;
    if (run.waiting === true) {
      seen.add(status.invoiceId);
      flagged.push({ customerId: status.customerId, invoiceId: status.invoiceId, message: CHECKS_WAITING });
      continue;
    }
    if (!run.invoiceIds.includes(status.invoiceId)) continue;
    if (run.statusIds.includes(status.id)) continue;
    seen.add(status.invoiceId);
    flagged.push({ customerId: status.customerId, invoiceId: status.invoiceId, message: DECIDED_FINDING_MISMATCH });
  }
  flagged.sort((left, right) => left.invoiceId.localeCompare(right.invoiceId));
  return flagged;
}

function planApproval(step: Extract<StaffStep, { to: "approved" }>): StatusWrite {
  if (step.convention !== "day0" && step.convention !== "day1") {
    throw new FindingStatusError("Approval names day 0 or day 1.");
  }
  if (step.source !== "customer" && step.source !== "staff") {
    throw new FindingStatusError("Say whether the customer or staff gave the instruction.");
  }
  // A customer's instruction is recorded by the staff member, with where it came from.
  const reference = requiredText(step.instructionNote ?? "", APPROVAL_REFERENCE);
  return {
    status: "approved",
    approvedConvention: step.convention,
    approvedBy: step.actor.trim(),
    approvalSource: step.source,
    instructionNote: reference,
  };
}

function planAcceptance(step: Extract<StaffStep, { to: "accepted" }>): StatusWrite {
  const replyRef = requiredText(step.replyRef, "The biller's reply needs a reference.");
  const agreed = money(step.agreedAmount);
  const disputable = nonNegative(step.disputableAmount);
  if (!/^[A-Z]{3}$/.test(step.currency)) throw new FindingStatusError("A currency is three letters.");
  if (agreed.greaterThan(disputable)) {
    throw new FindingStatusError("The agreed amount cannot exceed the disputable amount.");
  }
  return {
    status: "accepted",
    replyRef,
    agreedAmount: agreed.toFixed(2),
    agreedCurrency: step.currency,
  };
}

function assertEdge(
  edges: Readonly<Record<FindingStatusName, readonly FindingStatusName[]>>,
  from: FindingStatusName,
  to: FindingStatusName,
): void {
  if (!edges[from].includes(to)) throw new FindingStatusError(`A finding cannot go from ${from} to ${to}.`);
}

function named(actor: string): string {
  const name = actor.trim();
  if (name === "") throw new FindingStatusError("A transition needs a name.");
  return name;
}

function requiredText(value: string, message: string): string {
  const text = value.trim();
  if (text === "") throw new FindingStatusError(message);
  return text;
}

function money(value: string): Decimal {
  const amount = decimal(value);
  if (amount.lessThanOrEqualTo(0)) throw new FindingStatusError("An amount is greater than zero.");
  return amount;
}

function nonNegative(value: string): Decimal {
  const amount = decimal(value);
  if (amount.lessThan(0)) throw new FindingStatusError("An amount is greater than zero.");
  return amount;
}

function decimal(value: string): Decimal {
  if (!MONEY.test(value)) throw new FindingStatusError("An amount is two decimal places.");
  return new Decimal(value);
}
