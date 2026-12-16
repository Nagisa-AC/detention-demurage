import { Client } from "pg";
import { DISPUTE_BATCH, draftCandidates, generateDisputeDrafts, type DraftResult } from "./dispute-drafts";
import type { ReviewSql } from "./review-data";

/**
 * pnpm disputes reconcile [--customer <config id>] [--dry-run]
 *
 * Writes every dispute draft that is missing, out of date or failed, in batches. Each invoice is tried once
 * per run. Running it again when nothing changed writes nothing. A deploy step: run it after a deploy that
 * changes the email wording, and after the first D1b deploy to write drafts for results already published.
 */
const USAGE = "Usage: pnpm disputes reconcile [--customer <config id>] [--dry-run]\n";

export type ReconcileTotals = { customers: number; invoices: number; counts: Record<string, number>; failures: DraftResult[] };

export async function reconcileDisputeDrafts(sql: ReviewSql, options: { configId: string | null; dryRun: boolean }): Promise<ReconcileTotals> {
  const customers = await sql.query<{ id: string }>(
    `SELECT id FROM "Customer" WHERE $1::text IS NULL OR config_id = $1 ORDER BY config_id, id`,
    [options.configId],
  );
  if (options.configId !== null && customers.rows.length === 0) throw new Error("That customer was not found.");
  const totals: ReconcileTotals = { customers: customers.rows.length, invoices: 0, counts: {}, failures: [] };
  for (const customer of customers.rows) {
    let pending = await draftCandidates(sql, customer.id);
    totals.invoices += pending.length;
    if (options.dryRun) continue;
    while (pending.length > 0) {
      const done = await generateDisputeDrafts(sql, { customerId: customer.id, invoiceIds: pending.slice(0, DISPUTE_BATCH), trigger: "reconcile", actor: "reconcile" });
      for (const result of done.results) {
        totals.counts[result.outcome] = (totals.counts[result.outcome] ?? 0) + 1;
        if (result.outcome === "failed") totals.failures.push(result);
      }
      pending = pending.slice(DISPUTE_BATCH);
    }
  }
  return totals;
}

async function main(argv: readonly string[]): Promise<void> {
  const [command, ...rest] = argv;
  let configId: string | null = null;
  let dryRun = false;
  let bad = command !== "reconcile";
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--customer" && rest[index + 1] !== undefined) {
      configId = rest[index + 1] ?? null;
      index += 1;
    } else bad = true;
  }
  if (bad) {
    process.stderr.write(USAGE);
    process.exitCode = 1;
    return;
  }
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === "") {
    process.stderr.write("DATABASE_URL is not set. Nothing was written.\n");
    process.exitCode = 1;
    return;
  }
  const client = new Client({ connectionString: url });
  try {
    await client.connect();
    const totals = await reconcileDisputeDrafts(
      {
        query: async <T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) => {
          const result = await client.query(text, values === undefined ? undefined : [...values]);
          return { rows: result.rows as T[] };
        },
      },
      { configId, dryRun },
    );
    const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
    if (dryRun) {
      process.stdout.write(`${plural(totals.invoices, "invoice")} across ${plural(totals.customers, "customer")} need a draft written or updated. Nothing was written.\n`);
      return;
    }
    const count = (key: string) => totals.counts[key] ?? 0;
    process.stdout.write(
      `Looked at ${plural(totals.invoices, "invoice")} across ${plural(totals.customers, "customer")}. ` +
        `Written: ${count("created")}. Already current: ${count("unchanged")}. Withdrawn: ${count("withdrawn")}. ` +
        `Waiting for checks: ${count("waiting")}. Left for a newer app: ${count("newer_template")}. Failed: ${count("failed")}.\n`,
    );
    for (const failure of totals.failures) {
      process.stdout.write(`Failed: invoice ${failure.invoiceId}: ${failure.reason ?? ""}${failure.detail === null ? "" : `. ${failure.detail}`}\n`);
    }
    if (totals.failures.length > 0) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "Reconcile failed."}\n`);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}

if (process.argv[1] !== undefined && /dispute-drafts-command\.[cm]?[jt]s$/.test(process.argv[1])) {
  await main(process.argv.slice(2));
}
