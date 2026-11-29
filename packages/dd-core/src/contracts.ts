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
  uncovered: "no contract version covers these charge dates",
  span: "these charge dates span two contract versions",
  several: "more than one contract covers these charge dates",
  secondLook: "a contract term needs a second look",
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

type ChargeWindow = { charged_from: string; charged_to: string };

/** Map consented YAML terms into versions. Missing consent yields an empty catalog. */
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

export function pickContract(
  catalog: ContractCatalog,
  partyId: string,
  lines: readonly ChargeWindow[],
  currency: string,
): ContractPick {
  if (partyId.trim() === "") return { status: "needs_info", missing: CONTRACT_MISSING.noContract };
  const live = catalog.filter((version) => version.supersededBy === null && version.partyId === partyId);
  if (live.length === 0) return { status: "needs_info", missing: CONTRACT_MISSING.noContract };
  if (lines.length === 0) return { status: "not_evaluable" };

  const used = new Map<string, ContractVersionView>();
  for (const line of lines) {
    const touch = live
      .filter((version) => overlaps(version, line.charged_from, line.charged_to))
      .sort((left, right) => (left.effectiveFrom < right.effectiveFrom ? -1 : 1));
    const containers = touch.filter((version) => contains(version, line.charged_from, line.charged_to));
    if (containers.length > 1) return { status: "needs_info", missing: CONTRACT_MISSING.span };
    const cover = coverOf(touch, line.charged_from, line.charged_to);
    if (cover === "gap") return { status: "needs_info", missing: CONTRACT_MISSING.uncovered };
    if (cover === "span" && new Set(touch.map((version) => priceSignature(version, currency))).size > 1) {
      return { status: "needs_info", missing: CONTRACT_MISSING.span };
    }
    for (const version of touch) used.set(version.id, version);
  }
  const versions = [...used.values()];
  const contracts = new Set(versions.map((version) => version.contractId));
  if (contracts.size > 1) return { status: "needs_info", missing: CONTRACT_MISSING.several };

  const signatures = versions.map((version) => priceSignature(version, currency));
  if (signatures.some((signature) => signature === "second_look")) {
    return { status: "needs_info", missing: CONTRACT_MISSING.secondLook };
  }
  const distinct = new Set(signatures);
  if (distinct.size > 1) return { status: "needs_info", missing: CONTRACT_MISSING.span };
  const signature = signatures[0];
  if (signature === undefined || signature === "not_priced") return { status: "not_evaluable" };

  const earliest = [...lines].sort((left, right) => (left.charged_from < right.charged_from ? -1 : 1))[0];
  const chosen = versions
    .filter((version) => earliest !== undefined && contains(version, earliest.charged_from, earliest.charged_from))
    .sort((left, right) => left.version - right.version)[0];
  if (chosen === undefined) return { status: "needs_info", missing: CONTRACT_MISSING.uncovered };
  const priced = pricedOf(chosen, currency);
  if (priced === "second_look") return { status: "needs_info", missing: CONTRACT_MISSING.secondLook };
  if (priced === null) return { status: "not_evaluable" };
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

/** A line inside one version is contained. A line that meets several, with no hole, spans them. */
function coverOf(versions: readonly ContractVersionView[], from: string, to: string): "contained" | "span" | "gap" {
  if (versions.length === 0) return "gap";
  if (versions.length === 1) return contains(versions[0] as ContractVersionView, from, to) ? "contained" : "gap";
  const first = versions[0];
  const last = versions[versions.length - 1];
  if (first === undefined || last === undefined || from < first.effectiveFrom) return "gap";
  const lastEnd = last.effectiveTo ?? "9999-12-31";
  if (to > lastEnd) return "gap";
  for (let index = 1; index < versions.length; index += 1) {
    const previous = versions[index - 1];
    const next = versions[index];
    if (previous === undefined || next === undefined || previous.effectiveTo === null) return "gap";
    if (addDays(previous.effectiveTo, 1) < next.effectiveFrom) return "gap";
  }
  return "span";
}

function priceSignature(version: ContractVersionView, currency: string): string {
  const priced = pricedOf(version, currency);
  if (priced === "second_look") return "second_look";
  if (priced === null) return "not_priced";
  const rates = priced.rates.map((rate) => `${rate.from_day}-${rate.to_day ?? ""}:${rate.per_day}`).join("|");
  return `${priced.freeDays}|${rates}`;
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
