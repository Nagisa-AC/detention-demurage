/**
 * Words for staff matching (Containers → Resolve). Pure, so the screen and the tests share them.
 * Nothing here reads money, findings or the portal.
 */

export type LinkKind = "trip" | "no_trip";
export type EndedKind = "undone" | "moved" | "expired";
export type Lapse =
  | "line_edited"
  | "line_removed"
  | "invoice_edited"
  | "approval_changed"
  | "invoice_replaced"
  | "invoice_set_aside"
  | "link_cleared";

/** The planner's current view of one line, with trip and invoice labels filled in. */
export type AssessmentInput = {
  outcome: "queued" | "would_link" | "would_create";
  tripId: string | null;
  newShipment: boolean;
  containerValid: boolean;
  containerKey: string;
  blKey: string | null;
  blTripIds: readonly string[];
  blShipmentIds: readonly string[];
  overlappingTripIds: readonly string[];
  overlappingInvoiceIds: readonly string[];
  sameContainerTripIds: readonly string[];
};

export type Labels = {
  trip: (id: string) => string;
  invoice: (id: string) => string;
};

/** What the checks would do now, and why, in plain sentences. Labelled as a current assessment by the caller. */
export function explainAssessment(assessment: AssessmentInput, labels: Labels): string[] {
  const out: string[] = [];
  if (!assessment.containerValid) {
    out.push(
      `The container number does not pass the ISO 6346 check, so the checks group it by its printed characters, ${assessment.containerKey}. ` +
        "It can't be linked to a trip by hand until the number is corrected in review.",
    );
  }
  if (assessment.outcome === "would_link") {
    const trip = assessment.tripId === null ? "one trip" : labels.trip(assessment.tripId);
    out.push(
      `The checks would link this line to ${trip} on their next run. ` +
        "It isn't linked yet because they haven't run for it since the invoice was approved or last changed.",
    );
    return out;
  }
  if (assessment.outcome === "would_create") {
    out.push(
      assessment.newShipment
        ? "No trip matches. The checks would start a new shipment and a new trip for it on their next run."
        : "No trip matches. The checks would start a new trip for it on their next run.",
    );
    return out;
  }
  if (assessment.blKey !== null) {
    if (assessment.blTripIds.length > 1) {
      out.push(
        `B/L ${assessment.blKey} already has ${assessment.blTripIds.length} trips for this container ` +
          `(${assessment.blTripIds.map(labels.trip).sort(byLabel).join(", ")}), so the checks can't tell which one.`,
      );
    } else if (assessment.blShipmentIds.length > 1) {
      out.push(
        `B/L ${assessment.blKey} is on ${assessment.blShipmentIds.length} shipments and none has a trip for this container, ` +
          "so the checks can't tell which shipment a new trip belongs to.",
      );
    } else {
      out.push(`The checks could not place this line on B/L ${assessment.blKey}.`);
    }
    return out;
  }
  const trips = assessment.overlappingTripIds.map(labels.trip).sort(byLabel);
  const invoices = assessment.overlappingInvoiceIds.map(labels.invoice).sort(byLabel);
  const parts: string[] = [];
  if (trips.length > 0) parts.push(`${count(trips.length, "trip")} (${trips.join(", ")})`);
  if (invoices.length > 0) parts.push(`${count(invoices.length, "other unlinked invoice")} (${invoices.join(", ")})`);
  if (parts.length === 0) {
    out.push("The invoice has no B/L, and the checks could not settle this line against the other unlinked lines for this container.");
  } else {
    out.push(
      `The invoice has no B/L. Its charge dates overlap ${parts.join(" and ")} for this container, so the checks can't pick one.`,
    );
  }
  return out;
}

const LAPSE_TEXT: Record<Lapse, string> = {
  line_edited: "line was edited",
  line_removed: "line was removed from the invoice",
  invoice_edited: "invoice was edited",
  approval_changed: "invoice's approval changed",
  invoice_replaced: "invoice was replaced by a new read",
  invoice_set_aside: "invoice was set aside",
  link_cleared: "trip link was cleared by a review change",
};

export function isLapse(value: string | null): value is Lapse {
  return value !== null && Object.hasOwn(LAPSE_TEXT, value);
}

/** "Earlier decision expired: line was edited on Dec 14, 2026." */
export function expiredNote(lapse: string | null, day: string): string {
  const what = isLapse(lapse) ? LAPSE_TEXT[lapse] : "line or invoice changed";
  return `Earlier decision expired: ${what} on ${day}.`;
}

/** How a past decision ended, for History. */
export function endedText(input: {
  kind: EndedKind;
  reason: string | null;
  by: string | null;
  when: string;
}): string {
  if (input.kind === "expired") return `Expired ${input.when}: ${isLapse(input.reason) ? LAPSE_TEXT[input.reason] : "changed"}.`;
  const verb = input.kind === "moved" ? "Replaced" : "Undone";
  return `${verb} by ${input.by ?? "staff"} ${input.when}. Reason: ${input.reason ?? ""}`;
}

export function decisionText(kind: LinkKind, tripLabel: string | null): string {
  return kind === "no_trip" ? "Belongs to no trip" : `Linked to ${tripLabel ?? "a trip"}`;
}

/** A day in Eastern time, for example "Dec 14, 2026". */
export function formatDay(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric" }).format(date);
}

function byLabel(left: string, right: string): number {
  return left.localeCompare(right, "en", { numeric: true });
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** The staff matching page for one customer's lines with this printed container number. */
export function resolveHref(customerId: string, container: string): string {
  return `/containers/resolve?customer=${encodeURIComponent(customerId)}&container=${encodeURIComponent(container)}`;
}
