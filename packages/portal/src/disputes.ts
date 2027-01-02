/**
 * Dispute packages in the customer portal (D3a-2, docs/d3-dispute-sending.md 3.5). Shapes and parsing only. The
 * database decides everything: only an active approver of the signed-in customer gets a package back, and every
 * action names the material hash the page showed. Nothing here sends anything; staff send from dd-web (D3a-3).
 */
import type { DisputeUpdate } from "./dispute-update";

export type { DisputeUpdate };

export type DisputePackageStateName =
  | "awaiting_approval"
  | "approved"
  | "on_hold"
  | "expired"
  | "lapsed"
  | "changes_requested"
  | "declined"
  | "withdrawn"
  | "sending"
  | "outcome_unknown"
  | "submitted";

export type DisputePackageState = {
  state: DisputePackageStateName;
  waitingForChecks: boolean;
  expiresAt: string | null;
  lapseReason: string | null;
  approvedAt: string | null;
};

export type DisputePackageSummary = {
  id: string;
  reference: string;
  invoiceNumber: string;
  carrier: string;
  preparedAt: string;
  state: DisputePackageState;
  /** Null for a review-only dispute (no dollar amount is requested). */
  requestedAmount: string | null;
  currency: string;
  amountState: "established" | "not_established";
  /** A late request: the carrier's dispute window had passed when it was prepared. */
  late: boolean;
};

export type DisputeAttachmentSummary = { id: string; role: "invoice" | "related_invoice" | "authorization"; filename: string; bytes: number };

export type DisputeActor = { email: string; at: string };

export type DisputePackageDetail = DisputePackageSummary & {
  subject: string;
  body: string;
  recipientEmail: string;
  legalName: string;
  deadline: { kind: string; lastDay: string | null; timeZone: string | null; cutoffAt: string | null; source: string | null };
  materialSha256: string;
  attachments: DisputeAttachmentSummary[];
  approval: DisputeActor | null;
  changeRequest: (DisputeActor & { note: string }) | null;
  decline: (DisputeActor & { reason: string | null }) | null;
  /** afterSendStarted: the send had already begun, so the carrier may have the email (D3a-3). */
  withdrawal: { email: string | null; byStaff: boolean; at: string; afterSendStarted: boolean } | null;
  /** What sending this package's own email came to. none also when SES refused it: the carrier did not get it. */
  sendState: DisputeSendState;
  /** What the dispute's other emails to the carrier came to. Withdrawing this package stops those too. */
  otherSendState: DisputeSendState;
  /** What Tidemark wrote for the customer after the email was sent, newest first (D3a-4a). */
  updates: DisputeUpdate[];
};

/** uncertain: Tidemark does not know whether the carrier has the email. */
export type DisputeSendState = "none" | "sending" | "uncertain" | "sent";

export type DisputePackageList = { approver: boolean; packages: DisputePackageSummary[] };

/** The pinned copy the preview route streams. */
export type DisputeAttachmentCopy = { key: string; versionId: string; sha256: string; bytes: number; filename: string };

export type DisputeAction = "approve" | "request_changes" | "decline" | "withdraw";

export type PortalDisputes = {
  list(): Promise<DisputePackageList>;
  /** Null for anyone who is not an active approver of the package's customer, or an unknown id. */
  get(packageId: string): Promise<DisputePackageDetail | null>;
  /** Null in every case but one: the signed-in user is an active approver and the attachment is in that package. */
  attachment(packageId: string, attachmentId: string): Promise<DisputeAttachmentCopy | null>;
  /** lateAcknowledged: they ticked that the window has passed and the carrier may refuse. A late request is refused without it. */
  approve(packageId: string, materialSha256: string, confirmed: boolean, lateAcknowledged: boolean): Promise<void>;
  requestChanges(packageId: string, materialSha256: string, note: string): Promise<void>;
  decline(packageId: string, materialSha256: string, reason: string | null): Promise<void>;
  withdraw(packageId: string, materialSha256: string): Promise<void>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{64}$/;
const STATES: ReadonlySet<string> = new Set([
  "awaiting_approval",
  "approved",
  "on_hold",
  "expired",
  "lapsed",
  "changes_requested",
  "declined",
  "withdrawn",
  "sending",
  "outcome_unknown",
  "submitted",
]);

export function isPackageId(value: string): boolean {
  return UUID.test(value);
}

export function isMaterialSha(value: string): boolean {
  return SHA.test(value);
}

export function parsePackageList(value: unknown): DisputePackageList {
  return {
    approver: field(value, "approver") === true,
    packages: list(field(value, "packages")).flatMap((item) => {
      const parsed = parseSummary(item);
      return parsed === null ? [] : [parsed];
    }),
  };
}

export function parsePackageDetail(value: unknown): DisputePackageDetail | null {
  const summary = parseSummary(value);
  const sha = text(value, "material_sha256");
  const subject = text(value, "subject");
  const body = text(value, "body");
  const recipient = text(value, "recipient_email");
  if (summary === null || sha === null || !SHA.test(sha) || subject === null || body === null || recipient === null) return null;
  const deadline = field(value, "deadline");
  return {
    ...summary,
    subject,
    body,
    recipientEmail: recipient,
    legalName: text(value, "legal_name") ?? "",
    deadline: {
      kind: text(deadline, "kind") ?? "",
      lastDay: text(deadline, "last_day"),
      timeZone: text(deadline, "time_zone"),
      cutoffAt: text(deadline, "cutoff_at"),
      source: text(deadline, "source"),
    },
    materialSha256: sha,
    attachments: list(field(value, "attachments")).flatMap((item) => {
      const id = text(item, "id");
      const role = text(item, "role");
      const filename = text(item, "filename");
      const bytes = field(item, "bytes");
      if (id === null || filename === null || typeof bytes !== "number") return [];
      if (role !== "invoice" && role !== "related_invoice" && role !== "authorization") return [];
      return [{ id, role, filename, bytes }];
    }),
    approval: actor(field(value, "approval")),
    changeRequest: withText(field(value, "change_request"), "note"),
    decline: (() => {
      const found = actor(field(value, "decline"));
      return found === null ? null : { ...found, reason: text(field(value, "decline"), "reason") };
    })(),
    withdrawal: (() => {
      const raw = field(value, "withdrawal");
      const at = text(raw, "at");
      return at === null ? null : { email: text(raw, "email"), byStaff: field(raw, "by_staff") === true, at, afterSendStarted: field(raw, "after_send_started") === true };
    })(),
    sendState: sendStateOf(text(value, "send_state")),
    otherSendState: sendStateOf(text(value, "other_send_state")),
    updates: list(field(value, "updates")).flatMap((item) => {
      const id = text(item, "id");
      const at = text(item, "at");
      const update = text(item, "update");
      const changedAt = text(item, "changed_at");
      const shown = text(item, "state");
      const state = shown === "corrected" || shown === "withdrawn" ? shown : "current";
      if (id === null || at === null || (update === null) !== (state === "withdrawn") || (state !== "current" && changedAt === null)) return [];
      return [{ id, at, state, changedAt, update, action: text(item, "action"), dueOn: text(item, "due_on") }];
    }),
  };
}

function parseSummary(value: unknown): DisputePackageSummary | null {
  const id = text(value, "id");
  const reference = text(value, "reference");
  const preparedAt = text(value, "prepared_at");
  const state = parseState(field(value, "state"));
  const amountState = text(value, "amount_state");
  const currency = text(value, "requested_currency");
  if (id === null || reference === null || preparedAt === null || state === null || currency === null) return null;
  if (amountState !== "established" && amountState !== "not_established") return null;
  const amount = field(value, "requested_amount");
  return {
    id,
    reference,
    invoiceNumber: text(value, "invoice_number") ?? "",
    carrier: text(value, "carrier") ?? "",
    preparedAt,
    state,
    requestedAmount: amountState === "established" && (typeof amount === "number" || typeof amount === "string") ? String(amount) : null,
    currency,
    amountState,
    late: field(value, "late") === true,
  };
}

function parseState(value: unknown): DisputePackageState | null {
  const state = text(value, "state");
  if (state === null || !STATES.has(state)) return null;
  return {
    state: state as DisputePackageStateName,
    waitingForChecks: field(value, "waiting_for_checks") === true,
    expiresAt: text(value, "expires_at"),
    lapseReason: text(value, "lapse_reason"),
    approvedAt: text(value, "approved_at"),
  };
}

function actor(value: unknown): DisputeActor | null {
  const email = text(value, "email");
  const at = text(value, "at");
  return email === null || at === null ? null : { email, at };
}

function withText(value: unknown, key: string): (DisputeActor & { note: string }) | null {
  const found = actor(value);
  const note = text(value, key);
  return found === null || note === null ? null : { ...found, note };
}

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return (value as Record<string, unknown>)[key];
}

function text(value: unknown, key: string): string | null {
  const found = field(value, key);
  return typeof found === "string" && found !== "" ? found : null;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Anything unknown reads as uncertain, which promises the least. */
function sendStateOf(value: string | null): DisputeSendState {
  return value === "none" || value === "sending" || value === "sent" ? value : "uncertain";
}
