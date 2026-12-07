import type { ContractCatalog, ContractSourceKind, ContractTermView, ContractVersionView } from "dd-core";
import { formatAmount } from "./review-format";

/** The contract terms screen (I18), from the stored contract catalog. Read only. */

export type ContractSummary = {
  contractId: string;
  reference: string;
  partyId: string;
  sourceKind: ContractSourceKind;
  /** Every version that is not superseded, highest first. Each applies to its own effective dates. */
  versions: ContractVersionView[];
  /** Every stored version, superseded ones included. */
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

/** One entry per contract, by reference, with its non-superseded versions. A contract whose versions are all superseded is left out. */
export function contractsOf(catalog: ContractCatalog): ContractSummary[] {
  const byContract = new Map<string, ContractVersionView[]>();
  for (const version of catalog) {
    const list = byContract.get(version.contractId) ?? [];
    list.push(version);
    byContract.set(version.contractId, list);
  }
  const contracts: ContractSummary[] = [];
  for (const [contractId, versions] of byContract) {
    const effective = versions.filter((version) => version.supersededBy === null).sort((left, right) => right.version - left.version);
    const highest = effective[0];
    if (highest === undefined) continue;
    contracts.push({
      contractId,
      reference: highest.reference,
      partyId: highest.partyId,
      sourceKind: highest.sourceKind,
      versions: effective,
      versionCount: versions.length,
    });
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

/** The version asked for by number, when it is one of the contract's non-superseded versions; otherwise the highest. */
export function versionOf(contract: ContractSummary, wanted: number | null): ContractVersionView {
  const highest = contract.versions[0] as ContractVersionView;
  if (wanted === null) return highest;
  return contract.versions.find((version) => version.version === wanted) ?? highest;
}

/** "Jan 1, 2026 – Dec 31, 2026", or "from Jan 1, 2026" with no end. */
export function windowText(version: Pick<ContractVersionView, "effectiveFrom" | "effectiveTo">): string {
  return version.effectiveTo === null ? `from ${day(version.effectiveFrom)}` : `${day(version.effectiveFrom)} – ${day(version.effectiveTo)}`;
}
