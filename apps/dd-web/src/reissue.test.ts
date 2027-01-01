import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  assignPresence,
  fixtureTruthSchema,
  parseCustomerConfig,
  startReview,
  stitch,
  type ElementKey,
  type FixtureTruth,
  type SavedDecision,
} from "dd-core";
import { buildReport } from "../../dd-worker/src/report/model";
import { prepareReport } from "../../dd-worker/src/report/load";
import { assembleRead } from "../../dd-worker/src/read";
import { pagesFromFixture, textOf } from "../../dd-worker/src/synthetic-pages";
import { appDatabaseUrl, testDatabaseUrl } from "./db/guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./db/test-role";
import { seedApproval } from "./db/test-approval";
import { readFindingMismatches, reauthorizeFinding, transitionFinding } from "./finding-status";
import { saveReissueChoice } from "./reissue";
import { saveUnpaidMark } from "./unpaid";
import type { ReviewSql } from "./review-data";
import { runCustomerChecks, setAfterInputsLoadedForTests, type RulesSummary } from "./rules-run";
import { TEST_DELIVERY } from "./test-delivery";
import { sendByHandForTest } from "./test-send";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(webRoot, "../..");
type FixtureId = "duplicate_a" | "duplicate_b" | "late_37" | "arithmetic";
const reviewedAt = "2026-11-10T16:00:00Z";
const RUN_KEY = /[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;

let ownerUrl = "";
let owner: Client;
let app: Client;

describe("reissue links", () => {
  beforeAll(async () => {
    ownerUrl = reissueDatabaseUrl();
    await ensureDatabase(ownerUrl);
    await ensureAppRole(ownerUrl);
    await ensurePortalRoles(ownerUrl);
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

  beforeEach(async () => {
    const mine = await app.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    await owner.query(
      `SELECT pg_terminate_backend(pid)
       FROM pg_stat_activity
       WHERE datname = current_database() AND usename = 'dd_app' AND pid <> $1`,
      [mine.rows[0]?.pid],
    );
    await owner.query(`TRUNCATE TABLE
      "DisputeNoticeResolution", "DisputeNoticeClaim", "DisputeApprovalNoticeClaim", "DisputeNoticeRecipient", "DisputeUpdateChange", "DisputeNextActionDone", "DisputeNextAction", "DisputeBounceResolution", "DisputeCorrespondence",
      "DisputeSendEvidence", "DisputeResendAcknowledgment", "DisputeSendAttempt",
      "DisputeCustomerNotice", "DisputePackageLapse", "DisputePackageWithdrawal", "DisputePackageDecline", "DisputePackageChangeRequest", "DisputePackageApproval",
      "DisputePackageAttachment", "DisputePackageFinding", "DisputePackage", "DisputeRecipientSelection",
      "DisputeDraftEvent", "DisputeDraftAttachmentFinding", "DisputeDraftAttachment", "DisputeDraftEvidence", "DisputeDraftFinding", "DisputeDraftVersion", "DisputeCommunication", "CarrierDisputeContact",
      "CarrierRepresentation", "CarrierRepresentationEvidence", "DisputeApproverRemoval", "DisputeApprover", "CustomerAuthorizationRevocation", "CustomerAuthorization", "CustomerLegalName",
      "FileReplacement", "FileClosure", "ManualEntry", "InvoiceReread", "InvoiceSetAside", "InvoiceUnpaid", "InvoiceReissue", "DocumentConflict", "ContainerEvent", "EvidenceTrip", "Evidence",
      "ChargeLineLink", "ChargeAllocation", "ContainerTrip", "Shipment",
      "FindingDelivery", "FindingSubmission", "FindingAuthorization", "ReviewTime", "PageAcknowledgement", "ElementConflictPick", "HeaderFieldEvent",
      "ReportExport", "Finding", "FindingStatus", "ProcessingRun",
      "ChargeLineVersion", "ChargeLineOrigin", "ElementValueVersion", "ElementValueOrigin",
      "ChargeLine", "ElementValue", "Invoice",
      "ContractTerm", "ContractVersion", "Contract", "Biller", "Document",
      "CaseLine", "Case", "Submission", "LedgerEntry", "FeeInvoice", "AuditEvent", "PortalUpload", "PortalUser",
      "ReportExportLocation", "SampleConversionCopy", "SampleConversion", "SampleReportOpen", "SampleReportLink", "SampleIntake", "SampleDecision", "SampleProspect", "SampleFile", "SampleSubmission", "CustomerConfigVersion", "FirmProfileVersion", "Customer"`);
  });

  it("lets dd_app lock Customer at read committed", async () => {
    const privilege = await owner.query<{ ok: boolean }>(
      `SELECT has_table_privilege('dd_app', '"Customer"', 'UPDATE') AS ok`,
    );
    expect(privilege.rows[0]?.ok).toBe(true);
    const isolation = await app.query<{ transaction_isolation: string }>("SHOW transaction_isolation");
    expect(isolation.rows[0]?.transaction_isolation).toBe("read committed");
  });

  it("refuses a self-link, a cross-customer link, a biller mismatch, an unapproved invoice, a second successor, and a cycle", async () => {
    const left = await seedCustomer("left");
    const right = await seedCustomer("right");
    const original = await plainInvoice(left, "A", true);
    const reissue = await plainInvoice(left, "B", true);
    const third = await plainInvoice(left, "C", true);
    const otherBiller = await plainInvoice(left, "D", true, "cobalt_line");
    const unapproved = await plainInvoice(left, "E", false);
    const foreign = await plainInvoice(right, "F", true);

    await expect(insertLink(left.customerId, original, original, "same invoice")).rejects.toThrow(/cannot replace itself/);
    await expect(insertLink(left.customerId, original, foreign, "other customer")).rejects.toThrow(/belong to this customer/);
    await expect(insertLink(left.customerId, original, otherBiller, "other biller")).rejects.toThrow(/same chosen billing party/);
    await expect(insertLink(left.customerId, original, unapproved, "not approved")).rejects.toThrow(/must be approved/);
    await expect(app.query(
      `INSERT INTO "InvoiceReissue" (customer_id, original_invoice_id, reissue_invoice_id, note, created_by, created_by_sub)
       VALUES ($1, $2, $3, '   ', 'Ada', 'sub-ada')`,
      [left.customerId, original, reissue],
    )).rejects.toThrow(/InvoiceReissue_note_check/);

    const first = await insertLink(left.customerId, original, reissue, "B replaces A");
    await expect(insertLink(left.customerId, original, third, "C also replaces A")).rejects.toThrow(/already replaced/);
    await expect(insertLink(left.customerId, third, reissue, "B already replaces A")).rejects.toThrow(/already replaces another/);
    await expect(insertLink(left.customerId, reissue, original, "back to A")).rejects.toThrow(/would cycle/);

    const chain = await insertLink(left.customerId, reissue, third, "C replaces B");
    expect(chain).toMatch(RUN_KEY);
    await expect(insertLink(left.customerId, third, original, "back through the chain")).rejects.toThrow(/would cycle/);

    const audits = await app.query<{ payload: { note?: string } }>(
      `SELECT payload FROM "AuditEvent" WHERE customer_id = $1 AND action = 'invoice_reissue'`,
      [left.customerId],
    );
    expect(audits.rows).toHaveLength(2);
    expect(JSON.stringify(audits.rows)).not.toContain("B replaces A");
    expect(audits.rows[0]?.payload.note).toBeUndefined();

    await expect(owner.query(`UPDATE "InvoiceReissue" SET note = note WHERE id = $1`, [first])).rejects.toThrow(/cannot be edited/);
    await expect(owner.query(`DELETE FROM "InvoiceReissue" WHERE id = $1`, [first])).rejects.toThrow(/cannot be edited/);
    await expect(app.query(`UPDATE "InvoiceReissue" SET note = note WHERE id = $1`, [chain])).rejects.toThrow(/42501|permission denied/i);
  });

  it("writes exactly one audit event for a direct insert and for the app", async () => {
    const world = await seedCustomer("audit");
    const original = await plainInvoice(world, "A", true);
    const reissue = await plainInvoice(world, "B", true);
    const direct = await insertLink(world.customerId, original, reissue, "clerk note stays off the audit");
    const events = await app.query<{ actor: string; payload: Record<string, string | null> }>(
      `SELECT actor, payload FROM "AuditEvent" WHERE customer_id = $1 AND action = 'invoice_reissue'`,
      [world.customerId],
    );
    expect(events.rows).toEqual([
      {
        actor: "Ada",
        payload: {
          id: direct,
          original_invoice_id: original,
          reissue_invoice_id: reissue,
          supersedes_id: null,
        },
      },
    ]);

    const next = await plainInvoice(world, "C", true);
    const saved = await saveReissueChoice(sqlOf(app), {
      reissueInvoiceId: next,
      originalInvoiceId: reissue,
      note: "C replaces B",
      actor: "Bea",
      actorSub: "sub-reviewer",
    });
    expect(saved).toEqual({ ok: true });
    const count = await app.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "AuditEvent" WHERE customer_id = $1 AND action = 'invoice_reissue'`,
      [world.customerId],
    );
    expect(count.rows[0]?.n).toBe(2);
    const notes = await app.query<{ note: string }>(`SELECT note FROM "InvoiceReissue" WHERE customer_id = $1`, [world.customerId]);
    expect(notes.rows.map((row) => row.note).sort()).toEqual(["C replaces B", "clerk note stays off the audit"]);
  });

  it("sees the committed row after waiting on the customer lock", async () => {
    const world = await seedCustomer("race");
    const invoices = {
      a: await plainInvoice(world, "A", true),
      b: await plainInvoice(world, "B", true),
      c: await plainInvoice(world, "C", true),
      d: await plainInvoice(world, "D", true),
      e: await plainInvoice(world, "E", true),
    };
    const replaced = await loserAfterLock(
      linkText(),
      [world.customerId, invoices.a, invoices.b, "B replaces A"],
      linkText(),
      [world.customerId, invoices.a, invoices.c, "C replaces A"],
    );
    expect(replaced).toContain("already replaced");
    const live = await app.query<{ reissue_invoice_id: string }>(
      `SELECT reissue_invoice_id FROM "InvoiceReissue" WHERE customer_id = $1 AND supersedes_id IS NULL`,
      [world.customerId],
    );
    expect(live.rows).toEqual([{ reissue_invoice_id: invoices.b }]);

    const cycle = await loserAfterLock(
      linkText(),
      [world.customerId, invoices.d, invoices.e, "E replaces D"],
      linkText(),
      [world.customerId, invoices.e, invoices.d, "D replaces E"],
    );
    expect(cycle).toContain("would cycle");

    const link = await app.query<{ id: string }>(
      `SELECT id FROM "InvoiceReissue" WHERE customer_id = $1 AND original_invoice_id = $2 AND supersedes_id IS NULL`,
      [world.customerId, invoices.a],
    );
    const linkId = link.rows[0]?.id;
    if (linkId === undefined) throw new Error("missing link");
    const undone = await loserAfterLock(
      undoText(),
      [world.customerId, invoices.a, invoices.b, "first undo", linkId],
      undoText(),
      [world.customerId, invoices.a, invoices.b, "second undo", linkId],
    );
    expect(undone).toContain("already withdrawn");
    const successors = await app.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "InvoiceReissue" WHERE supersedes_id = $1`,
      [linkId],
    );
    expect(successors.rows[0]?.n).toBe(1);
  }, 20_000);

  it("keeps a decided finding on the same status, then flags it when a link removes it", async () => {
    const world = await seedCustomer("rules");
    await seedSettings(world.customerId);
    await seedFirm();
    const quiet = await fixtureInvoice(world, "late_37");
    await runCustomerChecks(sqlOf(app), world.customerId);
    const firstStatus = await app.query<{ id: string }>(
      `SELECT finding_status_id AS id FROM "Finding" WHERE invoice_id = $1 AND convention = 'day1' ORDER BY rule LIMIT 1`,
      [quiet.invoiceId],
    );
    const statusId = firstStatus.rows[0]?.id;
    if (statusId === undefined) throw new Error("late_37 produced no finding");
    await transitionFinding(sqlOf(app), { customerId: world.customerId, findingStatusId: statusId, step: { to: "validated", actor: "Ada" } });
    await runCustomerChecks(sqlOf(app), world.customerId);
    const again = await app.query<{ id: string }>(
      `SELECT f.finding_status_id AS id
       FROM "Finding" f
       JOIN "ProcessingRun" r ON r.id = f.processing_run_id
       WHERE f.invoice_id = $1 AND f.convention = 'day1' AND r.finished_at IS NOT NULL
       ORDER BY r.finished_at DESC, f.rule
       LIMIT 1`,
      [quiet.invoiceId],
    );
    expect(again.rows[0]?.id).toBe(statusId);

    const original = await fixtureInvoice(world, "duplicate_a");
    const reissue = await fixtureInvoice(world, "duplicate_b");
    await runCustomerChecks(sqlOf(app), world.customerId);
    const before = await latestSummary(world.customerId);
    const runId = before.id;
    const exported = await reportFingerprint(world.customerId, runId);
    const r5 = await app.query<{ id: string; invoice_id: string }>(
      `SELECT f.finding_status_id AS id, f.invoice_id
       FROM "Finding" f
       WHERE f.processing_run_id = $1 AND f.rule = 'R5' AND f.convention = 'day1'
       LIMIT 1`,
      [runId],
    );
    const r5Status = r5.rows[0]?.id;
    const r5Invoice = r5.rows[0]?.invoice_id;
    if (r5Status === undefined || r5Invoice === undefined) throw new Error("the pair produced no R5 finding");
    await transitionFinding(sqlOf(app), { customerId: world.customerId, findingStatusId: r5Status, step: { to: "validated", actor: "Ada" } });

    const linked = await saveReissueChoice(sqlOf(app), {
      reissueInvoiceId: reissue.invoiceId,
      originalInvoiceId: original.invoiceId,
      note: "the biller reissued this invoice",
      actor: "Ada",
      actorSub: "sub-reviewer",
    });
    expect(linked).toEqual({ ok: true });
    await runCustomerChecks(sqlOf(app), world.customerId);
    const after = await latestSummary(world.customerId);
    expect(after.summary.reissue_link_ids).toHaveLength(1);
    expect(after.summary.invoices.day0.map((row) => row.superseded_by)).toEqual(after.summary.invoices.day1.map((row) => row.superseded_by));
    const superseded = after.summary.invoices.day1.find((row) => row.invoice_id === original.invoiceId);
    expect(superseded?.superseded_by).toBe(reissue.number);
    expect(after.findings.some((finding) => finding.rule === "R5")).toBe(false);
    const kept = await app.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "Finding"
       WHERE processing_run_id = $1 AND invoice_id = $2 AND rule <> 'R5'`,
      [after.id, original.invoiceId],
    );
    const keptBefore = await app.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "Finding"
       WHERE processing_run_id = $1 AND invoice_id = $2 AND rule <> 'R5'`,
      [runId, original.invoiceId],
    );
    expect(kept.rows[0]?.n).toBe(keptBefore.rows[0]?.n);
    expectNoRunKeys(await shownText(after.id), [original.invoiceId, reissue.invoiceId, quiet.invoiceId]);
    const linkedReport = await prepareReport(sqlOf(app), world.customerId, { rulesRunId: after.id, firmVersion: 1, actor: "Ada" }, async () => new Uint8Array());
    const linkedBuild = buildReport({ ...linkedReport.build, reportNumber: "DD-2026-0002" });
    // The report joins on the internal ids. What it prints, in the PDF, the CSV and the sample page, never has one.
    const linkedSample = buildReport({ ...linkedReport.build, reportNumber: "DD-2026-0002", sample: true });
    const { exhibits, ...printedParts } = linkedBuild;
    expectNoRunKeys(
      [linkedBuild.csv, JSON.stringify(printedParts), JSON.stringify(exhibits.map((item) => [item.letter, item.who, item.caption])), JSON.stringify(linkedSample.summary)].join("\n"),
      [original.invoiceId, reissue.invoiceId, quiet.invoiceId],
    );

    const flagged = await readFindingMismatches(sqlOf(app));
    expect(flagged).toContainEqual({ customerId: world.customerId, invoiceId: r5Invoice, message: "a decided finding no longer matches; review it" });

    const sameExport = await reportFingerprint(world.customerId, runId);
    expect(sameExport).toEqual(exported);
    const linkedExport = await reportFingerprint(world.customerId, after.id);

    await app.query(
      `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
       VALUES ($1, 'Ada', 'results_published', jsonb_build_object('processing_run_id', $2::text))`,
      [world.customerId, after.id],
    );
    const portal = await portalRows(world.customerId);
    expectNoRunKeys(portal, [original.invoiceId, reissue.invoiceId, quiet.invoiceId]);
    expect(portal).toContain(original.number);
    expect(portal).toContain(reissue.number);
    const published = JSON.parse(portal) as { invoices: { invoice_number: string; disputable: string | null }[] };
    expect(published.invoices.find((row) => row.invoice_number === original.number)?.disputable).toBeNull();

    const withdrawn = await saveReissueChoice(sqlOf(app), {
      reissueInvoiceId: reissue.invoiceId,
      originalInvoiceId: "",
      note: "that link was a mistake",
      actor: "Ada",
      actorSub: "sub-reviewer",
    });
    expect(withdrawn).toEqual({ ok: true });
    await runCustomerChecks(sqlOf(app), world.customerId);
    const restored = await latestSummary(world.customerId);
    expect(restored.findings.some((finding) => finding.rule === "R5")).toBe(true);
    expect(await reportFingerprint(world.customerId, runId)).toEqual(exported);
    expect(await reportFingerprint(world.customerId, after.id)).toEqual(linkedExport);
  }, 60_000);

  it("refuses sending when a reissue is withdrawn after the input clock and before the run is saved", async () => {
    const world = await seedCustomer("clock");
    await seedSettings(world.customerId);
    await seedFirm();
    const original = await fixtureInvoice(world, "duplicate_a");
    const reissue = await fixtureInvoice(world, "duplicate_b");
    const linkId = await insertLink(world.customerId, original.invoiceId, reissue.invoiceId, "the biller reissued this invoice");
    setAfterInputsLoadedForTests(async () => {
      await app.query("SELECT pg_sleep(0.05)");
      await app.query(undoText(), [world.customerId, original.invoiceId, reissue.invoiceId, "withdrawn during the run", linkId]);
    });
    try {
      await runCustomerChecks(sqlOf(app), world.customerId);
    } finally {
      setAfterInputsLoadedForTests(undefined);
    }
    const saved = await app.query<{ id: string; failed: string | null }>(
      `SELECT id, page_records->>'failed' AS failed
       FROM "ProcessingRun"
       WHERE customer_id = $1 AND kind = 'rules'
       ORDER BY finished_at DESC, id DESC
       LIMIT 1`,
      [world.customerId],
    );
    const savedId = saved.rows[0]?.id;
    if (savedId === undefined) throw new Error("no rules run");
    expect(saved.rows[0]?.failed).toBe("true");
    const success = await app.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "ProcessingRun"
       WHERE customer_id = $1 AND kind = 'rules' AND COALESCE(page_records->>'failed', 'false') <> 'true'`,
      [world.customerId],
    );
    expect(success.rows[0]?.n).toBe(0);
    const withdrawal = await app.query<{ at: Date }>(
      `SELECT at FROM "AuditEvent"
       WHERE customer_id = $1 AND action = 'invoice_reissue' AND payload->>'supersedes_id' = $2`,
      [world.customerId, linkId],
    );
    if (withdrawal.rows[0]?.at === undefined) throw new Error("missing withdrawal");
    const submission = await app.query<{ id: string }>(
      `INSERT INTO "Submission" (customer_id) VALUES ($1) RETURNING id`,
      [world.customerId],
    );
    await expect(
      sendByHandForTest(sqlOf(owner), {
        delivery: TEST_DELIVERY,
        customerId: world.customerId,
        findingStatusId: randomUUID(),
        actor: "Send gate",
        sub: "sub-send-gate",
        submissionId: required(submission.rows[0]?.id),
      }),
    ).rejects.toThrow("That finding status was not found.");
    const beforeMark = await app.query<{ page_records: unknown }>(
      `SELECT page_records FROM "ProcessingRun" WHERE id = $1`,
      [savedId],
    );
    await app.query(
      `INSERT INTO "InvoiceUnpaid" (customer_id, invoice_id, note, created_by)
       VALUES ($1, $2, 'Ada said the portal still shows it open', 'Ada')`,
      [world.customerId, original.invoiceId],
    );
    const afterMark = await app.query<{ page_records: unknown }>(
      `SELECT page_records FROM "ProcessingRun" WHERE id = $1`,
      [savedId],
    );
    expect(afterMark.rows).toEqual(beforeMark.rows);
  }, 60_000);

  it("treats a change that began before the input read and committed after it as stale", async () => {
    const world = await seedCustomer("stale-begin");
    await seedSettings(world.customerId);
    await fixtureInvoice(world, "late_37");
    const before = await app.query<{ eligibility_revision: string }>(
      `SELECT eligibility_revision::text AS eligibility_revision FROM "Customer" WHERE id = $1`,
      [world.customerId],
    );
    const seen = required(before.rows[0]?.eligibility_revision);
    const other = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    await other.connect();
    try {
      await other.query("BEGIN");
      const started = await other.query<{ at: Date }>("SELECT now() AS at");
      const begunAt = started.rows[0]?.at;
      if (begunAt === undefined) throw new Error("missing transaction time");
      await other.query(
        `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
         VALUES ($1, 'Ada', 'review_decision', '{"outcome":"approved","marker":"overlap"}'::jsonb)`,
        [world.customerId],
      );
      await app.query("SELECT pg_sleep(0.05)");
      setAfterInputsLoadedForTests(async () => {
        await other.query("COMMIT");
      });
      await runCustomerChecks(sqlOf(app), world.customerId);
      const latest = await app.query<{ failed: string | null }>(
        `SELECT page_records->>'failed' AS failed
         FROM "ProcessingRun"
         WHERE customer_id = $1 AND kind = 'rules'
         ORDER BY finished_at DESC, id DESC
         LIMIT 1`,
        [world.customerId],
      );
      expect(latest.rows[0]?.failed).toBe("true");
      const success = await app.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM "ProcessingRun"
         WHERE customer_id = $1 AND kind = 'rules' AND COALESCE(page_records->>'failed', 'false') <> 'true'`,
        [world.customerId],
      );
      expect(success.rows[0]?.n).toBe(0);
      const audit = await app.query<{ at: Date }>(
        `SELECT at FROM "AuditEvent"
         WHERE customer_id = $1 AND action = 'review_decision' AND payload->>'marker' = 'overlap'`,
        [world.customerId],
      );
      const at = audit.rows[0]?.at;
      if (at === undefined) throw new Error("missing overlapping approval");
      expect(begunAt.getTime()).toBeLessThanOrEqual(at.getTime());
      const current = await app.query<{ eligibility_revision: string }>(
        `SELECT eligibility_revision::text AS eligibility_revision FROM "Customer" WHERE id = $1`,
        [world.customerId],
      );
      expect(current.rows[0]?.eligibility_revision).toBe(String(BigInt(seen) + 1n));
      // D3a-3: the send runs in the database only; a random status id is refused there before freshness.
      await expect(sendFinding(world.customerId, randomUUID())).rejects.toThrow("That finding status was not found.");
    } finally {
      setAfterInputsLoadedForTests(undefined);
      await other.query("ROLLBACK").catch(() => undefined);
      await other.end();
    }
  }, 60_000);

  it("does not let a change that commits during the send slip past the check", async () => {
    const ready = await prepareOpenSend("send-race-open");
    const holder = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    // The by-hand send runs as the owner since D3a-3 (dd_app can no longer send by hand).
    const sender = new Client({ connectionString: ownerUrl });
    await holder.connect();
    await sender.connect();
    try {
      const pid = await sender.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const waiter = pid.rows[0]?.pid;
      if (waiter === undefined) throw new Error("missing backend pid");
      const submissionId = await insertSubmission(ready.customerId);
      await holder.query("BEGIN");
      await holder.query(`SELECT eligibility_revision FROM "Customer" WHERE id = $1 FOR UPDATE`, [ready.customerId]);
      const pending = sendByHandForTest(sqlOf(sender), {
        delivery: TEST_DELIVERY,
        customerId: ready.customerId,
        findingStatusId: ready.statusId,
        actor: "Send gate",
        sub: "sub-send-gate",
        submissionId,
      }).then(
        () => "sent" as const,
        (error: unknown) => error,
      );
      try {
        await waitForCustomerLock(waiter);
        await holder.query(
          `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
           VALUES ($1, 'Ada', 'review_decision', '{"outcome":"approved","marker":"during-send"}'::jsonb)`,
          [ready.customerId],
        );
        await holder.query("COMMIT");
        const result = await pending;
        if (!(result instanceof Error)) throw new Error("the send succeeded");
        // record_finding_send waits on the customer lock, then finds the checks stale.
        expect(result.message).toContain("This finding no longer matches the authorized claim.");
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        await pending.catch(() => undefined);
      }
      const status = await app.query<{ status: string }>(`SELECT status FROM "FindingStatus" WHERE id = $1`, [ready.statusId]);
      expect(status.rows[0]?.status).toBe("approved");
    } finally {
      await sender.query("ROLLBACK").catch(() => undefined);
      await holder.end().catch(() => undefined);
      await sender.end().catch(() => undefined);
    }
  }, 60_000);

  it("sends while another session has an open transaction that holds no lock", async () => {
    const ready = await prepareOpenSend("send-race");
    const holder = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    // The by-hand send runs as the owner since D3a-3 (dd_app can no longer send by hand).
    const sender = new Client({ connectionString: ownerUrl });
    await holder.connect();
    await sender.connect();
    try {
      const submissionId = await insertSubmission(ready.customerId);
      await holder.query("BEGIN");
      const pending = sendByHandForTest(sqlOf(sender), {
        delivery: TEST_DELIVERY,
        customerId: ready.customerId,
        findingStatusId: ready.statusId,
        actor: "Send gate",
        sub: "sub-send-gate",
        submissionId,
      }).then(
        () => "sent" as const,
        (error: unknown) => error,
      );
      try {
        await holder.query("COMMIT");
        expect(await pending).toBe("sent");
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        await pending.catch(() => undefined);
      }
      const status = await app.query<{ status: string }>(`SELECT status FROM "FindingStatus" WHERE id = $1`, [ready.statusId]);
      expect(status.rows[0]?.status).toBe("disputed");
    } finally {
      await sender.query("ROLLBACK").catch(() => undefined);
      await holder.end().catch(() => undefined);
      await sender.end().catch(() => undefined);
    }
  }, 60_000);

  it("refuses an open finding on a replaced invoice until the link is withdrawn and the checks run again", async () => {
    const world = await seedCustomer("send-replaced");
    await seedSettings(world.customerId);
    const original = await fixtureInvoice(world, "arithmetic");
    const reissue = await fixtureInvoice(world, "duplicate_b");
    await insertLink(world.customerId, original.invoiceId, reissue.invoiceId, "the biller reissued this invoice");
    await runCustomerChecks(sqlOf(app), world.customerId);
    const linked = await latestSummary(world.customerId);
    expect(linked.summary.invoices.day1.find((row) => row.invoice_id === original.invoiceId)?.superseded_by).not.toBe("");
    const statusId = await openStatus(linked.id, original.invoiceId);
    await approveFinding(world.customerId, statusId);
    const held = await app.query<{ status: string }>(`SELECT status FROM "FindingStatus" WHERE id = $1`, [statusId]);
    expect(held.rows[0]?.status).toBe("approved");
    await expect(sendFinding(world.customerId, statusId)).rejects.toThrow("That invoice was replaced.");
    const withdrawn = await saveReissueChoice(sqlOf(app), {
      reissueInvoiceId: reissue.invoiceId,
      originalInvoiceId: "",
      note: "that link was a mistake",
      actor: "Ada",
      actorSub: "sub-reviewer",
    });
    expect(withdrawn).toEqual({ ok: true });
    await runCustomerChecks(sqlOf(app), world.customerId);
    const restored = await latestSummary(world.customerId);
    expect(restored.summary.invoices.day1.find((row) => row.invoice_id === original.invoiceId)?.superseded_by).toBe("");
    const again = await app.query<{ id: string; time_limit: string }>(
      `SELECT finding_status_id AS id, time_limit
       FROM "Finding"
       WHERE processing_run_id = $1 AND invoice_id = $2 AND finding_status_id = $3`,
      [restored.id, original.invoiceId, statusId],
    );
    expect(again.rows.length).toBeGreaterThan(0);
    expect(again.rows.every((row) => row.time_limit === "open")).toBe(true);
    await authorizeFinding(world.customerId, statusId);
    await sendFinding(world.customerId, statusId);
    const status = await app.query<{ status: string }>(`SELECT status FROM "FindingStatus" WHERE id = $1`, [statusId]);
    expect(status.rows[0]?.status).toBe("disputed");
  }, 60_000);

  it("stops treating an invoice as defense only once its unpaid mark is withdrawn", async () => {
    const world = await seedCustomer("unpaid");
    await seedSettings(world.customerId);
    const invoice = await fixtureInvoice(world, "duplicate_a");
    await owner.query(
      `UPDATE "ChargeLine"
       SET charged_from = DATE '2020-01-01', charged_to = DATE '2020-01-10', since_revision = since_revision + 1
       WHERE invoice_id = $1`,
      [invoice.invoiceId],
    );
    await reapprove(world.customerId, invoice.invoiceId);
    const note = "Ada said the carrier portal still shows this invoice open";
    expect(await saveUnpaidMark(sqlOf(app), { invoiceId: invoice.invoiceId, note, actor: "Ada", withdraw: false })).toEqual({ ok: true });
    expect(await saveUnpaidMark(sqlOf(app), { invoiceId: invoice.invoiceId, note, actor: "Ada", withdraw: true })).toEqual({ ok: true });
    const beforeRepeat = await app.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "InvoiceUnpaid" WHERE customer_id = $1`,
      [world.customerId],
    );
    const repeated = await saveUnpaidMark(sqlOf(app), { invoiceId: invoice.invoiceId, note, actor: "Ada", withdraw: true });
    expect(repeated).toEqual({ ok: false, message: "That mark was already withdrawn." });
    const afterRepeat = await app.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "InvoiceUnpaid" WHERE customer_id = $1`,
      [world.customerId],
    );
    expect(afterRepeat.rows[0]?.n).toBe(beforeRepeat.rows[0]?.n);

    await runCustomerChecks(sqlOf(app), world.customerId);
    const withdrawn = await unpaidRun(world.customerId, invoice.invoiceId);
    expect(withdrawn.summary.unpaid_decision_ids).toEqual([]);
    expect(withdrawn.expired.length).toBeGreaterThan(0);
    expect(withdrawn.expired.every((finding) => finding.defense_only !== true)).toBe(true);

    expect(await saveUnpaidMark(sqlOf(app), { invoiceId: invoice.invoiceId, note, actor: "Ada", withdraw: false })).toEqual({ ok: true });
    const live = await app.query<{ id: string }>(
      `SELECT id FROM "InvoiceUnpaid"
       WHERE customer_id = $1 AND invoice_id = $2 AND supersedes_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM "InvoiceUnpaid" undo WHERE undo.supersedes_id = "InvoiceUnpaid".id)`,
      [world.customerId, invoice.invoiceId],
    );
    expect(live.rows).toHaveLength(1);
    await runCustomerChecks(sqlOf(app), world.customerId);
    const marked = await unpaidRun(world.customerId, invoice.invoiceId);
    expect(marked.summary.unpaid_decision_ids).toEqual([live.rows[0]?.id]);
    expect(marked.expired.length).toBeGreaterThan(0);
    expect(marked.expired.every((finding) => finding.defense_only === true)).toBe(true);
  }, 60_000);

  it("keeps two companies' invoices with the same number apart in the report, each with its own finding, currency and PDF", async () => {
    const world = await seedCustomer("shared-number");
    await seedSettings(world.customerId);
    await seedFirm();
    const sample = await fixtureInvoice(world, "late_37", { number: "INV-7" });
    const cobalt = await fixtureInvoice(world, "duplicate_a", { number: "INV-7", party: "cobalt_line", name: "Cobalt Line", currency: "EUR" });
    const reportNow = async () => {
      await runCustomerChecks(sqlOf(app), world.customerId);
      const run = await latestSummary(world.customerId);
      const pdfOf = async (key: string) => new TextEncoder().encode(key);
      const prepared = await prepareReport(sqlOf(app), world.customerId, { rulesRunId: run.id, firmVersion: 1, actor: "Ada" }, pdfOf);
      return buildReport({ ...prepared.build, reportNumber: "DD-2026-0003", sample: true });
    };
    const files = (report: Awaited<ReturnType<typeof reportNow>>) =>
      report.exhibits.map((item) => [item.who.split(" · ")[0], ...new Set(item.clips.map((clip) => new TextDecoder().decode(clip.pdf)))]);

    // Only Sample Line's invoice has a finding.
    const one = await reportNow();
    expect(one.rows.map((row) => [row.invoice, row.billed, row.dispute])).toEqual([["INV-7 (Sample Line Logistics)", "$1,100.00", "$1,100.00"]]);
    expect(one.scope.map((row) => [row.invoice, row.billed, row.result.startsWith("Finding")])).toEqual([["INV-7 (Cobalt Line)", "EUR 2,000.00", false], ["INV-7 (Sample Line Logistics)", "$1,100.00", true]]);
    expect(files(one)).toEqual([["INV-7 (Sample Line Logistics)", `documents/${sample.invoiceId}.pdf`]]);
    expect(one.summary).toMatchObject({ money: [{ currency: "USD", over: "$1,100.00" }, { currency: "EUR", over: null, billed: "EUR 2,000.00" }], findings: [{ invoice: "INV-7 (Sample Line Logistics)", amount: "$1,100.00" }] });

    // A third invoice with the number, from Cobalt Line too, with errors of its own.
    const second = await fixtureInvoice(world, "arithmetic", { number: "INV-8", party: "cobalt_line", name: "Cobalt Line", currency: "EUR" });
    await owner.query(`UPDATE "Invoice" SET invoice_number = CASE WHEN id = $1 THEN 'INV-7' ELSE 'INV-6' END WHERE id IN ($1, $2)`, [second.invoiceId, cobalt.invoiceId]);
    await reapprove(world.customerId, second.invoiceId);
    await reapprove(world.customerId, cobalt.invoiceId);
    const both = await reportNow();
    expect(both.rows.map((row) => [row.invoice, row.billed, row.dispute])).toEqual([
      ["INV-7 (Sample Line Logistics)", "$1,100.00", "$1,100.00"],
      ["INV-7 (Cobalt Line)", "EUR 3,450.00", "EUR 500.00"],
    ]);
    expect(files(both)).toEqual([
      ["INV-7 (Cobalt Line)", `documents/${second.invoiceId}.pdf`],
      ["INV-7 (Sample Line Logistics)", `documents/${sample.invoiceId}.pdf`],
    ]);
    expect(both.summary?.findings.map((finding) => [finding.invoice, finding.amount])).toEqual([["INV-7 (Sample Line Logistics)", "$1,100.00"], ["INV-7 (Cobalt Line)", "EUR 500.00"]]);
    const rows = both.csv.split("\n").slice(2).filter((row) => row !== "").map((row) => row.split(",").slice(0, 2).join(" "));
    expect([...new Set(rows)]).toEqual(["INV-7 Cobalt Line", "INV-7 Sample Line Logistics"]);
  }, 60_000);

  it("reads a missing total as not shown, a printed one in full, and a passed time limit as a problem found", async () => {
    const world = await seedCustomer("missing-total");
    await seedSettings(world.customerId);
    await seedFirm();
    const missing = await fixtureInvoice(world, "duplicate_a");
    const old = await fixtureInvoice(world, "arithmetic");
    await owner.query(`UPDATE "ElementValue" SET state = 'confirmed_absent', text = NULL, value = NULL, page = NULL, since_revision = since_revision + 1 WHERE invoice_id = $1 AND element_key = 'total_due'`, [missing.invoiceId]);
    await owner.query(`UPDATE "ElementValue" SET text = '$3,450.00', value = NULL, since_revision = since_revision + 1 WHERE invoice_id = $1 AND element_key = 'total_due'`, [old.invoiceId]);
    await owner.query(
      `UPDATE "ChargeLine" SET charged_from = charged_from - INTERVAL '6 years', charged_to = charged_to - INTERVAL '6 years', since_revision = since_revision + 1 WHERE invoice_id = $1`,
      [old.invoiceId],
    );
    await reapprove(world.customerId, missing.invoiceId);
    await reapprove(world.customerId, old.invoiceId);
    await runCustomerChecks(sqlOf(app), world.customerId);
    const run = await latestSummary(world.customerId);
    const prepared = await prepareReport(sqlOf(app), world.customerId, { rulesRunId: run.id, firmVersion: 1, actor: "Ada" }, async () => new Uint8Array());
    expect(prepared.build.invoices.map((invoice) => [invoice.number, invoice.billed])).toEqual([["SYN-1005", "3450.00"], ["SYN-1006", null]]);
    const built = buildReport({ ...prepared.build, reportNumber: "DD-2026-0004", sample: true });
    expect(built.scope.map((row) => [row.invoice, row.billed])).toEqual([["SYN-1005", "$3,450.00"], ["SYN-1006", "Not shown"]]);
    expect(built.scope[0]?.result).toMatch(/^Problem found: .*math errors.*\. We can't pursue it, because the time limit has passed\./);
    expect(built.summary).toMatchObject({ withFindings: 0, money: [{ currency: "USD", over: null, billed: null, problem: true }] });
    expect(built.headline.every((total) => total.amount === "0.00")).toBe(true);
  }, 60_000);

  it("refuses a later run that changes the claim on the same finding", async () => {
    const world = await seedCustomer("claim-change");
    await seedSettings(world.customerId);
    await fixtureInvoice(world, "duplicate_a");
    const other = await fixtureInvoice(world, "duplicate_b");
    await runCustomerChecks(sqlOf(app), world.customerId);
    const saved = await latestSummary(world.customerId);
    const statusId = await openStatus(saved.id);
    await approveFinding(world.customerId, statusId);
    const line = await app.query<{ line_id: string; review_revision: string }>(
      `SELECT l.line_id, i.review_revision::text AS review_revision
       FROM "ChargeLine" l
       JOIN "Invoice" i ON i.id = l.invoice_id
       WHERE l.invoice_id = $1 AND l.retired = false
       ORDER BY l.line_id
       LIMIT 1`,
      [other.invoiceId],
    );
    const lineId = line.rows[0]?.line_id;
    const revision = line.rows[0]?.review_revision;
    if (lineId === undefined || revision === undefined) throw new Error("missing line");
    await authorizeFinding(world.customerId, statusId);
    const authorized = await app.query<{ amount: string }>(
      `SELECT authorized_amount::text AS amount FROM "FindingStatus" WHERE id = $1`,
      [statusId],
    );
    expect(authorized.rows[0]?.amount).toMatch(/^\d+\.\d{2}$/);
    // Review edits need an extract-v1 read. This fixture invoice has none, so give it one page.
    await owner.query(
      `UPDATE "Invoice" SET extraction_record = $2::jsonb WHERE id = $1`,
      [other.invoiceId, JSON.stringify({
        extraction_policy: "extract-v1",
        extraction_id: randomUUID(),
        page_set: { complete: true, pages: [1], pdf_page_count: 1, missing: [], duplicate: [], out_of_range: [] },
      })],
    );
    await app.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [
      world.customerId,
      JSON.stringify({
        actor: "Ada",
        reviewer_sub: "sub-ada",
        expected: [{ invoice_id: other.invoiceId, review_revision: Number(revision) }],
        updates: [{
          invoice_id: other.invoiceId,
          line_id: lineId,
          amount: "1.00",
          amount_page: 1,
          days: 1,
          days_page: 1,
          verification: "correct",
        }],
        retire: [],
        insert: [],
      }),
    ]);
    await runCustomerChecks(sqlOf(app), world.customerId);
    await expect(sendFinding(world.customerId, statusId)).rejects.toThrow(
      /no longer matches the authorized claim|not in the latest checks/,
    );
    const kept = await app.query<{ amount: string }>(
      `SELECT authorized_amount::text AS amount FROM "FindingStatus" WHERE id = $1`,
      [statusId],
    );
    expect(kept.rows[0]?.amount).toBe(authorized.rows[0]?.amount);
    const status = await app.query<{ status: string }>(`SELECT status FROM "FindingStatus" WHERE id = $1`, [statusId]);
    expect(status.rows[0]?.status).toBe("approved");
  }, 60_000);
});

function printedIds(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  const record = value as { day0?: { invoice_id?: string }[]; day1?: { invoice_id?: string }[] };
  return {
    day0: (record.day0 ?? []).map((item) => item.invoice_id),
    day1: (record.day1 ?? []).map((item) => item.invoice_id),
  };
}

function expectNoRunKeys(text: string, ids: readonly string[]): void {
  for (const id of ids) expect(text).not.toContain(id);
}

async function shownText(runId: string): Promise<string> {
  const findings = await app.query<{ explain: string; expected: string; actual: string }>(
    `SELECT explain, expected, actual FROM "Finding" WHERE processing_run_id = $1`,
    [runId],
  );
  const summary = await app.query<{ page_records: { invoices?: { day0?: { superseded_by: string }[]; day1?: { superseded_by: string }[] }; not_evaluable?: unknown; needs_info?: unknown } }>(
    `SELECT page_records FROM "ProcessingRun" WHERE id = $1`,
    [runId],
  );
  const records = summary.rows[0]?.page_records;
  return JSON.stringify({
    findings: findings.rows,
    superseded: [
      ...(records?.invoices?.day0 ?? []).map((row) => row.superseded_by),
      ...(records?.invoices?.day1 ?? []).map((row) => row.superseded_by),
    ],
    not_evaluable: printedIds(records?.not_evaluable),
    needs_info: printedIds(records?.needs_info),
  });
}

async function reportFingerprint(customerId: string, runId: string): Promise<string> {
  const prepared = await prepareReport(sqlOf(app), customerId, { rulesRunId: runId, firmVersion: 1, actor: "Ada" }, async () => new Uint8Array());
  const built = buildReport({ ...prepared.build, reportNumber: "DD-2026-0001" });
  return JSON.stringify({
    csv: built.csv,
    day0: prepared.build.day0,
    day1: prepared.build.day1,
  });
}

async function unpaidRun(
  customerId: string,
  invoiceId: string,
): Promise<{ summary: RulesSummary; expired: { defense_only: boolean | null }[] }> {
  const run = await latestSummary(customerId);
  const expired = await app.query<{ defense_only: boolean | null }>(
    `SELECT defense_only FROM "Finding" WHERE processing_run_id = $1 AND invoice_id = $2 AND time_limit = 'expired'`,
    [run.id, invoiceId],
  );
  return { summary: run.summary, expired: expired.rows };
}

async function latestSummary(customerId: string): Promise<{ id: string; summary: RulesSummary; findings: { rule: string }[] }> {
  const run = await app.query<{ id: string; page_records: RulesSummary }>(
    `SELECT id, page_records FROM "ProcessingRun"
     WHERE customer_id = $1 AND kind = 'rules' AND finished_at IS NOT NULL
     ORDER BY finished_at DESC, id DESC LIMIT 1`,
    [customerId],
  );
  const row = run.rows[0];
  if (row === undefined) throw new Error("no rules run");
  const findings = await app.query<{ rule: string }>(
    `SELECT rule FROM "Finding" WHERE processing_run_id = $1`,
    [row.id],
  );
  return { id: row.id, summary: row.page_records, findings: findings.rows };
}

async function openStatus(runId: string, invoiceId?: string): Promise<string> {
  const open = await app.query<{ id: string }>(
    `SELECT finding_status_id AS id FROM "Finding"
     WHERE processing_run_id = $1
       AND time_limit = 'open'
       AND finding_status_id IS NOT NULL
       AND ($2::uuid IS NULL OR invoice_id = $2::uuid)
     LIMIT 1`,
    [runId, invoiceId ?? null],
  );
  return required(open.rows[0]?.id);
}

async function approveFinding(customerId: string, statusId: string): Promise<void> {
  await transitionFinding(sqlOf(app), {
    customerId,
    findingStatusId: statusId,
    step: { to: "validated", actor: "Ada" },
  });
  await transitionFinding(sqlOf(app), {
    customerId,
    findingStatusId: statusId,
    step: {
      to: "approved",
      actor: "Ada",
      sub: "sub-ada",
      runId: await latestRulesRun(customerId),
      source: "customer",
      convention: "day1",
      instructionNote: "Email from Harbor",
    },
  });
}

/** The latest finished rules run, the one a finding page shows. */
async function latestRulesRun(customerId: string): Promise<string> {
  const run = await app.query<{ id: string }>(
    `SELECT id FROM "ProcessingRun" WHERE customer_id = $1 AND kind = 'rules' AND finished_at IS NOT NULL
     ORDER BY finished_at DESC, id DESC LIMIT 1`,
    [customerId],
  );
  return required(run.rows[0]?.id);
}

async function insertSubmission(customerId: string): Promise<string> {
  const submission = await app.query<{ id: string }>(
    `INSERT INTO "Submission" (customer_id) VALUES ($1) RETURNING id`,
    [customerId],
  );
  return required(submission.rows[0]?.id);
}

async function insertCountingApproval(customerId: string, payload: unknown): Promise<void> {
  await seedApproval(owner, customerId, payload);
}

/** Approves the invoice again at its current revision, with a new approval event. */
async function reapprove(customerId: string, invoiceId: string): Promise<void> {
  const hash = await owner.query<{ sha256: string }>(
    `SELECT d.sha256 FROM "Invoice" i JOIN "Document" d ON d.id = i.document_id WHERE i.id = $1`,
    [invoiceId],
  );
  const current = await owner.query<{ approval: Record<string, unknown> | null }>(
    `SELECT payload AS approval FROM "AuditEvent" e JOIN "Invoice" i ON i.approved_event_id = e.id WHERE i.id = $1`,
    [invoiceId],
  );
  await insertCountingApproval(customerId, {
    ...(current.rows[0]?.approval ?? {}),
    document_hash: required(hash.rows[0]?.sha256),
    invoice_id: invoiceId,
    outcome: "approved",
    review_policy: "review-v1",
  });
}

/** Approval authorizes the claim. A later run that changed it needs a re-authorization before a send. */
async function authorizeFinding(customerId: string, statusId: string): Promise<void> {
  const state = await app.query<{ state: string | null; run: string | null }>(
    `SELECT authorization_state(s.customer_id, s.id, s.approved_convention) AS state,
            (SELECT r.id FROM "ProcessingRun" r
             WHERE r.customer_id = s.customer_id AND r.kind = 'rules' AND r.finished_at IS NOT NULL
             ORDER BY r.finished_at DESC, r.id DESC LIMIT 1) AS run
     FROM "FindingStatus" s WHERE s.id = $1 AND s.customer_id = $2`,
    [statusId, customerId],
  );
  const row = state.rows[0];
  if (row?.state !== "changed" || row.run === null) return;
  await reauthorizeFinding(sqlOf(app), {
    customerId,
    findingStatusId: statusId,
    runId: row.run,
    reviewer: { name: "Ada", sub: "sub-ada" },
    source: "customer",
    reference: "Email from Harbor",
  });
}

async function sendFinding(customerId: string, statusId: string): Promise<void> {
  await sendByHandForTest(sqlOf(owner), {
    delivery: TEST_DELIVERY,
    customerId,
    findingStatusId: statusId,
    actor: "Send gate",
    sub: "sub-send-gate",
    submissionId: await insertSubmission(customerId),
  });
}

async function prepareOpenSend(name: string): Promise<{ customerId: string; statusId: string }> {
  const world = await seedCustomer(name);
  await seedSettings(world.customerId);
  await fixtureInvoice(world, "late_37");
  await runCustomerChecks(sqlOf(app), world.customerId);
  const saved = await latestSummary(world.customerId);
  const statusId = await openStatus(saved.id);
  await approveFinding(world.customerId, statusId);
  await authorizeFinding(world.customerId, statusId);
  return { customerId: world.customerId, statusId };
}

async function portalRows(customerId: string): Promise<string> {
  await owner.query("BEGIN");
  try {
    await owner.query("SELECT set_config('app.customer_id', $1, true)", [customerId]);
    const invoices = await owner.query(`SELECT invoice_number, status, disputable::text AS disputable FROM portal_invoice_rows()`);
    const findings = await owner.query(`SELECT invoice_number, title, plain_text FROM portal_finding_rows()`);
    return JSON.stringify({ invoices: invoices.rows, findings: findings.rows });
  } finally {
    await owner.query("ROLLBACK");
  }
}

async function loserAfterLock(winnerSql: string, winnerValues: readonly unknown[], loserSql: string, loserValues: readonly unknown[]): Promise<string> {
  const left = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
  const right = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
  await left.connect();
  await right.connect();
  try {
    const pid = await right.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    const waiter = pid.rows[0]?.pid;
    if (waiter === undefined) throw new Error("missing backend pid");
    await left.query("BEGIN");
    await right.query("BEGIN");
    await left.query(winnerSql, [...winnerValues]);
    const pending = right.query(loserSql, [...loserValues]).then(
      () => ({ failed: false as const }),
      (error: unknown) => ({ failed: true as const, error }),
    );
    await waitForCustomerLock(waiter);
    await left.query("COMMIT");
    const result = await pending;
    await right.query("ROLLBACK").catch(() => undefined);
    if (!result.failed) throw new Error("the second insert succeeded");
    return result.error instanceof Error ? result.error.message : String(result.error);
  } finally {
    await left.end().catch(() => undefined);
    await right.end().catch(() => undefined);
  }
}

async function waitForCustomerLock(pid: number): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 5000) {
    const waiting = await owner.query<{ n: number }>(
      `SELECT count(*)::int AS n
       FROM pg_locks waiting
       JOIN pg_locks held
         ON held.transactionid = waiting.transactionid
        AND held.granted
        AND NOT waiting.granted
       JOIN pg_locks customer_lock ON customer_lock.pid = held.pid AND customer_lock.granted
       JOIN pg_class class ON class.oid = customer_lock.relation AND class.relname = 'Customer'
       WHERE waiting.pid = $1`,
      [pid],
    );
    if ((waiting.rows[0]?.n ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("the second insert did not wait for the customer lock");
}

function linkText(): string {
  return `INSERT INTO "InvoiceReissue" (customer_id, original_invoice_id, reissue_invoice_id, note, created_by, created_by_sub)
          VALUES ($1, $2, $3, $4, 'Ada', 'sub-ada')`;
}

function undoText(): string {
  return `INSERT INTO "InvoiceReissue" (customer_id, original_invoice_id, reissue_invoice_id, note, created_by, supersedes_id, created_by_sub)
          VALUES ($1, $2, $3, $4, 'Ada', $5, 'sub-ada')`;
}

async function insertLink(customerId: string, original: string, reissue: string, note: string): Promise<string> {
  const inserted = await app.query<{ id: string }>(`${linkText()} RETURNING id`, [customerId, original, reissue, note]);
  const id = inserted.rows[0]?.id;
  if (id === undefined) throw new Error("missing link");
  return id;
}

type World = { customerId: string; billerId: string; billers: Map<string, string> };

async function seedCustomer(name: string): Promise<World> {
  const customer = await app.query<{ id: string }>(
    `INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`,
    [`cfg-${name}`, name],
  );
  const customerId = required(customer.rows[0]?.id);
  const billers = new Map<string, string>();
  for (const party of ["sample_line", "cobalt_line"]) {
    const biller = await app.query<{ id: string }>(
      `INSERT INTO "Biller" (customer_id, party_id, kind) VALUES ($1, $2, 'ocean_carrier') RETURNING id`,
      [customerId, party],
    );
    billers.set(party, required(biller.rows[0]?.id));
  }
  return { customerId, billerId: required(billers.get("sample_line")), billers };
}

async function plainInvoice(world: World, number: string, approved: boolean, party = "sample_line"): Promise<string> {
  const hash = createHash("sha256").update(`${world.customerId}:${number}`).digest("hex");
  const document = await app.query<{ id: string }>(
    `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 128) RETURNING id`,
    [world.customerId, hash],
  );
  const invoice = await owner.query<{ id: string }>(
    `INSERT INTO "Invoice" (
       customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count, biller_id, unresolved
     ) VALUES ($1, $2, $3, 'Sample', 'Buyer', 'USD', 1, $4, '[]'::jsonb)
     RETURNING id`,
    [world.customerId, required(document.rows[0]?.id), number, world.billers.get(party)],
  );
  const invoiceId = required(invoice.rows[0]?.id);
  if (approved) {
    await insertCountingApproval(world.customerId, {
      document_hash: hash,
      element_key: "charge_lines",
      extracted_text: null,
      outcome: "approved",
      review_policy: "review-v1",
      page: null,
      decided_by: "Ada",
      decided_at: reviewedAt,
      party_id: party,
      settings_version: 1,
    });
  }
  return invoiceId;
}

/** `as` stores the same invoice under another number, company or currency, with its own PDF key. */
async function fixtureInvoice(world: World, id: FixtureId, as: { number?: string; party?: string; name?: string; currency?: string } = {}): Promise<{ invoiceId: string; number: string }> {
  const hash = createHash("sha256").update(`${world.customerId}:${id}:${Date.now()}:${Math.random()}`).digest("hex");
  const truth = truthOf(id);
  const pages = pagesFromFixture(id);
  const read = assembleRead(pages, pages.map((page) => textOf(page)));
  const document = await app.query<{ id: string }>(
    `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 128) RETURNING id`,
    [world.customerId, hash],
  );
  const currency = as.currency ?? read.currency;
  const number = as.number ?? truth.invoice_number;
  const invoice = await owner.query<{ id: string }>(
    `INSERT INTO "Invoice" (
       customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count, biller_id, unresolved
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
     RETURNING id`,
    [
      world.customerId,
      required(document.rows[0]?.id),
      number,
      as.name ?? read.billingParty,
      read.billedParty,
      currency,
      read.pageCount,
      world.billers.get(as.party ?? "sample_line"),
      JSON.stringify(read.unresolved),
    ],
  );
  const invoiceId = required(invoice.rows[0]?.id);
  if (as.number !== undefined) await owner.query(`UPDATE "Document" SET storage_key = $2 WHERE id = $1`, [required(document.rows[0]?.id), `documents/${invoiceId}.pdf`]);
  for (const element of read.elements) {
    await owner.query(
      `INSERT INTO "ElementValue" (customer_id, invoice_id, element_key, state, text, value, page, grounded)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        world.customerId,
        invoiceId,
        element.key,
        element.state,
        // The printed currency goes with the invoice's.
        as.currency === undefined ? element.text : element.text?.replaceAll(read.currency, as.currency),
        element.value,
        element.page,
        element.grounded,
      ],
    );
  }
  for (const line of read.lines) {
    await owner.query(
      `INSERT INTO "ChargeLine" (
         customer_id, invoice_id, line_id, container, charge, charged_from, charged_to, days, rate, amount, currency,
         container_page, from_page, to_page, days_page, rate_page, amount_page
       ) VALUES (
         $1, $2, $3, $4, $5, $6::date, $7::date, $8, $9::numeric, $10::numeric, $11,
         $12, $13, $14, $15, $16, $17
       )`,
      [
        world.customerId,
        invoiceId,
        line.lineId,
        line.container,
        line.charge,
        line.chargedFrom,
        line.chargedTo,
        line.days,
        line.rate,
        line.amount,
        currency,
        line.containerPage,
        line.fromPage,
        line.toPage,
        line.daysPage,
        line.ratePage,
        line.amountPage,
      ],
    );
  }
  for (const decision of decisionsFor(id, hash, as.party)) {
    if (decision.review_policy === "review-v1") await insertCountingApproval(world.customerId, decision);
    else {
      await app.query(
        `INSERT INTO "AuditEvent" (customer_id, actor, action, payload) VALUES ($1, 'Ada', 'review_decision', $2::jsonb)`,
        [world.customerId, JSON.stringify(decision)],
      );
    }
  }
  return { invoiceId, number };
}

async function seedSettings(customerId: string): Promise<void> {
  const config = parseCustomerConfig(fs.readFileSync(path.join(repoRoot, "fixtures/config/harbor_home.yaml"), "utf8"), "harbor_home.yaml");
  const kinds = { ...(config.billing_party_kinds ?? {}) };
  for (const id of [...(config.authorization?.covers ?? []), ...config.billing_parties.pursue, ...config.billing_parties.do_not_pursue]) {
    if (kinds[id] === undefined) kinds[id] = "ocean_carrier";
  }
  config.billing_party_kinds = kinds;
  await app.query(
    `INSERT INTO "CustomerConfigVersion" (customer_id, version, config, created_by) VALUES ($1, 1, $2::jsonb, 'Ada')`,
    [customerId, JSON.stringify(config)],
  );
}

async function seedFirm(): Promise<void> {
  const existing = await app.query<{ n: number }>(`SELECT count(*)::int AS n FROM "FirmProfileVersion"`);
  if ((existing.rows[0]?.n ?? 0) > 0) return;
  await app.query(
    `INSERT INTO "FirmProfileVersion" (version, firm_name, city_state, reply_to, signer_name, signer_title, created_by)
     VALUES (1, 'North Bay', 'Cleveland, OH', 'reply@northbayaudit.com', 'Ada', 'Counsel', 'Ada')`,
  );
}

function decisionsFor(id: FixtureId, hash: string, party = "sample_line"): SavedDecision[] {
  const truth = truthOf(id);
  const pages = pagesFromFixture(id);
  const stitched = stitch([...pages]);
  const presence = assignPresence(stitched, "import");
  const session = startReview({
    documentHash: hash,
    invoice: stitched,
    elements: presence,
    pages: truth.pages,
    name: "Reviewer",
    at: reviewedAt,
  });
  for (let page = 1; page <= truth.pages; page += 1) session.acknowledge(page);
  for (const key of truth.review_cases?.after_review.confirmed_absent ?? []) {
    if (presence[key as ElementKey]?.state === "suggested_absent") session.confirmAbsent(key as ElementKey);
  }
  session.approveLines();
  return session.finish().decisions.map((decision) =>
    decision.outcome === "approved" ? { ...decision, party_id: party, settings_version: 1, review_policy: "review-v1" } : decision,
  );
}

function truthOf(id: FixtureId): FixtureTruth {
  return fixtureTruthSchema.parse(JSON.parse(fs.readFileSync(path.join(repoRoot, "fixtures/synthetic", `${id}.json`), "utf8")));
}

function sqlOf(client: Client): ReviewSql {
  return {
    async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      const result = await client.query(text, values === undefined ? undefined : [...values]);
      return { rows: result.rows as T[] };
    },
  };
}

function required(id: string | undefined): string {
  if (id === undefined) throw new Error("missing id");
  return id;
}

function reissueDatabaseUrl(): string {
  const url = new URL(testDatabaseUrl());
  url.pathname = "/dd_reissue_test";
  return url.toString();
}

async function ensurePortalRoles(url: string): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const existing = await client.query<{ rolname: string }>(
      `SELECT rolname FROM pg_roles WHERE rolname IN ('dd_portal', 'dd_portal_reader', 'dd_portal_lookup')`,
    );
    const names = new Set(existing.rows.map((row) => row.rolname));
    if (!names.has("dd_portal")) await client.query(`CREATE ROLE dd_portal LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    if (!names.has("dd_portal_reader")) {
      await client.query(`CREATE ROLE dd_portal_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    }
    if (!names.has("dd_portal_lookup")) {
      await client.query(`CREATE ROLE dd_portal_lookup NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    }
    await client.query(`GRANT dd_portal_reader TO CURRENT_USER`);
    await client.query(`GRANT dd_portal_lookup TO CURRENT_USER`);
  } finally {
    await client.end();
  }
}

async function ensureAppRole(url: string): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const existing = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'dd_app'");
    if ((existing.rowCount ?? 0) > 0) return;
    await queryIgnoringDuplicateRole(client, fs.readFileSync(path.join(webRoot, "prisma/create-app-role.sql"), "utf8"));
  } finally {
    await client.end();
  }
}

async function ensureDatabase(url: string): Promise<void> {
  const name = new URL(url).pathname.replace(/^\//, "");
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const client = new Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    const existing = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if ((existing.rowCount ?? 0) === 0) await client.query(`CREATE DATABASE "${name}"`);
  } finally {
    await client.end();
  }
}
