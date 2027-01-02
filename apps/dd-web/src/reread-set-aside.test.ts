import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runReread, type RereadDb } from "../../dd-cli/src/reread-command";
import { claimNext, finishRun, requeueRun, REREAD_RUN, type ClaimedExtract } from "../../dd-worker/src/queue";
import { assembleRead } from "../../dd-worker/src/read";
import { coverageLine, parseCsv } from "../../dd-worker/src/report/model";
import { runReport } from "../../dd-worker/src/report/run";
import { pagesFromFixture, textOf } from "../../dd-worker/src/synthetic-pages";
import { appDatabaseUrl, testDatabaseUrl } from "./db/guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./db/test-role";
import { closeFile, undoFileClosure, type CloseInput } from "./file-closure";
import { enqueueReport, readExportView } from "./report/export";
import { FILE_FAILED, FILE_MANUAL, FILE_READING } from "./report/gate";
import { acknowledgePage, runReviewCommand } from "./review-actions";
import { readQueue, recordBillingParty, type ReviewSql } from "./review-data";
import { runCustomerChecks } from "./rules-run";
import { readAside, setInvoiceAside, undoInvoiceAside } from "./set-aside";
import { readWaitingInvoices } from "./waiting-invoices";
import { readFindingsBoard } from "./findings-data";
import { insertSettingsVersion } from "./settings";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(webRoot, "../..");
const ADA = { name: "Ada", sub: "sub-ada" };
const CLEAN_PDF = new Uint8Array(fs.readFileSync(path.join(repoRoot, "fixtures/synthetic/clean.pdf")));
const CHANGED = "An invoice was approved, set aside or replaced after the export was queued. Export again.";

type World = { customerId: string; version: number };

describe("re-read and set aside", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let pool: Pool;
  let seq = 0;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_reread_test";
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
    pool = new Pool({ connectionString: appDatabaseUrl(ownerUrl), max: 4 });
  }, 180_000);

  /** The customer page's Invoices tile "waiting" count, read as the page reads it. */
  async function boardWaiting(customerId: string): Promise<number | undefined> {
    const saved = process.env.DATABASE_URL;
    process.env.DATABASE_URL = appDatabaseUrl(ownerUrl);
    try {
      return (await readFindingsBoard(customerId))?.waiting;
    } finally {
      if (saved === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = saved;
    }
  }

  afterAll(async () => {
    await pool?.end();
    await app?.end();
    await owner?.end();
  });

  describe("eligibility and the dry run", () => {
    it("lists each kind of incomplete invoice, leaves ordinary review work out, and changes nothing", async () => {
      const world = await customer("dry");
      const eligible = await incomplete(world, await document(world));
      const noDocument = await incomplete(world, await document(world, false));
      const approvedOnce = await incomplete(world, await document(world));
      // Ever approved: approval history excludes it, even though the read is incomplete now.
      await owner.query(`ALTER TABLE "Invoice" DISABLE TRIGGER USER`);
      await owner.query(`UPDATE "Invoice" SET approved_revision = 0, approved_at = now(), approved_by = 'old' WHERE id = $1`, [approvedOnce]);
      await owner.query(`ALTER TABLE "Invoice" ENABLE TRIGGER USER`);
      const withFinding = await incomplete(world, await document(world));
      await insertFinding(world, withFinding);
      const aside = await incomplete(world, await document(world));
      expect(await setInvoiceAside(sqlOf(app), { invoiceId: aside, reason: "Pages are cut off", reviewer: ADA })).toEqual({ ok: true });
      const pending = await incomplete(world, await document(world));
      await queue(world, pending);
      // A complete read with ordinary blockers (pages not marked, carrier not chosen) is not eligible.
      const ordinary = await complete(world, await document(world));

      const before = await snapshot();
      const out = await cli(["--dry-run", "--customer", world.customerId]);
      expect(out.code).toBe(0);
      expect(await snapshot()).toEqual(before);

      const statuses = await statusesOf(world.customerId);
      expect(statuses.get(eligible)).toBe("eligible");
      expect(statuses.get(noDocument)).toBe("no_document");
      expect(statuses.get(approvedOnce)).toBe("history");
      expect(statuses.get(withFinding)).toBe("history");
      expect(statuses.get(aside)).toBe("set_aside");
      expect(statuses.get(pending)).toBe("pending");
      expect(statuses.has(ordinary)).toBe(false);
      expect(out.text).toContain("Dry run. Nothing was changed.");
      expect(out.text).toContain("Eligible for a re-read: 1");
      expect(out.text).toContain("Already set aside: 1");
      // Every listed invoice line carries its UUID.
      for (const id of [eligible, aside, noDocument, approvedOnce, withFinding, pending]) expect(out.text).toContain(`(${id})`);
      expect(out.text).toContain("Re-read pending or active: 1");
      expect(out.text).toContain("No source document: 1");
      expect(out.text).toContain("Excluded: approval, finding or money history: 2");
      expect(out.text).toContain("Estimated model calls: 1 (one per page)");
      expect(out.text).toContain("Retry-adjusted estimate: 2");
      expect(out.text).not.toContain("maximum");
    });

    it("queues one re-read per invoice when CLI runs and direct calls race", async () => {
      const world = await customer("race");
      const invoiceId = await incomplete(world, await document(world));
      const clients = await Promise.all([0, 1, 2].map(async () => {
        const client = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
        await client.connect();
        return client;
      }));
      const results = await Promise.all(
        clients.map((client) => cli(["--customer", world.customerId], client)),
      );
      await Promise.all(clients.map((client) => client.end()));
      expect(results.every((result) => result.code === 0)).toBe(true);
      await expect(queue(world, invoiceId)).rejects.toThrow(/cannot be re-read \(pending\)/);
      const rows = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "InvoiceReread" WHERE invoice_id = $1`, [invoiceId]);
      expect(rows.rows[0]?.n).toBe(1);
      const runs = await owner.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM "ProcessingRun" r JOIN "InvoiceReread" x ON x.run_id = r.id WHERE x.invoice_id = $1`,
        [invoiceId],
      );
      expect(runs.rows[0]?.n).toBe(1);
      // dd_app cannot write the link directly.
      await expect(app.query(`UPDATE "InvoiceReread" SET outcome = 'failed', finished_at = now() WHERE invoice_id = $1`, [invoiceId])).rejects.toThrow(/permission denied/);
    });
  });

  describe("re-read and replacement", () => {
    it("stores a new invoice as the replacement and leaves the original, its runs and its history intact", async () => {
      const world = await customer("replace");
      const documentId = await document(world);
      const original = await incomplete(world, documentId);
      await owner.query(
        `INSERT INTO "ProcessingRun" (customer_id, document_id, invoice_id, kind, finished_at, page_records)
         VALUES ($1, $2, $3, 'extract', now(), '[{"page":1,"status":"ok","ungrounded":[]}]')`,
        [world.customerId, documentId, original],
      );
      const before = await originalState(original);
      const runId = await queue(world, original);
      const claimed = await lease(runId);
      expect(claimed.rereadOf).toBe(original);
      await finishRun(pool, claimed, okRead());

      const link = await owner.query<{ outcome: string; replacement_invoice_id: string }>(
        `SELECT outcome, replacement_invoice_id FROM "InvoiceReread" WHERE run_id = $1`,
        [runId],
      );
      const replacement = link.rows[0]?.replacement_invoice_id ?? "";
      expect(link.rows[0]?.outcome).toBe("replaced");
      expect(replacement).not.toBe(original);
      expect(await originalState(original)).toEqual(before);
      const replaced = await owner.query<{ replaced: boolean; state: string; approved: boolean; incomplete: boolean; doc: string }>(
        `SELECT invoice_replaced($1) AS replaced, invoice_export_state($2, $1) AS state,
                invoice_is_approved($2, $3) AS approved, invoice_read_incomplete($3) AS incomplete,
                (SELECT document_id::text FROM "Invoice" WHERE id = $3) AS doc`,
        [original, world.customerId, replacement],
      );
      expect(replaced.rows[0]).toEqual({ replaced: true, state: "replaced", approved: false, incomplete: false, doc: documentId });
      // The replacement starts unapproved with no approval columns and fresh verification.
      const fresh = await owner.query<{ approved_revision: string | null; approved_event_id: string | null; acks: number }>(
        `SELECT approved_revision, approved_event_id,
                (SELECT count(*)::int FROM "PageAcknowledgement" WHERE invoice_id = $1) AS acks
         FROM "Invoice" WHERE id = $1`,
        [replacement],
      );
      expect(fresh.rows[0]).toEqual({ approved_revision: null, approved_event_id: null, acks: 0 });
      const run = await owner.query<{ invoice_id: string; finished: boolean }>(
        `SELECT invoice_id, finished_at IS NOT NULL AS finished FROM "ProcessingRun" WHERE id = $1`,
        [runId],
      );
      expect(run.rows[0]).toEqual({ invoice_id: replacement, finished: true });

      // A replaced invoice cannot be approved, set aside or re-read, and leaves the staff lists.
      await expect(forceApproval(original)).rejects.toThrow(/replaced by a new read/);
      await expect(setAside(original)).resolves.toEqual({ ok: false, message: "This invoice was replaced by a new read. It cannot be set aside." });
      await expect(queue(world, original)).rejects.toThrow(/cannot be re-read \(replaced\)/);
      const queueView = await readQueue(sqlOf(app));
      expect(queueView.invoices.map((row) => row.id)).not.toContain(original);
      expect(queueView.aside.find((row) => row.id === original)?.kind).toBe("replaced");
      expect(queueView.invoices.map((row) => row.id)).toContain(replacement);
      // The customer page's waiting list matches the export gate: the replacement waits, the original does not.
      const waiting = (await readWaitingInvoices(sqlOf(app), world.customerId, (iso) => iso)).map((item) => item.key);
      expect(waiting).toContain(`invoice-${replacement}`);
      expect(waiting).not.toContain(`invoice-${original}`);
      // The Invoices tile counts what the waiting list shows: the replacement, not the replaced original.
      expect(await boardWaiting(world.customerId)).toBe(waiting.filter((key) => key.startsWith("invoice-")).length);
      expect(await boardWaiting(world.customerId)).toBe(1);

      // Approve the replacement and run the checks. The original never enters the rules input,
      // so the two copies of one document cannot produce a duplicate-billing finding.
      await approve(world, replacement);
      await runCustomerChecks(sqlOf(app), world.customerId);
      const checks = await owner.query<{ ids: string[] }>(
        `SELECT page_records->'invoice_ids' AS ids FROM "ProcessingRun" WHERE customer_id = $1 AND kind = 'rules' ORDER BY finished_at DESC LIMIT 1`,
        [world.customerId],
      );
      expect(checks.rows[0]?.ids).toEqual([replacement]);
      const findings = await owner.query<{ invoice_id: string; rule: string }>(
        `SELECT invoice_id, rule FROM "Finding" WHERE customer_id = $1`,
        [world.customerId],
      );
      expect(findings.rows.filter((row) => row.invoice_id === original)).toEqual([]);
      expect(findings.rows.filter((row) => row.rule === "R5")).toEqual([]);
    });

    it("keeps a replaced original view-only, even from a tab opened before the replacement", async () => {
      const world = await customer("view-only");
      const documentId = await document(world);
      const original = await incomplete(world, documentId);
      // A tab opened before the re-read holds this revision.
      const staleRevision = Number(await revision(original));
      const lineId = required((await owner.query<{ line_id: string }>(`SELECT line_id FROM "ChargeLine" WHERE invoice_id = $1 ORDER BY line_id LIMIT 1`, [original])).rows[0]?.line_id);
      const runId = await queue(world, original);
      await finishRun(pool, await lease(runId), okRead());
      const replacement = required((await owner.query<{ id: string }>(`SELECT replacement_invoice_id AS id FROM "InvoiceReread" WHERE run_id = $1`, [runId])).rows[0]?.id);
      const before = await originalState(original);
      const viewOnly = { ok: false, message: "This invoice was replaced by a new read. It is view-only." };
      const correct = (invoiceId: string, expectedRevision: number) =>
        runReviewCommand(sqlOf(app), {
          invoiceId,
          reviewer: ADA,
          expectedRevision,
          command: { kind: "element", key: "bl_number", action: "correct", text: "BL-CHANGED", page: 1 },
        });
      // Normal path (current revision) and stale tab (revision from before the replacement).
      expect(await correct(original, Number(await revision(original)))).toEqual(viewOnly);
      expect(await correct(original, staleRevision)).toEqual(viewOnly);
      expect(
        await runReviewCommand(sqlOf(app), {
          invoiceId: original,
          reviewer: ADA,
          expectedRevision: staleRevision,
          command: { kind: "line_correct", lineId, field: "container", value: "ZZZU0000001", page: 1 },
        }),
      ).toEqual(viewOnly);
      expect(await acknowledgePage(sqlOf(app), { invoiceId: original, reviewer: ADA, page: 1 })).toEqual(viewOnly);
      // dd_app has no direct write grant; even a write that skips the review functions hits the trigger.
      await expect(owner.query(`UPDATE "ElementValue" SET text = 'x' WHERE invoice_id = $1`, [original])).rejects.toThrow(/view-only/);
      await expect(owner.query(`DELETE FROM "ElementValue" WHERE invoice_id = $1`, [original])).rejects.toThrow(/view-only/);
      await expect(owner.query(`UPDATE "ChargeLine" SET container = 'ZZZU0000001' WHERE invoice_id = $1`, [original])).rejects.toThrow(/view-only/);
      // The unguarded bodies are not callable by the app.
      await expect(
        app.query(`SELECT acknowledge_invoice_page_unguarded($1::uuid, $2::uuid, $3, 1)`, [world.customerId, original, ADA.sub]),
      ).rejects.toThrow(/permission denied/);
      expect(await originalState(original)).toEqual(before);
      // The replacement is reviewed normally.
      expect(await correct(replacement, Number(await revision(replacement)))).toEqual({ ok: true });
      expect(await acknowledgePage(sqlOf(app), { invoiceId: replacement, reviewer: ADA, page: 1 })).toEqual({ ok: true });
    });

    it("leaves the original as it was when the re-read fails, so staff can set it aside", async () => {
      const world = await customer("failed");
      const original = await incomplete(world, await document(world));
      const before = await originalState(original);
      const runId = await queue(world, original);
      await finishRun(pool, await lease(runId), {
        permanent: true,
        finish: "failed",
        pages: [{ page: 1, status: "failed", reason: "not_synthetic", ungrounded: [] }],
        modelVersion: null,
        promptVersion: null,
        schemaVersion: null,
      });
      const link = await owner.query<{ outcome: string; reason: string; replacement_invoice_id: string | null }>(
        `SELECT outcome, reason, replacement_invoice_id FROM "InvoiceReread" WHERE run_id = $1`,
        [runId],
      );
      expect(link.rows[0]).toEqual({ outcome: "failed", reason: "not_synthetic", replacement_invoice_id: null });
      expect(await originalState(original)).toEqual(before);
      expect((await statusesOf(world.customerId)).get(original)).toBe("eligible");
      const queueView = await readQueue(sqlOf(app));
      expect(queueView.invoices.find((row) => row.id === original)?.note).toBe("A re-read failed. If it still can't be read, set it aside.");
      expect(await setAside(original)).toEqual({ ok: true });
    });

    it("binds the replacement to the invoice this exact leased run stored", async () => {
      const world = await customer("tenant");
      const other = await customer("tenant-other");
      const documentId = await document(world);
      const original = await incomplete(world, documentId);
      // An existing complete invoice for the same document, stored before the re-read was queued.
      const existing = await complete(world, documentId);
      const foreign = await complete(other, await document(other));
      const runId = await queue(world, original);
      const claimed = await lease(runId);
      // dd_app cannot point the run at another invoice, nor write the link.
      for (const target of [existing, foreign, original]) {
        await expect(
          app.query(`UPDATE "ProcessingRun" SET invoice_id = $2, finished_at = now() WHERE id = $1`, [runId, target]),
        ).rejects.toThrow(/only through its replacement/);
      }
      await expect(
        app.query(`UPDATE "InvoiceReread" SET outcome = 'replaced', replacement_invoice_id = $2, finished_at = now() WHERE run_id = $1`, [runId, existing]),
      ).rejects.toThrow(/permission denied/);
      // Even a direct owner write of both rows refuses an invoice the re-read did not store.
      await expect(
        ownerTx([
          [`UPDATE "InvoiceReread" SET outcome = 'replaced', replacement_invoice_id = $2, finished_at = now() WHERE run_id = $1`, [runId, existing]],
          [`UPDATE "ProcessingRun" SET invoice_id = $2, finished_at = now(), lease_token = NULL WHERE id = $1`, [runId, existing]],
        ]),
      ).rejects.toThrow(/the invoice this re-read stored/);
      await expect(
        ownerTx([[`UPDATE "InvoiceReread" SET outcome = 'replaced', replacement_invoice_id = $2, finished_at = now() WHERE run_id = $1`, [runId, foreign]]]),
      ).rejects.toThrow(/foreign key/);
      // A lost lease is refused and stores nothing.
      await expect(finishRun(pool, { ...claimed, leaseToken: randomUUID() }, okRead())).rejects.toThrow(/lease was lost/);
      // The payload cannot redirect the new read: it is stored under the re-read's own customer and document.
      const redirected = await app.query<{ id: string }>(
        `SELECT complete_reread($1::uuid, $2::uuid, $3::jsonb, '[]'::jsonb, 'test', 'test', 'test') AS id`,
        [runId, claimed.leaseToken, JSON.stringify({ ...payloadOf(cleanRead()), customer_id: other.customerId, document_id: await document(other), extraction_record: extractionRecord() })],
      );
      const stored = required(redirected.rows[0]?.id);
      const row = await owner.query<{ customer_id: string; document_id: string; run_invoice: string; replacement: string }>(
        `SELECT i.customer_id, i.document_id, r.invoice_id AS run_invoice, x.replacement_invoice_id AS replacement
         FROM "Invoice" i, "ProcessingRun" r, "InvoiceReread" x WHERE i.id = $1 AND r.id = $2 AND x.run_id = $2`,
        [stored, runId],
      );
      expect(row.rows[0]).toEqual({ customer_id: world.customerId, document_id: documentId, run_invoice: stored, replacement: stored });
    });

    it("refuses an approved invoice as a replacement", async () => {
      const world = await customer("approved-replacement");
      const documentId = await document(world);
      const original = await incomplete(world, documentId);
      const runId = await queue(world, original);
      await lease(runId);
      // Stored after the re-read was queued and approved: still refused at commit.
      const approved = await complete(world, documentId);
      await approve(world, approved);
      await expect(
        ownerTx([
          [`UPDATE "InvoiceReread" SET outcome = 'replaced', replacement_invoice_id = $2, finished_at = now() WHERE run_id = $1`, [runId, approved]],
          [`UPDATE "ProcessingRun" SET invoice_id = $2, finished_at = now(), lease_token = NULL WHERE id = $1`, [runId, approved]],
        ]),
      ).rejects.toThrow(/new, unapproved invoice/);
      const state = await owner.query<{ outcome: string | null }>(`SELECT outcome FROM "InvoiceReread" WHERE run_id = $1`, [runId]);
      expect(state.rows[0]?.outcome).toBeNull();
    });

    it("rechecks the original when the re-read completes", async () => {
      const world = await customer("recheck");
      const documentId = await document(world);
      const original = await incomplete(world, documentId);
      const runId = await queue(world, original);
      const claimed = await lease(runId);
      // The original gains finding history while the re-read runs.
      await insertFinding(world, original);
      const before = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "Invoice" WHERE document_id = $1`, [documentId]);
      await finishRun(pool, claimed, okRead());
      const after = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "Invoice" WHERE document_id = $1`, [documentId]);
      expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
      const link = await owner.query<{ outcome: string; reason: string; finished: boolean }>(
        `SELECT x.outcome, x.reason, r.finished_at IS NOT NULL AS finished
         FROM "InvoiceReread" x JOIN "ProcessingRun" r ON r.id = x.run_id WHERE x.run_id = $1`,
        [runId],
      );
      expect(link.rows[0]).toEqual({ outcome: "failed", reason: "original_changed", finished: true });
      expect((await owner.query(`SELECT invoice_replaced($1) AS r`, [original])).rows[0]).toEqual({ r: false });
    });

    it("cannot commit a replacement without its finished run", async () => {
      const world = await customer("no-run");
      const documentId = await document(world);
      const original = await incomplete(world, documentId);
      const runId = await queue(world, original);
      await lease(runId);
      const fresh = await complete(world, documentId);
      await expect(
        ownerTx([[`UPDATE "InvoiceReread" SET outcome = 'replaced', replacement_invoice_id = $2, finished_at = now() WHERE run_id = $1`, [runId, fresh]]]),
      ).rejects.toThrow(/settled only together with its finished run/);
      // A failure cannot be recorded without finishing the run either.
      await expect(
        ownerTx([[`UPDATE "InvoiceReread" SET outcome = 'failed', reason = 'x', finished_at = now() WHERE run_id = $1`, [runId]]]),
      ).rejects.toThrow(/settled only together with its finished run/);
      const state = await owner.query<{ outcome: string | null }>(`SELECT outcome FROM "InvoiceReread" WHERE run_id = $1`, [runId]);
      expect(state.rows[0]?.outcome).toBeNull();
    });

    it("keeps a completed re-read's link and run as they are", async () => {
      const world = await customer("sealed");
      const documentId = await document(world);
      const original = await incomplete(world, documentId);
      const other = await complete(world, documentId);
      const runId = await queue(world, original);
      await finishRun(pool, await lease(runId), okRead());
      const link = await owner.query<{ replacement: string }>(`SELECT replacement_invoice_id AS replacement FROM "InvoiceReread" WHERE run_id = $1`, [runId]);
      const replacement = required(link.rows[0]?.replacement);
      const sealed = /finished re-read run cannot be changed/;
      await expect(app.query(`UPDATE "ProcessingRun" SET invoice_id = NULL WHERE id = $1`, [runId])).rejects.toThrow(sealed);
      await expect(app.query(`UPDATE "ProcessingRun" SET invoice_id = $2 WHERE id = $1`, [runId, other])).rejects.toThrow(sealed);
      await expect(
        app.query(`UPDATE "ProcessingRun" SET finished_at = NULL, attempts = 0, lease_token = NULL, page_records = NULL WHERE id = $1`, [runId]),
      ).rejects.toThrow(sealed);
      await expect(app.query(`UPDATE "InvoiceReread" SET replacement_invoice_id = $2 WHERE run_id = $1`, [runId, other])).rejects.toThrow(/permission denied/);
      await expect(
        ownerTx([[`UPDATE "InvoiceReread" SET replacement_invoice_id = $2 WHERE run_id = $1`, [runId, other]]]),
      ).rejects.toThrow(/settled only together with its finished run/);
      await expect(requeueRun(pool, runId)).rejects.toThrow(REREAD_RUN);
      const after = await owner.query<{ invoice_id: string; finished: boolean; replacement: string }>(
        `SELECT r.invoice_id, r.finished_at IS NOT NULL AS finished, x.replacement_invoice_id AS replacement
         FROM "ProcessingRun" r JOIN "InvoiceReread" x ON x.run_id = r.id WHERE r.id = $1`,
        [runId],
      );
      expect(after.rows[0]).toEqual({ invoice_id: replacement, finished: true, replacement });
    });

    it("keeps nothing from a re-read whose new read is still incomplete", async () => {
      const world = await customer("still-incomplete");
      const original = await incomplete(world, await document(world));
      const runId = await queue(world, original);
      const before = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "Invoice" WHERE customer_id = $1`, [world.customerId]);
      // A stored element row is missing: element_missing_row, a structural blocker.
      const result = okRead();
      result.read = { ...result.read, elements: result.read.elements.filter((element) => element.key !== "bl_number") };
      await finishRun(pool, await lease(runId), result);
      const after = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "Invoice" WHERE customer_id = $1`, [world.customerId]);
      expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
      const link = await owner.query<{ outcome: string; reason: string }>(`SELECT outcome, reason FROM "InvoiceReread" WHERE run_id = $1`, [runId]);
      expect(link.rows[0]).toEqual({ outcome: "failed", reason: "reread_incomplete" });
    });

    it("moves a re-read whose final attempt crashed to failed instead of leaving it pending", async () => {
      const world = await customer("crash");
      const original = await incomplete(world, await document(world));
      const runId = await queue(world, original);
      await owner.query(
        `UPDATE "ProcessingRun" SET attempts = 3, lease_token = $2, leased_at = now() - interval '1 hour' WHERE id = $1`,
        [runId, randomUUID()],
      );
      await claimNext(pool, 900);
      const state = await owner.query<{ outcome: string; reason: string; finished: boolean }>(
        `SELECT x.outcome, x.reason, r.finished_at IS NOT NULL AS finished
         FROM "InvoiceReread" x JOIN "ProcessingRun" r ON r.id = x.run_id WHERE x.run_id = $1`,
        [runId],
      );
      expect(state.rows[0]).toEqual({ outcome: "failed", reason: "worker_stopped", finished: true });
      expect((await statusesOf(world.customerId)).get(original)).toBe("eligible");
    });

    it("alternates re-reads and normal work when both are waiting", async () => {
      await owner.query(`UPDATE "ProcessingRun" SET finished_at = now() WHERE finished_at IS NULL`);
      await owner.query(`UPDATE "InvoiceReread" SET outcome = 'failed', reason = 'test', finished_at = now() WHERE outcome IS NULL`);
      const world = await customer("fair");
      const normal: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        const documentId = await document(world);
        const run = await owner.query<{ id: string }>(
          `INSERT INTO "ProcessingRun" (customer_id, document_id, kind, started_at) VALUES ($1, $2, 'extract', now() - interval '1 day') RETURNING id`,
          [world.customerId, documentId],
        );
        normal.push(run.rows[0]?.id ?? "");
      }
      const rereads: string[] = [];
      for (let index = 0; index < 2; index += 1) rereads.push(await queue(world, await incomplete(world, await document(world))));
      const order: string[] = [];
      let prefer: "normal" | "reread" = "normal";
      for (let index = 0; index < 5; index += 1) {
        const claimed = await claimNext(pool, 900, prefer);
        if (claimed === null) break;
        const reread = claimed.kind === "extract" && claimed.rereadOf !== null;
        order.push(reread ? "reread" : "normal");
        prefer = reread ? "normal" : "reread";
      }
      expect(order).toEqual(["normal", "reread", "normal", "reread", "normal"]);
      await owner.query(`UPDATE "ProcessingRun" SET finished_at = now() WHERE id = ANY($1::uuid[])`, [[...normal, ...rereads]]);
      await owner.query(`UPDATE "InvoiceReread" SET outcome = 'failed', reason = 'test', finished_at = now() WHERE outcome IS NULL`);
    });
  });

  describe("set aside", () => {
    it("needs a reason and a staff actor, is audited, blocks approval and re-read, and can be undone", async () => {
      const world = await customer("aside");
      const invoiceId = await incomplete(world, await document(world));
      expect(await setInvoiceAside(sqlOf(app), { invoiceId, reason: "   ", reviewer: ADA })).toEqual({
        ok: false,
        message: "Enter a reason for setting this invoice aside.",
      });
      await expect(app.query(`SELECT set_invoice_aside($1, $2, '', $3, $4)`, [world.customerId, invoiceId, ADA.sub, ADA.name])).rejects.toThrow(/Enter a reason/);
      await expect(app.query(`SELECT set_invoice_aside($1, $2, $3, $4, $5)`, [world.customerId, invoiceId, "x".repeat(501), ADA.sub, ADA.name])).rejects.toThrow(/500 characters/);
      await expect(app.query(`SELECT set_invoice_aside($1, $2, 'r', '', '')`, [world.customerId, invoiceId])).rejects.toThrow(/needs a name/);
      const other = await customer("aside-other");
      await expect(app.query(`SELECT set_invoice_aside($1, $2, 'r', $3, $4)`, [other.customerId, invoiceId, ADA.sub, ADA.name])).rejects.toThrow(/not found/);
      await expect(app.query(`INSERT INTO "InvoiceSetAside" (customer_id, invoice_id, reason, set_by_sub, set_by_name, set_event_id) VALUES ($1, $2, 'r', 's', 'n', gen_random_uuid())`, [world.customerId, invoiceId])).rejects.toThrow(/permission denied/);

      expect(await setAside(invoiceId, "Scanned upside down")).toEqual({ ok: true });
      expect(await setAside(invoiceId)).toEqual({ ok: false, message: "This invoice is already set aside." });
      await expect(forceApproval(invoiceId)).rejects.toThrow(/set aside/);
      await expect(queue(world, invoiceId)).rejects.toThrow(/cannot be re-read \(set_aside\)/);
      const queueView = await readQueue(sqlOf(app));
      expect(queueView.aside.find((row) => row.id === invoiceId)).toMatchObject({ kind: "set_aside", reason: "Scanned upside down" });
      expect(queueView.invoices.map((row) => row.id)).not.toContain(invoiceId);

      expect(await undo(invoiceId)).toEqual({ ok: true });
      const kept = await owner.query<{ reason: string; undone: boolean }>(
        `SELECT reason, undone_at IS NOT NULL AS undone FROM "InvoiceSetAside" WHERE invoice_id = $1`,
        [invoiceId],
      );
      expect(kept.rows).toEqual([{ reason: "Scanned upside down", undone: true }]);
      await expect(owner.query(`UPDATE "InvoiceSetAside" SET reason = 'changed' WHERE invoice_id = $1`, [invoiceId])).rejects.toThrow(/is kept/);
      const audit = await owner.query<{ action: string; actor: string }>(
        `SELECT action, actor FROM "AuditEvent" WHERE customer_id = $1 AND action LIKE 'invoice_set_aside%' ORDER BY at, id`,
        [world.customerId],
      );
      expect(audit.rows).toEqual([
        { action: "invoice_set_aside", actor: "Ada" },
        { action: "invoice_set_aside_undone", actor: "Ada" },
      ]);
      // Undone, it can be re-read again.
      await queue(world, invoiceId);
    });

    it("is refused during an active re-read, for a complete read, and for an invoice with history", async () => {
      const world = await customer("aside-refused");
      const reading = await incomplete(world, await document(world));
      await queue(world, reading);
      expect(await setAside(reading)).toEqual({ ok: false, message: "A re-read of this invoice is still running. Wait for it to finish." });
      const readable = await complete(world, await document(world));
      expect(await setAside(readable)).toEqual({ ok: false, message: "Only an invoice whose stored read is incomplete can be set aside." });
      const withHistory = await incomplete(world, await document(world));
      await insertFinding(world, withHistory);
      expect(await setAside(withHistory)).toEqual({
        ok: false,
        message: "This invoice has approval, finding or money history. It cannot be set aside.",
      });
    });
  });

  describe("export gate and report", () => {
    it("passes with a set-aside invoice, lists it as Not audited, and blocks for an ordinary unapproved invoice", async () => {
      const world = await customer("export");
      const approved = await complete(world, await document(world));
      await approve(world, approved);
      const unreadable = await incomplete(world, await document(world));
      await runCustomerChecks(sqlOf(app), world.customerId);
      expect((await readExportView(sqlOf(app), world.customerId)).reason).toBe("An invoice is not approved.");
      expect(await setAside(unreadable, "=HYPERLINK(\"http://x\")")).toEqual({ ok: true });
      expect(await readExportView(sqlOf(app), world.customerId)).toMatchObject({ phase: "ready", reason: null });
      // The customer page's waiting list matches the gate: a set-aside invoice no longer waits.
      expect((await readWaitingInvoices(sqlOf(app), world.customerId, (iso) => iso)).map((item) => item.key)).not.toContain(`invoice-${unreadable}`);
      // The Invoices tile agrees: one approved, none waiting.
      expect(await boardWaiting(world.customerId)).toBe(0);

      // A replacement awaiting approval blocks, the same as any unapproved invoice.
      const ordinary = await complete(world, await document(world), "arithmetic");
      expect((await readExportView(sqlOf(app), world.customerId)).reason).toBe("An invoice is not approved.");
      await approve(world, ordinary);
      await runCustomerChecks(sqlOf(app), world.customerId);
      expect(await readExportView(sqlOf(app), world.customerId)).toMatchObject({ phase: "ready", reason: null });

      const puts = await exportReport(world);
      expect(puts.failed).toBeNull();
      const issued = await owner.query<{ not_audited: unknown }>(`SELECT not_audited FROM "ReportExport" WHERE customer_id = $1`, [world.customerId]);
      expect(issued.rows[0]?.not_audited).toEqual([
        expect.objectContaining({ invoice_id: unreadable, invoice_number: await numberOf(unreadable), reason: "=HYPERLINK(\"http://x\")" }),
      ]);
      const lines = puts.csv.trim().split("\n");
      const header = parseCsv(puts.csv)[1] ?? [];
      expect(header.at(-1)).toBe("note");
      const row = lines.find((line) => line.includes("Not audited")) ?? "";
      // An audited invoice in this report prints the same number, so the row names its company too.
      expect(row).toBe(`${await numberOf(unreadable)},Sample Line Logistics,,Not audited,,,,,,,"Reason recorded: =HYPERLINK(""http://x"")"`);
      // The set-aside invoice's PDF was never downloaded.
      expect(puts.downloads).toEqual(2);
    });

    it("blocks on a checks run saved before per-check results were stored, until checks run again", async () => {
      const world = await customer("no-outcomes");
      const approved = await complete(world, await document(world));
      await approve(world, approved);
      await runCustomerChecks(sqlOf(app), world.customerId);
      expect(await readExportView(sqlOf(app), world.customerId)).toMatchObject({ phase: "ready", reason: null });
      // An older run: per-invoice amounts and notes, no outcomes.
      await owner.query(`UPDATE "ProcessingRun" SET page_records = page_records - 'outcomes' WHERE customer_id = $1 AND kind = 'rules'`, [world.customerId]);
      expect(await readExportView(sqlOf(app), world.customerId)).toMatchObject({
        phase: "blocked",
        reason: "The latest checks run has no per-check results. Run checks again.",
      });
      expect(await enqueueReport(sqlOf(app), { customerId: world.customerId, actor: "Ada" })).toEqual({
        ok: false,
        reason: "The latest checks run has no per-check results. Run checks again.",
      });
      await runCustomerChecks(sqlOf(app), world.customerId);
      expect(await readExportView(sqlOf(app), world.customerId)).toMatchObject({ phase: "ready", reason: null });
    });

    it("still blocks when every invoice is set aside", async () => {
      const world = await customer("all-aside");
      const unreadable = await incomplete(world, await document(world));
      expect(await setAside(unreadable)).toEqual({ ok: true });
      // With nothing approved the checks cannot succeed either; the gate unit test covers the sentence.
      await runCustomerChecks(sqlOf(app), world.customerId);
      const view = await readExportView(sqlOf(app), world.customerId);
      expect(view.phase).toBe("blocked");
      expect(view.reason).not.toBeNull();
    });

    it("undoes only the set-aside decision the reviewer saw", async () => {
      const world = await customer("aside-undo-id");
      const invoiceId = await incomplete(world, await document(world));
      expect(await setAside(invoiceId, "Reason A")).toEqual({ ok: true });
      const decisionA = await activeAside(invoiceId);
      // A second tab opened now holds decision A.
      expect(await undoInvoiceAside(sqlOf(app), { invoiceId, decisionId: decisionA, reviewer: ADA })).toEqual({ ok: true });
      expect(await setAside(invoiceId, "Reason B")).toEqual({ ok: true });
      const decisionB = await activeAside(invoiceId);
      expect(decisionB).not.toBe(decisionA);
      const changed = { ok: false, message: "This changed since you opened it. Reload." };
      // The stale tab undoes with A's id: refused, and B stays.
      expect(await undoInvoiceAside(sqlOf(app), { invoiceId, decisionId: decisionA, reviewer: ADA })).toEqual(changed);
      await expect(
        app.query(`SELECT undo_invoice_aside($1::uuid, $2::uuid, $3::uuid, $4, $5)`, [world.customerId, invoiceId, decisionA, ADA.sub, ADA.name]),
      ).rejects.toThrow(/changed since you opened it/);
      expect(await undoInvoiceAside(sqlOf(app), { invoiceId, decisionId: "not-a-uuid", reviewer: ADA })).toEqual(changed);
      const rows = await owner.query<{ id: string; reason: string; undone: boolean }>(
        `SELECT id, reason, undone_at IS NOT NULL AS undone FROM "InvoiceSetAside" WHERE invoice_id = $1 ORDER BY set_at`,
        [invoiceId],
      );
      expect(rows.rows).toEqual([
        { id: decisionA, reason: "Reason A", undone: true },
        { id: decisionB, reason: "Reason B", undone: false },
      ]);
      const undoneEvents = await owner.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM "AuditEvent" WHERE action = 'invoice_set_aside_undone' AND payload->>'invoice_id' = $1`,
        [invoiceId],
      );
      expect(undoneEvents.rows[0]?.n).toBe(1);
      expect((await readAside(sqlOf(app), invoiceId))?.setAside).toMatchObject({ id: decisionB, reason: "Reason B" });
      // B's own id undoes it.
      expect(await undoInvoiceAside(sqlOf(app), { invoiceId, decisionId: decisionB, reviewer: ADA })).toEqual({ ok: true });
    });

    it("refuses a queued report when a set-aside decision is undone or changes during preparation, but not for a new upload", async () => {
      const world = await customer("consistency");
      const approved = await complete(world, await document(world));
      await approve(world, approved);
      const unreadable = await incomplete(world, await document(world));
      expect(await setAside(unreadable)).toEqual({ ok: true });
      await runCustomerChecks(sqlOf(app), world.customerId);

      // Undone after queueing: refused.
      const undone = await exportReport(world, async () => {
        await undo(unreadable);
      }, "queued");
      expect(undone.failed).toBe(CHANGED);

      // Undone and set aside again after queueing, same invoice, before issuance: a new decision, refused.
      expect(await setAside(unreadable, "First reason")).toEqual({ ok: true });
      const reset = await exportReport(world, async () => {
        await undo(unreadable);
        expect(await setAside(unreadable, "First reason")).toEqual({ ok: true });
      }, "queued");
      expect(reset.failed).toBe(CHANGED);
      await undo(unreadable);

      // Changed while the report is being prepared (undone and set aside again: a new decision): refused.
      expect(await setAside(unreadable, "Second reason")).toEqual({ ok: true });
      const during = await exportReport(world, async () => {
        await undo(unreadable);
        expect(await setAside(unreadable, "Third reason")).toEqual({ ok: true });
      }, "preparing");
      expect(during.failed).toBe(CHANGED);

      // A new upload and a new unapproved invoice after queueing do not refuse the build.
      const upload = await exportReport(world, async () => {
        await document(world);
        await complete(world, await document(world));
      }, "queued");
      expect(upload.failed).toBeNull();
      // The report states the queue time, in Eastern time, from the report run's started_at.
      expect(parseCsv(upload.csv)[0]).toEqual([coverageLine(upload.queuedAt)]);
      expect(coverageLine(upload.queuedAt)).toMatch(/^Covers invoices approved as of [A-Z][a-z]+ \d{1,2}, \d{4}, \d{1,2}:\d{2} [AP]M ET\. Invoices received after that will be in a later report\.$/);
      const issuedRow = async () =>
        (await owner.query<{ reasons: string[]; csv_sha256: string; pdf_sha256: string; n: number }>(
          `SELECT array_agg(item->>'reason') AS reasons, min(e.csv_sha256) AS csv_sha256, min(e.pdf_sha256) AS pdf_sha256, count(DISTINCT e.id)::int AS n
           FROM "ReportExport" e, jsonb_array_elements(e.not_audited) item WHERE e.customer_id = $1`,
          [world.customerId],
        )).rows[0];
      const issued = await issuedRow();
      expect(issued?.reasons).toEqual(["Third reason"]);
      expect(issued?.n).toBe(1);

      // A later undo does not change the issued report: its Not audited list and file hashes stay.
      await undo(unreadable);
      expect(await issuedRow()).toEqual(issued);
      await expect(
        app.query(`UPDATE "ReportExport" SET not_audited = '[]' WHERE customer_id = $1`, [world.customerId]),
      ).rejects.toThrow(/permission denied/);
    });
  });

  describe("closed files and the report", () => {
    it("takes a split replacement: the original stops blocking, each new file blocks until resolved, and one that fails is listed", async () => {
      const world = await customer("split");
      const approved = await complete(world, await document(world));
      await approve(world, approved);
      await runCustomerChecks(sqlOf(app), world.customerId);
      const original = await named(world, "SL-100.pdf");
      await failedRun(world, original);
      expect((await readExportView(sqlOf(app), world.customerId)).reason).toBe(FILE_FAILED);
      // Staff split the original into two new uploads, still being read.
      const partOne = await named(world, "SL-100-part-1.pdf");
      const partTwo = await named(world, "SL-100-part-2.pdf");
      await readingRun(world, partOne);
      await readingRun(world, partTwo);
      expect(await close(replaced(world, original, [partOne, partTwo]))).toMatchObject({ ok: true });
      expect(await readExportView(sqlOf(app), world.customerId)).toMatchObject({ phase: "blocked", reason: FILE_READING });
      // The customer page's waiting list agrees: the parts wait, the original does not.
      const waiting = (await readWaitingInvoices(sqlOf(app), world.customerId, (iso) => iso)).map((item) => item.key);
      expect(waiting).toEqual(expect.arrayContaining([`document-${partOne}`, `document-${partTwo}`]));
      expect(waiting).not.toContain(`document-${original}`);
      // Part one reads and is approved; part two fails on every try.
      await finishReading(partOne, await complete(world, partOne, "arithmetic"));
      await approve(world, (await owner.query<{ id: string }>(`SELECT id FROM "Invoice" WHERE document_id = $1`, [partOne])).rows[0]?.id ?? "");
      await failReading(partTwo);
      await runCustomerChecks(sqlOf(app), world.customerId);
      expect((await readExportView(sqlOf(app), world.customerId)).reason).toBe(FILE_FAILED);
      // A scan among them says so, ahead of a file still being read.
      const scan = await named(world, "scan.pdf");
      await manualRun(world, scan);
      expect((await readExportView(sqlOf(app), world.customerId)).reason).toBe(FILE_FAILED);
      expect(await close(notAudited(world, partTwo, "Page 2 of the split is blank.", "Staff: the customer's scanner skipped it."))).toMatchObject({ ok: true });
      expect((await readExportView(sqlOf(app), world.customerId)).reason).toBe(FILE_MANUAL);
      expect(await close(notAudited(world, scan, "Too faint to read."))).toMatchObject({ ok: true });
      expect(await readExportView(sqlOf(app), world.customerId)).toMatchObject({ phase: "ready", reason: null });

      const puts = await exportReport(world);
      expect(puts.failed).toBeNull();
      const issued = await owner.query<{ not_audited: Record<string, unknown>[] }>(`SELECT not_audited FROM "ReportExport" WHERE customer_id = $1`, [world.customerId]);
      expect(issued.rows[0]?.not_audited).toEqual([
        { document_id: partTwo, closure_id: expect.any(String), file_name: "SL-100-part-2.pdf", reason: "Page 2 of the split is blank." },
        { document_id: scan, closure_id: expect.any(String), file_name: "scan.pdf", reason: "Too faint to read." },
      ]);
      // The CSV names each file (by name, as the report sorts them) and records the customer's reason; the replaced
      // original and the staff note are nowhere.
      const rows = parseCsv(puts.csv);
      const listed = rows.filter((row) => row[3] === "Not audited");
      expect(listed.map((row) => [row[0], row.at(-1)])).toEqual([
        ["File: scan.pdf", "Reason recorded: Too faint to read."],
        ["File: SL-100-part-2.pdf", "Reason recorded: Page 2 of the split is blank."],
      ]);
      expect(listed.every((row) => row.slice(1, 3).concat(row.slice(4, 10)).every((cell) => cell === ""))).toBe(true);
      expect(puts.csv).not.toMatch(/SL-100\.pdf|scanner skipped/);
      expect(JSON.stringify(issued.rows)).not.toContain("scanner skipped");
      // Only the approved invoices' PDFs were downloaded.
      expect(puts.downloads).toBe(2);
    });

    it("reports a held amount and a file closed as not audited together, from the queue to the CSV", async () => {
      const world = await customer("held-and-closed");
      // The line amounts are wrong (R4), and the printed total is below them, so no amount can be proven.
      const invoiceId = await complete(world, await document(world), "arithmetic", "100.00");
      await approve(world, invoiceId);
      const file = await named(world, "scan.pdf");
      await failedRun(world, file);
      expect(await close(notAudited(world, file, "Too faint to read.", "Staff: ask again in March."))).toMatchObject({ ok: true });
      await runCustomerChecks(sqlOf(app), world.customerId);
      const puts = await exportReport(world);
      expect(puts.failed).toBeNull();
      const [, header, ...rows] = parseCsv(puts.csv);
      expect(rows.every((row) => row.length === header?.length)).toBe(true);
      expect(rows.map((row) => [row[0], row[3], row[7], row[8]])).toEqual([
        [await numberOf(invoiceId), "Amount held", "", ""],
        ["File: scan.pdf", "Not audited", "", ""],
      ]);
      expect(rows[0]?.at(-1)).toContain("The printed total, 100.00 USD, is below the printed lines");
      expect(rows[1]?.at(-1)).toBe("Reason recorded: Too faint to read.");
      expect(puts.csv).not.toContain("ask again");
    });

    it("refuses a queued report when a file is undone or closed while it is built, and a report queued before closures existed", async () => {
      const world = await customer("file-consistency");
      const approved = await complete(world, await document(world));
      await approve(world, approved);
      const file = await named(world, "SL-200.pdf");
      await failedRun(world, file);
      expect(await close(notAudited(world, file, "First reason"))).toMatchObject({ ok: true });
      await runCustomerChecks(sqlOf(app), world.customerId);

      // Undone after queueing: refused, and the gate blocks again until the file is resolved.
      const undone = await exportReport(world, async () => {
        expect(await undoClosure(world, file)).toEqual({ ok: true });
      }, "queued");
      expect(undone.failed).toBe(CHANGED);
      expect((await readExportView(sqlOf(app), world.customerId)).reason).toBe(FILE_FAILED);
      expect(await enqueueReport(sqlOf(app), { customerId: world.customerId, actor: "Ada" })).toEqual({ ok: false, reason: FILE_FAILED });
      // Undone and closed again while the report is being prepared: a new decision, refused.
      expect(await close(notAudited(world, file, "Second reason"))).toMatchObject({ ok: true });
      const during = await exportReport(world, async () => {
        expect(await undoClosure(world, file)).toEqual({ ok: true });
        expect(await close(notAudited(world, file, "Third reason"))).toMatchObject({ ok: true });
      }, "preparing");
      expect(during.failed).toBe(CHANGED);
      // A file closed after queueing (a new upload that failed, then closed): refused too, since a closure is part of the scope.
      const closedLate = await exportReport(world, async () => {
        const late = await named(world, "SL-201.pdf");
        await failedRun(world, late);
        expect(await close(notAudited(world, late, "Late reason"))).toMatchObject({ ok: true });
      }, "queued");
      expect(closedLate.failed).toBe(CHANGED);
      // A report queued before this migration carries a scope with no closures: refused once; Export again works.
      const stale = await exportReport(world, async () => {
        await owner.query(
          `UPDATE "ProcessingRun" SET page_records = jsonb_set(page_records, '{scope}', (page_records->'scope') - 'closed')
           WHERE customer_id = $1 AND kind = 'report' AND finished_at IS NULL`,
          [world.customerId],
        );
      }, "queued");
      expect(stale.failed).toBe(CHANGED);
      const fresh = await exportReport(world);
      expect(fresh.failed).toBeNull();
      expect((await owner.query<{ reasons: string[] }>(`SELECT array_agg(item->>'reason' ORDER BY item->>'reason') AS reasons FROM "ReportExport" e, jsonb_array_elements(e.not_audited) item WHERE e.customer_id = $1`, [world.customerId])).rows[0]?.reasons).toEqual(["Late reason", "Third reason"]);
    });

    it("still blocks when every file is closed and no invoice is approved", async () => {
      const world = await customer("all-closed");
      const file = await named(world, "only.pdf");
      await failedRun(world, file);
      expect(await close(notAudited(world, file, "Unreadable"))).toMatchObject({ ok: true });
      await runCustomerChecks(sqlOf(app), world.customerId);
      const view = await readExportView(sqlOf(app), world.customerId);
      expect(view.phase).toBe("blocked");
      expect(view.reason).not.toBeNull();
      expect(view.reason).not.toBe(FILE_FAILED);
      expect(await enqueueReport(sqlOf(app), { customerId: world.customerId, actor: "Ada" })).toMatchObject({ ok: false });
    });

    it("lists a file uploaded twice once, under its first name, and an undo after issuance changes nothing issued", async () => {
      const world = await customer("duplicate");
      const approved = await complete(world, await document(world));
      await approve(world, approved);
      // The same bytes uploaded twice are one stored document with two upload records.
      const file = await named(world, "SL-300.pdf");
      await owner.query(`INSERT INTO "AuditEvent" (customer_id, actor, action, payload) VALUES ($1, 'Ada', 'upload_received', $2::jsonb)`, [
        world.customerId,
        JSON.stringify({ document_id: file, sha256: "dup", file_name: "SL-300 (1).pdf" }),
      ]);
      await failedRun(world, file);
      expect(await close(notAudited(world, file, "Blank pages"))).toMatchObject({ ok: true });
      await runCustomerChecks(sqlOf(app), world.customerId);
      const puts = await exportReport(world);
      expect(puts.failed).toBeNull();
      const listed = parseCsv(puts.csv).filter((row) => row[3] === "Not audited");
      expect(listed.map((row) => row[0])).toEqual(["File: SL-300.pdf"]);
      const issuedRow = async () =>
        (await owner.query(`SELECT not_audited, csv_sha256, pdf_sha256 FROM "ReportExport" WHERE customer_id = $1`, [world.customerId])).rows;
      const issued = await issuedRow();
      expect(issued).toHaveLength(1);
      expect(issued[0]?.not_audited).toEqual([{ document_id: file, closure_id: expect.any(String), file_name: "SL-300.pdf", reason: "Blank pages" }]);

      // Undo after the report was issued: the issued record stays, and new reports are blocked until the file is resolved.
      expect(await undoClosure(world, file)).toEqual({ ok: true });
      expect(await issuedRow()).toEqual(issued);
      expect((await readExportView(sqlOf(app), world.customerId)).reason).toBe(FILE_FAILED);
      expect(await close(notAudited(world, file, "Blank pages, confirmed"))).toMatchObject({ ok: true });
      expect(await readExportView(sqlOf(app), world.customerId)).toMatchObject({ phase: "ready", reason: null });
      expect(await issuedRow()).toEqual(issued);
    });
  });

  // ---------------------------------------------------------------------------

  /** A stored file with the name staff uploaded it under. */
  async function named(world: World, fileName: string): Promise<string> {
    const id = await document(world);
    await owner.query(`INSERT INTO "AuditEvent" (customer_id, actor, action, payload) VALUES ($1, 'Ada', 'upload_received', $2::jsonb)`, [
      world.customerId,
      JSON.stringify({ document_id: id, sha256: "x", file_name: fileName }),
    ]);
    return id;
  }

  /** A read that failed on all three tries, as finishRun leaves it. */
  async function failedRun(world: World, documentId: string): Promise<void> {
    await owner.query(
      `INSERT INTO "ProcessingRun" (customer_id, document_id, kind, finished_at, attempts, page_records)
       VALUES ($1, $2, 'extract', now(), 3, '[{"page":1,"status":"failed","reason":"download Error 503","ungrounded":[]}]')`,
      [world.customerId, documentId],
    );
  }

  /** A scan the worker finished without an invoice: a page with no text layer. */
  async function manualRun(world: World, documentId: string): Promise<void> {
    await owner.query(
      `INSERT INTO "ProcessingRun" (customer_id, document_id, kind, finished_at, attempts, page_records)
       VALUES ($1, $2, 'extract', now(), 1, '[{"page":1,"status":"no_text_layer","reason":"The page has no text layer.","ungrounded":[]}]')`,
      [world.customerId, documentId],
    );
  }

  /** A read the worker has not finished. */
  async function readingRun(world: World, documentId: string): Promise<void> {
    await owner.query(`INSERT INTO "ProcessingRun" (customer_id, document_id, kind, attempts) VALUES ($1, $2, 'extract', 1)`, [world.customerId, documentId]);
  }

  async function finishReading(documentId: string, invoiceId: string): Promise<void> {
    await owner.query(`UPDATE "ProcessingRun" SET finished_at = now(), invoice_id = $2, page_records = '[{"page":1,"status":"ok"}]' WHERE document_id = $1 AND finished_at IS NULL`, [documentId, invoiceId]);
  }

  async function failReading(documentId: string): Promise<void> {
    await owner.query(
      `UPDATE "ProcessingRun" SET finished_at = now(), attempts = 3, page_records = '[{"page":1,"status":"failed","reason":"download Error 503","ungrounded":[]}]' WHERE document_id = $1 AND finished_at IS NULL`,
      [documentId],
    );
  }

  const notAudited = (world: World, documentId: string, reason: string, staffNote = ""): CloseInput => ({
    customerId: world.customerId, documentId, outcome: "not_audited", reason, staffNote, replacements: [], coversAll: false, reviewer: ADA,
  });
  const replaced = (world: World, documentId: string, replacements: string[]): CloseInput => ({
    customerId: world.customerId, documentId, outcome: "replaced", reason: "", staffNote: "", replacements, coversAll: true, reviewer: ADA,
  });
  const close = (input: CloseInput) => closeFile(sqlOf(app), input);
  async function undoClosure(world: World, documentId: string) {
    const live = await owner.query<{ id: string }>(`SELECT id FROM "FileClosure" WHERE document_id = $1 AND undone_at IS NULL`, [documentId]);
    return undoFileClosure(sqlOf(app), { customerId: world.customerId, documentId, closureId: required(live.rows[0]?.id), reviewer: ADA });
  }

  // ---------------------------------------------------------------------------

  async function customer(name: string): Promise<World> {
    seq += 1;
    const configId = `reread_${seq}`;
    const row = await owner.query<{ id: string }>(
      `INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`,
      [configId, `Reread ${name}`],
    );
    const customerId = required(row.rows[0]?.id);
    const settings = await insertSettingsVersion(sqlOf(app), { customerId, yaml: settingsYaml(configId), actor: "Ada" });
    if (!settings.ok) throw new Error(JSON.stringify(settings.problems));
    return { customerId, version: settings.version };
  }

  async function document(world: World, stored = true): Promise<string> {
    const hash = (randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "")).slice(0, 64);
    const row = await owner.query<{ id: string }>(
      `INSERT INTO "Document" (customer_id, sha256, byte_size, storage_key) VALUES ($1, $2, 32, $3) RETURNING id`,
      [world.customerId, hash, stored ? `documents/${world.customerId}/${hash}.pdf` : null],
    );
    return required(row.rows[0]?.id);
  }

  /** A read from before the H2a checks: no extract-v1 record. */
  async function incomplete(world: World, documentId: string): Promise<string> {
    return store(world, documentId, null);
  }

  /** With `total`, the invoice prints that total instead of the fixture's own. */
  async function complete(world: World, documentId: string, fixture = "clean", total?: string): Promise<string> {
    return store(world, documentId, extractionRecord(fixture), fixture, total);
  }

  async function store(world: World, documentId: string, extraction: unknown, fixture = "clean", total?: string): Promise<string> {
    const found = cleanRead(fixture);
    const read = total === undefined ? found : { ...found, elements: found.elements.map((item) => (item.key === "total_due" ? { ...item, text: total, value: total } : item)) };
    const row = await app.query<{ id: string }>(`SELECT store_extraction($1::jsonb) AS id`, [
      JSON.stringify({ ...payloadOf(read), customer_id: world.customerId, document_id: documentId, extraction_record: extraction }),
    ]);
    return required(row.rows[0]?.id);
  }

  async function approve(world: World, invoiceId: string): Promise<void> {
    const pages = await owner.query<{ page_count: number }>(`SELECT page_count FROM "Invoice" WHERE id = $1`, [invoiceId]);
    for (let page = 1; page <= required(pages.rows[0]?.page_count); page += 1) {
      await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, $4)`, [world.customerId, invoiceId, ADA.sub, page]);
    }
    const chosen = await recordBillingParty(sqlOf(app), {
      invoiceId,
      expectedRevision: Number(await revision(invoiceId)),
      partyId: "sample_line",
      actor: ADA.name,
      reviewerSub: ADA.sub,
      at: new Date().toISOString(),
      backfill: false,
    });
    expect(chosen).toEqual({ ok: true });
    await app.query(`SELECT approve_invoice($1::uuid, $2::uuid, $3, $4, $5::bigint, $6, $7::integer)`, [
      world.customerId,
      invoiceId,
      ADA.sub,
      ADA.name,
      await revision(invoiceId),
      "sample_line",
      world.version,
    ]);
  }

  /** Writes the approval columns directly as the owner. Only the guard trigger stands in the way. */
  async function forceApproval(invoiceId: string): Promise<void> {
    await owner.query(`UPDATE "Invoice" SET approved_revision = review_revision WHERE id = $1`, [invoiceId]);
  }

  async function revision(invoiceId: string): Promise<string> {
    const row = await owner.query<{ value: string }>(`SELECT review_revision::text AS value FROM "Invoice" WHERE id = $1`, [invoiceId]);
    return required(row.rows[0]?.value);
  }

  async function numberOf(invoiceId: string): Promise<string> {
    const row = await owner.query<{ value: string }>(`SELECT invoice_number AS value FROM "Invoice" WHERE id = $1`, [invoiceId]);
    return required(row.rows[0]?.value);
  }

  async function setAside(invoiceId: string, reason = "Cannot be read") {
    return setInvoiceAside(sqlOf(app), { invoiceId, reason, reviewer: ADA });
  }

  /** The active set-aside decision, as the review page shows it. */
  async function activeAside(invoiceId: string): Promise<string> {
    return required((await readAside(sqlOf(app), invoiceId))?.setAside?.id);
  }

  /** Undoes the decision that is active now, as a reviewer with a fresh page would. */
  async function undo(invoiceId: string) {
    return undoInvoiceAside(sqlOf(app), { invoiceId, decisionId: await activeAside(invoiceId), reviewer: ADA });
  }

  async function queue(world: World, invoiceId: string): Promise<string> {
    const row = await app.query<{ id: string }>(`SELECT queue_reread($1::uuid, $2::uuid, 'cli:test') AS id`, [world.customerId, invoiceId]);
    return required(row.rows[0]?.id);
  }

  /** Runs statements as the owner in one transaction, so deferred checks run at COMMIT. */
  async function ownerTx(statements: [string, unknown[]][]): Promise<void> {
    await owner.query("BEGIN");
    try {
      for (const [text, values] of statements) await owner.query(text, values);
      await owner.query("COMMIT");
    } catch (error) {
      await owner.query("ROLLBACK");
      throw error;
    }
  }

  /** Leases one run the way claimNext does, without racing other tests' runs. */
  async function lease(runId: string): Promise<ClaimedExtract> {
    const token = randomUUID();
    const row = await owner.query<{ customer_id: string; document_id: string; attempts: number; storage_key: string; sha256: string; reread_of: string | null }>(
      `UPDATE "ProcessingRun" r SET attempts = attempts + 1, lease_token = $2, leased_at = now()
       FROM "Document" d WHERE r.id = $1 AND d.id = r.document_id
       RETURNING r.customer_id, r.document_id, r.attempts, d.storage_key, d.sha256,
                 (SELECT x.invoice_id FROM "InvoiceReread" x WHERE x.run_id = r.id) AS reread_of`,
      [runId, token],
    );
    const found = row.rows[0];
    if (found === undefined) throw new Error("missing run");
    return {
      kind: "extract",
      id: runId,
      customerId: found.customer_id,
      documentId: found.document_id,
      attempts: found.attempts,
      leaseToken: token,
      storageKey: found.storage_key,
      storageVersion: null,
      sha256: found.sha256,
      rereadOf: found.reread_of,
    };
  }

  async function statusesOf(customerId: string): Promise<Map<string, string>> {
    const rows = await owner.query<{ id: string; status: string | null }>(
      `SELECT id, invoice_reread_status(id) AS status FROM "Invoice" WHERE customer_id = $1`,
      [customerId],
    );
    return new Map(rows.rows.flatMap((row) => (row.status === null ? [] : [[row.id, row.status] as [string, string]])));
  }

  async function insertFinding(world: World, invoiceId: string): Promise<void> {
    const run = await owner.query<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records) VALUES ($1, 'rules', now(), '{"failed": true}') RETURNING id`,
      [world.customerId],
    );
    await owner.query(
      `INSERT INTO "Finding" (customer_id, invoice_id, processing_run_id, rule, rule_version, ground, citations, line_ids,
                              expected, actual, disputable_amount, currency, evidence, explain)
       VALUES ($1, $2, $3, 'R1', 1, 'missing_information', '[]', '[]', 'x', 'y', 0, 'USD', '[]', 'seed')`,
      [world.customerId, invoiceId, required(run.rows[0]?.id)],
    );
  }

  async function cli(argv: string[], client: Client = app): Promise<{ code: number; text: string }> {
    const out: string[] = [];
    const db: RereadDb = {
      async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
        const result = await client.query(text, values === undefined ? undefined : [...values]);
        return { rows: result.rows as T[] };
      },
      end: async () => undefined,
    };
    const code = await runReread({
      argv,
      env: { DATABASE_URL: "postgres://unused", DD_ACTOR: "test" } as unknown as NodeJS.ProcessEnv,
      stdout: { write: (chunk) => out.push(chunk) },
      stderr: { write: (chunk) => out.push(chunk) },
      connect: async () => db,
      confirm: async () => true,
    });
    return { code, text: out.join("") };
  }

  /** Tables a dry run could touch, as counts and a checksum of their rows. */
  async function snapshot(): Promise<unknown> {
    const tables = ["Invoice", "ProcessingRun", "InvoiceReread", "InvoiceSetAside", "AuditEvent", "ElementValue", "ChargeLine"];
    const out: Record<string, string> = {};
    for (const table of tables) {
      const row = await owner.query<{ digest: string }>(
        `SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) AS digest FROM "${table}" t`,
      );
      out[table] = required(row.rows[0]?.digest);
    }
    return out;
  }

  async function originalState(invoiceId: string): Promise<unknown> {
    const row = await owner.query<{ state: unknown }>(
      `SELECT jsonb_build_object(
         'invoice', (SELECT to_jsonb(i) FROM "Invoice" i WHERE i.id = $1),
         'elements', (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM "ElementValue" e WHERE e.invoice_id = $1),
         'lines', (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM "ChargeLine" l WHERE l.invoice_id = $1),
         'runs', (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM "ProcessingRun" r WHERE r.invoice_id = $1)
       ) AS state`,
      [invoiceId],
    );
    return row.rows[0]?.state;
  }

  /**
   * Queues an export the way the export button does and runs the worker job.
   * `during` runs after queueing ("queued") or inside the PDF download ("preparing").
   */
  async function exportReport(
    world: World,
    during: (() => Promise<void>) | null = null,
    when: "queued" | "preparing" = "queued",
  ): Promise<{ failed: string | null; csv: string; downloads: number; queuedAt: Date }> {
    expect(await enqueueReport(sqlOf(app), { customerId: world.customerId, actor: "Ada" })).toEqual({ ok: true });
    if (during !== null && when === "queued") await during();
    const token = randomUUID();
    const run = await owner.query<{ id: string; started_at: Date }>(
      `UPDATE "ProcessingRun" SET attempts = 1, lease_token = $2, leased_at = now()
       WHERE customer_id = $1 AND kind = 'report' AND finished_at IS NULL RETURNING id, started_at`,
      [world.customerId, token],
    );
    const id = required(run.rows[0]?.id);
    let csv = "";
    let downloads = 0;
    let ran = false;
    await runReport({
      pool,
      claimed: { kind: "report", id, customerId: world.customerId, attempts: 1, leaseToken: token },
      download: async () => {
        downloads += 1;
        if (during !== null && when === "preparing" && !ran) {
          ran = true;
          await during();
        }
        return CLEAN_PDF;
      },
      put: async (key, body) => {
        if (key.endsWith(".csv")) csv = new TextDecoder().decode(body);
      },
    });
    const done = await owner.query<{ page_records: { failed?: boolean; reason?: string } }>(
      `SELECT page_records FROM "ProcessingRun" WHERE id = $1`,
      [id],
    );
    const records = done.rows[0]?.page_records;
    return { failed: records?.failed === true ? (records.reason ?? "failed") : null, csv, downloads, queuedAt: required(run.rows[0]?.started_at) };
  }
});

// ---------------------------------------------------------------------------

function cleanRead(fixture = "clean") {
  const pages = pagesFromFixture(fixture as Parameters<typeof pagesFromFixture>[0]);
  return assembleRead(pages, pages.map((page) => textOf(page)));
}

function extractionRecord(fixture = "clean") {
  const read = cleanRead(fixture);
  return {
    extraction_policy: "extract-v1" as const,
    extraction_id: randomUUID(),
    page_set: {
      complete: true,
      pages: Array.from({ length: read.pageCount }, (_, index) => index + 1),
      pdf_page_count: read.pageCount,
      missing: [] as number[],
      duplicate: [] as number[],
      out_of_range: [] as number[],
    },
  };
}

function okRead() {
  const read = cleanRead();
  return {
    permanent: true,
    finish: "ok" as const,
    pages: Array.from({ length: read.pageCount }, (_, index) => ({ page: index + 1, status: "ok" as const, ungrounded: [] })),
    read,
    extraction: extractionRecord(),
    modelVersion: "test",
    promptVersion: "test",
    schemaVersion: "test",
  };
}

function payloadOf(read: ReturnType<typeof cleanRead>) {
  return {
    invoice_number: read.invoiceNumber,
    billing_party: read.billingParty,
    billed_party: read.billedParty,
    currency: read.currency,
    invoice_date: read.invoiceDate,
    due_date: read.dueDate,
    page_count: read.pageCount,
    unresolved: read.unresolved,
    element_conflicts: read.elementConflicts,
    header_fields: read.headerFields,
    elements: read.elements.map((element) => ({
      key: element.key,
      state: element.state,
      text: element.text ?? null,
      value: element.value ?? null,
      page: element.page,
      grounded: element.grounded,
    })),
    lines: read.lines.map((line) => ({
      line_id: line.lineId,
      container: line.container,
      charge: line.charge,
      charged_from: line.chargedFrom,
      charged_to: line.chargedTo,
      days: line.days,
      rate: line.rate,
      amount: line.amount,
      currency: line.currency,
      grounded: line.grounded,
      container_page: line.containerPage,
      charge_page: line.chargePage,
      from_page: line.fromPage,
      to_page: line.toPage,
      days_page: line.daysPage,
      rate_page: line.ratePage,
      amount_page: line.amountPage,
      field_grounded: line.fieldGrounded,
      occurrence_ids: line.occurrenceIds,
      predecessor_line_ids: line.predecessorLineIds,
    })),
  };
}

function settingsYaml(configId: string): string {
  const yaml = fs.readFileSync(path.join(repoRoot, "fixtures/config/harbor_home.yaml"), "utf8");
  return `${yaml.replace(/^id: harbor_home/m, `id: ${configId}`).trimEnd()}
billing_party_kinds:
  sample_line: ocean_carrier
  cobalt_line: ocean_carrier
  northbay_line: ocean_carrier
`;
}

function sqlOf(client: Client): ReviewSql {
  return {
    async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      const result = await client.query(text, values === undefined ? undefined : [...values]);
      return { rows: result.rows as T[] };
    },
  };
}

function required<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new Error("missing row");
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
