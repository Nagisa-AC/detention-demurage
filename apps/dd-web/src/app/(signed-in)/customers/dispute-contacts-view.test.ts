import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ContactHistoryRow, ContactsView } from "../../../dispute-contacts";

vi.mock("./dispute-contacts-actions", () => ({
  saveDisputeContact: async () => ({ message: "" }),
  retireContact: async () => ({ message: "" }),
}));

const { DisputeContactsView } = await import("./dispute-contacts-view");

/** Kit and module class names without their build hashes. */
function render(view: ContactsView, names: Record<string, string | null> = {}): string {
  return renderToStaticMarkup(createElement(DisputeContactsView, { view, names })).replace(/\b_([A-Za-z]+)_[a-z0-9]+\b/g, "$1");
}

function row(over: Partial<ContactHistoryRow>): ContactHistoryRow {
  return {
    id: "c1",
    channel: "email",
    email: "disputes@example-line.test",
    portalUrl: null,
    scope: "all_invoices",
    scopeNote: null,
    sourceRef: "Carrier website, contact page",
    verifiedAt: "2026-12-14T15:00:00.000Z",
    verifiedBy: "Ada",
    retireReason: null,
    state: "current",
    ...over,
  };
}

function current(rows: ContactHistoryRow[]) {
  return rows.filter((item) => item.state === "current");
}

describe("Dispute contacts", () => {
  it("lists carriers only, with each current contact, its source, who recorded it, and the forms", () => {
    const history = [
      row({ id: "c2", channel: "carrier_portal", email: null, portalUrl: "https://portal.example-line.test/disputes", scope: "limited", scopeNote: "Gulf Coast office only" }),
      row({ id: "c1" }),
      row({ id: "c0", email: "old@example-line.test", state: "replaced" }),
    ];
    const html = render(
      {
        customerId: "cust",
        customerName: "Harbor Home Goods",
        carriers: [
          { billerId: "b1", partyId: "sample_line", kind: "ocean_carrier", current: current(history), history },
          { billerId: "b2", partyId: "port_terminal", kind: "terminal", current: [], history: [] },
        ],
      },
      { sample_line: "Sample Line Logistics" },
    );
    expect(html).toContain("Dispute contacts");
    expect(html).toContain('href="/customers/cust"');
    expect(html).toContain("Sample Line Logistics");
    expect(html).toContain("Ocean carrier");
    expect(html).not.toContain("port_terminal");
    expect(html).toContain("disputes@example-line.test");
    expect(html).toContain("Email · All invoices");
    expect(html).toContain("Carrier portal · Only: Gulf Coast office only");
    expect(html).toContain("Carrier website, contact page");
    expect(html).toContain("Recorded by Ada");
    expect(html).toContain("History (3)");
    expect(html).toContain("old@example-line.test");
    expect(html).toContain("Replaced");
    // One contact covers all invoices, so there is no conflict warning.
    expect(html).not.toContain("Tidemark will not choose between them");
    expect(html.match(/<summary>Replace<\/summary>/g)).toHaveLength(2);
    expect(html.match(/<summary>Retire<\/summary>/g)).toHaveLength(2);
    expect(html).toMatch(/<input type="hidden" name="replaces" value="c1"/);
    // The staff name is never a form field: it comes from the session.
    expect(html).not.toMatch(/name="(staff|sub|actor|verifiedBy)"/);
  });

  it("warns when two contacts cover all invoices, and opens the add form when there is none", () => {
    const two = [row({ id: "c1" }), row({ id: "c2", email: "billing@example-line.test" })];
    const html = render({
      customerId: "cust",
      customerName: "Harbor Home Goods",
      carriers: [
        { billerId: "b1", partyId: "sample_line", kind: "nvocc", current: current(two), history: two },
        { billerId: "b2", partyId: "other_line", kind: "ocean_carrier", current: [], history: [] },
      ],
    });
    expect(html).toContain("2 contacts cover all of this carrier&#x27;s invoices. Tidemark will not choose between them.");
    expect(html).toContain("NVOCC");
    expect(html).toContain("No contact yet. A draft for this carrier shows the recipient as not known.");
    expect(html.match(/<details class="add" open="">/g)).toHaveLength(1);
  });

  it("says so when the customer has no carriers", () => {
    const html = render({ customerId: "cust", customerName: "Harbor Home Goods", carriers: [] });
    expect(html).toContain("This customer has no carriers yet.");
    expect(html).toContain('href="/customers/cust/settings"');
  });
});
