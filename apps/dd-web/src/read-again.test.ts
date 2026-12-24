import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runOnce } from "../../dd-worker/src/loop";
import type { ProcessResult } from "../../dd-worker/src/process";
import { claimNext, finishRun, runCustomerLive, type ClaimedExtract } from "../../dd-worker/src/queue";
import { assembleRead } from "../../dd-worker/src/read";
import { pagesFromFixture, textOf } from "../../dd-worker/src/synthetic-pages";
import { appDatabaseUrl, testDatabaseUrl } from "./db/guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./db/test-role";
import { readAgain, READ_AGAIN_BUSY, READ_AGAIN_CHANGED, READ_AGAIN_NOT_FAILED } from "./read-again";
import { readFileStatuses, type ReadFailure, type ReadStatus } from "./read-status";
import { readQueue, type ReviewSql } from "./review-data";
import { readWaitingInvoices } from "./waiting-invoices";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ADA = { name: "Ada", sub: "sub-ada" };
/** The worker's extraction lease, as main.ts passes it (alternatingClaim(pool, 900)). */
const LEASE = 900;

/** Reads run through the worker's own claim, loop and finish, so the stored states are the real ones. */
describe("failed reads against the worker's own states", () => {
  let owner: Client;
  let app: Client;
  let pool: Pool;
  let customerId = "";

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_read_again_test";
    const ownerUrl = base.toString();
    const adminUrl = new URL(ownerUrl);
    adminUrl.pathname = "/postgres";
    const admin = new Client({ connectionString: adminUrl.toString() });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS dd_read_again_test WITH (FORCE)`);
    await admin.query(`CREATE DATABASE dd_read_again_test`);
    await queryIgnoringDuplicateRole(admin, "CREATE ROLE dd_app LOGIN PASSWORD 'dd_app_test'");
    await admin.end();
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], { cwd: webRoot, env: { ...process.env, DATABASE_URL: ownerUrl }, stdio: "inherit" });
    owner = new Client({ connectionString: ownerUrl });
    await owner.connect();
    await allowDdAppLogin(owner);
    app = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    await app.connect();
    pool = new Pool({ connectionString: appDatabaseUrl(ownerUrl), max: 6 });
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await app?.end();
    await owner?.end();
  });

  beforeEach(async () => {
    // Nothing left over for the worker to claim.
    await owner.query(`UPDATE "ProcessingRun" SET finished_at = now() WHERE finished_at IS NULL`);
    customerId = await customer();
  });

  it("shows retries in progress as Being read, then Could not be read once all three tries are used", async () => {
    const doc = await upload();
    expect(await statusOf(doc)).toEqual({ kind: "reading", failedTries: 0 });
    await work("download");
    expect(await statusOf(doc)).toEqual({ kind: "reading", failedTries: 1 });
    expect((await waiting())[0]).toMatchObject({ status: "Being read", sub: "1 of 3 tries failed, trying again · received today" });
    expect((await readQueue(sqlOf(app))).failed.some((row) => row.id === doc)).toBe(false);
    await work("download");
    await work("download");

    const failure = await failureOf(doc);
    expect(failure).toMatchObject({ reason: "The file could not be fetched from storage.", exhausted: true, retry: true });
    expect((await waiting())[0]).toMatchObject({ status: "Could not be read", failure: { runId: failure.runId } });
    const queue = await readQueue(sqlOf(app));
    expect(queue.failed.find((row) => row.id === doc)?.failure).toEqual(failure);
    expect(queue.manual.some((row) => row.id === doc)).toBe(false);
  });

  it("says why a read stopped early, without claiming the tries were used", async () => {
    const doc = await upload();
    await work({ refusal: "identity_conflict", pages: [{ page: 1, status: "failed", reason: "identity_conflict", ungrounded: [] }] });
    expect(await failureOf(doc)).toMatchObject({
      reason: "More than one invoice.",
      exhausted: false,
      retry: false,
      conflicts: [{ field: "invoice_number", page: 2, text: "SYN-2" }],
    });
    expect(await attemptsOf(doc)).toBe(1);
  });

  it("reads a password-protected file as a file problem, although the worker tries it three times", async () => {
    const doc = await upload();
    for (let i = 0; i < 3; i += 1) await work({ pages: [{ page: 1, status: "failed", reason: "encrypted", ungrounded: [] }] });
    expect(await attemptsOf(doc)).toBe(3);
    const failure = await failureOf(doc);
    expect(failure).toMatchObject({ reason: "This PDF is encrypted or password-protected.", exhausted: false, retry: false });
    expect(await again(failure)).toEqual({ ok: false, message: READ_AGAIN_NOT_FAILED });
  });

  it("shows a crash on the last try as failed once its lease is well past, and can read it again", async () => {
    const doc = await upload();
    await owner.query(`UPDATE "ProcessingRun" SET attempts = 2 WHERE document_id = $1`, [doc]);
    const claimed = await claimNext(pool, LEASE);
    expect(claimed).toMatchObject({ kind: "extract", documentId: doc, attempts: 3 });
    expect(await statusOf(doc)).toEqual({ kind: "reading", failedTries: 2 });
    const runId = claimed?.id ?? "";
    const stamp = await stampOf(runId);
    expect(await readAgain(sqlOf(app), { customerId, runId, stamp, reviewer: ADA })).toEqual({ ok: false, message: READ_AGAIN_BUSY });
    // A lease a little past its 15 minutes may still be a long read.
    await owner.query(`UPDATE "ProcessingRun" SET leased_at = now() - interval '16 minutes' WHERE id = $1`, [runId]);
    expect((await statusOf(doc))?.kind).toBe("reading");
    expect(await readAgain(sqlOf(app), { customerId, runId, stamp: await stampOf(runId), reviewer: ADA })).toEqual({ ok: false, message: READ_AGAIN_BUSY });
    await owner.query(`UPDATE "ProcessingRun" SET leased_at = now() - interval '21 minutes' WHERE id = $1`, [runId]);
    // The worker never takes it up again by itself.
    expect(await claimNext(pool, LEASE)).toBeNull();

    const failure = await failureOf(doc);
    expect(failure).toMatchObject({ reason: "The worker stopped during its last try.", exhausted: true });
    expect(await again(failure)).toMatchObject({ ok: true });
    expect(await claimNext(pool, LEASE)).toMatchObject({ documentId: doc, attempts: 1 });
  });

  it("tells two crashes in a row apart, so a Read again button from before the first is refused", async () => {
    const doc = await upload();
    await crashOnLastTry(doc);
    const first = await failureOf(doc);
    const runStamp = (run: string) => one(`SELECT manual_entry_run_stamp($1::uuid)`, run);
    const beforeRetry = await runStamp(first.runId);
    expect(await again(first)).toMatchObject({ ok: true });
    expect(await runStamp(first.runId)).not.toBe(beforeRetry);
    // The second crash leaves the same finished_at, attempts, invoice and page records as the first, so
    // the run stamp alone is back to what the page saw. Only the lease time tells them apart.
    await crashOnLastTry(doc);
    const now = await failureOf(doc);
    expect(now).toMatchObject({ runId: first.runId, reason: first.reason });
    expect(await runStamp(first.runId)).toBe(beforeRetry);
    expect(now.stamp).not.toBe(first.stamp);
    expect(await again(first)).toEqual({ ok: false, message: READ_AGAIN_CHANGED });
    expect(await attemptsOf(doc)).toBe(3);
    expect(await again(now)).toMatchObject({ ok: true });
    expect(await attemptsOf(doc)).toBe(0);
  });

  it("refuses a slow worker's result once staff have read the run again", async () => {
    const doc = await upload();
    const claimed = await crashOnLastTry(doc);
    expect(await again(await failureOf(doc))).toMatchObject({ ok: true });
    // The worker was only slow. Its complete read, one store_extraction would save as an invoice, arrives
    // under the lease the reset cleared.
    const late = readOf("missing_elements");
    await expect(finishRun(pool, claimed, late)).rejects.toThrow("The run lease was lost.");
    const row = await owner.query(`SELECT finished_at, attempts, lease_token, page_records, invoice_id FROM "ProcessingRun" WHERE id = $1`, [claimed.id]);
    expect(row.rows).toEqual([{ finished_at: null, attempts: 0, lease_token: null, page_records: null, invoice_id: null }]);
    expect(await statusOf(doc)).toEqual({ kind: "reading", failedTries: 0 });
    // Nor after a new worker claimed it: the old lease token is not the new one.
    const next = await claimNext(pool, LEASE);
    expect(next).toMatchObject({ id: claimed.id, attempts: 1 });
    await expect(finishRun(pool, claimed, late)).rejects.toThrow("The run lease was lost.");
    expect((await owner.query(`SELECT count(*)::int AS n FROM "Invoice" WHERE document_id = $1`, [doc])).rows[0]).toEqual({ n: 0 });
    // The same result under the live lease is what the refused one would have saved.
    if (next?.kind !== "extract") throw new Error("not claimed");
    await finishRun(pool, next, late);
    expect((await owner.query(`SELECT invoice_number FROM "Invoice" WHERE document_id = $1`, [doc])).rows).toEqual([{ invoice_number: late.read.invoiceNumber }]);
    expect(await statusOf(doc)).toBeUndefined();
  });

  it("keeps a scan under Needs manual entry", async () => {
    const doc = await upload();
    await work({ finish: "ok", pages: [{ page: 1, status: "no_text_layer", reason: "The page has no text layer.", ungrounded: [] }] });
    expect(await statusOf(doc)).toEqual({ kind: "manual", pageCount: 1 });
    expect((await waiting())[0]).toMatchObject({ status: "Needs manual entry", href: `/review/manual/${doc}` });
    const queue = await readQueue(sqlOf(app));
    expect(queue.manual.find((row) => row.id === doc)).toMatchObject({ enterable: true, pageCount: 1 });
    expect(queue.failed.some((row) => row.id === doc)).toBe(false);
    const run = await runOf(doc);
    expect(await readAgain(sqlOf(app), { customerId, runId: run, stamp: await stampOf(run), reviewer: ADA })).toEqual({ ok: false, message: READ_AGAIN_NOT_FAILED });
  });

  it("has no status for a file that has an invoice, and never reads it again", async () => {
    const doc = await upload();
    const run = await runOf(doc);
    const invoice = await owner.query<{ id: string }>(
      `INSERT INTO "Invoice" (customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count)
       VALUES ($1, $2, 'SYN-1', 'Sample Line', 'Harbor Home Goods', 'USD', 1) RETURNING id`,
      [customerId, doc],
    );
    // Even when the run was not linked to it and says it failed.
    await owner.query(`UPDATE "ProcessingRun" SET finished_at = now(), attempts = 3, page_records = '[{"page":1,"status":"failed","reason":"x"}]' WHERE id = $1`, [run]);
    expect(await statusOf(doc)).toBeUndefined();
    expect(await waiting()).toEqual([expect.objectContaining({ key: `invoice-${invoice.rows[0]?.id}`, status: "Waiting for review" })]);
    const before = await stampOf(run);
    expect(await readAgain(sqlOf(app), { customerId, runId: run, stamp: before, reviewer: ADA })).toEqual({ ok: false, message: READ_AGAIN_NOT_FAILED });
    await owner.query(`UPDATE "ProcessingRun" SET invoice_id = $2 WHERE id = $1`, [run, invoice.rows[0]?.id]);
    expect(await readAgain(sqlOf(app), { customerId, runId: run, stamp: await stampOf(run), reviewer: ADA })).toEqual({ ok: false, message: READ_AGAIN_NOT_FAILED });
  });

  describe("Read again", () => {
    async function failed(): Promise<{ doc: string; failure: ReadFailure }> {
      const doc = await upload();
      for (let i = 0; i < 3; i += 1) await work("download");
      return { doc, failure: await failureOf(doc) };
    }

    it("queues the same run for the worker with three new tries, and records who asked", async () => {
      const { doc, failure } = await failed();
      expect(await again(failure)).toMatchObject({ ok: true });
      const row = await owner.query(`SELECT finished_at, attempts, lease_token, leased_at, page_records FROM "ProcessingRun" WHERE id = $1`, [failure.runId]);
      expect(row.rows).toEqual([{ finished_at: null, attempts: 0, lease_token: null, leased_at: null, page_records: null }]);
      expect(await statusOf(doc)).toEqual({ kind: "reading", failedTries: 0 });
      expect((await owner.query(`SELECT count(*)::int AS n FROM "ProcessingRun" WHERE document_id = $1`, [doc])).rows[0]).toEqual({ n: 1 });
      const events = await owner.query(`SELECT actor, payload FROM "AuditEvent" WHERE customer_id = $1 AND action = 'read_again'`, [customerId]);
      expect(events.rows).toEqual([{ actor: "Ada", payload: { document_id: doc, run_id: failure.runId, reviewer_sub: "sub-ada", reason: failure.reason } }]);
      expect(await claimNext(pool, LEASE)).toMatchObject({ id: failure.runId, attempts: 1 });
    });

    it("queues once when two people click at the same moment", async () => {
      const { failure } = await failed();
      const results = await Promise.all(
        Array.from({ length: 5 }, async () => {
          const client = await pool.connect();
          try {
            return await readAgain(sqlOf(client), { customerId, runId: failure.runId, stamp: failure.stamp, reviewer: ADA });
          } finally {
            client.release();
          }
        }),
      );
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(results.filter((result) => !result.ok).every((result) => result.message === READ_AGAIN_BUSY)).toBe(true);
      const events = await owner.query(`SELECT 1 FROM "AuditEvent" WHERE customer_id = $1 AND action = 'read_again'`, [customerId]);
      expect(events.rows).toHaveLength(1);
    });

    it("refuses another customer's run, a run that is not an extraction, a stale page, and a run being read", async () => {
      const { doc, failure } = await failed();
      const before = await stampOf(failure.runId);
      const other = await customer();
      expect(await again({ ...failure, customerId: other })).toEqual({ ok: false, message: READ_AGAIN_NOT_FAILED });
      expect(await again({ ...failure, stamp: "older" })).toEqual({ ok: false, message: READ_AGAIN_CHANGED });
      expect(await again({ ...failure, runId: "nope" })).toEqual({ ok: false, message: READ_AGAIN_NOT_FAILED });
      const report = await owner.query<{ id: string }>(
        `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records) VALUES ($1, 'report', now(), '{"failed": true}') RETURNING id`,
        [customerId],
      );
      expect(await again({ ...failure, runId: report.rows[0]?.id ?? "" })).toEqual({ ok: false, message: READ_AGAIN_NOT_FAILED });
      expect(await stampOf(failure.runId)).toBe(before);

      expect(await again(failure)).toMatchObject({ ok: true });
      await claimNext(pool, LEASE);
      expect(await again({ ...failure, stamp: await stampOf(failure.runId) })).toEqual({ ok: false, message: READ_AGAIN_BUSY });
      expect(await statusOf(doc)).toEqual({ kind: "reading", failedTries: 0 });
    });
  });

  async function customer(): Promise<string> {
    const row = await owner.query<{ id: string }>(`INSERT INTO "Customer" (config_id, display_name) VALUES ($1, 'Harbor Home Goods') RETURNING id`, [
      `reads_${randomUUID().slice(0, 8)}`,
    ]);
    return row.rows[0]?.id ?? "";
  }

  async function upload(): Promise<string> {
    const hash = (randomUUID() + randomUUID()).replace(/-/g, "").slice(0, 64);
    const row = await owner.query<{ id: string }>(
      `INSERT INTO "Document" (customer_id, sha256, byte_size, storage_key) VALUES ($1, $2, 32, $3) RETURNING id`,
      [customerId, hash, `documents/${customerId}/${hash}.pdf`],
    );
    const id = row.rows[0]?.id ?? "";
    await owner.query(`INSERT INTO "ProcessingRun" (customer_id, document_id, kind) VALUES ($1, $2, 'extract')`, [customerId, id]);
    return id;
  }

  /** One turn of the worker's loop: a failed download, or a processed file with the given result. */
  async function work(outcome: "download" | (Partial<ProcessResult> & Pick<ProcessResult, "pages">)): Promise<void> {
    const done = await runOnce({
      claim: () => claimNext(pool, LEASE),
      download: async () => {
        if (outcome === "download") throw Object.assign(new Error("secret bucket detail"), { $metadata: { httpStatusCode: 503 } });
        return new Uint8Array();
      },
      process: async () => {
        if (outcome === "download") throw new Error("not reached");
        return {
          finish: "failed", modelCalled: false, modelVersion: null, promptVersion: null, schemaVersion: null,
          ...(outcome.refusal === "identity_conflict" ? { identityConflicts: [{ field: "invoice_number", page: 2, text: "SYN-2" }] } : {}),
          ...outcome,
        };
      },
      finish: (claimed, result) => finishRun(pool, claimed, result),
      report: async () => "finished",
      stillLive: (id) => runCustomerLive(pool, id),
      log: () => {},
    });
    expect(done).toBe("finished");
  }

  const again = (failure: ReadFailure) => readAgain(sqlOf(app), { customerId: failure.customerId, runId: failure.runId, stamp: failure.stamp, reviewer: ADA });
  const waiting = () => readWaitingInvoices(sqlOf(app), customerId, () => "today");
  const statusOf = async (doc: string): Promise<ReadStatus | undefined> => (await readFileStatuses(sqlOf(app), { customerId })).get(doc);
  async function failureOf(doc: string): Promise<ReadFailure> {
    const status = await statusOf(doc);
    if (status?.kind !== "failed") throw new Error(`not failed: ${JSON.stringify(status)}`);
    return status.failure;
  }
  const one = async (text: string, id: string) => Object.values((await owner.query<Record<string, unknown>>(text, [id])).rows[0] ?? {})[0];
  const runOf = async (doc: string) => String(await one(`SELECT id FROM "ProcessingRun" WHERE document_id = $1`, doc));
  const attemptsOf = (doc: string) => one(`SELECT attempts FROM "ProcessingRun" WHERE document_id = $1`, doc);
  /** The version the pages send with Read again: the run stamp plus its lease time. */
  const stampOf = async (run: string) =>
    String(await one(`SELECT md5(concat_ws('|', manual_entry_run_stamp(id), leased_at::text)) FROM "ProcessingRun" WHERE id = $1`, run));
  /** The worker crashing on the last try: claimed with no tries left, then its lease long over. */
  async function crashOnLastTry(doc: string): Promise<ClaimedExtract> {
    await owner.query(`UPDATE "ProcessingRun" SET attempts = 2 WHERE document_id = $1`, [doc]);
    const claimed = await claimNext(pool, LEASE);
    if (claimed?.kind !== "extract" || claimed.documentId !== doc) throw new Error("not claimed");
    await owner.query(`UPDATE "ProcessingRun" SET leased_at = now() - interval '21 minutes' WHERE id = $1`, [claimed.id]);
    return claimed;
  }
});

/** A complete worker read of a synthetic fixture: what finishRun stores as an invoice. */
function readOf(fixture: Parameters<typeof pagesFromFixture>[0]) {
  const pages = pagesFromFixture(fixture);
  const read = assembleRead(pages, pages.map((page) => textOf(page)));
  const numbers = Array.from({ length: read.pageCount }, (_, index) => index + 1);
  return {
    permanent: true,
    finish: "ok" as const,
    pages: numbers.map((page) => ({ page, status: "ok" as const, ungrounded: [] })),
    read,
    extraction: {
      extraction_policy: "extract-v1" as const,
      extraction_id: randomUUID(),
      page_set: { complete: true, pages: numbers, pdf_page_count: read.pageCount, missing: [] as number[], duplicate: [] as number[], out_of_range: [] as number[] },
    },
    modelVersion: "test",
    promptVersion: "test",
    schemaVersion: "test",
  };
}

function sqlOf(client: Pick<Client, "query">): ReviewSql {
  return {
    async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      const result = await client.query(text, values === undefined ? undefined : [...values]);
      return { rows: result.rows as T[] };
    },
  };
}
