import type { CustomerConfig } from "./config.js";
import { addDays } from "./normalize/dates.js";

/**
 * A contract version is what R3 reads. The YAML terms are only the form's copy
 * and the import's source. A superseded version stays for old findings and is
 * left out of lookups and the overlap check.
 */

export const CONTRACT_SOURCE_KINDS = ["service_contract", "carrier_tariff", "nvocc_terms", "terminal_schedule"] as const;
export type ContractSourceKind = (typeof CONTRACT_SOURCE_KINDS)[number];

export const CONTRACT_MISSING = {
  noContract: "no contract for this biller",
  uncovered: "no contract version covers this free-time period",
  span: "this free-time period spans two contract versions",
  several: "more than one contract covers this free-time period",
} as const;

export type ContractMissing = (typeof CONTRACT_MISSING)[keyof typeof CONTRACT_MISSING];

export class ContractPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContractPlanError";
  }
}

type TermStatus = "confirmed" | "needs_second_look";

export type ContractTermView =
  | {
      kind: "free_time";
      charge: "demurrage" | "detention";
      freeDays: number;
      dayBasis: "calendar" | "business";
      countsWeekendsHolidays: boolean;
      status: TermStatus;
      sourceSection: string;
      sourcePage: number | null;
    }
  | {
      kind: "rate";
      charge: "demurrage" | "detention";
      fromDay: number;
      toDay: number | null;
      perDay: string;
      currency: string;
      status: TermStatus;
      sourceSection: string;
      sourcePage: number | null;
    };

export type ContractVersionView = {
  id: string;
  contractId: string;
  partyId: string;
  reference: string;
  sourceKind: ContractSourceKind;
  version: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  supersededBy: string | null;
  terms: ContractTermView[];
};

export type ContractCatalog = readonly ContractVersionView[];

export type ContractPick =
  | {
      status: "priced";
      versionId: string;
      freeDays: number;
      rates: { from_day: number; to_day?: number; per_day: string }[];
    }
  | { status: "needs_info"; missing: ContractMissing }
  | { status: "not_evaluable" };

export type ContractPeriod = { from: string; to: string };

/** Map a fixture document into versions. The web app passes the table catalog instead. */
export function catalogFromConfig(config: Pick<CustomerConfig, "contract_terms" | "store_contract_terms">): ContractCatalog {
  const terms = config.contract_terms ?? [];
  if (terms.length === 0 || config.store_contract_terms !== true) return [];
  const groups = new Map<string, NonNullable<CustomerConfig["contract_terms"]>>();
  for (const term of terms) {
    const key = `${term.billing_party}\u0000${term.service_contract}`;
    const list = groups.get(key) ?? [];
    list.push(term);
    groups.set(key, list);
  }
  const versions: ContractVersionView[] = [];
  for (const [key, windows] of groups) {
    const [partyId = "", reference = ""] = key.split("\u0000");
    const ordered = [...windows].sort((left, right) => (left.valid_from < right.valid_from ? -1 : left.valid_from > right.valid_from ? 1 : 0));
    ordered.forEach((term, index) => {
      const sourceKind = term.source_kind ?? "service_contract";
      versions.push({
        id: `cfg:${partyId}:${reference}:${index + 1}`,
        contractId: `cfg:${partyId}:${reference}`,
        partyId,
        reference,
        sourceKind,
        version: index + 1,
        effectiveFrom: term.valid_from,
        effectiveTo: term.valid_to ?? null,
        supersededBy: null,
        terms: termsFromWindow(term),
      });
    });
  }
  return versions;
}

/**
 * One live version of one contract must cover the whole period, from free-time
 * start through the last charged date. Two versions are needs-info even when
 * their terms match. A version whose required terms are not confirmed is not priced.
 */
export function pickContract(
  catalog: ContractCatalog,
  partyId: string,
  period: ContractPeriod,
  currency: string,
): ContractPick {
  if (partyId.trim() === "" || period.from > period.to) return { status: "needs_info", missing: CONTRACT_MISSING.noContract };
  const live = catalog.filter((version) => version.supersededBy === null && version.partyId === partyId);
  if (live.length === 0) return { status: "needs_info", missing: CONTRACT_MISSING.noContract };
  const touching = live.filter((version) => overlaps(version, period.from, period.to));
  const contracts = new Set(touching.map((version) => version.contractId));
  if (contracts.size > 1) return { status: "needs_info", missing: CONTRACT_MISSING.several };
  if (touching.length === 0) return { status: "needs_info", missing: CONTRACT_MISSING.uncovered };
  const containers = touching.filter((version) => contains(version, period.from, period.to));
  if (containers.length !== 1) {
    return { status: "needs_info", missing: touching.length > 1 ? CONTRACT_MISSING.span : CONTRACT_MISSING.uncovered };
  }
  const chosen = containers[0];
  if (chosen === undefined) return { status: "needs_info", missing: CONTRACT_MISSING.uncovered };
  const priced = pricedOf(chosen, currency);
  if (priced === null || priced === "second_look") return { status: "not_evaluable" };
  return { status: "priced", versionId: chosen.id, freeDays: priced.freeDays, rates: priced.rates };
}

export function planAmendment(
  current: { effectiveFrom: string; effectiveTo: string | null; supersededBy: string | null },
  nextFrom: string,
): { closeTo: string } {
  if (current.supersededBy !== null) throw new ContractPlanError("A superseded version cannot be superseded twice.");
  if (nextFrom <= current.effectiveFrom) throw new ContractPlanError("The new version starts on or before the current version.");
  const closeTo = addDays(nextFrom, -1);
  if (closeTo < current.effectiveFrom) throw new ContractPlanError("A contract version end date cannot move before it starts.");
  if (current.effectiveTo !== null && closeTo > current.effectiveTo) {
    throw new ContractPlanError("A contract version end date cannot be extended.");
  }
  return { closeTo };
}

export function planCorrection(current: { supersededBy: string | null }): void {
  if (current.supersededBy !== null) throw new ContractPlanError("A superseded version cannot be superseded twice.");
}

export function sameTerms(left: readonly ContractTermView[], right: readonly ContractTermView[]): boolean {
  return termKey(left) === termKey(right);
}

export function termsFromWindow(term: NonNullable<CustomerConfig["contract_terms"]>[number]): ContractTermView[] {
  const rows: ContractTermView[] = [
    freeRow("demurrage", term.demurrage.free_days, term.demurrage.day_basis, "demurrage.free_days"),
    freeRow("detention", term.detention.free_days, term.detention.day_basis, "detention.free_days"),
  ];
  term.rates.forEach((rate, index) => {
    rows.push({
      kind: "rate",
      charge: rate.charge,
      fromDay: rate.from_day,
      toDay: rate.to_day ?? null,
      perDay: rate.per_day,
      currency: rate.currency,
      status: "confirmed",
      sourceSection: `rates.${index}`,
      sourcePage: null,
    });
  });
  return rows;
}

function freeRow(
  charge: "demurrage" | "detention",
  freeDays: number,
  dayBasis: "calendar" | "business",
  sourceSection: string,
): ContractTermView {
  return {
    kind: "free_time",
    charge,
    freeDays,
    dayBasis,
    countsWeekendsHolidays: dayBasis === "calendar",
    status: "confirmed",
    sourceSection,
    sourcePage: null,
  };
}

function overlaps(version: ContractVersionView, from: string, to: string): boolean {
  const end = version.effectiveTo ?? "9999-12-31";
  return from <= end && to >= version.effectiveFrom;
}

function contains(version: ContractVersionView, from: string, to: string): boolean {
  const end = version.effectiveTo ?? "9999-12-31";
  return from >= version.effectiveFrom && to <= end;
}

function pricedOf(
  version: ContractVersionView,
  currency: string,
): { freeDays: number; rates: { from_day: number; to_day?: number; per_day: string }[] } | "second_look" | null {
  const free = version.terms.find((term) => term.kind === "free_time" && term.charge === "demurrage");
  if (free === undefined || free.kind !== "free_time") return null;
  if (free.status !== "confirmed") return "second_look";
  const rates = version.terms.filter((term) => term.kind === "rate");
  if (rates.some((term) => term.status !== "confirmed")) return "second_look";
  if (rates.some((term) => term.kind === "rate" && term.currency !== currency)) return null;
  if (free.dayBasis !== "calendar" || !free.countsWeekendsHolidays) return null;
  if (!Number.isInteger(free.freeDays) || free.freeDays < 0) return null;
  const ready: { from_day: number; to_day?: number; per_day: string }[] = [];
  for (const rate of rates) {
    if (rate.kind !== "rate" || rate.charge !== "demurrage") continue;
    if (!/^\d+\.\d{2}$/.test(rate.perDay) || !/^[A-Z]{3}$/.test(rate.currency)) return null;
    if (!Number.isInteger(rate.fromDay) || rate.fromDay < 1) return null;
    if (rate.toDay !== null && (!Number.isInteger(rate.toDay) || rate.toDay < rate.fromDay)) return null;
    const row: { from_day: number; to_day?: number; per_day: string } = { from_day: rate.fromDay, per_day: rate.perDay };
    if (rate.toDay !== null) row.to_day = rate.toDay;
    ready.push(row);
  }
  return { freeDays: free.freeDays, rates: ready };
}

function termKey(terms: readonly ContractTermView[]): string {
  return terms
    .map((term) => {
      if (term.kind === "free_time") {
        return `free:${term.charge}:${term.freeDays}:${term.dayBasis}:${term.countsWeekendsHolidays}:${term.status}`;
      }
      return `rate:${term.charge}:${term.fromDay}:${term.toDay ?? ""}:${term.perDay}:${term.currency}:${term.status}`;
    })
    .sort()
    .join("\n");
}
