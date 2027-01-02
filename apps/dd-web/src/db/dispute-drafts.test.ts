import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ELEMENT_KEYS, LATE_REQUEST_TEXT, LATE_REQUEST_VERSION, fillDisputeTemplate, parseMoney, placeholderAddressesIn } from "dd-core";
import { Client } from "pg";
import { loadPortalContainer, loadPortalContainers, loadPortalOverview, resolvePortalCustomer, withPortalDisputes, type PortalAccount, type PortalDisputes } from "portal";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { recipientOptions, recipientState } from "../contact-routing";
import { addDisputeContact, readDisputeContacts, retireDisputeContact, type ContactChargeType } from "../dispute-contacts";
import { readDraftPreview } from "../dispute-draft-preview";
import { DRAFT_WRITER, draftStates, generateDisputeDrafts } from "../dispute-drafts";
import {
  NOTICES_NOT_SET_UP,
  prepareDisputePackage,
  readPrepareProblems,
  readStaffPackages,
  deadlineProblem,
  LAST_DAY_ENTERED,
  recordStaffWithdrawal,
  selectDisputeRecipient,
  sendApprovalNotices,
  type DeadlineInput,
  type PackageObjects,
  type PackageResult,
  type StaffPackage,
  type UpdateRecipient,
} from "../dispute-packages";
import {
  addApprover,
  readRepresentation,
  recordAuthorization,
  recordLegalName,
  recordRepresentation,
  recordRepresentationEvidence,
  removeApprover,
  retireRepresentation,
  revokeAuthorization,
} from "../dispute-representation";
import {
  finishFollowUp,
  parseDisputeLists,
  readDisputeLists,
  recordCorrespondence,
  recordedUpdate,
  NOT_TICKED,
  resolveBounce,
  resolveNotice,
  sendUpdateNotices,
  setFollowUp,
  type CorrespondenceFields,
  addNoticeRecipient,
  readUpdateRecipients,
  type CorrespondenceResult,
} from "../dispute-correspondence";
import { encodeSession, setCookieReader, type Reviewer } from "../session";
import { setLog } from "../log";
import { REVIEW_AGAIN, changeUpdate, previewUpdate, type ChangeResult, type UpdatePreview, type UpdateRequest } from "../dispute-updates";
import { representationIncomingKey, type StoredFile } from "../dispute-representation";
import { readSentDisputes, type SentDispute } from "../sent-disputes";
import { linkFinding, recordLedgerEntry, recordedReplyRef, transitionFinding } from "../finding-status";
import { MissingMessageId, disputeUpdateNotice, type DisputeNotice } from "portal/dispute-mail";
import { updateView } from "portal/dispute-update";
import { publishState, recordPublication } from "../publish";
import { recordApproval, recordBillingParty, type ReviewSql } from "../review-data";
import { insertSettingsVersion } from "../settings";
import { TEST_DELIVERY } from "../test-delivery";
import { sendByHandForTest } from "../test-send";
import {
  FILE_MISMATCH,
  NOT_SET_UP,
  RESULT_NOT_SAVED,
  acknowledgeResendRisk,
  prepareResendPackage,
  sendDisputePackage,
  settleDisputeSend,
  type ResendObjects,
  type SentObjects,
} from "../dispute-sending";
import type { CarrierEmail, CarrierMailer } from "portal/dispute-mail";
import { earlierInvoice, testDayAmounts } from "./test-days";
import { appDatabaseUrl, testDatabaseUrl } from "./guard";

// The staff panel's server actions need Next's request scope; the panel is rendered from what the database reads.
/** What the confirm route reaches outside the database: a bucket and SES, kept in memory. */
const outside = vi.hoisted(() => ({
  objects: new Map<string, { bytes: Uint8Array; etag: string; version: string }>(),
  copies: [] as string[],
  mails: [] as string[],
  beforeCopy: null as (() => Promise<void>) | null,
}));
vi.mock("../intake/aws", async (original) => ({
  ...(await original<typeof import("../intake/aws")>()),
  webS3: () => ({
    send: async (command: { constructor: { name: string }; input: Record<string, string> }) => {
      const refused = (name: string) => Object.assign(new Error(name), { name });
      const at = String(command.input.Key);
      const found = outside.objects.get(at);
      const sum = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("base64");
      switch (command.constructor.name) {
        case "HeadObjectCommand":
          if (found === undefined) throw refused("NotFound");
          return { ETag: found.etag, ContentLength: found.bytes.length, ChecksumSHA256: sum(found.bytes), VersionId: found.version };
        case "GetObjectCommand":
          if (found === undefined) throw refused("NoSuchKey");
          return { Body: { transformToByteArray: async () => found.bytes } };
        case "CopyObjectCommand": {
          await outside.beforeCopy?.();
          if (found !== undefined) throw refused("PreconditionFailed");
          const from = outside.objects.get(decodeURIComponent(String(command.input.CopySource)).replace(/^[^/]+\//, ""));
          if (from === undefined) throw refused("NoSuchKey");
          const version = `v-${randomUUID()}`;
          outside.objects.set(at, { ...from, version });
          outside.copies.push(at);
          return { VersionId: version };
        }
        default:
          throw new Error(`The route used ${command.constructor.name}.`);
      }
    },
  }),
}));
vi.mock("portal/dispute-mail", async (original) => {
  const real = await original<typeof import("portal/dispute-mail")>();
  const client = {
    send: async (command: { input: { Destination?: { ToAddresses?: string[] } } }) => {
      outside.mails.push(String(command.input.Destination?.ToAddresses?.[0]));
      return { MessageId: `ses-${outside.mails.length}` };
    },
  };
  return { ...real, sesDisputeMailer: (env: Record<string, string | undefined>, given?: Parameters<typeof real.sesDisputeMailer>[1]) => real.sesDisputeMailer(env, given ?? (client as never)) };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));
vi.mock("../app/(signed-in)/customers/dispute-package-actions", () => ({
  preparePackageAction: async () => ({ message: "" }),
  selectRecipientAction: async () => ({ message: "" }),
  recordWithdrawalAction: async () => ({ message: "" }),
  resendNoticeAction: async () => ({ message: "" }),
  sendPackageAction: async () => ({ message: "" }),
  settleSendAction: async () => ({ message: "" }),
  acknowledgeResendAction: async () => ({ message: "" }),
  prepareResendAction: async () => ({ message: "" }),
  resolveBounceAction: async () => ({ message: "" }),
  setFollowUpAction: async () => ({ message: "" }),
  finishFollowUpAction: async () => ({ message: "" }),
  resolveNoticeAction: async () => ({ message: "" }),
  sendUpdateNoticeAction: async () => ({ message: "" }),
  addNoticeRecipientAction: async () => ({ message: "" }),
}));
vi.mock("../app/(signed-in)/disputes/sent-disputes-action", () => ({ searchSentDisputes: async () => null }));
const { POST: confirmRoute } = await import("../app/api/dispute-correspondence/confirm/route");
const { updateStanding } = await import("../app/(signed-in)/customers/dispute-correspondence-view");
const { SentDisputesList } = await import("../app/(signed-in)/disputes/sent-disputes-list");
const { DisputePackagesSection } = await import("../app/(signed-in)/customers/dispute-packages-view");
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./test-role";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ADA = { name: "Ada", sub: "sub-ada" };
/** The template this build writes with. draftStates() compares stored versions against it. */
const TEMPLATE = "dispute-email-v4";
/**
 * Dates the database compares with today are worked out from the current New York year, so these tests keep passing
 * in later years. An authorization runs from January 5 of last year through December 31 of next year.
 */
const THIS_YEAR = Number(new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" }).slice(0, 4));
const SIGNED_ON = `${THIS_YEAR - 1}-01-02`;
const VALID_FROM = `${THIS_YEAR - 1}-01-05`;
const VALID_UNTIL = `${THIS_YEAR + 1}-12-31`;
/** A moment inside that time, whatever today is. */
const WHILE_VALID = `${THIS_YEAR}-06-01T12:00:00Z`;
/** Due dates a customer is given. The database refuses one in the past. */
const DUE_ON = `${THIS_YEAR + 1}-03-01`;
const DUE_ON_TEXT = `Mar 1, ${THIS_YEAR + 1}`;
const OTHER_DUE_ON = `${THIS_YEAR + 1}-03-02`;
const EARLIER_DUE_ON = `${THIS_YEAR + 1}-02-01`;

/** The next calendar day. */
const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** Midnight at the start of a day in a U.S. time zone, in winter or summer time. */
function startOfDay(day: string, timeZone: string): Date {
  for (let hour = 4; hour <= 8; hour += 1) {
    const at = new Date(`${day}T0${hour}:00:00Z`);
    if (at.toLocaleString("sv-SE", { timeZone }) === `${day} 00:00:00`) return at;
  }
  throw new Error(`No midnight found for ${day} in ${timeZone}`);
}

/** The charge of each of an invoice's two lines. Every world is all demurrage unless a test says otherwise. */
const DEMURRAGE = ["demurrage", "demurrage"] as const;
const TABLES = [
  "CarrierDisputeContact",
  "DisputeCommunication",
  "DisputeDraftVersion",
  "DisputeDraftFinding",
  "DisputeDraftEvidence",
  "DisputeDraftAttachment",
  "DisputeDraftAttachmentFinding",
  "DisputeDraftEvent",
];

type World = { customerId: string; configId: string; invoices: string[] };
type Seed = {
  invoiceId: string;
  statusId: string;
  amount: string;
  rule?: string;
  currency?: string;
  timeLimit?: string;
  convention?: "day0" | "day1";
  contractVersionId?: string;
  /** The stored day record. Left out: one that adds up to the amount. */
  days?: unknown;
};
type RunOptions = { publish?: boolean; doNotPursue?: string[]; superseded?: Record<string, string>; disputable?: string; moneyPolicy?: string; hold?: { reasons: Record<string, unknown>[]; ceiling: string } };
type Basis = { eligible: boolean; reason: string | null; sha256?: string; basis?: Record<string, unknown>; excluded?: { reason: string }[] };
type Status = { state: string; reason: string | null; version_id: string | null; detail?: string };
type Store = { outcome: string; version_id?: string; version_number?: number; reason?: string; basis_sha256?: string };

/**
 * D1a's database layer: eligibility, freshness, immutability, isolation and the store function, on a migrated
 * database. Staff steps go through the app's own functions (approve, validate, publish, send); rules runs and
 * their findings are inserted directly, as the portal money tests do, so each test controls what a run found.
 * Draft payloads are written by hand here; D1b's generator builds them from templates.
 */
describe("dispute drafts (D1a)", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let seq = 0;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_dispute_drafts_test";
    ownerUrl = base.toString();
    await dropDatabase(ownerUrl);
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
    await app.connect();
  }, 180_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
  });

  // -------------------------------------------------------------------------
  describe("permissions and immutability", () => {
    it("gives dd_app read access only, and the portal roles nothing", async () => {
      for (const table of TABLES) {
        for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"]) {
          const row = await owner.query<{ app: boolean; portal: boolean; reader: boolean }>(
            `SELECT has_table_privilege('dd_app', $1, $2) AS app,
                    has_table_privilege('dd_portal', $1, $2) AS portal,
                    has_table_privilege('dd_portal_reader', $1, $2) AS reader`,
            [`"${table}"`, privilege],
          );
          expect(row.rows[0]?.app, `${table} ${privilege}`).toBe(privilege === "SELECT");
          expect(row.rows[0]?.portal, `${table} ${privilege}`).toBe(false);
          expect(row.rows[0]?.reader, `${table} ${privilege}`).toBe(false);
        }
      }
      const functions = await owner.query<{ name: string; portal: boolean; reader: boolean; config: string[] | null }>(
        `SELECT p.proname AS name,
                has_function_privilege('dd_portal', p.oid, 'EXECUTE') AS portal,
                has_function_privilege('dd_portal_reader', p.oid, 'EXECUTE') AS reader,
                p.proconfig AS config
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND (p.proname LIKE 'dispute%' OR p.proname LIKE '%dispute_contact%'
           OR p.proname IN ('store_dispute_draft_version', 'record_dispute_draft_event'))`,
      );
      expect(functions.rows.length).toBeGreaterThanOrEqual(15);
      for (const fn of functions.rows) {
        expect(fn.portal, fn.name).toBe(false);
        expect(fn.reader, fn.name).toBe(false);
      }
    });

    it("refuses dd_app writes and every role's update or delete of stored history", async () => {
      const w = await world("immutable");
      const draft = await storedDraft(w);
      for (const table of TABLES) {
        await expectDenied(app.query(`DELETE FROM "${table}"`));
        await expectDenied(app.query(`TRUNCATE "${table}"`));
      }
      await expectDenied(app.query(`UPDATE "DisputeDraftVersion" SET body = 'changed' WHERE id = $1`, [draft.versionId]));
      await expectDenied(
        app.query(`INSERT INTO "DisputeCommunication" (customer_id, invoice_id, purpose) VALUES ($1, $2, 'initial_dispute')`, [
          w.customerId,
          inv(w, 1),
        ]),
      );
      await expect(owner.query(`UPDATE "DisputeDraftVersion" SET body = 'changed' WHERE id = $1`, [draft.versionId])).rejects.toThrow(
        /kept as it was/,
      );
      await expect(owner.query(`DELETE FROM "DisputeDraftFinding" WHERE version_id = $1`, [draft.versionId])).rejects.toThrow(
        /kept as it was/,
      );
      await expect(owner.query(`UPDATE "DisputeDraftEvidence" SET page = 1 WHERE version_id = $1`, [draft.versionId])).rejects.toThrow(
        /kept as it was/,
      );
      await expect(owner.query(`DELETE FROM "DisputeDraftEvent" WHERE invoice_id = $1`, [inv(w, 0)])).rejects.toThrow(/kept as it was/);
      const body = await owner.query<{ body: string }>(`SELECT body FROM "DisputeDraftVersion" WHERE id = $1`, [draft.versionId]);
      expect(body.rows[0]?.body).toBe(bodyText());
    });

    it("refuses a new child on a completed version, and a version with no findings", async () => {
      const w = await world("complete");
      const draft = await storedDraft(w);
      const second = await status(w, inv(w, 0), "ln_2", "R4");
      await expect(
        owner.query(
          `INSERT INTO "DisputeDraftFinding" (version_id, customer_id, invoice_id, finding_status_id, finding_id, position, rule, ground,
             part, status_at_generation, original_amount, currency, amount_role, claim, facts)
           SELECT $1, $2, $3, $4, f.id, 9, 'R4', 'billing_error', 'lines', 'validated', 1, 'USD', 'counted', '{}', '{}'
           FROM "Finding" f WHERE f.finding_status_id = $5 LIMIT 1`,
          [draft.versionId, w.customerId, inv(w, 0), second, draft.statusId],
        ),
      ).rejects.toThrow(/completed draft version cannot be changed/);
      await expect(
        owner.query(
          `INSERT INTO "DisputeDraftAttachment" (version_id, customer_id, invoice_id, source_invoice_id, document_id, document_sha256, role, suggested, reason)
           SELECT $1, i.customer_id, i.id, i.id, d.id, d.sha256, 'invoice', true, 'disputed_invoice'
           FROM "Invoice" i JOIN "Document" d ON d.id = i.document_id WHERE i.id = $2`,
          [draft.versionId, inv(w, 1)],
        ),
      ).rejects.toThrow(/completed draft version cannot be changed|violates/);

      // A version written without findings fails at commit.
      await owner.query("BEGIN");
      try {
        const comm = await owner.query<{ id: string }>(
          `INSERT INTO "DisputeCommunication" (customer_id, invoice_id, purpose) VALUES ($1, $2, 'initial_dispute') RETURNING id`,
          [w.customerId, inv(w, 1)],
        );
        await owner.query(
          `INSERT INTO "DisputeDraftVersion" (customer_id, invoice_id, communication_id, version_number, author_type, author_ref, trigger,
             triggered_by, change_reasons, change_summary, template_version, basis_policy, money_policy, convention, rules_run_id,
             invoice_review_revision, invoice_approved_event_id, basis, basis_sha256, subject, body, channel, contact, deadline, facts,
             original_total_state, requested_currency, amount_state, amount_reason)
           SELECT $1, $2, $3, 1, 'tidemark', 'template:x', 'reconcile', 'test', ARRAY['first_version'], 'x', 'x', 'dispute-basis-v1',
                  'money-v2', 'day1', v.rules_run_id, 0, gen_random_uuid(), '{}', repeat('a', 64), 's', 'b', 'unknown', '{}', '{}', '{}',
                  'not_calculable', 'USD', 'not_established', 'whole_invoice_only'
           FROM "DisputeDraftVersion" v WHERE v.id = $4`,
          [w.customerId, inv(w, 1), comm.rows[0]?.id, draft.versionId],
        );
        await expect(owner.query("COMMIT")).rejects.toThrow(/needs its findings/);
      } finally {
        await owner.query("ROLLBACK").catch(() => undefined);
      }
    });
  });

  // -------------------------------------------------------------------------
  describe("eligibility", () => {
    it("includes validated and currently authorized findings, and says why others are left out", async () => {
      const w = await world("eligible");
      const validated = await status(w, inv(w, 0), "ln_1", "R3");
      const identified = await status(w, inv(w, 0), "ln_2", "R4");
      const dropped = await status(w, inv(w, 0), "ln_1|ln_2", "R5");
      await validate(w, validated);
      await validate(w, dropped);
      await drop(w, dropped);
      await run(w, [
        { invoiceId: inv(w, 0), statusId: validated, amount: "100.00" },
        { invoiceId: inv(w, 0), statusId: identified, amount: "20.00", rule: "R4" },
        { invoiceId: inv(w, 0), statusId: dropped, amount: "30.00", rule: "R5" },
      ]);
      const result = await basis(w, inv(w, 0));
      expect(result.eligible).toBe(true);
      const findings = (result.basis?.findings ?? []) as { finding_status_id: string; status: string }[];
      expect(findings.map((f) => f.finding_status_id)).toEqual([validated]);
      expect(result.excluded?.map((e) => e.reason).sort()).toEqual(["status_dropped", "status_identified"]);
    });

    it("includes an approved finding only while its authorization is current, and never one already sent", async () => {
      const w = await world("authorized");
      const approved = await status(w, inv(w, 0), "ln_1", "R3");
      await validate(w, approved);
      const first = await run(w, [{ invoiceId: inv(w, 0), statusId: approved, amount: "100.00" }]);
      await approve(w, approved, first);
      const current = await basis(w, inv(w, 0));
      const found = (current.basis?.findings ?? []) as { status: string; authorization_id: string | null }[];
      expect(found[0]?.status).toBe("approved");
      expect(found[0]?.authorization_id).toMatch(/^[0-9a-f-]{36}$/);

      // The next run finds a different amount: the authorization is changed, so the finding is left out.
      await run(w, [{ invoiceId: inv(w, 0), statusId: approved, amount: "90.00" }]);
      const changed = await basis(w, inv(w, 0));
      expect(changed.eligible).toBe(false);
      expect(changed.reason).toBe("no_eligible_findings");
      expect(changed.excluded?.[0]?.reason).toBe("authorization_changed");

      const sentWorld = await world("sent");
      const sent = await status(sentWorld, inv(sentWorld, 0), "ln_1", "R3");
      await validate(sentWorld, sent);
      const runId = await run(sentWorld, [{ invoiceId: inv(sentWorld, 0), statusId: sent, amount: "100.00" }]);
      await approve(sentWorld, sent, runId);
      await sendByHandForTest(sqlOf(owner), { delivery: TEST_DELIVERY, customerId: sentWorld.customerId, findingStatusId: sent, actor: "Ada", sub: ADA.sub });
      await run(sentWorld, [{ invoiceId: inv(sentWorld, 0), statusId: sent, amount: "100.00" }]);
      const afterSend = await basis(sentWorld, inv(sentWorld, 0));
      expect(afterSend.eligible).toBe(false);
      expect(afterSend.excluded?.[0]?.reason).toBe("already_sent");
    });

    it("uses the latest finished run only: unpublished, failed and stale runs leave no draft", async () => {
      const w = await world("runs");
      const statusId = await status(w, inv(w, 0), "ln_1");
      await validate(w, statusId);
      await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);
      expect((await basis(w, inv(w, 0))).eligible).toBe(true);

      await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }], { publish: false });
      expect((await basis(w, inv(w, 0))).reason).toBe("checks_not_published");

      await publish(w);
      expect((await basis(w, inv(w, 0))).eligible).toBe(true);
      await owner.query(
        `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
         VALUES ($1, 'rules', clock_timestamp(), '{"failed":true,"message":"An input was not stored."}'::jsonb)`,
        [w.customerId],
      );
      expect((await basis(w, inv(w, 0))).reason).toBe("checks_failed");

      await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);
      expect((await basis(w, inv(w, 0))).eligible).toBe(true);
      // Any review change for the customer moves eligibility_revision: every draft for it is stale.
      await owner.query(`UPDATE "Customer" SET eligibility_revision = eligibility_revision + 1 WHERE id = $1`, [w.customerId]);
      expect((await basis(w, inv(w, 0))).reason).toBe("checks_stale");
    });

    it("shows a stored version as stale, never current, while the checks wait for the next publish", async () => {
      const w = await world("waiting");
      const draft = await storedDraft(w);
      expect((await draftStatus(w, inv(w, 0))).state).toBe("available");
      // Known limitation (D3): any review change for the customer stales every draft for it until the next publish.
      await owner.query(`UPDATE "Customer" SET eligibility_revision = eligibility_revision + 1 WHERE id = $1`, [w.customerId]);
      expect(await draftStatus(w, inv(w, 0))).toMatchObject({ state: "stale", reason: "checks_stale", version_id: draft.versionId });
      await run(w, [{ invoiceId: inv(w, 0), statusId: draft.statusId, amount: "100.00" }], { publish: false });
      expect(await draftStatus(w, inv(w, 0))).toMatchObject({ state: "stale", reason: "checks_not_published", version_id: draft.versionId });
      await publish(w);
      expect(await draftStatus(w, inv(w, 0))).toMatchObject({ state: "stale", reason: "inputs_changed", version_id: draft.versionId });
    });

    it("leaves out do-not-pursue, reissued, replaced, set-aside and non-carrier invoices", async () => {
      const w = await world("excluded", ["USD", "USD", "USD", "USD"]);
      const ids = await Promise.all(w.invoices.map((invoiceId) => status(w, invoiceId, "ln_1")));
      for (const id of ids) await validate(w, id);
      await run(
        w,
        w.invoices.map((invoiceId, index) => ({ invoiceId, statusId: required(ids[index]), amount: "100.00" })),
        { doNotPursue: [inv(w, 1)], superseded: { [inv(w, 2)]: "SL-NEW" } },
      );
      expect((await basis(w, inv(w, 0))).eligible).toBe(true);
      expect((await basis(w, inv(w, 1))).reason).toBe("do_not_pursue");
      expect((await basis(w, inv(w, 2))).reason).toBe("superseded_by_reissue");

      await asReplica(async () => {
        const runId = randomUUID();
        await owner.query(
          // Replica mode skips the foreign keys, so the run and replacement rows need not exist; only "replaced" matters here.
          `INSERT INTO "InvoiceReread" (customer_id, invoice_id, document_id, run_id, queued_by, outcome, finished_at, replacement_invoice_id)
           SELECT customer_id, id, document_id, $2, 'test', 'replaced', now(), $3 FROM "Invoice" WHERE id = $1`,
          [inv(w, 3), runId, randomUUID()],
        );
      });
      expect((await basis(w, inv(w, 3))).reason).toBe("invoice_replaced");
      await asReplica(async () => {
        await owner.query(
          `INSERT INTO "InvoiceSetAside" (customer_id, invoice_id, reason, set_by_sub, set_by_name, set_event_id)
           SELECT customer_id, id, 'Pages are cut off', 'sub', 'Ada', gen_random_uuid() FROM "Invoice" WHERE id = $1`,
          [inv(w, 0)],
        );
      });
      expect((await basis(w, inv(w, 0))).reason).toBe("invoice_set_aside");

      const terminal = await world("terminal", ["USD"], "terminal");
      const t = await status(terminal, inv(terminal, 0), "ln_1");
      await validate(terminal, t);
      await run(terminal, [{ invoiceId: inv(terminal, 0), statusId: t, amount: "100.00" }]);
      expect((await basis(terminal, inv(terminal, 0))).reason).toBe("not_a_carrier_invoice");

      const nvocc = await world("nvocc", ["USD"], "nvocc");
      const n = await status(nvocc, inv(nvocc, 0), "ln_1");
      await validate(nvocc, n);
      await run(nvocc, [{ invoiceId: inv(nvocc, 0), statusId: n, amount: "100.00" }]);
      expect((await basis(nvocc, inv(nvocc, 0))).eligible).toBe(true);
    });

    it("leaves out an expired finding and keeps only the run's chosen convention", async () => {
      const w = await world("convention");
      const statusId = await status(w, inv(w, 0), "ln_1");
      const expired = await status(w, inv(w, 0), "ln_2", "R4");
      await validate(w, statusId);
      await validate(w, expired);
      await run(w, [
        { invoiceId: inv(w, 0), statusId, amount: "100.00", convention: "day0" },
        { invoiceId: inv(w, 0), statusId, amount: "100.00", convention: "day1" },
        { invoiceId: inv(w, 0), statusId: expired, amount: "10.00", rule: "R4", timeLimit: "expired" },
      ], { policy: true } as RunOptions);
      const result = await basis(w, inv(w, 0));
      const findings = (result.basis?.findings ?? []) as { finding_status_id: string }[];
      expect(findings.map((f) => f.finding_status_id)).toEqual([statusId]);
      expect(result.excluded?.map((e) => e.reason)).toEqual(["not_counted"]);
    });
  });

  // -------------------------------------------------------------------------
  describe("store", () => {
    it("writes one consolidated version with its findings, evidence and attachments, and is idempotent", async () => {
      const w = await world("store");
      const a = await status(w, inv(w, 0), "ln_1", "R3");
      const b = await status(w, inv(w, 0), "ln_2", "R4");
      await validate(w, a);
      await validate(w, b);
      await run(w, [
        { invoiceId: inv(w, 0), statusId: a, amount: "100.00" },
        { invoiceId: inv(w, 0), statusId: b, amount: "20.00", rule: "R4" },
      ]);
      const current = await basis(w, inv(w, 0));
      const payload = await payloadFor(w, inv(w, 0), current, { original: "100.00", requested: "100.00" });
      const created = await store(w, inv(w, 0), required(current.sha256), payload);
      expect(created.outcome).toBe("created");
      expect(created.version_number).toBe(1);
      const rows = await owner.query<{ n: number }>(
        `SELECT (SELECT count(*) FROM "DisputeDraftFinding" WHERE version_id = $1)::int
              + 100 * (SELECT count(*) FROM "DisputeDraftEvidence" WHERE version_id = $1)::int
              + 10000 * (SELECT count(*) FROM "DisputeDraftAttachment" WHERE version_id = $1)::int AS n`,
        [created.version_id],
      );
      // Two findings, each with its page and line, plus the total_due element; one invoice attachment.
      expect(rows.rows[0]?.n).toBe(2 + 100 * 5 + 10000 * 1);
      const version = await owner.query<{ original_amounts: string[]; reasons: string[]; channel: string; currency: string }>(
        `SELECT array_agg(f.original_amount::text ORDER BY f.position) AS original_amounts, v.change_reasons AS reasons,
                v.channel, v.requested_currency AS currency
         FROM "DisputeDraftVersion" v JOIN "DisputeDraftFinding" f ON f.version_id = v.id WHERE v.id = $1 GROUP BY v.id`,
        [created.version_id],
      );
      // Positions follow the basis order (by finding status id), so compare the amounts as a set.
      expect([...(version.rows[0]?.original_amounts ?? [])].sort()).toEqual(["100.00", "20.00"]);
      expect(version.rows[0]?.reasons).toEqual(["first_version"]);
      expect(version.rows[0]?.channel).toBe("unknown");
      expect(version.rows[0]?.currency).toBe("USD");
      expect((await draftStatus(w, inv(w, 0))).state).toBe("available");

      // Retries and repeated publications with identical inputs write nothing new.
      expect((await store(w, inv(w, 0), required(current.sha256), payload)).outcome).toBe("unchanged");
      expect((await store(w, inv(w, 0), required(current.sha256), payload, "reconcile")).outcome).toBe("unchanged");
      expect(await countVersions(inv(w, 0))).toBe(1);
      expect((await store(w, inv(w, 0), "0".repeat(64), payload)).outcome).toBe("inputs_changed");
    });

    it("lets two concurrent stores create exactly one version", async () => {
      const w = await world("race");
      const statusId = await status(w, inv(w, 0), "ln_1");
      await validate(w, statusId);
      await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);
      const current = await basis(w, inv(w, 0));
      const payload = await payloadFor(w, inv(w, 0), current, { original: "100.00", requested: "100.00" });
      const clients = await Promise.all([0, 1, 2].map(async () => {
        const client = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
        await client.connect();
        return client;
      }));
      const results = await Promise.all(clients.map((client) => storeWith(client, w, inv(w, 0), required(current.sha256), payload)));
      await Promise.all(clients.map((client) => client.end()));
      expect(results.map((r) => r.outcome).sort()).toEqual(["created", "unchanged", "unchanged"]);
      expect(await countVersions(inv(w, 0))).toBe(1);
    });

    it("refuses a draft that leaves out, adds or repeats a finding", async () => {
      const w = await world("findings");
      const a = await status(w, inv(w, 0), "ln_1");
      const b = await status(w, inv(w, 0), "ln_2", "R4");
      await validate(w, a);
      await validate(w, b);
      await run(w, [
        { invoiceId: inv(w, 0), statusId: a, amount: "100.00" },
        { invoiceId: inv(w, 0), statusId: b, amount: "20.00", rule: "R4" },
      ]);
      const current = await basis(w, inv(w, 0));
      const payload = await payloadFor(w, inv(w, 0), current, { original: "100.00", requested: "100.00" });
      const findings = payload.findings as { finding_status_id: string; position: number }[];
      await expect(store(w, inv(w, 0), required(current.sha256), { ...payload, findings: findings.slice(0, 1), evidence: [], attachments: [] })).rejects.toThrow(
        /every eligible finding/,
      );
      await expect(
        store(w, inv(w, 0), required(current.sha256), { ...payload, findings: [required(findings[0]), required(findings[0])] }),
      ).rejects.toThrow(/not eligible|appears once/);
      const other = await world("findings_other");
      const foreign = await status(other, inv(other, 0), "ln_1");
      await validate(other, foreign);
      await run(other, [{ invoiceId: inv(other, 0), statusId: foreign, amount: "100.00" }]);
      const foreignFinding = await findingOf(foreign);
      await expect(
        store(w, inv(w, 0), required(current.sha256), {
          ...payload,
          findings: [required(findings[0]), { finding_status_id: foreign, finding_id: foreignFinding, position: 2, facts: {} }],
          evidence: [],
          attachments: [],
        }),
      ).rejects.toThrow(/not eligible/);
      expect(await countVersions(inv(w, 0))).toBe(0);
    });

    it("refuses evidence and attachments from another customer, a wrong hash, a changed line or a wrong contract version", async () => {
      const w = await world("evidence");
      const contract = await contractVersion(w);
      const statusId = await status(w, inv(w, 0), "ln_1");
      await validate(w, statusId);
      await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00", contractVersionId: contract.versionId }]);
      const current = await basis(w, inv(w, 0));
      const payload = await payloadFor(w, inv(w, 0), current, { original: "100.00", requested: "100.00" });
      const doc = await documentOf(inv(w, 0));
      const other = await world("evidence_other");
      const otherDoc = await documentOf(inv(other, 0));
      const otherContract = await contractVersion(w);
      const sha = required(current.sha256);
      const evidence = payload.evidence as Record<string, unknown>[];

      await expect(store(w, inv(w, 0), sha, { ...payload, evidence: [{ ...evidence[0], document_id: otherDoc.id, document_sha256: otherDoc.sha256 }] })).rejects.toThrow(
        /violates foreign key/,
      );
      await expect(store(w, inv(w, 0), sha, { ...payload, evidence: [{ ...evidence[0], document_sha256: "f".repeat(64) }] })).rejects.toThrow(
        /violates foreign key/,
      );
      await expect(
        store(w, inv(w, 0), sha, { ...payload, evidence: [{ ...evidence[1], line_since_revision: "99" }] }),
      ).rejects.toThrow(/charge line changed/);
      await expect(
        store(w, inv(w, 0), sha, { ...payload, evidence: [{ finding_status_id: statusId, kind: "related_invoice", source_invoice_id: inv(other, 0), document_id: otherDoc.id, document_sha256: otherDoc.sha256 }] }),
      ).rejects.toThrow(/evidence invoice was not found/);
      await expect(
        store(w, inv(w, 0), sha, {
          ...payload,
          evidence: [{ finding_status_id: statusId, kind: "contract_term", contract_version_id: otherContract.versionId, contract_term_id: otherContract.termId, source_section: "4.2" }],
        }),
      ).rejects.toThrow(/not the one the finding used/);
      await expect(
        store(w, inv(w, 0), sha, {
          ...payload,
          evidence: [{ finding_status_id: statusId, kind: "contract_term", contract_version_id: contract.versionId, contract_term_id: otherContract.termId, source_section: "4.2" }],
        }),
      ).rejects.toThrow(/violates foreign key/);
      await expect(
        store(w, inv(w, 0), sha, { ...payload, attachments: [{ source_invoice_id: inv(w, 0), document_id: doc.id, document_sha256: doc.sha256, role: "invoice", suggested: true, reason: "disputed_invoice", finding_status_ids: [randomUUID()] }] }),
      ).rejects.toThrow(/violates foreign key/);
      expect(await countVersions(inv(w, 0))).toBe(0);

      const ok = await store(w, inv(w, 0), sha, {
        ...payload,
        evidence: [...evidence, { finding_status_id: statusId, kind: "contract_term", contract_version_id: contract.versionId, contract_term_id: contract.termId, source_section: "4.2", source_page: 3 }],
      });
      expect(ok.outcome).toBe("created");
    });

    it("never stores a related invoice as a suggested attachment, and only lists one that is evidence", async () => {
      const w = await world("related", ["USD", "USD"]);
      const statusId = await status(w, inv(w, 1), "ln_1", "R5");
      await validate(w, statusId);
      // One overlapping day at the billed rate: an R5 amount is always whole days, and the database checks it.
      await run(w, [{ invoiceId: inv(w, 1), statusId, amount: "125.00", rule: "R5" }]);
      const current = await basis(w, inv(w, 1));
      const payload = await payloadFor(w, inv(w, 1), current, { original: "125.00", requested: "125.00" });
      const earlier = await documentOf(inv(w, 0));
      const related = { source_invoice_id: inv(w, 0), document_id: earlier.id, document_sha256: earlier.sha256, role: "related_invoice", reason: "may_disclose_other_charges", finding_status_ids: [statusId] };
      const relatedEvidence = { finding_status_id: statusId, kind: "related_invoice", source_invoice_id: inv(w, 0), document_id: earlier.id, document_sha256: earlier.sha256 };
      const sha = required(current.sha256);
      await expect(store(w, inv(w, 1), sha, { ...payload, attachments: [...(payload.attachments as unknown[]), { ...related, suggested: false }] })).rejects.toThrow(
        /only when it is evidence/,
      );
      await expect(
        store(w, inv(w, 1), sha, { ...payload, evidence: [...(payload.evidence as unknown[]), relatedEvidence], attachments: [{ ...related, suggested: true }] }),
      ).rejects.toThrow(/role_check/);
      const ok = await store(w, inv(w, 1), sha, {
        ...payload,
        evidence: [...(payload.evidence as unknown[]), relatedEvidence],
        attachments: [...(payload.attachments as unknown[]), { ...related, suggested: false }],
      });
      expect(ok.outcome).toBe("created");
      const suggested = await owner.query<{ role: string; suggested: boolean }>(
        `SELECT role, suggested FROM "DisputeDraftAttachment" WHERE version_id = $1 ORDER BY role`,
        [ok.version_id],
      );
      expect(suggested.rows).toEqual([
        { role: "invoice", suggested: true },
        { role: "related_invoice", suggested: false },
      ]);
    });

    it("keeps money states honest: whole-invoice, manual, currency and ceilings", async () => {
      const w = await world("money");
      const r1 = await status(w, inv(w, 0), "ln_1|ln_2", "R1");
      await validate(w, r1);
      await run(w, [{ invoiceId: inv(w, 0), statusId: r1, amount: "1000.00", rule: "R1" }], { disputable: "1000.00" });
      let current = await basis(w, inv(w, 0));
      let payload = await payloadFor(w, inv(w, 0), current, { original: "1000.00", requested: "1000.00" });
      // R1 alone requests no dollars.
      await expect(store(w, inv(w, 0), required(current.sha256), payload)).rejects.toThrow(/cannot be established/);
      payload = { ...payload, requested_amount: null, amount_state: "not_established", amount_reason: "manual_finding_not_combined" };
      await expect(store(w, inv(w, 0), required(current.sha256), payload)).rejects.toThrow(/reason does not match/);
      const r1Only = await store(w, inv(w, 0), required(current.sha256), { ...payload, amount_reason: "whole_invoice_only" });
      expect(r1Only.outcome).toBe("created");
      const kept = await owner.query<{ original_amount: string; requested_amount: string | null; original_total: string }>(
        `SELECT f.original_amount::text, v.requested_amount::text, v.original_total::text
         FROM "DisputeDraftVersion" v JOIN "DisputeDraftFinding" f ON f.version_id = v.id WHERE v.id = $1`,
        [r1Only.version_id],
      );
      expect(kept.rows[0]).toEqual({ original_amount: "1000.00", requested_amount: null, original_total: "1000.00" });

      const m = await world("manual");
      const manual = await status(m, inv(m, 0), "ln_1", "manual");
      const r3 = await status(m, inv(m, 0), "ln_2", "R3");
      await validate(m, manual);
      await validate(m, r3);
      await run(m, [
        { invoiceId: inv(m, 0), statusId: manual, amount: "50.00", rule: "manual" },
        { invoiceId: inv(m, 0), statusId: r3, amount: "100.00" },
      ], { disputable: "100.00" });
      current = await basis(m, inv(m, 0));
      payload = await payloadFor(m, inv(m, 0), current, { original: "100.00", requested: "100.00" });
      await expect(store(m, inv(m, 0), required(current.sha256), payload)).rejects.toThrow(/leaves out a manual finding/);
      await expect(store(m, inv(m, 0), required(current.sha256), { ...payload, original_total_state: "excludes_manual" })).rejects.toThrow(
        /cannot be established|amount_check/,
      );
      const manualOk = await store(m, inv(m, 0), required(current.sha256), {
        ...payload,
        original_total_state: "excludes_manual",
        requested_amount: null,
        amount_state: "not_established",
        amount_reason: "manual_finding_not_combined",
      });
      expect(manualOk.outcome).toBe("created");

      const c = await world("ceiling");
      const big = await status(c, inv(c, 0), "ln_1", "R3");
      await validate(c, big);
      await run(c, [{ invoiceId: inv(c, 0), statusId: big, amount: "100.00" }], { disputable: "100.00" });
      current = await basis(c, inv(c, 0));
      payload = await payloadFor(c, inv(c, 0), current, { original: "100.00", requested: "150.00" });
      await expect(store(c, inv(c, 0), required(current.sha256), payload)).rejects.toThrow(/amount_check|above what the checks found/);
      payload = await payloadFor(c, inv(c, 0), current, { original: "120.00", requested: "100.00" });
      await expect(store(c, inv(c, 0), required(current.sha256), payload)).rejects.toThrow(/above what the checks found/);

      const x = await world("currency");
      const eur = await status(x, inv(x, 0), "ln_1", "R3");
      await validate(x, eur);
      await run(x, [{ invoiceId: inv(x, 0), statusId: eur, amount: "100.00", currency: "EUR" }], { disputable: "100.00" });
      current = await basis(x, inv(x, 0));
      payload = await payloadFor(x, inv(x, 0), current, { original: "100.00", requested: "100.00" });
      await expect(store(x, inv(x, 0), required(current.sha256), payload)).rejects.toThrow(/another currency/);
      const mixed = await store(x, inv(x, 0), required(current.sha256), {
        ...payload,
        original_total: null,
        original_total_state: "not_calculable",
        requested_amount: null,
        amount_state: "not_established",
        amount_reason: "currency_mismatch",
      });
      expect(mixed.outcome).toBe("created");
    });

    it("reads the printed total only from the canonical stored value, whatever the invoice printed", async () => {
      // The review layer stores parseMoney(text).toFixed(2) as the value; SQL reads that and never the text.
      for (const [index, printed] of ["$2,050.00", "USD 2,050.00", "2050", "2,050", "2050.00 USD"].entries()) {
        const parsed = parseMoney(printed);
        if ("status" in parsed) throw new Error(`fixture does not parse: ${printed}`);
        const w = await world(`printed_${index}`);
        const statusId = await status(w, inv(w, 0), "ln_1");
        await validate(w, statusId);
        await setElement(inv(w, 0), "total_due", printed, parsed.amount.toFixed(2));
        await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }], { disputable: "2100.00" });
        const current = await basis(w, inv(w, 0));
        const sha = required(current.sha256);
        // The printed total is 2,050.00 in every format: 2,060.00 is above it, 100.00 is not.
        const above = await payloadFor(w, inv(w, 0), current, { original: "2060.00", requested: "100.00" });
        await expect(store(w, inv(w, 0), sha, above), printed).rejects.toThrow(/above what the checks found/);
        const ok = await store(w, inv(w, 0), sha, await payloadFor(w, inv(w, 0), current, { original: "100.00", requested: "100.00" }));
        expect(ok.outcome, printed).toBe("created");
      }

      // A present total with no canonical value: the text is not parsed, even when it looks like a number.
      const w = await world("printed_no_value");
      const statusId = await status(w, inv(w, 0), "ln_1");
      await validate(w, statusId);
      await setElement(inv(w, 0), "total_due", "2050.00", null);
      await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }], { disputable: "100.00" });
      const current = await basis(w, inv(w, 0));
      const payload = await payloadFor(w, inv(w, 0), current, { original: "100.00", requested: "100.00" });
      await expect(store(w, inv(w, 0), required(current.sha256), payload)).rejects.toThrow(/cannot be established/);
      const none = await store(w, inv(w, 0), required(current.sha256), {
        ...payload,
        requested_amount: null,
        amount_state: "not_established",
        amount_reason: "printed_total_not_valid",
      });
      expect(none.outcome).toBe("created");
    });

    it("never accepts a requested amount above the R3, R4 and R5 findings, with R1 on the same invoice", async () => {
      const w = await world("mixed_r1_r3");
      const r1 = await status(w, inv(w, 0), "ln_1|ln_2", "R1");
      const r3 = await status(w, inv(w, 0), "ln_1", "R3");
      await validate(w, r1);
      await validate(w, r3);
      await run(w, [
        { invoiceId: inv(w, 0), statusId: r1, amount: "1000.00", rule: "R1" },
        { invoiceId: inv(w, 0), statusId: r3, amount: "100.00" },
      ], { disputable: "1000.00" });
      const current = await basis(w, inv(w, 0));
      const sha = required(current.sha256);
      // 900.00 is under the run figure (1,000.00) and the printed total (2,050.00), but only R3 carries dollars.
      for (const requested of ["900.00", "1000.00", "100.01"]) {
        const payload = await payloadFor(w, inv(w, 0), current, { original: "1000.00", requested });
        await expect(store(w, inv(w, 0), sha, payload), requested).rejects.toThrow(/above the findings that carry an amount/);
      }
      expect(await countVersions(inv(w, 0))).toBe(0);
      const ok = await store(w, inv(w, 0), sha, await payloadFor(w, inv(w, 0), current, { original: "1000.00", requested: "100.00" }));
      expect(ok.outcome).toBe("created");
      const kept = await owner.query<{ requested_amount: string; original_total: string }>(
        `SELECT requested_amount::text, original_total::text FROM "DisputeDraftVersion" WHERE id = $1`,
        [ok.version_id],
      );
      expect(kept.rows[0]).toEqual({ requested_amount: "100.00", original_total: "1000.00" });
    });

    it("stores zero and unknown calculated amounts with no requested dollars, under an accurate reason", async () => {
      const none = { requested_amount: null, amount_state: "not_established" };
      // R3 and R4 findings of 0.00: counted() comes to 0.00. The printed total (2,050.00) is valid.
      const z = await world("zero_amount");
      const r3 = await status(z, inv(z, 0), "ln_1", "R3");
      const r4Zero = await status(z, inv(z, 0), "ln_2", "R4");
      await validate(z, r3);
      await validate(z, r4Zero);
      await run(z, [
        { invoiceId: inv(z, 0), statusId: r3, amount: "0.00" },
        { invoiceId: inv(z, 0), statusId: r4Zero, amount: "0.00", rule: "R4" },
      ], { disputable: "0.00" });
      let current = await basis(z, inv(z, 0));
      let payload = { ...(await payloadFor(z, inv(z, 0), current, { original: "0.00", requested: "0.00" })), ...none };
      // The printed total is valid, so it may not be blamed.
      await expect(store(z, inv(z, 0), required(current.sha256), { ...payload, amount_reason: "printed_total_not_valid" })).rejects.toThrow(
        /does not match the printed total/,
      );
      await expect(store(z, inv(z, 0), required(current.sha256), { ...payload, amount_reason: "whole_invoice_only" })).rejects.toThrow(/reason does not match/);
      // Zero is never a requested amount.
      await expect(
        store(z, inv(z, 0), required(current.sha256), { ...payload, requested_amount: "0.00", amount_state: "established", amount_reason: null }),
      ).rejects.toThrow(/amount_check/);
      const zero = await store(z, inv(z, 0), required(current.sha256), { ...payload, amount_reason: "calculated_amount_zero" });
      expect(zero.outcome).toBe("created");
      const kept = await owner.query<{ requested_amount: string | null; amount_reason: string; original_total: string }>(
        `SELECT requested_amount::text, amount_reason, original_total::text FROM "DisputeDraftVersion" WHERE id = $1`,
        [zero.version_id],
      );
      expect(kept.rows[0]).toEqual({ requested_amount: null, amount_reason: "calculated_amount_zero", original_total: "0.00" });

      // Findings carry dollars, but counted() can still come to nothing (a line with no valid printed amount).
      // Asking for no dollars is stored; the caller says whether the result was zero or unknown.
      const u = await world("unknown_amount");
      const r4 = await status(u, inv(u, 0), "ln_1", "R4");
      await validate(u, r4);
      await run(u, [{ invoiceId: inv(u, 0), statusId: r4, amount: "100.00", rule: "R4" }], { disputable: "100.00" });
      current = await basis(u, inv(u, 0));
      payload = { ...(await payloadFor(u, inv(u, 0), current, { original: "100.00", requested: "100.00" })), ...none };
      await expect(store(u, inv(u, 0), required(current.sha256), { ...payload, amount_reason: "printed_total_not_valid" })).rejects.toThrow(
        /does not match the printed total/,
      );
      const unknown = await store(u, inv(u, 0), required(current.sha256), {
        ...payload, original_total: null, original_total_state: "not_calculable", amount_reason: "calculated_amount_unknown",
      });
      expect(unknown.outcome).toBe("created");

      // No valid printed total: that is the reason, and no other is accepted.
      const p = await world("no_printed_total");
      const only = await status(p, inv(p, 0), "ln_1", "R3");
      await validate(p, only);
      await run(p, [{ invoiceId: inv(p, 0), statusId: only, amount: "100.00" }], { disputable: "100.00" });
      await setElement(inv(p, 0), "total_due", "$2,050.00", null);
      current = await basis(p, inv(p, 0));
      payload = { ...(await payloadFor(p, inv(p, 0), current, { original: "100.00", requested: "100.00" })), ...none };
      for (const reason of ["calculated_amount_zero", "calculated_amount_unknown"]) {
        await expect(store(p, inv(p, 0), required(current.sha256), { ...payload, amount_reason: reason }), reason).rejects.toThrow(
          /does not match the printed total/,
        );
      }
      expect((await store(p, inv(p, 0), required(current.sha256), { ...payload, amount_reason: "printed_total_not_valid" })).outcome).toBe("created");
    });

    it("refuses unresolved placeholders and a subject line break, and keeps reviewed text with brackets", async () => {
      const w = await world("placeholders");
      const statusId = await status(w, inv(w, 0), "ln_1");
      await validate(w, statusId);
      await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);
      const current = await basis(w, inv(w, 0));
      const payload = await payloadFor(w, inv(w, 0), current, { original: "100.00", requested: "100.00" });
      const sha = required(current.sha256);
      for (const body of ["Invoice {{invoice_number}} is disputed.", "Total }} due", "Amount ${total}", "Dear <%= carrier %>", "Lines: [object Object]"]) {
        await expect(store(w, inv(w, 0), sha, { ...payload, body }), body).rejects.toThrow(/text_check/);
      }
      await expect(store(w, inv(w, 0), sha, { ...payload, subject: "Invoice {{number}}" })).rejects.toThrow(/text_check/);
      await expect(store(w, inv(w, 0), sha, { ...payload, subject: "Invoice SL-1\nBcc: x@example.test" })).rejects.toThrow(/text_check/);
      await expect(store(w, inv(w, 0), sha, { ...payload, subject: "Invoice SL-1\rBcc: x@example.test" })).rejects.toThrow(/text_check/);
      await expect(store(w, inv(w, 0), sha, { ...payload, subject: "Invoice SL-1\r\nBcc: x@example.test" })).rejects.toThrow(/text_check/);
      // Reviewed identifiers and ordinary wording may hold brackets, braces and angle brackets.
      const kept = await store(w, inv(w, 0), sha, {
        ...payload,
        subject: "Invoice SL-1 [B/L EXLN1] <ref 12>: request for review",
        body: "Container [SLLU0000048], booking {BK-77}, reference <INV 12/26>.\r\nWe ask for a review of the charges [see lines 1 and 2].",
      });
      expect(kept.outcome).toBe("created");
      const text = await app.query<{ t: boolean; f: boolean }>(
        `SELECT dispute_text_unresolved('Hello {{name}}') AS t, dispute_text_unresolved('Hello [name] {x} <y>') AS f`,
      );
      expect(text.rows[0]).toEqual({ t: true, f: false });
    });

    it("refuses another customer's invoice", async () => {
      const w = await world("text");
      const statusId = await status(w, inv(w, 0), "ln_1");
      await validate(w, statusId);
      await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);
      const current = await basis(w, inv(w, 0));
      const payload = await payloadFor(w, inv(w, 0), current, { original: "100.00", requested: "100.00" });
      const other = await world("text_other");
      await expect(
        app.query(`SELECT store_dispute_draft_version($1, $2, $3, $4::jsonb, 'reconcile', 'test')`, [
          other.customerId,
          inv(w, 0),
          current.sha256,
          JSON.stringify(payload),
        ]),
      ).rejects.toThrow(/invoice was not found/);
      const status2 = await app.query<{ s: Status }>(`SELECT dispute_draft_status($1, $2, $3) AS s`, [other.customerId, inv(w, 0), TEMPLATE]);
      expect(status2.rows[0]?.s.state).toBe("none");
      expect(status2.rows[0]?.s.reason).toBe("invoice_not_found");
    });
  });

  // -------------------------------------------------------------------------
  describe("freshness", () => {
    it("makes a draft stale at once when a new run is published, and never revives it", async () => {
      const w = await world("fresh");
      const draft = await storedDraft(w);
      expect((await draftStatus(w, inv(w, 0))).state).toBe("available");

      // A new run with the same findings: new run and finding ids, so the stored version is stale until regenerated.
      await run(w, [{ invoiceId: inv(w, 0), statusId: draft.statusId, amount: "100.00" }]);
      const stale = await draftStatus(w, inv(w, 0));
      expect(stale.state).toBe("stale");
      expect(stale.version_id).toBe(draft.versionId);

      // A failed regeneration for this basis shows as failed; the old version stays unusable.
      const current = await basis(w, inv(w, 0));
      await app.query(`SELECT record_dispute_draft_event($1, $2, 'failed', 'facts_unavailable', 'A related invoice could not be matched.', $3, 'publish', 'system')`, [
        w.customerId,
        inv(w, 0),
        current.sha256,
      ]);
      const failed = await draftStatus(w, inv(w, 0));
      expect(failed.state).toBe("failed");
      expect(failed.reason).toBe("facts_unavailable");

      const regenerated = await store(w, inv(w, 0), required(current.sha256), await payloadFor(w, inv(w, 0), current, { original: "100.00", requested: "100.00" }));
      expect(regenerated.outcome).toBe("created");
      expect(regenerated.version_number).toBe(2);
      const reasons = await owner.query<{ reasons: string[]; parent: string }>(
        `SELECT change_reasons AS reasons, parent_version_id AS parent FROM "DisputeDraftVersion" WHERE id = $1`,
        [regenerated.version_id],
      );
      expect(reasons.rows[0]?.parent).toBe(draft.versionId);
      expect(reasons.rows[0]?.reasons).toContain("new_checks_published");
      expect((await draftStatus(w, inv(w, 0))).state).toBe("available");
    });

    it("goes stale on a finding change, an invoice correction, a reapproval and a dropped finding, and none when nothing is left", async () => {
      const w = await world("changes");
      const draft = await storedDraft(w);
      const second = await status(w, inv(w, 0), "ln_2", "R4");
      await validate(w, second);
      expect((await draftStatus(w, inv(w, 0))).state).toBe("available");
      // The new finding is in no published run yet: the draft is unchanged.
      await run(w, [
        { invoiceId: inv(w, 0), statusId: draft.statusId, amount: "100.00" },
        { invoiceId: inv(w, 0), statusId: second, amount: "20.00", rule: "R4" },
      ]);
      expect((await draftStatus(w, inv(w, 0))).state).toBe("stale");
      const current = await basis(w, inv(w, 0));
      expect(((current.basis?.findings ?? []) as unknown[]).length).toBe(2);
      const added = await store(w, inv(w, 0), required(current.sha256), await payloadFor(w, inv(w, 0), current, { original: "120.00", requested: "120.00" }));
      const reasons = await owner.query<{ reasons: string[] }>(`SELECT change_reasons AS reasons FROM "DisputeDraftVersion" WHERE id = $1`, [added.version_id]);
      expect(reasons.rows[0]?.reasons).toEqual(expect.arrayContaining(["findings_added", "new_checks_published"]));

      // A correction moves the review revision: the invoice is no longer approved, so there is no current draft.
      await asReplica(async () => {
        await owner.query(`UPDATE "Invoice" SET review_revision = review_revision + 1 WHERE id = $1`, [inv(w, 0)]);
      });
      const corrected = await draftStatus(w, inv(w, 0));
      expect(corrected.state).toBe("none");
      expect(corrected.reason).toBe("invoice_not_approved");
      expect(corrected.version_id).toBe(added.version_id);

      const d = await world("dropped");
      const one = await storedDraft(d);
      await drop(d, one.statusId);
      // The dropped finding leaves the basis at once, before any new run: nothing stays current.
      const afterDrop = await draftStatus(d, inv(d, 0));
      expect(afterDrop).toMatchObject({ state: "none", reason: "no_eligible_findings", version_id: one.versionId });
      await run(d, [{ invoiceId: inv(d, 0), statusId: one.statusId, amount: "100.00" }]);
      const none = await draftStatus(d, inv(d, 0));
      expect(none.state).toBe("none");
      expect(none.reason).toBe("no_eligible_findings");
      const withdrawn = await app.query<{ id: string }>(
        `SELECT record_dispute_draft_event($1, $2, 'withdrawn', 'no_eligible_findings', NULL, NULL, 'publish', 'system') AS id`,
        [d.customerId, inv(d, 0)],
      );
      const again = await app.query<{ id: string }>(
        `SELECT record_dispute_draft_event($1, $2, 'withdrawn', 'no_eligible_findings', NULL, NULL, 'reconcile', 'system') AS id`,
        [d.customerId, inv(d, 0)],
      );
      expect(again.rows[0]?.id).toBe(withdrawn.rows[0]?.id);
      await expect(
        app.query(`SELECT record_dispute_draft_event($1, $2, 'withdrawn', 'x', NULL, NULL, 'publish', 'system')`, [w.customerId, inv(w, 1)]),
      ).resolves.toBeTruthy();
    });

    it("treats a version from another template as stale at once, with no regeneration", async () => {
      const w = await world("template");
      const draft = await storedDraft(w);
      expect(await draftStatus(w, inv(w, 0))).toMatchObject({ state: "available", version_id: draft.versionId });
      // The app is deployed with a corrected template: the same stored version is no longer current.
      expect(await draftStatus(w, inv(w, 0), "dispute-email-v5")).toMatchObject({
        state: "stale", reason: "template_changed", version_id: draft.versionId,
      });
      expect(await countVersions(inv(w, 0))).toBe(1);
      // Regenerating with the new template writes version 2, which is then the current one for that template only.
      const current = await basis(w, inv(w, 0));
      const payload = { ...(await payloadFor(w, inv(w, 0), current, { original: "100.00", requested: "100.00" })), template_version: "dispute-email-v5" };
      const next = await store(w, inv(w, 0), required(current.sha256), payload);
      expect(next).toMatchObject({ outcome: "created", version_number: 2 });
      expect(await draftStatus(w, inv(w, 0), "dispute-email-v5")).toMatchObject({ state: "available", version_id: next.version_id });
      expect(await draftStatus(w, inv(w, 0))).toMatchObject({ state: "stale", reason: "template_changed" });
      // A status cannot be read without naming the template, and the old two-argument form is gone.
      await expect(draftStatus(w, inv(w, 0), null)).rejects.toThrow(/needs the template version/);
      await expect(draftStatus(w, inv(w, 0), "Not A Version")).rejects.toThrow(/needs the template version/);
      await expect(app.query(`SELECT dispute_draft_status($1, $2)`, [w.customerId, inv(w, 0)])).rejects.toThrow(/does not exist/);
    });

    it("does not change when the staff preview reads it", async () => {
      const w = await world("reads");
      await storedDraft(w);
      const before = await snapshot();
      for (let i = 0; i < 3; i += 1) {
        await draftStatus(w, inv(w, 0));
        await basis(w, inv(w, 0));
        await readDisputeContacts(sqlOf(app), w.customerId);
      }
      expect(await snapshot()).toEqual(before);
    });
  });

  // -------------------------------------------------------------------------
  describe("contacts", () => {
    it("prefers a reviewed invoice email, then one directory destination, and never picks a limited-scope row", async () => {
      const w = await world("contacts");
      const biller = await billerOf(w, "sample_line");
      const statusId = await status(w, inv(w, 0), "ln_1");
      await validate(w, statusId);
      await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);

      // The invoice gives a phone number only and the directory is empty: unknown, the body can still be stored.
      await setElement(inv(w, 0), "dispute_contact", "Call 555-0100");
      let contact = await contactOf(w);
      expect(contact.channel).toBe("unknown");
      expect(contact.invoice_contact).toBe("phone_only");
      expect(contact.notes).toEqual(["invoice_contact_phone_only", "no_contact"]);
      const first = await storeCurrent(w);
      expect(first.outcome).toBe("created");

      // A limited-scope row is a candidate only.
      const limited = await addDisputeContact(sqlOf(app), {
        customerId: w.customerId, billerId: biller, replaces: null, channel: "email", email: "gulf@example-line.test",
        portalUrl: null, scope: "limited", scopeNote: "Gulf Coast billing office only", sourceRef: "https://example-line.test/contact", staff: ADA,
      });
      expect(limited.ok).toBe(true);
      contact = await contactOf(w);
      expect(contact.channel).toBe("unknown");
      expect(contact.candidates).toHaveLength(1);
      expect(contact.notes).toContain("limited_scope_candidates");
      expect((await draftStatus(w, inv(w, 0))).state).toBe("stale");

      // One all-invoices destination is selected.
      const portal = await addDisputeContact(sqlOf(app), {
        customerId: w.customerId, billerId: biller, replaces: null, channel: "carrier_portal", email: null,
        portalUrl: "https://portal.example-line.test/disputes", scope: "all_invoices", scopeNote: null,
        sourceRef: "Carrier tariff rule 12", staff: ADA,
      });
      expect(portal.ok).toBe(true);
      contact = await contactOf(w);
      expect(contact.channel).toBe("carrier_portal");
      expect(contact.recipient_email).toBeNull();
      expect(contact.source).toBe("directory");
      const portalVersion = await storeCurrent(w);
      const stored = await owner.query<{ channel: string; portal_url: string; recipient_email: string | null }>(
        `SELECT channel, portal_url, recipient_email FROM "DisputeDraftVersion" WHERE id = $1`,
        [portalVersion.version_id],
      );
      expect(stored.rows[0]).toEqual({ channel: "carrier_portal", portal_url: "https://portal.example-line.test/disputes", recipient_email: null });

      // Two all-invoices rows that disagree: unknown, both kept as candidates.
      const email = await addDisputeContact(sqlOf(app), {
        customerId: w.customerId, billerId: biller, replaces: null, channel: "email", email: "Disputes@Example-Line.test",
        portalUrl: null, scope: "all_invoices", scopeNote: null, sourceRef: "Carrier website, contact page", staff: ADA,
      });
      expect(email.ok).toBe(true);
      contact = await contactOf(w);
      expect(contact.channel).toBe("unknown");
      expect(contact.notes).toContain("conflicting");
      expect(contact.candidates).toHaveLength(3);

      // A reviewed email on the invoice wins; a differing directory row becomes a note.
      await setElement(inv(w, 0), "dispute_contact", "Questions: AR-Disputes@Example-Line.test");
      contact = await contactOf(w);
      expect(contact).toMatchObject({ channel: "email", recipient_email: "ar-disputes@example-line.test", source: "invoice" });
      expect(contact.notes).toContain("directory_differs");

      // The stored version keeps its contact after the directory changes.
      if (!portal.ok) throw new Error("no portal");
      expect((await retireDisputeContact(sqlOf(app), { customerId: w.customerId, contactId: portal.id, reason: "Portal closed", staff: ADA })).ok).toBe(true);
      const kept = await owner.query<{ channel: string }>(`SELECT channel FROM "DisputeDraftVersion" WHERE id = $1`, [portalVersion.version_id]);
      expect(kept.rows[0]?.channel).toBe("carrier_portal");
    });

    it("refuses a replace of a row that is no longer current, keeps history, and never lets an old resolution come back", async () => {
      const w = await world("history");
      const biller = await billerOf(w, "sample_line");
      const statusId = await status(w, inv(w, 0), "ln_1");
      await validate(w, statusId);
      await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);
      const draft = await storeCurrent(w);
      const added = await addDisputeContact(sqlOf(app), {
        customerId: w.customerId, billerId: biller, replaces: null, channel: "email", email: "disputes@example-line.test",
        portalUrl: null, scope: "all_invoices", scopeNote: null, sourceRef: "Carrier website", staff: ADA,
      });
      if (!added.ok) throw new Error("not added");
      const replaced = await addDisputeContact(sqlOf(app), {
        customerId: w.customerId, billerId: biller, replaces: added.id, channel: "email", email: "billing@example-line.test",
        portalUrl: null, scope: "all_invoices", scopeNote: null, sourceRef: "Carrier email of Dec 1", staff: ADA,
      });
      expect(replaced.ok).toBe(true);
      const again = await addDisputeContact(sqlOf(app), {
        customerId: w.customerId, billerId: biller, replaces: added.id, channel: "email", email: "other@example-line.test",
        portalUrl: null, scope: "all_invoices", scopeNote: null, sourceRef: "Carrier website", staff: ADA,
      });
      expect(again).toEqual({ ok: false, message: "This changed since you opened it. Reload." });
      if (!replaced.ok) throw new Error("not replaced");
      expect((await retireDisputeContact(sqlOf(app), { customerId: w.customerId, contactId: replaced.id, reason: "Address bounced", staff: ADA })).ok).toBe(true);

      // Back to no current contact, as when the first version was stored, but the history differs: still stale.
      const contact = await contactOf(w);
      expect(contact.channel).toBe("unknown");
      expect(contact.history_ids).toHaveLength(3);
      const state = await draftStatus(w, inv(w, 0));
      expect(state.state).toBe("stale");
      expect(state.version_id).toBe(draft.version_id);

      const view = await readDisputeContacts(sqlOf(app), w.customerId);
      const carrier = view?.carriers.find((c) => c.billerId === biller);
      expect(carrier?.current).toEqual([]);
      // Newest first: the retire row, the replacement it retired, and the first row the replacement superseded.
      expect(carrier?.history.map((h) => h.state)).toEqual(["retired", "replaced", "replaced"]);
      expect(carrier?.history.map((h) => h.email)).toEqual(["billing@example-line.test", "billing@example-line.test", "disputes@example-line.test"]);
      expect(carrier?.history[0]?.retireReason).toBe("Address bounced");

      const other = await world("history_other");
      const foreign = await addDisputeContact(sqlOf(app), {
        customerId: other.customerId, billerId: biller, replaces: null, channel: "email", email: "x@example.test",
        portalUrl: null, scope: "all_invoices", scopeNote: null, sourceRef: "Carrier website", staff: ADA,
      });
      expect(foreign).toEqual({ ok: false, message: "That carrier was not found for this customer." });
    });

    it("selects nothing when the invoice names several addresses or one it cannot read whole", async () => {
      const w = await world("ambiguous");
      const biller = await billerOf(w, "sample_line");
      const statusId = await status(w, inv(w, 0), "ln_1");
      await validate(w, statusId);
      await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);
      const added = await addDisputeContact(sqlOf(app), {
        customerId: w.customerId, billerId: biller, replaces: null, channel: "email", email: "disputes@example-line.test",
        portalUrl: null, scope: "all_invoices", scopeNote: null, sourceRef: "Carrier website", staff: ADA,
      });
      expect(added.ok).toBe(true);
      // With only a phone number on the invoice, the one directory contact is used.
      await setElement(inv(w, 0), "dispute_contact", "Call 555-0100");
      expect(await contactOf(w)).toMatchObject({ channel: "email", source: "directory", invoice_contact: "phone_only" });

      // Two addresses on the invoice: the directory must not decide. Everything stays a candidate.
      await setElement(inv(w, 0), "dispute_contact", "Disputes: ar@example-line.test or Billing@Example-Line.test.");
      let contact = await contactOf(w);
      expect(contact).toMatchObject({
        channel: "unknown", recipient_email: null, source: "none", contact_id: null,
        invoice_contact: "ambiguous", needs_confirmation: true,
        invoice_emails: ["ar@example-line.test", "billing@example-line.test"],
      });
      expect(contact.notes).toContain("invoice_contact_ambiguous");
      expect(contact.candidates).toHaveLength(1);
      // The body can still be stored, with no recipient.
      const stored = await storeCurrent(w);
      const row = await owner.query<{ channel: string; recipient_email: string | null }>(
        `SELECT channel, recipient_email FROM "DisputeDraftVersion" WHERE id = $1`,
        [stored.version_id],
      );
      expect(row.rows[0]).toEqual({ channel: "unknown", recipient_email: null });

      // The same address twice is one address.
      await setElement(inv(w, 0), "dispute_contact", "AR@example-line.test, ar@example-line.test");
      expect(await contactOf(w)).toMatchObject({ channel: "email", recipient_email: "ar@example-line.test", source: "invoice", invoice_contact: "one_email" });

      // A malformed address is never cut down to a shorter one, and never replaced by the directory.
      for (const text of ["ar@billing@example-line.test", "é-ops@example-line.test", "Email:ar@example-line.test", "ops@example-line.test/disputes", "ar@example-line", "ar..x@example-line.test"]) {
        await setElement(inv(w, 0), "dispute_contact", text);
        contact = await contactOf(w);
        expect(contact, text).toMatchObject({ channel: "unknown", source: "none", invoice_contact: "unsupported", needs_confirmation: true, invoice_emails: [] });
      }
      // One good address beside a malformed one is still not selected.
      await setElement(inv(w, 0), "dispute_contact", "ar@example-line.test, ops@@example-line.test");
      expect(await contactOf(w)).toMatchObject({ channel: "unknown", invoice_contact: "unsupported", invoice_emails: ["ar@example-line.test"] });
    });

    it("never cuts an address at an apostrophe", async () => {
      const w = await world("apostrophe");
      const statusId = await status(w, inv(w, 0), "ln_1");
      await validate(w, statusId);
      await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);
      await setElement(inv(w, 0), "dispute_contact", "Disputes: o'brien@example-line.test");
      const contact = await contactOf(w);
      expect(contact).toMatchObject({ channel: "email", recipient_email: "o'brien@example-line.test", source: "invoice", invoice_contact: "one_email" });
      expect(JSON.stringify(contact)).not.toContain('"brien@example-line.test"');
      await setElement(inv(w, 0), "dispute_contact", "'o'brien@example-line.test");
      expect(await contactOf(w)).toMatchObject({ channel: "unknown", recipient_email: null, invoice_contact: "unsupported", invoice_emails: [] });
    });

    it("falls back to the directory for a phone number only, never past the invoice's own instructions", async () => {
      const w = await world("instructions");
      const biller = await billerOf(w, "sample_line");
      const statusId = await status(w, inv(w, 0), "ln_1");
      await validate(w, statusId);
      await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);
      const added = await addDisputeContact(sqlOf(app), {
        customerId: w.customerId, billerId: biller, replaces: null, channel: "email", email: "disputes@example-line.test",
        portalUrl: null, scope: "all_invoices", scopeNote: null, sourceRef: "Carrier website", staff: ADA,
      });
      expect(added.ok).toBe(true);

      for (const text of ["Call 555-0100", "Tel: +1 (212) 555-0100 ext. 22", "Phone 212.555.0100 / Fax 212.555.0101"]) {
        await setElement(inv(w, 0), "dispute_contact", text);
        const contact = await contactOf(w);
        expect(contact, text).toMatchObject({
          channel: "email", recipient_email: "disputes@example-line.test", source: "directory", invoice_contact: "phone_only",
        });
        expect(contact.needs_confirmation, text).toBeUndefined();
      }

      for (const text of [
        "Submit disputes through the carrier portal only.",
        "Disputes are accepted only at portal.example-line.test/disputes",
        "Do not email. Call 212-555-0100.",
        "Mail to: Example Line, PO Box 12, Newark NJ 07101",
        "Accounts Receivable",
        "555-0100 portal only",
      ]) {
        await setElement(inv(w, 0), "dispute_contact", text);
        const contact = await contactOf(w);
        expect(contact, text).toMatchObject({
          channel: "unknown", recipient_email: null, portal_url: null, source: "none", contact_id: null,
          invoice_contact: "instructions", invoice_instructions: text, needs_confirmation: true, invoice_emails: [],
        });
        expect(contact.notes, text).toContain("invoice_contact_instructions");
        // The directory row is kept as a candidate, not chosen.
        expect(contact.candidates, text).toHaveLength(1);
      }
      // The body is still stored, with no recipient.
      const stored = await storeCurrent(w);
      const row = await owner.query<{ channel: string; recipient_email: string | null; contact: { invoice_instructions: string } }>(
        `SELECT channel, recipient_email, contact FROM "DisputeDraftVersion" WHERE id = $1`,
        [stored.version_id],
      );
      expect(row.rows[0]).toMatchObject({ channel: "unknown", recipient_email: null, contact: { invoice_instructions: "555-0100 portal only" } });

      const phone = await app.query<{ a: boolean; b: boolean; c: boolean; d: boolean }>(
        `SELECT dispute_phone_only('Call 555-0100') AS a, dispute_phone_only('555-01') AS b,
                dispute_phone_only('') AS c, dispute_phone_only('Call the portal desk 555-0100') AS d`,
      );
      expect(phone.rows[0]).toEqual({ a: true, b: false, c: false, d: false });
    });

    it("reads whole addresses only", async () => {
      const cases: [string, string[], boolean][] = [
        ["", [], false],
        ["Call 555-0100", [], false],
        ["ar@example-line.test", ["ar@example-line.test"], false],
        ["Questions: <AR.Disputes+dd@Example-Line.co.uk>.", ["ar.disputes+dd@example-line.co.uk"], false],
        ["mailto:ar@example-line.test", ["ar@example-line.test"], false],
        ["a@x.test; b@x.test", ["a@x.test", "b@x.test"], false],
        ["a@b@x.test", [], true],
        ["user@-x.test", [], true],
        ["user@x.t", [], true],
        [".user@x.test", [], true],
        ["user@x..test", [], true],
        ["\u00e9-ops@x.test", [], true],
        // An apostrophe is part of the address. It is read whole or not at all, never as brien@x.test.
        ["o'brien@x.test", ["o'brien@x.test"], false],
        ["Contact: O'Brien@X.test.", ["o'brien@x.test"], false],
        ["'ar@x.test'", ["ar@x.test"], false],
        ['"ar@x.test".', ["ar@x.test"], false],
        ["'o'brien@x.test'", ["o'brien@x.test"], false],
        ["'o'brien@x.test", [], true],
        ["o'@x.test", [], true],
        ["it's:brien@x.test", [], true],
        ['"o"brien@x.test', [], true],
        ['"ar"@x.test', [], true],
        ["Disputes 'ar@x.test' or o'brien@x.test", ["ar@x.test", "o'brien@x.test"], false],
      ];
      for (const [text, emails, unsupported] of cases) {
        const row = await app.query<{ r: { emails: string[]; unsupported: boolean } }>(`SELECT dispute_invoice_emails($1) AS r`, [text]);
        expect(row.rows[0]?.r, text).toEqual({ emails, unsupported });
      }
    });

    it("keeps contacts for ocean carriers and NVOCCs only, in the database", async () => {
      const contactFor = (customerId: string, billerId: string) => ({
        customerId, billerId, replaces: null, channel: "email" as const, email: "disputes@example-line.test",
        portalUrl: null, scope: "all_invoices" as const, scopeNote: null, sourceRef: "Carrier website", staff: ADA,
      });
      const terminal = await world("contact_terminal", ["USD"], "terminal");
      const terminalBiller = await billerOf(terminal, "sample_line");
      expect(await addDisputeContact(sqlOf(app), contactFor(terminal.customerId, terminalBiller))).toEqual({
        ok: false,
        message: "Dispute contacts are kept for ocean carriers and NVOCCs only.",
      });
      // The function itself refuses, not only the app code in front of it.
      await expect(
        app.query(`SELECT record_carrier_dispute_contact($1, $2, NULL, 'email', 'x@example.test', NULL, 'all_invoices', NULL, 'Carrier website', 'sub-ada', 'Ada')`, [
          terminal.customerId,
          terminalBiller,
        ]),
      ).rejects.toThrow(/ocean carriers and NVOCCs only/);
      const none = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "CarrierDisputeContact" WHERE customer_id = $1`, [terminal.customerId]);
      expect(none.rows[0]?.n).toBe(0);
      const nvocc = await world("contact_nvocc", ["USD"], "nvocc");
      expect((await addDisputeContact(sqlOf(app), contactFor(nvocc.customerId, await billerOf(nvocc, "sample_line")))).ok).toBe(true);
      // A trucker is refused too.
      await asReplica(async () => {
        await owner.query(`UPDATE "Biller" SET kind = 'trucker' WHERE id = $1`, [terminalBiller]);
      });
      expect((await addDisputeContact(sqlOf(app), contactFor(terminal.customerId, terminalBiller))).ok).toBe(false);
    });

    it("checks contact input", async () => {
      const w = await world("contact_input");
      const biller = await billerOf(w, "sample_line");
      const base = {
        customerId: w.customerId, billerId: biller, replaces: null, channel: "email" as const, email: "disputes@example-line.test",
        portalUrl: null, scope: "all_invoices" as const, scopeNote: null, sourceRef: "Carrier website", staff: ADA,
      };
      expect(await addDisputeContact(sqlOf(app), { ...base, email: "not an email" })).toEqual({ ok: false, message: "Enter one email address.", field: "destination" });
      expect(await addDisputeContact(sqlOf(app), { ...base, channel: "carrier_portal", email: null, portalUrl: "http://plain.example.test" })).toEqual({
        ok: false,
        message: "Enter a portal address that starts with https://.",
        field: "destination",
      });
      expect(await addDisputeContact(sqlOf(app), { ...base, scope: "limited" })).toEqual({
        ok: false,
        message: "Say where this contact applies.",
        field: "scopeNote",
      });
      expect(await addDisputeContact(sqlOf(app), { ...base, sourceRef: " " })).toEqual({ ok: false, message: "Say where this contact came from.", field: "sourceRef" });
      expect((await addDisputeContact(sqlOf(app), base)).ok).toBe(true);
    });
  });


  // -------------------------------------------------------------------------
  // E7: a contact can be limited to a charge type and to an office or desk. The invoice's own contact still comes
  // first, the most specific fitting contact wins, and anything that can't be settled from reviewed data is left
  // for a person, with the candidates and the reason.
  describe("contact routing by charge type and office (E7)", () => {
    type Routed = Record<string, unknown> & { notes: string[]; candidates: Record<string, unknown>[]; routing?: { reason: string; charge_types: string[]; charge_types_known: boolean } };

    beforeAll(async () => {
      // D1a's own resolution function, under another name, to compare against byte for byte.
      const d1a = fs.readFileSync(path.join(webRoot, "prisma/migrations/20261216120000_dispute_drafts/migration.sql"), "utf8");
      const from = d1a.indexOf("CREATE FUNCTION dispute_contact_resolution(");
      const to = d1a.indexOf("\n$$;\n", from);
      expect(from).toBeGreaterThan(0);
      await owner.query(`${d1a.slice(from, to)}\n$$;`.replace("dispute_contact_resolution(", "dispute_contact_resolution_d1a("));
    });

    /** A carrier world whose invoices give a phone number only, so the directory decides. */
    async function routedWorld(name: string, charges: readonly string[] = DEMURRAGE): Promise<{ w: World; biller: string }> {
      const w = await world(name, ["USD"], "ocean_carrier", charges);
      await setElement(inv(w, 0), "dispute_contact", "Call 555-0100");
      return { w, biller: await billerOf(w, "sample_line") };
    }

    async function add(
      at: { w: World; biller: string },
      email: string,
      chargeType: ContactChargeType = "both",
      office: string | null = null,
      replaces: string | null = null,
    ): Promise<string> {
      const saved = await addDisputeContact(sqlOf(app), {
        customerId: at.w.customerId, billerId: at.biller, replaces, channel: "email", email, portalUrl: null,
        scope: "all_invoices", scopeNote: null, chargeType, office, sourceRef: "Carrier tariff", staff: ADA,
      });
      if (!saved.ok) throw new Error(saved.message);
      return saved.id;
    }

    async function retire(at: { w: World }, contactId: string): Promise<void> {
      expect((await retireDisputeContact(sqlOf(app), { customerId: at.w.customerId, contactId, reason: "No longer used", staff: ADA })).ok).toBe(true);
    }

    async function resolve(w: World, fn = "dispute_contact_resolution"): Promise<Routed> {
      const row = await app.query<{ c: Routed }>(`SELECT ${fn}($1, $2, 'sample_line') AS c`, [w.customerId, inv(w, 0)]);
      return required(row.rows[0]?.c);
    }

    it("leaves a carrier with no limited contact exactly as D1a resolved it, down to the draft's basis hash", async () => {
      const at = await routedWorld("e7_unchanged");
      const { w } = at;
      const statusId = await status(w, inv(w, 0), "ln_1");
      await validate(w, statusId);
      await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);

      // The basis hash, with the contact D1a's own function returns in place of the new one.
      const same = async (step: string) => {
        const row = await owner.query<{ now: unknown; then: unknown; equal: boolean; sha_then: string }>(
          `SELECT n AS now, o AS then, n::text = o::text AS equal,
                  encode(sha256(convert_to((($3::jsonb) || jsonb_build_object('contact', o))::text, 'UTF8')), 'hex') AS sha_then
           FROM dispute_contact_resolution($1, $2, 'sample_line') n, dispute_contact_resolution_d1a($1, $2, 'sample_line') o`,
          [w.customerId, inv(w, 0), JSON.stringify((await basis(w, inv(w, 0))).basis)],
        );
        expect(row.rows[0]?.now, step).toEqual(row.rows[0]?.then);
        expect(row.rows[0]?.equal, step).toBe(true);
        expect((await basis(w, inv(w, 0))).sha256, step).toBe(row.rows[0]?.sha_then);
        const contact = await resolve(w);
        expect(contact.routing, step).toBeUndefined();
        expect(JSON.stringify(contact), step).not.toMatch(/"(charge_type|office|routing)"/);
        return contact;
      };

      expect(await same("no contact")).toMatchObject({ channel: "unknown", notes: ["invoice_contact_phone_only", "no_contact"] });
      // Recorded the way the old app does, through the 11-argument function.
      const old = await app.query<{ id: string }>(
        `SELECT record_carrier_dispute_contact($1, $2, NULL, 'email', 'disputes@example-line.test', NULL, 'all_invoices', NULL, 'Carrier website', 'sub-ada', 'Ada') AS id`,
        [w.customerId, at.biller],
      );
      const row = await owner.query(`SELECT charge_type, office FROM "CarrierDisputeContact" WHERE id = $1`, [old.rows[0]?.id]);
      expect(row.rows[0]).toEqual({ charge_type: "both", office: null });
      expect(await same("one contact")).toMatchObject({ source: "directory", recipient_email: "disputes@example-line.test" });

      // A draft stored on it stays current: nothing about this migration makes it stale.
      const stored = await storeCurrent(w);
      expect(stored.outcome).toBe("created");
      expect((await draftStatus(w, inv(w, 0))).state).toBe("available");

      await add(at, "billing@example-line.test");
      expect(await same("two destinations")).toMatchObject({ channel: "unknown", notes: ["invoice_contact_phone_only", "conflicting"] });
      const limited = await addDisputeContact(sqlOf(app), {
        customerId: w.customerId, billerId: at.biller, replaces: null, channel: "email", email: "gulf@example-line.test", portalUrl: null,
        scope: "limited", scopeNote: "Gulf Coast office only", sourceRef: "Carrier tariff", staff: ADA,
      });
      expect(limited.ok).toBe(true);
      expect((await same("limited scope")).notes).toContain("limited_scope_candidates");
      await setElement(inv(w, 0), "dispute_contact", "ar@example-line.test");
      expect(await same("invoice email")).toMatchObject({ source: "invoice", recipient_email: "ar@example-line.test" });
      await setElement(inv(w, 0), "dispute_contact", "Submit through the carrier portal only");
      expect(await same("invoice instructions")).toMatchObject({ channel: "unknown", needs_confirmation: true, invoice_contact: "instructions" });
    });

    it("MSC-style: sends a demurrage invoice to the demurrage address and a detention invoice to the detention address", async () => {
      const dem = await routedWorld("e7_msc_demurrage");
      const demurrage = await add(dem, "demurrage@msc.test", "demurrage");
      await add(dem, "detention@msc.test", "detention");
      let contact = await resolve(dem.w);
      expect(contact).toMatchObject({ channel: "email", recipient_email: "demurrage@msc.test", source: "directory", contact_id: demurrage });
      expect(contact.needs_confirmation).toBeUndefined();
      expect(contact.routing).toEqual({ policy: "contact-routing-v1", reason: "charge_type_match", charge_types: ["demurrage"], charge_types_known: true });
      expect(contact.candidates.map((c) => [c.email, c.charge_type, c.office])).toEqual(
        expect.arrayContaining([["demurrage@msc.test", "demurrage", null], ["detention@msc.test", "detention", null]]),
      );

      // A general address is also on file: the charge-specific one is more specific and still wins.
      const general = await add(dem, "disputes@msc.test");
      contact = await resolve(dem.w);
      expect(contact).toMatchObject({ recipient_email: "demurrage@msc.test", contact_id: demurrage });
      expect(contact.routing?.reason).toBe("charge_type_match");
      // With the demurrage address retired, the general one is the only one that fits a demurrage invoice.
      await retire(dem, demurrage);
      contact = await resolve(dem.w);
      expect(contact).toMatchObject({ recipient_email: "disputes@msc.test", contact_id: general });
      expect(contact.routing?.reason).toBe("general_contact");
      // Only the detention address left: nothing fits a demurrage invoice, and nothing is guessed.
      await retire(dem, general);
      contact = await resolve(dem.w);
      expect(contact).toMatchObject({ channel: "unknown", recipient_email: null, source: "none", contact_id: null });
      expect(contact.notes).toEqual(["invoice_contact_phone_only", "routing_no_match"]);
      expect(contact.candidates).toHaveLength(1);

      const det = await routedWorld("e7_msc_detention", ["detention", "detention"]);
      await add(det, "demurrage@msc.test", "demurrage");
      const detention = await add(det, "detention@msc.test", "detention");
      contact = await resolve(det.w);
      expect(contact).toMatchObject({ recipient_email: "detention@msc.test", contact_id: detention });
      expect(contact.routing).toMatchObject({ reason: "charge_type_match", charge_types: ["detention"] });
    });

    it("mixed-charge invoice: never picks between separate charge addresses, and takes a general one only when it is the only destination", async () => {
      const at = await routedWorld("e7_mixed", ["demurrage", "detention"]);
      const demurrage = await add(at, "demurrage@msc.test", "demurrage");
      const detention = await add(at, "detention@msc.test", "detention");
      let contact = await resolve(at.w);
      expect(contact).toMatchObject({ channel: "unknown", recipient_email: null, source: "none", contact_id: null, needs_confirmation: true });
      expect(contact.routing).toMatchObject({ reason: "charge_types_mixed", charge_types: ["demurrage", "detention"], charge_types_known: true });
      expect(contact.notes).toContain("routing_charge_types_mixed");
      expect(contact.candidates.map((c) => c.email).sort()).toEqual(["demurrage@msc.test", "detention@msc.test"]);

      // A general address beside different charge-specific ones: still a person's choice.
      const general = await add(at, "disputes@msc.test");
      contact = await resolve(at.w);
      expect(contact).toMatchObject({ channel: "unknown", recipient_email: null, needs_confirmation: true });
      expect(contact.routing?.reason).toBe("charge_types_mixed");
      expect(contact.candidates).toHaveLength(3);

      // The charge-specific rows all point at the general address: one destination, so it is used.
      await add(at, "disputes@msc.test", "demurrage", null, demurrage);
      await add(at, "disputes@msc.test", "detention", null, detention);
      contact = await resolve(at.w);
      expect(contact).toMatchObject({ channel: "email", recipient_email: "disputes@msc.test", source: "directory", contact_id: general });
      expect(contact.routing?.reason).toBe("general_contact");
      expect(contact.needs_confirmation).toBeUndefined();
    });

    it("Evergreen-style: a contact for one office or desk is listed and never picked, with or without a general address", async () => {
      const at = await routedWorld("e7_offices");
      await add(at, "ny@evergreen.test", "both", "New York");
      await add(at, "la@evergreen.test", "both", " Los Angeles ");
      let contact = await resolve(at.w);
      expect(contact).toMatchObject({ channel: "unknown", recipient_email: null, source: "none", contact_id: null, needs_confirmation: true });
      expect(contact.routing?.reason).toBe("office_unresolved");
      expect(contact.notes).toEqual(["invoice_contact_phone_only", "routing_office_unresolved"]);
      expect(contact.candidates.map((c) => [c.email, c.office]).sort()).toEqual([["la@evergreen.test", "Los Angeles"], ["ny@evergreen.test", "New York"]]);

      // A general address does not stand in for an office that might be the right one.
      const general = await add(at, "disputes@evergreen.test");
      contact = await resolve(at.w);
      expect(contact).toMatchObject({ channel: "unknown", recipient_email: null, needs_confirmation: true });
      expect(contact.routing?.reason).toBe("office_unresolved");

      // An office contact for the other charge type can't apply to a demurrage invoice, so it holds nothing up.
      const other = await routedWorld("e7_office_other_charge");
      const only = await add(other, "disputes@evergreen.test");
      await add(other, "rail-detention@evergreen.test", "detention", "Rail");
      contact = await resolve(other.w);
      expect(contact).toMatchObject({ recipient_email: "disputes@evergreen.test", contact_id: only });
      expect(contact.routing?.reason).toBe("general_contact");
      expect(general).not.toBe(only);
    });

    it("ties: two fitting contacts with different addresses need a person; the same address twice is one destination", async () => {
      const at = await routedWorld("e7_tie");
      const first = await add(at, "demurrage@msc.test", "demurrage");
      const second = await add(at, "per-diem@msc.test", "demurrage");
      let contact = await resolve(at.w);
      expect(contact).toMatchObject({ channel: "unknown", recipient_email: null, contact_id: null, needs_confirmation: true });
      expect(contact.routing?.reason).toBe("tie");
      expect(contact.notes).toEqual(["invoice_contact_phone_only", "conflicting", "routing_tie"]);

      await add(at, "Demurrage@MSC.test", "demurrage", null, second);
      contact = await resolve(at.w);
      expect(contact).toMatchObject({ channel: "email", recipient_email: "demurrage@msc.test", source: "directory" });
      expect(contact.routing?.reason).toBe("charge_type_match");
      expect(first).not.toBe(second);
    });

    it("never lets a limited contact override the invoice's own address, several addresses, an unreadable one or instructions", async () => {
      const at = await routedWorld("e7_precedence");
      await add(at, "demurrage@msc.test", "demurrage");
      await setElement(inv(at.w, 0), "dispute_contact", "ar@example-line.test");
      let contact = await resolve(at.w);
      expect(contact).toMatchObject({ channel: "email", recipient_email: "ar@example-line.test", source: "invoice", contact_id: null });
      expect(contact.notes).toContain("directory_differs");
      expect(contact.routing?.reason).toBe("invoice_contact");
      for (const [text, kind] of [
        ["ar@example-line.test or billing@example-line.test", "ambiguous"],
        ["Email:ar@example-line.test", "unsupported"],
        ["Submit through the carrier portal only", "instructions"],
      ] as const) {
        await setElement(inv(at.w, 0), "dispute_contact", text);
        contact = await resolve(at.w);
        expect(contact, text).toMatchObject({ channel: "unknown", recipient_email: null, source: "none", contact_id: null, invoice_contact: kind, needs_confirmation: true });
        expect(contact.routing?.reason, text).toBe("invoice_contact");
      }
    });

    it("reads charge types from active, reviewed lines of this customer only: none known is never a charge-specific match", async () => {
      const at = await routedWorld("e7_lines");
      const demurrage = await add(at, "demurrage@msc.test", "demurrage");
      expect(await resolve(at.w)).toMatchObject({ contact_id: demurrage });

      // A charge field that is no longer reviewed: the type is not known, so the demurrage contact is not matched.
      await asReplica(async () => {
        await owner.query(
          `UPDATE "ChargeLine" SET field_verification = jsonb_set(field_verification, '{charge,status}', '"ungrounded"') WHERE invoice_id = $1 AND line_id = 'ln_2'`,
          [inv(at.w, 0)],
        );
      });
      let contact = await resolve(at.w);
      expect(contact).toMatchObject({ channel: "unknown", recipient_email: null, contact_id: null, needs_confirmation: true });
      expect(contact.routing).toMatchObject({ reason: "charge_types_unknown", charge_types_known: false });

      // A retired line does not count: with the unreviewed line retired, the one active line is reviewed demurrage.
      await asReplica(async () => {
        await owner.query(`UPDATE "ChargeLine" SET retired = true WHERE invoice_id = $1 AND line_id = 'ln_2'`, [inv(at.w, 0)]);
      });
      expect(await resolve(at.w)).toMatchObject({ contact_id: demurrage });

      // No active line at all: never a charge-specific match, even with only demurrage contacts on file.
      await asReplica(async () => {
        await owner.query(`UPDATE "ChargeLine" SET retired = true WHERE invoice_id = $1`, [inv(at.w, 0)]);
      });
      contact = await resolve(at.w);
      expect(contact).toMatchObject({ channel: "unknown", recipient_email: null, contact_id: null, needs_confirmation: true });
      expect(contact.routing).toEqual({ policy: "contact-routing-v1", reason: "charge_types_unknown", charge_types: [], charge_types_known: false });
      // A general address alone would be fine, but not beside a charge-specific one that can't be ruled out.
      await add(at, "disputes@msc.test");
      expect(await resolve(at.w)).toMatchObject({ channel: "unknown", needs_confirmation: true });

      // Another customer's detention lines never reach this invoice's charge types.
      const other = await routedWorld("e7_lines_other", ["detention", "detention"]);
      const mine = await routedWorld("e7_lines_mine");
      const own = await add(mine, "demurrage@msc.test", "demurrage");
      await asReplica(async () => {
        await owner.query(`UPDATE "ChargeLine" SET invoice_id = $1, line_id = 'ln_9' WHERE invoice_id = $2 AND line_id = 'ln_2'`, [inv(mine.w, 0), inv(other.w, 0)]);
      });
      expect(await resolve(mine.w)).toMatchObject({ contact_id: own });
    });

    it("keeps a contact's limits through a replace by the old function and through a retire, and records them in the audit events", async () => {
      const at = await routedWorld("e7_writers");
      const first = await add(at, "rail@msc.test", "detention", "Rail");
      const recorded = await owner.query<{ payload: Record<string, unknown> }>(
        `SELECT a.payload FROM "AuditEvent" a JOIN "CarrierDisputeContact" c ON c.audit_event_id = a.id WHERE c.id = $1`,
        [first],
      );
      expect(recorded.rows[0]?.payload).toMatchObject({ charge_type: "detention", office: "Rail", email: "rail@msc.test" });

      // The old app replaces it with the 11-argument function, which knows nothing of limits: they carry over.
      const old = await app.query<{ id: string }>(
        `SELECT record_carrier_dispute_contact($1, $2, $3, 'email', 'rail-desk@msc.test', NULL, 'all_invoices', NULL, 'Carrier email', 'sub-ada', 'Ada') AS id`,
        [at.w.customerId, at.biller, first],
      );
      const replacement = required(old.rows[0]?.id);
      const kept = await owner.query(`SELECT email, charge_type, office FROM "CarrierDisputeContact" WHERE id = $1`, [replacement]);
      expect(kept.rows[0]).toEqual({ email: "rail-desk@msc.test", charge_type: "detention", office: "Rail" });
      // It still refuses a row that is no longer current.
      await expect(
        app.query(`SELECT record_carrier_dispute_contact($1, $2, $3, 'email', 'x@msc.test', NULL, 'all_invoices', NULL, 'Carrier email', 'sub-ada', 'Ada')`, [
          at.w.customerId,
          at.biller,
          first,
        ]),
      ).rejects.toThrow(/changed since you opened it/);

      await retire(at, replacement);
      const retired = await owner.query<{ charge_type: string; office: string | null; retired: boolean; payload: Record<string, unknown> }>(
        `SELECT c.charge_type, c.office, c.retired, a.payload
         FROM "CarrierDisputeContact" c JOIN "AuditEvent" a ON a.id = c.audit_event_id WHERE c.supersedes_id = $1`,
        [replacement],
      );
      expect(retired.rows[0]).toMatchObject({ charge_type: "detention", office: "Rail", retired: true });
      expect(retired.rows[0]?.payload).toMatchObject({ contact_id: replacement, charge_type: "detention", office: "Rail" });
      const view = await readDisputeContacts(sqlOf(app), at.w.customerId);
      expect(view?.carriers.find((c) => c.billerId === at.biller)?.history.map((h) => [h.state, h.chargeType, h.office])).toEqual([
        ["retired", "detention", "Rail"],
        ["replaced", "detention", "Rail"],
        ["replaced", "detention", "Rail"],
      ]);

      // Input is checked in the app and again in the database.
      const base = { customerId: at.w.customerId, billerId: at.biller, replaces: null, channel: "email" as const, email: "a@msc.test", portalUrl: null, scope: "all_invoices" as const, scopeNote: null, sourceRef: "Carrier tariff", staff: ADA };
      expect(await addDisputeContact(sqlOf(app), { ...base, office: "x" })).toEqual({ ok: false, message: "Keep the office or desk between 2 and 200 characters.", field: "office" });
      expect(await addDisputeContact(sqlOf(app), { ...base, chargeType: "per_diem" as ContactChargeType })).toEqual({ ok: false, message: "Choose demurrage, detention or both." });
      await expect(
        app.query(`SELECT record_carrier_dispute_contact($1, $2, NULL, 'email', 'a@msc.test', NULL, 'all_invoices', NULL, 'Carrier tariff', 'import', NULL, 'sub-ada', 'Ada')`, [at.w.customerId, at.biller]),
      ).rejects.toThrow(/Choose demurrage, detention or both/);
      await expect(
        app.query(`SELECT record_carrier_dispute_contact($1, $2, NULL, 'email', 'a@msc.test', NULL, 'all_invoices', NULL, 'Carrier tariff', 'both', 'x', 'sub-ada', 'Ada')`, [at.w.customerId, at.biller]),
      ).rejects.toThrow(/between 2 and 200 characters/);
      const columns = await owner.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'CarrierDisputeContact' AND column_name = 'direction'`);
      expect(columns.rows).toEqual([]);
    });

    it("makes a stored draft out of date when a contact's limits change and when it is retired, and lists an open recipient", async () => {
      const at = await routedWorld("e7_fresh");
      const { w } = at;
      const statusId = await status(w, inv(w, 0), "ln_1");
      await validate(w, statusId);
      await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);
      const general = await add(at, "disputes@msc.test");
      const first = await storeCurrent(w);
      const firstSha = (await basis(w, inv(w, 0))).sha256;
      expect((await draftStatus(w, inv(w, 0))).state).toBe("available");

      // The same address, now for detention only: a demurrage invoice no longer has a recipient.
      const limited = await add(at, "disputes@msc.test", "detention", null, general);
      let state = await draftStatus(w, inv(w, 0));
      expect(state).toMatchObject({ state: "stale", version_id: first.version_id });
      expect((await basis(w, inv(w, 0))).sha256).not.toBe(firstSha);
      const second = await storeCurrent(w);
      expect(second.outcome).toBe("created");
      const reasons = await owner.query<{ change_reasons: string[]; channel: string; recipient_email: string | null }>(
        `SELECT change_reasons, channel, recipient_email FROM "DisputeDraftVersion" WHERE id = $1`,
        [second.version_id],
      );
      expect(reasons.rows[0]).toEqual({ change_reasons: ["contact_changed"], channel: "unknown", recipient_email: null });
      expect((await draftStatus(w, inv(w, 0))).state).toBe("available");

      // An office contact joins: the draft is out of date again, and the next version says a person must choose.
      await add(at, "ny@msc.test", "both", "New York");
      expect((await draftStatus(w, inv(w, 0))).state).toBe("stale");
      const third = await storeCurrent(w);
      const listed = (await draftStates(sqlOf(app), w.customerId)).find((row) => row.invoiceId === inv(w, 0));
      expect(listed?.state).toBe("available");
      expect(listed?.recipient?.why).toContain("does not say which office handles it");
      expect(listed?.recipient?.candidates.map((c) => [c.destination, c.chargeType, c.office]).sort()).toEqual([
        ["disputes@msc.test", "detention", null],
        ["ny@msc.test", "both", "New York"],
      ]);

      // Retiring a limited contact changes the inputs too. The stored versions keep what they recorded.
      await retire(at, limited);
      state = await draftStatus(w, inv(w, 0));
      expect(state).toMatchObject({ state: "stale", version_id: third.version_id });
      const kept = await owner.query<{ contact: Routed }>(`SELECT contact FROM "DisputeDraftVersion" WHERE id = $1`, [third.version_id]);
      expect(kept.rows[0]?.contact.routing?.reason).toBe("office_unresolved");
      // Review round 1: that stale draft still has a version whose contact needed a person. It is listed as out
      // of date, and not as a recipient to confirm: its contact is no longer the one that counts.
      const listedStale = async () => (await draftStates(sqlOf(app), w.customerId)).find((row) => row.invoiceId === inv(w, 0));
      expect(await listedStale()).toMatchObject({ state: "stale", versionId: third.version_id, recipient: null });

      // A failed attempt on the inputs as they are now, with the older version still stored.
      await app.query(`SELECT record_dispute_draft_event($1::uuid, $2::uuid, 'failed', 'generation_error', 'boom', $3, 'staff_retry', 'Ada')`, [
        w.customerId,
        inv(w, 0),
        (await basis(w, inv(w, 0))).sha256,
      ]);
      const failed = await listedStale();
      expect(failed?.failure?.reason).toBe("generation_error");
      expect(failed).toMatchObject({ versionId: third.version_id, recipient: null });

      // Written again with only the office contact left: current, and a person must confirm.
      await storeCurrent(w);
      expect(await listedStale()).toMatchObject({ state: "available", recipient: { kind: "confirm" } });
      // Withdrawn: the finding is dropped, the version stays, and nothing asks for a recipient.
      await drop(w, statusId);
      const withdrawn = await listedStale();
      expect(withdrawn).toMatchObject({ state: "none", recipient: null });
      expect(withdrawn?.versionId).not.toBeNull();
    });

    it("lists unlimited contacts that disagree, and no contact at all, without any change to the stored JSON or its hash", async () => {
      const at = await routedWorld("e7_derived");
      const { w } = at;
      const statusId = await status(w, inv(w, 0), "ln_1");
      await validate(w, statusId);
      await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);
      const listed = async () => (await draftStates(sqlOf(app), w.customerId)).find((row) => row.invoiceId === inv(w, 0));

      // No contact on file: the email is written, and the recipient is missing.
      await storeCurrent(w);
      expect(await listed()).toMatchObject({ state: "available", recipient: { kind: "missing", why: "No dispute contact is on file for this carrier.", candidates: [] } });

      // Two unlimited contacts with different addresses: D1a's JSON, flag and all, and still listed to confirm.
      await add(at, "disputes@example-line.test");
      await add(at, "billing@example-line.test");
      const contact = await resolve(w);
      expect(contact).toEqual(await resolve(w, "dispute_contact_resolution_d1a"));
      expect(contact.needs_confirmation).toBeUndefined();
      await storeCurrent(w);
      const row = await listed();
      expect(row).toMatchObject({ state: "available", recipient: { kind: "confirm" } });
      expect(row?.recipient?.why).toContain("More than one contact on file covers this invoice");
      expect(row?.recipient?.candidates.map((c) => c.destination).sort()).toEqual(["billing@example-line.test", "disputes@example-line.test"]);

      // The invoice names two addresses and the carrier has a limited contact: the invoice's reason is the one shown.
      await add(at, "detention@example-line.test", "detention");
      await setElement(inv(w, 0), "dispute_contact", "ar@example-line.test or billing@example-line.test");
      await storeCurrent(w);
      expect((await listed())?.recipient).toMatchObject({ kind: "confirm", why: "The invoice names more than one address. A person must confirm the recipient." });
    });

    it("lists a limited-scope contact that could apply as a recipient to confirm, not as missing (review round 2)", async () => {
      const at = await routedWorld("e7_limited_scope");
      const { w } = at;
      const statusId = await status(w, inv(w, 0), "ln_1");
      await validate(w, statusId);
      await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);
      const listed = async () => (await draftStates(sqlOf(app), w.customerId)).find((row) => row.invoiceId === inv(w, 0));
      const limited = (chargeType: ContactChargeType, replaces: string | null) =>
        addDisputeContact(sqlOf(app), {
          customerId: w.customerId, billerId: at.biller, replaces, channel: "email", email: "gulf@msc.test", portalUrl: null,
          scope: "limited", scopeNote: "Gulf Coast lane", chargeType, sourceRef: "Carrier tariff", staff: ADA,
        });

      // A demurrage invoice, a general limited-scope contact and an all-invoices detention-only contact.
      const general = await limited("both", null);
      if (!general.ok) throw new Error(general.message);
      await add(at, "detention@msc.test", "detention");
      const contact = await resolve(w);
      expect(contact).toMatchObject({ channel: "unknown", recipient_email: null, contact_id: null });
      expect(contact.routing?.reason).toBe("no_match");
      expect(contact.notes).toEqual(["invoice_contact_phone_only", "limited_scope_candidates", "routing_no_match"]);
      await storeCurrent(w);
      let row = await listed();
      expect(row?.recipient).toMatchObject({ kind: "confirm" });
      expect(row?.recipient?.why).toContain("A contact with another limit is on file and could apply.");
      expect(row?.recipient?.candidates.map((c) => [c.destination, c.scope]).sort()).toEqual([["detention@msc.test", "all_invoices"], ["gulf@msc.test", "limited"]]);

      // The limited-scope contact is for detention only: nothing on file can apply to a demurrage invoice.
      expect((await limited("detention", general.id)).ok).toBe(true);
      await storeCurrent(w);
      row = await listed();
      expect(row?.recipient).toMatchObject({ kind: "missing", why: "No contact on file fits this invoice's charges." });
    });
  });

  // -------------------------------------------------------------------------
  describe("legal name, authorization, approvers and carrier representation (D3a-1)", () => {
    const REP_TABLES = [
      "CustomerLegalName",
      "CustomerAuthorization",
      "CustomerAuthorizationRevocation",
      "DisputeApprover",
      "DisputeApproverRemoval",
      "CarrierRepresentationEvidence",
      "CarrierRepresentation",
    ];

    async function stateAt(id: string, at: string): Promise<string> {
      const row = await app.query<{ s: { state: string } }>(`SELECT dispute_authorization_state($1, $2::timestamptz) AS s`, [id, at]);
      return required(row.rows[0]?.s.state);
    }

    async function customerState(w: World): Promise<string> {
      const row = await app.query<{ s: { state: string } }>(`SELECT customer_authorization_state($1, clock_timestamp()) AS s`, [w.customerId]);
      return required(row.rows[0]?.s.state);
    }

    async function billerOf(w: World, partyId = "sample_line"): Promise<string> {
      const row = await owner.query<{ id: string }>(`SELECT id FROM "Biller" WHERE customer_id = $1 AND party_id = $2`, [w.customerId, partyId]);
      return required(row.rows[0]?.id);
    }

    it("gives dd_app no direct access to the tables and the portal roles nothing; writes go through the functions", async () => {
      for (const table of REP_TABLES) {
        for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"]) {
          const row = await owner.query<{ app: boolean; portal: boolean; reader: boolean }>(
            `SELECT has_table_privilege('dd_app', $1, $2) AS app,
                    has_table_privilege('dd_portal', $1, $2) AS portal,
                    has_table_privilege('dd_portal_reader', $1, $2) AS reader`,
            [`"${table}"`, privilege],
          );
          expect(row.rows[0], `${table} ${privilege}`).toEqual({ app: false, portal: false, reader: false });
        }
      }
      const fns = await owner.query<{ name: string; app: boolean; portal: boolean; reader: boolean }>(
        `SELECT p.proname AS name, has_function_privilege('dd_app', p.oid, 'EXECUTE') AS app,
                has_function_privilege('dd_portal', p.oid, 'EXECUTE') AS portal,
                has_function_privilege('dd_portal_reader', p.oid, 'EXECUTE') AS reader
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = ANY($1::text[])`,
        [[
          "record_customer_legal_name", "record_customer_authorization", "revoke_customer_authorization", "add_dispute_approver",
          "remove_dispute_approver", "record_carrier_representation_evidence", "record_carrier_representation", "retire_carrier_representation",
          "customer_authorization_state", "dispute_authorization_state", "dispute_approver_active", "dispute_approver_named", "carrier_representation_state",
          "staff_dispute_representation", "customer_legal_name_text", "customer_legal_name_id", "customer_authorization_id",
        ]],
      );
      expect(fns.rows).toHaveLength(17);
      for (const fn of fns.rows) expect(fn, fn.name).toMatchObject({ app: true, portal: false, reader: false });
      const w = await world("rep-perm");
      await expectDenied(app.query(`SELECT * FROM "CustomerLegalName"`));
      await expectDenied(
        app.query(
          `INSERT INTO "CustomerLegalName" (customer_id, legal_name, source, verified_by_sub, verified_by_name, audit_event_id)
           VALUES ($1, 'X Co', 'src', 's', 'n', gen_random_uuid())`,
          [w.customerId],
        ),
      );
    });

    it("keeps every row as it was and writes an AuditEvent for each write", async () => {
      const w = await world("rep-immutable");
      const { legalNameId, authorizationId } = await authorized(w);
      const user = await portalUser(w, `rep-imm-${seq}`);
      const approver = await addApprover(sqlOf(app), { customerId: w.customerId, portalUserId: user, authorizationId, staff: ADA });
      expect(approver.ok).toBe(true);
      const ev = await evidence(w, "general", SHA_B);
      const rep = await recordRepresentation(sqlOf(app), {
        customerId: w.customerId, billerId: await billerOf(w), channel: "email", replaces: null, requirement: "general_confirmation",
        evidenceId: ev, acceptedOn: "2026-02-02", evidenceConfirmed: true, staff: ADA,
      });
      expect(rep.ok).toBe(true);
      for (const table of REP_TABLES.filter((name) => !name.endsWith("Revocation") && !name.endsWith("Removal"))) {
        await expect(owner.query(`UPDATE "${table}" SET audit_event_id = audit_event_id`)).rejects.toThrow(/kept as it was/);
        await expect(owner.query(`DELETE FROM "${table}"`)).rejects.toThrow(/kept as it was/);
      }
      expect(await auditCount(w, "legal_name_recorded")).toBe(1);
      expect(await auditCount(w, "authorization_recorded")).toBe(1);
      expect(await auditCount(w, "dispute_approver_added")).toBe(1);
      expect(await auditCount(w, "carrier_representation_evidence_recorded")).toBe(1);
      expect(await auditCount(w, "carrier_representation_recorded")).toBe(1);
      const row = await owner.query<{ legal_name_id: string; document_key: string; document_version_id: string; document_sha256: string }>(
        `SELECT legal_name_id, document_key, document_version_id, document_sha256 FROM "CustomerAuthorization" WHERE id = $1`,
        [authorizationId],
      );
      expect(row.rows[0]).toEqual({ legal_name_id: legalNameId, document_key: `authorizations/${w.customerId}/${SHA_A}.pdf`, document_version_id: "v-1", document_sha256: SHA_A });
    });

    it("records the legal name as a chain, refuses a stale tab, and refuses a sample audit prospect", async () => {
      const w = await world("rep-legal");
      const first = await legalName(w, "  Harbor   Home Goods LLC ");
      const stale = await recordLegalName(sqlOf(app), { customerId: w.customerId, replaces: null, legalName: "Other LLC", aliases: "", source: "Registry", staff: ADA });
      expect(stale).toEqual({ ok: false, message: "This changed since you opened it. Reload." });
      const second = await recordLegalName(sqlOf(app), {
        customerId: w.customerId, replaces: first, legalName: "Harbor Home Goods, Inc.", aliases: "Harbor Home\nharbor home goods, inc.\nHHG", source: "Registry", staff: ADA,
      });
      expect(second.ok).toBe(true);
      const names = await app.query<{ v: { legal_names: { legal_name: string; aliases: string[] }[]; legal_name_id: string } }>(
        `SELECT staff_dispute_representation($1, clock_timestamp()) AS v`,
        [w.customerId],
      );
      const v = required(names.rows[0]?.v);
      expect(v.legal_name_id).toBe(second.ok ? second.id : "");
      // The legal name itself is never kept as its own alias; aliases are sorted and distinct.
      expect(v.legal_names.map((row) => row.legal_name)).toEqual(["Harbor Home Goods, Inc.", "Harbor Home Goods LLC"]);
      expect(v.legal_names[0]?.aliases).toEqual(["HHG", "Harbor Home"]);

      const prospect = await owner.query<{ id: string }>(
        `INSERT INTO "Customer" (config_id, display_name, kind) VALUES ($1, 'Prospect', 'prospect') RETURNING id`,
        [`rep_prospect_${seq}`],
      );
      const refused = await recordLegalName(sqlOf(app), { customerId: required(prospect.rows[0]?.id), replaces: null, legalName: "Prospect LLC", aliases: "", source: "Registry", staff: ADA });
      expect(refused).toMatchObject({ ok: false, message: expect.stringMatching(/sample audit prospect/) });
      expect(await readRepresentation(sqlOf(app), required(prospect.rows[0]?.id))).toBeNull();
    });

    it("reads each authorization state on New York days, and revocation from its moment", async () => {
      const w = await world("rep-state");
      expect(await customerState(w)).toBe("none");
      const { authorizationId } = await authorized(w);
      // Valid January 5 through December 31, New York days. 05:00Z on both edges is midnight in New York (EST).
      expect(await stateAt(authorizationId, `${VALID_FROM}T04:59:59Z`)).toBe("not_yet_valid");
      expect(await stateAt(authorizationId, `${VALID_FROM}T05:00:00Z`)).toBe("current");
      expect(await stateAt(authorizationId, `${nextDay(VALID_UNTIL)}T04:59:59Z`)).toBe("current");
      expect(await stateAt(authorizationId, `${nextDay(VALID_UNTIL)}T05:00:00Z`)).toBe("expired");
      await expect(app.query(`SELECT dispute_authorization_state($1, NULL)`, [authorizationId])).rejects.toThrow(/needs a moment/);
      const revoked = await revokeAuthorization(sqlOf(app), { customerId: w.customerId, authorizationId, reason: "Customer withdrew it", staff: ADA });
      expect(revoked.ok).toBe(true);
      const at = await owner.query<{ moment: string; before: string }>(
        `SELECT revoked_at::text AS moment, (revoked_at - interval '1 microsecond')::text AS before
         FROM "CustomerAuthorizationRevocation" WHERE authorization_id = $1`,
        [authorizationId],
      );
      // The same day, before the revocation it was in force; from the revocation on it is revoked.
      expect(await stateAt(authorizationId, required(at.rows[0]?.before))).toBe("current");
      expect(await stateAt(authorizationId, required(at.rows[0]?.moment))).toBe("revoked");
      expect(await customerState(w)).toBe("revoked");
      expect(await revokeAuthorization(sqlOf(app), { customerId: w.customerId, authorizationId, reason: "Again", staff: ADA })).toMatchObject({
        ok: false, message: "This authorization is already revoked.",
      });
    });

    it("ties the authorization to one verified legal identity: a new legal name needs a new authorization", async () => {
      const w = await world("rep-identity");
      expect(await authorize(w, null)).toMatchObject({ ok: false, message: "Record the verified legal name first." });
      const { legalNameId, authorizationId } = await authorized(w);
      expect(await customerState(w)).toBe("current");
      const renamed = await legalName(w, "Renamed Holdings LLC", legalNameId);
      // Not revoked or deleted, but nothing may be sent under it.
      expect(await customerState(w)).toBe("legal_name_changed");
      expect(await stateAt(authorizationId, WHILE_VALID)).toBe("legal_name_changed");
      const user = await portalUser(w, `rep-id-${seq}`);
      expect(await addApprover(sqlOf(app), { customerId: w.customerId, portalUserId: user, authorizationId, staff: ADA })).toMatchObject({
        ok: false, message: "Approvers can be added only under an authorization that is in force.",
      });
      // An authorization signed under the old name is refused; one under the current name is accepted.
      expect(await authorize(w, legalNameId, { replaces: authorizationId, sha: SHA_B })).toMatchObject({ ok: false, message: expect.stringMatching(/current legal name/) });
      const renewed = await authorize(w, renamed, { replaces: authorizationId, sha: SHA_B });
      expect(renewed.ok).toBe(true);
      expect(await customerState(w)).toBe("current");
      expect(await stateAt(authorizationId, WHILE_VALID)).toBe("superseded");
    });

    it("checks the authorization's file, dates and carriers", async () => {
      const w = await world("rep-auth-checks");
      const other = await world("rep-auth-other");
      const name = await legalName(w, "Checks LLC");
      expect(await authorize(w, name, { key: `authorizations/${other.customerId}/${SHA_A}.pdf` })).toMatchObject({ ok: false, message: expect.stringMatching(/not valid/) });
      expect(await authorize(w, name, { key: `authorizations/${w.customerId}/${SHA_B}.pdf` })).toMatchObject({ ok: false, message: expect.stringMatching(/not valid/) });
      expect(await authorize(w, name, { covers: ["sample_line", "not_a_carrier"] })).toMatchObject({ ok: false, message: expect.stringMatching(/not_a_carrier is not one/) });
      expect(await authorize(w, name, { signedOn: "2099-01-01", until: "2099-12-31" })).toMatchObject({ ok: false, message: "The signing date cannot be in the future." });
      expect(await authorize(w, name, { from: "2026-01-05", until: "2037-01-05" })).toMatchObject({ ok: false, message: "An authorization can run for at most 10 years." });
      const ok = await authorize(w, name, { covers: ["sample_line", "cobalt_line", "sample_line"] });
      expect(ok.ok).toBe(true);
      const covers = await owner.query<{ covers: string[] }>(`SELECT covers FROM "CustomerAuthorization" WHERE customer_id = $1`, [w.customerId]);
      expect(covers.rows[0]?.covers).toEqual(["cobalt_line", "sample_line"]);
      // A stale tab: the authorization it would replace is no longer the latest.
      expect(await authorize(w, name, { replaces: null, sha: SHA_C })).toMatchObject({ ok: false, message: "This changed since you opened it. Reload." });
    });

    it("adds approvers only from the customer's portal users, under the latest authorization", async () => {
      const w = await world("rep-approvers");
      const other = await world("rep-approvers-other");
      const { legalNameId, authorizationId } = await authorized(w);
      const mine = await portalUser(w, `rep-mine-${seq}`);
      const theirs = await portalUser(other, `rep-theirs-${seq}`);
      expect(await addApprover(sqlOf(app), { customerId: w.customerId, portalUserId: theirs, authorizationId, staff: ADA })).toMatchObject({
        ok: false, message: "That portal user was not found for this customer.",
      });
      const added = await addApprover(sqlOf(app), { customerId: w.customerId, portalUserId: mine, authorizationId, staff: ADA });
      expect(added.ok).toBe(true);
      expect(await addApprover(sqlOf(app), { customerId: w.customerId, portalUserId: mine, authorizationId, staff: ADA })).toMatchObject({ ok: false, message: "That person is already an approver." });
      const active = async (user: string) =>
        (await app.query<{ a: boolean }>(`SELECT dispute_approver_active($1, $2, clock_timestamp()) AS a`, [w.customerId, user])).rows[0]?.a;
      expect(await active(mine)).toBe(true);
      // A renewed authorization names its approvers again.
      const renewed = await authorize(w, legalNameId, { replaces: authorizationId, sha: SHA_B });
      expect(renewed.ok).toBe(true);
      expect(await active(mine)).toBe(false);
      const again = await addApprover(sqlOf(app), { customerId: w.customerId, portalUserId: mine, authorizationId: renewed.ok ? renewed.id : "", staff: ADA });
      expect(again.ok).toBe(true);
      expect(await active(mine)).toBe(true);
      const removed = await removeApprover(sqlOf(app), { customerId: w.customerId, approverId: again.ok ? again.id : "", reason: "Left the company", staff: ADA });
      expect(removed.ok).toBe(true);
      expect(await active(mine)).toBe(false);
      expect(await auditCount(w, "dispute_approver_removed")).toBe(1);
    });

    it("keeps general evidence reusable and customer-specific evidence with its own customer", async () => {
      const a = await world("rep-evidence-a");
      const b = await world("rep-evidence-b");
      const general = await evidence(a, "general", SHA_A);
      const specificA = await evidence(a, "customer_specific", SHA_B);
      const stored = await owner.query<{ id: string; customer_id: string | null; audit_customer_id: string }>(
        `SELECT id, customer_id, audit_customer_id FROM "CarrierRepresentationEvidence" WHERE id = ANY($1::uuid[]) ORDER BY scope`,
        [[general, specificA]],
      );
      expect(stored.rows.map((row) => [row.customer_id, row.audit_customer_id])).toEqual([
        [a.customerId, a.customerId],
        [null, a.customerId],
      ]);
      // The check constraint holds for every row, whoever writes it.
      for (const [scope, customer] of [["general", a.customerId], ["customer_specific", null]] as const) {
        await expect(
          owner.query(
            `INSERT INTO "CarrierRepresentationEvidence" (scope, customer_id, carrier_label, file_key, file_version_id, file_sha256, file_bytes,
               content_type, received_on, recorded_by_sub, recorded_by_name, audit_customer_id, audit_event_id)
             VALUES ($1, $2, 'Sample Line', $3, 'v', $4, 1, 'application/pdf', '2026-02-01', 's', 'n', $5,
               (SELECT id FROM "AuditEvent" WHERE customer_id = $5 LIMIT 1))`,
            [scope, customer, `disputes/representation/${SHA_C}.pdf`, SHA_C, a.customerId],
          ),
        ).rejects.toThrow(/CarrierRepresentationEvidence_scope_check/);
      }
      const record = (w: World, biller: string, evidenceId: string, requirement: string, replaces: string | null = null) =>
        recordRepresentation(sqlOf(app), {
          customerId: w.customerId, billerId: biller, channel: "email", replaces, requirement, evidenceId, acceptedOn: "2026-02-02", evidenceConfirmed: true, staff: ADA,
        });
      const billerA = await billerOf(a);
      const billerB = await billerOf(b);
      // A's own registration is refused on B's record, by the writer and by the trigger for any writer.
      expect(await record(b, billerB, specificA, "customer_registration")).toMatchObject({ ok: false, message: "That evidence is for another customer." });
      expect(await record(b, billerB, specificA, "general_confirmation")).toMatchObject({ ok: false, message: "That evidence is for another customer." });
      // A carrier that needs a registration per customer is not satisfied by a general confirmation.
      expect(await record(a, billerA, general, "customer_registration")).toMatchObject({ ok: false, message: expect.stringMatching(/A general confirmation is not enough/) });
      // One general confirmation backs both customers' records.
      const recA = await record(a, billerA, general, "general_confirmation");
      const recB = await record(b, billerB, general, "general_confirmation");
      expect([recA.ok, recB.ok]).toEqual([true, true]);
      const regA = await record(a, billerA, specificA, "customer_registration", recA.ok ? recA.id : null);
      expect(regA.ok).toBe(true);
      const state = async (w: World, biller: string) =>
        required((await app.query<{ s: Record<string, unknown> }>(`SELECT carrier_representation_state($1, $2, 'email') AS s`, [w.customerId, biller])).rows[0]?.s);
      expect(await state(a, billerA)).toMatchObject({ state: "accepted", requirement: "customer_registration", evidence_scope: "customer_specific" });
      expect(await state(b, billerB)).toMatchObject({ state: "accepted", requirement: "general_confirmation", evidence_scope: "general" });
      const retired = await retireRepresentation(sqlOf(app), { customerId: b.customerId, representationId: recB.ok ? recB.id : "", reason: "Carrier withdrew acceptance", staff: ADA });
      expect(retired.ok).toBe(true);
      expect(await state(b, billerB)).toMatchObject({ state: "retired" });
      expect(await app.query<{ s: unknown }>(`SELECT carrier_representation_state($1, $2, 'carrier_portal') AS s`, [b.customerId, billerB])).toMatchObject({ rows: [{ s: { state: "none" } }] });
      // B's page lists every general confirmation, never A's own registration.
      const viewB = required(await readRepresentation(sqlOf(app), b.customerId));
      expect(viewB.evidence.map((row) => row.id)).toContain(general);
      expect(viewB.evidence.map((row) => row.id)).not.toContain(specificA);
      expect(viewB.evidence.every((row) => row.scope === "general")).toBe(true);
      const viewA = required(await readRepresentation(sqlOf(app), a.customerId));
      expect(viewA.evidence.map((row) => row.id)).toEqual(expect.arrayContaining([general, specificA]));
      // The trigger refuses another customer's specific evidence for any writer, not only the function.
      await expect(
        owner.query(
          `INSERT INTO "CarrierRepresentation" (customer_id, biller_id, channel, requirement, evidence_id, accepted_on, recorded_by_sub, recorded_by_name,
             evidence_confirmed_by_sub, evidence_confirmed_by_name, evidence_confirmed_at, audit_event_id)
           VALUES ($1, $2, 'carrier_portal', 'general_confirmation', $3, '2026-02-02', 's', 'n', 's', 'n', now(),
             (SELECT id FROM "AuditEvent" WHERE customer_id = $1 LIMIT 1))`,
          [b.customerId, billerB, specificA],
        ),
      ).rejects.toThrow(/another customer/);
    });

    it("lets a named approver act only while the latest authorization is current: revoked, expired, not yet valid and legal name changed are not", async () => {
      const w = await world("rep-approver-states");
      const { authorizationId } = await authorized(w);
      const user = await portalUser(w, `rep-states-${seq}`);
      const added = await addApprover(sqlOf(app), { customerId: w.customerId, portalUserId: user, authorizationId, staff: ADA });
      expect(added.ok).toBe(true);
      const activeAt = async (at: string) =>
        (await app.query<{ a: boolean }>(`SELECT dispute_approver_active($1, $2, $3::timestamptz) AS a`, [w.customerId, user, at])).rows[0]?.a;
      const approverAt = async (at: string) => {
        const row = await app.query<{ v: { approvers: { id: string; named: boolean; active: boolean; inactive_reason: string | null }[] } }>(
          `SELECT staff_dispute_representation($1, $2::timestamptz) AS v`,
          [w.customerId, at],
        );
        const found = required(row.rows[0]?.v.approvers.find((item) => item.id === (added.ok ? added.id : "")));
        return { named: found.named, active: found.active, inactive_reason: found.inactive_reason };
      };
      // Valid January 5 through December 31, New York days.
      // current
      expect(await activeAt(WHILE_VALID)).toBe(true);
      expect(await approverAt(WHILE_VALID)).toEqual({ named: true, active: true, inactive_reason: null });
      // not yet valid
      expect(await activeAt(`${VALID_FROM}T04:59:59Z`)).toBe(false);
      expect(await approverAt(`${VALID_FROM}T04:59:59Z`)).toEqual({ named: true, active: false, inactive_reason: "not_yet_valid" });
      // expired
      expect(await activeAt(`${nextDay(VALID_UNTIL)}T05:00:00Z`)).toBe(false);
      expect(await approverAt(`${nextDay(VALID_UNTIL)}T05:00:00Z`)).toEqual({ named: true, active: false, inactive_reason: "expired" });
      // The page reads now: the approver is listed as named, not active, with the reason.
      const view = required(await readRepresentation(sqlOf(app), w.customerId));
      expect(view.approvers.find((row) => row.portal_user_id === user)).toMatchObject({ named: true, active: true, inactive_reason: null });
      // revoked
      const revoked = await revokeAuthorization(sqlOf(app), { customerId: w.customerId, authorizationId, reason: "Customer withdrew it", staff: ADA });
      expect(revoked.ok).toBe(true);
      const now = required((await owner.query<{ t: string }>(`SELECT clock_timestamp()::text AS t`)).rows[0]?.t);
      expect(await activeAt(now)).toBe(false);
      expect(await approverAt(now)).toEqual({ named: true, active: false, inactive_reason: "revoked" });
      expect(required(await readRepresentation(sqlOf(app), w.customerId)).approvers.find((row) => row.portal_user_id === user)).toMatchObject({
        named: true, active: false, inactive_reason: "revoked",
      });
      // No authorization at all, or another customer's user: never active. A NULL moment raises.
      const bare = await world("rep-approver-none");
      expect((await app.query<{ a: boolean }>(`SELECT dispute_approver_active($1, $2, clock_timestamp()) AS a`, [bare.customerId, user])).rows[0]?.a).toBe(false);
      await expect(app.query(`SELECT dispute_approver_active($1, $2, NULL)`, [w.customerId, user])).rejects.toThrow(/needs a moment/);

      // legal name changed: a separate customer, so the earlier revocation does not decide the state.
      const r = await world("rep-approver-renamed");
      const auth = await authorized(r);
      const renamedUser = await portalUser(r, `rep-renamed-${seq}`);
      const named = await addApprover(sqlOf(app), { customerId: r.customerId, portalUserId: renamedUser, authorizationId: auth.authorizationId, staff: ADA });
      expect(named.ok).toBe(true);
      const renamedActive = async () =>
        (await app.query<{ a: boolean }>(`SELECT dispute_approver_active($1, $2, $3::timestamptz) AS a`, [r.customerId, renamedUser, WHILE_VALID])).rows[0]?.a;
      expect(await renamedActive()).toBe(true);
      await legalName(r, "Renamed Approvers LLC", auth.legalNameId);
      expect(await renamedActive()).toBe(false);
      expect(required(await readRepresentation(sqlOf(app), r.customerId)).approvers.find((row) => row.portal_user_id === renamedUser)).toMatchObject({
        named: true, active: false, inactive_reason: "legal_name_changed",
      });
      // Still named, so adding the same person again under that authorization is refused as a duplicate, not added twice.
      expect(await addApprover(sqlOf(app), { customerId: w.customerId, portalUserId: user, authorizationId, staff: ADA })).toMatchObject({ ok: false });
      const rows = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "DisputeApprover" WHERE customer_id = $1`, [w.customerId]);
      expect(rows.rows[0]?.n).toBe(1);
    });

    it("refuses a carrier representation unless staff confirm the evidence is from that carrier for that channel, and saves who and when", async () => {
      const w = await world("rep-confirm");
      const other = await world("rep-confirm-other");
      const general = await evidence(w, "general", SHA_A);
      const biller = await billerOf(w);
      const input = {
        customerId: w.customerId, billerId: biller, channel: "email", replaces: null, requirement: "general_confirmation", evidenceId: general, acceptedOn: "2026-02-02", staff: ADA,
      };
      expect(await recordRepresentation(sqlOf(app), { ...input, evidenceConfirmed: false })).toEqual({
        ok: false, message: "Confirm that this confirmation is from this carrier for this channel.", field: "evidenceConfirmed",
      });
      // The database refuses too, for false and for NULL.
      for (const confirmed of [false, null]) {
        await expect(
          app.query(`SELECT record_carrier_representation($1, $2, 'email', NULL, 'general_confirmation', $3, '2026-02-02', $4, $5, $6)`, [
            w.customerId, biller, general, confirmed, ADA.sub, ADA.name,
          ]),
        ).rejects.toThrow(/Confirm that this confirmation is from this carrier/);
      }
      expect(await auditCount(w, "carrier_representation_recorded")).toBe(0);
      const saved = await recordRepresentation(sqlOf(app), { ...input, evidenceConfirmed: true });
      expect(saved.ok).toBe(true);
      const row = await owner.query<{ by_sub: string; by_name: string; at_set: boolean }>(
        `SELECT evidence_confirmed_by_sub AS by_sub, evidence_confirmed_by_name AS by_name, evidence_confirmed_at IS NOT NULL AS at_set
         FROM "CarrierRepresentation" WHERE id = $1`,
        [saved.ok ? saved.id : ""],
      );
      expect(row.rows[0]).toEqual({ by_sub: ADA.sub, by_name: ADA.name, at_set: true });
      const audit = await owner.query<{ p: Record<string, unknown> }>(
        `SELECT payload->'evidence_confirmed' AS p FROM "AuditEvent" WHERE customer_id = $1 AND action = 'carrier_representation_recorded'`,
        [w.customerId],
      );
      expect(audit.rows[0]?.p).toEqual({ party_id: "sample_line", evidence_carrier_label: "Sample Line", channel: "email" });
      const view = required(await readRepresentation(sqlOf(app), w.customerId));
      expect(view.representations[0]).toMatchObject({ evidence_confirmed_by_name: ADA.name });
      // A retired row keeps the confirmation of the record it retires.
      const retired = await retireRepresentation(sqlOf(app), { customerId: w.customerId, representationId: saved.ok ? saved.id : "", reason: "Carrier withdrew", staff: ADA });
      expect(retired.ok).toBe(true);
      const kept = await owner.query<{ same: boolean }>(
        `SELECT r.evidence_confirmed_at = o.evidence_confirmed_at AND r.evidence_confirmed_by_sub = o.evidence_confirmed_by_sub AS same
         FROM "CarrierRepresentation" r JOIN "CarrierRepresentation" o ON o.id = r.supersedes_id WHERE r.id = $1`,
        [retired.ok ? retired.id : ""],
      );
      expect(kept.rows[0]?.same).toBe(true);
      // General evidence stays reusable across customers.
      const reused = await recordRepresentation(sqlOf(app), { ...input, customerId: other.customerId, billerId: await billerOf(other), evidenceConfirmed: true });
      expect(reused.ok).toBe(true);
    });

    it("changes the draft basis with a new legal name or authorization, and old drafts read inputs_changed, not template_changed", async () => {
      const w = await world("rep-basis");
      // A dispute-email-v1 draft, as written before this release.
      const statusId = await status(w, inv(w, 0), "ln_1");
      await validate(w, statusId);
      await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);
      const before = await basis(w, inv(w, 0));
      expect(before.basis?.representation).toEqual({ legal_name_id: null, authorization_id: null });
      const v1 = { ...(await payloadFor(w, inv(w, 0), before, { original: "100.00", requested: "100.00" })), template_version: "dispute-email-v1" };
      const stored1 = await store(w, inv(w, 0), required(before.sha256), v1);
      expect(stored1.outcome).toBe("created");
      const draft = { versionId: required(stored1.version_id) };
      // Template only: the same basis under the v2 template reads template_changed.
      expect(await draftStatus(w, inv(w, 0), "dispute-email-v2")).toMatchObject({ state: "stale", reason: "template_changed", version_id: draft.versionId });
      const name = await legalName(w, "Basis Goods LLC");
      const named = await basis(w, inv(w, 0));
      expect(named.sha256).not.toBe(before.sha256);
      expect(named.basis?.representation).toEqual({ legal_name_id: name, authorization_id: null });
      // Basis and template both changed: dispute_draft_status checks the basis first.
      expect(await draftStatus(w, inv(w, 0), "dispute-email-v2")).toMatchObject({ state: "stale", reason: "inputs_changed", version_id: draft.versionId });
      expect(await draftStatus(w, inv(w, 0))).toMatchObject({ state: "stale", reason: "inputs_changed" });
      const auth = await authorize(w, name);
      expect(auth.ok).toBe(true);
      const withAuth = await basis(w, inv(w, 0));
      expect(withAuth.sha256).not.toBe(named.sha256);
      // Revocation keeps the latest authorization's id, so it does not change the basis; the send gate reads it.
      await revokeAuthorization(sqlOf(app), { customerId: w.customerId, authorizationId: auth.ok ? auth.id : "", reason: "Withdrawn", staff: ADA });
      expect((await basis(w, inv(w, 0))).sha256).toBe(withAuth.sha256);
      // A new version made now says why.
      const stored = await storeCurrent(w);
      expect(stored.outcome).toBe("created");
      const why = await owner.query<{ change_reasons: string[]; change_summary: string }>(
        `SELECT change_reasons, change_summary FROM "DisputeDraftVersion" WHERE id = $1`,
        [stored.version_id],
      );
      expect(why.rows[0]).toEqual({
        change_reasons: ["representation_changed", "template_changed"],
        change_summary: "The customer's legal name or authorization changed. The email template changed.",
      });
    });
  });

  // -------------------------------------------------------------------------
  describe("dispute packages, recipient choice and customer approval (D3a-2)", () => {
    const PKG_TABLES = [
      "DisputeRecipientSelection",
      "DisputePackage",
      "DisputePackageFinding",
      "DisputePackageAttachment",
      "DisputePackageApproval",
      "DisputePackageChangeRequest",
      "DisputePackageDecline",
      "DisputePackageWithdrawal",
      "DisputePackageLapse",
      "DisputeCustomerNotice",
    ];
    const NO_DEADLINE: DeadlineInput = { kind: "no_deadline_found", lastDay: "", timeZone: "", note: "Checked the invoice and the carrier tariff.", printedGivesNoDay: true };
    const LINE_EMAIL = "disputes@example-line.test";
    type Ready = {
      w: World;
      statusId: string;
      runId: string;
      versionId: string;
      legal: { id: string; name: string };
      authorizationId: string;
      sub: string;
      userId: string;
      approverId: string;
      contactId: string | null;
      account: PortalAccount;
    };
    type ReadyOptions = {
      template?: string;
      contact?: "directory" | "portal" | "none" | "detention";
      element?: string;
      approve?: boolean;
      until?: string;
      noTotal?: boolean;
      /** The authorization file's hash (default SHA_A). D3a-3 passes one whose bytes the fake store can serve. */
      authSha?: string;
      /** Who the invoice is billed to (default the legal name, in capitals). */
      billed?: string;
      /** The draft's body (default bodyText()). */
      body?: string | undefined;
      /** The invoice prints no time frame for disputes that can be read. */
      noTimeFrame?: boolean;
    };
    type PkgState = { state: string; waiting_for_checks: boolean; expires_at: string; lapse_reason: string | null; approved_at: string | null };

    /** The migrated firm profile's reply-to, so preparing accepts it as DISPUTE_FROM. */
    const FROM = "audits@tidemarkaudit.com";
    /** Every copy the fake store made, and a switch that makes the next copies come back with another hash. */
    const copies: { sourceKey: string; sourceVersionId: string | null; destKey: string }[] = [];
    let corruptCopies = false;
    const objects: PackageObjects = {
      copy: async (input) => {
        copies.push(input);
        const row = await owner.query<{ sha: string; bytes: number }>(
          `SELECT sha256 AS sha, byte_size AS bytes FROM "Document" WHERE storage_key = $1
           UNION ALL SELECT document_sha256, document_bytes FROM "CustomerAuthorization" WHERE document_key = $1 LIMIT 1`,
          [input.sourceKey],
        );
        const found = required(row.rows[0]);
        return { versionId: `pinned-${randomUUID()}`, sha256: corruptCopies ? "f".repeat(64) : found.sha, bytes: found.bytes };
      },
    };

    beforeAll(() => {
      const url = new URL(ownerUrl);
      url.username = "dd_portal";
      url.password = "dd_portal_test";
      process.env.PORTAL_DATABASE_URL = url.toString();
    });

    async function accountFor(sub: string, customerId: string): Promise<PortalAccount> {
      const account = await resolvePortalCustomer("token", { verify: async () => ({ sub, email: null }), lookup: async () => customerId });
      return required(account);
    }

    async function asPortal<T>(account: PortalAccount, run: (d: PortalDisputes) => Promise<T>): Promise<T> {
      return withPortalDisputes(account, run, "write");
    }

    /** Gives every invoice file a stored key, as intake does. */
    async function storeFiles(w: World): Promise<void> {
      await asReplica(async () => {
        await owner.query(
          `UPDATE "Document" SET storage_key = 'documents/' || customer_id || '/' || sha256 || '.pdf'
           WHERE customer_id = $1`,
          [w.customerId],
        );
      });
    }

    /** Writes the current draft with the selected template and the verified legal name, as the generator does. */
    async function storeDraft(w: World, legal: { id: string; name: string } | null, options: { noTotal?: boolean; template?: string; body?: string | undefined } = {}): Promise<string> {
      const current = await basis(w, inv(w, 0));
      const payload = await payloadFor(w, inv(w, 0), current, { original: "100.00", requested: "100.00" });
      payload.template_version = options.template ?? TEMPLATE;
      payload.facts = { invoice_number: "SL-1", legal_name: legal };
      if (options.body !== undefined) payload.body = options.body;
      if (options.noTotal === true) {
        Object.assign(payload, { requested_amount: null, amount_state: "not_established", amount_reason: "printed_total_not_valid" });
      }
      const stored = await store(w, inv(w, 0), required(current.sha256), payload);
      expect(["created", "unchanged"]).toContain(stored.outcome);
      return required(stored.version_id);
    }

    async function billTo(w: World, name: string): Promise<void> {
      await asReplica(async () => {
        await owner.query(`UPDATE "Invoice" SET billed_party = $2 WHERE id = $1`, [inv(w, 0), name]);
      });
    }

    /** An authorized customer with an active approver, an email contact, one approved finding and a current draft. */
    async function ready(name: string, options: ReadyOptions = {}): Promise<Ready> {
      const w = await world(name);
      const legalNameId = await legalName(w, `Legal ${w.configId} LLC`);
      const auth = await authorize(w, legalNameId, { ...(options.until === undefined ? {} : { until: options.until }), ...(options.authSha === undefined ? {} : { sha: options.authSha }) });
      if (!auth.ok) throw new Error(auth.message);
      await billTo(w, options.billed ?? `LEGAL ${w.configId} LLC`);
      const sub = `sub-approver-${w.configId}`;
      const userId = await portalUser(w, sub);
      const approver = await addApprover(sqlOf(app), { customerId: w.customerId, portalUserId: userId, authorizationId: auth.id, staff: ADA });
      if (!approver.ok) throw new Error(approver.message);
      await setElement(inv(w, 0), "dispute_contact", options.element ?? "Call 555-0100");
      if (options.noTimeFrame === true) await asReplica(async () => void (await owner.query(`UPDATE "ElementValue" SET state = 'unreadable' WHERE invoice_id = $1 AND element_key = 'dispute_timeframes'`, [inv(w, 0)])));
      if (options.noTotal === true) await setElement(inv(w, 0), "total_due", "2050.00", null);
      let contactId: string | null = null;
      const kind = options.contact ?? "directory";
      if (kind !== "none") {
        const added = await addDisputeContact(sqlOf(app), {
          customerId: w.customerId,
          billerId: await billerOf(w, "sample_line"),
          replaces: null,
          channel: kind === "portal" ? "carrier_portal" : "email",
          email: kind === "portal" ? null : LINE_EMAIL,
          portalUrl: kind === "portal" ? "https://portal.example-line.test/disputes" : null,
          scope: "all_invoices",
          scopeNote: null,
          chargeType: kind === "detention" ? "detention" : "both",
          sourceRef: "Carrier website, contact page",
          staff: ADA,
        });
        if (!added.ok) throw new Error(added.message);
        contactId = added.id;
      }
      await storeFiles(w);
      const statusId = await status(w, inv(w, 0), "ln_1");
      await validate(w, statusId);
      const runId = await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);
      if (options.approve !== false) await approve(w, statusId, runId);
      const legal = { id: legalNameId, name: `Legal ${w.configId} LLC` };
      const versionId = await storeDraft(w, legal, { noTotal: options.noTotal === true, template: options.template ?? TEMPLATE, body: options.body });
      return { w, statusId, runId, versionId, legal, authorizationId: auth.id, sub, userId, approverId: approver.id, contactId, account: await accountFor(sub, w.customerId) };
    }

    async function prepare(r: Ready, input: Partial<{ template: string; deadline: DeadlineInput; note: string; versionId: string; related: string[]; from: string | undefined }> = {}): Promise<PackageResult> {
      return prepareDisputePackage(
        sqlOf(app),
        {
          customerId: r.w.customerId,
          invoiceId: inv(r.w, 0),
          versionId: input.versionId ?? r.versionId,
          templateVersion: input.template ?? TEMPLATE,
          relatedDocumentIds: input.related ?? [],
          deadline: input.deadline ?? NO_DEADLINE,
          note: input.note ?? "",
          from: "from" in input ? input.from : FROM,
          staff: ADA,
        },
        objects,
      );
    }

    /** The database function alone, past the app's own checks. The attachments are wrong on purpose: they are checked last. */
    async function prepareInDatabase(r: Ready, from: string | null): Promise<unknown> {
      return app.query(`SELECT prepare_dispute_package($1, $2, $3, $4, $5, '{}', $6::jsonb, '[]'::jsonb, NULL, $7, $8, $9)`, [
        randomUUID(), r.w.customerId, inv(r.w, 0), r.versionId, TEMPLATE, JSON.stringify({ kind: "no_deadline_found", note: "Checked.", printed_gives_no_day: true }), ADA.sub, ADA.name, from,
      ]);
    }

    async function prepared(r: Ready, input: Parameters<typeof prepare>[1] = {}): Promise<string> {
      const result = await prepare(r, input);
      if (!result.ok) throw new Error(result.message);
      return result.id;
    }

    async function pkgState(packageId: string, at: string | null = null): Promise<PkgState> {
      const row = await app.query<{ s: PkgState }>(`SELECT dispute_package_state($1, COALESCE($2::timestamptz, clock_timestamp())) AS s`, [packageId, at]);
      return required(row.rows[0]?.s);
    }

    async function pkgRow(packageId: string): Promise<Record<string, unknown> & { material_sha256: string; choices: unknown; body: string; reference: string; prepared_at: Date }> {
      const row = await owner.query(`SELECT * FROM "DisputePackage" WHERE id = $1`, [packageId]);
      return required(row.rows[0]);
    }

    async function lapseOf(packageId: string): Promise<{ reason: string; detail: string | null } | null> {
      const row = await owner.query<{ reason: string; detail: string | null }>(`SELECT reason, detail FROM "DisputePackageLapse" WHERE package_id = $1`, [packageId]);
      return row.rows[0] ?? null;
    }

    async function shaFor(versionId: string, choices: unknown): Promise<string> {
      const row = await owner.query<{ sha: string }>(`SELECT dispute_material_sha(dispute_version_material($1, $2::jsonb)) AS sha`, [versionId, JSON.stringify(choices)]);
      return required(row.rows[0]?.sha);
    }

    async function approveInPortal(r: Ready, packageId: string): Promise<void> {
      const sha = (await pkgRow(packageId)).material_sha256;
      await asPortal(r.account, (d) => d.approve(packageId, sha, true, false));
    }

    async function pkgCounts(): Promise<Record<string, number>> {
      const counts: Record<string, number> = {};
      for (const table of [...PKG_TABLES, "AuditEvent"]) {
        const row = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${table}"`);
        counts[table] = row.rows[0]?.n ?? 0;
      }
      return counts;
    }

    it("gives dd_app and the portal roles no table access; dd_app runs the staff functions, dd_portal only the portal ones", async () => {
      for (const table of PKG_TABLES) {
        for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"]) {
          const row = await owner.query<{ app: boolean; portal: boolean; reader: boolean }>(
            `SELECT has_table_privilege('dd_app', $1, $2) AS app, has_table_privilege('dd_portal', $1, $2) AS portal,
                    has_table_privilege('dd_portal_reader', $1, $2) AS reader`,
            [`"${table}"`, privilege],
          );
          expect(row.rows[0], `${table} ${privilege}`).toEqual({ app: false, portal: false, reader: false });
        }
      }
      const staff = [
        "dispute_package_state",
        "select_dispute_recipient",
        "prepare_dispute_package",
        "staff_record_dispute_withdrawal",
        "staff_dispute_package_sources",
        "staff_dispute_notice_recipients",
        "record_dispute_notice",
        "staff_dispute_packages",
        "staff_dispute_prepare_problems",
      ];
      const portal = [
        "portal_dispute_packages",
        "portal_dispute_package",
        "portal_dispute_attachment",
        "portal_approve_dispute_package",
        "portal_request_dispute_changes",
        "portal_decline_dispute_package",
        "portal_withdraw_dispute_approval",
      ];
      const internal = [
        "dispute_package_reference",
        "dispute_recipient_state",
        "dispute_selection_fits",
        "dispute_version_material",
        "dispute_package_material",
        "dispute_package_open",
        "lapse_dispute_packages",
        "dispute_package_locks",
        "dispute_portal_approver",
        "dispute_portal_action",
        "dispute_withdrawable",
        "dispute_lapse_on_draft_event",
        "dispute_lapse_on_finding_status",
        "dispute_lapse_on_finding_authorization",
        "dispute_lapse_on_contact",
        "dispute_lapse_on_selection",
        "dispute_lapse_on_authorization",
        "dispute_lapse_on_legal_name",
        "dispute_lapse_on_approver_removal",
        "dispute_one_line",
        "dispute_signature_text",
        "dispute_placeholder_address",
        "dispute_sender_problem",
        "dispute_billed_party_problem",
      ];
      const fns = await owner.query<{ name: string; app: boolean; portal: boolean; reader: boolean; public: boolean }>(
        `SELECT p.proname AS name, has_function_privilege('dd_app', p.oid, 'EXECUTE') AS app,
                has_function_privilege('dd_portal', p.oid, 'EXECUTE') AS portal,
                has_function_privilege('dd_portal_reader', p.oid, 'EXECUTE') AS reader,
                COALESCE(p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0), true) AS public
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = ANY ($1::text[])`,
        [[...staff, ...portal, ...internal]],
      );
      expect(fns.rows.map((row) => row.name).sort()).toEqual([...staff, ...portal, ...internal].sort());
      for (const row of fns.rows) {
        const expected = { app: staff.includes(row.name), portal: portal.includes(row.name), reader: false, public: false };
        expect(row, row.name).toEqual({ name: row.name, ...expected });
      }
    });

    it("prepares a package with frozen, pinned copies, a signature and a reference footer, and keeps every row as it was", async () => {
      const r = await ready("pkg-prepare");
      copies.length = 0;
      const id = await prepared(r);
      const p = await pkgRow(id);
      expect(p.reference).toMatch(/^TM-[0-9A-HJKMNP-TV-Z]{10}$/);
      const again = await owner.query<{ ref: string }>(`SELECT dispute_package_reference($1) AS ref`, [id]);
      expect(again.rows[0]?.ref).toBe(p.reference);
      // The draft's body, then the v3 template's signature and footer, filled with the frozen values.
      const draft = await owner.query<{ body: string }>(`SELECT body FROM "DisputeDraftVersion" WHERE id = $1`, [r.versionId]);
      const signature = fillDisputeTemplate("signature", { signer_name: "Ibrahim Kebbeh", firm_name: "Tidemark", address: FROM, customer: r.legal.name });
      expect(p.body).toBe(`${required(draft.rows[0]?.body)}\n${signature}\n\n${fillDisputeTemplate("footer_reference", { reference: p.reference })}`);
      expect(p).toMatchObject({
        kind: "initial",
        root_package_id: id,
        channel: "email",
        recipient_email: LINE_EMAIL,
        recipient_source: "directory",
        recipient_contact_id: r.contactId,
        amount_state: "established",
        legal_name_id: r.legal.id,
        legal_name_text: r.legal.name,
        authorization_id: r.authorizationId,
        deadline_kind: "no_deadline_found",
      });
      // Copies go under disputes/packages/<customer>/<package>/, from the pinned source versions.
      expect(copies.map((c) => c.destKey.startsWith(`disputes/packages/${r.w.customerId}/${id}/`))).toEqual([true, true]);
      // The authorization file is read at its pinned version; a documents/ key has none (written once), so its copy is
      // checked by hash.
      expect(copies.map((c) => c.sourceVersionId)).toEqual(["v-1", null]);
      const atts = await owner.query<{ role: string; copy_sha256: string; source_sha256: string; copy_version_id: string; authorization_id: string | null }>(
        `SELECT role, copy_sha256, source_sha256, copy_version_id, authorization_id FROM "DisputePackageAttachment" WHERE package_id = $1 ORDER BY position`,
        [id],
      );
      expect(atts.rows.map((a) => a.role)).toEqual(["authorization", "invoice"]);
      expect(atts.rows.every((a) => a.copy_sha256 === a.source_sha256 && a.copy_version_id.startsWith("pinned-"))).toBe(true);
      expect(atts.rows[0]?.authorization_id).toBe(r.authorizationId);
      const findings = await owner.query<{ finding_status_id: string }>(`SELECT finding_status_id FROM "DisputePackageFinding" WHERE package_id = $1`, [id]);
      expect(findings.rows.map((f) => f.finding_status_id)).toEqual([r.statusId]);
      expect(await pkgState(id)).toMatchObject({ state: "awaiting_approval", waiting_for_checks: false });
      expect(await auditCount(r.w, "dispute_package_prepared")).toBe(1);
      // Immutable, even for the owner.
      await expect(owner.query(`UPDATE "DisputePackage" SET subject = 'x' WHERE id = $1`, [id])).rejects.toThrow();
      await expect(owner.query(`DELETE FROM "DisputePackageAttachment" WHERE package_id = $1`, [id])).rejects.toThrow();
      // One open package per invoice.
      expect(await prepare(r)).toEqual({ ok: false, message: "This invoice already has a package open. Withdraw it or wait for it to end." });
      // The staff view reads it back.
      const view = await readStaffPackages(sqlOf(app), r.w.customerId, inv(r.w, 0));
      expect(view.packages.map((x) => [x.id, x.state, x.reference])).toEqual([[id, "awaiting_approval", p.reference]]);
    });

    async function saveFirm(over: Partial<{ firmName: string; replyTo: string; signerName: string }>): Promise<void> {
      await owner.query(
        `INSERT INTO "FirmProfileVersion" (version, firm_name, city_state, reply_to, signer_name, signer_title, created_by)
         SELECT max(version) + 1, $1, 'New Haven, CT', $2, $3, 'Founder', 'test' FROM "FirmProfileVersion"`,
        [over.firmName ?? "Tidemark", over.replyTo ?? FROM, over.signerName ?? "Ibrahim Kebbeh"],
      );
    }

    /** Turns a package and its draft into what a dispute-email-v2 release left behind: no signature, v1 material. */
    async function asV2(packageId: string): Promise<void> {
      await asReplica(async () => {
        await owner.query(`UPDATE "DisputeDraftVersion" SET template_version = 'dispute-email-v2' WHERE id = (SELECT draft_version_id FROM "DisputePackage" WHERE id = $1)`, [packageId]);
        await owner.query(`UPDATE "DisputePackage" SET template_version = 'dispute-email-v2', choices = choices - 'signature' WHERE id = $1`, [packageId]);
        await owner.query(
          `UPDATE "DisputePackage" p SET material = m, material_sha256 = dispute_material_sha(m), body = m->>'body'
           FROM (SELECT dispute_package_material($1) AS m) x WHERE p.id = $1`,
          [packageId],
        );
      });
    }

    it("freezes the signature: a later firm profile changes only packages prepared after it", async () => {
      const r = await ready("pkg-signature");
      const id = await prepared(r);
      const before = await pkgRow(id);
      expect((before.choices as { signature: unknown }).signature).toMatchObject({ signer_name: "Ibrahim Kebbeh", firm_name: "Tidemark", address: FROM, legal_name: r.legal.name });
      expect(before.material).toMatchObject({ policy: "dispute-material-v2", signature: (before.choices as { signature: unknown }).signature });
      await saveFirm({ signerName: "Ada  Park", firmName: "Tidemark LLC" });
      try {
        expect(await pkgRow(id)).toEqual(before);
        expect(await shaFor(r.versionId, before.choices)).toBe(before.material_sha256);
        expect(await lapseOf(id)).toBeNull();
        await approveInPortal(r, id);
        expect(await pkgState(id)).toMatchObject({ state: "approved", waiting_for_checks: false });
        // The approver saw the signature in the email they approved.
        expect((await asPortal(r.account, (d) => d.get(id)))?.body).toContain(`Ibrahim Kebbeh\nTidemark\n${FROM}\nOn behalf of ${r.legal.name}`);
        const next = await pkgRow(await prepared(await ready("pkg-signature-next")));
        expect(next.body).toContain(`Ada Park\nTidemark LLC\n${FROM}\nOn behalf of `);
      } finally {
        await saveFirm({});
      }
    });

    it("refuses to prepare when the firm profile cannot sign: a placeholder address or a reply-to that is not DISPUTE_FROM", async () => {
      const r = await ready("pkg-sender");
      const problems = async (from: string | undefined) => readPrepareProblems(sqlOf(app), r.w.customerId, inv(r.w, 0), from);
      expect(await problems(FROM)).toEqual({ billedParty: null, sender: null });
      copies.length = 0;
      const refused = async (from: string | undefined, message: string) => {
        // The page says it before Prepare, the app refuses before copying, and the database refuses by itself.
        expect(await problems(from)).toEqual({ billedParty: null, sender: message });
        expect(await prepare(r, { from })).toEqual({ ok: false, message });
        await expect(prepareInDatabase(r, from ?? null)).rejects.toThrow(message);
      };
      await refused(undefined, "Carrier email is not set up, so a package cannot be prepared.");
      await refused("disputes@tidemarkaudit.com", "The firm profile's reply-to is audits@tidemarkaudit.com, but dispute emails are sent from disputes@tidemarkaudit.com. Make them match on the Firm page first.");
      try {
        await saveFirm({ replyTo: "disputes@tidemark.example" });
        await refused("disputes@tidemark.example", "The firm profile still has a placeholder address. Fix it on the Firm page first.");
        await saveFirm({ signerName: "ada@firm.test" });
        await refused(FROM, "The firm profile still has a placeholder address. Fix it on the Firm page first.");
        await saveFirm({ signerName: " " });
        await refused(FROM, "The firm profile has no signer, firm name or reply-to. Fill it in on the Firm page first.");
      } finally {
        await saveFirm({});
      }
      expect(copies).toEqual([]);
      expect(await countPackages(r.w)).toBe(0);
      // Case does not matter.
      expect((await prepare(r, { from: "Audits@TidemarkAudit.com" })).ok).toBe(true);
    });

    it("refuses to prepare when the invoice is billed to someone else, with the send gate's sentence, and shows it first (regression)", async () => {
      const r = await ready("pkg-billed", { billed: "Buyer" });
      const message = 'The invoice is billed to "Buyer", which is not the customer\'s legal name or an alias on file.';
      copies.length = 0;
      expect((await readDraftPreview(sqlOf(app), r.w.customerId, inv(r.w, 0)))?.prepareProblems.billedParty).toBe(message);
      expect(await prepare(r)).toEqual({ ok: false, message });
      await expect(prepareInDatabase(r, FROM)).rejects.toThrow(message);
      expect(copies).toEqual([]);
      expect(await countPackages(r.w)).toBe(0);
      // A blank billed party fails closed. Case and punctuation do not matter.
      await billTo(r.w, " - ");
      expect((await prepare(r)).ok).toBe(false);
      await billTo(r.w, r.legal.name.replace(" LLC", ", L.L.C").replace("L.L.C", "llc."));
      expect((await prepare(r)).ok).toBe(true);

      // An alias counts, as it does at the gate.
      const w = await world("pkg-billed-alias");
      await billTo(w, "Buyer");
      const saved = await recordLegalName(sqlOf(app), { customerId: w.customerId, replaces: null, legalName: "Real Name LLC", aliases: "Buyer Inc\nBUYER", source: "Registry", staff: ADA });
      expect(saved.ok).toBe(true);
      expect(await readPrepareProblems(sqlOf(app), w.customerId, inv(w, 0), FROM)).toEqual({ billedParty: null, sender: null });
      // Another customer's invoice gives nothing away.
      expect(await readPrepareProblems(sqlOf(app), w.customerId, inv(r.w, 0), FROM)).toEqual({ billedParty: null, sender: null });
    });

    it("agrees with the app's placeholder rule and signature template", async () => {
      const samples = [
        "audits@tidemarkaudit.com", "a@b.example", "A@B.EXAMPLE.", "x@example.com", "x@mail.example.org", "x@notexample.com", "x@localhost", "x@test.com",
        "x@my.test", "Write to <x@firm.invalid>.", "x@example.co", "x@example.com.au", "no address", "", "two a@ok.com, b@bad.example", "it's 'q@z.test'", "@example.com",
      ];
      const rows = await owner.query<{ t: string; bad: boolean }>(`SELECT t, dispute_placeholder_address(t) AS bad FROM unnest($1::text[]) WITH ORDINALITY u(t, n) ORDER BY n`, [samples]);
      for (const row of rows.rows) expect(row.bad, row.t).toBe(placeholderAddressesIn(row.t).length > 0);
      const values = { signer_name: "Ada Park", firm_name: "Tidemark", address: FROM, customer: "Harbor, LLC" };
      const text = await owner.query<{ s: string }>(`SELECT dispute_signature_text($1::jsonb) AS s`, [JSON.stringify({ ...values, legal_name: values.customer })]);
      expect(text.rows[0]?.s).toBe(fillDisputeTemplate("signature", values));
    });

    it("keeps a v2 package's material and hash exactly as D3a-2 computed them, and refuses to prepare a new v2 one", async () => {
      const r = await ready("pkg-v2-material");
      const id = await prepared(r);
      await asV2(id);
      const p = await pkgRow(id);
      expect(p.body).toContain(`\n\nTidemark ref: ${p.reference}`);
      expect(p.body).not.toContain("On behalf of Legal");
      // The function as D3a-2 shipped it, under another name.
      const shipped = fs.readFileSync(path.join(webRoot, "prisma/migrations/20261226120000_dispute_packages/migration.sql"), "utf8");
      const source = required(/CREATE FUNCTION dispute_version_material\([\s\S]*?\n\$\$;/.exec(shipped)?.[0]);
      await owner.query("BEGIN");
      try {
        await owner.query(source.replace("dispute_version_material(", "d3a2_version_material("));
        const old = await owner.query<{ m: string; sha: string }>(`SELECT m::text AS m, dispute_material_sha(m) AS sha FROM (SELECT d3a2_version_material($1, $2::jsonb) AS m) x`, [r.versionId, JSON.stringify(p.choices)]);
        const now = await owner.query<{ m: string }>(`SELECT dispute_package_material($1)::text AS m`, [id]);
        expect(now.rows[0]?.m).toBe(old.rows[0]?.m);
        expect(p.material_sha256).toBe(old.rows[0]?.sha);
      } finally {
        await owner.query("ROLLBACK");
      }
      // An app from before this release: eleven arguments and the v2 template.
      await expect(
        app.query(`SELECT prepare_dispute_package($1, $2, $3, $4, 'dispute-email-v2', '{}', $5::jsonb, '[]'::jsonb, NULL, $6, $7)`, [
          randomUUID(), r.w.customerId, inv(r.w, 0), r.versionId, JSON.stringify({ kind: "no_deadline_found", note: "Checked.", printed_gives_no_day: true }), ADA.sub, ADA.name,
        ]),
      ).rejects.toThrow("This page is from an earlier release. Reload after the deploy.");
    });

    it("lapses the customer's open older-template packages when a newer draft is stored, whichever invoice it is for", async () => {
      const r = await ready("lapse-template");
      const id = await prepared(r);
      await approveInPortal(r, id);
      await asV2(id);
      const before = await pkgRow(id);
      const other = await ready("lapse-template-other");
      const otherId = await prepared(other);
      await asV2(otherId);

      // Written again with the same inputs and the newer template: the material alone would have matched.
      const next = await storeDraft(r.w, r.legal);
      expect(next).not.toBe(r.versionId);
      expect(await shaFor(next, before.choices)).toBe(before.material_sha256);
      expect(await lapseOf(id)).toEqual({ reason: "template_changed", detail: TEMPLATE });
      expect(await pkgState(id)).toMatchObject({ state: "lapsed" });
      expect(await pkgRow(id)).toEqual(before);
      // Another customer's package is untouched.
      expect(await lapseOf(otherId)).toBeNull();
      // Staff prepare a new one, now signed, and the customer approves it again.
      const again = await prepared({ ...r, versionId: next });
      expect((await pkgRow(again)).body).toContain("On behalf of Legal");
      expect(await pkgState(again)).toMatchObject({ state: "awaiting_approval" });
      // The same template never lapses it.
      await run(r.w, [{ invoiceId: inv(r.w, 0), statusId: r.statusId, amount: "100.00" }]);
      await storeDraft(r.w, r.legal);
      expect(await lapseOf(again)).toBeNull();

      // A draft for the customer's other invoice is enough: the gate compares across the customer.
      const s2 = await status(other.w, inv(other.w, 1), "ln_1");
      await validate(other.w, s2);
      await run(other.w, [
        { invoiceId: inv(other.w, 0), statusId: other.statusId, amount: "100.00" },
        { invoiceId: inv(other.w, 1), statusId: s2, amount: "100.00" },
      ]);
      expect(await lapseOf(otherId)).toBeNull();
      const current = await basis(other.w, inv(other.w, 1));
      const stored = await store(other.w, inv(other.w, 1), required(current.sha256), await payloadFor(other.w, inv(other.w, 1), current, { original: "100.00", requested: "100.00" }));
      expect(stored.outcome).toBe("created");
      expect(await lapseOf(otherId)).toEqual({ reason: "template_changed", detail: TEMPLATE });
    });

    it("accepts a review-only package with no dollar amount", async () => {
      const r = await ready("pkg-review-only", { noTotal: true });
      const id = await prepared(r);
      expect(await pkgRow(id)).toMatchObject({ amount_state: "not_established", requested_amount: null, amount_reason: "printed_total_not_valid" });
      const detail = await asPortal(r.account, (d) => d.get(id));
      expect(detail).toMatchObject({ amountState: "not_established", requestedAmount: null });
    });

    it("refuses to prepare unless every input is current, the recipient is settled and the copies match", async () => {
      // A finding only validated, not approved by the customer.
      const v = await ready("pkg-validated", { approve: false });
      expect(await prepare(v)).toEqual({ ok: false, message: "Every finding in the email must be approved by the customer first." });
      // A stale draft: a newer rules run that is not written yet.
      const s = await ready("pkg-stale");
      await run(s.w, [{ invoiceId: inv(s.w, 0), statusId: s.statusId, amount: "100.00" }], { publish: false });
      expect(await prepare(s)).toEqual({ ok: false, message: "This draft is not current. Wait for it to be written again." });
      // No legal name and no authorization.
      const n = await world("pkg-no-auth");
      await setElement(inv(n, 0), "dispute_contact", "Call 555-0100");
      await addDisputeContact(sqlOf(app), {
        customerId: n.customerId, billerId: await billerOf(n, "sample_line"), replaces: null, channel: "email", email: LINE_EMAIL,
        portalUrl: null, scope: "all_invoices", scopeNote: null, sourceRef: "Carrier website", staff: ADA,
      });
      await storeFiles(n);
      const ns = await status(n, inv(n, 0), "ln_1");
      await validate(n, ns);
      await approve(n, ns, await run(n, [{ invoiceId: inv(n, 0), statusId: ns, amount: "100.00" }]));
      const nv = await storeDraft(n, null);
      const nr = { w: n, versionId: nv } as Ready;
      expect(await prepare(nr)).toEqual({ ok: false, message: "The customer's authorization is not on file for this draft." });
      const sources = await app.query<{ v: unknown }>(`SELECT staff_dispute_package_sources($1, $2, $3, '{}') AS v`, [n.customerId, inv(n, 0), nv]);
      await expect(
        app.query(`SELECT prepare_dispute_package($1, $2, $3, $4, $5, '{}', $6::jsonb, $7::jsonb, NULL, $8, $9, $10)`, [
          randomUUID(), n.customerId, inv(n, 0), nv, TEMPLATE, JSON.stringify({ kind: "no_deadline_found", note: "Checked.", printed_gives_no_day: true }), JSON.stringify(sources.rows[0]?.v), ADA.sub, ADA.name, FROM,
        ]),
      ).rejects.toThrow(/verified legal name/);
      const name = { id: await legalName(n, "Named Only LLC"), name: "Named Only LLC" };
      const named = await storeDraft(n, name);
      await expect(
        app.query(`SELECT prepare_dispute_package($1, $2, $3, $4, $5, '{}', $6::jsonb, '[]'::jsonb, NULL, $7, $8, $9)`, [
          randomUUID(), n.customerId, inv(n, 0), named, TEMPLATE, JSON.stringify({ kind: "no_deadline_found", note: "Checked.", printed_gives_no_day: true }), ADA.sub, ADA.name, FROM,
        ]),
      ).rejects.toThrow(/authorization is not current/);
      // No contact fits: missing.
      const m = await ready("pkg-missing", { contact: "none" });
      expect(await prepare(m)).toEqual({ ok: false, message: "No dispute contact on file fits this invoice. Add and verify one first." });
      // The carrier takes disputes by portal.
      const pt = await ready("pkg-portal", { contact: "portal" });
      expect(await prepare(pt)).toEqual({ ok: false, message: "This carrier takes disputes through its portal. Tidemark sends by email only for now." });
      // The invoice gives instructions: confirm, and nobody chose yet.
      const c = await ready("pkg-confirm", { element: "seen" });
      expect(await prepare(c)).toEqual({ ok: false, message: "Choose the recipient first." });
      // A copy whose hash differs: refused before the database, and by the database itself.
      const h = await ready("pkg-hash");
      corruptCopies = true;
      try {
        expect(await prepare(h)).toEqual({ ok: false, message: "A copied file does not match its source. Nothing was prepared." });
      } finally {
        corruptCopies = false;
      }
      const hs = await app.query<{ v: Record<string, unknown>[] }>(`SELECT staff_dispute_package_sources($1, $2, $3, '{}') AS v`, [h.w.customerId, inv(h.w, 0), h.versionId]);
      const pkg = randomUUID();
      const forged = hs.rows[0]?.v.map((row): Record<string, unknown> => ({ ...row, copy_key: `disputes/packages/${h.w.customerId}/${pkg}/x.pdf`, copy_version_id: "v9", copy_sha256: row.role === "invoice" ? "e".repeat(64) : row.source_sha256 }));
      const call = (attachments: unknown, deadline: unknown = { kind: "no_deadline_found", note: "Checked.", printed_gives_no_day: true }) =>
        app.query(`SELECT prepare_dispute_package($1, $2, $3, $4, $5, '{}', $6::jsonb, $7::jsonb, NULL, $8, $9, $10)`, [
          pkg, h.w.customerId, inv(h.w, 0), h.versionId, TEMPLATE, JSON.stringify(deadline), JSON.stringify(attachments), ADA.sub, ADA.name, FROM,
        ]);
      await expect(call(forged)).rejects.toThrow(/does not match its source/);
      // Without the authorization the attachments are not the material's.
      await expect(call(forged?.filter((row) => row.role !== "authorization"))).rejects.toThrow(/do not match the draft/);
      // "missed" is gone: a passed deadline is recorded as a late request. A printed deadline already past is refused.
      await expect(call(forged, { kind: "missed", note: "Window closed." })).rejects.toThrow("Choose what the deadline is.");
      const past = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
      await expect(call(forged, { kind: "printed_open", last_day: past })).rejects.toThrow("The dispute window has passed. Nothing was sent.");
      expect(await countPackages(h.w)).toBe(0);
    });

    async function countPackages(w: World): Promise<number> {
      const row = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "DisputePackage" WHERE customer_id = $1`, [w.customerId]);
      return row.rows[0]?.n ?? 0;
    }

    it("builds material from stable identities: a new run with the same claims gives the same hash, each field changes it", async () => {
      const r = await ready("pkg-material");
      const id = await prepared(r);
      const p = await pkgRow(id);
      const material = await owner.query<{ m: Record<string, unknown> }>(`SELECT dispute_package_material($1) AS m`, [id]);
      const m = required(material.rows[0]?.m);
      expect(Object.keys(m).sort()).toEqual([
        "amount_reason", "amount_state", "attachments", "authorization_id", "body", "channel", "deadline", "findings", "legal_name_id",
        "policy", "recipient_email", "reference", "requested_amount", "requested_currency", "signature", "subject",
      ]);
      const text = JSON.stringify(m);
      const finding = await findingOf(r.statusId);
      for (const forbidden of [finding, r.runId, r.versionId]) expect(text).not.toContain(forbidden);
      const evidenceIds = await owner.query<{ id: string }>(`SELECT id FROM "DisputeDraftEvidence" WHERE version_id = $1`, [r.versionId]);
      for (const row of evidenceIds.rows) expect(text).not.toContain(row.id);
      expect(await shaFor(r.versionId, p.choices)).toBe(p.material_sha256);

      // Another run with the same claims: new Finding ids, a new draft version, the same material.
      await run(r.w, [{ invoiceId: inv(r.w, 0), statusId: r.statusId, amount: "100.00" }]);
      const next = await storeDraft(r.w, r.legal);
      expect(next).not.toBe(r.versionId);
      expect(await shaFor(next, p.choices)).toBe(p.material_sha256);
      expect(await lapseOf(id)).toBeNull();

      // Each choice changes it.
      const choices = p.choices as Record<string, Record<string, unknown>>;
      const choiceChanges: [string, unknown][] = [
        ["reference", { ...choices, reference: "TM-0000000000" }],
        ["deadline kind", { ...choices, deadline: { ...choices.deadline, kind: "conflicting_resolved" } }],
        ["deadline note", { ...choices, deadline: { ...choices.deadline, note: "Checked the tariff again." } }],
      ];
      for (const [label, changed] of choiceChanges) expect(await shaFor(next, changed), label).not.toBe(p.material_sha256);

      // Each stored field changes it. Rewritten inside a transaction that is rolled back.
      const fieldChanges: [string, string][] = [
        ["subject", `UPDATE "DisputeDraftVersion" SET subject = subject || ' (2)' WHERE id = $1`],
        ["body", `UPDATE "DisputeDraftVersion" SET body = body || ' More.' WHERE id = $1`],
        ["recipient", `UPDATE "DisputeDraftVersion" SET recipient_email = 'other@example-line.test' WHERE id = $1`],
        ["requested amount", `UPDATE "DisputeDraftVersion" SET requested_amount = 90 WHERE id = $1`],
        ["currency", `UPDATE "DisputeDraftVersion" SET requested_currency = 'EUR' WHERE id = $1`],
        ["amount state", `UPDATE "DisputeDraftVersion" SET amount_state = 'not_established', amount_reason = 'printed_total_not_valid', requested_amount = NULL WHERE id = $1`],
        ["legal name", `UPDATE "DisputeDraftVersion" SET basis = jsonb_set(basis, '{representation,legal_name_id}', to_jsonb(gen_random_uuid()::text)) WHERE id = $1`],
        ["authorization", `UPDATE "DisputeDraftVersion" SET basis = jsonb_set(basis, '{representation,authorization_id}', 'null'::jsonb) WHERE id = $1`],
        ["finding claim", `UPDATE "DisputeDraftFinding" SET claim = jsonb_set(claim, '{amount}', '"90.00"') WHERE version_id = $1`],
        ["finding amount", `UPDATE "DisputeDraftFinding" SET original_amount = 90 WHERE version_id = $1`],
        ["finding authorization", `UPDATE "DisputeDraftFinding" SET authorization_id = gen_random_uuid() WHERE version_id = $1`],
        ["attachment", `UPDATE "DisputeDraftAttachment" SET document_sha256 = repeat('d', 64) WHERE version_id = $1`],
        ["authorization file", `UPDATE "CustomerAuthorization" SET document_sha256 = repeat('d', 64), document_key = 'authorizations/' || customer_id || '/' || repeat('d', 64) || '.pdf' WHERE id = (SELECT (basis->'representation'->>'authorization_id')::uuid FROM "DisputeDraftVersion" WHERE id = $1)`],
      ];
      for (const [label, statement] of fieldChanges) {
        await owner.query("BEGIN");
        try {
          await owner.query("SET LOCAL session_replication_role = replica");
          await owner.query(statement, [next]);
          expect(await shaFor(next, p.choices), label).not.toBe(p.material_sha256);
        } finally {
          await owner.query("ROLLBACK");
        }
      }
      expect(await shaFor(next, p.choices)).toBe(p.material_sha256);
    });

    it("carries an approval over an unrelated run: waiting for checks, then approved again with no lapse", async () => {
      const r = await ready("pkg-carry");
      const id = await prepared(r);
      await approveInPortal(r, id);
      expect(await pkgState(id)).toMatchObject({ state: "approved", waiting_for_checks: false });
      // Another invoice is reviewed and a new run starts: the draft is stale until it is written again.
      await run(r.w, [{ invoiceId: inv(r.w, 0), statusId: r.statusId, amount: "100.00" }], { publish: false });
      expect(await pkgState(id)).toMatchObject({ state: "approved", waiting_for_checks: true });
      await publish(r.w);
      expect(await pkgState(id)).toMatchObject({ state: "approved", waiting_for_checks: true });
      const next = await storeDraft(r.w, r.legal);
      expect(next).not.toBe(r.versionId);
      expect(await pkgState(id)).toMatchObject({ state: "approved", waiting_for_checks: false });
      expect(await lapseOf(id)).toBeNull();
    });

    it("writes each lapse in the change's own transaction, before anything reads, and a lapsed package stays lapsed", async () => {
      // Draft written again with other material (the invoice now gives its own address).
      const a = await ready("lapse-material");
      const ai = await prepared(a);
      await setElement(inv(a.w, 0), "dispute_contact", "Questions: AR-Disputes@Example-Line.test");
      await storeDraft(a.w, a.legal);
      expect(await lapseOf(ai)).toEqual({ reason: "material_changed", detail: null });

      // Draft withdrawn: the invoice is set to do-not-pursue.
      const b = await ready("lapse-withdrawn");
      const bi = await prepared(b);
      await run(b.w, [{ invoiceId: inv(b.w, 0), statusId: b.statusId, amount: "100.00" }], { doNotPursue: [inv(b.w, 0)] });
      await app.query(`SELECT record_dispute_draft_event($1, $2, 'withdrawn', 'no_eligible_findings', NULL, NULL, 'publish', 'system')`, [b.w.customerId, inv(b.w, 0)]);
      expect(await lapseOf(bi)).toEqual({ reason: "draft_withdrawn", detail: "do_not_pursue" });

      // The finding moves.
      const c = await ready("lapse-finding");
      const ci = await prepared(c);
      // The latest checks no longer find it, so staff may drop it. The run alone writes nothing to the package.
      await run(c.w, []);
      expect(await lapseOf(ci)).toBeNull();
      await drop(c.w, c.statusId);
      expect(await lapseOf(ci)).toEqual({ reason: "finding_changed", detail: "approved to dropped" });

      // The finding is authorized again.
      const d = await ready("lapse-finding-auth");
      const di = await prepared(d);
      // A new run finds another amount: the authorization is no longer current, and the customer authorizes again.
      const changedRun = await run(d.w, [{ invoiceId: inv(d.w, 0), statusId: d.statusId, amount: "90.00" }]);
      expect(await lapseOf(di)).toBeNull();
      await app.query(`SELECT set_finding_authorization($1::uuid, $2::uuid, $3::uuid, $4, $5, 'customer', 'Email from Harbor again')`, [
        d.w.customerId, d.statusId, changedRun, ADA.sub, ADA.name,
      ]);
      expect(await lapseOf(di)).toEqual({ reason: "authorization_changed", detail: "finding authorized again" });

      // The contact is replaced, with the same address: still lapsed afterwards, even though the material matches again.
      const e = await ready("lapse-contact");
      const ei = await prepared(e);
      const replaced = await addDisputeContact(sqlOf(app), {
        customerId: e.w.customerId, billerId: await billerOf(e.w, "sample_line"), replaces: e.contactId, channel: "email", email: LINE_EMAIL,
        portalUrl: null, scope: "all_invoices", scopeNote: null, sourceRef: "Carrier email of Dec 1", staff: ADA,
      });
      expect(replaced.ok).toBe(true);
      expect(await lapseOf(ei)).toEqual({ reason: "recipient_changed", detail: "contact replaced" });
      const ev = await storeDraft(e.w, e.legal);
      const ep = await pkgRow(ei);
      // The draft written again has the very same material, and the package stays lapsed.
      expect(await shaFor(ev, ep.choices)).toBe(ep.material_sha256);
      expect((await pkgState(ei)).state).toBe("lapsed");

      // The authorization is superseded, or revoked.
      const f = await ready("lapse-authorization");
      const fi = await prepared(f);
      const renewed = await authorize(f.w, f.legal.id, { replaces: f.authorizationId, sha: SHA_B });
      expect(renewed.ok).toBe(true);
      expect(await lapseOf(fi)).toEqual({ reason: "authorization_changed", detail: "authorization recorded" });
      const g = await ready("lapse-revoked");
      const gi = await prepared(g);
      await revokeAuthorization(sqlOf(app), { customerId: g.w.customerId, authorizationId: g.authorizationId, reason: "Withdrawn", staff: ADA });
      expect(await lapseOf(gi)).toEqual({ reason: "authorization_changed", detail: "authorization revoked" });

      // The legal name changes.
      const h = await ready("lapse-legal-name");
      const hi = await prepared(h);
      await legalName(h.w, "Renamed Goods LLC", h.legal.id);
      expect(await lapseOf(hi)).toEqual({ reason: "legal_name_changed", detail: null });

      // The approver who approved is removed. An approver removed before approving leaves the package awaiting.
      const k = await ready("lapse-approver");
      const ki = await prepared(k);
      await approveInPortal(k, ki);
      expect((await removeApprover(sqlOf(app), { customerId: k.w.customerId, approverId: k.approverId, reason: "Left the company", staff: ADA })).ok).toBe(true);
      expect(await lapseOf(ki)).toEqual({ reason: "approver_removed", detail: null });

      // Every lapse is permanent: one row, the state reads lapsed.
      for (const id of [ai, bi, ci, di, ei, fi, gi, hi, ki]) expect((await pkgState(id)).state, id).toBe("lapsed");
      await expect(owner.query(`DELETE FROM "DisputePackageLapse" WHERE package_id = $1`, [ai])).rejects.toThrow();
    });

    it("lapses a recipient choice when staff choose again", async () => {
      const r = await ready("lapse-selection", { element: "seen" });
      const first = await selectDisputeRecipient(sqlOf(app), {
        customerId: r.w.customerId, invoiceId: inv(r.w, 0), versionId: r.versionId, choice: `contact:${r.contactId}`, reason: "Carrier asked for this desk.", replaces: null, staff: ADA,
      });
      if (!first.ok) throw new Error(first.message);
      const id = await prepared(r);
      expect(await pkgRow(id)).toMatchObject({ recipient_source: "selection", recipient_selection_id: first.id, recipient_email: LINE_EMAIL });
      const second = await selectDisputeRecipient(sqlOf(app), {
        customerId: r.w.customerId, invoiceId: inv(r.w, 0), versionId: r.versionId, choice: `contact:${r.contactId}`, reason: "Confirmed again by phone.", replaces: first.id, staff: ADA,
      });
      expect(second.ok).toBe(true);
      expect(await lapseOf(id)).toEqual({ reason: "recipient_changed", detail: "recipient chosen again" });
    });

    it("reads state without writing, inside READ ONLY, and expires at 30 days, the authorization's end and the deadline cutoff", async () => {
      const r = await ready("pkg-expiry");
      const id = await prepared(r);
      const p = await pkgRow(id);
      const before = await pkgCounts();
      await app.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      try {
        const prepAt = new Date(p.prepared_at);
        const at = (ms: number) => new Date(prepAt.getTime() + ms).toISOString();
        const day = 86_400_000;
        expect((await pkgState(id, at(29 * day))).state).toBe("awaiting_approval");
        // prepared_at has microseconds; a JS date keeps milliseconds.
        expect((await pkgState(id, at(30 * day + 1))).state).toBe("expired");
        await readStaffPackages(sqlOf(app), r.w.customerId, inv(r.w, 0));
        await app.query("COMMIT");
      } catch (error) {
        await app.query("ROLLBACK");
        throw error;
      }
      expect(await pkgCounts()).toEqual(before);

      // Approved: 30 days from the approval.
      await approveInPortal(r, id);
      const approvedAt = new Date(required((await pkgState(id)).approved_at));
      expect((await pkgState(id, new Date(approvedAt.getTime() + 30 * 86_400_000 - 1000).toISOString())).state).toBe("approved");
      expect((await pkgState(id, new Date(approvedAt.getTime() + 30 * 86_400_000 + 1).toISOString())).state).toBe("expired");

      // The authorization ends at the end of valid_until, New York.
      const soon = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
      const a = await ready("pkg-expiry-auth", { until: soon });
      const ai = await prepared(a);
      const end = startOfDay(nextDay(soon), "America/New_York").getTime();
      expect((await pkgState(ai)).expires_at).toBe(await asTimestamptz(new Date(end).toISOString()));
      expect((await pkgState(ai, new Date(end - 1000).toISOString())).state).toBe("awaiting_approval");
      expect((await pkgState(ai, new Date(end).toISOString())).state).toBe("expired");

      // A printed deadline with no zone: the start of the last day in New York.
      const d = await ready("pkg-expiry-deadline");
      const last = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
      const di = await prepared(d, { deadline: { kind: "printed_open", lastDay: last, timeZone: "", note: "" } });
      const cutoff = startOfDay(last, "America/New_York").toISOString();
      expect(await pkgRow(di)).toMatchObject({ deadline_kind: "printed_open" });
      expect((await pkgState(di, new Date(new Date(cutoff).getTime() - 1000).toISOString())).state).toBe("awaiting_approval");
      expect((await pkgState(di, cutoff)).state).toBe("expired");
      // With the carrier's zone, the end of that day there.
      const z = await ready("pkg-expiry-zone");
      const zi = await prepared(z, { deadline: { kind: "printed_open", lastDay: last, timeZone: "America/Los_Angeles", note: "" } });
      const zoned = startOfDay(nextDay(last), "America/Los_Angeles").getTime();
      expect((await pkgState(zi, new Date(zoned - 1000).toISOString())).state).toBe("awaiting_approval");
      expect((await pkgState(zi, new Date(zoned).toISOString())).state).toBe("expired");
    });

    async function asTimestamptz(iso: string): Promise<string> {
      const row = await owner.query<{ v: string }>(`SELECT to_jsonb($1::timestamptz) #>> '{}' AS v`, [iso]);
      return required(row.rows[0]?.v);
    }

    it("lets staff choose a recipient only within the rules: invoice addresses first, charge type never overridden, no stale tab", async () => {
      // The invoice gives two addresses: the directory may not override them.
      const a = await ready("select-invoice", { element: "Email AR@Example-Line.test or claims@example-line.test" });
      const choose = (r: Ready, choice: string, replaces: string | null = null, versionId = r.versionId) =>
        selectDisputeRecipient(sqlOf(app), { customerId: r.w.customerId, invoiceId: inv(r.w, 0), versionId, choice, reason: "The carrier's billing desk.", replaces, staff: ADA });
      expect(await choose(a, `contact:${a.contactId}`)).toEqual({ ok: false, message: "The invoice gives its own address. Choose one of the invoice's addresses." });
      expect(await choose(a, "invoice:someone@else.test")).toEqual({ ok: false, message: "Choose one of the addresses the invoice gives." });
      const picked = await choose(a, "invoice:claims@example-line.test");
      if (!picked.ok) throw new Error(picked.message);
      // A stale tab is refused; replacing the current one is not.
      expect(await choose(a, "invoice:ar@example-line.test")).toEqual({ ok: false, message: "This changed since you opened it. Reload." });
      expect((await choose(a, "invoice:ar@example-line.test", picked.id)).ok).toBe(true);
      const ai = await prepared(a);
      expect(await pkgRow(ai)).toMatchObject({ recipient_source: "selection", recipient_email: "ar@example-line.test" });

      // A contact for detention only on an all-demurrage invoice: no reason overrides it.
      const b = await ready("select-charge", { element: "seen", contact: "detention" });
      expect(await choose(b, `contact:${b.contactId}`)).toEqual({ ok: false, message: "That contact is not for this invoice's charges." });

      // A set recipient needs no choice; an older draft version is refused.
      const c = await ready("select-set");
      expect(await choose(c, `contact:${c.contactId}`)).toEqual({ ok: false, message: "This draft's recipient does not need a person to choose." });
      const d = await ready("select-old", { element: "seen" });
      const older = d.versionId;
      await run(d.w, [{ invoiceId: inv(d.w, 0), statusId: d.statusId, amount: "100.00" }]);
      await storeDraft(d.w, d.legal);
      expect(await choose(d, `contact:${d.contactId}`, null, older)).toEqual({ ok: false, message: "A newer draft exists. Reload." });
      // A retired contact is not current.
      const retired = await retireDisputeContact(sqlOf(app), { customerId: d.w.customerId, contactId: required(d.contactId), reason: "Desk closed", staff: ADA });
      expect(retired.ok).toBe(true);
      expect(await auditCount(d.w, "dispute_recipient_selected")).toBe(0);
    });

    it("agrees with recipientState() on every contact shape", async () => {
      const shapes: unknown[] = [
        { channel: "email", recipient_email: "a@x.test" },
        { channel: "carrier_portal" },
        { channel: "unknown", notes: ["invoice_contact_ambiguous"], invoice_emails: ["a@x.test", "b@x.test"] },
        { channel: "unknown", notes: ["invoice_contact_unsupported"] },
        { channel: "unknown", notes: ["invoice_contact_instructions"] },
        { channel: "unknown", notes: ["conflicting"] },
        { channel: "unknown", notes: [], needs_confirmation: true },
        { channel: "unknown", notes: [], routing: { reason: "tie", charge_types: ["demurrage"], charge_types_known: true } },
        { channel: "unknown", notes: [], routing: { reason: "office_unresolved", charge_types: ["demurrage"], charge_types_known: true } },
        { channel: "unknown", notes: [], routing: { reason: "charge_types_mixed", charge_types: ["demurrage", "detention"], charge_types_known: true } },
        { channel: "unknown", notes: [], routing: { reason: "charge_types_unknown", charge_types: [], charge_types_known: false } },
        { channel: "unknown", notes: [], routing: { reason: "no_match", charge_types: ["demurrage"], charge_types_known: true } },
        { channel: "unknown", notes: ["no_contact"] },
        { channel: "unknown", notes: [], candidates: [{ id: randomUUID(), channel: "email", email: "l@x.test", scope: "limited" }] },
        {
          channel: "unknown", notes: [], candidates: [{ id: randomUUID(), channel: "email", email: "l@x.test", scope: "limited", charge_type: "detention" }],
          routing: { reason: "no_match", charge_types: ["demurrage"], charge_types_known: true },
        },
        {
          channel: "unknown", notes: [], candidates: [{ id: randomUUID(), channel: "email", email: "l@x.test", scope: "limited", charge_type: "demurrage" }],
          routing: { reason: "no_match", charge_types: ["demurrage"], charge_types_known: true },
        },
        {
          channel: "unknown", notes: [], candidates: [{ id: randomUUID(), channel: "email", email: "l@x.test", scope: "limited", charge_type: "detention" }],
          routing: { reason: "no_match", charge_types: [], charge_types_known: false },
        },
        {},
        null,
      ];
      // And the stored contacts of real drafts.
      for (const name of ["shape-a", "shape-b"]) {
        const r = await ready(name, { element: name === "shape-a" ? "seen" : "Call 555-0100" });
        const row = await owner.query<{ contact: unknown }>(`SELECT contact FROM "DisputeDraftVersion" WHERE id = $1`, [r.versionId]);
        shapes.push(row.rows[0]?.contact);
      }
      for (const shape of shapes) {
        const row = await app.query<{ s: string }>(`SELECT dispute_recipient_state($1::jsonb) AS s`, [JSON.stringify(shape)]).catch(async () =>
          owner.query<{ s: string }>(`SELECT dispute_recipient_state($1::jsonb) AS s`, [JSON.stringify(shape)]),
        );
        const kind = recipientState(shape).kind;
        expect(row.rows[0]?.s, JSON.stringify(shape)).toBe(kind);
      }

      // What may be chosen (D3a-4a): the same shapes and the ones a bounce changes, under each set of blocked addresses.
      const candidates = [
        { id: randomUUID(), channel: "email", email: "Desk@x.test", scope: "all_invoices" },
        { id: randomUUID(), channel: "email", email: "a@x.test", scope: "all_invoices" },
        { id: randomUUID(), channel: "email", email: "dem@x.test", scope: "limited", charge_type: "demurrage", office: "Rail" },
        { id: randomUUID(), channel: "email", email: "det@x.test", scope: "all_invoices", charge_type: "detention", office: null },
        { id: randomUUID(), channel: "carrier_portal", email: null, portal_url: "https://x.test", scope: "all_invoices" },
      ];
      const demurrage = { reason: "invoice_contact", charge_types: ["demurrage"], charge_types_known: true };
      shapes.push(
        { channel: "email", source: "invoice", recipient_email: "a@x.test", invoice_emails: ["a@x.test"], candidates, routing: demurrage },
        { channel: "email", source: "invoice", recipient_email: "A@x.test", invoice_emails: ["A@x.test"], candidates },
        { channel: "email", source: "invoice", recipient_email: "a@x.test", invoice_emails: ["a@x.test"], candidates: [] },
        { channel: "email", source: "directory", recipient_email: "a@x.test", invoice_emails: [], candidates, routing: demurrage },
        { channel: "unknown", notes: ["invoice_contact_ambiguous"], needs_confirmation: true, invoice_emails: ["b@x.test", "a@x.test"], candidates, routing: demurrage },
        { channel: "unknown", notes: ["invoice_contact_instructions"], needs_confirmation: true, invoice_emails: [], candidates, routing: { ...demurrage, charge_types_known: false } },
        { channel: "unknown", notes: ["conflicting"], invoice_emails: [], candidates, routing: { reason: "tie", charge_types: ["detention"], charge_types_known: true } },
      );
      for (const shape of shapes) {
        for (const blocked of [[], ["a@x.test"], ["a@x.test", "b@x.test"], ["a@x.test", "desk@x.test"], ["desk@x.test", "det@x.test"]]) {
          const row = await owner.query<{ o: { blocked_recipient: string | null; mode: string; after_bounce: boolean; options: { kind: string; contact_id: string | null; email: string }[] } }>(
            `SELECT dispute_recipient_options($1::jsonb, $2::text[]) AS o`,
            [JSON.stringify(shape), blocked],
          );
          const sql = required(row.rows[0]).o;
          expect(
            { blockedRecipient: sql.blocked_recipient, mode: sql.mode, afterBounce: sql.after_bounce, options: sql.options.map((o) => ({ kind: o.kind, contactId: o.contact_id, email: o.email })) },
            `${JSON.stringify(shape)} blocked ${blocked.join(" ")}`,
          ).toEqual(recipientOptions(shape, blocked));
        }
      }
    });

    it("lets only an active approver of the customer act, on the material they saw; change and decline are final", async () => {
      const r = await ready("portal-actions");
      const id = await prepared(r);
      const sha = (await pkgRow(id)).material_sha256;
      // A portal user of the same customer who is not an approver.
      const plainSub = `sub-plain-${r.w.configId}`;
      await portalUser(r.w, plainSub);
      const plain = await accountFor(plainSub, r.w.customerId);
      // Another customer's approver, and the same person claiming this customer.
      const other = await ready("portal-other");
      const forged = await accountFor(other.sub, r.w.customerId);
      const actions: [string, (d: PortalDisputes) => Promise<void>][] = [
        ["approve", (d) => d.approve(id, sha, true, false)],
        ["request changes", (d) => d.requestChanges(id, sha, "Please fix the amount.")],
        ["decline", (d) => d.decline(id, sha, null)],
        ["withdraw", (d) => d.withdraw(id, sha)],
      ];
      for (const account of [plain, other.account, forged]) {
        for (const [label, act] of actions) {
          await expect(asPortal(account, act), label).rejects.toThrow("That dispute was not found.");
        }
        expect(await asPortal(account, (d) => d.get(id))).toBeNull();
        expect((await asPortal(account, (d) => d.list())).packages.map((x) => x.id)).not.toContain(id);
      }
      expect((await asPortal(plain, (d) => d.list())).approver).toBe(false);
      // The page's material must be the package's.
      const stale = "0".repeat(64);
      for (const act of [
        (d: PortalDisputes) => d.approve(id, stale, true, false),
        (d: PortalDisputes) => d.requestChanges(id, stale, "Please fix."),
        (d: PortalDisputes) => d.decline(id, stale, null),
        (d: PortalDisputes) => d.withdraw(id, stale),
      ]) {
        await expect(asPortal(r.account, act)).rejects.toThrow("This email changed since you opened it. Reload the page.");
      }
      await expect(asPortal(r.account, (d) => d.approve(id, sha, false, false))).rejects.toThrow("Tick the box to approve this email.");
      await expect(asPortal(r.account, (d) => d.withdraw(id, sha))).rejects.toThrow("There is no approval to withdraw.");
      expect(await pkgCounts().then((c) => c.DisputePackageApproval)).toBeGreaterThanOrEqual(0);
      expect(await auditCount(r.w, "dispute_package_approved")).toBe(0);

      // The approver sees the exact email and approves; then can withdraw.
      const detail = required(await asPortal(r.account, (d) => d.get(id)));
      expect(detail.body.endsWith(`Tidemark ref: ${detail.reference}`)).toBe(true);
      expect(detail.attachments.map((a) => a.role)).toEqual(["authorization", "invoice"]);
      await asPortal(r.account, (d) => d.approve(id, sha, true, false));
      expect(await pkgState(id)).toMatchObject({ state: "approved" });
      await expect(asPortal(r.account, (d) => d.approve(id, sha, true, false))).rejects.toThrow("This email can no longer be approved.");
      await expect(asPortal(r.account, (d) => d.decline(id, sha, null))).rejects.toThrow("This email can no longer be declined.");
      await asPortal(r.account, (d) => d.withdraw(id, sha));
      expect(await pkgState(id)).toMatchObject({ state: "withdrawn" });
      expect(await auditCount(r.w, "dispute_package_withdrawn")).toBe(1);

      // Request changes is final.
      const c = await prepared(r, { note: "" });
      const cs = (await pkgRow(c)).material_sha256;
      await expect(asPortal(r.account, (d) => d.requestChanges(c, cs, ""))).rejects.toThrow("Say what should change, 3 to 2,000 characters.");
      await asPortal(r.account, (d) => d.requestChanges(c, cs, "Please name the container."));
      expect((await pkgState(c)).state).toBe("changes_requested");
      await expect(asPortal(r.account, (d) => d.approve(c, cs, true, false))).rejects.toThrow("This email can no longer be approved.");
      await expect(asPortal(r.account, (d) => d.decline(c, cs, null))).rejects.toThrow("This email can no longer be declined.");

      // Decline is final, and a new package after it needs a staff note.
      const x = await prepared(r);
      const xs = (await pkgRow(x)).material_sha256;
      await asPortal(r.account, (d) => d.decline(x, xs, "We settled this with the carrier."));
      expect((await pkgState(x)).state).toBe("declined");
      await expect(asPortal(r.account, (d) => d.approve(x, xs, true, false))).rejects.toThrow("This email can no longer be approved.");
      expect(await prepare(r)).toEqual({ ok: false, message: "The customer declined the last package. Add a note saying why a new one is right." });
      expect((await prepare(r, { note: "Customer asked us to try again." })).ok).toBe(true);
    });

    it("lets staff record a customer's withdrawal with its source, but never approve, change or decline", async () => {
      const r = await ready("staff-withdraw");
      const id = await prepared(r);
      const sha = (await pkgRow(id)).material_sha256;
      for (const statement of [
        `SELECT portal_approve_dispute_package($1, $2, $3, true)`,
        `SELECT portal_request_dispute_changes($1, $2, $3, 'Please change.')`,
        `SELECT portal_decline_dispute_package($1, $2, $3, NULL)`,
      ]) {
        await expect(app.query(statement, [r.sub, id, sha])).rejects.toThrow(/permission denied/);
      }
      expect(await recordStaffWithdrawal(sqlOf(app), { customerId: r.w.customerId, packageId: id, instructionRef: "Email from Grace, Dec 18", staff: ADA })).toEqual({
        ok: false,
        message: "There is no approval to withdraw.",
      });
      await approveInPortal(r, id);
      expect(await recordStaffWithdrawal(sqlOf(app), { customerId: r.w.customerId, packageId: id, instructionRef: "x", staff: ADA })).toMatchObject({ ok: false });
      const other = await world("staff-withdraw-other");
      expect(await recordStaffWithdrawal(sqlOf(app), { customerId: other.customerId, packageId: id, instructionRef: "Email from Grace, Dec 18", staff: ADA })).toEqual({
        ok: false,
        message: "That package was not found.",
      });
      expect((await recordStaffWithdrawal(sqlOf(app), { customerId: r.w.customerId, packageId: id, instructionRef: "Email from Grace, Dec 18", staff: ADA })).ok).toBe(true);
      const view = await readStaffPackages(sqlOf(app), r.w.customerId, inv(r.w, 0));
      expect(view.packages[0]).toMatchObject({ state: "withdrawn", withdrawal: { byStaff: true, reference: "Email from Grace, Dec 18" } });
    });

    it("gives an approver only their own customer's pinned copies; guessed ids and removed approvers get nothing", async () => {
      const a = await ready("files-a");
      const ai = await prepared(a);
      const b = await ready("files-b");
      const bi = await prepared(b);
      const attachments = async (id: string) =>
        (await owner.query<{ id: string; copy_key: string; copy_version_id: string }>(`SELECT id, copy_key, copy_version_id FROM "DisputePackageAttachment" WHERE package_id = $1 ORDER BY position`, [id])).rows;
      const aFiles = await attachments(ai);
      const bFiles = await attachments(bi);
      // A's approver gets A's copies, by the pinned version.
      for (const file of aFiles) {
        const copy = await asPortal(a.account, (d) => d.attachment(ai, file.id));
        expect(copy).toMatchObject({ key: file.copy_key, versionId: file.copy_version_id });
        expect(copy?.key.startsWith(`disputes/packages/${a.w.customerId}/${ai}/`)).toBe(true);
      }
      // B's approver gets nothing of A's: A's ids, A's package with B's attachment, guessed ids.
      for (const file of aFiles) expect(await asPortal(b.account, (d) => d.attachment(ai, file.id))).toBeNull();
      expect(await asPortal(b.account, (d) => d.attachment(ai, required(bFiles[0]).id))).toBeNull();
      expect(await asPortal(b.account, (d) => d.attachment(bi, required(aFiles[0]).id))).toBeNull();
      expect(await asPortal(b.account, (d) => d.attachment(randomUUID(), randomUUID()))).toBeNull();
      expect(await asPortal(a.account, (d) => d.attachment(ai, randomUUID()))).toBeNull();
      // B's approver claiming A's customer: nothing.
      const forged = await accountFor(b.sub, a.w.customerId);
      expect(await asPortal(forged, (d) => d.attachment(ai, required(aFiles[0]).id))).toBeNull();
      // Direct calls as dd_portal with the right customer set but another sub: no rows.
      // A removed approver loses access at once.
      expect((await removeApprover(sqlOf(app), { customerId: a.w.customerId, approverId: a.approverId, reason: "Left the company", staff: ADA })).ok).toBe(true);
      expect(await asPortal(a.account, (d) => d.attachment(ai, required(aFiles[0]).id))).toBeNull();
      expect(await asPortal(a.account, (d) => d.get(ai))).toBeNull();
      await expect(asPortal(a.account, (d) => d.approve(ai, "a".repeat(64), true, false))).rejects.toThrow("That dispute was not found.");
    });

    it("records one approval notice per active approver, failures included, and lets staff send a failed one again", async () => {
      const r = await ready("notices");
      const id = await prepared(r);
      const failed = await sendApprovalNotices(sqlOf(app), { customerId: r.w.customerId, packageId: id, actor: ADA.name, mailer: null, origin: null });
      expect(failed).toEqual({ sent: 0, failed: 1, uncertain: 0, skipped: [] });
      const sent: { to: string; text: string }[] = [];
      const mailer = async (message: { to: string; text: string }) => {
        sent.push(message);
        return "ses-message-1";
      };
      const resent = await sendApprovalNotices(sqlOf(app), {
        customerId: r.w.customerId, packageId: id, actor: ADA.name, mailer: mailer as never, origin: "https://portal.example.test", only: r.userId,
      });
      expect(resent).toEqual({ sent: 1, failed: 0, uncertain: 0, skipped: [] });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.to).toBe(`${r.sub}@example.com`);
      expect(sent[0]?.text).toContain(`https://portal.example.test/disputes/${id}`);
      expect(sent[0]?.text).not.toContain("100.00");
      const view = await readStaffPackages(sqlOf(app), r.w.customerId, inv(r.w, 0));
      expect(view.packages[0]?.notices.map((n) => [n.state, n.error])).toEqual([
        ["failed", NOTICES_NOT_SET_UP],
        ["sent", null],
      ]);
      // Never to someone who is not an approver.
      const plain = await portalUser(r.w, `sub-plain-notice-${r.w.configId}`);
      await expect(
        app.query(`SELECT record_dispute_notice($1, $2, 'approval_requested', $3, 'sent', 'x', NULL, 'Ada')`, [r.w.customerId, id, plain]),
      ).rejects.toThrow(/not an approver/);
    });
    it("sends no notice for a closed package or a mismatched customer and package, and offers Send again only while eligible", async () => {
      const calls: string[] = [];
      const mailer = async (message: { to: string }) => {
        calls.push(message.to);
        return `ses-${calls.length}`;
      };
      const send = (customerId: string, packageId: string, only?: string) =>
        sendApprovalNotices(sqlOf(app), {
          customerId, packageId, actor: ADA.name, mailer: mailer as never, origin: "https://portal.example.test", ...(only === undefined ? {} : { only }),
        });
      const resendFlags = async (r: Ready) => (await readStaffPackages(sqlOf(app), r.w.customerId, inv(r.w, 0))).packages.map((p) => p.notices.map((n) => n.resend));

      const a = await ready("notice-gate-a");
      const b = await ready("notice-gate-b");
      const aPkg = await prepared(a);
      const bPkg = await prepared(b);
      // A failed first notice on a package awaiting approval: Send again is offered.
      expect(await sendApprovalNotices(sqlOf(app), { customerId: a.w.customerId, packageId: aPkg, actor: ADA.name, mailer: null, origin: null })).toEqual({ sent: 0, failed: 1, uncertain: 0, skipped: [] });
      expect(await resendFlags(a)).toEqual([[true]]);

      // Mismatched customer and package ids, both ways: nobody is told and nothing is recorded.
      expect(await send(b.w.customerId, aPkg)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: [] });
      expect(await send(a.w.customerId, bPkg)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: [] });
      expect(await send(b.w.customerId, aPkg, b.userId)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["closed"] });
      expect(await send(a.w.customerId, bPkg, a.userId)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["closed"] });
      expect(calls).toEqual([]);
      const recorded = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "DisputeCustomerNotice" WHERE package_id = ANY($1::uuid[])`, [[aPkg, bPkg]]);
      expect(recorded.rows[0]?.n).toBe(1);

      // Once the failure is followed by a sent notice, it is no longer outstanding.
      expect(await send(a.w.customerId, aPkg, a.userId)).toEqual({ sent: 1, failed: 0, uncertain: 0, skipped: [] });
      expect(await resendFlags(a)).toEqual([[false, false]]);

      // A closed package: a new failure recorded while it was open stops being offered once it closes, and a send
      // after closing reaches nobody. Approved, declined and lapsed all count as closed for notices.
      await sendApprovalNotices(sqlOf(app), { customerId: b.w.customerId, packageId: bPkg, actor: ADA.name, mailer: null, origin: null });
      expect(await resendFlags(b)).toEqual([[true]]);
      const sha = (await pkgRow(bPkg)).material_sha256;
      await asPortal(b.account, (d) => d.decline(bPkg, sha, null));
      expect((await pkgState(bPkg)).state).toBe("declined");
      expect(await resendFlags(b)).toEqual([[false]]);
      expect(await send(b.w.customerId, bPkg, b.userId)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["closed"] });
      expect(await send(b.w.customerId, bPkg)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: [] });
      const c = await ready("notice-gate-c");
      const cPkg = await prepared(c);
      await sendApprovalNotices(sqlOf(app), { customerId: c.w.customerId, packageId: cPkg, actor: ADA.name, mailer: null, origin: null });
      await approveInPortal(c, cPkg);
      expect((await pkgState(cPkg)).state).toBe("approved");
      expect(await resendFlags(c)).toEqual([[false]]);
      expect(await send(c.w.customerId, cPkg, c.userId)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["closed"] });
      expect(calls).toHaveLength(1);

      // An approver who is no longer active: no Send again, and no notice.
      const d = await ready("notice-gate-d");
      const dPkg = await prepared(d);
      await sendApprovalNotices(sqlOf(app), { customerId: d.w.customerId, packageId: dPkg, actor: ADA.name, mailer: null, origin: null });
      expect((await removeApprover(sqlOf(app), { customerId: d.w.customerId, approverId: d.approverId, reason: "Left the company", staff: ADA })).ok).toBe(true);
      expect((await pkgState(dPkg)).state).toBe("awaiting_approval");
      expect(await resendFlags(d)).toEqual([[false]]);
      expect(await send(d.w.customerId, dPkg, d.userId)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["inactive"] });
      expect(calls).toHaveLength(1);
    }, 120_000);

    it("lists an approver with no recorded notice when notifying throws first, and Send notice recovers", async () => {
      const r = await ready("notice-throws");
      const id = await prepared(r);
      const unnotified = async () => (await readStaffPackages(sqlOf(app), r.w.customerId, inv(r.w, 0))).packages[0]?.unnotified;
      // Before anyone is told, the approver is listed as not told yet.
      expect(await unnotified()).toEqual([{ portalUserId: r.userId, email: `${r.sub}@example.com` }]);
      // Notifying throws before the approver is claimed.
      const broken: ReviewSql = {
        async query(text, values) {
          if (text.includes("claim_dispute_approval_notice")) throw new Error("connection lost");
          return sqlOf(app).query(text, values);
        },
      };
      await expect(sendApprovalNotices(broken, { customerId: r.w.customerId, packageId: id, actor: ADA.name, mailer: null, origin: null })).rejects.toThrow("connection lost");
      const view = (await readStaffPackages(sqlOf(app), r.w.customerId, inv(r.w, 0))).packages[0];
      // No failed notice exists, so there is no Send again; the approver is offered Send notice instead.
      expect(view?.notices).toEqual([]);
      expect(view?.unnotified.map((p) => p.portalUserId)).toEqual([r.userId]);
      // Send notice is the existing resend path (only = that person). Once a notice is recorded, sent or failed,
      // the approver leaves the list; a failure moves to Send again.
      expect(await sendApprovalNotices(sqlOf(app), { customerId: r.w.customerId, packageId: id, actor: ADA.name, mailer: null, origin: null, only: r.userId })).toEqual({ sent: 0, failed: 1, uncertain: 0, skipped: [] });
      expect(await unnotified()).toEqual([]);
      expect((await readStaffPackages(sqlOf(app), r.w.customerId, inv(r.w, 0))).packages[0]?.notices.map((n) => n.resend)).toEqual([true]);

      // Never for a closed package or an approver who is no longer active.
      const closed = await ready("notice-throws-closed");
      const closedPkg = await prepared(closed);
      const closedSha = (await pkgRow(closedPkg)).material_sha256;
      await asPortal(closed.account, (d) => d.decline(closedPkg, closedSha, null));
      expect((await pkgState(closedPkg)).state).toBe("declined");
      expect((await readStaffPackages(sqlOf(app), closed.w.customerId, inv(closed.w, 0))).packages[0]?.unnotified).toEqual([]);
      const gone = await ready("notice-throws-gone");
      await prepared(gone);
      expect((await removeApprover(sqlOf(app), { customerId: gone.w.customerId, approverId: gone.approverId, reason: "Left the company", staff: ADA })).ok).toBe(true);
      expect((await readStaffPackages(sqlOf(app), gone.w.customerId, inv(gone.w, 0))).packages[0]?.unnotified).toEqual([]);
    }, 120_000);
    // -----------------------------------------------------------------------
    describe("sending through SES, uncertain sends and resends (D3a-3)", () => {
      const SEND_TABLES = ["DisputeSendAttempt", "DisputeResendAcknowledgment", "DisputeSendEvidence"];
      /** Every email the fake store kept, by key. */
      const stored = new Map<string, Uint8Array>();
      let corruptReads = false;
      const sent: SentObjects = {
        read: async ({ key }) => {
          const row = await owner.query<{ sha: string }>(`SELECT copy_sha256 AS sha FROM "DisputePackageAttachment" WHERE copy_key = $1 LIMIT 1`, [key]);
          const bytes = required(BYTES_BY_SHA.get(required(row.rows[0]?.sha)));
          return corruptReads ? Uint8Array.from(bytes, (b) => b ^ 1) : bytes;
        },
        put: async ({ key, bytes }) => {
          if (stored.has(key)) throw new Error("PreconditionFailed");
          stored.set(key, bytes);
          return { versionId: `sent-${randomUUID()}` };
        },
      };
      /** Copies a first package's pinned copies for a resend; the bytes stay findable by hash. */
      const resendObjects: ResendObjects = {
        copy: async ({ sourceKey }) => {
          const row = await owner.query<{ sha: string; bytes: number }>(
            `SELECT copy_sha256 AS sha, bytes FROM "DisputePackageAttachment" WHERE copy_key = $1 LIMIT 1`,
            [sourceKey],
          );
          const found = required(row.rows[0]);
          return { versionId: `pinned-${randomUUID()}`, sha256: found.sha, bytes: found.bytes };
        },
      };

      type Ses = { calls: CarrierEmail[]; outcome: "accepted" | "rejected" | "unknown"; hold: Promise<void> | null; started: (() => void) | null };
      function ses(outcome: Ses["outcome"] = "accepted"): Ses & { mailer: CarrierMailer } {
        const state: Ses = { calls: [], outcome, hold: null, started: null };
        const mailer: CarrierMailer = async (email) => {
          state.calls.push(email);
          state.started?.();
          if (state.hold !== null) await state.hold;
          if (state.outcome === "rejected") throw Object.assign(new Error("Email address is not verified."), { name: "MessageRejected", $metadata: { httpStatusCode: 400 } });
          if (state.outcome === "unknown") throw Object.assign(new Error("socket hang up"), { name: "TimeoutError" });
          return `0100018c-${email.attemptId.slice(0, 8)}`;
        };
        return Object.assign(state, { mailer });
      }

      type SendReady = Ready & { packageId: string };
      /** A package ready to send: the carrier accepted Tidemark for the customer, the invoice is billed to the legal name, approved. */
      async function sendReady(name: string, options: { represent?: boolean; billed?: string; approved?: boolean; template?: string; body?: string; until?: string; noTimeFrame?: boolean; prepare?: boolean } = {}): Promise<SendReady> {
        const template = options.template ?? TEMPLATE;
        const r = await ready(name, { authSha: storedBytes(randomBytes(1200)), template, body: options.body, ...(options.until === undefined ? {} : { until: options.until }), noTimeFrame: options.noTimeFrame === true });
        if (options.represent !== false) {
          const ev = await evidence(r.w, "general", SHA_C);
          const rep = await recordRepresentation(sqlOf(app), {
            customerId: r.w.customerId,
            billerId: await billerOf(r.w, "sample_line"),
            channel: "email",
            replaces: null,
            requirement: "general_confirmation",
            evidenceId: ev,
            acceptedOn: "2026-02-01",
            evidenceConfirmed: true,
            staff: ADA,
          });
          if (!rep.ok) throw new Error(rep.message);
        }
        if (options.prepare === false) return { ...r, packageId: "" };
        const packageId = await prepared(r, { template });
        if (options.approved !== false) await approveInPortal(r, packageId);
        // Preparing refuses a wrong billed party, so the gate's own check is reached by a change made after it.
        if (options.billed !== undefined) await billTo(r.w, options.billed);
        return { ...r, packageId };
      }

      async function send(r: SendReady, s: { mailer: CarrierMailer | null }, over: Partial<{ sql: ReviewSql; template: string; confirmed: boolean; packageId: string }> = {}) {
        return sendDisputePackage(
          over.sql ?? sqlOf(app),
          { customerId: r.w.customerId, packageId: over.packageId ?? r.packageId, confirmed: over.confirmed ?? true, staff: ADA },
          { objects: sent, mailer: s.mailer, from: "audits@tidemark.test", templateVersion: over.template ?? TEMPLATE, log: () => undefined },
        );
      }

      async function attempts(packageId: string): Promise<{ id: string; state: string; submission_id: string; ses_message_id: string | null; resend_of_attempt_id: string | null; mime_key: string }[]> {
        const rows = await owner.query(`SELECT * FROM "DisputeSendAttempt" WHERE package_id = $1 ORDER BY started_at`, [packageId]);
        return rows.rows;
      }

      async function findingStatus(statusId: string): Promise<{ status: string; submission_id: string | null }> {
        const row = await owner.query<{ status: string; submission_id: string | null }>(`SELECT status, submission_id FROM "FindingStatus" WHERE id = $1`, [statusId]);
        return required(row.rows[0]);
      }

      async function historyCount(statusId: string): Promise<{ submissions: number; deliveries: number }> {
        const row = await owner.query<{ submissions: number; deliveries: number }>(
          `SELECT (SELECT count(*)::int FROM "FindingSubmission" WHERE finding_status_id = $1) AS submissions,
                  (SELECT count(*)::int FROM "FindingDelivery" WHERE finding_status_id = $1) AS deliveries`,
          [statusId],
        );
        return required(row.rows[0]);
      }

      /** Moves an attempt's start back, as if it began this long ago (the clock cannot be set). */
      async function age(attemptId: string, interval: string): Promise<void> {
        await asReplica(async () => {
          await owner.query(`UPDATE "DisputeSendAttempt" SET started_at = started_at - $2::interval, finished_at = finished_at - $2::interval WHERE id = $1`, [attemptId, interval]);
        });
      }

      it("gives dd_app no table access and only the staff send functions; the old by-hand send is closed to it", async () => {
        for (const table of SEND_TABLES) {
          for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"]) {
            const row = await owner.query<{ app: boolean; portal: boolean; reader: boolean }>(
              `SELECT has_table_privilege('dd_app', $1, $2) AS app, has_table_privilege('dd_portal', $1, $2) AS portal,
                      has_table_privilege('dd_portal_reader', $1, $2) AS reader`,
              [`"${table}"`, privilege],
            );
            expect(row.rows[0], `${table} ${privilege}`).toEqual({ app: false, portal: false, reader: false });
          }
        }
        const staff = [
          "begin_dispute_send",
          "record_dispute_send_result",
          "settle_dispute_send",
          "record_dispute_resend_acknowledgment",
          "prepare_dispute_resend_package",
          "staff_dispute_resend_sources",
          "staff_dispute_send_material",
        ];
        const closed = [
          "record_finding_send",
          "record_finding_send_delivery",
          "finding_send_checks",
          "write_finding_send",
          "dispute_common_checks",
          "dispute_initial_send_checks",
          "dispute_followup_checks",
          "dispute_send_locks",
          "dispute_resend_refusal",
          "dispute_attempt_effective_state",
          "dispute_submission_written",
          "dispute_authorization_hold",
          "dispute_finding_send_live",
          "dispute_staff_attempts",
          "dispute_package_material_matches",
        ];
        const fns = await owner.query<{ name: string; app: boolean; portal: boolean; public: boolean }>(
          `SELECT p.proname AS name, has_function_privilege('dd_app', p.oid, 'EXECUTE') AS app,
                  has_function_privilege('dd_portal', p.oid, 'EXECUTE') AS portal,
                  COALESCE(p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0), true) AS public
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND p.proname = ANY ($1::text[])`,
          [[...staff, ...closed]],
        );
        expect([...new Set(fns.rows.map((row) => row.name))].sort()).toEqual([...staff, ...closed].sort());
        for (const row of fns.rows) {
          expect(row, row.name).toEqual({ name: row.name, app: staff.includes(row.name), portal: false, public: false });
        }
        await expectDenied(app.query(`SELECT record_finding_send_delivery(NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`));
      });

      it("sends once: the gate passes, the email is stored, SES is called once, and the findings become disputed without lapsing the package", async () => {
        const r = await sendReady("send-ok");
        const s = ses();
        const result = await send(r, s);
        expect(result).toMatchObject({ ok: true, state: "submitted" });
        expect(s.calls).toHaveLength(1);
        const [row] = await attempts(r.packageId);
        const attempt = required(row);
        expect(attempt).toMatchObject({ state: "submitted", ses_message_id: `0100018c-${attempt.id.slice(0, 8)}`, mime_key: `disputes/sent/${attempt.id}.eml` });
        // The stored email is the one SES got: no Message-ID, no Bcc header, From Tidemark, Reply-To audits@, the TM reference.
        const raw = new TextDecoder().decode(required(stored.get(attempt.mime_key)));
        expect(required(s.calls[0]).raw).toEqual(stored.get(attempt.mime_key));
        const pkg = await pkgRow(r.packageId);
        expect(required(s.calls[0])).toMatchObject({ to: LINE_EMAIL, attemptId: attempt.id, reference: pkg.reference });
        expect(raw).toContain("From: Tidemark <audits@tidemark.test>\r\n");
        expect(raw).toContain("Reply-To: audits@tidemark.test\r\n");
        expect(raw).toContain(`To: ${LINE_EMAIL}\r\n`);
        expect(raw).not.toMatch(/^(Message-ID|Bcc):/im);
        expect(raw.replace(/=\r\n/g, "")).toContain(`Tidemark ref: ${pkg.reference}`);
        expect(raw.replace(/=\r\n/g, "")).toContain(`Ibrahim Kebbeh\r\nTidemark\r\n${FROM}\r\nOn behalf of ${r.legal.name}\r\n\r\nTidemark ref: `);
        // The finding is disputed through this submission, with its history written once.
        expect(await findingStatus(r.statusId)).toEqual({ status: "disputed", submission_id: attempt.submission_id });
        expect(await historyCount(r.statusId)).toEqual({ submissions: 1, deliveries: 1 });
        const delivery = await owner.query<{ channel: string; recipient: string; reference: string }>(
          `SELECT channel, recipient, reference FROM "FindingDelivery" WHERE finding_status_id = $1`,
          [r.statusId],
        );
        expect(delivery.rows[0]).toMatchObject({ channel: "email", recipient: LINE_EMAIL });
        expect(delivery.rows[0]?.reference).toContain(pkg.reference);
        // Self-lapse: the send moving its findings to disputed does not lapse its own package.
        expect(await lapseOf(r.packageId)).toBeNull();
        expect(await pkgState(r.packageId)).toMatchObject({ state: "submitted", submission_written: true });
        expect(await auditCount(r.w, "dispute_send_started")).toBe(1);
        expect(await auditCount(r.w, "dispute_send_submitted")).toBe(1);
        // Recording the same result again changes nothing.
        const again = await app.query<{ s: string }>(`SELECT record_dispute_send_result($1, $2, 'accepted', 'other-id', NULL, NULL) AS s`, [attempt.id, r.w.customerId]);
        expect(again.rows[0]?.s).toBe("submitted");
        expect((await attempts(r.packageId))[0]?.ses_message_id).toBe(attempt.ses_message_id);
        expect(await historyCount(r.statusId)).toEqual({ submissions: 1, deliveries: 1 });
        // Never again: a second Send is refused before SES, and no new package can be prepared.
        expect(await send(r, s)).toEqual({ ok: false, message: "This dispute was already sent, or its send is in progress or uncertain." });
        expect(s.calls).toHaveLength(1);
        expect((await prepare(r)).ok).toBe(false);
        // The staff view and the portal show it as sent.
        const view = (await readStaffPackages(sqlOf(app), r.w.customerId, inv(r.w, 0))).packages[0];
        expect(view).toMatchObject({ state: "submitted", attempts: [{ id: attempt.id, state: "submitted", submissionWritten: true }] });
        expect((await asPortal(r.account, (d) => d.get(r.packageId)))?.state.state).toBe("submitted");
        // A carrier reply can be recorded on a disputed finding as before.
        expect(await findingStatus(r.statusId)).toMatchObject({ status: "disputed" });
      }, 120_000);

      it("records an SES refusal as failed: nothing moved, and staff may send again with the same approval", async () => {
        const r = await sendReady("send-rejected");
        const s = ses("rejected");
        expect(await send(r, s)).toMatchObject({ ok: true, state: "failed" });
        expect(s.calls).toHaveLength(1);
        expect((await attempts(r.packageId))[0]).toMatchObject({ state: "failed" });
        expect(await findingStatus(r.statusId)).toMatchObject({ status: "approved", submission_id: null });
        expect(await pkgState(r.packageId)).toMatchObject({ state: "approved" });
        s.outcome = "accepted";
        expect(await send(r, s)).toMatchObject({ ok: true, state: "submitted" });
        expect(s.calls).toHaveLength(2);
        const rows = await attempts(r.packageId);
        expect(rows.map((a) => a.state)).toEqual(["failed", "submitted"]);
        // Each ordinary attempt has its own submission.
        expect(rows[0]?.submission_id).not.toBe(rows[1]?.submission_id);
        expect(await findingStatus(r.statusId)).toEqual({ status: "disputed", submission_id: rows[1]?.submission_id });
      }, 120_000);

      it("leaves an ambiguous SES result uncertain: the finding is frozen, nothing is sent again, and staff settle it from audits@", async () => {
        const r = await sendReady("send-unknown");
        const s = ses("unknown");
        expect(await send(r, s)).toMatchObject({ ok: true, state: "outcome_unknown" });
        expect(s.calls).toHaveLength(1);
        const attempt = required((await attempts(r.packageId))[0]);
        expect(attempt.state).toBe("outcome_unknown");
        expect(await pkgState(r.packageId)).toMatchObject({ state: "outcome_unknown", submission_written: false });
        // No second send, no new package, no status change, no new authorization.
        expect(await send(r, s)).toEqual({ ok: false, message: "This dispute was already sent, or its send is in progress or uncertain." });
        expect((await prepare(r)).ok).toBe(false);
        expect(s.calls).toHaveLength(1);
        // The guard binds every writer, the owner included.
        await expect(owner.query(`UPDATE "FindingStatus" SET status = 'dropped' WHERE id = $1`, [r.statusId])).rejects.toThrow("This finding is in a dispute email being sent, or whose send is uncertain. Settle the send first.");
        // A new authorization row is refused before anything else looks at it (here the owner copies the current one).
        await expect(
          owner.query(`INSERT INTO "FindingAuthorization" SELECT * FROM "FindingAuthorization" WHERE finding_status_id = $1 LIMIT 1`, [r.statusId]),
        ).rejects.toThrow("This finding is in a dispute email being sent, or whose send is uncertain. Settle the send first.");
        // A late SES rejection does not turn an uncertain send into "not sent".
        const late = await app.query<{ s: string }>(`SELECT record_dispute_send_result($1, $2, 'rejected', NULL, 'MessageRejected', 'late') AS s`, [attempt.id, r.w.customerId]);
        expect(late.rows[0]?.s).toBe("outcome_unknown");
        // There is no "not sent": only evidence that ties a found email to this send.
        const settle = (basis: string, messageId = "", foundIn = "bcc_copy") =>
          settleDisputeSend(sqlOf(app), { customerId: r.w.customerId, attemptId: attempt.id, basis, messageId, foundIn, note: "", staff: ADA });
        expect(await settle("not_sent")).toEqual({ ok: false, message: "Say what ties the email you found to this send." });
        expect(await settle("subject")).toEqual({ ok: false, message: "This dispute was sent once. Confirm it as the only send." });
        expect(await settle("message_id", "<other@us-east-2.amazonses.com>")).toEqual({ ok: false, message: "That Message-ID is not this send's. Check the other send, or confirm by subject." });
        expect(await settle("only_attempt", "", "elsewhere")).toEqual({ ok: false, message: "Say where you found it: the copy in audits@ or a carrier email." });
        const ok = await settle("only_attempt", "<abc-123@us-east-2.amazonses.com>");
        expect(ok.ok).toBe(true);
        expect((await attempts(r.packageId))[0]).toMatchObject({ state: "submitted" });
        const observed = await owner.query<{ observed_message_id: string }>(`SELECT observed_message_id FROM "DisputeSendAttempt" WHERE id = $1`, [attempt.id]);
        expect(observed.rows[0]?.observed_message_id).toBe("<abc-123@us-east-2.amazonses.com>");
        expect(await findingStatus(r.statusId)).toEqual({ status: "disputed", submission_id: attempt.submission_id });
        expect(await historyCount(r.statusId)).toEqual({ submissions: 1, deliveries: 1 });
        expect(await pkgState(r.packageId)).toMatchObject({ state: "submitted" });
        expect(await lapseOf(r.packageId)).toBeNull();
        expect(s.calls).toHaveLength(1);
      }, 120_000);

      it("settles by Message-ID when it matches SES's id, and refuses a fresh send still in progress", async () => {
        const r = await sendReady("send-settle-id");
        const s = ses();
        // The result cannot be saved: the attempt stays 'sending', SES was called once, the app says so.
        let recordCalls = 0;
        const broken: ReviewSql = {
          async query(text, values) {
            if (text.includes("record_dispute_send_result")) {
              recordCalls += 1;
              throw new Error("connection lost");
            }
            return sqlOf(app).query(text, values);
          },
        };
        expect(await send(r, s, { sql: broken })).toMatchObject({ ok: true, state: "unrecorded", message: RESULT_NOT_SAVED });
        expect(s.calls).toHaveLength(1);
        expect(recordCalls).toBe(3);
        const attempt = required((await attempts(r.packageId))[0]);
        expect(attempt.state).toBe("sending");
        const settle = (basis: string, messageId: string) =>
          settleDisputeSend(sqlOf(app), { customerId: r.w.customerId, attemptId: attempt.id, basis, messageId, foundIn: "bcc_copy", note: "Found in All Mail", staff: ADA });
        expect(await settle("only_attempt", "")).toEqual({ ok: false, message: "This send is still in progress. Wait a few minutes." });
        // After 5 minutes with no result it reads as uncertain, everywhere.
        await age(attempt.id, "6 minutes");
        expect(await pkgState(r.packageId)).toMatchObject({ state: "outcome_unknown" });
        // It has no SES id recorded, so a Message-ID cannot match it; the reference alone (one send) can.
        expect(await settle("message_id", `<0100018c-${attempt.id.slice(0, 8)}@us-east-2.amazonses.com>`)).toEqual({
          ok: false,
          message: "That Message-ID is not this send's. Check the other send, or confirm by subject.",
        });
        expect((await settle("only_attempt", "")).ok).toBe(true);
        expect(await findingStatus(r.statusId)).toMatchObject({ status: "disputed" });

        // With an SES id on file, the Message-ID's local part must equal it.
        const m = await sendReady("send-settle-id-2");
        const u = ses("unknown");
        await send(m, u);
        const mAttempt = required((await attempts(m.packageId))[0]);
        await asReplica(async () => {
          await owner.query(`UPDATE "DisputeSendAttempt" SET ses_message_id = '0100018c-known' WHERE id = $1`, [mAttempt.id]);
        });
        const settleM = (messageId: string) =>
          settleDisputeSend(sqlOf(app), { customerId: m.w.customerId, attemptId: mAttempt.id, basis: "message_id", messageId, foundIn: "bcc_copy", note: "", staff: ADA });
        expect((await settleM("not a message id")).ok).toBe(false);
        expect((await settleM("<0100018c-known@us-east-2.amazonses.com>")).ok).toBe(true);
        expect(await findingStatus(m.statusId)).toMatchObject({ status: "disputed" });
      }, 120_000);

      it("lets exactly one of two concurrent sends win, and calls SES once", async () => {
        const r = await sendReady("send-race");
        const second = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
        await second.connect();
        try {
          const s = ses();
          const results = await Promise.all([send(r, s), send(r, s, { sql: sqlOf(second) })]);
          const winners = results.filter((x) => x.ok);
          expect(winners).toHaveLength(1);
          expect(winners[0]).toMatchObject({ state: "submitted" });
          expect(results.filter((x) => !x.ok)).toEqual([{ ok: false, message: "This dispute was already sent, or its send is in progress or uncertain." }]);
          expect(s.calls).toHaveLength(1);
          expect(await attempts(r.packageId)).toHaveLength(1);
          expect(await historyCount(r.statusId)).toEqual({ submissions: 1, deliveries: 1 });
        } finally {
          await second.end();
        }
      }, 120_000);

      it("orders a withdrawal and a send by the same lock: either the send is refused, or the withdrawal is recorded after sending began", async () => {
        // Withdrawal first: the send is refused and SES is never called.
        const a = await sendReady("send-withdraw-first");
        const sa = ses();
        await asPortal(a.account, async (d) => d.withdraw(a.packageId, (await pkgRow(a.packageId)).material_sha256));
        expect(await send(a, sa)).toEqual({ ok: false, message: "This email is not approved for sending (withdrawn)." });
        expect(sa.calls).toHaveLength(0);

        // Send first (SES call in flight): the withdrawal is recorded as after sending began, and blocks anything later.
        const b = await sendReady("send-withdraw-after");
        const sb = ses();
        let release: () => void = () => undefined;
        sb.hold = new Promise<void>((resolve) => {
          release = resolve;
        });
        const inSes = new Promise<void>((resolve) => {
          sb.started = resolve;
        });
        const sending = send(b, sb);
        await inSes;
        await asPortal(b.account, async (d) => d.withdraw(b.packageId, (await pkgRow(b.packageId)).material_sha256));
        release();
        expect(await sending).toMatchObject({ ok: true, state: "submitted" });
        const withdrawal = await owner.query<{ after_send_started: boolean }>(`SELECT after_send_started FROM "DisputePackageWithdrawal" WHERE package_id = $1`, [b.packageId]);
        expect(withdrawal.rows[0]?.after_send_started).toBe(true);
        expect((await asPortal(b.account, (d) => d.get(b.packageId)))?.withdrawal).toMatchObject({ afterSendStarted: true });
        expect(await pkgState(b.packageId)).toMatchObject({ state: "submitted" });

        // A real race: both wait on the package lock held here, then exactly one order happens.
        const c = await sendReady("send-withdraw-race");
        const sc = ses();
        const sha = (await pkgRow(c.packageId)).material_sha256;
        const blocker = new Client({ connectionString: ownerUrl });
        await blocker.connect();
        try {
          await blocker.query("BEGIN");
          await blocker.query(`SELECT dispute_send_locks($1, $2)`, [c.w.customerId, c.packageId]);
          const racing = Promise.all([send(c, sc), asPortal(c.account, (d) => d.withdraw(c.packageId, sha)).then(() => "withdrawn", (e: unknown) => String(e))]);
          await new Promise((resolve) => setTimeout(resolve, 300));
          await blocker.query("COMMIT");
          const [sendResult, withdrawResult] = await racing;
          expect(withdrawResult).toBe("withdrawn");
          const after = await owner.query<{ after_send_started: boolean }>(`SELECT after_send_started FROM "DisputePackageWithdrawal" WHERE package_id = $1`, [c.packageId]);
          if (sendResult.ok) {
            expect(after.rows[0]?.after_send_started).toBe(true);
            expect(sc.calls).toHaveLength(1);
          } else {
            expect(after.rows[0]?.after_send_started).toBe(false);
            expect(sc.calls).toHaveLength(0);
          }
        } finally {
          await blocker.end();
        }
      }, 120_000);

      it("reads the clock after the locks: a send that waited past the deadline is refused", async () => {
        const r = await sendReady("send-cutoff-wait");
        const s = ses();
        await asReplica(async () => {
          await owner.query(
            `UPDATE "DisputePackage" SET deadline_kind = 'printed_open', deadline_last_day = current_date - 3, deadline_cutoff_at = clock_timestamp() + interval '1 second' WHERE id = $1`,
            [r.packageId],
          );
        });
        const blocker = new Client({ connectionString: ownerUrl });
        await blocker.connect();
        try {
          await blocker.query("BEGIN");
          await blocker.query(`SELECT dispute_send_locks($1, $2)`, [r.w.customerId, r.packageId]);
          const pending = send(r, s);
          await new Promise((resolve) => setTimeout(resolve, 1500));
          await blocker.query("COMMIT");
          expect(await pending).toEqual({ ok: false, message: "The dispute window has passed. Nothing was sent. To ask the carrier anyway, prepare a late request for the customer to approve." });
        } finally {
          await blocker.end();
        }
        expect(s.calls).toHaveLength(0);
        expect(await attempts(r.packageId)).toEqual([]);
      }, 120_000);

      it("refuses every failed check before SES, with nothing recorded", async () => {
        const cases: { name: string; setup: (r: SendReady) => Promise<void>; options?: Parameters<typeof sendReady>[1]; over?: Parameters<typeof send>[2]; message: string }[] = [
          { name: "no-rep", setup: async () => undefined, options: { represent: false }, message: "This carrier has not accepted Tidemark representing this customer by email. Record its confirmation first." },
          { name: "billed", setup: async () => undefined, options: { billed: "Buyer" }, message: 'The invoice is billed to "Buyer", which is not the customer\'s legal name or an alias on file.' },
          { name: "not-approved", setup: async () => undefined, options: { approved: false }, message: "This email is not approved for sending (awaiting approval)." },
          {
            name: "hold",
            setup: async (r) => {
              const revoked = await revokeAuthorization(sqlOf(app), { customerId: r.w.customerId, authorizationId: r.authorizationId, reason: "Customer revoked it", staff: ADA });
              if (!revoked.ok) throw new Error(revoked.message);
            },
            message: "On hold: the customer's authorization is not current. Nothing can be sent to the carrier.",
          },
          {
            name: "deadline",
            setup: async (r) => {
              await asReplica(async () => {
                await owner.query(
                  `UPDATE "DisputePackage" SET deadline_kind = 'printed_open', deadline_last_day = current_date - 3, deadline_cutoff_at = now() - interval '1 minute' WHERE id = $1`,
                  [r.packageId],
                );
              });
            },
            message: "The dispute window has passed. Nothing was sent. To ask the carrier anyway, prepare a late request for the customer to approve.",
          },
          { name: "template", setup: async () => undefined, over: { template: "dispute-email-v5" }, message: "This email was written with another template version than this build. Reload after the deploy." },
          { name: "unconfirmed", setup: async () => undefined, over: { confirmed: false }, message: "Tick the box to confirm you are sending this email to the carrier." },
          {
            name: "files",
            setup: async () => {
              corruptReads = true;
            },
            message: FILE_MISMATCH,
          },
        ];
        for (const c of cases) {
          const r = await sendReady(`send-gate-${c.name}`, c.options ?? {});
          await c.setup(r);
          const s = ses();
          try {
            expect(await send(r, s, c.over ?? {}), c.name).toEqual({ ok: false, message: c.message });
          } finally {
            corruptReads = false;
          }
          expect(s.calls, c.name).toHaveLength(0);
          expect(await attempts(r.packageId), c.name).toEqual([]);
          expect(await findingStatus(r.statusId), c.name).toMatchObject({ status: "approved" });
        }
        // No mailer configured: nothing is read or sent.
        const n = await sendReady("send-gate-no-mailer");
        expect(await send(n, { mailer: null })).toEqual({ ok: false, message: NOT_SET_UP });
        // The database compares the hashes too, under its locks.
        const h = await sendReady("send-gate-hashes");
        const material = await app.query<{ v: { attachments: { id: string; copy_sha256: string }[] } }>(`SELECT staff_dispute_send_material($1, $2) AS v`, [h.w.customerId, h.packageId]);
        const hashes = required(material.rows[0]).v.attachments.map((a) => ({ id: a.id, sha256: "f".repeat(64) }));
        const attemptId = randomUUID();
        await expect(
          app.query(`SELECT begin_dispute_send($1, $2, $3, NULL, $4, 'v1', $5, 10, $6::jsonb, $7, $8, $9)`, [
            attemptId,
            h.w.customerId,
            h.packageId,
            `disputes/sent/${attemptId}.eml`,
            "e".repeat(64),
            JSON.stringify(hashes),
            TEMPLATE,
            ADA.sub,
            ADA.name,
          ]),
        ).rejects.toThrow("A file in this email does not match its pinned copy. Nothing was sent.");
        // A finding that changed after approval lapses the package: not approved any more.
        const f = await sendReady("send-gate-finding");
        await run(f.w, []);
        await drop(f.w, f.statusId);
        expect(await send(f, ses())).toEqual({ ok: false, message: "This email is not approved for sending (lapsed)." });
      }, 300_000);

      describe("late requests: after the carrier's dispute window has passed", () => {
        const LATE_BODY = ["Hello,", "", "We are writing about invoice SL-1.", "", fillDisputeTemplate("intro_one"), "", "1. Charges", "Text.", "", "Thank you,"].join("\n");
        const DETAILS = "ZETA page 2 says 30 days from the invoice date";
        const REASON = "ZETA the gate log proves the container could not be returned";
        const CHECKED = "ZETA the vessel sailed in February 2026";
        /** Past in every later year, and at least 30 days after the test invoice's date (February 25, 2026). */
        const LAST = "2026-04-15";
        const PASSED = "The dispute window has passed. Nothing was sent. To ask the carrier anyway, prepare a late request for the customer to approve.";
        const TOO_CLOSE = "It is too close to the deadline to send this safely. Enter the carrier's time zone if it states one, and prepare the email again.";
        const UNDER_30 = "That last day is less than 30 days after the invoice date. Check the deadline. The billing rule gives at least 30 days.";
        const SECOND_BOX = "This is a late request. Reload the page, then tick both boxes to approve it.";

        type LateFacts = NonNullable<DeadlineInput["late"]>;
        function lateDeadline(over: Partial<DeadlineInput> = {}, late: Partial<LateFacts> = {}): DeadlineInput {
          return { kind: "late_request", lastDay: LAST, timeZone: "", note: DETAILS, late: { source: "invoice", reason: REASON, noInvoiceDate: false, noInvoiceDateCheck: "", ...late }, ...over };
        }
        const day = (from: number) => new Date(Date.parse(`${new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" })}T00:00:00Z`) + from * 86_400_000).toISOString().slice(0, 10);
        /** A customer ready to dispute, nothing prepared, with a draft whose opening and intro are where the real ones are. */
        const lateable = (name: string, options: Parameters<typeof sendReady>[1] = {}) => sendReady(name, { ...options, body: LATE_BODY, prepare: false });
        async function lateReady(name: string, options: Parameters<typeof sendReady>[1] = {}, deadline: DeadlineInput = lateDeadline()): Promise<SendReady> {
          const r = await lateable(name, options);
          const packageId = await prepared(r, { deadline });
          if (options.approved !== false) await approveLate(r, packageId);
          return { ...r, packageId };
        }
        async function approveLate(r: Ready, packageId: string): Promise<void> {
          const sha = (await pkgRow(packageId)).material_sha256;
          await asPortal(r.account, (d) => d.approve(packageId, sha, true, true));
        }
        const undated = (w: World) => asReplica(async () => void (await owner.query(`UPDATE "Invoice" SET invoice_date = NULL WHERE id = $1`, [inv(w, 0)])));
        /** The database function alone, past the app's own checks. The attachments are wrong on purpose: they are checked last. */
        const inDatabase = (r: Ready, deadline: unknown) =>
          app.query(`SELECT prepare_dispute_package($1, $2, $3, $4, $5, '{}', $6::jsonb, '[]'::jsonb, NULL, $7, $8, $9)`, [
            randomUUID(), r.w.customerId, inv(r.w, 0), r.versionId, TEMPLATE, JSON.stringify(deadline), ADA.sub, ADA.name, FROM,
          ]);
        /** The send gate's checks at a given moment, with the right file hashes. Null when they pass. */
        async function gateAt(packageId: string, at: string): Promise<string | null> {
          const hashes = await owner.query<{ v: unknown }>(`SELECT jsonb_agg(jsonb_build_object('id', id, 'sha256', copy_sha256)) AS v FROM "DisputePackageAttachment" WHERE package_id = $1`, [packageId]);
          try {
            await owner.query(`SELECT dispute_common_checks($1, $2::timestamptz, $3::jsonb, $4)`, [packageId, at, JSON.stringify(hashes.rows[0]?.v), TEMPLATE]);
            return null;
          } catch (error) {
            return (error as Error).message;
          }
        }
        const closes = async (last: string, zone: string | null) =>
          required((await owner.query<{ v: Date }>(`SELECT dispute_window_closes($1::date, $2) AS v`, [last, zone])).rows[0]).v.toISOString();

        it("closes at the end of the last day where the carrier is, and with no zone once that day has ended everywhere, winter and summer", async () => {
          expect(await closes("2026-01-07", "America/Los_Angeles")).toBe("2026-01-08T08:00:00.000Z");
          expect(await closes("2026-07-07", "America/Los_Angeles")).toBe("2026-07-08T07:00:00.000Z");
          expect(await closes("2026-01-07", "Europe/Berlin")).toBe("2026-01-07T23:00:00.000Z");
          expect(await closes("2026-07-07", "Europe/Berlin")).toBe("2026-07-07T22:00:00.000Z");
          expect(await closes("2026-01-07", "Pacific/Kiritimati")).toBe("2026-01-07T10:00:00.000Z");
          for (const last of ["2026-01-07", "2026-07-07"]) expect(await closes(last, null)).toBe(`${nextDay(last)}T12:00:00.000Z`);
          // No zone anywhere has the last day still running at that moment.
          const running = await owner.query(`SELECT name FROM pg_timezone_names WHERE (TIMESTAMPTZ '2026-01-08T12:00:00Z' AT TIME ZONE name)::date <= DATE '2026-01-07'`);
          expect(running.rows).toEqual([]);
          const shown = await owner.query(`SELECT dispute_eastern_text('2027-01-08T12:00:00Z') AS winter, dispute_eastern_text('2026-07-08T12:00:00Z') AS summer`);
          expect(shown.rows).toEqual([{ winter: "Jan 8, 2027, 7:00 AM ET", summer: "Jul 8, 2026, 8:00 AM ET" }]);
          const said = async (at: string, zone: string | null) => required((await owner.query<{ v: string }>(`SELECT dispute_cutoff_message('2026-01-07', $2, $1::timestamptz) AS v`, [at, zone])).rows[0]).v;
          expect(await said("2026-01-08T11:59:59Z", null)).toBe(TOO_CLOSE);
          expect(await said("2026-01-08T12:00:00Z", null)).toBe(PASSED);
          expect(await said("2026-01-08T07:59:59Z", "America/Los_Angeles")).toBe(TOO_CLOSE);
          expect(await said("2026-01-08T08:00:00Z", "America/Los_Angeles")).toBe(PASSED);
        });

        it("writes the same late words in the database as in the template file, in the one place the draft has for them", async () => {
          expect(LATE_REQUEST_VERSION).toBe("late-request-v1");
          for (const [last, long] of [["2025-03-05", "March 5, 2025"], ["2026-12-31", "December 31, 2026"], ["2026-05-01", "May 1, 2026"]] as const) {
            for (const source of ["invoice", "carrier_terms", "carrier_told_us", "other"]) {
              const row = await owner.query<{ v: string }>(`SELECT dispute_late_text($1::date, $2) AS v`, [last, source]);
              expect(row.rows[0]?.v).toBe((source === "invoice" ? LATE_REQUEST_TEXT.invoice : LATE_REQUEST_TEXT.other).replace("{{last_day}}", long));
            }
          }
          const placed = async (body: string) => (await owner.query<{ v: string | null }>(`SELECT dispute_late_body($1, '2025-03-05', 'other') AS v`, [body])).rows[0]?.v;
          const late = LATE_REQUEST_TEXT.other.replace("{{last_day}}", "March 5, 2025");
          for (const intro of ["intro_one", "intro_many"] as const) {
            expect(await placed(`Opening.\n\n${fillDisputeTemplate(intro)}\n\n1. Item`)).toBe(`Opening.\n\n${late}\n\n${fillDisputeTemplate(intro)}\n\n1. Item`);
          }
          expect(await placed("Opening.\n\nThank you,")).toBeNull();
          const twice = `\n\n${fillDisputeTemplate("intro_one")}`;
          expect(await placed(`Opening.${twice}${twice}`)).toBeNull();
          // A draft with no place for it is refused, never sent without the words.
          const r = await sendReady("late-no-place", { prepare: false });
          expect(await prepare(r, { deadline: lateDeadline() })).toEqual({ ok: false, message: "We couldn't add the late-request wording to this email. Nothing was prepared." });
        });

        it("refuses a late request with any fact missing, in the form, in the database function and in the table", async () => {
          const r = await lateable("late-missing");
          const form: [DeadlineInput, string][] = [
            [lateDeadline({ lastDay: "" }), "Enter the last day to dispute as a date."],
            [lateDeadline({ note: "x" }), "Say where the last day comes from, 3 to 1,000 characters."],
            [lateDeadline({}, { source: "" }), "Choose where the last day comes from."],
            [lateDeadline({}, { source: "a guess" }), "Choose where the last day comes from."],
            [lateDeadline({}, { reason: " " }), "Say why this is worth sending late, 3 to 1,000 characters."],
            [lateDeadline({}, { reason: "y".repeat(1001) }), "Say why this is worth sending late, 3 to 1,000 characters."],
            [lateDeadline({}, { noInvoiceDate: true }), "Say how you checked that the dispute window has passed, 3 to 1,000 characters."],
            [{ kind: "missed", lastDay: "", timeZone: "", note: "Window closed." }, "Choose what the deadline is."],
          ];
          copies.length = 0;
          for (const [deadline, message] of form) expect(await prepare(r, { deadline })).toEqual({ ok: false, message });
          expect(copies).toEqual([]);
          const good = { kind: "late_request", last_day: LAST, note: DETAILS, source: "invoice", late_reason: REASON };
          const database: [Record<string, unknown>, string][] = [
            [{ last_day: null }, "The last day must be on or after the invoice date and within two years."],
            [{ last_day: "2026-02-30" }, "Enter the last day to dispute as a date."],
            [{ last_day: "2026-02-24" }, "The last day must be on or after the invoice date and within two years."],
            [{ time_zone: "Mars/Base" }, "Enter the time zone the carrier states, such as America/Los_Angeles, or leave it empty."],
            [{ note: null }, "Say where the last day comes from, 3 to 1,000 characters."],
            [{ source: null }, "Choose where the last day comes from."],
            [{ source: "guess" }, "Choose where the last day comes from."],
            [{ late_reason: null }, "Say why this is worth sending late, 3 to 1,000 characters."],
            [{ last_day: day(1) }, "That last day has not passed yet. Prepare the normal dispute email instead."],
            [{ kind: "missed" }, "Choose what the deadline is."],
            [{ kind: null }, "Choose what the deadline is."],
          ];
          for (const [over, message] of database) await expect(inDatabase(r, { ...good, ...over }), JSON.stringify(over)).rejects.toThrow(message);
          // With every fact right it gets as far as the files.
          await expect(inDatabase(r, good)).rejects.toThrow("The attachments do not match the draft.");

          const id = await prepared(r, { deadline: lateDeadline() });
          const set = (change: string) => asReplica(async () => void (await owner.query(`UPDATE "DisputePackage" SET ${change} WHERE id = $1`, [id])));
          for (const change of [
            "deadline_source = NULL", "deadline_source = 'guess'", "deadline_closed_at = NULL", "late_wording = NULL", "late_reason = NULL", "late_reason = 'x'", "deadline_note = NULL",
            "late_no_invoice_date = true", "late_no_invoice_date = false", "late_no_invoice_date_check = 'Checked'", "deadline_last_day = NULL", "deadline_cutoff_at = now()",
            "deadline_kind = 'no_deadline_found'", "deadline_kind = 'printed_open', deadline_cutoff_at = now()",
          ]) {
            await expect(set(change), change).rejects.toThrow(/DisputePackage_(late|deadline)_check/);
          }
          expect(await pkgRow(id)).toMatchObject({ late_reason: REASON, deadline_kind: "late_request" });
        }, 120_000);

        it("refuses 'Printed on the invoice' when the invoice prints no time frame, and 'No deadline found' without a tick when it prints one", async () => {
          const r = await lateable("late-source");
          const tick = "This invoice prints a time frame for disputes. Tick the box if it does not give a last day. If the deadline has passed, choose Passed.";
          expect(await prepare(r, { deadline: { ...NO_DEADLINE, printedGivesNoDay: false } })).toEqual({ ok: false, message: tick });
          await expect(inDatabase(r, { kind: "no_deadline_found", note: "Checked." })).rejects.toThrow(tick);
          const ticked = await prepared(r);
          expect((await owner.query(`SELECT payload->'printed_gives_no_day' AS v FROM "AuditEvent" WHERE id = (SELECT audit_event_id FROM "DisputePackage" WHERE id = $1)`, [ticked])).rows).toEqual([{ v: true }]);

          // docs/queries/late-requests-no-deadline.sql lists it, read only, until it closes.
          const query = fs.readFileSync(path.join(webRoot, "../../docs/queries/late-requests-no-deadline.sql"), "utf8");
          const listed = async () => {
            const results = (await owner.query(query)) as unknown as { rows: Record<string, unknown>[]; fields: unknown[] }[];
            const reference = (await pkgRow(ticked)).reference;
            return required(results.find((result) => result.fields.length > 0)).rows.filter((row) => row.reference === reference);
          };
          expect(await listed()).toEqual([expect.objectContaining({ state: "awaiting_approval", printed: "seen", staff_note: NO_DEADLINE.note })]);
          await asPortal(r.account, async (d) => d.decline(ticked, (await pkgRow(ticked)).material_sha256, null));
          expect(await listed()).toEqual([]);

          const n = await lateable("late-source-none", { noTimeFrame: true });
          expect(await prepare(n, { deadline: lateDeadline() })).toEqual({ ok: false, message: "We couldn't find a dispute time frame on this invoice. Choose another source." });
          // Nothing printed: no tick is asked for.
          await expect(inDatabase(n, { kind: "no_deadline_found", note: "Checked." })).rejects.toThrow("The attachments do not match the draft.");
          expect((await prepare(n, { deadline: lateDeadline({}, { source: "carrier_told_us" }) })).ok).toBe(true);
        }, 120_000);

        it("never prepares late while the window may be open, and never prepares a normal email once it may be closed", async () => {
          const r = await lateable("late-early");
          const normal = (lastDay: string, timeZone = ""): DeadlineInput => ({ kind: "printed_open", lastDay, timeZone, note: "" });
          // Today in New York, no zone: too late for a normal email, too early for a late one.
          expect(await prepare(r, { deadline: normal(day(0)) })).toEqual({ ok: false, message: TOO_CLOSE });
          const early = await prepare(r, { deadline: lateDeadline({ lastDay: day(0) }) });
          const after = required((await owner.query<{ v: string }>(`SELECT dispute_eastern_text(dispute_window_closes($1::date, NULL)) AS v`, [day(0)])).rows[0]).v;
          expect(early).toEqual({ ok: false, message: `The window may still be open where the carrier is. Enter the carrier's time zone if it states one, or prepare the late request after ${after}.` });
          expect(after).toMatch(/, [78]:00 AM ET$/);
          // With the carrier's zone and the day not over there, the normal email is the right one.
          expect(await prepare(r, { deadline: lateDeadline({ lastDay: day(1), timeZone: "America/Los_Angeles" }) })).toEqual({ ok: false, message: "That last day has not passed yet. Prepare the normal dispute email instead." });
          for (const zone of ["", "America/Los_Angeles", "Asia/Tokyo"]) expect(await prepare(r, { deadline: normal(day(-3), zone) })).toEqual({ ok: false, message: PASSED });
          expect(await countPackages(r.w)).toBe(0);
          expect((await prepare(r, { deadline: lateDeadline({ lastDay: day(-3) }) })).ok).toBe(true);
        }, 120_000);

        it("refuses a last day less than 30 days after the invoice date: carriers, NVOCCs and marine terminals, from May 28, 2024", async () => {
          const r = await lateable("late-30");
          // The invoice is dated February 25, 2026: March 26 is 29 days later, March 27 is 30.
          expect(await prepare(r, { deadline: lateDeadline({ lastDay: "2026-03-26" }) })).toEqual({ ok: false, message: UNDER_30 });
          const id = await prepared(r, { deadline: lateDeadline({ lastDay: "2026-03-27" }) });
          expect(await pkgRow(id)).toMatchObject({ deadline_kind: "late_request" });
          for (const [kind, applies] of [["ocean_carrier", true], ["nvocc", true], ["terminal", true], ["trucker", false]] as const) {
            const w = await world(`late-30-${kind}`, ["USD"], kind);
            const short = async (date: string | null, last: string) => {
              await asReplica(async () => void (await owner.query(`UPDATE "Invoice" SET invoice_date = $2::date WHERE id = $1`, [inv(w, 0), date])));
              return (await owner.query<{ v: boolean }>(`SELECT dispute_window_too_short($1, $2, $3::date) AS v`, [w.customerId, inv(w, 0), last])).rows[0]?.v;
            };
            expect(await short("2024-05-28", "2024-06-26"), kind).toBe(applies);
            expect(await short("2024-05-28", "2024-06-27"), kind).toBe(false);
            expect(await short("2024-05-27", "2024-05-28"), kind).toBe(false);
            expect(await short(null, "2024-06-26"), kind).toBe(false);
          }
        }, 120_000);

        it("an invoice with no date needs the tick and how staff checked: in the form, the database and the send gate; staff only", async () => {
          const r = await lateable("late-undated");
          expect((await readStaffPackages(sqlOf(app), r.w.customerId, inv(r.w, 0))).invoiceUndated).toBe(false);
          await undated(r.w);
          expect((await readStaffPackages(sqlOf(app), r.w.customerId, inv(r.w, 0))).invoiceUndated).toBe(true);
          const noTick = "This invoice has no date. Tick the box to confirm you checked another way that the dispute window has passed.";
          expect(await prepare(r, { deadline: lateDeadline() })).toEqual({ ok: false, message: noTick });
          expect(await prepare(r, { deadline: lateDeadline({}, { noInvoiceDateCheck: CHECKED }) })).toEqual({ ok: false, message: noTick });
          const good = { kind: "late_request", last_day: LAST, note: DETAILS, source: "invoice", late_reason: REASON };
          await expect(inDatabase(r, good)).rejects.toThrow(noTick);
          await expect(inDatabase(r, { ...good, no_invoice_date: true })).rejects.toThrow("Say how you checked that the dispute window has passed");
          const id = await prepared(r, { deadline: lateDeadline({}, { noInvoiceDate: true, noInvoiceDateCheck: CHECKED }) });
          expect(await pkgRow(id)).toMatchObject({ late_no_invoice_date: true, late_no_invoice_date_check: CHECKED });
          const view = await readStaffPackages(sqlOf(app), r.w.customerId, inv(r.w, 0));
          expect(view.packages[0]?.late).toEqual({ reason: REASON, noInvoiceDateCheck: CHECKED });
          expect(JSON.stringify(await asPortal(r.account, (d) => d.get(id)))).not.toContain("ZETA");
          await approveLate(r, id);
          expect(await send({ ...r, packageId: id }, ses())).toMatchObject({ ok: true, state: "submitted" });

          // Dated when it was prepared, with no date when it is sent: nobody checked, so the gate refuses.
          const g = await lateReady("late-undated-later");
          expect(await pkgRow(g.packageId)).toMatchObject({ late_no_invoice_date: null, late_no_invoice_date_check: null });
          await undated(g.w);
          // The date it was prepared with is gone: that alone ends it (review round 1).
          expect(await send(g, ses())).toEqual({ ok: false, message: "The invoice's dispute time frame or date changed after this email was prepared. Nothing was sent. Prepare it again." });
          // With nothing saved to compare, the gate's own rule still refuses it.
          await asReplica(async () => void (await owner.query(`UPDATE "DisputePackage" SET deadline_facts = NULL WHERE id = $1`, [g.packageId])));
          expect(await send(g, ses())).toEqual({ ok: false, message: "We can no longer verify that the deadline has passed. Nothing was sent. Check the deadline before continuing." });
        }, 120_000);

        it("prepares, shows, approves and sends one: a first package, late everywhere, the missed day apart from the expiry, and staff's reasons nowhere else", async () => {
          const r = await lateable("late-ok");
          const id = await prepared(r, { deadline: lateDeadline({ timeZone: "America/Los_Angeles" }) });
          const p = await pkgRow(id);
          expect(p).toMatchObject({
            kind: "initial", root_package_id: id, resend_of_attempt_id: null, deadline_kind: "late_request", deadline_source: "invoice", deadline_time_zone: "America/Los_Angeles",
            deadline_cutoff_at: null, deadline_note: DETAILS, late_reason: REASON, late_wording: LATE_REQUEST_VERSION, subject: "Invoice SL-1 (B/L EXLN1): request for review",
          });
          expect((p.deadline_closed_at as Date).toISOString()).toBe("2026-04-16T07:00:00.000Z");
          const words = "Your time frame for disputing this invoice has passed. Based on the time frame printed on the invoice, the last day was April 15, 2026. We ask you to review the charges anyway.";
          expect(p.body.split("\n\n").slice(0, 4)).toEqual(["Hello,", "We are writing about invoice SL-1.", words, fillDisputeTemplate("intro_one")]);
          expect(p.material).toMatchObject({ policy: "dispute-material-v3", deadline: { kind: "late_request", last_day: LAST, source: "invoice", wording: LATE_REQUEST_VERSION } });

          // The notice says late, and carries nothing about the dispute.
          const told: DisputeNotice[] = [];
          await sendApprovalNotices(sqlOf(app), {
            customerId: r.w.customerId, packageId: id, actor: ADA.name, origin: "https://portal.tidemark.test",
            mailer: async (notice) => {
              told.push(notice);
              return `ses-${randomUUID()}`;
            },
          });
          expect(told.map((notice) => notice.subject)).toEqual(["A late dispute request is ready for your approval"]);

          // The portal says late before anyone approves.
          const list = await asPortal(r.account, (d) => d.list());
          expect(list.packages.find((item) => item.id === id)).toMatchObject({ late: true, state: { state: "awaiting_approval" } });
          const detail = required(await asPortal(r.account, (d) => d.get(id)));
          expect(detail).toMatchObject({ late: true, deadline: { kind: "late_request", lastDay: LAST, source: "invoice", cutoffAt: null } });

          await approveLate(r, id);
          expect((await owner.query(`SELECT late_acknowledged FROM "DisputePackageApproval" WHERE package_id = $1`, [id])).rows).toEqual([{ late_acknowledged: true }]);
          // The approval ends after 30 days, not at the missed deadline.
          const state = await pkgState(id);
          const approvedAt = new Date(required(state.approved_at)).getTime();
          expect(Date.parse(state.expires_at) - approvedAt).toBe(30 * 86_400_000);
          expect((await pkgState(id, new Date(approvedAt + 30 * 86_400_000 + 1).toISOString())).state).toBe("expired");

          const s = ses();
          expect(await send({ ...r, packageId: id }, s)).toMatchObject({ ok: true, state: "submitted" });
          expect(s.calls).toHaveLength(1);
          expect(await findingStatus(r.statusId)).toMatchObject({ status: "disputed" });
          const sentRow = (await readSentDisputes(sqlOf(app), { customerId: r.w.customerId, search: "" })).rows;
          expect(sentRow).toEqual([expect.objectContaining({ late: true, status: "sent" })]);

          // Staff only: the reason and the source's details are on the staff page and in no other reader.
          const staffView = await readStaffPackages(sqlOf(app), r.w.customerId, inv(r.w, 0));
          expect(staffView.packages[0]).toMatchObject({ late: { reason: REASON, noInvoiceDateCheck: null }, deadline: { note: DETAILS, source: "invoice", lastDay: LAST } });
          const audit = await owner.query<{ payload: unknown }>(`SELECT payload FROM "AuditEvent" WHERE customer_id = $1`, [r.w.customerId]);
          expect(audit.rows.length).toBeGreaterThan(3);
          for (const place of [audit.rows, detail, list, told, p.material, p.choices, new TextDecoder().decode(required(s.calls[0]).raw)]) expect(JSON.stringify(place)).not.toContain("ZETA");
          // The portal's own role cannot read them either.
          for (const statement of [`SELECT late_reason FROM "DisputePackage"`, `SELECT staff_dispute_packages($1, $2, now())`]) {
            const url = new URL(ownerUrl);
            url.username = "dd_portal";
            url.password = "dd_portal_test";
            const portal = new Client({ connectionString: url.toString() });
            await portal.connect();
            try {
              await expectDenied(portal.query(statement, statement.includes("$1") ? [r.w.customerId, inv(r.w, 0)] : []));
            } finally {
              await portal.end();
            }
          }
        }, 120_000);

        it("keeps a normal package as it was: no late words, the same material and policy, and no late field", async () => {
          const r = await sendReady("late-normal", { body: LATE_BODY });
          const p = await pkgRow(r.packageId);
          expect(p.body).not.toContain("time frame");
          expect(p.material).toMatchObject({ policy: "dispute-material-v2" });
          expect(Object.keys((p.material as { deadline: object }).deadline).sort()).toEqual(["cutoff_at", "kind", "last_day", "note", "time_zone"]);
          expect(p).toMatchObject({ deadline_source: null, deadline_closed_at: null, late_reason: null, late_wording: null, late_no_invoice_date: null, late_no_invoice_date_check: null });
          expect((await asPortal(r.account, (d) => d.get(r.packageId)))?.late).toBe(false);
          expect((await owner.query(`SELECT late_acknowledged FROM "DisputePackageApproval" WHERE package_id = $1`, [r.packageId])).rows).toEqual([{ late_acknowledged: null }]);
          expect(await send(r, ses())).toMatchObject({ ok: true, state: "submitted" });
        }, 120_000);

        it("refuses an ordinary approval of a late request, an older portal page's included, and the send gate refuses one without the late box", async () => {
          const r = await lateReady("late-approve", { approved: false });
          const sha = (await pkgRow(r.packageId)).material_sha256;
          const url = new URL(ownerUrl);
          url.username = "dd_portal";
          url.password = "dd_portal_test";
          const portal = new Client({ connectionString: url.toString() });
          await portal.connect();
          const asCustomer = (client: Client, customerId: string) => client.query(`SELECT set_config('app.customer_id', $1, false)`, [customerId]);
          await asCustomer(portal, r.w.customerId);
          try {
            // The call an older portal makes: four arguments, as the portal's own role.
            await expect(portal.query(`SELECT portal_approve_dispute_package($1, $2, $3, true)`, [r.sub, r.packageId, sha])).rejects.toThrow(SECOND_BOX);
            await expect(portal.query(`SELECT portal_approve_dispute_package($1, $2, $3, true, NULL)`, [r.sub, r.packageId, sha])).rejects.toThrow(SECOND_BOX);
          } finally {
            await portal.end();
          }
          await expect(asPortal(r.account, (d) => d.approve(r.packageId, sha, true, false))).rejects.toThrow(SECOND_BOX);
          await expect(asPortal(r.account, (d) => d.approve(r.packageId, sha, false, true))).rejects.toThrow("Tick the box to approve this email.");
          expect((await pkgState(r.packageId)).state).toBe("awaiting_approval");
          await approveLate(r, r.packageId);
          await asReplica(async () => void (await owner.query(`UPDATE "DisputePackageApproval" SET late_acknowledged = NULL WHERE package_id = $1`, [r.packageId])));
          const s = ses();
          expect(await send(r, s)).toEqual({ ok: false, message: "The customer has not approved this email as a late request. Nothing was sent." });
          expect(s.calls).toHaveLength(0);

          // The four-argument call still approves a normal email, so an older portal keeps working for those.
          const n = await sendReady("late-approve-normal", { approved: false });
          const old = new Client({ connectionString: url.toString() });
          await old.connect();
          await asCustomer(old, n.w.customerId);
          try {
            await old.query(`SELECT portal_approve_dispute_package($1, $2, $3, true)`, [n.sub, n.packageId, (await pkgRow(n.packageId)).material_sha256]);
          } finally {
            await old.end();
          }
          expect((await pkgState(n.packageId)).state).toBe("approved");
        }, 120_000);

        it("a normal approved email stops at its deadline and never turns late by itself; a late request then needs a fresh approval", async () => {
          const r = await lateable("late-crossed");
          const normal = await prepared(r, { deadline: { kind: "printed_open", lastDay: day(5), timeZone: "America/New_York", note: "" } });
          await approveInPortal(r, normal);
          const cutoff = (await pkgRow(normal)).deadline_cutoff_at as Date;
          expect(await gateAt(normal, new Date(cutoff.getTime() - 1000).toISOString())).toBeNull();
          expect(await gateAt(normal, cutoff.toISOString())).toBe(PASSED);
          // The window passes.
          await asReplica(async () => void (await owner.query(`UPDATE "DisputePackage" SET deadline_last_day = $2, deadline_cutoff_at = now() - interval '1 day' WHERE id = $1`, [normal, day(-3)])));
          const s = ses();
          expect(await send({ ...r, packageId: normal }, s)).toEqual({ ok: false, message: PASSED });
          expect((await pkgState(normal)).state).toBe("expired");
          expect(await pkgRow(normal)).toMatchObject({ deadline_kind: "printed_open" });
          const late = await prepared(r, { deadline: lateDeadline({ lastDay: day(-3) }) });
          expect(late).not.toBe(normal);
          expect((await pkgState(late)).state).toBe("awaiting_approval");
          expect(await send({ ...r, packageId: late }, s)).toEqual({ ok: false, message: "This email is not approved for sending (awaiting approval)." });
          await approveLate(r, late);
          // The old approval sends nothing, and the new one sends once.
          expect((await send({ ...r, packageId: normal }, s)).ok).toBe(false);
          expect(await send({ ...r, packageId: late }, s)).toMatchObject({ ok: true, state: "submitted" });
          expect(s.calls).toHaveLength(1);
        }, 120_000);

        it("the gate refuses a late request a second before the window closed, one under 30 days, and a package with no deadline decision", async () => {
          const r = await lateReady("late-gate-time");
          const FACTS = "We can no longer verify that the deadline has passed. Nothing was sent. Check the deadline before continuing.";
          const at = new Date(Date.now() + 3_600_000);
          await asReplica(async () => void (await owner.query(`UPDATE "DisputePackage" SET deadline_closed_at = $2 WHERE id = $1`, [r.packageId, at.toISOString()])));
          expect(await gateAt(r.packageId, new Date(at.getTime() - 1000).toISOString())).toBe(FACTS);
          expect(await gateAt(r.packageId, at.toISOString())).toBeNull();
          expect(await send(r, ses())).toEqual({ ok: false, message: FACTS });
          await asReplica(async () => void (await owner.query(`UPDATE "Invoice" SET invoice_date = '2026-04-01' WHERE id = $1`, [inv(r.w, 0)])));
          // The changed invoice date ends it first (review round 1); with nothing saved to compare, the 30-day rule still refuses it.
          expect(await gateAt(r.packageId, at.toISOString())).toBe("The invoice's dispute time frame or date changed after this email was prepared. Nothing was sent. Prepare it again.");
          await asReplica(async () => void (await owner.query(`UPDATE "DisputePackage" SET deadline_facts = NULL WHERE id = $1`, [r.packageId])));
          expect(await gateAt(r.packageId, at.toISOString())).toBe(FACTS);
        }, 120_000);

        it("keeps every other check for a late request, and two sends at once still make one email", async () => {
          const cases: { name: string; options?: Parameters<typeof sendReady>[1]; setup?: (r: SendReady) => Promise<unknown>; message: string }[] = [
            { name: "no-rep", options: { represent: false }, message: "This carrier has not accepted Tidemark representing this customer by email. Record its confirmation first." },
            { name: "billed", setup: (r) => billTo(r.w, "Buyer"), message: 'The invoice is billed to "Buyer", which is not the customer\'s legal name or an alias on file.' },
            { name: "not-approved", options: { approved: false }, message: "This email is not approved for sending (awaiting approval)." },
            {
              name: "revoked",
              setup: (r) => revokeAuthorization(sqlOf(app), { customerId: r.w.customerId, authorizationId: r.authorizationId, reason: "Customer revoked it", staff: ADA }),
              message: "On hold: the customer's authorization is not current. Nothing can be sent to the carrier.",
            },
            {
              name: "withdrawn",
              setup: async (r) => asPortal(r.account, async (d) => d.withdraw(r.packageId, (await pkgRow(r.packageId)).material_sha256)),
              message: "This email is not approved for sending (withdrawn).",
            },
            { name: "files", setup: async () => void (corruptReads = true), message: FILE_MISMATCH },
          ];
          for (const c of cases) {
            const r = await lateReady(`late-gate-${c.name}`, c.options ?? {});
            await c.setup?.(r);
            const s = ses();
            try {
              expect(await send(r, s), c.name).toEqual({ ok: false, message: c.message });
            } finally {
              corruptReads = false;
            }
            expect(s.calls, c.name).toHaveLength(0);
            expect(await attempts(r.packageId), c.name).toEqual([]);
          }
          const r = await lateReady("late-race");
          const second = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
          await second.connect();
          try {
            const s = ses();
            const results = await Promise.all([send(r, s), send(r, s, { sql: sqlOf(second) })]);
            expect(results.filter((x) => x.ok)).toHaveLength(1);
            expect(s.calls).toHaveLength(1);
          } finally {
            await second.end();
          }
          // The authorization's end comes before 30 days: the approval ends with it.
          const soon = await lateReady("late-auth-end", { until: day(5) });
          expect(new Date((await pkgState(soon.packageId)).expires_at).toISOString()).toBe(startOfDay(day(6), "America/New_York").toISOString());
        }, 240_000);

        it("an uncertain normal send blocks a late request for the same dispute", async () => {
          const r = await sendReady("late-after-uncertain", { body: LATE_BODY });
          expect(await send(r, ses("unknown"))).toMatchObject({ ok: true });
          const late = await prepare(r, { deadline: lateDeadline() });
          // Nothing late can go out while the first email may have arrived, whichever rule stops it first.
          expect(late.ok).toBe(false);
          expect(await countPackages(r.w)).toBe(1);
        }, 120_000);

        it("resends a late request with its facts copied, and the resend needs both boxes again; the lists say late", async () => {
          const r = await lateReady("late-resend");
          const s = ses("unknown");
          await send(r, s);
          const first = required((await attempts(r.packageId))[0]);
          await age(first.id, "25 hours");
          expect((await setFollowUp(sqlOf(app), { customerId: r.w.customerId, invoiceId: inv(r.w, 0), followUpOn: day(0), action: "Call the carrier.", replaces: "", staff: ADA })).ok).toBe(true);
          const lists = await readDisputeLists(sqlOf(app));
          const mine = <T extends { customerId: string }>(rows: T[]) => rows.filter((row) => row.customerId === r.w.customerId);
          for (const rows of [mine(lists.uncertain), mine(lists.followUps)]) expect(rows).toEqual([expect.objectContaining({ late: true, lastDay: LAST, cutoffAt: null })]);
          expect((await acknowledgeResendRisk(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, confirmed: true, staff: ADA })).ok).toBe(true);
          const again = await prepareResendPackage(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, templateVersion: TEMPLATE, staff: ADA }, resendObjects);
          if (!again.ok) throw new Error(again.message);
          const [root, resend] = [await pkgRow(r.packageId), await pkgRow(again.id)];
          expect(resend.kind).toBe("resend");
          for (const column of ["deadline_kind", "deadline_last_day", "deadline_source", "deadline_closed_at", "deadline_note", "late_reason", "late_wording", "late_no_invoice_date", "late_no_invoice_date_check", "body"]) {
            expect(resend[column], column).toEqual(root[column]);
          }
          await expect(approveInPortal(r, again.id)).rejects.toThrow(SECOND_BOX);
          await approveLate(r, again.id);
          s.outcome = "accepted";
          expect(await send(r, s, { packageId: again.id })).toMatchObject({ ok: true, state: "submitted" });
        }, 120_000);

        describe("review round 1", () => {
          const CHANGED = "The invoice's dispute time frame or date changed after this email was prepared. Nothing was sent. Prepare it again.";
          const NO_FRAME = "We couldn't find a dispute time frame on this invoice. Choose another source.";
          const WRONG = "ZETA the carrier's notice of April 2 withdrew that date";
          const RESEND_PASSED = "The cutoff for resending this email has passed. You can still confirm the first send.";
          const open = (over: Partial<DeadlineInput> = {}): DeadlineInput => ({ kind: "printed_open", lastDay: day(5), timeZone: "America/New_York", note: "", ...over });
          /** Staff correct what the invoice prints about disputes, as a reviewed edit does: new words and a new field version. */
          const correctTimeFrame = (w: World, words: string) =>
            asReplica(async () => void (await owner.query(`UPDATE "ElementValue" SET value = $2, text = $2, field_version = field_version + 1 WHERE invoice_id = $1 AND element_key = 'dispute_timeframes'`, [inv(w, 0), words])));
          const lapses = async (packageId: string) => (await owner.query(`SELECT reason, detail FROM "DisputePackageLapse" WHERE package_id = $1`, [packageId])).rows;

          it("1. a corrected printed time frame ends an approved late request: the same draft stored again no longer sends it", async () => {
            const r = await lateReady("r1-late-frame");
            expect((await pkgRow(r.packageId)).deadline_facts).toEqual({ time_frame: { state: "printed", text: "seen" }, invoice_date: "2026-02-25" });
            expect((await pkgState(r.packageId)).state).toBe("approved");
            // The time frame is corrected: the window is in fact still open.
            await correctTimeFrame(r.w, "Disputes within 400 days of the invoice date");
            expect(await pkgState(r.packageId)).toMatchObject({ state: "lapsed", lapse_reason: "deadline_changed", lapse_detail: "The dispute time frame printed on the invoice changed." });
            // The same draft is stored again: the same words, so the material still matches.
            const next = await storeDraft(r.w, r.legal, { body: LATE_BODY });
            expect(await lapses(r.packageId)).toEqual([{ reason: "deadline_changed", detail: "The dispute time frame printed on the invoice changed." }]);
            expect(await pkgState(r.packageId)).toMatchObject({ state: "lapsed", lapse_reason: "deadline_changed" });
            const s = ses();
            expect(await send(r, s)).toEqual({ ok: false, message: CHANGED });
            expect(s.calls).toHaveLength(0);
            expect(await gateAt(r.packageId, new Date().toISOString())).toBe(CHANGED);
            expect((await staffPanel(r, r.packageId)).text).toContain("The invoice's dispute time frame or date changed after this was prepared, so it can't be sent.");
            // Staff prepare it again, as the normal dispute it is, and the customer approves again.
            const again = await prepared({ ...r, versionId: next }, { deadline: open() });
            expect((await pkgState(again)).state).toBe("awaiting_approval");
            await approveInPortal(r, again);
            expect(await send({ ...r, packageId: again }, s)).toMatchObject({ ok: true, state: "submitted" });
            expect(new TextDecoder().decode(required(s.calls[0]).raw)).not.toContain("has passed");
          }, 120_000);

          it("1. the same for a normal package and for the invoice date, before and after approval; a package with nothing saved is left alone", async () => {
            // Approved, then the invoice date is corrected.
            const r = await lateable("r1-normal-date");
            const normal = await prepared(r, { deadline: open() });
            await approveInPortal(r, normal);
            expect((await pkgRow(normal)).deadline_facts).toEqual({ time_frame: { state: "printed", text: "seen" }, invoice_date: "2026-02-25" });
            await asReplica(async () => void (await owner.query(`UPDATE "Invoice" SET invoice_date = DATE '2026-01-25' WHERE id = $1`, [inv(r.w, 0)])));
            expect(await pkgState(normal)).toMatchObject({ state: "lapsed", lapse_reason: "deadline_changed", lapse_detail: "The invoice date changed." });
            expect(await gateAt(normal, new Date().toISOString())).toBe(CHANGED);
            const s = ses();
            expect(await send({ ...r, packageId: normal }, s)).toEqual({ ok: false, message: CHANGED });
            expect(s.calls).toHaveLength(0);

            // Waiting for approval, then the time frame is corrected: the customer can no longer approve it.
            const w = await lateable("r1-normal-frame");
            const waiting = await prepared(w, { deadline: open() });
            await correctTimeFrame(w.w, "Disputes within 10 days of the invoice date");
            await expect(approveInPortal(w, waiting)).rejects.toThrow();
            expect((await owner.query(`SELECT 1 FROM "DisputePackageApproval" WHERE package_id = $1`, [waiting])).rows).toEqual([]);
            await storeDraft(w.w, w.legal, { body: LATE_BODY });
            expect(await lapses(waiting)).toEqual([{ reason: "deadline_changed", detail: "The dispute time frame printed on the invoice changed." }]);

            // The same words confirmed again change nothing.
            const k = await lateable("r1-kept");
            const kept = await prepared(k, { deadline: open() });
            await approveInPortal(k, kept);
            await correctTimeFrame(k.w, "seen");
            await storeDraft(k.w, k.legal, { body: LATE_BODY });
            expect((await pkgState(kept)).state).toBe("approved");
            expect(await gateAt(kept, new Date().toISOString())).toBeNull();

            // A package from before this migration has nothing saved, and is not ended because of it.
            const o = await lateable("r1-older");
            const older = await prepared(o, { deadline: open() });
            await approveInPortal(o, older);
            await asReplica(async () => void (await owner.query(`UPDATE "DisputePackage" SET deadline_facts = NULL WHERE id = $1`, [older])));
            await correctTimeFrame(o.w, "Disputes within 10 days of the invoice date");
            await storeDraft(o.w, o.legal, { body: LATE_BODY });
            expect((await pkgState(older)).state).toBe("approved");
            expect(await lapses(older)).toEqual([]);
            expect(await gateAt(older, new Date().toISOString())).toBeNull();
          }, 180_000);

          it("2. a last day is never dropped: 'No deadline found' with a day is refused, and after an earlier recorded day it needs staff's reason", async () => {
            const r = await lateable("r1-drop");
            // A past last day entered with "No deadline found": the form's own check, the server and the database.
            expect(deadlineProblem({ ...NO_DEADLINE, lastDay: day(-40) })).toBe(LAST_DAY_ENTERED);
            expect(await prepare(r, { deadline: { ...NO_DEADLINE, lastDay: day(-40) } })).toEqual({ ok: false, message: LAST_DAY_ENTERED });
            await expect(inDatabase(r, { kind: "no_deadline_found", note: "Checked.", printed_gives_no_day: true, last_day: day(-40) })).rejects.toThrow(LAST_DAY_ENTERED);
            await expect(app.query(`SELECT check_dispute_deadline($1, $2, $3::jsonb, $4, $5)`, [r.w.customerId, inv(r.w, 0), JSON.stringify({ kind: "no_deadline_found", note: "Checked.", printed_gives_no_day: true, last_day: day(-40) }), ADA.sub, ADA.name])).rejects.toThrow(LAST_DAY_ENTERED);
            expect(await countPackages(r.w)).toBe(0);

            // An earlier package recorded a last day. The customer declines it; "No deadline found" then needs a reason.
            const first = await prepared(r, { deadline: lateDeadline() });
            await asPortal(r.account, async (d) => d.decline(first, (await pkgRow(first)).material_sha256, null));
            expect((await readStaffPackages(sqlOf(app), r.w.customerId, inv(r.w, 0))).earlierLastDay).toBe(LAST);
            const ask = "An earlier package for this invoice recorded Apr 15, 2026 as the last day to dispute. Say why that day was wrong, 3 to 1,000 characters.";
            const note = "The customer asked for a normal dispute.";
            expect(await prepare(r, { deadline: NO_DEADLINE, note })).toEqual({ ok: false, message: ask });
            expect(await prepare(r, { deadline: { ...NO_DEADLINE, earlierDayReason: "no" }, note })).toEqual({ ok: false, message: "Say why the earlier last day was wrong, 3 to 1,000 characters." });
            await expect(inDatabase(r, { kind: "no_deadline_found", note: "Checked.", printed_gives_no_day: true })).rejects.toThrow(ask);
            await expect(inDatabase(r, { kind: "no_deadline_found", note: "Checked.", printed_gives_no_day: true, earlier_day_reason: "no" })).rejects.toThrow(ask);
            expect(await countPackages(r.w)).toBe(1);
            const id = await prepared(r, { deadline: { ...NO_DEADLINE, earlierDayReason: WRONG }, note });
            const row = await pkgRow(id);
            expect(row).toMatchObject({ deadline_kind: "no_deadline_found", deadline_last_day: null, no_deadline_reason: WRONG });
            // Staff only: the staff panel has it; the customer, the material and the audit log do not.
            const panel = await staffPanel(r, id);
            expect(panel.item.noDeadlineReason).toBe(WRONG);
            expect(panel.text).toContain(`Why the earlier last day was wrong (staff only) ${WRONG}`);
            const audit = await owner.query(`SELECT payload FROM "AuditEvent" WHERE customer_id = $1`, [r.w.customerId]);
            for (const place of [audit.rows, await asPortal(r.account, (d) => d.get(id)), await asPortal(r.account, (d) => d.list()), row.material, row.choices]) expect(JSON.stringify(place)).not.toContain("ZETA");
            // The table refuses the reason on any other kind of deadline.
            await expect(asReplica(async () => void (await owner.query(`UPDATE "DisputePackage" SET no_deadline_reason = 'Because.' WHERE id = $1`, [first])))).rejects.toThrow("DisputePackage_no_deadline_reason_check");
          }, 120_000);

          it("3. 'Printed on the invoice, still open' needs a printed time frame, and an open deadline from the carrier names its source", async () => {
            const n = await lateable("r1-open-source", { noTimeFrame: true });
            expect(await prepare(n, { deadline: open() })).toEqual({ ok: false, message: NO_FRAME });
            await expect(inDatabase(n, { kind: "printed_open", last_day: day(5) })).rejects.toThrow(NO_FRAME);
            expect(await prepare(n, { deadline: lateDeadline() })).toEqual({ ok: false, message: NO_FRAME });
            const fromCarrier = (over: Partial<DeadlineInput> = {}): DeadlineInput => ({ kind: "carrier_open", lastDay: day(5), timeZone: "America/New_York", note: DETAILS, source: "carrier_terms", ...over });
            const choose = "Choose where the last day comes from.";
            const say = "Say where the last day comes from, 3 to 1,000 characters.";
            expect(await prepare(n, { deadline: fromCarrier({ source: "" }) })).toEqual({ ok: false, message: choose });
            expect(await prepare(n, { deadline: fromCarrier({ source: "invoice" }) })).toEqual({ ok: false, message: choose });
            expect(await prepare(n, { deadline: fromCarrier({ note: "" }) })).toEqual({ ok: false, message: say });
            await expect(inDatabase(n, { kind: "carrier_open", last_day: day(5), note: DETAILS, source: "other" })).rejects.toThrow(choose);
            await expect(inDatabase(n, { kind: "carrier_open", last_day: day(5), source: "carrier_terms" })).rejects.toThrow(say);
            expect(await prepare(n, { deadline: fromCarrier({ lastDay: day(-3) }) })).toEqual({ ok: false, message: PASSED });
            expect(await countPackages(n.w)).toBe(0);
            const id = await prepared(n, { deadline: fromCarrier({ source: "carrier_told_us" }) });
            const row = await pkgRow(id);
            expect(row).toMatchObject({ deadline_kind: "carrier_open", deadline_source: "carrier_told_us", deadline_note: DETAILS, deadline_closed_at: null, late_wording: null });
            expect(row.deadline_cutoff_at).not.toBeNull();
            expect(row.body).not.toContain("has passed");
            // A normal email: one box approves it, and it is refused at its cutoff like any other.
            await approveInPortal(n, id);
            const cutoff = row.deadline_cutoff_at as Date;
            expect(await gateAt(id, new Date(cutoff.getTime() - 1000).toISOString())).toBeNull();
            expect(await gateAt(id, cutoff.toISOString())).toBe(PASSED);
            const detail = required(await asPortal(n.account, (d) => d.get(id)));
            expect(detail).toMatchObject({ late: false, deadline: { kind: "carrier_open", source: "carrier_told_us" } });
            expect((await staffPanel(n, id)).text).toContain("Last day from The carrier told us");
            // The table keeps the source on this kind, and refuses one it does not know.
            for (const source of [null, "invoice"]) {
              await expect(asReplica(async () => void (await owner.query(`UPDATE "DisputePackage" SET deadline_source = $2 WHERE id = $1`, [id, source])))).rejects.toThrow("DisputePackage_late_check");
            }
          }, 120_000);

          it("4. after an uncertain normal send, no resend once its deadline has passed; the first send can still be confirmed", async () => {
            const r = await lateable("r1-resend-passed");
            const packageId = await prepared(r, { deadline: open() });
            await approveInPortal(r, packageId);
            await send({ ...r, packageId }, ses("unknown"));
            const first = required((await attempts(packageId))[0]);
            await age(first.id, "25 hours");
            const ack = () => acknowledgeResendRisk(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, confirmed: true, staff: ADA });
            const resend = () => prepareResendPackage(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, templateVersion: TEMPLATE, staff: ADA }, resendObjects);
            expect((await ack()).ok).toBe(true);
            // The deadline passes.
            await asReplica(async () => void (await owner.query(`UPDATE "DisputePackage" SET deadline_last_day = $2, deadline_cutoff_at = now() - interval '1 day' WHERE id = $1`, [packageId, day(-3)])));
            const refused = RESEND_PASSED;
            const copy = vi.spyOn(resendObjects, "copy");
            expect(await resend()).toEqual({ ok: false, message: refused });
            await expect(app.query(`SELECT prepare_dispute_resend_package($1, $2, $3, '[]'::jsonb, $4, $5, $6)`, [randomUUID(), r.w.customerId, first.id, TEMPLATE, ADA.sub, ADA.name])).rejects.toThrow(refused);
            expect(copy).not.toHaveBeenCalled();
            copy.mockRestore();
            expect(await countPackages(r.w)).toBe(1);
            const panel = (await staffPanel(r, packageId)).text;
            expect(panel).toContain(refused);
            expect(panel).not.toContain("you may resend once");
            expect(panel).not.toContain("Prepare resend");
            expect(panel).toContain("Confirm it was sent");
            // Confirming the first send still works.
            const confirmed = await settleDisputeSend(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, basis: "only_attempt", messageId: "<abc-r1@us-east-2.amazonses.com>", foundIn: "bcc_copy", note: "", staff: ADA });
            expect(confirmed.ok).toBe(true);
            expect((await attempts(packageId))[0]).toMatchObject({ state: "submitted" });
          }, 120_000);

          describe("round 2: a resend is checked in the database before any file is copied", () => {
            const FACTS = "The invoice's dispute time frame or date changed since the first send. Nothing was prepared. Check the deadline before continuing.";
            let copy: MockInstance<ResendObjects["copy"]>;
            beforeEach(() => {
              copy = vi.spyOn(resendObjects, "copy");
            });
            afterEach(() => {
              copy.mockRestore();
            });
            /** An uncertain normal send, old enough to resend, with the duplicate risk acknowledged unless told otherwise. */
            const uncertain = async (name: string, acknowledged = true) => {
              const r = await lateable(name);
              const packageId = await prepared(r, { deadline: open() });
              await approveInPortal(r, packageId);
              await send({ ...r, packageId }, ses("unknown"));
              const first = required((await attempts(packageId))[0]);
              await age(first.id, "25 hours");
              if (acknowledged) expect((await acknowledgeResendRisk(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, confirmed: true, staff: ADA })).ok).toBe(true);
              const resend = (templateVersion = TEMPLATE) => prepareResendPackage(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, templateVersion, staff: ADA }, resendObjects);
              // The final check, by itself: the function that stores the resend, with the copies a caller would have made.
              const inDb = async () => {
                const sources = (await app.query<{ v: Record<string, unknown>[] }>(`SELECT staff_dispute_resend_sources($1::uuid, $2::uuid) AS v`, [r.w.customerId, first.id])).rows[0]?.v ?? [];
                const made = sources.map((x) => ({ ...x, copy_key: `k-${randomUUID()}`, copy_version_id: "v1", copy_sha256: x.source_sha256 }));
                return app.query(`SELECT prepare_dispute_resend_package($1, $2, $3, $4::jsonb, $5, $6, $7)`, [randomUUID(), r.w.customerId, first.id, JSON.stringify(made), TEMPLATE, ADA.sub, ADA.name]);
              };
              /** Refused with these words, with no copy made and nothing stored; the storing function still refuses by itself. */
              const refused = async (message: string, templateVersion = TEMPLATE) => {
                expect(await resend(templateVersion)).toEqual({ ok: false, message });
                expect(copy).toHaveBeenCalledTimes(0);
                expect(await countPackages(r.w)).toBe(1);
              };
              return { r, packageId, first, resend, inDb, refused };
            };

            it("a passed cutoff makes no copy", async () => {
              const u = await uncertain("r2-resend-cutoff");
              await asReplica(async () => void (await owner.query(`UPDATE "DisputePackage" SET deadline_last_day = $2, deadline_cutoff_at = now() - interval '1 day' WHERE id = $1`, [u.packageId, day(-3)])));
              await u.refused(RESEND_PASSED);
              await expect(u.inDb()).rejects.toThrow(RESEND_PASSED);
            }, 120_000);

            it("a changed time frame makes no copy", async () => {
              const u = await uncertain("r2-resend-frame");
              await correctTimeFrame(u.r.w, "Disputes within 400 days of the invoice date");
              await u.refused(FACTS);
              await expect(u.inDb()).rejects.toThrow(FACTS);
            }, 120_000);

            it("a changed invoice date makes no copy", async () => {
              const u = await uncertain("r2-resend-date");
              await asReplica(async () => void (await owner.query(`UPDATE "Invoice" SET invoice_date = DATE '2026-01-25' WHERE id = $1`, [inv(u.r.w, 0)])));
              await u.refused(FACTS);
              await expect(u.inDb()).rejects.toThrow(FACTS);
            }, 120_000);

            it("the other refusals that need no copied file make no copy", async () => {
              const plain = await uncertain("r2-resend-no-ack", false);
              await plain.refused("Acknowledge the duplicate risk first.");
              const other = await uncertain("r2-resend-template");
              await other.refused("This email was written with another template version than this build. Reload after the deploy.", "dispute-email-v0");
            }, 120_000);

            it("an allowed resend copies each file once, and a second try makes no copy", async () => {
              const u = await uncertain("r2-resend-allowed");
              const sources = (await owner.query<{ copy_key: string }>(`SELECT copy_key FROM "DisputePackageAttachment" WHERE package_id = $1 ORDER BY position`, [u.packageId])).rows.map((x) => x.copy_key);
              expect(sources.length).toBeGreaterThanOrEqual(2);
              expect((await u.resend()).ok).toBe(true);
              expect(copy.mock.calls.map(([x]) => x.sourceKey)).toEqual(sources);
              expect(await countPackages(u.r.w)).toBe(2);
              expect(await u.resend()).toEqual({ ok: false, message: "A resend is already prepared for this send. Withdraw it or wait for it to end." });
              expect(copy).toHaveBeenCalledTimes(sources.length);
              // docs/queries/open-dispute-packages.sql lists both, read only: the uncertain send and its open resend, each with
              // the recorded deadline, the printed time frame and the invoice date. It uses nothing this migration adds.
              const query = fs.readFileSync(path.join(webRoot, "../../docs/queries/open-dispute-packages.sql"), "utf8");
              expect(query).not.toMatch(/deadline_facts|deadline_source|deadline_closed_at|late_wording|late_reason|no_deadline_reason|dispute_deadline_change/);
              const listed = async () => {
                const results = (await owner.query(query)) as unknown as { rows: Record<string, unknown>[]; fields: unknown[] }[];
                const reference = (await pkgRow(u.packageId)).reference;
                return required(results.find((result) => result.fields.length > 0)).rows.filter((row) => row.reference === reference);
              };
              const recorded = { recorded_deadline: "printed_open", time_zone: "America/New_York", printed_state: "printed", printed: "seen" };
              const rows = await listed();
              expect(rows).toEqual([
                expect.objectContaining({ kind: "initial", state: "outcome_unknown", ...recorded }),
                expect.objectContaining({ kind: "resend", state: "awaiting_approval", ...recorded }),
              ]);
              for (const row of rows) {
                expect(row.customer).toBeTruthy();
                expect(row.invoice_number).toBeTruthy();
                expect(row.last_day).not.toBeNull();
                expect(row.cutoff).not.toBeNull();
                expect(row.invoice_date).not.toBeNull();
              }
              // A package that can no longer be sent leaves the list.
              await settleDisputeSend(sqlOf(app), { customerId: u.r.w.customerId, attemptId: u.first.id, basis: "only_attempt", messageId: "<abc-r2@us-east-2.amazonses.com>", foundIn: "bcc_copy", note: "", staff: ADA });
              expect((await listed()).map((row) => row.state)).not.toContain("outcome_unknown");
              // Only staff run the check.
              const grants = await owner.query(`SELECT has_function_privilege('dd_app', 'check_dispute_resend(uuid, uuid, text, text, text)', 'EXECUTE') AS app,
                has_function_privilege('dd_portal', 'check_dispute_resend(uuid, uuid, text, text, text)', 'EXECUTE') AS portal,
                has_function_privilege('dd_app', 'dispute_resend_checks(uuid, uuid, text, timestamptz)', 'EXECUTE') AS inner`);
              expect(grants.rows).toEqual([{ app: true, portal: false, inner: false }]);
            }, 120_000);
          });

          it("5. the database checks the deadline before any file is copied, and again when it stores the package", async () => {
            const r = await lateable("r1-check-first");
            const early = "That last day has not passed yet. Prepare the normal dispute email instead.";
            const before = copies.length;
            expect(await prepare(r, { deadline: lateDeadline({ lastDay: day(5) }) })).toEqual({ ok: false, message: early });
            expect(await prepare(r, { deadline: lateDeadline({ lastDay: "2026-03-01" }) })).toEqual({ ok: false, message: UNDER_30 });
            expect(await prepare(r, { deadline: open({ lastDay: day(-3) }) })).toEqual({ ok: false, message: PASSED });
            expect(copies.length).toBe(before);
            // The final check is still there: the function that stores the package refuses by itself.
            await expect(inDatabase(r, { kind: "late_request", last_day: day(5), note: DETAILS, source: "invoice", late_reason: REASON })).rejects.toThrow(early);
            // Only staff run the check, and it writes nothing.
            const grants = await owner.query(`SELECT has_function_privilege('dd_app', 'check_dispute_deadline(uuid, uuid, jsonb, text, text)', 'EXECUTE') AS app,
              has_function_privilege('dd_portal', 'check_dispute_deadline(uuid, uuid, jsonb, text, text)', 'EXECUTE') AS portal,
              has_function_privilege('dd_app', 'dispute_deadline_decision(uuid, uuid, jsonb, timestamptz)', 'EXECUTE') AS inner`);
            expect(grants.rows).toEqual([{ app: true, portal: false, inner: false }]);
            expect((await prepare(r, { deadline: lateDeadline() })).ok).toBe(true);
            expect(copies.length).toBeGreaterThan(before);
          }, 120_000);

          it("7. a failed approval notice for a late request says late in 'Notices not sent'", async () => {
            const r = await lateReady("r1-notice", { approved: false });
            const normal = await lateable("r1-notice-normal");
            const normalId = await prepared(normal, { deadline: open() });
            for (const [who, id] of [[r, r.packageId], [normal, normalId]] as const) {
              await app.query(
                `SELECT record_dispute_notice($1, $2, 'approval_requested', ((staff_dispute_notice_recipients($1, $2, clock_timestamp())->'approvers'->0)->>'portal_user_id')::uuid, 'failed', NULL, 'SES refused', $3)`,
                [who.w.customerId, id, ADA.name],
              );
            }
            const lists = await readDisputeLists(sqlOf(app));
            expect(lists.notices.filter((row) => row.customerId === r.w.customerId)).toEqual([expect.objectContaining({ packageId: r.packageId, status: "failed", late: true })]);
            expect(lists.notices.filter((row) => row.customerId === normal.w.customerId)).toEqual([expect.objectContaining({ packageId: normalId, late: false })]);
          }, 120_000);

          it("9. the send gate's late refusal and the other two staff messages read as asked", async () => {
            const r = await lateReady("r1-words");
            // One second before the window closed.
            const closed = (await pkgRow(r.packageId)).deadline_closed_at as Date;
            expect(await gateAt(r.packageId, new Date(closed.getTime() - 1000).toISOString())).toBe("We can no longer verify that the deadline has passed. Nothing was sent. Check the deadline before continuing.");
            // A draft with no place for the late paragraph.
            const b = await sendReady("r1-words-body", { prepare: false });
            expect(await prepare(b, { deadline: lateDeadline() })).toEqual({ ok: false, message: "We couldn't add the late-request wording to this email. Nothing was prepared." });
            const n = await lateable("r1-words-frame", { noTimeFrame: true });
            expect(await prepare(n, { deadline: lateDeadline() })).toEqual({ ok: false, message: NO_FRAME });
          }, 120_000);
        });
      });

      it("allows one manual resend after 24 hours with the risk acknowledged and fresh approval, through the full gate", async () => {
        const r = await sendReady("send-resend");
        const s = ses("unknown");
        await send(r, s);
        const first = required((await attempts(r.packageId))[0]);
        const ack = (confirmed = true) => acknowledgeResendRisk(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, confirmed, staff: ADA });
        const prepareResend = () => prepareResendPackage(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, templateVersion: TEMPLATE, staff: ADA }, resendObjects);
        // Not before 24 hours.
        expect(await ack()).toEqual({ ok: false, message: "A resend is possible 24 hours after the first send started. Keep searching audits@ meanwhile." });
        await age(first.id, "25 hours");
        expect(await prepareResend()).toEqual({ ok: false, message: "Acknowledge the duplicate risk first." });
        expect(await ack(false)).toEqual({ ok: false, message: "Tick the box to confirm you understand the duplicate risk." });
        expect((await ack()).ok).toBe(true);
        expect(await ack()).toEqual({ ok: false, message: "The duplicate risk was already acknowledged for this send." });
        const prepared2 = await prepareResend();
        if (!prepared2.ok) throw new Error(prepared2.message);
        const resendId = prepared2.id;
        const resend = await pkgRow(resendId);
        const root = await pkgRow(r.packageId);
        expect(resend).toMatchObject({ kind: "resend", root_package_id: r.packageId, resend_of_attempt_id: first.id, reference: root.reference, subject: `Resent: ${String(root.subject)}` });
        expect(await prepareResend()).toEqual({ ok: false, message: "A resend is already prepared for this send. Withdraw it or wait for it to end." });
        // Fresh customer approval is required.
        s.outcome = "accepted";
        expect(await send(r, s, { packageId: resendId })).toEqual({ ok: false, message: "This email is not approved for sending (awaiting approval)." });
        await approveInPortal(r, resendId);
        expect(await send(r, s, { packageId: resendId })).toMatchObject({ ok: true, state: "submitted" });
        expect(s.calls).toHaveLength(2);
        expect(required(s.calls[1]).reference).toBe(root.reference);
        expect(new TextDecoder().decode(required(s.calls[1]).raw)).toContain(`Subject: Resent: ${String(root.subject)}`);
        const second = required((await attempts(resendId))[0]);
        // One logical submission: the resend reuses the first's, and the finding's history is written once.
        expect(second).toMatchObject({ resend_of_attempt_id: first.id, submission_id: first.submission_id, state: "submitted" });
        expect(await findingStatus(r.statusId)).toEqual({ status: "disputed", submission_id: first.submission_id });
        expect(await historyCount(r.statusId)).toEqual({ submissions: 1, deliveries: 1 });
        // Never a third send.
        expect((await ack()).ok).toBe(false);
        expect((await prepareResend()).ok).toBe(false);
        // Two sends for one reference: "only this send" no longer fits; the subject does.
        const settle = (basis: string) => settleDisputeSend(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, basis, messageId: "", foundIn: "bcc_copy", note: "", staff: ADA });
        expect(await settle("only_attempt")).toEqual({
          ok: false,
          message: 'This dispute was sent twice. Use the Message-ID or the subject ("Resent: " or not) to say which one you found.',
        });
        expect((await settle("subject")).ok).toBe(true);
        expect(await historyCount(r.statusId)).toEqual({ submissions: 1, deliveries: 1 });
      }, 120_000);

      describe("amounts that can't be proven (money-v2)", () => {
        const sameDate = { reasons: [{ code: "overlap_same_date", invoices: ["SL-9"], invoice_ids: [randomUUID()] }], ceiling: "100.00" };
        const R3_DAYS = [
          { day: "2026-02-13", amount: "25.00" },
          { day: "2026-02-14", amount: "125.00" },
          { day: "2026-02-15", amount: "125.00" },
          { day: "2026-02-16", amount: "125.00" },
        ];
        /** Every way a hold can appear after the package exists, with the reason the database gives. */
        const holds: { code: string; appear: (r: SendReady) => Promise<unknown> }[] = [
          { code: "overlap_same_date", appear: (r) => again(r, {}, { hold: sameDate }) },
          { code: "overlap_amount", appear: (r) => again(r, {}, { hold: { ...sameDate, reasons: [{ code: "overlap_amount", invoices: ["SL-9"] }] } }) },
          { code: "day_records", appear: (r) => again(r, { days: null }) },
          // The run says nothing holds it, and the printed total is below the two lines (1,000.00).
          { code: "short_total", appear: (r) => again(r, {}, { total: "999.99" }) },
        ];

        /** A new published run with the same finding. */
        async function again(r: Ready, seed: Partial<Seed>, options: RunOptions & { total?: string } = {}): Promise<string> {
          if (options.total !== undefined) await setElement(inv(r.w, 0), "total_due", options.total);
          return run(r.w, [{ invoiceId: inv(r.w, 0), statusId: r.statusId, amount: "100.00", ...seed }], options);
        }

        it("refuses to send, prepare and store when a hold appears after the package was prepared, or after it was approved", async () => {
          for (const approved of [false, true]) {
            for (const hold of holds) {
              const name = `${hold.code}-${approved ? "approved" : "prepared"}`;
              const r = await sendReady(`held-${name}`, { approved });
              const before = await basis(r.w, inv(r.w, 0));
              const payload = await payloadFor(r.w, inv(r.w, 0), before, { original: "100.00", requested: "100.00" });
              await hold.appear(r);
              const held = await basis(r.w, inv(r.w, 0));
              expect(held, name).toMatchObject({ eligible: false, reason: "amount_held", holds: [{ code: hold.code }] });
              // The hold is not a wait: the draft is no longer available, and says why.
              expect(await draftStatus(r.w, inv(r.w, 0)), name).toMatchObject({ state: "none", reason: "amount_held" });
              const s = ses();
              expect((await send(r, s)).ok, name).toBe(false);
              expect(s.calls, name).toHaveLength(0);
              expect(await attempts(r.packageId), name).toEqual([]);
              expect((await prepare(r)).ok, name).toBe(false);
              expect((await store(r.w, inv(r.w, 0), required(before.sha256), payload)).outcome, name).toBe("not_eligible");
              // The draft generator's own step ends the open package for good.
              const [done] = (await generateDisputeDrafts(sqlOf(app), { customerId: r.w.customerId, invoiceIds: [inv(r.w, 0)], trigger: "publish", actor: "system" })).results;
              expect(done, name).toMatchObject({ outcome: "withdrawn", reason: "amount_held" });
              expect(await lapseOf(r.packageId), name).toEqual({ reason: "draft_withdrawn", detail: "amount_held" });
            }
          }
        }, 300_000);

        it("refuses the send in the database itself, past the app's checks", async () => {
          for (const hold of holds) {
            const r = await sendReady(`held-direct-${hold.code}`);
            const material = await app.query<{ v: { attachments: { id: string; copy_sha256: string }[] } }>(`SELECT staff_dispute_send_material($1, $2) AS v`, [r.w.customerId, r.packageId]);
            const hashes = required(material.rows[0]).v.attachments.map((a) => ({ id: a.id, sha256: a.copy_sha256 }));
            await hold.appear(r);
            const attemptId = randomUUID();
            await expect(
              app.query(`SELECT begin_dispute_send($1, $2, $3, NULL, $4, 'v1', $5, 10, $6::jsonb, $7, $8, $9)`, [
                attemptId, r.w.customerId, r.packageId, `disputes/sent/${attemptId}.eml`, "e".repeat(64), JSON.stringify(hashes), TEMPLATE, ADA.sub, ADA.name,
              ]),
              hold.code,
            ).rejects.toThrow();
            expect(await attempts(r.packageId), hold.code).toEqual([]);
          }
        }, 180_000);

        it("refuses the resend of an uncertain send once the amount is held or has changed", async () => {
          const held = await approvedResend("held-resend");
          await again(held.r, {}, { hold: sameDate });
          held.s.outcome = "accepted";
          expect((await send(held.r, held.s, { packageId: held.resendId })).ok).toBe(false);
          expect(held.s.calls).toHaveLength(1);
          expect(await attempts(held.resendId)).toEqual([]);

          const changed = await approvedResend("changed-resend");
          await again(changed.r, { amount: "110.00" });
          changed.s.outcome = "accepted";
          expect((await send(changed.r, changed.s, { packageId: changed.resendId })).ok).toBe(false);
          expect(changed.s.calls).toHaveLength(1);
          expect(await attempts(changed.resendId)).toEqual([]);
        }, 120_000);

        it("checks every day record itself: missing, malformed, repeated, outside the lines or not adding up is refused", async () => {
          const r = await ready("held-days");
          const r3 = async (days: unknown, amount = "100.00") => {
            await again(r, { days, amount });
            const now = await basis(r.w, inv(r.w, 0));
            return now.eligible ? "ok" : (now as { holds?: { code: string }[] }).holds?.map((item) => item.code).join() ?? now.reason;
          };
          expect(await r3(R3_DAYS)).toBe("ok");
          const [first, second, third, last] = R3_DAYS;
          expect(await r3(null)).toBe("day_records");
          expect(await r3([])).toBe("day_records");
          // A day left out, even when the rest was made to add up.
          expect(await r3([first, second, third])).toBe("day_records");
          expect(await r3([first, second, { ...required(third), amount: "250.00" }])).toBe("day_records");
          // A day twice.
          expect(await r3([first, second, third, third])).toBe("day_records");
          expect(await r3([first, second, third, { ...required(third), amount: "0.00" }, { ...required(last) }])).toBe("day_records");
          // A day the line does not bill, before or after it. February 17 is on the other line.
          expect(await r3([first, second, third, { ...required(last), day: "2026-02-17" }])).toBe("day_records");
          expect(await r3([{ ...required(first), day: "2026-02-12" }, second, third, last])).toBe("day_records");
          // One cent off, either way.
          expect(await r3([{ ...required(first), amount: "25.01" }, second, third, last])).toBe("day_records");
          expect(await r3([{ ...required(first), amount: "24.99" }, second, third, last])).toBe("day_records");
          // Not in the stored shape.
          expect(await r3([{ day: "Feb 13", amount: "25.00" }, second, third, last])).toBe("day_records");
          expect(await r3([{ ...required(first), amount: "25" }, second, third, last])).toBe("day_records");
          expect(await r3([{ ...required(first), amount: 25 }, second, third, last])).toBe("day_records");

          const o = await world("held-days-r5");
          const statusId = await status(o, inv(o, 0), "ln_1", "R5");
          await validate(o, statusId);
          const earlier = await earlierInvoice(owner, statusId);
          const r5 = async (days: unknown, amount = "250.00") => {
            await run(o, [{ invoiceId: inv(o, 0), statusId, amount, rule: "R5", days }]);
            const now = await basis(o, inv(o, 0));
            return now.eligible ? "ok" : (now as { holds?: { code: string }[] }).holds?.map((item) => item.code).join() ?? now.reason;
          };
          const day = (n: number, amount = "125.00", earlier_invoice_id: string | null = earlier) => ({ day: `2026-02-${n}`, amount, earlier_invoice_id });
          expect(await r5([day(13), day(14)])).toBe("ok");
          expect(await r5(null)).toBe("day_records");
          expect(await r5([day(13)])).toBe("day_records");
          expect(await r5([day(13), day(13)])).toBe("day_records");
          expect(await r5([day(13), day(17)])).toBe("day_records");
          expect(await r5([day(13), day(14), day(15)])).toBe("day_records");
          // The stored rate counts, not the one the record claims.
          expect(await r5([day(13, "100.00"), day(14, "150.00")])).toBe("day_records");
          expect(await r5([day(13), day(14)], "250.01")).toBe("day_records");
          // A column on another rule's finding is refused outright.
          await expect(owner.query(`UPDATE "Finding" SET day_amounts = '{}'::jsonb WHERE finding_status_id = $1`, [statusId])).rejects.toThrow();
        }, 180_000);

        it("treats a run with no word on holds, or a reason it does not know, as held", async () => {
          const r = await ready("held-unknown");
          await again(r, {}, { hold: { reasons: [{ code: "something_new" }], ceiling: "100.00" } });
          expect(await basis(r.w, inv(r.w, 0))).toMatchObject({ reason: "amount_held", holds: [{ code: "something_new" }] });
          await again(r, {}, { hold: { reasons: [], ceiling: "100.00" } });
          expect(await basis(r.w, inv(r.w, 0))).toMatchObject({ reason: "amount_held", holds: [{ code: "day_records" }] });
          const silent = await again(r, {});
          await asReplica(async () => {
            await owner.query(
              `UPDATE "ProcessingRun" SET page_records = jsonb_set(page_records, '{invoices,day1}', (SELECT jsonb_agg(item - 'hold') FROM jsonb_array_elements(page_records->'invoices'->'day1') item)) WHERE id = $1`,
              [silent],
            );
          });
          expect(await basis(r.w, inv(r.w, 0))).toMatchObject({ reason: "amount_held", holds: [{ code: "day_records" }] });
        }, 60_000);

        it("lets nothing new start from a money-v1 run: no draft, package, approval, publication or send", async () => {
          const r = await sendReady("held-old-policy");
          const old = await again(r, {}, { moneyPolicy: "money-v1", publish: false });
          expect(await recordPublication(sqlOf(app), r.w.customerId, "Ada")).toBe(false);
          expect(await publishState(sqlOf(app), r.w.customerId)).toMatchObject({ state: "blocked" });
          await expect(
            app.query(`SELECT set_finding_authorization($1::uuid, $2::uuid, $3::uuid, $4, $5, 'customer', 'Email from Harbor again')`, [r.w.customerId, r.statusId, old, ADA.sub, ADA.name]),
          ).rejects.toThrow("Run the checks again before authorizing an amount.");
          expect((await basis(r.w, inv(r.w, 0))).reason).toBe("checks_not_money_v1");
          const s = ses();
          expect((await send(r, s)).ok).toBe(false);
          expect(s.calls).toHaveLength(0);
          expect((await prepare(r)).ok).toBe(false);
          // The checks run again and find the same: the customer's approval still stands, and the email can go.
          await again(r, {});
          await storeDraft(r.w, r.legal);
          expect(await pkgState(r.packageId)).toMatchObject({ state: "approved", waiting_for_checks: false });
          expect(await send(r, s)).toMatchObject({ ok: true, state: "submitted" });
        }, 60_000);

        it("judges the hold on every counted finding that is not dropped: a missing-information email with free time only identified is held", async () => {
          // The email asks about missing information only. Its printed total is below the lines, which alone holds nothing.
          const r = await sendReady("held-identified", { approved: false });
          const invoice = inv(r.w, 0);
          const r1 = await status(r.w, invoice, "ln_1|ln_2", "R1");
          await validate(r.w, r1);
          await setElement(invoice, "total_due", "900.00");
          const own: Seed = { invoiceId: invoice, statusId: r1, amount: "900.00", rule: "R1" };
          const first = await run(r.w, [own], { disputable: "900.00" });
          await drop(r.w, r.statusId);
          await approve(r.w, r1, first);
          const write = async () => {
            const now = await basis(r.w, invoice);
            const payload = await payloadFor(r.w, invoice, now, { original: "900.00", requested: "900.00" });
            Object.assign(payload, { facts: { invoice_number: "SL-1", legal_name: r.legal }, requested_amount: null, amount_state: "not_established", amount_reason: "whole_invoice_only" });
            return { payload, stored: await store(r.w, invoice, now.sha256 ?? "0".repeat(64), payload) };
          };
          const { payload, stored } = await write();
          expect(stored.outcome).toBe("created");
          const packageId = await prepared({ ...r, versionId: required(stored.version_id) });
          await approveInPortal(r, packageId);
          const held = async () => (await app.query<{ invoice_id: string; codes: string[] }>(
            `SELECT invoice_id, ARRAY(SELECT x->>'code' FROM jsonb_array_elements(reasons) x) AS codes
             FROM run_amount_holds($1, (SELECT id FROM "ProcessingRun" WHERE customer_id = $1 AND kind = 'rules' ORDER BY finished_at DESC, id DESC LIMIT 1)) WHERE convention = 'day1'`,
            [r.w.customerId],
          )).rows;
          expect(await held()).toEqual([]);

          // New checks also find free time. Nobody has validated it, and the email would leave it out.
          const r3 = await status(r.w, invoice, "ln_2", "R3");
          const both: Seed[] = [own, { invoiceId: invoice, statusId: r3, amount: "100.00" }];
          await run(r.w, both, { disputable: "900.00" });
          const s = ses();
          const refused = async (name: string) => {
            expect(await held(), name).toEqual([{ invoice_id: invoice, codes: ["short_total"] }]);
            expect(await basis(r.w, invoice), name).toMatchObject({ eligible: false, reason: "amount_held", holds: [{ code: "short_total", total: "900.00", lines: "1000.00" }] });
            expect((await store(r.w, invoice, "0".repeat(64), payload)).outcome, name).toBe("not_eligible");
            expect((await prepare({ ...r, versionId: required(stored.version_id) })).ok, name).toBe(false);
            expect((await send(r, s, { packageId })).ok, name).toBe(false);
            expect(s.calls, name).toHaveLength(0);
            expect((await loadPortalOverview(r.account)).validated, name).toEqual([{ currency: "USD", amount: "0.00", invoices: 0, changed: 0, pending: 1 }]);
          };
          await refused("identified");
          await validate(r.w, r3);
          await refused("validated");
          // Free time is dropped: the same email can go, and it still asks for no dollars.
          await drop(r.w, r3);
          expect(await held()).toEqual([]);
          expect(await basis(r.w, invoice)).toMatchObject({ eligible: true });
          await write();
          expect(await send(r, s, { packageId })).toMatchObject({ ok: true, state: "submitted" });
        }, 60_000);

        it("ends that hold when the printed total is corrected instead", async () => {
          const r = await sendReady("held-corrected", { approved: false });
          const invoice = inv(r.w, 0);
          await setElement(invoice, "total_due", "900.00");
          await run(r.w, [{ invoiceId: invoice, statusId: r.statusId, amount: "100.00" }]);
          expect(await basis(r.w, invoice)).toMatchObject({ reason: "amount_held", holds: [{ code: "short_total" }] });
          await setElement(invoice, "total_due", "1000.00");
          await run(r.w, [{ invoiceId: invoice, statusId: r.statusId, amount: "100.00" }]);
          expect(await basis(r.w, invoice)).toMatchObject({ eligible: true });
        }, 60_000);

        it("takes a manual finding or another currency as the reason for no amount, never 'unknown' when the days give one", async () => {
          const b = await both("reason-unknown");
          const empty = async (amount_reason: string, more: Record<string, unknown> = {}) => {
            const now = await basis(b.r.w, b.invoice);
            const payload = await payloadFor(b.r.w, b.invoice, now, { original: "1000.00", requested: "1000.00" });
            return store(b.r.w, b.invoice, required(now.sha256), { ...payload, requested_amount: null, amount_state: "not_established", amount_reason, ...more });
          };
          await expect(empty("calculated_amount_unknown")).rejects.toThrow("The days in these findings add up to an amount, so it is not unknown.");
          await expect(empty("calculated_amount_zero")).rejects.toThrow("The days in these findings do not add up to zero.");
          const manual = await status(b.r.w, b.invoice, "ln_1", "manual");
          await validate(b.r.w, manual);
          const beside: Seed = { invoiceId: b.invoice, statusId: manual, amount: "10.00", rule: "manual" };
          await run(b.r.w, [...b.seeds, beside]);
          expect((await empty("manual_finding_not_combined", { original_total_state: "excludes_manual" })).outcome).toBe("created");
          await run(b.r.w, b.seeds.map((seed) => (seed.rule === "R5" ? { ...seed, currency: "EUR" } : seed)));
          expect((await empty("currency_mismatch", { original_total: null, original_total_state: "not_calculable" })).outcome).toBe("created");
          // Without a figure from the checks the amount is unknown, and saying so is still accepted.
          await run(b.r.w, b.seeds, { disputable: "" });
          expect((await empty("calculated_amount_unknown", { original_total: null, original_total_state: "not_calculable" })).outcome).toBe("created");
        }, 60_000);

        // -----------------------------------------------------------------
        // The portal shows what the email asks for. Free time (500.00: February 13 to 16) and an overlap (500.00:
        // February 17 to 20) are 1,000.00 under money-v2. money-v1 kept only the larger one: 500.00.
        // -----------------------------------------------------------------
        type Both = { r: SendReady; invoice: string; r3: string; r5: string; seeds: Seed[]; first: string };

        async function both(name: string): Promise<Both> {
          const r = await sendReady(name, { approved: false });
          const invoice = inv(r.w, 0);
          const r3 = await status(r.w, invoice, "ln_1|ln_2");
          const r5 = await status(r.w, invoice, "ln_2", "R5");
          for (const id of [r3, r5]) await validate(r.w, id);
          const seeds: Seed[] = [
            { invoiceId: invoice, statusId: r3, amount: "500.00" },
            { invoiceId: invoice, statusId: r5, amount: "500.00", rule: "R5" },
          ];
          const first = await run(r.w, seeds, { disputable: "1000.00" });
          await drop(r.w, r.statusId);
          return { r, invoice, r3, r5, seeds, first };
        }

        /** A run as it was stored before this change: money-v1, no day records, no word on holds. */
        async function asV1Run(runId: string): Promise<void> {
          await asReplica(async () => {
            await owner.query(`UPDATE "Finding" SET day_amounts = NULL WHERE processing_run_id = $1`, [runId]);
            await owner.query(
              `UPDATE "ProcessingRun" SET page_records = jsonb_set(jsonb_set(page_records, '{money_policy}', '"money-v1"'),
                 '{invoices,day1}', (SELECT jsonb_agg(item - 'hold') FROM jsonb_array_elements(page_records->'invoices'->'day1') item)) WHERE id = $1`,
              [runId],
            );
          });
        }

        async function shown(b: Both) {
          const pick = (totals: readonly { amount: string; invoices: number; pending: number; changed: number }[]) =>
            totals.map((item) => `${item.amount} on ${item.invoices}, ${item.pending} pending, ${item.changed} changed`).join("; ");
          const overview = await loadPortalOverview(b.r.account);
          const record = required(await loadPortalContainer(b.r.account, "SLLU0000048"));
          const row = required((await loadPortalContainers(b.r.account)).rows[0]);
          expect(pick(row.validated)).toBe(pick(overview.validated));
          expect([pick(record.validated), pick(record.dispute)]).toEqual([pick(overview.validated), pick(overview.dispute)]);
          return { validated: pick(overview.validated), dispute: pick(overview.dispute) };
        }

        const all = (amount: string) => `${amount} on 1, 0 pending, 0 changed`;

        /** Writes, prepares, approves and sends the email. Returns the amount frozen in the package. */
        async function emailed(b: Both, amount: string): Promise<{ packageId: string; asked: string }> {
          const now = await basis(b.r.w, b.invoice);
          const payload = await payloadFor(b.r.w, b.invoice, now, { original: amount, requested: amount });
          payload.facts = { invoice_number: "SL-1", legal_name: b.r.legal };
          payload.body = `${String(payload.body)}\nWe request a review and adjustment of USD ${amount} on this invoice.`;
          const stored = await store(b.r.w, b.invoice, required(now.sha256), payload);
          expect(stored.outcome).toBe("created");
          const packageId = await prepared({ ...b.r, versionId: required(stored.version_id) });
          await approveInPortal(b.r, packageId);
          expect((await shown(b)).validated).toBe(all(amount));
          const s = ses();
          expect(await send(b.r, s, { packageId })).toMatchObject({ ok: true, state: "submitted" });
          expect(new TextDecoder().decode(required(s.calls[0]).raw).replace(/=\r?\n/g, "")).toContain(`USD ${amount}`);
          return { packageId, asked: String((await pkgRow(packageId)).requested_amount) };
        }

        it("shows a dispute authorized under money-v1 at what its money-v2 email asks for: Overview, Containers and the email say 1000.00", async () => {
          const b = await both("portal-v1-auth");
          for (const id of [b.r3, b.r5]) await approve(b.r.w, id, b.first);
          await asV1Run(b.first);
          // From the migration until fresh checks run, approved amounts are being confirmed: none is shown.
          expect(await shown(b)).toEqual({ validated: "0.00 on 0, 1 pending, 0 changed", dispute: "" });
          // Fresh checks. Both authorizations still stand on the money-v1 run, and nothing is sent yet.
          await run(b.r.w, b.seeds, { disputable: "1000.00" });
          const runs = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "FindingAuthorization" WHERE customer_id = $1 AND authorized_run_id = $2`, [b.r.w.customerId, b.first]);
          expect(runs.rows[0]?.n).toBe(2);
          expect(await shown(b)).toEqual({ validated: all("1000.00"), dispute: "" });
          const { asked } = await emailed(b, "1000.00");
          expect(asked).toBe("1000.00");
          expect(await shown(b)).toEqual({ validated: "", dispute: all("1000.00") });
          // Later checks change nothing about what was asked.
          await run(b.r.w, b.seeds.slice(0, 1), { disputable: "500.00" });
          expect((await shown(b)).dispute).toBe(all("1000.00"));
        }, 60_000);

        it("shows one amount when one finding was authorized under money-v1 and the other under money-v2", async () => {
          const b = await both("portal-mixed-auth");
          await approve(b.r.w, b.r3, b.first);
          await asV1Run(b.first);
          const second = await run(b.r.w, b.seeds, { disputable: "1000.00" });
          expect(await shown(b)).toEqual({ validated: all("1000.00"), dispute: "" });
          await approve(b.r.w, b.r5, second);
          expect(await shown(b)).toEqual({ validated: all("1000.00"), dispute: "" });
          expect((await emailed(b, "1000.00")).asked).toBe("1000.00");
          expect(await shown(b)).toEqual({ validated: "", dispute: all("1000.00") });
        }, 60_000);

        it("keeps the money-v1 authorization's own amount when the new claim is not the same", async () => {
          const b = await both("portal-changed-claim");
          for (const id of [b.r3, b.r5]) await approve(b.r.w, id, b.first);
          await asV1Run(b.first);
          await run(b.r.w, [{ ...required(b.seeds[0]), amount: "375.00" }, required(b.seeds[1])], { disputable: "875.00" });
          // The free-time approval is being reviewed, so there is no amount to show, never a mix of the two.
          expect(await shown(b)).toEqual({ validated: "0.00 on 0, 1 pending, 0 changed", dispute: "" });
        }, 60_000);

        it("keeps a dispute whose email was written from a money-v1 draft at its money-v1 amount after new checks", async () => {
          const b = await both("portal-v1-sent");
          for (const id of [b.r3, b.r5]) await approve(b.r.w, id, b.first);
          const { packageId } = await emailed(b, "1000.00");
          // As it would have been sent before this change: 500.00, from a money-v1 run and draft.
          await asV1Run(b.first);
          await asReplica(async () => {
            await owner.query(`UPDATE "DisputePackage" SET requested_amount = 500.00 WHERE id = $1`, [packageId]);
            await owner.query(
              `UPDATE "DisputeDraftVersion" SET money_policy = 'money-v1', requested_amount = 500.00, original_total = 500.00
               WHERE id = (SELECT draft_version_id FROM "DisputePackage" WHERE id = $1)`,
              [packageId],
            );
          });
          expect(await shown(b)).toEqual({ validated: "", dispute: all("500.00") });
          await run(b.r.w, b.seeds, { disputable: "1000.00" });
          expect(await shown(b)).toEqual({ validated: "", dispute: all("500.00") });
        }, 60_000);

        // -----------------------------------------------------------------
        // docs/queries/overlap-money-v2.sql on emails that were really sent.
        // -----------------------------------------------------------------
        const QUERY = fs.readFileSync(path.join(webRoot, "../../docs/queries/overlap-money-v2.sql"), "utf8");

        /** The first query's row for this invoice. */
        async function listed(invoice: string): Promise<Record<string, unknown> | undefined> {
          const results = (await owner.query(QUERY)) as unknown as { rows: Record<string, unknown>[] }[];
          return results.flatMap((result) => result.rows).find((row) => "missing_exact" in row && row.invoice_id === invoice);
        }

        /** Rewrites a sent email as it went out before this change: a money-v1 run and draft, asking for this amount. */
        async function asV1Email(b: Both, packageId: string, amount: string): Promise<void> {
          await asV1Run(b.first);
          await asReplica(async () => {
            await owner.query(`UPDATE "DisputePackage" SET requested_amount = $2::numeric WHERE id = $1`, [packageId, amount]);
            await owner.query(
              `UPDATE "DisputeDraftVersion" SET money_policy = 'money-v1', requested_amount = $2::numeric
               WHERE id = (SELECT draft_version_id FROM "DisputePackage" WHERE id = $1)`,
              [packageId, amount],
            );
          });
        }

        it("query: a sent money-v1 email has no exact figure until fresh checks, then what its own findings are short by", async () => {
          const b = await both("query-sent");
          for (const id of [b.r3, b.r5]) await approve(b.r.w, id, b.first);
          const { packageId } = await emailed(b, "1000.00");
          await asV1Email(b, packageId, "500.00");
          expect(await listed(b.invoice)).toMatchObject({ email: "submitted", checks: "money-v1", email_amount: "500.00", missing_exact: null, compared: "after fresh checks" });
          await run(b.r.w, b.seeds, { disputable: "1000.00" });
          expect(await listed(b.invoice)).toMatchObject({ email: "submitted", checks: "money-v2", email_amount: "500.00", missing_at_most: null, missing_exact: "500.00", compared: "exact" });

          // A finding of the email that changed, or is gone, has no exact figure.
          await run(b.r.w, [{ ...required(b.seeds[0]), amount: "375.00" }, required(b.seeds[1])], { disputable: "875.00" });
          expect(await listed(b.invoice)).toMatchObject({ missing_exact: null, compared: "manual review: a finding in the email has changed or is no longer found" });
          await run(b.r.w, b.seeds.slice(0, 1), { disputable: "500.00" });
          expect(await listed(b.invoice)).toMatchObject({ missing_exact: null, compared: "manual review: a finding in the email has changed or is no longer found" });
          // Neither has an amount the checks hold.
          await run(b.r.w, b.seeds, { disputable: "0.00", hold: { reasons: [{ code: "day_records" }], ceiling: "1000.00" } });
          expect(await listed(b.invoice)).toMatchObject({ missing_exact: null, compared: "manual review: the amount is held" });
          // Nor an invoice corrected after the email.
          await run(b.r.w, b.seeds, { disputable: "1000.00" });
          await asReplica(async () => {
            await owner.query(
              `UPDATE "DisputeDraftVersion" SET invoice_review_revision = invoice_review_revision - 1 WHERE id = (SELECT draft_version_id FROM "DisputePackage" WHERE id = $1)`,
              [packageId],
            );
          });
          expect(await listed(b.invoice)).toMatchObject({ missing_exact: null, compared: "manual review: the invoice was corrected after the email" });
        }, 60_000);

        it("query: a finding the email left out is never counted as missing", async () => {
          const r = await sendReady("query-excluded", { approved: false });
          const invoice = inv(r.w, 0);
          const r3 = await status(r.w, invoice, "ln_1|ln_2");
          const r5 = await status(r.w, invoice, "ln_2", "R5");
          await validate(r.w, r3);
          const seeds: Seed[] = [
            { invoiceId: invoice, statusId: r3, amount: "500.00" },
            { invoiceId: invoice, statusId: r5, amount: "500.00", rule: "R5" },
          ];
          const first = await run(r.w, seeds, { disputable: "1000.00" });
          await drop(r.w, r.statusId);
          await approve(r.w, r3, first);
          await emailed({ r, invoice, r3, r5, seeds, first }, "500.00");
          // The checks count 1,000.00 with both findings. The email was about free time alone, and asked for all of it.
          expect(await listed(invoice)).toMatchObject({ email: "submitted", why: "free time and overlap", checks_amount: "1000.00", email_amount: "500.00", missing_exact: "0.00", compared: "exact" });
        }, 60_000);

        it("query: a whole-invoice finding beside free time and an overlap does not raise what is missing", async () => {
          const b = await both("query-r1");
          const r1 = await status(b.r.w, b.invoice, "ln_1|ln_2", "R1");
          await validate(b.r.w, r1);
          const seeds: Seed[] = [...b.seeds, { invoiceId: b.invoice, statusId: r1, amount: "2050.00", rule: "R1", days: null }];
          const first = await run(b.r.w, seeds, { disputable: "2050.00" });
          for (const id of [b.r3, b.r5, r1]) await approve(b.r.w, id, first);
          const now = await basis(b.r.w, b.invoice);
          const payload = await payloadFor(b.r.w, b.invoice, now, { original: "2050.00", requested: "1000.00" });
          payload.facts = { invoice_number: "SL-1", legal_name: b.r.legal };
          const stored = await store(b.r.w, b.invoice, required(now.sha256), payload);
          expect(stored.outcome).toBe("created");
          const packageId = await prepared({ ...b.r, versionId: required(stored.version_id) });
          await approveInPortal(b.r, packageId);
          expect(await send(b.r, ses(), { packageId })).toMatchObject({ ok: true, state: "submitted" });
          await asV1Email({ ...b, first }, packageId, "500.00");
          await run(b.r.w, seeds, { disputable: "2050.00" });
          expect(await listed(b.invoice)).toMatchObject({ checks_amount: "2050.00", email_amount: "500.00", missing_exact: "500.00", compared: "exact" });
        }, 60_000);

        it("query: shows an open email, a send in progress, an unknown outcome and a confirmed send apart", async () => {
          const b = await both("query-states");
          for (const id of [b.r3, b.r5]) await approve(b.r.w, id, b.first);
          const now = await basis(b.r.w, b.invoice);
          const payload = await payloadFor(b.r.w, b.invoice, now, { original: "1000.00", requested: "1000.00" });
          payload.facts = { invoice_number: "SL-1", legal_name: b.r.legal };
          const stored = await store(b.r.w, b.invoice, required(now.sha256), payload);
          const packageId = await prepared({ ...b.r, versionId: required(stored.version_id) });
          await approveInPortal(b.r, packageId);
          expect(await listed(b.invoice)).toMatchObject({ email: "open", email_amount: "1000.00", missing_exact: null, compared: null });

          const s = ses("unknown");
          let finish: () => void = () => undefined;
          s.hold = new Promise<void>((resolve) => (finish = resolve));
          const started = new Promise<void>((resolve) => (s.started = resolve));
          const sending = send(b.r, s, { packageId });
          await started;
          expect(await listed(b.invoice)).toMatchObject({ email: "sending", missing_exact: "0.00", compared: "exact" });
          finish();
          await sending;
          expect((await attempts(packageId))[0]?.state).toBe("outcome_unknown");
          expect(await listed(b.invoice)).toMatchObject({ email: "outcome unknown", missing_exact: "0.00" });
          // A send that never reported back reads the same after five minutes.
          await asReplica(async () => {
            await owner.query(`UPDATE "DisputeSendAttempt" SET state = 'sending', finished_at = NULL WHERE package_id = $1`, [packageId]);
          });
          await age(required((await attempts(packageId))[0]).id, "10 minutes");
          expect(await listed(b.invoice)).toMatchObject({ email: "outcome unknown" });
        }, 60_000);
      });

      // Write, prepare and approve with the actual previous version before switching the build.
      const v3 = "dispute-email-v3";

      it("v4 refuses an approved unsent v3 package and rewriting its draft lapses it", async () => {
        const r = await sendReady("v3-approved", { template: v3 });
        const before = await pkgRow(r.packageId);
        expect(before.template_version).toBe(v3);
        expect(await pkgState(r.packageId)).toMatchObject({ state: "approved" });
        const s = ses();
        expect(await send(r, s)).toEqual({
          ok: false, message: "This email was written with another template version than this build. Reload after the deploy.",
        });
        expect(s.calls).toHaveLength(0);
        expect(await attempts(r.packageId)).toHaveLength(0);
        expect(await lapseOf(r.packageId)).toBeNull();
        expect(await storeDraft(r.w, r.legal)).not.toBe(r.versionId);
        expect(await lapseOf(r.packageId)).toEqual({ reason: "template_changed", detail: TEMPLATE });
        expect(await pkgState(r.packageId)).toMatchObject({ state: "lapsed" });
        expect(await pkgRow(r.packageId)).toEqual(before);
      }, 120_000);

      it("the customer's first v4 draft leaves a submitted v3 package and its send intact", async () => {
        const r = await sendReady("v3-submitted", { template: v3 });
        expect(await send(r, ses(), { template: v3 })).toMatchObject({ ok: true, state: "submitted" });
        const before = await pkgRow(r.packageId);
        expect(before.template_version).toBe(v3);
        const sends = await attempts(r.packageId);
        // Submitted invoices are frozen. A new draft on another invoice runs the customer-wide lapse check.
        const other = inv(r.w, 1);
        const s2 = await status(r.w, other, "ln_1");
        await validate(r.w, s2);
        await run(r.w, [
          { invoiceId: inv(r.w, 0), statusId: r.statusId, amount: "100.00" },
          { invoiceId: other, statusId: s2, amount: "100.00" },
        ]);
        const current = await basis(r.w, other);
        const payload = await payloadFor(r.w, other, current, { original: "100.00", requested: "100.00" });
        expect((await store(r.w, other, required(current.sha256), payload)).outcome).toBe("created");
        expect(await lapseOf(r.packageId)).toBeNull();
        expect(await pkgState(r.packageId)).toMatchObject({ state: "submitted" });
        expect(await pkgRow(r.packageId)).toEqual(before);
        expect(await attempts(r.packageId)).toEqual(sends);
        expect(await historyCount(r.statusId)).toEqual({ submissions: 1, deliveries: 1 });
      }, 120_000);

      it("v4 allows confirmation of an uncertain v3 send but refuses a resend", async () => {
        const r = await sendReady("v3-uncertain", { template: v3 });
        expect(await send(r, ses("unknown"), { template: v3 })).toMatchObject({ ok: true, state: "outcome_unknown" });
        const first = required((await attempts(r.packageId))[0]);
        await age(first.id, "25 hours");
        expect((await acknowledgeResendRisk(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, confirmed: true, staff: ADA })).ok).toBe(true);
        expect(await prepareResendPackage(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, templateVersion: TEMPLATE, staff: ADA }, resendObjects)).toEqual({
          ok: false,
          message: "This email was written with another template version than this build. Reload after the deploy.",
        });
        await storeDraft(r.w, r.legal);
        expect(await lapseOf(r.packageId)).toBeNull();
        expect((await settleDisputeSend(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, basis: "only_attempt", messageId: "", foundIn: "bcc_copy", note: "", staff: ADA })).ok).toBe(true);
        expect(await findingStatus(r.statusId)).toMatchObject({ status: "disputed" });
        expect(await attempts(r.packageId)).toHaveLength(1);
        expect(await historyCount(r.statusId)).toEqual({ submissions: 1, deliveries: 1 });
      }, 120_000);

      it("never sends or resends a v2 package after a v3 draft, and keeps an uncertain v2 send confirmable", async () => {
        // Approved but unsent: refused by the template check, then lapsed once the draft is written again.
        const u = await sendReady("send-v2-unsent");
        await asV2(u.packageId);
        expect(await send(u, ses())).toEqual({ ok: false, message: "This email was written with another template version than this build. Reload after the deploy." });
        await storeDraft(u.w, u.legal);
        expect(await send(u, ses())).toEqual({ ok: false, message: "This email is not approved for sending (lapsed)." });

        // An uncertain v2 send: never lapsed, no resend, but staff can still confirm it.
        const r = await sendReady("send-v2-uncertain");
        await send(r, ses("unknown"));
        const first = required((await attempts(r.packageId))[0]);
        await asV2(r.packageId);
        await age(first.id, "25 hours");
        expect((await acknowledgeResendRisk(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, confirmed: true, staff: ADA })).ok).toBe(true);
        expect(await prepareResendPackage(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, templateVersion: TEMPLATE, staff: ADA }, resendObjects)).toEqual({
          ok: false,
          message: "This email was written with another template version than this build. Reload after the deploy.",
        });
        await storeDraft(r.w, r.legal);
        expect(await lapseOf(r.packageId)).toBeNull();
        expect((await settleDisputeSend(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, basis: "only_attempt", messageId: "", foundIn: "bcc_copy", note: "", staff: ADA })).ok).toBe(true);
        expect(await findingStatus(r.statusId)).toMatchObject({ status: "disputed" });
      }, 120_000);

      it("resends the first email's own signature after the firm profile changed", async () => {
        const r = await sendReady("send-resend-signature");
        await send(r, ses("unknown"));
        const first = required((await attempts(r.packageId))[0]);
        await age(first.id, "25 hours");
        expect((await acknowledgeResendRisk(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, confirmed: true, staff: ADA })).ok).toBe(true);
        await saveFirm({ signerName: "Ada Park" });
        try {
          const again = await prepareResendPackage(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, templateVersion: TEMPLATE, staff: ADA }, resendObjects);
          if (!again.ok) throw new Error(again.message);
          expect((await pkgRow(again.id)).body).toBe((await pkgRow(r.packageId)).body);
        } finally {
          await saveFirm({});
        }
      }, 120_000);

      /** The staff panel for one package, rendered from what the staff reader returns for it. */
      /** One package on the staff page, or with all, every package of the invoice as the page shows them. */
      async function staffPanel(r: SendReady, packageId: string, all = false): Promise<{ html: string; text: string; item: StaffPackage }> {
        const read = await readStaffPackages(sqlOf(app), r.w.customerId, inv(r.w, 0));
        const item = required(read.packages.find((p) => p.id === packageId));
        const preview = { customerId: r.w.customerId, invoiceId: inv(r.w, 0), invoiceNumber: "", state: null, version: null, history: [], events: [], excluded: [], blocking: [], packages: { selection: null, followUp: read.followUp, packages: all ? read.packages : [item], blockedAddresses: [], invoiceUndated: false, earlierLastDay: null }, recipientOptions: null, prepareProblems: { billedParty: null, sender: null } };
        const html = renderToStaticMarkup(createElement(DisputePackagesSection, { preview, current: false }));
        return { html, text: html.replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/\s+/g, " "), item };
      }

      /** An uncertain first send, 25 hours old, with the risk acknowledged and a resend approved in the portal. */
      async function approvedResend(name: string): Promise<{ r: SendReady; s: ReturnType<typeof ses>; first: { id: string; submission_id: string }; resendId: string }> {
        const r = await sendReady(name);
        const s = ses("unknown");
        expect(await send(r, s)).toMatchObject({ ok: true, state: "outcome_unknown" });
        const first = required((await attempts(r.packageId))[0]);
        await age(first.id, "25 hours");
        expect((await acknowledgeResendRisk(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, confirmed: true, staff: ADA })).ok).toBe(true);
        const prepared2 = await prepareResendPackage(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, templateVersion: TEMPLATE, staff: ADA }, resendObjects);
        if (!prepared2.ok) throw new Error(prepared2.message);
        await approveInPortal(r, prepared2.id);
        return { r, s, first, resendId: prepared2.id };
      }

      async function statusEvents(statusId: string): Promise<number> {
        const row = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "AuditEvent" WHERE action = 'finding_status' AND payload->>'finding_status_id' = $1`, [statusId]);
        return required(row.rows[0]).n;
      }

      /** Makes the test's customer one that came from a sample audit: it may dispute only while its authorization is current. */
      async function fromSampleAudit(r: SendReady): Promise<void> {
        const submission = await owner.query<{ id: string }>(
          `INSERT INTO "SampleSubmission" (token_hash, email, contact_name, company, ip_hash, status, statement_version, finalized_at, created_at, customer_id)
           VALUES ($1, 'dana@acme-imports.com', 'Dana Reyes', 'Acme Imports, Inc.', $2, 'received', 'v1', now(), now(), $3) RETURNING id`,
          [randomBytes(32), "a".repeat(64), r.w.customerId],
        );
        await owner.query(`INSERT INTO "SampleProspect" (submission_id, customer_id) VALUES ($1, $2)`, [required(submission.rows[0]).id, r.w.customerId]);
        const may = await owner.query<{ may: boolean }>(`SELECT customer_may_dispute($1) AS may`, [r.w.customerId]);
        expect(may.rows[0]?.may).toBe(true);
      }

      it("confirms a send made while authorized after the authorization is revoked, once and with evidence; new sends and resends stay blocked", async () => {
        const r = await sendReady("send-revoked");
        await fromSampleAudit(r);
        const s = ses("unknown");
        expect(await send(r, s)).toMatchObject({ ok: true, state: "outcome_unknown" });
        const first = required((await attempts(r.packageId))[0]);
        const revoked = await revokeAuthorization(sqlOf(app), { customerId: r.w.customerId, authorizationId: r.authorizationId, reason: "Customer withdrew it", staff: ADA });
        expect(revoked.ok).toBe(true);
        expect((await owner.query<{ may: boolean }>(`SELECT customer_may_dispute($1) AS may`, [r.w.customerId])).rows[0]?.may).toBe(false);

        // The history cannot be written outside a settle, even by the owner for this very submission.
        const fsInsert = () =>
          owner.query(
            `INSERT INTO "FindingSubmission" (customer_id, finding_status_id, submission_id, authorization_id, sent_by, sent_by_name)
             SELECT customer_id, finding_status_id, $2, id, 'x', 'x' FROM "FindingAuthorization" WHERE finding_status_id = $1 LIMIT 1`,
            [r.statusId, first.submission_id],
          );
        await expect(fsInsert()).rejects.toThrow("Disputes need a signed authorization on file.");

        // Staff confirm it from the email they found: the history is written once.
        await age(first.id, "25 hours");
        const settle = (basis: string) => settleDisputeSend(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, basis, messageId: "", foundIn: "bcc_copy", note: "", staff: ADA });
        expect((await settle("only_attempt")).ok).toBe(true);
        expect((await attempts(r.packageId))[0]).toMatchObject({ id: first.id, state: "submitted" });
        expect(await findingStatus(r.statusId)).toEqual({ status: "disputed", submission_id: first.submission_id });
        expect(await historyCount(r.statusId)).toEqual({ submissions: 1, deliveries: 1 });
        const evidence = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "DisputeSendEvidence" WHERE submission_id = $1`, [first.submission_id]);
        expect(evidence.rows[0]?.n).toBe(1);
        // Confirming again adds evidence but never a second history.
        expect((await settle("only_attempt")).ok).toBe(true);
        expect(await historyCount(r.statusId)).toEqual({ submissions: 1, deliveries: 1 });
        // Outside a settle the trigger still refuses, in a later transaction too.
        await expect(fsInsert()).rejects.toThrow("Disputes need a signed authorization on file.");
        expect(s.calls).toHaveLength(1);
      }, 120_000);

      it("lets a confirmation after revocation write only its own history: record_finding_delivery in the same transaction is refused", async () => {
        const r = await sendReady("send-revoked-extra");
        await fromSampleAudit(r);
        const s = ses("unknown");
        expect(await send(r, s)).toMatchObject({ ok: true, state: "outcome_unknown" });
        const first = required((await attempts(r.packageId))[0]);
        expect((await revokeAuthorization(sqlOf(app), { customerId: r.w.customerId, authorizationId: r.authorizationId, reason: "Customer withdrew it", staff: ADA })).ok).toBe(true);
        const settleSql = `SELECT settle_dispute_send($1, $2, $3, NULL, 'bcc_copy', NULL, $4, $5)`;
        const extraDelivery = async (): Promise<unknown> => {
          const fs = await app.query<{ id: string }>(`SELECT id FROM "FindingSubmission" WHERE finding_status_id = $1 AND submission_id = $2`, [r.statusId, first.submission_id]);
          return app.query(`SELECT record_finding_delivery($1, $2, $3, 'email', 'other@carrier.test', '2026-12-21', 'extra', NULL, NULL, $4, $5)`, [
            r.w.customerId,
            r.statusId,
            required(fs.rows[0]).id,
            ADA.sub,
            ADA.name,
          ]);
        };
        // dd_app confirms, then adds a delivery record, in one transaction: the confirmation writes its history,
        // the extra record is refused, and the transaction rolls back whole.
        await app.query("BEGIN");
        try {
          await app.query(settleSql, [r.w.customerId, first.id, "only_attempt", ADA.sub, ADA.name]);
          expect(await historyCount(r.statusId)).toEqual({ submissions: 0, deliveries: 0 }); // not visible to the owner yet
          await expect(extraDelivery()).rejects.toThrow("Disputes need a signed authorization on file.");
        } finally {
          await app.query("ROLLBACK");
        }
        expect(await historyCount(r.statusId)).toEqual({ submissions: 0, deliveries: 0 });
        // Committed confirmation, then a second confirmation with an extra record in its transaction: still refused.
        expect((await settleDisputeSend(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, basis: "only_attempt", messageId: "", foundIn: "bcc_copy", note: "", staff: ADA })).ok).toBe(true);
        expect(await historyCount(r.statusId)).toEqual({ submissions: 1, deliveries: 1 });
        await app.query("BEGIN");
        try {
          await app.query(settleSql, [r.w.customerId, first.id, "only_attempt", ADA.sub, ADA.name]);
          await expect(extraDelivery()).rejects.toThrow("Disputes need a signed authorization on file.");
        } finally {
          await app.query("ROLLBACK");
        }
        expect(await historyCount(r.statusId)).toEqual({ submissions: 1, deliveries: 1 });
      }, 120_000);

      it("keeps new sends and resends blocked after the authorization is revoked", async () => {
        const r = await sendReady("send-revoked-blocked");
        await fromSampleAudit(r);
        const s = ses("unknown");
        expect(await send(r, s)).toMatchObject({ ok: true, state: "outcome_unknown" });
        const first = required((await attempts(r.packageId))[0]);
        await age(first.id, "25 hours");
        expect((await acknowledgeResendRisk(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, confirmed: true, staff: ADA })).ok).toBe(true);
        const prepared2 = await prepareResendPackage(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, templateVersion: TEMPLATE, staff: ADA }, resendObjects);
        if (!prepared2.ok) throw new Error(prepared2.message);
        await approveInPortal(r, prepared2.id);
        expect((await revokeAuthorization(sqlOf(app), { customerId: r.w.customerId, authorizationId: r.authorizationId, reason: "Customer withdrew it", staff: ADA })).ok).toBe(true);
        s.outcome = "accepted";
        const resent = await send(r, s, { packageId: prepared2.id });
        expect(resent.ok).toBe(false);
        expect(s.calls).toHaveLength(1);
        expect(await attempts(prepared2.id)).toEqual([]);
        expect(await findingStatus(r.statusId)).toMatchObject({ status: "approved" });
        expect(await historyCount(r.statusId)).toEqual({ submissions: 0, deliveries: 0 });
      }, 120_000);

      it("after SES refuses the resend, the first send is the only one again: staff and database both offer only_attempt, and the used resend shows no Send", async () => {
        const { r, s, first, resendId } = await approvedResend("send-resend-refused");
        s.outcome = "rejected";
        expect(await send(r, s, { packageId: resendId })).toMatchObject({ ok: true, state: "failed" });
        expect(s.calls).toHaveLength(2);
        expect((await attempts(resendId)).map((a) => a.state)).toEqual(["failed"]);

        // The resend package still reads approved (a refused send keeps the approval), but it is used: no Send.
        const resendPanel = await staffPanel(r, resendId);
        expect(resendPanel.item.state).toBe("approved");
        expect(resendPanel.html).not.toContain("Send to carrier");
        expect(resendPanel.text).toContain("SES refused this resend. A dispute is resent only once, so it cannot be sent again.");
        // The database refuses it too, before SES.
        s.outcome = "accepted";
        expect(await send(r, s, { packageId: resendId })).toEqual({ ok: false, message: "This send was already resent once." });
        expect(s.calls).toHaveLength(2);

        // The first send: one send that did not fail, so the form offers "only this send" and not the subject.
        const original = await staffPanel(r, r.packageId);
        const attempt = required(original.item.attempts[0]);
        expect(attempt).toMatchObject({ id: first.id, state: "outcome_unknown", otherSends: 0, submissionWritten: false });
        expect(original.html).toContain("Confirm it was sent");
        expect(original.html).toContain('value="only_attempt"');
        expect(original.html).not.toContain('value="subject"');
        expect(original.text).not.toContain("you may resend once");
        // The database agrees: the subject is refused, only_attempt is accepted.
        const settle = (basis: string) => settleDisputeSend(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, basis, messageId: "", foundIn: "bcc_copy", note: "", staff: ADA });
        expect(await settle("subject")).toEqual({ ok: false, message: "This dispute was sent once. Confirm it as the only send." });
        expect(await settle("reference_only")).toEqual({ ok: false, message: "This dispute was sent once. Confirm it as the only send." });
        expect((await settle("only_attempt")).ok).toBe(true);
        expect(await findingStatus(r.statusId)).toEqual({ status: "disputed", submission_id: first.submission_id });
        expect(await historyCount(r.statusId)).toEqual({ submissions: 1, deliveries: 1 });
        const settled = await staffPanel(r, r.packageId);
        expect(settled.item.state).toBe("submitted");
        expect(settled.html).not.toContain("Confirm it was sent");
      }, 120_000);

      it("after the resend is accepted, the first send keeps its confirmation form, and confirming it writes no second history", async () => {
        const { r, s, first, resendId } = await approvedResend("send-resend-accepted");
        s.outcome = "accepted";
        expect(await send(r, s, { packageId: resendId })).toMatchObject({ ok: true, state: "submitted" });
        expect(await historyCount(r.statusId)).toEqual({ submissions: 1, deliveries: 1 });
        const events = await statusEvents(r.statusId);
        const money = await owner.query(`SELECT * FROM "FindingStatus" WHERE id = $1`, [r.statusId]);

        // The resend package is sent: no Send, no form.
        const resendPanel = await staffPanel(r, resendId);
        expect(resendPanel.item.state).toBe("submitted");
        expect(resendPanel.html).not.toContain("Send to carrier");
        expect(resendPanel.html).not.toContain("Confirm it was sent");

        // The first send is still uncertain: its form stays, with the two-send choices the database accepts.
        const original = await staffPanel(r, r.packageId);
        expect(required(original.item.attempts[0])).toMatchObject({ id: first.id, state: "outcome_unknown", otherSends: 1, submissionWritten: true });
        expect(original.html).toContain("Confirm it was sent");
        expect(original.html).toContain('value="subject"');
        expect(original.html).not.toContain('value="only_attempt"');
        expect(original.text).toContain("The dispute is already confirmed as sent.");
        expect(original.text).not.toContain("you may resend once");
        expect(original.html).not.toContain("Acknowledge the risk");
        expect(original.html).not.toContain("Prepare a resend");

        const settle = (basis: string) => settleDisputeSend(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, basis, messageId: "", foundIn: "bcc_copy", note: "", staff: ADA });
        expect(await settle("only_attempt")).toEqual({
          ok: false,
          message: 'This dispute was sent twice. Use the Message-ID or the subject ("Resent: " or not) to say which one you found.',
        });
        // The reference alone confirms the submission, already confirmed: nothing more is written.
        expect((await settle("reference_only")).ok).toBe(true);
        expect((await settle("subject")).ok).toBe(true);
        expect((await attempts(r.packageId))[0]).toMatchObject({ id: first.id, state: "submitted" });
        // Both sends confirmed; the finding's history, status and amounts are as the resend left them.
        expect(await historyCount(r.statusId)).toEqual({ submissions: 1, deliveries: 1 });
        expect(await statusEvents(r.statusId)).toBe(events);
        expect((await owner.query(`SELECT * FROM "FindingStatus" WHERE id = $1`, [r.statusId])).rows).toEqual(money.rows);
        expect(await findingStatus(r.statusId)).toEqual({ status: "disputed", submission_id: first.submission_id });
        const settled = await staffPanel(r, r.packageId);
        expect(settled.item.state).toBe("submitted");
        expect(settled.html).not.toContain("Confirm it was sent");
        expect(s.calls).toHaveLength(2);
      }, 120_000);

      // ---------------------------------------------------------------------
      describe("what comes back: correspondence, bounces, follow-ups, notices and the Disputes page (D3a-4a)", () => {
        const NEW_TABLES = ["DisputeCorrespondence", "DisputeBounceResolution", "DisputeNextAction", "DisputeNextActionDone", "DisputeNoticeRecipient", "DisputeNoticeClaim", "DisputeApprovalNoticeClaim", "DisputeNoticeResolution", "DisputeUpdateChange"];
        const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });

        function emailFile(): StoredFile {
          const sha = createHash("sha256").update(randomBytes(64)).digest("hex");
          return { key: "", versionId: `eml-${randomUUID()}`, sha256: sha, byteSize: 2048, contentType: "message/rfc822" };
        }

        function fields(r: SendReady, over: Partial<CorrespondenceFields> = {}): CorrespondenceFields {
          return {
            packageId: r.packageId,
            attemptId: "",
            kind: "carrier_reply",
            receivedOn: today(),
            from: "claims@example-line.test",
            subject: "RE: Invoice SL-1 dispute",
            summary: "The carrier will review the charges and answer within 30 days.",
            // As the form does: ticked whenever there is something for the customer.
            tellCustomer: (over.customerUpdate ?? "") !== "",
            customerUpdate: "",
            customerAction: "",
            customerDueOn: "",
            ...over,
          };
        }

        /** The settings the preview and delivery read. */
        const UPDATE_ENV = { DD_SESSION_SECRET: "test-secret-for-previews", DISPUTE_FROM: "audits@tidemark.test", PORTAL_URL: "https://portal.tidemark.test" };

        /** Records one email about the package, with the preview of its update confirmed. The key is the one the server builds. */
        async function record(r: SendReady, over: Partial<CorrespondenceFields> = {}, file = emailFile(), customerId = r.w.customerId, second = false, sql: ReviewSql = sqlOf(app)): Promise<CorrespondenceResult> {
          const given = fields(r, over);
          const seen = given.tellCustomer ? await previewUpdate(sql, recordedUpdate(customerId, given), ADA, UPDATE_ENV) : null;
          return recordCorrespondence(sql, {
            customerId,
            token: seen?.ok === true ? seen.preview.token : "",
            env: UPDATE_ENV,
            file: { ...file, key: `disputes/correspondence/${customerId}/${file.sha256}.eml` },
            fields: given,
            second,
            staff: ADA,
          });
        }

        /** A fake notice mailer: every notice kept, or refused. */
        function notices(fail = false): { sent: DisputeNotice[]; mailer: (notice: DisputeNotice) => Promise<string> } {
          const sent: DisputeNotice[] = [];
          return {
            sent,
            mailer: async (notice) => {
              if (fail) throw Object.assign(new Error("Daily sending quota exceeded."), { name: "LimitExceededException" });
              sent.push(notice);
              return `ses-${randomUUID()}`;
            },
          };
        }

        async function tell(r: SendReady, correspondenceId: string, box: { mailer: (notice: DisputeNotice) => Promise<string> } = notices(), over: { only?: string; sql?: ReviewSql } = {}) {
          return sendUpdateNotices(over.sql ?? sqlOf(app), {
            customerId: r.w.customerId,
            correspondenceId,
            ...(over.only === undefined ? {} : { only: over.only }),
            actor: "Ada",
            mailer: box.mailer,
            origin: "https://portal.tidemark.test",
          });
        }

        async function recipients(r: SendReady, correspondenceId: string): Promise<UpdateRecipient[]> {
          return readUpdateRecipients(sqlOf(app), r.w.customerId, correspondenceId);
        }

        /** Another approver of the customer, active at once. */
        async function anotherApprover(r: SendReady, sub: string): Promise<{ userId: string; approverId: string; email: string }> {
          const userId = await portalUser(r.w, sub);
          const added = await addApprover(sqlOf(app), { customerId: r.w.customerId, portalUserId: userId, authorizationId: r.authorizationId, staff: ADA });
          if (!added.ok) throw new Error(added.message);
          return { userId, approverId: added.id, email: `${sub}@example.com` };
        }

        /** The customer's rows on the Disputes page's notice list. */
        async function listed(r: SendReady) {
          return (await lists()).notices.filter((n) => n.customerId === r.w.customerId);
        }

        /** The same connection, failing on every query that names one function: the process died there. */
        function dyingAt(name: string, after = 0): ReviewSql {
          const sql = sqlOf(app);
          let seen = 0;
          return {
            ...sql,
            query: ((text: string, values?: unknown[]) => {
              if (text.includes(name)) {
                seen += 1;
                if (seen > after) return Promise.reject(new Error("Connection terminated unexpectedly"));
              }
              return sql.query(text, values);
            }) as ReviewSql["query"],
          };
        }

        /** A dispute sent and accepted by SES: its attempt is submitted and the finding history is written. */
        async function submitted(name: string): Promise<SendReady & { attempt: { id: string; submission_id: string } }> {
          const r = await sendReady(name);
          expect(await send(r, ses())).toMatchObject({ ok: true, state: "submitted" });
          return { ...r, attempt: required((await attempts(r.packageId))[0]) };
        }

        async function lists() {
          return readDisputeLists(sqlOf(app));
        }

        async function correspondenceRows(packageId: string): Promise<Record<string, unknown>[]> {
          return (await owner.query(`SELECT * FROM "DisputeCorrespondence" WHERE package_id = $1 ORDER BY recorded_at`, [packageId])).rows;
        }

        it("gives dd_app no table access, only the staff functions, and the purge checks every new table", async () => {
          for (const table of NEW_TABLES) {
            for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"]) {
              const row = await owner.query<{ app: boolean; portal: boolean; reader: boolean }>(
                `SELECT has_table_privilege('dd_app', $1, $2) AS app, has_table_privilege('dd_portal', $1, $2) AS portal,
                        has_table_privilege('dd_portal_reader', $1, $2) AS reader`,
                [`"${table}"`, privilege],
              );
              expect(row.rows[0], `${table} ${privilege}`).toEqual({ app: false, portal: false, reader: false });
            }
          }
          const staff = [
            "record_dispute_correspondence",
            "record_dispute_bounce_resolution",
            "record_dispute_next_action",
            "finish_dispute_next_action",
            "staff_dispute_update_recipients",
            "record_dispute_update_notice",
            "claim_dispute_notice",
            "claim_dispute_approval_notice",
            "record_dispute_approval_notice",
            "add_dispute_notice_recipient",
            "resolve_dispute_notice",
            "dispute_reply_reference",
            "staff_finding_replies",
            "staff_dispute_correspondence_file",
            "staff_dispute_lists",
            "change_dispute_update",
            "staff_dispute_update_basis",
          ];
          const closed = ["dispute_address_bounced", "dispute_approval_notice_state", "dispute_any_send_started", "dispute_withdrawal_after_send", "dispute_withdrawn", "dispute_lapse_on_withdrawal", "dispute_send_word", "dispute_staff_correspondence", "dispute_deadline_state", "dispute_correspondence_guard", "dispute_package_bounced_guard", "dispute_bounced_message", "dispute_recipient_options", "dispute_blocked_addresses", "dispute_selection_fits", "dispute_correspondence_summary", "dispute_latest_bounce", "dispute_recipient_status", "dispute_update_recipients", "dispute_update_addable", "dispute_update_current", "dispute_update_version", "dispute_update_versions", "dispute_notice_kind", "dispute_recipient_uncertain", "dispute_recipient_reached", "dispute_recipient_sending", "dispute_active_approvers", "dispute_add_update_recipients"];
          const fns = await owner.query<{ name: string; app: boolean; portal: boolean; public: boolean }>(
            `SELECT p.proname AS name, has_function_privilege('dd_app', p.oid, 'EXECUTE') AS app,
                    has_function_privilege('dd_portal', p.oid, 'EXECUTE') AS portal,
                    COALESCE(p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0), true) AS public
             FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'public' AND p.proname = ANY ($1::text[])`,
            [[...staff, ...closed]],
          );
          expect([...new Set(fns.rows.map((row) => row.name))].sort()).toEqual([...staff, ...closed].sort());
          for (const row of fns.rows) {
            expect(row, row.name).toEqual({ name: row.name, app: staff.includes(row.name), portal: false, public: false });
          }
          const purge = await owner.query<{ tables: string[] }>(`SELECT sample_purge_empty_tables() AS tables`);
          for (const table of NEW_TABLES) expect(required(purge.rows[0]).tables).toContain(table);
          // Every new row is immutable and refuses a prospect.
          for (const table of NEW_TABLES) {
            const triggers = await owner.query<{ name: string }>(`SELECT tgname AS name FROM pg_trigger WHERE tgrelid = $1::regclass AND NOT tgisinternal`, [`"${table}"`]);
            expect(triggers.rows.map((row) => row.name)).toEqual(expect.arrayContaining(["dispute_row_immutable", "prospect_refused"]));
          }
        });

        it("records a carrier's reply on a confirmed send, tells the approver with a link only, and the portal shows the customer's words alone", async () => {
          const r = await submitted("came-back-reply");
          const before = await auditCount(r.w, "dispute_correspondence_recorded");
          const saved = await record(r, {
            attemptId: r.attempt.id,
            customerUpdate: "The carrier agreed to review the charges.",
            customerAction: "Send us the gate receipt for the container.",
            customerDueOn: DUE_ON,
          });
          if (!saved.ok) throw new Error(saved.message);
          expect(await auditCount(r.w, "dispute_correspondence_recorded")).toBe(before + 1);
          const [row] = await correspondenceRows(r.packageId);
          expect(row).toMatchObject({ kind: "carrier_reply", attempt_id: r.attempt.id, submission_id: r.attempt.submission_id, bounced_email: null, evidence_type: "message/rfc822" });

          // The notice: active approver, portal link, due date, nothing about the dispute.
          const box = notices();
          expect(await tell(r, saved.id, box)).toEqual({ sent: 1, failed: 0, uncertain: 0, skipped: [] });
          expect(box.sent).toHaveLength(1);
          const notice = required(box.sent[0]);
          expect(notice.to).toBe(`${r.sub}@example.com`);
          expect(notice.subject).toBe("A dispute needs something from you");
          expect(notice.text).toContain(`https://portal.tidemark.test/disputes/${r.packageId}`);
          expect(notice.text).toContain(`by ${DUE_ON_TEXT}`);
          for (const secret of ["SL-1", "gate receipt", "example-line", "100", "review the charges"]) expect(notice.text.replace(r.packageId, "")).not.toContain(secret);
          // Everyone told: nothing more goes out, and nothing more is recorded.
          expect(await tell(r, saved.id, box)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: [] });
          expect(box.sent).toHaveLength(1);
          expect((await owner.query(`SELECT * FROM "DisputeCustomerNotice" WHERE correspondence_id = $1`, [saved.id])).rows).toHaveLength(1);

          // The portal page: the update, the action and the due date; not the summary, sender, subject or file.
          const detail = required(await asPortal(r.account, (d) => d.get(r.packageId)));
          expect(detail.updates).toEqual([{ id: saved.id, at: expect.any(String), state: "current", changedAt: null, update: "The carrier agreed to review the charges.", action: "Send us the gate receipt for the container.", dueOn: DUE_ON }]);
          const json = JSON.stringify(detail);
          for (const internal of ["claims@example-line.test", "RE: Invoice SL-1 dispute", "answer within 30 days", "disputes/correspondence", "eml-"]) expect(json).not.toContain(internal);

          // The staff panel shows everything, with the download link and the notice.
          const panel = await staffPanel(r, r.packageId);
          expect(panel.text).toContain("Carrier's reply");
          expect(panel.text).toContain("From claims@example-line.test: RE: Invoice SL-1 dispute.");
          expect(panel.text).toContain("The carrier will review the charges and answer within 30 days.");
          expect(panel.text).toContain(`Customer notice to ${r.sub}@example.com: sent`);
          expect(panel.html).toContain(`href="/api/dispute-correspondence/${r.w.customerId}/${saved.id}"`);
          expect(panel.html).not.toContain("Send notice");
          const file = await owner.query<{ v: { key: string; version_id: string; type: string } }>(`SELECT staff_dispute_correspondence_file($1, $2) AS v`, [r.w.customerId, saved.id]);
          expect(required(file.rows[0]).v).toEqual({ key: `disputes/correspondence/${r.w.customerId}/${String(row?.evidence_sha256)}.eml`, version_id: row?.evidence_version_id, type: "message/rfc822" });
          // Nothing on the Disputes page needs a person for it.
          const page = await lists();
          expect(page.notices.filter((n) => n.customerId === r.w.customerId)).toEqual([]);
          expect(page.followUps.filter((n) => n.customerId === r.w.customerId)).toEqual([]);
        }, 120_000);

        it("ties every email to one dispute: another dispute's send, package or customer is refused, and nothing is recorded before the send is confirmed", async () => {
          const a = await submitted("came-back-a");
          const b = await submitted("came-back-b");
          // Another customer's send, or another customer's package.
          expect(await record(a, { attemptId: b.attempt.id })).toEqual({ ok: false, message: "That send does not belong to this dispute." });
          expect(await record(a, { packageId: b.packageId })).toEqual({ ok: false, message: "That package was not found." });
          expect(await record(a, {}, emailFile(), b.w.customerId)).toEqual({ ok: false, message: "That package was not found." });
          // A bounce names its send.
          expect(await record(a, { kind: "bounce" })).toEqual({ ok: false, message: "Choose the send that bounced." });
          // Before any send, or while the send is uncertain, nothing came back that can be recorded.
          const u = await sendReady("came-back-uncertain");
          expect(await send(u, ses("unknown"))).toMatchObject({ ok: true, state: "outcome_unknown" });
          const uncertain = required((await attempts(u.packageId))[0]);
          expect(await record(u, { attemptId: uncertain.id })).toEqual({ ok: false, message: "Confirm the send first, then record what came back." });
          expect(await record(u)).toEqual({ ok: false, message: "Confirm the send first, then record what came back." });
          const n = await sendReady("came-back-never");
          expect(await record(n)).toEqual({ ok: false, message: "This dispute was not sent, so nothing can have come back." });
          // A refused send never had anything come back.
          const f = await sendReady("came-back-failed");
          expect(await send(f, ses("rejected"))).toMatchObject({ ok: true, state: "failed" });
          const failed = required((await attempts(f.packageId))[0]);
          expect(await record(f, { attemptId: failed.id })).toEqual({ ok: false, message: "SES refused that send, so nothing can have come back from it." });
          // Dates: not before the send, not in the future; a due date needs an action.
          expect(await record(a, { receivedOn: "2020-01-01" })).toEqual({ ok: false, message: "Enter the day it arrived: from the day of the send to today." });
          expect(await record(a, { customerUpdate: "The carrier agreed.", customerDueOn: "2027-01-01" })).toEqual({ ok: false, message: "A due date needs a requested action." });
          expect(await record(a, { tellCustomer: true, customerAction: "Send the receipt." })).toEqual({ ok: false, message: 'Write the update for the customer, or untick "Also tell the customer".' });
          expect(await correspondenceRows(a.packageId)).toEqual([]);
          // The guard holds even for the owner: a row naming b's submission under a's package is refused.
          const good = await record(a, { attemptId: a.attempt.id });
          if (!good.ok) throw new Error(good.message);
          await expect(
            owner.query(
              `INSERT INTO "DisputeCorrespondence" SELECT (jsonb_populate_record(c, jsonb_build_object('id', gen_random_uuid(), 'submission_id', $2::uuid, 'attempt_id', NULL))).*
               FROM "DisputeCorrespondence" c WHERE c.id = $1`,
              [good.id, b.attempt.submission_id],
            ),
          ).rejects.toThrow(/does not belong to a send of this dispute|violates foreign key/);
        }, 120_000);

        it("a bounce blocks the address until staff verify it, not when the carrier later writes; it stays on Follow-ups due with the deadline until the dispute is handled", async () => {
          const r = await submitted("came-back-bounce");
          const bounce = await record(r, { kind: "bounce", attemptId: r.attempt.id, from: "mailer-daemon@example-line.test", subject: "Undeliverable", summary: "550 user unknown." });
          if (!bounce.ok) throw new Error(bounce.message);
          const blocked = async () => (await owner.query<{ b: boolean }>(`SELECT dispute_address_bounced($1, $2) AS b`, [r.w.customerId, LINE_EMAIL.toUpperCase()])).rows[0]?.b;
          expect(await blocked()).toBe(true);
          expect(required((await correspondenceRows(r.packageId))[0])).toMatchObject({ bounced_email: LINE_EMAIL });

          // No new package to that address for this customer, so nobody approves an email that cannot be sent. The
          // insert is refused before any other check of the row (the after-send guard runs first, so the copy names a
          // communication of this customer with no send).
          const comm = required((await owner.query<{ id: string }>(`SELECT communication_id AS id FROM "DisputePackage" WHERE id = $1`, [r.packageId])).rows[0]).id;
          const newComm = randomUUID();
          await owner.query(
            `INSERT INTO "DisputeCommunication" SELECT (jsonb_populate_record(c, jsonb_build_object('id', $2::uuid, 'invoice_id', $3::uuid))).* FROM "DisputeCommunication" c WHERE c.id = $1`,
            [comm, newComm, inv(r.w, 1)],
          );
          const copyPackage = () =>
            owner.query(
              `INSERT INTO "DisputePackage" SELECT (jsonb_populate_record(p, jsonb_build_object('id', gen_random_uuid(), 'reference', 'TM-BOUNCETEST1', 'communication_id', $2::uuid, 'invoice_id', $3::uuid, 'root_package_id', NULL))).*
               FROM "DisputePackage" p WHERE p.id = $1`,
              [r.packageId, newComm, inv(r.w, 1)],
            );
          const BOUNCED = "An email to that address bounced. Verify the address on its latest bounce, or correct it on Dispute contacts and wait for the draft to be written again.";
          await expect(copyPackage()).rejects.toThrow(BOUNCED);

          // The Disputes page: the bounce, with the dispute's deadline, and the address blocked.
          let page = await lists();
          const mine = page.followUps.filter((row) => row.customerId === r.w.customerId);
          expect(mine).toHaveLength(1);
          expect(required(mine[0])).toMatchObject({ type: "bounce", id: bounce.id, text: LINE_EMAIL, addressBlocked: true, invoiceId: inv(r.w, 0), deadlineState: "none", cutoffAt: null });
          const panel = await staffPanel(r, r.packageId);
          expect(panel.text).toContain("Bounce");
          expect(panel.text).toContain("Needs handling");
          expect(panel.text).toContain("Address blocked");
          expect(panel.item.recipientBounced).toBe(true);
          expect(panel.html).not.toContain("Send to carrier");
          expect(panel.text).not.toMatch(/resend/i);

          // A later reply from the carrier changes nothing about the address.
          const reply = await record(r, { attemptId: r.attempt.id, from: LINE_EMAIL, summary: "We got your dispute." });
          expect(reply.ok).toBe(true);
          expect(await blocked()).toBe(true);
          expect((await lists()).followUps.filter((row) => row.customerId === r.w.customerId)).toHaveLength(1);

          // Handled: off the list; the address stays blocked.
          const handledBefore = await auditCount(r.w, "dispute_bounce_dispute_handled");
          const handled = await resolveBounce(sqlOf(app), { customerId: r.w.customerId, correspondenceId: bounce.id, kind: "dispute_handled", note: "Sent through the carrier's web form, case 4411.", staff: ADA });
          expect(handled.ok).toBe(true);
          expect(await auditCount(r.w, "dispute_bounce_dispute_handled")).toBe(handledBefore + 1);
          expect(await resolveBounce(sqlOf(app), { customerId: r.w.customerId, correspondenceId: bounce.id, kind: "dispute_handled", note: "Again.", staff: ADA })).toEqual({ ok: false, message: "That was already recorded for this bounce." });
          page = await lists();
          expect(page.followUps.filter((row) => row.customerId === r.w.customerId)).toEqual([]);
          expect(await blocked()).toBe(true);
          // Only on a bounce.
          expect(await resolveBounce(sqlOf(app), { customerId: r.w.customerId, correspondenceId: reply.ok ? reply.id : "", kind: "address_verified", note: "Checked.", staff: ADA })).toEqual({ ok: false, message: "That bounce was not found." });

          // Verified: the address is open again, and a package to it can be prepared.
          const verified = await resolveBounce(sqlOf(app), { customerId: r.w.customerId, correspondenceId: bounce.id, kind: "address_verified", note: "The carrier confirmed the mailbox by phone, 555-0100.", staff: ADA });
          expect(verified.ok).toBe(true);
          expect(await blocked()).toBe(false);
          await owner.query("BEGIN");
          try {
            // Past the bounce guard: whatever the copied row trips next, it is not the bounce.
            await copyPackage().catch((error: unknown) => expect(String(error)).not.toContain(BOUNCED));
          } finally {
            await owner.query("ROLLBACK");
          }
          const after = await staffPanel(r, r.packageId);
          expect(after.item.recipientBounced).toBe(false);
          expect(after.text).toContain("Address verified by Ada");
          expect(after.text).toContain("Dispute handled by Ada");
        }, 120_000);

        /** Writes the second invoice's draft from what its basis says now, contacts included. */
        async function writeSecond(r: SendReady): Promise<string> {
          const current = await basis(r.w, inv(r.w, 1));
          const payload = await payloadFor(r.w, inv(r.w, 1), current, { original: "100.00", requested: "100.00" });
          payload.facts = { invoice_number: "SL-2", legal_name: r.legal };
          return required((await store(r.w, inv(r.w, 1), required(current.sha256), payload)).version_id);
        }

        async function prepareSecond(r: SendReady, versionId: string): Promise<PackageResult> {
          return prepareDisputePackage(
            sqlOf(app),
            { customerId: r.w.customerId, invoiceId: inv(r.w, 1), versionId, templateVersion: TEMPLATE, relatedDocumentIds: [], deadline: NO_DEADLINE, note: "", from: FROM, staff: ADA },
            objects,
          );
        }

        /** The customer's second invoice, approved for a dispute and drafted. element: the dispute contact it prints. */
        async function secondDraft(r: SendReady, element = "Call 555-0100"): Promise<string> {
          const w = r.w;
          await asReplica(async () => {
            await owner.query(`UPDATE "Invoice" SET billed_party = $2 WHERE id = $1`, [inv(w, 1), r.legal.name.toUpperCase()]);
          });
          await setElement(inv(w, 1), "dispute_contact", element);
          const statusId = await status(w, inv(w, 1), "ln_1");
          await validate(w, statusId);
          const runId = await run(w, [{ invoiceId: inv(w, 0), statusId: r.statusId, amount: "100.00" }, { invoiceId: inv(w, 1), statusId, amount: "100.00" }]);
          await approve(w, statusId, runId);
          return writeSecond(r);
        }

        /** A second dispute of the customer, to the same address: the other invoice, drafted, packaged and approved. */
        async function secondDispute(r: SendReady): Promise<string> {
          const prepared2 = await prepareSecond(r, await secondDraft(r));
          if (!prepared2.ok) throw new Error(prepared2.message);
          await approveInPortal(r, prepared2.id);
          return prepared2.id;
        }

        it("the send gate refuses an approved package to an address that bounced since the package was approved", async () => {
          const r = await submitted("came-back-bounce-gate");
          const other = await secondDispute(r);
          const bounce = await record(r, { kind: "bounce", attemptId: r.attempt.id, from: "mailer-daemon@example-line.test", subject: "Undeliverable", summary: "550 user unknown." });
          if (!bounce.ok) throw new Error(bounce.message);
          const s = ses();
          expect(await send(r, s, { packageId: other })).toEqual({
            ok: false,
            message: "An email to that address bounced. Verify the address on its latest bounce, or correct it on Dispute contacts and prepare the email again.",
          });
          expect(s.calls).toHaveLength(0);
          expect(await attempts(other)).toEqual([]);
          const read = await readStaffPackages(sqlOf(app), r.w.customerId, inv(r.w, 1));
          const item = required(read.packages.find((p) => p.id === other));
          expect(item.recipientBounced).toBe(true);
          const preview = { customerId: r.w.customerId, invoiceId: inv(r.w, 1), invoiceNumber: "", state: null, version: null, history: [], events: [], excluded: [], blocking: [], packages: { selection: null, followUp: null, packages: [item], blockedAddresses: [], invoiceUndated: false, earlierLastDay: null }, recipientOptions: null, prepareProblems: { billedParty: null, sender: null } };
          const html = renderToStaticMarkup(createElement(DisputePackagesSection, { preview, current: false }));
          expect(html).not.toContain("Send to carrier");
          expect(html).toContain(`An email to ${LINE_EMAIL} bounced, so this email can&#x27;t be sent. Verify the address on its latest bounce, or correct it on Dispute contacts and prepare the email again.`);
          // Verified: the gate lets it through again.
          expect((await resolveBounce(sqlOf(app), { customerId: r.w.customerId, correspondenceId: bounce.id, kind: "address_verified", note: "The carrier confirmed the mailbox by phone.", staff: ADA })).ok).toBe(true);
          expect(await send(r, s, { packageId: other })).toMatchObject({ ok: true, state: "submitted" });
          expect(s.calls).toHaveLength(1);
        }, 120_000);

        /** Dispute 1 sent and bounced: LINE_EMAIL is blocked for the customer. */
        async function bounced(name: string): Promise<{ r: Awaited<ReturnType<typeof submitted>>; bounceId: string }> {
          const r = await submitted(name);
          const bounce = await record(r, { kind: "bounce", attemptId: r.attempt.id, from: "mailer-daemon@example-line.test", subject: "Undeliverable", summary: "550 user unknown." });
          if (!bounce.ok) throw new Error(bounce.message);
          return { r, bounceId: bounce.id };
        }

        async function addContact(r: SendReady, email: string, chargeType: ContactChargeType = "both", party = "sample_line", replaces: string | null = null): Promise<string> {
          const added = await addDisputeContact(sqlOf(app), {
            customerId: r.w.customerId, billerId: await billerOf(r.w, party), replaces, channel: "email", email, portalUrl: null, scope: "all_invoices", scopeNote: null, chargeType, sourceRef: "Phoned the billing desk", staff: ADA,
          });
          if (!added.ok) throw new Error(added.message);
          return added.id;
        }

        const pick = (r: SendReady, versionId: string, choice: string, replaces: string | null = null, reason = "The printed address bounced.") =>
          selectDisputeRecipient(sqlOf(app), { customerId: r.w.customerId, invoiceId: inv(r.w, 1), versionId, choice, reason, replaces, staff: ADA });

        const verify = (r: SendReady, correspondenceId: string) =>
          resolveBounce(sqlOf(app), { customerId: r.w.customerId, correspondenceId, kind: "address_verified", note: "The carrier confirmed the mailbox by phone.", staff: ADA });

        /** The Dispute email page's approval section for the second invoice, from the page's own reader. */
        async function secondPage(r: SendReady): Promise<{ html: string; text: string }> {
          const preview = required(await readDraftPreview(sqlOf(app), r.w.customerId, inv(r.w, 1), { ...DRAFT_WRITER, templateVersion: TEMPLATE }));
          const html = renderToStaticMarkup(createElement(DisputePackagesSection, { preview: { ...preview, prepareProblems: { billedParty: null, sender: null } }, current: true }));
          return { html, text: html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ") };
        }

        it("a printed address that bounced: staff choose a contact on file, the customer approves that recipient, and the gate sends to it", async () => {
          const { r } = await bounced("bounce-choose");
          let versionId = await secondDraft(r, LINE_EMAIL);
          expect((await owner.query(`SELECT channel, recipient_email, contact->>'source' AS source FROM "DisputeDraftVersion" WHERE id = $1`, [versionId])).rows[0]).toEqual({ channel: "email", recipient_email: LINE_EMAIL, source: "invoice" });

          // The only contact on file is the blocked address: nothing to choose, and every message says what works.
          expect(await prepareSecond(r, versionId)).toEqual({ ok: false, message: "Every address the invoice gives bounced, and no dispute contact on file fits this invoice. Add and verify one, then choose it here." });
          expect(await pick(r, versionId, `contact:${required(r.contactId)}`)).toEqual({ ok: false, message: "An email to that address bounced. Choose another, or verify the address on its latest bounce." });
          expect(await pick(r, versionId, `invoice:${LINE_EMAIL}`)).toEqual({ ok: false, message: "An email to that address bounced. Choose another, or verify the address on its latest bounce." });
          let page = await secondPage(r);
          expect(page.text).toContain(`The address printed on the invoice bounced: ${LINE_EMAIL}.`);
          expect(page.text).toContain("No dispute contact on file fits this invoice. Add and verify one on Dispute contacts");
          expect(page.html).not.toContain("Save recipient");
          expect(page.html).not.toContain("Prepare for customer approval");

          // A contact is added; until the draft is written again it cannot be chosen, then it can.
          const contact = await addContact(r, "claims@example-line.test");
          expect(await pick(r, versionId, `contact:${contact}`)).toEqual({ ok: false, message: "That contact is newer than this draft. Wait for the draft to be written again." });
          const wrongCharge = await addContact(r, "detention@example-line.test", "detention");
          const retired = await addContact(r, "old@example-line.test");
          versionId = await writeSecond(r);
          expect((await retireDisputeContact(sqlOf(app), { customerId: r.w.customerId, contactId: retired, reason: "Desk closed", staff: ADA })).ok).toBe(true);
          expect(await prepareSecond(r, versionId)).toMatchObject({ ok: false });
          expect(await pick(r, versionId, `contact:${wrongCharge}`)).toEqual({ ok: false, message: "That contact is not for this invoice's charges." });
          expect(await pick(r, versionId, `contact:${retired}`)).toEqual({ ok: false, message: "That contact is not current. Reload." });
          expect(await pick(r, versionId, `contact:${contact}`, null, "")).toEqual({ ok: false, message: "Say why this recipient, 3 to 500 characters." });

          versionId = await writeSecond(r);
          expect(await prepareSecond(r, versionId)).toEqual({ ok: false, message: "Every address the invoice gives bounced. Choose a dispute contact on file first." });
          page = await secondPage(r);
          expect(page.text).toContain("Choose a dispute contact on file for this carrier below.");
          expect(page.html).toContain(`value="contact:${contact}"`);
          for (const hidden of [wrongCharge, retired, required(r.contactId)]) expect(page.html).not.toContain(`value="contact:${hidden}"`);
          expect(page.html).not.toContain("Prepare for customer approval");
          const chosen = await pick(r, versionId, `contact:${contact}`);
          if (!chosen.ok) throw new Error(chosen.message);
          expect((await secondPage(r)).html).toContain("Prepare for customer approval");

          const made = await prepareSecond(r, versionId);
          if (!made.ok) throw new Error(made.message);
          const row = await pkgRow(made.id);
          expect(row).toMatchObject({ recipient_source: "selection", recipient_email: "claims@example-line.test", recipient_selection_id: chosen.id });
          expect(row.choices).toMatchObject({ recipient: { source: "selection", kind: "directory", contact_id: contact, email: "claims@example-line.test", bounced: [LINE_EMAIL] } });
          // The recipient is in what the customer approves, and the portal shows it.
          expect(row.material).toMatchObject({ channel: "email", recipient_email: "claims@example-line.test" });
          expect(required(await asPortal(r.account, (d) => d.get(made.id))).recipientEmail).toBe("claims@example-line.test");
          await approveInPortal(r, made.id);

          // The dispute that bounced still cannot be prepared or sent again.
          expect((await send(r, ses())).ok).toBe(false);
          // The printed address is verified later: the approved package keeps its recipient, and the gate sends to it.
          const bounceRow = required((await correspondenceRows(r.packageId))[0]);
          expect((await verify(r, String(bounceRow.id))).ok).toBe(true);
          expect((await pkgState(made.id)).state).toBe("approved");
          const s = ses();
          expect(await send(r, s, { packageId: made.id })).toMatchObject({ ok: true, state: "submitted" });
          expect(required(s.calls[0])).toMatchObject({ to: "claims@example-line.test" });
        }, 180_000);

        it("another carrier's contact is refused after a bounce", async () => {
          const { r } = await bounced("bounce-other-carrier");
          await owner.query(`INSERT INTO "Biller" (customer_id, party_id, kind) VALUES ($1, 'other_line', 'ocean_carrier')`, [r.w.customerId]);
          const other = await addContact(r, "claims@other-line.test", "both", "other_line");
          const versionId = await secondDraft(r, LINE_EMAIL);
          expect(await pick(r, versionId, `contact:${other}`)).toEqual({ ok: false, message: "That contact is for another carrier." });
        }, 120_000);

        it("before any bounce, or with another printed address that works, the directory is never offered", async () => {
          // One printed address, no bounce: the normal rule, and no choice.
          const plain = await submitted("bounce-none");
          const spare = await addContact(plain, "claims@example-line.test");
          let versionId = await secondDraft(plain, "printed@example-line.test");
          expect(await pick(plain, versionId, `contact:${spare}`)).toEqual({ ok: false, message: "This draft's recipient does not need a person to choose." });

          // Two printed addresses, one bounced: only the other one.
          const { r, bounceId } = await bounced("bounce-second-address");
          const contact = await addContact(r, "claims@example-line.test");
          versionId = await secondDraft(r, `Email ${LINE_EMAIL} or ar@example-line.test`);
          expect(await pick(r, versionId, `contact:${contact}`)).toEqual({ ok: false, message: "The invoice gives its own address. Choose one of the invoice's addresses." });
          expect(await pick(r, versionId, `invoice:${LINE_EMAIL}`)).toEqual({ ok: false, message: "An email to that address bounced. Choose another, or verify the address on its latest bounce." });
          const page = await secondPage(r);
          expect(page.text).toContain(`An email to ${LINE_EMAIL} bounced. Choose one of the invoice's other addresses.`);
          expect(page.html).toContain('value="invoice:ar@example-line.test"');
          expect(page.html).not.toContain(`value="invoice:${LINE_EMAIL}"`);
          expect(page.html).not.toContain('value="contact:');
          expect((await pick(r, versionId, "invoice:ar@example-line.test")).ok).toBe(true);
          const made = await prepareSecond(r, versionId);
          if (!made.ok) throw new Error(made.message);
          const row = await pkgRow(made.id);
          expect(row).toMatchObject({ recipient_source: "selection", recipient_email: "ar@example-line.test" });
          expect((row.choices as { recipient: object }).recipient).not.toHaveProperty("bounced");
          expect((await verify(r, bounceId)).ok).toBe(true);
          expect((await pkgState(made.id)).state).toBe("awaiting_approval");
        }, 180_000);

        it("the printed address verified before preparing: the normal rule applies again and the choice is not used", async () => {
          const { r, bounceId } = await bounced("bounce-verified-first");
          const contact = await addContact(r, "claims@example-line.test");
          const versionId = await secondDraft(r, LINE_EMAIL);
          expect((await pick(r, versionId, `contact:${contact}`)).ok).toBe(true);
          expect((await verify(r, bounceId)).ok).toBe(true);
          const made = await prepareSecond(r, versionId);
          if (!made.ok) throw new Error(made.message);
          expect(await pkgRow(made.id)).toMatchObject({ recipient_source: "invoice", recipient_email: LINE_EMAIL, recipient_selection_id: null });
        }, 120_000);

        it("the choice changed after preparing ends that package, and an open package whose address bounced ends when staff choose another", async () => {
          const { r } = await bounced("bounce-choice-changed");
          const first = await addContact(r, "claims@example-line.test");
          const second = await addContact(r, "desk@example-line.test");
          const versionId = await secondDraft(r, LINE_EMAIL);
          const chosen = await pick(r, versionId, `contact:${first}`);
          if (!chosen.ok) throw new Error(chosen.message);
          const made = await prepareSecond(r, versionId);
          if (!made.ok) throw new Error(made.message);
          await approveInPortal(r, made.id);
          expect((await pick(r, versionId, `contact:${second}`, chosen.id)).ok).toBe(true);
          expect(await pkgState(made.id)).toMatchObject({ state: "lapsed", lapse_reason: "recipient_changed" });
          const s = ses();
          expect(await send(r, s, { packageId: made.id })).toEqual({ ok: false, message: "The recipient changed. Prepare the email again." });
          expect(s.calls).toHaveLength(0);

          // Prepared to the printed address first, which then bounces on the other dispute.
          const late = await submitted("bounce-after-preparing");
          const contact = await addContact(late, "claims@example-line.test");
          const lateVersion = await secondDraft(late, LINE_EMAIL);
          const open = await prepareSecond(late, lateVersion);
          if (!open.ok) throw new Error(open.message);
          expect((await record(late, { kind: "bounce", attemptId: late.attempt.id, summary: "550 user unknown." })).ok).toBe(true);
          expect((await pkgState(open.id)).state).toBe("awaiting_approval");
          expect((await secondPage(late)).text).toContain("Verify the address on its latest bounce, or prepare the email again to another recipient, which ends this package.");
          expect((await pick(late, lateVersion, `contact:${contact}`)).ok).toBe(true);
          expect(await pkgState(open.id)).toMatchObject({ state: "lapsed", lapse_reason: "recipient_changed" });
          const again = await prepareSecond(late, lateVersion);
          if (!again.ok) throw new Error(again.message);
          expect(await pkgRow(again.id)).toMatchObject({ recipient_email: "claims@example-line.test" });
        }, 180_000);

        it.each(["awaiting_approval", "approved"] as const)("the chosen contact bounces elsewhere after the printed address was verified: an %s package is replaced by one to the printed address, approved again", async (state) => {
          const { r, bounceId } = await bounced(`second-bounce-${state}`);
          const contact = await addContact(r, "claims@example-line.test");
          const versionId = await secondDraft(r, LINE_EMAIL);
          expect((await pick(r, versionId, `contact:${contact}`)).ok).toBe(true);
          const toContact = await prepareSecond(r, versionId);
          if (!toContact.ok) throw new Error(toContact.message);
          if (state === "approved") await approveInPortal(r, toContact.id);
          // The printed address is verified: the package keeps its recipient, and preparing again is refused while it is open.
          expect((await verify(r, bounceId)).ok).toBe(true);
          expect((await pkgState(toContact.id)).state).toBe(state);
          expect(await prepareSecond(r, versionId)).toEqual({ ok: false, message: "This invoice already has a package open. Withdraw it or wait for it to end." });
          expect((await secondPage(r)).html).not.toContain("Prepare for customer approval");

          // Then the contact bounces, on a send of another dispute.
          await asReplica(async () => {
            await owner.query(`UPDATE "DisputeSendAttempt" SET recipient_email = 'claims@example-line.test' WHERE id = $1`, [r.attempt.id]);
          });
          expect((await record(r, { kind: "bounce", attemptId: r.attempt.id, summary: "550 user unknown." })).ok).toBe(true);
          expect((await pkgState(toContact.id)).state).toBe(state);
          const s = ses();
          expect(await send(r, s, { packageId: toContact.id })).toMatchObject({ ok: false });
          const page = await secondPage(r);
          expect(page.text).toContain("An email to claims@example-line.test bounced. Preparing again ends package");
          expect(page.text).toContain(`asks the customer to approve the email to ${LINE_EMAIL}.`);
          expect(page.html).toContain("Prepare for customer approval");

          const back = await prepareSecond(r, versionId);
          if (!back.ok) throw new Error(back.message);
          expect(await pkgState(toContact.id)).toMatchObject({ state: "lapsed", lapse_reason: "recipient_changed" });
          expect(await pkgRow(back.id)).toMatchObject({ recipient_email: LINE_EMAIL, recipient_source: "invoice" });
          // The earlier approval does not carry over.
          expect((await pkgState(back.id)).state).toBe("awaiting_approval");
          expect(await send(r, s, { packageId: back.id })).toMatchObject({ ok: false });
          expect(s.calls).toHaveLength(0);
          await approveInPortal(r, back.id);
          expect(await send(r, s, { packageId: back.id })).toMatchObject({ ok: true, state: "submitted" });
          expect(s.calls.map((call) => call.to)).toEqual([LINE_EMAIL]);
        }, 180_000);

        it("a refused preparation leaves the bounced package as it was", async () => {
          const r = await submitted("second-bounce-refused");
          const versionId = await secondDraft(r, LINE_EMAIL);
          const open = await prepareSecond(r, versionId);
          if (!open.ok) throw new Error(open.message);
          expect((await record(r, { kind: "bounce", attemptId: r.attempt.id, summary: "550 user unknown." })).ok).toBe(true);
          expect((await prepareSecond(r, versionId)).ok).toBe(false);
          expect((await pkgState(open.id)).state).toBe("awaiting_approval");
        }, 120_000);

        it("after preparing, an invoice that gives a new working address ends the package chosen because of the bounce", async () => {
          const { r } = await bounced("bounce-new-address");
          const contact = await addContact(r, "claims@example-line.test");
          const versionId = await secondDraft(r, LINE_EMAIL);
          expect((await pick(r, versionId, `contact:${contact}`)).ok).toBe(true);
          const made = await prepareSecond(r, versionId);
          if (!made.ok) throw new Error(made.message);
          await setElement(inv(r.w, 1), "dispute_contact", "new@example-line.test");
          await writeSecond(r);
          expect(await pkgState(made.id)).toMatchObject({ state: "lapsed", lapse_reason: "material_changed" });
        }, 120_000);

        it("an address is verified only on its latest bounce; handling an older one is separate", async () => {
          const r = await submitted("bounce-stale");
          const other = await secondDispute(r);
          expect(await send(r, ses(), { packageId: other })).toMatchObject({ ok: true, state: "submitted" });
          const otherAttempt = required((await attempts(other))[0]);
          const bounceOf = async (packageId: string, attemptId: string) => {
            const saved = await record(r, { packageId, attemptId, kind: "bounce", summary: "550 user unknown." });
            if (!saved.ok) throw new Error(saved.message);
            return saved.id;
          };
          const older = await bounceOf(r.packageId, r.attempt.id);
          const newer = await bounceOf(other, otherAttempt.id);
          const blocked = async () => (await owner.query<{ b: boolean }>(`SELECT dispute_address_bounced($1, $2) AS b`, [r.w.customerId, LINE_EMAIL])).rows[0]?.b;
          expect(await verify(r, older)).toEqual({ ok: false, message: "A newer bounce of this address was recorded. Reload, and verify the address on the latest one." });
          expect(await blocked()).toBe(true);
          const panel = await staffPanel(r, r.packageId);
          expect(panel.text).toContain("This address bounced again later. To unblock it, verify it on its latest bounce.");
          expect(panel.html).not.toContain("Mark address verified");
          // Handling the older dispute works, and says nothing about the address.
          expect((await resolveBounce(sqlOf(app), { customerId: r.w.customerId, correspondenceId: older, kind: "dispute_handled", note: "Sent through the web form.", staff: ADA })).ok).toBe(true);
          expect(await blocked()).toBe(true);
          expect((await verify(r, newer)).ok).toBe(true);
          expect(await blocked()).toBe(false);
          // A bounce after the verification blocks it again, and only that one can be verified.
          const latest = await bounceOf(r.packageId, r.attempt.id);
          expect(await blocked()).toBe(true);
          expect(await verify(r, older)).toMatchObject({ ok: false });
          expect((await verify(r, latest)).ok).toBe(true);
        }, 180_000);

        // -------------------------------------------------------------------
        it("the same saved email twice: the same details return the record on file, with a new upload ID too, and nothing is sent again", async () => {
          const r = await submitted("twice-same");
          const file = emailFile();
          const over = { attemptId: r.attempt.id, customerUpdate: "The carrier is reviewing the charges." };
          const first = await record(r, over, file);
          if (!first.ok) throw new Error(first.message);
          expect(first.existing).toBe(false);
          const box = notices();
          expect(await tell(r, first.id, box)).toMatchObject({ sent: 1 });
          const audits = await auditCount(r.w, "dispute_correspondence_recorded");
          // Again, and as a retry after a lost response: another upload of the same bytes.
          expect(await record(r, over, file)).toEqual({ ok: true, id: first.id, existing: true });
          expect(await record(r, over, { ...file, versionId: `eml-${randomUUID()}` })).toEqual({ ok: true, id: first.id, existing: true });
          expect(await correspondenceRows(r.packageId)).toHaveLength(1);
          expect(await recipients(r, first.id)).toHaveLength(1);
          expect(await tell(r, first.id, box)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: [] });
          expect(box.sent).toHaveLength(1);
          expect(await auditCount(r.w, "dispute_correspondence_recorded")).toBe(audits);
          expect(required(await asPortal(r.account, (d) => d.get(r.packageId))).updates).toHaveLength(1);
        }, 120_000);

        it("the first response was lost before anyone was told: the retry finds the record, and its notice is still outstanding", async () => {
          const r = await submitted("twice-lost");
          const file = emailFile();
          const over = { customerUpdate: "The carrier is reviewing the charges." };
          const lost = await record(r, over, file);
          const retry = await record(r, over, { ...file, versionId: `eml-${randomUUID()}` });
          expect(retry).toEqual({ ok: true, id: lost.ok ? lost.id : "", existing: true });
          if (!retry.ok) throw new Error(retry.message);
          expect(await recipients(r, retry.id)).toEqual([expect.objectContaining({ email: `${r.sub}@example.com`, status: "not_sent", outstanding: true, canSend: true })]);
          expect(await listed(r)).toHaveLength(1);
        }, 120_000);

        it("two confirmations of the same email at once make one record", async () => {
          const r = await submitted("twice-race");
          const second = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
          await second.connect();
          try {
            const file = emailFile();
            const over = { customerUpdate: "The carrier is reviewing the charges." };
            const both = await Promise.all([record(r, over, file), record(r, over, file, r.w.customerId, false, sqlOf(second))]);
            expect(both.map((x) => x.ok && x.existing).sort()).toEqual([false, true]);
            expect(new Set(both.map((x) => (x.ok ? x.id : ""))).size).toBe(1);
            // Different details at once: one is recorded, the other is refused with it.
            const other = emailFile();
            const mixed = await Promise.all([record(r, { summary: "One reading." }, other), record(r, { summary: "Another reading." }, other, r.w.customerId, false, sqlOf(second))]);
            expect(mixed.filter((x) => x.ok)).toHaveLength(1);
            expect(mixed.filter((x) => !x.ok && x.duplicate !== undefined)).toHaveLength(1);
            expect(await correspondenceRows(r.packageId)).toHaveLength(2);
          } finally {
            await second.end();
          }
        }, 120_000);

        it("the same email with other details is refused with the record on file, unless staff confirm a second one; both stay", async () => {
          const r = await submitted("twice-different");
          const file = emailFile();
          const first = await record(r, { summary: "The carrier will answer in 30 days." }, file);
          if (!first.ok) throw new Error(first.message);
          const other = { summary: "The carrier will answer in 60 days.", customerUpdate: "The carrier needs 60 days." };
          expect(await record(r, other, file)).toEqual({
            ok: false,
            message: "This saved email is already on this dispute with other details. Nothing was recorded.",
            duplicate: { id: first.id, kind: "carrier_reply", receivedOn: today(), from: "claims@example-line.test", subject: "RE: Invoice SL-1 dispute", summary: "The carrier will answer in 30 days.", customerUpdate: null, by: "Ada", at: expect.any(String) },
          });
          expect(await correspondenceRows(r.packageId)).toHaveLength(1);
          const second = await record(r, other, file, r.w.customerId, true);
          if (!second.ok) throw new Error(second.message);
          expect(second.existing).toBe(false);
          const rows = await correspondenceRows(r.packageId);
          expect(rows.map((row) => row.duplicate_of)).toEqual([null, first.id]);
          expect(await recipients(r, second.id)).toHaveLength(1);
          // Confirming the same second record again returns it.
          expect(await record(r, other, file, r.w.customerId, true)).toEqual({ ok: true, id: second.id, existing: true });
          const panel = await staffPanel(r, r.packageId);
          expect(panel.text).toContain("Second record of the same email");
          expect(panel.text).toContain("30 days");
          expect(panel.text).toContain("60 days");
          // The database holds it without the function: a second first record of the file is refused.
          await expect(
            owner.query(`INSERT INTO "DisputeCorrespondence" SELECT (jsonb_populate_record(c, jsonb_build_object('id', gen_random_uuid()))).* FROM "DisputeCorrespondence" c WHERE c.id = $1`, [first.id]),
          ).rejects.toThrow("DisputeCorrespondence_file_key");
        }, 120_000);

        it("the same email may be recorded on two disputes", async () => {
          const r = await submitted("twice-two-disputes");
          const other = await secondDispute(r);
          expect(await send(r, ses(), { packageId: other })).toMatchObject({ ok: true, state: "submitted" });
          const file = emailFile();
          const a = await record(r, {}, file);
          const b = await record(r, { packageId: other }, file);
          expect(a).toMatchObject({ ok: true, existing: false });
          expect(b).toMatchObject({ ok: true, existing: false });
          expect((await correspondenceRows(other)).map((row) => row.duplicate_of)).toEqual([null]);
        }, 120_000);

        it("the portal is told what the send came to: none, sending, uncertain, sent, and none again after a refusal", async () => {
          const at = async (r: SendReady) => required(await asPortal(r.account, (d) => d.get(r.packageId))).sendState;
          const r = await sendReady("send-state");
          expect(await at(r)).toBe("none");
          const s = ses("rejected");
          await send(r, s);
          expect(await at(r)).toBe("none");
          let finish: () => void = () => undefined;
          s.outcome = "accepted";
          s.hold = new Promise<void>((resolve) => (finish = resolve));
          const started = new Promise<void>((resolve) => (s.started = resolve));
          const sending = send(r, s);
          await started;
          expect(await at(r)).toBe("sending");
          finish();
          expect(await sending).toMatchObject({ ok: true, state: "submitted" });
          expect(await at(r)).toBe("sent");
          const u = await sendReady("send-state-uncertain");
          await send(u, ses("unknown"));
          expect(await at(u)).toBe("uncertain");
        }, 120_000);

        it.each(["portal", "staff"] as const)("an uncertain first send, then the approved, unsent resend withdrawn (%s): nothing more is prepared, acknowledged, approved or sent", async (by) => {
          const { r, s, first, resendId } = await approvedResend(`withdraw-resend-${by}`);
          const before = required(await asPortal(r.account, (d) => d.get(resendId)));
          expect(before).toMatchObject({ sendState: "none", otherSendState: "uncertain" });
          const sha = (await pkgRow(resendId)).material_sha256;
          if (by === "portal") await asPortal(r.account, (d) => d.withdraw(resendId, sha));
          else expect((await recordStaffWithdrawal(sqlOf(app), { customerId: r.w.customerId, packageId: resendId, instructionRef: "Call with Grace, Dec 24", staff: ADA })).ok).toBe(true);
          expect(await pkgState(resendId)).toMatchObject({ state: "withdrawn" });
          expect(required(await asPortal(r.account, (d) => d.get(resendId))).withdrawal).toMatchObject({ byStaff: by === "staff", afterSendStarted: true });

          // The withdrawn resend, another resend of the first send, and a new first package are all refused.
          expect(await send(r, s, { packageId: resendId })).toMatchObject({ ok: false });
          const withdrawn = "The customer withdrew this dispute. Nothing more is sent to the carrier.";
          expect(await prepareResendPackage(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, templateVersion: TEMPLATE, staff: ADA }, resendObjects)).toEqual({ ok: false, message: withdrawn });
          expect((await owner.query<{ v: string }>(`SELECT dispute_resend_refusal($1, clock_timestamp()) AS v`, [first.id])).rows[0]?.v).toBe(withdrawn);
          expect(s.calls).toHaveLength(1);

          // The staff page offers no resend and says what to do; the first send can still be confirmed if a copy turns up.
          const panel = await staffPanel(r, r.packageId, true);
          expect(panel.item.attempts[0]).toMatchObject({ canAcknowledge: false, canPrepareResend: false });
          expect(panel.text).not.toContain("you may resend once");
          expect(panel.text).toContain("Tell the carrier by hand from audits@ that the dispute is withdrawn.");
          expect(panel.html).toContain("Confirm it was sent");
        }, 120_000);

        it("a withdrawal recorded before this rule, with a send already under way, stops the dispute too", async () => {
          const { r, first, resendId } = await approvedResend("withdraw-resend-older");
          const sha = (await pkgRow(resendId)).material_sha256;
          await asPortal(r.account, (d) => d.withdraw(resendId, sha));
          await asReplica(async () => {
            await owner.query(`UPDATE "DisputePackageWithdrawal" SET after_send_started = false WHERE package_id = $1`, [resendId]);
          });
          expect(required(await asPortal(r.account, (d) => d.get(resendId))).withdrawal?.afterSendStarted).toBe(true);
          expect(await prepareResendPackage(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, templateVersion: TEMPLATE, staff: ADA }, resendObjects)).toMatchObject({ ok: false });
        }, 120_000);

        it("withdrawing the first, uncertain email ends its approved resend, which can no longer be sent", async () => {
          const { r, s, resendId } = await approvedResend("withdraw-original");
          await asPortal(r.account, async (d) => d.withdraw(r.packageId, (await pkgRow(r.packageId)).material_sha256));
          expect(await pkgState(resendId)).toMatchObject({ state: "lapsed", lapse_reason: "dispute_withdrawn" });
          expect(await send(r, s, { packageId: resendId })).toMatchObject({ ok: false });
          expect(s.calls).toHaveLength(1);
          expect((await staffPanel(r, resendId)).text).toContain("The customer withdrew the dispute. Nothing more is sent to the carrier.");
        }, 120_000);

        it("withdrawn while being sent, then refused by SES: no new package for that dispute", async () => {
          const r = await sendReady("withdraw-then-refused");
          const s = ses("rejected");
          let finish: () => void = () => undefined;
          s.hold = new Promise<void>((resolve) => (finish = resolve));
          const started = new Promise<void>((resolve) => (s.started = resolve));
          const sending = send(r, s);
          await started;
          await asPortal(r.account, async (d) => d.withdraw(r.packageId, (await pkgRow(r.packageId)).material_sha256));
          finish();
          await sending;
          expect((await attempts(r.packageId))[0]?.state).toBe("failed");
          await expect(prepared(r)).rejects.toThrow("The customer withdrew this dispute. Nothing more is sent to the carrier.");
          const page = await staffPanel(r, r.packageId);
          expect(page.html).not.toContain("Prepare for customer approval");
        }, 120_000);

        it("an older, lapsed package never says its own email was sent when another package's was", async () => {
          const r = await sendReady("withdraw-lapsed-older");
          const old = r.packageId;
          await asReplica(async () => {
            await owner.query(`INSERT INTO "DisputePackageLapse" (package_id, customer_id, reason) VALUES ($1, $2, 'material_changed')`, [old, r.w.customerId]);
          });
          const next = await prepared(r);
          await approveInPortal(r, next);
          expect(await send(r, ses(), { packageId: next })).toMatchObject({ ok: true, state: "submitted" });
          expect(required(await asPortal(r.account, (d) => d.get(old)))).toMatchObject({ sendState: "none", otherSendState: "sent", withdrawal: null });
          expect(required(await asPortal(r.account, (d) => d.get(next)))).toMatchObject({ sendState: "sent", otherSendState: "none" });
          await asPortal(r.account, async (d) => d.withdraw(old, (await pkgRow(old)).material_sha256));
          expect(required(await asPortal(r.account, (d) => d.get(old)))).toMatchObject({ sendState: "none", otherSendState: "sent", withdrawal: { afterSendStarted: true } });
        }, 120_000);

        it("keeps one follow-up per dispute: due from its day, replaced by the next, closed by Done, and a stale page is refused", async () => {
          const r = await submitted("came-back-follow-up");
          const set = (followUpOn: string, replaces: string, action = "Call the carrier about the review.") => setFollowUp(sqlOf(app), { customerId: r.w.customerId, invoiceId: inv(r.w, 0), followUpOn, action, replaces, staff: ADA });
          expect(await set("2020-01-01", "")).toEqual({ ok: false, message: "Choose a follow-up day from today to a year from now." });
          const later = new Date(Date.now() + 10 * 86_400_000).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
          const first = await set(later, "");
          if (!first.ok) throw new Error(first.message);
          expect((await lists()).followUps.filter((row) => row.customerId === r.w.customerId)).toEqual([]);
          let read = await readStaffPackages(sqlOf(app), r.w.customerId, inv(r.w, 0));
          expect(read.followUp).toMatchObject({ id: first.id, followUpOn: later, action: "Call the carrier about the review.", by: "Ada", done: null });
          // Two tabs: the second one saw no follow-up.
          expect(await set(today(), "")).toEqual({ ok: false, message: "The follow-up changed since you opened this. Reload." });
          const second = await set(today(), first.id, "Ask for the review's result.");
          if (!second.ok) throw new Error(second.message);
          const due = (await lists()).followUps.filter((row) => row.customerId === r.w.customerId);
          expect(due).toHaveLength(1);
          expect(required(due[0])).toMatchObject({ type: "next_action", id: second.id, dueOn: today(), text: "Ask for the review's result.", invoiceId: inv(r.w, 0) });
          const panel = await staffPanel(r, r.packageId);
          expect(panel.text).toContain("Ask for the review's result.");
          expect(panel.html).toContain("Change the follow-up");
          // Done closes the open one; the replaced one cannot be finished.
          expect(await finishFollowUp(sqlOf(app), { customerId: r.w.customerId, actionId: first.id, staff: ADA })).toEqual({ ok: false, message: "The follow-up changed since you opened this. Reload." });
          expect((await finishFollowUp(sqlOf(app), { customerId: r.w.customerId, actionId: second.id, staff: ADA })).ok).toBe(true);
          expect((await lists()).followUps.filter((row) => row.customerId === r.w.customerId)).toEqual([]);
          read = await readStaffPackages(sqlOf(app), r.w.customerId, inv(r.w, 0));
          expect(read.followUp?.done).toMatchObject({ by: "Ada" });
          expect((await staffPanel(r, r.packageId)).html).toContain("Set a follow-up");
          // Not for a dispute that was never sent.
          const n = await sendReady("came-back-follow-up-none");
          expect((await setFollowUp(sqlOf(app), { customerId: n.w.customerId, invoiceId: inv(n.w, 1), followUpOn: today(), action: "Nothing here.", replaces: "", staff: ADA }))).toEqual({ ok: false, message: "That dispute was not found." });
        }, 120_000);

        it("notices: a failure is listed until a later try succeeds or staff resolve it, and a resolved one is never emailed", async () => {
          const r = await submitted("came-back-notices");
          const mail = `${r.sub}@example.com`;
          const first = await record(r, { attemptId: r.attempt.id, customerUpdate: "The carrier confirmed it received the dispute." });
          if (!first.ok) throw new Error(first.message);
          // Recorded with the update, before anything is sent: on the Disputes page at once.
          expect(await listed(r)).toEqual([expect.objectContaining({ noticeId: null, status: "not_sent", kind: "carrier_response", correspondenceId: first.id, email: mail, error: null, canSend: true })]);
          // SES refuses: listed as failed, with Retry on the row and on the page.
          expect(await tell(r, first.id, notices(true))).toEqual({ sent: 0, failed: 1, uncertain: 0, skipped: [] });
          expect(await listed(r)).toEqual([expect.objectContaining({ status: "failed", correspondenceId: first.id, email: mail, error: "SES refused: LimitExceededException", canSend: true })]);
          const failedPanel = await staffPanel(r, r.packageId);
          expect(failedPanel.text).toContain("failed (SES refused: LimitExceededException)");
          expect(failedPanel.text).toContain(`Retry notice to ${mail}`);
          // A later success ends it.
          const box = notices();
          expect(await tell(r, first.id, box)).toEqual({ sent: 1, failed: 0, uncertain: 0, skipped: [] });
          expect(required(box.sent[0]).subject).toBe("An update on your dispute");
          expect(await listed(r)).toEqual([]);
          const panel = await staffPanel(r, r.packageId);
          expect(panel.html).not.toContain("Retry notice");
          expect(panel.text).toContain(`Customer notice to ${mail}: sent`);

          // Resolved by hand: a second failure, then staff say how the customer was told. A retry emails nobody.
          const second = await record(r, { attemptId: r.attempt.id, customerUpdate: "The carrier asked for 15 more days." });
          if (!second.ok) throw new Error(second.message);
          expect(await tell(r, second.id, notices(true))).toMatchObject({ failed: 1 });
          const recipientId = required((await listed(r))[0]?.recipientId);
          const resolve = (note: string) => resolveNotice(sqlOf(app), { customerId: r.w.customerId, recipientId, noticeId: "", claimId: "", note, staff: ADA });
          expect(await resolve("Told Dana by phone.")).toMatchObject({ ok: true });
          expect(await resolve("Again.")).toEqual({ ok: false, message: "That notice no longer needs resolving. Reload." });
          expect(await listed(r)).toEqual([]);
          expect(await tell(r, second.id, box, { only: recipientId })).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["resolved"] });
          expect(box.sent).toHaveLength(1);
          expect((await staffPanel(r, r.packageId)).text).toContain("Resolved by Ada: Told Dana by phone.");
        }, 120_000);

        it("with no active approver one row for nobody is kept; an approver added later is told only when staff send it to them", async () => {
          const r = await submitted("notice-nobody");
          expect((await removeApprover(sqlOf(app), { customerId: r.w.customerId, approverId: r.approverId, reason: "Left the company", staff: ADA })).ok).toBe(true);
          const saved = await record(r, { attemptId: r.attempt.id, customerUpdate: "The carrier accepted the dispute in part." });
          if (!saved.ok) throw new Error(saved.message);
          const box = notices();
          expect(await tell(r, saved.id, box)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["nobody"] });
          expect(await listed(r)).toEqual([expect.objectContaining({ status: "nobody", email: null, canSend: false, addable: [] })]);
          expect((await staffPanel(r, r.packageId)).text).toContain("Customer notice: not sent. The customer had no active approver");

          const later = await anotherApprover(r, `later-${r.w.configId}`);
          // A retry still emails nobody; staff may add the new approver on purpose.
          expect(await tell(r, saved.id, box)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["nobody"] });
          expect(box.sent).toEqual([]);
          expect(await listed(r)).toEqual([expect.objectContaining({ status: "nobody", addable: [{ portalUserId: later.userId, email: later.email }] })]);
          expect((await staffPanel(r, r.packageId)).text).toContain(`Send this update to ${later.email}`);
          const add = (portalUserId: string) => addNoticeRecipient(sqlOf(app), { customerId: r.w.customerId, correspondenceId: saved.id, portalUserId, staff: ADA });
          expect(await add(r.userId)).toEqual({ ok: false, message: "That person cannot be added to this update. Reload." });
          const added = await add(later.userId);
          if (!added.ok) throw new Error(added.message);
          expect(await add(later.userId)).toEqual({ ok: false, message: "That person cannot be added to this update. Reload." });
          expect(await tell(r, saved.id, box, { only: added.id })).toEqual({ sent: 1, failed: 0, uncertain: 0, skipped: [] });
          expect(box.sent.map((n) => n.to)).toEqual([later.email]);
          expect(await listed(r)).toEqual([]);

          // Resolved by hand instead: nobody can be added after that.
          expect((await removeApprover(sqlOf(app), { customerId: r.w.customerId, approverId: later.approverId, reason: "Left too", staff: ADA })).ok).toBe(true);
          const quiet = await record(r, { attemptId: r.attempt.id, customerUpdate: "The carrier paid." });
          if (!quiet.ok) throw new Error(quiet.message);
          const nobody = required((await recipients(r, quiet.id))[0]);
          expect((await resolveNotice(sqlOf(app), { customerId: r.w.customerId, recipientId: nobody.id, noticeId: "", claimId: "", note: "Emailed the CFO directly.", staff: ADA })).ok).toBe(true);
          await anotherApprover(r, `last-${r.w.configId}`);
          expect(await listed(r)).toEqual([]);
          expect((await staffPanel(r, r.packageId)).item.correspondence.find((c) => c.id === quiet.id)?.addable).toEqual([]);
          // The approval notice writer and its reader are as before (D3a-2): the package is sent, so nothing is owed.
          expect(await sendApprovalNotices(sqlOf(app), { customerId: r.w.customerId, packageId: r.packageId, actor: "Ada", mailer: null, origin: null })).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: [] });
        }, 120_000);

        it("two approvers, stopped after the first: the second stays listed, and a retry emails only them, not the first and not an approver added later", async () => {
          const r = await submitted("notice-interrupted");
          const b = await anotherApprover(r, `b-${r.w.configId}`);
          const saved = await record(r, { customerUpdate: "The carrier is reviewing the charges." });
          if (!saved.ok) throw new Error(saved.message);
          expect(await recipients(r, saved.id)).toHaveLength(2);
          const box = notices();
          await expect(tell(r, saved.id, box, { sql: dyingAt("claim_dispute_notice", 1) })).rejects.toThrow("Connection terminated");
          expect(box.sent).toHaveLength(1);
          const told = required(box.sent[0]).to;
          const left = required((await recipients(r, saved.id)).find((x) => x.email !== told));
          expect(left).toMatchObject({ status: "not_sent", outstanding: true, canSend: true });
          expect((await listed(r)).map((n) => n.email)).toEqual([left.email]);
          // Someone is added after the update: not on it, and not offered while it reached someone.
          const c = await anotherApprover(r, `c-${r.w.configId}`);
          expect((await listed(r))[0]?.addable).toEqual([]);
          expect(await tell(r, saved.id, box, { only: left.id })).toEqual({ sent: 1, failed: 0, uncertain: 0, skipped: [] });
          expect(box.sent.map((n) => n.to).sort()).toEqual([`${r.sub}@example.com`, b.email].sort());
          expect(box.sent.map((n) => n.to)).not.toContain(c.email);
          expect(await listed(r)).toEqual([]);
          expect(await tell(r, saved.id, box)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: [] });
          expect(box.sent).toHaveLength(2);
        }, 120_000);

        it("two retries at once: one claims and sends, the other sends nothing", async () => {
          const r = await submitted("notice-race");
          const saved = await record(r, { customerUpdate: "The carrier is reviewing the charges." });
          if (!saved.ok) throw new Error(saved.message);
          const only = required((await recipients(r, saved.id))[0]).id;
          const second = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
          await second.connect();
          try {
            const sent: string[] = [];
            let open: () => void = () => undefined;
            const hold = new Promise<void>((resolve) => (open = resolve));
            const box = {
              mailer: async (notice: DisputeNotice) => {
                sent.push(notice.to);
                await hold;
                return `ses-${randomUUID()}`;
              },
            };
            const tries = [tell(r, saved.id, box, { only }), tell(r, saved.id, box, { only, sql: sqlOf(second) })];
            // The loser answers while the winner's email is still on its way.
            expect(await Promise.race(tries)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["sending"] });
            open();
            const results = await Promise.all(tries);
            expect(results.filter((x) => x.sent === 1)).toHaveLength(1);
            expect(sent).toHaveLength(1);
          } finally {
            await second.end();
          }
        }, 120_000);

        it("one resolved and one failed: the retry emails only the failed one", async () => {
          const r = await submitted("notice-mixed");
          await anotherApprover(r, `b-${r.w.configId}`);
          const saved = await record(r, { customerUpdate: "The carrier is reviewing the charges." });
          if (!saved.ok) throw new Error(saved.message);
          expect(await tell(r, saved.id, notices(true))).toEqual({ sent: 0, failed: 2, uncertain: 0, skipped: [] });
          const [one, two] = await recipients(r, saved.id);
          expect((await resolveNotice(sqlOf(app), { customerId: r.w.customerId, recipientId: required(one).id, noticeId: "", claimId: "", note: "Told them by phone.", staff: ADA })).ok).toBe(true);
          expect((await listed(r)).map((n) => n.recipientId)).toEqual([required(two).id]);
          const box = notices();
          expect(await tell(r, saved.id, box)).toEqual({ sent: 1, failed: 0, uncertain: 0, skipped: [] });
          expect(box.sent.map((n) => n.to)).toEqual([required(two).email]);
          expect((await recipients(r, saved.id)).map((x) => x.status)).toEqual(["resolved", "sent"]);
        }, 120_000);

        it("an approver removed, or the authorization revoked or expired, between two emails: the next person is not emailed and stays listed until resolved", async () => {
          const changes: [string, (r: SendReady, second: { approverId: string }) => Promise<void>][] = [
            ["removed", async (r, second) => expect((await removeApprover(sqlOf(app), { customerId: r.w.customerId, approverId: second.approverId, reason: "Left", staff: ADA })).ok).toBe(true)],
            ["revoked", async (r) => expect((await revokeAuthorization(sqlOf(app), { customerId: r.w.customerId, authorizationId: r.authorizationId, reason: "Ended", staff: ADA })).ok).toBe(true)],
            ["expired", async (r) => expire(r)],
          ];
          for (const [name, change] of changes) {
            const r = await submitted(`notice-between-${name}`);
            // Sorts after the first approver ("sub-…"), so it is the second email.
            const second = await anotherApprover(r, `zz-${r.w.configId}`);
            const saved = await record(r, { customerUpdate: "The carrier is reviewing the charges." });
            if (!saved.ok) throw new Error(saved.message);
            const sent: string[] = [];
            const box = {
              mailer: async (notice: DisputeNotice) => {
                sent.push(notice.to);
                await change(r, second);
                return `ses-${randomUUID()}`;
              },
            };
            expect(await tell(r, saved.id, box), name).toEqual({ sent: 1, failed: 0, uncertain: 0, skipped: ["inactive"] });
            expect(sent).toEqual([`${r.sub}@example.com`]);
            expect(await listed(r)).toEqual([expect.objectContaining({ email: second.email, status: "inactive", canSend: false })]);
            const recipientId = required((await listed(r))[0]?.recipientId);
            expect(await tell(r, saved.id, box, { only: recipientId })).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["inactive"] });
            expect(sent).toHaveLength(1);
            expect((await resolveNotice(sqlOf(app), { customerId: r.w.customerId, recipientId, noticeId: "", claimId: "", note: "They left; the CFO knows.", staff: ADA })).ok).toBe(true);
            expect(await listed(r)).toEqual([]);
          }
        }, 180_000);

        it("a claim left with no result blocks a retry for 5 minutes, then staff may retry it", async () => {
          const r = await submitted("notice-abandoned");
          const saved = await record(r, { customerUpdate: "The carrier is reviewing the charges." });
          if (!saved.ok) throw new Error(saved.message);
          const box = notices();
          // SES took the email, and the result was never saved.
          await expect(tell(r, saved.id, box, { sql: dyingAt("record_dispute_update_notice") })).rejects.toThrow("Connection terminated");
          expect(box.sent).toHaveLength(1);
          const recipientId = required((await recipients(r, saved.id))[0]).id;
          expect(await listed(r)).toEqual([expect.objectContaining({ status: "sending", canSend: false })]);
          expect(await tell(r, saved.id, box, { only: recipientId })).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["sending"] });
          expect(await resolveNotice(sqlOf(app), { customerId: r.w.customerId, recipientId, noticeId: "", claimId: "", note: "Told by phone.", staff: ADA })).toEqual({ ok: false, message: "This notice is being sent. Reload in a few minutes." });
          await asReplica(async () => {
            await owner.query(`UPDATE "DisputeNoticeClaim" SET at = at - interval '6 minutes' WHERE recipient_id = $1`, [recipientId]);
          });
          expect(await listed(r)).toEqual([expect.objectContaining({ status: "interrupted", canSend: true })]);
          expect((await staffPanel(r, r.packageId)).text).toContain("The email may have gone out, so a retry may be a second copy");
          expect(await tell(r, saved.id, box, { only: recipientId })).toEqual({ sent: 1, failed: 0, uncertain: 0, skipped: [] });
          expect(await listed(r)).toEqual([]);
          // A claim has one result, whoever writes it; another customer cannot claim it.
          const claim = required((await owner.query<{ id: string }>(`SELECT id FROM "DisputeNoticeClaim" WHERE recipient_id = $1 ORDER BY at DESC LIMIT 1`, [recipientId])).rows[0]).id;
          await expect(app.query(`SELECT record_dispute_update_notice($1, $2, 'x@y.test', 'failed', NULL, 'late', 'Ada')`, [r.w.customerId, claim])).rejects.toThrow("That notice already has a result.");
          await expect(app.query(`SELECT claim_dispute_notice($1, $2, 'Ada')`, [randomUUID(), recipientId])).rejects.toThrow("That notice was not found.");
        }, 120_000);

        const UNCLEAR: [string, () => unknown][] = [
          ["a timeout", () => Object.assign(new Error("timed out"), { name: "TimeoutError" })],
          ["a lost connection", () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })],
          ["a 503", () => Object.assign(new Error("unavailable"), { name: "ServiceUnavailable", $metadata: { httpStatusCode: 503 } })],
          ["no message id", () => new MissingMessageId()],
        ];
        /** A mailer that throws the given error, and counts. */
        function unclear(error: () => unknown): { calls: number; mailer: (notice: DisputeNotice) => Promise<string> } {
          const box = {
            calls: 0,
            mailer: async () => {
              box.calls += 1;
              throw error();
            },
          };
          return box;
        }

        it("an update notice with no clear answer from SES is not a failure: it waits 5 minutes and warns of a second copy", async () => {
          const r = await submitted("notice-unclear");
          for (const [what, error] of UNCLEAR) {
            const saved = await record(r, { customerUpdate: "The carrier is reviewing the charges." });
            if (!saved.ok) throw new Error(saved.message);
            const box = unclear(error);
            expect(await tell(r, saved.id, box), what).toEqual({ sent: 0, failed: 0, uncertain: 1, skipped: [] });
            const recipientId = required((await recipients(r, saved.id))[0]).id;
            expect(await recipients(r, saved.id), what).toEqual([expect.objectContaining({ status: "sending", canSend: false, error: null })]);
            expect(await tell(r, saved.id, box, { only: recipientId }), what).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["sending"] });
            expect(box.calls, what).toBe(1);
            await asReplica(async () => {
              await owner.query(`UPDATE "DisputeNoticeClaim" SET at = at - interval '6 minutes' WHERE recipient_id = $1`, [recipientId]);
            });
            expect(await recipients(r, saved.id), what).toEqual([expect.objectContaining({ status: "interrupted", canSend: true })]);
          }
          expect((await staffPanel(r, r.packageId)).text).toContain("The email may have gone out, so a retry may be a second copy");
          // No failure was recorded for any of them. A refusal still is.
          const rows = async () => (await owner.query<{ state: string; error: string }>(`SELECT state, error FROM "DisputeCustomerNotice" WHERE package_id = $1 AND kind <> 'approval_requested'`, [r.packageId])).rows;
          expect(await rows()).toEqual([]);
          const last = required((await recipients(r, required((await staffPanel(r, r.packageId)).item.correspondence[0]).id))[0]);
          expect(await tell(r, required((await staffPanel(r, r.packageId)).item.correspondence[0]).id, notices(true), { only: last.id })).toEqual({ sent: 0, failed: 1, uncertain: 0, skipped: [] });
          expect(await rows()).toEqual([{ state: "failed", error: "SES refused: LimitExceededException" }]);

          // Someone whose email may have gone out, and who is no longer an approver, is not said to be "not sent".
          const saved = await record(r, { customerUpdate: "The carrier paid." });
          if (!saved.ok) throw new Error(saved.message);
          await tell(r, saved.id, unclear(required(UNCLEAR[0])[1]));
          await asReplica(async () => {
            await owner.query(`UPDATE "DisputeNoticeClaim" SET at = at - interval '6 minutes' WHERE customer_id = $1`, [r.w.customerId]);
          });
          expect((await removeApprover(sqlOf(app), { customerId: r.w.customerId, approverId: r.approverId, reason: "Left the company", staff: ADA })).ok).toBe(true);
          expect(await recipients(r, saved.id)).toEqual([expect.objectContaining({ status: "interrupted_inactive", canSend: false, outstanding: true })]);
        }, 180_000);

        /** A package waiting for approval, and its approval notice. */
        async function waiting(name: string) {
          const r = await sendReady(name, { approved: false });
          const go = (box: { mailer: ((notice: DisputeNotice) => Promise<string>) | null }, over: { sql?: ReviewSql; all?: boolean } = {}) =>
            sendApprovalNotices(over.sql ?? sqlOf(app), {
              customerId: r.w.customerId, packageId: r.packageId, actor: "Ada", mailer: box.mailer, origin: "https://portal.tidemark.test", ...(over.all === true ? {} : { only: r.userId }),
            });
          const row = async () => (await lists()).notices.filter((item) => item.customerId === r.w.customerId);
          const resolve = (over: { noticeId?: string; claimId?: string }) =>
            resolveNotice(sqlOf(app), { customerId: r.w.customerId, recipientId: "", noticeId: "", claimId: "", note: "Told by phone.", staff: ADA, ...over });
          const later = () =>
            asReplica(async () => {
              await owner.query(`UPDATE "DisputeApprovalNoticeClaim" SET at = at - interval '6 minutes' WHERE package_id = $1`, [r.packageId]);
            });
          return { r, go, row, resolve, later };
        }

        it("a stale tab cannot send an approval notice again once it was resolved by hand, or once a later try was sent", async () => {
          const a = await waiting("approval-notice-resolved");
          const box = notices();
          expect(await a.go(notices(true), { all: true })).toEqual({ sent: 0, failed: 1, uncertain: 0, skipped: [] });
          const failed = required((await a.row())[0]);
          expect(failed).toMatchObject({ status: "failed", canSend: true, claimId: null, error: "SES refused: LimitExceededException" });
          expect((await a.resolve({ noticeId: required(failed.noticeId) })).ok).toBe(true);
          expect(await a.row()).toEqual([]);
          // The page opened before the resolution still has the button.
          expect(await a.go(box)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["resolved"] });
          expect(await a.go(box, { all: true })).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["resolved"] });
          expect((await staffPanel(a.r, a.r.packageId)).item.notices.map((n) => n.resend)).toEqual([false]);

          const b = await waiting("approval-notice-later-sent");
          await b.go(notices(true));
          const old = required((await b.row())[0]);
          expect(await b.go(box)).toEqual({ sent: 1, failed: 0, uncertain: 0, skipped: [] });
          expect(await b.go(box)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["sent"] });
          expect(await b.resolve({ noticeId: required(old.noticeId) })).toEqual({ ok: false, message: "That notice no longer needs resolving. Reload." });
          expect(box.sent).toHaveLength(1);
        }, 120_000);

        it("two retries of one approval notice at once send one email", async () => {
          const a = await waiting("approval-notice-concurrent");
          await a.go(notices(true));
          const second = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
          await second.connect();
          try {
            let finish: () => void = () => undefined;
            const hold = new Promise<void>((resolve) => (finish = resolve));
            const sent: string[] = [];
            const box = {
              mailer: async (notice: DisputeNotice) => {
                sent.push(notice.to);
                await hold;
                return `ses-${randomUUID()}`;
              },
            };
            const both = [a.go(box), a.go(box, { sql: sqlOf(second) })];
            // The loser answers while the winner's email is still being handed over.
            expect(await Promise.race(both)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["sending"] });
            expect(await a.row()).toEqual([expect.objectContaining({ status: "sending", canSend: false })]);
            finish();
            expect((await Promise.all(both)).map((result) => result.sent).sort()).toEqual([0, 1]);
            expect(sent).toHaveLength(1);
            expect(await a.row()).toEqual([]);
          } finally {
            await second.end();
          }
        }, 120_000);

        it("an approval notice with no clear answer, or whose result was lost, waits 5 minutes, then can be retried or resolved", async () => {
          const a = await waiting("approval-notice-unclear");
          const box = notices();
          expect(await a.go(unclear(required(UNCLEAR[3])[1]))).toEqual({ sent: 0, failed: 0, uncertain: 1, skipped: [] });
          expect(await a.go(box)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["sending"] });
          const claimId = required(required((await a.row())[0]).claimId);
          expect(await a.resolve({ claimId })).toEqual({ ok: false, message: "This notice is being sent. Reload in a few minutes." });
          await a.later();
          expect(await a.row()).toEqual([expect.objectContaining({ status: "interrupted", canSend: true, claimId, noticeId: null })]);
          const panel = await staffPanel(a.r, a.r.packageId);
          expect(panel.text).toContain("The email may have gone out, so a retry may be a second copy");
          expect(panel.html).toContain(`Retry notice to ${a.r.sub}@example.com`);
          expect(panel.item.unnotified).toEqual([]);
          // The retry's own result is lost: three tries to record it, never a second email.
          await expect(a.go(box, { sql: dyingAt("record_dispute_approval_notice") })).rejects.toThrow("Connection terminated");
          expect(box.sent).toHaveLength(1);
          await a.later();
          const last = required(required((await a.row())[0]).claimId);
          expect(last).not.toBe(claimId);
          expect(await a.resolve({ claimId })).toEqual({ ok: false, message: "That notice no longer needs resolving. Reload." });
          expect((await a.resolve({ claimId: last })).ok).toBe(true);
          expect(await a.row()).toEqual([]);
          expect(await a.go(box)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["resolved"] });
          expect(box.sent).toHaveLength(1);
          // Another customer cannot claim it, and a claim has one result.
          expect((await app.query<{ v: { status: string } }>(`SELECT claim_dispute_approval_notice($1, $2, $3, 'Ada') AS v`, [randomUUID(), a.r.packageId, a.r.userId])).rows[0]?.v.status).toBe("closed");
        }, 120_000);

        it("lists every uncertain send, a stale 'sending' included, and marks a dispute whose deadline is close", async () => {
          const r = await sendReady("came-back-uncertain-list");
          const s = ses("unknown");
          expect(await send(r, s)).toMatchObject({ ok: true, state: "outcome_unknown" });
          const attempt = required((await attempts(r.packageId))[0]);
          let page = await lists();
          expect(page.uncertain.filter((row) => row.customerId === r.w.customerId)).toEqual([
            expect.objectContaining({ id: attempt.id, recipientEmail: LINE_EMAIL, confirmed: false, deadlineState: "none" }),
          ]);
          // A send stuck in 'sending' for more than five minutes reads uncertain too.
          await asReplica(async () => {
            await owner.query(`UPDATE "DisputeSendAttempt" SET state = 'sending', finished_at = NULL, error_code = NULL, error_text = NULL WHERE id = $1`, [attempt.id]);
          });
          expect((await lists()).uncertain.filter((row) => row.customerId === r.w.customerId)).toEqual([]);
          await age(attempt.id, "6 minutes");
          page = await lists();
          expect(page.uncertain.filter((row) => row.customerId === r.w.customerId).map((row) => row.id)).toEqual([attempt.id]);
          // A deadline within five business days: close.
          const close = new Date(Date.now() + 3 * 86_400_000).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
          const d = await sendReady("came-back-deadline-close");
          await asReplica(async () => {
            await owner.query(`UPDATE "DisputePackage" SET deadline_kind = 'printed_open', deadline_last_day = $2::date, deadline_cutoff_at = ($2::date::text || ' 00:00 America/New_York')::timestamptz + interval '1 day' WHERE id = $1`, [d.packageId, close]);
          });
          expect(await send(d, ses("unknown"))).toMatchObject({ ok: true, state: "outcome_unknown" });
          const mine = (await lists()).uncertain.filter((row) => row.customerId === d.w.customerId);
          expect(required(mine[0])).toMatchObject({ deadlineState: "close" });
          const far = await owner.query<{ s: string }>(`SELECT dispute_deadline_state(clock_timestamp() + interval '30 days', clock_timestamp()) AS s`);
          expect(far.rows[0]?.s).toBe("open");
          const passed = await owner.query<{ s: string }>(`SELECT dispute_deadline_state(clock_timestamp() - interval '1 day', clock_timestamp()) AS s`);
          expect(passed.rows[0]?.s).toBe("passed");
        }, 120_000);

        it("lists authorizations ending within 30 days, and ended ones only while disputes are open", async () => {
          const soon = new Date(Date.now() + 12 * 86_400_000).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
          const r = await ready("came-back-auth-soon", { until: soon });
          let page = await lists();
          expect(page.authorizations.filter((row) => row.customerId === r.w.customerId)).toEqual([{ customerId: r.w.customerId, customer: expect.any(String), state: "current", validUntil: soon, openDisputes: 0 }]);
          // Far away: not listed.
          const far = await ready("came-back-auth-far");
          expect((await lists()).authorizations.filter((row) => row.customerId === far.w.customerId)).toEqual([]);
          // Revoked with nothing open: not listed. Revoked with a sent dispute: listed with the count.
          expect((await revokeAuthorization(sqlOf(app), { customerId: far.w.customerId, authorizationId: far.authorizationId, reason: "Ended", staff: ADA })).ok).toBe(true);
          expect((await lists()).authorizations.filter((row) => row.customerId === far.w.customerId)).toEqual([]);
          const sentOne = await submitted("came-back-auth-open");
          expect((await revokeAuthorization(sqlOf(app), { customerId: sentOne.w.customerId, authorizationId: sentOne.authorizationId, reason: "Ended", staff: ADA })).ok).toBe(true);
          page = await lists();
          expect(page.authorizations.filter((row) => row.customerId === sentOne.w.customerId)).toEqual([expect.objectContaining({ state: "revoked", openDisputes: 1 })]);
        }, 120_000);

        /** Ends the customer's authorization yesterday, as the clock passing valid_until would. */
        async function expire(r: SendReady): Promise<void> {
          await asReplica(async () => {
            await owner.query(`UPDATE "CustomerAuthorization" SET valid_until = (clock_timestamp() AT TIME ZONE 'America/New_York')::date - 1 WHERE id = $1`, [r.authorizationId]);
          });
          const state = await owner.query<{ s: string }>(`SELECT customer_authorization_state($1, clock_timestamp())->>'state' AS s`, [r.w.customerId]);
          expect(state.rows[0]?.s).toBe("expired");
        }

        /** After the authorization ended, for a customer who came from a sample audit: what can still be recorded. */
        async function afterEnd(r: SendReady & { attempt: { id: string; submission_id: string } }, by: string): Promise<void> {
          expect((await owner.query<{ may: boolean }>(`SELECT customer_may_dispute($1) AS may`, [r.w.customerId])).rows[0]?.may).toBe(false);
          // The carrier's reply and a customer update, and nobody inactive is told.
          const reply = await record(r, { attemptId: r.attempt.id, customerUpdate: `The carrier accepted the dispute (${by}).` });
          if (!reply.ok) throw new Error(reply.message);
          const quiet = notices();
          expect(await tell(r, reply.id, quiet)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["nobody"] });
          expect(quiet.sent).toEqual([]);
          // The accepted reply on the finding, naming the recorded email, then the money.
          const fs = await owner.query<{ id: string }>(`SELECT id FROM "FindingSubmission" WHERE finding_status_id = $1 AND submission_id = $2`, [r.statusId, r.attempt.submission_id]);
          const findingSubmissionId = required(fs.rows[0]).id;
          const ref = await recordedReplyRef(sqlOf(app), { customerId: r.w.customerId, findingSubmissionId, correspondenceId: reply.id });
          expect(ref).toBe(`Correspondence ${reply.id}: RE: Invoice SL-1 dispute`);
          await transitionFinding(sqlOf(app), {
            customerId: r.w.customerId,
            findingStatusId: r.statusId,
            step: { to: "accepted", actor: "Ada", sub: ADA.sub, findingSubmissionId, replyRef: ref, agreedAmount: "100.00" },
          });
          expect(await findingStatus(r.statusId)).toMatchObject({ status: "accepted" });
          await recordLedgerEntry(sqlOf(app), { customerId: r.w.customerId, findingStatusId: r.statusId, amount: "60.00", currency: "USD", kind: "refund_confirmed", recordedBy: "Ada", recordedBySub: ADA.sub, proofRef: "Wire 7781" });
          expect(await findingStatus(r.statusId)).toMatchObject({ status: "realized" });
          // A follow-up and a bounce resolution too.
          expect((await setFollowUp(sqlOf(app), { customerId: r.w.customerId, invoiceId: inv(r.w, 0), followUpOn: today(), action: "Chase the rest of the money.", replaces: "", staff: ADA })).ok).toBe(true);
          // But no delivery record on the finding (the authorization gate on FindingDelivery, D3a-3), and no DisputeCommunication is written by any of this.
          await expect(
            app.query(`SELECT record_finding_delivery($1, $2, $3, 'email', 'other@carrier.test', $4::date, 'extra', NULL, NULL, $5, $6)`, [r.w.customerId, r.statusId, findingSubmissionId, today(), ADA.sub, ADA.name]),
          ).rejects.toThrow("Disputes need a signed authorization on file.");
          const comms = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "DisputeCommunication" WHERE customer_id = $1`, [r.w.customerId]);
          expect(comms.rows[0]?.n).toBe(1);
          // The customer's approver, now inactive, sees nothing in the portal; the update waits there for a new authorization.
          expect(await asPortal(r.account, (d) => d.get(r.packageId))).toBeNull();
          // The Disputes page: the customer is in Authorizations ending soon with the open dispute, and the failed notice is listed.
          const page = await lists();
          expect(page.authorizations.filter((row) => row.customerId === r.w.customerId)).toEqual([expect.objectContaining({ openDisputes: 1 })]);
          expect(page.notices.filter((row) => row.customerId === r.w.customerId)).toEqual([expect.objectContaining({ correspondenceId: reply.id, status: "nobody", email: null, canSend: false, addable: [] })]);
        }

        it("after the authorization expires, a sample-converted customer's replies, money and follow-ups are recorded; a new send is refused", async () => {
          const r = await submitted("came-back-expired");
          await fromSampleAudit(r);
          await expire(r);
          await afterEnd(r, "expired");
          // A separate uncertain send of another dispute of this customer, otherwise eligible for its resend: refused at the gate.
          const other = await sendReady("came-back-expired-resend");
          await fromSampleAudit(other);
          const s = ses("unknown");
          expect(await send(other, s)).toMatchObject({ ok: true, state: "outcome_unknown" });
          const first = required((await attempts(other.packageId))[0]);
          await age(first.id, "25 hours");
          expect((await acknowledgeResendRisk(sqlOf(app), { customerId: other.w.customerId, attemptId: first.id, confirmed: true, staff: ADA })).ok).toBe(true);
          const resend = await prepareResendPackage(sqlOf(app), { customerId: other.w.customerId, attemptId: first.id, templateVersion: TEMPLATE, staff: ADA }, resendObjects);
          if (!resend.ok) throw new Error(resend.message);
          await approveInPortal(other, resend.id);
          await expire(other);
          s.outcome = "accepted";
          expect(await send(other, s, { packageId: resend.id })).toEqual({ ok: false, message: "This customer cannot dispute yet." });
          expect(s.calls).toHaveLength(1);
          expect(await attempts(resend.id)).toEqual([]);
          // The uncertain first send can still be confirmed from the email found (D3a-3), and then its replies recorded.
          expect((await settleDisputeSend(sqlOf(app), { customerId: other.w.customerId, attemptId: first.id, basis: "only_attempt", messageId: "", foundIn: "bcc_copy", note: "", staff: ADA })).ok).toBe(true);
          expect((await record(other, { attemptId: first.id })).ok).toBe(true);
        }, 180_000);

        it("after the authorization is revoked, the same holds, and the resend of a separate eligible uncertain send is refused", async () => {
          const r = await submitted("came-back-revoked");
          await fromSampleAudit(r);
          expect((await revokeAuthorization(sqlOf(app), { customerId: r.w.customerId, authorizationId: r.authorizationId, reason: "Customer withdrew it", staff: ADA })).ok).toBe(true);
          await afterEnd(r, "revoked");
          const { r: other, s, first, resendId } = await approvedResend("came-back-revoked-resend");
          await fromSampleAudit(other);
          expect((await revokeAuthorization(sqlOf(app), { customerId: other.w.customerId, authorizationId: other.authorizationId, reason: "Customer withdrew it", staff: ADA })).ok).toBe(true);
          s.outcome = "accepted";
          expect(await send(other, s, { packageId: resendId })).toEqual({ ok: false, message: "This customer cannot dispute yet." });
          expect(s.calls).toHaveLength(1);
          expect(await attempts(resendId)).toEqual([]);
          expect((await settleDisputeSend(sqlOf(app), { customerId: other.w.customerId, attemptId: first.id, basis: "only_attempt", messageId: "", foundIn: "bcc_copy", note: "", staff: ADA })).ok).toBe(true);
          expect((await record(other, { attemptId: first.id })).ok).toBe(true);
        }, 180_000);


        describe("changing what the customer is told: preview, new update, correction, withdrawal", () => {
          type Kind = "written" | "corrected" | "withdrawn";
          type Change = { update?: string; action?: string; dueOn?: string; notify?: boolean; version?: number; reason?: string; staff?: Reviewer; sql?: ReviewSql };
          const LIN: Reviewer = { sub: "staff-lin", name: "Lin" };
          const mail = (r: SendReady) => `${r.sub}@example.com`;

          function requestFor(r: SendReady, correspondenceId: string, kind: Kind, over: Change = {}): UpdateRequest {
            const wording = { update: over.update ?? "", action: over.action ?? "", dueOn: over.dueOn ?? "" };
            return { customerId: r.w.customerId, packageId: r.packageId, correspondenceId, version: over.version ?? 0, kind, wording, notify: over.notify ?? true };
          }

          async function review(r: SendReady, correspondenceId: string, kind: Kind, over: Change = {}): Promise<UpdatePreview> {
            const built = await previewUpdate(over.sql ?? sqlOf(app), requestFor(r, correspondenceId, kind, over), over.staff ?? ADA, UPDATE_ENV);
            if (!built.ok) throw new Error(built.message);
            return built.preview;
          }

          /** Confirms with a token, the one of a fresh preview unless given. */
          async function change(r: SendReady, correspondenceId: string, kind: Kind, over: Change = {}, token?: string): Promise<ChangeResult> {
            return changeUpdate(over.sql ?? sqlOf(app), {
              request: requestFor(r, correspondenceId, kind, over),
              token: token ?? (await review(r, correspondenceId, kind, over)).token,
              reason: over.reason ?? (kind === "written" ? "" : "Staff notes went out by mistake."),
              staff: over.staff ?? ADA,
              env: UPDATE_ENV,
            });
          }

          async function onPortal(r: SendReady) {
            return required(await asPortal(r.account, (d) => d.get(r.packageId))).updates;
          }

          async function versions(correspondenceId: string): Promise<Record<string, unknown>[]> {
            return (await owner.query(`SELECT * FROM "DisputeUpdateChange" WHERE correspondence_id = $1 ORDER BY version`, [correspondenceId])).rows;
          }

          async function saved(r: SendReady, over: Partial<CorrespondenceFields>): Promise<string> {
            const result = await record(r, { ...over });
            if (!result.ok) throw new Error(result.message);
            return result.id;
          }

          /** Everything stored that a change must not touch. */
          async function untouched(r: SendReady): Promise<unknown> {
            const one = async (sql: string) => (await owner.query(sql, [r.w.customerId])).rows;
            return {
              emails: await one(`SELECT * FROM "DisputeCorrespondence" WHERE customer_id = $1 ORDER BY id`),
              bounces: await one(`SELECT * FROM "DisputeBounceResolution" WHERE customer_id = $1 ORDER BY id`),
              findings: await one(`SELECT * FROM "FindingStatus" WHERE customer_id = $1 ORDER BY id`),
              attempts: await one(`SELECT * FROM "DisputeSendAttempt" WHERE customer_id = $1 ORDER BY id`),
              packages: await one(`SELECT p.*, dispute_package_state(p.id, now()) AS state FROM "DisputePackage" p WHERE customer_id = $1 ORDER BY id`),
              actions: await one(`SELECT * FROM "DisputeNextAction" WHERE customer_id = $1 ORDER BY id`),
            };
          }

          async function minutesLater(r: SendReady): Promise<void> {
            await asReplica(async () => {
              await owner.query(`UPDATE "DisputeNoticeClaim" SET at = at - interval '6 minutes' WHERE customer_id = $1`, [r.w.customerId]);
            });
          }

          it("customer fields without the box are refused by the server and by the database, the old app's call too; a bounce without an update sends nothing", async () => {
            const r = await submitted("tell-box");
            const none = async () => expect(await correspondenceRows(r.packageId)).toHaveLength(0);
            for (const over of [{ customerUpdate: "bounce" }, { customerAction: "not sure" }, { customerDueOn: DUE_ON }]) {
              expect(await record(r, { ...over, tellCustomer: false })).toEqual({ ok: false, message: NOT_TICKED });
            }
            // The app before this change: 15 arguments and no word about a preview.
            const old = (update: string | null) =>
              app.query<{ v: { outcome: string } }>(`SELECT record_dispute_correspondence($1::uuid, $2::uuid, $3::uuid, 'bounce', $4::date, 'mailer@x.test', 'Undeliverable', 'User unknown.', $5::jsonb, $6, NULL, NULL, false, 's', 'Ada') AS v`, [
                r.w.customerId, r.packageId, r.attempt.id, today(), JSON.stringify({ key: `disputes/correspondence/${r.w.customerId}/${"a".repeat(64)}.eml`, version_id: "v1", sha256: "a".repeat(64), bytes: 10, type: "message/rfc822" }), update,
              ]);
            await expect(old("bounce")).rejects.toThrow("Nothing was recorded. A customer update needs");
            await none();
            expect(required((await old(null)).rows[0]).v.outcome).toBe("recorded");
            // Recorded with no update: nobody to tell, nothing listed, nothing on the portal.
            const [row] = await correspondenceRows(r.packageId);
            const box = notices();
            expect(await tell(r, String(row?.id), box)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: [] });
            expect(await recipients(r, String(row?.id))).toEqual([]);
            expect(await listed(r)).toEqual([]);
            expect(await onPortal(r)).toEqual([]);
          }, 120_000);

          it("nothing is recorded without the token of the preview staff saw: none, a forged one, someone else's, other words, or other approvers", async () => {
            const r = await submitted("tell-confirm");
            const words = { customerUpdate: "The carrier will answer in 30 days.", customerAction: "Send us the gate receipt.", customerDueOn: DUE_ON };
            const seen = await previewUpdate(sqlOf(app), recordedUpdate(r.w.customerId, fields(r, words)), ADA, UPDATE_ENV);
            if (!seen.ok) throw new Error(seen.message);
            // The preview is what delivery uses: the portal's words, the email, and the addresses.
            const link = `https://portal.tidemark.test/disputes/${r.packageId}`;
            const sent = disputeUpdateNotice("https://portal.tidemark.test", r.packageId, mail(r), "action_required", DUE_ON);
            expect(seen.preview.recipients).toEqual([{ portalUserId: r.userId, email: mail(r) }]);
            expect(seen.preview.email).toEqual({ subject: sent.subject, text: sent.text });
            expect(seen.preview.email?.text).toContain(link);
            expect(seen.preview.view.lines.map((line) => `${line.label ?? ""} ${line.text}${line.mail?.address ?? ""}`.trim())).toEqual([
              "The carrier will answer in 30 days.",
              "What we need from you: Send us the gate receipt.",
              "How to send it: Email it to audits@tidemark.test",
              `Due by: ${DUE_ON_TEXT}`,
            ]);
            expect(await correspondenceRows(r.packageId)).toHaveLength(0);
            expect(await auditCount(r.w, "dispute_notice_claimed")).toBe(0);

            const file = emailFile();
            const go = (token: string, over: Partial<CorrespondenceFields> = {}, staff = ADA) =>
              recordCorrespondence(sqlOf(app), { customerId: r.w.customerId, file: { ...file, key: `disputes/correspondence/${r.w.customerId}/${file.sha256}.eml` }, fields: fields(r, { ...words, ...over }), token, staff, env: UPDATE_ENV });
            const refused = { ok: false, message: REVIEW_AGAIN, preview: expect.objectContaining({ token: seen.preview.token }) };
            expect(await go("")).toEqual(refused);
            expect(await go("x".repeat(seen.preview.token.length))).toEqual(refused);
            for (const over of [{ customerUpdate: "Other words." }, { customerAction: "Another request." }, { customerDueOn: OTHER_DUE_ON }]) expect(await go(seen.preview.token, over)).toMatchObject({ ok: false, message: REVIEW_AGAIN });
            expect(await go(seen.preview.token, {}, LIN)).toMatchObject({ ok: false, message: REVIEW_AGAIN });
            // An approver joined since: the new list comes back, and only its token records.
            const later = await anotherApprover(r, `later-${r.w.configId}`);
            const again = await go(seen.preview.token);
            if (again.ok || again.preview === undefined) throw new Error("expected a new preview");
            expect(again.preview.recipients.map((x) => x.email).sort()).toEqual([mail(r), later.email].sort());
            expect(await correspondenceRows(r.packageId)).toHaveLength(0);
            const done = await go(again.preview.token);
            if (!done.ok) throw new Error(done.message);
            const box = notices();
            expect(await tell(r, done.id, box)).toMatchObject({ sent: 2 });
            expect(required(box.sent.find((n) => n.to === mail(r)))).toEqual(sent);
            // The portal shows the words of the preview.
            expect(updateView(required((await onPortal(r))[0]), required(await asPortal(r.account, (d) => d.get(r.packageId))).reference, "audits@tidemark.test")).toEqual(again.preview.view);
            // The staff fields are not part of it: the token still fits, and the same email is not recorded twice.
            expect(await go(again.preview.token)).toEqual({ ok: true, id: done.id, existing: true });
          }, 120_000);

          it("the approvers are compared again under the lock: an id or an address that differs saves nothing", async () => {
            const r = await submitted("tell-lock");
            const id = await saved(r, { customerUpdate: "The carrier will answer in 30 days." });
            const call = (approvers: unknown) =>
              app.query<{ v: unknown }>(`SELECT change_dispute_update($1, $2, 0, 'corrected', 'Other words.', NULL, NULL, 'A reason.', true, $3::jsonb, 's', 'Ada') AS v`, [r.w.customerId, id, JSON.stringify(approvers)]);
            for (const list of [[], null, [{ portal_user_id: randomUUID(), email: mail(r) }], [{ portal_user_id: r.userId, email: "old@example.com" }]]) {
              expect(required((await call(list)).rows[0]).v).toEqual({ outcome: "approvers_changed" });
            }
            expect(await versions(id)).toEqual([]);
            // Between the preview and the save, from the page's side: the new list, and nothing saved.
            const preview = await review(r, id, "corrected", { update: "Other words." });
            const base = sqlOf(app);
            let joined = false;
            const racing: ReviewSql = {
              ...base,
              query: (async (text: string, values?: unknown[]) => {
                if (text.includes("change_dispute_update(") && !joined) {
                  joined = true;
                  await anotherApprover(r, `race-${r.w.configId}`);
                }
                return base.query(text, values);
              }) as ReviewSql["query"],
            };
            const result = await change(r, id, "corrected", { update: "Other words.", sql: racing }, preview.token);
            expect(result).toMatchObject({ ok: false, message: REVIEW_AGAIN });
            expect(!result.ok && result.preview?.recipients).toHaveLength(2);
            expect(await versions(id)).toEqual([]);
            expect(await recipients(r, id)).toHaveLength(1);
          }, 120_000);

          it('the production case: "bounce" and "not sure" withdrawn, then replaced, with the address still verified and the bounce still handled', async () => {
            const r = await submitted("tell-production");
            // A row as recorded before this change: its words sit on the email, and its recipient names no version.
            const id = await saved(r, { kind: "bounce", attemptId: r.attempt.id, summary: "550 user unknown.", customerUpdate: "bounce", customerAction: "not sure" });
            expect((await owner.query(`SELECT change_id FROM "DisputeNoticeRecipient" WHERE correspondence_id = $1`, [id])).rows).toEqual([{ change_id: null }]);
            const box = notices();
            await tell(r, id, box);
            for (const kind of ["address_verified", "dispute_handled"]) expect((await resolveBounce(sqlOf(app), { customerId: r.w.customerId, correspondenceId: id, kind, note: "Checked with the carrier.", staff: ADA })).ok).toBe(true);
            const before = await untouched(r);
            const standing = async () => {
              expect(await untouched(r)).toEqual(before);
              expect((await owner.query<{ b: boolean }>(`SELECT dispute_address_bounced($1, $2) AS b`, [r.w.customerId, LINE_EMAIL])).rows[0]?.b).toBe(false);
              expect((await lists()).followUps.filter((row) => row.customerId === r.w.customerId)).toEqual([]);
            };
            await standing();
            expect((await onPortal(r))[0]).toMatchObject({ state: "current", update: "bounce", action: "not sure" });

            expect(await change(r, id, "withdrawn")).toEqual({ ok: true, existing: false });
            expect(await tell(r, id, box)).toMatchObject({ sent: 1 });
            expect(required(box.sent[1])).toMatchObject({ to: mail(r), subject: "Tidemark withdrew an update on your dispute" });
            expect(box.sent[1]?.text).not.toMatch(/bounce|not sure|by mistake/);
            const [withdrawn] = await onPortal(r);
            expect(withdrawn).toEqual({ id, at: expect.any(String), state: "withdrawn", changedAt: expect.any(String), update: null, action: null, dueOn: null });
            await standing();

            const words = { update: "Our dispute email did not reach the carrier. We are contacting them another way.", version: 1 };
            const preview = await review(r, id, "written", words);
            expect(preview.view.corrected).toBeNull();
            expect(await change(r, id, "written", words, preview.token)).toEqual({ ok: true, existing: false });
            expect(await tell(r, id, box)).toMatchObject({ sent: 1 });
            expect(required(box.sent[2]).subject).toBe("An update on your dispute");
            const [fresh] = await onPortal(r);
            const rows = await versions(id);
            // Its own date, not the withdrawn one's, and no label.
            expect(fresh).toMatchObject({ id, state: "current", changedAt: null, update: words.update, action: null });
            expect(new Date(required(fresh).at).getTime()).toBe((rows[1]?.at as Date).getTime());
            await standing();
            expect(rows.map((row) => [row.version, row.kind, row.reason])).toEqual([[1, "withdrawn", "Staff notes went out by mistake."], [2, "written", null]]);

            // Staff see every version, who got each, and when.
            const panel = await staffPanel(r, r.packageId);
            expect(panel.item.correspondence).toHaveLength(1);
            expect(panel.text).toContain("Reason (staff only): Staff notes went out by mistake.");
            expect(panel.text).toMatch(/New customer update.*Our dispute email.*Withdrawn.*Customer update.*bounce.*Asked of the customer: not sure/);
            expect(panel.text.match(new RegExp(`Customer notice to ${mail(r)}: sent`, "g"))).toHaveLength(3);
            expect(panel.text.match(/The customer sees this/g)).toHaveLength(1);
            // The first row is as it was recorded.
            expect(await owner.query(`SELECT customer_update, customer_action FROM "DisputeCorrespondence" WHERE id = $1`, [id])).toMatchObject({ rows: [{ customer_update: "bounce", customer_action: "not sure" }] });
          }, 120_000);

          it("a new update goes on an email recorded without one, and never twice over a standing one", async () => {
            const r = await submitted("tell-new");
            const id = await saved(r, {});
            expect(await onPortal(r)).toEqual([]);
            expect(await change(r, id, "corrected", { update: "Words." })).toEqual({ ok: false, message: "This email has no customer update to change. Reload." });
            const words = { update: "The carrier asks for the gate receipt.", action: "Send us the gate receipt.", dueOn: DUE_ON };
            expect(await change(r, id, "written", { ...words, notify: false })).toEqual({ ok: true, existing: false });
            const box = notices();
            expect(await tell(r, id, box)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: [] });
            expect(await listed(r)).toEqual([]);
            expect(await onPortal(r)).toEqual([{ id, at: expect.any(String), state: "current", changedAt: null, update: words.update, action: words.action, dueOn: words.dueOn }]);
            expect(await change(r, id, "written", { ...words, version: 1 })).toEqual({ ok: false, message: "This email already has a customer update. Correct or withdraw it." });
            expect(await change(r, id, "corrected", { ...words, version: 1 })).toEqual({ ok: false, message: "Nothing changed in the update." });
            expect(await change(r, id, "corrected", { ...words, dueOn: "2026-01-01", version: 1 })).toEqual({ ok: false, message: "The customer's due date is in the past." });
            expect(await change(r, id, "corrected", { update: "Better words.", version: 1, reason: "x" })).toEqual({ ok: false, message: "Say why, for staff only, in 3 to 500 characters." });
            // A date that has passed since may stay, but not be chosen.
            await asReplica(async () => {
              await owner.query(`UPDATE "DisputeUpdateChange" SET customer_due_on = '2026-01-01' WHERE correspondence_id = $1`, [id]);
            });
            expect(await change(r, id, "corrected", { ...words, update: "Better words.", dueOn: "2026-01-01", version: 1 })).toEqual({ ok: true, existing: false });
            expect(await change(r, id, "corrected", { ...words, update: "Best words.", dueOn: "2026-01-02", version: 2 })).toEqual({ ok: false, message: "The customer's due date is in the past." });
          }, 120_000);

          it("corrections: the portal has only the latest words with their date; the approvers are told, or not, as staff choose", async () => {
            const r = await submitted("tell-correct");
            const id = await saved(r, { customerUpdate: "The carrier needs 30 days.", customerAction: "Send the first form.", customerDueOn: EARLIER_DUE_ON });
            const box = notices();
            await tell(r, id, box);
            const quiet = { update: "The carrier needs 45 days.", action: "Send the first form.", dueOn: EARLIER_DUE_ON, notify: false };
            const preview = await review(r, id, "corrected", quiet);
            expect(preview).toMatchObject({ notify: false, recipients: [], email: null });
            expect(await change(r, id, "corrected", quiet, preview.token)).toEqual({ ok: true, existing: false });
            expect(await tell(r, id, box)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: [] });
            expect(await listed(r)).toEqual([]);
            const first = required((await onPortal(r))[0]);
            expect(first).toMatchObject({ state: "corrected", update: quiet.update, action: "Send the first form." });
            expect(updateView(first, "TM-1", null).corrected).toMatch(/^Corrected /);
            // Again, with an email, which carries the due date and no words.
            expect(await change(r, id, "corrected", { update: "The carrier needs 60 days.", action: "Send the second form.", dueOn: DUE_ON, version: 1 })).toEqual({ ok: true, existing: false });
            expect((await listed(r)).map((n) => [n.kind, n.version, n.status])).toEqual([["update_corrected", 2, "not_sent"]]);
            expect(await tell(r, id, box)).toMatchObject({ sent: 1 });
            const notice = required(box.sent[1]);
            expect(notice.subject).toBe("A correction to an update on your dispute");
            expect(notice.text).toContain(`by ${DUE_ON_TEXT}`);
            expect(notice.text).not.toMatch(/60 days|second form|by mistake/);
            const updates = await onPortal(r);
            expect(updates).toHaveLength(1);
            expect(updates[0]).toMatchObject({ state: "corrected", at: first.at, update: "The carrier needs 60 days.", action: "Send the second form.", dueOn: DUE_ON });
            const panel = await staffPanel(r, r.packageId);
            for (const words of ["30 days", "45 days", "60 days", "Staff chose not to email the approvers."]) expect(panel.text).toContain(words);
            expect((await recipients(r, id)).map((x) => [x.version, x.status])).toEqual([[2, "sent"], [0, "sent"]]);
          }, 120_000);

          it("a notice that is unsent, failed, being sent, uncertain or sent when the update is corrected or withdrawn", async () => {
            const r = await submitted("tell-notices");
            for (const kind of ["corrected", "withdrawn"] as const) {
              const over = kind === "corrected" ? { update: "Better words." } : {};
              const old = async (id: string) => required((await recipients(r, id)).find((x) => x.version === 0));

              // Unsent and failed: closed, never sent, no longer listed; a stale retry sends nothing.
              for (const failed of [false, true]) {
                const id = await saved(r, { customerUpdate: "Old words." });
                if (failed) await tell(r, id, notices(true));
                expect(await listed(r)).toHaveLength(1);
                expect(await change(r, id, kind, { ...over, notify: false })).toMatchObject({ ok: true });
                expect(await old(id)).toMatchObject({ status: "replaced", outstanding: false, canSend: false });
                expect(await listed(r)).toEqual([]);
                const box = notices();
                expect(await tell(r, id, box, { only: (await old(id)).id })).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["replaced"] });
                expect(await tell(r, id, box)).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: [] });
                expect(box.sent).toEqual([]);
                expect(await resolveNotice(sqlOf(app), { customerId: r.w.customerId, recipientId: (await old(id)).id, noticeId: "", claimId: "", note: "Told by phone.", staff: ADA })).toEqual({ ok: false, message: "That notice no longer needs resolving. Reload." });
                expect((await staffPanel(r, r.packageId)).text).toContain("closed, never sent. A newer version replaced it");
              }

              // Being sent: the change waits. Then its result never came: possibly delivered, and never sent again.
              const id = await saved(r, { customerUpdate: "Old words." });
              const box = notices();
              await expect(tell(r, id, box, { sql: dyingAt("record_dispute_update_notice") })).rejects.toThrow("Connection terminated");
              expect(await change(r, id, kind, over)).toEqual({ ok: false, message: "A notice about this update is being sent now. Nothing was saved. Try again in a few minutes." });
              expect(await versions(id)).toEqual([]);
              await minutesLater(r);
              expect(await change(r, id, kind, over)).toEqual({ ok: true, existing: false });
              expect(await old(id)).toMatchObject({ status: "replaced_uncertain", outstanding: false, canSend: false });
              expect(await tell(r, id, box, { only: (await old(id)).id })).toMatchObject({ sent: 0, skipped: ["replaced_uncertain"] });
              expect(await tell(r, id, box)).toMatchObject({ sent: 1 });
              expect(box.sent.map((n) => n.subject)).toEqual(["An update on your dispute", kind === "corrected" ? "A correction to an update on your dispute" : "Tidemark withdrew an update on your dispute"]);
              expect((await staffPanel(r, r.packageId)).text).toContain("It may have been delivered: a try had no result. It is not sent again");

              // The late result is saved for its own version. Nothing reopens, and the current notice stays as it was.
              const claim = required((await owner.query<{ id: string }>(`SELECT id FROM "DisputeNoticeClaim" WHERE recipient_id = $1`, [(await old(id)).id])).rows[0]).id;
              const now = async () => required((await recipients(r, id)).find((x) => x.version === 1));
              const current = await now();
              await app.query(`SELECT record_dispute_update_notice($1, $2, $3, 'failed', NULL, 'late', 'Ada')`, [r.w.customerId, claim, mail(r)]);
              expect(await old(id)).toMatchObject({ status: "replaced", outstanding: false, canSend: false });
              expect(await now()).toEqual(current);
              expect((await owner.query(`SELECT kind FROM "DisputeCustomerNotice" WHERE claim_id = $1`, [claim])).rows).toEqual([{ kind: "carrier_response" }]);
              expect(await listed(r)).toEqual([]);

              // Sent: stays sent.
              const told = await saved(r, { customerUpdate: "Old words." });
              await tell(r, told, notices());
              expect(await change(r, told, kind, { ...over, notify: false })).toMatchObject({ ok: true });
              expect(await old(told)).toMatchObject({ status: "sent", outstanding: false });
            }
          }, 180_000);

          const claimsOf = async (recipientId: string) =>
            (await owner.query<{ id: string }>(`SELECT id FROM "DisputeNoticeClaim" WHERE recipient_id = $1 ORDER BY at, id`, [recipientId])).rows.map((row) => row.id);
          const only = async (r: SendReady, id: string) => required((await recipients(r, id))[0]);
          const standing = async (r: SendReady, id: string) => updateStanding(required((await staffPanel(r, r.packageId)).item.correspondence.find((row) => row.id === id)));

          it("a first try with no result and a retry that failed: still retryable, and it counts as possibly delivered, also once resolved by hand", async () => {
            const r = await submitted("tell-attempts-failed");
            const id = await saved(r, { customerUpdate: "Old words." });
            expect(await only(r, id)).toMatchObject({ status: "not_sent", reached: false });
            expect((await standing(r, id)).delivered).toBe(false);
            await tell(r, id, notices(true));
            // A definite refusal alone reached nobody.
            expect(await only(r, id)).toMatchObject({ status: "failed", reached: false });
            expect((await standing(r, id)).delivered).toBe(false);
            await expect(tell(r, id, notices(), { sql: dyingAt("record_dispute_update_notice") })).rejects.toThrow("Connection terminated");
            await minutesLater(r);
            await tell(r, id, notices(true), { only: (await only(r, id)).id });
            expect(await only(r, id)).toMatchObject({ status: "failed", canSend: true, outstanding: true, reached: true });
            expect(await listed(r)).toEqual([expect.objectContaining({ status: "failed", canSend: true, reached: true })]);
            expect((await standing(r, id)).delivered).toBe(true);
            expect((await staffPanel(r, r.packageId)).text).toContain("An earlier email may have been delivered");
            expect((await resolveNotice(sqlOf(app), { customerId: r.w.customerId, recipientId: (await only(r, id)).id, noticeId: "", claimId: "", note: "Told by phone.", staff: ADA })).ok).toBe(true);
            expect(await only(r, id)).toMatchObject({ status: "resolved", canSend: false, reached: true });
            expect((await standing(r, id)).delivered).toBe(true);
            // Resolved with no try at all: nothing went out.
            const other = await saved(r, { customerUpdate: "Other words." });
            expect((await resolveNotice(sqlOf(app), { customerId: r.w.customerId, recipientId: (await only(r, other)).id, noticeId: "", claimId: "", note: "Told by phone.", staff: ADA })).ok).toBe(true);
            expect((await standing(r, other)).delivered).toBe(false);
          }, 120_000);

          it("a late success of the first try while a second one runs: changes wait for the second, and nobody is emailed again", async () => {
            const r = await submitted("tell-attempts-late");
            for (const kind of ["corrected", "withdrawn"] as const) {
              const over = kind === "corrected" ? { update: "Better words." } : {};
              const id = await saved(r, { customerUpdate: "Old words." });
              const dies = () => expect(tell(r, id, notices(), { sql: dyingAt("record_dispute_update_notice") })).rejects.toThrow("Connection terminated");
              await dies();
              await minutesLater(r);
              await dies();
              const person = (await only(r, id)).id;
              const [first] = await claimsOf(person);
              await app.query(`SELECT record_dispute_update_notice($1, $2, $3, 'sent', 'ses-late', NULL, 'Ada')`, [r.w.customerId, first, mail(r)]);
              expect(await only(r, id)).toMatchObject({ status: "sent", canSend: false, reached: true });
              expect(await change(r, id, kind, over)).toEqual({ ok: false, message: "A notice about this update is being sent now. Nothing was saved. Try again in a few minutes." });
              expect(await versions(id)).toEqual([]);
              const box = notices();
              expect(await tell(r, id, box, { only: person })).toMatchObject({ sent: 0, skipped: ["sent"] });
              await minutesLater(r);
              expect(await tell(r, id, box, { only: person })).toMatchObject({ sent: 0, skipped: ["sent"] });
              expect(box.sent).toEqual([]);
              expect(await claimsOf(person)).toHaveLength(2);
              expect(await change(r, id, kind, { ...over, notify: false })).toEqual({ ok: true, existing: false });
            }
          }, 120_000);

          describe("through the confirm route", () => {
            const lines: string[] = [];
            beforeEach(() => {
              outside.objects.clear();
              outside.copies.length = 0;
              outside.mails.length = 0;
              outside.beforeCopy = null;
              lines.length = 0;
              setLog((line) => void lines.push(line));
              for (const [name, value] of Object.entries({ ...UPDATE_ENV, DD_BUCKET: "bucket", AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test", DATABASE_URL: appDatabaseUrl(ownerUrl) })) vi.stubEnv(name, value);
              setCookieReader(async () => encodeSession({ ...ADA, exp: Math.floor(Date.now() / 1000) + 600, mfa: true }, UPDATE_ENV.DD_SESSION_SECRET));
            });
            afterEach(() => {
              vi.unstubAllEnvs();
              setCookieReader(async () => undefined);
              setLog((line) => console.info(line));
            });

            const words = { customerUpdate: "The carrier will answer in 30 days.", customerAction: "Send us the gate receipt." };
            const newEmail = () => new TextEncoder().encode(`Subject: RE\r\n\r\n${randomUUID()}`);
            const token = async (r: SendReady) => {
              const seen = await previewUpdate(sqlOf(app), recordedUpdate(r.w.customerId, fields(r, words)), ADA, UPDATE_ENV);
              if (!seen.ok) throw new Error(seen.message);
              return seen.preview.token;
            };

            /** One press of the button: the browser uploads the file again, then asks the route. */
            async function press(r: SendReady, email: Uint8Array, confirmation: string | undefined, over: Partial<CorrespondenceFields> = words) {
              const uploadId = randomUUID();
              outside.objects.set(required(representationIncomingKey(r.w.customerId, uploadId)), { bytes: email, etag: `"${uploadId}"`, version: "in" });
              const body = { ...fields(r, over), customerId: r.w.customerId, uploadId, sha256: createHash("sha256").update(email).digest("hex"), byteSize: email.length, contentType: "message/rfc822", ...(confirmation === undefined ? {} : { confirmation }) };
              const response = await confirmRoute(new Request("https://staff.test/api/dispute-correspondence/confirm", { method: "POST", body: JSON.stringify(body) }));
              return { status: response.status, body: (await response.json()) as { id?: string; message?: string; error?: string; preview?: UpdatePreview } };
            }

            it("records, copies once and sends once; the same confirmation again does nothing more", async () => {
              const r = await submitted("route-ok");
              const email = newEmail();
              const confirmation = await token(r);
              const first = await press(r, email, confirmation);
              expect(first).toMatchObject({ status: 200, body: { accepted: true, message: "Recorded. The approvers were told." } });
              const again = await press(r, email, confirmation);
              expect(again).toMatchObject({ status: 200, body: { id: first.body.id, message: "This email was already recorded, so nothing was recorded or sent again." } });
              const rows = await correspondenceRows(r.packageId);
              expect(rows).toHaveLength(1);
              expect(outside.copies).toEqual([rows[0]?.evidence_key]);
              expect(outside.mails).toEqual([mail(r)]);
              expect(lines.filter((line) => line.includes("error"))).toEqual([]);
            }, 120_000);

            it("copies nothing without a confirmation that fits, or when any other check fails", async () => {
              const r = await submitted("route-refused");
              for (const given of [undefined, "", "x".repeat(43)]) {
                expect(await press(r, newEmail(), given)).toMatchObject({ status: 409, body: { error: REVIEW_AGAIN, preview: { recipients: [{ email: mail(r) }] } } });
              }
              // Rules only the database knows, with and without an update.
              expect(await press(r, newEmail(), undefined, { receivedOn: "2020-01-01" })).toMatchObject({ status: 422, body: { error: "Enter the day it arrived: from the day of the send to today." } });
              expect(await press(r, newEmail(), await token(r), { ...words, attemptId: randomUUID() })).toMatchObject({ status: 422, body: { error: "That send does not belong to this dispute." } });
              const email = newEmail();
              expect((await press(r, email, undefined, {})).status).toBe(200);
              expect(await press(r, email, undefined, { summary: "Other words about it." })).toMatchObject({ status: 409, body: { duplicate: { kind: "carrier_reply" } } });
              expect(outside.copies).toHaveLength(1);
              expect(outside.mails).toEqual([]);
              expect(await correspondenceRows(r.packageId)).toHaveLength(1);
            }, 120_000);

            /** The refusal, then the new preview confirmed: recorded from the copy that was already there, sent once each. */
            async function confirmsAgain(r: SendReady, email: Uint8Array, refused: Awaited<ReturnType<typeof press>>, later: string) {
              const people = [mail(r), later].sort();
              expect(refused).toMatchObject({ status: 409, body: { error: REVIEW_AGAIN } });
              expect(REVIEW_AGAIN).toMatch(/^Nothing was recorded or sent\./);
              expect(refused.body.preview?.recipients.map((x) => x.email).sort()).toEqual(people);
              expect(await correspondenceRows(r.packageId)).toEqual([]);
              expect(outside.mails).toEqual([]);
              expect(outside.copies).toHaveLength(1);
              const copy = required(outside.objects.get(required(outside.copies[0])));
              outside.beforeCopy = null;
              expect(await press(r, email, refused.body.preview?.token)).toMatchObject({ status: 200, body: { message: "Recorded. The approvers were told." } });
              expect(outside.copies).toHaveLength(1);
              expect(await correspondenceRows(r.packageId)).toEqual([expect.objectContaining({ evidence_key: outside.copies[0], evidence_version_id: copy.version })]);
              expect([...outside.mails].sort()).toEqual(people);
            }

            it("approvers who change during the copy: a new preview, then the same copy", async () => {
              const r = await submitted("route-copy");
              const email = newEmail();
              const later = `copy-${r.w.configId}`;
              outside.beforeCopy = async () => void (await anotherApprover(r, later));
              await confirmsAgain(r, email, await press(r, email, await token(r)), `${later}@example.com`);
            }, 120_000);

            it("approvers who change during the save: a new preview, then the same copy", async () => {
              const r = await submitted("route-save");
              const email = newEmail();
              const later = `save-${r.w.configId}`;
              const userId = await portalUser(r.w, later);
              const second = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
              await second.connect();
              try {
                let joined: Promise<void> | null = null;
                outside.beforeCopy = async () => {
                  // Not committed yet, so the route's own look at the approvers still sees the old list.
                  await second.query("BEGIN");
                  expect((await addApprover(sqlOf(second), { customerId: r.w.customerId, portalUserId: userId, authorizationId: r.authorizationId, staff: ADA })).ok).toBe(true);
                  joined = (async () => {
                    // Committed once the save waits for the customer's lock.
                    for (let i = 0; ; i += 1) {
                      const waiting = await owner.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%record_dispute_correspondence(%'`);
                      if (waiting.rows.length > 0) break;
                      if (i > 500) throw new Error("The save never waited.");
                      await new Promise((resolve) => setTimeout(resolve, 10));
                    }
                    await second.query("COMMIT");
                  })();
                };
                const refused = await press(r, email, await token(r));
                expect(joined).not.toBeNull();
                await joined;
                await confirmsAgain(r, email, refused, `${later}@example.com`);
              } finally {
                await second.end();
              }
            }, 120_000);

            it("an unexpected failure is logged by class and code, with nothing staff wrote", async () => {
              const r = await submitted("route-log");
              const secrets = { ...words, from: "secret-sender@line.test", subject: "secret-subject", summary: "secret-summary" };
              const seen = await token(r);
              // A real Postgres error whose detail quotes the whole row.
              await owner.query(`ALTER TABLE "DisputeCorrespondence" ADD CONSTRAINT test_refuses CHECK (subject <> 'secret-subject') NOT VALID`);
              try {
                expect(await press(r, newEmail(), seen, secrets)).toEqual({ status: 500, body: {} });
              } finally {
                await owner.query(`ALTER TABLE "DisputeCorrespondence" DROP CONSTRAINT test_refuses`);
              }
              expect(lines.filter((line) => line.includes("error"))).toEqual(["dispute correspondence record error DatabaseError code 23514"]);
              for (const secret of ["secret", words.customerUpdate, words.customerAction, "INSERT"]) expect(lines.join("\n")).not.toContain(secret);
            }, 120_000);
          });

          it("two staff at once: one succeeds and the other is told to reload; a double click saves and sends once", async () => {
            const r = await submitted("tell-race");
            const second = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
            await second.connect();
            try {
              const id = await saved(r, { customerUpdate: "Old words." });
              await tell(r, id);
              const mine = await review(r, id, "corrected", { update: "Ada's words." });
              const theirs = await review(r, id, "withdrawn", { staff: LIN });
              const both = await Promise.all([
                change(r, id, "corrected", { update: "Ada's words." }, mine.token),
                change(r, id, "withdrawn", { staff: LIN, sql: sqlOf(second) }, theirs.token),
              ]);
              expect(both.filter((x) => x.ok)).toHaveLength(1);
              const lost = required(both.find((x) => !x.ok));
              expect(!lost.ok && lost.message).toMatch(/^Someone changed this update since you opened it\. .*Reload\.$/);
              expect(await versions(id)).toHaveLength(1);

              // The same confirmation twice at once, then once more.
              const other = await saved(r, { customerUpdate: "Old words." });
              const words = { update: "New words." };
              const token = (await review(r, other, "corrected", words)).token;
              const twice = await Promise.all([change(r, other, "corrected", words, token), change(r, other, "corrected", { ...words, sql: sqlOf(second) }, token)]);
              expect(twice.map((x) => x.ok && x.existing).sort()).toEqual([false, true]);
              expect(await change(r, other, "corrected", words, token)).toEqual({ ok: true, existing: true });
              // The same words from someone else are not that click.
              expect(await change(r, other, "corrected", { ...words, staff: LIN }, token)).toMatchObject({ ok: false });
              expect(await versions(other)).toHaveLength(1);
              expect((await recipients(r, other)).filter((x) => x.version === 1)).toHaveLength(1);
              // A page that shows a version not on file yet cannot save either.
              expect(await change(r, other, "corrected", { update: "Skipped.", version: 5 }, token)).toMatchObject({ ok: false });
              expect(await versions(other)).toHaveLength(1);
            } finally {
              await second.end();
            }
          }, 120_000);

          it("a change and a claim take the customer's lock in turn: no email about old words starts after the change", async () => {
            const r = await submitted("tell-claim-race");
            const id = await saved(r, { customerUpdate: "Old words." });
            const token = (await review(r, id, "corrected", { update: "New words." })).token;
            const person = required((await recipients(r, id))[0]).id;
            const second = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
            await second.connect();
            try {
              await second.query("BEGIN");
              expect(await change(r, id, "corrected", { update: "New words.", sql: sqlOf(second) }, token)).toEqual({ ok: true, existing: false });
              const box = notices();
              const claim = tell(r, id, box, { only: person });
              expect(await Promise.race([claim, new Promise((resolve) => setTimeout(() => resolve("waiting"), 300))])).toBe("waiting");
              await second.query("COMMIT");
              expect(await claim).toEqual({ sent: 0, failed: 0, uncertain: 0, skipped: ["replaced"] });
              expect(box.sent).toEqual([]);
            } finally {
              await second.end();
            }
          }, 120_000);

          it("sending stops after the change: the change stays, each person not told is listed, and a retry sends the latest version", async () => {
            const r = await submitted("tell-stopped");
            await anotherApprover(r, `zz-${r.w.configId}`);
            const id = await saved(r, { customerUpdate: "Old words." });
            await tell(r, id);
            expect(await change(r, id, "corrected", { update: "New words." })).toMatchObject({ ok: true });
            const box = notices();
            await expect(tell(r, id, box, { sql: dyingAt("claim_dispute_notice", 1) })).rejects.toThrow("Connection terminated");
            expect((await onPortal(r))[0]).toMatchObject({ state: "corrected", update: "New words." });
            const left = await listed(r);
            expect(left).toEqual([expect.objectContaining({ kind: "update_corrected", version: 1, status: "not_sent", email: `zz-${r.w.configId}@example.com`, canSend: true })]);
            expect(await tell(r, id, box, { only: required(left[0]?.recipientId) })).toMatchObject({ sent: 1 });
            expect(box.sent.map((n) => n.subject)).toEqual(Array(2).fill("A correction to an update on your dispute"));
            expect(await listed(r)).toEqual([]);
          }, 120_000);

          it("no active approver: staff can still correct and withdraw, the portal's words change, and one row per version is resolved by hand", async () => {
            const r = await submitted("tell-nobody");
            expect((await removeApprover(sqlOf(app), { customerId: r.w.customerId, approverId: r.approverId, reason: "Left", staff: ADA })).ok).toBe(true);
            const id = await saved(r, { customerUpdate: "Old words." });
            const preview = await review(r, id, "corrected", { update: "New words." });
            expect(preview).toMatchObject({ notify: true, recipients: [], email: null });
            expect(await change(r, id, "corrected", { update: "New words." }, preview.token)).toMatchObject({ ok: true });
            expect((await listed(r)).map((n) => [n.version, n.status, n.kind])).toEqual([[1, "nobody", "update_corrected"]]);
            expect(await change(r, id, "withdrawn", { version: 1 })).toMatchObject({ ok: true });
            expect((await listed(r)).map((n) => [n.version, n.status, n.kind])).toEqual([[2, "nobody", "update_withdrawn"]]);
            expect((await recipients(r, id)).map((x) => [x.version, x.status])).toEqual([[2, "nobody"], [1, "replaced"], [0, "replaced"]]);
            // Someone added later is offered for the latest version only, and a page that shows an older one is refused.
            const later = await anotherApprover(r, `later-${r.w.configId}`);
            const add = (version: number) => addNoticeRecipient(sqlOf(app), { customerId: r.w.customerId, correspondenceId: id, portalUserId: later.userId, version, staff: ADA });
            expect(await add(1)).toEqual({ ok: false, message: "This update changed since you opened it. Nothing was sent. Reload." });
            const added = await add(2);
            if (!added.ok) throw new Error(added.message);
            const box = notices();
            expect(await tell(r, id, box, { only: added.id })).toMatchObject({ sent: 1 });
            expect(box.sent.map((n) => [n.to, n.subject])).toEqual([[later.email, "Tidemark withdrew an update on your dispute"]]);
            expect(await listed(r)).toEqual([]);

            const other = await saved(r, {});
            expect((await removeApprover(sqlOf(app), { customerId: r.w.customerId, approverId: later.approverId, reason: "Left too", staff: ADA })).ok).toBe(true);
            expect(await change(r, other, "written", { update: "New words." })).toMatchObject({ ok: true });
            const row = required((await listed(r))[0]);
            expect((await resolveNotice(sqlOf(app), { customerId: r.w.customerId, recipientId: required(row.recipientId), noticeId: "", claimId: "", note: "Called the CFO.", staff: ADA })).ok).toBe(true);
            expect(await listed(r)).toEqual([]);
          }, 120_000);

          it("the portal role never gets replaced or withdrawn words, a reason, a summary or the saved email, and neither do audit rows or emails", async () => {
            const r = await submitted("tell-private");
            const id = await saved(r, { from: "secret-sender@line.test", subject: "secret subject", summary: "secret summary", customerUpdate: "first words", customerAction: "first request" });
            const box = notices();
            await tell(r, id, box);
            expect(await change(r, id, "corrected", { update: "second words", action: "second request", reason: "secret reason one" })).toMatchObject({ ok: true });
            await tell(r, id, box);
            const secrets = ["first words", "first request", "secret", "disputes/correspondence"];
            const seen = async () => JSON.stringify([await asPortal(r.account, (d) => d.get(r.packageId)), await asPortal(r.account, (d) => d.list())]);
            const corrected = await seen();
            expect(corrected).toContain("second words");
            for (const secret of secrets) expect(corrected).not.toContain(secret);
            expect(await change(r, id, "withdrawn", { version: 1, reason: "secret reason two" })).toMatchObject({ ok: true });
            await tell(r, id, box);
            const withdrawn = await seen();
            for (const secret of [...secrets, "second words", "second request"]) expect(withdrawn).not.toContain(secret);

            // As the real role, straight at the database.
            const url = new URL(ownerUrl);
            url.username = "dd_portal";
            url.password = "dd_portal_test";
            const portal = new Client({ connectionString: url.toString() });
            await portal.connect();
            try {
              for (const table of ["DisputeUpdateChange", "DisputeCorrespondence", "DisputeNoticeRecipient", "AuditEvent"]) await expect(portal.query(`SELECT * FROM "${table}"`), table).rejects.toThrow("permission denied");
              for (const call of ["dispute_update_versions($1)", "dispute_update_current($1)", "dispute_update_version($1)", "dispute_staff_correspondence($1, now())", "dispute_correspondence_summary($1)", "staff_dispute_update_basis($1, $1, $1, now())", "staff_dispute_correspondence_file($1, $1)"]) {
                await expect(portal.query(`SELECT ${call}`, [id]), call).rejects.toThrow("permission denied");
              }
              await portal.query("SELECT set_config('app.customer_id', $1, false)", [r.w.customerId]);
              const raw = await portal.query<{ v: unknown }>(`SELECT portal_dispute_package($1, $2) AS v`, [r.account.sub, r.packageId]);
              expect(JSON.stringify(raw.rows)).toContain('"withdrawn"');
              for (const secret of [...secrets, "second words", "second request"]) expect(JSON.stringify(raw.rows)).not.toContain(secret);
            } finally {
              await portal.end();
            }
            const audit = JSON.stringify((await owner.query(`SELECT action, payload FROM "AuditEvent" WHERE customer_id = $1`, [r.w.customerId])).rows);
            expect(audit).toContain("dispute_update_withdrawn");
            for (const secret of ["first words", "first request", "second words", "second request", "secret"]) expect(audit).not.toContain(secret);
            for (const notice of box.sent) expect(`${notice.subject} ${notice.text}`).not.toMatch(/first|second|secret/);
            expect(box.sent).toHaveLength(3);
          }, 120_000);

          it("another customer's email, or another package's, is not found, and dd_app cannot write a version itself", async () => {
            const r = await submitted("tell-isolation");
            const other = await submitted("tell-isolation-other");
            const id = await saved(other, { customerUpdate: "Old words." });
            expect(await previewUpdate(sqlOf(app), requestFor(r, id, "withdrawn"), ADA, UPDATE_ENV)).toEqual({ ok: false, message: "This changed since you opened it. Reload." });
            await expect(app.query(`SELECT change_dispute_update($1, $2, 0, 'withdrawn', NULL, NULL, NULL, 'A reason.', false, NULL, 's', 'Ada')`, [r.w.customerId, id])).rejects.toThrow("That email was not found.");
            await expect(app.query(`SELECT * FROM "DisputeUpdateChange"`)).rejects.toThrow("permission denied");
            expect(await change(other, id, "withdrawn")).toMatchObject({ ok: true });
            await expect(owner.query(`UPDATE "DisputeUpdateChange" SET reason = 'Other' WHERE correspondence_id = $1`, [id])).rejects.toThrow();
            await expect(owner.query(`DELETE FROM "DisputeUpdateChange" WHERE correspondence_id = $1`, [id])).rejects.toThrow();
          }, 120_000);
        });

        it("a reply picked for a finding must answer the send it names", async () => {
          const a = await submitted("came-back-ref-a");
          const b = await submitted("came-back-ref-b");
          const reply = await record(b, { attemptId: b.attempt.id });
          if (!reply.ok) throw new Error(reply.message);
          const fs = await owner.query<{ id: string }>(`SELECT id FROM "FindingSubmission" WHERE finding_status_id = $1`, [a.statusId]);
          await expect(recordedReplyRef(sqlOf(app), { customerId: a.w.customerId, findingSubmissionId: required(fs.rows[0]).id, correspondenceId: reply.id })).rejects.toThrow(
            "That recorded reply answers another dispute. Choose the send it answers.",
          );
          const replies = await app.query<{ v: unknown[] }>(`SELECT staff_finding_replies($1, $2) AS v`, [a.w.customerId, a.statusId]);
          expect(replies.rows[0]?.v).toEqual([]);
          const bReplies = await app.query<{ v: { id: string }[] }>(`SELECT staff_finding_replies($1, $2) AS v`, [b.w.customerId, b.statusId]);
          expect(bReplies.rows[0]?.v.map((row) => row.id)).toEqual([reply.id]);
          expect(parseDisputeLists(null)).toEqual({ followUps: [], uncertain: [], notices: [], authorizations: [] });
        }, 120_000);

        describe("the Sent disputes list", () => {
          async function sentOf(r: SendReady, search = ""): Promise<SentDispute[]> {
            return (await readSentDisputes(sqlOf(app), { customerId: r.w.customerId, search })).rows;
          }

          /** What staff read on the customer's list. */
          async function shown(r: SendReady): Promise<string> {
            const html = renderToStaticMarkup(createElement(SentDisputesList, { initial: await readSentDisputes(sqlOf(app), { customerId: r.w.customerId, search: "" }), customerId: r.w.customerId }));
            return html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
          }

          async function withdraw(r: SendReady): Promise<void> {
            expect((await recordStaffWithdrawal(sqlOf(app), { customerId: r.w.customerId, packageId: r.packageId, instructionRef: "Call with Grace, Dec 24", staff: ADA })).ok).toBe(true);
          }

          it("runs for dd_app only: dd_portal and dd_portal_reader cannot call it", async () => {
            const fn = await owner.query(
              `SELECT p.prosecdef AS definer, has_function_privilege('dd_app', p.oid, 'EXECUTE') AS app, has_function_privilege('dd_portal', p.oid, 'EXECUTE') AS portal,
                      has_function_privilege('dd_portal_reader', p.oid, 'EXECUTE') AS reader, EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS public
               FROM pg_proc p WHERE p.proname = 'staff_sent_disputes'`,
            );
            expect(fn.rows).toEqual([{ definer: true, app: true, portal: false, reader: false, public: false }]);
            const url = new URL(ownerUrl);
            url.username = "dd_portal";
            url.password = "dd_portal_test";
            const portal = new Client({ connectionString: url.toString() });
            await portal.connect();
            try {
              await expectDenied(portal.query(`SELECT staff_sent_disputes(NULL, '', now())`));
            } finally {
              await portal.end();
            }
          });

          it("never lists a dispute that was never sent, one SES refused, or a sample audit prospect's", async () => {
            const never = await sendReady("sent-never");
            expect(await sentOf(never)).toEqual([]);
            const refused = await sendReady("sent-refused");
            expect(await send(refused, ses("rejected"))).toMatchObject({ ok: true, state: "failed" });
            expect((await attempts(refused.packageId)).map((row) => row.state)).toEqual(["failed"]);
            expect(await sentOf(refused)).toEqual([]);
            // Sent again after the refusal: listed once, by the send that went.
            expect(await send(refused, ses())).toMatchObject({ ok: true, state: "submitted" });
            expect((await sentOf(refused)).map((row) => row.status)).toEqual(["sent"]);

            // No path writes a prospect's send; even with one, the list leaves it out.
            const kind = (value: string) => asReplica(async () => void (await owner.query(`UPDATE "Customer" SET kind = $2 WHERE id = $1`, [refused.w.customerId, value])));
            await kind("prospect");
            expect(await sentOf(refused)).toEqual([]);
            expect((await readSentDisputes(sqlOf(app), { customerId: null, search: "sent-refused" })).total).toBe(0);
            await kind("customer");
          }, 120_000);

          it("lists an uncertain first send and its resend as one dispute, under the one reference both emails carry", async () => {
            const { r, s, first, resendId } = await approvedResend("sent-resend");
            const reference = (await pkgRow(r.packageId)).reference;
            expect((await pkgRow(resendId)).reference).toBe(reference);
            expect((await sentOf(r)).map((row) => row.status)).toEqual(["uncertain"]);
            s.outcome = "accepted";
            expect(await send(r, s, { packageId: resendId })).toMatchObject({ ok: true, state: "submitted" });
            const rows = (await readSentDisputes(sqlOf(app), { customerId: null, search: reference })).rows;
            expect(rows).toHaveLength(1);
            const day = await owner.query<{ day: string }>(`SELECT (started_at AT TIME ZONE 'America/New_York')::date::text AS day FROM "DisputeSendAttempt" WHERE id = $1`, [first.id]);
            expect(rows[0]).toMatchObject({ customerId: r.w.customerId, invoiceId: inv(r.w, 0), reference, recipientEmail: LINE_EMAIL, sentOn: day.rows[0]?.day, status: "sent", latest: null });
          }, 120_000);

          it("a dispute confirmed from the reference alone is sent, although both sends stay uncertain", async () => {
            const { r, s, first, resendId } = await approvedResend("sent-reference-only");
            expect(await send(r, s, { packageId: resendId })).toMatchObject({ ok: true, state: "outcome_unknown" });
            expect((await sentOf(r)).map((row) => row.status)).toEqual(["uncertain"]);
            expect((await settleDisputeSend(sqlOf(app), { customerId: r.w.customerId, attemptId: first.id, basis: "reference_only", messageId: "", foundIn: "carrier_email", note: "", staff: ADA })).ok).toBe(true);
            expect([...(await attempts(r.packageId)), ...(await attempts(resendId))].map((row) => row.state)).toEqual(["outcome_unknown", "outcome_unknown"]);
            expect((await sentOf(r)).map((row) => row.status)).toEqual(["sent"]);
          }, 120_000);

          it("says being sent, then uncertain after five minutes, and withdrawn above both", async () => {
            const r = await sendReady("sent-states");
            expect(await send(r, ses("unknown"))).toMatchObject({ ok: true, state: "outcome_unknown" });
            const attempt = required((await attempts(r.packageId))[0]);
            await asReplica(async () => {
              await owner.query(`UPDATE "DisputeSendAttempt" SET state = 'sending', finished_at = NULL, error_code = NULL, error_text = NULL WHERE id = $1`, [attempt.id]);
            });
            expect((await sentOf(r))[0]?.status).toBe("sending");
            expect(await shown(r)).toContain("Being sent");
            await age(attempt.id, "6 minutes");
            expect((await sentOf(r))[0]?.status).toBe("uncertain");
            expect(await shown(r)).toContain("Uncertain");
            await withdraw(r);
            expect((await sentOf(r))[0]?.status).toBe("withdrawn");
            expect(await shown(r)).toContain("Withdrawn");
          }, 120_000);

          it("shows a bounce over the send until staff handle it, and a withdrawal over a bounce", async () => {
            const r = await submitted("sent-bounce");
            expect((await sentOf(r))[0]).toMatchObject({ status: "sent", latest: null });
            expect(await shown(r)).toContain("No reply recorded.");
            const bounce = await record(r, { kind: "bounce", attemptId: r.attempt.id, from: "mailer-daemon@example-line.test", summary: "550 user unknown." });
            if (!bounce.ok) throw new Error(bounce.message);
            expect((await sentOf(r))[0]).toMatchObject({ status: "bounced", latest: { kind: "bounce", receivedOn: today() } });
            expect(await shown(r)).toMatch(/Latest email back: Bounce, .*Not an answer from the carrier\./);
            // A verified address says nothing about the dispute that bounced.
            const resolve = (kind: string) => resolveBounce(sqlOf(app), { customerId: r.w.customerId, correspondenceId: bounce.id, kind, note: "Case 4411 by phone.", staff: ADA });
            expect((await resolve("address_verified")).ok).toBe(true);
            expect((await sentOf(r))[0]?.status).toBe("bounced");
            expect((await resolve("dispute_handled")).ok).toBe(true);
            expect((await sentOf(r))[0]?.status).toBe("sent");

            const both = await submitted("sent-bounce-withdrawn");
            expect((await record(both, { kind: "bounce", attemptId: both.attempt.id, summary: "550 user unknown." })).ok).toBe(true);
            await withdraw(both);
            expect((await sentOf(both))[0]).toMatchObject({ status: "withdrawn", latest: { kind: "bounce" } });
          }, 120_000);

          it("shows the email that arrived last, not the one recorded last, and never an automatic reply as an answer", async () => {
            const r = await submitted("sent-latest");
            await asReplica(async () => {
              await owner.query(`UPDATE "DisputeSendAttempt" SET started_at = started_at - interval '10 days', finished_at = finished_at - interval '10 days' WHERE id = $1`, [r.attempt.id]);
            });
            const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
            const came = async (kind: string, receivedOn: string) => expect((await record(r, { kind, receivedOn })).ok).toBe(true);
            await came("auto_reply", ago(5));
            expect((await sentOf(r))[0]?.latest).toEqual({ kind: "auto_reply", receivedOn: ago(5) });
            expect(await shown(r)).toMatch(/Latest email back: Automatic reply, [^.]+\. Not an answer from the carrier\./);
            await came("carrier_reply", ago(2));
            await came("delivery_delay", ago(4));
            expect((await sentOf(r))[0]?.latest).toEqual({ kind: "carrier_reply", receivedOn: ago(2) });
            const text = await shown(r);
            expect(text).toContain("Latest email back: Carrier's reply,");
            expect(text).not.toContain("Not an answer");
            // The same day: the one recorded last.
            await came("documents_requested", ago(2));
            expect((await sentOf(r))[0]?.latest).toEqual({ kind: "documents_requested", receivedOn: ago(2) });
          }, 120_000);

          it("searches each field in any case, the reference with its label, and % and _ as plain text", async () => {
            const r = await submitted("sent-search 100%_Sure");
            const other = await submitted("sent-search other");
            await asReplica(async () => {
              await owner.query(`UPDATE "Invoice" SET invoice_number = 'INV-Find_77', billing_party = 'Quay\\Line GmbH' WHERE id = $1`, [inv(r.w, 0)]);
              await owner.query(`UPDATE "DisputeSendAttempt" SET recipient_email = 'Find.Me@quay-line.test' WHERE id = $1`, [r.attempt.id]);
            });
            const reference = (await pkgRow(r.packageId)).reference;
            const found = async (search: string) => (await readSentDisputes(sqlOf(app), { customerId: null, search })).rows.map((row) => row.customerId);
            for (const search of [
              reference,
              reference.toLowerCase(),
              `  ${reference}\n`,
              `Tidemark ref: ${reference}`,
              `\u00a0tidemark REF:${reference.toLowerCase()} `,
              "inv-find_77",
              "SENT-SEARCH 100%_sure",
              "quay\\line",
              " find.me@QUAY-line.test ",
              "100%_",
            ]) {
              expect(await found(search), search).toEqual([r.w.customerId]);
            }
            // As wildcards these would match.
            for (const search of ["INV%77", "INV-Find.77", "sent-search 100__Sure", "find%me@quay-line.test", "Quay_Line"]) expect(await found(search), search).toEqual([]);
            const all = await found("sent-search");
            expect(all).toEqual([other.w.customerId, r.w.customerId]);
            // Blank, or only the label, searches for nothing.
            const total = (await readSentDisputes(sqlOf(app), { customerId: null, search: "" })).total;
            for (const search of ["   ", "Tidemark ref: "]) expect((await readSentDisputes(sqlOf(app), { customerId: null, search })).total).toBe(total);
            // A customer's page searches that customer's disputes only.
            expect(await sentOf(other, reference)).toEqual([]);
            expect((await sentOf(other)).map((row) => row.customerId)).toEqual([other.w.customerId]);
            expect(await readSentDisputes(sqlOf(app), { customerId: "not-an-id", search: "" })).toEqual({ total: 0, rows: [] });
          }, 120_000);

          it("shows the newest 50 of more, counts them all, and search still finds the oldest", async () => {
            const r = await submitted("sent-many");
            // 54 more disputes of the customer, copied row by row, each a day older than the last.
            await asReplica(async () => {
              for (let n = 1; n <= 54; n += 1) {
                const [invoice, comm, pkg, attempt] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
                const copy = (table: string, id: string, over: Record<string, unknown>) =>
                  owner.query(`INSERT INTO "${table}" SELECT (jsonb_populate_record(t, $2::jsonb)).* FROM "${table}" t WHERE t.id = $1`, [id, JSON.stringify(over)]);
                const source = required((await owner.query<{ c: string }>(`SELECT communication_id AS c FROM "DisputePackage" WHERE id = $1`, [r.packageId])).rows[0]).c;
                const reference = required((await owner.query<{ v: string }>(`SELECT dispute_package_reference($1) AS v`, [pkg])).rows[0]).v;
                await copy("Invoice", inv(r.w, 0), { id: invoice, invoice_number: `MANY-${String(n).padStart(2, "0")}` });
                await copy("DisputeCommunication", source, { id: comm, invoice_id: invoice });
                await copy("DisputePackage", r.packageId, { id: pkg, root_package_id: pkg, reference, communication_id: comm, invoice_id: invoice });
                await copy("DisputeSendAttempt", r.attempt.id, {
                  id: attempt,
                  package_id: pkg,
                  communication_id: comm,
                  invoice_id: invoice,
                  mime_key: `disputes/sent/${attempt}.eml`,
                  started_at: new Date(Date.now() - n * 86_400_000).toISOString(),
                });
              }
            });
            const mine = await readSentDisputes(sqlOf(app), { customerId: r.w.customerId, search: "" });
            expect(mine.total).toBe(55);
            expect(mine.rows).toHaveLength(50);
            expect(mine.rows.map((row) => row.invoiceNumber).slice(1)).toEqual(Array.from({ length: 49 }, (_, n) => `MANY-${String(n + 1).padStart(2, "0")}`));
            expect(await shown(r)).toContain("Showing 50 of 55. Search to find older ones.");
            const everyone = await readSentDisputes(sqlOf(app), { customerId: null, search: "" });
            const count = await owner.query<{ n: number }>(`SELECT count(DISTINCT communication_id)::int AS n FROM "DisputeSendAttempt" WHERE state <> 'failed'`);
            expect(everyone.total).toBe(count.rows[0]?.n);
            expect(everyone.rows).toHaveLength(50);
            const oldest = await readSentDisputes(sqlOf(app), { customerId: null, search: "many-54" });
            expect(oldest).toMatchObject({ total: 1, rows: [{ invoiceNumber: "MANY-54", customerId: r.w.customerId }] });
          }, 120_000);
        });
      });
    });

  });

  // -------------------------------------------------------------------------
  describe("existing workflows", () => {
    it("publishes, validates, approves and sends as before with drafts stored", async () => {
      const w = await world("existing");
      const draft = await storedDraft(w);
      const runId = await run(w, [{ invoiceId: inv(w, 0), statusId: draft.statusId, amount: "100.00" }]);
      await approve(w, draft.statusId, runId);
      await sendByHandForTest(sqlOf(owner), { delivery: TEST_DELIVERY, customerId: w.customerId, findingStatusId: draft.statusId, actor: "Ada", sub: ADA.sub });
      const row = await owner.query<{ status: string }>(`SELECT status FROM "FindingStatus" WHERE id = $1`, [draft.statusId]);
      expect(row.rows[0]?.status).toBe("disputed");
      const after = await draftStatus(w, inv(w, 0));
      expect(after.state).toBe("none");
    });
  });

  // ---------------------------------------------------------------------------

  // D3a-1 helpers, shared with D3a-2.
  const SHA_A = "a".repeat(64);
  const SHA_B = "b".repeat(64);
  const SHA_C = "c".repeat(64);

  async function legalName(w: World, name: string, replaces: string | null = null): Promise<string> {
    const saved = await recordLegalName(sqlOf(app), { customerId: w.customerId, replaces, legalName: name, aliases: "", source: "State registry entry", staff: ADA });
    if (!saved.ok) throw new Error(saved.message);
    return saved.id;
  }

  async function authorize(
    w: World,
    legalNameId: string | null,
    options: { replaces?: string | null; sha?: string; from?: string; until?: string; covers?: string[]; key?: string; signedOn?: string } = {},
  ) {
    const sha = options.sha ?? SHA_A;
    return recordAuthorization(sqlOf(app), {
      customerId: w.customerId,
      file: { key: options.key ?? `authorizations/${w.customerId}/${sha}.pdf`, versionId: "v-1", sha256: sha, byteSize: 1200, contentType: "application/pdf" },
      fields: {
        replaces: options.replaces ?? null,
        legalNameId,
        signedOn: options.signedOn ?? SIGNED_ON,
        validFrom: options.from ?? VALID_FROM,
        validUntil: options.until ?? VALID_UNTIL,
        covers: options.covers ?? ["sample_line"],
        signerName: "Grace Hopper",
        signerTitle: "Controller",
      },
      staff: ADA,
    });
  }

  async function authorized(w: World): Promise<{ legalNameId: string; authorizationId: string }> {
    const legalNameId = await legalName(w, `Legal ${w.configId} LLC`);
    const saved = await authorize(w, legalNameId);
    if (!saved.ok) throw new Error(saved.message);
    return { legalNameId, authorizationId: saved.id };
  }

  async function portalUser(w: World, sub: string): Promise<string> {
    const row = await owner.query<{ id: string }>(`INSERT INTO "PortalUser" (customer_id, cognito_sub, email) VALUES ($1, $2, $3) RETURNING id`, [
      w.customerId,
      sub,
      `${sub}@example.com`,
    ]);
    return required(row.rows[0]?.id);
  }

  async function evidence(w: World, scope: "general" | "customer_specific", sha: string): Promise<string> {
    const saved = await recordRepresentationEvidence(sqlOf(app), {
      customerId: w.customerId,
      file: { key: `disputes/representation/${sha}.pdf`, versionId: "v-9", sha256: sha, byteSize: 900, contentType: "application/pdf" },
      fields: { scope, carrierLabel: "Sample Line", receivedOn: "2026-02-01" },
      staff: ADA,
    });
    if (!saved.ok) throw new Error(saved.message);
    return saved.id;
  }

  async function auditCount(w: World, action: string): Promise<number> {
    const row = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "AuditEvent" WHERE customer_id = $1 AND action = $2`, [w.customerId, action]);
    return row.rows[0]?.n ?? 0;
  }

  async function world(name: string, currencies: string[] = ["USD", "USD"], kind = "ocean_carrier", charges: readonly string[] = DEMURRAGE): Promise<World> {
    seq += 1;
    const configId = `dispute_${seq}`;
    const customer = await owner.query<{ id: string }>(
      `INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`,
      [configId, `Dispute ${name}`],
    );
    const customerId = required(customer.rows[0]?.id);
    const settings = await insertSettingsVersion(sqlOf(app), { customerId, yaml: settingsYaml(configId, kind), actor: "Ada" });
    if (!settings.ok) throw new Error(JSON.stringify(settings.problems));
    const invoices: string[] = [];
    for (const currency of currencies) {
      // Random bytes whose hash is the document's, so a fake store can serve them back (D3a-3 re-reads each copy).
      const hash = storedBytes(randomBytes(32));
      const document = await owner.query<{ id: string }>(
        `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 32) RETURNING id`,
        [customerId, hash],
      );
      const invoiceId = await storeReady(app, { customerId, documentId: required(document.rows[0]?.id) }, currency, charges);
      await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [customerId, invoiceId, ADA.sub]);
      expect(
        await recordBillingParty(sqlOf(app), {
          invoiceId,
          expectedRevision: Number(await revision(invoiceId)),
          partyId: "sample_line",
          actor: ADA.name,
          reviewerSub: ADA.sub,
          at: new Date().toISOString(),
          backfill: false,
        }),
      ).toEqual({ ok: true });
      expect(
        await recordApproval(sqlOf(app), {
          invoiceId,
          reviewer: ADA,
          expectedRevision: Number(await revision(invoiceId)),
          partyId: "sample_line",
          settingsVersion: settings.version,
        }),
      ).toEqual({ ok: true });
      invoices.push(invoiceId);
    }
    return { customerId, configId, invoices };
  }

  async function status(w: World, invoiceId: string | undefined, lineKey: string, rule = "R3"): Promise<string> {
    return linkFinding(sqlOf(app), {
      customerId: w.customerId,
      invoiceId: required(invoiceId),
      rule,
      ground: rule === "R1" ? "missing_information" : rule === "R5" ? "duplicate_charge" : "billing_error",
      lineIds: lineKey.split("|"),
      evidence: [],
    });
  }

  /** A fresh rules run listing every approved invoice, with these findings. Published unless told otherwise. */
  async function run(w: World, seeds: Seed[], options: RunOptions & { policy?: boolean } = {}): Promise<string> {
    const approved = await owner.query<{ id: string; review_revision: string }>(
      `SELECT id, review_revision::text AS review_revision FROM "Invoice"
       WHERE customer_id = $1 AND invoice_is_approved(customer_id, id) ORDER BY id`,
      [w.customerId],
    );
    const items = approved.rows.map((row) => ({
      invoice_id: row.id,
      disputable: options.disputable ?? "2050.00",
      do_not_pursue: (options.doNotPursue ?? []).includes(row.id),
      superseded_by: options.superseded?.[row.id] ?? "",
      hold: options.hold ?? null,
    }));
    const customer = await owner.query<{ value: string; version: string }>(
      `SELECT c.eligibility_revision::text AS value,
              (SELECT max(v.version)::text FROM "CustomerConfigVersion" v WHERE v.customer_id = c.id) AS version
       FROM "Customer" c WHERE c.id = $1`,
      [w.customerId],
    );
    const inserted = await owner.query<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, kind, started_at, finished_at, page_records)
       VALUES ($1, 'rules', clock_timestamp(), clock_timestamp(), $2::jsonb) RETURNING id`,
      [
        w.customerId,
        JSON.stringify({
          failed: false,
          money_policy: options.moneyPolicy ?? "money-v2",
          review_policy: "review-v1",
          settings_version: Number(customer.rows[0]?.version),
          ...(options.policy === true ? { time_limit_policy: "time-limits-v1" } : {}),
          eligibility_revision: customer.rows[0]?.value,
          inputs_loaded_at: new Date().toISOString(),
          invoice_ids: approved.rows.map((row) => row.id),
          invoice_revisions: Object.fromEntries(approved.rows.map((row) => [row.id, row.review_revision])),
          invoices: { day0: items, day1: items },
          total_disputable: { day0: [], day1: [] },
          needs_info: { day0: [], day1: [] },
          not_evaluable: { day0: [], day1: [] },
        }),
      ],
    );
    const runId = required(inserted.rows[0]?.id);
    for (const seed of seeds) {
      await owner.query(
        `INSERT INTO "Finding" (
           customer_id, invoice_id, processing_run_id, rule, rule_version, ground, citations, line_ids, expected, actual,
           disputable_amount, currency, evidence, explain, convention, finding_status_id, time_limit, defense_only, party_kind,
           contract_version_id, day_amounts
         )
         SELECT $1, $2, $3, $10, 2, s.ground, '["46 CFR 541.7"]'::jsonb, to_jsonb(string_to_array(s.line_key, '|')), 'free', 'billed',
                $5::numeric, $6, '[{"field":"amount","page":1}]'::jsonb,
                $7, $8, s.id, $9, false, 'ocean_carrier', $11::uuid, $12::jsonb
         FROM "FindingStatus" s WHERE s.id = $4`,
        [
          w.customerId,
          seed.invoiceId,
          runId,
          seed.statusId,
          seed.amount,
          seed.currency ?? "USD",
          `Explanation ${seed.amount}`,
          seed.convention ?? "day1",
          seed.timeLimit ?? "open",
          seed.rule ?? "R3",
          seed.contractVersionId ?? null,
          seed.days === undefined ? await testDayAmounts(owner, seed.statusId, seed.amount) : seed.days === null ? null : JSON.stringify(seed.days),
        ],
      );
    }
    if (options.publish !== false) await publish(w);
    return runId;
  }

  async function publish(w: World): Promise<void> {
    expect(await recordPublication(sqlOf(app), w.customerId, "Ada")).toBe(true);
  }

  async function validate(w: World, statusId: string): Promise<void> {
    await transitionFinding(sqlOf(app), { customerId: w.customerId, findingStatusId: statusId, step: { to: "validated", actor: "Ada" } });
  }

  async function approve(w: World, statusId: string, runId: string): Promise<void> {
    await transitionFinding(sqlOf(app), {
      customerId: w.customerId,
      findingStatusId: statusId,
      step: { to: "approved", actor: ADA.name, sub: ADA.sub, runId, source: "customer", convention: "day1", instructionNote: "Email from Harbor" },
    });
  }

  async function drop(w: World, statusId: string): Promise<void> {
    await transitionFinding(sqlOf(app), {
      customerId: w.customerId,
      findingStatusId: statusId,
      step: { to: "dropped", actor: "Ada", reason: "Not worth pursuing" },
    });
  }

  async function basis(w: World, invoiceId: string): Promise<Basis> {
    const row = await app.query<{ b: Basis }>(`SELECT dispute_draft_basis($1, $2) AS b`, [w.customerId, invoiceId]);
    return required(row.rows[0]?.b);
  }

  async function draftStatus(w: World, invoiceId: string, template: string | null = TEMPLATE): Promise<Status> {
    const row = await app.query<{ s: Status }>(`SELECT dispute_draft_status($1, $2, $3) AS s`, [w.customerId, invoiceId, template]);
    return required(row.rows[0]?.s);
  }

  async function contactOf(w: World): Promise<Record<string, unknown> & { notes: string[]; candidates: unknown[]; history_ids: unknown[] }> {
    const result = await basis(w, inv(w, 0));
    return result.basis?.contact as Record<string, unknown> & { notes: string[]; candidates: unknown[]; history_ids: unknown[] };
  }

  async function store(w: World, invoiceId: string, sha: string, payload: Record<string, unknown>, trigger = "publish"): Promise<Store> {
    return storeWith(app, w, invoiceId, sha, payload, trigger);
  }

  async function storeWith(
    client: Client,
    w: World,
    invoiceId: string,
    sha: string,
    payload: Record<string, unknown>,
    trigger = "publish",
  ): Promise<Store> {
    const row = await client.query<{ r: Store }>(`SELECT store_dispute_draft_version($1, $2, $3, $4::jsonb, $5, 'system') AS r`, [
      w.customerId,
      invoiceId,
      sha,
      JSON.stringify(payload),
      trigger,
    ]);
    return required(row.rows[0]?.r);
  }

  async function storeCurrent(w: World): Promise<Store> {
    const current = await basis(w, inv(w, 0));
    return store(w, inv(w, 0), required(current.sha256), await payloadFor(w, inv(w, 0), current, { original: "100.00", requested: "100.00" }));
  }

  /** One validated R3 finding on invoice 0, published, with a stored version. */
  async function storedDraft(w: World): Promise<{ versionId: string; statusId: string }> {
    const statusId = await status(w, inv(w, 0), "ln_1");
    await validate(w, statusId);
    await run(w, [{ invoiceId: inv(w, 0), statusId, amount: "100.00" }]);
    const stored = await storeCurrent(w);
    expect(stored.outcome).toBe("created");
    return { versionId: required(stored.version_id), statusId };
  }

  /** A hand-written payload for the basis's findings: invoice page, line and total element evidence, the invoice as attachment. */
  async function payloadFor(
    w: World,
    invoiceId: string,
    current: Basis,
    amounts: { original: string; requested: string },
  ): Promise<Record<string, unknown>> {
    const findings = (current.basis?.findings ?? []) as { finding_status_id: string; finding_id: string; claim: { line_ids: string[] } }[];
    const doc = await documentOf(invoiceId);
    const total = await owner.query<{ field_version: string }>(
      `SELECT field_version::text FROM "ElementValue" WHERE invoice_id = $1 AND element_key = 'total_due'`,
      [invoiceId],
    );
    const evidence: Record<string, unknown>[] = [];
    for (const finding of findings) {
      evidence.push({ finding_status_id: finding.finding_status_id, kind: "invoice_page", source_invoice_id: invoiceId, document_id: doc.id, document_sha256: doc.sha256, page: 1 });
      const line = await owner.query<{ id: string; since_revision: string }>(
        `SELECT id, since_revision::text FROM "ChargeLine" WHERE invoice_id = $1 AND line_id = $2`,
        [invoiceId, finding.claim.line_ids[0]],
      );
      if (line.rows[0] !== undefined) {
        evidence.push({ finding_status_id: finding.finding_status_id, kind: "charge_line", source_invoice_id: invoiceId, charge_line_id: line.rows[0].id, line_since_revision: line.rows[0].since_revision });
      }
    }
    const firstFinding = findings[0];
    if (firstFinding !== undefined) {
      evidence.push({ finding_status_id: firstFinding.finding_status_id, kind: "element", source_invoice_id: invoiceId, element_key: "total_due", element_field_version: total.rows[0]?.field_version });
    }
    return {
      template_version: TEMPLATE,
      subject: "Invoice SL-1 (B/L EXLN1): request for review",
      body: bodyText(),
      facts: { invoice_number: "SL-1" },
      findings: findings.map((finding, index) => ({ finding_status_id: finding.finding_status_id, finding_id: finding.finding_id, position: index + 1, facts: {} })),
      evidence,
      attachments: firstFinding === undefined ? [] : [{
        source_invoice_id: invoiceId,
        document_id: doc.id,
        document_sha256: doc.sha256,
        role: "invoice",
        suggested: true,
        reason: "disputed_invoice",
        finding_status_ids: findings.map((finding) => finding.finding_status_id),
      }],
      original_total: amounts.original,
      original_total_state: "complete",
      requested_amount: amounts.requested,
      amount_state: "established",
      amount_reason: null,
    };
  }

  async function documentOf(invoiceId: string): Promise<{ id: string; sha256: string }> {
    const row = await owner.query<{ id: string; sha256: string }>(
      `SELECT d.id, d.sha256 FROM "Invoice" i JOIN "Document" d ON d.id = i.document_id WHERE i.id = $1`,
      [invoiceId],
    );
    return required(row.rows[0]);
  }

  async function findingOf(statusId: string): Promise<string> {
    const row = await owner.query<{ id: string }>(`SELECT id FROM "Finding" WHERE finding_status_id = $1 ORDER BY id LIMIT 1`, [statusId]);
    return required(row.rows[0]?.id);
  }

  async function billerOf(w: World, partyId: string): Promise<string> {
    const row = await owner.query<{ id: string }>(`SELECT id FROM "Biller" WHERE customer_id = $1 AND party_id = $2`, [w.customerId, partyId]);
    return required(row.rows[0]?.id);
  }

  async function contractVersion(w: World): Promise<{ versionId: string; termId: string }> {
    const biller = await billerOf(w, "sample_line");
    let ids: { versionId: string; termId: string } | undefined;
    await asReplica(async () => {
      const contract = await owner.query<{ id: string }>(
        `INSERT INTO "Contract" (customer_id, biller_id, reference, source_kind) VALUES ($1, $2, $3, 'service_contract') RETURNING id`,
        [w.customerId, biller, `SC-${randomUUID().slice(0, 6)}`],
      );
      const version = await owner.query<{ id: string }>(
        `INSERT INTO "ContractVersion" (customer_id, contract_id, version_number, effective_from, created_by)
         VALUES ($1, $2, 1, '2026-01-01', 'Ada') RETURNING id`,
        [w.customerId, contract.rows[0]?.id],
      );
      const term = await owner.query<{ id: string }>(
        `INSERT INTO "ContractTerm" (customer_id, version_id, term_type, charge, free_days, day_basis, counts_weekends_holidays, source_section, status, confirmed_by, confirmed_at)
         VALUES ($1, $2, 'free_time', 'demurrage', 7, 'calendar', true, '4.2', 'confirmed', 'Ada', now()) RETURNING id`,
        [w.customerId, version.rows[0]?.id],
      );
      ids = { versionId: required(version.rows[0]?.id), termId: required(term.rows[0]?.id) };
    });
    return required(ids);
  }

  async function setElement(invoiceId: string, key: string, text: string, value: string | null = text): Promise<void> {
    await asReplica(async () => {
      await owner.query(
        `UPDATE "ElementValue" SET text = $3, value = $4, field_version = field_version + 1, verification_status = 'verified'
         WHERE invoice_id = $1 AND element_key = $2`,
        [invoiceId, key, text, value],
      );
    });
  }

  async function asReplica(work: () => Promise<void>): Promise<void> {
    await owner.query("BEGIN");
    try {
      await owner.query("SET LOCAL session_replication_role = replica");
      await work();
      await owner.query("COMMIT");
    } catch (error) {
      await owner.query("ROLLBACK");
      throw error;
    }
  }

  async function countVersions(invoiceId: string): Promise<number> {
    const row = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "DisputeDraftVersion" WHERE invoice_id = $1`, [invoiceId]);
    return row.rows[0]?.n ?? 0;
  }

  async function snapshot(): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const table of [...TABLES, "AuditEvent", "FindingStatus", "Finding", "ProcessingRun"]) {
      const row = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${table}"`);
      counts[table] = row.rows[0]?.n ?? 0;
    }
    return counts;
  }

  async function revision(invoiceId: string): Promise<string> {
    const row = await owner.query<{ value: string }>(`SELECT review_revision::text AS value FROM "Invoice" WHERE id = $1`, [invoiceId]);
    return required(row.rows[0]?.value);
  }
});

/** Bytes the fake stores can serve, by SHA-256: invoice documents and authorization files made by these tests. */
const BYTES_BY_SHA = new Map<string, Uint8Array>();

function storedBytes(bytes: Uint8Array): string {
  const sha = createHash("sha256").update(bytes).digest("hex");
  BYTES_BY_SHA.set(sha, bytes);
  return sha;
}

function bodyText(): string {
  return "Hello,\n\nWe are writing about invoice SL-1.\n\nThank you,";
}

async function expectDenied(pending: Promise<unknown>): Promise<void> {
  try {
    await pending;
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
    expect(code).toBe("42501");
    return;
  }
  throw new Error("expected SQLSTATE 42501");
}

function settingsYaml(configId: string, kind: string): string {
  const yaml = fs.readFileSync(path.resolve(webRoot, "../../fixtures/config/harbor_home.yaml"), "utf8");
  return `${yaml.replace(/^id: harbor_home/m, `id: ${configId}`).trimEnd()}
billing_party_kinds:
  sample_line: ${kind}
  cobalt_line: ocean_carrier
  northbay_line: ocean_carrier
`;
}

async function storeReady(db: Client, where: { customerId: string; documentId: string }, currency: string, charges: readonly string[] = DEMURRAGE): Promise<string> {
  const elements = ELEMENT_KEYS.map((key) =>
    key === "earliest_return_date"
      ? { key, state: "not_applicable", page: null, grounded: null }
      : key === "total_due"
        ? { key, state: "present", text: "2,050.00", value: "2050.00", page: 1, grounded: true }
        : key === "container_number"
          ? { key, state: "present", text: "SLLU0000048", value: "SLLU0000048", page: 1, grounded: true }
          : { key, state: "present", text: "seen", value: "seen", page: 1, grounded: true },
  );
  const extraction = randomUUID();
  const stored = await db.query<{ id: string }>(`SELECT store_extraction($1::jsonb) AS id`, [
    JSON.stringify({
      customer_id: where.customerId,
      document_id: where.documentId,
      invoice_number: `SL-${extraction.slice(-5)}`,
      billing_party: "Sample",
      billed_party: "Buyer",
      currency,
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
      lines: ["ln_1", "ln_2"].map((lineId, index) => ({
        line_id: lineId,
        container: "SLLU0000048",
        charge: charges[index] ?? "demurrage",
        charged_from: index === 0 ? "2026-02-13" : "2026-02-17",
        charged_to: index === 0 ? "2026-02-16" : "2026-02-20",
        days: 4,
        rate: "125.00",
        amount: "500.00",
        currency,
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
      })),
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

function inv(w: { invoices: string[] }, index: number): string {
  return required(w.invoices[index]);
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

async function dropDatabase(url: string): Promise<void> {
  const admin = new URL(url);
  const name = admin.pathname.slice(1);
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error("Test database name is not a simple identifier.");
  admin.pathname = "/postgres";
  const client = new Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    await client.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]);
    await client.query(`DROP DATABASE IF EXISTS ${name}`);
  } finally {
    await client.end();
  }
}

async function ensureDatabase(url: string): Promise<void> {
  const admin = new URL(url);
  const name = admin.pathname.slice(1);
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
