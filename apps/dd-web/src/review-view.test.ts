import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ELEMENT_KEYS, ELEMENTS, savedDecisionSchema, type ElementKey } from "dd-core";
import { QueueView } from "./app/(signed-in)/review/queue-view";
import { ReviewScreen } from "./app/(signed-in)/review/review-screen";
import { elementStateSummary } from "./review-format";
import { describe, expect, it } from "vitest";
import { emptyScreenModel } from "./review-screen-fixture";
import {
  REREAD_REFUSED_NOTE,
  buildDecision,
  formatAmount,
  manualEntries,
  matchingIndexes,
  pillFor,
  presentReview,
  reviewQueue,
  type FinishedRun,
  type QueueSource,
  type StoredElement,
} from "./review-view";

const HASH = "ab".repeat(32);
const AT = "2026-11-17T20:00:00.000Z";

describe("element state summary", () => {
  it("counts by state and never treats export only as present", () => {
    const present = (count: number) => Array.from({ length: count }, () => "present");
    const missing = Array.from({ length: 4 }, () => "suggested_absent");
    expect(elementStateSummary([...present(16), ...missing])).toBe("16 present · 4 suggested missing");
    expect(elementStateSummary([...present(19), "not_applicable"])).toBe("19 present · 1 export only");
    expect(elementStateSummary([...present(15), ...missing, "not_applicable"])).toBe(
      "15 present · 4 suggested missing · 1 export only",
    );
    expect(elementStateSummary(["present", "unreadable", "confirmed_absent"])).toBe(
      "1 present · 1 unreadable · 1 confirmed missing",
    );
  });
});

describe("review pills", () => {
  it("maps every state to its pill and lists elements that need a decision first", () => {
    expect(pillFor({ state: "present", grounded: true, decided: false })).toEqual({ label: "Present", tone: "settled" });
    expect(pillFor({ state: "present", grounded: false, decided: false })).toEqual({
      label: "Not found on page, check it",
      tone: "flag",
    });
    expect(pillFor({ state: "suggested_absent", grounded: null, decided: false })).toEqual({
      label: "Suggested missing",
      tone: "flag",
    });
    expect(pillFor({ state: "unreadable", grounded: true, decided: false })).toEqual({ label: "Unreadable", tone: "flag" });
    expect(pillFor({ state: "not_applicable", grounded: null, decided: false })).toEqual({
      label: "Export only",
      tone: "export",
    });

    const replay = presentReview({
      documentHash: HASH,
      header: header(),
      rows: rows({
        container_number: { state: "present", text: "SLLU0000027", page: 1, grounded: false },
        port_of_discharge: { state: "suggested_absent" },
        billed_party_basis: { state: "unreadable", text: "consignee", page: 1, grounded: true },
      }),
      decisions: [],
    });
    expect(replay.elements.slice(0, 3).map((element) => element.key)).toEqual([
      "container_number",
      "port_of_discharge",
      "billed_party_basis",
    ]);
    expect(replay.elements.slice(0, 3).map((element) => element.pill)).toEqual([
      "Not found on page, check it",
      "Suggested missing",
      "Unreadable",
    ]);
    expect(replay.elements.slice(0, 3).every((element) => element.needsDecision)).toBe(true);
    expect(replay.elements.slice(3).some((element) => element.needsDecision)).toBe(false);
    expect(replay.elements.find((element) => element.key === "bl_number")?.pill).toBe("Present");
    expect(replay.elements.find((element) => element.key === "earliest_return_date")?.pill).toBe("Export only");
    expect(replay.elements.find((element) => element.key === "container_number")?.text).toBe("SLLU0000027");
    expect(replay.openCount).toBe(3);
  });

  it("keeps a stored miss open when an old decision says it was kept", () => {
    const stored = rows({
      container_number: { state: "present", text: "SLLU0000027", page: 1, grounded: false },
    });
    const kept = buildDecision({
      documentHash: HASH,
      header: header(),
      rows: stored,
      prior: [],
      approved: false,
      actor: "Ibrahim",
      at: AT,
      command: { kind: "keep", key: "container_number" },
    });
    expect(savedDecisionSchema.parse(kept).outcome).toBe("present");
    expect(kept.extracted_text).toBe("SLLU0000027");
    const replay = presentReview({
      documentHash: HASH,
      header: header(),
      rows: stored,
      decisions: [kept],
    });
    const element = replay.elements.find((item) => item.key === "container_number");
    expect(element?.pill).toBe("Not found on page, check it");
    expect(element?.needsDecision).toBe(true);
    expect(element?.text).toBe("SLLU0000027");
  });

  it("confirms a suggested absence without changing how the stored state is described to the rules", () => {
    const stored = rows({ dispute_contact: { state: "suggested_absent" } });
    const decision = buildDecision({
      documentHash: HASH,
      header: header(),
      rows: stored,
      prior: [],
      approved: false,
      actor: "Ibrahim",
      at: AT,
      command: { kind: "confirm_missing", key: "dispute_contact" },
    });
    expect(decision.outcome).toBe("confirmed_absent");
    expect(decision.page).toBeNull();
    const replay = presentReview({
      documentHash: HASH,
      header: header(),
      rows: stored,
      decisions: [decision],
    });
    const element = replay.elements.find((item) => item.key === "dispute_contact");
    expect(element?.pill).toBe("Suggested missing");
    expect(element?.needsDecision).toBe(true);
    expect(stored.find((row) => row.elementKey === "dispute_contact")?.state).toBe("suggested_absent");
    const confirmed = presentReview({
      documentHash: HASH,
      header: header(),
      rows: rows({ dispute_contact: { state: "confirmed_absent" } }),
      decisions: [],
    });
    expect(confirmed.elements.find((item) => item.key === "dispute_contact")?.pill).toBe("Confirmed missing");
  });

  it("decides a reset miss from the stored row when an old mark-present is still in the audit", () => {
    const stored = rows({ dispute_contact: { state: "suggested_absent" } });
    const legacy = {
      document_hash: HASH,
      element_key: "dispute_contact",
      extracted_text: null,
      outcome: "present" as const,
      text: "old contact",
      page: 1,
      decided_by: "Ada",
      decided_at: "2026-01-01T00:00:00.000Z",
    };
    const base = {
      documentHash: HASH,
      header: header(),
      rows: stored,
      prior: [legacy],
      approved: false,
      actor: "Ibrahim",
      at: AT,
    };
    const confirmed = buildDecision({ ...base, command: { kind: "confirm_missing", key: "dispute_contact" } });
    expect(confirmed).toMatchObject({ outcome: "confirmed_absent", page: null, decided_by: "Ibrahim", decided_at: AT });
    const present = buildDecision({
      ...base,
      command: { kind: "mark_present", key: "dispute_contact", page: 1, text: "new contact" },
    });
    expect(present).toMatchObject({
      outcome: "present",
      text: "new contact",
      page: 1,
      extracted_text: null,
      decided_by: "Ibrahim",
      decided_at: AT,
    });
    expect(stored.find((row) => row.elementKey === "dispute_contact")?.state).toBe("suggested_absent");
    expect(legacy).toMatchObject({ outcome: "present", text: "old contact", decided_by: "Ada" });
  });
});

describe("review labels", () => {
  it("uses the design wording and leaves the element keys and citations alone", () => {
    const replay = presentReview({
      documentHash: HASH,
      header: header(),
      rows: rows(),
      decisions: [],
    });
    const label = (key: ElementKey) => replay.elements.find((element) => element.key === key)?.label;
    expect(label("billed_party_basis")).toBe("Why this party is billed");
    expect(label("free_time_days")).toBe("Free time allowed");
    expect(label("charged_dates")).toBe("Charged dates");
    expect(label("total_due")).toBe("Total due");
    expect(label("dispute_info_link")).toBe("Dispute info link");
    expect(label("cert_rules_compliance")).toBe("Certification: rules compliance");
    expect(label("cert_no_contribution")).toBe("Certification: no contribution");
    expect(ELEMENTS.billed_party_basis).toEqual({
      citation: "46 CFR 541.6(a)(4)",
      applicability: "both",
      label: "Billed party basis",
    });
    expect(ELEMENTS.free_time_days.label).toBe("Free time");
    expect(ELEMENTS.charged_dates.label).toBe("Dates charged");
    expect(ELEMENTS.total_due.label).toBe("Total amount due");
    expect(ELEMENTS.dispute_info_link.label).toBe("Dispute information link");
    expect(ELEMENTS.cert_rules_compliance.label).toBe("Rules certification");
    expect(ELEMENTS.cert_no_contribution.label).toBe("No-contribution certification");
  });
});

describe("approval", () => {
  // Page views and flag decisions are checked by approve_invoice now. See approve-command.test.ts.
  it("records a confirm-missing decision for a flagged element", () => {
    const decision = buildDecision({
      documentHash: HASH,
      header: header(),
      rows: rows({ dispute_contact: { state: "suggested_absent" } }),
      prior: [],
      approved: false,
      actor: "Ibrahim",
      at: AT,
      command: { kind: "confirm_missing", key: "dispute_contact" },
    });
    expect(decision.outcome).toBe("confirmed_absent");
  });
});

describe("review queue", () => {
  it("lists unapproved invoices oldest first and documents that finished with no text layer", () => {
    const older = source("2026-11-01T00:00:00.000Z", "invoice-old");
    const newer = source("2026-11-02T00:00:00.000Z", "invoice-new");
    const approved = source("2026-10-01T00:00:00.000Z", "invoice-done");
    approved.decisions = [
      {
        document_hash: approved.documentHash,
        element_key: "charge_lines",
        extracted_text: null,
        outcome: "approved",
        review_policy: "review-v1",
        page: null,
        decided_by: "Ibrahim",
        decided_at: AT,
      },
    ];
    approved.approved = true;
    const stale = source("2026-10-02T00:00:00.000Z", "invoice-stale");
    stale.decisions = approved.decisions;
    const queue = reviewQueue([newer, approved, stale, older]);
    expect(queue.map((invoice) => invoice.id)).toEqual(["invoice-stale", "invoice-old", "invoice-new"]);
    expect(queue[0]?.customer).toBe("Harbor Home Goods");
    expect(queue[0]?.invoiceNumber).toBe("SYN-1002");
    expect(queue[0]?.billingParty).toBe("Sample Line Logistics");
    expect(queue[0]?.pageCount).toBe(2);

    const manual = manualEntries([
      {
        documentId: "doc-done",
        customer: "Harbor Home Goods",
        receivedAt: "2026-11-01T00:00:00.000Z",
        invoiceId: null,
        finishedAt: "2026-11-01T01:00:00.000Z",
        pageRecords: [{ page: 1, status: "no_text_layer", ungrounded: [] }],
      },
      {
        documentId: "doc-done",
        customer: "Harbor Home Goods",
        receivedAt: "2026-11-01T00:00:00.000Z",
        invoiceId: "invoice-1",
        finishedAt: "2026-11-02T01:00:00.000Z",
        pageRecords: [{ page: 1, status: "ok", ungrounded: [] }],
      },
      {
        documentId: "doc-scan",
        customer: "Other Goods",
        receivedAt: "2026-11-03T00:00:00.000Z",
        invoiceId: null,
        fileName: "scan.pdf",
        finishedAt: "2026-11-03T01:00:00.000Z",
        pageRecords: [
          { page: 1, status: "ok", ungrounded: [] },
          { page: 2, status: "no_text_layer", ungrounded: [] },
        ],
      },
    ]);
    expect(manual).toEqual([
      { id: "doc-scan", customer: "Other Goods", receivedAt: "2026-11-03T00:00:00.000Z", fileName: "scan.pdf", enterable: false },
    ]);

    const refused = manualEntries([
      {
        documentId: "doc-real",
        customer: "Harbor Home Goods",
        receivedAt: "2026-11-04T00:00:00.000Z",
        invoiceId: null,
        finishedAt: "2026-11-04T01:00:00.000Z",
        pageRecords: [{ page: 1, status: "failed", reason: "encrypted", ungrounded: [] }],
      },
    ]);
    expect(refused).toEqual([
      {
        id: "doc-real",
        customer: "Harbor Home Goods",
        receivedAt: "2026-11-04T00:00:00.000Z",
        label: "This PDF is encrypted or password-protected.",
      },
    ]);

    const duplicatePages = manualEntries([
      {
        documentId: "doc-pages",
        customer: "Harbor Home Goods",
        receivedAt: "2026-11-05T00:00:00.000Z",
        invoiceId: null,
        finishedAt: "2026-11-05T01:00:00.000Z",
        pageRecords: [{ page: 1, status: "failed", reason: "page_set", ungrounded: [], missing: [], duplicate: [1], out_of_range: [] }],
      },
    ]);
    expect(duplicatePages).toEqual([
      {
        id: "doc-pages",
        customer: "Harbor Home Goods",
        receivedAt: "2026-11-05T00:00:00.000Z",
        label: "The page set was refused",
        note: "Duplicate pages: 1.",
      },
    ]);

    const rereadRun: FinishedRun = {
      documentId: "doc-reread",
      customer: "Harbor Home Goods",
      receivedAt: "2026-11-06T00:00:00.000Z",
      invoiceId: "invoice-old",
      finishedAt: "2026-11-06T01:00:00.000Z",
      pageRecords: [{ page: 1, status: "failed", reason: "reread_refused", ungrounded: [] }],
    };
    expect(manualEntries([rereadRun])).toEqual([]);
    expect(manualEntries([{ ...rereadRun, invoiceId: null }])).toEqual([]);
    const noted = reviewQueue([older], [rereadRun]);
    expect(noted.find((invoice) => invoice.id === "invoice-old")?.note).toBe(REREAD_REFUSED_NOTE);
    const refusedStatus: FinishedRun = {
      ...rereadRun,
      pageRecords: [{ page: 1, status: "refused", reason: "reread_refused", ungrounded: [] }],
    };
    expect(reviewQueue([older], [refusedStatus])[0]?.note).toBe(REREAD_REFUSED_NOTE);
    const html = renderToStaticMarkup(
      createElement(QueueView, {
        waiting: [
          {
            id: "invoice-old",
            customer: "Harbor Home Goods",
            invoiceNumber: "SYN-1002",
            billingParty: "Sample Line Logistics",
            pageCount: 2,
            total: null,
            openCount: 0,
            received: "Nov 1, 2026",
            note: REREAD_REFUSED_NOTE,
          },
        ],
        manual: [],
        approved: [],
      }),
    );
    expect(html).toContain(REREAD_REFUSED_NOTE);
    expect(html).toContain("SYN-1002");
    expect(html).not.toContain("doc-reread");
    const screen = renderToStaticMarkup(
      createElement(ReviewScreen, {
        invoiceId: "invoice-old",
        customerId: "customer-1",
        customer: "Harbor Home Goods",
        invoiceNumber: "SYN-1002",
        billingParty: "Sample Line Logistics",
        pageCount: 2,
        invoiceDate: null,
        total: null,
        currency: "USD",
        position: "1 of 1",
        elements: [],
        model: emptyScreenModel(),
        signInAgain: null,
        approved: false,
        partyOptions: [],
        chosenPartyId: null,
        canBackfill: false,
        partyNote: null,
        reissue: null,
        rereadNote: REREAD_REFUSED_NOTE,
        settingsVersion: 1,
        approvedNote: null,
      }),
    );
    expect(screen).toContain(REREAD_REFUSED_NOTE);

    const labels = [
      ["too_large", "This PDF is over 25 MB."],
      ["too_many_pages", "This PDF has more than 30 pages."],
      ["encrypted", "This PDF is encrypted or password-protected."],
      ["malformed", "This PDF could not be read."],
    ] as const;
    for (const [reason, label] of labels) {
      const rows = manualEntries([
        {
          documentId: "doc-real",
          customer: "Harbor Home Goods",
          receivedAt: "2026-11-04T00:00:00.000Z",
          invoiceId: null,
          finishedAt: "2026-11-04T01:00:00.000Z",
          pageRecords: [{ page: 1, status: "failed", reason, ungrounded: [] }],
        },
      ]);
      expect(rows[0]?.label).toBe(label);
    }
  });

  it("stacks queue rows on a phone: invoice and status lead unlabelled, then customer, pages, total, received, and the button", () => {
    const html = renderToStaticMarkup(
      createElement(QueueView, {
        waiting: [
          {
            id: "invoice-1",
            customer: "Harbor Home Goods",
            invoiceNumber: "SYN-1002",
            billingParty: "Sample Line Logistics",
            pageCount: 2,
            total: "1,600.00 USD",
            openCount: 1,
            received: "Nov 1, 2026",
            note: null,
          },
        ],
        manual: [],
        approved: [],
      }),
    );
    const row = /<tbody><tr>(.*?)<\/tr><\/tbody>/.exec(html)?.[1] ?? "";
    const cells = [...row.matchAll(/<td([^>]*)>/g)].map((match) => /data-label="([^"]*)"/.exec(match[1] ?? "")?.[1] ?? null);
    expect(cells).toEqual([null, "Customer", "Pages", "Total", null, "Received", null]);
    // The status cell (fifth) leads the row with the invoice; the layout is CSS order, so the DOM order is unchanged.
    expect([...row.matchAll(/<td([^>]*)>/g)].map((match) => /stackLead/.test(match[1] ?? ""))).toEqual([true, false, false, false, true, false, false]);
  });
});

describe("text highlights", () => {
  it("highlights every match, including a value split across items, and nothing when it is absent", () => {
    expect(matchingIndexes(["SLLU0000027", "and", "SLLU0000027"], "SLLU0000027")).toEqual([0, 2]);
    expect(matchingIndexes(["Harbor ", "Home Goods"], "Harbor Home Goods")).toEqual([0, 1]);
    expect(matchingIndexes(["Invoice SYN-1002"], "not on the page")).toEqual([]);
    expect(matchingIndexes(["Invoice SYN-1002"], "")).toEqual([]);
  });

  it("formats a charge amount with thousands separators", () => {
    expect(formatAmount("1600.00")).toBe("1,600.00");
    expect(formatAmount("150.00")).toBe("150.00");
  });
});

function header() {
  return {
    invoiceNumber: "SYN-1002",
    billingParty: "Sample Line Logistics",
    billedParty: "Harbor Home Goods",
    currency: "USD",
    pageCount: 2,
  };
}

function rows(overrides: Partial<Record<ElementKey, Partial<StoredElement>>> = {}): StoredElement[] {
  return ELEMENT_KEYS.map((key) => {
    const base: StoredElement =
      key === "earliest_return_date"
        ? { elementKey: key, state: "not_applicable", text: null, value: null, page: null, grounded: null }
        : { elementKey: key, state: "present", text: `${key} text`, value: null, page: 1, grounded: true };
    const patch = overrides[key];
    if (patch === undefined) return base;
    const next: StoredElement = { ...base, ...patch, elementKey: key };
    if (next.state === "suggested_absent" || next.state === "not_applicable" || next.state === "confirmed_absent") {
      next.text = null;
      next.value = null;
      next.page = null;
      next.grounded = null;
    }
    return next;
  });
}

function source(createdAt: string, id: string): QueueSource {
  return {
    id,
    customerId: "customer-1",
    customer: "Harbor Home Goods",
    invoiceNumber: "SYN-1002",
    billingParty: "Sample Line Logistics",
    billedParty: "Harbor Home Goods",
    currency: "USD",
    pageCount: 2,
    createdAt,
    documentHash: `${id}${"0".repeat(64)}`.slice(0, 64),
    rows: rows(),
    decisions: [],
    approved: false,
  };
}
