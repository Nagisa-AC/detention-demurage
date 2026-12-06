import type { ReviewSql } from "./review-data";

/** The carrier a dispute on an invoice was sent to. `name` comes from the latest settings, when they have one. */
export type SentCarrier = { id: string; name: string | null };

/**
 * The carrier the invoice's latest send went to, or null when no finding on it was ever sent.
 * A send needs the invoice approved, so the carrier is the one on the latest review-v1 approval
 * made at or before that send. Changing the carrier later does not change where it was sent.
 * Read only: nothing here writes.
 */
export async function readSentCarrier(sql: ReviewSql, customerId: string, invoiceId: string): Promise<SentCarrier | null> {
  const sent = await sql.query<{ party_id: string | null; names: unknown }>(
    `SELECT (
              SELECT e.payload->>'party_id'
              FROM "AuditEvent" e
              WHERE e.customer_id = s.customer_id
                AND e.action = 'review_decision'
                AND e.payload->>'outcome' = 'approved'
                AND e.payload->>'review_policy' = 'review-v1'
                AND e.payload->>'invoice_id' = fs.invoice_id::text
                AND e.at <= s.sent_at
              ORDER BY e.at DESC, e.id DESC
              LIMIT 1
            ) AS party_id,
            (
              SELECT v.config->'party_names'
              FROM "CustomerConfigVersion" v
              WHERE v.customer_id = s.customer_id
              ORDER BY v.version DESC
              LIMIT 1
            ) AS names
     FROM "FindingSubmission" s
     JOIN "FindingStatus" fs ON fs.id = s.finding_status_id AND fs.customer_id = s.customer_id
     WHERE s.customer_id = $1::uuid AND fs.invoice_id = $2::uuid
     ORDER BY s.sent_at DESC, s.id DESC
     LIMIT 1`,
    [customerId, invoiceId],
  );
  const row = sent.rows[0];
  if (row === undefined) return null;
  if (row.party_id === null || row.party_id === "") return { id: "the carrier", name: null };
  return { id: row.party_id, name: nameOf(row.names, row.party_id) };
}

function nameOf(names: unknown, id: string): string | null {
  if (typeof names !== "object" || names === null || Array.isArray(names)) return null;
  const name = (names as Record<string, unknown>)[id];
  return typeof name === "string" && name.trim() !== "" ? name.trim() : null;
}
