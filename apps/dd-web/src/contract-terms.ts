import type { ContractCatalog, ContractSourceKind, ContractTermView, ContractVersionView } from "dd-core";
import { formatAmount } from "./review-format";

/** The contract terms screen (I18), from the stored contract catalog. Read only. */

export type ContractSummary = {
  contractId: string;
  reference: string;
  partyId: string;
  sourceKind: ContractSourceKind;
  /** The highest version that is not superseded: the one the checks use for its dates. */
  live: ContractVersionView;
  versionCount: number;
};

export type TermRow = {
  key: string;
  term: string;
  value: string;
  unit: string;
  source: string;
  status: "confirmed" | "needs_second_look";
};

export const SOURCE_KINDS: Record<ContractSourceKind, string> = {
  service_contract: "service contract",
  carrier_tariff: "carrier tariff",
  nvocc_terms: "NVOCC terms",
  terminal_schedule: "terminal schedule",
};

/** One entry per contract, by reference. A contract whose versions are all superseded is left out. */
export function contractsOf(catalog: ContractCatalog): ContractSummary[] {
  const byContract = new Map<string, ContractVersionView[]>();
  for (const version of catalog) {
    const list = byContract.get(version.contractId) ?? [];
    list.push(version);
    byContract.set(version.contractId, list);
  }
  const contracts: ContractSummary[] = [];
  for (const [contractId, versions] of byContract) {
    const live = versions.filter((version) => version.supersededBy === null).sort((left, right) => right.version - left.version)[0];
    if (live === undefined) continue;
    contracts.push({ contractId, reference: live.reference, partyId: live.partyId, sourceKind: live.sourceKind, live, versionCount: versions.length });
  }
  return contracts.sort((left, right) => left.reference.localeCompare(right.reference) || left.contractId.localeCompare(right.contractId));
}

const CHARGE: Record<"demurrage" | "detention", string> = { demurrage: "Demurrage", detention: "Detention" };

/** The terms as the table shows them. Free time also gives a weekends and holidays row, as drawn. */
export function termRows(version: ContractVersionView): TermRow[] {
  return version.terms.flatMap((term, index): TermRow[] => {
    const source = sourceText(term);
    const key = `${index}-${term.kind}-${term.charge}`;
    if (term.kind === "free_time") {
      return [
        { key, term: `${CHARGE[term.charge]} free time`, value: String(term.freeDays), unit: `${term.dayBasis} days`, source, status: term.status },
        {
          key: `${key}-weekends`,
          term: `${CHARGE[term.charge]} weekends and holidays`,
          value: term.countsWeekendsHolidays ? "Counted" : "Not counted",
          unit: "in free time",
          source,
          status: term.status,
        },
      ];
    }
    const days = term.toDay === null ? `day ${term.fromDay}+` : term.toDay === term.fromDay ? `day ${term.fromDay}` : `days ${term.fromDay}–${term.toDay}`;
    return [
      {
        key,
        term: `${CHARGE[term.charge]} rate, ${days}`,
        value: `${formatAmount(term.perDay)} ${term.currency}`,
        unit: "per day",
        source,
        status: term.status,
      },
    ];
  });
}

function sourceText(term: ContractTermView): string {
  const section = term.sourceSection.trim() === "" ? "§ —" : `§ ${term.sourceSection.replace(/^§\s*/, "")}`;
  return term.sourcePage === null ? section : `${section} · p.${term.sourcePage}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function day(date: string): string {
  const [year, month, dayOfMonth] = date.split("-");
  return `${MONTHS[Number(month) - 1] ?? month} ${Number(dayOfMonth)}, ${year}`;
}

/** "effective Jan 1, 2026 – Dec 31, 2026", or "from Jan 1, 2026" with no end. */
export function effectiveText(version: Pick<ContractVersionView, "effectiveFrom" | "effectiveTo">): string {
  return version.effectiveTo === null ? `effective from ${day(version.effectiveFrom)}` : `effective ${day(version.effectiveFrom)} – ${day(version.effectiveTo)}`;
}
