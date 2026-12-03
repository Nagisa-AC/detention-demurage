import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ELEMENT_KEYS } from "dd-core";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appDatabaseUrl, testDatabaseUrl } from "./db/guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./db/test-role";
import { acknowledgePage, parseReviewCommand, runReviewCommand, type ReviewCommand } from "./review-actions";
import { reviewBlockers, type Blocker } from "./review-ready";
import { recordBillingParty } from "./review-data";
import { screenModel } from "./review-screen-model";
import { readReviewState, type ReviewState } from "./review-state";
import type { Reviewer } from "./session";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ADA: Reviewer = { name: "Ada", sub: "sub-ada" };
const BEN: Reviewer = { name: "Ben", sub: "sub-ben" };
const REGROUND = "This invoice was read before the new checks. It has to be read again before it can be approved.";
const STALE = "This invoice changed. Reload it and try again.";

type ElementOverride = { state?: string; text?: string | null; value?: string | null; page?: number | null; grounded?: boolean | null };
type LineInput = {
  line_id: string;
  container?: string;
  charge?: string;
  charged_from?: string;
  charged_to?: string;
  days?: number;
  rate?: string;
  amount?: string;
  page?: number;
  grounded?: Partial<Record<string, boolean>>;
  occurrence_ids?: string[] | null;
};

type StoreOptions = {
  pages?: number;
  record?: "extract-v1" | "none";
  elements?: Record<string, ElementOverride>;
  headers?: Partial<Record<"invoice_number" | "billing_party" | "billed_party" | "currency", { page?: number | null; grounded?: boolean | null }>>;
  lines?: LineInput[];
  unresolved?: Record<string, unknown>[];
  conflicts?: { key: string; values: { text: string; page: number }[] }[];
  invoiceDate?: string | null;
  dueDate?: string | null;
};

describe("H2c-1 review actions", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let seq = 0;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_review_actions_test";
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
  }, 180_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
  });

  it("shrinks the blocker list by exactly one field per verify, and TypeScript agrees", async () => {
    const world = await seedWorld("shrink");
    const invoiceId = await store(world, {
      elements: {
        bl_number: { grounded: false },
        dispute_contact: { grounded: false },
      },
      headers: { billed_party: { grounded: false } },
      lines: [{ line_id: "ln_1", grounded: { amount: false, rate: false } }],
    });
    await acknowledgeAll(invoiceId, ADA);
    let blockers = await agree(invoiceId, ADA);
    expect(sortBlockers(blockers)).toEqual(
      sortBlockers([
        { kind: "header_field", target: "billed_party", status: "ungrounded" },
        { kind: "element_field", target: "bl_number", status: "ungrounded" },
        { kind: "element_field", target: "dispute_contact", status: "ungrounded" },
        { kind: "line_field", target: "ln_1.rate", status: "ungrounded" },
        { kind: "line_field", target: "ln_1.amount", status: "ungrounded" },
      ]),
    );
    const steps: [ReviewCommand, Blocker][] = [
      [{ kind: "element", key: "bl_number", action: "verify", page: null }, { kind: "element_field", target: "bl_number", status: "ungrounded" }],
      [{ kind: "header", field: "billed_party", action: "verify", page: 1 }, { kind: "header_field", target: "billed_party", status: "ungrounded" }],
      [{ kind: "line_verify", lineId: "ln_1", field: "amount", page: null }, { kind: "line_field", target: "ln_1.amount", status: "ungrounded" }],
      [{ kind: "element", key: "dispute_contact", action: "verify", page: null }, { kind: "element_field", target: "dispute_contact", status: "ungrounded" }],
      [{ kind: "line_verify", lineId: "ln_1", field: "rate", page: null }, { kind: "line_field", target: "ln_1.rate", status: "ungrounded" }],
    ];
    for (const [command, cleared] of steps) {
      await ok(invoiceId, command);
      const next = await agree(invoiceId, ADA);
      expect(sortBlockers(next)).toEqual(sortBlockers(blockers.filter((item) => !sameBlocker(item, cleared))));
      blockers = next;
    }
    expect(blockers).toEqual([]);
    expect(await ready(invoiceId, ADA)).toBe(true);
  });

  it("reviews a 20-page invoice end to end without asking for pages again, then approves it", async () => {
    const world = await seedWorld("twenty");
    const head = randomUUID();
    const tail = randomUUID();
    const extra = randomUUID();
    const invoiceId = await store(world, {
      pages: 20,
      elements: {
        dispute_contact: { state: "suggested_absent", text: null, value: null, page: null, grounded: null },
        dispute_info_link: { state: "suggested_absent", text: null, value: null, page: null, grounded: null },
        dispute_timeframes: { state: "suggested_absent", text: null, value: null, page: null, grounded: null },
        bl_number: { state: "unreadable", text: "MAEU12?", value: null, page: 3, grounded: true },
        invoice_date: { text: "2026-02-25", value: "2026-02-25", page: 1 },
        port_of_discharge: { text: "Newark", value: null, page: 2 },
      },
      conflicts: [{ key: "port_of_discharge", values: [{ text: "Newark", page: 2 }, { text: "Elizabeth", page: 7 }] }],
      lines: [{ line_id: "ln_1" }],
      unresolved: [
        { kind: "open_head", page: 9, occurrence_id: head, suggested_with: tail, container: "MSCU1234566", charge: "detention", charged_from: "2026-03-01", charged_to: "2026-03-04", days: "4", rate: "50.00" },
        { kind: "orphan_tail", page: 10, occurrence_id: tail, amount: "200.00" },
        { kind: "orphan_tail", page: 12, occurrence_id: extra, amount: "999.00" },
      ],
    });
    const start = Number(await revision(invoiceId));
    for (let page = 1; page <= 20; page += 1) {
      expect(await acknowledgePage(sqlOf(app), { invoiceId, reviewer: ADA, page })).toEqual({ ok: true });
    }
    expect(Number(await revision(invoiceId))).toBe(start);
    const commands: ReviewCommand[] = [
      { kind: "element", key: "dispute_contact", action: "confirm_absent" },
      { kind: "element", key: "dispute_info_link", action: "confirm_absent" },
      { kind: "element", key: "dispute_timeframes", action: "confirm_absent" },
      { kind: "element", key: "bl_number", action: "correct", text: "MAEU123456789", page: 3 },
      { kind: "element", key: "invoice_date", action: "correct", text: "2026-02-26", page: 1 },
      { kind: "line_correct", lineId: "ln_1", field: "amount", value: "20.00", page: 2 },
      { kind: "element", key: "port_of_discharge", action: "pick", text: "Elizabeth", page: 7, reason: "Page 7 is the arrival notice." },
      { kind: "join", head, tail, choose: {}, fill: {} },
      { kind: "dismiss", occurrence: extra, basis: "not_a_charge", basisRef: null, note: "Carried-forward balance from last month." },
    ];
    for (const [index, command] of commands.entries()) {
      await ok(invoiceId, command);
      expect(Number(await revision(invoiceId))).toBe(start + index + 1);
    }
    // The joined line's carried fields start ungrounded and are verified against their pages.
    const joined = await agree(invoiceId, ADA);
    expect(joined.every((item) => item.kind === "line_field" && item.target?.startsWith("ln_2.") && item.status === "ungrounded")).toBe(true);
    expect(joined).toHaveLength(7);
    for (const field of ["container", "charge", "charged_from", "charged_to", "days", "rate", "amount"] as const) {
      await ok(invoiceId, { kind: "line_verify", lineId: "ln_2", field, page: null });
    }
    expect(await agree(invoiceId, ADA)).toEqual([]);
    const acks = await owner.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM "PageAcknowledgement" WHERE invoice_id = $1`,
      [invoiceId],
    );
    expect(acks.rows[0]?.n).toBe("20");
    // With settings and the carrier chosen, the reviewed invoice approves at the revision the reviewer saw.
    await owner.query(
      `INSERT INTO "CustomerConfigVersion" (customer_id, version, config, created_by) VALUES ($1, 1, $2::jsonb, 'Ada')`,
      [world.customerId, JSON.stringify(oneCarrierConfig())],
    );
    await owner.query(`INSERT INTO "Biller" (customer_id, party_id, kind) VALUES ($1, 'sample_line', 'ocean_carrier')`, [world.customerId]);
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
    expect(await agree(invoiceId, ADA)).toEqual([]);
    const shown = await revision(invoiceId);
    await app.query(`SELECT approve_invoice($1::uuid, $2::uuid, $3, $4, $5::bigint, 'sample_line', 1)`, [
      world.customerId,
      invoiceId,
      ADA.sub,
      ADA.name,
      shown,
    ]);
    const approved = await owner.query<{ approved_revision: string | null; approved_by: string | null; approved: boolean }>(
      `SELECT approved_revision::text AS approved_revision, approved_by, invoice_is_approved(customer_id, id) AS approved
       FROM "Invoice" WHERE id = $1`,
      [invoiceId],
    );
    expect(approved.rows[0]).toEqual({ approved_revision: shown, approved_by: ADA.sub, approved: true });
  });

  it("counts only the reviewer's own acknowledgements, stores one row per page, and refuses a page outside the set", async () => {
    const world = await seedWorld("acks");
    const invoiceId = await store(world, { pages: 2 });
    await acknowledgeAll(invoiceId, BEN);
    expect(await agree(invoiceId, ADA)).toEqual([{ kind: "page_not_acknowledged", pages: [1, 2] }]);
    expect(await agree(invoiceId, BEN)).toEqual([]);
    expect(await acknowledgePage(sqlOf(app), { invoiceId, reviewer: ADA, page: 1 })).toEqual({ ok: true });
    expect(await acknowledgePage(sqlOf(app), { invoiceId, reviewer: ADA, page: 1 })).toEqual({ ok: true });
    expect(await agree(invoiceId, ADA)).toEqual([{ kind: "page_not_acknowledged", pages: [2] }]);
    const rows = await owner.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM "PageAcknowledgement" WHERE invoice_id = $1 AND reviewer_sub = $2`,
      [invoiceId, ADA.sub],
    );
    expect(rows.rows[0]?.n).toBe("1");
    expect(await acknowledgePage(sqlOf(app), { invoiceId, reviewer: ADA, page: 3 })).toEqual({
      ok: false,
      message: "That page is not in this extraction.",
    });
  });

  it("writes no acknowledgement when the review screen reads an invoice", async () => {
    const world = await seedWorld("read-only");
    const invoiceId = await store(world, { pages: 3 });
    await readReviewState(sqlOf(app), invoiceId, ADA.sub);
    await readReviewState(sqlOf(app), invoiceId, ADA.sub);
    const rows = await owner.query<{ n: string }>(`SELECT count(*)::text AS n FROM "PageAcknowledgement" WHERE invoice_id = $1`, [
      invoiceId,
    ]);
    expect(rows.rows[0]?.n).toBe("0");
  });

  it("stores a null grounding result on a fresh extract-v1 read as ungrounded, and keeps a pre-H2a invoice on the reground sentence", async () => {
    const world = await seedWorld("fresh");
    const fresh = await store(world, {
      // An element on the page always has a grounding result. Header fields may not.
      elements: { bl_number: { grounded: false }, port_of_discharge: { state: "unreadable", text: "N?wark", grounded: true } },
      headers: { invoice_number: { grounded: null } },
      lines: [{ line_id: "ln_1" }],
    });
    await acknowledgeAll(fresh, ADA);
    expect(sortBlockers(await agree(fresh, ADA))).toEqual(
      sortBlockers([
        { kind: "header_field", target: "invoice_number", status: "ungrounded" },
        { kind: "element_field", target: "bl_number", status: "ungrounded" },
        { kind: "element_field", target: "port_of_discharge", status: "unreadable" },
      ]),
    );
    await ok(fresh, { kind: "element", key: "bl_number", action: "verify", page: null });
    await refused(fresh, { kind: "element", key: "port_of_discharge", action: "verify", page: null }, "Only a value on the page can be verified.");
    await ok(fresh, { kind: "element", key: "port_of_discharge", action: "correct", text: "Newark", page: 1 });
    await ok(fresh, { kind: "header", field: "invoice_number", action: "verify", page: 1 });
    expect(await agree(fresh, ADA)).toEqual([]);

    const old = await store(world, { record: "none" });
    expect(await agree(old, ADA)).toEqual([{ kind: "invoice_not_extract_v1" }]);
    await refused(old, { kind: "element", key: "bl_number", action: "verify", page: 1 }, REGROUND);
    await refused(old, { kind: "header", field: "currency", action: "verify", page: 1 }, REGROUND);
  });

  it("refuses a verify that changes the value or page, refuses bad values, and stores exactly the validated value", async () => {
    const world = await seedWorld("values");
    const invoiceId = await store(world, { pages: 2 });
    const customerId = world.customerId;
    await expect(
      app.query(`SELECT record_element_state($1::uuid, $2::uuid, $3::bigint, 'bl_number', 'verify', 'other', NULL, 1, NULL, NULL, $4, $5)`, [
        customerId, invoiceId, await revision(invoiceId), ADA.sub, ADA.name,
      ]),
    ).rejects.toThrow("Verifying does not change the value. Use Correct.");
    await refused(invoiceId, { kind: "element", key: "bl_number", action: "verify", page: 2 }, "Verifying does not change the page. Use Correct.");
    await refused(invoiceId, { kind: "line_verify", lineId: "ln_1", field: "days", page: 2 }, "Verifying does not change the page. Use Correct.");
    await refused(invoiceId, { kind: "header", field: "currency", action: "verify", page: 2 }, "Verifying does not change the page. Use Correct.");

    for (const [field, bad] of [
      ["charged_from", "03/01/2026"],
      ["charged_to", "2026-02-30"],
      ["days", "-2"],
      ["days", "two"],
      ["rate", "10.005"],
      ["amount", "abc"],
      ["charge", "storage"],
      ["container", "ABC123"],
    ] as const) {
      const result = await act(invoiceId, { kind: "line_correct", lineId: "ln_1", field, value: bad, page: 1 });
      expect(result.ok).toBe(false);
    }
    await refused(invoiceId, { kind: "header", field: "currency", action: "correct", value: "US", page: 1 }, "A currency is three letters.");
    await expect(
      app.query(`SELECT record_element_state($1::uuid, $2::uuid, $3::bigint, 'invoice_date', 'correct', 'soon', 'soon', 1, NULL, NULL, $4, $5)`, [
        customerId, invoiceId, await revision(invoiceId), ADA.sub, ADA.name,
      ]),
    ).rejects.toThrow("The value does not parse.");
    await refused(invoiceId, { kind: "element", key: "container_number", action: "correct", text: "ABC", page: 1 }, "The value does not parse.");

    await ok(invoiceId, { kind: "line_correct", lineId: "ln_1", field: "amount", value: "$1,234.5", page: 2 });
    await ok(invoiceId, { kind: "line_correct", lineId: "ln_1", field: "container", value: "mscu 123456-6", page: 1 });
    await ok(invoiceId, { kind: "line_correct", lineId: "ln_1", field: "charge", value: " Detention ", page: 1 });
    await ok(invoiceId, { kind: "line_correct", lineId: "ln_1", field: "days", value: "007", page: 1 });
    await ok(invoiceId, { kind: "element", key: "total_due", action: "correct", text: "$1,234.50", page: 2 });
    await ok(invoiceId, { kind: "element", key: "container_number", action: "correct", text: "mscu1234566", page: 1 });
    const line = await owner.query<{ amount: string; container: string; charge: string; days: number; amount_page: number; fv: { amount: { status: string; snapshot: { value: string } } } }>(
      `SELECT amount::text AS amount, container, charge, days, amount_page, field_verification AS fv FROM "ChargeLine" WHERE invoice_id = $1`,
      [invoiceId],
    );
    expect(line.rows[0]).toMatchObject({ amount: "1234.50", container: "MSCU1234566", charge: "detention", days: 7, amount_page: 2 });
    expect(line.rows[0]?.fv.amount).toMatchObject({ status: "corrected", snapshot: { value: "1234.50" } });
    const elements = await owner.query<{ element_key: string; value: string; verification_status: string }>(
      `SELECT element_key, value, verification_status FROM "ElementValue"
       WHERE invoice_id = $1 AND element_key IN ('total_due', 'container_number') ORDER BY element_key`,
      [invoiceId],
    );
    expect(elements.rows).toEqual([
      { element_key: "container_number", value: "MSCU1234566", verification_status: "corrected" },
      { element_key: "total_due", value: "1234.50", verification_status: "corrected" },
    ]);
  });

  it("keeps a verification valid after an edit to another field, and replaces it after a page change to its own field", async () => {
    const world = await seedWorld("validity");
    const invoiceId = await store(world, { pages: 2, lines: [{ line_id: "ln_1", grounded: { amount: false } }] });
    await acknowledgeAll(invoiceId, ADA);
    await ok(invoiceId, { kind: "line_verify", lineId: "ln_1", field: "amount", page: null });
    await ok(invoiceId, { kind: "line_correct", lineId: "ln_1", field: "days", value: "3", page: 1 });
    const after = await lineField(invoiceId, "amount");
    expect(after).toMatchObject({ status: "verified", field_version: 1 });
    expect(await agree(invoiceId, ADA)).toEqual([]);
    await ok(invoiceId, { kind: "line_correct", lineId: "ln_1", field: "amount", value: "20.00", page: 2 });
    expect(await lineField(invoiceId, "amount")).toMatchObject({ status: "corrected", field_version: 2, page: 2 });
    expect(await lineField(invoiceId, "days")).toMatchObject({ status: "corrected", field_version: 2 });
  });

  it("corrects the currency on the invoice and every live line, and makes amount and rate changed since checked", async () => {
    const world = await seedWorld("currency");
    const invoiceId = await store(world, { lines: [{ line_id: "ln_1" }, { line_id: "ln_2", container: "MSCU1234566" }] });
    await acknowledgeAll(invoiceId, ADA);
    const before = await revision(invoiceId);
    await ok(invoiceId, { kind: "header", field: "currency", action: "correct", value: "eur", page: 1 });
    expect(Number(await revision(invoiceId))).toBe(Number(before) + 1);
    const rows = await owner.query<{ currency: string }>(
      `SELECT currency FROM "ChargeLine" WHERE invoice_id = $1 UNION ALL SELECT currency FROM "Invoice" WHERE id = $1`,
      [invoiceId],
    );
    expect(rows.rows.map((row) => row.currency)).toEqual(["EUR", "EUR", "EUR"]);
    expect(sortBlockers(await agree(invoiceId, ADA))).toEqual(
      sortBlockers(
        ["ln_1", "ln_2"].flatMap((line) =>
          ["rate", "amount"].map((field) => ({ kind: "line_field" as const, target: `${line}.${field}`, status: "changed" as const })),
        ),
      ),
    );
    for (const line of ["ln_1", "ln_2"]) {
      for (const field of ["rate", "amount"] as const) {
        await ok(invoiceId, { kind: "line_verify", lineId: line, field, page: null });
      }
    }
    expect(await agree(invoiceId, ADA)).toEqual([]);
  });

  it("keeps the extracted header and appends a header record for each check", async () => {
    const world = await seedWorld("header");
    const invoiceId = await store(world, { pages: 2 });
    await ok(invoiceId, { kind: "header", field: "invoice_number", action: "correct", value: "SYN-FIXED", page: 2 });
    const before = await revision(invoiceId);
    void before;
    const events = await owner.query<{
      field: string;
      action: string;
      old_value: string;
      new_value: string;
      old_page: number;
      new_page: number;
      snapshot: { value: string; page: number; field_version: number };
      reviewer_sub: string;
      reviewer_name: string;
      review_revision: string;
      at: Date;
    }>(`SELECT *, review_revision::text AS review_revision FROM "HeaderFieldEvent" WHERE invoice_id = $1`, [invoiceId]);
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]).toMatchObject({
      field: "invoice_number",
      action: "correct",
      new_value: "SYN-FIXED",
      old_page: 1,
      new_page: 2,
      snapshot: { value: "SYN-FIXED", page: 2, field_version: 2 },
      reviewer_sub: ADA.sub,
      reviewer_name: ADA.name,
      review_revision: await revision(invoiceId),
    });
    expect(events.rows[0]?.old_value).toMatch(/^SYN-/);
    expect(events.rows[0]?.at).toBeInstanceOf(Date);
    const origin = await owner.query<{ header_origin: { invoice_number: { value: string; page: number } } ; invoice_number: string }>(
      `SELECT header_origin, invoice_number FROM "Invoice" WHERE id = $1`,
      [invoiceId],
    );
    expect(origin.rows[0]?.invoice_number).toBe("SYN-FIXED");
    expect(origin.rows[0]?.header_origin.invoice_number).toEqual({ value: events.rows[0]?.old_value, page: 1 });
    await expect(
      owner.query(`UPDATE "Invoice" SET header_origin = '{}'::jsonb WHERE id = $1`, [invoiceId]),
    ).rejects.toThrow("The extracted header cannot be changed.");
    await expect(
      owner.query(`UPDATE "HeaderFieldEvent" SET new_value = 'x' WHERE invoice_id = $1`, [invoiceId]),
    ).rejects.toThrow("A header record cannot be changed.");
    const state = await readReviewState(sqlOf(app), invoiceId, ADA.sub);
    expect(state?.headers.invoice_number.origin).toEqual({ value: events.rows[0]?.old_value, page: 1 });
  });

  it("updates the copied invoice date and due date with their elements", async () => {
    const world = await seedWorld("dates");
    const invoiceId = await store(world, {
      elements: {
        invoice_date: { text: "2026-02-25", value: "2026-02-25" },
        invoice_due_date: { text: "2026-03-25", value: "2026-03-25" },
      },
      invoiceDate: "2026-02-25",
      dueDate: "2026-03-25",
    });
    await ok(invoiceId, { kind: "element", key: "invoice_date", action: "correct", text: "2026-02-27", page: 1 });
    await ok(invoiceId, { kind: "element", key: "invoice_due_date", action: "correct", text: "2026-03-30", page: 1 });
    const row = await owner.query<{ invoice_date: string; due_date: string }>(
      `SELECT invoice_date::text AS invoice_date, due_date::text AS due_date FROM "Invoice" WHERE id = $1`,
      [invoiceId],
    );
    expect(row.rows[0]).toEqual({ invoice_date: "2026-02-27", due_date: "2026-03-30" });
  });

  it("marks the invoice's current allocations stale on a BL correction and leaves the shipment alone", async () => {
    const world = await seedWorld("bl");
    const invoiceId = await store(world, { elements: { bl_number: { text: "OLDBL1", value: "OLDBL1" } } });
    const line = await owner.query<{ id: string }>(`SELECT id FROM "ChargeLine" WHERE invoice_id = $1`, [invoiceId]);
    const shipment = await owner.query<{ id: string }>(
      `INSERT INTO "Shipment" (customer_id, source_invoice_id, bl_number) VALUES ($1, $2, 'OLDBL1') RETURNING id`,
      [world.customerId, invoiceId],
    );
    const trip = await owner.query<{ id: string }>(
      `INSERT INTO "ContainerTrip" (customer_id, shipment_id, container) VALUES ($1, $2, 'SLLU0000027') RETURNING id`,
      [world.customerId, shipment.rows[0]?.id],
    );
    await owner.query(
      `INSERT INTO "ChargeAllocation" (customer_id, charge_line_id, trip_id, "match", stale) VALUES ($1, $2, $3, 'suggested', true)`,
      [world.customerId, line.rows[0]?.id, trip.rows[0]?.id],
    );
    await owner.query(
      `INSERT INTO "ChargeAllocation" (customer_id, charge_line_id, trip_id, "match") VALUES ($1, $2, $3, 'suggested')`,
      [world.customerId, line.rows[0]?.id, trip.rows[0]?.id],
    );
    await ok(invoiceId, { kind: "element", key: "bl_number", action: "correct", text: "NEWBL2", page: 1 });
    const allocations = await owner.query<{ stale: boolean; n: string }>(
      `SELECT stale, count(*)::text AS n FROM "ChargeAllocation" WHERE charge_line_id = $1 GROUP BY stale`,
      [line.rows[0]?.id],
    );
    expect(allocations.rows).toEqual([{ stale: true, n: "2" }]);
    const kept = await owner.query<{ bl_number: string }>(`SELECT bl_number FROM "Shipment" WHERE id = $1`, [shipment.rows[0]?.id]);
    expect(kept.rows[0]?.bl_number).toBe("OLDBL1");
  });

  it("needs a reason for a conflict pick and refuses a text or page that is not a candidate", async () => {
    const world = await seedWorld("pick");
    const invoiceId = await store(world, {
      pages: 2,
      elements: { port_of_discharge: { text: "Newark", value: null, page: 1 } },
      conflicts: [{ key: "port_of_discharge", values: [{ text: "Newark", page: 1 }, { text: "Elizabeth", page: 2 }] }],
    });
    await acknowledgeAll(invoiceId, ADA);
    expect(await agree(invoiceId, ADA)).toEqual([{ kind: "conflict_unpicked", target: "port_of_discharge" }]);
    await refused(invoiceId, { kind: "element", key: "port_of_discharge", action: "pick", text: "Elizabeth", page: 2, reason: "  " }, "A pick needs a reason.");
    await refused(invoiceId, { kind: "element", key: "port_of_discharge", action: "pick", text: "Elizabeth", page: 1, reason: "Arrival notice" }, "That conflict candidate is not on the invoice.");
    await refused(invoiceId, { kind: "element", key: "port_of_discharge", action: "pick", text: "Port Newark", page: 1, reason: "Arrival notice" }, "That conflict candidate is not on the invoice.");
    await ok(invoiceId, { kind: "element", key: "port_of_discharge", action: "pick", text: "Elizabeth", page: 2, reason: "Arrival notice" });
    const pick = await owner.query<{ reason: string; picked_by: string; picked_by_name: string }>(
      `SELECT reason, picked_by, picked_by_name FROM "ElementConflictPick" WHERE invoice_id = $1`,
      [invoiceId],
    );
    expect(pick.rows).toEqual([{ reason: "Arrival notice", picked_by: ADA.sub, picked_by_name: ADA.name }]);
    expect(await agree(invoiceId, ADA)).toEqual([]);
    await refused(invoiceId, { kind: "element", key: "port_of_discharge", action: "pick", text: "Newark", page: 1, reason: "Again" }, "That conflict was already picked.");
  });

  it("joins pieces, refuses disagreeing values until a side is chosen or a value entered, and labels carried and filled fields", async () => {
    const world = await seedWorld("join");
    const head = randomUUID();
    const tail = randomUUID();
    const head2 = randomUUID();
    const tail2 = randomUUID();
    const invoiceId = await store(world, {
      pages: 3,
      lines: [],
      unresolved: [
        { kind: "open_head", page: 1, occurrence_id: head, suggested_with: tail, container: "MSCU1234566", charge: "detention", charged_from: "2026-03-01", charged_to: "2026-03-04", days: "4", rate: "50.00" },
        { kind: "orphan_tail", page: 2, occurrence_id: tail, amount: "200.00", rate: "55.00" },
        { kind: "open_head", page: 2, occurrence_id: head2, container: "SLLU0000027", charged_from: "05.03.2026" },
        { kind: "orphan_tail", page: 3, occurrence_id: tail2, amount: "$1,000.00" },
      ],
    });
    await acknowledgeAll(invoiceId, ADA);
    expect(sortBlockers(await agree(invoiceId, ADA))).toEqual(
      sortBlockers([{ kind: "fragment_unresolved", count: 4 }, { kind: "no_live_lines" }]),
    );
    await refused(invoiceId, { kind: "join", head, tail, choose: {}, fill: {} }, "The line pieces disagree on rate. Choose one or enter a value.");
    await ok(invoiceId, { kind: "join", head, tail, choose: { rate: "tail" }, fill: {} });
    const joined = await lineRow(invoiceId, "ln_1");
    expect(joined).toMatchObject({ rate: "55.00", amount: "200.00", occurrence_ids: [head, tail], rate_page: 2, amount_page: 2, container_page: 1 });
    expect(joined?.fv.rate).toMatchObject({ status: "ungrounded", source: "extracted" });

    // Manual join: the head's date does not parse and charge, days, and rate are missing.
    await refused(invoiceId, { kind: "join", head: head2, tail: tail2, choose: {}, fill: {} }, "The joined line needs a charge. Enter it with its page.");
    await refused(
      invoiceId,
      {
        kind: "join",
        head: head2,
        tail: tail2,
        choose: {},
        fill: {
          charge: { value: "demurrage", page: 2 },
          charged_to: { value: "2026-03-14", page: 2 },
          days: { value: "10", page: 2 },
          rate: { value: "100.00", page: 2 },
        },
      },
      "The charged from on the line piece does not parse. Enter it with its page.",
    );
    await ok(invoiceId, {
      kind: "join",
      head: head2,
      tail: tail2,
      choose: {},
      fill: {
        charged_from: { value: "2026-03-05", page: 2 },
        charge: { value: "demurrage", page: 2 },
        charged_to: { value: "2026-03-14", page: 2 },
        days: { value: "10", page: 2 },
        rate: { value: "100.00", page: 2 },
      },
    });
    const manual = await lineRow(invoiceId, "ln_2");
    expect(manual).toMatchObject({ amount: "1000.00", charged_from: "2026-03-05", occurrence_ids: [head2, tail2] });
    expect(manual?.fv.charged_from).toMatchObject({ status: "corrected", source: "staff", entered_by: ADA.sub, entered_by_name: ADA.name });
    expect(manual?.fv.amount).toMatchObject({ status: "ungrounded", source: "extracted" });
    const blockers = await agree(invoiceId, ADA);
    expect(blockers.every((item) => item.kind === "line_field" && item.status === "ungrounded")).toBe(true);
    const state = await readReviewState(sqlOf(app), invoiceId, ADA.sub);
    expect(state?.pieces).toEqual([]);
    expect(state?.lines.find((line) => line.lineId === "ln_2")?.fields.charged_from).toMatchObject({ source: "staff", enteredByName: ADA.name });
    const origin = await owner.query<{ fragments_origin: unknown[] }>(`SELECT fragments_origin FROM "Invoice" WHERE id = $1`, [invoiceId]);
    expect(origin.rows[0]?.fragments_origin).toHaveLength(4);
  });

  it("refuses a piece that is not on this revision, and a stale revision", async () => {
    const world = await seedWorld("stale-piece");
    const head = randomUUID();
    const tail = randomUUID();
    const invoiceId = await store(world, {
      unresolved: [
        { kind: "open_head", page: 1, occurrence_id: head, container: "MSCU1234566", charge: "detention", charged_from: "2026-03-01", charged_to: "2026-03-04", days: "4", rate: "50.00" },
        { kind: "orphan_tail", page: 1, occurrence_id: tail, amount: "200.00" },
      ],
    });
    await refused(invoiceId, { kind: "join", head, tail: randomUUID(), choose: {}, fill: {} }, "That line piece is not on this revision. Reload it and try again.");
    await refused(invoiceId, { kind: "dismiss", occurrence: randomUUID(), basis: "not_a_charge", basisRef: null, note: "A heading on the page." }, "That line piece is not on this revision. Reload it and try again.");
    const result = await runReviewCommand(sqlOf(app), {
      invoiceId,
      reviewer: ADA,
      expectedRevision: Number(await revision(invoiceId)) - 1,
      command: { kind: "join", head, tail, choose: {}, fill: {} },
    });
    expect(result).toEqual({ ok: false, message: STALE });
  });

  it("checks dismissal references, raises an invalid reference after a removal, and clears it by restore or repoint", async () => {
    const world = await seedWorld("dismiss");
    const other = await seedWorld("dismiss-other");
    const a = randomUUID();
    const b = randomUUID();
    const c = randomUUID();
    const d = randomUUID();
    const pieces = [
      { kind: "orphan_tail", page: 1, occurrence_id: a, amount: "20.00" },
      { kind: "orphan_tail", page: 1, occurrence_id: b, amount: "20.00" },
      { kind: "orphan_tail", page: 2, occurrence_id: c, amount: "5.00" },
      { kind: "orphan_tail", page: 2, occurrence_id: d, amount: "7.00" },
    ];
    const invoiceId = await store(world, {
      pages: 2,
      lines: [{ line_id: "ln_1" }, { line_id: "ln_2", container: "MSCU1234566" }, { line_id: "ln_3", container: "TGHU1234567" }],
      unresolved: pieces,
    });
    const foreign = randomUUID();
    await store(other, { unresolved: [{ kind: "orphan_tail", page: 1, occurrence_id: foreign, amount: "1.00" }] });
    await acknowledgeAll(invoiceId, ADA);
    const note = "Printed again at the bottom of the page.";
    await refused(invoiceId, { kind: "dismiss", occurrence: a, basis: "printed_twice", basisRef: a, note }, "Name a different line or piece that is still on this invoice.");
    await refused(invoiceId, { kind: "dismiss", occurrence: a, basis: "printed_twice", basisRef: foreign, note }, "Name a different line or piece that is still on this invoice.");
    await refused(invoiceId, { kind: "dismiss", occurrence: a, basis: "printed_twice", basisRef: b, note: "short" }, "A dismissal needs a note of at least 10 characters.");
    await refused(invoiceId, { kind: "dismiss", occurrence: a, basis: "already_counted", basisRef: b, note }, "Name a different line or piece that is still on this invoice.");
    await refused(invoiceId, { kind: "dismiss", occurrence: a, basis: "not_a_charge", basisRef: "ln_1", note }, "That reason does not name another line.");
    // A loop: a against b, then b against a. The second finds a no longer live.
    await ok(invoiceId, { kind: "dismiss", occurrence: a, basis: "printed_twice", basisRef: b, note });
    await refused(invoiceId, { kind: "dismiss", occurrence: b, basis: "printed_twice", basisRef: a, note }, "Name a different line or piece that is still on this invoice.");
    // c is already counted in ln_2. Retiring ln_3 first means it cannot be named.
    await ok(invoiceId, { kind: "remove_line", lineId: "ln_3", basis: "not_a_charge", basisRef: null, note: "A subtotal row, not a charge." });
    await refused(invoiceId, { kind: "dismiss", occurrence: c, basis: "already_counted", basisRef: "ln_3", note }, "Name a different line or piece that is still on this invoice.");
    await ok(invoiceId, { kind: "dismiss", occurrence: c, basis: "already_counted", basisRef: "ln_2", note: "Already counted in the second line." });
    await ok(invoiceId, { kind: "dismiss", occurrence: d, basis: "already_counted", basisRef: "ln_2", note: "Already counted in the second line." });
    // Dismissing b leaves a's reference pointing at a piece that is gone.
    await ok(invoiceId, { kind: "dismiss", occurrence: b, basis: "not_a_charge", basisRef: null, note: "A carried-forward balance." });
    expect(await agree(invoiceId, ADA)).toEqual([{ kind: "dismissal_reference_invalid", seqs: [1] }]);
    await refused(invoiceId, { kind: "repoint", seq: 1, basisRef: b }, "Name a different line or piece that is still on this invoice.");
    await ok(invoiceId, { kind: "repoint", seq: 1, basisRef: "ln_1" });
    expect(await agree(invoiceId, ADA)).toEqual([]);

    // Removing ln_2 leaves both dismissals pointing at a line that is gone. The removal names ln_1.
    await refused(invoiceId, { kind: "remove_line", lineId: "ln_2", basis: "printed_twice", basisRef: "ln_1", note: "short" }, "A removal needs a note of at least 10 characters.");
    await ok(invoiceId, { kind: "remove_line", lineId: "ln_2", basis: "printed_twice", basisRef: "ln_1", note: "Printed twice on page two." });
    const state = await readReviewState(sqlOf(app), invoiceId, ADA.sub);
    const seqC = state?.decisions.find((entry) => entry.kind === "dismiss" && entry.occurrenceId === c)?.seq;
    const seqD = state?.decisions.find((entry) => entry.kind === "dismiss" && entry.occurrenceId === d)?.seq;
    expect(seqC).toBeDefined();
    expect(seqD).toBeDefined();
    expect(await agree(invoiceId, ADA)).toEqual([{ kind: "dismissal_reference_invalid", seqs: [seqC, seqD] }]);
    const shown = screenModel(state as ReviewState);
    expect(shown.blockers).toEqual(["A dismissed piece points at a line that is no longer on the invoice."]);
    expect(shown.dismissed.filter((entry) => entry.invalid).map((entry) => entry.seq)).toEqual([seqC, seqD]);
    expect(shown.removed.map((entry) => [entry.what, entry.basis, entry.basisRef])).toEqual([
      ["Line ln_3", "It is not a charge", null],
      ["Line ln_2", "It is printed twice", "ln_1"],
    ]);
    await refused(invoiceId, { kind: "restore", seq: seqC ?? 0, note: "" }, "Restoring a piece needs a note of at least 10 characters.");
    await refused(invoiceId, { kind: "restore", seq: seqC ?? 0, note: "too short" }, "Restoring a piece needs a note of at least 10 characters.");
    await ok(invoiceId, { kind: "restore", seq: seqC ?? 0, note: "The line it pointed at was removed." });
    const restored = await readReviewState(sqlOf(app), invoiceId, ADA.sub);
    expect(restored?.decisions.find((entry) => entry.kind === "restore")).toMatchObject({ note: "The line it pointed at was removed.", targetSeq: seqC });
    await refused(invoiceId, { kind: "restore", seq: seqC ?? 0, note: "Restoring it a second time." }, "That dismissal is not on this revision. Reload it and try again.");
    await ok(invoiceId, { kind: "repoint", seq: seqD ?? 0, basisRef: "ln_1" });
    expect(await agree(invoiceId, ADA)).toEqual([{ kind: "fragment_unresolved", count: 1 }]);
    const origin = await owner.query<{ fragments_origin: unknown; unresolved: { occurrence_id: string }[] }>(
      `SELECT fragments_origin, unresolved FROM "Invoice" WHERE id = $1`,
      [invoiceId],
    );
    expect(origin.rows[0]?.fragments_origin).toEqual(pieces);
    expect(origin.rows[0]?.unresolved.map((piece) => piece.occurrence_id)).toEqual([c]);
    await expect(
      owner.query(`UPDATE "Invoice" SET fragment_decisions = '[]'::jsonb WHERE id = $1`, [invoiceId]),
    ).rejects.toThrow("A line piece decision cannot be changed.");
    await expect(
      owner.query(`UPDATE "Invoice" SET fragments_origin = '[]'::jsonb WHERE id = $1`, [invoiceId]),
    ).rejects.toThrow("The original line pieces cannot be changed.");
  });

  it("adds a missed line as staff-entered and needs a basis and note to remove one", async () => {
    const world = await seedWorld("add-remove");
    const invoiceId = await store(world, { lines: [] });
    await acknowledgeAll(invoiceId, ADA);
    expect(await agree(invoiceId, ADA)).toEqual([{ kind: "no_live_lines" }]);
    const fields = {
      container: { value: "MSCU1234566", page: 1 },
      charge: { value: "demurrage", page: 1 },
      charged_from: { value: "2026-03-01", page: 1 },
      charged_to: { value: "2026-03-02", page: 1 },
      days: { value: "2", page: 1 },
      rate: { value: "75", page: 1 },
      amount: { value: "150", page: 1 },
    };
    await ok(invoiceId, { kind: "add_line", fields });
    expect(await agree(invoiceId, ADA)).toEqual([]);
    const addedState = await readReviewState(sqlOf(app), invoiceId, ADA.sub);
    const addedLine = screenModel(addedState as ReviewState).lines[0];
    expect(addedLine?.fields.find((field) => field.field === "amount")).toMatchObject({
      label: "Corrected, page 1",
      entered: `Entered by ${ADA.name}, page 1`,
      open: false,
    });
    const added = await lineRow(invoiceId, "ln_1");
    expect(added).toMatchObject({ rate: "75.00", amount: "150.00", occurrence_ids: null });
    expect(added?.fv.amount).toMatchObject({ status: "corrected", source: "staff", entered_by: ADA.sub });
    await refused(invoiceId, { kind: "remove_line", lineId: "ln_1", basis: "" as "not_a_charge", basisRef: null, note: "A subtotal row." }, "Say why this line is not a charge.");
    await refused(invoiceId, { kind: "remove_line", lineId: "ln_1", basis: "not_a_charge", basisRef: null, note: "no" }, "A removal needs a note of at least 10 characters.");
    await refused(invoiceId, { kind: "remove_line", lineId: "ln_1", basis: "printed_twice", basisRef: "ln_1", note: "Printed twice on the page." }, "Name a different line that is still on this invoice.");
    await ok(invoiceId, { kind: "remove_line", lineId: "ln_1", basis: "not_a_charge", basisRef: null, note: "A subtotal row, not a charge." });
    expect(await agree(invoiceId, ADA)).toEqual([{ kind: "no_live_lines" }]);
    const state = await readReviewState(sqlOf(app), invoiceId, ADA.sub);
    expect(state?.decisions).toEqual([
      expect.objectContaining({ kind: "remove_line", lineId: "ln_1", amount: "150.00", basis: "not_a_charge", reviewerName: ADA.name }),
    ]);
    expect(screenModel(state as ReviewState).blockers).toEqual(["This invoice has no charge lines."]);
  });

  it("has no 11-argument record_element_state and refuses the old apply_line_edits shape", async () => {
    const world = await seedWorld("old-shape");
    const invoiceId = await store(world, {});
    const old = await owner.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM pg_proc WHERE proname = 'record_element_state' AND pronargs = 11`,
    );
    expect(old.rows[0]?.n).toBe("0");
    const rev = Number(await revision(invoiceId));
    await expect(
      app.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [
        world.customerId,
        JSON.stringify({ expected: [{ invoice_id: invoiceId, review_revision: rev }], updates: [{ invoice_id: invoiceId, line_id: "ln_1", amount: "8.00" }] }),
      ]),
    ).rejects.toThrow("A review needs a name.");
    await expect(
      app.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [
        world.customerId,
        JSON.stringify({ actor: "Ada", expected: [{ invoice_id: invoiceId, review_revision: rev }], updates: [{ invoice_id: invoiceId, line_id: "ln_1", amount: "8.00", amount_page: 1, verification: "correct" }] }),
      ]),
    ).rejects.toThrow("A review needs a name.");
    await expect(
      app.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [
        world.customerId,
        JSON.stringify({ actor: "Ada", reviewer_sub: "sub-ada", expected: [{ invoice_id: invoiceId, review_revision: rev }], updates: [{ invoice_id: invoiceId, line_id: "ln_1", amount: "8.00", amount_page: 1 }] }),
      ]),
    ).rejects.toThrow("A line edit has to be a correction.");
    await expect(
      app.query(`SELECT record_element_state($1::uuid, $2::uuid, $3::bigint, 'bl_number', 'verify', NULL, NULL, NULL, NULL, NULL, NULL, 'Ada')`, [
        world.customerId, invoiceId, rev,
      ]),
    ).rejects.toThrow("A review needs a name.");
  });

  it("sets status and snapshot through every function, and refuses direct writes from dd_app", async () => {
    const world = await seedWorld("direct");
    const invoiceId = await store(world, { elements: { bl_number: { grounded: false } } });
    await ok(invoiceId, { kind: "element", key: "bl_number", action: "verify", page: null });
    const element = await owner.query<{ verification_status: string; verification_snapshot: { field_version: number; value: string } }>(
      `SELECT verification_status, verification_snapshot FROM "ElementValue" WHERE invoice_id = $1 AND element_key = 'bl_number'`,
      [invoiceId],
    );
    expect(element.rows[0]).toMatchObject({ verification_status: "verified", verification_snapshot: { field_version: 1, value: "seen" } });
    for (const statement of [
      `UPDATE "ElementValue" SET verification_status = 'verified' WHERE invoice_id = $1`,
      `UPDATE "ElementValue" SET verification_snapshot = '{}'::jsonb WHERE invoice_id = $1`,
      `UPDATE "ChargeLine" SET field_verification = '{}'::jsonb WHERE invoice_id = $1`,
      `UPDATE "Invoice" SET header_verification = '{}'::jsonb WHERE id = $1`,
      `UPDATE "Invoice" SET header_origin = '{}'::jsonb WHERE id = $1`,
      `UPDATE "Invoice" SET fragments_origin = '[]'::jsonb WHERE id = $1`,
      `UPDATE "Invoice" SET fragment_decisions = '[]'::jsonb WHERE id = $1`,
      `UPDATE "Invoice" SET unresolved = '[]'::jsonb WHERE id = $1`,
      `UPDATE "HeaderFieldEvent" SET new_value = 'x' WHERE invoice_id = $1`,
      `DELETE FROM "HeaderFieldEvent" WHERE invoice_id = $1`,
    ]) {
      await expectDenied(app.query(statement, [invoiceId]));
    }
    await expectDenied(
      app.query(
        `INSERT INTO "HeaderFieldEvent" (customer_id, invoice_id, field, action, new_value, new_page, snapshot, reviewer_sub, reviewer_name, review_revision)
         VALUES ($1, $2, 'currency', 'verify', 'USD', 1, '{}'::jsonb, 'x', 'x', 1)`,
        [world.customerId, invoiceId],
      ),
    );
  });

  it("raises carrier_unconfirmed after a billing party correction until the carrier is chosen again", async () => {
    const world = await seedWorld("carrier");
    const invoiceId = await store(world, {});
    await acknowledgeAll(invoiceId, ADA);
    await ok(invoiceId, { kind: "header", field: "billing_party", action: "correct", value: "Other Line", page: 1 });
    expect(await agree(invoiceId, ADA)).toEqual([{ kind: "carrier_unconfirmed" }]);
    await owner.query(
      `INSERT INTO "AuditEvent" (customer_id, actor, action, payload) VALUES ($1, 'Ada', 'billing_party_set', $2::jsonb)`,
      [world.customerId, JSON.stringify({ invoice_id: invoiceId, party_id: "other", settings_version: 1 })],
    );
    expect(await agree(invoiceId, ADA)).toEqual([]);
  });

  it("reopens a confirmed absence, removes an invented value with a note, and confirms an unreadable item only with an attestation", async () => {
    const world = await seedWorld("element-decisions");
    const invoiceId = await store(world, {
      elements: {
        dispute_contact: { state: "suggested_absent", text: null, value: null, page: null, grounded: null },
        dispute_timeframes: { state: "unreadable", text: "smudged", value: null, page: 1, grounded: false },
        cert_rules_compliance: { state: "unreadable", text: "smudged", value: null, page: 1, grounded: false },
      },
    });

    // confirmed_absent -> present needs a value and its page.
    await ok(invoiceId, { kind: "element", key: "dispute_contact", action: "confirm_absent" });
    await refused(invoiceId, { kind: "element", key: "dispute_contact", action: "mark_present", text: " ", page: 1 }, "The value is empty.");
    await refused(invoiceId, { kind: "element", key: "dispute_contact", action: "mark_present", text: "claims@line.example", page: 9 }, "That page is not in this extraction.");
    await ok(invoiceId, { kind: "element", key: "dispute_contact", action: "mark_present", text: "claims@line.example", page: 1 });
    expect(await elementState(invoiceId, "dispute_contact")).toMatchObject({ state: "present", text: "claims@line.example", page: 1, verification_status: "corrected" });

    // present -> confirmed_absent is an explicit decision with a note of at least 10 characters.
    await refused(invoiceId, { kind: "element", key: "bl_number", action: "confirm_absent" }, "That element is not suggested missing.");
    await refused(invoiceId, { kind: "element", key: "bl_number", action: "remove_value", note: "made up" }, "This needs a note of at least 10 characters.");
    await ok(invoiceId, { kind: "element", key: "bl_number", action: "remove_value", note: "No BL number is printed on any page." });
    expect(await elementState(invoiceId, "bl_number")).toMatchObject({ state: "confirmed_absent", text: null, verification_status: "confirmed_absent" });

    // unreadable: a plain Confirm missing is refused. Only the attestation with a note confirms it missing.
    await refused(invoiceId, { kind: "element", key: "dispute_timeframes", action: "confirm_absent" }, "Something unreadable is corrected. If nothing is printed for it, say so with a note.");
    await refused(invoiceId, { kind: "element", key: "dispute_timeframes", action: "attest_not_printed", note: "blank" }, "This needs a note of at least 10 characters.");
    await refused(invoiceId, { kind: "element", key: "bl_number", action: "attest_not_printed", note: "Nothing printed here at all." }, "That element is not unreadable.");
    await ok(invoiceId, { kind: "element", key: "dispute_timeframes", action: "attest_not_printed", note: "The box is printed but left empty." });
    expect(await elementState(invoiceId, "dispute_timeframes")).toMatchObject({ state: "confirmed_absent", verification_status: "confirmed_absent" });
    // Something printed but illegible is corrected.
    await ok(invoiceId, { kind: "element", key: "cert_rules_compliance", action: "correct", text: "We certify compliance with 46 CFR 541.", page: 1 });

    // not_applicable stays closed to every decision.
    for (const command of [
      { kind: "element", key: "earliest_return_date", action: "confirm_absent" },
      { kind: "element", key: "earliest_return_date", action: "remove_value", note: "Not an export invoice." },
      { kind: "element", key: "earliest_return_date", action: "mark_present", text: "2026-03-01", page: 1 },
    ] as ReviewCommand[]) {
      await refused(invoiceId, command, "That element does not apply to this invoice.");
    }

    // The original read, every earlier state, the reviewer, the note and the revision are kept.
    const history = await owner.query<{ state: string; text: string | null; effective_from: string }>(
      `SELECT v.state, v.text, v.effective_from::text AS effective_from
       FROM "ElementValueVersion" v JOIN "ElementValue" e ON e.id = v.element_value_id
       WHERE e.invoice_id = $1 AND e.element_key = 'dispute_contact' ORDER BY v.effective_from`,
      [invoiceId],
    );
    expect(history.rows.map((row) => row.state)).toEqual(["suggested_absent", "confirmed_absent"]);
    const origin = await owner.query<{ state: string; text: string | null }>(
      `SELECT state, text FROM "ElementValueOrigin" WHERE invoice_id = $1 AND element_key = 'bl_number'`,
      [invoiceId],
    );
    expect(origin.rows[0]).toEqual({ state: "present", text: "seen" });
    const audit = await owner.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM "AuditEvent" WHERE action = 'review_action' AND payload->>'invoice_id' = $1
         AND payload->>'element_key' = 'bl_number'`,
      [invoiceId],
    );
    expect(audit.rows[0]?.payload).toMatchObject({
      action: "remove_value",
      reason: "No BL number is printed on any page.",
      reviewer_sub: ADA.sub,
      old: expect.objectContaining({ state: "present", text: "seen" }),
      new: expect.objectContaining({ state: "confirmed_absent" }),
      snapshot: expect.objectContaining({ value: "confirmed_absent", page: null, field_version: 2 }),
    });
  });

  it("clears carrier_unconfirmed when staff confirm the same carrier, on a customer with one carrier", async () => {
    const world = await seedWorld("one-carrier");
    await owner.query(
      `INSERT INTO "CustomerConfigVersion" (customer_id, version, config, created_by) VALUES ($1, 1, $2::jsonb, 'Ada')`,
      [world.customerId, JSON.stringify(oneCarrierConfig())],
    );
    const invoiceId = await store(world, {});
    await acknowledgeAll(invoiceId, ADA);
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
    expect(await agree(invoiceId, ADA)).toEqual([]);
    await ok(invoiceId, { kind: "header", field: "billing_party", action: "correct", value: "Sample Line Logistics LLC", page: 1 });
    expect(await agree(invoiceId, ADA)).toEqual([{ kind: "carrier_unconfirmed" }]);
    // Confirm carrier sends the current carrier again. No other carrier is picked first.
    const confirmed = await recordBillingParty(sqlOf(app), {
      invoiceId,
      expectedRevision: Number(await revision(invoiceId)),
      partyId: "sample_line",
      actor: ADA.name,
      reviewerSub: ADA.sub,
      at: new Date().toISOString(),
      backfill: false,
    });
    expect(confirmed).toEqual({ ok: true });
    expect(await agree(invoiceId, ADA)).toEqual([]);
    const events = await owner.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM "AuditEvent" WHERE action = 'billing_party_set' AND payload->>'invoice_id' = $1 ORDER BY at, id`,
      [invoiceId],
    );
    expect(events.rows.map((row) => row.payload)).toEqual([
      { invoice_id: invoiceId, party_id: "sample_line", settings_version: 1, reviewer_sub: ADA.sub },
      { invoice_id: invoiceId, party_id: "sample_line", settings_version: 1, reviewer_sub: ADA.sub },
    ]);
  });

  it("refuses a carrier confirmation from a page older than a billing party correction, and keeps the blocker", async () => {
    const world = await seedWorld("carrier-revision");
    await owner.query(
      `INSERT INTO "CustomerConfigVersion" (customer_id, version, config, created_by) VALUES ($1, 1, $2::jsonb, 'Ada')`,
      [world.customerId, JSON.stringify(oneCarrierConfig())],
    );
    const invoiceId = await store(world, {});
    await acknowledgeAll(invoiceId, ADA);
    const first = await recordBillingParty(sqlOf(app), {
      invoiceId,
      expectedRevision: Number(await revision(invoiceId)),
      partyId: "sample_line",
      actor: ADA.name,
      reviewerSub: ADA.sub,
      at: new Date().toISOString(),
      backfill: false,
    });
    expect(first).toEqual({ ok: true });
    // Session B loaded the page at this revision.
    const pageRevision = Number(await revision(invoiceId));
    const sessionA = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    const sessionB = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    await sessionA.connect();
    await sessionB.connect();
    try {
      const corrected = await runReviewCommand(sqlOf(sessionA), {
        invoiceId,
        expectedRevision: pageRevision,
        reviewer: ADA,
        command: { kind: "header", field: "billing_party", action: "correct", value: "Sample Line Logistics LLC", page: 1 },
      });
      expect(corrected).toEqual({ ok: true });
      expect(await agree(invoiceId, ADA)).toEqual([{ kind: "carrier_unconfirmed" }]);
      const events = async () =>
        (
          await owner.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM "AuditEvent" WHERE action = 'billing_party_set' AND payload->>'invoice_id' = $1`,
            [invoiceId],
          )
        ).rows[0]?.n;
      const before = await events();
      const stale = await recordBillingParty(sqlOf(sessionB), {
        invoiceId,
        expectedRevision: pageRevision,
        partyId: "sample_line",
        actor: BEN.name,
        reviewerSub: BEN.sub,
        at: new Date().toISOString(),
        backfill: false,
      });
      expect(stale).toEqual({ ok: false, message: STALE });
      expect(await events()).toBe(before);
      expect(await agree(invoiceId, ADA)).toEqual([{ kind: "carrier_unconfirmed" }]);
    } finally {
      await sessionA.end();
      await sessionB.end();
    }
  });

  it("clears an invalid removal reference by pointing it at another line, or by making it not a charge with a note", async () => {
    const world = await seedWorld("removal-refs");
    const invoiceId = await store(world, {
      lines: [{ line_id: "ln_1" }, { line_id: "ln_2", container: "MSCU1234566" }, { line_id: "ln_3", container: "TGHU1234567" }],
    });
    await acknowledgeAll(invoiceId, ADA);
    await ok(invoiceId, { kind: "remove_line", lineId: "ln_3", basis: "printed_twice", basisRef: "ln_2", note: "Same container printed again." });
    await ok(invoiceId, { kind: "remove_line", lineId: "ln_2", basis: "not_a_charge", basisRef: null, note: "A subtotal, not a charge." });
    const removal = (await readReviewState(sqlOf(app), invoiceId, ADA.sub))?.decisions.find((entry) => entry.lineId === "ln_3");
    const seq = removal?.seq ?? -1;
    expect(await agree(invoiceId, ADA)).toEqual([{ kind: "dismissal_reference_invalid", seqs: [seq] }]);

    // The screen's two clearing actions go through the same command path.
    await refused(invoiceId, { kind: "repoint", seq, basisRef: "ln_3" }, "Name a different line or piece that is still on this invoice.");
    // The exact object the Removed lines row sends, through the same parser as the server action.
    await ok(invoiceId, screenCommand({ kind: "repoint", seq, basisRef: "ln_1" }));
    expect(await agree(invoiceId, ADA)).toEqual([]);

    // When no line fits, the removal becomes "not a charge" with a note. The retired row and the history stay.
    await ok(invoiceId, { kind: "remove_line", lineId: "ln_1", basis: "not_a_charge", basisRef: null, note: "Carried-forward balance line." });
    expect(await agree(invoiceId, ADA)).toEqual([
      { kind: "no_live_lines" },
      { kind: "dismissal_reference_invalid", seqs: [seq] },
    ]);
    await refused(invoiceId, { kind: "repoint", seq, basis: "not_a_charge", note: "short" }, "Changing the reason needs a note of at least 10 characters.");
    await ok(invoiceId, screenCommand({ kind: "repoint", seq, basis: "not_a_charge", note: "No line it duplicates is left." }));
    expect(await agree(invoiceId, ADA)).toEqual([{ kind: "no_live_lines" }]);
    const state = await readReviewState(sqlOf(app), invoiceId, ADA.sub);
    const shown = screenModel(state as ReviewState);
    expect(shown.removed.find((entry) => entry.seq === seq)).toMatchObject({
      basis: "It is not a charge",
      basisRef: null,
      note: "No line it duplicates is left.",
      invalid: false,
    });
    expect(state?.decisions.filter((entry) => entry.targetSeq === seq).map((entry) => entry.kind)).toEqual(["repoint", "repoint"]);
    const retired = await owner.query<{ retired: boolean }>(
      `SELECT retired FROM "ChargeLine" WHERE invoice_id = $1 AND line_id = 'ln_3'`,
      [invoiceId],
    );
    expect(retired.rows[0]?.retired).toBe(true);
  });

  it("verifies a header with the page the screen fills in, and saves it as a typed page did", async () => {
    const world = await seedWorld("page-prefill");
    const typed = await store(world, { headers: { billing_party: { page: null } } });
    const filled = await store(world, { headers: { billing_party: { page: null } } });
    await acknowledgeAll(typed, ADA);
    await acknowledgeAll(filled, ADA);
    const shown = screenModel((await readReviewState(sqlOf(app), filled, ADA.sub)) as ReviewState);
    const header = shown.headers.find((item) => item.field === "billing_party");
    expect(header).toMatchObject({ page: null, suggestedPage: 1, canVerify: true, open: true });
    expect(shown.blockerItems.find((item) => item.target?.kind === "header")?.target).toEqual({ kind: "header", field: "billing_party" });
    // What the bar sends with the filled-in box, and what it sent before when staff typed 1.
    await ok(filled, screenCommand({ kind: "header", field: "billing_party", action: "verify", page: header?.suggestedPage }));
    await ok(typed, screenCommand({ kind: "header", field: "billing_party", action: "verify", page: 1 }));
    const saved = await owner.query<{ id: string; hv: Record<string, Record<string, unknown>> }>(
      `SELECT id::text AS id, header_verification AS hv FROM "Invoice" WHERE id = ANY($1::uuid[])`,
      [[typed, filled]],
    );
    const strip = (check: Record<string, unknown> | undefined) => {
      // Each invoice has its own extraction id. Everything else must match.
      const { snapshot, ...rest } = check ?? {};
      const kept = { ...((snapshot ?? {}) as Record<string, unknown>) };
      delete kept.extraction_id;
      return { ...rest, snapshot: kept };
    };
    const byId = new Map(saved.rows.map((row) => [row.id, strip(row.hv.billing_party)]));
    expect(byId.get(filled)).toMatchObject({ status: "verified", page: 1 });
    expect(byId.get(filled)).toEqual(byId.get(typed));
    const after = screenModel((await readReviewState(sqlOf(app), filled, ADA.sub)) as ReviewState);
    expect(after.headers.find((item) => item.field === "billing_party")).toMatchObject({ page: 1, open: false });
  });

  async function act(invoiceId: string, command: ReviewCommand, reviewer: Reviewer = ADA) {
    return runReviewCommand(sqlOf(app), {
      invoiceId,
      reviewer,
      expectedRevision: Number(await revision(invoiceId)),
      command,
    });
  }

  async function ok(invoiceId: string, command: ReviewCommand): Promise<void> {
    expect(await act(invoiceId, command)).toEqual({ ok: true });
  }

  async function refused(invoiceId: string, command: ReviewCommand, message: string): Promise<void> {
    const before = await revision(invoiceId);
    expect(await act(invoiceId, command)).toEqual({ ok: false, message });
    expect(await revision(invoiceId)).toBe(before);
  }

  async function acknowledgeAll(invoiceId: string, reviewer: Reviewer): Promise<void> {
    const row = await owner.query<{ pages: number[] }>(
      `SELECT ARRAY(SELECT jsonb_array_elements_text(extraction_record->'page_set'->'pages')::int) AS pages FROM "Invoice" WHERE id = $1`,
      [invoiceId],
    );
    for (const page of row.rows[0]?.pages ?? []) {
      expect(await acknowledgePage(sqlOf(app), { invoiceId, reviewer, page })).toEqual({ ok: true });
    }
  }

  async function elementState(invoiceId: string, key: string): Promise<Record<string, unknown>> {
    const row = await owner.query(
      `SELECT state, text, page, verification_status FROM "ElementValue" WHERE invoice_id = $1 AND element_key = $2`,
      [invoiceId, key],
    );
    return row.rows[0] ?? {};
  }

  /** SQL blockers, after checking that the TypeScript mirror gives the same list. */
  async function agree(invoiceId: string, reviewer: Reviewer): Promise<Blocker[]> {
    const state = await readReviewState(sqlOf(app), invoiceId, reviewer.sub);
    if (state === null) throw new Error("missing invoice");
    expect(sortBlockers(reviewBlockers(state.input))).toEqual(sortBlockers(state.blockers));
    expect(await ready(invoiceId, reviewer)).toBe(state.blockers.length === 0);
    return state.blockers;
  }

  async function ready(invoiceId: string, reviewer: Reviewer): Promise<boolean> {
    const row = await app.query<{ ready: boolean }>(`SELECT invoice_review_ready($1::uuid, $2) AS ready`, [invoiceId, reviewer.sub]);
    return row.rows[0]?.ready === true;
  }

  async function revision(invoiceId: string): Promise<string> {
    const row = await owner.query<{ review_revision: string }>(
      `SELECT review_revision::text AS review_revision FROM "Invoice" WHERE id = $1`,
      [invoiceId],
    );
    return required(row.rows[0]?.review_revision);
  }

  async function lineField(invoiceId: string, field: string): Promise<Record<string, unknown> | undefined> {
    const row = await owner.query<{ field: Record<string, unknown> }>(
      `SELECT field_verification->$2 AS field FROM "ChargeLine" WHERE invoice_id = $1 AND line_id = 'ln_1'`,
      [invoiceId, field],
    );
    return row.rows[0]?.field;
  }

  async function lineRow(invoiceId: string, lineId: string) {
    const row = await owner.query<{
      rate: string;
      amount: string;
      charged_from: string;
      occurrence_ids: string[] | null;
      container_page: number;
      rate_page: number;
      amount_page: number;
      fv: Record<string, Record<string, unknown>>;
    }>(
      `SELECT money_text(rate) AS rate, money_text(amount) AS amount, charged_from::text AS charged_from, occurrence_ids,
              container_page, rate_page, amount_page, field_verification AS fv
       FROM "ChargeLine" WHERE invoice_id = $1 AND line_id = $2`,
      [invoiceId, lineId],
    );
    return row.rows[0];
  }

  async function seedWorld(name: string): Promise<{ customerId: string; documentId: string }> {
    seq += 1;
    const hash = (randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "")).slice(0, 64);
    const customer = await owner.query<{ id: string }>(
      `INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`,
      [`cfg-${name}-${seq}`, name],
    );
    const customerId = required(customer.rows[0]?.id);
    const document = await owner.query<{ id: string }>(
      `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 32) RETURNING id`,
      [customerId, hash],
    );
    return { customerId, documentId: required(document.rows[0]?.id) };
  }

  async function store(world: { customerId: string; documentId: string }, options: StoreOptions): Promise<string> {
    seq += 1;
    const pages = options.pages ?? 1;
    const pageList = Array.from({ length: pages }, (_, index) => index + 1);
    const extraction = randomUUID();
    const elements = ELEMENT_KEYS.map((key) => {
      const base =
        key === "earliest_return_date"
          ? { key, state: "not_applicable", text: null, value: null, page: null, grounded: null }
          : { key, state: "present", text: "seen", value: "seen", page: 1, grounded: true };
      return { ...base, ...(options.elements?.[key] ?? {}) };
    });
    const header = (field: "invoice_number" | "billing_party" | "billed_party" | "currency") => ({
      page: 1,
      grounded: true,
      ...(options.headers?.[field] ?? {}),
    });
    const lines = (options.lines ?? [{ line_id: "ln_1" }]).map((line) => {
      const page = line.page ?? 1;
      return {
        line_id: line.line_id,
        container: line.container ?? "SLLU0000027",
        charge: line.charge ?? "demurrage",
        charged_from: line.charged_from ?? "2026-02-01",
        charged_to: line.charged_to ?? "2026-02-02",
        days: line.days ?? 2,
        rate: line.rate ?? "10.00",
        amount: line.amount ?? "20.00",
        currency: "USD",
        grounded: true,
        container_page: page,
        charge_page: page,
        from_page: page,
        to_page: page,
        days_page: page,
        rate_page: page,
        amount_page: page,
        field_grounded: {
          container: true,
          charge: true,
          charged_from: true,
          charged_to: true,
          days: true,
          rate: true,
          amount: true,
          ...(line.grounded ?? {}),
        },
        occurrence_ids: line.occurrence_ids ?? null,
        predecessor_line_ids: null,
      };
    });
    const stored = await app.query<{ id: string }>(`SELECT store_extraction($1::jsonb) AS id`, [
      JSON.stringify({
        customer_id: world.customerId,
        document_id: world.documentId,
        invoice_number: `SYN-${seq}`,
        billing_party: "Sample Line",
        billed_party: "Buyer",
        currency: "USD",
        invoice_date: options.invoiceDate ?? null,
        due_date: options.dueDate ?? null,
        page_count: pages,
        unresolved: options.unresolved ?? [],
        extraction_record:
          options.record === "none"
            ? null
            : {
                extraction_policy: "extract-v1",
                extraction_id: extraction,
                page_set: { complete: true, pages: pageList, pdf_page_count: pages, missing: [], duplicate: [], out_of_range: [] },
              },
        element_conflicts: options.conflicts ?? [],
        header_fields: {
          invoice_number: header("invoice_number"),
          billing_party: header("billing_party"),
          billed_party: header("billed_party"),
          currency: header("currency"),
        },
        elements,
        lines,
      }),
    ]);
    return required(stored.rows[0]?.id);
  }
});

function sameBlocker(left: Blocker, right: Blocker): boolean {
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
}

function normalize(blocker: Blocker): Record<string, unknown> {
  return Object.fromEntries(Object.entries(blocker).sort(([a], [b]) => (a < b ? -1 : 1)));
}

function sortBlockers(list: readonly Blocker[]): Record<string, unknown>[] {
  return list.map(normalize).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
}

function sqlOf(client: Client) {
  return {
    async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      const result = await client.query(text, values === undefined ? undefined : [...values]);
      return { rows: result.rows as T[] };
    },
  };
}

function required(value: string | undefined): string {
  if (value === undefined) throw new Error("missing row");
  return value;
}

async function expectDenied(pending: Promise<unknown>): Promise<void> {
  try {
    await pending;
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : "";
    expect(["42501", "P0001"]).toContain(code);
    return;
  }
  throw new Error("the write was allowed");
}

async function ensureDatabase(url: string): Promise<void> {
  const admin = adminClient(url);
  const name = new URL(url).pathname.slice(1);
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${quoteIdent(name)}`);
  } catch (error) {
    if (!(typeof error === "object" && error !== null && "code" in error && error.code === "42P04")) throw error;
  } finally {
    await admin.end();
  }
}

async function dropDatabase(url: string): Promise<void> {
  const admin = adminClient(url);
  const name = new URL(url).pathname.slice(1);
  await admin.connect();
  try {
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [name],
    );
    await admin.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)}`);
  } finally {
    await admin.end();
  }
}

async function ensureAppRole(url: string): Promise<void> {
  const admin = new Client({ connectionString: url });
  await admin.connect();
  try {
    await queryIgnoringDuplicateRole(admin, "CREATE ROLE dd_app LOGIN PASSWORD 'dd_app_test'");
  } finally {
    await admin.end();
  }
}

function adminClient(url: string): Client {
  const admin = new URL(url);
  admin.pathname = "/postgres";
  return new Client({ connectionString: admin.toString() });
}

function quoteIdent(value: string): string {
  if (!/^[a-z0-9_]+$/.test(value)) throw new Error(`unexpected database name ${value}`);
  return `"${value}"`;
}

function oneCarrierConfig(): unknown {
  return {
    id: "one_carrier",
    name: "One Carrier Co",
    fee_pct: "0.25",
    billed_party_role: "direct",
    nvocc: null,
    authorization: {
      document: "auth.pdf",
      signed_on: "2027-01-10",
      valid_until: "2028-01-10",
      covers: ["sample_line"],
    },
    billing_parties: { pursue: ["sample_line"], do_not_pursue: [] },
    lookback_from: "2022-06-16",
    retention_days_after_close: 730,
  };
}

/** A command as the review screen builds it, parsed the way the server action parses it. */
function screenCommand(raw: unknown): ReviewCommand {
  const parsed = parseReviewCommand(raw);
  if (parsed === null) throw new Error("the screen sent a command the server refuses");
  return parsed;
}
