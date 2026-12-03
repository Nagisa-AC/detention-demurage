import {
  CHECKS_WAITING,
  FINDING_STATUSES,
  FindingStatusError,
  MONEY_POLICY,
  RUN_CHECKS_FOR_MONEY,
  newYorkDate,
  LEDGER_KINDS,
  QUALIFYING_LEDGER_KINDS,
  findingIdentity,
  findingMismatches,
  isQualifyingKind,
  planQualifyingEntry,
  planReversal,
  planSendTransition,
  planStaffTransition,
  reversalRoom,
  type FindingStatusName,
  type LedgerKind,
  type LedgerView,
  type StatusWrite,
} from "dd-core";
import type { DeliveryInput } from "./delivery-input";

type Sql = {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: T[] }>;
};

export type StaffCommand =
  | { to: "validated"; actor: string }
  | { to: "dropped"; actor: string; reason: string }
  | {
      to: "approved";
      /** The staff member recording the instruction: display name and Cognito sub. Never the customer. */
      actor: string;
      sub: string;
      /** The rules run the page showed. The first authorization comes from it, and only while it is the latest fresh run. */
      runId: string;
      source: "customer" | "staff";
      convention: "day0" | "day1";
      /** Where the instruction came from. Required for a customer's instruction too. */
      instructionNote?: string;
    }
  | {
      to: "accepted";
      actor: string;
      sub: string;
      /** The send (FindingSubmission) the carrier's reply answers. The cap is that send's authorization. */
      findingSubmissionId: string;
      replyRef: string;
      agreedAmount: string;
    }
  | { to: "rejected"; actor: string; sub: string; findingSubmissionId: string; replyRef: string }
  | { to: "disputed" };

type StatusRow = {
  id: string;
  invoice_id: string;
  status: string;
  approved_convention: string | null;
  agreed_amount: string | null;
  agreed_currency: string | null;
};

/** Creates the identified row the first time this finding is seen. A later run attaches the same row. */
export async function linkFinding(
  sql: Sql,
  input: {
    customerId: string;
    invoiceId: string;
    rule: string;
    ground: string;
    lineIds: readonly string[];
    evidence: readonly { field: string }[];
  },
): Promise<string> {
  const identity = findingIdentity(input);
  const linked = await sql.query<{ id: string }>(
    `INSERT INTO "FindingStatus" (customer_id, invoice_id, rule, ground, part, line_key)
     VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)
     ON CONFLICT (customer_id, invoice_id, rule, ground, part, line_key)
     DO UPDATE SET line_key = "FindingStatus".line_key
     RETURNING id`,
    [input.customerId, input.invoiceId, identity.rule, identity.ground, identity.part, identity.lineKey],
  );
  const id = linked.rows[0]?.id;
  if (id === undefined) throw new FindingStatusError("The finding status was not saved.");
  return id;
}

export async function transitionFinding(
  sql: Sql,
  input: { customerId: string; findingStatusId: string; step: StaffCommand },
): Promise<void> {
  if (input.step.to === "disputed") {
    throw new FindingStatusError("Only the send gate can mark a finding disputed.");
  }
  const step = input.step;
  await transaction(sql, async () => {
    // Lock order is customer, invoice, finding status.
    if (step.to === "accepted") await freshRun(sql, input.customerId, RUN_AGAIN, input.findingStatusId);
    else await lockCustomer(sql, input.customerId, input.findingStatusId);
    const row = await lockStatus(sql, input.customerId, input.findingStatusId);
    // The TypeScript plan is the early message. The database function decides.
    const planned = await planCommand(sql, input.customerId, row, step);
    if (step.to === "approved") {
      // approve_finding moves the status and writes the first authorization together. If either fails, nothing changes.
      await dbCall(sql, `SELECT approve_finding($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8)`, [
        input.customerId,
        row.id,
        step.runId,
        step.sub,
        step.actor,
        step.convention,
        step.source,
        planned.instructionNote ?? "",
      ]);
    } else if (step.to === "accepted" || step.to === "rejected") {
      // record_finding_reply checks the send, caps the amount, and writes the history row with the send it answers.
      await dbCall(sql, `SELECT record_finding_reply($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::numeric, $7, $8)`, [
        input.customerId,
        row.id,
        step.findingSubmissionId,
        step.to,
        planned.replyRef ?? "",
        planned.agreedAmount ?? null,
        step.sub,
        step.actor,
      ]);
      return;
    } else {
      await applyWrite(sql, row.id, planned);
    }
    await insertAudit(sql, {
      customerId: input.customerId,
      actor: step.actor,
      findingStatusId: row.id,
      invoiceId: row.invoice_id,
      from: row.status,
      to: planned.status,
    });
  });
}

/**
 * Authorizes the finding's claim again from the given run, which has to be the latest fresh one.
 * Allowed only when the authorization changed. Earlier authorizations and the sent one stay in the history.
 */
export async function reauthorizeFinding(
  sql: Sql,
  input: {
    customerId: string;
    findingStatusId: string;
    runId: string;
    reviewer: { name: string; sub: string };
    source: "customer" | "staff";
    reference: string;
  },
): Promise<void> {
  await transaction(sql, async () => {
    await lockCustomer(sql, input.customerId, input.findingStatusId);
    const row = await lockStatus(sql, input.customerId, input.findingStatusId);
    const state = await authorizationState(sql, input.customerId, row.id, row.approved_convention);
    if (state !== "changed") throw new FindingStatusError(REAUTHORIZE_ONLY_CHANGED);
    await authorize(sql, input);
  });
}

/**
 * Sends the finding and records how it was delivered, together. record_finding_send_delivery runs the send
 * rules and writes the send and its delivery record in one call: if either is refused, nothing is written.
 */
export async function disputeFromSendGate(
  sql: Sql,
  input: {
    customerId: string;
    findingStatusId: string;
    actor: string;
    sub: string;
    /** How and where it was sent. Required: a new send always carries its delivery record. */
    delivery: DeliveryInput;
    /** A new submission is created in the same transaction when none is given. */
    submissionId?: string;
    /** For the early message only. record_finding_send uses the database's New York date. */
    today?: string;
  },
): Promise<void> {
  await transaction(sql, async () => {
    const runId = await freshRun(sql, input.customerId, RUN_AGAIN, input.findingStatusId);
    const row = await lockStatus(sql, input.customerId, input.findingStatusId);
    await assertSendable(sql, input.customerId, row.id, row.approved_convention, runId, input.today ?? newYorkDate());
    const planned = planSendTransition(asStatus(row.status));
    const submissionId = input.submissionId ?? (await newSubmission(sql, input.customerId));
    // record_finding_send_delivery checks the delivery fields, then record_finding_send checks the authorization
    // is current and every send rule and keeps every earlier send, then the delivery record is written.
    await dbCall(
      sql,
      `SELECT record_finding_send_delivery($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8::date, $9, $10)`,
      [
        input.customerId,
        row.id,
        submissionId,
        input.sub,
        input.actor,
        input.delivery.channel,
        input.delivery.recipient,
        input.delivery.sentOn,
        input.delivery.reference,
        clean(input.delivery.note),
      ],
    );
    await insertAudit(sql, {
      customerId: input.customerId,
      actor: input.actor,
      findingStatusId: row.id,
      invoiceId: row.invoice_id,
      from: row.status,
      to: planned.status,
      submissionId,
    });
  });
}

/**
 * Records how an existing send was delivered, or corrects an earlier record of it with a new row.
 * record_finding_delivery decides: the send must be this finding's and this customer's, and a correction
 * must name a record of the same send. Nothing is overwritten.
 */
export async function recordDelivery(
  sql: Sql,
  input: {
    customerId: string;
    findingStatusId: string;
    findingSubmissionId: string;
    delivery: DeliveryInput;
    /** The delivery record this one corrects, on the same send. */
    correctsId?: string;
    recorder: { name: string; sub: string };
  },
): Promise<string> {
  return transaction(sql, async () => {
    const saved = await dbCall<{ id: string }>(
      sql,
      `SELECT record_finding_delivery($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::date, $7, $8, $9::uuid, $10, $11) AS id`,
      [
        input.customerId,
        input.findingStatusId,
        input.findingSubmissionId,
        input.delivery.channel,
        input.delivery.recipient,
        input.delivery.sentOn,
        input.delivery.reference,
        clean(input.delivery.note),
        input.correctsId ?? null,
        input.recorder.sub,
        input.recorder.name,
      ],
    );
    const id = saved.rows[0]?.id;
    if (id === undefined) throw new FindingStatusError("The delivery record was not saved.");
    return id;
  });
}

async function newSubmission(sql: Sql, customerId: string): Promise<string> {
  const created = await sql.query<{ id: string }>(`INSERT INTO "Submission" (customer_id) VALUES ($1::uuid) RETURNING id`, [
    customerId,
  ]);
  const id = created.rows[0]?.id;
  if (id === undefined) throw new FindingStatusError("The send was not saved.");
  return id;
}

/**
 * Records money received on an accepted or realized finding, or reverses part of an earlier entry.
 * The TypeScript plan is the early message. record_ledger_entry and reverse_ledger_entry decide:
 * dd_app cannot insert into "LedgerEntry" directly.
 */
export async function recordLedgerEntry(
  sql: Sql,
  input: {
    customerId: string;
    findingStatusId?: string;
    chargeLineId?: string;
    amount: string;
    /** Required for money received. A reversal takes the currency of the entry it undoes. */
    currency?: string;
    kind: string;
    recordedBy: string;
    /** The Cognito sub of who recorded it. */
    recordedBySub: string;
    proofRef?: string;
    reversesEntryId?: string;
    /** Required for a reversal. */
    reason?: string;
  },
): Promise<string> {
  if (!(LEDGER_KINDS as readonly string[]).includes(input.kind)) {
    throw new FindingStatusError("That ledger kind is not one of the recorded kinds.");
  }
  const kind = input.kind as LedgerKind;
  if (kind !== "reversed" && !isQualifyingKind(kind)) {
    throw new FindingStatusError("Choose a refund, a credit, or a prepayment reduction.");
  }
  if (input.findingStatusId === undefined) {
    throw new FindingStatusError("A ledger entry names a finding.");
  }
  const recordedBy = input.recordedBy.trim();
  if (recordedBy === "") throw new FindingStatusError("A ledger entry needs the name of who recorded it.");
  const findingStatusId = input.findingStatusId;
  return transaction(sql, async () => {
    if (kind === "reversed") return insertReversal(sql, { ...input, findingStatusId }, recordedBy);
    return insertQualifying(sql, { ...input, findingStatusId }, kind, recordedBy);
  });
}

/**
 * Invoices whose latest finished rules run no longer produces a decided finding.
 * A failed or out-of-date latest run says the checks are out of date. An older run is never used.
 */
export async function readFindingMismatches(
  sql: Sql,
): Promise<{ customerId: string; invoiceId: string; message: string }[]> {
  const runs = await sql.query<{
    customer_id: string;
    invoice_ids: unknown;
    status_ids: string[] | null;
    waiting: boolean;
  }>(
    `SELECT r.customer_id,
            r.page_records->'invoice_ids' AS invoice_ids,
            ARRAY(
              SELECT f.finding_status_id::text
              FROM "Finding" f
              WHERE f.processing_run_id = r.id AND f.finding_status_id IS NOT NULL
            ) AS status_ids,
            (COALESCE(r.page_records->>'failed', 'false') = 'true'
             OR rules_run_is_fresh(r.customer_id, r.id) IS NOT TRUE) AS waiting
     FROM (
       SELECT DISTINCT ON (customer_id) id, customer_id, page_records
       FROM "ProcessingRun"
       WHERE kind = 'rules' AND finished_at IS NOT NULL
       ORDER BY customer_id, finished_at DESC, id DESC
     ) r`,
  );
  const statuses = await sql.query<{ id: string; customer_id: string; invoice_id: string; status: string }>(
    `SELECT id, customer_id, invoice_id, status FROM "FindingStatus" WHERE status <> 'identified'`,
  );
  return findingMismatches(
    statuses.rows.map((row) => ({
      id: row.id,
      customerId: row.customer_id,
      invoiceId: row.invoice_id,
      status: row.status,
    })),
    runs.rows.map((row) => ({
      customerId: row.customer_id,
      invoiceIds: stringList(row.invoice_ids),
      statusIds: row.status_ids ?? [],
      waiting: row.waiting === true,
    })),
  );
}

export type AuthorizationState = "none" | "current" | "changed" | "not_found" | "waiting";

export type AuthorizationView = {
  state: AuthorizationState;
  status: string;
  /** What the finding page says about the state. Empty for none and current. */
  message: string;
  /** The current authorization: amount, currency, who recorded it, and when. */
  authorized: { amount: string | null; currency: string | null; byName: string; at: string } | null;
  /** The amount the latest checks find, shown next to the authorized one when it changed. */
  latestAmount: string | null;
  /** The latest finished rules run. Re-authorize sends it back, so an older page is refused. */
  latestRunId: string | null;
  /** True when the latest send carried the current authorization. Send again needs a newer one. */
  sentIsCurrent: boolean;
  /** Every send of this finding, newest first. A reply names one of them. */
  sends: SentView[];
  /** The carrier's reply while the finding is accepted, rejected or realized. Null otherwise. */
  reply: ReplyView | null;
  /** Money received on this finding and its reversals, oldest first. Nothing is edited or deleted. */
  ledger: LedgerEntryView[];
};

/**
 * One ledger entry on the finding page. For a refund, credit or prepayment reduction, `left` is what
 * a reversal can still undo. A reversal names the entry it undoes in `reversesId`.
 */
export type LedgerEntryView = {
  id: string;
  kind: string;
  amount: string;
  currency: string;
  proofRef: string | null;
  reason: string | null;
  byName: string;
  at: string;
  reversesId: string | null;
  left: string | null;
};

/**
 * A recorded reply, from FindingStatus and the AuditEvent that moved it.
 * byName and at are null only if that event is missing.
 */
export type ReplyView = {
  outcome: "accepted" | "rejected";
  ref: string;
  agreedAmount: string | null;
  agreedCurrency: string | null;
  /** The FindingSubmission the reply answers. */
  sendId: string | null;
  byName: string | null;
  at: string | null;
};

export type SentView = {
  id: string;
  amount: string;
  currency: string;
  byName: string;
  at: string;
  /** How this send was delivered, newest first. Corrections are rows of their own. Empty when none was recorded. */
  deliveries: DeliveryView[];
};

/** One delivery record of a send. `correctsId` names the record a correction corrects. */
export type DeliveryView = {
  id: string;
  channel: string;
  recipient: string;
  /** YYYY-MM-DD. */
  sentOn: string;
  reference: string;
  note: string | null;
  correctsId: string | null;
  byName: string;
  at: string;
};

/** The finding page's authorization line, from authorization_state only. */
export async function readAuthorization(
  sql: Sql,
  customerId: string,
  findingStatusId: string,
): Promise<AuthorizationView | null> {
  const found = await sql.query<{
    status: string;
    mismatch_note: string | null;
    state: string | null;
    amount: string | null;
    currency: string | null;
    by_name: string | null;
    at: Date | string | null;
    latest_run: string | null;
    sent_is_current: boolean | null;
  }>(
    `SELECT s.status, s.mismatch_note,
            (s.sent_authorization_id IS NOT NULL
             AND s.sent_authorization_id = current_authorization_id(s.id)) AS sent_is_current,
            authorization_state(s.customer_id, s.id, s.approved_convention) AS state,
            a.authorized_amount::text AS amount, a.authorized_currency AS currency,
            a.authorized_by_name AS by_name, a.created_at AS at,
            (SELECT r.id FROM "ProcessingRun" r
             WHERE r.customer_id = s.customer_id AND r.kind = 'rules' AND r.finished_at IS NOT NULL
             ORDER BY r.finished_at DESC, r.id DESC
             LIMIT 1) AS latest_run
     FROM "FindingStatus" s
     LEFT JOIN "FindingAuthorization" a ON a.id = current_authorization_id(s.id)
     WHERE s.id = $1::uuid AND s.customer_id = $2::uuid`,
    [findingStatusId, customerId],
  );
  const row = found.rows[0];
  if (row === undefined) return null;
  const state = asState(row.state);
  let latestAmount: string | null = null;
  if (state === "changed" && row.latest_run !== null) {
    const latest = await sql.query<{ amount: string }>(
      `SELECT f.disputable_amount::text AS amount
       FROM "Finding" f
       JOIN "FindingStatus" s ON s.id = f.finding_status_id
       WHERE f.processing_run_id = $1::uuid AND f.finding_status_id = $2::uuid AND f.convention = s.approved_convention`,
      [row.latest_run, findingStatusId],
    );
    latestAmount = latest.rows[0]?.amount ?? null;
  }
  return {
    state,
    status: row.status,
    message: stateMessage(state, row.mismatch_note),
    authorized:
      row.by_name === null || row.at === null
        ? null
        : {
            amount: row.amount,
            currency: row.currency,
            byName: row.by_name,
            at: row.at instanceof Date ? row.at.toISOString() : row.at,
          },
    latestAmount,
    latestRunId: row.latest_run,
    sentIsCurrent: row.sent_is_current === true,
    sends: await readSends(sql, customerId, findingStatusId),
    reply: await readReply(sql, customerId, findingStatusId),
    ledger: await readLedger(sql, customerId, findingStatusId),
  };
}

/** The finding's ledger entries, oldest first, with what is left to reverse on each qualifying one. */
export async function readLedger(sql: Sql, customerId: string, findingStatusId: string): Promise<LedgerEntryView[]> {
  const found = await sql.query<{
    id: string;
    kind: string;
    amount: string;
    currency: string;
    proof_ref: string | null;
    reason: string | null;
    recorded_by: string;
    created_at: Date | string;
    reverses_entry_id: string | null;
  }>(
    `SELECT id, kind, amount::text AS amount, currency, proof_ref, reason, recorded_by, created_at, reverses_entry_id
     FROM "LedgerEntry"
     WHERE customer_id = $1::uuid AND finding_status_id = $2::uuid
     ORDER BY created_at, id`,
    [customerId, findingStatusId],
  );
  return found.rows.map((row) => {
    const reversed = found.rows
      .filter((other) => other.kind === "reversed" && other.reverses_entry_id === row.id)
      .map((other) => other.amount);
    return {
      id: row.id,
      kind: row.kind,
      amount: row.amount,
      currency: row.currency,
      proofRef: row.proof_ref,
      reason: row.reason,
      byName: row.recorded_by,
      at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
      reversesId: row.reverses_entry_id,
      left: isQualifyingKind(row.kind) ? reversalRoom(row.amount, reversed) : null,
    };
  });
}

export type RecoveredTotal = { currency: string; amount: string };

export type RecoveredTotals = {
  /** Each customer's totals, one per currency. A customer with no entries is absent. */
  byCustomer: Map<string, RecoveredTotal[]>;
  /** Every customer read, added up per currency. */
  all: RecoveredTotal[];
};

/**
 * Recovered money per customer and currency: refunds, credits and prepayment reductions,
 * less the reversals that point at them. A reversal counts in the currency of the entry it undoes.
 * With a customer id, only that customer's entries are read.
 */
export async function readRecovered(sql: Sql, customerId?: string): Promise<RecoveredTotals> {
  const found = await sql.query<{ customer_id: string | null; currency: string; amount: string }>(
    `SELECT l.customer_id, COALESCE(t.currency, l.currency) AS currency,
            sum(CASE WHEN l.kind = 'reversed' THEN -l.amount ELSE l.amount END)::numeric(14, 2)::text AS amount
     FROM "LedgerEntry" l
     LEFT JOIN "LedgerEntry" t ON t.id = l.reverses_entry_id AND t.customer_id = l.customer_id
     WHERE ($1::uuid IS NULL OR l.customer_id = $1::uuid)
       AND (l.kind = ANY($2::text[]) OR (l.kind = 'reversed' AND t.kind = ANY($2::text[])))
     GROUP BY GROUPING SETS ((l.customer_id, COALESCE(t.currency, l.currency)), (COALESCE(t.currency, l.currency)))
     ORDER BY l.customer_id NULLS FIRST, 2`,
    [customerId ?? null, [...QUALIFYING_LEDGER_KINDS]],
  );
  const byCustomer = new Map<string, RecoveredTotal[]>();
  const all: RecoveredTotal[] = [];
  for (const row of found.rows) {
    const total = { currency: row.currency, amount: row.amount };
    if (row.customer_id === null) {
      all.push(total);
      continue;
    }
    const list = byCustomer.get(row.customer_id) ?? [];
    list.push(total);
    byCustomer.set(row.customer_id, list);
  }
  return { byCustomer, all };
}

/** The reply that moved the finding to accepted or rejected, and who recorded it when. */
async function readReply(sql: Sql, customerId: string, findingStatusId: string): Promise<ReplyView | null> {
  const found = await sql.query<{
    status: string;
    reply_ref: string | null;
    agreed_amount: string | null;
    agreed_currency: string | null;
    send_id: string | null;
    outcome: string | null;
    by_name: string | null;
    at: Date | string | null;
  }>(
    `SELECT s.status, s.reply_ref, s.agreed_amount::text AS agreed_amount, s.agreed_currency,
            s.reply_submission_id::text AS send_id, e.payload->>'to' AS outcome, e.actor AS by_name, e.at
     FROM "FindingStatus" s
     LEFT JOIN LATERAL (
       SELECT ev.payload, ev.actor, ev.at
       FROM "AuditEvent" ev
       WHERE ev.customer_id = s.customer_id AND ev.action = 'finding_status'
         AND ev.payload->>'finding_status_id' = s.id::text
         AND ev.payload->>'from' = 'disputed'
         AND ev.payload->>'to' IN ('accepted', 'rejected')
         AND ev.payload->>'finding_submission_id' = s.reply_submission_id::text
       ORDER BY ev.at DESC, ev.id DESC
       LIMIT 1
     ) e ON true
     WHERE s.id = $1::uuid AND s.customer_id = $2::uuid`,
    [findingStatusId, customerId],
  );
  const row = found.rows[0];
  if (row === undefined || row.reply_ref === null) return null;
  // Realized keeps the acceptance it came from. A finding sent again after a rejection shows no reply.
  const outcome = row.status === "realized" ? "accepted" : row.status;
  if (outcome !== "accepted" && outcome !== "rejected") return null;
  if (row.outcome !== null && row.outcome !== outcome) return null;
  return {
    outcome,
    ref: row.reply_ref,
    agreedAmount: outcome === "accepted" ? row.agreed_amount : null,
    agreedCurrency: outcome === "accepted" ? row.agreed_currency : null,
    sendId: row.send_id,
    byName: row.by_name,
    at: row.at === null ? null : row.at instanceof Date ? row.at.toISOString() : row.at,
  };
}

async function readSends(sql: Sql, customerId: string, findingStatusId: string): Promise<SentView[]> {
  const found = await sql.query<{ id: string; amount: string; currency: string; by_name: string; at: Date | string }>(
    `SELECT fs.id, a.authorized_amount::text AS amount, a.authorized_currency AS currency,
            fs.sent_by_name AS by_name, fs.sent_at AS at
     FROM "FindingSubmission" fs
     JOIN "FindingAuthorization" a ON a.id = fs.authorization_id AND a.finding_status_id = fs.finding_status_id
     WHERE fs.finding_status_id = $1::uuid AND fs.customer_id = $2::uuid
     ORDER BY fs.sent_at DESC, fs.id DESC`,
    [findingStatusId, customerId],
  );
  const deliveries = await sql.query<{
    id: string;
    finding_submission_id: string;
    channel: string;
    recipient: string;
    sent_on: string;
    reference: string;
    note: string | null;
    corrects_id: string | null;
    recorded_by_name: string;
    recorded_at: Date | string;
  }>(
    `SELECT id, finding_submission_id, channel, recipient, sent_on::text AS sent_on, reference, note, corrects_id,
            recorded_by_name, recorded_at
     FROM "FindingDelivery"
     WHERE finding_status_id = $1::uuid AND customer_id = $2::uuid
     ORDER BY recorded_at DESC, id DESC`,
    [findingStatusId, customerId],
  );
  return found.rows.map((row) => ({
    id: row.id,
    amount: row.amount,
    currency: row.currency,
    byName: row.by_name,
    at: row.at instanceof Date ? row.at.toISOString() : row.at,
    deliveries: deliveries.rows
      .filter((delivery) => delivery.finding_submission_id === row.id)
      .map((delivery) => ({
        id: delivery.id,
        channel: delivery.channel,
        recipient: delivery.recipient,
        sentOn: delivery.sent_on,
        reference: delivery.reference,
        note: delivery.note,
        correctsId: delivery.corrects_id,
        byName: delivery.recorded_by_name,
        at: delivery.recorded_at instanceof Date ? delivery.recorded_at.toISOString() : delivery.recorded_at,
      })),
  }));
}

function stateMessage(state: AuthorizationState, note: string | null): string {
  if (state === "changed") return `Changed since it was authorized. ${note ?? "The checks changed this finding."}`;
  if (state === "not_found") return "The latest checks no longer find this.";
  if (state === "waiting") return CHECKS_WAITING;
  return "";
}

function asState(value: string | null): AuthorizationState {
  if (value === "current" || value === "changed" || value === "not_found" || value === "waiting") return value;
  return "none";
}

async function authorizationState(
  sql: Sql,
  customerId: string,
  findingStatusId: string,
  convention: string | null,
): Promise<AuthorizationState> {
  const found = await sql.query<{ state: string | null }>(
    `SELECT authorization_state($1::uuid, $2::uuid, $3) AS state`,
    [customerId, findingStatusId, convention],
  );
  return asState(found.rows[0]?.state ?? null);
}

async function authorize(
  sql: Sql,
  input: {
    customerId: string;
    findingStatusId: string;
    runId: string;
    reviewer: { name: string; sub: string };
    source: "customer" | "staff";
    reference: string;
  },
): Promise<void> {
  await dbCall(sql, `SELECT set_finding_authorization($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7)`, [
    input.customerId,
    input.findingStatusId,
    input.runId,
    input.reviewer.sub,
    input.reviewer.name,
    input.source,
    input.reference,
  ]);
}

/** Runs one statement. A refusal from the database is a plain sentence for staff. */
async function dbCall<T extends Record<string, unknown>>(
  sql: Sql,
  text: string,
  values: readonly unknown[],
): Promise<{ rows: T[] }> {
  try {
    return await sql.query<T>(text, values);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : null;
    if (code === "P0001" && error instanceof Error) throw new FindingStatusError(error.message);
    throw error;
  }
}

async function planCommand(
  sql: Sql,
  customerId: string,
  row: StatusRow,
  step: Exclude<StaffCommand, { to: "disputed" }>,
): Promise<StatusWrite> {
  if (step.to === "dropped" && row.status === "approved") {
    const state = await authorizationState(sql, customerId, row.id, row.approved_convention);
    if (state !== "not_found") throw new FindingStatusError(DROP_ONLY_NOT_FOUND);
  }
  if (step.to !== "accepted") return planStaffTransition(asStatus(row.status), step);
  // acceptance_cap: the answered send's amount, or the lower amount after a same-basis re-authorization.
  const found = await dbCall<{ cap: unknown }>(sql, `SELECT acceptance_cap($1::uuid, $2::uuid, $3::uuid) AS cap`, [
    customerId,
    row.id,
    step.findingSubmissionId,
  ]);
  const cap = found.rows[0]?.cap;
  if (!isRecord(cap) || typeof cap.amount !== "string" || typeof cap.currency !== "string") {
    throw new FindingStatusError(NOT_IN_LATEST);
  }
  return planStaffTransition(asStatus(row.status), {
    ...step,
    disputableAmount: cap.amount,
    currency: cap.currency,
  });
}

async function insertQualifying(
  sql: Sql,
  input: {
    customerId: string;
    findingStatusId: string;
    amount: string;
    currency?: string;
    recordedBySub: string;
    proofRef?: string;
  },
  kind: LedgerKind,
  recordedBy: string,
): Promise<string> {
  const proofRef = clean(input.proofRef);
  if (proofRef === null) throw new FindingStatusError("A qualifying entry needs a proof reference.");
  await lockCustomer(sql, input.customerId, input.findingStatusId);
  const row = await lockStatus(sql, input.customerId, input.findingStatusId);
  if (row.agreed_amount === null || row.agreed_currency === null) {
    throw new FindingStatusError(`A finding cannot go from ${row.status} to realized.`);
  }
  const currency = input.currency ?? "";
  if (currency !== row.agreed_currency) {
    throw new FindingStatusError("The entry currency does not match the agreement.");
  }
  const entries = await ledgerViews(sql, input.customerId, row.id);
  planQualifyingEntry(asStatus(row.status), row.agreed_amount, entries, input.amount);
  // record_ledger_entry checks all of this again, writes the entry, and moves accepted to realized with its history row.
  const saved = await dbCall<{ id: string }>(
    sql,
    `SELECT record_ledger_entry($1::uuid, $2::uuid, $3, $4::numeric, $5, $6, $7, $8) AS id`,
    [input.customerId, row.id, kind, input.amount, currency, proofRef, input.recordedBySub, recordedBy],
  );
  const id = saved.rows[0]?.id;
  if (id === undefined) throw new FindingStatusError("The ledger entry was not saved.");
  return id;
}

async function insertReversal(
  sql: Sql,
  input: {
    customerId: string;
    findingStatusId: string;
    amount: string;
    recordedBySub: string;
    reversesEntryId?: string;
    reason?: string;
  },
  recordedBy: string,
): Promise<string> {
  if (input.reversesEntryId === undefined) {
    throw new FindingStatusError("A reversal names the entry it undoes.");
  }
  const reason = clean(input.reason);
  if (reason === null) throw new FindingStatusError("A reversal needs a reason.");
  await lockCustomer(sql, input.customerId, input.findingStatusId);
  const row = await lockStatus(sql, input.customerId, input.findingStatusId);
  const entries = await ledgerViews(sql, input.customerId, row.id);
  const target = entries.find((entry) => entry.id === input.reversesEntryId);
  if (target === undefined || !isQualifyingKind(target.kind)) {
    throw new FindingStatusError("A reversal names the entry it undoes.");
  }
  const already = entries
    .filter((entry) => entry.kind === "reversed" && entry.reversesId === target.id)
    .map((entry) => entry.amount);
  planReversal(reversalRoom(target.amount, already), input.amount);
  // reverse_ledger_entry checks the entry belongs to this finding and customer, and the amount left, again.
  const saved = await dbCall<{ id: string }>(
    sql,
    `SELECT reverse_ledger_entry($1::uuid, $2::uuid, $3::uuid, $4::numeric, $5, $6, $7) AS id`,
    [input.customerId, row.id, target.id, input.amount, reason, input.recordedBySub, recordedBy],
  );
  const id = saved.rows[0]?.id;
  if (id === undefined) throw new FindingStatusError("The ledger entry was not saved.");
  return id;
}

async function ledgerViews(sql: Sql, customerId: string, findingStatusId: string): Promise<LedgerView[]> {
  const rows = await sql.query<{ id: string; kind: string; amount: string; reverses_entry_id: string | null }>(
    `SELECT id, kind, amount::text AS amount, reverses_entry_id
     FROM "LedgerEntry"
     WHERE customer_id = $1::uuid AND finding_status_id = $2::uuid
     ORDER BY created_at, id`,
    [customerId, findingStatusId],
  );
  return rows.rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    amount: row.amount,
    reversesId: row.reverses_entry_id,
  }));
}

async function freshRun(sql: Sql, customerId: string, sentence: string, findingStatusId: string): Promise<string> {
  try {
    const found = await sql.query<{ run_id: string }>(
      `SELECT assert_fresh_rules_run($1::uuid, NULL, $2, $3::uuid) AS run_id`,
      [customerId, sentence, findingStatusId],
    );
    const runId = found.rows[0]?.run_id;
    if (runId === undefined) throw new FindingStatusError(sentence);
    return runId;
  } catch (error) {
    if (error instanceof FindingStatusError) throw error;
    const message = error instanceof Error ? error.message : sentence;
    throw new FindingStatusError(message);
  }
}

const RUN_AGAIN = "Run the checks again first";
const REAUTHORIZE_ONLY_CHANGED = "Only a finding that changed since it was authorized can be authorized again.";
const DROP_ONLY_NOT_FOUND = "An approved finding can be dropped only when the latest checks no longer find it.";
const DEADLINE_PASSED = "Estimated deadline passed.";
const NOT_IN_LATEST = "That finding is not in the latest checks.";
const FILE_BY_MISSING = "Estimated file-by is missing.";
const REPLACED = "That invoice was replaced.";
const DO_NOT_PURSUE = "That invoice is do not pursue.";

/** Checks the approved convention's rows only, as record_finding_send does. */
async function assertSendable(
  sql: Sql,
  customerId: string,
  findingStatusId: string,
  convention: string | null,
  runId: string,
  today: string,
): Promise<void> {
  const latest = await sql.query<{ page_records: unknown }>(
    `SELECT page_records FROM "ProcessingRun" WHERE id = $1::uuid AND customer_id = $2::uuid`,
    [runId, customerId],
  );
  const records = isRecord(latest.rows[0]?.page_records) ? latest.rows[0].page_records : {};
  const findings = await sql.query<{
    invoice_id: string;
    time_limit: string | null;
    file_by: string | null;
    defense_only: boolean | null;
    party_kind: string | null;
  }>(
    `SELECT invoice_id, time_limit, file_by::text AS file_by, defense_only, party_kind
     FROM "Finding"
     WHERE customer_id = $1 AND processing_run_id = $2 AND finding_status_id = $3
       AND ($4::text IS NULL OR convention = $4::text)`,
    [customerId, runId, findingStatusId, convention],
  );
  if (findings.rows.length === 0) throw new FindingStatusError(NOT_IN_LATEST);
  if (records.money_policy !== MONEY_POLICY) throw new FindingStatusError(RUN_CHECKS_FOR_MONEY);
  for (const finding of findings.rows) {
    if (finding.defense_only === true) throw new FindingStatusError("Defense only — for review.");
    if (finding.time_limit !== "open") throw new FindingStatusError(closedReason(finding.time_limit));
    if (finding.party_kind === "terminal") {
      const problem = sendFileByProblem(today, finding.file_by);
      if (problem !== null) throw new FindingStatusError(problem);
    }
    const excluded = invoiceExclusion(records, finding.invoice_id);
    if (excluded !== null) throw new FindingStatusError(excluded);
  }
}

function invoiceExclusion(records: Record<string, unknown>, invoiceId: string): string | null {
  const invoices = records.invoices;
  if (!isRecord(invoices)) return null;
  let replaced = false;
  let refused = false;
  for (const key of ["day0", "day1"]) {
    const rows = invoices[key];
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!isRecord(row) || row.invoice_id !== invoiceId) continue;
      if (typeof row.superseded_by === "string" && row.superseded_by !== "") replaced = true;
      if (row.do_not_pursue === true) refused = true;
    }
  }
  if (replaced) return REPLACED;
  if (refused) return DO_NOT_PURSUE;
  return null;
}

/** Why an open terminal finding cannot be sent. Null means the deadline day is still allowed. */
export function sendFileByProblem(today: string, fileBy: string | null): string | null {
  const day = fileBy?.slice(0, 10) ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return FILE_BY_MISSING;
  if (today > day) return DEADLINE_PASSED;
  return null;
}

function closedReason(timeLimit: string | null): string {
  if (timeLimit === "expired") return "That finding is outside the time limit.";
  if (timeLimit === "straddles") return "Charge dates fall on both sides of a boundary.";
  if (timeLimit === "unknown") return "The time limit could not be checked.";
  if (timeLimit === "contract") return "Contract review — FMC eligibility not assessed.";
  return "Not checked.";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Locks the customer, then the status's invoice. The status is locked after, by lockStatus. */
async function lockCustomer(sql: Sql, customerId: string, findingStatusId: string): Promise<void> {
  await sql.query(`SELECT 1 FROM "Customer" WHERE id = $1::uuid FOR UPDATE`, [customerId]);
  await sql.query(
    `SELECT 1 FROM "Invoice" i
     JOIN "FindingStatus" s ON s.invoice_id = i.id AND s.customer_id = i.customer_id
     WHERE s.id = $1::uuid AND s.customer_id = $2::uuid
     FOR UPDATE OF i`,
    [findingStatusId, customerId],
  );
}

async function lockStatus(sql: Sql, customerId: string, findingStatusId: string): Promise<StatusRow> {
  const found = await sql.query<StatusRow>(
    `SELECT id, invoice_id, status, approved_convention, agreed_amount::text AS agreed_amount, agreed_currency
     FROM "FindingStatus"
     WHERE id = $1::uuid AND customer_id = $2::uuid
     FOR UPDATE`,
    [findingStatusId, customerId],
  );
  const row = found.rows[0];
  if (row === undefined) throw new FindingStatusError("That finding status was not found.");
  return row;
}

async function applyWrite(sql: Sql, id: string, write: StatusWrite): Promise<void> {
  if (write.status === "validated") {
    await sql.query(`UPDATE "FindingStatus" SET status = 'validated' WHERE id = $1::uuid`, [id]);
    return;
  }
  if (write.status === "dropped") {
    await sql.query(`UPDATE "FindingStatus" SET status = 'dropped', drop_reason = $2 WHERE id = $1::uuid`, [
      id,
      write.dropReason,
    ]);
    return;
  }
  throw new FindingStatusError(`A finding cannot go from ${write.status} this way.`);
}

async function insertAudit(
  sql: Sql,
  input: {
    customerId: string;
    actor: string;
    findingStatusId: string;
    invoiceId: string;
    from: string;
    to: string;
    submissionId?: string;
  },
): Promise<void> {
  const payload: Record<string, string> = {
    finding_status_id: input.findingStatusId,
    invoice_id: input.invoiceId,
    from: input.from,
    to: input.to,
  };
  if (input.submissionId !== undefined) payload.submission_id = input.submissionId;
  await sql.query(
    `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
     VALUES ($1::uuid, $2, 'finding_status', $3::jsonb)`,
    [input.customerId, input.actor.trim(), JSON.stringify(payload)],
  );
}

async function transaction<T>(sql: Sql, run: () => Promise<T>): Promise<T> {
  await sql.query("BEGIN");
  try {
    const result = await run();
    await sql.query("COMMIT");
    return result;
  } catch (error) {
    await sql.query("ROLLBACK");
    throw error;
  }
}

function asStatus(value: string): FindingStatusName {
  if ((FINDING_STATUSES as readonly string[]).includes(value)) return value as FindingStatusName;
  throw new FindingStatusError("That finding status was not found.");
}

function clean(value: string | undefined): string | null {
  if (value === undefined) return null;
  const text = value.trim();
  return text === "" ? null : text;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}
