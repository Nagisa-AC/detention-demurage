import { ELEMENT_KEYS, type ElementKey } from "dd-core";
import type { Blocker, FieldBlocker } from "./review-ready";
import { reviewLabel } from "./review-view";

export type LabelTone = "settled" | "flag" | "export";

export const REGROUND = "This invoice was read before the new checks. It has to be read again before it can be approved.";
export const MALFORMED = "This invoice's stored read is incomplete. It has to be read again before it can be approved.";
export const ATTESTATION = "Marking a page reviewed is your statement that you checked it. It is not proof that it was read.";

const HEADER_NAMES: Record<string, string> = {
  invoice_number: "Invoice number",
  billing_party: "Billing party",
  billed_party: "Billed party",
  currency: "Currency",
};

export const LINE_FIELD_NAMES: Record<string, string> = {
  container: "Container",
  charge: "Charge type",
  charged_from: "Charged from",
  charged_to: "Charged to",
  days: "Days",
  rate: "Rate",
  amount: "Amount",
};

/**
 * The label for one checked field, from its stored state and status.
 * `changed` is true when the blocker list says the snapshot no longer matches.
 */
export function fieldLabel(input: {
  state?: string;
  status: string;
  page: number | null;
  changed: boolean;
}): { label: string; tone: LabelTone } {
  if (input.state === "not_applicable" || input.status === "not_applicable") return { label: "Export only", tone: "export" };
  if (input.state === "confirmed_absent" || input.status === "confirmed_absent") {
    return { label: "Confirmed missing", tone: "settled" };
  }
  if (input.status === "needs_reground") return { label: "Read before the new checks", tone: "flag" };
  if (input.state === "suggested_absent") return { label: "Suggested missing", tone: "flag" };
  if (input.state === "unreadable") return { label: "Unreadable, enter the value", tone: "flag" };
  if (input.changed) return { label: "Changed since it was checked", tone: "flag" };
  const page = input.page === null ? "" : ` on page ${input.page}`;
  if (input.status === "automatic") {
    return input.page === null ? { label: "Add the page", tone: "flag" } : { label: `Found${page}`, tone: "settled" };
  }
  if (input.status === "verified") return { label: `Verified${page}`, tone: "settled" };
  if (input.status === "corrected") {
    return { label: input.page === null ? "Corrected" : `Corrected, page ${input.page}`, tone: "settled" };
  }
  if (input.status === "ungrounded") return { label: "Check against the page", tone: "flag" };
  return { label: "Check against the page", tone: "flag" };
}

/** The staff sentence for one blocker. */
export function blockerMessage(blocker: Blocker): string {
  switch (blocker.kind) {
    case "invoice_not_extract_v1":
    case "page_set_incomplete":
      return REGROUND;
    case "malformed_record":
      return MALFORMED;
    case "page_not_acknowledged":
      return `Mark pages reviewed: ${(blocker.pages ?? []).join(", ")}`;
    case "element_missing_row":
      return `The stored read is missing ${targetName(blocker.kind, blocker.target)}. It has to be read again before it can be approved.`;
    case "header_field":
    case "element_field":
    case "line_field":
      return fieldMessage(blocker.status, targetName(blocker.kind, blocker.target));
    case "line_currency":
      return "A line's currency does not match the invoice.";
    case "no_live_lines":
      return "This invoice has no charge lines.";
    case "fragment_unresolved":
      return `Join or dismiss line pieces: ${blocker.count ?? 0}`;
    case "dismissal_reference_invalid":
      return "A dismissed piece points at a line that is no longer on the invoice.";
    case "conflict_unpicked":
      return `Pick which page is right: ${targetName("element_field", blocker.target)}`;
    case "carrier_unconfirmed":
      return "The printed billing party changed. Choose the carrier again.";
  }
}

function fieldMessage(status: FieldBlocker | undefined, name: string): string {
  switch (status) {
    case "needs_reground":
      return REGROUND;
    case "malformed":
    case "bad_page":
      return MALFORMED;
    case "changed":
      return `Changed since it was checked: ${name}`;
    case "no_value":
    case "unreadable":
      return `Enter the value: ${name}`;
    case "suggested_absent":
      return `Confirm missing or mark present: ${name}`;
    case "no_page":
      return `Add the page this was read from: ${name}`;
    case "ungrounded":
    default:
      return `Check against the page: ${name}`;
  }
}

/** A readable name for a blocker target. */
export function targetName(kind: Blocker["kind"], target: string | undefined): string {
  if (target === undefined) return "a field";
  if (kind === "header_field") return HEADER_NAMES[target] ?? target;
  if (kind === "line_field") {
    const dot = target.lastIndexOf(".");
    if (dot === -1) return target;
    const field = target.slice(dot + 1);
    return `line ${target.slice(0, dot)}, ${(LINE_FIELD_NAMES[field] ?? field).toLowerCase()}`;
  }
  return (ELEMENT_KEYS as readonly string[]).includes(target) ? reviewLabel(target as ElementKey) : target;
}
