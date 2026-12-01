import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setApprovalPausedForTests } from "dd-core/testing";
import { appDatabaseUrl, testDatabaseUrl } from "./db/guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./db/test-role";
import { disputeFromSendGate, transitionFinding } from "./finding-status";
import { recordPublication } from "./publish";
import type { ReviewSql } from "./review-data";

let ownerDb!: Client;
let appDb!: Client;

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIRST = "20261202120000_review_storage";
const REVOKE = "20261202120100_review_storage_revoke";

describe("review storage", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_review_storage_test";
    ownerUrl = base.toString();
    await ensureDatabase(ownerUrl);
    await ensureAppRole(ownerUrl);
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: webRoot,
      env: { ...process.env, DATABASE_URL: ownerUrl },
      stdio: "inherit",
    });
    owner = new Client({ connectionString: ownerUrl });
    await owner.connect();
    ownerDb = owner;
    await allowDdAppLogin(owner);
    app = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    await app.connect();
    appDb = app;
  }, 120_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
  });

  it("refuses a direct review write and stores an extraction through the function", async () => {
    const world = await seedWorld("direct");
    await expectSqlState(
      app.query(
        `INSERT INTO "Invoice" (customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count)
         VALUES ($1, $2, 'NO', 'A', 'B', 'USD', 1)`,
        [world.customerId, world.documentId],
      ),
      "42501",
    );
    const invoiceId = await storeOne(app, world, "SYN-1");
    const origin = await app.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "ChargeLineOrigin" WHERE invoice_id = $1`,
      [invoiceId],
    );
    expect(origin.rows[0]?.n).toBe(1);
    const revision = await app.query<{ review_revision: string; eligibility_revision: string }>(
      `SELECT i.review_revision::text AS review_revision, c.eligibility_revision::text AS eligibility_revision
       FROM "Invoice" i JOIN "Customer" c ON c.id = i.customer_id WHERE i.id = $1`,
      [invoiceId],
    );
    expect(revision.rows[0]).toEqual({ review_revision: "0", eligibility_revision: "0" });
    await expectSqlState(
      app.query(`UPDATE "ChargeLine" SET amount = 1 WHERE invoice_id = $1`, [invoiceId]),
      "42501",
    );
    await expectSqlState(
      app.query(`UPDATE "ElementValue" SET text = 'x' WHERE invoice_id = $1`, [invoiceId]),
      "42501",
    );
  });

  it("bumps both invoices once, writes one version for two edits, and ignores a setting that tries to skip the bump", async () => {
    const world = await seedWorld("bump");
    const left = await storeOne(app, world, "L");
    const right = await storeOne(app, world, "R");
    const before = await eligibility(world.customerId);
    await app.query("BEGIN");
    try {
      await app.query("SELECT set_config('dd.review_revision_bumped', 'off', true)");
      await app.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [
        world.customerId,
        JSON.stringify({
          expected: [
            { invoice_id: left, review_revision: 0 },
            { invoice_id: right, review_revision: 0 },
          ],
          updates: [
            { invoice_id: left, line_id: "ln_1", amount: "4.00" },
            { invoice_id: left, line_id: "ln_1", days: 4 },
            { invoice_id: right, line_id: "ln_1", amount: "9.00" },
          ],
          retire: [],
          insert: [],
        }),
      ]);
      await app.query("COMMIT");
    } catch (error) {
      await app.query("ROLLBACK");
      throw error;
    }
    const revisions = await app.query<{ id: string; review_revision: string }>(
      `SELECT id, review_revision::text AS review_revision FROM "Invoice" WHERE id = ANY($1::uuid[]) ORDER BY invoice_number`,
      [[left, right]],
    );
    expect(revisions.rows.map((row) => row.review_revision)).toEqual(["1", "1"]);
    expect(await eligibility(world.customerId)).toBe(String(BigInt(before) + 1n));
    const versions = await app.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "ChargeLineVersion" v
       JOIN "ChargeLine" l ON l.id = v.charge_line_id
       WHERE l.invoice_id = $1`,
      [left],
    );
    expect(versions.rows[0]?.n).toBe(1);
    const line = await app.query<{ amount: string; days: number }>(
      `SELECT amount::text AS amount, days FROM "ChargeLine" WHERE invoice_id = $1`,
      [left],
    );
    expect(line.rows[0]).toEqual({ amount: "4.00", days: 4 });
  });

  it("leaves no version and no bump when the edit rolls back", async () => {
    const world = await seedWorld("rollback");
    const invoiceId = await storeOne(app, world, "RB");
    const before = await eligibility(world.customerId);
    await app.query("BEGIN");
    await app.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [
      world.customerId,
      JSON.stringify({
        expected: [{ invoice_id: invoiceId, review_revision: 0 }],
        updates: [{ invoice_id: invoiceId, line_id: "ln_1", amount: "3.00" }],
        retire: [],
        insert: [],
      }),
    ]);
    await app.query("ROLLBACK");
    const versions = await app.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "ChargeLineVersion" v
       JOIN "ChargeLine" l ON l.id = v.charge_line_id
       WHERE l.invoice_id = $1`,
      [invoiceId],
    );
    expect(versions.rows[0]?.n).toBe(0);
    expect(await eligibility(world.customerId)).toBe(before);
    const amount = await app.query<{ amount: string; review_revision: string }>(
      `SELECT l.amount::text AS amount, i.review_revision::text AS review_revision
       FROM "ChargeLine" l JOIN "Invoice" i ON i.id = l.invoice_id WHERE i.id = $1`,
      [invoiceId],
    );
    expect(amount.rows[0]).toEqual({ amount: "20.00", review_revision: "0" });
  });

  it("shows the stored extraction when an old decision is only in the audit log", async () => {
    const world = await seedWorld("reset");
    const invoiceId = await storeOne(app, world, "OLD");
    await owner.query(
      `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
       VALUES ($1, 'Ada', 'review_decision', $2::jsonb)`,
      [
        world.customerId,
        JSON.stringify({
          document_hash: world.hash,
          element_key: "bl_number",
          outcome: "confirmed_absent",
          extracted_text: null,
          page: null,
          decided_by: "Ada",
          decided_at: "2026-11-01T00:00:00.000Z",
        }),
      ],
    );
    const row = await app.query<{ state: string; text: string }>(
      `SELECT state, text FROM "ElementValue" WHERE invoice_id = $1 AND element_key = 'bl_number'`,
      [invoiceId],
    );
    expect(row.rows[0]).toEqual({ state: "present", text: "BL1" });
    const approved = await app.query<{ ok: boolean }>(
      `SELECT invoice_is_approved($1::uuid, $2::uuid) AS ok`,
      [world.customerId, invoiceId],
    );
    expect(approved.rows[0]?.ok).toBe(false);
    const audit = await app.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "AuditEvent" WHERE customer_id = $1 AND payload->>'outcome' = 'confirmed_absent'`,
      [world.customerId],
    );
    expect(audit.rows[0]?.n).toBe(1);
  });

  it("allows one current allocation after a stale row and refuses two current rows", async () => {
    const world = await seedWorld("alloc");
    const invoiceId = await storeOne(app, world, "AL");
    const line = await app.query<{ id: string }>(`SELECT id FROM "ChargeLine" WHERE invoice_id = $1`, [invoiceId]);
    const lineId = line.rows[0]?.id;
    if (lineId === undefined) throw new Error("missing line");
    const shipment = await owner.query<{ id: string }>(
      `INSERT INTO "Shipment" (customer_id, source_invoice_id) VALUES ($1, $2) RETURNING id`,
      [world.customerId, invoiceId],
    );
    const trip = await owner.query<{ id: string }>(
      `INSERT INTO "ContainerTrip" (customer_id, shipment_id, container) VALUES ($1, $2, 'SLLU0000027') RETURNING id`,
      [world.customerId, shipment.rows[0]?.id],
    );
    const tripId = trip.rows[0]?.id;
    await owner.query(
      `INSERT INTO "ChargeAllocation" (customer_id, charge_line_id, trip_id, "match", stale)
       VALUES ($1, $2, $3, 'suggested', true)`,
      [world.customerId, lineId, tripId],
    );
    await owner.query(
      `INSERT INTO "ChargeAllocation" (customer_id, charge_line_id, trip_id, "match")
       VALUES ($1, $2, $3, 'suggested')`,
      [world.customerId, lineId, tripId],
    );
    await expectSqlState(
      owner.query(
        `INSERT INTO "ChargeAllocation" (customer_id, charge_line_id, trip_id, "match")
         VALUES ($1, $2, $3, 'suggested')`,
        [world.customerId, lineId, tripId],
      ),
      "23505",
    );
    await expectSqlState(
      app.query(`UPDATE "ChargeAllocation" SET stale = true WHERE charge_line_id = $1 AND stale = false`, [lineId]),
      "P0001",
    );
  });

  it("refuses send, acceptance, and publish when the latest rules run failed", async () => {
    setApprovalPausedForTests(false);
    try {
      const world = await seedWorld("failed-run");
      const invoiceId = await storeOne(app, world, "FL");
      const older = await insertRun(world.customerId, false);
      const statusId = await insertStatus(world.customerId, invoiceId, older);
      await insertFinding(world.customerId, invoiceId, older, statusId, "10.00");
      await authorize(world.customerId, statusId, older);
      await insertRun(world.customerId, true);
      const sql = sqlOf(app);
      await expect(
        disputeFromSendGate(sql, {
          customerId: world.customerId,
          findingStatusId: statusId,
          actor: "Ada",
          submissionId: await submission(world.customerId),
        }),
      ).rejects.toThrow("Run the checks again first");
      await expect(
        transitionFinding(sql, {
          customerId: world.customerId,
          findingStatusId: statusId,
          step: { to: "accepted", actor: "Ada", replyRef: "reply", agreedAmount: "1.00" },
        }),
      ).rejects.toThrow("Run the checks again first");
      expect(await recordPublication(sql, world.customerId, "Ada")).toBe(false);
      const status = await app.query<{ status: string }>(`SELECT status FROM "FindingStatus" WHERE id = $1`, [statusId]);
      expect(status.rows[0]?.status).toBe("approved");
    } finally {
      setApprovalPausedForTests(true);
    }
  });

  it("refuses acceptance when the finding is not on the latest run", async () => {
    setApprovalPausedForTests(false);
    try {
      const world = await seedWorld("missing-finding");
      const invoiceId = await storeOne(app, world, "MF");
      const older = await insertRun(world.customerId, false);
      const statusId = await insertStatus(world.customerId, invoiceId, older);
      await insertFinding(world.customerId, invoiceId, older, statusId, "10.00");
      await authorize(world.customerId, statusId, older);
      await owner.query(
        `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
         VALUES ($1, 'rules', clock_timestamp(), $2::jsonb)`,
        [world.customerId, JSON.stringify(freshRecords())],
      );
      await expect(
        transitionFinding(sqlOf(app), {
          customerId: world.customerId,
          findingStatusId: statusId,
          step: { to: "accepted", actor: "Ada", replyRef: "reply", agreedAmount: "1.00" },
        }),
      ).rejects.toThrow("That finding is not in the latest checks.");
    } finally {
      setApprovalPausedForTests(true);
    }
  });

  it("does not deadlock a review against a send, in either order", async () => {
    setApprovalPausedForTests(false);
    try {
      const first = await readyClaim(app, "send-review-first");
      const firstSubmission = await submission(first.customerId);
      const editor = await connectedApp(ownerUrl);
      try {
        await editor.query("BEGIN");
        await editor.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [first.customerId, lineEdit(first.invoiceId, 0, "8.00")]);
        const sending = caught(
          disputeFromSendGate(sqlOf(app), {
            customerId: first.customerId,
            findingStatusId: first.statusId,
            actor: "Send gate",
            submissionId: firstSubmission,
          }),
        );
        await waitForLock("assert_fresh_rules_run");
        await editor.query("COMMIT");
        expect(String(await sending)).toMatch(/Run the checks again first/);
        expect(await statusOf(first.statusId)).toBe("approved");
      } finally {
        await editor.query("ROLLBACK").catch(() => undefined);
        await editor.end();
      }

      const second = await readyClaim(app, "send-first");
      const secondSubmission = await submission(second.customerId);
      const holder = await connectedApp(ownerUrl);
      const reviewer = await connectedApp(ownerUrl);
      try {
        await holder.query("BEGIN");
        await holder.query(`SELECT id FROM "FindingStatus" WHERE id = $1 FOR UPDATE`, [second.statusId]);
        const sending = caught(
          disputeFromSendGate(sqlOf(app), {
            customerId: second.customerId,
            findingStatusId: second.statusId,
            actor: "Send gate",
            submissionId: secondSubmission,
          }),
        );
        await waitForLock("FindingStatus");
        const editing = reviewer.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [
          second.customerId,
          lineEdit(second.invoiceId, 0, "8.00"),
        ]);
        await waitForLock("apply_line_edits");
        await holder.query("COMMIT");
        expect(await sending).toBeUndefined();
        await editing;
        expect(await statusOf(second.statusId)).toBe("disputed");
        expect(await revisionOf(second.invoiceId)).toBe("1");
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        await reviewer.query("ROLLBACK").catch(() => undefined);
        await holder.end();
        await reviewer.end();
      }
    } finally {
      setApprovalPausedForTests(true);
    }
  }, 30_000);

  it("does not deadlock a review against an acceptance, in either order", async () => {
    setApprovalPausedForTests(false);
    try {
      const first = await readyClaim(app, "accept-review-first");
      await disputeFromSendGate(sqlOf(app), {
        customerId: first.customerId,
        findingStatusId: first.statusId,
        actor: "Send gate",
        submissionId: await submission(first.customerId),
      });
      const editor = await connectedApp(ownerUrl);
      try {
        await editor.query("BEGIN");
        await editor.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [first.customerId, lineEdit(first.invoiceId, 0, "9.00")]);
        const accepting = caught(
          transitionFinding(sqlOf(app), {
            customerId: first.customerId,
            findingStatusId: first.statusId,
            step: { to: "accepted", actor: "Ada", replyRef: "reply", agreedAmount: "20.00" },
          }),
        );
        await waitForLock("assert_fresh_rules_run");
        await editor.query("COMMIT");
        expect(String(await accepting)).toMatch(/Run the checks again first/);
        expect(await statusOf(first.statusId)).toBe("disputed");
      } finally {
        await editor.query("ROLLBACK").catch(() => undefined);
        await editor.end();
      }

      const second = await readyClaim(app, "accept-first");
      await disputeFromSendGate(sqlOf(app), {
        customerId: second.customerId,
        findingStatusId: second.statusId,
        actor: "Send gate",
        submissionId: await submission(second.customerId),
      });
      const holder = await connectedApp(ownerUrl);
      const reviewer = await connectedApp(ownerUrl);
      try {
        await holder.query("BEGIN");
        await holder.query(`SELECT id FROM "FindingStatus" WHERE id = $1 FOR UPDATE`, [second.statusId]);
        const accepting = caught(
          transitionFinding(sqlOf(app), {
            customerId: second.customerId,
            findingStatusId: second.statusId,
            step: { to: "accepted", actor: "Ada", replyRef: "reply", agreedAmount: "20.00" },
          }),
        );
        await waitForLock("FindingStatus");
        const editing = reviewer.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [
          second.customerId,
          lineEdit(second.invoiceId, 0, "9.00"),
        ]);
        await waitForLock("apply_line_edits");
        await holder.query("COMMIT");
        expect(await accepting).toBeUndefined();
        await editing;
        expect(await statusOf(second.statusId)).toBe("accepted");
        expect(await revisionOf(second.invoiceId)).toBe("1");
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        await reviewer.query("ROLLBACK").catch(() => undefined);
        await holder.end();
        await reviewer.end();
      }
    } finally {
      setApprovalPausedForTests(true);
    }
  }, 30_000);

  it("refuses a direct write while a review function holds the customer lock, in either order", async () => {
    const world = await seedWorld("direct-race");
    const invoiceId = await storeOne(app, world, "DR");
    const editor = await connectedApp(ownerUrl);
    try {
      await editor.query("BEGIN");
      await editor.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [world.customerId, lineEdit(invoiceId, 0, "6.00")]);
      const direct = caught(app.query(`UPDATE "ChargeLine" SET amount = 1 WHERE invoice_id = $1`, [invoiceId]));
      const error = await direct;
      expect(error).toMatchObject({ code: "42501" });
      await editor.query("COMMIT");
      expect(await revisionOf(invoiceId)).toBe("1");

      const again = caught(app.query(`UPDATE "ChargeLine" SET amount = 1 WHERE invoice_id = $1`, [invoiceId]));
      expect(await again).toMatchObject({ code: "42501" });
      await app.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [world.customerId, lineEdit(invoiceId, 1, "5.00")]);
      expect(await revisionOf(invoiceId)).toBe("2");
    } finally {
      await editor.query("ROLLBACK").catch(() => undefined);
      await editor.end();
    }
  }, 20_000);

  it("keeps uploads working after the first migration and only then refuses a direct insert", async () => {
    const scratch = new URL(ownerUrl);
    scratch.pathname = "/dd_h2b_order";
    const url = scratch.toString();
    await dropDatabase(url);
    await ensureDatabase(url);
    await ensureAppRole(url);
    const admin = new Client({ connectionString: url });
    await admin.connect();
    try {
      await allowDdAppLogin(admin);
      await admin.query(`CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
        id VARCHAR(36) PRIMARY KEY,
        checksum VARCHAR(64) NOT NULL,
        finished_at TIMESTAMPTZ,
        migration_name VARCHAR(255) NOT NULL,
        logs TEXT,
        rolled_back_at TIMESTAMPTZ,
        started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        applied_steps_count INTEGER NOT NULL DEFAULT 0
      )`);
      for (const folder of migrationFolders()) {
        if (folder > FIRST) break;
        await admin.query(fs.readFileSync(path.join(webRoot, "prisma/migrations", folder, "migration.sql"), "utf8"));
      }
      const role = new Client({ connectionString: appDatabaseUrl(url) });
      await role.connect();
      try {
        const world = await seedWorldOn(admin, "order");
        const invoiceId = await storeOne(role, world, "ORD");
        const origin = await role.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM "ChargeLineOrigin" WHERE invoice_id = $1`,
          [invoiceId],
        );
        expect(origin.rows[0]?.n).toBe(1);
        const direct = await role.query<{ id: string }>(
          `INSERT INTO "Invoice" (customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count)
           VALUES ($1, $2, 'DIR', 'A', 'B', 'USD', 1) RETURNING id`,
          [world.customerId, world.documentId],
        );
        const bare = await role.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM "ChargeLineOrigin" WHERE invoice_id = $1`,
          [direct.rows[0]?.id],
        );
        expect(bare.rows[0]?.n).toBe(0);
        await admin.query(fs.readFileSync(path.join(webRoot, "prisma/migrations", REVOKE, "migration.sql"), "utf8"));
        const again = await storeOne(role, world, "ORD2");
        const kept = await role.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM "ElementValueOrigin" WHERE invoice_id = $1`,
          [again],
        );
        expect(kept.rows[0]?.n).toBeGreaterThan(0);
        await expectSqlState(
          role.query(
            `INSERT INTO "Invoice" (customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count)
             VALUES ($1, $2, 'NO2', 'A', 'B', 'USD', 1)`,
            [world.customerId, world.documentId],
          ),
          "42501",
        );
      } finally {
        await role.end();
      }
    } finally {
      await admin.end();
      await dropDatabase(url);
    }
  }, 120_000);

  async function eligibility(customerId: string): Promise<string> {
    const row = await app.query<{ eligibility_revision: string }>(
      `SELECT eligibility_revision::text AS eligibility_revision FROM "Customer" WHERE id = $1`,
      [customerId],
    );
    return row.rows[0]?.eligibility_revision ?? "";
  }

  async function seedWorld(name: string): Promise<World> {
    return seedWorldOn(owner, name);
  }
});

type World = { customerId: string; documentId: string; hash: string };

function freshRecords(): Record<string, unknown> {
  return {
    failed: false,
    money_policy: "money-v1",
    review_policy: "review-v1",
    eligibility_revision: "0",
    invoice_ids: [],
    invoice_revisions: {},
  };
}

async function seedWorldOn(db: Client, name: string): Promise<World> {
  const hash = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
  const customer = await db.query<{ id: string }>(
    `INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`,
    [`cfg-${name}-${hash.slice(0, 8)}`, name],
  );
  const customerId = required(customer.rows[0]?.id);
  const document = await db.query<{ id: string }>(
    `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 32) RETURNING id`,
    [customerId, hash.slice(0, 64)],
  );
  return { customerId, documentId: required(document.rows[0]?.id), hash: hash.slice(0, 64) };
}

async function storeOne(db: Client, world: World, number: string): Promise<string> {
  const stored = await db.query<{ id: string }>(`SELECT store_extraction($1::jsonb) AS id`, [
    JSON.stringify({
      customer_id: world.customerId,
      document_id: world.documentId,
      invoice_number: number,
      billing_party: "Sample",
      billed_party: "Buyer",
      currency: "USD",
      invoice_date: "2026-02-25",
      due_date: null,
      page_count: 1,
      unresolved: [],
      extraction_record: null,
      element_conflicts: [],
      elements: [
        { key: "bl_number", state: "present", text: "BL1", value: "BL1", page: 1, grounded: true },
      ],
      lines: [
        {
          line_id: "ln_1",
          container: "SLLU0000027",
          charge: "demurrage",
          charged_from: "2026-02-01",
          charged_to: "2026-02-02",
          days: 2,
          rate: "10.00",
          amount: "20.00",
          currency: "USD",
          grounded: true,
          container_page: 1,
          from_page: 1,
          to_page: 1,
          days_page: 1,
          rate_page: 1,
          amount_page: 1,
        },
      ],
    }),
  ]);
  return required(stored.rows[0]?.id);
}

async function insertRun(customerId: string, failed: boolean): Promise<string> {
  const records = failed ? { failed: true, message: "The invoices changed while the checks were running." } : freshRecords();
  const run = await ownerQuery<{ id: string }>(
    `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
     VALUES ($1, 'rules', clock_timestamp(), $2::jsonb) RETURNING id`,
    [customerId, JSON.stringify(records)],
  );
  return required(run.rows[0]?.id);
}

async function ownerQuery<T extends Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: T[] }> {
  const result = await ownerDb.query(text, values);
  return { rows: result.rows as T[] };
}

async function insertStatus(customerId: string, invoiceId: string, runId: string): Promise<string> {
  void runId;
  const status = await ownerQuery<{ id: string }>(
    `INSERT INTO "FindingStatus" (
       customer_id, invoice_id, rule, ground, part, line_key, status, approved_convention, approved_by, approval_source
     ) VALUES ($1, $2, 'R3', 'billing_error', 'lines', 'ln_1', 'approved', 'day0', 'Ada', 'customer')
     RETURNING id`,
    [customerId, invoiceId],
  );
  return required(status.rows[0]?.id);
}

async function insertFinding(customerId: string, invoiceId: string, runId: string, statusId: string, amount: string): Promise<string> {
  const finding = await ownerQuery<{ id: string }>(
    `INSERT INTO "Finding" (
       customer_id, invoice_id, processing_run_id, rule, rule_version, ground,
       citations, line_ids, expected, actual, disputable_amount, currency, evidence, explain, convention, finding_status_id,
       time_limit, defense_only, party_kind
     ) VALUES (
       $1, $2, $3, 'R3', 1, 'billing_error',
       '["46 CFR 541.7"]'::jsonb, '["ln_1"]'::jsonb, 'free', 'billed', $4::numeric, 'USD', '[]'::jsonb, 'day0', 'day0', $5,
       'open', false, 'ocean_carrier'
     ) RETURNING id`,
    [customerId, invoiceId, runId, amount, statusId],
  );
  return required(finding.rows[0]?.id);
}

async function authorize(customerId: string, statusId: string, runId: string): Promise<void> {
  const finding = await ownerQuery<{ id: string; amount: string }>(
    `SELECT id, disputable_amount::text AS amount FROM "Finding"
     WHERE processing_run_id = $1 AND finding_status_id = $2 AND convention = 'day0'`,
    [runId, statusId],
  );
  const row = finding.rows[0];
  if (row === undefined) throw new Error("missing finding");
  await appClient().query(`SELECT set_finding_authorization($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'day0', $5::numeric, 'USD', $6::jsonb)`, [
    customerId,
    statusId,
    runId,
    row.id,
    row.amount,
    JSON.stringify({
      line_ids: ["ln_1"],
      evidence: [],
      expected: "free",
      actual: "billed",
      contract_version_id: null,
      time_limit: "open",
      file_by: null,
    }),
  ]);
}

async function submission(customerId: string): Promise<string> {
  const row = await appClient().query<{ id: string }>(
    `INSERT INTO "Submission" (customer_id) VALUES ($1) RETURNING id`,
    [customerId],
  );
  return required(row.rows[0]?.id);
}

function appClient(): Client {
  return appDb;
}

function sqlOf(client: Client): ReviewSql {
  return {
    async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      const result = await client.query(text, values === undefined ? undefined : [...values]);
      return { rows: result.rows as T[] };
    },
  };
}

async function waitForLock(fragment: string): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 4000) {
    const waiting = await ownerDb.query(
      `SELECT pid FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE $1`,
      [`%${fragment}%`],
    );
    if ((waiting.rowCount ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`the second session did not wait (${fragment})`);
}

function caught(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

function lineEdit(invoiceId: string, revision: number, amount: string): string {
  return JSON.stringify({
    expected: [{ invoice_id: invoiceId, review_revision: revision }],
    updates: [{ invoice_id: invoiceId, line_id: "ln_1", amount }],
    retire: [],
    insert: [],
  });
}

async function connectedApp(url: string): Promise<Client> {
  const client = new Client({ connectionString: appDatabaseUrl(url) });
  await client.connect();
  return client;
}

async function readyClaim(db: Client, name: string): Promise<{ customerId: string; invoiceId: string; statusId: string }> {
  const world = await seedWorldOn(ownerDb, name);
  const invoiceId = await storeOne(db, world, name);
  await ownerDb.query("BEGIN");
  try {
    await ownerDb.query("SET LOCAL session_replication_role = replica");
    await ownerDb.query(
      `INSERT INTO "AuditEvent" (customer_id, actor, action, payload) VALUES ($1, 'Ada', 'review_decision', $2::jsonb)`,
      [world.customerId, JSON.stringify({ document_hash: world.hash, outcome: "approved", review_policy: "review-v1" })],
    );
    await ownerDb.query("COMMIT");
  } catch (error) {
    await ownerDb.query("ROLLBACK");
    throw error;
  }
  const runId = await insertFresh(world.customerId, invoiceId);
  const statusId = await insertStatus(world.customerId, invoiceId, runId);
  await insertFinding(world.customerId, invoiceId, runId, statusId, "20.00");
  await authorize(world.customerId, statusId, runId);
  return { customerId: world.customerId, invoiceId, statusId };
}

async function insertFresh(customerId: string, invoiceId: string): Promise<string> {
  const run = await ownerQuery<{ id: string }>(
    `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
     VALUES ($1, 'rules', clock_timestamp(), $2::jsonb) RETURNING id`,
    [
      customerId,
      JSON.stringify({
        failed: false,
        money_policy: "money-v1",
        review_policy: "review-v1",
        eligibility_revision: "0",
        invoice_ids: [invoiceId],
        invoice_revisions: { [invoiceId]: "0" },
      }),
    ],
  );
  return required(run.rows[0]?.id);
}

async function statusOf(statusId: string): Promise<string> {
  const row = await ownerQuery<{ status: string }>(`SELECT status FROM "FindingStatus" WHERE id = $1`, [statusId]);
  return row.rows[0]?.status ?? "";
}

async function revisionOf(invoiceId: string): Promise<string> {
  const row = await ownerQuery<{ review_revision: string }>(
    `SELECT review_revision::text AS review_revision FROM "Invoice" WHERE id = $1`,
    [invoiceId],
  );
  return row.rows[0]?.review_revision ?? "";
}

function required(value: string | undefined): string {
  if (value === undefined) throw new Error("missing row");
  return value;
}

async function expectSqlState(pending: Promise<unknown>, code: string): Promise<void> {
  try {
    await pending;
  } catch (error) {
    expect(error).toMatchObject({ code });
    return;
  }
  throw new Error(`expected SQLSTATE ${code}`);
}

function migrationFolders(): string[] {
  return fs
    .readdirSync(path.join(webRoot, "prisma/migrations"))
    .filter((name) => fs.existsSync(path.join(webRoot, "prisma/migrations", name, "migration.sql")))
    .sort();
}

async function ensureDatabase(url: string): Promise<void> {
  const name = new URL(url).pathname.replace(/^\//, "");
  const adminUrl = new URL(url);
  adminUrl.pathname = "/postgres";
  const client = new Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    const existing = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (existing.rowCount === 0) await client.query(`CREATE DATABASE ${name}`);
  } finally {
    await client.end();
  }
}

async function dropDatabase(url: string): Promise<void> {
  const name = new URL(url).pathname.replace(/^\//, "");
  const adminUrl = new URL(url);
  adminUrl.pathname = "/postgres";
  const client = new Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    await client.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [name],
    );
    await client.query(`DROP DATABASE IF EXISTS ${name}`);
  } finally {
    await client.end();
  }
}

async function ensureAppRole(url: string): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const existing = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'dd_app'");
    if ((existing.rowCount ?? 0) === 0) {
      await queryIgnoringDuplicateRole(client, fs.readFileSync(path.join(webRoot, "prisma/create-app-role.sql"), "utf8"));
    }
    await client.query("ALTER ROLE dd_app WITH LOGIN PASSWORD 'dd_app_test'");
  } finally {
    await client.end();
  }
}
