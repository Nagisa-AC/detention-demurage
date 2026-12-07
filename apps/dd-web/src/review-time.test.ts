import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appDatabaseUrl, testDatabaseUrl } from "./db/guard";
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

  it("adds up several visits and reviewers on one invoice", async () => {
    const { customerId, invoiceId } = await seedInvoice();
    const sql = sqlOf(app);
    // Three visits. Each visit's first heartbeat has no earlier one to cap it.
    for (const [reviewer, seconds] of [[ADA, 40], [ADA, 25], [BEN, 30]] as const) {
      expect(await recordReviewTime(sql, { customerId, invoiceId, reviewer, visitId: randomUUID(), seconds })).toEqual({ ok: true, stored: seconds });
      // A later heartbeat from the same reviewer is capped by the clock, so wait out the cap in the database.
      await backdate(invoiceId, 120);
    }
    expect(await readInvoiceReviewTime(sql, invoiceId)).toBe(95);
    expect((await readReviewTimes(sql, [invoiceId])).get(invoiceId)).toBe(95);
    const rows = await owner.query<{ reviewer_sub: string; visits: string }>(
      `SELECT reviewer_sub, count(DISTINCT visit_id)::text AS visits FROM "ReviewTime" WHERE invoice_id = $1 GROUP BY reviewer_sub ORDER BY 1`,
      [invoiceId],
    );
    expect(rows.rows).toEqual([
      { reviewer_sub: ADA.sub, visits: "2" },
      { reviewer_sub: BEN.sub, visits: "1" },
    ]);
  });

  it("never stores one reviewer's time faster than the clock, even across visits", async () => {
    const { customerId, invoiceId } = await seedInvoice();
    const sql = sqlOf(app);
    const visit = randomUUID();
    expect(await recordReviewTime(sql, { customerId, invoiceId, reviewer: ADA, visitId: visit, seconds: 15 })).toEqual({ ok: true, stored: 15 });
    // Straight away: at most the 5 seconds of slack, whatever the browser claims.
    const again = await recordReviewTime(sql, { customerId, invoiceId, reviewer: ADA, visitId: visit, seconds: 60 });
    expect(again.ok && again.stored).toBeLessThanOrEqual(6);
    const other = await recordReviewTime(sql, { customerId, invoiceId, reviewer: ADA, visitId: randomUUID(), seconds: 60 });
    expect(other.ok && other.stored).toBeLessThanOrEqual(6);
    // Another reviewer has their own clock.
    expect(await recordReviewTime(sql, { customerId, invoiceId, reviewer: BEN, visitId: randomUUID(), seconds: 60 })).toEqual({ ok: true, stored: 60 });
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
      seconds: 30,
    });
    expect(result).toEqual({ ok: false, message: "That invoice was not found." });
    expect(await readInvoiceReviewTime(sql, theirs.invoiceId)).toBe(0);
    // A visit stays with the invoice and reviewer it started on.
    const visit = randomUUID();
    await recordReviewTime(sql, { ...mine, reviewer: ADA, visitId: visit, seconds: 10 });
    await expect(recordReviewTime(sql, { ...theirs, reviewer: ADA, visitId: visit, seconds: 10 })).resolves.toEqual({
      ok: false,
      message: "That visit belongs to another invoice or reviewer.",
    });
    await expect(recordReviewTime(sql, { ...mine, reviewer: BEN, visitId: visit, seconds: 10 })).resolves.toEqual({
      ok: false,
      message: "That visit belongs to another invoice or reviewer.",
    });
  });

  it("refuses bad heartbeats and keeps rows append-only for dd_app", async () => {
    const { customerId, invoiceId } = await seedInvoice();
    const call = (seconds: number, reviewer = ADA.sub) =>
      app.query(`SELECT record_review_time($1::uuid, $2::uuid, $3, $4::uuid, $5::integer)`, [customerId, invoiceId, reviewer, randomUUID(), seconds]);
    await expect(call(0)).rejects.toThrow("That review time is not valid.");
    await expect(call(61)).rejects.toThrow("That review time is not valid.");
    await expect(call(10, " ")).rejects.toThrow("Review time needs a reviewer.");
    await call(10);
    await expect(
      app.query(`INSERT INTO "ReviewTime" (customer_id, invoice_id, reviewer_sub, visit_id, seconds) VALUES ($1, $2, 'x', $3, 5)`, [
        customerId,
        invoiceId,
        randomUUID(),
      ]),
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
        `SELECT record_review_time($1::uuid, $2::uuid, $3, $4::uuid, 20) AS stored`,
        [customerId, invoiceId, ADA.sub, randomUUID()],
      );
      expect(stored.rows[0]?.stored).toBe(20);
    } finally {
      await owner.query("ROLLBACK");
      await other.end();
    }
  });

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
    await owner.query(`UPDATE "ReviewTime" SET recorded_at = recorded_at - make_interval(secs => $2) WHERE invoice_id = $1`, [invoiceId, seconds]);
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
