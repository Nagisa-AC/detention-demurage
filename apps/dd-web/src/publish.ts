import { APPROVAL_PAUSED, MONEY_POLICY, RUN_CHECKS_FOR_MONEY, approvalPaused } from "dd-core";
import { withReviewDb, type ReviewSql } from "./review-data";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const CHECKS_AGAIN = "Checks have not run on every approved invoice. Run checks again.";

const LATEST_RUN = `SELECT id,
            page_records->>'money_policy' AS money_policy,
            COALESCE(page_records->>'failed', 'false') = 'true' AS failed,
            rules_run_is_fresh(customer_id, id) AS fresh
     FROM "ProcessingRun"
     WHERE customer_id = $1::uuid
       AND kind = 'rules'
       AND finished_at IS NOT NULL
     ORDER BY finished_at DESC, id DESC
     LIMIT 1`;

export type PublishState = {
  state: "none" | "ready" | "published" | "blocked";
  reason: string | null;
};

type LatestRun = { id: string; money_policy: string | null; failed: boolean; fresh: boolean };

/** Staff publish the latest successful rules run. The run id is not taken from the browser. */
export async function recordPublication(sql: ReviewSql, customerId: string, actor: string): Promise<boolean> {
  if (!UUID.test(customerId) || actor.trim() === "" || actor.length > 200) return false;
  if (approvalPaused()) return false;
  await sql.query("BEGIN");
  try {
    const locked = await sql.query<{ run_id: string }>(
      `SELECT assert_fresh_rules_run($1::uuid, NULL, $2, NULL) AS run_id`,
      [customerId, CHECKS_AGAIN],
    );
    const runId = locked.rows[0]?.run_id;
    if (runId === undefined || (await alreadyPublished(sql, customerId, runId))) {
      await sql.query("ROLLBACK");
      return false;
    }
    await sql.query(
      `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
       VALUES ($1::uuid, $2, 'results_published', $3::jsonb)`,
      [customerId, actor, JSON.stringify({ processing_run_id: runId })],
    );
    await sql.query("COMMIT");
    return true;
  } catch {
    await sql.query("ROLLBACK");
    return false;
  }
}

export async function readPublishState(customerId: string): Promise<PublishState> {
  if (!UUID.test(customerId)) return { state: "none", reason: null };
  const state = await withReviewDb((sql) => publishState(sql, customerId));
  return state ?? { state: "none", reason: null };
}

/** Button state for one connection. An older run is never used in place of the latest. */
export async function publishState(sql: ReviewSql, customerId: string): Promise<PublishState> {
  if (!UUID.test(customerId)) return { state: "none", reason: null };
  const latest = await latestRun(sql, customerId);
  if (latest === null) return { state: "none", reason: null };
  if (await alreadyPublished(sql, customerId, latest.id)) return { state: "published", reason: null };
  if (approvalPaused()) return { state: "blocked", reason: APPROVAL_PAUSED };
  if (latest.failed) return { state: "blocked", reason: CHECKS_AGAIN };
  if (latest.money_policy !== MONEY_POLICY) return { state: "blocked", reason: RUN_CHECKS_FOR_MONEY };
  if (latest.fresh !== true) return { state: "blocked", reason: CHECKS_AGAIN };
  return { state: "ready", reason: null };
}

async function latestRun(sql: ReviewSql, customerId: string): Promise<LatestRun | null> {
  const latest = await sql.query<LatestRun>(LATEST_RUN, [customerId]);
  return latest.rows[0] ?? null;
}

async function alreadyPublished(sql: ReviewSql, customerId: string, runId: string): Promise<boolean> {
  const existing = await sql.query<{ id: string }>(
    `SELECT id FROM "AuditEvent"
     WHERE customer_id = $1::uuid
       AND action = 'results_published'
       AND payload->>'processing_run_id' = $2
     LIMIT 1`,
    [customerId, runId],
  );
  return existing.rows[0] !== undefined;
}
