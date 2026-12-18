import { reviewMessage } from "./review-actions";
import type { ReviewSql } from "./review-data";
import type { Reviewer } from "./session";

/**
 * Carrier dispute contacts, per customer and carrier (Biller). Rows are append-only: a change adds a row that
 * supersedes the old one, and retiring adds a retired row. Writes go only through record_carrier_dispute_contact()
 * and retire_carrier_dispute_contact(), which lock the customer and refuse a change to a row that is no longer current.
 */

export type ContactChannel = "email" | "carrier_portal";
export type ContactScope = "all_invoices" | "limited";
/** Which charges a contact takes disputes for (E7). */
export type ContactChargeType = "demurrage" | "detention" | "both";

export type ContactRow = {
  id: string;
  channel: ContactChannel;
  email: string | null;
  portalUrl: string | null;
  scope: ContactScope;
  scopeNote: string | null;
  chargeType: ContactChargeType;
  /** Office or desk, free text. Null means any office. */
  office: string | null;
  sourceRef: string;
  verifiedAt: string;
  verifiedBy: string;
  retireReason: string | null;
};

/** current: still in use. replaced: a later row superseded it. retired: the row that records a retirement. */
export type ContactHistoryRow = ContactRow & { state: "current" | "replaced" | "retired" };

export type CarrierContacts = {
  billerId: string;
  partyId: string;
  kind: string;
  current: ContactRow[];
  /** Every row for this carrier, newest first, the current ones included. */
  history: ContactHistoryRow[];
};

export type ContactsView = { customerId: string; customerName: string; carriers: CarrierContacts[] };

/** The form field a refusal belongs to, when it is about one field. */
export type ContactField = "destination" | "scopeNote" | "office" | "sourceRef" | "reason";

export type ContactResult = { ok: true; id: string } | { ok: false; message: string; field?: ContactField };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The same pattern the table's check uses, so a value that passes here is never refused there.
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const PORTAL = /^https:\/\/\S+$/;
const CHANGED = "This changed since you opened it. Reload.";

function currentRow(row: ContactHistoryRow): ContactRow {
  return {
    id: row.id,
    channel: row.channel,
    email: row.email,
    portalUrl: row.portalUrl,
    scope: row.scope,
    scopeNote: row.scopeNote,
    chargeType: row.chargeType,
    office: row.office,
    sourceRef: row.sourceRef,
    verifiedAt: row.verifiedAt,
    verifiedBy: row.verifiedBy,
    retireReason: row.retireReason,
  };
}

export async function readDisputeContacts(sql: ReviewSql, customerId: string): Promise<ContactsView | null> {
  if (!UUID.test(customerId)) return null;
  const customer = await sql.query<{ id: string; name: string }>(`SELECT id, display_name AS name FROM "Customer" WHERE id = $1::uuid`, [customerId]);
  const found = customer.rows[0];
  if (found === undefined) return null;
  const billers = await sql.query<{ id: string; party_id: string; kind: string }>(
    `SELECT id, party_id, kind FROM "Biller" WHERE customer_id = $1::uuid ORDER BY party_id, id`,
    [customerId],
  );
  const rows = await sql.query<{
    id: string;
    biller_id: string;
    channel: ContactChannel;
    email: string | null;
    portal_url: string | null;
    scope: ContactScope;
    scope_note: string | null;
    charge_type: ContactChargeType;
    office: string | null;
    source_ref: string;
    verified_at: Date | string;
    verified_by_name: string;
    retired: boolean;
    retire_reason: string | null;
    superseded: boolean;
  }>(
    `SELECT c.id, c.biller_id, c.channel, c.email, c.portal_url, c.scope, c.scope_note, c.charge_type, c.office, c.source_ref, c.verified_at,
            c.verified_by_name, c.retired, c.retire_reason,
            EXISTS (SELECT 1 FROM "CarrierDisputeContact" n WHERE n.supersedes_id = c.id) AS superseded
     FROM "CarrierDisputeContact" c
     WHERE c.customer_id = $1::uuid
     ORDER BY c.verified_at DESC, c.id DESC`,
    [customerId],
  );
  const carriers = billers.rows.map((biller): CarrierContacts => {
    const history = rows.rows
      .filter((row) => row.biller_id === biller.id)
      .map((row): ContactHistoryRow => ({
        id: row.id,
        channel: row.channel,
        email: row.email,
        portalUrl: row.portal_url,
        scope: row.scope,
        scopeNote: row.scope_note,
        chargeType: row.charge_type,
        office: row.office,
        sourceRef: row.source_ref,
        verifiedAt: row.verified_at instanceof Date ? row.verified_at.toISOString() : String(row.verified_at),
        verifiedBy: row.verified_by_name,
        retireReason: row.retire_reason,
        state: row.retired ? "retired" : row.superseded ? "replaced" : "current",
      }));
    return {
      billerId: biller.id,
      partyId: biller.party_id,
      kind: biller.kind,
      current: history.filter((row) => row.state === "current").map(currentRow),
      history,
    };
  });
  return { customerId: found.id, customerName: found.name, carriers };
}

export type ContactInput = {
  customerId: string;
  billerId: string;
  /** The current row this one replaces, or null for a new destination. */
  replaces: string | null;
  channel: ContactChannel;
  email: string | null;
  portalUrl: string | null;
  scope: ContactScope;
  scopeNote: string | null;
  /** Left out means both, the D1a behavior. */
  chargeType?: ContactChargeType;
  /** Left out or blank means any office. */
  office?: string | null;
  sourceRef: string;
  staff: Reviewer;
};

/** Checks the input in plain words, then records through the database function. */
export async function addDisputeContact(sql: ReviewSql, input: ContactInput): Promise<ContactResult> {
  if (!UUID.test(input.customerId) || !UUID.test(input.billerId)) return { ok: false, message: "That carrier was not found for this customer." };
  if (input.replaces !== null && !UUID.test(input.replaces)) return { ok: false, message: CHANGED };
  const email = (input.email ?? "").trim();
  const portalUrl = (input.portalUrl ?? "").trim();
  if (input.channel === "email") {
    if (!EMAIL.test(email) || email.length > 254) return { ok: false, message: "Enter one email address.", field: "destination" };
  } else if (input.channel === "carrier_portal") {
    if (!PORTAL.test(portalUrl) || portalUrl.length > 2000) return { ok: false, message: "Enter a portal address that starts with https://.", field: "destination" };
  } else {
    return { ok: false, message: "Choose email or carrier portal." };
  }
  const scopeNote = (input.scopeNote ?? "").trim();
  if (input.scope === "limited") {
    if (scopeNote.length < 3) return { ok: false, message: "Say where this contact applies.", field: "scopeNote" };
    if (scopeNote.length > 500) return { ok: false, message: "Keep where this contact applies to 500 characters.", field: "scopeNote" };
  } else if (input.scope !== "all_invoices") {
    return { ok: false, message: "Say where this contact applies." };
  }
  const chargeType = input.chargeType ?? "both";
  if (chargeType !== "demurrage" && chargeType !== "detention" && chargeType !== "both") {
    return { ok: false, message: "Choose demurrage, detention or both." };
  }
  const office = (input.office ?? "").trim();
  if (office !== "" && (office.length < 2 || office.length > 200)) return { ok: false, message: "Keep the office or desk between 2 and 200 characters.", field: "office" };
  const sourceRef = input.sourceRef.trim();
  if (sourceRef.length < 3) return { ok: false, message: "Say where this contact came from.", field: "sourceRef" };
  if (sourceRef.length > 2000) return { ok: false, message: "Keep where this contact came from to 2,000 characters.", field: "sourceRef" };
  return write(() =>
    sql.query<{ id: string }>(
      `SELECT record_carrier_dispute_contact($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) AS id`,
      [
        input.customerId,
        input.billerId,
        input.replaces,
        input.channel,
        input.channel === "email" ? email : null,
        input.channel === "carrier_portal" ? portalUrl : null,
        input.scope,
        input.scope === "limited" ? scopeNote : null,
        sourceRef,
        chargeType,
        office === "" ? null : office,
        input.staff.sub,
        input.staff.name,
      ],
    ),
  );
}

/** Retires a current row. The row and its history stay; drafts already stored keep the contact they used. */
export async function retireDisputeContact(
  sql: ReviewSql,
  input: { customerId: string; contactId: string; reason: string; staff: Reviewer },
): Promise<ContactResult> {
  if (!UUID.test(input.customerId) || !UUID.test(input.contactId)) return { ok: false, message: CHANGED };
  const reason = input.reason.trim();
  if (reason.length < 3) return { ok: false, message: "Enter a reason for retiring this contact.", field: "reason" };
  if (reason.length > 500) return { ok: false, message: "Keep the reason to 500 characters.", field: "reason" };
  return write(() =>
    sql.query<{ id: string }>(`SELECT retire_carrier_dispute_contact($1::uuid, $2::uuid, $3, $4, $5) AS id`, [
      input.customerId,
      input.contactId,
      reason,
      input.staff.sub,
      input.staff.name,
    ]),
  );
}

async function write(run: () => Promise<{ rows: { id: string }[] }>): Promise<ContactResult> {
  try {
    const result = await run();
    const id = result.rows[0]?.id;
    if (id === undefined) return { ok: false, message: CHANGED };
    return { ok: true, id };
  } catch (error) {
    const message = reviewMessage(error);
    if (message !== null) return { ok: false, message };
    throw error;
  }
}
