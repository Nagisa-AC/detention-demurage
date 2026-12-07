import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appDatabaseUrl, testDatabaseUrl } from "./db/guard";
import { seedApproval } from "./db/test-approval";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./db/test-role";
import { readInvoiceReviewTime, readReviewTimes, recordReviewTime } from "./review-time";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ADA = { name: "Ada", sub: "sub-ada" };
const BEN = { name: "Ben", sub: "sub-ben" };

describe("review time storage", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let seq = 0;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_review_time_test";
    ownerUrl = base.toString();
    await recreateDatabase(ownerUrl);
    const admin = new Client({ connectionString: ownerUrl });
    await admin.connect();
    await queryIgnoringDuplicateRole(admin, "CREATE ROLE dd_app LOGIN PASSWORD 'dd_app_test'");
    await admin.end();
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: webRoot,
      env: { ...process.env, DATABASE_URL: ownerUrl },
      stdio: "inherit",
    });
    owner = new Client({ connectionString: ownerUrl });
    await owner.connect();
    await allowDdAppLogin(owner);
    app = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    await app.connect();
  }, 180_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
  });

  it("adds up several visits and reviewers on one invoice, with no loss for one steady tab", async () => {
    const { customerId, invoiceId } = await seedInvoice();
    const t0 = Date.parse("2026-12-07T15:00:00Z");
    // Visit 1: twenty 15-second beats, 15 seconds apart. Every second counts.
    const first = randomUUID();
    for (let n = 1; n <= 20; n += 1) await beatAt(customerId, invoiceId, ADA.sub, first, n, 15, t0 + n * 15_000);
    // Visit 2, an hour later, and another reviewer at the same time.
    const second = randomUUID();
    for (let n = 1; n <= 4; n += 1) await beatAt(customerId, invoiceId, ADA.sub, second, n, 15, t0 + 3_600_000 + n * 15_000);
    await beatAt(customerId, invoiceId, BEN.sub, randomUUID(), 1, 40, t0 + 3_600_000 + 60_000);
    expect(await readInvoiceReviewTime(sqlOf(app), invoiceId)).toBe(300 + 60 + 40);
    expect((await readReviewTimes(sqlOf(app), [invoiceId])).get(invoiceId)).toBe(400);
  });

  it("never adds up faster than the clock with two tabs open, however long they overlap", async () => {
    const { customerId, invoiceId } = await seedInvoice();
    const t0 = Date.parse("2026-12-07T16:00:00Z");
    const tabA = randomUUID();
    const tabB = randomUUID();
    // Five minutes. Each tab counts 15 seconds and sends every 15 seconds, 7 seconds apart; each beat also
    // arrives a second late now and then, and tab B sends an extra hide flush every minute.
    let lastNow = t0;
    let seqA = 0;
    let seqB = 0;
    for (let n = 1; n <= 20; n += 1) {
      lastNow = t0 + n * 15_000 + (n % 3 === 0 ? 1_000 : 0);
      await beatAt(customerId, invoiceId, ADA.sub, tabA, (seqA += 1), 15, lastNow);
      await beatAt(customerId, invoiceId, ADA.sub, tabB, (seqB += 1), 15, lastNow + 7_000);
      if (n % 4 === 0) await beatAt(customerId, invoiceId, ADA.sub, tabB, (seqB += 1), 8, lastNow + 9_000);
      lastNow += 9_000;
    }
    const total = required(await readInvoiceReviewTime(sqlOf(app), invoiceId));
    // Counting began at t0, 15 seconds before the first beat. The 5-second margin applies once.
    const elapsed = (lastNow - t0) / 1000;
    expect(total).toBeLessThanOrEqual(elapsed + 5);
    // And the credited intervals never overlap.
    const overlaps = await owner.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM "ReviewTime" a JOIN "ReviewTime" b
         ON a.invoice_id = b.invoice_id AND a.reviewer_sub = b.reviewer_sub AND a.id <> b.id
        AND a.seconds > 0 AND b.seconds > 0
        AND a.credited_from < b.credited_until AND b.credited_from < a.credited_until
       WHERE a.invoice_id = $1`,
      [invoiceId],
    );
    expect(overlaps.rows[0]?.n).toBe("0");
  });

  it("answers a retried heartbeat with the stored result and counts it once", async () => {
    const { customerId, invoiceId } = await seedInvoice();
    const sql = sqlOf(app);
    const visitId = randomUUID();
    const first = await recordReviewTime(sql, { customerId, invoiceId, reviewer: ADA, visitId, seq: 1, seconds: 30 });
    expect(first).toEqual({ ok: true, stored: 30 });
    // The browser did not see the answer and sends the same heartbeat again, even with other seconds.
    expect(await recordReviewTime(sql, { customerId, invoiceId, reviewer: ADA, visitId, seq: 1, seconds: 30 })).toEqual(first);
    expect(await recordReviewTime(sql, { customerId, invoiceId, reviewer: ADA, visitId, seq: 1, seconds: 60 })).toEqual(first);
    expect(await readInvoiceReviewTime(sql, invoiceId)).toBe(30);
    const rows = await owner.query(`SELECT 1 FROM "ReviewTime" WHERE visit_id = $1`, [visitId]);
    expect(rows.rows).toHaveLength(1);
  });

  it("refuses a write that names another customer's invoice, and stores nothing", async () => {
    const mine = await seedInvoice();
    const theirs = await seedInvoice();
    const sql = sqlOf(app);
    const result = await recordReviewTime(sql, {
      customerId: mine.customerId,
      invoiceId: theirs.invoiceId,
      reviewer: ADA,
      visitId: randomUUID(),
      seq: 1,
      seconds: 30,
    });
    expect(result).toEqual({ ok: false, message: "That invoice was not found." });
    expect(await readInvoiceReviewTime(sql, theirs.invoiceId)).toBe(0);
    // A visit stays with the invoice and reviewer it started on.
    const visit = randomUUID();
    await recordReviewTime(sql, { ...mine, reviewer: ADA, visitId: visit, seq: 1, seconds: 10 });
    await expect(recordReviewTime(sql, { ...theirs, reviewer: ADA, visitId: visit, seq: 2, seconds: 10 })).resolves.toEqual({
      ok: false,
      message: "That visit belongs to another invoice or reviewer.",
    });
    await expect(recordReviewTime(sql, { ...mine, reviewer: BEN, visitId: visit, seq: 2, seconds: 10 })).resolves.toEqual({
      ok: false,
      message: "That visit belongs to another invoice or reviewer.",
    });
  });

  it("stops at approval, starts again when the approval is cleared, and never counts on a set-aside invoice", async () => {
    const { customerId, invoiceId } = await seedInvoice();
    const sql = sqlOf(app);
    const beat = (seq: number, seconds: number, visitId = randomUUID()) =>
      recordReviewTime(sql, { customerId, invoiceId, reviewer: ADA, visitId, seq, seconds });
    expect(await beat(1, 45)).toEqual({ ok: true, stored: 45 });
    const hash = await owner.query<{ sha256: string }>(
      `SELECT d.sha256 FROM "Invoice" i JOIN "Document" d ON d.id = i.document_id WHERE i.id = $1`,
      [invoiceId],
    );
    await seedApproval(owner, customerId, {
      document_hash: hash.rows[0]?.sha256,
      invoice_id: invoiceId,
      outcome: "approved",
      review_policy: "review-v1",
    });
    await asOwner(`UPDATE "Invoice" SET approved_at = clock_timestamp() WHERE id = $1`, [invoiceId]);
    const approved = await owner.query<{ approved: boolean }>(`SELECT invoice_is_approved($1::uuid, $2::uuid) AS approved`, [customerId, invoiceId]);
    expect(approved.rows[0]?.approved).toBe(true);
    // Viewing the approved invoice later stores nothing and changes nothing, with the clock cap well clear.
    await backdate(invoiceId, 600);
    expect(await beat(1, 60)).toEqual({ ok: true, stored: 0 });
    expect(await readInvoiceReviewTime(sql, invoiceId)).toBe(45);
    // A heartbeat that raced the approval and landed after it is left out of the review time.
    await asOwner(
      `INSERT INTO "ReviewTime" (customer_id, invoice_id, reviewer_sub, visit_id, seq, seconds, credited_from, credited_until, recorded_at)
       VALUES ($1, $2, $3, gen_random_uuid(), 1, 20, now(), now() + interval '20 seconds', clock_timestamp() + interval '1 minute')`,
      [customerId, invoiceId, ADA.sub],
    );
    expect(await readInvoiceReviewTime(sql, invoiceId)).toBe(45);
    // A correction clears the approval: the invoice is back in review and time counts again.
    await asOwner(`UPDATE "Invoice" SET review_revision = review_revision + 1 WHERE id = $1`, [invoiceId]);
    await backdate(invoiceId, 600);
    expect(await beat(1, 30)).toEqual({ ok: true, stored: 30 });
    expect(await readInvoiceReviewTime(sql, invoiceId)).toBe(45 + 20 + 30);
    // Set aside: nothing is stored.
    await asOwner(
      `INSERT INTO "InvoiceSetAside" (customer_id, invoice_id, reason, set_by_sub, set_by_name, set_event_id)
       VALUES ($1, $2, 'Pages are cut off', 'sub-ada', 'Ada', gen_random_uuid())`,
      [customerId, invoiceId],
    );
    await backdate(invoiceId, 600);
    expect(await beat(1, 30)).toEqual({ ok: true, stored: 0 });
  });

  it("refuses bad heartbeats and keeps rows append-only for dd_app", async () => {
    const { customerId, invoiceId } = await seedInvoice();
    const call = (seconds: number, reviewer = ADA.sub, seq = 1) =>
      app.query(`SELECT record_review_time($1::uuid, $2::uuid, $3, $4::uuid, $5::integer, $6::integer)`, [
        customerId,
        invoiceId,
        reviewer,
        randomUUID(),
        seq,
        seconds,
      ]);
    await expect(call(0)).rejects.toThrow("That review time is not valid.");
    await expect(call(61)).rejects.toThrow("That review time is not valid.");
    await expect(call(10, " ")).rejects.toThrow("Review time needs a reviewer.");
    await expect(call(10, ADA.sub, 0)).rejects.toThrow("Review time needs a visit.");
    await call(10);
    // The body that takes a time is the owner's only.
    await expect(
      app.query(`SELECT record_review_time_at($1::uuid, $2::uuid, 'x', gen_random_uuid(), 1, 5, now())`, [customerId, invoiceId]),
    ).rejects.toThrow(/permission denied/);
    await expect(
      app.query(
        `INSERT INTO "ReviewTime" (customer_id, invoice_id, reviewer_sub, visit_id, seq, seconds, credited_from, credited_until)
         VALUES ($1, $2, 'x', $3, 1, 5, now(), now() + interval '5 seconds')`,
        [customerId, invoiceId, randomUUID()],
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(app.query(`UPDATE "ReviewTime" SET seconds = 60 WHERE invoice_id = $1`, [invoiceId])).rejects.toThrow(/permission denied/);
    await expect(app.query(`DELETE FROM "ReviewTime" WHERE invoice_id = $1`, [invoiceId])).rejects.toThrow(/permission denied/);
    // Even the owner cannot change a stored row.
    await expect(owner.query(`UPDATE "ReviewTime" SET seconds = 60 WHERE invoice_id = $1`, [invoiceId])).rejects.toThrow(
      "Review time cannot be changed.",
    );
    await expect(owner.query(`DELETE FROM "ReviewTime" WHERE invoice_id = $1`, [invoiceId])).rejects.toThrow("Review time cannot be changed.");
  });

  it("never waits on the customer lock that review writes and approval hold", async () => {
    const { customerId, invoiceId } = await seedInvoice();
    const other = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    await other.connect();
    try {
      // approve_invoice and the review writes take the customer row first, then the invoice row.
      await owner.query("BEGIN");
      await owner.query(`SELECT 1 FROM "Customer" WHERE id = $1 FOR UPDATE`, [customerId]);
      await other.query("SET statement_timeout = '3s'");
      const stored = await other.query<{ stored: number }>(
        `SELECT record_review_time($1::uuid, $2::uuid, $3, $4::uuid, 1, 20) AS stored`,
        [customerId, invoiceId, ADA.sub, randomUUID()],
      );
      expect(stored.rows[0]?.stored).toBe(20);
    } finally {
      await owner.query("ROLLBACK");
      await other.end();
    }
  });

  /** One heartbeat at a chosen time, through the owner-only body that record_review_time calls with the clock. */
  async function beatAt(customerId: string, invoiceId: string, reviewer: string, visit: string, seq: number, seconds: number, at: number) {
    const result = await owner.query<{ stored: number }>(
      `SELECT record_review_time_at($1::uuid, $2::uuid, $3, $4::uuid, $5::integer, $6::integer, $7::timestamptz) AS stored`,
      [customerId, invoiceId, reviewer, visit, seq, seconds, new Date(at).toISOString()],
    );
    return result.rows[0]?.stored;
  }

  async function asOwner(text: string, values: unknown[]): Promise<void> {
    await owner.query("BEGIN");
    await owner.query("SET LOCAL session_replication_role = replica");
    await owner.query(text, values);
    await owner.query("COMMIT");
  }

  async function seedInvoice(): Promise<{ customerId: string; invoiceId: string }> {
    seq += 1;
    const customer = await owner.query<{ id: string }>(
      `INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`,
      [`review_time_${seq}`, `Review time ${seq}`],
    );
    const customerId = required(customer.rows[0]?.id);
    const hash = (randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "")).slice(0, 64);
    const document = await owner.query<{ id: string }>(
      `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 32) RETURNING id`,
      [customerId, hash],
    );
    const invoice = await owner.query<{ id: string }>(
      `INSERT INTO "Invoice" (customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count)
       VALUES ($1, $2, $3, 'Carrier', 'Customer', 'USD', 1) RETURNING id`,
      [customerId, required(document.rows[0]?.id), `RT-${seq}`],
    );
    return { customerId, invoiceId: required(invoice.rows[0]?.id) };
  }

  /** Moves an invoice's stored heartbeats into the past, as the owner with the append-only trigger off. */
  async function backdate(invoiceId: string, seconds: number): Promise<void> {
    await owner.query("BEGIN");
    await owner.query("SET LOCAL session_replication_role = replica");
    await owner.query(
      `UPDATE "ReviewTime" SET credited_from = credited_from - make_interval(secs => $2),
         credited_until = credited_until - make_interval(secs => $2) WHERE invoice_id = $1`,
      [invoiceId, seconds],
    );
    await owner.query("COMMIT");
  }
});

function sqlOf(client: Client) {
  return {
    async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      const result = await client.query(text, values === undefined ? undefined : [...values]);
      return { rows: result.rows as T[] };
    },
  };
}

function required<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new Error("missing test row");
  return value;
}

async function recreateDatabase(url: string): Promise<void> {
  const name = new URL(url).pathname.slice(1);
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`unexpected database name ${name}`);
  const adminUrl = new URL(url);
  adminUrl.pathname = "/postgres";
  const admin = new Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  try {
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]);
    await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
}
