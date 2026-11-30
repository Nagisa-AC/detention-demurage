import type { ReviewSql } from "./review-data";

const SAVED = "The unpaid mark could not be saved.";
const NOTE = "Say who reported the invoice unpaid and how they know.";

const KNOWN = [
  "That invoice must be approved.",
  "That invoice is already marked unpaid.",
  "That mark is not for this customer.",
  "That row is already a withdrawal.",
  "A withdrawal names the same invoice.",
  "That mark was already withdrawn.",
  "An unpaid mark cannot be edited.",
  "That customer does not exist.",
];

export type UnpaidResult = { ok: true } | { ok: false; message: string };

export type LiveUnpaid = {
  id: string;
  invoiceId: string;
};

export async function loadLiveUnpaid(sql: ReviewSql, customerId: string): Promise<LiveUnpaid[]> {
  const result = await sql.query<{ id: string; invoice_id: string }>(
    `SELECT id, invoice_id
     FROM "InvoiceUnpaid"
     WHERE customer_id = $1
       AND supersedes_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM "InvoiceUnpaid" undo WHERE undo.supersedes_id = "InvoiceUnpaid".id
       )`,
    [customerId],
  );
  return result.rows.map((row) => ({ id: row.id, invoiceId: row.invoice_id }));
}

/**
 * Mark an approved invoice still unpaid, or withdraw that mark.
 * withdraw true writes an undo row. The note is required either way.
 * The audit row is written by the database trigger, and it stores ids only.
 */
export async function saveUnpaidMark(
  sql: ReviewSql,
  input: { invoiceId: string; note: string; actor: string; withdraw: boolean },
): Promise<UnpaidResult> {
  const note = input.note.trim();
  if (note === "" || note.length > 500) return { ok: false, message: NOTE };
  const actor = input.actor.trim();
  if (actor === "" || actor.length > 200) return { ok: false, message: SAVED };
  try {
    await sql.query("BEGIN");
    const header = await sql.query<{ customer_id: string }>(
      `SELECT customer_id FROM "Invoice" WHERE id = $1`,
      [input.invoiceId],
    );
    const customerId = header.rows[0]?.customer_id;
    if (customerId === undefined) {
      await sql.query("ROLLBACK");
      return { ok: false, message: SAVED };
    }
    const current = (await loadLiveUnpaid(sql, customerId)).find((mark) => mark.invoiceId === input.invoiceId) ?? null;
    if (input.withdraw) {
      if (current === null) {
        await sql.query("ROLLBACK");
        return { ok: false, message: "That mark was already withdrawn." };
      }
      await insertWithdrawal(sql, customerId, current, note, actor);
    } else if (current === null) {
      await insertMark(sql, customerId, input.invoiceId, note, actor);
    }
    await sql.query("COMMIT");
    return { ok: true };
  } catch (error) {
    await rollback(sql);
    return { ok: false, message: messageOf(error) };
  }
}

async function insertMark(sql: ReviewSql, customerId: string, invoiceId: string, note: string, actor: string): Promise<void> {
  await sql.query(
    `INSERT INTO "InvoiceUnpaid" (customer_id, invoice_id, note, created_by)
     VALUES ($1::uuid, $2::uuid, $3, $4)`,
    [customerId, invoiceId, note, actor],
  );
}

async function insertWithdrawal(
  sql: ReviewSql,
  customerId: string,
  mark: LiveUnpaid,
  note: string,
  actor: string,
): Promise<void> {
  await sql.query(
    `INSERT INTO "InvoiceUnpaid" (customer_id, invoice_id, note, created_by, supersedes_id)
     VALUES ($1::uuid, $2::uuid, $3, $4, $5::uuid)`,
    [customerId, mark.invoiceId, note, actor, mark.id],
  );
}

function messageOf(error: unknown): string {
  const text = error instanceof Error ? error.message : "";
  for (const message of KNOWN) {
    if (text.includes(message)) return message;
  }
  if (text.includes("InvoiceUnpaid_note_check") || text.includes("InvoiceUnpaid_created_by_check")) return NOTE;
  return SAVED;
}

async function rollback(sql: ReviewSql): Promise<void> {
  try {
    await sql.query("ROLLBACK");
  } catch {
    // The connection may already have rolled back.
  }
}
