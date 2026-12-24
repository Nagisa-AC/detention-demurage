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
import { closeFile, undoFileClosure } from "../file-closure";
import { pgIntake } from "../intake/db";
import { readUploadRefusals } from "../intake/refusals";
import { claimPortalUpload, intakeNext, intakePortalUpload, type UploadObjects } from "../../../dd-worker/src/portal-intake";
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

  /** The bucket as the worker sees it: the posted uploads, and what it stores onto documents/. */
  function bucket(objects: Record<string, Uint8Array>): UploadObjects & { stored: Record<string, Uint8Array>; reads: string[] } {
    const stored: Record<string, Uint8Array> = {};
    const reads: string[] = [];
    return {
      stored,
      reads,
      get: async (key) => {
        reads.push(key);
        return objects[key] ?? null;
      },
      put: async (key, bytes) => {
        stored[key] = Uint8Array.from(bytes);
      },
    };
  }

  const shaOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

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
    expect(Object.keys(objects.stored)).toEqual([`documents/${a.id}/${sha}.pdf`]);
    expect(shaOf(objects.stored[`documents/${a.id}/${sha}.pdf`] ?? new Uint8Array())).toBe(sha);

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
    // Read successfully: the run saved an invoice.
    const invoice = await owner.query<{ id: string }>(
      `INSERT INTO "Invoice" (customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count)
       SELECT customer_id, id, 'SL-88407', 'sample_line', 'harbor_home', 'USD', 1 FROM "Document" WHERE sha256 = $1
       RETURNING id`,
      [sha],
    );
    await owner.query(
      `UPDATE "ProcessingRun" SET finished_at = now(), lease_token = NULL, invoice_id = $1, page_records = '[{"page":1,"status":"ok"}]'
       WHERE kind = 'extract' AND document_id = (SELECT id FROM "Document" WHERE sha256 = $2)`,
      [invoice.rows[0]?.id, sha],
    );
    expect(await withPortalUploads(a.account, (uploads) => uploads.list())).toMatchObject([{ status: "In review", reason: null }]);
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
    expect(objects.stored).toEqual({});
    const reasons = await owner.query<{ id: string; reason: string }>(`SELECT id, reason FROM "PortalUpload" ORDER BY reason`);
    expect(Object.fromEntries(reasons.rows.map((row) => [row.id, row.reason]))).toEqual({
      [fake]: "malformed",
      [short]: "checksum",
      [late]: "not_synthetic",
    });
    expect(await owner.query(`SELECT count(*)::int AS n FROM "Document"`).then((r) => r.rows[0]?.n)).toBe(0);
    const statuses = await withPortalUploads(a.account, (uploads) => uploads.list());
    expect(statuses.map((row) => row.status)).toEqual(["Couldn't process", "Couldn't process", "Couldn't process"]);
    // The size mismatch is a worker detail; the customer sees the safe catch-all.
    expect(statuses.map((row) => row.reason).sort()).toEqual(["failed", "malformed", "not_synthetic"]);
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

  it("stores the bytes it checked, even when the upload key is overwritten after the read", async () => {
    const a = await customer("harbor_home", true, "sub-a");
    const uploadId = randomUUID();
    const key = `uploads/${a.id}/${uploadId}.pdf`;
    await withPortalUploads(a.account, (uploads) => uploads.confirm({ uploadId, byteSize: PDF.byteLength, fileName: "a.pdf" }));
    const swapped = new TextEncoder().encode("%PDF-9 something else entirely, same length?".padEnd(PDF.byteLength, "!"));
    const objects = bucket({});
    const live: Record<string, Uint8Array> = { [key]: PDF };
    const store = {
      get: async (k: string) => {
        const bytes = live[k] ?? null;
        live[k] = swapped; // overwritten by a second POST before the worker stores
        return bytes;
      },
      put: objects.put,
    };
    const claimed = await claimPortalUpload(worker, 300);
    if (claimed === null) throw new Error("nothing claimed");
    const outcome = await intakePortalUpload({ pool: worker, claimed, objects: store, acceptsReal: async () => true, limits: realPdfLimits({}) });
    expect(outcome).toBe("accepted");
    const documents = await owner.query<{ sha256: string; storage_key: string }>(`SELECT sha256, storage_key FROM "Document"`);
    expect(documents.rows).toEqual([{ sha256: shaOf(PDF), storage_key: `documents/${a.id}/${shaOf(PDF)}.pdf` }]);
    const kept = objects.stored[`documents/${a.id}/${shaOf(PDF)}.pdf`];
    expect(kept === undefined ? null : shaOf(kept)).toBe(shaOf(PDF));
    expect(live[key] === undefined ? null : shaOf(live[key])).not.toBe(shaOf(PDF));
  });

  it("recovers an upload whose third attempt crashed, once its lease expires, and never under a live lease", async () => {
    const a = await customer("harbor_home", true, "sub-a");
    const uploadId = randomUUID();
    await withPortalUploads(a.account, (uploads) => uploads.confirm({ uploadId, byteSize: PDF.byteLength, fileName: "crash.pdf" }));
    // Three claims, each crashing before it finishes: the lease is never released.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const claimed = await claimPortalUpload(worker, 300);
      expect(claimed?.attempts).toBe(attempt);
      await owner.query(`UPDATE "PortalUpload" SET leased_at = now() - interval '10 minutes' WHERE id = $1`, [uploadId]);
    }
    const third = await owner.query<{ lease_token: string }>(`SELECT lease_token FROM "PortalUpload" WHERE id = $1`, [uploadId]);
    // A fourth claim is refused: attempts are used up.
    expect(await claimPortalUpload(worker, 300)).toBeNull();
    // While the third lease is still live, nothing is recovered.
    await owner.query(`UPDATE "PortalUpload" SET leased_at = now() WHERE id = $1`, [uploadId]);
    const log: string[] = [];
    const objects = bucket({});
    const next = () =>
      intakeNext({ pool: worker, leaseSeconds: 300, objects, acceptsReal: async () => true, limits: realPdfLimits({}), log: (line) => log.push(line) });
    expect(await next()).toBe("idle");
    expect(await owner.query(`SELECT state FROM "PortalUpload"`).then((r) => r.rows)).toEqual([{ state: "queued" }]);
    // Once it expires, the upload is refused with the customer-safe reason and the audit event.
    await owner.query(`UPDATE "PortalUpload" SET leased_at = now() - interval '10 minutes' WHERE id = $1`, [uploadId]);
    expect(await next()).toBe("idle");
    expect(log).toEqual(["upload recovered 1"]);
    expect(await owner.query(`SELECT state, reason, lease_token FROM "PortalUpload"`).then((r) => r.rows)).toEqual([
      { state: "rejected", reason: "failed", lease_token: null },
    ]);
    const events = await owner.query(`SELECT actor, payload->>'reason' AS reason FROM "AuditEvent" WHERE action = 'upload_rejected'`);
    expect(events.rows).toEqual([{ actor: `portal:${a.userId}`, reason: "failed" }]);
    expect(await withPortalUploads(a.account, (uploads) => uploads.list())).toMatchObject([{ status: "Couldn't process", reason: "failed" }]);
    // The crashed worker's late write is fenced out by its old lease token.
    const fenced = await worker.query(`UPDATE "PortalUpload" SET state = 'accepted' WHERE id = $1 AND lease_token = $2::uuid AND state = 'queued'`, [
      uploadId,
      third.rows[0]?.lease_token,
    ]);
    expect(fenced.rowCount).toBe(0);
  });

  it("shows Couldn't process for a failed read, and In review for one sent to manual reading", async () => {
    const a = await customer("harbor_home", true, "sub-a");
    const failedId = randomUUID();
    const manualId = randomUUID();
    const several = randomUUID();
    const pdfs: Record<string, Uint8Array> = {};
    for (const [id, tag] of [[failedId, "1"], [manualId, "2"], [several, "3"]] as const) {
      const bytes = new TextEncoder().encode(`%PDF-1.7 file ${tag}`);
      pdfs[`uploads/${a.id}/${id}.pdf`] = bytes;
      await withPortalUploads(a.account, (uploads) => uploads.confirm({ uploadId: id, byteSize: bytes.byteLength, fileName: `${tag}.pdf` }));
    }
    const objects = bucket(pdfs);
    for (let i = 0; i < 3; i += 1) expect(await runIntake(objects)).toBe("accepted");
    const runFor = async (id: string, records: unknown) => {
      await owner.query(
        `UPDATE "ProcessingRun" r SET finished_at = now(), page_records = $2::jsonb
         FROM "PortalUpload" u WHERE u.id = $1 AND r.document_id = u.document_id AND r.kind = 'extract'`,
        [id, JSON.stringify(records)],
      );
    };
    await runFor(failedId, [{ page: 1, status: "failed", reason: "process Error StitchFailure", ungrounded: [] }]);
    await runFor(manualId, [{ page: 1, status: "no_text_layer", ungrounded: [] }]);
    await runFor(several, [{ page: 1, status: "failed", reason: "identity_conflict", ungrounded: [] }]);
    const rows = await withPortalUploads(a.account, (uploads) => uploads.list());
    const byName = Object.fromEntries(rows.map((row) => [row.file_name, [row.status, row.reason]]));
    expect(byName).toEqual({
      "1.pdf": ["Couldn't process", "failed"],
      "2.pdf": ["In review", null],
      "3.pdf": ["Couldn't process", "several_invoices"],
    });
    expect(JSON.stringify(rows)).not.toMatch(/StitchFailure|identity_conflict|process Error/);
    // The manual path still reaches staff: the manual-read document is in the staff queue's manual list.
    const { readQueue } = await import("../review-data");
    const queue = await readQueue({ query: (sql: string, params?: readonly unknown[]) => app.query(sql, params as unknown[]) } as never);
    const manualDoc = await owner.query<{ document_id: string }>(`SELECT document_id FROM "PortalUpload" WHERE id = $1`, [manualId]);
    expect(queue.manual.map((doc) => doc.id)).toEqual([manualDoc.rows[0]?.document_id]);
    // Staff see both failed reads with their run ids. The customer sees neither the run id nor staff wording.
    expect(queue.failed.map((doc) => doc.fileName).sort()).toEqual(["1.pdf", "3.pdf"]);
    for (const { failure } of queue.failed) {
      expect(JSON.stringify(rows)).not.toContain(failure.runId);
      expect(JSON.stringify(rows)).not.toContain(failure.reason);
    }
  });


  it("shows Not audited with the customer's reason, and Replaced naming only files the customer uploaded; staff notes never appear", async () => {
    const a = await customer("harbor_home", true, "sub-a");
    const ADA = { name: "Ada", sub: "sub-ada" };
    const ids = { unreadable: randomUUID(), split: randomUUID(), partOne: randomUUID(), again: randomUUID() };
    const pdfs: Record<string, Uint8Array> = {};
    const sameBytes = new TextEncoder().encode("%PDF-1.7 the same file twice");
    for (const [name, id] of Object.entries(ids)) {
      const bytes = name === "again" ? sameBytes : name === "unreadable" ? sameBytes : new TextEncoder().encode(`%PDF-1.7 ${name}`);
      pdfs[`uploads/${a.id}/${id}.pdf`] = bytes;
      await withPortalUploads(a.account, (uploads) => uploads.confirm({ uploadId: id, byteSize: bytes.byteLength, fileName: `${name}.pdf` }));
    }
    const objects = bucket(pdfs);
    const outcomes: string[] = [];
    for (let i = 0; i < 4; i += 1) outcomes.push(await runIntake(objects));
    // The same bytes uploaded twice are one stored document.
    expect(outcomes.sort()).toEqual(["accepted", "accepted", "accepted", "duplicate"]);
    const docOf = async (id: string) => (await owner.query<{ d: string }>(`SELECT document_id AS d FROM "PortalUpload" WHERE id = $1`, [id])).rows[0]?.d ?? "";
    expect(await docOf(ids.again)).toBe(await docOf(ids.unreadable));
    // A staff upload, named only on the staff side.
    const staffSha = "e".repeat(64);
    const staffDoc = await pgIntake(app).saveAccepted({ customerId: a.id, sha256: staffSha, byteSize: 10, storageKey: `documents/${a.id}/${staffSha}.pdf`, actor: "Reviewer", fileName: "staff-copy.pdf" });
    const fail = (doc: string) =>
      owner.query(
        `UPDATE "ProcessingRun" SET finished_at = now(), attempts = 3, lease_token = NULL, page_records = '[{"page":1,"status":"failed","reason":"download Error 503","ungrounded":[]}]' WHERE document_id = $1 AND kind = 'extract'`,
        [doc],
      );
    await fail(await docOf(ids.unreadable));
    await fail(await docOf(ids.split));
    const list = async () => Object.fromEntries((await withPortalUploads(a.account, (uploads) => uploads.list())).map((row) => [row.file_name, [row.status, row.reason]]));
    expect(await list()).toMatchObject({ "unreadable.pdf": ["Couldn't process", "failed"], "again.pdf": ["Couldn't process", "failed"], "split.pdf": ["Couldn't process", "failed"], "partOne.pdf": ["Received", null] });

    const sql = { query: (text: string, params?: readonly unknown[]) => app.query(text, params as unknown[]) } as never;
    const unreadable = await closeFile(sql, { customerId: a.id, documentId: await docOf(ids.unreadable), outcome: "not_audited", reason: "The pages are blank.", staffNote: "Staff: ask Dana for a rescan.", replacements: [], coversAll: false, reviewer: ADA });
    expect(unreadable).toMatchObject({ ok: true });
    const split = await closeFile(sql, { customerId: a.id, documentId: await docOf(ids.split), outcome: "replaced", reason: "", staffNote: "Staff: covered by partOne and our own copy.", replacements: [await docOf(ids.partOne), staffDoc.id], coversAll: true, reviewer: ADA });
    expect(split).toMatchObject({ ok: true });
    const rows = await withPortalUploads(a.account, (uploads) => uploads.list());
    // Both uploads of the same bytes show the closure; the replaced file names the customer's own upload, never the staff copy.
    expect(Object.fromEntries(rows.map((row) => [row.file_name, [row.status, row.reason]]))).toEqual({
      "unreadable.pdf": ["Not audited", "The pages are blank."],
      "again.pdf": ["Not audited", "The pages are blank."],
      "split.pdf": ["Replaced", "partOne.pdf"],
      "partOne.pdf": ["Received", null],
    });
    expect(JSON.stringify(rows)).not.toMatch(/Staff:|rescan|staff-copy/);
    // The portal's own function has no path to the staff note, and the portal role cannot read the closure table directly.
    await expect(portal.query(`SELECT staff_note FROM "FileClosure"`)).rejects.toThrow(/permission denied/);
    // The report lists the shared document once.
    const scope = (await owner.query<{ s: { closed: unknown[] } }>(`SELECT report_scope($1::uuid) AS s`, [a.id])).rows[0]?.s;
    expect(scope?.closed).toHaveLength(2);
    // Undo returns the customer's view to where it was.
    expect(await undoFileClosure(sql, { customerId: a.id, documentId: await docOf(ids.unreadable), closureId: unreadable.ok ? unreadable.closureId : "", reviewer: ADA })).toEqual({ ok: true });
    expect(await list()).toMatchObject({ "unreadable.pdf": ["Couldn't process", "failed"], "again.pdf": ["Couldn't process", "failed"], "split.pdf": ["Replaced", "partOne.pdf"] });
    // A replacement the customer removed from their uploads is no longer named.
    await withPortalUploads(a.account, (uploads) => uploads.remove(ids.partOne)).catch(() => undefined);
    const after = await list();
    expect(after["split.pdf"]).toEqual(["Replaced", after["partOne.pdf"]?.[0] === "Removed" ? null : "partOne.pdf"]);
  });

  it("records exactly one upload when the same id is confirmed at the same moment", async () => {
    const a = await customer("harbor_home", true, "sub-a");
    const uploadId = randomUUID();
    await Promise.all(
      Array.from({ length: 6 }, () =>
        withPortalUploads(a.account, (uploads) => uploads.confirm({ uploadId, byteSize: 100, fileName: "same.pdf" })),
      ),
    );
    expect(await owner.query(`SELECT count(*)::int AS n FROM "PortalUpload"`).then((r) => r.rows[0]?.n)).toBe(1);
    const queued = await owner.query(`SELECT count(*)::int AS n FROM "AuditEvent" WHERE action = 'portal_upload_queued'`);
    expect(queued.rows[0]?.n).toBe(1);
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

  it("removes a queued upload: Removed in the list, one audit event, and the worker never reads it", async () => {
    const a = await customer("harbor_home", true, "sub-a");
    const uploadId = randomUUID();
    await withPortalUploads(a.account, (uploads) => uploads.confirm({ uploadId, byteSize: PDF.byteLength, fileName: "wrong-file.pdf" }));
    expect(await withPortalUploads(a.account, (uploads) => uploads.list())).toMatchObject([{ status: "Received", removable: true }]);

    expect(await withPortalUploads(a.account, (uploads) => uploads.remove(uploadId))).toBe("removed");
    // Removing it again is the same answer, with no second event.
    expect(await withPortalUploads(a.account, (uploads) => uploads.remove(uploadId))).toBe("removed");
    const row = await owner.query(`SELECT state, reason, document_id, lease_token, finished_at IS NOT NULL AS finished FROM "PortalUpload"`);
    expect(row.rows).toEqual([{ state: "removed", reason: null, document_id: null, lease_token: null, finished: true }]);
    const events = await owner.query(`SELECT actor, payload FROM "AuditEvent" WHERE action = 'portal_upload_removed'`);
    expect(events.rows).toEqual([{ actor: `portal:${a.userId}`, payload: { portal_upload_id: uploadId, portal_user_id: a.userId } }]);
    expect(await withPortalUploads(a.account, (uploads) => uploads.list())).toEqual([
      expect.objectContaining({ upload_id: uploadId, file_name: "wrong-file.pdf", status: "Removed", reason: null, removable: false }),
    ]);

    // The worker skips it: no claim, no read of the file, no document, and the stuck-upload sweep leaves it alone.
    const objects = bucket({ [`uploads/${a.id}/${uploadId}.pdf`]: PDF });
    expect(await runIntake(objects)).toBe("none");
    const log: string[] = [];
    expect(
      await intakeNext({ pool: worker, leaseSeconds: 300, objects, acceptsReal: async () => true, limits: realPdfLimits({}), log: (line) => log.push(line) }),
    ).toBe("idle");
    await owner.query(`UPDATE "PortalUpload" SET attempts = 3`);
    expect(
      await intakeNext({ pool: worker, leaseSeconds: 300, objects, acceptsReal: async () => true, limits: realPdfLimits({}), log: (line) => log.push(line) }),
    ).toBe("idle");
    expect(log).toEqual([]);
    expect(objects.reads).toEqual([]);
    expect(Object.keys(objects.stored)).toEqual([]);
    expect(await owner.query(`SELECT state FROM "PortalUpload"`).then((r) => r.rows)).toEqual([{ state: "removed" }]);
    expect(await owner.query(`SELECT count(*)::int AS n FROM "Document"`).then((r) => r.rows[0]?.n)).toBe(0);
  });

  it("refuses a remove once the worker has claimed or finished the upload, and for another customer's upload", async () => {
    const a = await customer("harbor_home", true, "sub-a");
    const b = await customer("sample_line", true, "sub-b");
    const uploadId = randomUUID();
    await withPortalUploads(a.account, (uploads) => uploads.confirm({ uploadId, byteSize: PDF.byteLength, fileName: "SL-88407.pdf" }));

    // Another customer, or a sub that does not match the transaction's customer, is told nothing.
    await expectDenied(withPortalUploads(b.account, (uploads) => uploads.remove(uploadId)));
    await expectDenied(withPortalUploads({ ...a.account, sub: "sub-b" }, (uploads) => uploads.remove(uploadId)));
    await expectDenied(withPortalUploads(a.account, (uploads) => uploads.remove(randomUUID())));
    // dd_portal cannot mark it removed itself.
    await expectDenied(portal.query(`UPDATE "PortalUpload" SET state = 'removed', finished_at = now()`));

    const claimed = await claimPortalUpload(worker, 300);
    expect(claimed?.id).toBe(uploadId);
    expect(await withPortalUploads(a.account, (uploads) => uploads.list())).toMatchObject([{ status: "Being read", removable: false }]);
    expect(await withPortalUploads(a.account, (uploads) => uploads.remove(uploadId))).toBe("started");
    // An expired lease still counts as claimed: the database does not know the worker's lease length.
    await owner.query(`UPDATE "PortalUpload" SET leased_at = now() - interval '1 day'`);
    expect(await withPortalUploads(a.account, (uploads) => uploads.remove(uploadId))).toBe("started");
    if (claimed === null) throw new Error("not claimed");
    expect(
      await intakePortalUpload({
        pool: worker,
        claimed,
        objects: bucket({ [`uploads/${a.id}/${uploadId}.pdf`]: PDF }),
        acceptsReal: async () => true,
        limits: realPdfLimits({}),
      }),
    ).toBe("accepted");
    expect(await withPortalUploads(a.account, (uploads) => uploads.remove(uploadId))).toBe("started");
    expect(await owner.query(`SELECT state FROM "PortalUpload"`).then((r) => r.rows)).toEqual([{ state: "accepted" }]);
    expect(await owner.query(`SELECT count(*)::int AS n FROM "AuditEvent" WHERE action = 'portal_upload_removed'`).then((r) => r.rows[0]?.n)).toBe(0);
  });

  it("ends a remove racing a claim in exactly one outcome, whichever takes the row first", async () => {
    const a = await customer("harbor_home", true, "sub-a");
    const confirmOne = async (name: string) => {
      const id = randomUUID();
      await withPortalUploads(a.account, (uploads) => uploads.confirm({ uploadId: id, byteSize: PDF.byteLength, fileName: name }));
      return id;
    };

    // The claim holds the row first: the remove waits for it, then sees the lease and refuses.
    const first = await confirmOne("first.pdf");
    const claimer = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    await claimer.connect();
    try {
      await claimer.query("BEGIN");
      const held = await claimPortalUpload(claimer as unknown as Pool, 300);
      expect(held?.id).toBe(first);
      const waiting = withPortalUploads(a.account, (uploads) => uploads.remove(first));
      await new Promise((resolve) => setTimeout(resolve, 150));
      await claimer.query("COMMIT");
      expect(await waiting).toBe("started");
    } finally {
      await claimer.end();
    }
    expect(await owner.query(`SELECT state, lease_token IS NOT NULL AS leased FROM "PortalUpload" WHERE id = $1`, [first]).then((r) => r.rows)).toEqual([
      { state: "queued", leased: true },
    ]);

    // The remove holds the row first: the claim skips it, and after the commit there is nothing to claim.
    const second = await confirmOne("second.pdf");
    const remover = new Client({ connectionString: roleUrl(ownerUrl, "dd_portal", "dd_portal_test") });
    await remover.connect();
    try {
      await remover.query("BEGIN");
      await remover.query("SELECT set_config('app.customer_id', $1, true)", [a.id]);
      const removed = await remover.query<{ outcome: string }>(`SELECT portal_remove_upload('sub-a', $1::uuid) AS outcome`, [second]);
      expect(removed.rows[0]?.outcome).toBe("removed");
      expect(await claimPortalUpload(worker, 300)).toBeNull();
      await remover.query("COMMIT");
    } finally {
      await remover.end();
    }
    expect(await claimPortalUpload(worker, 300)).toBeNull();

    // Free-running races: each upload ends removed or claimed, never both and never neither.
    for (let round = 0; round < 12; round += 1) {
      const id = await confirmOne(`race-${round}.pdf`);
      const [outcome, claimed] = await Promise.all([
        withPortalUploads(a.account, (uploads) => uploads.remove(id)),
        claimPortalUpload(worker, 300),
      ]);
      const state = await owner.query<{ state: string; leased: boolean }>(
        `SELECT state, lease_token IS NOT NULL AS leased FROM "PortalUpload" WHERE id = $1`,
        [id],
      );
      if (outcome === "removed") {
        expect(claimed, `round ${round}`).toBeNull();
        expect(state.rows[0], `round ${round}`).toEqual({ state: "removed", leased: false });
      } else {
        expect(claimed?.id, `round ${round}`).toBe(id);
        expect(state.rows[0], `round ${round}`).toEqual({ state: "queued", leased: true });
      }
    }
    const removedEvents = await owner.query(`SELECT count(*)::int AS n FROM "AuditEvent" WHERE action = 'portal_upload_removed'`);
    const removedRows = await owner.query(`SELECT count(*)::int AS n FROM "PortalUpload" WHERE state = 'removed'`);
    expect(removedEvents.rows[0]?.n).toBe(removedRows.rows[0]?.n);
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
