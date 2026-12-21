import type { ReadStatus } from "./read-status";
import type { ReviewSql } from "./review-data";

/**
 * Staff side of the public sample audit (E3a). Reads only, except processSample and declineSample, which call
 * the database's own functions (one decision per submission, recorded there).
 *
 *   waiting     received, no staff decision yet
 *   processing  accepted: its prospect is reading and reviewing the files (until day 30)
 *   declined    staff declined it
 *   expired     accepted, and its 30 days have passed (its prospect and files are then deleted by the purge)
 *   rejected    every file failed the upload check
 *
 * Unfinished uploads (open or finalizing) are not staff work and are not listed.
 */
export type SampleStage = "waiting" | "processing" | "declined" | "expired" | "rejected";

export type SampleRow = {
  id: string;
  /** Null once a converted customer's submission details are deleted at 12 months. */
  company: string | null;
  contactName: string | null;
  email: string | null;
  receivedAt: string;
  filesPassed: number;
  filesRejected: number;
  notifyStatus: string;
  stage: SampleStage;
  customerId: string | null;
  /** When the purge deleted the files and the data read from them (day 30). Null until then. */
  filesDeletedAt: string | null;
  /** When a converted customer's submission details were deleted (12 months). Null until then. */
  detailsDeletedAt: string | null;
};

export type SampleFileRow = {
  id: string;
  position: number;
  /** Null once the submission details are deleted at 12 months. */
  fileName: string | null;
  byteSize: number | null;
  /** passed or rejected at the form. */
  check: string;
  checkReason: string | null;
  /** The worker's read of a passed file once processing started: queued, accepted or rejected. Null before. */
  read: string | null;
  readReason: string | null;
  documentId?: string | null;
  /** Where the read stands, for an accepted file with no invoice yet (readSampleReads). Absent once it has one. */
  status?: ReadStatus;
};

export type SampleMatch = {
  id: string;
  company: string | null;
  email: string | null;
  receivedAt: string | null;
  createdAt: string;
  history: string;
  by: string[];
};

export type SampleMatches = {
  personalEmail: boolean;
  domain: string | null;
  submissions: SampleMatch[];
  customers: { id: string; name: string; by: string[] }[];
  /**
   * The database's hash of these warnings. The decision form sends it back, and the database refuses the
   * decision when the warnings are no longer the ones this page showed.
   */
  seen: string;
};

export type SampleDetail = SampleRow & {
  statementVersion: string;
  files: SampleFileRow[];
  /** noteDeleted: the day-30 purge cleared the note (the reason stays). */
  decision: { decision: string; reason: string | null; note: string | null; noteDeleted: boolean; by: string; at: string } | null;
  deadlines: { processBy: string; exportBy: string; expiresAt: string } | null;
  matches: SampleMatches;
  /** The prospect's sample report and its private links (E3b-1a). Null before the sample was accepted. */
  report: SampleReportShare | null;
  /** Requests to make the prospect a customer (E3b-1b), newest first. Empty before the sample was accepted. */
  conversions: SampleConversionRow[];
};

/** One "Make customer" request and how far its copy has got. */
export type SampleConversionRow = {
  id: string;
  state: "queued" | "copying" | "done" | "failed" | "cancelled";
  displayName: string;
  configId: string;
  agreement: string;
  requestedBy: string;
  requestedAt: string;
  attempts: number;
  error: string | null;
  endedBy: string | null;
  finishedAt: string | null;
  movedAt: string | null;
  files: number;
  staged: number;
  moved: number;
  missing: number;
  /** The worker holds it right now: it cannot be cancelled until the lease ends. */
  holding: boolean;
};

/** A private link to the prospect's report. The token is shown once when it is made and never stored. */
export type SampleReportLinkRow = {
  id: string;
  reportNumber: string;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  sentBy: string | null;
  sentAt: string | null;
  revokedBy: string | null;
  revokedAt: string | null;
  revokeReason: string | null;
  opens: number;
  firstOpen: string | null;
  live: boolean;
};

export type SampleReportShare = {
  /** The latest report built for the prospect, if any. */
  latest: { id: string; number: string; createdAt: string } | null;
  links: SampleReportLinkRow[];
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const LIST_SQL = `
  SELECT s.id, s.company, s.contact_name, s.email, s.finalized_at, s.notify_status, s.status, s.redacted_at,
         d.decision, p.customer_id,
         (SELECT g.purged_at FROM "SamplePurge" g WHERE g.submission_id = s.id AND g.stage = 'day30') AS files_deleted_at,
         CASE WHEN p.customer_id IS NULL THEN NULL ELSE sample_prospect_state(p.customer_id) END AS prospect_state,
         (SELECT count(*)::int FROM "SampleFile" f WHERE f.submission_id = s.id AND f.state = 'passed') AS passed,
         (SELECT count(*)::int FROM "SampleFile" f WHERE f.submission_id = s.id AND f.state = 'rejected') AS rejected
  FROM "SampleSubmission" s
  LEFT JOIN "SampleDecision" d ON d.submission_id = s.id
  LEFT JOIN "SampleProspect" p ON p.submission_id = s.id
  WHERE s.status IN ('received', 'rejected')`;

type ListRow = {
  id: string;
  company: string | null;
  contact_name: string | null;
  email: string | null;
  finalized_at: Date;
  notify_status: string;
  status: string;
  redacted_at: Date | null;
  files_deleted_at: Date | null;
  decision: string | null;
  customer_id: string | null;
  prospect_state: string | null;
  passed: number;
  rejected: number;
};

/** Every received or rejected submission, newest first. */
export async function readSampleList(sql: ReviewSql): Promise<SampleRow[]> {
  const rows = await sql.query<ListRow>(`${LIST_SQL} ORDER BY s.finalized_at DESC, s.id`);
  return rows.rows.map(rowOf);
}

export async function readSampleDetail(sql: ReviewSql, id: string): Promise<SampleDetail | null> {
  if (!UUID.test(id)) return null;
  const found = await sql.query<ListRow & { statement_version: string }>(
    `SELECT q.*, s2.statement_version FROM (${LIST_SQL} AND s.id = $1::uuid) q
     JOIN "SampleSubmission" s2 ON s2.id = q.id`,
    [id],
  );
  const head = found.rows[0];
  if (head === undefined) return null;
  const files = await sql.query<{
    id: string;
    position: number;
    file_name: string | null;
    byte_size: number | null;
    state: string;
    reason: string | null;
    read: string | null;
    read_reason: string | null;
    document_id: string | null;
  }>(
    `SELECT f.id, f.position, f.file_name, f.byte_size, f.state, f.reason, i.state AS read, i.reason AS read_reason, i.document_id
     FROM "SampleFile" f
     LEFT JOIN "SampleIntake" i ON i.file_id = f.id
     WHERE f.submission_id = $1::uuid AND f.state IN ('passed', 'rejected')
     ORDER BY f.position`,
    [id],
  );
  const decision = await sql.query<{ decision: string; reason: string | null; note: string | null; note_deleted: boolean; decided_by_name: string; decided_at: Date }>(
    `SELECT decision, reason, note, note_deleted_at IS NOT NULL AS note_deleted, decided_by_name, decided_at
     FROM "SampleDecision" WHERE submission_id = $1::uuid`,
    [id],
  );
  // One statement, so the warnings and their hash are read from the same snapshot.
  const extra = await sql.query<{ deadlines: Record<string, string> | null; matches: RawMatches; seen: string | null }>(
    `SELECT sample_deadlines($1::uuid) AS deadlines, staff_sample_matches($1::uuid) AS matches,
            staff_sample_matches_seen($1::uuid) AS seen`,
    [id],
  );
  const made = decision.rows[0];
  const deadlines = extra.rows[0]?.deadlines ?? null;
  return {
    ...rowOf(head),
    statementVersion: head.statement_version,
    files: files.rows.map((file) => ({
      id: file.id,
      position: file.position,
      fileName: file.file_name,
      byteSize: file.byte_size,
      check: file.state,
      checkReason: file.reason,
      read: file.read,
      readReason: file.read_reason,
      documentId: file.document_id,
    })),
    decision:
      made === undefined
        ? null
        : {
            decision: made.decision,
            reason: made.reason,
            note: made.note,
            noteDeleted: made.note_deleted,
            by: made.decided_by_name,
            at: made.decided_at.toISOString(),
          },
    deadlines:
      deadlines === null || typeof deadlines.process_by !== "string"
        ? null
        : { processBy: String(deadlines.process_by), exportBy: String(deadlines.export_by), expiresAt: String(deadlines.expires_at) },
    matches: matchesOf(extra.rows[0]?.matches, extra.rows[0]?.seen ?? ""),
    report: head.customer_id === null || head.prospect_state === "expired" ? null : await readReportShare(sql, head.customer_id, id),
    conversions: head.customer_id === null ? [] : await readConversions(sql, id),
  };
}

async function readConversions(sql: ReviewSql, submissionId: string): Promise<SampleConversionRow[]> {
  const rows = await sql.query<{
    id: string;
    state: SampleConversionRow["state"];
    display_name: string;
    config_id: string;
    agreement: string;
    requested_by_name: string;
    requested_at: Date;
    attempts: number;
    error: string | null;
    ended_by_name: string | null;
    finished_at: Date | null;
    moved_at: Date | null;
    files: number;
    staged: number;
    moved: number;
    missing: number;
    holding: boolean;
  }>(`SELECT * FROM staff_sample_conversions($1::uuid)`, [submissionId]);
  return rows.rows.map((row) => ({
    id: row.id,
    state: row.state,
    displayName: row.display_name,
    configId: row.config_id,
    agreement: row.agreement,
    requestedBy: row.requested_by_name,
    requestedAt: row.requested_at.toISOString(),
    attempts: row.attempts,
    error: row.error,
    endedBy: row.ended_by_name,
    finishedAt: row.finished_at?.toISOString() ?? null,
    movedAt: row.moved_at?.toISOString() ?? null,
    files: row.files,
    staged: row.staged,
    moved: row.moved,
    missing: row.missing,
    holding: row.holding === true,
  }));
}

/**
 * "Make customer": staff name the customer, its config id and where the agreement is recorded, and confirm the
 * prospect agreed. The database checks the day-26 cutoff, that nothing is still running, and the config id.
 */
export async function requestConversion(
  sql: ReviewSql,
  input: { submissionId: string; reviewerSub: string; actor: string; displayName: string; configId: string; agreement: string; agreed: boolean },
): Promise<SampleWrite> {
  if (!UUID.test(input.submissionId)) return { ok: false, message: "That sample audit request was not found." };
  try {
    await sql.query(`SELECT staff_sample_convert($1::uuid, $2, $3, $4, $5, $6, $7)`, [
      input.submissionId,
      input.reviewerSub,
      input.actor,
      input.displayName,
      input.configId.trim(),
      input.agreement,
      input.agreed,
    ]);
    return { ok: true, customerId: null };
  } catch (error) {
    return { ok: false, message: plainMessage(error) };
  }
}

/** Cancel a conversion that has not finished, or retry a failed one. */
export async function updateConversion(
  sql: ReviewSql,
  input: { conversionId: string; step: "cancel" | "retry"; reviewerSub: string; actor: string },
): Promise<SampleWrite> {
  if (!UUID.test(input.conversionId)) return { ok: false, message: "That conversion was not found." };
  const fn = input.step === "cancel" ? "staff_sample_conversion_cancel" : "staff_sample_conversion_retry";
  try {
    await sql.query(`SELECT ${fn}($1::uuid, $2, $3)`, [input.conversionId, input.reviewerSub, input.actor]);
    return { ok: true, customerId: null };
  } catch (error) {
    return { ok: false, message: plainMessage(error) };
  }
}

async function readReportShare(sql: ReviewSql, customerId: string, submissionId: string): Promise<SampleReportShare> {
  const latest = await sql.query<{ id: string; report_number: string; created_at: Date }>(
    `SELECT id, report_number, created_at FROM "ReportExport" WHERE customer_id = $1::uuid ORDER BY created_at DESC, sequence DESC LIMIT 1`,
    [customerId],
  );
  const links = await sql.query<{
    id: string;
    report_number: string;
    created_by_name: string;
    created_at: Date;
    expires_at: Date;
    sent_by_name: string | null;
    sent_at: Date | null;
    revoked_by_name: string | null;
    revoked_at: Date | null;
    revoke_reason: string | null;
    opens: number;
    first_open: Date | null;
    live: boolean;
  }>(`SELECT * FROM staff_sample_report_links($1::uuid)`, [submissionId]);
  const row = latest.rows[0];
  return {
    latest: row === undefined ? null : { id: row.id, number: row.report_number, createdAt: row.created_at.toISOString() },
    links: links.rows.map((link) => ({
      id: link.id,
      reportNumber: link.report_number,
      createdBy: link.created_by_name,
      createdAt: link.created_at.toISOString(),
      expiresAt: link.expires_at.toISOString(),
      sentBy: link.sent_by_name,
      sentAt: link.sent_at?.toISOString() ?? null,
      revokedBy: link.revoked_by_name,
      revokedAt: link.revoked_at?.toISOString() ?? null,
      revokeReason: link.revoke_reason,
      opens: link.opens,
      firstOpen: link.first_open?.toISOString() ?? null,
      live: link.live === true,
    })),
  };
}

/**
 * The portal origin a private link points at: PORTAL_URL, the same value the public site uses. Null unless it is
 * a plain https URL (http is allowed for a local development server only).
 */
export function portalOrigin(env: Record<string, string | undefined> = process.env): string | null {
  const value = env.PORTAL_URL;
  if (value === undefined || !URL.canParse(value)) return null;
  const url = new URL(value);
  const local = env.NODE_ENV === "development" && url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
  if ((url.protocol !== "https:" && !local) || url.username !== "" || url.password !== "") return null;
  return url.origin;
}

/** The link staff send: the token is in the fragment, so the browser never sends it to a server or a log. */
export function sampleReportUrl(origin: string, token: string): string {
  return `${origin}/sample-report#${token}`;
}

export type SampleLinkMade = { ok: true; url: string } | { ok: false; message: string };

/**
 * A new private link to the prospect's latest report. The token is 32 random bytes; only its sha256 goes to the
 * database. The URL is returned once, to be copied, and is not kept anywhere.
 */
export async function createSampleReportLink(
  sql: ReviewSql,
  input: { submissionId: string; reviewerSub: string; actor: string; recipient: string; origin: string | null },
  // Web Crypto, not node:crypto: this module is also imported by client components (for its labels).
  newToken: () => string = () => Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
): Promise<SampleLinkMade> {
  if (!UUID.test(input.submissionId)) return { ok: false, message: "That sample audit request was not found." };
  if (input.origin === null) return { ok: false, message: "PORTAL_URL is not set, so a link cannot be made." };
  const token = newToken();
  const tokenHash = Buffer.from(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  try {
    await sql.query(`SELECT staff_sample_report_link($1::uuid, $2, $3, $4, $5::bytea)`, [
      input.submissionId,
      input.reviewerSub,
      input.actor,
      input.recipient,
      tokenHash,
    ]);
  } catch (error) {
    return { ok: false, message: plainMessage(error) };
  }
  return { ok: true, url: sampleReportUrl(input.origin, token) };
}

/** Mark sent (the staff attestation that they sent it to the requester's email) or Revoke. */
export async function updateSampleReportLink(
  sql: ReviewSql,
  input: { linkId: string; step: "sent" | "revoke"; reviewerSub: string; actor: string },
): Promise<SampleWrite> {
  if (!UUID.test(input.linkId)) return { ok: false, message: "That link was not found." };
  const fn = input.step === "sent" ? "staff_sample_report_link_sent" : "staff_sample_report_link_revoke";
  try {
    await sql.query(`SELECT ${fn}($1::uuid, $2, $3)`, [input.linkId, input.reviewerSub, input.actor]);
    return { ok: true, customerId: null };
  } catch (error) {
    return { ok: false, message: plainMessage(error) };
  }
}

export type SampleWrite = { ok: true; customerId: string | null } | { ok: false; message: string };

export const DECLINE_REASONS = [
  { value: "repeat", label: "Repeat request" },
  { value: "not_a_fit", label: "Not a fit" },
  { value: "other", label: "Other" },
] as const;

/** Accept & process: records the decision and starts reading the files, in one database call. */
export async function processSample(
  sql: ReviewSql,
  input: { submissionId: string; reviewerSub: string; actor: string; note: string; seen: string },
): Promise<SampleWrite> {
  if (!UUID.test(input.submissionId)) return { ok: false, message: "That sample audit request was not found." };
  try {
    const result = await sql.query<{ customer: string }>(`SELECT staff_sample_process($1::uuid, $2, $3, $4, $5) AS customer`, [
      input.submissionId,
      input.reviewerSub,
      input.actor,
      input.note.trim() === "" ? null : input.note,
      input.seen,
    ]);
    return { ok: true, customerId: result.rows[0]?.customer ?? null };
  } catch (error) {
    return { ok: false, message: plainMessage(error) };
  }
}

export async function declineSample(
  sql: ReviewSql,
  input: { submissionId: string; reviewerSub: string; actor: string; reason: string; note: string; seen: string },
): Promise<SampleWrite> {
  if (!UUID.test(input.submissionId)) return { ok: false, message: "That sample audit request was not found." };
  try {
    await sql.query(`SELECT staff_sample_decline($1::uuid, $2, $3, $4, $5, $6)`, [
      input.submissionId,
      input.reviewerSub,
      input.actor,
      input.reason,
      input.note.trim() === "" ? null : input.note,
      input.seen,
    ]);
    return { ok: true, customerId: null };
  } catch (error) {
    return { ok: false, message: plainMessage(error) };
  }
}

/**
 * The earliest sample deletion not yet done (day 30 or 12 months): the purge deadline the activation checklist
 * tracks. Null when nothing is waiting to be deleted. The page calls it overdue a day after it passes.
 */
export async function readPurgeDeadline(sql: ReviewSql): Promise<string | null> {
  const row = await sql.query<{ deadline: Date | null }>(`SELECT sample_purge_deadline() AS deadline`);
  const deadline = row.rows[0]?.deadline ?? null;
  return deadline === null ? null : deadline.toISOString();
}

/** Messages the database functions raise are written for staff; anything else is not shown. */
function plainMessage(error: unknown): string {
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  if (["22023", "55000", "P0002"].includes(code) && error instanceof Error) return error.message;
  return "That did not save. Try again.";
}

function rowOf(row: ListRow): SampleRow {
  return {
    id: row.id,
    company: row.company,
    contactName: row.contact_name,
    email: row.email,
    receivedAt: row.finalized_at.toISOString(),
    filesPassed: row.passed,
    filesRejected: row.rejected,
    notifyStatus: row.notify_status,
    stage: stageOf(row),
    customerId: row.customer_id,
    filesDeletedAt: row.files_deleted_at === null ? null : row.files_deleted_at.toISOString(),
    detailsDeletedAt: row.redacted_at === null ? null : row.redacted_at.toISOString(),
  };
}

function stageOf(row: ListRow): SampleStage {
  if (row.status === "rejected") return "rejected";
  if (row.decision === "declined") return "declined";
  // After day 30 the purge deletes the prospect: no state is left, and the purge record says it expired.
  if (row.decision === "accepted") return row.prospect_state === "expired" || (row.customer_id === null && row.files_deleted_at !== null) ? "expired" : "processing";
  return "waiting";
}

type RawMatches = {
  personal_email?: boolean;
  domain?: string | null;
  submissions?: { id: string; company: string | null; email: string | null; received_at: string | null; created_at: string; history: string; by: string[] }[];
  customers?: { id: string; name: string; by: string[] }[];
};

function matchesOf(raw: RawMatches | undefined, seen: string): SampleMatches {
  return {
    personalEmail: raw?.personal_email === true,
    domain: raw?.domain ?? null,
    submissions: (raw?.submissions ?? []).map((item) => ({
      id: item.id,
      company: item.company,
      email: item.email,
      receivedAt: item.received_at,
      createdAt: item.created_at,
      history: item.history,
      by: item.by,
    })),
    customers: raw?.customers ?? [],
    seen,
  };
}

const ET = "America/New_York";

/** The calendar day in Eastern time, as yyyy-mm-dd. */
function easternDay(at: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: ET, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

/**
 * Business days (Monday to Friday, Eastern time, no holidays) from the day after receipt through today.
 * A request received on Friday evening is on business day 1 on Monday.
 */
export function businessDaysSince(receivedAt: string, now: Date = new Date()): number {
  let day = new Date(`${easternDay(new Date(receivedAt))}T12:00:00Z`);
  const today = easternDay(now);
  let count = 0;
  for (let guard = 0; guard < 400 && easternDay(day) < today; guard += 1) {
    day = new Date(day.getTime() + 86_400_000);
    const weekday = day.getUTCDay();
    if (weekday !== 0 && weekday !== 6) count += 1;
  }
  return count;
}

/**
 * Staff decide within 3 business days, counting the day received as day 1 (or the next business day when it
 * came in on a weekend). "Day 1 of 3", "Day 2 of 3", "Due today", then "1 day over".
 */
export function ageLabel(receivedAt: string, now: Date = new Date()): string {
  const received = new Date(receivedAt);
  const weekend = [0, 6].includes(new Date(`${easternDay(received)}T12:00:00Z`).getUTCDay());
  const day = businessDaysSince(receivedAt, now) + (weekend ? 0 : 1);
  if (day < 1) return "Day 1 of 3";
  if (day < 3) return `Day ${day} of 3`;
  if (day === 3) return "Due today";
  const over = day - 3;
  return over === 1 ? "1 day over" : `${over} days over`;
}

export const STAGE_LABELS: Record<SampleStage, string> = {
  waiting: "Waiting for a decision",
  processing: "Processing",
  declined: "Declined",
  expired: "Expired",
  rejected: "No usable files",
};

export const HISTORY_LABELS: Record<string, string> = {
  converted: "became a customer",
  in_progress: "accepted, still in progress",
  expired: "accepted, expired without converting",
  declined: "declined",
  rejected: "no usable files",
  abandoned: "never finished sending",
  unfinished: "still sending",
  waiting: "waiting for a decision",
};

/** A day after the earliest deletion passes, it is overdue: the worker's hourly purge is not running. */
export function purgeOverdue(deadline: string | null, now: Date = new Date()): boolean {
  return deadline !== null && new Date(deadline).getTime() + 86_400_000 < now.getTime();
}

/** What the page shows in place of details the 12-month deletion removed. */
export const DETAILS_DELETED = "Deleted after 12 months";

/**
 * The config id the "Make customer" form starts with, from the company name: lower case, letters, digits and
 * underscores, starting with a letter, at most 63 characters. Staff can change it. "" when nothing usable is left.
 */
export function configIdFromName(name: string): string {
  const id = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^[^a-z]+/, "")
    .replace(/_+$/, "")
    .slice(0, 63)
    .replace(/_+$/, "");
  return id.length >= 2 ? id : "";
}
