import { readFileStatuses } from "./read-status";
import { reviewMessage, rollback } from "./review-actions";
import type { ReviewSql } from "./review-data";
import type { Reviewer } from "./session";

export const READ_AGAIN_QUEUED = "Queued. The file will be read again.";
export const READ_AGAIN_BUSY = "This file is already waiting to be read or being read.";
export const READ_AGAIN_CHANGED = "This file changed since you opened it. Reload.";
export const READ_AGAIN_NOT_FAILED = "This file can't be read again.";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Puts a failed read back in the worker's queue: the same reset as the worker's requeueRun
 * (scripts/requeue-run.sh), on the same run, as the same database role. Only for a failed extract run of this
 * customer whose file has no invoice and that no worker holds. The run row is locked first, so of two clicks
 * one queues the read and the other is refused. A run the worker is writing is never waited on.
 */
export async function readAgain(
  sql: ReviewSql,
  input: { customerId: string; runId: string; stamp: string; reviewer: Reviewer },
): Promise<{ ok: boolean; message: string }> {
  const { customerId, runId, stamp, reviewer } = input;
  if (!UUID.test(customerId) || !UUID.test(runId)) return { ok: false, message: READ_AGAIN_NOT_FAILED };
  await sql.query("BEGIN");
  try {
    const refuse = async (message: string) => {
      await rollback(sql);
      return { ok: false, message };
    };
    const owned = await sql.query<{ document_id: string }>(
      `SELECT document_id FROM "ProcessingRun"
       WHERE id = $1::uuid AND customer_id = $2::uuid AND kind = 'extract' AND document_id IS NOT NULL AND invoice_id IS NULL`,
      [runId, customerId],
    );
    const documentId = owned.rows[0]?.document_id;
    if (documentId === undefined) return await refuse(READ_AGAIN_NOT_FAILED);
    const locked = await sql.query(`SELECT id FROM "ProcessingRun" WHERE id = $1::uuid FOR UPDATE SKIP LOCKED`, [runId]);
    if (locked.rows.length === 0) return await refuse(READ_AGAIN_BUSY);
    // Read after the lock, so this is the run as it stands now, by the same classification the pages show.
    const status = (await readFileStatuses(sql, { customerId, documentId })).get(documentId);
    if (status?.kind === "reading") return await refuse(READ_AGAIN_BUSY);
    if (status?.kind !== "failed" || !status.failure.retry) return await refuse(READ_AGAIN_NOT_FAILED);
    if (status.failure.runId !== runId || status.failure.stamp !== stamp) return await refuse(READ_AGAIN_CHANGED);
    // The reset clears the stored failure, so the audit event keeps the reason staff saw.
    await sql.query(
      `INSERT INTO "AuditEvent" (customer_id, actor, action, payload) VALUES ($1::uuid, $2, 'read_again', $3::jsonb)`,
      [customerId, reviewer.name, JSON.stringify({ document_id: documentId, run_id: runId, reviewer_sub: reviewer.sub, reason: status.failure.reason })],
    );
    const reset = await sql.query(
      `UPDATE "ProcessingRun"
       SET finished_at = NULL, attempts = 0, lease_token = NULL, leased_at = NULL, page_records = NULL
       WHERE id = $1::uuid AND customer_id = $2::uuid AND kind = 'extract' AND invoice_id IS NULL
       RETURNING id`,
      [runId, customerId],
    );
    if (reset.rows.length !== 1) return await refuse(READ_AGAIN_NOT_FAILED);
    await sql.query("COMMIT");
    return { ok: true, message: READ_AGAIN_QUEUED };
  } catch (error) {
    await rollback(sql);
    const message = refusal(error);
    if (message === null) throw error;
    return { ok: false, message };
  }
}

/** The database's own refusals: manual entry has started, or the sample audit expired or is becoming a customer. */
function refusal(error: unknown): string | null {
  if (error instanceof Error && "code" in error && error.code === "55000") return error.message;
  return reviewMessage(error);
}
