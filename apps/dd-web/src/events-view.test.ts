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
      capturedOn: "2020-03-01",
      href: "https://terminal.example/notice",
      external: true,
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
    expect(detail).toContain("Confirmed");
    expect(detail).toContain("Dates differ: review");
    expect(detail).toContain('rel="noopener noreferrer"');
    expect(detail).toContain('target="_blank"');
    expect(detail).toContain("https://terminal.example/notice");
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
