export const EVENT_TYPES = [
  "discharged",
  "available",
  "gate_out",
  "gate_in",
  "empty_returned",
  "hold_placed",
  "hold_released",
  "last_free_day",
  "appointment_refused",
  "terminal_closed",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export const EVENT_LABELS: Record<EventType, string> = {
  discharged: "Discharged",
  available: "Available",
  gate_out: "Gate out",
  gate_in: "Gate in",
  empty_returned: "Empty returned",
  hold_placed: "Hold placed",
  hold_released: "Hold released",
  last_free_day: "Last free day",
  appointment_refused: "Appointment refused",
  terminal_closed: "Terminal closed",
};

/** These types record one fact. Repeats of the others are ordinary. */
export const DATED_ONCE = new Set<EventType>([
  "discharged",
  "available",
  "gate_out",
  "gate_in",
  "empty_returned",
  "last_free_day",
]);

export const VALUE_TYPES = ["extracted", "customer_asserted", "staff_asserted", "verified"] as const;
export type ValueType = (typeof VALUE_TYPES)[number];

export const VALUE_LABELS: Record<ValueType, string> = {
  extracted: "Extracted",
  customer_asserted: "Customer asserted",
  staff_asserted: "Staff asserted",
  verified: "Verified",
};

export const VERIFIED_HELP = "Verified means you checked the recorded date against the source.";

export const EVIDENCE_SOURCES = [
  "gate_receipt",
  "terminal_advisory",
  "email",
  "portal_screenshot",
  "other",
] as const;

export type EvidenceSource = (typeof EVIDENCE_SOURCES)[number];

export const EVIDENCE_SOURCE_LABELS: Record<EvidenceSource, string> = {
  gate_receipt: "Gate receipt",
  terminal_advisory: "Terminal advisory",
  email: "Email",
  portal_screenshot: "Portal screenshot",
  other: "Other",
};

export type TripSummary = {
  id: string;
  container: string;
  blNumber: string | null;
  lineCount: number;
  billers: string[];
};

export type TripLine = {
  id: string;
  invoiceNumber: string;
  charge: string;
  chargedFrom: string;
  chargedTo: string;
  days: number;
  amount: string;
  currency: string;
  match: "suggested" | "confirmed";
  /** For a line linked by hand: its matching page, where the decision can be undone or moved. */
  resolveHref: string | null;
};

export type TripEventView = {
  id: string;
  eventType: EventType;
  label: string;
  occurredOn: string;
  occurredTime: string | null;
  sourceKind: string;
  sourceLabel: string;
  sourceHref: string | null;
  external: boolean;
  valueType: ValueType;
  valueLabel: string;
  enteredBy: string;
  note: string;
  datesDiffer: boolean;
};

export type EvidenceFileType = "PDF" | "PNG" | "JPEG" | "Link";

export type TripEvidenceView = {
  id: string;
  sourceLabel: string;
  fileType: EvidenceFileType;
  capturedOn: string;
  href: string | null;
  external: boolean;
  enteredBy: string;
};

export type TripChoice = { id: string; label: string };

export type TripPage = {
  container: string;
  blNumber: string | null;
  billers: string[];
  lines: TripLine[];
  live: TripEventView[];
  history: TripEventView[];
  evidence: TripEvidenceView[];
  documents: TripChoice[];
  evidenceChoices: TripChoice[];
};
