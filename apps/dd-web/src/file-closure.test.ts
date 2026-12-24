import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runOnce } from "../../dd-worker/src/loop";
import type { ProcessResult } from "../../dd-worker/src/process";
import { claimNext, finishRun, requeueRun, runCustomerLive, type ClaimedExtract } from "../../dd-worker/src/queue";
import { assembleRead } from "../../dd-worker/src/read";
import { pagesFromFixture, textOf } from "../../dd-worker/src/synthetic-pages";
import { appDatabaseUrl, testDatabaseUrl } from "./db/guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./db/test-role";
import { closeFile, readCloseView, readClosedFiles, undoFileClosure, type CloseInput } from "./file-closure";
import { readManualFile, startManualEntry } from "./manual-entry";
import { readAgain, READ_AGAIN_BUSY, READ_AGAIN_NOT_FAILED, READ_AGAIN_QUEUED } from "./read-again";
import { readFileStatuses, type ReadFailure, type ReadStatus } from "./read-status";
import { readQueue, type ReviewSql } from "./review-data";
import { insertSettingsVersion } from "./settings";
import { readWaitingInvoices } from "./waiting-invoices";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(webRoot, "../..");
const ADA = { name: "Ada", sub: "sub-ada" };
const BEN = { name: "Ben", sub: "sub-ben" };
/** The worker's extraction lease, as main.ts passes it (alternatingClaim(pool, 900)). */
const LEASE = 900;
const CLOSED_RUN = "This file is closed as replaced or not audited. Undo that before it is read again.";
const CLOSED_INVOICE = "This file is closed as replaced or not audited. Undo that before it gets an invoice.";
const CHANGED = "This changed since you opened it. Reload.";
const NO_TEXT = [{ page: 1, status: "no_text_layer" as const, reason: "The page has no text layer.", ungrounded: [] }];
const HEADER = {
  invoice_number: { value: "SYN-1003", page: 1 },
  billing_party: { value: "Sample Line Logistics", page: 1 },
  billed_party: { value: "Harbor Home Goods", page: 1 },
  currency: { value: "USD", page: 1 },
};

/**
 * Closing a file that will not read (replaced or not audited), against the worker's own run states. The database
 * decides what can be closed (file_read_state) on the same facts as the staff pages (readStatus); the tests run both.
 */
describe("closing a failed or scanned file", () => {
  let owner: Client;
  let app: Client;
  let pool: Pool;
  let customerId = "";

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_file_closure_test";
    const ownerUrl = base.toString();
    const adminUrl = new URL(ownerUrl);
    adminUrl.pathname = "/postgres";
    const admin = new Client({ connectionString: adminUrl.toString() });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS dd_file_closure_test WITH (FORCE)`);
    await admin.query(`CREATE DATABASE dd_file_closure_test`);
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
    await owner.query(`UPDATE "ProcessingRun" SET finished_at = now() WHERE finished_at IS NULL AND NOT EXISTS (SELECT 1 FROM "FileClosure" f WHERE f.document_id = "ProcessingRun".document_id AND f.undone_at IS NULL)`);
    customerId = await customer();
  });

  it("decides what can be closed on the same facts as readStatus(), case by case", async () => {
    const cases: { name: string; doc: string; expected: ReadStatus["kind"] | "invoice" }[] = [];
    const leased = await upload("leased.pdf");
    await owner.query(`UPDATE "ProcessingRun" SET attempts = 1, lease_token = gen_random_uuid(), leased_at = now() WHERE document_id = $1`, [leased]);
    cases.push({ name: "being read now", doc: leased, expected: "reading" });
    const crashed = await upload("crashed.pdf");
    await crashOnLastTry(crashed);
    cases.push({ name: "crashed on the last try, lease over", doc: crashed, expected: "failed" });
    const crashing = await upload("crashing.pdf");
    await owner.query(`UPDATE "ProcessingRun" SET attempts = 2 WHERE document_id = $1`, [crashing]);
    await claimNext(pool, LEASE);
    cases.push({ name: "on its last try, lease still live", doc: crashing, expected: "reading" });
    // From here on, each worker turn claims the file queued just before it: every earlier file is finished or out of tries.
    const failed = await upload("failed.pdf");
    for (let i = 0; i < 3; i += 1) await work("download");
    cases.push({ name: "three failed tries", doc: failed, expected: "failed" });
    const scan = await upload("scan.pdf");
    await work({ finish: "ok", pages: NO_TEXT });
    cases.push({ name: "a scan with no text layer", doc: scan, expected: "manual" });
    const mixed = await upload("mixed.pdf");
    for (let i = 0; i < 3; i += 1) await work({ pages: [{ page: 1, status: "failed", reason: "process ModelOutputError", ungrounded: [] }, ...NO_TEXT.map((p) => ({ ...p, page: 2 }))] });
    cases.push({ name: "one page failed, one with no text layer", doc: mixed, expected: "manual" });
    const refused = await upload("refused.pdf");
    for (let i = 0; i < 3; i += 1) await work({ pages: [{ page: 1, status: "failed", reason: "encrypted", ungrounded: [] }] });
    cases.push({ name: "refused for a password", doc: refused, expected: "failed" });
    const read = await upload("read.pdf");
    await work(readOf("clean"));
    cases.push({ name: "read into an invoice", doc: read, expected: "invoice" });
    const typed = await upload("typed.pdf");
    await work({ finish: "ok", pages: NO_TEXT });
    const source = await readManualFile(sqlOf(app), typed);
    if (source?.kind !== "eligible") throw new Error("not eligible");
    expect(await startManualEntry(sqlOf(app), { documentId: typed, runId: source.source.runId, stamp: source.source.stamp, header: HEADER, reviewer: ADA })).toMatchObject({ ok: true });
    cases.push({ name: "manual entry started", doc: typed, expected: "invoice" });
    // Last, so no worker turn above claims them.
    const retrying = await upload("retrying.pdf");
    await work("download");
    await work("download");
    cases.push({ name: "two failed tries, a third to come", doc: retrying, expected: "reading" });
    const queued = await upload("queued.pdf");
    cases.push({ name: "queued, not yet claimed", doc: queued, expected: "reading" });

    for (const item of cases) {
      const db = await one(`SELECT file_read_state($1::uuid)`, item.doc);
      const page = (await statusOf(item.doc))?.kind ?? "invoice";
      expect({ name: item.name, db, page }).toEqual({ name: item.name, db: item.expected, page: item.expected });
      // The database lets exactly the failed and manual files be closed; nothing is written for the others.
      const result = await closeFile(sqlOf(app), notAudited(item.doc));
      if (item.expected === "failed" || item.expected === "manual") {
        expect(result, item.name).toMatchObject({ ok: true });
        expect(await undoFileClosure(sqlOf(app), { customerId, documentId: item.doc, closureId: result.ok ? result.closureId : "", reviewer: ADA })).toEqual({ ok: true });
      } else {
        expect(result, item.name).toEqual({
          ok: false,
          message: item.expected === "invoice" ? "This file already has an invoice. It cannot be closed." : "This file is still being read. Wait for the read to finish.",
        });
      }
    }
    expect((await owner.query(`SELECT count(*)::int AS n FROM "FileClosure" WHERE customer_id = $1 AND undone_at IS NULL`, [customerId])).rows[0]).toEqual({ n: 0 });
  });

  it("closes a crashed run: ends the run with its history, refuses the slow worker, and blocks every later read", async () => {
    const doc = await upload("crashed.pdf");
    const claimed = await crashOnLastTry(doc);
    const other = await upload("other.pdf");
    await work(readOf("clean"));
    const failure = await failureOf(doc);
    expect(failure.reason).toBe("The worker stopped during its last try.");

    const closed = await closeFile(sqlOf(app), { ...replaced(doc, [other]), staffNote: "  Pages 1-3 are in other.pdf.  " });
    expect(closed).toMatchObject({ ok: true });
    const closureId = closed.ok ? closed.closureId : "";
    // The crashed run ended in the same transaction: lease cleared, its tries and records kept.
    const run = await owner.query(`SELECT finished_at IS NOT NULL AS ended, attempts, lease_token, leased_at, page_records, invoice_id FROM "ProcessingRun" WHERE id = $1`, [claimed.id]);
    expect(run.rows).toEqual([{ ended: true, attempts: 3, lease_token: null, leased_at: null, page_records: null, invoice_id: null }]);
    expect(await statusOf(doc)).toMatchObject({ kind: "closed", closure: { id: closureId, outcome: "replaced", priorState: "failed", reason: null, staffNote: "Pages 1-3 are in other.pdf.", by: "Ada", replacements: [{ documentId: other, fileName: "other.pdf" }] } });
    const stored = await owner.query(`SELECT outcome, reason, staff_note, prior_state, ended_run_id, closed_by_sub, undone_at FROM "FileClosure" WHERE id = $1`, [closureId]);
    expect(stored.rows).toEqual([{ outcome: "replaced", reason: null, staff_note: "Pages 1-3 are in other.pdf.", prior_state: "failed", ended_run_id: claimed.id, closed_by_sub: "sub-ada", undone_at: null }]);
    // The audit event records the decision but never the staff note's text.
    const events = await owner.query<{ actor: string; payload: Record<string, unknown> }>(`SELECT actor, payload FROM "AuditEvent" WHERE customer_id = $1 AND action = 'file_closed'`, [customerId]);
    expect(events.rows).toEqual([{ actor: "Ada", payload: { document_id: doc, outcome: "replaced", reason: null, prior_state: "failed", replacements: [other], ended_run_id: claimed.id, has_staff_note: true, reviewer_sub: "sub-ada" } }]);
    expect(JSON.stringify(events.rows)).not.toContain("Pages 1-3");

    // The worker was only slow. Its complete read arrives under the lease the closure cleared: refused, nothing saved.
    await expect(finishRun(pool, claimed, readOf("missing_elements"))).rejects.toThrow("The run lease was lost.");
    expect((await owner.query(`SELECT count(*)::int AS n FROM "Invoice" WHERE document_id = $1`, [doc])).rows[0]).toEqual({ n: 0 });
    // Nothing claims it, Read again refuses it, and the CLI's requeue is stopped by the database.
    expect(await claimNext(pool, LEASE)).toBeNull();
    expect(await readAgain(sqlOf(app), { customerId, runId: failure.runId, stamp: failure.stamp, reviewer: ADA })).toEqual({ ok: false, message: READ_AGAIN_NOT_FAILED });
    await expect(requeueRun(pool, failure.runId)).rejects.toThrow(CLOSED_RUN);
    await expect(owner.query(`INSERT INTO "ProcessingRun" (customer_id, document_id, kind) VALUES ($1, $2, 'extract')`, [customerId, doc])).rejects.toThrow(CLOSED_RUN);
    await expect(
      owner.query(`INSERT INTO "Invoice" (customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count) VALUES ($1, $2, 'X', 'a', 'b', 'USD', 1)`, [customerId, doc]),
    ).rejects.toThrow(CLOSED_INVOICE);
    await expect(closeFile(sqlOf(app), notAudited(doc))).resolves.toEqual({ ok: false, message: "This file is already closed." });

    // Undo: the file is back where it was, Could not be read, and nothing is read until someone asks.
    expect(await undoFileClosure(sqlOf(app), { customerId, documentId: doc, closureId: "00000000-0000-4000-8000-000000000000", reviewer: ADA })).toEqual({ ok: false, message: CHANGED });
    expect(await undoFileClosure(sqlOf(app), { customerId, documentId: doc, closureId, reviewer: BEN })).toEqual({ ok: true });
    const after = await failureOf(doc);
    expect(after).toMatchObject({ runId: failure.runId, reason: "The worker stopped during its last try.", retry: true, exhausted: true });
    expect((await owner.query(`SELECT count(*)::int AS n FROM "ProcessingRun" WHERE document_id = $1`, [doc])).rows[0]).toEqual({ n: 1 });
    expect(await claimNext(pool, LEASE)).toBeNull();
    expect(await one(`SELECT file_read_state($1::uuid)`, doc)).toBe("failed");
    const undone = await owner.query(`SELECT undone_by_sub, undone_by_name, undone_at IS NOT NULL AS undone FROM "FileClosure" WHERE id = $1`, [closureId]);
    expect(undone.rows).toEqual([{ undone_by_sub: "sub-ben", undone_by_name: "Ben", undone: true }]);
    expect(await undoFileClosure(sqlOf(app), { customerId, documentId: doc, closureId, reviewer: ADA })).toEqual({ ok: false, message: "This file is not closed." });
    // Read again works from the state the page shows now.
    expect(await readAgain(sqlOf(app), { customerId, runId: after.runId, stamp: after.stamp, reviewer: ADA })).toMatchObject({ ok: true });
    expect(await claimNext(pool, LEASE)).toMatchObject({ id: failure.runId, attempts: 1 });
  });

  it("treats a retry after close and undo as a normal read: being read, lease kept, and the invoice stored", async () => {
    const doc = await upload("crashed.pdf");
    const runId = await crashCloseUndoRetry(doc);
    // Queued.
    expect(await statusOf(doc)).toEqual({ kind: "reading", failedTries: 0 });
    expect(await one(`SELECT file_read_state($1::uuid)`, doc)).toBe("reading");
    const queuedStamp = await stampOf(runId);
    expect(await readAgain(sqlOf(app), { customerId, runId, stamp: queuedStamp, reviewer: BEN })).toEqual({ ok: false, message: READ_AGAIN_BUSY });

    // Being read, under a live lease.
    const claimed = await claimNext(pool, LEASE);
    if (claimed?.kind !== "extract") throw new Error("not claimed");
    expect(claimed).toMatchObject({ id: runId, attempts: 1 });
    expect(await statusOf(doc)).toEqual({ kind: "reading", failedTries: 0 });
    expect(await one(`SELECT file_read_state($1::uuid)`, doc)).toBe("reading");
    // A second Read again, even with the run's current stamp, does not take the lease from the worker. Nor does closing.
    const lease = () => owner.query(`SELECT lease_token, leased_at, attempts, finished_at FROM "ProcessingRun" WHERE id = $1`, [runId]).then((result) => result.rows);
    const held = await lease();
    expect(held).toMatchObject([{ lease_token: claimed.leaseToken, attempts: 1, finished_at: null }]);
    expect(await readAgain(sqlOf(app), { customerId, runId, stamp: await stampOf(runId), reviewer: BEN })).toEqual({ ok: false, message: READ_AGAIN_BUSY });
    expect(await closeFile(sqlOf(app), notAudited(doc))).toEqual({ ok: false, message: "This file is still being read. Wait for the read to finish." });
    expect(await lease()).toEqual(held);

    // The worker finishes under that lease and its invoice is stored.
    await finishRun(pool, claimed, readOf("clean"));
    const stored = await owner.query(`SELECT r.finished_at IS NOT NULL AS ended, r.lease_token, i.document_id FROM "ProcessingRun" r JOIN "Invoice" i ON i.id = r.invoice_id WHERE r.id = $1`, [runId]);
    expect(stored.rows).toEqual([{ ended: true, lease_token: null, document_id: doc }]);
    expect(await statusOf(doc)).toBeUndefined();
    expect(await one(`SELECT file_read_state($1::uuid)`, doc)).toBe("invoice");
  });

  it("shows a retry's own failure after close and undo, not the earlier crash", async () => {
    const locked = await upload("locked.pdf");
    await crashCloseUndoRetry(locked);
    await work({ pages: [{ page: 1, status: "failed", reason: "encrypted", ungrounded: [] }] });
    expect(await statusOf(locked)).toEqual({ kind: "reading", failedTries: 1 });
    await work({ pages: [{ page: 1, status: "failed", reason: "encrypted", ungrounded: [] }] });
    await work({ pages: [{ page: 1, status: "failed", reason: "encrypted", ungrounded: [] }] });
    const failure = await failureOf(locked);
    expect(failure).toMatchObject({ retry: false, exhausted: false });
    expect(failure.reason).toMatch(/password/i);
    expect(await one(`SELECT file_read_state($1::uuid)`, locked)).toBe("failed");

    // A retry that finds a scan is a scan, on both sides.
    const scan = await upload("scan.pdf");
    await crashCloseUndoRetry(scan);
    await work({ finish: "ok", pages: NO_TEXT });
    expect(await statusOf(scan)).toEqual({ kind: "manual", pageCount: 1 });
    expect(await one(`SELECT file_read_state($1::uuid)`, scan)).toBe("manual");

    // A retry that crashes too is a crash of its own: it can be closed and undone again.
    const again = await upload("again.pdf");
    const runId = await crashCloseUndoRetry(again);
    await crashOnLastTry(again);
    expect(await failureOf(again)).toMatchObject({ runId, reason: "The worker stopped during its last try." });
    const closed = await closeFile(sqlOf(app), notAudited(again));
    expect(closed).toMatchObject({ ok: true });
    expect(await undoFileClosure(sqlOf(app), { customerId, documentId: again, closureId: closed.ok ? closed.closureId : "", reviewer: ADA })).toEqual({ ok: true });
    expect(await failureOf(again)).toMatchObject({ runId, reason: "The worker stopped during its last try.", retry: true });
  });

  it("returns a crash after an earlier try with a page without text to Could not be read, never to manual entry", async () => {
    const doc = await upload("mixed.pdf");
    const mixed = [{ page: 1, status: "failed" as const, reason: "process ModelOutputError", ungrounded: [] }, ...NO_TEXT.map((page) => ({ ...page, page: 2 }))];
    await work({ pages: mixed });
    await work({ pages: mixed });
    const claimed = await crashOnLastTry(doc);
    const before = await failureOf(doc);
    expect(before.reason).toBe("The worker stopped during its last try.");
    expect(await one(`SELECT file_read_state($1::uuid)`, doc)).toBe("failed");

    const closed = await closeFile(sqlOf(app), notAudited(doc));
    expect(closed).toMatchObject({ ok: true });
    expect(await statusOf(doc)).toMatchObject({ kind: "closed", closure: { priorState: "failed" } });
    expect(await undoFileClosure(sqlOf(app), { customerId, documentId: doc, closureId: closed.ok ? closed.closureId : "", reviewer: ADA })).toEqual({ ok: true });

    // The same failure as before closing, on both sides, with the earlier tries' records kept.
    const after = await failureOf(doc);
    expect({ ...after, stamp: "" }).toEqual({ ...before, stamp: "" });
    expect(await one(`SELECT file_read_state($1::uuid)`, doc)).toBe("failed");
    expect((await owner.query(`SELECT finished_at, attempts, lease_token, leased_at, page_records FROM "ProcessingRun" WHERE document_id = $1`, [doc])).rows).toEqual([
      { finished_at: null, attempts: 3, lease_token: null, leased_at: null, page_records: mixed },
    ]);
    expect((await readManualFile(sqlOf(app), doc))?.kind).toBe("not_eligible");
    // The slow worker is still refused, and nothing reads the file until someone asks.
    await expect(finishRun(pool, claimed, readOf("missing_elements"))).rejects.toThrow("The run lease was lost.");
    expect(await claimNext(pool, LEASE)).toBeNull();
    expect(await readAgain(sqlOf(app), { customerId, runId: after.runId, stamp: after.stamp, reviewer: ADA })).toMatchObject({ ok: true });
    expect(await statusOf(doc)).toEqual({ kind: "reading", failedTries: 0 });
  });

  it("closes a scan that qualifies for manual entry, and refuses once manual entry has started", async () => {
    const doc = await upload("scan.pdf");
    await work({ finish: "ok", pages: NO_TEXT });
    const eligible = await readManualFile(sqlOf(app), doc);
    expect(eligible?.kind).toBe("eligible");
    if (eligible?.kind !== "eligible") throw new Error("not eligible");
    expect((await waiting()).find((item) => item.key === `document-${doc}`)).toMatchObject({ status: "Needs manual entry", resolveHref: `/reads/${doc}` });

    const closed = await closeFile(sqlOf(app), { ...notAudited(doc), reason: " Too faint to read. ", staffNote: "Asked the customer for a rescan." });
    expect(closed).toMatchObject({ ok: true });
    const closureId = closed.ok ? closed.closureId : "";
    expect(await statusOf(doc)).toMatchObject({ kind: "closed", closure: { outcome: "not_audited", reason: "Too faint to read.", priorState: "manual" } });
    // The manual entry page no longer offers it, and a start from a page opened earlier is refused by the database.
    expect(await readManualFile(sqlOf(app), doc)).toEqual({ kind: "not_eligible", customer: "Harbor Home Goods", fileName: "scan.pdf" });
    await expect(startManualEntry(sqlOf(app), { documentId: doc, runId: eligible.source.runId, stamp: eligible.source.stamp, header: HEADER, reviewer: ADA })).rejects.toThrow(CLOSED_INVOICE);
    expect((await owner.query(`SELECT count(*)::int AS n FROM "Invoice" WHERE document_id = $1`, [doc])).rows[0]).toEqual({ n: 0 });
    expect((await waiting()).some((item) => item.key === `document-${doc}`)).toBe(false);

    // Undo returns it to Needs manual entry, with the same source read.
    expect(await undoFileClosure(sqlOf(app), { customerId, documentId: doc, closureId, reviewer: ADA })).toEqual({ ok: true });
    expect(await statusOf(doc)).toEqual({ kind: "manual", pageCount: 1 });
    expect(await readManualFile(sqlOf(app), doc)).toEqual(eligible);
    expect(await startManualEntry(sqlOf(app), { documentId: doc, runId: eligible.source.runId, stamp: eligible.source.stamp, header: HEADER, reviewer: ADA })).toMatchObject({ ok: true });
    expect(await closeFile(sqlOf(app), notAudited(doc))).toEqual({ ok: false, message: "This file already has an invoice. It cannot be closed." });
    expect(await one(`SELECT file_read_state($1::uuid)`, doc)).toBe("invoice");
  });

  it("lets only one win when a scan is closed and its manual entry started at the same moment", async () => {
    for (let round = 0; round < 4; round += 1) {
      const doc = await upload(`scan-${round}.pdf`);
      await work({ finish: "ok", pages: NO_TEXT });
      const eligible = await readManualFile(sqlOf(app), doc);
      if (eligible?.kind !== "eligible") throw new Error("not eligible");
      const [closing, starting] = await Promise.all([
        withClient((sql) => closeFile(sql, notAudited(doc))),
        withClient((sql) => startManualEntry(sql, { documentId: doc, runId: eligible.source.runId, stamp: eligible.source.stamp, header: HEADER, reviewer: BEN }).catch((error: unknown) => ({ ok: false as const, message: error instanceof Error ? error.message : String(error) }))),
      ]);
      expect([closing.ok, starting.ok].filter(Boolean), `round ${round}`).toHaveLength(1);
      const invoices = Number((await owner.query(`SELECT count(*)::int AS n FROM "Invoice" WHERE document_id = $1`, [doc])).rows[0]?.n);
      const closures = Number((await owner.query(`SELECT count(*)::int AS n FROM "FileClosure" WHERE document_id = $1 AND undone_at IS NULL`, [doc])).rows[0]?.n);
      expect({ invoices, closures }).toEqual(closing.ok ? { invoices: 0, closures: 1 } : { invoices: 1, closures: 0 });
      if (!closing.ok) expect(closing.message).toBe("This file already has an invoice. It cannot be closed.");
      if (!starting.ok) expect([CLOSED_INVOICE, "This file is not waiting for manual entry."]).toContain(starting.message);
    }
  });

  it("takes an earlier file as the replacement, and refuses itself, a closed file, a circle and a missing confirmation", async () => {
    const earlier = await upload("earlier.pdf");
    await work(readOf("clean"));
    const a = await upload("a.pdf");
    for (let i = 0; i < 3; i += 1) await work("download");
    const b = await upload("b.pdf");
    for (let i = 0; i < 3; i += 1) await work("download");
    const stranger = await otherCustomerDocument();

    expect(await closeFile(sqlOf(app), replaced(a, []))).toEqual({ ok: false, message: "Choose at least one file that replaces this one." });
    expect(await closeFile(sqlOf(app), { ...replaced(a, [earlier]), coversAll: false })).toEqual({ ok: false, message: "Confirm that the chosen files cover everything in the original." });
    expect(await closeFile(sqlOf(app), replaced(a, [a]))).toEqual({ ok: false, message: "A file cannot replace itself." });
    expect(await closeFile(sqlOf(app), replaced(a, [stranger]))).toEqual({ ok: false, message: "That replacement file was not found." });
    expect(await closeFile(sqlOf(app), replaced(a, ["nope"]))).toEqual({ ok: false, message: "That replacement file was not found." });
    expect(await closeFile(sqlOf(app), { ...notAudited(a), replacements: [earlier] })).toEqual({ ok: false, message: "A file closed as not audited has no replacement." });
    expect(await closeFile(sqlOf(app), { ...notAudited(a), reason: "" })).toEqual({ ok: false, message: "Enter the reason the customer will see." });
    expect(await closeFile(sqlOf(app), { ...notAudited(a), reason: "x".repeat(501) })).toEqual({ ok: false, message: "Keep the reason to 500 characters." });
    expect(await closeFile(sqlOf(app), { ...notAudited(a), staffNote: "x".repeat(2001) })).toEqual({ ok: false, message: "Keep the staff note to 2,000 characters." });
    await expect(app.query(`SELECT close_file($1::uuid, $2::uuid, 'replaced', 'a reason', NULL, $3::uuid[], true, $4, $5)`, [customerId, a, [earlier], ADA.sub, ADA.name])).rejects.toThrow("A replaced file has no customer reason. Use the staff note.");
    await expect(app.query(`SELECT close_file($1::uuid, $2::uuid, 'lost', NULL, NULL, '{}', false, $3, $4)`, [customerId, a, ADA.sub, ADA.name])).rejects.toThrow("Choose Replaced or Not audited.");
    expect((await owner.query(`SELECT count(*)::int AS n FROM "FileClosure" WHERE customer_id = $1`, [customerId])).rows[0]).toEqual({ n: 0 });

    // An earlier file, already read, stands in for a: fine. The same file is sent twice and recorded once.
    const closedA = await closeFile(sqlOf(app), replaced(a, [earlier, b, earlier]));
    expect(closedA).toMatchObject({ ok: true });
    const replacements = await owner.query<{ replacement_document_id: string }>(`SELECT replacement_document_id FROM "FileReplacement" WHERE document_id = $1 ORDER BY replacement_document_id`, [a]);
    expect(replacements.rows.map((row) => row.replacement_document_id).sort()).toEqual([earlier, b].sort());
    // b cannot be replaced by a (a circle), nor by a file that is itself closed.
    expect(await closeFile(sqlOf(app), replaced(b, [a]))).toEqual({ ok: false, message: "That would make a circle: this file already stands in for the chosen one." });
    const c = await upload("c.pdf");
    for (let i = 0; i < 3; i += 1) await work("download");
    expect(await closeFile(sqlOf(app), replaced(c, [a]))).toEqual({ ok: false, message: "A replacement cannot be a file that is itself closed. Undo its closure first, or choose another file." });
    // A longer circle: c -> b, then b -> c would close the loop through a's replacements.
    expect(await closeFile(sqlOf(app), replaced(c, [b]))).toMatchObject({ ok: true });
    expect(await closeFile(sqlOf(app), replaced(b, [c]))).toEqual({ ok: false, message: "That would make a circle: this file already stands in for the chosen one." });
    // The picker on b's page offers only files that are not closed now: earlier, never a or c.
    const view = await readCloseView(sqlOf(app), b);
    expect(view).toMatchObject({ customer: "Harbor Home Goods", prospect: false, fileName: "b.pdf", status: { kind: "failed" } });
    expect(view?.candidates).toEqual([{ documentId: earlier, fileName: "earlier.pdf", receivedAt: expect.any(String), state: "In review" }]);
    expect(await readCloseView(sqlOf(app), "nope")).toBeNull();
    expect((await readCloseView(sqlOf(app), earlier))?.status).toBeNull();
  });

  it("lists closed files for the queue, the customer page and the waiting list, and keeps staff notes on staff pages only", async () => {
    const failed = await upload("failed.pdf");
    for (let i = 0; i < 3; i += 1) await work("download");
    const scan = await upload("scan.pdf");
    await work({ finish: "ok", pages: NO_TEXT });
    const fresh = await upload("fresh.pdf");
    expect((await waiting()).map((item) => item.key).sort()).toEqual([`document-${failed}`, `document-${fresh}`, `document-${scan}`].sort());

    const closedFailed = await closeFile(sqlOf(app), { ...notAudited(failed), reason: "The carrier sent a cut-off copy.", staffNote: "Secret staff note." });
    const closedScan = await closeFile(sqlOf(app), { ...replaced(scan, [fresh]), staffNote: "Another secret." });
    expect([closedFailed, closedScan]).toMatchObject([{ ok: true }, { ok: true }]);
    // Closed files no longer wait; the fresh upload still does.
    expect((await waiting()).map((item) => item.key)).toEqual([`document-${fresh}`]);
    const queue = await readQueue(sqlOf(app));
    expect(queue.failed.some((row) => row.id === failed)).toBe(false);
    expect(queue.manual.some((row) => row.id === scan)).toBe(false);
    expect(queue.closed.filter((row) => row.customerId === customerId).map((row) => [row.documentId, row.fileName, row.closure.outcome, row.closure.priorState, row.closure.reason, row.closure.staffNote]).sort()).toEqual(
      [
        [failed, "failed.pdf", "not_audited", "failed", "The carrier sent a cut-off copy.", "Secret staff note."],
        [scan, "scan.pdf", "replaced", "manual", null, "Another secret."],
      ].sort(),
    );
    const mine = await readClosedFiles(sqlOf(app), { customerId });
    expect(mine.map((row) => row.documentId).sort()).toEqual([failed, scan].sort());
    expect(mine.find((row) => row.documentId === scan)?.closure.replacements).toEqual([{ documentId: fresh, fileName: "fresh.pdf" }]);
    // The portal, the report and the audit log get the customer's reason at most, never the staff note.
    const reasons = await owner.query<{ src: string }>(`SELECT prosrc AS src FROM pg_proc WHERE proname = 'portal_upload_rows'`);
    expect(reasons.rows[0]?.src).not.toContain("staff_note");
    const scope = await owner.query<{ scope: { closed: unknown[] } }>(`SELECT report_scope($1::uuid) AS scope`, [customerId]);
    expect(scope.rows[0]?.scope.closed).toEqual(
      [
        [failed, closedFailed.ok ? closedFailed.closureId : "", "not_audited"],
        [scan, closedScan.ok ? closedScan.closureId : "", "replaced"],
      ].sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
    );
    expect(JSON.stringify((await owner.query(`SELECT payload FROM "AuditEvent" WHERE customer_id = $1`, [customerId])).rows)).not.toMatch(/Secret staff note|Another secret/);
  });

  it("keeps the closure tables append-only for the app, and lets the owner fill only the undo columns once", async () => {
    const doc = await upload("failed.pdf");
    for (let i = 0; i < 3; i += 1) await work("download");
    const other = await upload("other.pdf");
    const closed = await closeFile(sqlOf(app), replaced(doc, [other]));
    const closureId = closed.ok ? closed.closureId : "";
    await expect(app.query(`UPDATE "FileClosure" SET reason = 'x' WHERE id = $1`, [closureId])).rejects.toThrow(/permission denied/);
    await expect(app.query(`DELETE FROM "FileClosure" WHERE id = $1`, [closureId])).rejects.toThrow(/permission denied/);
    await expect(app.query(`INSERT INTO "FileClosure" (customer_id, document_id, outcome, reason, prior_state, closed_by_sub, closed_by_name, closed_event_id) SELECT customer_id, document_id, 'replaced', NULL, 'failed', 'x', 'x', closed_event_id FROM "FileClosure" WHERE id = $1`, [closureId])).rejects.toThrow(/permission denied/);
    await expect(app.query(`INSERT INTO "FileReplacement" (customer_id, closure_id, document_id, replacement_document_id) VALUES ($1, $2, $3, $3)`, [customerId, closureId, doc])).rejects.toThrow(/permission denied/);
    await expect(owner.query(`UPDATE "FileClosure" SET reason = 'x' WHERE id = $1`, [closureId])).rejects.toThrow("A file closure is kept.");
    await expect(owner.query(`DELETE FROM "FileClosure" WHERE id = $1`, [closureId])).rejects.toThrow("A file closure is kept.");
    await expect(owner.query(`DELETE FROM "FileReplacement" WHERE closure_id = $1`, [closureId])).rejects.toThrow("A file replacement is kept.");
    expect(await undoFileClosure(sqlOf(app), { customerId, documentId: doc, closureId, reviewer: ADA })).toEqual({ ok: true });
    await expect(owner.query(`UPDATE "FileClosure" SET undone_at = NULL WHERE id = $1`, [closureId])).rejects.toThrow("A file closure is kept.");
    // A second closure of the same file after the undo is its own row; only one can be live.
    expect(await closeFile(sqlOf(app), notAudited(doc))).toMatchObject({ ok: true });
    await expect(
      owner.query(`INSERT INTO "FileClosure" (customer_id, document_id, outcome, reason, prior_state, closed_by_sub, closed_by_name, closed_event_id) SELECT customer_id, document_id, outcome, reason, prior_state, closed_by_sub, closed_by_name, closed_event_id FROM "FileClosure" WHERE id = $1`, [closureId]),
    ).rejects.toThrow(/FileClosure_current_key|duplicate key/);
  });

  // ---------------------------------------------------------------------------

  async function customer(): Promise<string> {
    const configId = `closure_${randomUUID().slice(0, 8)}`;
    const row = await owner.query<{ id: string }>(`INSERT INTO "Customer" (config_id, display_name) VALUES ($1, 'Harbor Home Goods') RETURNING id`, [configId]);
    const id = row.rows[0]?.id ?? "";
    const yaml = fs.readFileSync(path.join(repoRoot, "fixtures/config/harbor_home.yaml"), "utf8").replace(/^id: harbor_home/m, `id: ${configId}`);
    const settings = await insertSettingsVersion(sqlOf(app), { customerId: id, yaml: `${yaml.trimEnd()}\naccepts_real_documents: true\nbilling_party_kinds:\n  sample_line: ocean_carrier\n`, actor: "Ada" });
    if (!settings.ok) throw new Error(JSON.stringify(settings.problems));
    return id;
  }

  async function otherCustomerDocument(): Promise<string> {
    const other = await customer();
    const hash = (randomUUID() + randomUUID()).replace(/-/g, "").slice(0, 64);
    const row = await owner.query<{ id: string }>(`INSERT INTO "Document" (customer_id, sha256, byte_size, storage_key) VALUES ($1, $2, 32, $3) RETURNING id`, [other, hash, `documents/${other}/${hash}.pdf`]);
    return row.rows[0]?.id ?? "";
  }

  /** A staff upload: the document, its extract run and the upload audit that names the file. */
  async function upload(fileName: string): Promise<string> {
    const hash = (randomUUID() + randomUUID()).replace(/-/g, "").slice(0, 64);
    const row = await owner.query<{ id: string }>(
      `INSERT INTO "Document" (customer_id, sha256, byte_size, storage_key) VALUES ($1, $2, 32, $3) RETURNING id`,
      [customerId, hash, `documents/${customerId}/${hash}.pdf`],
    );
    const id = row.rows[0]?.id ?? "";
    await owner.query(`INSERT INTO "ProcessingRun" (customer_id, document_id, kind) VALUES ($1, $2, 'extract')`, [customerId, id]);
    await owner.query(`INSERT INTO "AuditEvent" (customer_id, actor, action, payload) VALUES ($1, 'Ada', 'upload_received', $2::jsonb)`, [
      customerId,
      JSON.stringify({ document_id: id, sha256: hash, file_name: fileName }),
    ]);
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
        return { finish: "failed", modelCalled: false, modelVersion: null, promptVersion: null, schemaVersion: null, ...outcome };
      },
      finish: (claimed, result) => finishRun(pool, claimed, result),
      report: async () => "finished",
      stillLive: (id) => runCustomerLive(pool, id),
      log: () => {},
    });
    expect(done).toBe("finished");
  }

  /** The worker crashing on the last try: claimed with no tries left, then its lease long over. */
  async function crashOnLastTry(doc: string): Promise<ClaimedExtract> {
    await owner.query(`UPDATE "ProcessingRun" SET attempts = 2 WHERE document_id = $1`, [doc]);
    const claimed = await claimNext(pool, LEASE);
    if (claimed?.kind !== "extract" || claimed.documentId !== doc) throw new Error("not claimed");
    await owner.query(`UPDATE "ProcessingRun" SET leased_at = now() - interval '21 minutes' WHERE id = $1`, [claimed.id]);
    return claimed;
  }

  /** A file whose read crashed, that staff closed, reopened and asked to read again. Returns its run, queued. */
  async function crashCloseUndoRetry(doc: string): Promise<string> {
    await crashOnLastTry(doc);
    const closed = await closeFile(sqlOf(app), notAudited(doc));
    if (!closed.ok) throw new Error(closed.message);
    expect(await undoFileClosure(sqlOf(app), { customerId, documentId: doc, closureId: closed.closureId, reviewer: ADA })).toEqual({ ok: true });
    const failure = await failureOf(doc);
    expect(failure.reason).toBe("The worker stopped during its last try.");
    expect(await readAgain(sqlOf(app), { customerId, runId: failure.runId, stamp: failure.stamp, reviewer: ADA })).toEqual({ ok: true, message: READ_AGAIN_QUEUED });
    return failure.runId;
  }

  /** The stamp the pages compute for a run as it stands now (readFileStatuses). */
  const stampOf = async (runId: string) =>
    String(await one(`SELECT md5(concat_ws('|', manual_entry_run_stamp(id), leased_at::text)) FROM "ProcessingRun" WHERE id = $1::uuid`, runId));

  const notAudited = (doc: string): CloseInput => ({ customerId, documentId: doc, outcome: "not_audited", reason: "The file is unreadable.", staffNote: "", replacements: [], coversAll: false, reviewer: ADA });
  const replaced = (doc: string, replacements: string[]): CloseInput => ({ customerId, documentId: doc, outcome: "replaced", reason: "", staffNote: "", replacements, coversAll: true, reviewer: ADA });
  const waiting = () => readWaitingInvoices(sqlOf(app), customerId, () => "today");
  const statusOf = async (doc: string): Promise<ReadStatus | undefined> => (await readFileStatuses(sqlOf(app), { customerId })).get(doc);
  async function failureOf(doc: string): Promise<ReadFailure> {
    const status = await statusOf(doc);
    if (status?.kind !== "failed") throw new Error(`not failed: ${JSON.stringify(status)}`);
    return status.failure;
  }
  const one = async (text: string, id: string) => Object.values((await app.query<Record<string, unknown>>(text, [id])).rows[0] ?? {})[0];

  async function withClient<T>(run: (sql: ReviewSql) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      return await run(sqlOf(client));
    } finally {
      client.release();
    }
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
