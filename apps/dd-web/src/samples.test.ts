import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { customerConfigSchema } from "dd-core";
import { describe, expect, it } from "vitest";
import { SettingsForm } from "./app/(signed-in)/customers/settings-form";
import { SampleDetailView, SamplesView } from "./app/(signed-in)/samples/samples-view";
import { partyInConfig, partyOptions } from "./billing-party";
import { ageLabel, businessDaysSince, type SampleDetail, type SampleRow } from "./samples";
import { addCarrier, documentFromDraft, draftFromConfig, NO_AUTHORIZATION, recordAuthorization } from "./settings-draft";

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
    expect(open).toContain("Sample data must be purged by Jan 13, 2027");
    expect(open).toContain('href="/samples/11111111-1111-4111-8111-111111111111"');
    const all = renderToStaticMarkup(createElement(SamplesView, { rows, all: true, purgeDeadline: null, now }));
    expect(all).toContain("Declined Co");
    expect(all).toContain("No sample has been processed yet.");
  });

  const detail = (patch: Partial<SampleDetail>): SampleDetail => ({
    ...row({}),
    statementVersion: "v1",
    files: [
      { id: "f1", position: 1, fileName: "SL-1.pdf", byteSize: 1000, check: "passed", checkReason: null, read: null, readReason: null },
      { id: "f2", position: 2, fileName: "notes.docx", byteSize: null, check: "rejected", checkReason: "malformed", read: null, readReason: null },
    ],
    decision: null,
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
    },
    ...patch,
  });

  it("shows the repeat warning with what became of the earlier request, and both decisions", () => {
    const html = renderToStaticMarkup(createElement(SampleDetailView, { detail: detail({}), now }));
    expect(html).toContain("ACME Imports LLC");
    expect(html).toContain("never finished sending");
    expect(html).toContain("Same company name and email domain");
    expect(html).toContain("Accept &amp; process");
    expect(html).toContain("Decline");
    expect(html).toContain("Refused at upload: not a PDF");
    // A match is a warning only: the button is not disabled by it.
    expect(html).not.toMatch(/<button[^>]*disabled[^>]*>Accept/);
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
          decision: { decision: "accepted", reason: null, note: "Looks real.", by: "Ada", at: "2026-12-15T15:00:00Z" },
        }),
        now,
      }),
    );
    expect(decided).toContain("Accepted and processed by Ada");
    expect(decided).toContain("Looks real.");
    expect(decided).toContain(`href="/customers/${CUSTOMER}"`);
    expect(decided).not.toContain("Accept &amp; process");
  });
});
