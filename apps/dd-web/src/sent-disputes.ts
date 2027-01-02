import { field, list, text, type CorrespondenceKind } from "./dispute-packages";
import type { DisputeRowRef } from "./dispute-correspondence";
import { isUuid } from "./intake/limits";
import type { ReviewSql } from "./review-data";

/** Withdrawn comes before bounced, and bounced before what the sends came to (staff_sent_disputes). */
export type SentStatus = "sending" | "uncertain" | "sent" | "bounced" | "withdrawn";

/** One dispute that was sent, whatever became of it. A resend is the same dispute, with the same reference. */
export type SentDispute = DisputeRowRef & {
  id: string;
  reference: string;
  recipientEmail: string;
  /** Sent as a late request, after the carrier's dispute window had passed. */
  late: boolean;
  /** The New York day of the first send. */
  sentOn: string;
  status: SentStatus;
  /** The newest email recorded as coming back, a bounce or an automatic reply included. */
  latest: { kind: CorrespondenceKind; receivedOn: string } | null;
};

/** total counts every match; rows holds the newest of them, at most 50. */
export type SentDisputes = { total: number; rows: SentDispute[] };

/** customerId null reads every customer's. The search runs in the database, over every dispute. */
export async function readSentDisputes(sql: ReviewSql, input: { customerId: string | null; search: string }): Promise<SentDisputes> {
  if (input.customerId !== null && !isUuid(input.customerId)) return { total: 0, rows: [] };
  // Postgres text cannot hold a NUL, so one never reaches the query.
  const result = await sql.query<{ v: unknown }>(`SELECT staff_sent_disputes($1::uuid, $2, clock_timestamp()) AS v`, [input.customerId, input.search.replaceAll("\u0000", "")]);
  return parseSentDisputes(result.rows[0]?.v);
}

function parseSentDisputes(value: unknown): SentDisputes {
  return {
    total: Number(field(value, "total") ?? 0),
    rows: list(field(value, "rows")).map((row) => {
      const latest = field(row, "latest");
      return {
        id: text(row, "id") ?? "",
        customerId: text(row, "customer_id") ?? "",
        customer: text(row, "customer") ?? "",
        invoiceId: text(row, "invoice_id") ?? "",
        invoiceNumber: text(row, "invoice_number") ?? "",
        carrier: text(row, "carrier") ?? "",
        reference: text(row, "reference") ?? "",
        recipientEmail: text(row, "recipient_email") ?? "",
        late: field(row, "late") === true,
        sentOn: text(row, "sent_on") ?? "",
        status: (text(row, "status") ?? "uncertain") as SentStatus,
        latest: text(latest, "kind") === null ? null : { kind: text(latest, "kind") as CorrespondenceKind, receivedOn: text(latest, "received_on") ?? "" },
      };
    }),
  };
}
