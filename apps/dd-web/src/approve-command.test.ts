import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CHECKS_WAITING, ELEMENT_KEYS, customerConfigSchema, savedDecisionSchema } from "dd-core";
import { Client } from "pg";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assembleRead } from "../../dd-worker/src/read";
import { prepareReport } from "../../dd-worker/src/report/load";
import { pagesFromFixture, textOf } from "../../dd-worker/src/synthetic-pages";
import {
  approveFindingAction,
  recordDeliveryAction,
  recordMoneyAction,
  recordReplyAction,
  reverseEntryAction,
  validateFindingAction,
} from "./app/(signed-in)/customers/finding-status-actions";
import { StatusPanel } from "./app/(signed-in)/customers/finding-status-panel";
import { rerunChecks } from "./app/(signed-in)/customers/rerun-checks";
import { approveInvoice, reviewAction, setBillingParty } from "./app/(signed-in)/review/actions";
import { appDatabaseUrl, testDatabaseUrl } from "./db/guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./db/test-role";
import {
  linkFinding,
  readAuthorization,
  readFindingMismatches,
  readRecovered,
  reauthorizeFinding,
  recordLedgerEntry,
  transitionFinding,
} from "./finding-status";
import { dismissedPieces, loadFindingDetail, readFindingsBoard, staffLines } from "./findings-data";
import { findingHeader } from "./app/(signed-in)/customers/finding-header";
import { FindingsTable, recoveredCellText } from "./app/(signed-in)/customers/findings-table";
import { haveText, readContainers } from "./containers-data";
import { allocateCustomer } from "./allocate";
import { readSentCarrier } from "./dispute-sent";
import { readSameRunExport } from "./report/export";
import { readWaitingInvoices } from "./waiting-invoices";
import { pgIntake } from "./intake/db";
import { readBillingChoice, readInvoice, recordApproval, recordBillingParty, type ReviewSql } from "./review-data";
import { recoveredText } from "./recovered-view";
import { listInvoices } from "./screen-data";
import { encodeSession, setCookieReader } from "./session";
import { carrierInvoiceCounts, insertSettingsVersion, saveCustomerSettings } from "./settings";
import { draftFromConfig, settingsYaml as draftYaml } from "./settings-draft";
import { TEST_DELIVERY } from "./test-delivery";
import { sendByHandForTest } from "./test-send";
import { parseDelivery } from "./delivery-input";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// Work the actions schedule for after the response (dispute drafts). There is no request here, so it is kept, and run where a test says.
const afterResponse = vi.hoisted(() => [] as (() => Promise<void>)[]);
vi.mock("next/server", () => ({ after: (work: () => Promise<void>) => void afterResponse.push(work) }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APPROVE_COMMAND = path.join(webRoot, "prisma/migrations/20261204120000_approve_command/migration.sql");
const LIFT = path.join(webRoot, "prisma/migrations/20261206120000_lift_approval_pause/migration.sql");
const PAUSE_LINE = "  RAISE EXCEPTION 'Approval is paused while review checks are updated.';\n";
const SECRET = "test-secret-for-approve-command-0000000";
const ADA = { name: "Ada", sub: "sub-ada" };
const BEA = { name: "Bea", sub: "sub-bea" };
const CHANGED_AFTER_SEND = "This finding changed after it was sent. Send it again before recording the reply.";
const NO_MATCH = "This finding no longer matches the authorized claim.";

type World = { customerId: string; configId: string; documentId: string; invoiceId: string; version: number };
/** What the rules run stores for a finding's time limit. The defaults are an open carrier finding. */
type FindingFields = { timeLimit?: string; defenseOnly?: boolean; partyKind?: string; fileBy?: string; convention?: "day0" | "day1" };

function form(values: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}

describe("approve command", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let seq = 0;
  const saved = { url: process.env.DATABASE_URL, secret: process.env.DD_SESSION_SECRET };

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_approve_command_test";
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
    // The server action and the readers open their own connection as dd_app.
    process.env.DATABASE_URL = appDatabaseUrl(ownerUrl);
    process.env.DD_SESSION_SECRET = SECRET;
    signIn(ADA);
  }, 180_000);

  afterAll(async () => {
    setCookieReader(async () => undefined);
    restoreEnv("DATABASE_URL", saved.url);
    restoreEnv("DD_SESSION_SECRET", saved.secret);
    await app?.end();
    await owner?.end();
  });

  it("approves from the real server action through the migrated approve_invoice, with no pause and no test seam", async () => {
    // The lift migration is the approve_command body with exactly the pause line removed.
    const before = functionText(fs.readFileSync(APPROVE_COMMAND, "utf8"), "CREATE FUNCTION approve_invoice(");
    const after = functionText(fs.readFileSync(LIFT, "utf8"), "CREATE OR REPLACE FUNCTION approve_invoice(");
    expect(before.split(PAUSE_LINE).length - 1).toBe(1);
    expect(after).toBe(before.replace(PAUSE_LINE, "").replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION"));
    const definition = await owner.query<{ body: string }>(
      `SELECT pg_get_functiondef('approve_invoice(uuid, uuid, text, text, bigint, text, integer)'::regprocedure) AS body`,
    );
    expect(definition.rows[0]?.body).not.toContain("paused");

    const world = await readyInvoice("lifted");
    const shown = await revision(world.invoiceId);
    expect(await approveInvoice(world.invoiceId, shown, "sample_line", world.version)).toEqual({ message: "" });
    expect(await approvalEvents(world.customerId)).toBe(1);
    const event = await currentEvent(world.invoiceId);
    const invoice = await owner.query<{ approved_event_id: string; approved_revision: string; approved_by: string }>(
      `SELECT approved_event_id, approved_revision::text AS approved_revision, approved_by FROM "Invoice" WHERE id = $1`,
      [world.invoiceId],
    );
    expect(invoice.rows[0]).toEqual({ approved_event_id: event.id, approved_revision: shown, approved_by: ADA.sub });
    expect(await isApproved(world)).toBe(true);
    expect(await billerParty(world.invoiceId)).toBe("sample_line");
    // Production has only the one signature. There is no bypass argument or second function.
    const overloads = await owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_proc WHERE proname LIKE 'approve_invoice%'`,
    );
    expect(overloads.rows[0]?.n).toBe(1);
  });

  describe("after the freeze", () => {
    it("runs one invoice and finding end to end through the real server actions, from approval to realized", async () => {
      // A synthetic invoice stored the way the worker stores it, every page viewed, the carrier chosen.
      const world = await readyInvoice("end-to-end", { fixture: "free_time_overbill" });
      const initial = { message: "" };

      // Approve the invoice from the review screen.
      const shown = await revision(world.invoiceId);
      expect(await approveInvoice(world.invoiceId, shown, "sample_line", world.version)).toEqual(initial);
      expect(await isApproved(world)).toBe(true);
      const approval = await currentEvent(world.invoiceId);
      expect(approval.payload).toMatchObject({ review_policy: "review-v1", party_id: "sample_line", reviewer_sub: ADA.sub });
      expect(await billerParty(world.invoiceId)).toBe("sample_line");

      // Run the checks from the customer page. The real rules engine finds the free-time overbill.
      await rerunChecks(form({ customerId: world.customerId }));
      const run = await latestRun(world.customerId);
      expect(run.records).toMatchObject({ failed: false, money_policy: "money-v2", invoice_ids: [world.invoiceId] });
      const fresh = await owner.query<{ fresh: boolean }>(`SELECT rules_run_is_fresh($1, $2) AS fresh`, [world.customerId, run.id]);
      expect(fresh.rows[0]?.fresh).toBe(true);
      const found = await owner.query<{ status_id: string; amount: string; rule: string }>(
        `SELECT finding_status_id AS status_id, disputable_amount::text AS amount, rule
         FROM "Finding" WHERE processing_run_id = $1 AND invoice_id = $2 AND convention = 'day0'`,
        [run.id, world.invoiceId],
      );
      expect(found.rows).toHaveLength(1);
      const statusId = required(found.rows[0]?.status_id);
      const amount = required(found.rows[0]?.amount);
      expect(found.rows[0]?.rule).toBe("R3");
      expect(await statusOf(statusId)).toBe("identified");
      const ids = { customerId: world.customerId, findingStatusId: statusId };

      expect(await validateFindingAction(initial, form(ids))).toEqual(initial);
      expect(await statusOf(statusId)).toBe("validated");

      expect(
        await approveFindingAction(
          initial,
          form({ ...ids, runId: run.id, convention: "day0", source: "customer", reference: "Email from Harbor, May 3" }),
        ),
      ).toEqual(initial);
      expect(await statusOf(statusId)).toBe("approved");
      expect(await authorizationRows(statusId)).toEqual([
        { amount, by: ADA.sub, name: ADA.name, source: "customer", reference: "Email from Harbor, May 3" },
      ]);

      expect(await handSend({ ...ids, ...TEST_DELIVERY })).toEqual(initial);
      expect(await statusOf(statusId)).toBe("disputed");
      const [sent] = await sends(statusId);

      expect(
        await recordReplyAction(
          initial,
          form({ ...ids, findingSubmissionId: required(sent), outcome: "accepted", replyRef: "Harbor reply 9", agreedAmount: amount }),
        ),
      ).toEqual(initial);
      expect(await statusOf(statusId)).toBe("accepted");

      // There is no ledger screen yet. The ledger entry goes through the same function the allocation command uses.
      await recordLedgerEntry(sqlOf(app), {
        customerId: world.customerId,
        findingStatusId: statusId,
        amount,
        currency: "USD",
        kind: "refund_confirmed",
        recordedBy: ADA.name,
        recordedBySub: "sub-ada",
        proofRef: "Remittance 51",
      });
      expect(await statusOf(statusId)).toBe("realized");

      const stored = await owner.query<{ agreed: string; reply: string; submission: string | null }>(
        `SELECT agreed_amount::text AS agreed, reply_submission_id AS reply, submission_id AS submission FROM "FindingStatus" WHERE id = $1`,
        [statusId],
      );
      expect(stored.rows[0]).toMatchObject({ agreed: amount, reply: sent });
      expect(stored.rows[0]?.submission).not.toBeNull();
      const history = await owner.query<{ actor: string; payload: Record<string, string> }>(
        `SELECT actor, payload FROM "AuditEvent" WHERE action = 'finding_status' AND payload->>'finding_status_id' = $1 ORDER BY at, id`,
        [statusId],
      );
      expect(history.rows.map((row) => `${row.payload.from}>${row.payload.to}`)).toEqual([
        "identified>validated",
        "validated>approved",
        "approved>disputed",
        "disputed>accepted",
        "accepted>realized",
      ]);
      expect(history.rows[3]?.payload.finding_submission_id).toBe(sent);
      expect(history.rows[4]?.payload.ledger_entry_id).toEqual(expect.any(String));
      const ledger = await owner.query<{ kind: string; amount: string }>(
        `SELECT kind, amount::text AS amount FROM "LedgerEntry" WHERE finding_status_id = $1`,
        [statusId],
      );
      expect(ledger.rows).toEqual([{ kind: "refund_confirmed", amount }]);
    });

    it("approves under one carrier, re-approves under another after a correction, and every reader follows", async () => {
      const world = await readyInvoice("carrier");
      const first = await revision(world.invoiceId);
      expect(await approveInvoice(world.invoiceId, first, "sample_line", world.version)).toEqual({ message: "" });
      const firstEvent = await currentEvent(world.invoiceId);
      expect(firstEvent.payload.party_id).toBe("sample_line");
      expect(await billerParty(world.invoiceId)).toBe("sample_line");

      // A correction moves the revision. The approval stops counting until it is approved again.
      await correct(world, ADA);
      expect(await isApproved(world)).toBe(false);
      expect(await approveInvoice(world.invoiceId, first, "northbay_line", world.version)).toEqual({
        message: "This invoice changed. Reload it and try again.",
      });
      await chooseParty(world, "northbay_line");
      const second = await revision(world.invoiceId);
      expect(await approveInvoice(world.invoiceId, second, "northbay_line", world.version)).toEqual({ message: "" });
      const secondEvent = await currentEvent(world.invoiceId);
      expect(secondEvent.id).not.toBe(firstEvent.id);

      // Review screen and approval header.
      const loaded = await readInvoice(sqlOf(app), world.invoiceId);
      if (loaded === null) throw new Error("missing invoice");
      expect(loaded.approval?.party_id).toBe("northbay_line");
      expect((await readBillingChoice(sqlOf(app), loaded)).chosenPartyId).toBe("northbay_line");
      // Allocation moves the biller to the approved carrier.
      expect(await billerParty(world.invoiceId)).toBe("northbay_line");
      // Invoice list shows the second approval's time.
      const listed = (await listInvoices())?.find((row) => row.id === world.invoiceId);
      expect(listed?.approvedAt).toBe(secondEvent.payload.decided_at);
      // Rules run: the invoice is do not pursue under the new carrier.
      const run = await latestRun(world.customerId);
      expect(run.records.failed).toBe(false);
      const day1 = (run.records.invoices as { day1: { invoice_id: string; do_not_pursue: boolean }[] }).day1;
      expect(day1.find((row) => row.invoice_id === world.invoiceId)?.do_not_pursue).toBe(true);
      // Findings board.
      const board = await readFindingsBoard(world.customerId);
      expect(board?.rows.find((row) => row.invoiceId === world.invoiceId)?.refused).toBe(true);
      // Worker report loader.
      const report = await prepareReport(sqlOf(app), world.customerId, { rulesRunId: run.id, firmVersion: 1, actor: "Ada" }, async () =>
        new Uint8Array(),
      );
      expect(report.build.invoices.map((invoice) => invoice.partyId)).toEqual(["northbay_line"]);
    });

    it("bumps eligibility once, stores the full approval, and refuses a duplicate with no event and no bump", async () => {
      const world = await readyInvoice("duplicate");
      const before = await eligibility(world.customerId);
      const expected = Number(await revision(world.invoiceId));
      const input = { invoiceId: world.invoiceId, reviewer: ADA, expectedRevision: expected, partyId: "sample_line", settingsVersion: world.version };
      expect(await recordApproval(sqlOf(app), input)).toEqual({ ok: true });
      expect(BigInt(await eligibility(world.customerId)) - BigInt(before)).toBe(1n);
      const event = await currentEvent(world.invoiceId);
      const parsed = savedDecisionSchema.parse(event.payload);
      expect(parsed).toMatchObject({
        outcome: "approved",
        review_policy: "review-v1",
        element_key: "charge_lines",
        party_id: "sample_line",
        settings_version: world.version,
        reviewer_sub: ADA.sub,
        decided_by: ADA.name,
        review_revision: expected,
        acknowledged_pages: [1],
      });
      expect(event.payload.invoice_id).toBe(world.invoiceId);
      const extraction = await owner.query<{ id: string }>(
        `SELECT extraction_record->>'extraction_id' AS id FROM "Invoice" WHERE id = $1`,
        [world.invoiceId],
      );
      expect(parsed.extraction_id).toBe(extraction.rows[0]?.id);
      const invoice = await owner.query<{ approved_by: string; approved_revision: string }>(
        `SELECT approved_by, approved_revision::text AS approved_revision FROM "Invoice" WHERE id = $1`,
        [world.invoiceId],
      );
      expect(invoice.rows[0]).toEqual({ approved_by: ADA.sub, approved_revision: String(expected) });

      const events = await approvalEvents(world.customerId);
      const bumped = await eligibility(world.customerId);
      expect(await recordApproval(sqlOf(app), input)).toEqual({ ok: false, message: "This invoice is already approved." });
      expect(await approvalEvents(world.customerId)).toBe(events);
      expect(await eligibility(world.customerId)).toBe(bumped);
      expect((await currentEvent(world.invoiceId)).id).toBe(event.id);
    });

    it("refuses another reviewer's page views, an invoice with no live lines, and a carrier other than the one chosen", async () => {
      const world = await readyInvoice("reviewer");
      const expected = Number(await revision(world.invoiceId));
      expect(
        await recordApproval(sqlOf(app), { invoiceId: world.invoiceId, reviewer: BEA, expectedRevision: expected, partyId: "sample_line", settingsVersion: world.version }),
      ).toEqual({ ok: false, message: "This invoice is not ready for approval." });

      const empty = await readyInvoice("no-lines", { lines: false });
      expect(
        await recordApproval(sqlOf(app), {
          invoiceId: empty.invoiceId,
          reviewer: ADA,
          expectedRevision: Number(await revision(empty.invoiceId)),
          partyId: "sample_line",
          settingsVersion: empty.version,
        }),
      ).toEqual({ ok: false, message: "This invoice is not ready for approval." });

      // cobalt_line is in the settings, but sample_line is the carrier chosen on this invoice.
      await expect(directApprove(world, "cobalt_line", world.version)).rejects.toThrow("Choose a billing party before approving.");
      await expect(directApprove(world, "retired_line", world.version)).rejects.toThrow(
        "That billing party is not in the current settings.",
      );
      expect(await approvalEvents(world.customerId)).toBe(0);
      expect(await approvalEvents(empty.customerId)).toBe(0);
    });

    it("refuses settings that changed after the form loaded, in the app and in the database", async () => {
      const world = await readyInvoice("settings");
      const saved = await insertSettingsVersion(sqlOf(app), { customerId: world.customerId, yaml: settingsYaml(world), actor: "Ada" });
      expect(saved.ok).toBe(true);
      const expected = Number(await revision(world.invoiceId));
      expect(
        await recordApproval(sqlOf(app), { invoiceId: world.invoiceId, reviewer: ADA, expectedRevision: expected, partyId: "sample_line", settingsVersion: world.version }),
      ).toEqual({ ok: false, message: "That billing party is not in the current settings." });
      await expect(directApprove(world, "sample_line", world.version)).rejects.toThrow(
        "That billing party is not in the current settings.",
      );
      expect(await approvalEvents(world.customerId)).toBe(0);
    });

    it("moves a validated finding to approved together with its first authorization, or not at all", async () => {
      const world = await approvedInvoice("first-auth");
      const runId = await insertFreshRun(world.customerId);
      const statusId = await linkStatus(world);
      await insertFinding(world, runId, statusId, { amount: "20.00" });
      await transitionFinding(sqlOf(app), { customerId: world.customerId, findingStatusId: statusId, step: { to: "validated", actor: "Ada" } });
      // The latest run failed, so the first authorization fails and the status stays validated.
      await insertFailedRun(world.customerId);
      await expect(approveFinding(world, statusId, runId)).rejects.toThrow("Run the checks again first");
      expect(await statusOf(statusId)).toBe("validated");
      expect(await authorizationRows(statusId)).toEqual([]);
      const audit = await owner.query<{ to: string }>(
        `SELECT payload->>'to' AS to FROM "AuditEvent" WHERE action = 'finding_status' AND payload->>'finding_status_id' = $1`,
        [statusId],
      );
      expect(audit.rows.map((row) => row.to)).not.toContain("approved");

      const fresh = await insertFreshRun(world.customerId);
      await insertFinding(world, fresh, statusId, { amount: "20.00" });
      await expect(
        transitionFinding(sqlOf(app), {
          customerId: world.customerId,
          findingStatusId: statusId,
          step: { to: "approved", actor: "Ada", sub: ADA.sub, runId: fresh, source: "customer", convention: "day0" },
        }),
      ).rejects.toThrow("An approval needs a reference for where the instruction came from.");
      // A customer's instruction is recorded under the staff member, with the reference.
      await approveFinding(world, statusId, fresh, "Call with Harbor on May 3");
      expect(await statusOf(statusId)).toBe("approved");
      expect(await authorizationRows(statusId)).toEqual([
        { amount: "20.00", by: ADA.sub, name: ADA.name, source: "customer", reference: "Call with Harbor on May 3" },
      ]);
    });

    it("authorizes from the run the page showed, and refuses once a newer run has finished", async () => {
      const world = await approvedInvoice("shown-run");
      const shown = await insertFreshRun(world.customerId);
      const statusId = await linkStatus(world);
      await insertFinding(world, shown, statusId, { amount: "20.00" });
      await transitionFinding(sqlOf(app), { customerId: world.customerId, findingStatusId: statusId, step: { to: "validated", actor: "Ada" } });
      // The page was read with R1. R2 finishes, with a different amount, before the click.
      const newer = await insertFreshRun(world.customerId);
      await insertFinding(world, newer, statusId, { amount: "45.00" });
      await expect(approveFinding(world, statusId, shown)).rejects.toThrow("Run the checks again first");
      expect(await statusOf(statusId)).toBe("validated");
      expect(await authorizationRows(statusId)).toEqual([]);
      const row = await owner.query<{ authorized_amount: string | null; authorized_run_id: string | null }>(
        `SELECT authorized_amount::text AS authorized_amount, authorized_run_id FROM "FindingStatus" WHERE id = $1`,
        [statusId],
      );
      expect(row.rows[0]).toEqual({ authorized_amount: null, authorized_run_id: null });
      // The database refuses a missing run too, so nothing binds to whichever run is latest.
      await expect(
        app.query(`SELECT set_finding_authorization($1::uuid, $2::uuid, NULL, $3, $4, 'staff', 'Email')`, [
          world.customerId,
          statusId,
          ADA.sub,
          ADA.name,
        ]),
      ).rejects.toThrow("Run the checks again first");
      await approveFinding(world, statusId, newer);
      expect((await authorizationRows(statusId)).map((item) => item.amount)).toEqual(["45.00"]);
    });

    it("shows Changed, re-authorizes from the latest run only, sends, and keeps both authorizations", async () => {
      const world = await approvedInvoice("changed");
      const { statusId } = await approvedFinding(world, "20.00");
      const older = await latestRunId(world.customerId);
      const later = await insertFreshRun(world.customerId);
      await insertFinding(world, later, statusId, { amount: "30.00" });

      const view = await readAuthorization(sqlOf(app), world.customerId, statusId);
      expect(view).toMatchObject({ state: "changed", latestAmount: "30.00", latestRunId: later });
      expect(view?.authorized).toMatchObject({ amount: "20.00", currency: "USD", byName: "Ada" });
      expect(view?.message).toContain("Changed since it was authorized.");
      await expect(send(world, statusId)).rejects.toThrow(NO_MATCH);
      await expect(reauthorize(world, statusId, older)).rejects.toThrow("Run the checks again first");
      await reauthorize(world, statusId, later);
      expect((await readAuthorization(sqlOf(app), world.customerId, statusId))?.state).toBe("current");
      await expect(reauthorize(world, statusId, later)).rejects.toThrow(
        "Only a finding that changed since it was authorized can be authorized again.",
      );
      await send(world, statusId);
      expect(await statusOf(statusId)).toBe("disputed");
      const history = await authorizationRows(statusId);
      expect(history.map((row) => [row.amount, row.by])).toEqual([
        ["20.00", ADA.sub],
        ["30.00", BEA.sub],
      ]);
      const times = await owner.query<{ at: Date }>(
        `SELECT created_at AS at FROM "FindingAuthorization" WHERE finding_status_id = $1 ORDER BY created_at, id`,
        [statusId],
      );
      expect(times.rows.every((row) => row.at instanceof Date)).toBe(true);
    });

    it("sends again from disputed only after a new authorization, and keeps every earlier send", async () => {
      const world = await approvedInvoice("resend");
      const { statusId } = await approvedFinding(world, "20.00");
      await send(world, statusId);
      await expect(send(world, statusId)).rejects.toThrow("This finding was already sent with this authorization.");
      const later = await insertFreshRun(world.customerId);
      await insertFinding(world, later, statusId, { amount: "25.00" });
      await reauthorize(world, statusId, later);
      await send(world, statusId);
      const sends = await owner.query<{ amount: string; sent_by: string }>(
        `SELECT a.authorized_amount::text AS amount, s.sent_by
         FROM "FindingSubmission" s JOIN "FindingAuthorization" a ON a.id = s.authorization_id
         WHERE s.finding_status_id = $1 ORDER BY s.sent_at, s.id`,
        [statusId],
      );
      expect(sends.rows).toEqual([
        { amount: "20.00", sent_by: "sub-send-gate" },
        { amount: "25.00", sent_by: "sub-send-gate" },
      ]);
      const status = await owner.query<{ sent: string; current: string }>(
        `SELECT sent_authorization_id AS sent, current_authorization_id(id) AS current FROM "FindingStatus" WHERE id = $1`,
        [statusId],
      );
      expect(status.rows[0]?.sent).toBe(status.rows[0]?.current);
    });

    it("caps acceptance at a lower same-basis amount and refuses a changed currency, carrier, or claim", async () => {
      const lower = await approvedInvoice("accept-lower");
      const lowered = await approvedFinding(lower, "30.00");
      await send(lower, lowered.statusId);
      const lowerRun = await insertFreshRun(lower.customerId);
      await insertFinding(lower, lowerRun, lowered.statusId, { amount: "25.00" });
      await reauthorize(lower, lowered.statusId, lowerRun);
      await expect(accept(lower, lowered.statusId, "26.00")).rejects.toThrow("The agreed amount cannot exceed the disputable amount.");
      await accept(lower, lowered.statusId, "25.00");
      expect(await statusOf(lowered.statusId)).toBe("accepted");

      const currency = await approvedInvoice("accept-currency");
      const euro = await approvedFinding(currency, "30.00");
      await send(currency, euro.statusId);
      const euroRun = await insertFreshRun(currency.customerId);
      await insertFinding(currency, euroRun, euro.statusId, { amount: "10.00", currency: "EUR" });
      await reauthorize(currency, euro.statusId, euroRun);
      await expect(accept(currency, euro.statusId, "5.00")).rejects.toThrow(CHANGED_AFTER_SEND);

      const claim = await approvedInvoice("accept-claim");
      const basis = await approvedFinding(claim, "30.00");
      await send(claim, basis.statusId);
      const claimRun = await insertFreshRun(claim.customerId);
      await insertFinding(claim, claimRun, basis.statusId, { amount: "10.00", evidence: [{ kind: "free_time", page: 1 }] });
      await reauthorize(claim, basis.statusId, claimRun);
      await expect(accept(claim, basis.statusId, "5.00")).rejects.toThrow(CHANGED_AFTER_SEND);

      // Expected or actual changing alone, with the same lines, evidence, and currency, is a changed claim too.
      for (const [name, change] of [
        ["accept-expected", { expected: "free until Feb 3" }],
        ["accept-actual", { actual: "billed from Feb 1" }],
      ] as const) {
        const world = await approvedInvoice(name);
        const finding = await approvedFinding(world, "30.00");
        await send(world, finding.statusId);
        const run = await insertFreshRun(world.customerId);
        await insertFinding(world, run, finding.statusId, { amount: "10.00", ...change });
        await reauthorize(world, finding.statusId, run);
        await expect(accept(world, finding.statusId, "5.00")).rejects.toThrow(CHANGED_AFTER_SEND);
        expect(await statusOf(finding.statusId)).toBe("disputed");
      }

      const carrier = await approvedInvoice("accept-carrier");
      const moved = await approvedFinding(carrier, "30.00");
      await send(carrier, moved.statusId);
      await correct(carrier, ADA);
      await chooseParty(carrier, "cobalt_line");
      expect(
        await recordApproval(sqlOf(app), {
          invoiceId: carrier.invoiceId,
          reviewer: ADA,
          expectedRevision: Number(await revision(carrier.invoiceId)),
          partyId: "cobalt_line",
          settingsVersion: carrier.version,
        }),
      ).toEqual({ ok: true });
      const carrierRun = await insertFreshRun(carrier.customerId);
      await insertFinding(carrier, carrierRun, moved.statusId, { amount: "30.00" });
      expect((await readAuthorization(sqlOf(app), carrier.customerId, moved.statusId))?.state).toBe("changed");
      await reauthorize(carrier, moved.statusId, carrierRun);
      await expect(accept(carrier, moved.statusId, "5.00")).rejects.toThrow(CHANGED_AFTER_SEND);
      for (const statusId of [euro.statusId, basis.statusId, moved.statusId]) expect(await statusOf(statusId)).toBe("disputed");
    });

    it("keeps the sent authorization and submission off dd_app and on the same finding", async () => {
      const world = await approvedInvoice("sent-guard");
      const first = await approvedFinding(world, "20.00");
      await send(world, first.statusId);
      const second = await approvedFinding(world, "15.00", "ln_1|ln_x");
      await expectDenied(app.query(`UPDATE "FindingStatus" SET sent_authorization_id = NULL WHERE id = $1`, [first.statusId]));
      await expectDenied(app.query(`UPDATE "FindingStatus" SET submission_id = NULL WHERE id = $1`, [first.statusId]));
      await expectDenied(app.query(`DELETE FROM "FindingSubmission" WHERE finding_status_id = $1`, [first.statusId]));
      await expectDenied(
        app.query(
          `INSERT INTO "FindingSubmission" (customer_id, finding_status_id, submission_id, authorization_id, sent_by, sent_by_name)
           SELECT customer_id, finding_status_id, submission_id, authorization_id, sent_by, sent_by_name
           FROM "FindingSubmission" WHERE finding_status_id = $1`,
          [first.statusId],
        ),
      );
      const other = await owner.query<{ id: string }>(`SELECT current_authorization_id($1::uuid) AS id`, [second.statusId]);
      await expect(
        owner.query(`UPDATE "FindingStatus" SET sent_authorization_id = $2 WHERE id = $1`, [first.statusId, other.rows[0]?.id]),
      ).rejects.toMatchObject({ code: "23503" });
      await expect(
        owner.query(`UPDATE "FindingSubmission" SET sent_by = 'someone' WHERE finding_status_id = $1`, [first.statusId]),
      ).rejects.toThrow();
    });

    it("shows Not found, then lets staff drop the approved finding, and refuses a drop while it is current", async () => {
      const world = await approvedInvoice("not-found");
      const { statusId } = await approvedFinding(world, "20.00");
      const drop = () =>
        transitionFinding(sqlOf(app), {
          customerId: world.customerId,
          findingStatusId: statusId,
          step: { to: "dropped", actor: "Ada", reason: "The checks no longer find it" },
        });
      await expect(drop()).rejects.toThrow("An approved finding can be dropped only when the latest checks no longer find it.");
      await insertFreshRun(world.customerId);
      const view = await readAuthorization(sqlOf(app), world.customerId, statusId);
      expect(view).toMatchObject({ state: "not_found", message: "The latest checks no longer find this." });
      await drop();
      expect(await statusOf(statusId)).toBe("dropped");
    });

    it("shows Waiting on the finding page and in the review queue when the latest run failed", async () => {
      const world = await approvedInvoice("waiting");
      const { statusId, findingId } = await approvedFinding(world, "20.00");
      await insertFailedRun(world.customerId);
      const detail = await loadFindingDetail(sqlOf(app), world.customerId, findingId);
      expect(detail?.findingStatusId).toBe(statusId);
      expect(detail?.authorization).toMatchObject({ state: "waiting", message: CHECKS_WAITING });
      const mismatches = await readFindingMismatches(sqlOf(app));
      expect(mismatches.filter((row) => row.customerId === world.customerId)).toEqual([
        { customerId: world.customerId, invoiceId: world.invoiceId, message: CHECKS_WAITING },
      ]);
      // D3a-3: the database refuses the send on the claim; "Run the checks again first" was the removed app gate's.
      await expect(send(world, statusId)).rejects.toThrow("This finding no longer matches the authorized claim.");
    });

    it("notes a currency correction on every finding status that uses a corrected line", async () => {
      const world = await readyInvoice("currency-note");
      const used = await insertStatus(world, "disputed", "ln_1");
      const unused = await insertStatus(world, "validated", "ln_9");
      const identified = await insertStatus(world, "identified", "ln_1|ln_2");
      await app.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [
        world.customerId,
        JSON.stringify({
          actor: ADA.name,
          reviewer_sub: ADA.sub,
          expected: [{ invoice_id: world.invoiceId, review_revision: Number(await revision(world.invoiceId)) }],
          header: [{ invoice_id: world.invoiceId, field: "currency", action: "correct", value: "EUR", page: 1 }],
        }),
      ]);
      expect(await note(used)).toBe("A line on this finding was corrected after it was approved.");
      expect(await note(unused)).toBeNull();
      expect(await note(identified)).toBeNull();
    });

    it("lists a staff-entered line and a dismissed amount-bearing piece on the finding page", async () => {
      const world = await approvedInvoice("lines");
      const { findingId } = await approvedFinding(world, "20.00");
      await owner.query("BEGIN");
      try {
        await owner.query("SET LOCAL session_replication_role = replica");
        await owner.query(
          `UPDATE "ChargeLine"
           SET field_verification = jsonb_set(field_verification, '{amount}',
             field_verification->'amount' || '{"source":"staff","entered_by":"sub-ada","entered_by_name":"Ada","page":1}'::jsonb)
           WHERE invoice_id = $1 AND line_id = 'ln_1'`,
          [world.invoiceId],
        );
        await owner.query(
          `UPDATE "Invoice" SET fragment_decisions = $2::jsonb WHERE id = $1`,
          [world.invoiceId, JSON.stringify([{ seq: 1, kind: "dismiss", page: 1, amount: "12.50", reviewer_name: "Ada" }])],
        );
        await owner.query("COMMIT");
      } catch (error) {
        await owner.query("ROLLBACK");
        throw error;
      }
      const detail = await loadFindingDetail(sqlOf(app), world.customerId, findingId);
      expect(detail?.staffLines).toEqual(["Includes a line entered by Ada from page 1."]);
      expect(detail?.dismissedPieces).toEqual([
        "A dismissed line piece on page 1 carried 12.50 USD. It was dismissed by Ada and is not in this finding.",
      ]);
    });

    // -------------------------------------------------------------------------
    // Workstream 1: the day 0 or day 1 choice, typed amounts, and the recorded reply
    // -------------------------------------------------------------------------

    it("approves the convention staff chose, and offers only the conventions the run found", async () => {
      const world = await approvedInvoice("convention-choice");
      const initial = { message: "" };
      const runId = await insertFreshRun(world.customerId);
      const both = await linkStatus(world, "ln_1");
      const day0 = await insertFinding(world, runId, both, { amount: "350.00", convention: "day0" });
      await insertFinding(world, runId, both, { amount: "300.00", convention: "day1" });
      const onlyDay0 = await linkStatus(world, "ln_2");
      const single = await insertFinding(world, runId, onlyDay0, { amount: "40.00", lineIds: ["ln_2"], convention: "day0" });
      for (const statusId of [both, onlyDay0]) {
        await transitionFinding(sqlOf(app), { customerId: world.customerId, findingStatusId: statusId, step: { to: "validated", actor: "Ada" } });
      }

      expect((await loadFindingDetail(sqlOf(app), world.customerId, day0))?.approveChoices).toEqual([
        { convention: "day0", amount: "350.00", currency: "USD" },
        { convention: "day1", amount: "300.00", currency: "USD" },
      ]);
      expect((await loadFindingDetail(sqlOf(app), world.customerId, single))?.approveChoices).toEqual([
        { convention: "day0", amount: "40.00", currency: "USD" },
      ]);

      // Day 1 was chosen on the day 0 page: day 1 is approved, at the day 1 amount.
      const approve = (statusId: string, convention: string) =>
        approveFindingAction(
          initial,
          form({ customerId: world.customerId, findingStatusId: statusId, runId, convention, source: "staff", reference: "Call with Harbor" }),
        );
      expect(await approve(both, "day1")).toEqual(initial);
      const stored = await owner.query<{ convention: string; amount: string }>(
        `SELECT approved_convention AS convention, authorized_amount::text AS amount FROM "FindingStatus" WHERE id = $1`,
        [both],
      );
      expect(stored.rows[0]).toEqual({ convention: "day1", amount: "300.00" });
      expect((await authorizationRows(both)).map((row) => row.amount)).toEqual(["300.00"]);

      // A convention with no finding in the run is never approved.
      expect(await approve(onlyDay0, "day1")).toEqual({ message: "That finding is not in the latest checks." });
      expect(await statusOf(onlyDay0)).toBe("validated");
      expect(await approve(onlyDay0, "day0")).toEqual(initial);
      expect((await authorizationRows(onlyDay0)).map((row) => row.amount)).toEqual(["40.00"]);
    });

    it("stores a typed 350 and 350.5 as 350.00 and 350.50, refuses what it would guess at, and shows each reply on the panel", async () => {
      const world = await approvedInvoice("typed-amounts");
      const initial = { message: "" };
      const reply = (statusId: string, values: Record<string, string>) =>
        recordReplyAction(initial, form({ customerId: world.customerId, findingStatusId: statusId, ...values }));

      const whole = await approvedFinding(world, "400.00");
      await send(world, whole.statusId);
      const [wholeSend] = await sends(whole.statusId);
      for (const [typed, message] of [
        ["", "Enter an amount, for example 125.00."],
        ["-350", "An amount cannot be negative."],
        ["1,000.00", "Enter the amount without commas or spaces, for example 1250.00."],
        ["350.555", "An amount has at most two decimal places."],
      ] as const) {
        const refused = await reply(whole.statusId, {
          findingSubmissionId: required(wholeSend),
          outcome: "accepted",
          agreedAmount: typed,
          replyRef: "Harbor reply 9",
        });
        expect(refused).toEqual({ message });
      }
      expect(await statusOf(whole.statusId)).toBe("disputed");
      expect(
        await reply(whole.statusId, { findingSubmissionId: required(wholeSend), outcome: "accepted", agreedAmount: "350", replyRef: "Harbor reply 9" }),
      ).toEqual(initial);
      expect(await agreed(whole.statusId)).toBe("350.00");

      const accepted = await loadFindingDetail(sqlOf(app), world.customerId, whole.findingId);
      expect(accepted?.authorization?.reply).toEqual({
        outcome: "accepted",
        ref: "Harbor reply 9",
        agreedAmount: "350.00",
        agreedCurrency: "USD",
        sendId: wholeSend,
        byName: ADA.name,
        at: expect.any(String),
      });
      const acceptedPanel = renderToStaticMarkup(createElement(StatusPanel, { customerId: world.customerId, finding: required(accepted) }));
      expect(acceptedPanel).toContain("Accepted at 350.00 USD. Reply reference Harbor reply 9. Recorded by Ada, ");
      expect(acceptedPanel).toContain("Answers the send of 400.00 USD, sent ");

      const half = await approvedFinding(world, "400.00", "ln_2");
      await send(world, half.statusId);
      const [halfSend] = await sends(half.statusId);
      expect(
        await reply(half.statusId, { findingSubmissionId: required(halfSend), outcome: "accepted", agreedAmount: "350.5", replyRef: "Harbor reply 10" }),
      ).toEqual(initial);
      expect(await agreed(half.statusId)).toBe("350.50");

      const rejected = await approvedFinding(world, "400.00", "ln_3");
      await send(world, rejected.statusId);
      const [rejectedSend] = await sends(rejected.statusId);
      // A rejection needs no amount, so nothing typed there is checked.
      expect(
        await reply(rejected.statusId, { findingSubmissionId: required(rejectedSend), outcome: "rejected", agreedAmount: "", replyRef: "Harbor reply 11" }),
      ).toEqual(initial);
      const detail = await loadFindingDetail(sqlOf(app), world.customerId, rejected.findingId);
      expect(detail?.authorization?.reply).toEqual({
        outcome: "rejected",
        ref: "Harbor reply 11",
        agreedAmount: null,
        agreedCurrency: null,
        sendId: rejectedSend,
        byName: ADA.name,
        at: expect.any(String),
      });
      const rejectedPanel = renderToStaticMarkup(createElement(StatusPanel, { customerId: world.customerId, finding: required(detail) }));
      expect(rejectedPanel).toContain("Rejected by the carrier. Reply reference Harbor reply 11. Recorded by Ada, ");
      expect(rejectedPanel).toContain("Answers the send of 400.00 USD, sent ");
      expect(rejectedPanel).not.toContain("Accepted at");

      // Sent again after the rejection: the old reply is not shown while the new send waits.
      await send(world, rejected.statusId);
      expect(await statusOf(rejected.statusId)).toBe("disputed");
      expect((await loadFindingDetail(sqlOf(app), world.customerId, rejected.findingId))?.authorization?.reply).toBeNull();
    });

    // -------------------------------------------------------------------------
    // H2c-3a: send rules, the reply's send, carrier changes, and the staff entry points
    // -------------------------------------------------------------------------

    it("refuses each send rule in the database send itself, called as dd_app, with no change, no send row, and no delivery row", async () => {
      const nyToday = await owner.query<{ day: string }>(`SELECT ((now() AT TIME ZONE 'America/New_York')::date)::text AS day`);
      const yesterday = await owner.query<{ day: string }>(
        `SELECT ((now() AT TIME ZONE 'America/New_York')::date - 1)::text AS day`,
      );
      const cases: { name: string; finding: FindingFields; refusal: string; party?: string; after?: (world: World) => Promise<void> }[] = [
        { name: "send-expired", finding: { timeLimit: "expired" }, refusal: "That finding is outside the time limit." },
        { name: "send-defense", finding: { defenseOnly: true }, refusal: "Defense only — for review." },
        {
          name: "send-terminal",
          finding: { partyKind: "terminal", fileBy: required(yesterday.rows[0]?.day) },
          refusal: "Estimated deadline passed.",
        },
        { name: "send-dnp", finding: {}, refusal: "That invoice is do not pursue.", party: "northbay_line" },
        {
          name: "send-replaced-run",
          finding: {},
          refusal: "That invoice was replaced.",
          after: async (world) => {
            await owner.query(
              `UPDATE "ProcessingRun" SET page_records = page_records || $2::jsonb WHERE id = $1`,
              [await latestRunId(world.customerId), JSON.stringify({ invoices: { day0: [{ invoice_id: world.invoiceId, superseded_by: "SYN-2", do_not_pursue: false }] } })],
            );
          },
        },
        {
          name: "send-replaced-link",
          finding: {},
          refusal: "That invoice was replaced.",
          // A live link the run does not record. Seeded with triggers off, so the run stays fresh.
          after: async (world) => {
            const document = await owner.query<{ id: string }>(
              `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 32) RETURNING id`,
              [world.customerId, (randomUUID() + randomUUID()).replace(/-/g, "").slice(0, 64)],
            );
            const reissue = await storeReady(app, { customerId: world.customerId, documentId: required(document.rows[0]?.id) }, randomUUID(), true);
            await owner.query("BEGIN");
            await owner.query("SET LOCAL session_replication_role = replica");
            await owner.query(
              `INSERT INTO "InvoiceReissue" (customer_id, original_invoice_id, reissue_invoice_id, note, created_by, created_by_sub)
               VALUES ($1, $2, $3, 'Replaced by the reissue.', 'Ada', 'sub-ada')`,
              [world.customerId, world.invoiceId, reissue],
            );
            await owner.query("COMMIT");
          },
        },
      ];
      for (const item of cases) {
        const world = await approvedInvoice(item.name, item.party);
        const { statusId } = await approvedFinding(world, "20.00", "ln_1", item.finding);
        await item.after?.(world);
        expect((await readAuthorization(sqlOf(app), world.customerId, statusId))?.state).toBe("current");
        const submission = await owner.query<{ id: string }>(`INSERT INTO "Submission" (customer_id) VALUES ($1) RETURNING id`, [world.customerId]);
        // The owner's by-hand send (D3a-3 closed it to dd_app) still runs record_finding_send's rules unchanged; they
        // now live in finding_send_checks, which the D3 gate runs too.
        await expect(
          owner.query(
            `SELECT record_finding_send_delivery($1::uuid, $2::uuid, $3::uuid, 'sub-ada', 'Ada', 'email', 'disputes@sample-line.example', $4::date, 'Dispute', NULL)`,
            [world.customerId, statusId, submission.rows[0]?.id, required(nyToday.rows[0]?.day)],
          ),
        ).rejects.toThrow(item.refusal);
        expect(await statusOf(statusId), item.name).toBe("approved");
        expect(await sends(statusId), item.name).toEqual([]);
        expect(await deliveries(statusId), item.name).toEqual([]);
      }
      // The deadline day itself is still allowed, by the database's New York date.
      const onTime = await approvedInvoice("send-terminal-today");
      const due = await approvedFinding(onTime, "20.00", "ln_1", { partyKind: "terminal", fileBy: required(nyToday.rows[0]?.day) });
      await send(onTime, due.statusId);
      expect(await statusOf(due.statusId)).toBe("disputed");
    });

    it("keeps money statuses, publish, and report rows behind the database checks for a direct dd_app write", async () => {
      const world = await approvedInvoice("direct-writes");
      const { statusId } = await approvedFinding(world, "20.00");
      await send(world, statusId);
      await expect(app.query(`UPDATE "FindingStatus" SET status = 'accepted' WHERE id = $1`, [statusId])).rejects.toThrow(
        "A finding cannot go from disputed to accepted this way.",
      );
      await expectDenied(app.query(`UPDATE "FindingStatus" SET agreed_amount = 1 WHERE id = $1`, [statusId]));
      const validated = await linkStatus(world, "ln_1|ln_2");
      await transitionFinding(sqlOf(app), { customerId: world.customerId, findingStatusId: validated, step: { to: "validated", actor: "Ada" } });
      await expect(app.query(`UPDATE "FindingStatus" SET status = 'approved' WHERE id = $1`, [validated])).rejects.toThrow(
        "A finding cannot go from validated to approved this way.",
      );
      await expect(app.query(`UPDATE "FindingStatus" SET status = 'disputed' WHERE id = $1`, [validated])).rejects.toThrow(
        "this way",
      );
      // Publish and report export name the latest fresh run, whoever writes the row.
      const stale = await latestRunId(world.customerId);
      await correct(world, ADA);
      await expect(
        app.query(
          `INSERT INTO "AuditEvent" (customer_id, actor, action, payload) VALUES ($1, 'Ada', 'results_published', $2::jsonb)`,
          [world.customerId, JSON.stringify({ processing_run_id: stale })],
        ),
      ).rejects.toThrow("Checks have not run on every approved invoice. Run checks again.");
      const firm = await owner.query<{ id: string }>(
        `INSERT INTO "FirmProfileVersion" (version, firm_name, city_state, reply_to, signer_name, signer_title, created_by)
         VALUES (900, 'Firm', 'New Haven, CT', 'a@example.com', 'Signer', 'Principal', 'seed')
         ON CONFLICT (version) DO UPDATE SET version = EXCLUDED.version RETURNING id`,
      );
      await expect(
        app.query(
          `INSERT INTO "ReportExport" (
             customer_id, processing_run_id, firm_profile_id, report_number, series, year, sequence,
             settings_version, firm_version, convention, pdf_sha256, csv_sha256, pdf_key, csv_key, created_by
           ) VALUES ($1, $2, $3, 'TMR-2026-900', 'TMR', 2026, 900, 1, 900, 'day1', $4, $4, 'r.pdf', 'r.csv', 'Ada')`,
          [world.customerId, stale, firm.rows[0]?.id, "a".repeat(64)],
        ),
      ).rejects.toThrow("Checks have not run on every approved invoice. Run checks again.");
    });

    it("walks the finding page's real server actions: validate, approve, send, send again, and a reply to the earlier send", async () => {
      const world = await approvedInvoice("entry-points");
      const runId = await insertFreshRun(world.customerId);
      const statusId = await linkStatus(world);
      await insertFinding(world, runId, statusId, { amount: "25.00" });
      const ids = { customerId: world.customerId, findingStatusId: statusId };
      const initial = { message: "" };
      const scheduled = afterResponse.length;

      expect(await validateFindingAction(initial, form(ids))).toEqual(initial);
      expect(await statusOf(statusId)).toBe("validated");
      expect(await approveFindingAction(initial, form({ ...ids, runId, convention: "day0", source: "customer", reference: "" }))).toEqual({
        message: "An approval needs a reference for where the instruction came from.",
      });
      expect(
        await approveFindingAction(initial, form({ ...ids, runId, convention: "day0", source: "customer", reference: "Email from Harbor, May 3" })),
      ).toEqual(initial);
      expect(await statusOf(statusId)).toBe("approved");
      expect(await authorizationRows(statusId)).toEqual([
        { amount: "25.00", by: ADA.sub, name: ADA.name, source: "customer", reference: "Email from Harbor, May 3" },
      ]);

      // Send now records how it was delivered. The delivery fields are this PR's; the send steps are unchanged.
      const sendIds = { ...ids, ...TEST_DELIVERY };
      expect(await handSend(sendIds)).toEqual(initial);
      expect(await statusOf(statusId)).toBe("disputed");
      expect(await handSend(sendIds)).toEqual({ message: "This finding was already sent with this authorization." });
      // Validate and approve each scheduled the invoice's dispute draft; the refused step scheduled nothing. The send is
      // the owner's by-hand send since D3a-3 (no server action), so it schedules nothing either.
      // The scheduled work runs on the real database and never throws. These checks are not published, so it writes nothing.
      const drafts = afterResponse.slice(scheduled);
      expect(drafts).toHaveLength(2);
      for (const work of drafts) await expect(work()).resolves.toBeUndefined();
      expect(await statusOf(statusId)).toBe("disputed");

      // A later run finds 30.00 on the same basis. Authorize it again, then Send again.
      const later = await insertFreshRun(world.customerId);
      await insertFinding(world, later, statusId, { amount: "30.00" });
      await reauthorize(world, statusId, later);
      expect(await handSend(sendIds)).toEqual(initial);
      const [first, second] = await sends(statusId);
      const cap = async (send: string | undefined) =>
        (await app.query<{ cap: { amount: string } }>(`SELECT acceptance_cap($1::uuid, $2::uuid, $3::uuid) AS cap`, [world.customerId, statusId, send]))
          .rows[0]?.cap.amount;
      expect(await cap(first)).toBe("25.00");
      expect(await cap(second)).toBe("30.00");

      // The reply answers the first send, so its cap is the first send's amount.
      const reply = { ...ids, findingSubmissionId: required(first), outcome: "accepted", replyRef: "Harbor reply 7" };
      expect(await recordReplyAction(initial, form({ ...reply, agreedAmount: "30.00" }))).toEqual({
        message: "The agreed amount cannot exceed the disputable amount.",
      });
      expect(await recordReplyAction(initial, form({ ...reply, findingSubmissionId: "not-a-send", agreedAmount: "25.00" }))).toEqual({
        message: "Choose the send this reply answers.",
      });
      expect(await recordReplyAction(initial, form({ ...reply, agreedAmount: "25.00" }))).toEqual(initial);
      const stored = await owner.query<{ status: string; agreed: string; reply: string }>(
        `SELECT status, agreed_amount::text AS agreed, reply_submission_id AS reply FROM "FindingStatus" WHERE id = $1`,
        [statusId],
      );
      expect(stored.rows[0]).toEqual({ status: "accepted", agreed: "25.00", reply: first });
      const history = await owner.query<{ payload: Record<string, string> }>(
        `SELECT payload FROM "AuditEvent" WHERE action = 'finding_status' AND payload->>'finding_status_id' = $1 ORDER BY at, id`,
        [statusId],
      );
      expect(history.rows.map((row) => `${row.payload.from}>${row.payload.to}`)).toEqual([
        "identified>validated",
        "validated>approved",
        "approved>disputed",
        "disputed>disputed",
        "disputed>accepted",
      ]);
      expect(history.rows.at(-1)?.payload.finding_submission_id).toBe(first);
    });

    it("refuses a reply that names another finding's or another customer's send", async () => {
      const world = await approvedInvoice("mismatch");
      // Two findings on the same run, so both are in the latest checks.
      const runId = await insertFreshRun(world.customerId);
      const [mine, theirs] = [{ statusId: await linkStatus(world) }, { statusId: await linkStatus(world, "ln_1|ln_x") }];
      await insertFinding(world, runId, mine.statusId, { amount: "20.00" });
      await insertFinding(world, runId, theirs.statusId, { amount: "15.00", lineIds: ["ln_1", "ln_x"] });
      for (const statusId of [mine.statusId, theirs.statusId]) {
        await transitionFinding(sqlOf(app), { customerId: world.customerId, findingStatusId: statusId, step: { to: "validated", actor: "Ada" } });
        await approveFinding(world, statusId, runId);
        await send(world, statusId);
      }
      const other = await approvedInvoice("mismatch-other");
      const elsewhere = await approvedFinding(other, "20.00");
      await send(other, elsewhere.statusId);
      for (const wrong of [...(await sends(theirs.statusId)), ...(await sends(elsewhere.statusId))]) {
        await expect(accept(world, mine.statusId, "5.00", wrong)).rejects.toThrow("That reply does not answer a send of this finding.");
        await expect(
          app.query(
            `SELECT record_finding_reply($1::uuid, $2::uuid, $3::uuid, 'rejected', 'reply', NULL, 'sub-ada', 'Ada')`,
            [world.customerId, mine.statusId, wrong],
          ),
        ).rejects.toThrow("That reply does not answer a send of this finding.");
      }
      // A send from another customer's status, named under that customer, is refused for this status too.
      await expect(
        app.query(`SELECT acceptance_cap($1::uuid, $2::uuid, $3::uuid)`, [other.customerId, mine.statusId, (await sends(elsewhere.statusId))[0]]),
      ).rejects.toThrow();
      expect(await statusOf(mine.statusId)).toBe("disputed");
    });

    it("changes the carrier on an approved invoice through the revision-checked path, and the next approval moves every reader", async () => {
      const world = await approvedInvoice("carrier-change");
      const before = await revision(world.invoiceId);
      const firstEvent = await currentEvent(world.invoiceId);
      expect(await setBillingParty(world.invoiceId, before, "sample_line", false)).toEqual({ message: "That carrier is already approved." });
      expect(await setBillingParty(world.invoiceId, String(Number(before) - 1), "cobalt_line", false)).toEqual({
        message: "This invoice changed. Reload it and try again.",
      });
      expect(await isApproved(world)).toBe(true);
      expect(await setBillingParty(world.invoiceId, before, "cobalt_line", false)).toEqual({ message: "" });
      // The revision moved once, which clears the approval the way a correction does.
      expect(await revision(world.invoiceId)).toBe(String(Number(before) + 1));
      expect(await isApproved(world)).toBe(false);
      const loaded = await readInvoice(sqlOf(app), world.invoiceId);
      if (loaded === null) throw new Error("missing invoice");
      expect((await readBillingChoice(sqlOf(app), loaded)).chosenPartyId).toBe("cobalt_line");

      // The normal Approve records the new carrier.
      expect(await approveInvoice(world.invoiceId, await revision(world.invoiceId), "cobalt_line", world.version)).toEqual({ message: "" });
      const secondEvent = await currentEvent(world.invoiceId);
      expect(secondEvent.id).not.toBe(firstEvent.id);
      expect(secondEvent.payload.party_id).toBe("cobalt_line");
      const reloaded = await readInvoice(sqlOf(app), world.invoiceId);
      expect(reloaded?.approval?.party_id).toBe("cobalt_line");
      expect(await billerParty(world.invoiceId)).toBe("cobalt_line");
      const listed = (await listInvoices())?.find((row) => row.id === world.invoiceId);
      expect(listed?.approvedAt).toBe(secondEvent.payload.decided_at);
      const run = await latestRun(world.customerId);
      const report = await prepareReport(sqlOf(app), world.customerId, { rulesRunId: run.id, firmVersion: 1, actor: "Ada" }, async () =>
        new Uint8Array(),
      );
      expect(report.build.invoices.map((invoice) => invoice.partyId)).toEqual(["cobalt_line"]);
    });

    it("saves and approves under settings with no names, then names carriers once, and approval, carrier change, send, and every staff reader work", async () => {
      const world = await readyInvoice("carrier-names");
      // An older version with no names loads into the form and saves through the form's save unchanged.
      const v1 = await configAt(world.customerId, world.version);
      expect(v1.party_names).toBeUndefined();
      const unchanged = await saveCustomerSettings({ customerId: world.customerId, yaml: draftYaml(draftFromConfig(v1)), actor: "Ada" });
      expect(unchanged).toEqual({ ok: true, version: world.version + 1 });
      const v2 = world.version + 1;
      expect(await approveInvoice(world.invoiceId, await revision(world.invoiceId), "sample_line", v2)).toEqual({ message: "" });
      expect(await isApproved(world)).toBe(true);

      // A save that only adds names leaves the carrier arrays byte for byte as they were.
      const draft = draftFromConfig(await configAt(world.customerId, v2));
      const named = {
        ...draft,
        carriers: draft.carriers.map((carrier) =>
          carrier.id === "sample_line"
            ? { ...carrier, name: "Sample Line Logistics" }
            : carrier.id === "northbay_line"
              ? { ...carrier, name: "Northbay Line" }
              : carrier,
        ),
      };
      const saved = await saveCustomerSettings({ customerId: world.customerId, yaml: draftYaml(named), actor: "Ada" });
      expect(saved).toEqual({ ok: true, version: v2 + 1 });
      const v3 = v2 + 1;
      const arrays = await owner.query<{ same_parties: boolean; same_covers: boolean; parties: string }>(
        `SELECT (a.config->'billing_parties')::text = (b.config->'billing_parties')::text AS same_parties,
                (a.config->'authorization'->'covers')::text = (b.config->'authorization'->'covers')::text AS same_covers,
                (b.config->'billing_parties')::text AS parties
         FROM "CustomerConfigVersion" a JOIN "CustomerConfigVersion" b ON b.customer_id = a.customer_id
         WHERE a.customer_id = $1 AND a.version = $2 AND b.version = $3`,
        [world.customerId, v2, v3],
      );
      expect(arrays.rows[0]).toEqual({
        same_parties: true,
        same_covers: true,
        parties: '{"pursue": ["sample_line", "cobalt_line"], "do_not_pursue": ["northbay_line"]}',
      });
      expect((await configAt(world.customerId, v3)).party_names).toEqual({
        sample_line: "Sample Line Logistics",
        northbay_line: "Northbay Line",
      });

      // Settings view count: invoices whose current approval names the carrier.
      expect(await carrierInvoiceCounts(sqlOf(app), world.customerId)).toEqual(new Map([["sample_line", 1]]));
      // Review screen options carry the names from the current version.
      const loaded = await readInvoice(sqlOf(app), world.invoiceId);
      if (loaded === null) throw new Error("missing invoice");
      const choice = await readBillingChoice(sqlOf(app), loaded);
      expect(choice.settingsVersion).toBe(v3);
      expect(choice.options.map((option) => [option.id, option.name])).toEqual([
        ["sample_line", "Sample Line Logistics"],
        ["cobalt_line", null],
        ["northbay_line", "Northbay Line"],
      ]);
      // Customer page and finding page.
      const board = await readFindingsBoard(world.customerId);
      expect(board?.rows.find((row) => row.invoiceId === world.invoiceId)?.party).toEqual({
        id: "sample_line",
        name: "Sample Line Logistics",
      });
      const { statusId, findingId } = await approvedFinding(world, "25.00");
      const detail = await loadFindingDetail(sqlOf(app), world.customerId, findingId);
      expect(detail?.party).toEqual({ id: "sample_line", name: "Sample Line Logistics" });
      // record_finding_send reads the same pursue array.
      await send(world, statusId);
      expect(await statusOf(statusId)).toBe("disputed");

      // change_approved_carrier and approve_invoice under named settings.
      const before = await revision(world.invoiceId);
      expect(await setBillingParty(world.invoiceId, before, "cobalt_line", false)).toEqual({ message: "" });
      expect(await approveInvoice(world.invoiceId, await revision(world.invoiceId), "cobalt_line", v3)).toEqual({ message: "" });
      expect(await carrierInvoiceCounts(sqlOf(app), world.customerId)).toEqual(new Map([["cobalt_line", 1]]));
      const reboard = await readFindingsBoard(world.customerId);
      expect(reboard?.rows.find((row) => row.invoiceId === world.invoiceId)?.party).toEqual({ id: "cobalt_line", name: null });
    });

    it("refuses a new carrier with no name through the form's save, and stores nothing", async () => {
      const world = await readyInvoice("carrier-name-required");
      const draft = draftFromConfig(await configAt(world.customerId, world.version));
      const added = {
        ...draft,
        carriers: [...draft.carriers, { id: "harbor_line", stance: "pursue" as const, kind: "ocean_carrier", name: "", savedId: "" }],
      };
      expect(await saveCustomerSettings({ customerId: world.customerId, yaml: draftYaml(added), actor: "Ada" })).toEqual({
        ok: false,
        problems: [{ path: "party_names.harbor_line", message: "Type the carrier's name before saving." }],
      });
      const versions = await owner.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM "CustomerConfigVersion" WHERE customer_id = $1`, [
        world.customerId,
      ]);
      expect(versions.rows[0]?.n).toBe(1);
      const withName = {
        ...added,
        carriers: added.carriers.map((carrier) => (carrier.id === "harbor_line" ? { ...carrier, name: "Harbor Line" } : carrier)),
      };
      expect(await saveCustomerSettings({ customerId: world.customerId, yaml: draftYaml(withName), actor: "Ada" })).toEqual({
        ok: true,
        version: world.version + 1,
      });
    });

    it("keeps element actions open after approval, and saving one clears the approval", async () => {
      const world = await approvedInvoice("element-after");
      expect(await isApproved(world)).toBe(true);
      const command = { kind: "element", key: "bl_number", action: "correct", text: "BL-CORRECTED-1", page: 1 };
      expect(await reviewAction(world.invoiceId, await revision(world.invoiceId), command)).toEqual({ message: "" });
      expect(await isApproved(world)).toBe(false);
      const invoice = await owner.query<{ approved_revision: string; review_revision: string }>(
        `SELECT approved_revision::text AS approved_revision, review_revision::text AS review_revision FROM "Invoice" WHERE id = $1`,
        [world.invoiceId],
      );
      expect(Number(invoice.rows[0]?.review_revision)).toBeGreaterThan(Number(invoice.rows[0]?.approved_revision));
    });

    it("moves eligibility once on a carrier change, and publish, report export, and the run check refuse until the checks run again", async () => {
      const world = await approvedInvoice("carrier-eligibility");
      const run = await insertFreshRun(world.customerId);
      const check = (runId: string) =>
        app.query(`SELECT assert_fresh_rules_run($1::uuid, $2::uuid, 'Run the checks again first', NULL)`, [world.customerId, runId]);
      const publish = (runId: string) =>
        app.query(`INSERT INTO "AuditEvent" (customer_id, actor, action, payload) VALUES ($1, 'Ada', 'results_published', $2::jsonb)`, [
          world.customerId,
          JSON.stringify({ processing_run_id: runId }),
        ]);
      const firm = await owner.query<{ id: string }>(
        `INSERT INTO "FirmProfileVersion" (version, firm_name, city_state, reply_to, signer_name, signer_title, created_by)
         VALUES (900, 'Firm', 'New Haven, CT', 'a@example.com', 'Signer', 'Principal', 'seed')
         ON CONFLICT (version) DO UPDATE SET version = EXCLUDED.version RETURNING id`,
      );
      const exportReport = (runId: string) =>
        app.query(
          `INSERT INTO "ReportExport" (
             customer_id, processing_run_id, firm_profile_id, report_number, series, year, sequence,
             settings_version, firm_version, convention, pdf_sha256, csv_sha256, pdf_key, csv_key, created_by
           ) VALUES ($1, $2, $3, 'TMR-2026-901', 'TMR', 2026, 901, 1, 900, 'day1', $4, $4, 'r.pdf', 'r.csv', 'Ada')`,
          [world.customerId, runId, firm.rows[0]?.id, "b".repeat(64)],
        );
      await check(run);

      const before = BigInt(await eligibility(world.customerId));
      expect(await setBillingParty(world.invoiceId, await revision(world.invoiceId), "cobalt_line", false)).toEqual({ message: "" });
      expect(BigInt(await eligibility(world.customerId)) - before).toBe(1n);
      await expect(check(run)).rejects.toThrow("Run the checks again first");
      await expect(publish(run)).rejects.toThrow("Checks have not run on every approved invoice. Run checks again.");
      await expect(exportReport(run)).rejects.toThrow("Checks have not run on every approved invoice. Run checks again.");
      // Eligibility moved only from the carrier change, not again from anything the refusals did.
      expect(BigInt(await eligibility(world.customerId)) - before).toBe(1n);

      const rerun = await insertFreshRun(world.customerId);
      await check(rerun);
      await publish(rerun);
      await exportReport(rerun);
    });

    it("customer page: warns about a duplicate export only for a report built from the latest run and the current settings", async () => {
      const world = await approvedInvoice("duplicate-export");
      const firm = await owner.query<{ id: string }>(
        `INSERT INTO "FirmProfileVersion" (version, firm_name, city_state, reply_to, signer_name, signer_title, created_by)
         VALUES (900, 'Firm', 'New Haven, CT', 'a@example.com', 'Signer', 'Principal', 'seed')
         ON CONFLICT (version) DO UPDATE SET version = EXCLUDED.version RETURNING id`,
      );
      const build = (runId: string, sequence: number, settingsVersion: number | null) =>
        app.query(
          `INSERT INTO "ReportExport" (
             customer_id, processing_run_id, firm_profile_id, report_number, series, year, sequence,
             settings_version, firm_version, convention, pdf_sha256, csv_sha256, pdf_key, csv_key, created_by
           ) VALUES ($1, $2, $3, $4, 'TMR', 2026, $5, $6, 900, 'day1', $7, $7, 'r.pdf', 'r.csv', 'Ada')`,
          [world.customerId, runId, firm.rows[0]?.id, `TMR-2026-${sequence}`, sequence, settingsVersion, "c".repeat(64)],
        );
      const first = await insertFreshRun(world.customerId);
      expect(await readSameRunExport(sqlOf(app), world.customerId)).toBeNull();
      // The waiting list reads as dd_app; an approved invoice is not on it.
      expect(await readWaitingInvoices(sqlOf(app), world.customerId, (iso) => iso)).toEqual([]);
      // A staff upload keeps its file name in the upload_received event, and the list shows it.
      await pgIntake(app).saveAccepted({
        customerId: world.customerId,
        sha256: "f".repeat(64),
        byteSize: 1200,
        storageKey: `documents/${world.customerId}/${"f".repeat(64)}.pdf`,
        actor: "Ada",
        fileName: "march-scan.pdf",
      });
      expect((await readWaitingInvoices(sqlOf(app), world.customerId, (iso) => iso)).map((item) => [item.label, item.status])).toEqual([
        ["march-scan.pdf", "Being read"],
      ]);
      // Built from the latest run with an unrecorded settings version: no warning.
      await build(first, 950, null);
      expect(await readSameRunExport(sqlOf(app), world.customerId)).toBeNull();
      await build(first, 951, world.version);
      expect(await readSameRunExport(sqlOf(app), world.customerId)).toEqual({ number: "TMR-2026-951", settingsVersion: world.version });
      // A report run that names the rules run counts as built from it.
      const job = await owner.query<{ id: string }>(
        `INSERT INTO "ProcessingRun" (customer_id, kind, page_records, finished_at) VALUES ($1, 'report', $2::jsonb, now()) RETURNING id`,
        [world.customerId, JSON.stringify({ rules_run_id: first })],
      );
      await build(job.rows[0]?.id ?? "", 952, world.version);
      expect(await readSameRunExport(sqlOf(app), world.customerId)).toEqual({ number: "TMR-2026-952", settingsVersion: world.version });
      // A newer checks run: the earlier reports are not duplicates of it.
      await insertFreshRun(world.customerId);
      expect(await readSameRunExport(sqlOf(app), world.customerId)).toBeNull();
    });

    it("review screen: names the carrier a dispute was sent to, and keeps it after the carrier changes", async () => {
      const world = await approvedInvoice("sent-carrier");
      expect(await readSentCarrier(sqlOf(app), world.customerId, world.invoiceId)).toBeNull();
      const runId = await insertFreshRun(world.customerId);
      const statusId = await linkStatus(world);
      await insertFinding(world, runId, statusId, { amount: "25.00" });
      const ids = { customerId: world.customerId, findingStatusId: statusId };
      expect(await validateFindingAction({ message: "" }, form(ids))).toEqual({ message: "" });
      expect(
        await approveFindingAction({ message: "" }, form({ ...ids, runId, convention: "day0", source: "customer", reference: "Email from Harbor" })),
      ).toEqual({ message: "" });
      // Approved but not sent: no warning yet.
      expect(await readSentCarrier(sqlOf(app), world.customerId, world.invoiceId)).toBeNull();
      expect(await handSend({ ...ids, ...TEST_DELIVERY })).toEqual({ message: "" });
      expect(await readSentCarrier(sqlOf(app), world.customerId, world.invoiceId)).toEqual({ id: "sample_line", name: null });
      expect(await setBillingParty(world.invoiceId, await revision(world.invoiceId), "cobalt_line", false)).toEqual({ message: "" });
      expect(await readSentCarrier(sqlOf(app), world.customerId, world.invoiceId)).toEqual({ id: "sample_line", name: null });
    });

    it("lets dd_app move accepted to realized only after a qualifying ledger entry, and approved to dropped only when not found", async () => {
      const world = await approvedInvoice("direct-guards");
      const accepted = await approvedFinding(world, "20.00");
      await send(world, accepted.statusId);
      await accept(world, accepted.statusId, "20.00");
      const realize = () => app.query(`UPDATE "FindingStatus" SET status = 'realized' WHERE id = $1`, [accepted.statusId]);
      // dd_app cannot insert a ledger entry. These are written as the owner to test the status guard alone.
      await expectDenied(
        app.query(
          `INSERT INTO "LedgerEntry" (customer_id, finding_status_id, amount, currency, kind, recorded_by, proof_ref)
           VALUES ($1, $2, 20.00, 'USD', 'refund_confirmed', 'Ada', 'Remittance 44')`,
          [world.customerId, accepted.statusId],
        ),
      );
      const entry = (kind: string) =>
        owner.query(
          `INSERT INTO "LedgerEntry" (customer_id, finding_status_id, amount, currency, kind, recorded_by, proof_ref)
           VALUES ($1, $2, 20.00, 'USD', $3, 'Ada', 'Remittance 44')`,
          [world.customerId, accepted.statusId, kind],
        );
      const refusedRealize = "A finding is realized only after a refund, credit, or prepayment reduction is recorded.";
      await expect(realize()).rejects.toThrow(refusedRealize);
      // An entry that is not a refund, credit, or prepayment reduction does not count.
      await entry("claimed");
      await expect(realize()).rejects.toThrow(refusedRealize);
      expect(await statusOf(accepted.statusId)).toBe("accepted");
      await entry("refund_confirmed");
      await realize();
      expect(await statusOf(accepted.statusId)).toBe("realized");

      const other = await approvedInvoice("direct-guards-drop");
      const approved = await approvedFinding(other, "20.00");
      const drop = () => app.query(`UPDATE "FindingStatus" SET status = 'dropped' WHERE id = $1`, [approved.statusId]);
      await expect(drop()).rejects.toThrow("An approved finding can be dropped only when the latest checks no longer find it.");
      expect(await statusOf(approved.statusId)).toBe("approved");
      // A failed run is waiting, not not_found.
      await insertFailedRun(other.customerId);
      await expect(drop()).rejects.toThrow("An approved finding can be dropped only when the latest checks no longer find it.");
      await insertFreshRun(other.customerId);
      expect((await readAuthorization(sqlOf(app), other.customerId, approved.statusId))?.state).toBe("not_found");
      await drop();
      expect(await statusOf(approved.statusId)).toBe("dropped");
    });

    it("sends when only the other convention's row is outside the time limit", async () => {
      const world = await approvedInvoice("send-convention");
      const runId = await insertFreshRun(world.customerId);
      const statusId = await linkStatus(world);
      await insertFinding(world, runId, statusId, { amount: "20.00", convention: "day1", timeLimit: "expired" });
      await insertFinding(world, runId, statusId, { amount: "20.00", convention: "day0", timeLimit: "open" });
      await transitionFinding(sqlOf(app), { customerId: world.customerId, findingStatusId: statusId, step: { to: "validated", actor: "Ada" } });
      await approveFinding(world, statusId, runId);
      await send(world, statusId);
      expect(await statusOf(statusId)).toBe("disputed");
      expect(await sends(statusId)).toHaveLength(1);
    });

    it("refuses approve_finding called as dd_app with an older run, before changing anything", async () => {
      const world = await approvedInvoice("approve-old-run");
      const shown = await insertFreshRun(world.customerId);
      const statusId = await linkStatus(world);
      await insertFinding(world, shown, statusId, { amount: "20.00" });
      await transitionFinding(sqlOf(app), { customerId: world.customerId, findingStatusId: statusId, step: { to: "validated", actor: "Ada" } });
      const newer = await insertFreshRun(world.customerId);
      await insertFinding(world, newer, statusId, { amount: "20.00" });
      const fields = () =>
        owner.query(
          `SELECT status, approved_convention, approved_by, approval_source, instruction_note,
                  authorized_amount::text AS authorized_amount, authorized_run_id
           FROM "FindingStatus" WHERE id = $1`,
          [statusId],
        );
      const before = (await fields()).rows[0];
      await expect(
        app.query(`SELECT approve_finding($1::uuid, $2::uuid, $3::uuid, $4, $5, 'day0', 'customer', 'Email from Harbor')`, [
          world.customerId,
          statusId,
          shown,
          ADA.sub,
          ADA.name,
        ]),
      ).rejects.toThrow("Run the checks again first");
      expect(before?.status).toBe("validated");
      expect((await fields()).rows[0]).toEqual(before);
      expect(await authorizationRows(statusId)).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // Workstream 2: money received on a finding
  // ---------------------------------------------------------------------------

  describe("containers screen", () => {
    it("lists an approved invoice's container on the Containers screen, linked to its trip", async () => {
      const world = await approvedInvoice("containers-screen");
      const rows = (await readContainers(sqlOf(app))).filter((row) => row.customerId === world.customerId);
      // Approved and not linked yet: its line is in the matching queue.
      expect(rows).toEqual([
        expect.objectContaining({ container: "SLLU0000027", tripId: null, invoices: 1, status: "needs_look" }),
      ]);
      // The checks link it to one trip, as a suggestion nobody has confirmed.
      await allocateCustomer(sqlOf(app), world.customerId);
      const linked = (await readContainers(sqlOf(app))).filter((row) => row.customerId === world.customerId);
      expect(linked).toEqual([expect.objectContaining({ container: "SLLU0000027", invoices: 1, status: "suggested" })]);
      expect(linked[0]?.tripId).toEqual(expect.any(String));
      expect(haveText(required(linked[0]))).toBe("Trip 1, B/L seen, from Feb 1, 2026: 1 invoice, linked automatically, not confirmed");
    });
  });

  describe("money received", () => {
    const initial = { message: "" };
    const OVER_AGREED = "A qualifying entry cannot exceed the agreed amount.";
    const PAST_AGREED = "Recorded entries would pass the agreed amount.";
    const WRONG_CURRENCY = "The entry currency does not match the agreement.";
    const NO_PROOF = "A qualifying entry needs a proof reference.";
    const OVER_LEFT = "A reversal cannot exceed the realized total.";
    const NOT_FOUND = "That finding status was not found.";
    const NOT_ITS_ENTRY = "A reversal names the entry it undoes.";

    /** An accepted finding at the agreed amount, through the real send and reply steps. */
    async function acceptedFinding(name: string, agreedAmount: string): Promise<{ world: World; statusId: string; findingId: string }> {
      const world = await approvedInvoice(name);
      const found = await approvedFinding(world, "500.00");
      await send(world, found.statusId);
      await accept(world, found.statusId, agreedAmount);
      return { world, ...found };
    }

    const money = (customerId: string, findingStatusId: string, values: Record<string, string>) =>
      recordMoneyAction(
        initial,
        form({ customerId, findingStatusId, kind: "refund_confirmed", amount: "100.00", currency: "USD", proofRef: "Wire 1", ...values }),
      );
    const reverse = (customerId: string, findingStatusId: string, entryId: string, values: Record<string, string>) =>
      reverseEntryAction(initial, form({ customerId, findingStatusId, entryId, amount: "10.00", reason: "Carrier took it back", ...values }));
    /** record_ledger_entry called straight as dd_app, with no TypeScript check in front of it. */
    const direct = (customerId: string, statusId: string, kind: string, amount: string, currency: string, proof: string | null) =>
      app.query(`SELECT record_ledger_entry($1, $2, $3, $4::numeric, $5, $6, $7, $8) AS id`, [
        customerId,
        statusId,
        kind,
        amount,
        currency,
        proof,
        ADA.sub,
        ADA.name,
      ]);
    const directReverse = (customerId: string, statusId: string, entryId: string, amount: string, reason: string | null) =>
      app.query(`SELECT reverse_ledger_entry($1, $2, $3, $4::numeric, $5, $6, $7) AS id`, [
        customerId,
        statusId,
        entryId,
        amount,
        reason,
        ADA.sub,
        ADA.name,
      ]);
    async function entries(statusId: string) {
      const rows = await owner.query<{
        id: string;
        kind: string;
        amount: string;
        currency: string;
        proof_ref: string | null;
        reason: string | null;
        recorded_by: string;
        recorded_by_sub: string | null;
        reverses_entry_id: string | null;
      }>(
        `SELECT id, kind, amount::text AS amount, currency, proof_ref, reason, recorded_by, recorded_by_sub, reverses_entry_id
         FROM "LedgerEntry" WHERE finding_status_id = $1 ORDER BY created_at, id`,
        [statusId],
      );
      return rows.rows;
    }
    async function recovered(customerId: string): Promise<string> {
      const totals = await readRecovered(sqlOf(app), customerId);
      return recoveredText(totals.byCustomer.get(customerId) ?? []);
    }

    it("shows the recovered state in the customer table's In dispute column, as the finding header does", async () => {
      const { world, statusId, findingId } = await acceptedFinding("money-table", "300.00");
      const cell = async () => {
        const board = required(await readFindingsBoard(world.customerId));
        const row = required(board.rows.find((item) => item.invoiceId === world.invoiceId));
        const slice = row.day0.findingId === findingId ? row.day0 : row.day1;
        expect(slice.findingId).toBe(findingId);
        return slice.recovered === undefined || slice.recovered === null ? null : recoveredCellText(slice.recovered);
      };
      const header = async () => findingHeader(required(await loadFindingDetail(sqlOf(app), world.customerId, findingId)), false).badge;
      // Accepted with no money yet: the column keeps the amount in dispute.
      expect(await cell()).toBeNull();
      expect(await money(world.customerId, statusId, { amount: "100" })).toEqual(initial);
      expect(await cell()).toBe("100.00 of 300.00 recovered");
      expect(await header()).toBe("100.00 of 300.00 USD recovered");
      expect(await money(world.customerId, statusId, { amount: "200", kind: "credit_issued", proofRef: "Credit 9" })).toEqual(initial);
      expect(await cell()).toBe("Recovered 300.00");
      expect(await header()).toBe("300.00 USD recovered");
    });

    it("keeps a second finding under dispute in the In dispute column when the lead finding is recovered", async () => {
      const world = await approvedInvoice("money-table-two");
      const runId = await insertFreshRun(world.customerId);
      const lead = await linkStatus(world, "ln_1");
      const second = await linkStatus(world, "ln_2");
      const leadFindingId = await insertFinding(world, runId, lead, { amount: "500.00", lineIds: ["ln_1"] });
      await insertFinding(world, runId, second, { amount: "300.00", lineIds: ["ln_2"] });
      // The table shows the Day 1 count by default, so both findings exist under it too.
      await insertFinding(world, runId, lead, { amount: "500.00", lineIds: ["ln_1"], convention: "day1" });
      await insertFinding(world, runId, second, { amount: "300.00", lineIds: ["ln_2"], convention: "day1" });
      for (const statusId of [lead, second]) {
        await transitionFinding(sqlOf(app), { customerId: world.customerId, findingStatusId: statusId, step: { to: "validated", actor: "Ada" } });
        await approveFinding(world, statusId, runId);
        await send(world, statusId);
      }
      await accept(world, lead, "500.00");
      expect(await money(world.customerId, lead, { amount: "500" })).toEqual(initial);
      expect(await statusOf(lead)).toBe("realized");
      expect(await statusOf(second)).toBe("disputed");

      const board = required(await readFindingsBoard(world.customerId));
      const row = required(board.rows.find((item) => item.invoiceId === world.invoiceId));
      expect(row.day0.findingId).toBe(leadFindingId);
      expect(row.day0.amounts).toHaveLength(2);
      expect(row.day0.recovered).toMatchObject({ recovered: "500.00", partial: false });
      expect(row.day1.amounts).toHaveLength(2);
      const html = renderToStaticMarkup(createElement(FindingsTable, { customerId: world.customerId, board, today: "2026-12-05" }));
      // The second finding's amount stays in the cell; the lead's recovery is a separate, labelled note.
      expect(html).toContain(">300.00</span>");
      expect(html).not.toContain("Recovered 500.00");
      expect(html).toContain(`${row.number} free time: recovered 500.00`);
    });

    it("refuses more than the agreed amount, through the form and in the database as dd_app", async () => {
      const { world, statusId, findingId } = await acceptedFinding("money-cap", "300.00");
      expect(await money(world.customerId, statusId, { amount: "300.01" })).toEqual({ message: OVER_AGREED });
      await expect(direct(world.customerId, statusId, "refund_confirmed", "300.01", "USD", "Wire 1")).rejects.toThrow(OVER_AGREED);
      expect(await statusOf(statusId)).toBe("accepted");
      expect(await entries(statusId)).toEqual([]);

      // A split is allowed up to the agreed amount, and no further.
      expect(await money(world.customerId, statusId, { amount: "200" })).toEqual(initial);
      expect(await money(world.customerId, statusId, { amount: "100.01", kind: "credit_issued" })).toEqual({ message: PAST_AGREED });
      await expect(direct(world.customerId, statusId, "credit_issued", "100.01", "USD", "Credit 9")).rejects.toThrow(PAST_AGREED);
      expect(await money(world.customerId, statusId, { amount: "100", kind: "credit_issued", proofRef: "Credit 9" })).toEqual(initial);
      expect((await entries(statusId)).map((row) => `${row.kind} ${row.amount}`)).toEqual([
        "refund_confirmed 200.00",
        "credit_issued 100.00",
      ]);
      // Nothing is left, so the panel offers no form.
      const detail = await loadFindingDetail(sqlOf(app), world.customerId, findingId);
      const panel = renderToStaticMarkup(createElement(StatusPanel, { customerId: world.customerId, finding: required(detail) }));
      expect(panel).toContain("The agreed amount has been recovered in full.");
      expect(panel).not.toContain("Record money received");
    });

    it("refuses the wrong currency and a missing proof reference, through the form and in the database as dd_app", async () => {
      const { world, statusId } = await acceptedFinding("money-currency-proof", "300.00");
      expect(await money(world.customerId, statusId, { currency: "EUR" })).toEqual({ message: WRONG_CURRENCY });
      await expect(direct(world.customerId, statusId, "refund_confirmed", "100.00", "EUR", "Wire 1")).rejects.toThrow(WRONG_CURRENCY);
      await expect(direct(world.customerId, statusId, "refund_confirmed", "100.00", "", "Wire 1")).rejects.toThrow(WRONG_CURRENCY);

      expect(await money(world.customerId, statusId, { proofRef: "" })).toEqual({ message: NO_PROOF });
      expect(await money(world.customerId, statusId, { proofRef: "   " })).toEqual({ message: NO_PROOF });
      await expect(direct(world.customerId, statusId, "refund_confirmed", "100.00", "USD", null)).rejects.toThrow(NO_PROOF);
      await expect(direct(world.customerId, statusId, "refund_confirmed", "100.00", "USD", "  ")).rejects.toThrow(NO_PROOF);

      // Only the three kinds that realize a finding, and not before it is accepted.
      expect(await money(world.customerId, statusId, { kind: "claimed" })).toEqual({
        message: "Choose a refund, a credit, or a prepayment reduction.",
      });
      await expect(direct(world.customerId, statusId, "claimed", "100.00", "USD", "Wire 1")).rejects.toThrow(
        "Choose a refund, a credit, or a prepayment reduction.",
      );
      const disputed = await approvedFinding(world, "500.00", "ln_2");
      await send(world, disputed.statusId);
      expect(await money(world.customerId, disputed.statusId, {})).toEqual({ message: "A finding cannot go from disputed to realized." });
      await expect(direct(world.customerId, disputed.statusId, "refund_confirmed", "100.00", "USD", "Wire 1")).rejects.toThrow(
        "A finding cannot go from disputed to realized.",
      );

      expect(await statusOf(statusId)).toBe("accepted");
      expect(await entries(statusId)).toEqual([]);
      expect(await entries(disputed.statusId)).toEqual([]);
      // A lower-case currency typed in the form is the agreement's currency.
      expect(await money(world.customerId, statusId, { currency: "usd" })).toEqual(initial);
    });

    it("moves the finding to Realized on a valid refund, lists it on the panel, and updates the totals", async () => {
      const { world, statusId, findingId } = await acceptedFinding("money-realize", "500.00");
      expect(await recovered(world.customerId)).toBe("0.00");
      const before = await loadFindingDetail(sqlOf(app), world.customerId, findingId);
      const acceptedPanel = renderToStaticMarkup(createElement(StatusPanel, { customerId: world.customerId, finding: required(before) }));
      expect(acceptedPanel).toContain("No money recorded yet.");
      expect(acceptedPanel).toContain("Record money received");
      expect(acceptedPanel).toContain("Recovered 0.00 USD of 500.00 agreed");

      expect(await money(world.customerId, statusId, { amount: "350", proofRef: "Wire FT-2291" })).toEqual(initial);
      expect(await statusOf(statusId)).toBe("realized");
      const [entry] = await entries(statusId);
      expect(entry).toMatchObject({
        kind: "refund_confirmed",
        amount: "350.00",
        currency: "USD",
        proof_ref: "Wire FT-2291",
        recorded_by: ADA.name,
        recorded_by_sub: ADA.sub,
        reverses_entry_id: null,
      });
      const history = await owner.query<{ actor: string; payload: Record<string, string> }>(
        `SELECT actor, payload FROM "AuditEvent"
         WHERE action = 'finding_status' AND payload->>'finding_status_id' = $1 AND payload->>'to' = 'realized'`,
        [statusId],
      );
      expect(history.rows).toEqual([
        { actor: ADA.name, payload: expect.objectContaining({ from: "accepted", to: "realized", ledger_entry_id: required(entry).id }) },
      ]);
      expect(await recovered(world.customerId)).toBe("350.00 USD");

      // A second entry keeps the finding realized and adds to the total. Only the first writes a history row.
      expect(await money(world.customerId, statusId, { amount: "50.5", kind: "prepayment_reduction_confirmed", proofRef: "Remit 7" })).toEqual(initial);
      expect(await statusOf(statusId)).toBe("realized");
      expect(await recovered(world.customerId)).toBe("400.50 USD");
      const realizedRows = await owner.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM "AuditEvent" WHERE action = 'finding_status' AND payload->>'finding_status_id' = $1 AND payload->>'to' = 'realized'`,
        [statusId],
      );
      expect(realizedRows.rows[0]?.n).toBe(1);

      const after = await loadFindingDetail(sqlOf(app), world.customerId, findingId);
      const panel = renderToStaticMarkup(createElement(StatusPanel, { customerId: world.customerId, finding: required(after) }));
      expect(panel).toContain("Refund confirmed: 350.00 USD");
      expect(panel).toContain("Proof Wire FT-2291. Recorded by Ada, ");
      expect(panel).toContain("Prepayment reduction confirmed: 50.50 USD");
      expect(panel).toContain("Recovered 400.50 USD of 500.00 agreed");
      expect(panel).toContain("Up to 99.50 USD is left under the agreed amount.");

      // The customers list adds every customer's totals per currency.
      const all = await readRecovered(sqlOf(app));
      expect(all.byCustomer.get(world.customerId)).toEqual([{ currency: "USD", amount: "400.50" }]);
      expect(all.all.find((total) => total.currency === "USD")).toBeDefined();
    });

    it("reverses with a reason up to what is left, keeps every row, and brings the totals back down", async () => {
      const { world, statusId, findingId } = await acceptedFinding("money-reverse", "500.00");
      expect(await money(world.customerId, statusId, { amount: "300.00", kind: "credit_issued", proofRef: "Credit note 88" })).toEqual(initial);
      const [credit] = await entries(statusId);
      const creditId = required(credit).id;

      expect(await reverse(world.customerId, statusId, creditId, { amount: "300.01" })).toEqual({ message: OVER_LEFT });
      await expect(directReverse(world.customerId, statusId, creditId, "300.01", "Carrier took it back")).rejects.toThrow(OVER_LEFT);
      expect(await reverse(world.customerId, statusId, creditId, { reason: "" })).toEqual({ message: "A reversal needs a reason." });
      await expect(directReverse(world.customerId, statusId, creditId, "10.00", null)).rejects.toThrow("A reversal needs a reason.");
      expect(await recovered(world.customerId)).toBe("300.00 USD");

      expect(await reverse(world.customerId, statusId, creditId, { amount: "100", reason: "Credit note withdrawn in part" })).toEqual(initial);
      expect(await recovered(world.customerId)).toBe("200.00 USD");
      // What is left is 200.00. A second reversal above it is refused, in the form and in the database.
      expect(await reverse(world.customerId, statusId, creditId, { amount: "200.01" })).toEqual({ message: OVER_LEFT });
      await expect(directReverse(world.customerId, statusId, creditId, "200.01", "Again")).rejects.toThrow(OVER_LEFT);
      // A reversal cannot itself be reversed.
      const reversalId = required((await entries(statusId))[1]).id;
      await expect(directReverse(world.customerId, statusId, reversalId, "1.00", "Undo the undo")).rejects.toThrow(NOT_ITS_ENTRY);

      expect(await reverse(world.customerId, statusId, creditId, { amount: "200.00", reason: "Carrier reversed the rest" })).toEqual(initial);
      expect(await recovered(world.customerId)).toBe("0.00 USD");
      expect(await statusOf(statusId)).toBe("realized");
      const rows = await entries(statusId);
      expect(rows.map((row) => [row.kind, row.amount, row.currency, row.reverses_entry_id, row.reason, row.recorded_by_sub])).toEqual([
        ["credit_issued", "300.00", "USD", null, null, ADA.sub],
        ["reversed", "100.00", "USD", creditId, "Credit note withdrawn in part", ADA.sub],
        ["reversed", "200.00", "USD", creditId, "Carrier reversed the rest", ADA.sub],
      ]);

      const detail = await loadFindingDetail(sqlOf(app), world.customerId, findingId);
      const panel = renderToStaticMarkup(createElement(StatusPanel, { customerId: world.customerId, finding: required(detail) }));
      expect(panel).toContain("Credit issued: 300.00 USD");
      expect(panel).toContain("Reversed 100.00 USD of this entry");
      expect(panel).toContain("Reason: Credit note withdrawn in part. Recorded by Ada, ");
      expect(panel).toContain(">Reversed</span>");
      // Fully reversed: room under the agreement is back, so money can be recorded again.
      expect(panel).toContain("Up to 500.00 USD is left under the agreed amount.");
      expect(await money(world.customerId, statusId, { amount: "500.00", proofRef: "Wire 2" })).toEqual(initial);
      expect(await recovered(world.customerId)).toBe("500.00 USD");

      // Nothing is edited or deleted: dd_app has no update, delete, or insert on the ledger.
      await expectDenied(app.query(`UPDATE "LedgerEntry" SET amount = 1 WHERE id = $1`, [creditId]));
      await expectDenied(app.query(`DELETE FROM "LedgerEntry" WHERE id = $1`, [creditId]));
    });

    it("refuses another customer's finding and entry, through the form and in the database, and keeps totals per customer", async () => {
      const mine = await acceptedFinding("money-scope-a", "300.00");
      const theirs = await acceptedFinding("money-scope-b", "300.00");
      expect(await money(theirs.world.customerId, theirs.statusId, { amount: "100.00" })).toEqual(initial);
      const [theirEntry] = await entries(theirs.statusId);

      // The customer in the URL is A, the finding is B's.
      expect(await money(mine.world.customerId, theirs.statusId, {})).toEqual({ message: NOT_FOUND });
      await expect(direct(mine.world.customerId, theirs.statusId, "refund_confirmed", "100.00", "USD", "Wire 1")).rejects.toThrow(NOT_FOUND);
      expect(await reverse(mine.world.customerId, theirs.statusId, required(theirEntry).id, {})).toEqual({ message: NOT_FOUND });
      await expect(directReverse(mine.world.customerId, theirs.statusId, required(theirEntry).id, "10.00", "Wrong")).rejects.toThrow(NOT_FOUND);
      // A's own finding, naming B's entry.
      expect(await money(mine.world.customerId, mine.statusId, { amount: "50.00" })).toEqual(initial);
      expect(await reverse(mine.world.customerId, mine.statusId, required(theirEntry).id, {})).toEqual({ message: NOT_ITS_ENTRY });
      await expect(directReverse(mine.world.customerId, mine.statusId, required(theirEntry).id, "10.00", "Wrong")).rejects.toThrow(NOT_ITS_ENTRY);

      expect((await entries(theirs.statusId)).map((row) => row.kind)).toEqual(["refund_confirmed"]);
      expect(await recovered(mine.world.customerId)).toBe("50.00 USD");
      expect(await recovered(theirs.world.customerId)).toBe("100.00 USD");
      const onlyMine = await readRecovered(sqlOf(app), mine.world.customerId);
      expect([...onlyMine.byCustomer.keys()]).toEqual([mine.world.customerId]);
    });

  });

  describe("delivery record", () => {
    const initial = { message: "" };
    const NOT_THIS_SEND = "That send was not found on this finding.";
    const NOT_FOUND = "That finding status was not found.";
    const NOT_SAME_SEND = "A correction names a delivery record of the same send.";
    const FUTURE = "The date sent cannot be in the future.";
    const NO_RECIPIENT = "Enter who it was sent to.";
    const NO_REFERENCE = "Enter a reference: the email subject or message id, the portal ticket, or the tracking number.";
    const fields = { channel: "email", recipient: "disputes@sample-line.example", reference: "Re: SYN-1008 dispute", note: "" };

    async function newYorkDay(offset: number): Promise<string> {
      const day = await owner.query<{ day: string }>(
        `SELECT ((now() AT TIME ZONE 'America/New_York')::date + $1::int)::text AS day`,
        [offset],
      );
      return required(day.rows[0]?.day);
    }
    // The by-hand Send form is gone (D3a-3); handSend runs the same field rules and record_finding_send_delivery.
    const sendForm = (customerId: string, findingStatusId: string, values: Record<string, string>) =>
      handSend({ customerId, findingStatusId, sentOn: "", ...fields, ...values });
    const deliveryForm = (customerId: string, findingStatusId: string, findingSubmissionId: string, values: Record<string, string>) =>
      recordDeliveryAction(initial, form({ customerId, findingStatusId, findingSubmissionId, ...fields, ...values }));
    /** record_finding_delivery called straight as dd_app, with no TypeScript check in front of it. */
    const direct = (
      customerId: string,
      statusId: string,
      sendId: string,
      values: { sentOn: string; recipient?: string; reference?: string; corrects?: string | null },
    ) =>
      app.query(`SELECT record_finding_delivery($1, $2, $3, 'email', $4, $5::date, $6, NULL, $7, $8, $9) AS id`, [
        customerId,
        statusId,
        sendId,
        values.recipient ?? fields.recipient,
        values.sentOn,
        values.reference ?? fields.reference,
        values.corrects ?? null,
        ADA.sub,
        ADA.name,
      ]);
    /** A send made the way sends were made before delivery records: no delivery row. */
    async function sendWithoutDelivery(world: World, statusId: string): Promise<string> {
      const submission = await owner.query<{ id: string }>(`INSERT INTO "Submission" (customer_id) VALUES ($1) RETURNING id`, [
        world.customerId,
      ]);
      await owner.query(`SELECT record_finding_send($1::uuid, $2::uuid, $3::uuid, 'sub-old', 'Old send')`, [
        world.customerId,
        statusId,
        required(submission.rows[0]?.id),
      ]);
      return required((await sends(statusId)).at(-1));
    }
    async function panelOf(world: World, findingId: string): Promise<string> {
      const detail = await loadFindingDetail(sqlOf(app), world.customerId, findingId);
      return renderToStaticMarkup(createElement(StatusPanel, { customerId: world.customerId, finding: required(detail) }));
    }

    it("saves the send and its delivery record together through the Send form, or neither", async () => {
      const world = await approvedInvoice("delivery-send");
      const { statusId, findingId } = await approvedFinding(world, "40.00");
      const today = await newYorkDay(0);
      // The send form starts from the invoice's dispute contact and today in New York.
      // Seeded with triggers off, so the approval and the checks stay as they are.
      await owner.query("BEGIN");
      await owner.query("SET LOCAL session_replication_role = replica");
      await owner.query(
        `INSERT INTO "ElementValue" (customer_id, invoice_id, element_key, state, text, value, page, grounded)
         VALUES ($1, $2, 'dispute_contact', 'present', $3, $3, 1, true)
         ON CONFLICT (invoice_id, element_key)
         DO UPDATE SET state = 'present', text = EXCLUDED.text, value = EXCLUDED.value, page = 1, grounded = true`,
        [world.customerId, world.invoiceId, "disputes@sample-line.example"],
      );
      await owner.query("COMMIT");
      // The page no longer offers a by-hand Send form (D3a-3): sending is the approved dispute email's.
      const before = await panelOf(world, findingId);
      expect(before).not.toContain('name="sentOn"');
      expect(before).toContain("To send, prepare the invoice&#x27;s dispute email for the customer&#x27;s approval.");

      // A refused delivery refuses the send: no send row, no delivery row, still approved.
      expect(await sendForm(world.customerId, statusId, { sentOn: today, recipient: " " })).toEqual({ message: NO_RECIPIENT });
      await expect(
        owner.query(
          `SELECT record_finding_send_delivery($1::uuid, $2::uuid, $3::uuid, 'sub-ada', 'Ada', 'email', 'x@y.example', $4::date, 'Ref', NULL)`,
          [world.customerId, statusId, randomUUID(), await newYorkDay(1)],
        ),
      ).rejects.toThrow(FUTURE);
      expect(await statusOf(statusId)).toBe("approved");
      expect(await sends(statusId)).toEqual([]);
      expect(await deliveries(statusId)).toEqual([]);

      expect(await sendForm(world.customerId, statusId, { sentOn: today, note: "Sent from the shared inbox" })).toEqual(initial);
      expect(await statusOf(statusId)).toBe("disputed");
      const [sendId] = await sends(statusId);
      expect(await deliveries(statusId)).toEqual([
        {
          finding_submission_id: sendId,
          channel: "email",
          recipient: "disputes@sample-line.example",
          sent_on: today,
          reference: "Re: SYN-1008 dispute",
          note: "Sent from the shared inbox",
          corrects_id: null,
          recorded_by: ADA.sub,
          recorded_by_name: ADA.name,
        },
      ]);
      // The send and its delivery record were written in the same transaction.
      const together = await owner.query<{ same: boolean }>(
        `SELECT s.xmin = d.xmin AS same FROM "FindingSubmission" s JOIN "FindingDelivery" d ON d.finding_submission_id = s.id WHERE s.id = $1`,
        [sendId],
      );
      expect(together.rows[0]?.same).toBe(true);
      const after = await panelOf(world, findingId);
      expect(after).toContain(`Email to disputes@sample-line.example on ${today}, reference Re: SYN-1008 dispute`);
      expect(after).toContain("Note: Sent from the shared inbox.");
      expect(after).toContain(`Recorded by ${ADA.name}`);
      expect(after).not.toContain("Not recorded as delivered.");

      // dd_app has no by-hand send at all (D3a-3): neither record_finding_send nor record_finding_send_delivery.
      await expectDenied(
        app.query(`SELECT record_finding_send($1::uuid, $2::uuid, $3::uuid, 'sub-ada', 'Ada')`, [world.customerId, statusId, randomUUID()]),
      );
      await expectDenied(
        app.query(
          `SELECT record_finding_send_delivery($1::uuid, $2::uuid, $3::uuid, 'sub-ada', 'Ada', 'email', 'x@y.example', $4::date, 'Ref', NULL)`,
          [world.customerId, statusId, randomUUID(), today],
        ),
      );
    });

    it("adds a delivery record to a send made before delivery records, from the finding page", async () => {
      const world = await approvedInvoice("delivery-older");
      const { statusId, findingId } = await approvedFinding(world, "40.00");
      const sendId = await sendWithoutDelivery(world, statusId);
      const before = await panelOf(world, findingId);
      expect(before).toContain("Not recorded as delivered.");
      expect(before).toContain("Add delivery record");

      const sentOn = await newYorkDay(-3);
      expect(
        await deliveryForm(world.customerId, statusId, sendId, { channel: "carrier_portal", recipient: "Sample Line portal", reference: "Ticket 55120", sentOn }),
      ).toEqual(initial);
      expect(await deliveries(statusId)).toEqual([
        expect.objectContaining({
          finding_submission_id: sendId,
          channel: "carrier_portal",
          recipient: "Sample Line portal",
          sent_on: sentOn,
          reference: "Ticket 55120",
          note: null,
          corrects_id: null,
          recorded_by: ADA.sub,
        }),
      ]);
      const after = await panelOf(world, findingId);
      expect(after).toContain(`Carrier portal to Sample Line portal on ${sentOn}, reference Ticket 55120`);
      expect(after).not.toContain("Not recorded as delivered.");
      // The send itself is unchanged.
      expect(await statusOf(statusId)).toBe("disputed");
      expect(await sends(statusId)).toEqual([sendId]);
    });

    it("keeps the original when a correction is recorded, and lists both with who recorded each", async () => {
      const world = await approvedInvoice("delivery-correct");
      const { statusId, findingId } = await approvedFinding(world, "40.00");
      const today = await newYorkDay(0);
      expect(await sendForm(world.customerId, statusId, { sentOn: today, reference: "Wrong subject" })).toEqual(initial);
      const [sendId] = await sends(statusId);
      const [original] = await deliveryIds(statusId);

      signIn(BEA);
      try {
        expect(
          await deliveryForm(world.customerId, statusId, required(sendId), { sentOn: today, reference: "Re: SYN-1008 dispute", correctsId: required(original) }),
        ).toEqual(initial);
      } finally {
        signIn(ADA);
      }
      const rows = await deliveries(statusId);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ reference: "Wrong subject", corrects_id: null, recorded_by_name: ADA.name });
      expect(rows[1]).toMatchObject({ reference: "Re: SYN-1008 dispute", corrects_id: original, recorded_by_name: BEA.name });
      const panel = await panelOf(world, findingId);
      expect(panel).toContain("reference Wrong subject");
      expect(panel).toContain("reference Re: SYN-1008 dispute");
      expect(panel).toContain("Corrected");
      expect(panel).toContain(`Corrects the record by ${ADA.name}`);
      expect(panel).toContain(`Recorded by ${BEA.name}`);
      // Newest first.
      expect(panel.indexOf("Re: SYN-1008 dispute")).toBeLessThan(panel.indexOf("Wrong subject"));

      // A correction names a record of the same send, not another send's.
      const later = await insertFreshRun(world.customerId);
      await insertFinding(world, later, statusId, { amount: "45.00" });
      await reauthorize(world, statusId, later);
      expect(await sendForm(world.customerId, statusId, { sentOn: today, reference: "Second send" })).toEqual(initial);
      const second = required((await sends(statusId)).at(-1));
      expect(await deliveryForm(world.customerId, statusId, second, { sentOn: today, correctsId: required(original) })).toEqual({
        message: NOT_SAME_SEND,
      });
      await expect(direct(world.customerId, statusId, second, { sentOn: today, corrects: required(original) })).rejects.toThrow(NOT_SAME_SEND);
      expect(await deliveries(statusId)).toHaveLength(3);
    });

    it("refuses a direct insert, update, or delete as dd_app, and keeps rows unchanged for the owner too", async () => {
      const world = await approvedInvoice("delivery-direct");
      const { statusId } = await approvedFinding(world, "40.00");
      expect(await sendForm(world.customerId, statusId, { sentOn: await newYorkDay(0) })).toEqual(initial);
      const [sendId] = await sends(statusId);
      const privilege = { code: "42501" };
      await expect(
        app.query(
          `INSERT INTO "FindingDelivery" (customer_id, finding_status_id, finding_submission_id, channel, recipient, sent_on, reference, recorded_by, recorded_by_name)
           VALUES ($1, $2, $3, 'email', 'x@y.example', current_date, 'Ref', 'sub-ada', 'Ada')`,
          [world.customerId, statusId, sendId],
        ),
      ).rejects.toMatchObject(privilege);
      await expect(app.query(`UPDATE "FindingDelivery" SET reference = 'Changed' WHERE finding_status_id = $1`, [statusId])).rejects.toMatchObject(privilege);
      await expect(app.query(`DELETE FROM "FindingDelivery" WHERE finding_status_id = $1`, [statusId])).rejects.toMatchObject(privilege);
      await expect(app.query(`TRUNCATE "FindingDelivery"`)).rejects.toMatchObject(privilege);
      await expect(owner.query(`UPDATE "FindingDelivery" SET reference = 'Changed' WHERE finding_status_id = $1`, [statusId])).rejects.toThrow(
        "A delivery record cannot be changed. Record a correction instead.",
      );
      await expect(owner.query(`DELETE FROM "FindingDelivery" WHERE finding_status_id = $1`, [statusId])).rejects.toThrow(
        "A delivery record cannot be changed. Record a correction instead.",
      );
      expect((await deliveries(statusId)).map((row) => row.reference)).toEqual([fields.reference]);
    });

    it("refuses another customer's or another finding's send, and a send that does not exist, through the form and in the database", async () => {
      const mine = await approvedInvoice("delivery-scope-a");
      const theirs = await approvedInvoice("delivery-scope-b");
      const a = await approvedFinding(mine, "40.00");
      const b = await approvedFinding(theirs, "40.00");
      const theirSend = await sendWithoutDelivery(theirs, b.statusId);
      const mySend = await sendWithoutDelivery(mine, a.statusId);
      const today = await newYorkDay(0);

      // A's customer and finding, B's send.
      expect(await deliveryForm(mine.customerId, a.statusId, theirSend, { sentOn: today })).toEqual({ message: NOT_THIS_SEND });
      await expect(direct(mine.customerId, a.statusId, theirSend, { sentOn: today })).rejects.toThrow(NOT_THIS_SEND);
      // A's customer in the URL, B's finding and send.
      expect(await deliveryForm(mine.customerId, b.statusId, theirSend, { sentOn: today })).toEqual({ message: NOT_FOUND });
      await expect(direct(mine.customerId, b.statusId, theirSend, { sentOn: today })).rejects.toThrow(NOT_FOUND);
      // A send id that does not exist.
      expect(await deliveryForm(mine.customerId, a.statusId, randomUUID(), { sentOn: today })).toEqual({ message: NOT_THIS_SEND });
      await expect(direct(mine.customerId, a.statusId, randomUUID(), { sentOn: today })).rejects.toThrow(NOT_THIS_SEND);
      // Another finding of the same customer.
      const other = await approvedFinding(mine, "15.00", "ln_1|ln_x");
      expect(await deliveryForm(mine.customerId, other.statusId, mySend, { sentOn: today })).toEqual({ message: NOT_THIS_SEND });

      // The composite key refuses the mismatch on its own, even for the table owner.
      await expect(
        owner.query(
          `INSERT INTO "FindingDelivery" (customer_id, finding_status_id, finding_submission_id, channel, recipient, sent_on, reference, recorded_by, recorded_by_name)
           VALUES ($1, $2, $3, 'email', 'x@y.example', current_date, 'Ref', 'sub-ada', 'Ada')`,
          [mine.customerId, a.statusId, theirSend],
        ),
      ).rejects.toMatchObject({ code: "23503" });
      expect(await deliveries(a.statusId)).toEqual([]);
      expect(await deliveries(b.statusId)).toEqual([]);
      expect(await deliveries(other.statusId)).toEqual([]);
    });

    it("refuses a future date and a blank recipient or reference, through both forms and in the database", async () => {
      const world = await approvedInvoice("delivery-fields");
      const { statusId } = await approvedFinding(world, "40.00");
      const tomorrow = await newYorkDay(1);
      const today = await newYorkDay(0);
      for (const [values, message] of [
        [{ sentOn: tomorrow }, FUTURE],
        [{ sentOn: today, recipient: "" }, NO_RECIPIENT],
        [{ sentOn: today, reference: "  " }, NO_REFERENCE],
        [{ sentOn: "" }, "Enter the date it was sent."],
        [{ sentOn: "2026-02-30" }, "Enter the date it was sent."],
        [{ sentOn: today, channel: "fax" }, "Choose how it was sent: email, carrier portal, mail, or other."],
      ] as const) {
        expect(await sendForm(world.customerId, statusId, values)).toEqual({ message });
      }
      expect(await sends(statusId)).toEqual([]);

      const sendId = await sendWithoutDelivery(world, statusId);
      for (const [values, message] of [
        [{ sentOn: tomorrow }, FUTURE],
        [{ sentOn: today, recipient: "" }, NO_RECIPIENT],
        [{ sentOn: today, reference: "" }, NO_REFERENCE],
      ] as const) {
        expect(await deliveryForm(world.customerId, statusId, sendId, values)).toEqual({ message });
        await expect(direct(world.customerId, statusId, sendId, values)).rejects.toThrow(message);
      }
      // Today in New York is allowed.
      await direct(world.customerId, statusId, sendId, { sentOn: today });
      expect(await deliveries(statusId)).toHaveLength(1);
    });
  });

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /** With a fixture, the invoice is a synthetic fixture stored the way the worker stores a read, every page viewed. */
  async function readyInvoice(name: string, options: { lines?: boolean; fixture?: string } = {}): Promise<World> {
    seq += 1;
    const configId = `approve_${seq}`;
    const customer = await owner.query<{ id: string }>(
      `INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`,
      [configId, `Approve ${name}`],
    );
    const customerId = required(customer.rows[0]?.id);
    const settings = await insertSettingsVersion(sqlOf(app), {
      customerId,
      yaml: settingsYaml({ configId }),
      actor: "Ada",
    });
    if (!settings.ok) throw new Error(JSON.stringify(settings.problems));
    const hash = (randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "")).slice(0, 64);
    const document = await owner.query<{ id: string }>(
      `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 32) RETURNING id`,
      [customerId, hash],
    );
    const documentId = required(document.rows[0]?.id);
    let invoiceId: string;
    if (options.fixture === undefined) {
      invoiceId = await storeReady(app, { customerId, documentId }, randomUUID(), options.lines ?? true);
      await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [customerId, invoiceId, ADA.sub]);
    } else {
      const stored = await app.query<{ id: string }>(`SELECT store_extraction($1::jsonb) AS id`, [
        fixturePayload({ customerId, documentId }, options.fixture),
      ]);
      invoiceId = required(stored.rows[0]?.id);
      const pages = await owner.query<{ page_count: number }>(`SELECT page_count FROM "Invoice" WHERE id = $1`, [invoiceId]);
      for (let page = 1; page <= required(pages.rows[0]?.page_count); page += 1) {
        await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, $4)`, [customerId, invoiceId, ADA.sub, page]);
      }
    }
    const world = { customerId, configId, documentId, invoiceId, version: settings.version };
    await chooseParty(world, "sample_line");
    return world;
  }

  async function configAt(customerId: string, version: number) {
    const row = await owner.query<{ config: unknown }>(
      `SELECT config FROM "CustomerConfigVersion" WHERE customer_id = $1 AND version = $2`,
      [customerId, version],
    );
    return customerConfigSchema.parse(row.rows[0]?.config);
  }

  async function approvedInvoice(name: string, partyId = "sample_line"): Promise<World> {
    const world = await readyInvoice(name);
    if (partyId !== "sample_line") await chooseParty(world, partyId);
    const approved = await recordApproval(sqlOf(app), {
      invoiceId: world.invoiceId,
      reviewer: ADA,
      expectedRevision: Number(await revision(world.invoiceId)),
      partyId,
      settingsVersion: world.version,
    });
    expect(approved).toEqual({ ok: true });
    return world;
  }

  async function approvedFinding(
    world: World,
    amount: string,
    lineKey = "ln_1",
    fields: FindingFields = {},
  ): Promise<{ statusId: string; findingId: string }> {
    const runId = await insertFreshRun(world.customerId);
    const statusId = await linkStatus(world, lineKey);
    const findingId = await insertFinding(world, runId, statusId, { amount, lineIds: lineKey.split("|"), ...fields });
    await transitionFinding(sqlOf(app), { customerId: world.customerId, findingStatusId: statusId, step: { to: "validated", actor: "Ada" } });
    await approveFinding(world, statusId, runId);
    return { statusId, findingId };
  }

  /** Approves from the run the page showed. */
  async function approveFinding(world: World, statusId: string, runId: string, reference = "Email from Harbor"): Promise<void> {
    await transitionFinding(sqlOf(app), {
      customerId: world.customerId,
      findingStatusId: statusId,
      step: { to: "approved", actor: ADA.name, sub: ADA.sub, runId, source: "customer", convention: "day0", instructionNote: reference },
    });
  }

  async function linkStatus(world: World, lineKey = "ln_1"): Promise<string> {
    return linkFinding(sqlOf(app), {
      customerId: world.customerId,
      invoiceId: world.invoiceId,
      rule: "R3",
      ground: "billing_error",
      lineIds: lineKey.split("|"),
      evidence: [],
    });
  }

  async function insertStatus(world: World, status: string, lineKey: string): Promise<string> {
    const submission =
      status === "disputed"
        ? required((await owner.query<{ id: string }>(`INSERT INTO "Submission" (customer_id) VALUES ($1) RETURNING id`, [world.customerId])).rows[0]?.id)
        : null;
    const row = await owner.query<{ id: string }>(
      `INSERT INTO "FindingStatus" (
         customer_id, invoice_id, rule, ground, part, line_key, status, approved_convention, approved_by, approval_source, submission_id
       ) VALUES ($1, $2, 'R3', 'billing_error', 'lines', $3, $4, 'day0', 'Ada', 'staff', $5::uuid) RETURNING id`,
      [world.customerId, world.invoiceId, lineKey, status, submission],
    );
    return required(row.rows[0]?.id);
  }

  async function insertFinding(
    world: World,
    runId: string,
    statusId: string,
    input: { amount: string; currency?: string; evidence?: unknown[]; lineIds?: string[]; expected?: string; actual?: string } & FindingFields,
  ): Promise<string> {
    const row = await owner.query<{ id: string }>(
      `INSERT INTO "Finding" (
         customer_id, invoice_id, processing_run_id, rule, rule_version, ground,
         citations, line_ids, expected, actual, disputable_amount, currency, evidence, explain, convention, finding_status_id,
         time_limit, defense_only, party_kind, file_by
       ) VALUES (
         $1, $2, $3, 'R3', 1, 'billing_error',
         '["46 CFR 541.7"]'::jsonb, $4::jsonb, $9, $10, $6::numeric, $7, $5::jsonb, $15, $15, $8,
         $11, $12, $13, $14::date
       ) RETURNING id`,
      [
        world.customerId,
        world.invoiceId,
        runId,
        JSON.stringify(input.lineIds ?? ["ln_1"]),
        JSON.stringify(input.evidence ?? []),
        input.amount,
        input.currency ?? "USD",
        statusId,
        input.expected ?? "free",
        input.actual ?? "billed",
        input.timeLimit ?? "open",
        input.defenseOnly ?? false,
        input.partyKind ?? "ocean_carrier",
        input.fileBy ?? null,
        input.convention ?? "day0",
      ],
    );
    return required(row.rows[0]?.id);
  }

  /** A run that matches the customer's approved invoices now. Later runs finish later. */
  async function insertFreshRun(customerId: string): Promise<string> {
    const approved = await owner.query<{ id: string; review_revision: string }>(
      `SELECT id, review_revision::text AS review_revision FROM "Invoice"
       WHERE customer_id = $1 AND invoice_is_approved(customer_id, id) ORDER BY id`,
      [customerId],
    );
    const run = await owner.query<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
       VALUES ($1, 'rules', clock_timestamp(), $2::jsonb) RETURNING id`,
      [
        customerId,
        JSON.stringify({
          failed: false,
          money_policy: "money-v2",
          review_policy: "review-v1",
          eligibility_revision: await eligibility(customerId),
          inputs_loaded_at: new Date().toISOString(),
          invoice_ids: approved.rows.map((row) => row.id),
          invoice_revisions: Object.fromEntries(approved.rows.map((row) => [row.id, row.review_revision])),
        }),
      ],
    );
    return required(run.rows[0]?.id);
  }

  async function insertFailedRun(customerId: string): Promise<void> {
    await owner.query(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
       VALUES ($1, 'rules', clock_timestamp(), '{"failed":true,"message":"An input was not stored."}'::jsonb)`,
      [customerId],
    );
  }

  /**
   * The by-hand send that D3a-3 closed for dd_app ("Mark sent"): the old action's field rules, then
   * record_finding_send_delivery as the owner. Returns the message the old action returned.
   */
  async function handSend(values: {
    customerId: string;
    findingStatusId: string;
    channel: string;
    recipient: string;
    sentOn: string;
    reference: string;
    note?: string;
  }): Promise<{ message: string }> {
    const day = await owner.query<{ day: string }>(`SELECT (now() AT TIME ZONE 'America/New_York')::date::text AS day`);
    const parsed = parseDelivery({ ...values, note: values.note ?? "" }, required(day.rows[0]?.day));
    if (!parsed.ok) return { message: parsed.message };
    try {
      await sendByHandForTest(sqlOf(owner), {
        customerId: values.customerId,
        findingStatusId: values.findingStatusId,
        actor: ADA.name,
        sub: ADA.sub,
        delivery: parsed.delivery,
      });
      return { message: "" };
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === "P0001" && error instanceof Error) return { message: error.message };
      throw error;
    }
  }

  async function send(world: World, statusId: string): Promise<void> {
    const submission = await app.query<{ id: string }>(`INSERT INTO "Submission" (customer_id) VALUES ($1) RETURNING id`, [world.customerId]);
    await sendByHandForTest(sqlOf(owner), {
      delivery: TEST_DELIVERY,
      customerId: world.customerId,
      findingStatusId: statusId,
      actor: "Send gate",
      sub: "sub-send-gate",
      submissionId: required(submission.rows[0]?.id),
    });
  }

  async function reauthorize(world: World, statusId: string, runId: string): Promise<void> {
    await reauthorizeFinding(sqlOf(app), {
      customerId: world.customerId,
      findingStatusId: statusId,
      runId,
      reviewer: BEA,
      source: "staff",
      reference: "Checked the new amount with Harbor",
    });
  }

  /** Records an acceptance of one send. Without a send named, the latest one. */
  async function accept(world: World, statusId: string, agreedAmount: string, findingSubmissionId?: string): Promise<void> {
    await transitionFinding(sqlOf(app), {
      customerId: world.customerId,
      findingStatusId: statusId,
      step: {
        to: "accepted",
        actor: "Ada",
        sub: ADA.sub,
        findingSubmissionId: findingSubmissionId ?? (await sends(statusId)).at(-1) ?? randomUUID(),
        replyRef: `reply-${randomUUID()}`,
        agreedAmount,
      },
    });
  }

  /** The finding's sends, oldest first. */
  async function deliveries(statusId: string) {
    const rows = await owner.query<{
      finding_submission_id: string;
      channel: string;
      recipient: string;
      sent_on: string;
      reference: string;
      note: string | null;
      corrects_id: string | null;
      recorded_by: string;
      recorded_by_name: string;
    }>(
      `SELECT finding_submission_id, channel, recipient, sent_on::text AS sent_on, reference, note, corrects_id, recorded_by, recorded_by_name
       FROM "FindingDelivery" WHERE finding_status_id = $1 ORDER BY recorded_at, id`,
      [statusId],
    );
    return rows.rows;
  }

  async function deliveryIds(statusId: string): Promise<string[]> {
    const rows = await owner.query<{ id: string }>(
      `SELECT id FROM "FindingDelivery" WHERE finding_status_id = $1 ORDER BY recorded_at, id`,
      [statusId],
    );
    return rows.rows.map((row) => row.id);
  }

  async function sends(statusId: string): Promise<string[]> {
    const rows = await owner.query<{ id: string }>(
      `SELECT id FROM "FindingSubmission" WHERE finding_status_id = $1 ORDER BY sent_at, id`,
      [statusId],
    );
    return rows.rows.map((row) => row.id);
  }

  async function correct(world: World, reviewer: { name: string; sub: string }): Promise<void> {
    await app.query(
      `SELECT record_element_state($1::uuid, $2::uuid, $3::bigint, 'bl_number', 'correct', $4, NULL, 1, NULL, NULL, $5, $6)`,
      [world.customerId, world.invoiceId, await revision(world.invoiceId), `changed-${randomUUID().slice(0, 8)}`, reviewer.sub, reviewer.name],
    );
  }

  async function chooseParty(world: World, partyId: string): Promise<void> {
    const chosen = await recordBillingParty(sqlOf(app), {
      invoiceId: world.invoiceId,
      expectedRevision: Number(await revision(world.invoiceId)),
      partyId,
      actor: ADA.name,
      reviewerSub: ADA.sub,
      at: new Date().toISOString(),
      backfill: false,
    });
    expect(chosen).toEqual({ ok: true });
  }

  async function directApprove(world: World, partyId: string, settingsVersion: number): Promise<void> {
    await app.query(`SELECT approve_invoice($1::uuid, $2::uuid, $3, $4, $5::bigint, $6, $7::integer)`, [
      world.customerId,
      world.invoiceId,
      ADA.sub,
      ADA.name,
      await revision(world.invoiceId),
      partyId,
      settingsVersion,
    ]);
  }

  async function revision(invoiceId: string): Promise<string> {
    const row = await owner.query<{ review_revision: string }>(`SELECT review_revision::text AS review_revision FROM "Invoice" WHERE id = $1`, [invoiceId]);
    return required(row.rows[0]?.review_revision);
  }

  async function eligibility(customerId: string): Promise<string> {
    const row = await owner.query<{ value: string }>(`SELECT eligibility_revision::text AS value FROM "Customer" WHERE id = $1`, [customerId]);
    return required(row.rows[0]?.value);
  }

  async function isApproved(world: World): Promise<boolean> {
    const row = await owner.query<{ approved: boolean }>(`SELECT invoice_is_approved($1::uuid, $2::uuid) AS approved`, [world.customerId, world.invoiceId]);
    return row.rows[0]?.approved === true;
  }

  async function approvalEvents(customerId: string): Promise<number> {
    const row = await owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "AuditEvent" WHERE customer_id = $1 AND action = 'review_decision' AND payload->>'outcome' = 'approved'`,
      [customerId],
    );
    return row.rows[0]?.n ?? 0;
  }

  async function currentEvent(invoiceId: string): Promise<{ id: string; payload: Record<string, unknown> }> {
    const row = await owner.query<{ id: string; payload: Record<string, unknown> }>(
      `SELECT e.id, e.payload FROM "Invoice" i JOIN "AuditEvent" e ON e.id = i.approved_event_id WHERE i.id = $1`,
      [invoiceId],
    );
    const event = row.rows[0];
    if (event === undefined) throw new Error("no current approval");
    return event;
  }

  async function billerParty(invoiceId: string): Promise<string | null> {
    const row = await owner.query<{ party_id: string | null }>(
      `SELECT b.party_id FROM "Invoice" i LEFT JOIN "Biller" b ON b.id = i.biller_id WHERE i.id = $1`,
      [invoiceId],
    );
    return row.rows[0]?.party_id ?? null;
  }

  async function latestRun(customerId: string): Promise<{ id: string; records: Record<string, unknown> }> {
    const row = await owner.query<{ id: string; page_records: Record<string, unknown> }>(
      `SELECT id, page_records FROM "ProcessingRun" WHERE customer_id = $1 AND kind = 'rules' AND finished_at IS NOT NULL
       ORDER BY finished_at DESC, id DESC LIMIT 1`,
      [customerId],
    );
    const run = row.rows[0];
    if (run === undefined) throw new Error("no rules run");
    return { id: run.id, records: run.page_records };
  }

  async function latestRunId(customerId: string): Promise<string> {
    return (await latestRun(customerId)).id;
  }

  async function statusOf(statusId: string): Promise<string> {
    const row = await owner.query<{ status: string }>(`SELECT status FROM "FindingStatus" WHERE id = $1`, [statusId]);
    return required(row.rows[0]?.status);
  }

  async function note(statusId: string): Promise<string | null> {
    const row = await owner.query<{ mismatch_note: string | null }>(`SELECT mismatch_note FROM "FindingStatus" WHERE id = $1`, [statusId]);
    return row.rows[0]?.mismatch_note ?? null;
  }

  async function agreed(statusId: string): Promise<string | null> {
    const row = await owner.query<{ agreed: string | null }>(`SELECT agreed_amount::text AS agreed FROM "FindingStatus" WHERE id = $1`, [statusId]);
    return row.rows[0]?.agreed ?? null;
  }

  async function authorizationRows(
    statusId: string,
  ): Promise<{ amount: string; by: string; name: string; source: string; reference: string }[]> {
    const rows = await owner.query<{ amount: string; by: string; name: string; source: string; reference: string }>(
      `SELECT authorized_amount::text AS amount, authorized_by AS by, authorized_by_name AS name,
              approval_source AS source, approval_reference AS reference
       FROM "FindingAuthorization" WHERE finding_status_id = $1 ORDER BY created_at, id`,
      [statusId],
    );
    return rows.rows;
  }
});

describe("finding page line notes", () => {
  it("names who entered a staff line and the page, once per line", () => {
    const lines = [
      { line_id: "ln_1", field_verification: { days: { source: "staff", entered_by_name: "Bea", page: 2 }, amount: { source: "staff" } } },
      { line_id: "ln_2", field_verification: { amount: { source: "extracted" } } },
      { line_id: "ln_3", field_verification: { rate: { source: "staff" } } },
    ];
    expect(staffLines(["ln_1", "ln_2", "ln_3", "ln_9"], lines)).toEqual([
      "Includes a line entered by Bea from page 2.",
      "Includes a line entered by staff.",
    ]);
  });

  it("lists a dismissed piece with an amount, and leaves out a restored one and one without an amount", () => {
    const decisions = [
      { seq: 1, kind: "dismiss", page: 2, amount: "40.00", reviewer_name: "Ada" },
      { seq: 2, kind: "dismiss", page: 3, amount: "15.00" },
      { seq: 3, kind: "restore", target_seq: 2 },
      { seq: 4, kind: "dismiss", page: 1 },
    ];
    expect(dismissedPieces(decisions, "USD")).toEqual([
      "A dismissed line piece on page 2 carried 40.00 USD. It was dismissed by Ada and is not in this finding.",
    ]);
    expect(dismissedPieces(null, "USD")).toEqual([]);
  });
});

/** One function's text in a migration, from its CREATE line to its closing $$;. */
function functionText(migration: string, head: string): string {
  const start = migration.indexOf(head);
  expect(start).toBeGreaterThanOrEqual(0);
  return migration.slice(start, migration.indexOf("\n$$;", start) + "\n$$;".length);
}

function settingsYaml(world: { configId: string }): string {
  const yaml = fs.readFileSync(path.resolve(webRoot, "../../fixtures/config/harbor_home.yaml"), "utf8");
  return `${yaml.replace(/^id: harbor_home/m, `id: ${world.configId}`).trimEnd()}
billing_party_kinds:
  sample_line: ocean_carrier
  cobalt_line: ocean_carrier
  northbay_line: ocean_carrier
`;
}

function signIn(reviewer: { name: string; sub: string }): void {
  setCookieReader(async () =>
    encodeSession({ name: reviewer.name, sub: reviewer.sub, exp: Math.floor(Date.now() / 1000) + 3600, mfa: true }, SECRET),
  );
}

/** The store_extraction payload the worker would send for a synthetic fixture's read. */
function fixturePayload(world: { customerId: string; documentId: string }, id: string): string {
  const pages = pagesFromFixture(id as Parameters<typeof pagesFromFixture>[0]);
  const read = assembleRead(pages, pages.map((page) => textOf(page)));
  return JSON.stringify({
    customer_id: world.customerId,
    document_id: world.documentId,
    invoice_number: read.invoiceNumber,
    billing_party: read.billingParty,
    billed_party: read.billedParty,
    currency: read.currency,
    invoice_date: read.invoiceDate,
    due_date: read.dueDate,
    page_count: read.pageCount,
    unresolved: read.unresolved,
    extraction_record: {
      extraction_policy: "extract-v1",
      extraction_id: randomUUID(),
      page_set: {
        complete: true,
        pages: Array.from({ length: read.pageCount }, (_, index) => index + 1),
        pdf_page_count: read.pageCount,
        missing: [],
        duplicate: [],
        out_of_range: [],
      },
    },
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
  });
}

async function storeReady(db: Client, world: { customerId: string; documentId: string }, extraction: string, lines: boolean): Promise<string> {
  const elements = ELEMENT_KEYS.map((key) =>
    key === "earliest_return_date"
      ? { key, state: "not_applicable", page: null, grounded: null }
      : { key, state: "present", text: "seen", value: "seen", page: 1, grounded: true },
  );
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
      page_count: 1,
      unresolved: [],
      extraction_record: {
        extraction_policy: "extract-v1",
        extraction_id: extraction,
        page_set: { complete: true, pages: [1], pdf_page_count: 1, missing: [], duplicate: [], out_of_range: [] },
      },
      element_conflicts: [],
      header_fields: {
        invoice_number: { page: 1, grounded: true },
        billing_party: { page: 1, grounded: true },
        billed_party: { page: 1, grounded: true },
        currency: { page: 1, grounded: true },
      },
      elements,
      lines: lines
        ? [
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
              charge_page: 1,
              from_page: 1,
              to_page: 1,
              days_page: 1,
              rate_page: 1,
              amount_page: 1,
              field_grounded: { container: true, charge: true, charged_from: true, charged_to: true, days: true, rate: true, amount: true },
              occurrence_ids: null,
              predecessor_line_ids: null,
            },
          ]
        : [],
    }),
  ]);
  return required(stored.rows[0]?.id);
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

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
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
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]);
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
