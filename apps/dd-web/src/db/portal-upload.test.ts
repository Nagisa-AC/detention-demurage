import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { realPdfLimits } from "dd-core";
import { resolvePortalCustomer, withPortalUploads, type PortalAccount } from "portal";
import { appDatabaseUrl, testDatabaseUrl } from "./guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./test-role";
import { pgIntake } from "../intake/db";
import { readUploadRefusals } from "../intake/refusals";
import { claimPortalUpload, intakePortalUpload, type UploadObjects } from "../../../dd-worker/src/portal-intake";
import { claimNext } from "../../../dd-worker/src/queue";
import { acceptsRealDocuments } from "../../../dd-worker/src/real-documents";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj << >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n");

describe("portal upload database", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let portal: Client;
  let worker: Pool;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_portal_upload_test";
    ownerUrl = base.toString();
    await ensureDatabase(ownerUrl);
    await ensureRoles(ownerUrl);
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: webRoot,
      env: { ...process.env, DATABASE_URL: ownerUrl },
      stdio: "inherit",
    });
    owner = new Client({ connectionString: ownerUrl });
    await owner.connect();
    await allowDdAppLogin(owner);
    await owner.query("ALTER ROLE dd_portal WITH LOGIN PASSWORD 'dd_portal_test'");
    app = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    portal = new Client({ connectionString: roleUrl(ownerUrl, "dd_portal", "dd_portal_test") });
    await app.connect();
    await portal.connect();
    worker = new Pool({ connectionString: appDatabaseUrl(ownerUrl), max: 2 });
    process.env.PORTAL_DATABASE_URL = roleUrl(ownerUrl, "dd_portal", "dd_portal_test");
  }, 60_000);

  afterAll(async () => {
    await worker?.end();
    await portal?.end();
    await app?.end();
    await owner?.end();
  });

  beforeEach(async () => {
    await owner.query(`TRUNCATE TABLE "PortalUpload", "ProcessingRun", "Document", "AuditEvent", "PortalUser",
      "CustomerConfigVersion", "Customer" CASCADE`);
  });

  async function customer(configId: string, accepts: boolean | null, sub: string): Promise<{ id: string; account: PortalAccount; userId: string }> {
    const inserted = await owner.query<{ id: string }>(
      `INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $1) RETURNING id`,
      [configId],
    );
    const id = inserted.rows[0]?.id ?? "";
    if (accepts !== null) await setAccepts(id, accepts, 1);
    const user = await owner.query<{ id: string }>(
      `INSERT INTO "PortalUser" (customer_id, cognito_sub, email) VALUES ($1, $2, $3) RETURNING id`,
      [id, sub, `${sub}@example.com`],
    );
    const account = await resolvePortalCustomer("token", {
      verify: async () => ({ sub, email: null }),
      lookup: async () => id,
    });
    if (account === null) throw new Error("no account");
    return { id, account, userId: user.rows[0]?.id ?? "" };
  }

  async function setAccepts(customerId: string, accepts: boolean, version: number): Promise<void> {
    await owner.query(
      `INSERT INTO "CustomerConfigVersion" (customer_id, version, config, created_by) VALUES ($1, $2, $3::jsonb, 'seed')`,
      [customerId, version, JSON.stringify({ accepts_real_documents: accepts })],
    );
  }

  /** The bucket as the worker sees it: the posted upload, and the copies it makes onto documents/. */
  function bucket(objects: Record<string, Uint8Array>): UploadObjects & { copies: [string, string][] } {
    const copies: [string, string][] = [];
    return {
      copies,
      get: async (key) => objects[key] ?? null,
      copy: async (source, dest) => {
        copies.push([source, dest]);
      },
    };
  }

  async function runIntake(objects: UploadObjects): Promise<string> {
    const claimed = await claimPortalUpload(worker, 300);
    if (claimed === null) return "none";
    return intakePortalUpload({
      pool: worker,
      claimed,
      objects,
      acceptsReal: (customerId) => acceptsRealDocuments(worker, customerId),
      limits: realPdfLimits({}),
    });
  }

  it("queues a confirmed upload, and the worker turns it into the same extract run a staff upload makes", async () => {
    const a = await customer("harbor_home", true, "sub-a");
    const uploadId = randomUUID();
    await withPortalUploads(a.account, (uploads) => uploads.confirm({ uploadId, byteSize: PDF.byteLength, fileName: "SL-88407.pdf" }));
    // Confirming twice records it once.
    await withPortalUploads(a.account, (uploads) => uploads.confirm({ uploadId, byteSize: PDF.byteLength, fileName: "SL-88407.pdf" }));
    const queued = await owner.query(`SELECT state, storage_key, portal_user_id FROM "PortalUpload"`);
    expect(queued.rows).toEqual([{ state: "queued", storage_key: `uploads/${a.id}/${uploadId}.pdf`, portal_user_id: a.userId }]);
    expect(await withPortalUploads(a.account, (uploads) => uploads.list())).toMatchObject([
      { upload_id: uploadId, file_name: "SL-88407.pdf", status: "Received", reason: null },
    ]);

    const objects = bucket({ [`uploads/${a.id}/${uploadId}.pdf`]: PDF });
    expect(await runIntake(objects)).toBe("accepted");
    const sha = createHash("sha256").update(PDF).digest("hex");
    expect(objects.copies).toEqual([[`uploads/${a.id}/${uploadId}.pdf`, `documents/${a.id}/${sha}.pdf`]]);

    // A staff upload of another file for the same customer, through staff intake's own writer.
    const staffSha = "b".repeat(64);
    await pgIntake(app).saveAccepted({
      customerId: a.id,
      sha256: staffSha,
      byteSize: 10,
      storageKey: `documents/${a.id}/${staffSha}.pdf`,
      actor: "Reviewer",
    });

    const documents = await owner.query<{ sha256: string; storage_key: string; kind: string; actor: string }>(
      `SELECT d.sha256, d.storage_key, r.kind, e.actor
       FROM "Document" d
       JOIN "ProcessingRun" r ON r.document_id = d.id
       JOIN "AuditEvent" e ON e.action = 'upload_received' AND e.payload->>'document_id' = d.id::text
       ORDER BY d.received_at, d.sha256`,
    );
    expect(documents.rows).toEqual([
      { sha256: sha, storage_key: `documents/${a.id}/${sha}.pdf`, kind: "extract", actor: `portal:${a.userId}` },
      { sha256: staffSha, storage_key: `documents/${a.id}/${staffSha}.pdf`, kind: "extract", actor: "Reviewer" },
    ]);

    // The worker's own extract queue hands out both, the portal upload first, with the documents/ key.
    const first = await claimNext(worker, 900);
    const second = await claimNext(worker, 900);
    expect([first?.kind, second?.kind]).toEqual(["extract", "extract"]);
    expect(first?.kind === "extract" ? first.storageKey : null).toBe(`documents/${a.id}/${sha}.pdf`);
    expect(second?.kind === "extract" ? second.storageKey : null).toBe(`documents/${a.id}/${staffSha}.pdf`);
    expect(await withPortalUploads(a.account, (uploads) => uploads.list())).toMatchObject([{ status: "Being read" }]);
    await owner.query(`UPDATE "ProcessingRun" SET finished_at = now() WHERE kind = 'extract'`);
    expect(await withPortalUploads(a.account, (uploads) => uploads.list())).toMatchObject([{ status: "In review" }]);
  });

  it("has the worker check the file again and refuse a fake PDF, a size mismatch, and real documents turned off", async () => {
    const a = await customer("harbor_home", true, "sub-a");
    const fake = randomUUID();
    const short = randomUUID();
    const late = randomUUID();
    for (const id of [fake, short, late]) {
      await withPortalUploads(a.account, (uploads) => uploads.confirm({ uploadId: id, byteSize: PDF.byteLength, fileName: `${id}.pdf` }));
    }
    const objects = bucket({
      [`uploads/${a.id}/${fake}.pdf`]: new TextEncoder().encode("%PDX-".padEnd(PDF.byteLength, "x")),
      [`uploads/${a.id}/${short}.pdf`]: PDF.subarray(0, 20),
      [`uploads/${a.id}/${late}.pdf`]: PDF,
    });
    expect(await runIntake(objects)).toBe("rejected");
    expect(await runIntake(objects)).toBe("rejected");
    await setAccepts(a.id, false, 2);
    expect(await runIntake(objects)).toBe("rejected");
    expect(objects.copies).toEqual([]);
    const reasons = await owner.query<{ id: string; reason: string }>(`SELECT id, reason FROM "PortalUpload" ORDER BY reason`);
    expect(Object.fromEntries(reasons.rows.map((row) => [row.id, row.reason]))).toEqual({
      [fake]: "malformed",
      [short]: "checksum",
      [late]: "not_synthetic",
    });
    expect(await owner.query(`SELECT count(*)::int AS n FROM "Document"`).then((r) => r.rows[0]?.n)).toBe(0);
    const statuses = await withPortalUploads(a.account, (uploads) => uploads.list());
    expect(statuses.map((row) => row.status)).toEqual(["Not accepted", "Not accepted", "Not accepted"]);
    // Staff see the refusals on the customer page, the same as a staff upload's.
    process.env.DATABASE_URL = appDatabaseUrl(ownerUrl);
    try {
      expect((await readUploadRefusals(a.id)).map((row) => row.label).sort()).toEqual([
        "Only a synthetic sample is accepted.",
        "The file did not match its checksum.",
        "This PDF could not be read.",
      ]);
    } finally {
      delete process.env.DATABASE_URL;
    }
  });

  it("refuses uploads when real documents are off, and when the setting was never saved", async () => {
    const off = await customer("north_pier", false, "sub-off");
    const unset = await customer("sample_line", null, "sub-unset");
    for (const account of [off.account, unset.account]) {
      expect(await withPortalUploads(account, (uploads) => uploads.accepts())).toBe(false);
      await expectDenied(
        withPortalUploads(account, (uploads) => uploads.confirm({ uploadId: randomUUID(), byteSize: 100, fileName: "a.pdf" })),
      );
    }
    expect(await owner.query(`SELECT count(*)::int AS n FROM "PortalUpload"`).then((r) => r.rows[0]?.n)).toBe(0);
  });

  it("keeps each customer to its own uploads", async () => {
    const a = await customer("harbor_home", true, "sub-a");
    const b = await customer("sample_line", true, "sub-b");
    const uploadId = randomUUID();
    await withPortalUploads(a.account, (uploads) => uploads.confirm({ uploadId, byteSize: 100, fileName: "a.pdf" }));
    expect(await withPortalUploads(b.account, (uploads) => uploads.list())).toEqual([]);
    // B cannot claim A's upload id.
    await expectDenied(withPortalUploads(b.account, (uploads) => uploads.confirm({ uploadId, byteSize: 100, fileName: "b.pdf" })));
    // B's sub with A's customer set for the transaction resolves to nothing.
    const crossed: PortalAccount = { ...a.account, sub: "sub-b" };
    await expectDenied(withPortalUploads(crossed, (uploads) => uploads.confirm({ uploadId: randomUUID(), byteSize: 100, fileName: "x.pdf" })));
    expect(await withPortalUploads(crossed, (uploads) => uploads.accepts())).toBe(false);
    // An unknown sub resolves to nothing.
    const stranger: PortalAccount = { ...a.account, sub: "sub-nobody" };
    await expectDenied(withPortalUploads(stranger, (uploads) => uploads.reject("missing")));
    expect(await owner.query(`SELECT customer_id, file_name FROM "PortalUpload"`).then((r) => r.rows)).toEqual([
      { customer_id: a.id, file_name: "a.pdf" },
    ]);
  });

  it("gives dd_portal no direct access to the upload table, only the functions and the view", async () => {
    const a = await customer("harbor_home", true, "sub-a");
    await expectDenied(portal.query(`SELECT * FROM "PortalUpload"`));
    await expectDenied(
      portal.query(
        `INSERT INTO "PortalUpload" (id, customer_id, portal_user_id, file_name, byte_size, storage_key)
         VALUES ($1, $2, $3, 'x.pdf', 100, $4)`,
        [randomUUID(), a.id, a.userId, `uploads/${a.id}/x.pdf`],
      ),
    );
    await expectDenied(portal.query(`UPDATE "PortalUpload" SET state = 'accepted'`));
    await expectDenied(portal.query(`SELECT portal_upload_customer('sub-a')`));
    const open = await portal.query<{ n: number }>(`SELECT count(*)::int AS n FROM portal_upload`);
    expect(open.rows[0]?.n).toBe(0);
    await expectDenied(portal.query(`SELECT portal_confirm_upload('sub-a', $1::uuid, 100, 'x.pdf')`, [randomUUID()]));
    const writes = await owner.query<{ insert: boolean; del: boolean }>(
      `SELECT has_table_privilege('dd_app', '"PortalUpload"', 'INSERT') AS insert,
              has_table_privilege('dd_app', '"PortalUpload"', 'DELETE') AS del`,
    );
    expect(writes.rows[0]).toEqual({ insert: false, del: false });
  });

  it("records a confirm refusal as the staff upload_rejected event", async () => {
    const a = await customer("harbor_home", true, "sub-a");
    await withPortalUploads(a.account, (uploads) => uploads.reject("malformed"));
    const events = await owner.query(`SELECT actor, action, payload->>'reason' AS reason FROM "AuditEvent"`);
    expect(events.rows).toEqual([{ actor: `portal:${a.userId}`, action: "upload_rejected", reason: "malformed" }]);
  });
});

async function expectDenied(run: Promise<unknown>): Promise<void> {
  try {
    await run;
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
    expect(["42501"], code).toContain(code);
    return;
  }
  throw new Error("expected SQLSTATE 42501");
}

function roleUrl(ownerUrl: string, user: string, password: string): string {
  const url = new URL(ownerUrl);
  url.username = user;
  url.password = password;
  return url.toString();
}

async function ensureRoles(url: string): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await queryIgnoringDuplicateRole(client, `CREATE ROLE dd_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    await queryIgnoringDuplicateRole(client, `CREATE ROLE dd_portal LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    await queryIgnoringDuplicateRole(client, `CREATE ROLE dd_portal_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    await queryIgnoringDuplicateRole(client, `CREATE ROLE dd_portal_lookup NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    await client.query(`GRANT dd_portal_reader TO CURRENT_USER`);
    await client.query(`GRANT dd_portal_lookup TO CURRENT_USER`);
  } finally {
    await client.end();
  }
}

async function ensureDatabase(url: string): Promise<void> {
  const parsed = new URL(url);
  const name = parsed.pathname.replace(/^\//, "");
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error("Test database name is not a simple identifier.");
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const client = new Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    const existing = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (existing.rowCount === 0) await client.query(`CREATE DATABASE ${name}`);
  } finally {
    await client.end();
  }
}
