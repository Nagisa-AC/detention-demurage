import { billerKind, partyName, type CustomerConfig } from "dd-core";
import { billerKindLabel, type TermDraft } from "./settings-draft";
import { feePercent, formatSavedAt, NO_AUTHORIZATION, type CustomerSettings } from "./settings";

export type Fact = { label: string; value: string };

/**
 * `name` is the display name staff typed, null when none is stored.
 * `invoices` counts this customer's invoices whose current approval names the carrier; null when it could not be read.
 */
export type CarrierCard = { id: string; name: string | null; pursue: boolean; kind: string; mark: string; invoices: number | null };

/** `carrierName` is the term carrier's display name from the current settings, null when none is stored. */
export type TermCard = { title: string; carrierName?: string | null; facts: Fact[] };

/** Invoices per carrier id, from current approvals. Null when the count could not be read. */
export type CarrierCounts = ReadonlyMap<string, number> | null;

export type SettingsCards = {
  customerId: string;
  displayName: string;
  headline: string;
  engagement: Fact[] | null;
  unreadable: string | null;
  acceptsReal: boolean;
  canToggleReal: boolean;
  carriers: CarrierCard[];
  terms: TermCard[];
  history: string[];
};

/** Readable cards from the current settings version. Contract cards come from the tables. */
export function settingsCards(customer: CustomerSettings, terms: TermCard[] = [], counts: CarrierCounts = null): SettingsCards {
  const current = customer.versions[0];
  const history = customer.versions.map(
    (version) => `Version ${version.version} saved by ${version.createdBy} on ${formatSavedAt(version.createdAt)}`,
  );
  if (current === undefined) {
    return {
      customerId: customer.id,
      displayName: customer.displayName,
      headline: "No settings yet",
      engagement: null,
      unreadable: null,
      acceptsReal: false,
      canToggleReal: false,
      carriers: [],
      terms: [],
      history,
    };
  }
  if (current.config === null) {
    return {
      customerId: customer.id,
      displayName: customer.displayName,
      headline: `Version ${current.version}`,
      engagement: null,
      unreadable: `Version ${current.version} cannot be shown.`,
      acceptsReal: false,
      canToggleReal: false,
      carriers: [],
      terms: [],
      history,
    };
  }
  const config = current.config;
  return {
    customerId: customer.id,
    displayName: customer.displayName,
    headline: `Version ${current.version} · saved by ${current.createdBy}, ${formatSavedAt(current.createdAt)}`,
    engagement: engagementOf(current.config),
    unreadable: null,
    acceptsReal: current.config.accepts_real_documents,
    canToggleReal: true,
    carriers: carrierCards(current.config, counts),
    terms: terms.map((term) => ({ ...term, carrierName: partyName(config, term.title) })),
    history,
  };
}

function engagementOf(config: CustomerConfig): Fact[] {
  const auth = config.authorization;
  const covers = auth === null || auth.covers.length === 0 ? "none" : auth.covers.join(", ");
  return [
    { label: "Fee", value: feePercent(config.fee_pct) },
    { label: "Billed as (deprecated)", value: `${billedAs(config)}. Scheduled for removal.` },
    {
      label: "Authorization",
      value: auth === null ? NO_AUTHORIZATION : `Signed ${auth.signed_on} · valid to ${auth.valid_until} · covers ${covers}`,
    },
    { label: "Lookback from", value: config.lookback_from },
    { label: "Retention", value: `Documents kept ${config.retention_days_after_close} days after the case closes` },
    { label: "Real documents", value: config.accepts_real_documents ? "On" : "Off" },
  ];
}

function carrierCards(config: CustomerConfig, counts: CarrierCounts): CarrierCard[] {
  const seen = new Set<string>();
  const audited = new Set(config.audit_parties ?? []);
  const cards: CarrierCard[] = [];
  const add = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    const pursue = config.billing_parties.pursue.includes(id);
    const skip = config.billing_parties.do_not_pursue.includes(id);
    cards.push({
      id,
      name: partyName(config, id),
      pursue,
      kind: billerKind(config, id) === null ? "Kind not set" : billerKindLabel(billerKind(config, id) ?? ""),
      mark: pursue ? "Pursue" : skip ? "Do not pursue" : audited.has(id) ? "Check only" : "Covered",
      invoices: counts === null ? null : (counts.get(id) ?? 0),
    });
  };
  for (const id of config.authorization?.covers ?? []) add(id);
  for (const id of config.billing_parties.pursue) add(id);
  for (const id of config.billing_parties.do_not_pursue) add(id);
  for (const id of config.audit_parties ?? []) add(id);
  return cards;
}

function billedAs(config: CustomerConfig): string {
  if (config.billed_party_role === "direct") return "Direct";
  return config.nvocc === null ? "NVOCC passthrough" : `NVOCC passthrough · ${config.nvocc}`;
}

export function termCards(terms: readonly TermDraft[]): TermCard[] {
  return terms.map((term) => termCard(term));
}

function termCard(term: TermDraft): TermCard {
  const validTo = term.validTo.trim() === "" ? "open" : term.validTo;
  return {
    title: term.billingParty,
    facts: [
      { label: "Carrier", value: term.billingParty },
      { label: "Contract", value: term.serviceContract },
      { label: "Valid", value: `${term.validFrom} to ${validTo}` },
      { label: "Demurrage free days", value: `${term.demurrageDays} · ${term.demurrageBasis}` },
      { label: "Detention free days", value: `${term.detentionDays} · ${term.detentionBasis}` },
      { label: "Rates", value: term.rates.map(rateText).join(", ") },
    ],
  };
}

function rateText(rate: TermDraft["rates"][number]): string {
  const span = rate.toDay.trim() === "" ? `day ${rate.fromDay} on` : `days ${rate.fromDay}–${rate.toDay}`;
  return `${rate.perDay} ${rate.currency}/day ${rate.charge} ${span}`;
}
