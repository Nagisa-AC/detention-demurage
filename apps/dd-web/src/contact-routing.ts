/**
 * Why a draft's recipient was chosen, or why a person must choose it (E7). Reads the contact JSON that
 * dispute_contact_resolution() returned and the draft version stored. Decides nothing: the database picked.
 */

export type RoutingCandidate = {
  channel: string;
  destination: string;
  scope: string;
  scopeNote: string | null;
  /** demurrage, detention or both. A contact recorded before E7 reads as both. */
  chargeType: string;
  /** Office or desk. Null means any office. */
  office: string | null;
};

export type ContactRouting = {
  /** charge_type_match, general_contact, invoice_contact, tie, office_unresolved, charge_types_mixed, charge_types_unknown, no_match. */
  reason: string;
  chargeTypes: string[];
  chargeTypesKnown: boolean;
};

/** The routing part of a stored contact. Null when no contact of the carrier carried a limit, as in D1a. */
export function routingOf(contact: unknown): ContactRouting | null {
  const routing = field(contact, "routing");
  const reason = text(routing, "reason");
  if (reason === null) return null;
  const types = field(routing, "charge_types");
  return {
    reason,
    chargeTypes: Array.isArray(types) ? types.filter((item): item is string => typeof item === "string") : [],
    chargeTypesKnown: field(routing, "charge_types_known") === true,
  };
}

export function routingCandidate(item: unknown): RoutingCandidate {
  const channel = text(item, "channel") ?? "unknown";
  return {
    channel,
    destination: (channel === "email" ? text(item, "email") : text(item, "portal_url")) ?? "",
    scope: text(item, "scope") ?? "",
    scopeNote: text(item, "scope_note"),
    chargeType: text(item, "charge_type") ?? "both",
    office: text(item, "office"),
  };
}

export function contactCandidates(contact: unknown): RoutingCandidate[] {
  const items = field(contact, "candidates");
  return Array.isArray(items) ? items.map(routingCandidate) : [];
}

/** The contact notes D1a writes, in words. */
export const CONTACT_NOTES: Readonly<Record<string, string>> = {
  invoice_contact_unsupported: "The invoice shows an address that could not be read whole. A person must confirm the recipient.",
  invoice_contact_ambiguous: "The invoice names more than one address. A person must confirm the recipient.",
  invoice_contact_phone_only: "The invoice gives a phone number only.",
  invoice_contact_instructions: "The invoice gives instructions and no address. A person must confirm the recipient.",
  limited_scope_candidates: "A dispute contact with a limited scope is on file. It was not used as the recipient.",
  directory_differs: "The dispute contact on file differs from the address on the invoice. The invoice's address was used.",
  conflicting: "The dispute contacts on file disagree. None was used.",
  no_contact: "No dispute contact is on file for this carrier.",
};

const CHARGE: Readonly<Record<string, string>> = { demurrage: "demurrage", detention: "detention" };

/** One plain sentence on why this recipient, or why none was chosen. */
export function routingText(routing: ContactRouting): string {
  const types = routing.chargeTypes.map((item) => CHARGE[item] ?? item);
  switch (routing.reason) {
    case "charge_type_match":
      return `Every charge line on the invoice is ${types[0] ?? "one type"}, and this contact is for ${types[0] ?? "that type"} only. It comes before a contact for both.`;
    case "general_contact":
      return "This contact covers demurrage and detention, and no contact for one charge type or one office could apply instead.";
    case "invoice_contact":
      return "The invoice's own dispute contact comes first. The contacts on file did not decide the recipient.";
    case "tie":
      return "More than one contact on file fits this invoice equally, with different addresses. A person must confirm the recipient.";
    case "office_unresolved":
      return "A contact on file is for one office or desk. The reviewed invoice does not say which office handles it, so a person must confirm the recipient.";
    case "charge_types_mixed":
      return "The invoice has demurrage and detention lines, and the carrier has a separate address for one charge type. A person must confirm the recipient.";
    case "charge_types_unknown":
      return "The invoice has no reviewed charge lines to match a contact for one charge type. A person must confirm the recipient.";
    case "no_match":
      return "No contact on file fits this invoice's charges.";
    default:
      return "A person must confirm the recipient.";
  }
}

const CHARGE_LABEL: Readonly<Record<string, string>> = { both: "Demurrage and detention", demurrage: "Demurrage only", detention: "Detention only" };

/** A candidate's limits in words, such as "Detention only · Office or desk: Rail". */
export function candidateLimits(item: RoutingCandidate): string {
  const office = item.office === null ? "" : ` · Office or desk: ${item.office}`;
  return `${CHARGE_LABEL[item.chargeType] ?? item.chargeType}${office}`;
}

/** Why a person must confirm a stored draft's recipient, in one sentence. */
export function confirmationText(contact: unknown): string {
  const routing = routingOf(contact);
  if (routing !== null) return routingText(routing);
  const notes = field(contact, "notes");
  const invoice = Array.isArray(notes) ? notes.find((note): note is string => typeof note === "string" && note.startsWith("invoice_contact_")) : undefined;
  const known = invoice === undefined ? undefined : CONTACT_NOTES[invoice];
  return known ?? "A person must confirm the recipient.";
}

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return (value as Record<string, unknown>)[key];
}

function text(value: unknown, key: string): string | null {
  const found = field(value, key);
  return typeof found === "string" ? found : null;
}
