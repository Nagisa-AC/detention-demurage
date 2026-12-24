import { printedFindingProblem } from "dd-core";
import { FINDING_COLUMNS, draftFinding, readInvoices, type FindingRow } from "./dispute-drafts";
import type { ReviewSql } from "./review-data";

/** Why a finding based on printed free time can't go in a dispute email, in words for staff. */
export type PrintedProblem = NonNullable<ReturnType<typeof printedFindingProblem>>;

const NOT_LATEST: PrintedProblem = { kind: "stale", text: "That finding is not in the latest checks." };
/** Also when the correction would leave the finding as it is: the checks decide that, not this page. */
const OUT_OF_DATE: PrintedProblem = { kind: "stale", text: "Something changed after the latest checks. Run the checks again." };

/**
 * The problem of each finding of the invoice that is based on printed free time, by finding status, from the latest
 * finished checks and the invoice as reviewed now. It is dd-core's own calculation, the one the draft uses. A status
 * with no entry has no problem of this kind. Reads only: a caller that acts on it holds the customer and invoice
 * locks, so new checks can't land in between.
 */
export async function printedProblems(sql: ReviewSql, customerId: string, invoiceId: string): Promise<Map<string, PrintedProblem>> {
  const problems = new Map<string, PrintedProblem>();
  const found = await sql.query<FindingRow & { latest: boolean; fresh: boolean | null }>(
    `WITH latest AS (
       SELECT id FROM "ProcessingRun"
       WHERE customer_id = $1 AND kind = 'rules' AND finished_at IS NOT NULL
       ORDER BY finished_at DESC, id DESC LIMIT 1
     )
     SELECT ${FINDING_COLUMNS}, processing_run_id = (SELECT id FROM latest) AS latest,
            (SELECT rules_run_is_fresh($1, id) FROM latest) AS fresh
     FROM "Finding" f
     WHERE customer_id = $1 AND invoice_id = $2 AND finding_status_id IS NOT NULL AND free_time_basis = 'printed'
       AND (processing_run_id = (SELECT id FROM latest)
            -- Last found on printed free time, and the latest checks don't hold it: they failed, or it is gone.
            OR NOT EXISTS (
              SELECT 1 FROM "Finding" newer JOIN "ProcessingRun" r ON r.id = newer.processing_run_id
              WHERE newer.finding_status_id = f.finding_status_id
                AND r.finished_at > (SELECT o.finished_at FROM "ProcessingRun" o WHERE o.id = f.processing_run_id)
            ))
     ORDER BY finding_status_id, id`,
    [customerId, invoiceId],
  );
  if (found.rows.length === 0) return problems;
  const invoice = (await readInvoices(sql, customerId, [invoiceId]))[0];
  for (const row of found.rows) {
    if (problems.get(row.finding_status_id)?.kind === "conflicts") continue;
    const problem = row.latest !== true || invoice === undefined ? NOT_LATEST : printedFindingProblem(draftFinding(row), invoice);
    if (problem !== null) problems.set(row.finding_status_id, problem);
    else if (row.fresh !== true) problems.set(row.finding_status_id, OUT_OF_DATE);
  }
  return problems;
}
