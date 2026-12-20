import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { customerConfigSchema } from "dd-core";
import { describe, expect, it } from "vitest";
import { SettingsForm } from "./app/(signed-in)/customers/settings-form";
import { ExpiredSample } from "./app/(signed-in)/expired-sample";
import { SampleDetailView, SamplesView } from "./app/(signed-in)/samples/samples-view";
import { partyInConfig, partyOptions } from "./billing-party";
import { ageLabel, businessDaysSince, configIdFromName, type SampleDetail, type SampleRow } from "./samples";
import {
  addCarrier,
  carrierMarkProblems,
  CHECK_ONLY_ONLY,
  CHOOSE_MARK,
  documentFromDraft,
  draftFromConfig,
  NO_AUTHORIZATION,
  recordAuthorization,
} from "./settings-draft";

const CUSTOMER = "1dd5e894-bac7-4ade-8d11-e60da1290c83";

/** The starter settings staff_sample_process writes for a prospect. */
const PROSPECT = customerConfigSchema.parse({
  id: "sample_abc123def456",
  name: "Acme Imports, Inc.",
  fee_pct: "0.25",
  billed_party_role: "direct",
  nvocc: null,
  authorization: null,
  billing_parties: { pursue: [], do_not_pursue: [] },
  audit_parties: [],
  lookback_from: "2022-06-16",
  retention_days_after_close: 730,
  accepts_real_documents: true,
});

describe("business-day age (Monday to Friday, Eastern time, no holidays)", () => {
  // 2026-12-14 is a Monday.
  const at = (iso: string) => new Date(iso);

  it("counts the day received as day 1 and is due on day 3", () => {
    const monday = "2026-12-14T15:00:00Z";
    expect(ageLabel(monday, at("2026-12-14T21:00:00Z"))).toBe("Day 1 of 3");
    expect(ageLabel(monday, at("2026-12-15T15:00:00Z"))).toBe("Day 2 of 3");
    expect(ageLabel(monday, at("2026-12-16T15:00:00Z"))).toBe("Due today");
    expect(ageLabel(monday, at("2026-12-17T15:00:00Z"))).toBe("1 day over");
    expect(ageLabel(monday, at("2026-12-18T15:00:00Z"))).toBe("2 days over");
  });

  it("skips Saturday and Sunday", () => {
    const friday = "2026-12-18T15:00:00Z";
    expect(ageLabel(friday, at("2026-12-20T15:00:00Z"))).toBe("Day 1 of 3");
    expect(ageLabel(friday, at("2026-12-21T15:00:00Z"))).toBe("Day 2 of 3");
    expect(ageLabel(friday, at("2026-12-22T15:00:00Z"))).toBe("Due today");
    // Received on a Saturday: Monday is day 1.
    const saturday = "2026-12-19T15:00:00Z";
    expect(ageLabel(saturday, at("2026-12-20T15:00:00Z"))).toBe("Day 1 of 3");
    expect(ageLabel(saturday, at("2026-12-21T15:00:00Z"))).toBe("Day 1 of 3");
    expect(ageLabel(saturday, at("2026-12-23T15:00:00Z"))).toBe("Due today");
  });

  it("uses the Eastern calendar day, not UTC", () => {
    // 03:30Z on Tuesday is still Monday evening in New York.
    expect(businessDaysSince("2026-12-14T15:00:00Z", at("2026-12-15T03:30:00Z"))).toBe(0);
    expect(businessDaysSince("2026-12-14T15:00:00Z", at("2026-12-15T06:00:00Z"))).toBe(1);
  });
});

describe("check-only carriers in settings", () => {
  it("opens a prospect's settings with no authorization and adds carriers as Check only", () => {
    const draft = draftFromConfig(PROSPECT);
    expect(draft.hasAuthorization).toBe(false);
    const added = addCarrier(draft);
    const carrier = added.carriers.at(-1);
    expect(carrier?.stance).toBe("audit");
    const named = { ...added, carriers: added.carriers.map((row) => ({ ...row, id: "sample_line", name: "Sample Line", kind: "ocean_carrier" })) };
    const document = documentFromDraft(named);
    expect(document.authorization).toBeNull();
    expect(document.audit_parties).toEqual(["sample_line"]);
    expect(document.billing_parties).toEqual({ pursue: [], do_not_pursue: [] });
    const saved = customerConfigSchema.parse({ ...document, accepts_real_documents: true });
    // The carrier can be chosen on an invoice, labelled so staff see nothing will be disputed.
    expect(partyInConfig(saved, "sample_line")).toBe(true);
    expect(partyOptions(saved).find((option) => option.id === "sample_line")?.label).toContain("check only");
  });

  it("refuses to pursue a carrier while no authorization is on file", () => {
    const draft = draftFromConfig(PROSPECT);
    const added = addCarrier(draft);
    const pursued = { ...added, carriers: added.carriers.map((row) => ({ ...row, id: "sample_line", name: "Sample Line", kind: "ocean_carrier", stance: "pursue" as const })) };
    const parsed = customerConfigSchema.safeParse({ ...documentFromDraft(pursued), accepts_real_documents: true });
    expect(parsed.success).toBe(false);
  });

  it("hides the authorization fields without one, and offers to record it only for a converted customer", () => {
    const props = { customerId: CUSTOMER, configId: PROSPECT.id, displayName: PROSPECT.name, config: PROSPECT };
    const prospect = renderToStaticMarkup(createElement(SettingsForm, props));
    expect(prospect).toContain(NO_AUTHORIZATION);
    expect(prospect).not.toContain("Signed on");
    expect(prospect).not.toContain("Record signed authorization");
    const converted = renderToStaticMarkup(createElement(SettingsForm, { ...props, canRecordAuthorization: true }));
    expect(converted).toContain("Record signed authorization");
    // Recording it brings the fields back; the save then needs a real document, dates and covered carriers.
    const recorded = recordAuthorization(draftFromConfig(PROSPECT));
    expect(recorded.hasAuthorization).toBe(true);
    expect(documentFromDraft(recorded).authorization).not.toBeNull();
  });
});

describe("check only belongs to a sample with no authorization", () => {
  const HARBOR = customerConfigSchema.parse({
    id: "harbor_home",
    name: "Harbor Home Goods",
    fee_pct: "0.25",
    billed_party_role: "direct",
    nvocc: null,
    authorization: { document: "auth.pdf", signed_on: "2026-01-10", valid_until: "2027-01-10", covers: ["sample_line"] },
    billing_parties: { pursue: ["sample_line"], do_not_pursue: [] },
    billing_party_kinds: { sample_line: "ocean_carrier" },
    lookback_from: "2022-06-16",
    retention_days_after_close: 730,
    accepts_real_documents: true,
  });
  const WAITING = customerConfigSchema.parse({
    ...PROSPECT,
    audit_parties: ["sample_line", "cobalt_line"],
    billing_party_kinds: { sample_line: "ocean_carrier", cobalt_line: "ocean_carrier" },
  });

  it("a regular customer's form offers no Check only, and a posted one is refused", () => {
    const props = { customerId: CUSTOMER, configId: HARBOR.id, displayName: HARBOR.name, config: HARBOR };
    const html = renderToStaticMarkup(createElement(SettingsForm, props));
    expect(html).toContain("Do not pursue");
    expect(html).not.toContain("Check only");
    // A draft posted by hand with the mark anyway: the action's row check and the settings check both refuse it.
    const draft = draftFromConfig(HARBOR);
    const forced = { ...addCarrier(draft), carriers: [...draft.carriers, { id: "cobalt_line", stance: "audit" as const, kind: "ocean_carrier", name: "Cobalt", savedId: "" }] };
    expect(carrierMarkProblems(forced)).toEqual([{ path: "audit_parties.1", message: CHOOSE_MARK }]);
    const parsed = customerConfigSchema.safeParse({ ...documentFromDraft(forced), accepts_real_documents: true });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.path.join("."))).toContain("audit_parties");
  });

  it("without an authorization the form offers only Check only", () => {
    const props = { customerId: CUSTOMER, configId: WAITING.id, displayName: WAITING.name, config: WAITING };
    const html = renderToStaticMarkup(createElement(SettingsForm, props));
    expect(html).toContain('<option value="audit" selected="">Check only</option>');
    expect(html).not.toContain('<option value="pursue"');
    const draft = draftFromConfig(WAITING);
    const pursued = { ...draft, carriers: draft.carriers.map((row, index) => (index === 0 ? { ...row, stance: "pursue" as const } : row)) };
    expect(carrierMarkProblems(pursued)).toEqual([{ path: "audit_parties.0", message: CHECK_ONLY_ONLY }]);
  });

  it("recording the authorization moves every carrier out of check only in the same save", () => {
    const recorded = { ...recordAuthorization(draftFromConfig(WAITING)), document: "auth.pdf", signedOn: "2027-01-10", validUntil: "2028-01-10" };
    // Nothing chosen yet: every carrier still needs a mark, and the settings check refuses the document too.
    expect(carrierMarkProblems(recorded)).toEqual([
      { path: "audit_parties.0", message: CHOOSE_MARK },
      { path: "audit_parties.1", message: CHOOSE_MARK },
    ]);
    expect(customerConfigSchema.safeParse({ ...documentFromDraft(recorded), accepts_real_documents: true }).success).toBe(false);
    // One left behind is still refused.
    const half = { ...recorded, carriers: recorded.carriers.map((row, index) => (index === 0 ? { ...row, stance: "pursue" as const } : row)) };
    expect(carrierMarkProblems(half)).toEqual([{ path: "audit_parties.1", message: CHOOSE_MARK }]);
    expect(customerConfigSchema.safeParse({ ...documentFromDraft(half), accepts_real_documents: true }).success).toBe(false);
    const moved = { ...recorded, carriers: recorded.carriers.map((row, index) => ({ ...row, stance: index === 0 ? ("pursue" as const) : ("skip" as const) })) };
    expect(carrierMarkProblems(moved)).toEqual([]);
    const saved = customerConfigSchema.parse({ ...documentFromDraft(moved), accepts_real_documents: true });
    expect(saved.audit_parties).toEqual([]);
    expect(saved.authorization?.covers).toEqual(["sample_line", "cobalt_line"]);
    expect(saved.billing_parties).toEqual({ pursue: ["sample_line"], do_not_pursue: ["cobalt_line"] });
  });
});

describe("expired sample audits", () => {
  const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "app/(signed-in)");
  function pagesUnder(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? pagesUnder(full) : entry.name === "page.tsx" ? [full] : [];
    });
  }

  it("every staff page for one customer, invoice or document asks about expiry before it reads anything", () => {
    const pages = [
      ...pagesUnder(path.join(appRoot, "customers/[customerId]")),
      path.join(appRoot, "review/[invoiceId]/page.tsx"),
      path.join(appRoot, "review/manual/[documentId]/page.tsx"),
      path.join(appRoot, "containers/resolve/page.tsx"),
    ];
    // A page added under customers/[customerId] is picked up here and fails until it asks.
    expect(pages.length).toBeGreaterThanOrEqual(11);
    for (const file of pages) {
      const source = fs.readFileSync(file, "utf8");
      const body = source.slice(source.indexOf("export default"));
      const gate = body.search(/if \(await expiredSample\(\{ (customerId|invoiceId|documentId)[^}]*\}\)\) return <ExpiredSample /);
      expect(gate, file).toBeGreaterThan(0);
      // Nothing about the customer is read before the gate: only the session, the URL and the frame.
      const reads = [...body.slice(0, gate).matchAll(/await ([A-Za-z]+)\(/g)].map((match) => match[1]);
      expect(reads.filter((name) => !["requireSession", "shellFrame"].includes(name ?? "")), file).toEqual([]);
    }
  });

  it("shows the expired notice in place of the page", () => {
    const html = renderToStaticMarkup(
      createElement(ExpiredSample, { session: { name: "Ada", sub: "sub-ada" }, frame: { theme: "light", waiting: 0 } }),
    );
    expect(html).toContain("This sample audit has expired");
    expect(html).toContain("no longer shown or used");
    expect(html).toContain('href="/samples?show=all"');
  });
});

describe("sample audit pages", () => {
  const row = (patch: Partial<SampleRow>): SampleRow => ({
    id: "11111111-1111-4111-8111-111111111111",
    company: "Acme Imports, Inc.",
    contactName: "Dana Reyes",
    email: "dana@acme-imports.com",
    receivedAt: "2026-12-14T15:00:00Z",
    filesPassed: 3,
    filesRejected: 1,
    notifyStatus: "sent",
    stage: "waiting",
    customerId: null,
    filesDeletedAt: null,
    detailsDeletedAt: null,
    ...patch,
  });
  const now = new Date("2026-12-16T15:00:00Z");

  it("lists open requests by default and everything under All", () => {
    const rows = [
      row({}),
      row({ id: "22222222-2222-4222-8222-222222222222", company: "Declined Co", stage: "declined" }),
      row({ id: "33333333-3333-4333-8333-333333333333", company: "Processing Co", stage: "processing" }),
    ];
    const open = renderToStaticMarkup(createElement(SamplesView, { rows, all: false, purgeDeadline: "2027-01-13T15:00:00Z", now }));
    expect(open).toContain("Acme Imports, Inc.");
    expect(open).toContain("Processing Co");
    expect(open).not.toContain("Declined Co");
    expect(open).toContain("1 request waiting");
    expect(open).toContain("Due today");
    expect(open).toContain("3 · 1 refused");
    expect(open).toContain("Next sample deletion: Jan 13, 2027");
    expect(open).not.toContain("overdue");
    expect(open).toContain('href="/samples/11111111-1111-4111-8111-111111111111"');
    const all = renderToStaticMarkup(createElement(SamplesView, { rows, all: true, purgeDeadline: null, now }));
    expect(all).toContain("Declined Co");
    expect(all).toContain("No sample data is waiting to be deleted.");
  });

  it("says the sample deletion is overdue a day after it was due, and not before", () => {
    const due = "2026-12-15T14:00:00Z";
    const late = renderToStaticMarkup(createElement(SamplesView, { rows: [], all: false, purgeDeadline: due, now }));
    expect(late).toContain("Sample deletion is overdue");
    expect(late).toContain("pnpm dd samples purge");
    expect(late).not.toContain("Next sample deletion");
    const grace = renderToStaticMarkup(
      createElement(SamplesView, { rows: [], all: false, purgeDeadline: due, now: new Date("2026-12-16T13:00:00Z") }),
    );
    expect(grace).not.toContain("overdue");
    expect(grace).toContain("Next sample deletion: Dec 15, 2026");
  });

  it("shows when the files were deleted, and stands in for details deleted after 12 months", () => {
    const html = renderToStaticMarkup(
      createElement(SampleDetailView, {
        detail: detail({
          stage: "expired",
          company: null,
          contactName: null,
          email: null,
          filesDeletedAt: "2027-01-13T16:00:00Z",
          detailsDeletedAt: "2027-12-14T16:00:00Z",
          files: [{ id: "f1", position: 1, fileName: null, byteSize: 1000, check: "passed", checkReason: null, read: null, readReason: null }],
          decision: { decision: "accepted", reason: null, note: null, noteDeleted: false, by: "Ada", at: "2026-12-15T15:00:00Z" },
        }),
        now,
      }),
    );
    expect(html).toContain("Files and data deleted");
    expect(html).not.toContain("Scheduled deletion");
    expect(html).toContain("Details deleted");
    expect(html).toContain("Deleted after 12 months");
    expect(html).toContain("Its files and the data read from them were deleted.");
    expect(html).not.toContain("null");
  });

  const detail = (patch: Partial<SampleDetail>): SampleDetail => ({
    ...row({}),
    statementVersion: "v1",
    files: [
      { id: "f1", position: 1, fileName: "SL-1.pdf", byteSize: 1000, check: "passed", checkReason: null, read: null, readReason: null },
      { id: "f2", position: 2, fileName: "notes.docx", byteSize: null, check: "rejected", checkReason: "malformed", read: null, readReason: null },
    ],
    decision: null,
    report: null,
    conversions: [],
    deadlines: { processBy: "2026-12-24T15:00:00Z", exportBy: "2026-12-30T15:00:00Z", expiresAt: "2027-01-13T15:00:00Z" },
    matches: {
      personalEmail: false,
      domain: "acme-imports.com",
      submissions: [
        {
          id: "44444444-4444-4444-8444-444444444444",
          company: "ACME Imports LLC",
          email: "lee@acme-imports.com",
          receivedAt: "2026-11-02T15:00:00Z",
          createdAt: "2026-11-02T15:00:00Z",
          history: "abandoned",
          by: ["company", "domain"],
        },
      ],
      customers: [],
      seen: "a".repeat(64),
    },
    ...patch,
  });

  it("shows the repeat warning with what became of the related request, and both decisions", () => {
    const html = renderToStaticMarkup(createElement(SampleDetailView, { detail: detail({}), now }));
    expect(html).toContain("ACME Imports LLC");
    expect(html).toContain("never finished sending");
    expect(html).toContain("Same company name and email domain");
    expect(html).toContain("Accept &amp; process");
    expect(html).toContain("Decline");
    expect(html).toContain("Refused at upload: not a PDF");
    // Matches may be older or newer than this request, so the panel says "related", not "earlier".
    expect(html).toContain("Related requests");
    expect(html).not.toContain("Earlier requests");
    // Deletion is scheduled by the bucket lifecycle and the purge, never verified here.
    expect(html).toContain("Scheduled deletion");
    expect(html).not.toContain("Files deleted");
    // A match is a warning only: the button is not disabled by it.
    expect(html).not.toMatch(/<button[^>]*disabled[^>]*>Accept/);
    // Both forms send back the hash of the warnings this page showed.
    expect(html.match(new RegExp(`<input type="hidden" name="seen" value="${"a".repeat(64)}"`, "g"))).toHaveLength(2);
  });

  it("cannot process past day 10, and shows the recorded decision instead of the form afterwards", () => {
    const late = renderToStaticMarkup(createElement(SampleDetailView, { detail: detail({}), now: new Date("2026-12-25T15:00:00Z") }));
    expect(late).toContain("past day 10");
    expect(late).toMatch(/<button[^>]*disabled[^>]*>Accept/);
    const decided = renderToStaticMarkup(
      createElement(SampleDetailView, {
        detail: detail({
          stage: "processing",
          customerId: CUSTOMER,
          decision: { decision: "accepted", reason: null, note: "Looks real.", noteDeleted: false, by: "Ada", at: "2026-12-15T15:00:00Z" },
        }),
        now,
      }),
    );
    // Its files may still be queued, so the decision says what was decided, not that processing finished.
    expect(decided).toContain("Accepted for processing by Ada");
    expect(decided).not.toContain("Accepted and processed");
    expect(decided).toContain("Looks real.");
    expect(decided).toContain(`href="/customers/${CUSTOMER}"`);
    expect(decided).not.toContain("Accept &amp; process");
  });

  it("has no link to the prospect once the sample has expired, and no queued file waits to be read", () => {
    const expired = renderToStaticMarkup(
      createElement(SampleDetailView, {
        detail: detail({
          stage: "expired",
          customerId: CUSTOMER,
          files: [{ id: "f1", position: 1, fileName: "SL-1.pdf", byteSize: 1000, check: "passed", checkReason: null, read: "queued", readReason: null }],
          decision: { decision: "accepted", reason: null, note: null, noteDeleted: false, by: "Ada", at: "2026-11-01T15:00:00Z" },
        }),
        now,
      }),
    );
    expect(expired).toContain("Expired. Its invoices and findings are no longer shown.");
    // A file still queued at day 30 is never read now.
    expect(expired).toContain("Not read: the sample expired");
    expect(expired).not.toContain("Waiting to be read");
    expect(expired).not.toContain("Open the prospect");
    expect(expired).not.toContain(`/customers/${CUSTOMER}`);
  });
});

describe("the config id the Make customer form starts with", () => {
  it("comes from the company name and fits the config id rule", () => {
    expect(configIdFromName("Blue Heron Imports")).toBe("blue_heron_imports");
    expect(configIdFromName("  Acme Imports, Inc.  ")).toBe("acme_imports_inc");
    expect(configIdFromName("3M Trading & Co")).toBe("m_trading_co");
    expect(configIdFromName("Café Nómada LLC")).toBe("cafe_nomada_llc");
    expect(configIdFromName("A")).toBe("");
    expect(configIdFromName("!!!")).toBe("");
    const long = configIdFromName("x".repeat(70) + " y");
    expect(long).toHaveLength(63);
    for (const name of ["Blue Heron Imports", "Acme Imports, Inc.", "3M Trading & Co", "Café Nómada LLC"]) {
      expect(configIdFromName(name)).toMatch(/^[a-z][a-z0-9_]{1,62}$/);
    }
  });
});
