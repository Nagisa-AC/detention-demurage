import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { appDatabaseUrl, testDatabaseUrl } from "./guard";
import { allowDdAppLogin } from "./test-role";
import { seedApproval } from "./test-approval";
import { lookupPortalCustomer, resolvePortalCustomer, withPortalQuery } from "portal";
import { loadInvoice, loadOverview } from "../../../dd-portal/src/model";
import { OverviewView } from "../../../dd-portal/src/overview-view";
import { InvoiceDetailView } from "../../../dd-portal/src/invoice-view";
import { MissingRecord } from "../../../dd-portal/src/state-views";
import { ReportListView } from "../../../dd-portal/src/views";
import { downloadReport, loadReport, loadReports } from "../../../dd-portal/src/reports";
import { MONEY_POLICY, RUN_CHECKS_FOR_MONEY } from "dd-core";
import { publishState, recordPublication } from "../publish";

function currentRun(): Record<string, unknown> {
  return {
    failed: false,
    money_policy: MONEY_POLICY,
    review_policy: "review-v1",
    eligibility_revision: "0",
    invoice_ids: [],
    invoice_revisions: {},
  };
}

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

describe("portal database", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let portal: Client;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_portal_test";
    ownerUrl = base.toString();
    await ensureDatabase(ownerUrl);
    await ensurePortalRoles(ownerUrl);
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
    portal = new Client({ connectionString: portalDatabaseUrl(ownerUrl) });
    await app.connect();
    await portal.connect();
    process.env.PORTAL_DATABASE_URL = portalDatabaseUrl(ownerUrl);
  }, 60_000);

  afterAll(async () => {
    await portal?.end();
    await app?.end();
    await owner?.end();
  });

  beforeEach(async () => {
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

  it("shows one customer's rows and none of the other's", async () => {
    const world = await seed();
    const invoices = await asCustomer(
      world.a,
      `SELECT invoice_number, status, disputable::text AS disputable FROM portal_invoice ORDER BY invoice_number`,
    );
    expect(invoices).toEqual([
      { invoice_number: "A-CHECKED", status: "Checked", disputable: null },
      { invoice_number: "A-OPEN", status: "Being checked", disputable: null },
      { invoice_number: "A-RECEIVED", status: "Received", disputable: null },
      { invoice_number: "A-SKIP", status: "Checked", disputable: null },
    ]);
    const findings = await asCustomer(
      world.a,
      `SELECT invoice_number, title, plain_text
       FROM portal_finding ORDER BY invoice_number, plain_text`,
    );
    expect(findings).toEqual([
      {
        invoice_number: "A-CHECKED",
        title: "Missing information",
        plain_text: "Checked against .",
      },
    ]);
    expect(JSON.stringify(findings)).not.toMatch(/\bR[1-5]\b/);
    const reports = await asCustomer(
      world.a,
      `SELECT report_number, total_amount::text AS total_amount, currency, storage_key
       FROM portal_report ORDER BY report_number`,
    );
    expect(reports).toEqual([
      { report_number: "TMR-2026-001", total_amount: "8.00", currency: "USD", storage_key: "reports/a.pdf" },
    ]);

    const other = await asCustomer(world.b, `SELECT invoice_number, status FROM portal_invoice ORDER BY invoice_number`);
    expect(other).toEqual([
      { invoice_number: "B-ATTENTION", status: "Being checked" },
      { invoice_number: "B-CHECKED", status: "Being checked" },
    ]);
    const hidden = await asCustomer(world.b, `SELECT count(*)::int AS n FROM portal_finding`);
    expect(hidden[0]?.n).toBe(0);
    const unpublishedReports = await asCustomer(world.b, `SELECT report_number FROM portal_report`);
    expect(unpublishedReports).toEqual([]);
    const failed = await asCustomer(world.c, `SELECT status FROM portal_invoice`);
    expect(failed).toEqual([{ status: "Being checked" }]);
  });

  it("returns nothing when no customer is set", async () => {
    await seed();
    for (const view of ["portal_invoice", "portal_finding", "portal_report"]) {
      const open = await portal.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${view}`);
      expect(open.rows[0]?.n, view).toBe(0);
      for (const value of ["", "not-a-uuid", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"]) {
        const rows = await asCustomer(value, `SELECT count(*)::int AS n FROM ${view}`);
        expect(rows[0]?.n, `${view} ${value}`).toBe(0);
      }
    }
  });

  it("refuses base tables and every write", async () => {
    const tables = await owner.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    );
    expect(tables.rows.length).toBeGreaterThan(0);
    for (const table of tables.rows) {
      await expectDenied(portal.query(`SELECT * FROM ${quoteTable(table.table_name)}`));
    }
    await expectDenied(portal.query(`INSERT INTO "Customer" (config_id, display_name) VALUES ('x', 'X')`));
    await expectDenied(portal.query(`UPDATE "Customer" SET display_name = display_name`));
    await expectDenied(portal.query(`DELETE FROM "Customer"`));
    await expectDenied(portal.query(`TRUNCATE "Customer"`));
    const viewWrites = await owner.query<{ can_insert: boolean; can_update: boolean; can_delete: boolean }>(
      `SELECT has_table_privilege('dd_portal', 'portal_invoice', 'INSERT') AS can_insert,
              has_table_privilege('dd_portal', 'portal_finding', 'UPDATE') AS can_update,
              has_table_privilege('dd_portal', 'portal_report', 'DELETE') AS can_delete`,
    );
    expect(viewWrites.rows[0]).toEqual({ can_insert: false, can_update: false, can_delete: false });
    await expectDenied(portal.query(`INSERT INTO portal_invoice (invoice_number, currency, status) VALUES ('x', 'USD', 'Received')`), ["42501", "55000"]);
    await expectDenied(portal.query(`UPDATE portal_finding SET title = title`), ["42501", "55000"]);
    await expectDenied(portal.query(`DELETE FROM portal_report`), ["42501", "55000"]);
  });

  it("hides findings until the rules run is published, then shows the invoice amount", async () => {
    const world = await seed();
    const before = await asCustomer(world.b, `SELECT invoice_number, plain_text FROM portal_finding`);
    expect(before).toEqual([]);
    const unpublished = await asCustomer(
      world.b,
      `SELECT status, disputable::text AS disputable FROM portal_invoice WHERE invoice_number = 'B-CHECKED'`,
    );
    expect(unpublished).toEqual([{ status: "Being checked", disputable: null }]);
    const published = await recordPublication(appSql(), world.b, "Reviewer");
    expect(published).toBe(true);
    const again = await recordPublication(appSql(), world.b, "Reviewer");
    expect(again).toBe(false);
    const event = await app.query<{ actor: string; run_id: string }>(
      `SELECT actor, payload->>'processing_run_id' AS run_id
       FROM "AuditEvent" WHERE customer_id = $1 AND action = 'results_published'`,
      [world.b],
    );
    expect(event.rows).toEqual([{ actor: "Reviewer", run_id: world.bRun }]);
    const after = await asCustomer(world.b, `SELECT invoice_number, plain_text FROM portal_finding`);
    expect(after).toEqual([{ invoice_number: "B-CHECKED", plain_text: "Billed twice." }]);
    const checked = await asCustomer(
      world.b,
      `SELECT status, disputable::text AS disputable FROM portal_invoice WHERE invoice_number = 'B-CHECKED'`,
    );
    // The old view no longer sums findings into an invoice amount: overlapping findings would count twice.
    expect(checked).toEqual([{ status: "Checked", disputable: null }]);
    const reports = await asCustomer(world.b, `SELECT report_number, storage_key FROM portal_report`);
    expect(reports).toEqual([{ report_number: "TMR-2026-002", storage_key: "reports/b.pdf" }]);
    const skipped = await asCustomer(world.a, `SELECT plain_text FROM portal_finding`);
    expect(skipped.map((row) => row.plain_text)).not.toContain("Do not show this.");
    expect(skipped.map((row) => row.plain_text)).not.toContain("Day zero only.");
  });

  it("shows publish as ready for the latest fresh run, then as published", async () => {
    const world = await seed();
    expect(await publishState(appSql(), world.b)).toEqual({ state: "ready", reason: null });
    expect(await recordPublication(appSql(), world.b, "Reviewer")).toBe(true);
    expect(await publishState(appSql(), world.b)).toEqual({ state: "published", reason: null });
    const event = await app.query(
      `SELECT 1 FROM "AuditEvent" WHERE customer_id = $1 AND action = 'results_published'`,
      [world.b],
    );
    expect(event.rowCount).toBe(1);
  });

  it("shows only open and contract findings when the published run recorded a policy", async () => {
    const world = await seed();
    await recordPublication(appSql(), world.a, "Reviewer");
    const run = await owner.query<{ id: string }>(
      `SELECT id FROM "ProcessingRun" WHERE customer_id = $1 AND kind = 'rules' AND finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1`,
      [world.a],
    );
    const runId = run.rows[0]?.id;
    if (runId === undefined) throw new Error("missing run");
    await owner.query(
      `UPDATE "ProcessingRun" SET page_records = page_records || '{"time_limit_policy":"time-limits-v1"}'::jsonb WHERE id = $1`,
      [runId],
    );
    const hidden = await asCustomer(world.a, `SELECT plain_text FROM portal_finding`);
    expect(hidden).toEqual([]);
    await owner.query(
      `UPDATE "Finding" SET time_limit = 'open' WHERE processing_run_id = $1 AND explain = 'Checked against R1.'`,
      [runId],
    );
    await owner.query(
      `UPDATE "Finding" SET time_limit = 'expired' WHERE processing_run_id = $1 AND explain = 'Day zero only.'`,
      [runId],
    );
    const invoice = await owner.query<{ id: string }>(
      `SELECT id FROM "Invoice" WHERE customer_id = $1 AND invoice_number = 'A-CHECKED'`,
      [world.a],
    );
    await insertFinding(world.a, invoice.rows[0]?.id ?? "", runId, "day1", "Contract terms.", { rule: "R3", timeLimit: "contract", amount: "1.00" });
    await insertFinding(world.a, invoice.rows[0]?.id ?? "", runId, "day1", "Outside the limit.", { rule: "R4", timeLimit: "expired", amount: "1.00" });
    const shown = await asCustomer(world.a, `SELECT plain_text FROM portal_finding ORDER BY plain_text`);
    expect(shown.map((row) => row.plain_text)).toEqual(["Checked against .", "Contract terms."]);
  });

  it("keeps dd_app able to read every customer", async () => {
    await seed();
    const rows = await app.query<{ invoice_number: string }>(`SELECT invoice_number FROM "Invoice" ORDER BY invoice_number`);
    expect(rows.rows.map((row) => row.invoice_number)).toEqual([
      "A-CHECKED",
      "A-OPEN",
      "A-RECEIVED",
      "A-SKIP",
      "B-ATTENTION",
      "B-CHECKED",
      "C-FAILED",
    ]);
  });

  it("resolves the customer from the sub and ignores the request", async () => {
    const world = await seed();
    const account = await resolvePortalCustomer("header.payload.sig", {
      verify: async () => ({ sub: "sub-a", email: "a@example.com" }),
      lookup: (sub) => lookupPortalCustomer(sub),
    });
    expect(account?.customer.customerId).toBe(world.a);
    expect(account?.email).toBe("a@example.com");
    const seen = await withPortalQuery(account!.customer, async (views) => (await views.invoices()).map((row) => row.invoice_number));
    expect(seen).toEqual(["A-CHECKED", "A-OPEN", "A-RECEIVED", "A-SKIP"]);
    const reports = await withPortalQuery(account!.customer, async (views) => await views.reports());
    expect(reports.map((row) => [row.report_number, row.total_amount, row.storage_key])).toEqual([
      ["TMR-2026-001", "8.00", "reports/a.pdf"],
    ]);
    await app.query(
      `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
       SELECT customer_id, 'Staff', 'portal_user_disabled', jsonb_build_object('portal_user_id', id::text)
       FROM "PortalUser" WHERE cognito_sub = 'sub-a'`,
    );
    expect(await lookupPortalCustomer("sub-a")).toBeNull();
    const profile = await asCustomer(world.a, `SELECT display_name FROM portal_profile`);
    expect(profile).toEqual([{ display_name: "Harbor Home Goods" }]);
  });

  it("shows customer A through the app and never customer B", async () => {
    const world = await seed();
    const account = await resolvePortalCustomer("portal-token", {
      verify: async () => ({ sub: "sub-a", email: "a@example.com" }),
      lookup: (sub) => lookupPortalCustomer(sub),
    });
    expect(account).not.toBeNull();
    const home = await loadOverview(account!);
    const homeHtml = renderToStaticMarkup(createElement(OverviewView, { model: home, hour: 9, year: 2026 }));
    expect(homeHtml).toContain("<dt>Confirmed savings</dt>");
    // Only this customer's findings reach the totals. Each total is money-v1's counted() per invoice;
    // these test invoices store no printed total, so the Validated total is being confirmed, never summed.
    expect(home.overview.realized).toEqual([]);
    expect(home.overview.validated.map((stage) => [stage.currency, stage.invoices])).toEqual([["USD", 0]]);
    // The Overview lists the customer's own recent invoices, and the unproven amount reads Unknown on the list, never a sum.
    expect(home.recent.map((row) => row.invoiceNumber)).toContain("A-CHECKED");
    expect(JSON.stringify(home)).not.toContain("B-CHECKED");
    expect(home.recent.find((row) => row.invoiceNumber === "A-CHECKED")?.mayNotOwe).toEqual({ kind: "unknown" });
    expect(homeHtml).not.toMatch(/\$8(\.00)?\b/);

    const other = await loadInvoice(account!, "B-CHECKED");
    expect(other).toBeNull();
    const missing = renderToStaticMarkup(createElement(MissingRecord));
    expect(missing).toContain("That record isn’t here.");

    const checkedId = await owner.query<{ id: string }>(
      `SELECT id FROM "Invoice" WHERE customer_id = $1 AND invoice_number = 'A-CHECKED'`,
      [world.a],
    );
    const invoiceId = checkedId.rows[0]?.id ?? "";
    // An older link by invoice number goes to the invoice's id.
    expect(await loadInvoice(account!, "A-CHECKED")).toEqual({ kind: "redirect", to: `/invoices/${invoiceId}` });
    const checked = await loadInvoice(account!, invoiceId);
    if (checked?.kind !== "detail") throw new Error("expected the invoice");
    expect(checked.detail.findings.map((finding) => finding.reason)).toEqual(["Checked against ."]);
    expect(checked.detail.findings.map((finding) => finding.status)).toEqual(["Validated"]);
    const checkedHtml = renderToStaticMarkup(createElement(InvoiceDetailView, { detail: checked.detail }));
    expect(checkedHtml).toContain("Checked against .");
    expect(checkedHtml).not.toContain("Billed twice.");

    await owner.query(
      `INSERT INTO "ProcessingRun" (customer_id, kind, started_at, finished_at, page_records)
       VALUES ($1, 'rules', now() + interval '1 minute', now() + interval '1 minute', $2::jsonb)`,
      [
        world.a,
        JSON.stringify({
          failed: false,
          settings_version: 1,
          invoice_ids: [checkedId.rows[0]?.id],
          total_disputable: { day0: [], day1: [] },
          invoices: { day0: [], day1: [] },
        }),
      ],
    );
    const reviewing = await loadInvoice(account!, invoiceId);
    if (reviewing?.kind !== "detail") throw new Error("expected the invoice");
    expect(reviewing.detail.invoice.status).toBe("Being checked");
    expect(reviewing.detail.findings).toEqual([]);
    const reviewingHtml = renderToStaticMarkup(createElement(InvoiceDetailView, { detail: reviewing.detail }));
    expect(reviewingHtml).toContain("We’re checking this invoice. The amounts and carrier details will appear after review.");
    expect(reviewingHtml).not.toContain("Checked against");
    // A validated finding needs the invoice's eligible published run, so the old view hides it too while a newer run waits.
    const stillThere = await asCustomer(world.a, `SELECT plain_text FROM portal_finding`);
    expect(stillThere).toEqual([]);

    await app.query(
      `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
       SELECT customer_id, 'Staff', 'portal_user_disabled', jsonb_build_object('portal_user_id', id::text)
       FROM "PortalUser" WHERE cognito_sub = 'sub-a'`,
    );
    const refused = await resolvePortalCustomer("portal-token", {
      verify: async () => ({ sub: "sub-a", email: "a@example.com" }),
      lookup: (sub) => lookupPortalCustomer(sub),
    });
    expect(refused).toBeNull();
  });

  it("refuses a disabled user and does not open tables from a session setting", async () => {
    const world = await seed();
    const enabled = await portal.query<{ id: string | null }>(`SELECT portal_customer_id('sub-a')::text AS id`);
    expect(enabled.rows[0]?.id).toBe(world.a);

    await portal.query("BEGIN");
    try {
      await portal.query("SELECT set_config('portal.lookup', '1', true)");
      await portal.query("SELECT set_config('portal.other', 'open', true)");
      await portal.query("SELECT set_config('app.customer_id', $1, true)", [world.a]);
      const own = await portal.query<{ invoice_number: string }>(`SELECT invoice_number FROM portal_invoice ORDER BY invoice_number`);
      expect(own.rows.map((row) => row.invoice_number)).toEqual(["A-CHECKED", "A-OPEN", "A-RECEIVED", "A-SKIP"]);
      const profile = await portal.query<{ display_name: string }>(`SELECT display_name FROM portal_profile`);
      expect(profile.rows).toEqual([{ display_name: "Harbor Home Goods" }]);
      await expectDenied(portal.query(`SELECT 1 FROM "PortalUser"`));
    } finally {
      await portal.query("ROLLBACK");
    }
    await portal.query("BEGIN");
    try {
      await portal.query("SELECT set_config('portal.lookup', '1', true)");
      await expectDenied(portal.query(`SELECT 1 FROM "AuditEvent"`));
    } finally {
      await portal.query("ROLLBACK");
    }

    const readerCanReadUsers = await owner.query<{ allowed: boolean }>(
      `SELECT has_table_privilege('dd_portal_reader', 'public."PortalUser"', 'SELECT') AS allowed`,
    );
    expect(readerCanReadUsers.rows[0]?.allowed).toBe(false);
    await owner.query("BEGIN");
    try {
      await owner.query("SET LOCAL ROLE dd_portal_reader");
      await expectDenied(owner.query(`SELECT 1 FROM "PortalUser"`));
    } finally {
      await owner.query("ROLLBACK");
    }

    await app.query(
      `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
       SELECT customer_id, 'Staff', 'portal_user_disabled', jsonb_build_object('portal_user_id', id::text)
       FROM "PortalUser" WHERE cognito_sub = 'sub-a'`,
    );
    expect(await lookupPortalCustomer("sub-a")).toBeNull();

    const profileA = await asCustomer(world.a, `SELECT display_name FROM portal_profile`);
    const profileB = await asCustomer(world.b, `SELECT display_name FROM portal_profile`);
    const open = await portal.query<{ n: number }>(`SELECT count(*)::int AS n FROM portal_profile`);
    expect(profileA).toEqual([{ display_name: "Harbor Home Goods" }]);
    expect(profileB).toEqual([{ display_name: "Sample Line Logistics" }]);
    expect(open.rows[0]?.n).toBe(0);
    const staff = await app.query<{ n: number }>(`SELECT count(*)::int AS n FROM "Customer"`);
    expect(staff.rows[0]?.n).toBe(3);

    await owner.query(`DROP POLICY dd_portal_lookup_read ON "AuditEvent"`);
    try {
      const refused = await portal.query<{ id: string | null }>(`SELECT portal_customer_id('sub-a')::text AS id`);
      expect(refused.rows[0]?.id).toBeNull();
    } finally {
      await owner.query(
        `CREATE POLICY dd_portal_lookup_read ON "AuditEvent"
           FOR SELECT TO dd_portal_lookup
           USING (true)`,
      );
    }
  });

  it("publishes the latest successful run, not an earlier one", async () => {
    const customerId = await insertCustomer("later_line", "Later Line");
    const older = await app.query<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, kind, started_at, finished_at, page_records)
       VALUES ($1, 'rules', now() - interval '2 hours', now() - interval '1 hour', $2::jsonb)
       RETURNING id`,
      [customerId, JSON.stringify(currentRun())],
    );
    const newer = await app.query<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
       VALUES ($1, 'rules', now(), $2::jsonb)
       RETURNING id`,
      [customerId, JSON.stringify(currentRun())],
    );
    expect(await recordPublication(appSql(), customerId, "Reviewer")).toBe(true);
    const event = await app.query<{ run_id: string }>(
      `SELECT payload->>'processing_run_id' AS run_id FROM "AuditEvent" WHERE customer_id = $1`,
      [customerId],
    );
    expect(event.rows[0]?.run_id).toBe(newer.rows[0]?.id);
    expect(event.rows[0]?.run_id).not.toBe(older.rows[0]?.id);
    const failedCustomer = await insertCustomer("failed_line", "Failed Line");
    await app.query(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
       VALUES ($1, 'rules', now(), '{"failed":true}'::jsonb)`,
      [failedCustomer],
    );
    expect(await recordPublication(appSql(), failedCustomer, "Reviewer")).toBe(false);
  });

  it("refuses an unpublished pre-H1 run and writes no audit event", async () => {
    const customerId = await insertCustomer("old_policy", "Old Policy");
    await app.query(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
       VALUES ($1, 'rules', now(), '{"failed":false}'::jsonb)`,
      [customerId],
    );
    expect(await recordPublication(appSql(), customerId, "Reviewer")).toBe(false);
    expect(await publishState(appSql(), customerId)).toEqual({ state: "blocked", reason: RUN_CHECKS_FOR_MONEY });
    const events = await app.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "AuditEvent" WHERE customer_id = $1 AND action = 'results_published'`,
      [customerId],
    );
    expect(events.rows[0]?.n).toBe(0);
  });

  it("refuses an unknown money policy and does not publish an older eligible run", async () => {
    const customerId = await insertCustomer("unknown_policy", "Unknown Policy");
    await app.query(
      `INSERT INTO "ProcessingRun" (customer_id, kind, started_at, finished_at, page_records)
       VALUES ($1, 'rules', now() - interval '2 hours', now() - interval '1 hour', $2::jsonb)`,
      [customerId, JSON.stringify(currentRun())],
    );
    await app.query(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
       VALUES ($1, 'rules', now(), '{"failed":false,"money_policy":"money-v0"}'::jsonb)`,
      [customerId],
    );
    expect(await recordPublication(appSql(), customerId, "Reviewer")).toBe(false);
    expect(await publishState(appSql(), customerId)).toEqual({ state: "blocked", reason: RUN_CHECKS_FOR_MONEY });
    const events = await app.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "AuditEvent" WHERE customer_id = $1`,
      [customerId],
    );
    expect(events.rows[0]?.n).toBe(0);
  });

  it("publishes a fresh money-v1 run", async () => {
    const customerId = await insertCustomer("current_policy", "Current Policy");
    const run = await app.query<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
       VALUES ($1, 'rules', now(), $2::jsonb)
       RETURNING id`,
      [customerId, JSON.stringify(currentRun())],
    );
    expect(await publishState(appSql(), customerId)).toEqual({ state: "ready", reason: null });
    expect(await recordPublication(appSql(), customerId, "Reviewer")).toBe(true);
    expect(await publishState(appSql(), customerId)).toEqual({ state: "published", reason: null });
    const event = await app.query<{ run_id: string }>(
      `SELECT payload->>'processing_run_id' AS run_id FROM "AuditEvent" WHERE customer_id = $1 AND action = 'results_published'`,
      [customerId],
    );
    expect(event.rows).toEqual([{ run_id: run.rows[0]?.id }]);
  });

  it("leaves an existing publication unchanged when a later run has no current money policy", async () => {
    const customerId = await insertCustomer("kept_publication", "Kept Publication");
    const published = await app.query<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, kind, started_at, finished_at, page_records)
       VALUES ($1, 'rules', now() - interval '2 hours', now() - interval '1 hour', $2::jsonb)
       RETURNING id`,
      [customerId, JSON.stringify(currentRun())],
    );
    expect(await recordPublication(appSql(), customerId, "Reviewer")).toBe(true);
    const before = await app.query(
      `SELECT id, actor, action, payload FROM "AuditEvent" WHERE customer_id = $1 AND action = 'results_published' ORDER BY id`,
      [customerId],
    );
    await app.query(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
       VALUES ($1, 'rules', now(), '{"failed":false}'::jsonb)`,
      [customerId],
    );
    expect(await recordPublication(appSql(), customerId, "Reviewer")).toBe(false);
    const after = await app.query(
      `SELECT id, actor, action, payload FROM "AuditEvent" WHERE customer_id = $1 AND action = 'results_published' ORDER BY id`,
      [customerId],
    );
    expect(after.rows).toEqual(before.rows);
    expect(after.rows[0]?.payload).toEqual({ processing_run_id: published.rows[0]?.id });
    expect(await publishState(appSql(), customerId)).toEqual({ state: "blocked", reason: RUN_CHECKS_FOR_MONEY });
  });

  it("leaves a published pre-H1 record unchanged", async () => {
    const customerId = await insertCustomer("published_old", "Published Old");
    const run = await app.query<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
       VALUES ($1, 'rules', now(), '{"failed":false}'::jsonb)
       RETURNING id`,
      [customerId],
    );
    // A record published before H1. results_published_guard refuses a new one, so the fixture skips triggers.
    await asFixture(owner, () =>
      owner.query(
        `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
         VALUES ($1, 'Reviewer', 'results_published', $2::jsonb)`,
        [customerId, JSON.stringify({ processing_run_id: run.rows[0]?.id })],
      ),
    );
    const before = await app.query(
      `SELECT id, actor, action, payload FROM "AuditEvent" WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(await recordPublication(appSql(), customerId, "Reviewer")).toBe(false);
    const after = await app.query(
      `SELECT id, actor, action, payload FROM "AuditEvent" WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(after.rows).toEqual(before.rows);
    expect(await publishState(appSql(), customerId)).toEqual({ state: "published", reason: null });
  });

  it("shows each finding once from the latest published run and counts the invoice once", async () => {
    const customerId = await insertCustomer("two_runs", "Two Runs");
    const invoice = await insertInvoice(customerId, "RUN-INV");
    const first = await insertRules(customerId, [{ id: invoice.id, pursue: true }], "2 hours");
    await insertFinding(customerId, invoice.id, first, "day1", "First count.");
    expect(await recordPublication(appSql(), customerId, "Reviewer")).toBe(true);

    const second = await insertRules(customerId, [{ id: invoice.id, pursue: true }]);
    await insertFinding(customerId, invoice.id, second, "day1", "Second count.");
    await insertFinding(customerId, invoice.id, second, "day1", "Second line.");
    const during = await asCustomer(customerId, `SELECT plain_text FROM portal_finding ORDER BY plain_text`);
    // While the newer run waits, the invoice is Being checked and its validated findings wait with it.
    expect(during.map((row) => row.plain_text)).toEqual([]);
    const hidden = await asCustomer(customerId, `SELECT status FROM portal_invoice`);
    expect(hidden).toEqual([{ status: "Being checked" }]);

    expect(await recordPublication(appSql(), customerId, "Reviewer")).toBe(true);
    const findings = await asCustomer(customerId, `SELECT plain_text FROM portal_finding ORDER BY plain_text`);
    expect(findings.map((row) => row.plain_text)).toEqual(["Second count.", "Second line."]);
    const summed = await asCustomer(
      customerId,
      `SELECT count(*)::int AS invoices, COALESCE(sum(disputable), 0)::text AS disputable FROM portal_invoice`,
    );
    // The two findings stay separate. The old view never adds them into one disputable amount.
    expect(summed).toEqual([{ invoices: 1, disputable: "0" }]);
  });

  it("shows a report built the way the worker builds it to that customer only, once its run is published", async () => {
    const customerId = await insertCustomer("worker_report", "Worker Report");
    const otherId = await insertCustomer("other_report", "Other Report");
    const totals = {
      total_disputable: {
        day0: [{ currency: "USD", amount: "10.00" }],
        day1: [{ currency: "USD", amount: "8.00" }],
      },
    };
    const run = await app.query<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, kind, started_at, finished_at, page_records)
       VALUES ($1, 'rules', now() - interval '1 hour', now() - interval '1 hour', $2::jsonb)
       RETURNING id`,
      [customerId, JSON.stringify({ ...currentRun(), ...totals })],
    );
    const runId = run.rows[0]?.id;
    if (runId === undefined) throw new Error("missing rules run");
    const firmId = await insertFirm(10);
    // The worker's insert (apps/dd-worker/src/report/run.ts): as dd_app, with the rules run id, through report_export_guard.
    const hash = createHash("sha256").update("TMR-2026-010").digest("hex");
    await app.query(
      `INSERT INTO "ReportExport" (
         customer_id, processing_run_id, firm_profile_id, report_number, series, year, sequence,
         settings_version, firm_version, convention, pdf_sha256, csv_sha256, pdf_key, csv_key, created_by
       ) VALUES (
         $1, $2, $3, 'TMR-2026-010', 'TMR', 2026, 10,
         1, 10, 'day1', $4, $4, 'reports/worker.pdf', 'reports/worker.csv', 'Staff'
       )`,
      [customerId, runId, firmId, hash],
    );
    const before = await asCustomer(customerId, `SELECT report_number FROM portal_report`);
    expect(before).toEqual([]);

    expect(await recordPublication(appSql(), customerId, "Reviewer")).toBe(true);
    const shown = await asCustomer(
      customerId,
      `SELECT report_number, total_amount::text AS total_amount, currency, storage_key, csv_key FROM portal_report`,
    );
    expect(shown).toEqual([
      {
        report_number: "TMR-2026-010",
        total_amount: "8.00",
        currency: "USD",
        storage_key: "reports/worker.pdf",
        csv_key: "reports/worker.csv",
      },
    ]);
    const other = await asCustomer(otherId, `SELECT report_number FROM portal_report`);
    expect(other).toEqual([]);
    const unset = await portal.query<{ n: number }>(`SELECT count(*)::int AS n FROM portal_report`);
    expect(unset.rows[0]?.n).toBe(0);

    // A later published run does not hide a report already shown.
    await app.query(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
       VALUES ($1, 'rules', now(), $2::jsonb)`,
      [customerId, JSON.stringify({ ...currentRun(), ...totals })],
    );
    expect(await recordPublication(appSql(), customerId, "Reviewer")).toBe(true);
    const kept = await asCustomer(customerId, `SELECT report_number FROM portal_report`);
    expect(kept).toEqual([{ report_number: "TMR-2026-010" }]);
  });

  it("keeps a report run that names its rules run, and hides reports whose rules run is not a published money-v1 or money-v2 run of that customer", async () => {
    const customerId = await insertCustomer("report_limits", "Report Limits");
    const otherId = await insertCustomer("report_limits_other", "Report Limits Other");
    const records = (extra: Record<string, unknown>) => ({
      ...currentRun(),
      total_disputable: { day0: [], day1: [{ currency: "USD", amount: "8.00" }] },
      ...extra,
    });
    const published = await insertRulesRecord(customerId, records({}), true);
    const unpublished = await insertRulesRecord(customerId, records({}), false);
    const oldPolicy = await insertRulesRecord(customerId, records({ money_policy: "money-v0" }), true);
    const noPolicy = await insertRulesRecord(customerId, records({ money_policy: null }), true);
    // Issued before money-v2: still listed.
    const moneyV1 = await insertRulesRecord(customerId, records({ money_policy: "money-v1" }), true);
    const failed = await insertRulesRecord(customerId, records({ failed: true }), true);
    const unfinished = await insertRulesRecord(customerId, records({}), true, false);

    await insertReport(customerId, published, "TMR-2026-020", 20, "reports/run.pdf", "report");
    await insertReport(customerId, published, "TMR-2026-021", 21, "reports/rules.pdf");
    await insertReport(customerId, unpublished, "TMR-2026-022", 22, "reports/unpublished.pdf");
    await insertReport(customerId, moneyV1, "TMR-2026-019", 19, "reports/v1.pdf");
    await insertReport(customerId, oldPolicy, "TMR-2026-023", 23, "reports/old.pdf");
    await insertReport(customerId, noPolicy, "TMR-2026-024", 24, "reports/none.pdf");
    await insertReport(customerId, failed, "TMR-2026-025", 25, "reports/failed.pdf");
    await insertReport(customerId, unfinished, "TMR-2026-026", 26, "reports/unfinished.pdf");
    // Another customer's report row that points at this customer's published run, directly or through a report run.
    await insertReport(otherId, published, "TMR-2026-027", 27, "reports/cross.pdf");
    await insertReport(otherId, published, "TMR-2026-028", 28, "reports/cross-run.pdf", "report");
    // A report run whose rules_run_id is not a run id.
    const firmId = await insertFirm(29);
    const odd = await owner.query<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
       VALUES ($1, 'report', now(), '{"rules_run_id":"not-a-uuid"}'::jsonb) RETURNING id`,
      [customerId],
    );
    await asFixture(owner, () =>
      owner.query(
        `INSERT INTO "ReportExport" (
           customer_id, processing_run_id, firm_profile_id, report_number, series, year, sequence,
           settings_version, firm_version, convention, pdf_sha256, csv_sha256, pdf_key, csv_key, created_by
         ) VALUES ($1, $2, $3, 'TMR-2026-029', 'TMR', 2026, 29, 1, 29, 'day1', $4, $4, 'reports/odd.pdf', 'reports/odd.csv', 'Staff')`,
        [customerId, odd.rows[0]?.id, firmId, createHash("sha256").update("odd").digest("hex")],
      ),
    );

    const shown = await asCustomer(customerId, `SELECT report_number, storage_key FROM portal_report ORDER BY report_number`);
    expect(shown).toEqual([
      { report_number: "TMR-2026-019", storage_key: "reports/v1.pdf" },
      { report_number: "TMR-2026-020", storage_key: "reports/run.pdf" },
      { report_number: "TMR-2026-021", storage_key: "reports/rules.pdf" },
    ]);
    const other = await asCustomer(otherId, `SELECT report_number FROM portal_report`);
    expect(other).toEqual([]);
  });

  it("lists and downloads only the signed-in customer's reports, in both formats through the same check", async () => {
    const world = await seed();
    const bReportKey = `reports/${world.b}/${randomUUID()}.pdf`;
    const aReportKey = `reports/${world.a}/${randomUUID()}.pdf`;
    const aRun = await owner.query<{ processing_run_id: string }>(
      `SELECT processing_run_id FROM "ReportExport" WHERE report_number = 'TMR-2026-001'`,
    );
    await insertReport(world.a, aRun.rows[0]!.processing_run_id, "TMR-2026-003", 3, aReportKey);
    await insertReport(world.b, world.bRun, "TMR-2026-004", 4, bReportKey);
    await asFixture(owner, () =>
      owner.query(
        `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
         VALUES ($1, 'Staff', 'results_published', jsonb_build_object('processing_run_id', $2::text))`,
        [world.b, world.bRun],
      ),
    );
    await owner.query(`INSERT INTO "PortalUser" (customer_id, cognito_sub, email) VALUES ($1, 'sub-b', 'b@example.com')`, [world.b]);
    const store = recordingStore();
    const signedIn = (sub: string) => ({
      account: () => resolvePortalCustomer("portal-token", { verify: async () => ({ sub, email: null }), lookup: (s) => lookupPortalCustomer(s) }),
      store: () => store,
    });

    // A lists only A's reports. TMR-2026-001 is a legacy fixture key and lists, but its key is not a worker key, so it does not download.
    const accountA = await signedIn("sub-a").account();
    const listA = await loadReports(accountA!.customer);
    expect(listA.map((row) => row.reportNumber)).toEqual(["TMR-2026-003", "TMR-2026-001"]);
    const html = renderToStaticMarkup(createElement(ReportListView, { rows: listA }));
    expect(html).toContain("TMR-2026-003");
    expect(html).toContain("/api/reports/TMR-2026-003?format=pdf");
    expect(html).toContain("/api/reports/TMR-2026-003?format=csv");
    expect(html).not.toContain("TMR-2026-004");
    expect(html).not.toContain(world.a);
    expect(html).not.toContain(aReportKey);
    expect(html).not.toContain(".pdf");

    for (const format of ["pdf", "csv"] as const) {
      const own = await downloadReport(`http://portal.test/api/reports/TMR-2026-003?format=${format}`, "TMR-2026-003", signedIn("sub-a"));
      expect(own.status).toBe(200);
      expect(own.headers.get("cache-control")).toBe("private, no-store");
      expect(own.headers.get("x-content-type-options")).toBe("nosniff");
      expect(own.headers.get("content-disposition")).toBe(`attachment; filename="TMR-2026-003.${format}"`);
      expect(await own.text()).toBe(aReportKey.replace(".pdf", `.${format}`));

      // A asks for B's report number: 404, the same as a report that does not exist.
      const other = await downloadReport(`http://portal.test/api/reports/TMR-2026-004?format=${format}`, "TMR-2026-004", signedIn("sub-a"));
      expect(other.status).toBe(404);
      const missing = await downloadReport(`http://portal.test/api/reports/TMR-2026-099?format=${format}`, "TMR-2026-099", signedIn("sub-a"));
      expect(missing.status).toBe(404);
      expect(await other.text()).toBe(await missing.text());
      expect(other.headers.get("cache-control")).toBe("private, no-store");

      const legacy = await downloadReport(`http://portal.test/api/reports/TMR-2026-001?format=${format}`, "TMR-2026-001", signedIn("sub-a"));
      expect(legacy.status).toBe(404);

      // B gets B's own report through the same route.
      const ownB = await downloadReport(`http://portal.test/api/reports/TMR-2026-004?format=${format}`, "TMR-2026-004", signedIn("sub-b"));
      expect(ownB.status).toBe(200);
    }
    // The viewer's inline PDF goes through the same check: A's own report inline, B's and unknown numbers 404.
    const view = (number: string, sub: string) =>
      downloadReport(`http://portal.test/api/reports/${number}?format=pdf&view=1`, number, signedIn(sub));
    const ownView = await view("TMR-2026-003", "sub-a");
    expect(ownView.status).toBe(200);
    expect(ownView.headers.get("cache-control")).toBe("private, no-store");
    expect(ownView.headers.get("content-disposition")).toBe('inline; filename="TMR-2026-003.pdf"');
    expect(await ownView.text()).toBe(aReportKey);
    const otherView = await view("TMR-2026-004", "sub-a");
    const missingView = await view("TMR-2026-099", "sub-a");
    expect([otherView.status, missingView.status, (await view("TMR-2026-001", "sub-a")).status]).toEqual([404, 404, 404]);
    expect(await otherView.text()).toBe(await missingView.text());
    // The report page's header reads the same view: A sees its own report and not B's.
    expect((await loadReport(accountA!.customer, "TMR-2026-003"))?.reportNumber).toBe("TMR-2026-003");
    expect(await loadReport(accountA!.customer, "TMR-2026-004")).toBeNull();

    // A's requests never reached B's files.
    // Only B's own two requests read B's files.
    expect(store.keys).toEqual([
      aReportKey,
      bReportKey,
      aReportKey.replace(".pdf", ".csv"),
      bReportKey.replace(".pdf", ".csv"),
      aReportKey,
    ]);

    // Signed out, or a token whose user is unknown: 401 in both formats.
    for (const format of ["pdf", "csv"] as const) {
      const unknownUser = await downloadReport(`http://portal.test/api/reports/TMR-2026-003?format=${format}`, "TMR-2026-003", signedIn("sub-unknown"));
      expect(unknownUser.status).toBe(401);
      const signedOut = await downloadReport(`http://portal.test/api/reports/TMR-2026-003?format=${format}`, "TMR-2026-003", {
        account: () => resolvePortalCustomer(null, { verify: async () => null, lookup: async () => null }),
        store: () => store,
      });
      expect(signedOut.status).toBe(401);
    }
    const signedOutView = await downloadReport("http://portal.test/api/reports/TMR-2026-003?format=pdf&view=1", "TMR-2026-003", {
      account: () => resolvePortalCustomer(null, { verify: async () => null, lookup: async () => null }),
      store: () => store,
    });
    expect(signedOutView.status).toBe(401);
    expect((await view("TMR-2026-003", "sub-unknown")).status).toBe(401);
  });

  it("does not list or download unpublished, failed, unfinished or old-policy reports, in either format", async () => {
    const customerId = await insertCustomer("report_downloads", "Report Downloads");
    await owner.query(`INSERT INTO "PortalUser" (customer_id, cognito_sub, email) VALUES ($1, 'sub-d', 'd@example.com')`, [customerId]);
    const records = (extra: Record<string, unknown>) => ({
      ...currentRun(),
      total_disputable: { day0: [], day1: [{ currency: "USD", amount: "8.00" }] },
      ...extra,
    });
    const cases: [string, string][] = [
      ["TMR-2026-040", await insertRulesRecord(customerId, records({}), true)],
      ["TMR-2026-041", await insertRulesRecord(customerId, records({}), false)],
      ["TMR-2026-042", await insertRulesRecord(customerId, records({ failed: true }), true)],
      ["TMR-2026-043", await insertRulesRecord(customerId, records({}), true, false)],
      ["TMR-2026-044", await insertRulesRecord(customerId, records({ money_policy: "money-v0" }), true)],
      ["TMR-2026-045", await insertRulesRecord(customerId, records({ money_policy: null }), true)],
    ];
    for (const [index, [number, run]] of cases.entries()) {
      await insertReport(customerId, run, number, 40 + index, `reports/${customerId}/${randomUUID()}.pdf`);
    }
    const store = recordingStore();
    const deps = {
      account: () => resolvePortalCustomer("portal-token", { verify: async () => ({ sub: "sub-d", email: null }), lookup: (s) => lookupPortalCustomer(s) }),
      store: () => store,
    };
    const account = await deps.account();
    expect((await loadReports(account!.customer)).map((row) => row.reportNumber)).toEqual(["TMR-2026-040"]);
    for (const format of ["pdf", "csv"] as const) {
      const shown = await downloadReport(`http://portal.test/api/reports/TMR-2026-040?format=${format}`, "TMR-2026-040", deps);
      expect(shown.status).toBe(200);
      for (const [number] of cases.slice(1)) {
        const refused = await downloadReport(`http://portal.test/api/reports/${number}?format=${format}`, number, deps);
        expect(refused.status, `${number} ${format}`).toBe(404);
      }
    }
    const shownView = await downloadReport("http://portal.test/api/reports/TMR-2026-040?format=pdf&view=1", "TMR-2026-040", deps);
    expect(shownView.status).toBe(200);
    for (const [number] of cases.slice(1)) {
      const refused = await downloadReport(`http://portal.test/api/reports/${number}?format=pdf&view=1`, number, deps);
      expect(refused.status, `${number} view`).toBe(404);
      expect(await loadReport(account!.customer, number), number).toBeNull();
    }
    expect(store.keys.length).toBe(3);
  });

  it("checks the report again at download time, not from the list", async () => {
    const customerId = await insertCustomer("report_recheck", "Report Recheck");
    await owner.query(`INSERT INTO "PortalUser" (customer_id, cognito_sub, email) VALUES ($1, 'sub-r', 'r@example.com')`, [customerId]);
    const run = await insertRulesRecord(
      customerId,
      { ...currentRun(), total_disputable: { day0: [], day1: [{ currency: "USD", amount: "8.00" }] } },
      true,
    );
    await insertReport(customerId, run, "TMR-2026-050", 50, `reports/${customerId}/${randomUUID()}.pdf`);
    const deps = {
      account: () => resolvePortalCustomer("portal-token", { verify: async () => ({ sub: "sub-r", email: null }), lookup: (s) => lookupPortalCustomer(s) }),
      store: () => recordingStore(),
    };
    const account = await deps.account();
    expect((await loadReports(account!.customer)).map((row) => row.reportNumber)).toEqual(["TMR-2026-050"]);
    // The run stops counting after the page was listed (test setup writes as the owner with triggers off).
    await asFixture(owner, () =>
      owner.query(`UPDATE "ProcessingRun" SET page_records = page_records || '{"failed":true}'::jsonb WHERE id = $1`, [run]),
    );
    for (const format of ["pdf", "csv"] as const) {
      const response = await downloadReport(`http://portal.test/api/reports/TMR-2026-050?format=${format}`, "TMR-2026-050", deps);
      expect(response.status).toBe(404);
    }
    const viewed = await downloadReport("http://portal.test/api/reports/TMR-2026-050?format=pdf&view=1", "TMR-2026-050", deps);
    expect(viewed.status).toBe(404);
  });

  it("shows the empty state to a customer with no reports", async () => {
    const customerId = await insertCustomer("no_reports", "No Reports");
    await owner.query(`INSERT INTO "PortalUser" (customer_id, cognito_sub, email) VALUES ($1, 'sub-e', 'e@example.com')`, [customerId]);
    const account = await resolvePortalCustomer("portal-token", {
      verify: async () => ({ sub: "sub-e", email: null }),
      lookup: (sub) => lookupPortalCustomer(sub),
    });
    const rows = await loadReports(account!.customer);
    expect(rows).toEqual([]);
    const html = renderToStaticMarkup(createElement(ReportListView, { rows }));
    expect(html).toContain("No reports yet.");
    expect(html).not.toContain("<table");
  });

  it("exposes only the portal columns and keeps the views security invoker", async () => {
    const columns = await owner.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name IN ('portal_invoice', 'portal_finding', 'portal_report')
       ORDER BY table_name, ordinal_position`,
    );
    const byView = new Map<string, string[]>();
    for (const row of columns.rows) {
      const list = byView.get(row.table_name) ?? [];
      list.push(row.column_name);
      byView.set(row.table_name, list);
    }
    expect(byView.get("portal_invoice")).toEqual(["invoice_number", "invoice_date", "currency", "status", "disputable"]);
    expect(byView.get("portal_finding")).toEqual(["invoice_number", "title", "plain_text", "currency"]);
    expect(byView.get("portal_report")).toEqual([
      "report_number",
      "issued_on",
      "total_amount",
      "currency",
      "storage_key",
      "csv_key",
    ]);
    const options = await owner.query<{ relname: string; reloptions: string[] | null }>(
      `SELECT relname, reloptions FROM pg_class
       WHERE relname IN ('portal_invoice', 'portal_finding', 'portal_report')`,
    );
    for (const row of options.rows) expect(row.reloptions ?? [], row.relname).toContain("security_invoker=true");
    const roleSql = fs.readFileSync(path.join(webRoot, "prisma/create-portal-role.sql"), "utf8");
    const lookupSql = fs.readFileSync(path.join(webRoot, "prisma/create-portal-lookup-role.sql"), "utf8");
    expect(roleSql).toContain("CREATE ROLE dd_portal LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT");
    expect(roleSql).toContain("CREATE ROLE dd_portal_lookup NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT");
    expect(lookupSql).toContain("CREATE ROLE dd_portal_lookup NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT");
    for (const sql of [roleSql, lookupSql]) {
      const statements = sql
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n");
      expect(statements.toLowerCase()).not.toContain("password");
    }
  });

  async function asCustomer(customerId: string, text: string): Promise<Record<string, unknown>[]> {
    await portal.query("BEGIN");
    try {
      await portal.query("SELECT set_config('app.customer_id', $1, true)", [customerId]);
      const result = await portal.query<Record<string, unknown>>(text);
      await portal.query("COMMIT");
      return result.rows;
    } catch (error) {
      await portal.query("ROLLBACK");
      throw error;
    }
  }

  function appSql() {
    return {
      async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
        const result = await app.query<T>(text, values === undefined ? undefined : [...values]);
        return { rows: result.rows };
      },
    };
  }

  async function seed(): Promise<{ a: string; b: string; c: string; bRun: string }> {
    const a = await insertCustomer("harbor_home", "Harbor Home Goods");
    const b = await insertCustomer("sample_line", "Sample Line Logistics");
    const c = await insertCustomer("north_pier", "North Pier");
    const aChecked = await insertInvoice(a, "A-CHECKED");
    const aReceived = await insertInvoice(a, "A-RECEIVED");
    const aOpen = await insertInvoice(a, "A-OPEN");
    const aSkip = await insertInvoice(a, "A-SKIP");
    const bChecked = await insertInvoice(b, "B-CHECKED");
    const bAttention = await insertInvoice(b, "B-ATTENTION");
    await insertInvoice(c, "C-FAILED");
    void aReceived;

    const aRun = await insertRules(a, [
      { id: aChecked.id, pursue: true },
      { id: aSkip.id, pursue: false },
    ]);
    const bRun = await insertRules(b, [{ id: bChecked.id, pursue: true }]);
    await owner.query(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
       VALUES ($1, 'rules', now(), '{"failed":true,"message":"staff detail"}'::jsonb)`,
      [c],
    );
    await owner.query(
      `INSERT INTO "ProcessingRun" (customer_id, document_id, invoice_id, kind)
       VALUES ($1, $2, $3, 'extract')`,
      [a, aOpen.documentId, aOpen.id],
    );
    await owner.query(`UPDATE "Invoice" SET unresolved = '[{"note":"staff only"}]'::jsonb WHERE id = $1`, [bAttention.id]);

    await insertFinding(a, aChecked.id, aRun, "day1", "Checked against R1.");
    await insertFinding(a, aChecked.id, aRun, "day0", "Day zero only.");
    await insertFinding(a, aSkip.id, aRun, "day1", "Do not show this.");
    await insertFinding(b, bChecked.id, bRun, "day1", "Billed twice.");
    await insertReport(a, aRun, "TMR-2026-001", 1, "reports/a.pdf");
    await insertReport(b, bRun, "TMR-2026-002", 2, "reports/b.pdf");
    await owner.query(
      `INSERT INTO "PortalUser" (customer_id, cognito_sub, email) VALUES ($1, 'sub-a', 'a@example.com')`,
      [a],
    );
    // The seeded runs are portal fixtures, not fresh runs, so the publish and report guards are skipped here.
    await asFixture(owner, () =>
      owner.query(
        `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
         VALUES ($1, 'Staff', 'results_published', jsonb_build_object('processing_run_id', $2::text))`,
        [a, aRun],
      ),
    );
    return { a, b, c, bRun };
  }

  async function insertCustomer(configId: string, name: string): Promise<string> {
    const inserted = await owner.query<{ id: string }>(
      `INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`,
      [configId, name],
    );
    const id = inserted.rows[0]?.id;
    if (id === undefined) throw new Error("missing customer");
    return id;
  }

  async function insertInvoice(customerId: string, number: string): Promise<{ id: string; documentId: string }> {
    const hash = createHash("sha256").update(number).digest("hex");
    const document = await owner.query<{ id: string }>(
      `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 128) RETURNING id`,
      [customerId, hash],
    );
    const documentId = document.rows[0]?.id;
    if (documentId === undefined) throw new Error("missing document");
    const invoice = await owner.query<{ id: string }>(
      `INSERT INTO "Invoice" (
         customer_id, document_id, invoice_number, billing_party, billed_party, currency, invoice_date, page_count
       ) VALUES ($1, $2, $3, 'Carrier', 'Customer', 'USD', DATE '2026-02-25', 1)
       RETURNING id`,
      [customerId, documentId, number],
    );
    const id = invoice.rows[0]?.id;
    if (id === undefined) throw new Error("missing invoice");
    return { id, documentId };
  }

  async function insertRules(
    customerId: string,
    invoices: { id: string; pursue: boolean }[],
    startedAgo = "0 seconds",
  ): Promise<string> {
    const line = (invoice: { id: string; pursue: boolean }, amount: string) => ({
      invoice_id: invoice.id,
      disputable: amount,
      do_not_pursue: !invoice.pursue,
      superseded_by: "",
      hold: null,
    });
    const revisions: Record<string, string> = {};
    for (const invoice of invoices) {
      revisions[invoice.id] = "0";
      const document = await owner.query<{ sha256: string }>(
        `SELECT d.sha256 FROM "Invoice" i JOIN "Document" d ON d.id = i.document_id WHERE i.id = $1`,
        [invoice.id],
      );
      const hash = document.rows[0]?.sha256;
      if (hash === undefined) throw new Error("missing document hash");
      await seedApproval(owner, customerId, {
        document_hash: hash,
        element_key: "charge_lines",
        extracted_text: null,
        outcome: "approved",
        review_policy: "review-v1",
        page: null,
        decided_by: "Ada",
        decided_at: "2026-11-18T16:00:00.000Z",
        invoice_id: invoice.id,
      });
    }
    const payload = {
      failed: false,
      money_policy: "money-v2",
      review_policy: "review-v1",
      eligibility_revision: "0",
      invoice_revisions: revisions,
      settings_version: 1,
      invoice_ids: invoices.map((invoice) => invoice.id),
      total_disputable: {
        day0: [{ currency: "USD", amount: "10.00" }],
        day1: [{ currency: "USD", amount: "8.00" }],
      },
      invoices: {
        day0: invoices.map((invoice) => line(invoice, "10.00")),
        day1: invoices.map((invoice) => line(invoice, "8.00")),
      },
    };
    const inserted = await owner.query<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, kind, started_at, finished_at, page_records)
       VALUES ($1, 'rules', now() - $3::interval, now(), $2::jsonb) RETURNING id`,
      [customerId, JSON.stringify(payload), startedAgo],
    );
    const id = inserted.rows[0]?.id;
    if (id === undefined) throw new Error("missing rules run");
    return id;
  }

  async function insertFinding(
    customerId: string,
    invoiceId: string,
    runId: string,
    convention: "day0" | "day1",
    explain: string,
    extra: { rule?: string; timeLimit?: string | null; amount?: string } = {},
  ): Promise<void> {
    // Staff validated each finding: the portal shows nothing else. One status per explanation.
    const status = await owner.query<{ id: string }>(
      `INSERT INTO "FindingStatus" (customer_id, invoice_id, rule, ground, part, line_key, status)
       VALUES ($1, $2, $3, 'missing_information', 'lines', $4, 'validated')
       ON CONFLICT (customer_id, invoice_id, rule, ground, part, line_key) DO UPDATE SET line_key = EXCLUDED.line_key
       RETURNING id`,
      [customerId, invoiceId, extra.rule ?? "R1", explain],
    );
    await owner.query(
      `INSERT INTO "Finding" (
         customer_id, invoice_id, processing_run_id, rule, rule_version, ground,
         citations, line_ids, expected, actual, disputable_amount, currency, evidence, explain, convention,
         finding_status_id, time_limit
       ) VALUES (
         $1, $2, $3, $6, 1, 'missing_information',
         '[]'::jsonb, '[]'::jsonb, 'present', 'absent', $9::numeric, 'USD', '[]'::jsonb, $4, $5, $7, $8
       )`,
      [customerId, invoiceId, runId, explain, convention, extra.rule ?? "R1", status.rows[0]?.id, extra.timeLimit ?? null, extra.amount ?? "8.00"],
    );
  }

  async function insertFirm(version: number): Promise<string> {
    const firm = await owner.query<{ id: string }>(
      `INSERT INTO "FirmProfileVersion" (version, firm_name, city_state, reply_to, signer_name, signer_title, created_by)
       VALUES ($1, 'Tidemark Recovery', 'New Haven, CT', 'disputes@tidemark.example', 'Ibrahim Kebbeh', 'Principal', 'seed')
       ON CONFLICT (version) DO UPDATE SET version = EXCLUDED.version
       RETURNING id`,
      [version],
    );
    const firmId = firm.rows[0]?.id;
    if (firmId === undefined) throw new Error("missing firm");
    return firmId;
  }

  /** A fixture rules run, optionally published. The publish guard is skipped: these runs are not meant to be fresh. */
  async function insertRulesRecord(
    customerId: string,
    records: Record<string, unknown>,
    published: boolean,
    finished = true,
  ): Promise<string> {
    const inserted = await owner.query<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
       VALUES ($1, 'rules', CASE WHEN $3::boolean THEN now() END, $2::jsonb) RETURNING id`,
      [customerId, JSON.stringify(records), finished],
    );
    const id = inserted.rows[0]?.id;
    if (id === undefined) throw new Error("missing rules run");
    if (published) {
      await asFixture(owner, () =>
        owner.query(
          `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
           VALUES ($1, 'Staff', 'results_published', jsonb_build_object('processing_run_id', $2::text))`,
          [customerId, id],
        ),
      );
    }
    return id;
  }

  /**
   * Writes a report the way the worker does: ReportExport.processing_run_id is the rules run it was built from.
   * With `via: "report"` it names a report run whose page_records.rules_run_id is the rules run instead.
   */
  async function insertReport(
    customerId: string,
    rulesRunId: string,
    number: string,
    sequence: number,
    key: string,
    via: "rules" | "report" = "rules",
  ): Promise<void> {
    const firmId = await insertFirm(sequence);
    let runId = rulesRunId;
    if (via === "report") {
      const reportRun = await owner.query<{ id: string }>(
        `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
         VALUES ($1, 'report', now(), $2::jsonb) RETURNING id`,
        [customerId, JSON.stringify({ rules_run_id: rulesRunId, firm_profile_version: sequence, actor: "Staff" })],
      );
      const reportRunId = reportRun.rows[0]?.id;
      if (reportRunId === undefined) throw new Error("missing report run");
      runId = reportRunId;
    }
    const hash = createHash("sha256").update(number).digest("hex");
    await asFixture(owner, () => owner.query(
      `INSERT INTO "ReportExport" (
         customer_id, processing_run_id, firm_profile_id, report_number, series, year, sequence,
         settings_version, firm_version, convention, pdf_sha256, csv_sha256, pdf_key, csv_key, created_by
       ) VALUES (
         $1, $2, $3, $4, 'TMR', 2026, $5,
         1, $5, 'day1', $6, $6, $7, $8, 'Staff'
       )`,
      [customerId, runId, firmId, number, sequence, hash, key, key.replace(".pdf", ".csv")],
    ));
  }
});

/** Hands back the key it was asked for as the file body, and records every key read. */
function recordingStore(): { keys: string[]; get(key: string): Promise<ReadableStream<Uint8Array>> } {
  const keys: string[] = [];
  return {
    keys,
    async get(key) {
      keys.push(key);
      return new Blob([key]).stream();
    },
  };
}

/** Test setup only: the owner writes a fixture row with triggers off, the way seedApproval does. */
async function asFixture(owner: Client, write: () => Promise<unknown>): Promise<void> {
  await owner.query("BEGIN");
  try {
    await owner.query("SET LOCAL session_replication_role = replica");
    await write();
    await owner.query("COMMIT");
  } catch (error) {
    await owner.query("ROLLBACK");
    throw error;
  }
}

function portalDatabaseUrl(ownerUrl: string): string {
  const url = new URL(ownerUrl);
  url.username = "dd_portal";
  url.password = "dd_portal_test";
  return url.toString();
}

function quoteTable(table: string): string {
  if (!/^[A-Za-z_]+$/.test(table)) throw new Error("unexpected table name");
  return `"${table}"`;
}

async function expectDenied(run: Promise<unknown>, codes: readonly string[] = ["42501"]): Promise<void> {
  try {
    await run;
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
    expect(codes, code).toContain(code);
    return;
  }
  throw new Error(`expected SQLSTATE ${codes.join(" or ")}`);
}

async function ensurePortalRoles(url: string): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const existing = await client.query<{ rolname: string }>(
      `SELECT rolname FROM pg_roles WHERE rolname IN ('dd_app', 'dd_portal', 'dd_portal_reader', 'dd_portal_lookup')`,
    );
    const names = new Set(existing.rows.map((row) => row.rolname));
    if (!names.has("dd_app")) await createRole(client, `CREATE ROLE dd_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    if (!names.has("dd_portal")) await createRole(client, `CREATE ROLE dd_portal LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    if (!names.has("dd_portal_reader")) {
      await createRole(client, `CREATE ROLE dd_portal_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    }
    if (!names.has("dd_portal_lookup")) {
      await createRole(client, `CREATE ROLE dd_portal_lookup NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    }
    await client.query(`GRANT dd_portal_reader TO CURRENT_USER`);
    await client.query(`GRANT dd_portal_lookup TO CURRENT_USER`);
  } finally {
    await client.end();
  }
}

async function createRole(client: Client, sql: string): Promise<void> {
  try {
    await client.query(sql);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && (error.code === "42710" || error.code === "23505")) {
      return;
    }
    throw error;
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
