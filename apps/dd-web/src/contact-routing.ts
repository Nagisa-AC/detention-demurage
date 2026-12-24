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
  limited_scope_candidates: "A dispute contact with another limit is on file. It was not used as the recipient.",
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

/** What a stored draft's recipient needs from staff. set: it has one. confirm: a person must choose. missing: nothing on file fits. */
export type RecipientKind = "set" | "confirm" | "missing";

export type RecipientState = { kind: RecipientKind; /** One sentence on why. Empty for set. */ why: string; candidates: RoutingCandidate[] };

const OPEN_ROUTING: ReadonlySet<string> = new Set(["tie", "office_unresolved", "charge_types_mixed", "charge_types_unknown"]);
const INVOICE_OPEN: readonly string[] = ["invoice_contact_ambiguous", "invoice_contact_unsupported", "invoice_contact_instructions"];

/**
 * Reads a stored contact as staff need it. Derived here, from the JSON as stored, so that nothing about the
 * stored contact (and so no draft's basis hash) has to change to show it: an unlimited carrier whose contacts
 * disagree carries no needs_confirmation flag in the JSON, and still reads as "confirm".
 *
 * The invoice's own problem comes first: several addresses, an unreadable one or instructions with no address
 * is the reason a person must confirm, whatever the directory holds.
 */
export function recipientState(contact: unknown): RecipientState {
  const candidates = contactCandidates(contact);
  const channel = text(contact, "channel");
  if (channel === "email" || channel === "carrier_portal") return { kind: "set", why: "", candidates };
  const raw = field(contact, "notes");
  const notes = Array.isArray(raw) ? raw.filter((note): note is string => typeof note === "string") : [];
  const invoice = INVOICE_OPEN.find((note) => notes.includes(note));
  if (invoice !== undefined) return { kind: "confirm", why: CONTACT_NOTES[invoice] ?? "A person must confirm the recipient.", candidates };
  const routing = routingOf(contact);
  if (routing !== null && OPEN_ROUTING.has(routing.reason)) return { kind: "confirm", why: routingText(routing), candidates };
  if (notes.includes("conflicting")) {
    return { kind: "confirm", why: "More than one contact on file covers this invoice, with different addresses. A person must confirm the recipient.", candidates };
  }
  if (field(contact, "needs_confirmation") === true) return { kind: "confirm", why: "A person must confirm the recipient.", candidates };
  // A contact with another limit (scope limited) is never picked, but it could be the right one: that is a person's choice,
  // not a missing recipient. It is checked before no_match, which only says that no all-invoices contact fits.
  // It counts unless its charge type rules it out: the invoice's lines are known to be one other type.
  const single = routing !== null && routing.chargeTypesKnown && routing.chargeTypes.length === 1 ? routing.chargeTypes[0] : undefined;
  const limitedCouldApply = candidates.some((item) => item.scope === "limited" && (item.chargeType === "both" || single === undefined || item.chargeType === single));
  if (limitedCouldApply) {
    return { kind: "confirm", why: "A contact with another limit is on file and could apply. It is never chosen automatically, so a person must confirm the recipient.", candidates };
  }
  if (routing !== null && routing.reason === "no_match") return { kind: "missing", why: routingText(routing), candidates };
  return { kind: "missing", why: CONTACT_NOTES.no_contact ?? "No dispute contact is on file for this carrier.", candidates };
}

export type RecipientOption = { kind: "invoice_address" | "directory"; contactId: string | null; email: string };

export type RecipientOptions = {
  /** The draft's own recipient, when a bounce blocks it. */
  blockedRecipient: string | null;
  /** none: nothing to choose. invoice_addresses: one the invoice gives. directory: a contact on file. */
  mode: "none" | "invoice_addresses" | "directory";
  /** The directory is offered only because every address the invoice gives is blocked by a bounce. */
  afterBounce: boolean;
  options: RecipientOption[];
};

/**
 * What staff may choose as a stored contact's recipient while the given addresses (lower case) are blocked by a
 * bounce. The twin of dispute_recipient_options() in SQL, which decides; a test runs both on the same contacts.
 *
 * The invoice's own addresses outrank the directory. A contact on file is offered when the invoice gives no address
 * and a person must choose, or while every address the invoice gives is blocked. It must be an email contact that is
 * not blocked itself and fits the invoice's charge type.
 */
export function recipientOptions(contact: unknown, blocked: readonly string[]): RecipientOptions {
  const { kind } = recipientState(contact);
  const isBlocked = (email: string) => blocked.includes(email);
  const raw = field(contact, "invoice_emails");
  const given = [...new Set(Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string").map((item) => item.toLowerCase()) : [])].sort();
  const open = given.filter((email) => !isBlocked(email));
  const recipient = kind === "set" && text(contact, "channel") === "email" ? (text(contact, "recipient_email")?.toLowerCase() ?? null) : null;
  const blockedRecipient = recipient !== null && isBlocked(recipient) ? recipient : null;
  if (kind !== "confirm" && !(blockedRecipient !== null && given.includes(blockedRecipient))) return { blockedRecipient, mode: "none", afterBounce: false, options: [] };
  if (open.length > 0) {
    return { blockedRecipient, mode: "invoice_addresses", afterBounce: false, options: open.map((email) => ({ kind: "invoice_address", contactId: null, email })) };
  }
  const routing = routingOf(contact);
  const single = routing !== null && routing.chargeTypesKnown && routing.chargeTypes.length === 1 ? routing.chargeTypes[0] : undefined;
  const items = field(contact, "candidates");
  const options = (Array.isArray(items) ? items : []).flatMap((item): RecipientOption[] => {
    const contactId = text(item, "id");
    const email = text(item, "email")?.toLowerCase() ?? null;
    const { channel, chargeType } = routingCandidate(item);
    if (channel !== "email" || contactId === null || email === null || isBlocked(email)) return [];
    return chargeType === "both" || chargeType === single ? [{ kind: "directory", contactId, email }] : [];
  });
  options.sort((a, b) => compare(a.email, b.email) || compare(a.contactId ?? "", b.contactId ?? ""));
  return { blockedRecipient, mode: "directory", afterBounce: given.length > 0, options };
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return (value as Record<string, unknown>)[key];
}

function text(value: unknown, key: string): string | null {
  const found = field(value, key);
  return typeof found === "string" ? found : null;
}
