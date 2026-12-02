import type { ReviewSql } from "./review-data";

export type LiveLink = {
  id: string;
  originalInvoiceId: string;
  reissueInvoiceId: string;
};

export type ReissueCandidate = {
  id: string;
  number: string;
  invoiceDate: string | null;
};

export type ReissueChoice = {
  candidates: ReissueCandidate[];
  currentOriginalId: string | null;
  currentOriginalNumber: string | null;
  replacedByNumber: string | null;
};

export type ReissueResult = { ok: true } | { ok: false; message: string };

const REASON = "A reason is required.";
const SAVED = "The link could not be saved.";

const KNOWN = [
  "An invoice cannot replace itself.",
  "Both invoices belong to this customer.",
  "Both invoices need the same chosen billing party.",
  "Both invoices must be approved.",
  "That invoice was already replaced.",
  "That invoice already replaces another.",
  "That link would cycle.",
  "That link was already withdrawn.",
  "An undo names the same invoices as the link it withdraws.",
  "An undo withdraws a link.",
  "A reissue link cannot be edited.",
  "That customer was not found.",
];

/** Live links, oldest original first, then each successor. */
export function orderLinks(links: readonly LiveLink[]): LiveLink[] {
  const byOriginal = new Map(links.map((link) => [link.originalInvoiceId, link]));
  const reissueIds = new Set(links.map((link) => link.reissueInvoiceId));
  const starts = links
    .filter((link) => !reissueIds.has(link.originalInvoiceId))
    .sort((left, right) => left.originalInvoiceId.localeCompare(right.originalInvoiceId) || left.id.localeCompare(right.id));
  const ordered: LiveLink[] = [];
  const seen = new Set<string>();
  for (const start of starts) {
    let cursor: LiveLink | undefined = start;
    while (cursor !== undefined && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      ordered.push(cursor);
      cursor = byOriginal.get(cursor.reissueInvoiceId);
    }
  }
  const rest = links.filter((link) => !seen.has(link.id)).sort((left, right) => left.id.localeCompare(right.id));
  return [...ordered, ...rest];
}

/**
 * True when two approved invoices share a printed number and a chosen party, and are not on one live chain.
 * The same number from different parties is allowed. A missing biller row does not skip the check.
 */
export function sharesNumberOutsideChain(
  invoices: readonly { id: string; invoiceNumber: string; partyId: string | null }[],
  links: readonly LiveLink[],
): boolean {
  const members = chainMembers(links);
  const groups = new Map<string, string[]>();
  for (const invoice of invoices) {
    if (invoice.partyId === null || invoice.partyId === "") continue;
    const key = `${invoice.partyId}\u0000${invoice.invoiceNumber}`;
    const ids = groups.get(key);
    if (ids === undefined) groups.set(key, [invoice.id]);
    else ids.push(invoice.id);
  }
  for (const ids of groups.values()) {
    if (ids.length < 2) continue;
    const chain = members.get(ids[0] ?? "");
    if (chain === undefined || ids.some((id) => !chain.has(id))) return true;
  }
  return false;
}

export async function loadLiveLinks(sql: ReviewSql, customerId: string): Promise<LiveLink[]> {
  const result = await sql.query<{ id: string; original_invoice_id: string; reissue_invoice_id: string }>(
    `SELECT id, original_invoice_id, reissue_invoice_id
     FROM "InvoiceReissue"
     WHERE customer_id = $1
       AND supersedes_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM "InvoiceReissue" undo WHERE undo.supersedes_id = "InvoiceReissue".id
       )`,
    [customerId],
  );
  return result.rows.map((row) => ({
    id: row.id,
    originalInvoiceId: row.original_invoice_id,
    reissueInvoiceId: row.reissue_invoice_id,
  }));
}

/** Null when this invoice is not approved, or its biller has not been chosen. */
export async function readReissueChoice(sql: ReviewSql, invoiceId: string): Promise<ReissueChoice | null> {
  const header = await sql.query<{ customer_id: string; biller_id: string | null; approved: boolean }>(
    `SELECT i.customer_id, i.biller_id, invoice_is_approved(i.customer_id, i.id) AS approved
     FROM "Invoice" i
     WHERE i.id = $1`,
    [invoiceId],
  );
  const row = header.rows[0];
  if (row === undefined || row.approved !== true || row.biller_id === null) return null;
  const candidates = await sql.query<{ id: string; invoice_number: string; invoice_date: string | null }>(
    `SELECT i.id, i.invoice_number, i.invoice_date::text AS invoice_date
     FROM "Invoice" i
     WHERE i.customer_id = $1
       AND i.biller_id = $2
       AND i.id <> $3
       AND invoice_is_approved(i.customer_id, i.id)
     ORDER BY i.invoice_date DESC NULLS LAST, i.id DESC`,
    [row.customer_id, row.biller_id, invoiceId],
  );
  const links = await loadLiveLinks(sql, row.customer_id);
  const numbers = new Map(candidates.rows.map((item) => [item.id, item.invoice_number]));
  const current = links.find((link) => link.reissueInvoiceId === invoiceId) ?? null;
  const replaced = links.find((link) => link.originalInvoiceId === invoiceId) ?? null;
  if (current !== null && !numbers.has(current.originalInvoiceId)) {
    const named = await sql.query<{ invoice_number: string }>(
      `SELECT invoice_number FROM "Invoice" WHERE id = $1 AND customer_id = $2`,
      [current.originalInvoiceId, row.customer_id],
    );
    const number = named.rows[0]?.invoice_number;
    if (number !== undefined) numbers.set(current.originalInvoiceId, number);
  }
  const replacedNumber = replaced === null ? null : await printedNumber(sql, row.customer_id, replaced.reissueInvoiceId);
  return {
    candidates: candidates.rows.map((item) => ({
      id: item.id,
      number: item.invoice_number,
      invoiceDate: item.invoice_date === null ? null : item.invoice_date.slice(0, 10),
    })),
    currentOriginalId: current?.originalInvoiceId ?? null,
    currentOriginalNumber: current === null ? null : (numbers.get(current.originalInvoiceId) ?? null),
    replacedByNumber: replacedNumber,
  };
}

export async function saveReissueChoice(
  sql: ReviewSql,
  input: { reissueInvoiceId: string; originalInvoiceId: string; note: string; actor: string; actorSub: string },
): Promise<ReissueResult> {
  const note = input.note.trim();
  if (note === "" || note.length > 500) return { ok: false, message: REASON };
  const actor = input.actor.trim();
  if (actor === "" || actor.length > 200) return { ok: false, message: SAVED };
  const actorSub = input.actorSub.trim();
  if (actorSub === "" || actorSub.length > 200) return { ok: false, message: SAVED };
  const originalId = input.originalInvoiceId.trim();
  try {
    await sql.query("BEGIN");
    const header = await sql.query<{ customer_id: string }>(
      `SELECT customer_id FROM "Invoice" WHERE id = $1`,
      [input.reissueInvoiceId],
    );
    const customerId = header.rows[0]?.customer_id;
    if (customerId === undefined) {
      await sql.query("ROLLBACK");
      return { ok: false, message: SAVED };
    }
    const current = (await loadLiveLinks(sql, customerId)).find((link) => link.reissueInvoiceId === input.reissueInvoiceId) ?? null;
    if (originalId === "") {
      if (current !== null) await insertUndo(sql, customerId, current, note, actor, actorSub);
    } else if (current?.originalInvoiceId === originalId) {
      // The same live link needs no new row.
    } else {
      if (current !== null) await insertUndo(sql, customerId, current, note, actor, actorSub);
      await insertLink(sql, customerId, originalId, input.reissueInvoiceId, note, actor, actorSub);
    }
    await sql.query("COMMIT");
    return { ok: true };
  } catch (error) {
    await rollback(sql);
    return { ok: false, message: messageOf(error) };
  }
}

async function insertLink(
  sql: ReviewSql,
  customerId: string,
  originalInvoiceId: string,
  reissueInvoiceId: string,
  note: string,
  actor: string,
  actorSub: string,
): Promise<void> {
  await sql.query(
    `INSERT INTO "InvoiceReissue" (customer_id, original_invoice_id, reissue_invoice_id, note, created_by, created_by_sub)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6)`,
    [customerId, originalInvoiceId, reissueInvoiceId, note, actor, actorSub],
  );
}

async function insertUndo(
  sql: ReviewSql,
  customerId: string,
  link: LiveLink,
  note: string,
  actor: string,
  actorSub: string,
): Promise<void> {
  await sql.query(
    `INSERT INTO "InvoiceReissue" (
       customer_id, original_invoice_id, reissue_invoice_id, note, created_by, supersedes_id, created_by_sub
     ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::uuid, $7)`,
    [customerId, link.originalInvoiceId, link.reissueInvoiceId, note, actor, link.id, actorSub],
  );
}

async function printedNumber(sql: ReviewSql, customerId: string, invoiceId: string): Promise<string | null> {
  const named = await sql.query<{ invoice_number: string }>(
    `SELECT invoice_number FROM "Invoice" WHERE id = $1 AND customer_id = $2`,
    [invoiceId, customerId],
  );
  return named.rows[0]?.invoice_number ?? null;
}

function chainMembers(links: readonly LiveLink[]): Map<string, Set<string>> {
  const next = new Map(links.map((link) => [link.originalInvoiceId, link.reissueInvoiceId]));
  const prev = new Map(links.map((link) => [link.reissueInvoiceId, link.originalInvoiceId]));
  const members = new Map<string, Set<string>>();
  const ids = new Set<string>();
  for (const link of links) {
    ids.add(link.originalInvoiceId);
    ids.add(link.reissueInvoiceId);
  }
  for (const start of ids) {
    if (members.has(start)) continue;
    let head = start;
    const guard = new Set<string>();
    while (!guard.has(head)) {
      guard.add(head);
      const earlier = prev.get(head);
      if (earlier === undefined) break;
      head = earlier;
    }
    const chain = new Set<string>();
    let cursor: string | undefined = head;
    const walked = new Set<string>();
    while (cursor !== undefined && !walked.has(cursor)) {
      walked.add(cursor);
      chain.add(cursor);
      cursor = next.get(cursor);
    }
    for (const id of chain) members.set(id, chain);
  }
  return members;
}

function messageOf(error: unknown): string {
  const text = error instanceof Error ? error.message : "";
  for (const message of KNOWN) {
    if (text.includes(message)) return message;
  }
  if (text.includes("InvoiceReissue_note_check") || text.includes("InvoiceReissue_created_by_check")) return REASON;
  return SAVED;
}

async function rollback(sql: ReviewSql): Promise<void> {
  try {
    await sql.query("ROLLBACK");
  } catch {
    // The connection may already have rolled back.
  }
}
