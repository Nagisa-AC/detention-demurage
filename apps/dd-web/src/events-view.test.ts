import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { VERIFIED_HELP, type TripPage } from "./events";
import { TripDetail, TripTable } from "./events-view";
import { AddEventForm } from "./app/(signed-in)/customers/trip-forms";

const page: TripPage = {
  container: "MSCU1234567",
  blNumber: "BL1",
  billers: ["cobalt_line", "northbay_line"],
  lines: [
    {
      id: "line-1",
      invoiceNumber: "SYN-1",
      charge: "demurrage",
      chargedFrom: "2020-03-01",
      chargedTo: "2020-03-08",
      days: 8,
      amount: "800.00",
      currency: "USD",
      match: "suggested",
      resolveHref: null,
    },
    {
      id: "line-2",
      invoiceNumber: "SYN-2",
      charge: "demurrage",
      chargedFrom: "2020-03-01",
      chargedTo: "2020-03-08",
      days: 8,
      amount: "100.00",
      currency: "USD",
      match: "confirmed",
      resolveHref: "/containers/resolve?customer=customer-1&container=MSCU1234567",
    },
  ],
  live: [
    {
      id: "event-1",
      eventType: "available",
      label: "Available",
      occurredOn: "2020-03-01",
      occurredTime: null,
      sourceKind: "evidence",
      sourceLabel: "Evidence",
      sourceHref: "https://terminal.example/notice",
      external: true,
      valueType: "customer_asserted",
      valueLabel: "Customer asserted",
      enteredBy: "Ada",
      note: "",
      datesDiffer: true,
    },
  ],
  history: [],
  evidence: [
    {
      id: "evidence-1",
      sourceLabel: "Email",
      fileType: "Link",
      capturedOn: "2020-03-01",
      href: "https://terminal.example/notice",
      external: true,
      enteredBy: "Ada",
    },
    {
      id: "evidence-2",
      sourceLabel: "Gate receipt",
      fileType: "PDF",
      capturedOn: "2020-03-02",
      href: "/api/evidence/customer-1/evidence-2",
      external: false,
      enteredBy: "Bea",
    },
    {
      id: "evidence-3",
      sourceLabel: "Photo",
      fileType: "PNG",
      capturedOn: "2020-03-03",
      href: "/api/evidence/customer-1/evidence-3",
      external: false,
      enteredBy: "Ada",
    },
    {
      id: "evidence-4",
      sourceLabel: "Photo",
      fileType: "JPEG",
      capturedOn: "2020-03-04",
      href: "/api/evidence/customer-1/evidence-4",
      external: false,
      enteredBy: "Ada",
    },
  ],
  documents: [],
  evidenceChoices: [],
};

describe("trip screens", () => {
  it("shows both billers, the allocation, the date flag, and a safe link", () => {
    const list = renderToStaticMarkup(
      createElement(TripTable, {
        customerId: "customer-1",
        trips: [
          {
            id: "trip-1",
            container: "MSCU1234567",
            blNumber: null,
            lineCount: 2,
            billers: ["cobalt_line", "northbay_line", "not chosen"],
          },
        ],
      }),
    );
    expect(list).toContain("cobalt_line, northbay_line, not chosen");
    expect(list).toContain("Not on the invoice");
    const detail = renderToStaticMarkup(createElement(TripDetail, { page }));
    expect(detail).toContain("Suggested");
    // A confirmed link is one staff made by hand. It links to its matching page, where it can be undone.
    expect(detail).toContain('<a href="/containers/resolve?customer=customer-1&amp;container=MSCU1234567">Linked by hand</a>');
    expect(detail).toContain("Dates differ: review");
    expect(detail).toContain('<a href="https://terminal.example/notice" rel="noopener noreferrer" target="_blank">Link</a>');
    expect(detail).toContain('<a href="/api/evidence/customer-1/evidence-2">PDF</a>');
    expect(detail).toContain('<a href="/api/evidence/customer-1/evidence-3">PNG</a>');
    expect(detail).toContain('<a href="/api/evidence/customer-1/evidence-4">JPEG</a>');
  });

  it("says what verified means", () => {
    const form = renderToStaticMarkup(
      createElement(AddEventForm, {
        customerId: "11111111-1111-4111-8111-111111111111",
        tripId: "22222222-2222-4222-8222-222222222222",
        documents: [],
        evidence: [],
      }),
    );
    expect(form).toContain(VERIFIED_HELP);
  });
});
