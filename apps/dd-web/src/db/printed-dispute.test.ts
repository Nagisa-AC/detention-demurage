import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DISPUTE_TEMPLATE_VERSION, ELEMENT_KEYS, PRINTED_RULE_VERSION, type ElementKey } from "dd-core";
import { Client } from "pg";
import { resolvePortalCustomer, withPortalDisputes } from "portal";
import type { CarrierEmail } from "portal/dispute-mail";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { addDisputeContact } from "../dispute-contacts";
import { readDraftPreview } from "../dispute-draft-preview";
import { generateDisputeDrafts, type DraftResult } from "../dispute-drafts";
import { prepareDisputePackage } from "../dispute-packages";
import { addApprover, recordAuthorization, recordLegalName, recordRepresentation, recordRepresentationEvidence } from "../dispute-representation";
import { sendDisputePackage } from "../dispute-sending";
import { reauthorizeFinding, setFindingBack, transitionFinding } from "../finding-status";
import { loadFindingDetail } from "../findings-data";
import { recordPublication } from "../publish";
import { recordApproval, recordBillingParty, type ReviewSql } from "../review-data";
import { runCustomerChecks } from "../rules-run";
import { insertSettingsVersion } from "../settings";
import { appDatabaseUrl, testDatabaseUrl } from "./guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./test-role";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));
vi.mock("../app/(signed-in)/customers/dispute-package-actions", () => new Proxy({}, { has: () => true, get: (_, key) => (key === "then" ? undefined : async () => ({ message: "" })) }));
vi.mock("../app/(signed-in)/customers/finding-status-actions", () => new Proxy({}, { has: () => true, get: (_, key) => (key === "then" ? undefined : async () => ({ message: "" })) }));
const { DisputeDraftPreviewView } = await import("../app/(signed-in)/customers/dispute-draft-preview-view");
const { StatusPanel } = await import("../app/(signed-in)/customers/finding-status-panel");

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ADA = { name: "Ada", sub: "sub-ada" };
const LEGAL = "Harbor Home Goods LLC";
const FROM = "audits@tidemarkaudit.com";
const LINE_EMAIL = "disputes@example-line.test";
const REMINDER = "No contract is on file for these dates. Ask the customer if one applies before you send this.";

type Line = { from: string; to: string; days: number; rate: string; amount: string };
type Spec = { number: string; date?: string; elements?: Partial<Record<ElementKey, string>>; lines: Line[] };
type World = { customerId: string; configId: string; settingsVersion: number; invoices: string[] };
type Finding = { id: string; run_id: string; status_id: string; rule: string; rule_version: number; amount: string; expected: string; status: string; invoice_id: string };

const TIERS = "150.00 USD per day for the first 4 charged days, then 250.00 USD per day";
const FLAT = "150.00 USD and 250.00 USD per day as billed";

/** 4 days at 150.00, then 4 at 250.00. */
function lines(from: number): Line[] {
  const day = (offset: number) => `2026-02-${String(from + offset).padStart(2, "0")}`;
  return [
    { from: day(0), to: day(3), days: 4, rate: "150.00", amount: "600.00" },
    { from: day(4), to: day(7), days: 4, rate: "250.00", amount: "1000.00" },
  ];
}

/** SYN-1004: free time February 10 to 14, charged from February 13. */
const SYN1004: Spec = {
  number: "SYN-1004",
  elements: { container_availability_date: "2026-02-10", free_time_start: "2026-02-10", free_time_end: "2026-02-14", free_time_days: "5 days", rates: TIERS },
  lines: lines(13),
};
/** Charged from February 11. Free time February 12 to 14 of 3 days: one question, the charge before it starts. */
const ONE_FLAG: Spec = {
  number: "SYN-1101",
  elements: { container_availability_date: "2026-02-10", free_time_start: "2026-02-12", free_time_end: "2026-02-14", free_time_days: "3 days", rates: TIERS },
  lines: lines(11),
};
/** The same with 2 free days printed: February 12 may be day 0 as well. */
const TWO_FLAGS: Spec = { ...ONE_FLAG, elements: { ...ONE_FLAG.elements, free_time_days: "2 days" } };
/** An earlier invoice that already charged February 17 and 18, 500.00 of the invoices above. */
const EARLIER: Spec = { number: "SYN-1099", date: "2026-02-21", elements: { free_time_end: "2026-02-09", free_time_start: "2026-02-05", free_time_days: "5 days", container_availability_date: "2026-02-05", rates: "USD 250.00 per day" }, lines: [{ from: "2026-02-17", to: "2026-02-18", days: 2, rate: "250.00", amount: "500.00" }] };

const TWO_CONFLICTS =
  "The free time printed on the invoice conflicts in more than one way: the invoice charges days before its printed free time starts; the invoice charges the printed free time's start, which may be day 0 rather than a free day.";

/**
 * Free time read from the invoice itself, from the real checks to the carrier's inbox: what staff may validate and
 * approve, what the email holds, what is left out and said to be left out, and how a finding no email can be written
 * for is set back. No contract on file covers these invoices.
 */
describe("dispute emails for printed free time (dispute-email-v4)", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let seq = 0;
  const bytesBySha = new Map<string, Uint8Array>();

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_printed_dispute_test";
    ownerUrl = base.toString();
    await dropDatabase(ownerUrl);
    await ensureDatabase(ownerUrl);
    await ensureRoles(ownerUrl);
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], { cwd: webRoot, env: { ...process.env, DATABASE_URL: ownerUrl }, stdio: "inherit" });
    owner = new Client({ connectionString: ownerUrl });
    await owner.connect();
    await allowDdAppLogin(owner);
    app = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    await app.connect();
    const portal = new URL(ownerUrl);
    portal.username = "dd_portal";
    portal.password = "dd_portal_test";
    process.env.PORTAL_DATABASE_URL = portal.toString();
    process.env.DISPUTE_FROM = FROM;
  }, 180_000);

  afterAll(async () => {
    delete process.env.PORTAL_DATABASE_URL;
    delete process.env.DISPUTE_FROM;
    await app?.end();
    await owner?.end();
  });

  it("writes the plan's first email from the real checks, and reminds staff, not the carrier, to ask about a contract", async () => {
    const w = await world([SYN1004]);
    const [r3] = await check(w);
    expect(r3).toMatchObject({ rule: "R3", rule_version: PRINTED_RULE_VERSION, amount: "500.00" });
    await validate(w, required(r3));
    expect(await generate(w)).toMatchObject([{ outcome: "created" }]);
    const version = await latest(inv(w, 0));
    expect(version).toMatchObject({ template_version: "dispute-email-v4", requested_amount: "500.00" });
    expect(version.body).toContain(
      'The invoice shows these rates: "150.00 USD per day for the first 4 charged days, then 250.00 USD per day". Applying those rates from February 15, 2026, the day after free time ends, gives 4 days at USD 150.00 and 2 days at USD 250.00, a total of USD 1,100.00. Please review the difference.',
    );
    const page = await emailPage(w, 0);
    expect(page).toContain(REMINDER);
    expect(page).not.toContain("left out of this email");
    // The reminder is on the staff page alone: nothing stored with the draft holds it.
    const stored = await owner.query<{ v: string }>(`SELECT to_jsonb(v)::text AS v FROM "DisputeDraftVersion" v WHERE v.customer_id = $1`, [w.customerId]);
    for (const row of stored.rows) expect(row.v).not.toMatch(/contract is on file|ask the customer/i);
  });

  it("asks for free days and days an earlier invoice billed, 500.00 each, and explains both parts of the 1,000.00", async () => {
    // December 6 to 11, 6 days at 250.00. Free time ends December 7, and December 10 and 11 were billed before.
    const elements = { container_availability_date: "2026-12-03", free_time_start: "2026-12-03", free_time_end: "2026-12-07", free_time_days: "5 days", rates: "USD 250.00 per day" };
    const w = await world([
      { number: "SYN-1201", date: "2026-12-12", elements, lines: [{ from: "2026-12-10", to: "2026-12-11", days: 2, rate: "250.00", amount: "500.00" }] },
      { number: "SYN-1202", date: "2026-12-14", elements, lines: [{ from: "2026-12-06", to: "2026-12-11", days: 6, rate: "250.00", amount: "1500.00" }] },
    ]);
    const found = await check(w);
    expect(found.map((item) => [item.invoice_id === inv(w, 1), item.rule, item.amount])).toEqual([[true, "R3", "500.00"], [true, "R5", "500.00"]]);
    for (const item of found) {
      await validate(w, item);
      await approve(w, item);
    }
    await representation(w);
    expect((await generate(w))[1]).toMatchObject({ outcome: "created" });
    const version = await latest(inv(w, 1));
    expect(version.requested_amount).toBe("1000.00");
    const sent = await prepareApproveSend(w, 1);
    for (const body of [version.body, sent.text]) {
      expect(body).toContain("The invoice total is USD 1,500.00.");
      expect(body).toContain("The charges for December 6 through December 7, 2026 (2 days) are within that free time");
      expect(body).toContain("Invoice SYN-1201 dated December 12, 2026 also charges demurrage for this container from December 10 through December 11, 2026.");
      expect(body).toContain("The amount requested below is USD 1,000.00: USD 500.00 for item 1 and USD 500.00 for item 2. Each day is counted once.");
      expect(body).toContain("We request a review and adjustment of USD 1,000.00 on this invoice.");
      expect(body).not.toMatch(/contract|tariff/i);
    }
  });

  it("accepts a finding with one question, and asks it in the email", async () => {
    const w = await world([ONE_FLAG]);
    const [r3] = await check(w);
    expect(r3).toMatchObject({ rule: "R3", amount: "450.00" });
    await validate(w, required(r3));
    await approve(w, required(r3));
    expect(await generate(w)).toMatchObject([{ outcome: "created" }]);
    const version = await latest(inv(w, 0));
    expect(version.requested_amount).toBe("450.00");
    expect(version.body).toContain("The invoice also charges February 11, 2026 (1 day), before that free time starts. Please clarify the basis for that charge. It is not part of the amount requested below.");
  });

  it("refuses to validate a finding with two conflicts, says why, and sends the invoice's other finding without it", async () => {
    const w = await world([EARLIER, TWO_FLAGS]);
    const found = (await check(w)).filter((item) => item.invoice_id === inv(w, 1));
    expect(found.map((item) => [item.rule, item.amount])).toEqual([["R3", "300.00"], ["R5", "500.00"]]);
    const [r3, r5] = [required(found[0]), required(found[1])];
    const refused = `${TWO_CONFLICTS} It can't go in a dispute email.`;
    await expect(validate(w, r3)).rejects.toThrow(refused);
    expect(await status(r3)).toBe("identified");
    // The page gives the same reason in place of the button.
    const panel = await findingPage(w, r3);
    expect(panel).toContain(`${TWO_CONFLICTS} It can't be validated or go in a dispute email. It stays Identified, and its amount is not requested.`);
    expect(panel).not.toContain("Mark validated");
    expect(panel).not.toContain("Set back to Identified");

    await validate(w, r5);
    await approve(w, r5);
    await representation(w);
    expect((await generate(w))[1]).toMatchObject({ outcome: "created" });
    const version = await latest(inv(w, 1));
    expect(version.requested_amount).toBe("500.00");
    expect(version.body).not.toMatch(/free time|300\.00/i);
    const page = await emailPage(w, 1);
    expect(page).toContain("1 finding is left out of this email. Only one initial dispute can be sent per invoice, so a finding left out now can't be sent on its own later. R3 · USD 300.00 Its status is identified.");
    expect(page).toContain(TWO_CONFLICTS);
    expect(page.indexOf("left out of this email")).toBeLessThan(page.indexOf("Prepare for customer approval"));
    // This email does not rest on printed free time.
    expect(page).not.toContain(REMINDER);

    const sent = await prepareApproveSend(w, 1);
    expect(sent.text).toContain("USD 500.00");
    expect(await status(r5)).toBe("disputed");
    expect(await status(r3)).toBe("identified");
    // Sent findings can't be set back, and neither can one that was never validated.
    await expect(setBack(w, r5)).rejects.toThrow("Only a finding whose printed free time conflicts in more than one way can be set back.");
    await expect(setBack(w, r3)).rejects.toThrow("A finding cannot go from identified back to identified.");
  });

  it("keeps the staff reminder out of the package, the portal and the email that is sent", async () => {
    const w = await world([SYN1004]);
    const [r3] = await check(w);
    await validate(w, required(r3));
    await approve(w, required(r3));
    await representation(w);
    await generate(w);
    expect(await emailPage(w, 0)).toContain(REMINDER);
    const sent = await prepareApproveSend(w, 0);
    for (const text of [sent.text, sent.subject, sent.portal]) expect(text).not.toMatch(/contract|tariff|ask the customer/i);
    expect(sent.text).toContain("USD 500.00");
  });

  it("resolves a finding that conflicts only after it was approved: set back with a reason, and the rest goes ahead", async () => {
    const w = await world([EARLIER, ONE_FLAG]);
    const before = (await check(w)).filter((item) => item.invoice_id === inv(w, 1));
    for (const item of before) {
      await validate(w, item);
      await approve(w, item);
    }
    await representation(w);
    await generate(w);
    // February 12 to 14 are free (450.00). February 17 and 18 are charged again, and with a question open the
    // charged days outside free time stay as billed: 500.00.
    const first = await latest(inv(w, 1));
    expect(first.requested_amount).toBe("950.00");
    const packageId = await prepare(w, 1);
    const approvedText = await packageRow(packageId);

    // The reviewer corrects the printed free days to 2. The checks now find two conflicts.
    await correct(w, 1, "free_time_days", "2 days");
    const after = (await check(w)).filter((item) => item.invoice_id === inv(w, 1));
    const r3 = required(after.find((item) => item.rule === "R3"));
    expect([r3.amount, r3.status]).toEqual(["300.00", "approved"]);
    await expect(reauthorize(w, r3)).rejects.toThrow(TWO_CONFLICTS);
    const panel = await findingPage(w, r3);
    expect(panel).toContain("Set back to Identified");
    expect(panel).not.toContain("Re-authorize");
    // It is not dropped for them, and dropping it is still refused: the checks find it.
    await expect(transitionFinding(sqlOf(app), { customerId: w.customerId, findingStatusId: r3.status_id, step: { to: "dropped", actor: "Ada", reason: "x" } })).rejects.toThrow("no longer find it");

    await expect(setBack(w, r3, { reason: "  " })).rejects.toThrow("Setting a finding back needs a reason.");
    await expect(setBack(w, r3, { runId: required(before[0]).run_id })).rejects.toThrow("Run the checks again first");
    await setBack(w, r3);
    const row = await owner.query(`SELECT * FROM "FindingStatus" WHERE id = $1`, [r3.status_id]);
    expect(row.rows[0]).toMatchObject({ status: "identified", approved_convention: null, approved_by: null, authorized_claim: null, authorized_amount: null, authorized_by: null });
    // The authorization stays as history, but no longer reads as one.
    expect(await count("FindingAuthorization", "finding_status_id", r3.status_id)).toBe(1);
    expect(await findingPage(w, r3)).not.toContain("Authorized 450.00");
    const audit = await owner.query<{ actor: string; payload: Record<string, unknown> }>(
      `SELECT actor, payload FROM "AuditEvent" WHERE customer_id = $1 AND payload->>'finding_status_id' = $2 AND payload->>'to' = 'identified'`,
      [w.customerId, r3.status_id],
    );
    expect(audit.rows).toMatchObject([{ actor: "Ada", payload: { from: "approved", reason: "The carrier's free days conflict.", by_sub: ADA.sub } }]);

    // The package the customer could have approved ends, word for word as it was, and the new email asks for the rest.
    const lapse = await owner.query<{ reason: string }>(`SELECT reason FROM "DisputePackageLapse" WHERE package_id = $1`, [packageId]);
    expect(lapse.rows).toHaveLength(1);
    expect(await packageRow(packageId)).toEqual(approvedText);
    expect((await generate(w))[1]).toMatchObject({ outcome: "created" });
    expect((await latest(inv(w, 1))).requested_amount).toBe("500.00");
    expect(await emailPage(w, 1)).toContain("R3 · USD 300.00 Its status is identified.");
    await prepareApproveSend(w, 1);

    // Corrected again, the finding can be validated and approved like any other.
    await correct(w, 1, "free_time_days", "3 days");
    const again = required((await check(w)).find((item) => item.status_id === r3.status_id));
    await validate(w, again);
    await approve(w, again);
    expect(await status(again)).toBe("approved");
  });

  it("frees an email held back by a finding validated or approved before this check existed", async () => {
    for (const step of ["validated", "approved"] as const) {
      const w = await world([EARLIER, TWO_FLAGS]);
      const found = (await check(w)).filter((item) => item.invoice_id === inv(w, 1));
      const [r3, r5] = [required(found[0]), required(found[1])];
      await validate(w, r5);
      // The app before this change did not look: the database alone lets both steps through.
      await app.query(`UPDATE "FindingStatus" SET status = 'validated' WHERE id = $1`, [r3.status_id]);
      if (step === "approved") {
        await expect(approve(w, r3)).rejects.toThrow(TWO_CONFLICTS);
        await app.query(`SELECT approve_finding($1, $2, $3, $4, $5, 'day1', 'staff', 'Before v4')`, [w.customerId, r3.status_id, r3.run_id, ADA.sub, ADA.name]);
      }
      // The draft refuses the whole invoice, and the page names the finding and the way out.
      const refused = (await generate(w))[1];
      expect(refused).toMatchObject({ outcome: "failed", reason: "facts_unavailable" });
      expect(refused?.detail).toContain("conflicts in more than one way");
      expect(await emailPage(w, 1)).toContain(`R3 holds back this email. ${TWO_CONFLICTS} Open the finding and set it back to Identified.`);
      await setBack(w, r3);
      expect((await generate(w))[1]).toMatchObject({ outcome: "created" });
      expect((await latest(inv(w, 1))).requested_amount).toBe("500.00");
    }
  });

  it("sets back only what it is for: never a finding with one question, another customer's, or one behind stale checks", async () => {
    const w = await world([ONE_FLAG]);
    const other = await world([TWO_FLAGS]);
    const one = required((await check(w))[0]);
    await validate(w, one);
    await expect(setBack(w, one)).rejects.toThrow("Only a finding whose printed free time conflicts in more than one way can be set back.");
    const direct = (customerId: string, item: Finding) =>
      app.query(`SELECT set_finding_back_to_identified($1, $2, $3, $4, $5, 'Because')`, [customerId, item.status_id, item.run_id, ADA.sub, ADA.name]);
    await expect(direct(w.customerId, one)).rejects.toThrow("conflicts in more than one way");
    const two = required((await check(other))[0]);
    await app.query(`UPDATE "FindingStatus" SET status = 'validated' WHERE id = $1`, [two.status_id]);
    await expect(direct(w.customerId, two)).rejects.toThrow("That finding status was not found.");
    await correct(other, 0, "bl_number", "SYN-BL-9");
    await expect(direct(other.customerId, two)).rejects.toThrow("Run the checks again first");
    expect(await status(two)).toBe("validated");
    // dd_app can't write the status itself.
    await expect(app.query(`UPDATE "FindingStatus" SET status = 'identified' WHERE id = $1`, [two.status_id])).rejects.toThrow("cannot go from validated to identified");
  });

  it("refuses the old finding when the printed free time changes and the amount does not, until the checks run again", async () => {
    const w = await world([SYN1004]);
    const old = required((await check(w))[0]);
    expect(old.amount).toBe("500.00");
    await correct(w, 0, "free_time_start", "2026-02-11");
    await correct(w, 0, "free_time_days", "4 days");
    await expect(validate(w, old)).rejects.toThrow("Something changed after the latest checks. Run the checks again.");
    expect(await generate(w)).toMatchObject([{ outcome: "waiting", reason: "checks_stale" }]);
    expect(await findingPage(w, old)).not.toContain("Mark validated");

    const fresh = required((await check(w))[0]);
    expect(fresh).toMatchObject({ amount: "500.00", status_id: old.status_id });
    await validate(w, fresh);
    expect(await generate(w)).toMatchObject([{ outcome: "created" }]);
    expect((await latest(inv(w, 0))).body).toContain("The invoice shows free time from February 11 through February 14, 2026.");
  });

  it("refuses a finding from the rule before this release until the checks run again", async () => {
    const w = await world([SYN1004]);
    const old = required((await check(w))[0]);
    await validate(w, old);
    await asReplica(() => owner.query(`UPDATE "Finding" SET rule_version = 3 WHERE customer_id = $1`, [w.customerId]));
    expect(await generate(w)).toMatchObject([{ outcome: "failed", reason: "unknown_rule_version" }]);
    await expect(approve(w, old)).rejects.toThrow("Run the checks again.");
    expect(await emailPage(w, 0)).toContain("R3 holds back this email.");
    // The query for the rollout finds it, and finds nothing once the checks ran.
    expect((await affected()).filter((row) => row.customer_id === w.customerId)).toMatchObject([{ invoice_number: "SYN-1004", why: "older printed rule" }]);
    await check(w);
    expect(await generate(w)).toMatchObject([{ outcome: "created" }]);
    expect((await affected()).filter((row) => row.customer_id === w.customerId)).toEqual([]);
  });

  it("sends conflicting rate currencies to review instead of falling back to the billed rates", async () => {
    const flat: Spec = { ...SYN1004, elements: { ...SYN1004.elements, rates: "USD 150.00 EUR per day" } };
    const w = await world([flat, { ...elsewhere(SYN1004), number: "SYN-1005", elements: { ...SYN1004.elements, rates: FLAT, container_number: "SLLU0000027" } }]);
    const found = await check(w);
    expect(found.map((item) => [item.invoice_id === inv(w, 0), item.rule, item.amount])).toEqual([[false, "R3", "300.00"]]);
    const run = await owner.query<{ text: string }>(
      `SELECT page_records::text AS text FROM "ProcessingRun" WHERE customer_id = $1 AND kind = 'rules' ORDER BY finished_at DESC, id DESC LIMIT 1`,
      [w.customerId],
    );
    expect(run.rows[0]?.text).toContain("the rates printed name another currency");
  });

  it("the rollout finds currency conflicts without a printed finding and leaves ordinary prose alone", async () => {
    const cases = [
      ["SLLU0000011", "250.00 per day (EUR)"],
      ["SLLU0000027", "HK$250 per day"],
      ["SLLU0000032", "250 Canadian dollars per day"],
      ["SLLU0000048", "¥250 per day"],
      ["SLLU0000053", "Rates in QAR: 250"],
      ["SLLU0000069", "Try the top rate of $250 per day"],
      ["SLLU0000074", "US$250 per day"],
    ] as const;
    const w = await world(cases.map(([container_number, rates], i) => ({
      ...SYN1004, number: `RATE-${i}`,
      elements: { ...SYN1004.elements, rates, container_number },
      lines: [{ from: "2026-02-13", to: "2026-02-18", days: 6, rate: "250.00", amount: "1500.00" }],
    })));
    const findings = (await check(w)).filter((f) => f.rule === "R3");
    expect(findings.map((f) => f.invoice_id).sort()).toEqual(w.invoices.slice(5).sort());
    const rows = (await affected()).filter((row) => row.customer_id === w.customerId);
    expect(rows).toMatchObject(["RATE-0", "RATE-1", "RATE-2", "RATE-3", "RATE-4"].map((invoice_number) => ({
      invoice_number, why: "rates name a currency", rule_version: null, finding_amount: null,
    })));
  });

  it("validating and new checks at the same moment never leave a two-conflict finding validated by the old checks", async () => {
    const w = await world([ONE_FLAG]);
    const old = required((await check(w))[0]);
    await correct(w, 0, "free_time_days", "2 days");
    const second = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    await second.connect();
    try {
      // The checks hold the customer lock when staff press the button: it waits, then reads the new finding.
      let release = (): void => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked = (): void => undefined;
      const atLock = new Promise<void>((resolve) => (locked = resolve));
      const slow: ReviewSql = {
        async query(text, values) {
          if (text.trim() === "COMMIT") {
            const stored = await sqlOf(second).query<{ n: number }>(`SELECT count(*)::int AS n FROM "Finding" WHERE finding_status_id = $1`, [old.status_id]);
            if ((stored.rows[0]?.n ?? 0) > 2) {
              locked();
              await held;
            }
          }
          return sqlOf(second).query(text, values);
        },
      };
      const checks = runCustomerChecks(slow, w.customerId);
      await atLock;
      let settled = false;
      const pressed = validate(w, old).finally(() => (settled = true));
      pressed.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);
      release();
      await checks;
      await expect(pressed).rejects.toThrow(TWO_CONFLICTS);
      expect(await status(old)).toBe("identified");
    } finally {
      await second.end();
    }
  });

  // -------------------------------------------------------------------------

  async function world(specs: Spec[]): Promise<World> {
    seq += 1;
    const configId = `printed_${seq}`;
    const customer = await owner.query<{ id: string }>(`INSERT INTO "Customer" (config_id, display_name) VALUES ($1, 'Harbor Home Goods') RETURNING id`, [configId]);
    const customerId = required(customer.rows[0]?.id);
    const settings = await insertSettingsVersion(sqlOf(app), { customerId, yaml: settingsYaml(configId), actor: "Ada" });
    if (!settings.ok) throw new Error(JSON.stringify(settings.problems));
    const w: World = { customerId, configId, settingsVersion: settings.version, invoices: [] };
    for (const spec of specs) {
      const sha = storedBytes(randomBytes(64));
      const document = await owner.query<{ id: string }>(
        `INSERT INTO "Document" (customer_id, sha256, byte_size, storage_key) VALUES ($1::uuid, $2::text, 64, 'documents/' || $1::uuid || '/' || $2::text || '.pdf') RETURNING id`,
        [customerId, sha],
      );
      const invoiceId = await storeInvoice(app, { customerId, documentId: required(document.rows[0]?.id) }, spec);
      w.invoices.push(invoiceId);
      await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [customerId, invoiceId, ADA.sub]);
      expect(
        await recordBillingParty(sqlOf(app), {
          invoiceId, expectedRevision: Number(await revision(invoiceId)), partyId: "sample_line", actor: ADA.name, reviewerSub: ADA.sub, at: new Date().toISOString(), backfill: false,
        }),
      ).toEqual({ ok: true });
      await approveInvoice(w, invoiceId);
    }
    return w;
  }

  async function approveInvoice(w: World, invoiceId: string): Promise<void> {
    expect(
      await recordApproval(sqlOf(app), { invoiceId, reviewer: ADA, expectedRevision: Number(await revision(invoiceId)), partyId: "sample_line", settingsVersion: w.settingsVersion }),
    ).toEqual({ ok: true });
  }

  /** A reviewer corrects one value, and the invoice is approved again. */
  async function correct(w: World, index: number, key: ElementKey, value: string): Promise<void> {
    await app.query(`SELECT record_element_state($1::uuid, $2::uuid, $3::bigint, $4, 'correct', $5, $6, 1, NULL, NULL, $7, $8)`, [
      w.customerId, inv(w, index), await revision(inv(w, index)), key, value, /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null, ADA.sub, ADA.name,
    ]);
    await approveInvoice(w, inv(w, index));
  }

  /** The real checks, published. Returns the chosen convention's findings on the latest run. */
  async function check(w: World): Promise<Finding[]> {
    await runCustomerChecks(sqlOf(app), w.customerId);
    expect(await recordPublication(sqlOf(app), w.customerId, "Ada")).toBe(true);
    const rows = await owner.query<Finding>(
      `WITH run AS (SELECT id, page_records FROM "ProcessingRun" WHERE customer_id = $1 AND kind = 'rules' ORDER BY finished_at DESC, id DESC LIMIT 1)
       SELECT f.id, f.processing_run_id AS run_id, f.finding_status_id AS status_id, f.rule, f.rule_version, f.disputable_amount::text AS amount, f.expected, s.status, f.invoice_id
       FROM run JOIN "Finding" f ON f.processing_run_id = run.id JOIN "FindingStatus" s ON s.id = f.finding_status_id
       WHERE f.convention = portal_chosen_convention(run.page_records) ORDER BY f.rule, f.id`,
      [w.customerId],
    );
    return rows.rows;
  }

  async function validate(w: World, item: Finding): Promise<void> {
    await transitionFinding(sqlOf(app), { customerId: w.customerId, findingStatusId: item.status_id, step: { to: "validated", actor: "Ada" } });
  }

  async function approve(w: World, item: Finding): Promise<void> {
    await transitionFinding(sqlOf(app), {
      customerId: w.customerId, findingStatusId: item.status_id,
      step: { to: "approved", actor: "Ada", sub: ADA.sub, runId: item.run_id, source: "staff", convention: "day1", instructionNote: "Call with the customer" },
    });
  }

  async function reauthorize(w: World, item: Finding): Promise<void> {
    await reauthorizeFinding(sqlOf(app), { customerId: w.customerId, findingStatusId: item.status_id, runId: item.run_id, reviewer: ADA, source: "staff", reference: "Call" });
  }

  async function setBack(w: World, item: Finding, over: Partial<{ runId: string; reason: string }> = {}): Promise<void> {
    await setFindingBack(sqlOf(app), { customerId: w.customerId, findingStatusId: item.status_id, runId: over.runId ?? item.run_id, reviewer: ADA, reason: over.reason ?? "The carrier's free days conflict." });
  }

  async function status(item: Finding): Promise<string> {
    const row = await owner.query<{ status: string }>(`SELECT status FROM "FindingStatus" WHERE id = $1`, [item.status_id]);
    return required(row.rows[0]).status;
  }

  async function generate(w: World): Promise<DraftResult[]> {
    return (await generateDisputeDrafts(sqlOf(app), { customerId: w.customerId, invoiceIds: w.invoices, trigger: "staff_retry", actor: "Ada" })).results;
  }

  async function latest(invoiceId: string): Promise<{ id: string; body: string; template_version: string; requested_amount: string | null }> {
    const row = await owner.query<{ id: string; body: string; template_version: string; requested_amount: string | null }>(
      `SELECT id, body, template_version, requested_amount::text AS requested_amount FROM "DisputeDraftVersion" WHERE invoice_id = $1 ORDER BY version_number DESC LIMIT 1`,
      [invoiceId],
    );
    return required(row.rows[0]);
  }

  async function emailPage(w: World, index: number): Promise<string> {
    const preview = required(await readDraftPreview(sqlOf(app), w.customerId, inv(w, index)));
    return textOf(renderToStaticMarkup(createElement(DisputeDraftPreviewView, { customerName: "Harbor Home Goods", preview })));
  }

  async function findingPage(w: World, item: Finding): Promise<string> {
    const finding = required(await loadFindingDetail(sqlOf(app), w.customerId, item.id));
    return textOf(renderToStaticMarkup(createElement(StatusPanel, { customerId: w.customerId, finding })));
  }

  /** What a send needs beyond the finding: legal name, authorization, approver, contact and the carrier's acceptance. */
  async function representation(w: World): Promise<void> {
    // In force whatever the year: January 5 of last year through December 31 of next year.
    const year = new Date().getUTCFullYear();
    const legal = await recordLegalName(sqlOf(app), { customerId: w.customerId, replaces: null, legalName: LEGAL, aliases: "", source: "State registry entry", staff: ADA });
    if (!legal.ok) throw new Error(legal.message);
    const authSha = storedBytes(randomBytes(64));
    const authorization = await recordAuthorization(sqlOf(app), {
      customerId: w.customerId,
      file: { key: `authorizations/${w.customerId}/${authSha}.pdf`, versionId: "v-1", sha256: authSha, byteSize: 64, contentType: "application/pdf" },
      fields: { replaces: null, legalNameId: legal.id, signedOn: `${year - 1}-01-02`, validFrom: `${year - 1}-01-05`, validUntil: `${year + 1}-12-31`, covers: ["sample_line"], signerName: "Grace Hopper", signerTitle: "Controller" },
      staff: ADA,
    });
    if (!authorization.ok) throw new Error(authorization.message);
    const user = await owner.query<{ id: string }>(`INSERT INTO "PortalUser" (customer_id, cognito_sub, email) VALUES ($1, $2, $3) RETURNING id`, [w.customerId, `sub-${w.configId}`, `${w.configId}@example.com`]);
    const approver = await addApprover(sqlOf(app), { customerId: w.customerId, portalUserId: required(user.rows[0]?.id), authorizationId: authorization.id, staff: ADA });
    if (!approver.ok) throw new Error(approver.message);
    const biller = await owner.query<{ id: string }>(`SELECT id FROM "Biller" WHERE customer_id = $1 AND party_id = 'sample_line'`, [w.customerId]);
    const billerId = required(biller.rows[0]?.id);
    const contact = await addDisputeContact(sqlOf(app), { customerId: w.customerId, billerId, replaces: null, channel: "email", email: LINE_EMAIL, portalUrl: null, scope: "all_invoices", scopeNote: null, chargeType: "both", sourceRef: "Carrier website", staff: ADA });
    if (!contact.ok) throw new Error(contact.message);
    const sha = storedBytes(randomBytes(64));
    const evidence = await recordRepresentationEvidence(sqlOf(app), {
      customerId: w.customerId,
      file: { key: `disputes/representation/${sha}.pdf`, versionId: "v-9", sha256: sha, byteSize: 64, contentType: "application/pdf" },
      fields: { scope: "general", carrierLabel: "Sample Line", receivedOn: "2026-02-01" },
      staff: ADA,
    });
    if (!evidence.ok) throw new Error(evidence.message);
    const accepted = await recordRepresentation(sqlOf(app), { customerId: w.customerId, billerId, channel: "email", replaces: null, requirement: "general_confirmation", evidenceId: evidence.id, acceptedOn: "2026-02-01", evidenceConfirmed: true, staff: ADA });
    if (!accepted.ok) throw new Error(accepted.message);
  }

  async function prepare(w: World, index: number): Promise<string> {
    const version = await latest(inv(w, index));
    const made = await prepareDisputePackage(
      sqlOf(app),
      {
        customerId: w.customerId, invoiceId: inv(w, index), versionId: version.id, templateVersion: DISPUTE_TEMPLATE_VERSION, relatedDocumentIds: [],
        deadline: { kind: "no_deadline_found", lastDay: "", timeZone: "", note: "Checked the invoice.", printedGivesNoDay: true }, note: "", from: FROM, staff: ADA,
      },
      {
        copy: async ({ sourceKey }) => {
          const sha = required(/([0-9a-f]{64})\.pdf$/.exec(sourceKey)?.[1]);
          return { versionId: `pinned-${randomUUID()}`, sha256: sha, bytes: required(bytesBySha.get(sha)).length };
        },
      },
    );
    if (!made.ok) throw new Error(made.message);
    return made.id;
  }

  /** Prepared by staff, approved in the portal, sent to a fake SES. Returns the words each of them carried. */
  async function prepareApproveSend(w: World, index: number): Promise<{ text: string; subject: string; portal: string }> {
    const packageId = await prepare(w, index);
    const sub = `sub-${w.configId}`;
    const account = required(await resolvePortalCustomer("token", { verify: async () => ({ sub, email: null }), lookup: async () => w.customerId }));
    const sha = required((await owner.query<{ sha: string }>(`SELECT material_sha256 AS sha FROM "DisputePackage" WHERE id = $1`, [packageId])).rows[0]).sha;
    const portal = await withPortalDisputes(account, async (d) => {
      const detail = JSON.stringify(required(await d.get(packageId)));
      await d.approve(packageId, sha, true, false);
      return detail;
    }, "write");
    const calls: CarrierEmail[] = [];
    const done = await sendDisputePackage(
      sqlOf(app),
      { customerId: w.customerId, packageId, confirmed: true, staff: ADA },
      {
        objects: {
          read: async ({ key }) => {
            const copy = await owner.query<{ sha: string }>(`SELECT copy_sha256 AS sha FROM "DisputePackageAttachment" WHERE copy_key = $1 LIMIT 1`, [key]);
            return required(bytesBySha.get(required(copy.rows[0]).sha));
          },
          put: async () => ({ versionId: `sent-${randomUUID()}` }),
        },
        mailer: async (email) => {
          calls.push(email);
          return `0100018c-${email.attemptId.slice(0, 8)}`;
        },
        from: "audits@tidemark.test", templateVersion: DISPUTE_TEMPLATE_VERSION, log: () => undefined,
      },
    );
    expect(done).toMatchObject({ ok: true, state: "submitted" });
    expect(calls).toHaveLength(1);
    const row = required((await owner.query<{ subject: string; body: string }>(`SELECT subject, body FROM "DisputePackage" WHERE id = $1`, [packageId])).rows[0]);
    return { text: row.body, subject: row.subject, portal };
  }

  async function packageRow(packageId: string): Promise<Record<string, unknown>> {
    return required((await owner.query<Record<string, unknown>>(`SELECT * FROM "DisputePackage" WHERE id = $1`, [packageId])).rows[0]);
  }

  /** docs/queries/printed-free-time-v4.sql, first query. */
  async function affected(): Promise<{ customer_id: string; invoice_number: string; why: string }[]> {
    const text = fs.readFileSync(path.resolve(webRoot, "../../docs/queries/printed-free-time-v4.sql"), "utf8");
    const results = (await owner.query(text)) as unknown as { command: string; rows: { customer_id: string; invoice_number: string; why: string }[] }[];
    return required(results.find((item) => item.command === "SELECT")).rows;
  }

  async function count(table: string, column: string, value: string): Promise<number> {
    const row = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${table}" WHERE ${column} = $1`, [value]);
    return row.rows[0]?.n ?? 0;
  }

  async function revision(invoiceId: string): Promise<string> {
    const row = await owner.query<{ value: string }>(`SELECT review_revision::text AS value FROM "Invoice" WHERE id = $1`, [invoiceId]);
    return required(row.rows[0]?.value);
  }

  async function asReplica(work: () => Promise<unknown>): Promise<void> {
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

  function storedBytes(bytes: Uint8Array): string {
    const sha = createHash("sha256").update(bytes).digest("hex");
    bytesBySha.set(sha, bytes);
    return sha;
  }
});

/** The same charges on another container, so the two do not bill the same days. */
function elsewhere(spec: Spec): Spec {
  return { ...spec, elements: { ...spec.elements, container_number: "SLLU0000027" } };
}

function textOf(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").replace(/ \./g, ".").trim();
}

function elementOf(spec: Spec, key: ElementKey): Record<string, unknown> {
  if (key === "earliest_return_date") return { key, state: "not_applicable", page: null, grounded: null };
  const total = spec.lines.reduce((sum, line) => sum + Number(line.amount), 0).toFixed(2);
  const date = spec.date ?? "2026-02-25";
  const fixed: Partial<Record<ElementKey, string>> = {
    total_due: total, container_number: "SLLU0000048", bl_number: "SYN-BL-1004", invoice_date: date, dispute_contact: "Call 555-0100", ...spec.elements,
  };
  const value = fixed[key] ?? "seen";
  return { key, state: "present", text: value, value, page: 1, grounded: true };
}

async function storeInvoice(db: Client, where: { customerId: string; documentId: string }, spec: Spec): Promise<string> {
  const currency = "USD";
  const container = spec.elements?.container_number ?? "SLLU0000048";
  const extraction = randomUUID();
  const stored = await db.query<{ id: string }>(`SELECT store_extraction($1::jsonb) AS id`, [
    JSON.stringify({
      customer_id: where.customerId,
      document_id: where.documentId,
      invoice_number: spec.number,
      billing_party: "Sample",
      billed_party: LEGAL,
      currency,
      invoice_date: spec.date ?? "2026-02-25",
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
      elements: ELEMENT_KEYS.map((key) => elementOf(spec, key)),
      lines: spec.lines.map((line, index) => ({
        line_id: `ln_${index + 1}`,
        container,
        charge: "demurrage",
        charged_from: line.from,
        charged_to: line.to,
        days: line.days,
        rate: line.rate,
        amount: line.amount,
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

/** The customer's contract ended in 2025, so none covers these invoices. */
function settingsYaml(configId: string): string {
  const yaml = fs.readFileSync(path.resolve(webRoot, "../../fixtures/config/harbor_home.yaml"), "utf8");
  return `${yaml.replace(/^id: harbor_home/m, `id: ${configId}`).replace("valid_from: 2026-02-01", "valid_from: 2025-02-01").replace("valid_to: 2026-02-28", "valid_to: 2025-02-28").trimEnd()}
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
