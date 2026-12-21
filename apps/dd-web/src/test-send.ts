import type { DeliveryInput } from "./delivery-input";

type Sql = {
  query<T extends Record<string, unknown> = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<{ rows: T[] }>;
};

/**
 * Tests only. A by-hand send of one finding with its delivery record, as the removed "Mark sent" action did, for
 * tests that need a disputed finding (replies, money, portal statuses). D3a-3 revoked record_finding_send_delivery
 * from dd_app, so the app can no longer do this: the caller passes the database owner's connection. The database
 * runs record_finding_send's rules unchanged (finding_send_checks), so a refusal is the same as before.
 */
export async function sendByHandForTest(
  owner: Sql,
  input: { customerId: string; findingStatusId: string; actor: string; sub: string; delivery: DeliveryInput; submissionId?: string },
): Promise<void> {
  await owner.query("BEGIN");
  try {
    const row = await owner.query<{ invoice_id: string; status: string }>(
      `SELECT invoice_id, status FROM "FindingStatus" WHERE id = $1 AND customer_id = $2`,
      [input.findingStatusId, input.customerId],
    );
    const found = row.rows[0];
    if (found === undefined) throw new Error("That finding status was not found.");
    const submissionId =
      input.submissionId ??
      (await owner.query<{ id: string }>(`INSERT INTO "Submission" (customer_id) VALUES ($1) RETURNING id`, [input.customerId])).rows[0]?.id;
    await owner.query(`SELECT record_finding_send_delivery($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8::date, $9, $10)`, [
      input.customerId,
      input.findingStatusId,
      submissionId,
      input.sub,
      input.actor,
      input.delivery.channel,
      input.delivery.recipient,
      input.delivery.sentOn,
      input.delivery.reference,
      input.delivery.note ?? null,
    ]);
    await owner.query(
      `INSERT INTO "AuditEvent" (customer_id, actor, action, payload) VALUES ($1::uuid, $2, 'finding_status', $3::jsonb)`,
      [
        input.customerId,
        input.actor,
        JSON.stringify({ finding_status_id: input.findingStatusId, invoice_id: found.invoice_id, from: found.status, to: "disputed", submission_id: submissionId }),
      ],
    );
    await owner.query("COMMIT");
  } catch (error) {
    await owner.query("ROLLBACK");
    throw error;
  }
}
