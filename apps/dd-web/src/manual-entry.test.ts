import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requeueRun } from "../../dd-worker/src/queue";
import { appDatabaseUrl, testDatabaseUrl } from "./db/guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./db/test-role";
import {
  readManualFile,
  readManualInvoice,
  saveManualValues,
  startManualEntry,
  HEADER_UNREADABLE,
  type ManualSource,
} from "./manual-entry";
import type { ReviewCommand } from "./review-actions";
import { screenModel } from "./review-screen-model";
import { readReviewState } from "./review-state";
import { readQueue, recordBillingParty, type ReviewSql } from "./review-data";
import { readAside, setInvoiceAside } from "./set-aside";
import { insertSettingsVersion } from "./settings";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(webRoot, "../..");
const ADA = { name: "Ada", sub: "sub-ada" };
const BEN = { name: "Ben", sub: "sub-ben" };
// Each header value carries the page it was typed from. The billed party is on page 2 here.
const HEADER = {
  invoice_number: { value: "SYN-1003", page: 1 },
  billing_party: { value: "Sample Line Logistics", page: 1 },
  billed_party: { value: "Harbor Home Goods", page: 2 },
  currency: { value: "USD", page: 1 },
};
const NO_TEXT = [
  { page: 1, status: "no_text_layer", reason: "The page has no text layer.", ungrounded: [] },
  { page: 2, status: "no_text_layer", reason: "The page has no text layer.", ungrounded: [] },
];
const LINE: ReviewCommand = {
  kind: "add_line",
  fields: {
    container: { value: "SLLU0000032", page: 2 },
    charge: { value: "demurrage", page: 2 },
    charged_from: { value: "2026-02-20", page: 2 },
    charged_to: { value: "2026-03-02", page: 2 },
    days: { value: "11", page: 2 },
    rate: { value: "100.00", page: 2 },
    amount: { value: "1100.00", page: 2 },
  },
};

type World = { customerId: string; version: number };

describe("manual entry for scanned invoices", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let pool: Pool;
  let seq = 0;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_manual_entry_test";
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
    pool = new Pool({ connectionString: appDatabaseUrl(ownerUrl), max: 6 });
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await app?.end();
    await owner?.end();
  });

  describe("the queue and starting", () => {
    it("lists a no-text-layer file under Needs manual entry, and only until entry starts", async () => {
      const world = await customer("queue");
      const doc = await document(world);
      const run = await noTextRun(world, doc);
      const before = await readQueue(sqlOf(app));
      expect(before.manual.find((row) => row.id === doc)).toMatchObject({ id: doc, pageCount: 2, enterable: true });

      const invoiceId = await start(world, doc);
      const after = await readQueue(sqlOf(app));
      expect(after.manual.some((row) => row.id === doc)).toBe(false);
      expect(after.invoices.find((row) => row.id === invoiceId)?.note).toBe("Typed from a scan. Entry not finished.");
      // The original automatic read and its page results stay as they were.
      expect(await runRow(run.id)).toEqual(run.row);
    });

    it("saves the record as typed by a person, with its own extraction id, the source read and who started it", async () => {
      const world = await customer("record");
      const doc = await document(world);
      const run = await noTextRun(world, doc);
      const invoiceId = await start(world, doc);
      const invoice = await owner.query<{
        extraction_record: Record<string, unknown> & { page_set: Record<string, unknown> };
        header_origin: unknown;
        header_verification: Record<string, Record<string, unknown>>;
        invoice_number: string;
        currency: string;
        page_count: number;
      }>(`SELECT extraction_record, header_origin, header_verification, invoice_number, currency, page_count FROM "Invoice" WHERE id = $1`, [invoiceId]);
      const row = required(invoice.rows[0]);
      const entry = await owner.query(`SELECT * FROM "ManualEntry" WHERE invoice_id = $1`, [invoiceId]);
      const manual = required(entry.rows[0]);
      expect(manual).toMatchObject({ document_id: doc, source_run_id: run.id, started_by_sub: ADA.sub, started_by_name: ADA.name });
      expect(row.extraction_record).toMatchObject({
        extraction_policy: "extract-v1",
        source: "manual_entry",
        source_run_id: run.id,
        extraction_id: manual.extraction_id,
        started_by: ADA.sub,
        page_set: { pdf_page_count: 2, pages: [1, 2], missing: [], duplicate: [], out_of_range: [], complete: true },
      });
      // A new extraction identity, not the source run's id.
      expect(manual.extraction_id).not.toBe(run.id);
      // Nothing automatic: no model versions, grounding, text, regions or read values.
      expect(row.extraction_record).not.toHaveProperty("model");
      expect(row.header_origin).toEqual({
        invoice_number: { value: "", page: null },
        billing_party: { value: "", page: null },
        billed_party: { value: "", page: null },
        currency: { value: "XXX", page: null },
      });
      const elements = await owner.query<{ state: string; text: string | null; page: number | null; grounded: boolean | null; region_x: string | null }>(
        `SELECT state, text, page, grounded, region_x FROM "ElementValue" WHERE invoice_id = $1`,
        [invoiceId],
      );
      expect(elements.rows).toHaveLength(20);
      for (const element of elements.rows) {
        expect(["suggested_absent", "not_applicable"]).toContain(element.state);
        expect(element).toMatchObject({ text: null, page: null, grounded: null, region_x: null });
      }
      const notApplicable = await owner.query<{ element_key: string }>(
        `SELECT element_key FROM "ElementValue" WHERE invoice_id = $1 AND state = 'not_applicable'`,
        [invoiceId],
      );
      expect(notApplicable.rows.map((item) => item.element_key)).toEqual(["earliest_return_date"]);
      // The typed header went through apply_line_edits, as staff, with its page and the reviewer.
      expect(row.invoice_number).toBe("SYN-1003");
      expect(row.currency).toBe("USD");
      expect(row.header_verification.invoice_number).toMatchObject({ status: "corrected", source: "staff", page: 1, by: ADA.sub });
      const headerEvents = await owner.query<{ field: string; new_page: number; reviewer_sub: string }>(
        `SELECT field, new_page, reviewer_sub FROM "HeaderFieldEvent" WHERE invoice_id = $1 ORDER BY field`,
        [invoiceId],
      );
      expect(headerEvents.rows).toEqual([
        { field: "billed_party", new_page: 2, reviewer_sub: ADA.sub },
        { field: "billing_party", new_page: 1, reviewer_sub: ADA.sub },
        { field: "currency", new_page: 1, reviewer_sub: ADA.sub },
        { field: "invoice_number", new_page: 1, reviewer_sub: ADA.sub },
      ]);
      // No page starts acknowledged.
      const acks = await owner.query(`SELECT 1 FROM "PageAcknowledgement" WHERE invoice_id = $1`, [invoiceId]);
      expect(acks.rows).toHaveLength(0);
    });

    it("never shows the empty shell header as a read on the review screen", async () => {
      const world = await customer("shell");
      const doc = await document(world);
      const invoiceId = await start(world, doc);
      const state = await readReviewState(sqlOf(app), invoiceId, ADA.sub);
      if (state === null) throw new Error("No review state");
      expect(state.extractionSource).toBe("manual_entry");
      const headers = screenModel(state).headers;
      // No "Read as" line: the origin is a placeholder ('' and XXX), not something read from the scan.
      // Each value says which page it was typed from instead.
      expect(Object.fromEntries(headers.map((header) => [header.field, header.readAs]))).toEqual({
        invoice_number: "Typed from page 1",
        billing_party: "Typed from page 1",
        billed_party: "Typed from page 2",
        currency: "Typed from page 1",
      });
      for (const header of headers) {
        expect(JSON.stringify(header)).not.toContain("XXX");
        expect(JSON.stringify(header)).not.toContain("Read as");
      }
      // The same state without the manual source is what leaked before: the shell shown as "Read as".
      const leaked = screenModel({ ...state, extractionSource: null }).headers.find((header) => header.field === "currency");
      expect(leaked?.readAs).toBe("Read as XXX");
    });

    it("creates exactly one invoice when two people start at once", async () => {
      const world = await customer("race");
      const doc = await document(world);
      await noTextRun(world, doc);
      const source = await sourceOf(doc);
      const clients = await Promise.all([0, 1, 2].map(() => pool.connect()));
      const results = await Promise.all(
        clients.map((client, index) =>
          startManualEntry(sqlOfPool(client), { ...startInput(source), reviewer: index === 0 ? ADA : BEN }),
        ),
      );
      clients.forEach((client) => client.release());
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(await invoiceCount(doc)).toBe(1);
      for (const result of results.filter((item) => !item.ok)) {
        expect(result).toEqual({ ok: false, message: "This file already has an invoice." });
      }
    });

    it("refuses a stale source read, and refreshing or resuming never creates another invoice", async () => {
      const world = await customer("stale");
      const doc = await document(world);
      await noTextRun(world, doc);
      const shown = await sourceOf(doc);
      // The read changed after the page was opened (a requeue that finished again).
      await owner.query(`UPDATE "ProcessingRun" SET finished_at = finished_at + interval '1 second' WHERE document_id = $1`, [doc]);
      expect(await startManualEntry(sqlOf(app), startInput(shown))).toEqual({ ok: false, message: "This file changed since you opened it. Reload." });
      const wrongRun = { ...(await sourceOf(doc)), runId: randomUUID() };
      expect(await startManualEntry(sqlOf(app), startInput(wrongRun))).toEqual({ ok: false, message: "This file changed since you opened it. Reload." });
      expect(await invoiceCount(doc)).toBe(0);

      const fresh = await sourceOf(doc);
      const first = await startManualEntry(sqlOf(app), startInput(fresh));
      expect(first.ok).toBe(true);
      const invoiceId = first.ok ? first.invoiceId : "";
      // A refresh or a new sign-in finds the same invoice.
      expect(await readManualFile(sqlOf(app), doc)).toEqual({ kind: "started", invoiceId });
      // Resending the same start is refused, so a double submit can't create a second one.
      const again = await startManualEntry(sqlOf(app), { ...startInput(fresh), reviewer: BEN });
      expect(again).toEqual({ ok: false, message: "This file already has an invoice." });
      expect(await invoiceCount(doc)).toBe(1);
    });

    it("rolls back the shell when the first typed header is refused", async () => {
      const world = await customer("header");
      const doc = await document(world);
      await noTextRun(world, doc);
      const source = await sourceOf(doc);
      const refused = await startManualEntry(sqlOf(app), { ...startInput(source), header: { ...HEADER, currency: { value: "US", page: 1 } } });
      expect(refused).toEqual({ ok: false, message: "A currency is three letters." });
      expect(await invoiceCount(doc)).toBe(0);
      const entries = await owner.query(`SELECT 1 FROM "ManualEntry" WHERE document_id = $1`, [doc]);
      expect(entries.rows).toHaveLength(0);
      const page = await startManualEntry(sqlOf(app), { ...startInput(source), header: { ...HEADER, billed_party: { value: "Harbor Home Goods", page: 3 } } });
      expect(page).toEqual({ ok: false, message: "That page is not in this file." });
      expect(await invoiceCount(doc)).toBe(0);
      // A header value nobody could read is never filled in. Entry can't start, and nothing is saved.
      const blank = await startManualEntry(sqlOf(app), { ...startInput(source), header: { ...HEADER, billed_party: { value: " ", page: 1 } } });
      expect(blank).toEqual({ ok: false, message: HEADER_UNREADABLE });
      // A header without per-value pages is refused by the database too.
      await expect(
        app.query(`SELECT start_manual_entry($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, $6, $7)`, [
          world.customerId,
          doc,
          source.runId,
          source.stamp,
          JSON.stringify({ invoice_number: "SYN-1003", billing_party: "Sample Line Logistics", billed_party: "Harbor Home Goods", currency: "USD" }),
          ADA.sub,
          ADA.name,
        ]),
      ).rejects.toThrow("Enter the invoice number, carrier, billed party and currency first.");
      expect(await invoiceCount(doc)).toBe(0);
      // The file is still waiting and can be started properly.
      expect((await startManualEntry(sqlOf(app), startInput(source))).ok).toBe(true);
    });

    it("refuses manual entry when Real documents is off, a file still being read, or a file that read normally", async () => {
      const off = await customer("off", false);
      const offDoc = await document(off);
      await noTextRun(off, offDoc);
      // The page does not offer it, and the database refuses a direct call.
      const offSource = await ownerSource(offDoc);
      expect(await startManualEntry(sqlOf(app), startInput(offSource))).toEqual({
        ok: false,
        message: "Real documents are off for this customer. Turn them on in settings to enter this file.",
      });
      expect(await invoiceCount(offDoc)).toBe(0);

      const world = await customer("active");
      const busy = await document(world);
      await noTextRun(world, busy);
      const busySource = await sourceOf(busy);
      await owner.query(`INSERT INTO "ProcessingRun" (customer_id, document_id, kind) VALUES ($1, $2, 'extract')`, [world.customerId, busy]);
      expect(await startManualEntry(sqlOf(app), startInput(busySource))).toEqual({
        ok: false,
        message: "This file is still being read. Wait for the read to finish.",
      });
      expect(await readManualFile(sqlOf(app), busy)).toMatchObject({ kind: "not_eligible" });

      const unstored = await document(world, false);
      await noTextRun(world, unstored);
      expect(await startManualEntry(sqlOf(app), startInput(await ownerSource(unstored)))).toEqual({
        ok: false,
        message: "That file is not in storage.",
      });

      const noBlank = await document(world);
      await noTextRun(world, noBlank, [{ page: 1, status: "failed", reason: "model", ungrounded: [] }]);
      expect(await readManualFile(sqlOf(app), noBlank)).toMatchObject({ kind: "not_eligible" });
      expect(await startManualEntry(sqlOf(app), startInput(await ownerSource(noBlank)))).toEqual({
        ok: false,
        message: "This file is not waiting for manual entry.",
      });

      const reviewerless = await document(world);
      await noTextRun(world, reviewerless);
      expect(
        await startManualEntry(sqlOf(app), { ...startInput(await sourceOf(reviewerless)), reviewer: { name: " ", sub: "" } }),
      ).toEqual({ ok: false, message: "A review needs a name." });
    });

    it("fails the page-set checks for an omitted, duplicated or out-of-range page", async () => {
      const world = await customer("pages");
      const cases = [
        [NO_TEXT[0], { ...NO_TEXT[1], page: 3 }],
        [NO_TEXT[0], NO_TEXT[0], NO_TEXT[1]],
        [{ ...NO_TEXT[0], page: 0 }, NO_TEXT[1]],
        [{ ...NO_TEXT[0], page: "1" }, NO_TEXT[1]],
      ];
      for (const records of cases) {
        const doc = await document(world);
        await noTextRun(world, doc, records);
        const queue = await readQueue(sqlOf(app));
        expect(queue.manual.find((row) => row.id === doc)?.enterable).toBe(false);
        expect(await readManualFile(sqlOf(app), doc)).toMatchObject({ kind: "not_eligible" });
        expect(await startManualEntry(sqlOf(app), startInput(await ownerSource(doc)))).toEqual({
          ok: false,
          message: "This file is not waiting for manual entry.",
        });
        expect(await invoiceCount(doc)).toBe(0);
      }
    });
  });

  describe("the source read and the requeue race", () => {
    it("refuses to requeue or change the source read once entry started, and keeps its results", async () => {
      const world = await customer("requeue");
      const doc = await document(world);
      const run = await noTextRun(world, doc);
      await start(world, doc);
      await expect(requeueRun(pool, run.id)).rejects.toThrow("This file is being entered by hand. Its read is kept as it was.");
      await expect(app.query(`DELETE FROM "ProcessingRun" WHERE id = $1`, [run.id])).rejects.toThrow();
      await expect(
        app.query(`INSERT INTO "ProcessingRun" (customer_id, document_id, kind) VALUES ($1, $2, 'extract')`, [world.customerId, doc]),
      ).rejects.toThrow("This file is being entered by hand. It is not read again.");
      expect(await runRow(run.id)).toEqual(run.row);
      expect(await invoiceCount(doc)).toBe(1);
    });

    it("refuses manual entry after a requeue, so the retry is the only path to an invoice", async () => {
      const world = await customer("requeue-first");
      const doc = await document(world);
      const run = await noTextRun(world, doc);
      const shown = await sourceOf(doc);
      expect(await requeueRun(pool, run.id)).toBe(true);
      expect(await startManualEntry(sqlOf(app), startInput(shown))).toEqual({
        ok: false,
        message: "This file is still being read. Wait for the read to finish.",
      });
      expect(await invoiceCount(doc)).toBe(0);
    });

    it("never produces two invoices when a start and a requeue race", async () => {
      for (let round = 0; round < 4; round += 1) {
        const world = await customer(`race-requeue-${round}`);
        const doc = await document(world);
        const run = await noTextRun(world, doc);
        const shown = await sourceOf(doc);
        const client = await pool.connect();
        const [started, requeued] = await Promise.allSettled([
          startManualEntry(sqlOfPool(client), startInput(shown)),
          requeueRun(pool, run.id),
        ]);
        client.release();
        const startedOk = started.status === "fulfilled" && started.value.ok;
        const requeuedOk = requeued.status === "fulfilled" && requeued.value;
        // Exactly one of the two wins.
        expect(startedOk !== requeuedOk).toBe(true);
        if (startedOk) {
          expect(await runRow(run.id)).toEqual(run.row);
        } else {
          // The retry is queued and no manual invoice exists. When it finishes it is the only invoice path.
          expect((await runRow(run.id)).finished_at).toBeNull();
        }
        expect(await invoiceCount(doc)).toBe(startedOk ? 1 : 0);
      }
    });
  });

  describe("typed values", () => {
    it("saves typed values with their page and reviewer through the review writers, and never acknowledges a page", async () => {
      const world = await customer("values");
      const doc = await document(world);
      const invoiceId = await start(world, doc);
      const saved = await save(invoiceId, BEN, [
        { kind: "element", key: "invoice_date", action: "mark_present", text: "2026-04-08", page: 1 },
        { kind: "element", key: "bl_number", action: "mark_present", text: "SYN-BL-1003", page: 1 },
        { kind: "element", key: "dispute_contact", action: "confirm_absent" },
        LINE,
      ]);
      expect(saved).toEqual({ ok: true });
      const values = await owner.query<{ element_key: string; state: string; text: string | null; page: number | null; verification_status: string }>(
        `SELECT element_key, state, text, page, verification_status FROM "ElementValue"
         WHERE invoice_id = $1 AND element_key IN ('invoice_date', 'bl_number', 'dispute_contact') ORDER BY element_key`,
        [invoiceId],
      );
      expect(values.rows).toEqual([
        { element_key: "bl_number", state: "present", text: "SYN-BL-1003", page: 1, verification_status: "corrected" },
        { element_key: "dispute_contact", state: "confirmed_absent", text: null, page: null, verification_status: "confirmed_absent" },
        { element_key: "invoice_date", state: "present", text: "2026-04-08", page: 1, verification_status: "corrected" },
      ]);
      const events = await owner.query<{ key: string; action: string; page: number | null; sub: string; name: string }>(
        `SELECT payload->>'element_key' AS key, payload->>'action' AS action, (payload->'new'->>'page')::int AS page,
                payload->>'reviewer_sub' AS sub, payload->>'reviewer_name' AS name
         FROM "AuditEvent"
         WHERE action = 'review_action' AND payload->>'target' = 'element' AND payload->>'invoice_id' = $1 ORDER BY key`,
        [invoiceId],
      );
      expect(events.rows).toEqual([
        { key: "bl_number", action: "mark_present", page: 1, sub: BEN.sub, name: BEN.name },
        { key: "dispute_contact", action: "confirm_absent", page: null, sub: BEN.sub, name: BEN.name },
        { key: "invoice_date", action: "mark_present", page: 1, sub: BEN.sub, name: BEN.name },
      ]);
      const line = await owner.query<{ field_verification: Record<string, Record<string, unknown>>; amount_page: number }>(
        `SELECT field_verification, amount_page FROM "ChargeLine" WHERE invoice_id = $1`,
        [invoiceId],
      );
      expect(required(line.rows[0]).amount_page).toBe(2);
      expect(required(line.rows[0]).field_verification.amount).toMatchObject({ source: "staff", entered_by: BEN.sub, page: 2 });
      const acks = await owner.query(`SELECT 1 FROM "PageAcknowledgement" WHERE invoice_id = $1`, [invoiceId]);
      expect(acks.rows).toHaveLength(0);
      const view = required(await readManualInvoice(sqlOf(app), invoiceId));
      expect(view.entered).toBe(3);
      expect(view.applicable).toBe(19);
      expect(view.elements.find((element) => element.key === "dispute_contact")?.state).toBe("not_printed");
      expect(view.elements.find((element) => element.key === "free_time_end")?.state).toBe("not_entered");
    });

    it("saves nothing on a page when one value is refused, and refuses a stale revision", async () => {
      const world = await customer("atomic");
      const invoiceId = await start(world, await document(world));
      const revisionBefore = await revision(invoiceId);
      const refused = await save(invoiceId, ADA, [
        { kind: "element", key: "invoice_date", action: "mark_present", text: "2026-04-08", page: 1 },
        { kind: "element", key: "free_time_start", action: "mark_present", text: "not a date", page: 1 },
      ]);
      expect(refused).toEqual({ ok: false, message: "Free time start: The value does not parse. Nothing on this page was saved." });
      expect(await revision(invoiceId)).toBe(revisionBefore);
      const stale = await saveManualValues(sqlOf(app), {
        invoiceId,
        expectedRevision: Number(revisionBefore) - 1,
        commands: [{ kind: "element", key: "invoice_date", action: "mark_present", text: "2026-04-08", page: 1 }],
        reviewer: ADA,
      });
      expect(stale).toEqual({ ok: false, message: "Invoice date: This invoice changed. Reload it and try again. Nothing on this page was saved." });
    });

    it("never records an unreadable value as confirmed absent", async () => {
      const world = await customer("unreadable");
      const invoiceId = await start(world, await document(world));
      // Nothing in the shell is unreadable or decided.
      const states = await owner.query<{ state: string }>(`SELECT DISTINCT state FROM "ElementValue" WHERE invoice_id = $1 ORDER BY state`, [invoiceId]);
      expect(states.rows.map((row) => row.state)).toEqual(["not_applicable", "suggested_absent"]);
      // The unreadable paths are not manual-entry actions.
      for (const command of [
        { kind: "element", key: "free_time_end", action: "attest_not_printed", note: "Smudged, can't read it" },
        { kind: "element", key: "free_time_end", action: "remove_value", note: "Smudged, can't read it" },
        { kind: "element", key: "free_time_end", action: "verify", page: 1 },
      ] satisfies ReviewCommand[]) {
        expect(await save(invoiceId, ADA, [command])).toEqual({ ok: false, message: "That review action is not known." });
      }
      // Saving a page with one typed value leaves every other element Not entered.
      expect(await save(invoiceId, ADA, [{ kind: "element", key: "invoice_date", action: "mark_present", text: "2026-04-08", page: 1 }])).toEqual({ ok: true });
      const absent = await owner.query(`SELECT 1 FROM "ElementValue" WHERE invoice_id = $1 AND state = 'confirmed_absent'`, [invoiceId]);
      expect(absent.rows).toHaveLength(0);
      const view = required(await readManualInvoice(sqlOf(app), invoiceId));
      expect(view.elements.filter((element) => element.state === "not_entered")).toHaveLength(18);
    });
  });

  describe("review and approval", () => {
    it("blocks approval while elements are not entered, with no charge line, and until pages, carrier and approval are done", async () => {
      const world = await customer("approve");
      const invoiceId = await start(world, await document(world));
      let kinds = await blockerKinds(invoiceId);
      expect(kinds).toContain("element_field");
      expect(kinds).toContain("no_live_lines");
      expect(kinds).toContain("page_not_acknowledged");
      expect(kinds).toContain("carrier_unconfirmed");
      await expect(approve(world, invoiceId)).rejects.toThrow();

      // Every applicable element explicitly Present or Confirmed not printed, but no charge line yet.
      expect(await save(invoiceId, ADA, everyElement())).toEqual({ ok: true });
      kinds = await blockerKinds(invoiceId);
      expect(kinds).not.toContain("element_field");
      expect(kinds).toContain("no_live_lines");
      await ackPages(world, invoiceId);
      await chooseCarrier(invoiceId);
      await expect(approve(world, invoiceId)).rejects.toThrow();
      expect(await approved(world, invoiceId)).toBe(false);

      expect(await save(invoiceId, ADA, [LINE])).toEqual({ ok: true });
      // The line moved the revision. Acknowledgements are per extraction and stay. Approval is still a separate step.
      expect(await approved(world, invoiceId)).toBe(false);
      expect(await blockerKinds(invoiceId)).toEqual([]);
      await approve(world, invoiceId);
      expect(await approved(world, invoiceId)).toBe(true);
      // Once approved, manual entry is closed; changes go through the review screen.
      expect(await save(invoiceId, ADA, [{ kind: "element", key: "invoice_date", action: "correct", text: "2026-04-09", page: 1 }])).toEqual({
        ok: false,
        message: "This invoice is approved. Change it on the review screen.",
      });
    });
  });

  describe("set aside, replacement and customers", () => {
    it("can set aside an incomplete manual invoice, then refuses manual writes, including a stale one", async () => {
      const world = await customer("aside");
      const invoiceId = await start(world, await document(world));
      const shownRevision = Number(await revision(invoiceId));
      expect(await setInvoiceAside(sqlOf(app), { invoiceId, reason: "Scan is too faint to read", reviewer: ADA })).toEqual({ ok: true });
      const aside = await readAside(sqlOf(app), invoiceId);
      expect(aside?.setAside?.reason).toBe("Scan is too faint to read");
      const stale = await saveManualValues(sqlOf(app), {
        invoiceId,
        expectedRevision: shownRevision,
        commands: [{ kind: "element", key: "invoice_date", action: "mark_present", text: "2026-04-08", page: 1 }],
        reviewer: ADA,
      });
      expect(stale).toEqual({ ok: false, message: "This invoice is set aside. Undo that before entering values." });
      const carrier = await recordBillingParty(sqlOf(app), {
        invoiceId,
        expectedRevision: shownRevision,
        partyId: "sample_line",
        actor: ADA.name,
        reviewerSub: ADA.sub,
        at: new Date().toISOString(),
        backfill: false,
        manual: true,
      });
      expect(carrier).toEqual({ ok: false, message: "This invoice is set aside. Undo that before entering values." });
    });

    it("treats a complete manual invoice like any other complete invoice for set aside", async () => {
      const world = await customer("aside-complete");
      const invoiceId = await start(world, await document(world));
      expect(await save(invoiceId, ADA, [...everyElement(), LINE])).toEqual({ ok: true });
      expect(await setInvoiceAside(sqlOf(app), { invoiceId, reason: "Changed my mind", reviewer: ADA })).toEqual({
        ok: false,
        message: "Only an invoice whose stored read is incomplete can be set aside.",
      });
    });

    it("refuses manual writes to a replaced invoice, including a stale one", async () => {
      const world = await customer("replaced");
      const doc = await document(world);
      const invoiceId = await start(world, doc);
      const shownRevision = Number(await revision(invoiceId));
      await markReplaced(world, doc, invoiceId);
      const stale = await saveManualValues(sqlOf(app), {
        invoiceId,
        expectedRevision: shownRevision,
        commands: [{ kind: "element", key: "invoice_date", action: "mark_present", text: "2026-04-08", page: 1 }],
        reviewer: ADA,
      });
      expect(stale).toEqual({ ok: false, message: "This invoice was replaced by a new read. It is view-only." });
    });

    it("refuses one customer's start or write on another customer's file or invoice", async () => {
      const mine = await customer("mine");
      const theirs = await customer("theirs");
      const theirDoc = await document(theirs);
      await noTextRun(theirs, theirDoc);
      const source = await sourceOf(theirDoc);
      await expect(
        app.query(`SELECT start_manual_entry($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, $6, $7)`, [
          mine.customerId,
          theirDoc,
          source.runId,
          source.stamp,
          JSON.stringify(HEADER),
          ADA.sub,
          ADA.name,
        ]),
      ).rejects.toThrow("That file was not found.");
      expect(await invoiceCount(theirDoc)).toBe(0);
      const theirInvoice = await start(theirs, theirDoc);
      await expect(app.query(`SELECT manual_entry_guard($1::uuid, $2::uuid)`, [mine.customerId, theirInvoice])).rejects.toThrow(
        "That invoice was not found.",
      );
      // dd_app cannot write ManualEntry directly.
      await expect(app.query(`DELETE FROM "ManualEntry" WHERE invoice_id = $1`, [theirInvoice])).rejects.toThrow(/permission denied/);
    });
  });

  // ---------------------------------------------------------------------------
  // Helpers.
  // ---------------------------------------------------------------------------

  async function customer(name: string, real = true): Promise<World> {
    seq += 1;
    const configId = `manual_${seq}`;
    const row = await owner.query<{ id: string }>(
      `INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`,
      [configId, `Manual ${name}`],
    );
    const customerId = required(row.rows[0]?.id);
    const settings = await insertSettingsVersion(sqlOf(app), { customerId, yaml: settingsYaml(configId, real), actor: "Ada" });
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

  /** A finished worker read that saved no invoice, as finishRun stores it. */
  async function noTextRun(world: World, documentId: string, records: unknown[] = NO_TEXT): Promise<{ id: string; row: unknown }> {
    const row = await owner.query<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, document_id, kind, finished_at, attempts, page_records, model_version, prompt_version, schema_version)
       VALUES ($1, $2, 'extract', now(), 1, $3::jsonb, NULL, NULL, NULL) RETURNING id`,
      [world.customerId, documentId, JSON.stringify(records)],
    );
    const id = required(row.rows[0]?.id);
    return { id, row: await runRow(id) };
  }

  async function runRow(id: string): Promise<Record<string, unknown>> {
    const row = await owner.query(`SELECT * FROM "ProcessingRun" WHERE id = $1`, [id]);
    return required(row.rows[0]);
  }

  async function sourceOf(documentId: string): Promise<ManualSource> {
    const file = await readManualFile(sqlOf(app), documentId);
    if (file?.kind !== "eligible") throw new Error(`not eligible: ${JSON.stringify(file)}`);
    return file.source;
  }

  /** The run and stamp read straight from the table, for files the page would not offer. */
  async function ownerSource(documentId: string): Promise<ManualSource> {
    const row = await owner.query<{ id: string; customer_id: string; stamp: string }>(
      `SELECT r.id, r.customer_id, manual_entry_run_stamp(r.id) AS stamp FROM "ProcessingRun" r
       WHERE r.document_id = $1 AND r.finished_at IS NOT NULL ORDER BY r.finished_at DESC LIMIT 1`,
      [documentId],
    );
    const run = required(row.rows[0]);
    return { customerId: run.customer_id, customer: "", documentId, fileName: null, receivedAt: "", runId: run.id, stamp: run.stamp, pages: [1, 2] };
  }

  function startInput(source: ManualSource) {
    return { documentId: source.documentId, runId: source.runId, stamp: source.stamp, header: HEADER, reviewer: ADA };
  }

  async function start(world: World, documentId: string): Promise<string> {
    const existing = await owner.query(`SELECT 1 FROM "ProcessingRun" WHERE document_id = $1`, [documentId]);
    if (existing.rows.length === 0) await noTextRun(world, documentId);
    const started = await startManualEntry(sqlOf(app), startInput(await sourceOf(documentId)));
    if (!started.ok) throw new Error(started.message);
    return started.invoiceId;
  }

  async function save(invoiceId: string, reviewer: { name: string; sub: string }, commands: ReviewCommand[]) {
    return saveManualValues(sqlOf(app), { invoiceId, expectedRevision: Number(await revision(invoiceId)), commands, reviewer });
  }

  async function invoiceCount(documentId: string): Promise<number> {
    const row = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "Invoice" WHERE document_id = $1`, [documentId]);
    return required(row.rows[0]).n;
  }

  async function revision(invoiceId: string): Promise<string> {
    const row = await owner.query<{ value: string }>(`SELECT review_revision::text AS value FROM "Invoice" WHERE id = $1`, [invoiceId]);
    return required(row.rows[0]?.value);
  }

  async function blockerKinds(invoiceId: string): Promise<string[]> {
    const row = await owner.query<{ kinds: string[] | null }>(
      `SELECT array_agg(DISTINCT b->>'kind' ORDER BY b->>'kind') AS kinds FROM jsonb_array_elements(invoice_review_blockers($1::uuid, $2)) AS b`,
      [invoiceId, ADA.sub],
    );
    return required(row.rows[0]).kinds ?? [];
  }

  async function ackPages(world: World, invoiceId: string): Promise<void> {
    for (const page of [1, 2]) {
      await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, $4)`, [world.customerId, invoiceId, ADA.sub, page]);
    }
  }

  async function chooseCarrier(invoiceId: string): Promise<void> {
    const chosen = await recordBillingParty(sqlOf(app), {
      invoiceId,
      expectedRevision: Number(await revision(invoiceId)),
      partyId: "sample_line",
      actor: ADA.name,
      reviewerSub: ADA.sub,
      at: new Date().toISOString(),
      backfill: false,
      manual: true,
    });
    expect(chosen).toEqual({ ok: true });
  }

  async function approve(world: World, invoiceId: string): Promise<void> {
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

  async function approved(world: World, invoiceId: string): Promise<boolean> {
    const row = await owner.query<{ ok: boolean }>(`SELECT invoice_is_approved($1::uuid, $2::uuid) AS ok`, [world.customerId, invoiceId]);
    return required(row.rows[0]).ok;
  }

  /** Marks the invoice replaced the way complete_reread leaves it, writing as the owner past the guards. */
  async function markReplaced(world: World, documentId: string, invoiceId: string): Promise<void> {
    await owner.query("BEGIN");
    await owner.query(`ALTER TABLE "Invoice" DISABLE TRIGGER USER`);
    await owner.query(`ALTER TABLE "ProcessingRun" DISABLE TRIGGER USER`);
    await owner.query(`ALTER TABLE "InvoiceReread" DISABLE TRIGGER USER`);
    const copy = await owner.query<{ id: string }>(
      `INSERT INTO "Invoice" (customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count, header_origin, fragments_origin)
       VALUES ($1, $2, 'SYN-1003', 'x', 'y', 'USD', 2, '{}'::jsonb, '[]'::jsonb) RETURNING id`,
      [world.customerId, documentId],
    );
    const run = await owner.query<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, document_id, kind, finished_at) VALUES ($1, $2, 'extract', now()) RETURNING id`,
      [world.customerId, documentId],
    );
    await owner.query(
      `INSERT INTO "InvoiceReread" (customer_id, invoice_id, document_id, run_id, queued_by, outcome, replacement_invoice_id, finished_at)
       VALUES ($1, $2, $3, $4, 'test', 'replaced', $5, now())`,
      [world.customerId, invoiceId, documentId, required(run.rows[0]).id, required(copy.rows[0]).id],
    );
    await owner.query(`ALTER TABLE "Invoice" ENABLE TRIGGER USER`);
    await owner.query(`ALTER TABLE "ProcessingRun" ENABLE TRIGGER USER`);
    await owner.query(`ALTER TABLE "InvoiceReread" ENABLE TRIGGER USER`);
    await owner.query("COMMIT");
  }
});

/** Every applicable element decided: a few typed from page 1, the rest confirmed not printed. */
function everyElement(): ReviewCommand[] {
  const typed: Record<string, string> = {
    bl_number: "SYN-BL-1003",
    container_number: "SLLU0000032",
    invoice_date: "2026-04-08",
    dispute_contact: "disputes@sample-line.example",
  };
  const keys = [
    "bl_number", "container_number", "port_of_discharge", "billed_party_basis", "invoice_date", "invoice_due_date",
    "free_time_days", "free_time_start", "free_time_end", "container_availability_date", "charged_dates", "total_due",
    "applicable_rule", "rates", "dispute_contact", "dispute_info_link", "dispute_timeframes", "cert_rules_compliance",
    "cert_no_contribution",
  ] as const;
  return keys.map((key): ReviewCommand => {
    const text = typed[key];
    return text === undefined
      ? { kind: "element", key, action: "confirm_absent" }
      : { kind: "element", key, action: "mark_present", text, page: 1 };
  });
}

function settingsYaml(configId: string, real: boolean): string {
  const yaml = fs.readFileSync(path.join(repoRoot, "fixtures/config/harbor_home.yaml"), "utf8");
  return `${yaml.replace(/^id: harbor_home/m, `id: ${configId}`).trimEnd()}
accepts_real_documents: ${real ? "true" : "false"}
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

function sqlOfPool(client: { query: Client["query"] }): ReviewSql {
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
