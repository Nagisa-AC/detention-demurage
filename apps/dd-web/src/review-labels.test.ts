import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DecisionBar } from "./app/(signed-in)/review/decision-bar";
import { PdfPane } from "./app/(signed-in)/review/pdf-pane";
import { ATTESTATION, MALFORMED, REGROUND, blockerMessage, fieldLabel } from "./review-labels";

describe("field status labels", () => {
  it("shows each stored status with the plan's wording and tone", () => {
    expect(fieldLabel({ status: "automatic", page: 3, changed: false })).toEqual({ label: "Found on page 3", tone: "settled" });
    expect(fieldLabel({ status: "verified", page: 3, changed: false })).toEqual({ label: "Verified on page 3", tone: "settled" });
    expect(fieldLabel({ status: "corrected", page: 3, changed: false })).toEqual({ label: "Corrected, page 3", tone: "settled" });
    expect(fieldLabel({ state: "confirmed_absent", status: "confirmed_absent", page: null, changed: false })).toEqual({
      label: "Confirmed missing",
      tone: "settled",
    });
    expect(fieldLabel({ state: "not_applicable", status: "automatic", page: null, changed: false })).toEqual({
      label: "Export only",
      tone: "export",
    });
    expect(fieldLabel({ status: "ungrounded", page: 2, changed: false })).toEqual({ label: "Check against the page", tone: "flag" });
    expect(fieldLabel({ status: "needs_reground", page: 2, changed: false })).toEqual({
      label: "Read before the new checks",
      tone: "flag",
    });
    expect(fieldLabel({ status: "verified", page: 2, changed: true })).toEqual({
      label: "Changed since it was checked",
      tone: "flag",
    });
  });
});

describe("blocker messages", () => {
  it("gives each blocker its staff sentence", () => {
    expect(blockerMessage({ kind: "page_not_acknowledged", pages: [3, 7] })).toBe("Mark pages reviewed: 3, 7");
    expect(blockerMessage({ kind: "invoice_not_extract_v1" })).toBe(REGROUND);
    expect(blockerMessage({ kind: "page_set_incomplete" })).toBe(REGROUND);
    expect(blockerMessage({ kind: "malformed_record" })).toBe(MALFORMED);
    expect(blockerMessage({ kind: "header_field", target: "currency", status: "changed" })).toBe(
      "Changed since it was checked: Currency",
    );
    expect(blockerMessage({ kind: "line_field", target: "ln_2.amount", status: "ungrounded" })).toBe(
      "Check against the page: line ln_2, amount",
    );
    expect(blockerMessage({ kind: "element_field", target: "dispute_contact", status: "suggested_absent" })).toBe(
      "Confirm missing or mark present: Dispute contact",
    );
    expect(blockerMessage({ kind: "element_field", target: "total_due", status: "unreadable" })).toBe("Enter the value: Total due");
    expect(blockerMessage({ kind: "no_live_lines" })).toBe("This invoice has no charge lines.");
    expect(blockerMessage({ kind: "fragment_unresolved", count: 2 })).toBe("Join or dismiss line pieces: 2");
    expect(blockerMessage({ kind: "dismissal_reference_invalid", seqs: [1] })).toBe(
      "A dismissed piece points at a line that is no longer on the invoice.",
    );
    expect(blockerMessage({ kind: "conflict_unpicked", target: "total_due" })).toBe("Pick which page is right: Total due");
    expect(blockerMessage({ kind: "carrier_unconfirmed" })).toBe(
      "The printed billing party changed. Choose the carrier again.",
    );
  });
});

describe("review screen pieces", () => {
  it("puts a space before the no-settings sentence and links customer settings", () => {
    const html = renderToStaticMarkup(
      createElement(DecisionBar, {
        invoiceId: "inv",
        reviewRevision: "0",
        customerId: "cust-1",
        selected: null,
        approved: false,
        ready: false,
        message: "",
        onMessage: () => undefined,
        onApprove: async () => undefined,
        run: async () => false,
        busy: false,
        printedName: "Sample Line",
        partyOptions: [],
        chosenPartyId: null,
        canBackfill: false,
        partyNote: null,
      }),
    );
    expect(html).not.toContain("CarrierNo settings");
    expect(html).toMatch(/Carrier<span> No settings yet\. Add them in <a href="\/customers\/cust-1\/settings">customer settings<\/a>\.<\/span>/);
  });

  it("shows the reviewed count and the attestation, and records nothing by viewing", () => {
    const html = renderToStaticMarkup(
      createElement(PdfPane, {
        url: "/x.pdf",
        pageCount: 3,
        page: 2,
        query: "",
        onPage: () => undefined,
        review: { reviewed: [1], total: 3, busy: false, onMark: () => undefined },
      }),
    );
    expect(html).toContain("Reviewed 1 of 3 pages");
    expect(html).toContain("Mark page 2 reviewed");
    // Nothing has drawn yet in a static render, so the button waits.
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Mark page 2 reviewed<\/button>/);
    expect(html).toContain(ATTESTATION);
    expect(html).not.toMatch(/\d+ of \d+ viewed|every page viewed/);
  });
});
