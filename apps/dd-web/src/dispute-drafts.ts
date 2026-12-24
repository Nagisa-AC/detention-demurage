import { recipientState, type RoutingCandidate } from "./contact-routing";
import {
  buildDisputeDraft,
  dayAmountsFromStore,
  DISPUTE_TEMPLATE_VERSION,
  DISPUTE_TEMPLATE_VERSIONS,
  type DisputeDraftInput,
  type DraftContract,
  type DraftElement,
  type DraftFinding,
  type DraftInvoice,
  type DraftLine,
} from "dd-core";
import { heldAmount, type HeldAmount } from "./amount-holds";
import type { ReviewSql } from "./review-data";

/**
 * Writes dispute email drafts (D1b). One invoice at a time:
 *
 *   1. read dispute_draft_basis() and the reviewed rows in one read-only snapshot,
 *   2. build the text with dd-core's fixed templates (buildDisputeDraft, which calls counted() for money),
 *   3. hand it to store_dispute_draft_version() with the basis hash it was built from.
 *
 * The database is the only writer and checks everything again under its locks. If the inputs moved between
 * the read and the store, the invoice is read and built once more; a second miss is recorded as a failure and
 * left for the next trigger or `pnpm disputes reconcile`.
 *
 * Nothing here runs inside a staff action's transaction. A failure is recorded on the invoice and never
 * undoes a publish, a finding step or a contact change.
 */

/** The most invoices one call works on. Callers with more pass the rest in a later call. */
export const DISPUTE_BATCH = 25;

export type DraftTrigger = "publish" | "finding_status" | "contact" | "staff_retry" | "reconcile";

export type DraftOutcome =
  /** A new version was stored. */
  | "created"
  /** The stored version already matches the inputs and this template. Nothing was written. */
  | "unchanged"
  /** The invoice has a stored version and no eligible finding now. Recorded once. */
  | "withdrawn"
  /** Nothing to write: no eligible finding and no stored version. */
  | "not_eligible"
  /** The latest checks can't be used yet (not published, stale, failed). The next publish tries again. */
  | "waiting"
  /** The latest version was written by a newer app's template. This app never writes over it. */
  | "newer_template"
  | "failed";

export type DraftResult = { invoiceId: string; outcome: DraftOutcome; reason: string | null; detail: string | null };

export type GenerateResult = { results: DraftResult[]; /** Invoices past the batch limit, not looked at. */ deferred: string[] };

/**
 * The template this app writes with. Everything that reads or writes a draft takes it from here, so a deploy
 * with a new template version changes all of them together. Tests pass their own to stand in for a later build.
 */
export type DraftWriter = {
  templateVersion: string;
  /** Every version this build knows, oldest first. A stored version outside the list came from a newer build. */
  knownVersions: readonly string[];
  build: typeof buildDisputeDraft;
};

export const DRAFT_WRITER: DraftWriter = {
  templateVersion: DISPUTE_TEMPLATE_VERSION,
  knownVersions: DISPUTE_TEMPLATE_VERSIONS,
  build: buildDisputeDraft,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Run-level reasons. dispute_draft_status shows a stored version as stale for these; nothing is withdrawn. */
const WAITING: ReadonlySet<string> = new Set(["no_checks", "checks_failed", "checks_not_money_v1", "checks_stale", "checks_not_published"]);
const CHANGED_DETAIL = "The invoice or its findings changed while the draft was being written.";
const ERROR_DETAIL = "The draft could not be written.";

type BasisFinding = { finding_status_id: string; finding_id: string };
type Basis = {
  invoice: { id: string; currency: string; party_id: string };
  run: { id: string; disputable: string | null };
  findings: BasisFinding[];
  contract_versions: { id: string }[];
  /** D3a-1. Absent in a basis written before the migration; never read from one. */
  representation?: { legal_name_id: string | null; authorization_id: string | null };
};
type BasisResult = { eligible: boolean; reason: string | null; basis?: Basis; sha256?: string };
type LatestVersion = { id: string; template_version: string; basis_sha256: string; created_at: string };
type LatestEvent = { outcome: string; reason_code: string; detail: string | null; basis_sha256: string | null; at: string };
type Stored = { outcome: "created" | "unchanged" | "inputs_changed" | "not_eligible"; reason?: string; basis_sha256?: string };

type Read =
  | { eligible: false; reason: string; latest: LatestVersion | null }
  | { eligible: true; sha: string; latest: LatestVersion | null; event: LatestEvent | null; input: DisputeDraftInput };

/**
 * Generates for the given invoices, at most DISPUTE_BATCH of them. Each invoice stands alone: an error on
 * one is recorded on it and the rest carry on.
 */
export async function generateDisputeDrafts(
  sql: ReviewSql,
  args: { customerId: string; invoiceIds: readonly string[]; trigger: DraftTrigger; actor: string },
  writer: DraftWriter = DRAFT_WRITER,
): Promise<GenerateResult> {
  if (!UUID.test(args.customerId)) return { results: [], deferred: [] };
  // A sample audit prospect, or a converted customer still waiting for its signed authorization, gets no
  // dispute letters. The database refuses them too; this keeps that refusal from being recorded as a failure.
  if (!(await customerMayDispute(sql, args.customerId))) return { results: [], deferred: [] };
  const ids = [...new Set(args.invoiceIds)].filter((id) => UUID.test(id));
  const results: DraftResult[] = [];
  for (const invoiceId of ids.slice(0, DISPUTE_BATCH)) {
    try {
      results.push(await generateOne(sql, args.customerId, invoiceId, args.trigger, args.actor, writer));
    } catch {
      // The message of an unexpected error is not stored: it could hold anything.
      results.push(await recordFailure(sql, args, invoiceId, "generation_error", ERROR_DETAIL, null, null).catch(() => failed(invoiceId, "generation_error", ERROR_DETAIL)));
    }
  }
  return { results, deferred: ids.slice(DISPUTE_BATCH) };
}

/**
 * The customer's invoices whose draft needs work now: no draft yet, a draft whose inputs or template changed,
 * a failed attempt, or a stored draft to withdraw. Reads only.
 */
export async function draftCandidates(sql: ReviewSql, customerId: string, writer: DraftWriter = DRAFT_WRITER): Promise<string[]> {
  if (!UUID.test(customerId) || !(await customerMayDispute(sql, customerId))) return [];
  const rows = await draftStates(sql, customerId, writer);
  return rows.filter((row) => row.work).map((row) => row.invoiceId);
}

/** customer_may_dispute(): not a prospect, and the latest settings carry a signed authorization. NULL fails closed. */
export async function customerMayDispute(sql: ReviewSql, customerId: string): Promise<boolean> {
  const row = await sql.query<{ ok: boolean | null }>(`SELECT customer_may_dispute($1::uuid) AS ok`, [customerId]);
  return row.rows[0]?.ok === true;
}

export type DraftState = {
  invoiceId: string;
  invoiceNumber: string;
  /** available, awaiting, stale, failed or none, from dispute_draft_status for this app's template. */
  state: string;
  reason: string | null;
  detail: string | null;
  versionId: string | null;
  /**
   * The latest attempt for the inputs as they are now failed. Set even when the status reads stale (an
   * older draft exists, for an earlier template or earlier inputs), so a failed regeneration is never hidden
   * behind the older draft.
   */
  failure: { reason: string; detail: string | null; at: string } | null;
  /** The stored draft was written by a newer build's template. This build shows it as such and never writes over it. */
  newerTemplate: boolean;
  /** Generation has something to do for this invoice. */
  work: boolean;
  /**
   * The draft is current (its email text is ready) and its stored contact has no recipient: a person must
   * confirm one, or nothing on file fits. E7 shows why and the candidates; choosing comes with sending (D3).
   * Null when the recipient is set, and for every draft that is not current: out of date, failed, withdrawn,
   * waiting or written by a newer version. Those are listed for what they are, and are written again first.
   */
  recipient: { kind: "confirm" | "missing"; why: string; candidates: RoutingCandidate[] } | null;
  /** Why no amount can be requested (reason amount_held), and the dispute deadline. Null when nothing holds it. */
  held: HeldAmount | null;
};

/**
 * One row per invoice that has, or should have, a draft: every invoice with a validated or approved finding
 * status, and every invoice with a stored draft. Reads only; opening the list writes nothing.
 */
export async function draftStates(sql: ReviewSql, customerId: string, writer: DraftWriter = DRAFT_WRITER): Promise<DraftState[]> {
  if (!UUID.test(customerId)) return [];
  const rows = await sql.query<{
    id: string;
    invoice_number: string;
    status: { state: string; reason: string | null; detail?: string | null; version_id: string | null; basis_sha256?: string | null };
    template: string | null;
    contact: unknown;
    event: LatestEvent | null;
    currency: string;
    held: { holds?: unknown; deadline?: unknown } | null;
  }>(
    `WITH wanted AS (
       SELECT s.invoice_id FROM "FindingStatus" s
       WHERE s.customer_id = $1 AND s.status IN ('validated', 'approved') AND s.invoice_id IS NOT NULL
       UNION
       SELECT v.invoice_id FROM "DisputeDraftVersion" v WHERE v.customer_id = $1
     )
     SELECT i.id, i.invoice_number, i.currency::text AS currency, s.status,
            CASE WHEN s.status->>'reason' = 'amount_held' THEN dispute_draft_basis(i.customer_id, i.id) END AS held,
            (SELECT v.template_version
             FROM "DisputeDraftVersion" v
             JOIN "DisputeCommunication" c ON c.id = v.communication_id
             WHERE v.customer_id = i.customer_id AND v.invoice_id = i.id AND c.purpose = 'initial_dispute' AND v.author_type = 'tidemark'
             ORDER BY v.version_number DESC LIMIT 1) AS template,
            (SELECT v.contact
             FROM "DisputeDraftVersion" v
             JOIN "DisputeCommunication" c ON c.id = v.communication_id
             WHERE v.customer_id = i.customer_id AND v.invoice_id = i.id AND c.purpose = 'initial_dispute' AND v.author_type = 'tidemark'
             ORDER BY v.version_number DESC LIMIT 1) AS contact,
            (SELECT jsonb_build_object('outcome', e.outcome, 'reason_code', e.reason_code, 'detail', e.detail,
                                       'basis_sha256', e.basis_sha256,
                                       'at', to_char(e.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
             FROM "DisputeDraftEvent" e
             WHERE e.customer_id = i.customer_id AND e.invoice_id = i.id
             ORDER BY e.at DESC, e.id DESC LIMIT 1) AS event
     FROM "Invoice" i
     JOIN wanted w ON w.invoice_id = i.id
     CROSS JOIN LATERAL (SELECT dispute_draft_status(i.customer_id, i.id, $2) AS status) s
     WHERE i.customer_id = $1
     ORDER BY i.invoice_number, i.id`,
    [customerId, writer.templateVersion],
  );
  return rows.rows.map((row) => {
    const stored = recipientState(row.contact);
    const { state, reason } = row.status;
    const sha = row.status.basis_sha256 ?? null;
    const event = row.event;
    // A failure counts while it is the latest event and was for the inputs as they are now. A version stored
    // after it would be the latest event itself, so this never shows a failure that was since put right.
    const failure =
      event !== null && event.outcome === "failed" && sha !== null && (event.basis_sha256 === sha || event.basis_sha256 === null)
        ? { reason: event.reason_code, detail: event.detail, at: event.at }
        : null;
    const hasVersion = row.status.version_id !== null;
    const waiting = reason !== null && WAITING.has(reason);
    const withdraw = state === "none" && hasVersion && !(event !== null && event.outcome === "withdrawn" && event.reason_code === reason);
    const newerTemplate = row.template !== null && !writer.knownVersions.includes(row.template);
    const eligible = state === "awaiting" || state === "failed" || (state === "stale" && !waiting);
    const work = (eligible && !newerTemplate) || withdraw;
    return {
      invoiceId: row.id,
      invoiceNumber: row.invoice_number,
      state,
      reason,
      detail: row.status.detail ?? null,
      versionId: row.status.version_id,
      failure: state === "available" || state === "none" || newerTemplate ? null : failure,
      newerTemplate,
      work,
      recipient:
        state === "available" && hasVersion && !newerTemplate && stored.kind !== "set"
          ? { kind: stored.kind, why: stored.why, candidates: stored.candidates }
          : null,
      held: reason === "amount_held" ? heldAmount(row.held?.holds, row.held?.deadline, row.currency) : null,
    };
  });
}

/** The invoice a finding status belongs to, for the hook after a finding step. Null when it has none. */
export async function invoiceOfFindingStatus(sql: ReviewSql, customerId: string, findingStatusId: string): Promise<string | null> {
  if (!UUID.test(customerId) || !UUID.test(findingStatusId)) return null;
  const row = await sql.query<{ invoice_id: string | null }>(
    `SELECT invoice_id FROM "FindingStatus" WHERE id = $1 AND customer_id = $2`,
    [findingStatusId, customerId],
  );
  return row.rows[0]?.invoice_id ?? null;
}

async function generateOne(
  sql: ReviewSql,
  customerId: string,
  invoiceId: string,
  trigger: DraftTrigger,
  actor: string,
  writer: DraftWriter,
): Promise<DraftResult> {
  const args = { customerId, trigger, actor };
  let movedTo: string | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const read = await readInputs(sql, customerId, invoiceId);
    if (!read.eligible) {
      if (WAITING.has(read.reason)) return { invoiceId, outcome: "waiting", reason: read.reason, detail: null };
      if (read.latest === null) return { invoiceId, outcome: "not_eligible", reason: read.reason, detail: null };
      // The database names the reason itself and records it once.
      await sql.query(`SELECT record_dispute_draft_event($1::uuid, $2::uuid, 'withdrawn', 'withdrawn', NULL, NULL, $3, $4)`, [
        customerId,
        invoiceId,
        trigger,
        actor,
      ]);
      return { invoiceId, outcome: "withdrawn", reason: read.reason, detail: null };
    }
    if (read.latest !== null && !writer.knownVersions.includes(read.latest.template_version)) {
      // A newer app wrote this version with a template this build does not know. Writing now would put the
      // older wording on top of the newer one, so this build leaves the invoice alone.
      return { invoiceId, outcome: "newer_template", reason: read.latest.template_version, detail: null };
    }
    if (read.latest !== null && read.latest.basis_sha256 === read.sha && read.latest.template_version === writer.templateVersion) {
      return { invoiceId, outcome: "unchanged", reason: null, detail: null };
    }
    const built = writer.build(read.input);
    if (!built.ok) return recordFailure(sql, args, invoiceId, built.reason, built.detail, read.sha, read.event);
    let stored: Stored;
    try {
      const row = await sql.query<{ r: Stored }>(
        `SELECT store_dispute_draft_version($1::uuid, $2::uuid, $3, $4::jsonb, $5, $6) AS r`,
        [customerId, invoiceId, read.sha, JSON.stringify(built.payload), trigger, actor],
      );
      const result = row.rows[0]?.r;
      if (result === undefined) throw new Error("The draft was not stored.");
      stored = result;
    } catch (error) {
      // The database refused the draft: a money limit, changed evidence, an unresolved placeholder. Its own
      // message says which.
      const message = error instanceof Error ? error.message : ERROR_DETAIL;
      return recordFailure(sql, args, invoiceId, "store_refused", message, read.sha, read.event);
    }
    if (stored.outcome === "created" || stored.outcome === "unchanged") {
      return { invoiceId, outcome: stored.outcome, reason: null, detail: null };
    }
    // inputs_changed or not_eligible: something moved after the read. Read again, once.
    movedTo = stored.outcome === "inputs_changed" ? (stored.basis_sha256 ?? null) : null;
  }
  return recordFailure(sql, args, invoiceId, "inputs_changed", CHANGED_DETAIL, movedTo, null);
}

async function recordFailure(
  sql: ReviewSql,
  args: { customerId: string; trigger: DraftTrigger; actor: string },
  invoiceId: string,
  reason: string,
  detail: string,
  sha: string | null,
  last: LatestEvent | null,
): Promise<DraftResult> {
  const short = detail.replace(/\s+/g, " ").trim().slice(0, 500);
  // An automatic run that fails the same way on the same inputs adds no second row. A staff retry always does,
  // so the list shows when it was last tried.
  const same = last !== null && last.outcome === "failed" && last.reason_code === reason && last.detail === short && last.basis_sha256 === sha && sha !== null;
  if (!(same && args.trigger !== "staff_retry")) {
    await sql.query(`SELECT record_dispute_draft_event($1::uuid, $2::uuid, 'failed', $3, $4, $5, $6, $7)`, [
      args.customerId,
      invoiceId,
      /^[a-z_]{1,60}$/.test(reason) ? reason : "generation_error",
      short === "" ? null : short,
      sha,
      args.trigger,
      args.actor,
    ]);
  }
  return failed(invoiceId, reason, short);
}

function failed(invoiceId: string, reason: string, detail: string): DraftResult {
  return { invoiceId, outcome: "failed", reason, detail };
}

/** Everything one draft is built from, read in one snapshot so the rows agree with the basis they came with. */
async function readInputs(sql: ReviewSql, customerId: string, invoiceId: string): Promise<Read> {
  await sql.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const read = await readSnapshot(sql, customerId, invoiceId);
    await sql.query("COMMIT");
    return read;
  } catch (error) {
    await sql.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function readSnapshot(sql: ReviewSql, customerId: string, invoiceId: string): Promise<Read> {
  const basisRow = await sql.query<{ b: BasisResult }>(`SELECT dispute_draft_basis($1::uuid, $2::uuid) AS b`, [customerId, invoiceId]);
  const result = basisRow.rows[0]?.b;
  const latestRow = await sql.query<LatestVersion>(
    `SELECT v.id, v.template_version, v.basis_sha256::text AS basis_sha256, v.created_at::text AS created_at
     FROM "DisputeDraftVersion" v
     JOIN "DisputeCommunication" c ON c.id = v.communication_id
     WHERE v.customer_id = $1 AND v.invoice_id = $2 AND c.purpose = 'initial_dispute' AND v.author_type = 'tidemark'
     ORDER BY v.version_number DESC LIMIT 1`,
    [customerId, invoiceId],
  );
  const latest = latestRow.rows[0] ?? null;
  if (result === undefined || result.eligible !== true || result.basis === undefined || result.sha256 === undefined) {
    return { eligible: false, reason: result?.reason ?? "invoice_not_found", latest };
  }
  const basis = result.basis;
  const eventRow = await sql.query<LatestEvent>(
    `SELECT outcome, reason_code, detail, basis_sha256::text AS basis_sha256, at::text AS at
     FROM "DisputeDraftEvent" WHERE customer_id = $1 AND invoice_id = $2 ORDER BY at DESC, id DESC LIMIT 1`,
    [customerId, invoiceId],
  );

  const findingRows = await sql.query<FindingRow>(
    `SELECT ${FINDING_COLUMNS}
     FROM "Finding" WHERE customer_id = $1 AND invoice_id = $2 AND id = ANY($3::uuid[])`,
    [customerId, invoiceId, basis.findings.map((finding) => finding.finding_id)],
  );
  // Basis order, and only the basis's own pairs. A finding the basis does not hold is never added.
  const findings: DraftFinding[] = [];
  for (const entry of basis.findings) {
    const row = findingRows.rows.find((candidate) => candidate.id === entry.finding_id && candidate.finding_status_id === entry.finding_status_id);
    if (row === undefined) continue;
    findings.push(draftFinding(row));
  }

  // R5 names earlier invoices. Only invoices approved in the same checks, for the same carrier and currency,
  // may be named; the store function checks the same again for every one used as evidence.
  let relatedIds: string[] = [];
  if (findings.some((finding) => finding.rule === "R5")) {
    const related = await sql.query<{ id: string }>(
      `SELECT i.id
       FROM "ProcessingRun" r
       JOIN "Invoice" i ON i.customer_id = r.customer_id AND r.page_records->'invoice_ids' ? i.id::text
       WHERE r.id = $3::uuid AND r.customer_id = $1 AND i.id <> $2 AND i.currency = $4
         AND invoice_is_approved(i.customer_id, i.id) IS TRUE
         AND current_approval(i.customer_id, i.id)->>'party_id' = $5
         AND EXISTS (
           SELECT 1 FROM "ChargeLine" l
           JOIN "ChargeLine" mine ON mine.invoice_id = $2 AND mine.retired = false AND mine.container = l.container
           WHERE l.invoice_id = i.id AND l.retired = false
         )
       ORDER BY i.id`,
      [customerId, invoiceId, basis.run.id, basis.invoice.currency, basis.invoice.party_id],
    );
    relatedIds = related.rows.map((row) => row.id);
  }
  const customer = await sql.query<{ display_name: string | null }>(`SELECT display_name FROM "Customer" WHERE id = $1`, [customerId]);
  // The verified legal name the basis names, so the hash and the name in the email always agree.
  const legalNameId = basis.representation?.legal_name_id ?? null;
  let legalName: { id: string; name: string } | null = null;
  if (legalNameId !== null) {
    const legal = await sql.query<{ name: string | null }>(`SELECT customer_legal_name_text($1::uuid, $2::uuid) AS name`, [customerId, legalNameId]);
    const name = legal.rows[0]?.name ?? null;
    if (name !== null) legalName = { id: legalNameId, name };
  }
  const invoices = await readInvoices(sql, customerId, [invoiceId, ...relatedIds]);
  const invoice = invoices.find((candidate) => candidate.id === invoiceId);
  if (invoice === undefined) return { eligible: false, reason: "invoice_not_found", latest };

  return {
    eligible: true,
    sha: result.sha256,
    latest,
    event: eventRow.rows[0] ?? null,
    input: {
      invoice,
      findings,
      contracts: await readContracts(sql, customerId, basis.contract_versions.map((version) => version.id)),
      related: invoices.filter((candidate) => candidate.id !== invoiceId),
      customerName: customer.rows[0]?.display_name ?? null,
      legalName,
      runFigure: basis.run.disputable,
    },
  };
}

/** A stored finding as the draft builder reads it. */
export type FindingRow = {
  id: string;
  finding_status_id: string;
  rule: string;
  rule_version: number;
  line_ids: unknown;
  evidence: unknown;
  expected: string;
  actual: string;
  amount: string;
  currency: string;
  convention: string | null;
  contract_version_id: string | null;
  free_time_basis: string | null;
  day_amounts: unknown;
};

export const FINDING_COLUMNS = `id, finding_status_id, rule, rule_version, line_ids, evidence, expected, actual,
            disputable_amount::text AS amount, currency, convention, contract_version_id, free_time_basis, day_amounts`;

export function draftFinding(row: FindingRow): DraftFinding {
  return {
    findingStatusId: row.finding_status_id,
    findingId: row.id,
    rule: row.rule,
    ruleVersion: row.rule_version,
    lineIds: stringList(row.line_ids),
    evidence: evidenceList(row.evidence),
    expected: row.expected,
    actual: row.actual,
    amount: row.amount,
    currency: row.currency,
    convention: row.convention,
    contractVersionId: row.contract_version_id,
    freeTimeBasis: row.free_time_basis,
    dayAmounts: dayAmountsFromStore(row.day_amounts),
  };
}

export async function readInvoices(sql: ReviewSql, customerId: string, ids: readonly string[]): Promise<DraftInvoice[]> {
  const invoices = await sql.query<{ id: string; invoice_number: string; currency: string; document_id: string; sha256: string }>(
    `SELECT i.id, i.invoice_number, i.currency, i.document_id, d.sha256
     FROM "Invoice" i JOIN "Document" d ON d.id = i.document_id AND d.customer_id = i.customer_id
     WHERE i.customer_id = $1 AND i.id = ANY($2::uuid[]) ORDER BY i.id`,
    [customerId, ids],
  );
  const elements = await sql.query<{
    invoice_id: string;
    element_key: string;
    state: string;
    text: string | null;
    value: string | null;
    page: number | null;
    verification_status: string;
    field_version: string;
  }>(
    `SELECT invoice_id, element_key, state, text, value, page, verification_status, field_version::text AS field_version
     FROM "ElementValue" WHERE customer_id = $1 AND invoice_id = ANY($2::uuid[]) ORDER BY invoice_id, element_key`,
    [customerId, ids],
  );
  const lines = await sql.query<{
    id: string;
    invoice_id: string;
    line_id: string;
    container: string;
    charge: string;
    charged_from: string;
    charged_to: string;
    days: number;
    rate: string;
    amount: string;
    since_revision: string;
  }>(
    `SELECT id, invoice_id, line_id, container, charge, to_char(charged_from, 'YYYY-MM-DD') AS charged_from,
            to_char(charged_to, 'YYYY-MM-DD') AS charged_to, days, rate::text AS rate, amount::text AS amount,
            since_revision::text AS since_revision
     FROM "ChargeLine" WHERE customer_id = $1 AND invoice_id = ANY($2::uuid[]) AND retired = false
     ORDER BY invoice_id, line_id`,
    [customerId, ids],
  );
  return invoices.rows.map((row) => ({
    id: row.id,
    number: row.invoice_number,
    currency: row.currency,
    documentId: row.document_id,
    documentSha256: row.sha256,
    elements: elements.rows
      .filter((element) => element.invoice_id === row.id)
      .map(
        (element): DraftElement => ({
          key: element.element_key,
          state: element.state,
          text: element.text,
          value: element.value,
          page: element.page,
          verification: element.verification_status,
          fieldVersion: element.field_version,
        }),
      ),
    lines: lines.rows
      .filter((line) => line.invoice_id === row.id)
      .map(
        (line): DraftLine => ({
          id: line.id,
          lineId: line.line_id,
          container: line.container,
          charge: line.charge,
          from: line.charged_from,
          to: line.charged_to,
          days: line.days,
          rate: line.rate,
          amount: line.amount,
          sinceRevision: line.since_revision,
        }),
      ),
  }));
}

async function readContracts(sql: ReviewSql, customerId: string, versionIds: readonly string[]): Promise<DraftContract[]> {
  if (versionIds.length === 0) return [];
  const versions = await sql.query<{ id: string; reference: string; source_kind: string }>(
    `SELECT v.id, c.reference, c.source_kind
     FROM "ContractVersion" v JOIN "Contract" c ON c.id = v.contract_id AND c.customer_id = v.customer_id
     WHERE v.customer_id = $1 AND v.id = ANY($2::uuid[]) ORDER BY v.id`,
    [customerId, versionIds],
  );
  const terms = await sql.query<{
    id: string;
    version_id: string;
    term_type: string;
    charge: string;
    free_days: number | null;
    source_section: string;
    source_page: number | null;
    status: string;
  }>(
    `SELECT id, version_id, term_type, charge, free_days, source_section, source_page, status
     FROM "ContractTerm" WHERE customer_id = $1 AND version_id = ANY($2::uuid[]) ORDER BY version_id, id`,
    [customerId, versionIds],
  );
  return versions.rows.map((version) => ({
    versionId: version.id,
    reference: version.reference,
    sourceKind: version.source_kind,
    terms: terms.rows
      .filter((term) => term.version_id === version.id)
      .map((term) => ({
        id: term.id,
        termType: term.term_type,
        charge: term.charge,
        freeDays: term.free_days,
        sourceSection: term.source_section,
        sourcePage: term.source_page,
        status: term.status,
      })),
  }));
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function evidenceList(value: unknown): { page: number | null; field: string }[] {
  if (!Array.isArray(value)) return [];
  const out: { page: number | null; field: string }[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue;
    const field = "field" in item ? item.field : undefined;
    const page = "page" in item ? item.page : null;
    if (typeof field !== "string") continue;
    out.push({ field, page: typeof page === "number" ? page : null });
  }
  return out;
}
