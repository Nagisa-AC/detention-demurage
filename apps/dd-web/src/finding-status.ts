import {
  APPROVAL_PAUSED,
  FINDING_STATUSES,
  FindingStatusError,
  MONEY_POLICY,
  RUN_CHECKS_FOR_MONEY,
  approvalPaused,
  newYorkDate,
  LEDGER_KINDS,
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
  type StaffStep,
  type StatusWrite,
} from "dd-core";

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
      actor: string;
      source: "customer" | "staff";
      convention: "day0" | "day1";
      instructionNote?: string;
    }
  | { to: "accepted"; actor: string; replyRef: string; agreedAmount: string }
  | { to: "rejected"; actor: string; replyRef: string }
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
    if (step.to === "accepted" && approvalPaused()) throw new FindingStatusError(APPROVAL_PAUSED);
    const runId = step.to === "accepted" ? await freshRun(sql, input.customerId, RUN_AGAIN, input.findingStatusId) : null;
    const row = await lockStatus(sql, input.customerId, input.findingStatusId);
    const planned = await planCommand(sql, input.customerId, row, step, runId);
    await applyWrite(sql, row.id, planned);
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

export async function disputeFromSendGate(
  sql: Sql,
  input: { customerId: string; findingStatusId: string; actor: string; submissionId: string; today?: string },
): Promise<void> {
  if (approvalPaused()) throw new FindingStatusError(APPROVAL_PAUSED);
  await transaction(sql, async () => {
    const runId = await freshRun(sql, input.customerId, RUN_AGAIN, input.findingStatusId);
    const row = await lockStatus(sql, input.customerId, input.findingStatusId);
    await assertSendable(sql, input.customerId, row.id, runId, input.today ?? newYorkDate());
    await assertAuthorized(sql, input.customerId, row.id, runId, conventionOf(row.approved_convention));
    const planned = planSendTransition(asStatus(row.status));
    await sql.query(
      `UPDATE "FindingStatus" SET status = 'disputed', submission_id = $2::uuid WHERE id = $1::uuid`,
      [row.id, input.submissionId],
    );
    await insertAudit(sql, {
      customerId: input.customerId,
      actor: input.actor,
      findingStatusId: row.id,
      invoiceId: row.invoice_id,
      from: row.status,
      to: planned.status,
      submissionId: input.submissionId,
    });
  });
}

export async function recordLedgerEntry(
  sql: Sql,
  input: {
    customerId: string;
    findingStatusId?: string;
    chargeLineId?: string;
    amount: string;
    currency: string;
    kind: string;
    recordedBy: string;
    proofRef?: string;
    reversesEntryId?: string;
  },
): Promise<string> {
  if (!(LEDGER_KINDS as readonly string[]).includes(input.kind)) {
    throw new FindingStatusError("That ledger kind is not one of the recorded kinds.");
  }
  const kind = input.kind as LedgerKind;
  if (input.findingStatusId === undefined && input.chargeLineId === undefined) {
    throw new FindingStatusError("A ledger entry names a finding or a charge line.");
  }
  const recordedBy = input.recordedBy.trim();
  if (recordedBy === "") throw new FindingStatusError("A ledger entry needs the name of who recorded it.");
  return transaction(sql, async () => {
    if (kind === "reversed") return insertReversal(sql, input, recordedBy);
    if (isQualifyingKind(kind)) return insertQualifying(sql, input, kind, recordedBy);
    return insertEntry(sql, { ...input, kind, recordedBy, proofRef: clean(input.proofRef) });
  });
}

/** Invoices whose latest successful rules run no longer produces a decided finding. */
export async function readFindingMismatches(
  sql: Sql,
): Promise<{ customerId: string; invoiceId: string; message: string }[]> {
  const runs = await sql.query<{ customer_id: string; invoice_ids: unknown; status_ids: string[] | null }>(
    `SELECT r.customer_id,
            r.page_records->'invoice_ids' AS invoice_ids,
            ARRAY(
              SELECT f.finding_status_id::text
              FROM "Finding" f
              WHERE f.processing_run_id = r.id AND f.finding_status_id IS NOT NULL
            ) AS status_ids
     FROM (
       SELECT DISTINCT ON (customer_id) id, customer_id, page_records
       FROM "ProcessingRun"
       WHERE kind = 'rules' AND finished_at IS NOT NULL
         AND (page_records->>'failed') IS DISTINCT FROM 'true'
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
    })),
  );
}

async function planCommand(
  sql: Sql,
  customerId: string,
  row: StatusRow,
  step: StaffStep | Extract<StaffCommand, { to: "accepted" }>,
  runId: string | null,
): Promise<StatusWrite> {
  if (step.to !== "accepted") return planStaffTransition(asStatus(row.status), step);
  if (approvalPaused()) throw new FindingStatusError(APPROVAL_PAUSED);
  if (runId === null) throw new FindingStatusError(RUN_AGAIN);
  const convention = conventionOf(row.approved_convention);
  await assertAuthorized(sql, customerId, row.id, runId, convention);
  const disputable = await conventionAmount(sql, customerId, row.id, convention, runId);
  return planStaffTransition(asStatus(row.status), {
    ...step,
    disputableAmount: disputable.amount,
    currency: disputable.currency,
  });
}

async function insertQualifying(
  sql: Sql,
  input: {
    customerId: string;
    findingStatusId?: string;
    chargeLineId?: string;
    amount: string;
    currency: string;
    proofRef?: string;
    reversesEntryId?: string;
  },
  kind: LedgerKind,
  recordedBy: string,
): Promise<string> {
  const proofRef = clean(input.proofRef);
  if (proofRef === null) throw new FindingStatusError("A qualifying entry needs a proof reference.");
  if (input.findingStatusId === undefined) {
    return insertEntry(sql, { ...input, kind, recordedBy, proofRef });
  }
  const row = await lockStatus(sql, input.customerId, input.findingStatusId);
  if (row.agreed_amount === null || row.agreed_currency === null) {
    throw new FindingStatusError(`A finding cannot go from ${row.status} to realized.`);
  }
  if (input.currency !== row.agreed_currency) {
    throw new FindingStatusError("The entry currency does not match the agreement.");
  }
  const entries = await ledgerViews(sql, input.customerId, row.id);
  const next = planQualifyingEntry(asStatus(row.status), row.agreed_amount, entries, input.amount);
  const id = await insertEntry(sql, { ...input, kind, recordedBy, proofRef, findingStatusId: row.id });
  if (row.status !== next) {
    await sql.query(`UPDATE "FindingStatus" SET status = 'realized' WHERE id = $1::uuid`, [row.id]);
    await insertAudit(sql, {
      customerId: input.customerId,
      actor: recordedBy,
      findingStatusId: row.id,
      invoiceId: row.invoice_id,
      from: row.status,
      to: "realized",
      ledgerEntryId: id,
    });
  }
  return id;
}

async function insertReversal(
  sql: Sql,
  input: {
    customerId: string;
    findingStatusId?: string;
    chargeLineId?: string;
    amount: string;
    currency: string;
    proofRef?: string;
    reversesEntryId?: string;
  },
  recordedBy: string,
): Promise<string> {
  if (input.findingStatusId === undefined || input.reversesEntryId === undefined) {
    throw new FindingStatusError("A reversal names the entry it undoes.");
  }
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
  return insertEntry(sql, {
    ...input,
    kind: "reversed",
    recordedBy,
    proofRef: clean(input.proofRef),
    findingStatusId: row.id,
    reversesEntryId: target.id,
  });
}

async function insertEntry(
  sql: Sql,
  input: {
    customerId: string;
    findingStatusId?: string;
    chargeLineId?: string;
    amount: string;
    currency: string;
    kind: LedgerKind;
    recordedBy: string;
    proofRef: string | null;
    reversesEntryId?: string;
  },
): Promise<string> {
  const inserted = await sql.query<{ id: string }>(
    `INSERT INTO "LedgerEntry" (
       customer_id, finding_status_id, charge_line_id, amount, currency, kind, recorded_by, proof_ref, reverses_entry_id
     ) VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4::numeric, $5, $6, $7, $8, $9::uuid
     ) RETURNING id`,
    [
      input.customerId,
      input.findingStatusId ?? null,
      input.chargeLineId ?? null,
      input.amount,
      input.currency,
      input.kind,
      input.recordedBy,
      input.proofRef,
      input.reversesEntryId ?? null,
    ],
  );
  const id = inserted.rows[0]?.id;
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

const CLAIM_CHANGED = "This finding no longer matches the authorized claim.";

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

async function conventionAmount(
  sql: Sql,
  customerId: string,
  findingStatusId: string,
  convention: "day0" | "day1",
  runId: string,
): Promise<{ amount: string; currency: string }> {
  const found = await sql.query<{ amount: string; currency: string }>(
    `SELECT disputable_amount::text AS amount, currency
     FROM "Finding"
     WHERE customer_id = $1::uuid AND processing_run_id = $2::uuid
       AND finding_status_id = $3::uuid AND convention = $4`,
    [customerId, runId, findingStatusId, convention],
  );
  const row = found.rows[0];
  if (row === undefined) throw new FindingStatusError(NOT_IN_LATEST);
  return { amount: row.amount, currency: row.currency };
}

type ClaimRow = {
  line_ids: unknown;
  evidence: unknown;
  expected: string;
  actual: string;
  contract_version_id: string | null;
  time_limit: string | null;
  file_by: string | null;
  amount: string;
  currency: string;
  convention: string | null;
};

function claimOf(row: ClaimRow): Record<string, unknown> {
  return {
    line_ids: row.line_ids,
    evidence: row.evidence,
    expected: row.expected,
    actual: row.actual,
    contract_version_id: row.contract_version_id,
    time_limit: row.time_limit,
    file_by: row.file_by,
  };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

async function assertAuthorized(
  sql: Sql,
  customerId: string,
  findingStatusId: string,
  runId: string,
  convention: "day0" | "day1",
): Promise<void> {
  const status = await sql.query<{
    authorized_run_id: string | null;
    authorized_finding_id: string | null;
    authorized_convention: string | null;
    authorized_amount: string | null;
    authorized_currency: string | null;
    authorized_claim: unknown;
  }>(
    `SELECT authorized_run_id, authorized_finding_id, authorized_convention,
            authorized_amount::text AS authorized_amount, authorized_currency, authorized_claim
     FROM "FindingStatus"
     WHERE id = $1::uuid AND customer_id = $2::uuid`,
    [findingStatusId, customerId],
  );
  const stored = status.rows[0];
  const finding = await sql.query<ClaimRow>(
    `SELECT line_ids, evidence, expected, actual, contract_version_id, time_limit, file_by::text AS file_by,
            disputable_amount::text AS amount, currency, convention
     FROM "Finding"
     WHERE customer_id = $1::uuid AND processing_run_id = $2::uuid
       AND finding_status_id = $3::uuid AND convention = $4`,
    [customerId, runId, findingStatusId, convention],
  );
  const current = finding.rows[0];
  if (
    stored === undefined ||
    current === undefined ||
    stored.authorized_amount === null ||
    stored.authorized_currency === null ||
    stored.authorized_convention !== convention ||
    stored.authorized_claim === null ||
    stored.authorized_amount !== current.amount ||
    stored.authorized_currency !== current.currency ||
    stableJson(stored.authorized_claim) !== stableJson(claimOf(current))
  ) {
    throw new FindingStatusError(CLAIM_CHANGED);
  }
}

function conventionOf(value: string | null): "day0" | "day1" {
  if (value === "day0" || value === "day1") return value;
  throw new FindingStatusError("That convention has no finding for this status.");
}

const RUN_AGAIN = "Run the checks again first";
const DEADLINE_PASSED = "Estimated deadline passed.";
const NOT_IN_LATEST = "That finding is not in the latest checks.";
const FILE_BY_MISSING = "Estimated file-by is missing.";
const REPLACED = "That invoice was replaced.";
const DO_NOT_PURSUE = "That invoice is do not pursue.";

async function assertSendable(sql: Sql, customerId: string, findingStatusId: string, runId: string, today: string): Promise<void> {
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
     WHERE customer_id = $1 AND processing_run_id = $2 AND finding_status_id = $3`,
    [customerId, runId, findingStatusId],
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
  if (write.status === "approved") {
    await sql.query(
      `UPDATE "FindingStatus"
       SET status = 'approved', approved_convention = $2, approved_by = $3, approval_source = $4, instruction_note = $5
       WHERE id = $1::uuid`,
      [id, write.approvedConvention, write.approvedBy, write.approvalSource, write.instructionNote ?? null],
    );
    return;
  }
  if (write.status === "accepted") {
    await sql.query(
      `UPDATE "FindingStatus"
       SET status = 'accepted', reply_ref = $2, agreed_amount = $3::numeric, agreed_currency = $4
       WHERE id = $1::uuid`,
      [id, write.replyRef, write.agreedAmount, write.agreedCurrency],
    );
    return;
  }
  await sql.query(`UPDATE "FindingStatus" SET status = 'rejected', reply_ref = $2 WHERE id = $1::uuid`, [
    id,
    write.replyRef,
  ]);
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
    ledgerEntryId?: string;
  },
): Promise<void> {
  const payload: Record<string, string> = {
    finding_status_id: input.findingStatusId,
    invoice_id: input.invoiceId,
    from: input.from,
    to: input.to,
  };
  if (input.submissionId !== undefined) payload.submission_id = input.submissionId;
  if (input.ledgerEntryId !== undefined) payload.ledger_entry_id = input.ledgerEntryId;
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
