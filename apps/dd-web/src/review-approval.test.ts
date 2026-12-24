import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ELEMENT_KEYS } from "dd-core";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appDatabaseUrl, testDatabaseUrl } from "./db/guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./db/test-role";
import { seedApproval } from "./db/test-approval";
import { transitionFinding } from "./finding-status";
import { readInvoice, readQueue, recordBillingParty } from "./review-data";
import { invoiceReviewReady, type FieldCheck, type FieldSnapshot, type ReviewReadyInput } from "./review-ready";
import { insertSettingsVersion } from "./settings";
import { TEST_DELIVERY } from "./test-delivery";
import { sendByHandForTest } from "./test-send";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NOTE = "A line on this finding was corrected after it was disputed.";
const REVIEWER = "reviewer-sub";

describe("review approval", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let seq = 0;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_review_approval_test";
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

  it("refuses direct writes to protected columns, verification, picks, acknowledgements, and approval events", async () => {
    const world = await seedWorld("protect");
    const invoiceId = await storeReady(app, world, extractionId(1), [1]);
    await expectDenied(app.query(`UPDATE "Invoice" SET approved_revision = 1 WHERE id = $1`, [invoiceId]));
    await expectDenied(app.query(`UPDATE "Invoice" SET review_revision = 1 WHERE id = $1`, [invoiceId]));
    await expectDenied(app.query(`UPDATE "Invoice" SET extraction_record = extraction_record WHERE id = $1`, [invoiceId]));
    await expectDenied(app.query(`UPDATE "Invoice" SET header_verification = header_verification WHERE id = $1`, [invoiceId]));
    await expectDenied(app.query(`UPDATE "ElementValue" SET verification_status = 'verified' WHERE invoice_id = $1`, [invoiceId]));
    await expectDenied(app.query(`UPDATE "ChargeLine" SET field_verification = field_verification WHERE invoice_id = $1`, [invoiceId]));
    await expectDenied(app.query(
      `INSERT INTO "ElementConflictPick" (customer_id, invoice_id, element_key, page, value) VALUES ($1, $2, 'bl_number', 1, 'seen')`,
      [world.customerId, invoiceId],
    ));
    await expectDenied(app.query(
      `INSERT INTO "PageAcknowledgement" (customer_id, invoice_id, extraction_id, reviewer_sub, page)
       VALUES ($1, $2, $3::uuid, $4, 1)`,
      [world.customerId, invoiceId, extractionId(1), REVIEWER],
    ));
    await expectDenied(app.query(
      `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
       VALUES ($1, 'Ada', 'review_decision', '{"outcome":"approved","review_policy":"review-v1"}'::jsonb)`,
      [world.customerId],
    ));
    const status = await owner.query<{ id: string }>(
      `INSERT INTO "FindingStatus" (customer_id, invoice_id, rule, ground, part, line_key)
       VALUES ($1, $2, 'R3', 'billing_error', 'lines', 'ln_1') RETURNING id`,
      [world.customerId, invoiceId],
    );
    const statusId = required(status.rows[0]?.id);
    await expectDenied(app.query(`UPDATE "FindingStatus" SET authorized_amount = 1 WHERE id = $1`, [statusId]));
    await expectDenied(app.query(`UPDATE "FindingStatus" SET mismatch_note = 'no' WHERE id = $1`, [statusId]));
    await expectDenied(app.query(
      `INSERT INTO "FindingStatus" (customer_id, invoice_id, rule, ground, part, line_key, authorized_amount)
       VALUES ($1, $2, 'R4', 'billing_error', 'lines', 'ln_9', 1)`,
      [world.customerId, invoiceId],
    ));
    await app.query(`UPDATE "FindingStatus" SET status = 'validated' WHERE id = $1`, [statusId]);
    const stored = await app.query<{ status: string }>(`SELECT status FROM "FindingStatus" WHERE id = $1`, [statusId]);
    expect(stored.rows[0]?.status).toBe("validated");
  });

  it("refuses a review-v1 approval from a role that does not own approve_invoice", async () => {
    const world = await seedWorld("other-role");
    await owner.query("DROP ROLE IF EXISTS dd_approval_other");
    await owner.query("CREATE ROLE dd_approval_other NOINHERIT");
    await owner.query("GRANT dd_approval_other TO CURRENT_USER");
    await owner.query("GRANT USAGE ON SCHEMA public TO dd_approval_other");
    await owner.query(`GRANT INSERT ON "AuditEvent" TO dd_approval_other`);
    await owner.query("BEGIN");
    try {
      await owner.query("SET LOCAL ROLE dd_approval_other");
      await expectDenied(owner.query(
        `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
         VALUES ($1, 'Ada', 'review_decision', '{"outcome":"approved","review_policy":"review-v1"}'::jsonb)`,
        [world.customerId],
      ));
    } finally {
      await owner.query("ROLLBACK");
    }
    await owner.query("BEGIN");
    try {
      await owner.query(
        `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
         VALUES ($1, 'Ada', 'review_decision', '{"document_hash":"abc","outcome":"approved","review_policy":"review-v1"}'::jsonb)`,
        [world.customerId],
      );
      await owner.query("ROLLBACK");
    } catch (error) {
      await owner.query("ROLLBACK");
      throw error;
    }
  });

  it("keeps definer functions owned outside dd_app and executable by dd_app", async () => {
    // record_finding_send and record_finding_send_delivery are the owner's only (D3a-3 closed the by-hand send): a
    // finding becomes disputed only through a D3 send (begin_dispute_send and record_dispute_send_result).
    // The *_unguarded review bodies run only behind their guards, which refuse a replaced original first.
    const DEFINER_NOT_FOR_APP = [
      "record_finding_send",
      "record_finding_send_delivery",
      "record_element_state_unguarded",
      "apply_line_edits_unguarded",
      "acknowledge_invoice_page_unguarded",
      // Staff matching: helpers of link_charge_line and undo_charge_line_link, and a trigger function.
      "charge_line_link_prepare",
      "charge_line_link_end",
      "charge_line_link_expire_trigger",
      // Sample audits (E3a): trigger functions. They run as triggers; dd_app never calls them.
      "prospect_write_guard",
      "prospect_refused",
      "prospect_finding_status_guard",
      "sample_intake_guard",
      // The stored summary of a decision's repeat warnings. Staff read its hash through staff_sample_matches_seen.
      "sample_match_summary",
      "dispute_needs_authorization",
      "config_authorization_guard",
      "prospect_publish_refused",
      "prospect_report_run_refused",
      "document_sample_guard",
      // Dispute packages (D3a-2): lapse triggers, written by the change that makes a package lapse.
      "dispute_lapse_on_draft_event",
      "dispute_lapse_on_finding_status",
      "dispute_lapse_on_finding_authorization",
      "dispute_lapse_on_contact",
      "dispute_lapse_on_selection",
      "dispute_lapse_on_authorization",
      "dispute_lapse_on_legal_name",
      "dispute_lapse_on_approver_removal",
      // E3b-1a: report export guard and the sample report link helpers, called only from other definer functions.
      "sample_report_export_guard",
      "sample_report_link_until",
      "sample_report_prospect",
      // Sample data purge: the insert guard of its proof table, its helpers, and the per-prospect delete that
      // only sample_purge_finish calls.
      "sample_submission_converted",
      "sample_purge_due_at",
      "sample_purge_insert_guard",
      "sample_purge_prospect",
      // Dispute sending (D3a-3): trigger functions.
      "dispute_package_after_send_guard",
      "dispute_send_live_status_guard",
      "dispute_send_live_authorization_guard",
      // D3a-4a: trigger functions.
      "dispute_correspondence_guard",
      "dispute_package_bounced_guard",
      "dispute_lapse_on_withdrawal",
      // E3b-1b conversion: the writer proof its row guard reads, and helpers called only from the conversion functions.
      "sample_conversion_writing",
      "sample_conversion_manifest",
      "sample_conversion_lock",
      "sample_conversion_held",
    ];
    const functions = await owner.query<{
      name: string;
      owner: string;
      public_execute: boolean;
      app_execute: boolean;
    }>(
      `SELECT p.proname AS name, r.rolname AS owner,
              COALESCE(bool_or(a.grantee = 0), p.proacl IS NULL) AS public_execute,
              has_function_privilege('dd_app', p.oid, 'EXECUTE') AS app_execute
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       JOIN pg_roles r ON r.oid = p.proowner
       LEFT JOIN LATERAL aclexplode(p.proacl) a ON a.privilege_type = 'EXECUTE'
       WHERE n.nspname = 'public' AND p.prosecdef
       GROUP BY p.proname, r.rolname, p.proacl, p.oid`,
    );
    expect(functions.rows.length).toBeGreaterThan(0);
    for (const row of functions.rows) {
      expect(row.owner, row.name).not.toBe("dd_app");
      expect(row.public_execute, row.name).toBe(false);
      const member = await owner.query<{ app_of_owner: boolean; owner_of_app: boolean }>(
        `SELECT
           EXISTS (
             SELECT 1 FROM pg_auth_members m
             JOIN pg_roles member_role ON member_role.oid = m.member
             JOIN pg_roles granted ON granted.oid = m.roleid
             WHERE member_role.rolname = 'dd_app' AND granted.rolname = $1
           ) AS app_of_owner,
           EXISTS (
             SELECT 1 FROM pg_auth_members m
             JOIN pg_roles member_role ON member_role.oid = m.member
             JOIN pg_roles granted ON granted.oid = m.roleid
             WHERE member_role.rolname = $1 AND granted.rolname = 'dd_app'
           ) AS owner_of_app`,
        [row.owner],
      );
      expect(member.rows[0]?.app_of_owner, row.name).toBe(false);
      expect(member.rows[0]?.owner_of_app, row.name).toBe(false);
      if (DEFINER_NOT_FOR_APP.includes(row.name)) {
        // Called only from another definer function. dd_app must not reach it directly.
        expect(row.app_execute, row.name).toBe(false);
      } else if (!row.name.startsWith("portal") && row.name !== "app_customer_id") {
        expect(row.app_execute, row.name).toBe(true);
      }
    }
  });

  it("backfills element grounding only for extract-v1 and never treats a line flag as field grounding", async () => {
    expect(await statusOf("extract-v1", true)).toBe("automatic");
    expect(await statusOf("extract-v1", false)).toBe("ungrounded");
    expect(await statusOf("extract-v1", null)).toBe("needs_reground");
    expect(await statusOf(null, true)).toBe("needs_reground");

    const world = await seedWorld("backfill");
    const invoice = await owner.query<{ id: string }>(
      `INSERT INTO "Invoice" (customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count, extraction_record)
       VALUES ($1, $2, 'SYN-OLD', 'Sample', 'Buyer', 'USD', 1, $3::jsonb) RETURNING id`,
      [world.customerId, world.documentId, JSON.stringify(extractionRecord(extractionId(2), [1]))],
    );
    const invoiceId = required(invoice.rows[0]?.id);
    await owner.query(
      `INSERT INTO "ElementValue" (customer_id, invoice_id, element_key, state, text, value, page, grounded)
       VALUES ($1, $2, 'bl_number', 'present', 'BL', 'BL', 1, true)`,
      [world.customerId, invoiceId],
    );
    await owner.query(
      `INSERT INTO "ChargeLine" (
         customer_id, invoice_id, line_id, container, charge, charged_from, charged_to, days, rate, amount, currency, grounded
       ) VALUES ($1, $2, 'ln_1', 'SLLU0000027', 'demurrage', '2026-02-01', '2026-02-02', 2, 10, 20, 'USD', true)`,
      [world.customerId, invoiceId],
    );
    await owner.query(
      `UPDATE "ElementValue" e
       SET verification_status = element_backfill_status(i.extraction_record->>'extraction_policy', e.grounded),
           since_revision = e.since_revision + 1
       FROM "Invoice" i
       WHERE i.id = e.invoice_id AND e.invoice_id = $1`,
      [invoiceId],
    );
    await owner.query(
      `UPDATE "ChargeLine" l
       SET field_verification = jsonb_build_object(
         'amount', field_verification(NULL, money_text(l.amount), l.amount_page, i.extraction_record->>'extraction_id')
       ),
           since_revision = l.since_revision + 1
       FROM "Invoice" i
       WHERE i.id = l.invoice_id AND l.invoice_id = $1`,
      [invoiceId],
    );
    const element = await owner.query<{ status: string; grounded: boolean }>(
      `SELECT verification_status AS status, grounded FROM "ElementValue" WHERE invoice_id = $1`,
      [invoiceId],
    );
    expect(element.rows[0]).toEqual({ status: "automatic", grounded: true });
    const line = await owner.query<{ status: string; grounded: boolean; amount_grounded: boolean | null }>(
      `SELECT field_verification->'amount'->>'status' AS status, grounded, amount_grounded
       FROM "ChargeLine" WHERE invoice_id = $1`,
      [invoiceId],
    );
    expect(line.rows[0]).toEqual({ status: "needs_reground", grounded: true, amount_grounded: null });
  });

  it("stores automatic or ungrounded only from the field boolean, and keeps lineage on the origin", async () => {
    const world = await seedWorld("ground");
    const invoiceId = await storeReady(app, world, extractionId(3), [1], {
      lineGrounded: true,
      amountGrounded: false,
      occurrenceIds: ["occ-1"],
      predecessorLineIds: ["ln_0"],
    });
    const line = await owner.query<{
      grounded: boolean;
      amount_grounded: boolean;
      amount_status: string;
      charge_page: number;
      origin_charge_page: number;
      occurrence_ids: string[];
      predecessor_line_ids: string[];
    }>(
      `SELECT l.grounded, l.amount_grounded, l.field_verification->'amount'->>'status' AS amount_status,
              l.charge_page, o.charge_page AS origin_charge_page, o.occurrence_ids, o.predecessor_line_ids
       FROM "ChargeLine" l
       JOIN "ChargeLineOrigin" o ON o.charge_line_id = l.id
       WHERE l.invoice_id = $1`,
      [invoiceId],
    );
    expect(line.rows[0]).toEqual({
      grounded: true,
      amount_grounded: false,
      amount_status: "ungrounded",
      charge_page: 1,
      origin_charge_page: 1,
      occurrence_ids: ["occ-1"],
      predecessor_line_ids: ["ln_0"],
    });
    const absent = await owner.query<{ status: string }>(
      `SELECT verification_status AS status FROM "ElementValue"
       WHERE invoice_id = $1 AND element_key = 'earliest_return_date'`,
      [invoiceId],
    );
    expect(absent.rows[0]?.status).toBe("not_applicable");
    await expect(owner.query(`UPDATE "ElementValue" SET grounded = false WHERE invoice_id = $1 AND element_key = 'bl_number'`, [invoiceId]))
      .rejects.toThrow(/original grounding cannot be rewritten/);
    await expect(owner.query(`UPDATE "Invoice" SET element_conflicts = '[]'::jsonb WHERE id = $1`, [invoiceId]))
      .rejects.toThrow(/stored conflict cannot be changed/);
  });

  it("agrees with invoice_review_ready, including page, value, coverage, and missing rows", async () => {
    const world = await seedWorld("ready");
    const readyId = await storeReady(app, world, extractionId(4), [1, 2]);
    await expectReady(readyId, REVIEWER, false);
    await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [world.customerId, readyId, REVIEWER]);
    await expectReady(readyId, REVIEWER, false);
    const before = await revision(readyId);
    await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 2)`, [world.customerId, readyId, REVIEWER]);
    expect(await revision(readyId)).toBe(before);
    await expectReady(readyId, REVIEWER, true);
    await expectReady(readyId, "someone-else", false);

    // A page change is a correction: it bumps the field version and records the staff check.
    await app.query(
      `SELECT record_element_state($1::uuid, $2::uuid, 0, 'bl_number', 'correct', 'seen', NULL, 2, NULL, NULL, $3, 'Ada')`,
      [world.customerId, readyId, REVIEWER],
    );
    const moved = await owner.query<{ status: string; field_version: string }>(
      `SELECT verification_status AS status, field_version::text AS field_version
       FROM "ElementValue" WHERE invoice_id = $1 AND element_key = 'bl_number'`,
      [readyId],
    );
    expect(moved.rows[0]).toEqual({ status: "corrected", field_version: "2" });
    await expectReady(readyId, REVIEWER, true);
    // A stored value that no longer matches its check is not ready.
    await owner.query(
      `UPDATE "ElementValue" SET text = 'moved', since_revision = since_revision + 1
       WHERE invoice_id = $1 AND element_key = 'bl_number'`,
      [readyId],
    );
    await expectReady(readyId, REVIEWER, false);

    const valueId = await storeReady(app, world, extractionId(5), [1]);
    await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [world.customerId, valueId, REVIEWER]);
    await app.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [
      world.customerId,
      JSON.stringify({
        actor: "Ada",
        reviewer_sub: REVIEWER,
        expected: [{ invoice_id: valueId, review_revision: 0 }],
        updates: [{ invoice_id: valueId, line_id: "ln_1", amount: "21.00", amount_page: 1, verification: "correct" }],
        retire: [],
        insert: [],
      }),
    ]);
    const amount = await owner.query<{ status: string }>(
      `SELECT field_verification->'amount'->>'status' AS status FROM "ChargeLine" WHERE invoice_id = $1`,
      [valueId],
    );
    expect(amount.rows[0]?.status).toBe("corrected");
    await expectReady(valueId, REVIEWER, true);
    // A currency correction leaves amount and rate changed since they were checked.
    await app.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [
      world.customerId,
      JSON.stringify({
        actor: "Ada",
        reviewer_sub: REVIEWER,
        expected: [{ invoice_id: valueId, review_revision: 1 }],
        header: [{ invoice_id: valueId, field: "currency", action: "correct", value: "EUR", page: 1 }],
      }),
    ]);
    await expectReady(valueId, REVIEWER, false);

    const emptyPages = await storeReady(app, world, extractionId(6), [1]);
    await owner.query(
      `UPDATE "Invoice" SET extraction_record = jsonb_set(extraction_record, '{page_set,pages}', '[]'::jsonb) WHERE id = $1`,
      [emptyPages],
    );
    await expectReady(emptyPages, REVIEWER, false);
    const missingRecord = await storeReady(app, world, extractionId(7), [1]);
    await owner.query(`UPDATE "Invoice" SET extraction_record = NULL WHERE id = $1`, [missingRecord]);
    await expectReady(missingRecord, REVIEWER, false);

    const document = await owner.query<{ id: string }>(
      `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 16) RETURNING id`,
      [world.customerId, randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "").slice(0, 32)],
    );
    const partial = await owner.query<{ id: string }>(
      `INSERT INTO "Invoice" (
         customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count,
         unresolved, extraction_record, header_verification
       ) VALUES ($1, $2, 'SYN-PART', 'Sample', 'Buyer', 'USD', 1, '[]'::jsonb, $3::jsonb, $4::jsonb) RETURNING id`,
      [
        world.customerId,
        required(document.rows[0]?.id),
        JSON.stringify(extractionRecord(extractionId(8), [1])),
        JSON.stringify(headerVerification(extractionId(8))),
      ],
    );
    const partialId = required(partial.rows[0]?.id);
    for (const key of ELEMENT_KEYS) {
      if (key === "bl_number") continue;
      const absent = key === "earliest_return_date";
      await owner.query(
        `INSERT INTO "ElementValue" (
           customer_id, invoice_id, element_key, state, text, value, page, grounded,
           verification_status, field_version, verification_snapshot
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, $10::jsonb)`,
        [
          world.customerId,
          partialId,
          key,
          absent ? "not_applicable" : "present",
          absent ? null : "seen",
          absent ? null : "seen",
          absent ? null : 1,
          absent ? null : true,
          absent ? "not_applicable" : "automatic",
          JSON.stringify(snapshot(absent ? "not_applicable" : "seen", absent ? null : 1, extractionId(8))),
        ],
      );
    }
    await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [world.customerId, partialId, REVIEWER]);
    await expectReady(partialId, REVIEWER, false);

    const wrongAck = await storeReady(app, world, extractionId(14), [1]);
    await owner.query(
      `INSERT INTO "PageAcknowledgement" (customer_id, invoice_id, extraction_id, reviewer_sub, page)
       VALUES ($1, $2, $3::uuid, $4, 1)`,
      [world.customerId, wrongAck, extractionId(99), REVIEWER],
    );
    await expectReady(wrongAck, REVIEWER, false);
    await owner.query(
      `UPDATE "Invoice" SET extraction_record = jsonb_set(extraction_record, '{page_set,pages}', '[1.5]'::jsonb) WHERE id = $1`,
      [wrongAck],
    );
    await expectReady(wrongAck, REVIEWER, false);
  });

  it("refuses a conflict pick whose saved text and page are not that candidate", async () => {
    const world = await seedWorld("pick");
    const conflicts = [{
      key: "billed_party_basis",
      values: [
        { text: "shipper", page: 1 },
        { text: "consignee", page: 2 },
        { text: "notify", page: 3 },
      ],
    }];
    const invoiceId = await storeReady(app, world, extractionId(9), [1], { conflicts });
    await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [world.customerId, invoiceId, REVIEWER]);
    await expectReady(invoiceId, REVIEWER, false);
    await expect(app.query(
      `SELECT record_element_state($1::uuid, $2::uuid, 0, 'billed_party_basis', 'pick', 'notify', NULL, 9, $3::jsonb, 'Arrival notice', $4, 'Ada')`,
      [world.customerId, invoiceId, JSON.stringify({ page: 9, value: "notify" }), REVIEWER],
    )).rejects.toThrow(/not on the invoice/);
    await expect(app.query(
      `SELECT record_element_state($1::uuid, $2::uuid, 0, 'billed_party_basis', 'pick', 'seen', NULL, 1, $3::jsonb, 'Arrival notice', $4, 'Ada')`,
      [world.customerId, invoiceId, JSON.stringify({ page: 3, value: "notify" }), REVIEWER],
    )).rejects.toThrow(/saved text and page/);
    await expectReady(invoiceId, REVIEWER, false);
    await expect(owner.query(`UPDATE "Invoice" SET element_conflicts = '[]'::jsonb WHERE id = $1`, [invoiceId]))
      .rejects.toThrow(/stored conflict cannot be changed/);
    const stored = await owner.query<{ text: string; page: number; conflicts: unknown }>(
      `SELECT e.text, e.page, i.element_conflicts AS conflicts
       FROM "ElementValue" e JOIN "Invoice" i ON i.id = e.invoice_id
       WHERE e.invoice_id = $1 AND e.element_key = 'billed_party_basis'`,
      [invoiceId],
    );
    expect(stored.rows[0]?.text).toBe("seen");
    expect(stored.rows[0]?.page).toBe(1);
    expect(stored.rows[0]?.conflicts).toEqual(conflicts);
  });

  it("stops counting an approval after a correction until the revision is approved again", async () => {
    const world = await seedWorld("current");
    const invoiceId = await storeReady(app, world, extractionId(20), [1]);
    await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [world.customerId, invoiceId, REVIEWER]);
    await approveInvoice(world.customerId, world.hash);
    const eligibility = await owner.query<{ eligibility_revision: string }>(
      `SELECT eligibility_revision::text AS eligibility_revision FROM "Customer" WHERE id = $1`,
      [world.customerId],
    );
    const runId = await insertRun(
      world.customerId,
      [invoiceId],
      { [invoiceId]: await revision(invoiceId) },
      required(eligibility.rows[0]?.eligibility_revision),
      false,
    );
    const sql = sqlOf(owner);
    const before = await approvedNow(world.customerId, invoiceId, runId);
    expect(before).toBe(true);
    expect((await readInvoice(sql, invoiceId))?.approved).toBe(true);
    const queuedBefore = await readQueue(sql);
    expect(queuedBefore.invoices.some((invoice) => invoice.id === invoiceId)).toBe(false);

    await app.query(
      `SELECT record_element_state($1::uuid, $2::uuid, $3::bigint, 'bl_number', 'correct', 'changed', NULL, 1, NULL, NULL, $4, 'Ada')`,
      [world.customerId, invoiceId, await revision(invoiceId), REVIEWER],
    );
    const after = await approvedNow(world.customerId, invoiceId, runId);
    expect(after).toBe(false);
    const loaded = await readInvoice(sql, invoiceId);
    expect(loaded?.approved).toBe(false);
    expect(loaded?.approval).toBeNull();
    const queued = await readQueue(sql);
    expect(queued.invoices.some((invoice) => invoice.id === invoiceId)).toBe(true);

    // Moving approved_revision alone does not approve: the current approval event names the old revision.
    await owner.query(`UPDATE "Invoice" SET approved_revision = review_revision WHERE id = $1`, [invoiceId]);
    const moved = await owner.query<{ approved: boolean }>(
      `SELECT invoice_is_approved($1::uuid, $2::uuid) AS approved`,
      [world.customerId, invoiceId],
    );
    expect(moved.rows[0]?.approved).toBe(false);
    await approveInvoice(world.customerId, world.hash);
    expect(await approvedNow(world.customerId, invoiceId, runId)).toBe(false);
    const fresh = await insertRun(
      world.customerId,
      [invoiceId],
      { [invoiceId]: await revision(invoiceId) },
      required((await owner.query<{ eligibility_revision: string }>(
        `SELECT eligibility_revision::text AS eligibility_revision FROM "Customer" WHERE id = $1`,
        [world.customerId],
      )).rows[0]?.eligibility_revision),
      false,
    );
    expect(await approvedNow(world.customerId, invoiceId, fresh)).toBe(true);
    expect((await readInvoice(sql, invoiceId))?.approved).toBe(true);
    expect((await readQueue(sql)).invoices.some((invoice) => invoice.id === invoiceId)).toBe(false);
  });

  it("fails closed on partial verification, zero live lines, currency, and unreadable text", async () => {
    const world = await seedWorld("closed");
    const invoiceId = await storeReady(app, world, extractionId(21), [1]);
    await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [world.customerId, invoiceId, REVIEWER]);
    await expectReady(invoiceId, REVIEWER, true);

    await owner.query(
      `UPDATE "ElementValue"
       SET verification_snapshot = verification_snapshot - 'page', since_revision = since_revision + 1
       WHERE invoice_id = $1 AND element_key = 'invoice_date'`,
      [invoiceId],
    );
    await expectReady(invoiceId, REVIEWER, false);

    const bare = await storeReady(app, world, extractionId(22), [1]);
    await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [world.customerId, bare, REVIEWER]);
    await owner.query(
      `UPDATE "ElementValue" SET verification_snapshot = '{}'::jsonb, since_revision = since_revision + 1
       WHERE invoice_id = $1 AND element_key = 'bl_number'`,
      [bare],
    );
    await expectReady(bare, REVIEWER, false);

    const typed = await storeReady(app, world, extractionId(23), [1]);
    await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [world.customerId, typed, REVIEWER]);
    await owner.query(
      `UPDATE "ElementValue"
       SET verification_snapshot = jsonb_set(verification_snapshot, '{page}', '"1"'::jsonb),
           since_revision = since_revision + 1
       WHERE invoice_id = $1 AND element_key = 'total_due'`,
      [typed],
    );
    await expectReady(typed, REVIEWER, false);

    const empty = await storeReady(app, world, extractionId(24), [1], { lines: false });
    await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [world.customerId, empty, REVIEWER]);
    await expectReady(empty, REVIEWER, false);

    await expect(storeReady(app, world, extractionId(25), [1], { lineCurrency: "EUR" })).rejects.toThrow(/currency/);
    const money = await storeReady(app, world, extractionId(26), [1]);
    await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [world.customerId, money, REVIEWER]);
    await owner.query(
      `UPDATE "ChargeLine" SET currency = 'EUR', since_revision = since_revision + 1 WHERE invoice_id = $1`,
      [money],
    );
    await expectReady(money, REVIEWER, false);
    // A line has no currency of its own to correct. A mismatched line is refused, not silently fixed.
    await expect(app.query(
      `SELECT apply_line_edits($1::uuid, $2::jsonb)`,
      [world.customerId, JSON.stringify({
        actor: "Ada",
        reviewer_sub: REVIEWER,
        expected: [{ invoice_id: money, review_revision: Number(await revision(money)) }],
        updates: [{ invoice_id: money, line_id: "ln_1", currency: "USD", amount: "20.00", amount_page: 1, verification: "correct" }],
        retire: [],
        insert: [],
      })],
    )).rejects.toThrow("A line currency has to match the invoice currency.");

    const unread = await storeReady(app, world, extractionId(27), [1], { unreadable: true });
    const unreadRow = await owner.query<{ status: string; grounded: boolean }>(
      `SELECT verification_status AS status, grounded FROM "ElementValue"
       WHERE invoice_id = $1 AND element_key = 'bl_number'`,
      [unread],
    );
    // On an extract-v1 read, unreadable text is ungrounded: staff can correct it, not verify it.
    expect(unreadRow.rows[0]).toEqual({ status: "ungrounded", grounded: true });
    await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [world.customerId, unread, REVIEWER]);
    await expectReady(unread, REVIEWER, false);
  });

  it("requires the page list to be exactly 1 through page_count", async () => {
    const world = await seedWorld("pages");
    const invoiceId = await storeReady(app, world, extractionId(28), [1]);
    await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [world.customerId, invoiceId, REVIEWER]);
    await expectReady(invoiceId, REVIEWER, true);
    const cases: [string[], string][] = [
      [["page_set", "pages"], "[1, 1]"],
      [["page_set", "pages"], "[2]"],
      [["page_set", "pages"], "[1, null]"],
      [["page_set", "pdf_page_count"], "2"],
    ];
    for (const [path, value] of cases) {
      await owner.query(
        `UPDATE "Invoice" SET extraction_record = jsonb_set(extraction_record, $2::text[], $3::jsonb) WHERE id = $1`,
        [invoiceId, path, value],
      );
      await expectReady(invoiceId, REVIEWER, false);
      await owner.query(
        `UPDATE "Invoice"
         SET extraction_record = jsonb_set(
           jsonb_set(extraction_record, '{page_set,pages}', '[1]'::jsonb),
           '{page_set,pdf_page_count}',
           '1'::jsonb
         )
         WHERE id = $1`,
        [invoiceId],
      );
      await expectReady(invoiceId, REVIEWER, true);
    }
    await owner.query(
      `UPDATE "ElementValue"
       SET page = 2,
           verification_snapshot = jsonb_set(verification_snapshot, '{page}', '2'::jsonb),
           since_revision = since_revision + 1
       WHERE invoice_id = $1 AND element_key = 'rates'`,
      [invoiceId],
    );
    await expectReady(invoiceId, REVIEWER, false);
  });

  it("writes a version for a verification-only change and leaves unknown lineage null", async () => {
    const world = await seedWorld("version");
    const invoiceId = await storeReady(app, world, extractionId(29), [1]);
    const before = await revision(invoiceId);
    await owner.query(
      `UPDATE "ElementValue"
       SET verification_status = 'verified', since_revision = since_revision + 1
       WHERE invoice_id = $1 AND element_key = 'dispute_contact'`,
      [invoiceId],
    );
    expect(await revision(invoiceId)).not.toBe(before);
    const version = await owner.query<{ status: string; field_version: string }>(
      `SELECT verification_status AS status, field_version::text AS field_version
       FROM "ElementValueVersion" WHERE invoice_id = $1 AND element_key = 'dispute_contact'`,
      [invoiceId],
    );
    expect(version.rows[0]).toEqual({ status: "automatic", field_version: "1" });
    const line = await owner.query<{ occurrence_ids: string[] | null; predecessor_line_ids: string[] | null }>(
      `SELECT occurrence_ids, predecessor_line_ids FROM "ChargeLine" WHERE invoice_id = $1`,
      [invoiceId],
    );
    expect(line.rows[0]).toEqual({ occurrence_ids: null, predecessor_line_ids: null });
  });

  it("approves a stored review that passes, and refuses it before every page was viewed", async () => {
    const world = await seedWorld("approve");
    const invoiceId = await storeReady(app, world, extractionId(10), [1]);
    const config = await owner.query<{ config_id: string }>(`SELECT config_id FROM "Customer" WHERE id = $1`, [world.customerId]);
    const yaml = fs
      .readFileSync(path.resolve(webRoot, "../../fixtures/config/harbor_home.yaml"), "utf8")
      .replace(/^id: harbor_home/m, `id: ${required(config.rows[0]?.config_id)}`);
    const settings = await insertSettingsVersion(sqlOf(app), { customerId: world.customerId, yaml: `${yaml.trimEnd()}\nbilling_party_kinds:\n  sample_line: ocean_carrier\n`, actor: "Ada" });
    if (!settings.ok) throw new Error(JSON.stringify(settings.problems));
    const chosen = await recordBillingParty(sqlOf(app), {
      invoiceId,
      expectedRevision: Number(await revision(invoiceId)),
      partyId: "sample_line",
      actor: "Ada",
      reviewerSub: REVIEWER,
      at: new Date().toISOString(),
      backfill: false,
    });
    expect(chosen).toEqual({ ok: true });
    const approve = async () =>
      app.query(`SELECT approve_invoice($1::uuid, $2::uuid, $3, 'Ada', $4::bigint, 'sample_line', $5::integer)`, [
        world.customerId,
        invoiceId,
        REVIEWER,
        await revision(invoiceId),
        settings.version,
      ]);
    await expectReady(invoiceId, REVIEWER, false);
    await expect(approve()).rejects.toThrow("This invoice is not ready for approval.");
    await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [world.customerId, invoiceId, REVIEWER]);
    await expectReady(invoiceId, REVIEWER, true);
    await approve();
    const approved = await owner.query<{ approved: boolean; approved_by: string | null }>(
      `SELECT invoice_is_approved(customer_id, id) AS approved, approved_by FROM "Invoice" WHERE id = $1`,
      [invoiceId],
    );
    expect(approved.rows[0]).toEqual({ approved: true, approved_by: REVIEWER });
  });

  it("approves an invoice whose carrier is listed for checking only (audit_parties), and still refuses an unlisted one", async () => {
    const world = await seedWorld("audit-party");
    const invoiceId = await storeReady(app, world, extractionId(12), [1]);
    const config = await owner.query<{ config_id: string }>(`SELECT config_id FROM "Customer" WHERE id = $1`, [world.customerId]);
    // Check only exists only with no authorization on file, which only a customer that came from a sample audit
    // may have. This one is such a customer, converted and still waiting for its signed authorization.
    const submission = await owner.query<{ id: string }>(
      `INSERT INTO "SampleSubmission" (token_hash, email, contact_name, company, ip_hash, status, statement_version, finalized_at)
       VALUES ($1, 'dana@audit-party.com', 'Dana Reyes', 'Audit Party Test', $2, 'received', 'v1', now()) RETURNING id`,
      [randomBytes(32), "a".repeat(64)],
    );
    await owner.query(`INSERT INTO "SampleProspect" (submission_id, customer_id) VALUES ($1, $2)`, [required(submission.rows[0]?.id), world.customerId]);
    const signed = [
      `id: ${required(config.rows[0]?.config_id)}`,
      "name: Audit Party Test",
      'fee_pct: "0.25"',
      "billed_party_role: direct",
      "nvocc: null",
      "authorization:",
      "  document: auth.pdf",
      "  signed_on: 2027-01-10",
      "  valid_until: 2028-01-10",
      "  covers: [cobalt_line]",
      "billing_parties:",
      "  pursue: [cobalt_line]",
      "  do_not_pursue: []",
      "audit_parties: [sample_line]",
      "billing_party_kinds:",
      "  sample_line: ocean_carrier",
      "lookback_from: 2022-06-16",
      "retention_days_after_close: 730",
      "",
    ].join("\n");
    // Beside a signed authorization, a check-only carrier is refused: it would reach drafts and the portal as disputable.
    expect(await insertSettingsVersion(sqlOf(app), { customerId: world.customerId, yaml: signed, actor: "Ada" })).toEqual({
      ok: false,
      problems: [{ path: "audit_parties", message: "check only needs authorization to be null; mark each carrier pursue or do not pursue" }],
    });
    const yaml = [
      `id: ${required(config.rows[0]?.config_id)}`,
      "name: Audit Party Test",
      'fee_pct: "0.25"',
      "billed_party_role: direct",
      "nvocc: null",
      "authorization: null",
      "billing_parties:",
      "  pursue: []",
      "  do_not_pursue: []",
      "audit_parties: [sample_line]",
      "billing_party_kinds:",
      "  sample_line: ocean_carrier",
      "lookback_from: 2022-06-16",
      "retention_days_after_close: 730",
      "",
    ].join("\n");
    const settings = await insertSettingsVersion(sqlOf(app), { customerId: world.customerId, yaml, actor: "Ada" });
    if (!settings.ok) throw new Error(JSON.stringify(settings.problems));
    // The check-only carrier gets a Biller like any listed carrier, so staff can choose it.
    const biller = await owner.query(`SELECT 1 FROM "Biller" WHERE customer_id = $1 AND party_id = 'sample_line'`, [world.customerId]);
    expect(biller.rowCount).toBe(1);
    expect(
      await recordBillingParty(sqlOf(app), {
        invoiceId,
        expectedRevision: Number(await revision(invoiceId)),
        partyId: "sample_line",
        actor: "Ada",
        reviewerSub: REVIEWER,
        at: new Date().toISOString(),
        backfill: false,
      }),
    ).toEqual({ ok: true });
    await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [world.customerId, invoiceId, REVIEWER]);
    const approve = async (party: string) =>
      app.query(`SELECT approve_invoice($1::uuid, $2::uuid, $3, 'Ada', $4::bigint, $5, $6::integer)`, [
        world.customerId,
        invoiceId,
        REVIEWER,
        await revision(invoiceId),
        party,
        settings.version,
      ]);
    await expect(approve("harbor_line")).rejects.toThrow("That billing party is not in the current settings.");
    await approve("sample_line");
    const approved = await owner.query<{ approved: boolean }>(
      `SELECT invoice_is_approved(customer_id, id) AS approved FROM "Invoice" WHERE id = $1`,
      [invoiceId],
    );
    expect(approved.rows[0]?.approved).toBe(true);
    // Checking is not disputing: the send gate still needs the carrier in billing_parties.pursue.
    const pursue = await owner.query<{ listed: boolean; pursued: boolean }>(
      `SELECT config_lists_party(config, 'sample_line') AS listed,
              COALESCE(config->'billing_parties'->'pursue', '[]'::jsonb) ? 'sample_line' AS pursued
       FROM "CustomerConfigVersion" WHERE customer_id = $1 AND version = $2`,
      [world.customerId, settings.version],
    );
    expect(pursue.rows[0]).toEqual({ listed: true, pursued: false });
  });

  it("review time never makes an invoice ready, changes its revision, or blocks approval", async () => {
    const world = await seedWorld("timer");
    const invoiceId = await storeReady(app, world, extractionId(41), [1]);
    const config = await owner.query<{ config_id: string }>(`SELECT config_id FROM "Customer" WHERE id = $1`, [world.customerId]);
    const yaml = fs
      .readFileSync(path.resolve(webRoot, "../../fixtures/config/harbor_home.yaml"), "utf8")
      .replace(/^id: harbor_home/m, `id: ${required(config.rows[0]?.config_id)}`);
    const settings = await insertSettingsVersion(sqlOf(app), { customerId: world.customerId, yaml: `${yaml.trimEnd()}\nbilling_party_kinds:\n  sample_line: ocean_carrier\n`, actor: "Ada" });
    if (!settings.ok) throw new Error(JSON.stringify(settings.problems));
    expect(
      await recordBillingParty(sqlOf(app), {
        invoiceId,
        expectedRevision: Number(await revision(invoiceId)),
        partyId: "sample_line",
        actor: "Ada",
        reviewerSub: REVIEWER,
        at: new Date().toISOString(),
        backfill: false,
      }),
    ).toEqual({ ok: true });
    const logTime = () =>
      app.query(`SELECT record_review_time($1::uuid, $2::uuid, $3, $4::uuid, 1, 60)`, [world.customerId, invoiceId, REVIEWER, randomUUID()]);
    const before = await revision(invoiceId);
    // Time on the screen is not a page check: still not ready, same revision.
    await logTime();
    await expectReady(invoiceId, REVIEWER, false);
    expect(await revision(invoiceId)).toBe(before);
    await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [world.customerId, invoiceId, REVIEWER]);
    await expectReady(invoiceId, REVIEWER, true);
    const ready = await revision(invoiceId);
    await logTime();
    expect(await revision(invoiceId)).toBe(ready);
    await app.query(`SELECT approve_invoice($1::uuid, $2::uuid, $3, 'Ada', $4::bigint, 'sample_line', $5::integer)`, [
      world.customerId,
      invoiceId,
      REVIEWER,
      ready,
      settings.version,
    ]);
    // Time sent after approval is not stored, and the approval stays current.
    const after = await logTime();
    expect(after.rows[0]?.record_review_time).toBe(0);
    const approved = await owner.query<{ approved: boolean }>(
      `SELECT invoice_is_approved(customer_id, id) AS approved FROM "Invoice" WHERE id = $1`,
      [invoiceId],
    );
    expect(approved.rows[0]?.approved).toBe(true);
    expect(await revision(invoiceId)).toBe(ready);
  });

  it("authorizes from the stored finding, refuses a second authorization, and refuses a changed claim", async () => {
    const world = await seedWorld("claim");
    const first = await storeReady(app, world, extractionId(11), [1]);
    const second = await storeReady(app, world, extractionId(12), [1]);
    await approveInvoice(world.customerId, world.hash);
    const runId = await insertRun(world.customerId, [first, second], { [first]: "0", [second]: "0" }, "0", true);
    const statusId = await insertStatus(world.customerId, first, "approved", "ln_1");
    await insertFinding(world.customerId, first, runId, statusId, "20.00");
    await app.query(
      `SELECT set_finding_authorization($1::uuid, $2::uuid, $3::uuid, 'sub-ada', 'Ada', 'staff', 'Email on May 2')`,
      [world.customerId, statusId, runId],
    );
    await expect(app.query(
      `SELECT set_finding_authorization($1::uuid, $2::uuid, $3::uuid, 'sub-ada', 'Ada', 'staff', 'Email on May 2')`,
      [world.customerId, statusId, runId],
    )).rejects.toThrow("This finding is already authorized.");
    const stored = await owner.query<{ amount: string; currency: string; convention: string; by: string }>(
      `SELECT authorized_amount::text AS amount, authorized_currency AS currency, authorized_convention AS convention,
              authorized_by AS by
       FROM "FindingStatus" WHERE id = $1`,
      [statusId],
    );
    expect(stored.rows[0]).toEqual({ amount: "20.00", currency: "USD", convention: "day0", by: "sub-ada" });
    const history = await owner.query<{ amount: string; by: string; name: string; source: string; reference: string }>(
      `SELECT authorized_amount::text AS amount, authorized_by AS by, authorized_by_name AS name,
              approval_source AS source, approval_reference AS reference
       FROM "FindingAuthorization" WHERE finding_status_id = $1 ORDER BY created_at, id`,
      [statusId],
    );
    expect(history.rows).toEqual([
      { amount: "20.00", by: "sub-ada", name: "Ada", source: "staff", reference: "Email on May 2" },
    ]);

    await app.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [
      world.customerId,
      JSON.stringify({
        actor: "Ada",
        reviewer_sub: REVIEWER,
        expected: [{ invoice_id: second, review_revision: 0 }],
        updates: [{ invoice_id: second, line_id: "ln_1", amount: "1.00", amount_page: 1, verification: "correct" }],
        retire: [],
        insert: [],
      }),
    ]);
    await seedApproval(owner, world.customerId, {
      document_hash: world.hash,
      invoice_id: second,
      element_key: "charge_lines",
      extracted_text: null,
      outcome: "approved",
      page: null,
      decided_by: "Ada",
      decided_at: "2026-12-01T12:00:00.000Z",
      review_policy: "review-v1",
    });
    const eligibility = await owner.query<{ eligibility: string }>(
      `SELECT eligibility_revision::text AS eligibility FROM "Customer" WHERE id = $1`,
      [world.customerId],
    );
    const nextRun = await insertRun(
      world.customerId,
      [first, second],
      { [first]: "0", [second]: "1" },
      required(eligibility.rows[0]?.eligibility),
      false,
    );
    await insertFinding(world.customerId, first, nextRun, statusId, "30.00");
    const submission = await app.query<{ id: string }>(
      `INSERT INTO "Submission" (customer_id) VALUES ($1) RETURNING id`,
      [world.customerId],
    );
    await expect(sendByHandForTest(sqlOf(owner), {
      delivery: TEST_DELIVERY,
      customerId: world.customerId,
      findingStatusId: statusId,
      actor: "Send gate",
      sub: "sub-send-gate",
      submissionId: required(submission.rows[0]?.id),
    })).rejects.toThrow("This finding no longer matches the authorized claim.");
    await owner.query(
      `UPDATE "FindingStatus" SET status = 'disputed', submission_id = $2 WHERE id = $1`,
      [statusId, required(submission.rows[0]?.id)],
    );
    await expect(transitionFinding(sqlOf(app), {
      customerId: world.customerId,
      findingStatusId: statusId,
      step: { to: "accepted", actor: "Ada", sub: "sub-ada", findingSubmissionId: randomUUID(), replyRef: "reply", agreedAmount: "20.00" },
    })).rejects.toThrow("This finding no longer matches the authorized claim.");
    const kept = await owner.query<{ amount: string }>(
      `SELECT authorized_amount::text AS amount FROM "FindingStatus" WHERE id = $1`,
      [statusId],
    );
    expect(kept.rows[0]?.amount).toBe("20.00");
  });

  it("sets the mismatch note only for a disputed line whose amount, dates, or rate changed", async () => {
    const world = await seedWorld("note");
    const invoiceId = await storeReady(app, world, extractionId(13), [1]);
    const validated = await insertStatus(world.customerId, invoiceId, "validated", "ln_1|ln_2");
    const identified = await insertStatus(world.customerId, invoiceId, "identified", "ln_1");
    const submission = await owner.query<{ id: string }>(
      `INSERT INTO "Submission" (customer_id) VALUES ($1) RETURNING id`,
      [world.customerId],
    );
    const other = await insertStatus(world.customerId, invoiceId, "disputed", "ln_10", required(submission.rows[0]?.id));
    await app.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [
      world.customerId,
      JSON.stringify({
        actor: "Ada",
        reviewer_sub: REVIEWER,
        expected: [{ invoice_id: invoiceId, review_revision: 0 }],
        updates: [{ invoice_id: invoiceId, line_id: "ln_1", amount: "21.00", amount_page: 1, verification: "correct" }],
        retire: [],
        insert: [],
      }),
    ]);
    expect(await note(validated)).toBe(NOTE);
    expect(await note(identified)).toBeNull();
    expect(await note(other)).toBeNull();
    const containerOnly = await insertStatus(world.customerId, invoiceId, "approved", "ln_1", null, "total");
    await app.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [
      world.customerId,
      JSON.stringify({
        actor: "Ada",
        reviewer_sub: REVIEWER,
        expected: [{ invoice_id: invoiceId, review_revision: 1 }],
        updates: [{ invoice_id: invoiceId, line_id: "ln_1", container: "SLLU0000099", container_page: 1, verification: "correct" }],
        retire: [],
        insert: [],
      }),
    ]);
    expect(await note(containerOnly)).toBeNull();
    const status = await owner.query<{ status: string }>(`SELECT status FROM "FindingStatus" WHERE id = $1`, [validated]);
    expect(status.rows[0]?.status).toBe("validated");
  });

  async function statusOf(policy: string | null, grounded: boolean | null): Promise<string> {
    const row = await owner.query<{ status: string }>(
      `SELECT element_backfill_status($1, $2) AS status`,
      [policy, grounded],
    );
    return required(row.rows[0]?.status);
  }

  async function expectReady(invoiceId: string, reviewer: string, expected: boolean): Promise<void> {
    const loaded = await loadReady(invoiceId, reviewer);
    const sql = await app.query<{ ready: boolean }>(
      `SELECT invoice_review_ready($1::uuid, $2) AS ready`,
      [invoiceId, reviewer],
    );
    expect(invoiceReviewReady(loaded)).toBe(expected);
    expect(sql.rows[0]?.ready).toBe(expected);
  }

  async function loadReady(invoiceId: string, reviewer: string): Promise<ReviewReadyInput> {
    const invoice = await owner.query<{
      unresolved: unknown;
      extraction_record: { extraction_policy?: string; extraction_id?: string; page_set?: { complete?: boolean; pages?: unknown; pdf_page_count?: unknown } } | null;
      header_verification: Record<string, unknown> | null;
      invoice_number: string;
      billing_party: string;
      billed_party: string;
      currency: string;
      page_count: number;
      element_conflicts: { key: string; values: { page: number; text: string }[] }[] | null;
    }>(
      `SELECT unresolved, extraction_record, header_verification, invoice_number, billing_party, billed_party, currency,
              page_count, element_conflicts
       FROM "Invoice" WHERE id = $1`,
      [invoiceId],
    );
    const row = invoice.rows[0];
    if (row === undefined) throw new Error("missing invoice");
    const elements = await owner.query<{
      element_key: string;
      state: string;
      text: string | null;
      value: string | null;
      page: number | null;
      verification_status: string;
      field_version: string;
      verification_snapshot: unknown;
    }>(
      `SELECT element_key, state, text, value, page, verification_status, field_version::text AS field_version, verification_snapshot
       FROM "ElementValue" WHERE invoice_id = $1`,
      [invoiceId],
    );
    const lines = await owner.query<{
      retired: boolean;
      container: string;
      charge: string;
      charged_from: string;
      charged_to: string;
      days: string;
      rate: string;
      amount: string;
      currency: string;
      container_page: number | null;
      charge_page: number | null;
      from_page: number | null;
      to_page: number | null;
      days_page: number | null;
      rate_page: number | null;
      amount_page: number | null;
      field_verification: Record<string, { status?: string; field_version?: number; snapshot?: unknown }>;
    }>(
      `SELECT retired, container, charge, charged_from::text AS charged_from, charged_to::text AS charged_to,
              days::text AS days, money_text(rate) AS rate, money_text(amount) AS amount, currency,
              container_page, charge_page, from_page, to_page, days_page, rate_page, amount_page, field_verification
       FROM "ChargeLine" WHERE invoice_id = $1`,
      [invoiceId],
    );
    const picks = await owner.query<{ element_key: string; page: number; value: string }>(
      `SELECT element_key, page, value FROM "ElementConflictPick" WHERE invoice_id = $1`,
      [invoiceId],
    );
    const acknowledgements = await owner.query<{ extraction_id: string; reviewer_sub: string; page: number }>(
      `SELECT extraction_id::text AS extraction_id, reviewer_sub, page FROM "PageAcknowledgement" WHERE invoice_id = $1`,
      [invoiceId],
    );
    const record = row.extraction_record;
    const headers = {
      invoice_number: headerField(row.header_verification?.invoice_number, row.invoice_number),
      billing_party: headerField(row.header_verification?.billing_party, row.billing_party),
      billed_party: headerField(row.header_verification?.billed_party, row.billed_party),
      currency: headerField(row.header_verification?.currency, row.currency),
    };
    return {
      unresolved: row.unresolved,
      extractionPolicy: record?.extraction_policy ?? null,
      extractionId: record?.extraction_id ?? null,
      pageSetComplete: record?.page_set?.complete === true,
      pageCount: row.page_count,
      pdfPageCount: record?.page_set?.pdf_page_count ?? null,
      pages: record?.page_set?.pages ?? null,
      invoiceCurrency: row.currency,
      reviewerSub: reviewer,
      headers,
      elements: elements.rows.map((element) => ({
        key: element.element_key,
        state: element.state,
        text: element.text,
        value: element.value,
        page: element.page,
        status: element.verification_status,
        fieldVersion: Number(element.field_version),
        snapshot: snapshotOf(element.verification_snapshot),
      })),
      lines: lines.rows.map((line) => ({
        retired: line.retired,
        container: line.container,
        charge: line.charge,
        chargedFrom: line.charged_from,
        chargedTo: line.charged_to,
        days: line.days,
        rate: line.rate,
        amount: line.amount,
        currency: line.currency,
        containerPage: line.container_page,
        chargePage: line.charge_page,
        fromPage: line.from_page,
        toPage: line.to_page,
        daysPage: line.days_page,
        ratePage: line.rate_page,
        amountPage: line.amount_page,
        fields: Object.fromEntries(Object.entries(line.field_verification).map(([key, field]) => [key, fieldCheck(field)])),
      })),
      conflicts: row.element_conflicts ?? [],
      picks: picks.rows.map((pick) => ({ key: pick.element_key, page: pick.page, value: pick.value })),
      acknowledgements: acknowledgements.rows.map((row) => ({
        extractionId: row.extraction_id,
        reviewerSub: row.reviewer_sub,
        page: row.page,
      })),
    };
  }

  async function seedWorld(name: string): Promise<{ customerId: string; documentId: string; hash: string }> {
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
    return { customerId, documentId: required(document.rows[0]?.id), hash };
  }

  async function approvedNow(customerId: string, invoiceId: string, runId: string): Promise<boolean> {
    const row = await owner.query<{ approved: boolean; fresh: boolean }>(
      `SELECT invoice_is_approved($1::uuid, $2::uuid) AS approved,
              rules_run_is_fresh($1::uuid, $3::uuid) AS fresh`,
      [customerId, invoiceId, runId],
    );
    return row.rows[0]?.approved === true && row.rows[0]?.fresh === true;
  }

  async function revision(invoiceId: string): Promise<string> {
    const row = await owner.query<{ review_revision: string }>(
      `SELECT review_revision::text AS review_revision FROM "Invoice" WHERE id = $1`,
      [invoiceId],
    );
    return required(row.rows[0]?.review_revision);
  }

  async function note(statusId: string): Promise<string | null> {
    const row = await owner.query<{ mismatch_note: string | null }>(
      `SELECT mismatch_note FROM "FindingStatus" WHERE id = $1`,
      [statusId],
    );
    return row.rows[0]?.mismatch_note ?? null;
  }

  async function approveInvoice(customerId: string, hash: string): Promise<void> {
    await seedApproval(owner, customerId, {
      document_hash: hash,
      element_key: "charge_lines",
      extracted_text: null,
      outcome: "approved",
      page: null,
      decided_by: "Ada",
      decided_at: "2026-12-01T12:00:00.000Z",
      review_policy: "review-v1",
    });
  }

  async function insertRun(
    customerId: string,
    invoiceIds: string[],
    revisions: Record<string, string>,
    eligibility: string,
    older: boolean,
  ): Promise<string> {
    const run = await owner.query<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
       VALUES ($1, 'rules', clock_timestamp() - make_interval(hours => $3::int), $2::jsonb) RETURNING id`,
      [customerId, JSON.stringify({
        failed: false,
        money_policy: "money-v2",
        review_policy: "review-v1",
        eligibility_revision: eligibility,
        invoice_ids: [...invoiceIds].sort(),
        invoice_revisions: revisions,
      }), older ? 1 : 0],
    );
    return required(run.rows[0]?.id);
  }

  async function insertStatus(
    customerId: string,
    invoiceId: string,
    status: string,
    lineKey: string,
    submissionId: string | null = null,
    part: "lines" | "total" = "lines",
  ): Promise<string> {
    const row = await owner.query<{ id: string }>(
      `INSERT INTO "FindingStatus" (
         customer_id, invoice_id, rule, ground, part, line_key, status,
         approved_convention, approved_by, approval_source, submission_id
       ) VALUES ($1, $2, 'R3', 'billing_error', $3, $4, $5, 'day0', 'Ada', 'customer', $6::uuid) RETURNING id`,
      [customerId, invoiceId, part, lineKey, status, submissionId],
    );
    return required(row.rows[0]?.id);
  }

  async function insertFinding(
    customerId: string,
    invoiceId: string,
    runId: string,
    statusId: string,
    amount: string,
  ): Promise<string> {
    const row = await owner.query<{ id: string }>(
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
    return required(row.rows[0]?.id);
  }
});

function extractionId(n: number): string {
  return `aaaaaaaa-aaaa-4aaa-8aaa-${n.toString(16).padStart(12, "0")}`;
}

function extractionRecord(id: string, pages: number[]): Record<string, unknown> {
  return {
    extraction_policy: "extract-v1",
    extraction_id: id,
    page_set: { complete: true, pages, pdf_page_count: Math.max(pages.length, 1), missing: [], duplicate: [], out_of_range: [] },
  };
}

function snapshot(value: string, page: number | null, extraction: string): Record<string, unknown> {
  return { value, page, field_version: 1, extraction_id: extraction };
}

function snapshotOf(value: unknown): FieldSnapshot | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.value !== "string") return null;
  if (!("page" in row)) return null;
  if (!(row.page === null || (typeof row.page === "number" && Number.isInteger(row.page)))) return null;
  if (typeof row.field_version !== "number" || !Number.isInteger(row.field_version)) return null;
  if (!("extraction_id" in row)) return null;
  if (!(row.extraction_id === null || typeof row.extraction_id === "string")) return null;
  return {
    value: row.value,
    page: row.page,
    fieldVersion: row.field_version,
    extractionId: row.extraction_id,
  };
}

function fieldCheck(field: { status?: unknown; field_version?: unknown; snapshot?: unknown } | null): {
  status: string;
  fieldVersion: number;
  snapshot: FieldSnapshot | null;
} | null {
  if (field === null || typeof field.status !== "string") return null;
  if (typeof field.field_version !== "number" || !Number.isInteger(field.field_version)) return null;
  return { status: field.status, fieldVersion: field.field_version, snapshot: snapshotOf(field.snapshot) };
}

function headerField(raw: unknown, columnValue: string): FieldCheck | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const field = fieldCheck({ status: row.status, field_version: row.field_version, snapshot: row.snapshot });
  if (field === null) return null;
  if (!("page" in row)) return null;
  if (!(row.page === null || (typeof row.page === "number" && Number.isInteger(row.page)))) return null;
  return { ...field, page: row.page, value: columnValue };
}

function headerVerification(extraction: string): Record<string, unknown> {
  const field = (value: string) => ({
    status: "automatic",
    field_version: 1,
    page: 1,
    snapshot: snapshot(value, 1, extraction),
  });
  return {
    invoice_number: field("SYN-PART"),
    billing_party: field("Sample"),
    billed_party: field("Buyer"),
    currency: field("USD"),
  };
}

function fieldGrounded(amount: boolean): Record<string, boolean> {
  return {
    container: true,
    charge: true,
    charged_from: true,
    charged_to: true,
    days: true,
    rate: true,
    amount,
  };
}

async function storeReady(
  db: Client,
  world: { customerId: string; documentId: string },
  extraction: string,
  pages: number[],
  options: {
    lineGrounded?: boolean;
    amountGrounded?: boolean;
    occurrenceIds?: string[];
    predecessorLineIds?: string[];
    conflicts?: { key: string; values: { text: string; page: number }[] }[];
    lineCurrency?: string;
    unreadable?: boolean;
    lines?: boolean;
  } = {},
): Promise<string> {
  const elements = ELEMENT_KEYS.map((key) => {
    if (key === "earliest_return_date") return { key, state: "not_applicable", page: null, grounded: null };
    if (options.unreadable === true && key === "bl_number") {
      return { key, state: "unreadable", text: "seen", value: "seen", page: 1, grounded: true };
    }
    return { key, state: "present", text: "seen", value: "seen", page: 1, grounded: true };
  });
  const stored = await db.query<{ id: string }>(`SELECT store_extraction($1::jsonb) AS id`, [
    JSON.stringify({
      customer_id: world.customerId,
      document_id: world.documentId,
      invoice_number: `SYN-${extraction.slice(-4)}`,
      billing_party: "Sample",
      billed_party: "Buyer",
      currency: "USD",
      invoice_date: "2026-02-25",
      due_date: null,
      page_count: Math.max(pages.length, 1),
      unresolved: [],
      extraction_record: extractionRecord(extraction, pages),
      element_conflicts: options.conflicts ?? [],
      header_fields: {
        invoice_number: { page: 1, grounded: true },
        billing_party: { page: 1, grounded: true },
        billed_party: { page: 1, grounded: true },
        currency: { page: 1, grounded: true },
      },
      elements,
      lines: options.lines === false ? [] : [{
        line_id: "ln_1",
        container: "SLLU0000027",
        charge: "demurrage",
        charged_from: "2026-02-01",
        charged_to: "2026-02-02",
        days: 2,
        rate: "10.00",
        amount: "20.00",
        currency: options.lineCurrency ?? "USD",
        grounded: options.lineGrounded ?? true,
        container_page: 1,
        charge_page: 1,
        from_page: 1,
        to_page: 1,
        days_page: 1,
        rate_page: 1,
        amount_page: 1,
        field_grounded: fieldGrounded(options.amountGrounded ?? true),
        occurrence_ids: options.occurrenceIds ?? null,
        predecessor_line_ids: options.predecessorLineIds ?? null,
      }],
    }),
  ]);
  return required(stored.rows[0]?.id);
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
    if (!duplicate(error)) throw error;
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

function duplicate(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "42P04";
}

describe("part 2 backfill migration", () => {
  it("runs the migration on an extract-v1 element corrected after part 1", async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_review_backfill_test";
    const url = base.toString();
    await dropDatabase(url);
    await ensureDatabase(url);
    await ensureAppRole(url);
    await ensurePortalRoles(url);
    const db = new Client({ connectionString: url });
    await db.connect();
    try {
      await db.query(
        `CREATE TABLE "_prisma_migrations" (
           id varchar(36) PRIMARY KEY,
           checksum varchar(64) NOT NULL,
           finished_at timestamptz,
           migration_name varchar(255) NOT NULL,
           logs text,
           rolled_back_at timestamptz,
           started_at timestamptz NOT NULL DEFAULT now(),
           applied_steps_count integer NOT NULL DEFAULT 0
         )`,
      );
      const dir = path.join(webRoot, "prisma/migrations");
      const names = fs.readdirSync(dir).filter((name) => fs.existsSync(path.join(dir, name, "migration.sql"))).sort();
      const part2 = "20261202140000_review_approval";
      // Every migration before part 2, as production had them, then part 2.
      for (const name of names) {
        if (name >= part2) continue;
        await db.query(fs.readFileSync(path.join(dir, name, "migration.sql"), "utf8"));
      }
      const hash = (randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "")).slice(0, 64);
      const customer = await db.query<{ id: string }>(
        `INSERT INTO "Customer" (config_id, display_name) VALUES ('cfg-backfill', 'Backfill') RETURNING id`,
      );
      const customerId = required(customer.rows[0]?.id);
      const document = await db.query<{ id: string }>(
        `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 32) RETURNING id`,
        [customerId, hash],
      );
      const stored = await db.query<{ id: string }>(`SELECT store_extraction($1::jsonb) AS id`, [
        JSON.stringify({
          customer_id: customerId,
          document_id: required(document.rows[0]?.id),
          invoice_number: "SYN-BACKFILL",
          billing_party: "Sample",
          billed_party: "Buyer",
          currency: "USD",
          page_count: 1,
          unresolved: [],
          extraction_record: extractionRecord(extractionId(40), [1]),
          elements: [
            { key: "bl_number", state: "present", text: "ORIGIN", value: "ORIGIN", page: 1, grounded: true },
            { key: "invoice_date", state: "present", text: "2026-02-25", value: "2026-02-25", page: 1, grounded: true },
          ],
          lines: [],
        }),
      ]);
      const invoiceId = required(stored.rows[0]?.id);
      await db.query(
        `UPDATE "ElementValue"
         SET text = 'CHANGED', value = 'CHANGED', since_revision = since_revision + 1
         WHERE invoice_id = $1 AND element_key = 'bl_number'`,
        [invoiceId],
      );
      await db.query(fs.readFileSync(path.join(dir, part2, "migration.sql"), "utf8"));
      const rows = await db.query<{ element_key: string; status: string; grounded: boolean; text: string }>(
        `SELECT element_key, verification_status AS status, grounded, text
         FROM "ElementValue" WHERE invoice_id = $1 ORDER BY element_key`,
        [invoiceId],
      );
      expect(rows.rows).toEqual([
        { element_key: "bl_number", status: "needs_reground", grounded: true, text: "CHANGED" },
        { element_key: "invoice_date", status: "automatic", grounded: true, text: "2026-02-25" },
      ]);
      const origin = await db.query<{ text: string; grounded: boolean }>(
        `SELECT text, grounded FROM "ElementValueOrigin" WHERE invoice_id = $1 AND element_key = 'bl_number'`,
        [invoiceId],
      );
      expect(origin.rows[0]).toEqual({ text: "ORIGIN", grounded: true });
    } finally {
      await db.end();
    }
  }, 180_000);
});

async function ensurePortalRoles(url: string): Promise<void> {
  const admin = new Client({ connectionString: url });
  await admin.connect();
  try {
    for (const statement of [
      "CREATE ROLE dd_portal LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT",
      "CREATE ROLE dd_portal_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT",
      "CREATE ROLE dd_portal_lookup NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT",
    ]) {
      await queryIgnoringDuplicateRole(admin, statement);
    }
    await admin.query("GRANT dd_portal_reader TO CURRENT_USER");
    await admin.query("GRANT dd_portal_lookup TO CURRENT_USER");
  } finally {
    await admin.end();
  }
}
