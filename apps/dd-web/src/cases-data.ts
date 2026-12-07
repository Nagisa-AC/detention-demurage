import { ruleLabel } from "./findings-view";
import type { ReviewSql } from "./review-data";

/**
 * The Cases screen (I09), read from finding statuses. There is no case grouping in the data yet
 * (the Case table has no carrier, ground or stage), so each finding status past Identified is its own row.
 * Read only: nothing here writes.
 */

export type CaseTab = "open" | "waiting" | "closed";

export type CaseRow = {
  /** The FindingStatus id. */
  id: string;
  customerId: string;
  customerName: string;
  invoiceId: string;
  invoiceNumber: string;
  /** The billing party printed on the invoice. */
  carrier: string;
  rule: string;
  status: string;
  /** The current authorization's amount, as stored. Null before one is recorded. */
  amount: string | null;
  currency: string | null;
  /** Who gave the instruction: customer or staff. Null before approval. */
  approvalSource: string | null;
  /** The latest send, YYYY-MM-DD. Null when never sent. */
  sentOn: string | null;
  /** The finding from the latest finished rules run tied to this status, for the link. */
  findingId: string | null;
  /** That finding's estimated file-by date, YYYY-MM-DD. */
  fileBy: string | null;
};

const TAB_OF: Record<string, CaseTab> = {
  validated: "open",
  approved: "open",
  disputed: "waiting",
  accepted: "waiting",
  rejected: "closed",
  realized: "closed",
  dropped: "closed",
};

export function caseTab(status: string): CaseTab | null {
  return TAB_OF[status] ?? null;
}

export const STAGES: Record<string, { label: string; tone: "good" | "warn" | "bad" | "neutral" }> = {
  validated: { label: "Needs client approval", tone: "warn" },
  approved: { label: "Ready to send", tone: "neutral" },
  disputed: { label: "Sent", tone: "neutral" },
  accepted: { label: "Accepted", tone: "good" },
  realized: { label: "Recovered", tone: "good" },
  rejected: { label: "Carrier declined", tone: "bad" },
  dropped: { label: "Dropped", tone: "neutral" },
};

export function groundsText(row: Pick<CaseRow, "rule">): string {
  return ruleLabel(row.rule);
}

/** Days from today to a YYYY-MM-DD date. Negative once it has passed. */
export function daysUntil(date: string, today: string): number {
  return Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
}

/** The file-by date only matters before the dispute is sent. */
export function nextDeadline(row: CaseRow): string | null {
  return caseTab(row.status) === "open" ? row.fileBy : null;
}

/** Open cases whose file-by date falls today or in the next 7 days. */
export function deadlinesThisWeek(rows: readonly CaseRow[], today: string): number {
  return rows.filter((row) => {
    const date = nextDeadline(row);
    if (date === null) return false;
    const days = daysUntil(date, today);
    return days >= 0 && days <= 7;
  }).length;
}

const STEP_LABELS = [
  "Finding validated",
  "Client approved this carrier",
  "Send to the carrier's dispute contact",
  "Carrier has 30 days to resolve",
  "If refused: client decides on an FMC complaint",
  "Refund or credit confirmed",
] as const;

/** The step each status is on. Realized has every step done; dropped stops after validation. */
const CURRENT_STEP: Record<string, number> = {
  validated: 1,
  approved: 2,
  disputed: 3,
  rejected: 4,
  accepted: 5,
  realized: STEP_LABELS.length,
  dropped: 1,
};

export function caseSteps(status: string): { label: string; state: "done" | "current" | "todo" }[] {
  const current = CURRENT_STEP[status] ?? 0;
  return STEP_LABELS.map((label, index) => ({
    label,
    state: index < current ? "done" : index === current && status !== "dropped" ? "current" : "todo",
  }));
}

export async function readCases(sql: ReviewSql): Promise<CaseRow[]> {
  const found = await sql.query<{
    id: string;
    customer_id: string;
    customer_name: string;
    invoice_id: string;
    invoice_number: string;
    billing_party: string;
    rule: string;
    status: string;
    amount: string | null;
    currency: string | null;
    approval_source: string | null;
    sent_on: string | null;
    finding_id: string | null;
    file_by: string | null;
  }>(
    `SELECT s.id, s.customer_id, c.display_name AS customer_name, s.invoice_id, i.invoice_number, i.billing_party,
            s.rule, s.status, s.authorized_amount::text AS amount, s.authorized_currency AS currency, s.approval_source,
            (SELECT max(fs.sent_at)::date::text FROM "FindingSubmission" fs
             WHERE fs.customer_id = s.customer_id AND fs.finding_status_id = s.id) AS sent_on,
            f.id AS finding_id, f.file_by
     FROM "FindingStatus" s
     JOIN "Customer" c ON c.id = s.customer_id
     JOIN "Invoice" i ON i.id = s.invoice_id AND i.customer_id = s.customer_id
     LEFT JOIN LATERAL (
       SELECT f.id, f.file_by::text AS file_by
       FROM "Finding" f
       WHERE f.customer_id = s.customer_id AND f.finding_status_id = s.id
         AND f.processing_run_id = (
           SELECT r.id FROM "ProcessingRun" r
           WHERE r.customer_id = s.customer_id AND r.kind = 'rules' AND r.finished_at IS NOT NULL
           ORDER BY r.finished_at DESC, r.id DESC
           LIMIT 1
         )
       ORDER BY (f.convention = s.approved_convention) DESC NULLS LAST, f.id
       LIMIT 1
     ) f ON true
     WHERE s.status <> 'identified'
     ORDER BY c.display_name, i.invoice_number, s.rule, s.id`,
  );
  return found.rows.map((row) => ({
    id: row.id,
    customerId: row.customer_id,
    customerName: row.customer_name,
    invoiceId: row.invoice_id,
    invoiceNumber: row.invoice_number,
    carrier: row.billing_party,
    rule: row.rule,
    status: row.status,
    amount: row.amount,
    currency: row.currency,
    approvalSource: row.approval_source,
    sentOn: row.sent_on,
    findingId: row.finding_id,
    fileBy: row.file_by === null ? null : row.file_by.slice(0, 10),
  }));
}
