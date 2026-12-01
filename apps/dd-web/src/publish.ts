import { APPROVAL_PAUSED, MONEY_POLICY, RUN_CHECKS_FOR_MONEY, approvalPaused } from "dd-core";
import { withReviewDb, type ReviewSql } from "./review-data";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const LATEST_RUN = `SELECT id, page_records->>'money_policy' AS money_policy
     FROM "ProcessingRun"
     WHERE customer_id = $1::uuid
       AND kind = 'rules'
       AND finished_at IS NOT NULL
       AND COALESCE(page_records->>'failed', 'false') <> 'true'
     ORDER BY started_at DESC, id DESC
     LIMIT 1`;

export type PublishState = {
  state: "none" | "ready" | "published" | "blocked";
  reason: string | null;
};

type LatestRun = { id: string; money_policy: string | null };

/** Staff publish the latest successful rules run. The run id is not taken from the browser. */
export async function recordPublication(sql: ReviewSql, customerId: string, actor: string): Promise<boolean> {
  if (!UUID.test(customerId) || actor.trim() === "" || actor.length > 200) return false;
  if (approvalPaused()) return false;
  const latest = await latestRun(sql, customerId);
  if (latest === null || latest.money_policy !== MONEY_POLICY) return false;
  if (await alreadyPublished(sql, customerId, latest.id)) return false;
  await sql.query(
    `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
     VALUES ($1::uuid, $2, 'results_published', $3::jsonb)`,
    [customerId, actor, JSON.stringify({ processing_run_id: latest.id })],
  );
  return true;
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
  if (latest.money_policy !== MONEY_POLICY) return { state: "blocked", reason: RUN_CHECKS_FOR_MONEY };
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
