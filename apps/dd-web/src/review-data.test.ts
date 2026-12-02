import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { APPROVAL_PAUSED, customerConfigSchema, ELEMENT_KEYS, type CustomerConfig, type ElementKey } from "dd-core";
import { setApprovalPausedForTests } from "dd-core/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseBillingParty } from "./billing-party";
import { appDatabaseUrl, testDatabaseUrl } from "./db/guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./db/test-role";
import { readBillingChoice, readInvoice, recordApproval, recordBillingParty, type ReviewSql } from "./review-data";
import { runReviewCommand } from "./review-actions";
import type { StoredElement } from "./review-view";

const INVOICE = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const CUSTOMER = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const HASH = "cd".repeat(32);
const AT = "2026-11-17T20:00:00.000Z";

describe("review decisions", () => {
  beforeEach(() => setApprovalPausedForTests(false));
  afterEach(() => setApprovalPausedForTests(true));

  it("refuses to record an approval while approval is paused, before any query", async () => {
    setApprovalPausedForTests(true);
    const ready = fakeSql({ decided: true, settings: { version: 4, config: sampleConfig() }, parties: [party("sample_line", 1)] });
    const approved = await recordApproval(ready, approval("sample_line", 4));
    expect(approved).toEqual({ ok: false, message: APPROVAL_PAUSED });
    expect(ready.calls).toEqual([]);
  });

  it("sends the form's revision, reviewer, party, and settings version to approve_invoice", async () => {
    const ready = fakeSql({ decided: true, settings: { version: 4, config: sampleConfig() }, parties: [party("sample_line", 1)] });
    expect(await recordApproval(ready, approval("sample_line", 4))).toEqual({ ok: true });
    const calls = ready.calls.filter((call) => call.text.includes("approve_invoice"));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.values).toEqual([CUSTOMER, INVOICE, "sub-reviewer", "Ibrahim", 7, "sample_line", 4]);
    expect(ready.calls.some((call) => call.text.includes("INSERT") || /^\s*UPDATE/.test(call.text))).toBe(false);

    const refused = fakeSql({
      decided: true,
      settings: { version: 4, config: sampleConfig() },
      approveError: "View every page before approving.",
    });
    expect(await recordApproval(refused, approval("sample_line", 4))).toEqual({
      ok: false,
      message: "View every page before approving.",
    });
  });

  it("refuses approval when there are no settings, no party, or the party left the current settings", async () => {
    const noSettings = fakeSql({ decided: true, settings: null, parties: [party("sample_line", 1)] });
    expect(await recordApproval(noSettings, approval("sample_line", 1))).toEqual({
      ok: false,
      message: "No settings yet. Add them in customer settings.",
    });

    const noParty = fakeSql({ decided: true, settings: { version: 1, config: sampleConfig() } });
    expect(await recordApproval(noParty, approval(" ", 1))).toEqual({
      ok: false,
      message: "Choose a billing party before approving.",
    });

    const dropped = fakeSql({ decided: true, settings: { version: 2, config: sampleConfig() } });
    expect(await recordApproval(dropped, approval("retired_line", 2))).toEqual({
      ok: false,
      message: "That billing party is not in the current settings.",
    });

    const stale = fakeSql({ decided: true, settings: { version: 3, config: sampleConfig() } });
    expect(await recordApproval(stale, approval("sample_line", 2))).toEqual({
      ok: false,
      message: "That billing party is not in the current settings.",
    });
    for (const sql of [noSettings, noParty, dropped, stale]) {
      expect(sql.calls.some((call) => call.text.includes("approve_invoice"))).toBe(false);
    }
  });

  it("keeps the first billing-party event and approves with the second choice", async () => {
    const settings = { version: 1, config: sampleConfig() };
    const sql = fakeSql({ decided: true, settings, parties: [] });
    const first = await recordBillingParty(sql, {
      invoiceId: INVOICE,
      expectedRevision: 0,
      partyId: "sample_line",
      actor: "Ibrahim",
      reviewerSub: "sub-reviewer",
      at: "2026-11-17T20:01:00.000Z",
      backfill: false,
    });
    expect(first).toEqual({ ok: true });
    const snapshot = structuredClone(sql.parties[0]?.payload);
    settings.version = 2;
    const second = await recordBillingParty(sql, {
      invoiceId: INVOICE,
      expectedRevision: 0,
      partyId: "northbay_line",
      actor: "Ibrahim",
      reviewerSub: "sub-reviewer",
      at: "2026-11-17T20:02:00.000Z",
      backfill: false,
    });
    expect(second).toEqual({ ok: true });
    expect(sql.parties.map((row) => parseBillingParty(row.payload)?.party_id)).toEqual([
      "sample_line",
      "northbay_line",
    ]);
    expect(sql.parties[0]?.payload).toEqual(snapshot);
    expect(parseBillingParty(snapshot)?.settings_version).toBe(1);
    expect(sql.calls.some((call) => /^\s*(UPDATE|DELETE)/.test(call.text))).toBe(false);

    expect(await recordApproval(sql, approval("northbay_line", 2))).toEqual({ ok: true });
    const call = sql.calls.find((row) => row.text.includes("approve_invoice"));
    expect(call?.values.slice(5)).toEqual(["northbay_line", 2]);
  });

  it("backfills an approved invoice once, and refuses any other backfill", async () => {
    const settings = { version: 3, config: sampleConfig() };
    const open = fakeSql({ settings, parties: [] });
    expect(
      await recordBillingParty(open, {
        invoiceId: INVOICE,
        expectedRevision: 0,
        partyId: "sample_line",
        actor: "Ibrahim",
        reviewerSub: "sub-reviewer",
        at: AT,
        backfill: true,
      }),
    ).toEqual({ ok: false, message: "That invoice is not approved." });
    expect(open.parties).toHaveLength(0);

    const approved = fakeSql({ approved: true, settings, parties: [] });
    expect(
      await recordBillingParty(approved, {
        invoiceId: INVOICE,
        expectedRevision: 0,
        partyId: "retired_line",
        actor: "Ibrahim",
        reviewerSub: "sub-reviewer",
        at: AT,
        backfill: true,
      }),
    ).toEqual({ ok: false, message: "That billing party is not in the current settings." });

    const missing = fakeSql({ approved: true, settings: null, parties: [] });
    expect(
      await recordBillingParty(missing, {
        invoiceId: INVOICE,
        expectedRevision: 0,
        partyId: "sample_line",
        actor: "Ibrahim",
        reviewerSub: "sub-reviewer",
        at: AT,
        backfill: true,
      }),
    ).toEqual({ ok: false, message: "This customer has no settings." });

    const once = fakeSql({ approved: true, settings, parties: [] });
    expect(
      await recordBillingParty(once, {
        invoiceId: INVOICE,
        expectedRevision: 0,
        partyId: "cobalt_line",
        actor: "Ibrahim",
        reviewerSub: "sub-reviewer",
        at: AT,
        backfill: true,
      }),
    ).toEqual({ ok: true });
    expect(parseBillingParty(once.parties[0]?.payload)).toEqual({
      invoice_id: INVOICE,
      party_id: "cobalt_line",
      settings_version: 3,
      reviewer_sub: "sub-reviewer",
    });
    expect(
      await recordBillingParty(once, {
        invoiceId: INVOICE,
        expectedRevision: 0,
        partyId: "sample_line",
        actor: "Ibrahim",
        reviewerSub: "sub-reviewer",
        at: "2026-11-17T21:00:00.000Z",
        backfill: true,
      }),
    ).toEqual({ ok: false, message: "A billing party is already set." });
    expect(once.parties).toHaveLength(1);
    expect(
      await recordBillingParty(once, {
        invoiceId: INVOICE,
        expectedRevision: 0,
        partyId: "sample_line",
        actor: "Ibrahim",
        reviewerSub: "sub-reviewer",
        at: "2026-11-17T21:00:00.000Z",
        backfill: false,
      }),
    ).toEqual({ ok: true });
    // A different carrier on an approved invoice goes through change_approved_carrier, which moves the revision.
    const change = once.calls.find((call) => call.text.includes("change_approved_carrier"));
    expect(change?.values).toEqual([CUSTOMER, INVOICE, 0, "sample_line", "sub-reviewer", "Ibrahim"]);

    const recorded = fakeSql({ approved: true, approvalParty: "sample_line", settings, parties: [] });
    expect(
      await recordBillingParty(recorded, {
        invoiceId: INVOICE,
        expectedRevision: 0,
        partyId: "cobalt_line",
        actor: "Ibrahim",
        reviewerSub: "sub-reviewer",
        at: AT,
        backfill: true,
      }),
    ).toEqual({ ok: false, message: "A billing party is already set." });
    expect(recorded.parties).toHaveLength(0);
    expect(recorded.calls.some((call) => /^\s*(UPDATE|DELETE)/.test(call.text))).toBe(false);
  });

  it("offers the current pursue and do-not-pursue parties, and backfill only when none is set", async () => {
    const sql = fakeSql({
      settings: { version: 2, config: sampleConfig() },
      parties: [party("sample_line", 1)],
    });
    const choice = await readBillingChoice(sql, shell(false));
    expect(choice.options).toEqual([
      { id: "sample_line", label: "sample_line" },
      { id: "cobalt_line", label: "cobalt_line" },
      { id: "northbay_line", label: "northbay_line (do not pursue)" },
    ]);
    expect(choice.chosenPartyId).toBe("sample_line");
    expect(choice.canBackfill).toBe(false);
    expect(sql.calls.some((call) => call.text.includes("ORDER BY version DESC") && call.text.includes("LIMIT 1"))).toBe(
      true,
    );

    const bare = fakeSql({ approved: true, settings: { version: 2, config: sampleConfig() }, parties: [] });
    const backfill = await readBillingChoice(bare, shell(true));
    expect(backfill.chosenPartyId).toBeNull();
    expect(backfill.canBackfill).toBe(true);
  });
});

function approval(partyId: string, settingsVersion: number) {
  return {
    invoiceId: INVOICE,
    reviewer: { name: "Ibrahim", sub: "sub-reviewer" },
    expectedRevision: 7,
    partyId,
    settingsVersion,
  };
}

function shell(approved: boolean) {
  return {
    id: INVOICE,
    customerId: CUSTOMER,
    customer: "Harbor Home Goods",
    invoiceNumber: "SYN-1002",
    billingParty: "Sample Line Logistics",
    billedParty: "Harbor Home Goods",
    currency: "USD",
    invoiceDate: "2026-02-25",
    pageCount: 2,
    documentHash: HASH,
    reviewRevision: "0",
    rows: [],
    lines: [],
    decisions: approved
      ? [
          {
            document_hash: HASH,
            element_key: "charge_lines",
            extracted_text: null,
            outcome: "approved" as const,
            review_policy: "review-v1" as const,
            page: null,
            decided_by: "Ibrahim",
            decided_at: AT,
          },
        ]
      : [],
    approved,
    approval: approved ? { decided_by: "Ibrahim", decided_at: AT, review_revision: 0 } : null,
  };
}

function party(partyId: string, version: number) {
  return { payload: { invoice_id: INVOICE, party_id: partyId, settings_version: version } };
}

function sampleConfig(): CustomerConfig {
  return customerConfigSchema.parse({
    id: "harbor_home",
    name: "Harbor Home Goods",
    fee_pct: "0.25",
    billed_party_role: "direct",
    nvocc: null,
    authorization: {
      document: "auth.pdf",
      signed_on: "2027-01-10",
      valid_until: "2028-01-10",
      covers: ["sample_line", "cobalt_line", "northbay_line"],
    },
    billing_parties: {
      pursue: ["sample_line", "cobalt_line"],
      do_not_pursue: ["northbay_line"],
    },
    lookback_from: "2022-06-16",
    retention_days_after_close: 730,
  });
}

function fakeSql(options?: {
  decided?: boolean;
  approved?: boolean;
  approvalParty?: string;
  settings?: { version: number; config: CustomerConfig } | null;
  parties?: { payload: unknown }[];
  acknowledged?: number[];
  approveError?: string;
}): ReviewSql & {
  calls: { text: string; values: readonly unknown[] }[];
  elementRows: StoredElement[];
  parties: { payload: unknown }[];
} {
  const calls: { text: string; values: readonly unknown[] }[] = [];
  const elementRows = ELEMENT_KEYS.map((key) => stored(key, options?.decided === true));
  const parties = options?.parties ?? [];
  const decisions = [
    ...(options?.decided === true
      ? [
          {
            payload: {
              document_hash: HASH,
              element_key: "dispute_contact",
              extracted_text: null,
              outcome: "confirmed_absent",
              page: null,
              decided_by: "Ibrahim",
              decided_at: AT,
            },
          },
        ]
      : []),
    ...(options?.approved === true
      ? [
          {
            payload: {
              document_hash: HASH,
              element_key: "charge_lines",
              extracted_text: null,
              outcome: "approved",
              review_policy: "review-v1",
              page: null,
              decided_by: "Ibrahim",
              decided_at: AT,
              ...(options.approvalParty === undefined
                ? {}
                : { party_id: options.approvalParty, settings_version: 1 }),
            },
          },
        ]
      : []),
  ];
  return {
    calls,
    elementRows,
    parties,
    async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      calls.push({ text, values: values ?? [] });
      if (text === "BEGIN" || text === "COMMIT" || text === "ROLLBACK") return { rows: [] as T[] };
      if (text.includes("approve_invoice")) {
        if (options?.approveError === undefined) return { rows: [] as T[] };
        throw Object.assign(new Error(options.approveError), { code: "P0001" });
      }
      if (text.includes("CustomerConfigVersion")) {
        const settings = options?.settings;
        if (settings === undefined || settings === null) return { rows: [] as T[] };
        return { rows: [{ version: settings.version, config: settings.config }] as unknown as T[] };
      }
      if (text.includes("billing_party_set") && text.includes("INSERT")) {
        parties.push({ payload: JSON.parse(String(values?.[3])) as unknown });
        return { rows: [] as T[] };
      }
      if (text.includes("billing_party_set")) return { rows: parties as unknown as T[] };
      if (text.includes('FROM "PageAcknowledgement"')) {
        expect(values).toEqual([INVOICE, "sub-reviewer"]);
        return { rows: (options?.acknowledged ?? [1, 2]).map((page) => ({ page })) as unknown as T[] };
      }
      if (text.includes("FOR UPDATE") || text.includes('FROM "Invoice"')) {
        return {
          rows: [
            {
              customer_id: CUSTOMER,
              invoice_number: "SYN-1002",
              billing_party: "Sample Line Logistics",
              billed_party: "Harbor Home Goods",
              currency: "USD",
              invoice_date: "2026-02-25",
              page_count: 2,
              review_revision: "0",
              approved: options?.approved === true,
              approval: options?.approved === true ? decisions.at(-1)?.payload ?? null : null,
              display_name: "Harbor Home Goods",
              sha256: HASH,
            },
          ] as unknown as T[],
        };
      }
      if (text.includes('FROM "ElementValue"')) return { rows: elementRows.map(sqlElement) as unknown as T[] };
      if (text.includes('FROM "ChargeLine"')) return { rows: [] as T[] };
      if (text.includes('FROM "AuditEvent"')) return { rows: decisions as unknown as T[] };
      if (text.includes("change_approved_carrier")) return { rows: [] };
      if (text.includes('INSERT INTO "AuditEvent"')) return { rows: [] as T[] };
      throw new Error(`unexpected sql: ${text}`);
    },
  };
}

function stored(key: ElementKey, decided: boolean): StoredElement {
  if (key === "dispute_contact") {
    return decided
      ? { elementKey: key, state: "confirmed_absent", text: null, value: null, page: null, grounded: null }
      : { elementKey: key, state: "suggested_absent", text: null, value: null, page: null, grounded: null };
  }
  if (key === "earliest_return_date") {
    return { elementKey: key, state: "not_applicable", text: null, value: null, page: null, grounded: null };
  }
  return { elementKey: key, state: "present", text: `${key} text`, value: null, page: 1, grounded: true };
}

function sqlElement(row: StoredElement) {
  return {
    element_key: row.elementKey,
    state: row.state,
    text: row.text,
    value: row.value,
    page: row.page,
    grounded: row.grounded,
  };
}

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ACTOR = "Ibrahim";
const REVIEWER = { name: ACTOR, sub: "sub-reviewer" };

describe("staff review commands", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_review_decision_test";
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

  it("updates the current row through the review commands and keeps the original grounding", async () => {
    const world = await seedWorld(owner, "commands");
    const invoiceId = await storeInvoice(app, world);
    const probeId = await storeInvoice(app, world);
    const probe = await owner.query<{ id: string }>(
      `INSERT INTO "ElementValue" (customer_id, invoice_id, element_key, state, text, page, grounded)
       VALUES ($1, $2, 'probe', 'present', 'typed', 1, NULL) RETURNING id`,
      [world.customerId, probeId],
    );
    await expect(
      owner.query(
        `INSERT INTO "ElementValueOrigin" (
           element_value_id, customer_id, invoice_id, element_key, state, text, page, grounded
         ) VALUES ($1, $2, $3, 'probe', 'present', 'typed', 1, NULL)`,
        [probe.rows[0]?.id, world.customerId, probeId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    const sql = sqlOf(app);
    const verified = await runReviewCommand(sql, {
      invoiceId,
      reviewer: REVIEWER,
      expectedRevision: 0,
      command: { kind: "element", key: "billed_party_basis", action: "verify", page: null },
    });
    expect(verified).toEqual({ ok: true });
    const afterVerify = await elementRow(owner, invoiceId, "billed_party_basis");
    expect(afterVerify).toMatchObject({ state: "present", text: "shipper", grounded: false, since_revision: "1" });
    expect(await reviewRevision(owner, invoiceId)).toBe("1");

    const corrected = await runReviewCommand(sql, {
      invoiceId,
      reviewer: REVIEWER,
      expectedRevision: 1,
      command: { kind: "element", key: "billed_party_basis", action: "correct", text: "consignee", page: 1 },
    });
    expect(corrected).toEqual({ ok: true });
    const afterCorrect = await elementRow(owner, invoiceId, "billed_party_basis");
    expect(afterCorrect).toMatchObject({
      state: "present",
      text: "consignee",
      grounded: false,
      since_revision: "2",
    });
    const history = await owner.query<{ text: string | null; effective_from: string; effective_to: string }>(
      `SELECT v.text, v.effective_from::text AS effective_from, v.effective_to::text AS effective_to
       FROM "ElementValueVersion" v
       JOIN "ElementValue" e ON e.id = v.element_value_id
       WHERE e.invoice_id = $1 AND e.element_key = 'billed_party_basis'
       ORDER BY v.effective_from`,
      [invoiceId],
    );
    expect(history.rows).toEqual([
      { text: "shipper", effective_from: "0", effective_to: "1" },
      { text: "shipper", effective_from: "1", effective_to: "2" },
    ]);

    const absent = await runReviewCommand(sql, {
      invoiceId,
      reviewer: REVIEWER,
      expectedRevision: 2,
      command: { kind: "element", key: "dispute_contact", action: "confirm_absent" },
    });
    expect(absent).toEqual({ ok: true });
    const afterAbsent = await elementRow(owner, invoiceId, "dispute_contact");
    expect(afterAbsent).toMatchObject({
      state: "confirmed_absent",
      text: null,
      grounded: null,
      origin_state: "suggested_absent",
      origin_grounded: null,
    });

    const present = await runReviewCommand(sql, {
      invoiceId,
      reviewer: REVIEWER,
      expectedRevision: 3,
      command: {
        kind: "element",
        key: "dispute_info_link",
        action: "mark_present",
        text: "https://carrier.example/dispute",
        page: 1,
      },
    });
    expect(present).toEqual({ ok: true });
    const afterPresent = await elementRow(owner, invoiceId, "dispute_info_link");
    expect(afterPresent).toMatchObject({
      state: "present",
      text: "https://carrier.example/dispute",
      page: 1,
      grounded: null,
      origin_state: "suggested_absent",
      origin_grounded: null,
    });

    const reloaded = await readInvoice(sql, invoiceId);
    expect(reloaded?.rows.find((row) => row.elementKey === "billed_party_basis")).toMatchObject({
      state: "present",
      text: "consignee",
      grounded: false,
    });
    expect(reloaded?.rows.find((row) => row.elementKey === "dispute_contact")).toMatchObject({
      state: "confirmed_absent",
      text: null,
      grounded: null,
    });
    expect(reloaded?.reviewRevision).toBe("4");

    const stale = await runReviewCommand(sql, {
      invoiceId,
      reviewer: REVIEWER,
      expectedRevision: 0,
      command: { kind: "element", key: "billed_party_basis", action: "correct", text: "notify party", page: 1 },
    });
    expect(stale).toEqual({ ok: false, message: "This invoice changed. Reload it and try again." });
    expect((await elementRow(owner, invoiceId, "billed_party_basis")).text).toBe("consignee");
    expect(await reviewRevision(owner, invoiceId)).toBe("4");

    const origins = await owner.query<{ elements: number; lines: number }>(
      `SELECT
         (SELECT count(*)::int FROM "ElementValueOrigin" WHERE invoice_id = $1) AS elements,
         (SELECT count(*)::int FROM "ChargeLineOrigin" WHERE invoice_id = $1) AS lines`,
      [invoiceId],
    );
    expect(origins.rows[0]).toEqual({ elements: ELEMENT_KEYS.length, lines: 2 });

    const audit = await owner.query<{ actor: string; payload: Record<string, unknown> }>(
      `SELECT actor, payload FROM "AuditEvent"
       WHERE customer_id = $1 AND action = 'review_action' AND payload->>'element_key' = 'dispute_contact'`,
      [world.customerId],
    );
    expect(audit.rows).toEqual([
      {
        actor: ACTOR,
        payload: expect.objectContaining({
          document_hash: world.hash,
          action: "confirm_absent",
          reviewer_sub: REVIEWER.sub,
          reviewer_name: ACTOR,
          review_revision: 3,
        }),
      },
    ]);

    await owner.query(
      `UPDATE "ChargeLine" SET retired = true, since_revision = 5
       WHERE invoice_id = $1 AND line_id = 'ln_2'`,
      [invoiceId],
    );
    const withoutRetired = await readInvoice(sql, invoiceId);
    expect(withoutRetired?.lines.map((line) => line.id)).toEqual(["ln_1"]);
  }, 30_000);
});

async function elementRow(db: Client, invoiceId: string, key: string): Promise<Record<string, unknown>> {
  const row = await db.query(
    `SELECT e.state, e.text, e.page, e.grounded, e.since_revision::text AS since_revision,
            o.state AS origin_state, o.grounded AS origin_grounded,
            (SELECT count(*)::int FROM "ElementValueVersion" v WHERE v.element_value_id = e.id) AS versions,
            (SELECT v.effective_from::text FROM "ElementValueVersion" v WHERE v.element_value_id = e.id LIMIT 1) AS effective_from,
            (SELECT v.effective_to::text FROM "ElementValueVersion" v WHERE v.element_value_id = e.id LIMIT 1) AS effective_to,
            (SELECT v.text FROM "ElementValueVersion" v WHERE v.element_value_id = e.id LIMIT 1) AS old_text
     FROM "ElementValue" e
     JOIN "ElementValueOrigin" o ON o.element_value_id = e.id
     WHERE e.invoice_id = $1 AND e.element_key = $2`,
    [invoiceId, key],
  );
  return row.rows[0] ?? {};
}

async function reviewRevision(db: Client, invoiceId: string): Promise<string> {
  const row = await db.query<{ review_revision: string }>(
    `SELECT review_revision::text AS review_revision FROM "Invoice" WHERE id = $1`,
    [invoiceId],
  );
  return row.rows[0]?.review_revision ?? "";
}

async function seedWorld(db: Client, name: string): Promise<{ customerId: string; documentId: string; hash: string }> {
  const hash = (randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "")).slice(0, 64);
  const customer = await db.query<{ id: string }>(
    `INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`,
    [`cfg-${name}-${hash.slice(0, 8)}`, name],
  );
  const customerId = customer.rows[0]?.id;
  if (customerId === undefined) throw new Error("missing customer");
  const document = await db.query<{ id: string }>(
    `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 32) RETURNING id`,
    [customerId, hash],
  );
  const documentId = document.rows[0]?.id;
  if (documentId === undefined) throw new Error("missing document");
  return { customerId, documentId, hash };
}

async function storeInvoice(db: Client, world: { customerId: string; documentId: string }): Promise<string> {
  const elements = ELEMENT_KEYS.map((key) => {
    if (key === "dispute_contact" || key === "dispute_info_link") {
      return { key, state: "suggested_absent", page: null, grounded: null };
    }
    if (key === "earliest_return_date") {
      return { key, state: "not_applicable", page: null, grounded: null };
    }
    if (key === "billed_party_basis") {
      return { key, state: "present", text: "shipper", page: 1, grounded: false };
    }
    return { key, state: "present", text: "seen", value: "seen", page: 1, grounded: true };
  });
  const stored = await db.query<{ id: string }>(`SELECT store_extraction($1::jsonb) AS id`, [
    JSON.stringify({
      customer_id: world.customerId,
      document_id: world.documentId,
      invoice_number: `SYN-${randomUUID().slice(0, 8)}`,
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
      elements,
      lines: ["ln_1", "ln_2"].map((lineId) => ({
        line_id: lineId,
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
      })),
    }),
  ]);
  const id = stored.rows[0]?.id;
  if (id === undefined) throw new Error("missing invoice");
  return id;
}

function sqlOf(client: Client): ReviewSql {
  return {
    async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      const result = await client.query(text, values === undefined ? undefined : [...values]);
      return { rows: result.rows as T[] };
    },
  };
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
