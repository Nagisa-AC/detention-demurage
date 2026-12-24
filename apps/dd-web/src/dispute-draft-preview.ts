import { dayAmountsFromStore, type CountedParts } from "dd-core";
import { calculationText, deadlineOf, type Deadline } from "./amount-holds";
import { recipientOptions, routingCandidate, routingOf, type ContactRouting, type RecipientOptions, type RoutingCandidate } from "./contact-routing";
import { draftStates, DRAFT_WRITER, type DraftState, type DraftWriter } from "./dispute-drafts";
import { printedProblems } from "./printed-finding";
import { readPrepareProblems, readStaffPackages, type PrepareProblems, type StaffPackages } from "./dispute-packages";
import type { ReviewSql } from "./review-data";

/**
 * Reads one invoice's stored dispute email draft for the staff preview (D1c). SELECTs only, in one read-only
 * snapshot: opening or refreshing the preview never writes a draft or an event.
 *
 * Everything shown about the draft comes from the stored version's own columns and child rows, never from
 * the invoice, findings, contract or contact as they are now. Only the status line is read live
 * (dispute_draft_status through draftStates), so a stored draft whose inputs moved shows as out of date at
 * once, whether or not it has been written again.
 */

export type PreviewFinding = {
  findingId: string;
  findingStatusId: string;
  position: number;
  rule: string;
  /** validated or approved, as it was when the draft was written. */
  status: string;
  /** Null when the finding has no calculated amount. Never shown as 0.00. */
  amount: string | null;
  currency: string;
  /** whole_invoice (R1, R2), counted (R3 to R5) or manual_not_combined. */
  role: string;
  /** The finding rests on the free time the invoice prints, with no contract on file. Staff only. */
  printedFreeTime: boolean;
};

export type PreviewEvidence = {
  findingStatusId: string;
  position: number;
  kind: string;
  /** The invoice the evidence is on. Null for a contract term. */
  invoiceNumber: string | null;
  page: number | null;
  elementKey: string | null;
  section: string | null;
  sectionPage: number | null;
};

export type PreviewAttachment = {
  /** The stored document, for choosing related invoices to attach to a package (D3a-2). */
  documentId: string;
  role: string;
  suggested: boolean;
  reason: string;
  invoiceNumber: string;
  /** Positions of the findings this attachment supports, in the draft's order. */
  findings: number[];
};

export type PreviewCandidate = RoutingCandidate & { /** The contact row id, for choosing a recipient (D3a-2). */ id?: string | null; verifiedAt: string | null; verifiedBy: string | null; sourceRef: string | null };

export type PreviewContact = {
  channel: string;
  recipientEmail: string | null;
  portalUrl: string | null;
  /** invoice, directory or none. */
  source: string;
  /** How the invoice's own contact text read: none, one_email, ambiguous, unsupported, phone_only, instructions. */
  invoiceContact: string;
  invoiceEmails: string[];
  invoiceInstructions: string | null;
  invoicePage: number | null;
  instructionsLink: string | null;
  needsConfirmation: boolean;
  notes: string[];
  /** Why the recipient was chosen or left open (E7). Null when no contact of the carrier carries a limit. */
  routing: ContactRouting | null;
  /** The directory contact used, when the source is the directory. */
  chosen: PreviewCandidate | null;
  /** Directory contacts that were not used as the recipient. */
  others: PreviewCandidate[];
};

export type PreviewDeadline = Deadline;

export type PreviewVersion = {
  id: string;
  number: number;
  createdAt: string;
  templateVersion: string;
  trigger: string;
  subject: string;
  body: string;
  contact: PreviewContact;
  deadline: PreviewDeadline;
  originalTotal: string | null;
  originalTotalState: string;
  requestedAmount: string | null;
  currency: string;
  amountState: string;
  amountReason: string | null;
  /** How the requested amount was put together. Null when no amount is requested, or on a draft from before money-v2. */
  calculation: string | null;
  /** True when the draft records that an authorization is needed before submission and holds no document. */
  authorizationRequired: boolean;
  findings: PreviewFinding[];
  evidence: PreviewEvidence[];
  attachments: PreviewAttachment[];
};

export type PreviewHistory = { number: number; createdAt: string; trigger: string; summary: string; templateVersion: string };

export type PreviewEvent = { outcome: string; reason: string; detail: string | null; trigger: string; at: string };

export type PreviewExcluded = {
  findingId: string;
  reason: string;
  rule: string;
  amount: string | null;
  currency: string;
  /** Why no email can be written for it, when that is what keeps it out. */
  problem: string | null;
};

/** A validated or approved finding no email can be written for. It holds back the whole draft until staff act. */
export type PreviewBlocking = { findingId: string; rule: string; kind: "conflicts" | "stale"; text: string };

export type DraftPreview = {
  customerId: string;
  invoiceId: string;
  invoiceNumber: string;
  /** The live status, or null when the invoice has no draft and nothing that asks for one. */
  state: DraftState | null;
  /** The latest stored version, current or not. Null when none was ever written. */
  version: PreviewVersion | null;
  /** Every stored version, newest first, the latest included. */
  history: PreviewHistory[];
  /** Failed attempts and withdrawals, newest first. */
  events: PreviewEvent[];
  /** Findings of the latest checks left out of a draft, with the reason. */
  excluded: PreviewExcluded[];
  /** Findings the draft would hold and can't be written for. Empty when the draft can be written. */
  blocking: PreviewBlocking[];
  /** Customer approval packages for this invoice and the current recipient choice (D3a-2), read in the same snapshot. */
  packages: StaffPackages;
  /** Who may be chosen as the latest version's recipient now, bounces included. Null without a version. */
  recipientOptions: RecipientOptions | null;
  /** What stops a package from being prepared, shown before staff press Prepare. */
  prepareProblems: PrepareProblems;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type VersionRow = {
  id: string;
  version_number: number;
  created_at: string;
  template_version: string;
  trigger: string;
  subject: string;
  body: string;
  channel: string;
  recipient_email: string | null;
  portal_url: string | null;
  contact: unknown;
  deadline: unknown;
  facts: unknown;
  original_total: string | null;
  original_total_state: string;
  requested_amount: string | null;
  requested_currency: string;
  amount_state: string;
  amount_reason: string | null;
};

/**
 * The whole preview is read in one REPEATABLE READ READ ONLY transaction, so the status, the version, its
 * child rows, the history and the left-out findings all describe the same moment, whatever is saved
 * meanwhile. READ ONLY also makes the database refuse any write from this path.
 */
export async function readDraftPreview(sql: ReviewSql, customerId: string, invoiceId: string, writer: DraftWriter = DRAFT_WRITER): Promise<DraftPreview | null> {
  if (!UUID.test(customerId) || !UUID.test(invoiceId)) return null;
  await sql.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const preview = await readSnapshot(sql, customerId, invoiceId, writer);
    await sql.query("COMMIT");
    return preview;
  } catch (error) {
    await sql.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function readSnapshot(sql: ReviewSql, customerId: string, invoiceId: string, writer: DraftWriter): Promise<DraftPreview | null> {
  const invoice = await sql.query<{ invoice_number: string }>(`SELECT invoice_number FROM "Invoice" WHERE id = $2 AND customer_id = $1`, [customerId, invoiceId]);
  const found = invoice.rows[0];
  if (found === undefined) return null;

  const state = (await draftStates(sql, customerId, writer)).find((row) => row.invoiceId === invoiceId) ?? null;

  const versions = await sql.query<VersionRow & { change_summary: string }>(
    `SELECT v.id, v.version_number, to_char(v.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
            v.template_version, v.trigger, v.change_summary, v.subject, v.body, v.channel, v.recipient_email, v.portal_url,
            v.contact, v.deadline, v.facts, v.original_total::text AS original_total, v.original_total_state,
            v.requested_amount::text AS requested_amount, v.requested_currency::text AS requested_currency,
            v.amount_state, v.amount_reason
     FROM "DisputeDraftVersion" v
     JOIN "DisputeCommunication" c ON c.id = v.communication_id AND c.customer_id = v.customer_id
     WHERE v.customer_id = $1 AND v.invoice_id = $2 AND c.purpose = 'initial_dispute' AND v.author_type = 'tidemark'
     ORDER BY v.version_number DESC`,
    [customerId, invoiceId],
  );
  const events = await sql.query<{ outcome: string; reason_code: string; detail: string | null; trigger: string; at: string }>(
    `SELECT outcome, reason_code, detail, trigger, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
     FROM "DisputeDraftEvent"
     WHERE customer_id = $1 AND invoice_id = $2 AND outcome IN ('failed', 'withdrawn')
     ORDER BY at DESC, id DESC`,
    [customerId, invoiceId],
  );
  // The findings the latest checks hold for this invoice that a draft leaves out. Read from the same rule
  // every other reader uses; nothing is decided here.
  const basis = await sql.query<{ excluded: unknown; included: unknown }>(
    `SELECT b->'excluded' AS excluded, b->'basis'->'findings' AS included FROM dispute_draft_basis($1::uuid, $2::uuid) AS b`,
    [customerId, invoiceId],
  );
  const listed = [...list(basis.rows[0]?.excluded), ...list(basis.rows[0]?.included)];
  const facts = await sql.query<{ id: string; rule: string; amount: string | null; currency: string }>(
    `SELECT id, rule, disputable_amount::text AS amount, currency::text AS currency FROM "Finding" WHERE customer_id = $1 AND id = ANY($2::uuid[])`,
    [customerId, listed.flatMap((item) => text(item, "finding_id") ?? [])],
  );
  const problems = await printedProblems(sql, customerId, invoiceId);
  const factOf = (item: unknown) => facts.rows.find((row) => row.id === text(item, "finding_id"));
  const problemOf = (item: unknown) => problems.get(text(item, "finding_status_id") ?? "");

  const latest = versions.rows[0];
  const packages = await readStaffPackages(sql, customerId, invoiceId);
  const prepareProblems = await readPrepareProblems(sql, customerId, invoiceId, process.env.DISPUTE_FROM);
  return {
    customerId,
    invoiceId,
    invoiceNumber: found.invoice_number,
    state,
    version: latest === undefined ? null : await readVersion(sql, customerId, latest),
    history: versions.rows.map((row) => ({
      number: row.version_number,
      createdAt: row.created_at,
      trigger: row.trigger,
      summary: row.change_summary,
      templateVersion: row.template_version,
    })),
    events: events.rows.map((row) => ({ outcome: row.outcome, reason: row.reason_code, detail: row.detail, trigger: row.trigger, at: row.at })),
    excluded: list(basis.rows[0]?.excluded).flatMap((item) => {
      const fact = factOf(item);
      const reason = text(item, "reason");
      if (fact === undefined || reason === null) return [];
      return [{ findingId: fact.id, reason, rule: fact.rule, amount: fact.amount, currency: fact.currency, problem: problemOf(item)?.text ?? null }];
    }),
    blocking: list(basis.rows[0]?.included).flatMap((item) => {
      const fact = factOf(item);
      const problem = problemOf(item);
      return fact === undefined || problem === undefined ? [] : [{ findingId: fact.id, rule: fact.rule, ...problem }];
    }),
    packages,
    recipientOptions: latest === undefined ? null : recipientOptions(latest.contact, packages.blockedAddresses),
    prepareProblems,
  };
}

async function readVersion(sql: ReviewSql, customerId: string, row: VersionRow): Promise<PreviewVersion> {
  const findings = await sql.query<{
    finding_id: string;
    finding_status_id: string;
    position: number;
    rule: string;
    status_at_generation: string;
    original_amount: string | null;
    currency: string;
    amount_role: string;
    free_time_basis: string | null;
  }>(
    `SELECT d.finding_id, d.finding_status_id, d.position, d.rule, d.status_at_generation, d.original_amount::text AS original_amount,
            d.currency::text AS currency, d.amount_role, f.free_time_basis
     FROM "DisputeDraftFinding" d
     LEFT JOIN "Finding" f ON f.id = d.finding_id AND f.customer_id = d.customer_id
     WHERE d.customer_id = $1 AND d.version_id = $2 ORDER BY d.position`,
    [customerId, row.id],
  );
  const evidence = await sql.query<{
    finding_status_id: string;
    position: number;
    kind: string;
    invoice_number: string | null;
    page: number | null;
    element_key: string | null;
    source_section: string | null;
    source_page: number | null;
  }>(
    `SELECT e.finding_status_id, e.position, e.kind, i.invoice_number, e.page, e.element_key,
            e.source_section, e.source_page
     FROM "DisputeDraftEvidence" e
     LEFT JOIN "Invoice" i ON i.id = e.source_invoice_id AND i.customer_id = e.customer_id
     WHERE e.customer_id = $1 AND e.version_id = $2
     ORDER BY e.finding_status_id, e.position`,
    [customerId, row.id],
  );
  const attachments = await sql.query<{ document_id: string; role: string; suggested: boolean; reason: string; invoice_number: string; findings: number[] | null }>(
    `SELECT a.document_id, a.role, a.suggested, a.reason, i.invoice_number,
            (SELECT array_agg(f.position ORDER BY f.position)
             FROM "DisputeDraftAttachmentFinding" af
             JOIN "DisputeDraftFinding" f ON f.version_id = af.version_id AND f.finding_status_id = af.finding_status_id
             WHERE af.attachment_id = a.id AND af.customer_id = a.customer_id) AS findings
     FROM "DisputeDraftAttachment" a
     JOIN "Invoice" i ON i.id = a.source_invoice_id AND i.customer_id = a.customer_id
     WHERE a.customer_id = $1 AND a.version_id = $2
     ORDER BY (a.role = 'invoice') DESC, i.invoice_number, a.id`,
    [customerId, row.id],
  );
  const authorization = field(field(row.facts, "authorization"), "required_before_submission");
  return {
    id: row.id,
    number: row.version_number,
    createdAt: row.created_at,
    templateVersion: row.template_version,
    trigger: row.trigger,
    subject: row.subject,
    body: row.body,
    contact: contactOf(row),
    deadline: deadlineOf(row.deadline),
    originalTotal: row.original_total,
    originalTotalState: row.original_total_state,
    requestedAmount: row.requested_amount,
    currency: row.requested_currency,
    amountState: row.amount_state,
    amountReason: row.amount_reason,
    calculation: calculationOf(row, [...new Set(evidence.rows.flatMap((item) => (item.kind === "related_invoice" && item.invoice_number !== null ? [item.invoice_number] : [])))]),
    authorizationRequired: authorization === true,
    findings: findings.rows.map((finding) => ({
      findingId: finding.finding_id,
      findingStatusId: finding.finding_status_id,
      position: finding.position,
      rule: finding.rule,
      status: finding.status_at_generation,
      amount: finding.original_amount,
      currency: finding.currency,
      role: finding.amount_role,
      printedFreeTime: finding.free_time_basis === "printed",
    })),
    evidence: evidence.rows.map((item) => ({
      findingStatusId: item.finding_status_id,
      position: item.position,
      kind: item.kind,
      invoiceNumber: item.invoice_number,
      page: item.page,
      elementKey: item.element_key,
      section: item.source_section,
      sectionPage: item.source_page,
    })),
    attachments: attachments.rows.map((item) => ({
      documentId: item.document_id,
      role: item.role,
      suggested: item.suggested,
      reason: item.reason,
      invoiceNumber: item.invoice_number,
      findings: item.findings ?? [],
    })),
  };
}

/** The contact as the version stored it. The recipient comes from the version's own columns. */
function contactOf(row: VersionRow): PreviewContact {
  const contact = row.contact;
  const chosenId = text(contact, "contact_id");
  const candidates = list(field(contact, "candidates")).map((item) => ({ id: text(item, "id"), view: candidateOf(item) }));
  const element = field(contact, "invoice_element");
  const page = field(element, "page");
  return {
    channel: row.channel,
    recipientEmail: row.recipient_email,
    portalUrl: row.portal_url,
    source: text(contact, "source") ?? "none",
    invoiceContact: text(contact, "invoice_contact") ?? "none",
    invoiceEmails: strings(field(contact, "invoice_emails")),
    invoiceInstructions: text(contact, "invoice_instructions"),
    invoicePage: typeof page === "number" ? page : null,
    instructionsLink: text(field(contact, "instructions_link"), "text"),
    needsConfirmation: field(contact, "needs_confirmation") === true,
    notes: strings(field(contact, "notes")),
    routing: routingOf(contact),
    chosen: candidates.find((item) => chosenId !== null && item.id === chosenId)?.view ?? null,
    others: candidates.filter((item) => chosenId === null || item.id !== chosenId).map((item) => item.view),
  };
}

function candidateOf(item: unknown): PreviewCandidate {
  return {
    ...routingCandidate(item),
    id: text(item, "id"),
    verifiedAt: text(item, "verified_at"),
    verifiedBy: text(item, "verified_by_name"),
    sourceRef: text(item, "source_ref"),
  };
}

/** The calculation the draft was stored with. It is shown to staff and is never part of the email. */
function calculationOf(row: VersionRow, earlier: readonly string[]): string | null {
  const stored = field(row.facts, "calculation");
  if (row.requested_amount === null || text(stored, "findings_added_up") === null) return null;
  const parts: CountedParts = {
    free_time: text(stored, "free_time"),
    overlap_days: dayAmountsFromStore(field(stored, "overlap_days")) ?? [],
    line_findings: text(stored, "line_findings") ?? "0.00",
    used_line_findings: field(stored, "used_line_findings") === true,
    total_mismatch: text(stored, "total_mismatch") ?? "0.00",
  };
  return calculationText(parts, row.requested_amount, earlier);
}

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return (value as Record<string, unknown>)[key];
}

function text(value: unknown, key: string): string | null {
  const found = field(value, key);
  return typeof found === "string" && found.trim() !== "" ? found : null;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function strings(value: unknown): string[] {
  return list(value).filter((item): item is string => typeof item === "string");
}
