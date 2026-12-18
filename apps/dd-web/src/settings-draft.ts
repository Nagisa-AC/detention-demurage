import type { ContractCatalog, ContractVersionView, CustomerConfig } from "dd-core";
import { stringifyCustomerConfig } from "dd-core/config-write";
import { normalizeAmount } from "./amount-input";

/**
 * pursue, skip (do not pursue) and covered sit inside the signed authorization.
 * audit is "check only": the rules check the carrier's invoices and staff can approve them, but nothing is
 * disputed. It is the only stance without an authorization on file, and it is not a stance once one is:
 * recording the authorization means choosing one of the other three for every carrier in the same save.
 */
/** Shown wherever a customer's authorization would be: a prospect, or a converted customer that has not signed yet. */
export const NO_AUTHORIZATION = "No dispute authorization on file";

export type CarrierStance = "pursue" | "skip" | "covered" | "audit";

export const BILLER_KIND_OPTIONS = [
  { value: "ocean_carrier", label: "Ocean carrier" },
  { value: "nvocc", label: "NVOCC" },
  { value: "terminal", label: "Terminal" },
  { value: "trucker", label: "Trucker" },
  { value: "chassis_provider", label: "Chassis provider" },
] as const;

const KIND_VALUES = new Set<string>(BILLER_KIND_OPTIONS.map((option) => option.value));

export function billerKindLabel(kind: string): string {
  return BILLER_KIND_OPTIONS.find((option) => option.value === kind)?.label ?? kind;
}

export type RateDraft = {
  charge: string;
  fromDay: string;
  toDay: string;
  perDay: string;
  currency: string;
};

export type TermDraft = {
  billingParty: string;
  serviceContract: string;
  sourceKind: string;
  validFrom: string;
  validTo: string;
  /** The version this form opened. Empty when the contract has no saved version yet. */
  openedVersionId: string;
  demurrageDays: string;
  demurrageBasis: string;
  detentionDays: string;
  detentionBasis: string;
  rates: RateDraft[];
};

/**
 * One carrier row. `name` is the display name; empty means none is stored.
 * `savedId` is the id this row had in the saved version, empty for a row staff added.
 */
export type CarrierDraft = { id: string; stance: CarrierStance; kind: string; name: string; savedId: string };

export type SavedOrder = { covers: string[]; pursue: string[]; doNotPursue: string[]; audit?: string[] };

const NO_SAVED_ORDER: SavedOrder = { covers: [], pursue: [], doNotPursue: [] };

export const CARRIER_NAME_REQUIRED = "Type the carrier's name before saving.";

/** Form state. `feePct` is the stored decimal; `feePercent` is the 0–100 field. */
export type SettingsDraft = {
  configId: string;
  name: string;
  feePct: string;
  feePercent: string;
  billedAs: string;
  forwarder: string;
  /**
   * False when no signed authorization is on file (a sample audit prospect, or a customer converted from one).
   * Then the authorization fields are not shown, the saved config has authorization: null, and every carrier
   * is check only.
   */
  hasAuthorization: boolean;
  document: string;
  signedOn: string;
  validUntil: string;
  carriers: CarrierDraft[];
  /**
   * The carrier lists as the saved version ordered them. A save keeps that order for every carrier still in a list,
   * and puts carriers new to a list at its end, so a save that changes no membership leaves each array unchanged.
   */
  savedOrder: SavedOrder;
  lookbackFrom: string;
  retentionDays: string;
  acceptsRealDocuments: boolean;
  storeContractTerms: boolean | null;
  contractTermsPresent: boolean;
  /** Empty until staff choose an amendment or a correction. */
  termChange: "" | "amendment" | "correction";
  terms: TermDraft[];
};

const STANCES = new Set<CarrierStance>(["pursue", "skip", "covered", "audit"]);

/** The number shown in the fee field. "0.25" is "25". */
export function percentFromFee(fee: string): string {
  if (/^1(?:\.0+)?$/.test(fee)) return "100";
  const fraction = fee.split(".")[1] ?? "";
  const padded = `${fraction}00`;
  const head = padded.slice(0, 2);
  const tail = padded.slice(2).replace(/0+$/, "");
  const whole = head.replace(/^0+/, "") || "0";
  return tail === "" ? whole : `${whole}.${tail}`;
}

/** Decimal string stored as fee_pct. An unparsable entry is returned unchanged so the schema can reject it. */
export function feeFromPercent(input: string): string {
  const trimmed = input.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return trimmed;
  const [wholeRaw = "", fracRaw = ""] = trimmed.split(".");
  const whole = wholeRaw.replace(/^0+(?=\d)/, "") || "0";
  const frac = fracRaw.replace(/0+$/, "");
  if (whole === "100" && frac === "") return "1";
  if (whole === "0" && frac === "") return "0";
  const digits = `${whole}${frac}`;
  const point = whole.length - 2;
  if (point > 0) {
    const left = digits.slice(0, point);
    const right = digits.slice(point).replace(/0+$/, "");
    return right === "" ? left : `${left}.${right}`;
  }
  const right = `${"0".repeat(-point)}${digits}`.replace(/0+$/, "");
  return `0.${right === "" ? "0" : right}`;
}

export function draftFromConfig(config: CustomerConfig): SettingsDraft {
  const covered = new Set<string>();
  const carriers: SettingsDraft["carriers"] = [];
  for (const id of config.authorization?.covers ?? []) {
    covered.add(id);
    const stance: CarrierStance = config.billing_parties.pursue.includes(id)
      ? "pursue"
      : config.billing_parties.do_not_pursue.includes(id)
        ? "skip"
        : "covered";
    carriers.push({ id, stance, kind: config.billing_party_kinds?.[id] ?? "", name: config.party_names?.[id] ?? "", savedId: id });
  }
  for (const id of [...config.billing_parties.pursue, ...config.billing_parties.do_not_pursue]) {
    if (covered.has(id)) continue;
    carriers.push({
      id,
      stance: config.billing_parties.pursue.includes(id) ? "pursue" : "skip",
      kind: config.billing_party_kinds?.[id] ?? "",
      name: config.party_names?.[id] ?? "",
      savedId: id,
    });
  }
  for (const id of config.audit_parties ?? []) {
    if (covered.has(id)) continue;
    carriers.push({ id, stance: "audit", kind: config.billing_party_kinds?.[id] ?? "", name: config.party_names?.[id] ?? "", savedId: id });
  }
  return {
    configId: config.id,
    name: config.name,
    feePct: config.fee_pct,
    feePercent: percentFromFee(config.fee_pct),
    billedAs: config.billed_party_role,
    forwarder: config.nvocc ?? "",
    hasAuthorization: config.authorization !== null,
    document: config.authorization?.document ?? "",
    signedOn: config.authorization?.signed_on ?? "",
    validUntil: config.authorization?.valid_until ?? "",
    carriers,
    savedOrder: {
      covers: [...(config.authorization?.covers ?? [])],
      pursue: [...config.billing_parties.pursue],
      doNotPursue: [...config.billing_parties.do_not_pursue],
      audit: [...(config.audit_parties ?? [])],
    },
    lookbackFrom: config.lookback_from,
    retentionDays: String(config.retention_days_after_close),
    acceptsRealDocuments: config.accepts_real_documents,
    storeContractTerms: config.store_contract_terms === undefined ? null : config.store_contract_terms,
    contractTermsPresent: false,
    termChange: "",
    terms: [],
  };
}

/** The live version of each contract, the one the form edits. The config copy is not read. */
export function termDraftsFromCatalog(catalog: ContractCatalog): TermDraft[] {
  const latest = new Map<string, ContractVersionView>();
  for (const version of catalog) {
    if (version.supersededBy !== null) continue;
    const current = latest.get(version.contractId);
    if (current === undefined || version.version > current.version) latest.set(version.contractId, version);
  }
  return [...latest.values()]
    .sort((left, right) => left.partyId.localeCompare(right.partyId) || left.reference.localeCompare(right.reference))
    .map(draftFromVersion);
}

function draftFromVersion(version: ContractVersionView): TermDraft {
  const demurrage = version.terms.find((term) => term.kind === "free_time" && term.charge === "demurrage");
  const detention = version.terms.find((term) => term.kind === "free_time" && term.charge === "detention");
  return {
    billingParty: version.partyId,
    serviceContract: version.reference,
    sourceKind: version.sourceKind,
    validFrom: version.effectiveFrom,
    validTo: version.effectiveTo ?? "",
    openedVersionId: version.id,
    demurrageDays: demurrage?.kind === "free_time" ? String(demurrage.freeDays) : "0",
    demurrageBasis: demurrage?.kind === "free_time" ? demurrage.dayBasis : "calendar",
    detentionDays: detention?.kind === "free_time" ? String(detention.freeDays) : "0",
    detentionBasis: detention?.kind === "free_time" ? detention.dayBasis : "calendar",
    rates: version.terms.flatMap((term) =>
      term.kind === "rate"
        ? [{
            charge: term.charge,
            fromDay: String(term.fromDay),
            toDay: term.toDay === null ? "" : String(term.toDay),
            perDay: term.perDay,
            currency: term.currency,
          }]
        : [],
    ),
  };
}

export function blankDraft(input: { configId: string; name: string }): SettingsDraft {
  return {
    configId: input.configId,
    name: input.name,
    feePct: "",
    feePercent: "",
    billedAs: "direct",
    forwarder: "",
    hasAuthorization: true,
    document: "",
    signedOn: "",
    validUntil: "",
    carriers: [],
    savedOrder: NO_SAVED_ORDER,
    lookbackFrom: "2022-06-16",
    retentionDays: "",
    acceptsRealDocuments: false,
    storeContractTerms: null,
    contractTermsPresent: false,
    termChange: "",
    terms: [],
  };
}

export function addCarrier(draft: SettingsDraft): SettingsDraft {
  const stance: CarrierStance = draft.hasAuthorization === false ? "audit" : "pursue";
  return { ...draft, carriers: [...draft.carriers, { id: "", stance, kind: "", name: "", savedId: "" }] };
}

/**
 * Staff record the signed authorization for a customer that has none yet (one converted from a sample audit).
 * Each carrier keeps its check-only mark in the draft until staff choose pursue or do not pursue for it, and
 * the save is refused while any is left (carrierMarkProblems).
 */
export function recordAuthorization(draft: SettingsDraft): SettingsDraft {
  return { ...draft, hasAuthorization: true };
}

export const CHOOSE_MARK = "Choose pursue or do not pursue";
export const CHECK_ONLY_ONLY = "Without a signed authorization a carrier can only be check only";

/** Check only goes with no authorization, and the other marks go with one. Never both in one save. */
export function carrierMarkProblems(draft: SettingsDraft): { path: string; message: string }[] {
  const authorized = draft.hasAuthorization !== false;
  return draft.carriers.flatMap((carrier, index) =>
    authorized && carrier.stance === "audit"
      ? [{ path: `audit_parties.${index}`, message: CHOOSE_MARK }]
      : !authorized && carrier.stance !== "audit"
        ? [{ path: `audit_parties.${index}`, message: CHECK_ONLY_ONLY }]
        : [],
  );
}

/** A party has no kind until staff choose one, including ocean carrier. */
export function carrierKindProblems(draft: SettingsDraft): { path: string; message: string }[] {
  return draft.carriers.flatMap((carrier, index) =>
    carrier.kind === ""
      ? [{ path: `billing_party_kinds.${index}`, message: "Choose a kind before saving" }]
      : [],
  );
}

/**
 * A carrier that is new in this save needs a name: a row staff added, or a saved row whose id was changed.
 * A saved carrier with no name may stay without one. The save checks this again against the stored version.
 */
export function carrierNameProblems(draft: SettingsDraft): { path: string; message: string }[] {
  return draft.carriers.flatMap((carrier, index) =>
    carrier.name.trim() === "" && (carrier.savedId === "" || carrier.savedId !== carrier.id)
      ? [{ path: `party_names.${index}`, message: CARRIER_NAME_REQUIRED }]
      : [],
  );
}

export function removeCarrier(draft: SettingsDraft, index: number): SettingsDraft {
  return { ...draft, carriers: draft.carriers.filter((_, at) => at !== index) };
}

export function addTerm(draft: SettingsDraft): SettingsDraft {
  const term: TermDraft = {
    billingParty: draft.carriers[0]?.id ?? "",
    serviceContract: "",
    sourceKind: "service_contract",
    validFrom: "",
    validTo: "",
    openedVersionId: "",
    demurrageDays: "0",
    demurrageBasis: "calendar",
    detentionDays: "0",
    detentionBasis: "calendar",
    rates: [],
  };
  return {
    ...draft,
    storeContractTerms: true,
    contractTermsPresent: true,
    terms: [...draft.terms, term],
  };
}

export function removeTerm(draft: SettingsDraft, index: number): SettingsDraft {
  return { ...draft, terms: draft.terms.filter((_, at) => at !== index) };
}

export function addRate(draft: SettingsDraft, termIndex: number): SettingsDraft {
  return {
    ...draft,
    terms: draft.terms.map((term, index) =>
      index === termIndex
        ? { ...term, rates: [...term.rates, { charge: "demurrage", fromDay: "", toDay: "", perDay: "", currency: "USD" }] }
        : term,
    ),
  };
}

export function removeRate(draft: SettingsDraft, termIndex: number, rateIndex: number): SettingsDraft {
  return {
    ...draft,
    terms: draft.terms.map((term, index) =>
      index === termIndex ? { ...term, rates: term.rates.filter((_, at) => at !== rateIndex) } : term,
    ),
  };
}

/**
 * Plain document for the existing YAML parser.
 * The real-documents flag is omitted so a settings save cannot turn that switch.
 */
export function documentFromDraft(draft: SettingsDraft): Record<string, unknown> {
  const saved = draft.savedOrder ?? NO_SAVED_ORDER;
  const pursue = keepOrder(
    saved.pursue,
    draft.carriers.filter((carrier) => carrier.stance === "pursue").map((carrier) => carrier.id),
  );
  const skip = keepOrder(
    saved.doNotPursue,
    draft.carriers.filter((carrier) => carrier.stance === "skip").map((carrier) => carrier.id),
  );
  const authorized = draft.hasAuthorization !== false;
  const covers = keepOrder(
    saved.covers,
    draft.carriers.filter((carrier) => carrier.stance !== "audit").map((carrier) => carrier.id),
  );
  const audit = keepOrder(
    saved.audit ?? [],
    draft.carriers.filter((carrier) => carrier.stance === "audit").map((carrier) => carrier.id),
  );
  const document: Record<string, unknown> = {
    id: draft.configId,
    name: draft.name,
    fee_pct: feeForSave(draft.feePct, draft.feePercent),
    billed_party_role: draft.billedAs,
    nvocc: draft.billedAs === "nvocc_passthrough" ? draft.forwarder : null,
    // Without an authorization on file, every carrier is saved as check only and the lists that need the
    // authorization stay empty. A carrier row still marked pursue is saved there, and the settings check refuses it.
    authorization: authorized
      ? {
          document: draft.document,
          signed_on: draft.signedOn,
          valid_until: draft.validUntil,
          covers,
        }
      : null,
    billing_parties: { pursue, do_not_pursue: skip },
  };
  if (audit.length > 0 || (saved.audit?.length ?? 0) > 0 || !authorized) document.audit_parties = audit;
  const kinds: Record<string, string> = {};
  for (const carrier of draft.carriers) {
    if (carrier.kind !== undefined && carrier.kind !== "") {
      kinds[carrier.id] = carrier.kind;
    }
  }
  if (Object.keys(kinds).length > 0) document.billing_party_kinds = kinds;
  const names: Record<string, string> = {};
  for (const carrier of draft.carriers) {
    const name = carrier.name.trim();
    if (name !== "") names[carrier.id] = name;
  }
  if (Object.keys(names).length > 0) document.party_names = names;
  const terms = draft.terms.map(termDocument);
  if (terms.length > 0) document.store_contract_terms = true;
  else if (draft.storeContractTerms !== null) document.store_contract_terms = draft.storeContractTerms;
  if (draft.contractTermsPresent || terms.length > 0) document.contract_terms = terms;
  document.lookback_from = draft.lookbackFrom;
  document.retention_days_after_close = integerField(draft.retentionDays);
  return document;
}

export function settingsYaml(draft: SettingsDraft): string {
  return stringifyCustomerConfig(documentFromDraft(draft));
}

export function isSettingsDraft(value: unknown): value is SettingsDraft {
  if (value === null || typeof value !== "object") return false;
  const draft = value as SettingsDraft;
  return (
    typeof draft.configId === "string" &&
    typeof draft.name === "string" &&
    typeof draft.feePct === "string" &&
    typeof draft.feePercent === "string" &&
    typeof draft.billedAs === "string" &&
    typeof draft.forwarder === "string" &&
    (draft.hasAuthorization === undefined || typeof draft.hasAuthorization === "boolean") &&
    typeof draft.document === "string" &&
    typeof draft.signedOn === "string" &&
    typeof draft.validUntil === "string" &&
    typeof draft.lookbackFrom === "string" &&
    typeof draft.retentionDays === "string" &&
    typeof draft.acceptsRealDocuments === "boolean" &&
    (draft.storeContractTerms === null || typeof draft.storeContractTerms === "boolean") &&
    typeof draft.contractTermsPresent === "boolean" &&
    (draft.termChange === "" || draft.termChange === "amendment" || draft.termChange === "correction") &&
    (draft.savedOrder === undefined || isSavedOrder(draft.savedOrder)) &&
    Array.isArray(draft.carriers) &&
    draft.carriers.every(
      (carrier) =>
        carrier !== null &&
        typeof carrier === "object" &&
        typeof carrier.id === "string" &&
        STANCES.has(carrier.stance) &&
        typeof carrier.kind === "string" &&
        (carrier.kind === "" || KIND_VALUES.has(carrier.kind)) &&
        typeof carrier.name === "string" &&
        typeof carrier.savedId === "string",
    ) &&
    Array.isArray(draft.terms) &&
    draft.terms.every(isTermDraft)
  );
}

/**
 * The ids in `wanted`, ordered as `saved` had them, then the rest in row order.
 * A repeated id stays repeated, so the settings check still names it.
 */
function keepOrder(saved: readonly string[], wanted: readonly string[]): string[] {
  const left = [...wanted];
  const ordered: string[] = [];
  for (const id of saved) {
    const at = left.indexOf(id);
    if (at < 0) continue;
    ordered.push(id);
    left.splice(at, 1);
  }
  return [...ordered, ...left];
}

function feeForSave(original: string, percentInput: string): string {
  if (canonicalPercent(percentFromFee(original)) === canonicalPercent(percentInput)) return original;
  return feeFromPercent(percentInput);
}

function canonicalPercent(input: string): string {
  const trimmed = input.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return trimmed;
  const [whole = "", frac = ""] = trimmed.split(".");
  const head = whole.replace(/^0+(?=\d)/, "") || "0";
  const tail = frac.replace(/0+$/, "");
  return tail === "" ? head : `${head}.${tail}`;
}

function rateForSave(input: string): string {
  const normalized = normalizeAmount(input);
  return normalized.ok ? normalized.amount : input;
}

function termDocument(term: TermDraft): Record<string, unknown> {
  const document: Record<string, unknown> = {
    billing_party: term.billingParty,
    service_contract: term.serviceContract,
    valid_from: term.validFrom,
    demurrage: { free_days: integerField(term.demurrageDays), day_basis: term.demurrageBasis },
    detention: { free_days: integerField(term.detentionDays), day_basis: term.detentionBasis },
    rates: term.rates.map((rate) => {
      const row: Record<string, unknown> = {
        charge: rate.charge,
        from_day: integerField(rate.fromDay),
        // 150 and 150.5 are saved as 150.00 and 150.50. Anything else goes through as typed, and the settings check names it.
        per_day: rateForSave(rate.perDay),
        currency: rate.currency,
      };
      if (rate.toDay.trim() !== "") row.to_day = integerField(rate.toDay);
      return row;
    }),
  };
  if (term.validTo.trim() !== "") document.valid_to = term.validTo;
  if (term.sourceKind !== "" && term.sourceKind !== "service_contract") document.source_kind = term.sourceKind;
  return document;
}

function integerField(value: string): number | string {
  const trimmed = value.trim();
  if (/^-?\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return trimmed;
}

function isSavedOrder(value: unknown): value is SavedOrder {
  if (value === null || typeof value !== "object") return false;
  const order = value as SavedOrder;
  const strings = (list: unknown) => Array.isArray(list) && list.every((id) => typeof id === "string");
  return (
    strings(order.covers) &&
    strings(order.pursue) &&
    strings(order.doNotPursue) &&
    (order.audit === undefined || strings(order.audit))
  );
}

function isTermDraft(value: unknown): value is TermDraft {
  if (value === null || typeof value !== "object") return false;
  const term = value as TermDraft;
  return (
    typeof term.billingParty === "string" &&
    typeof term.serviceContract === "string" &&
    typeof term.sourceKind === "string" &&
    typeof term.validFrom === "string" &&
    typeof term.validTo === "string" &&
    typeof term.openedVersionId === "string" &&
    typeof term.demurrageDays === "string" &&
    typeof term.demurrageBasis === "string" &&
    typeof term.detentionDays === "string" &&
    typeof term.detentionBasis === "string" &&
    Array.isArray(term.rates) &&
    term.rates.every(
      (rate) =>
        rate !== null &&
        typeof rate === "object" &&
        typeof rate.charge === "string" &&
        typeof rate.fromDay === "string" &&
        typeof rate.toDay === "string" &&
        typeof rate.perDay === "string" &&
        typeof rate.currency === "string",
    )
  );
}
