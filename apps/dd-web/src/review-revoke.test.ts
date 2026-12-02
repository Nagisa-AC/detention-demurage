import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appDatabaseUrl, testDatabaseUrl } from "./db/guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./db/test-role";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TABLES = [
  "ChargeLine",
  "ElementValue",
  "ChargeLineOrigin",
  "ElementValueOrigin",
  "ChargeLineVersion",
  "ElementValueVersion",
  "Invoice",
] as const;
const STALE = "This invoice changed. Reload it and try again.";

describe("review storage revoke", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_review_revoke_test";
    ownerUrl = base.toString();
    await dropDatabase(ownerUrl);
    await ensureDatabase(ownerUrl);
    await ensureAppRole(ownerUrl);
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
  }, 120_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
  });

  it("refuses a direct insert and update on each review table", async () => {
    for (const table of TABLES) {
      await expectDenied(app.query(`INSERT INTO ${quote(table)} DEFAULT VALUES`));
      await expectDenied(app.query(`UPDATE ${quote(table)} SET ${firstColumn(table)} = ${firstColumn(table)}`));
    }
  });

  it("allows an invoice biller update and refuses every other invoice column", async () => {
    const world = await seedWorld(owner, "biller");
    const invoiceId = await storeInvoice(app, world, "BILL");
    const biller = await owner.query<{ id: string }>(
      `INSERT INTO "Biller" (customer_id, party_id, kind) VALUES ($1, 'sample_line', 'ocean_carrier') RETURNING id`,
      [world.customerId],
    );
    const billerId = required(biller.rows[0]?.id);
    await app.query(`UPDATE "Invoice" SET biller_id = $2 WHERE id = $1`, [invoiceId, billerId]);
    const stored = await app.query<{ biller_id: string }>(`SELECT biller_id FROM "Invoice" WHERE id = $1`, [invoiceId]);
    expect(stored.rows[0]?.biller_id).toBe(billerId);

    const columns = await owner.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'Invoice' AND column_name <> 'biller_id'
       ORDER BY column_name`,
    );
    expect(columns.rows.length).toBeGreaterThan(0);
    for (const column of columns.rows) {
      if (!/^[a-z_]+$/.test(column.column_name)) throw new Error(`unexpected column ${column.column_name}`);
      await expectDenied(app.query(`UPDATE "Invoice" SET ${quote(column.column_name)} = ${quote(column.column_name)} WHERE id = $1`, [invoiceId]));
    }
    const unchanged = await app.query<{ invoice_number: string; biller_id: string }>(
      `SELECT invoice_number, biller_id FROM "Invoice" WHERE id = $1`,
      [invoiceId],
    );
    expect(unchanged.rows[0]).toEqual({ invoice_number: "BILL", biller_id: billerId });
  });

  it("still stores an extraction, records an element decision, and edits a line", async () => {
    const world = await seedWorld(owner, "paths");
    const invoiceId = await storeInvoice(app, world, "PATH");
    const origins = await app.query<{ elements: number; lines: number; stored_elements: number; stored_lines: number }>(
      `SELECT
         (SELECT count(*)::int FROM "ElementValueOrigin" WHERE invoice_id = $1) AS elements,
         (SELECT count(*)::int FROM "ChargeLineOrigin" WHERE invoice_id = $1) AS lines,
         (SELECT count(*)::int FROM "ElementValue" WHERE invoice_id = $1) AS stored_elements,
         (SELECT count(*)::int FROM "ChargeLine" WHERE invoice_id = $1) AS stored_lines`,
      [invoiceId],
    );
    expect(origins.rows[0]).toEqual({ elements: 1, lines: 1, stored_elements: 1, stored_lines: 1 });

    await app.query(
      `SELECT record_element_state($1::uuid, $2::uuid, 0, 'dispute_contact', 'confirm_absent', NULL, NULL, NULL, NULL, NULL, 'sub-reviewer', 'Ibrahim')`,
      [world.customerId, invoiceId],
    );
    const decided = await app.query<{ state: string; review_revision: string }>(
      `SELECT e.state, i.review_revision::text AS review_revision
       FROM "ElementValue" e JOIN "Invoice" i ON i.id = e.invoice_id
       WHERE e.invoice_id = $1 AND e.element_key = 'dispute_contact'`,
      [invoiceId],
    );
    expect(decided.rows[0]).toEqual({ state: "confirmed_absent", review_revision: "1" });

    await expect(
      app.query(
        `SELECT record_element_state($1::uuid, $2::uuid, 0, 'dispute_contact', 'confirm_absent', NULL, NULL, NULL, NULL, NULL, 'sub-reviewer', 'Ibrahim')`,
        [world.customerId, invoiceId],
      ),
    ).rejects.toThrow(STALE);
    const held = await app.query<{ state: string; review_revision: string }>(
      `SELECT e.state, i.review_revision::text AS review_revision
       FROM "ElementValue" e JOIN "Invoice" i ON i.id = e.invoice_id
       WHERE e.invoice_id = $1`,
      [invoiceId],
    );
    expect(held.rows[0]).toEqual({ state: "confirmed_absent", review_revision: "1" });

    await app.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [
      world.customerId,
      JSON.stringify({
        actor: "Ibrahim",
        reviewer_sub: "sub-reviewer",
        expected: [{ invoice_id: invoiceId, review_revision: 1 }],
        updates: [{ invoice_id: invoiceId, line_id: "ln_1", amount: "8.00", amount_page: 1, verification: "correct" }],
        retire: [],
        insert: [],
      }),
    ]);
    const line = await app.query<{ amount: string; review_revision: string }>(
      `SELECT l.amount::text AS amount, i.review_revision::text AS review_revision
       FROM "ChargeLine" l JOIN "Invoice" i ON i.id = l.invoice_id
       WHERE l.invoice_id = $1`,
      [invoiceId],
    );
    expect(line.rows[0]).toEqual({ amount: "8.00", review_revision: "2" });
  });
});

function quote(identifier: string): string {
  return `"${identifier}"`;
}

function firstColumn(table: (typeof TABLES)[number]): string {
  if (table === "Invoice") return "invoice_number";
  if (table === "ElementValue" || table === "ElementValueOrigin" || table === "ElementValueVersion") return "element_key";
  if (table === "ChargeLine" || table === "ChargeLineOrigin" || table === "ChargeLineVersion") return "line_id";
  return "id";
}

async function expectDenied(pending: Promise<unknown>): Promise<void> {
  try {
    await pending;
  } catch (error) {
    expect(error).toMatchObject({ code: "42501" });
    return;
  }
  throw new Error("expected SQLSTATE 42501");
}

async function seedWorld(db: Client, name: string): Promise<{ customerId: string; documentId: string }> {
  const hash = (randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "")).slice(0, 64);
  const customer = await db.query<{ id: string }>(
    `INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`,
    [`cfg-${name}-${hash.slice(0, 8)}`, name],
  );
  const customerId = required(customer.rows[0]?.id);
  const document = await db.query<{ id: string }>(
    `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 32) RETURNING id`,
    [customerId, hash],
  );
  return { customerId, documentId: required(document.rows[0]?.id) };
}

async function storeInvoice(db: Client, world: { customerId: string; documentId: string }, number: string): Promise<string> {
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
      extraction_record: {
        extraction_policy: "extract-v1",
        extraction_id: randomUUID(),
        page_set: { complete: true, pages: [1], pdf_page_count: 1, missing: [], duplicate: [], out_of_range: [] },
      },
      element_conflicts: [],
      elements: [{ key: "dispute_contact", state: "suggested_absent", page: null, grounded: null }],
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
          charge_page: 1,
          field_grounded: {
            container: true,
            charge: true,
            charged_from: true,
            charged_to: true,
            days: true,
            rate: true,
            amount: true,
          },
        },
      ],
    }),
  ]);
  return required(stored.rows[0]?.id);
}

function required(value: string | undefined): string {
  if (value === undefined) throw new Error("missing row");
  return value;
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
