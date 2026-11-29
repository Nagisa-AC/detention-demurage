import { addDays, isUnreadable, parseDate } from "../normalize/dates.js";
import { OSRA_2022_START, PART_541_START, RULE_SET_TRIGGER } from "./cutoffs.js";

export { OSRA_2022_START, PART_541_START, RULE_SET_TRIGGER };

export const BILLER_KINDS = ["ocean_carrier", "nvocc", "terminal", "trucker", "chassis_provider"] as const;

export type BillerKind = (typeof BILLER_KINDS)[number];

export const RULE_SET_IDS = [
  "pre_osra",
  "osra_2022_carrier",
  "osra_2022_other",
  "part541",
  "part541_nvocc",
  "contract_only",
] as const;

export type RuleSetId = (typeof RULE_SET_IDS)[number];

export type ElementListId = "none" | "osra_2022" | "part541";

export type LateClock = "no" | "last_charge" | "upstream";

export type RuleSetPlan = {
  id: RuleSetId;
  r1: ElementListId;
  r2: LateClock;
  r3: boolean;
};

const PLANS: Record<RuleSetId, RuleSetPlan> = {
  pre_osra: { id: "pre_osra", r1: "none", r2: "no", r3: true },
  osra_2022_carrier: { id: "osra_2022_carrier", r1: "osra_2022", r2: "no", r3: true },
  osra_2022_other: { id: "osra_2022_other", r1: "none", r2: "no", r3: true },
  part541: { id: "part541", r1: "part541", r2: "last_charge", r3: true },
  part541_nvocc: { id: "part541_nvocc", r1: "part541", r2: "upstream", r3: true },
  contract_only: { id: "contract_only", r1: "none", r2: "no", r3: false },
};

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

export function isBillerKind(value: string): value is BillerKind {
  return (BILLER_KINDS as readonly string[]).includes(value);
}

export function isRuleSetId(value: string): value is RuleSetId {
  return (RULE_SET_IDS as readonly string[]).includes(value);
}

/**
 * Truckers and chassis providers are contract-only on any date.
 * Everyone else follows the invoice date.
 * A date on the cutoff belongs to the later set.
 */
export function ruleSetFor(kind: BillerKind, invoiceDate: string): RuleSetPlan {
  if (kind === "trucker" || kind === "chassis_provider") return PLANS.contract_only;
  if (invoiceDate < OSRA_2022_START) return PLANS.pre_osra;
  if (invoiceDate < PART_541_START) {
    return kind === "terminal" ? PLANS.osra_2022_other : PLANS.osra_2022_carrier;
  }
  return kind === "nvocc" ? PLANS.part541_nvocc : PLANS.part541;
}

export function ruleSetLabel(id: RuleSetId): string {
  const osra = spoken(OSRA_2022_START);
  const dayBeforePart541 = spoken(addDays(PART_541_START, -1));
  const part541 = spoken(PART_541_START);
  if (id === "pre_osra") return `No required-element list, invoice dated before ${osra}`;
  if (id === "osra_2022_carrier") return `13-item rules, invoice dated ${osra} through ${dayBeforePart541}`;
  if (id === "osra_2022_other") return `No required-element list, terminal invoice dated ${osra} through ${dayBeforePart541}`;
  if (id === "part541") return `20-item rules, invoice dated on or after ${part541}`;
  if (id === "part541_nvocc") return `20-item rules, NVOCC invoice dated on or after ${part541}`;
  return "Contract rules only";
}

/**
 * True when every date parses and falls on or after the Part 541 cutoff.
 * An empty list cannot support the inference.
 */
export function chargesOnOrAfterPart541(dates: readonly string[]): boolean {
  if (dates.length === 0) return false;
  for (const date of dates) {
    const parsed = parseDate(date);
    if (isUnreadable(parsed) || parsed < PART_541_START) return false;
  }
  return true;
}

function spoken(iso: string): string {
  const [year, month, day] = iso.split("-");
  const name = MONTHS[Number(month) - 1];
  if (year === undefined || day === undefined || name === undefined) throw new Error("A cutoff date is not YYYY-MM-DD.");
  return `${name} ${Number(day)}, ${year}`;
}
