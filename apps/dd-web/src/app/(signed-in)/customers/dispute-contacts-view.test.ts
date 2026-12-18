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
    chargeType: "both",
    office: null,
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
    expect(html).toContain("Email · Demurrage and detention");
    expect(html).toContain("Carrier portal · Demurrage and detention · Other limit: Gulf Coast office only");
    expect(html).not.toContain("All invoices");
    expect(html).not.toContain("Only:");
    expect(html).toContain("Carrier website, contact page");
    expect(html).toContain("Recorded by Ada");
    expect(html).toContain("History (3)");
    expect(html).toContain("old@example-line.test");
    expect(html).toContain("Replaced");
    // One contact covers all invoices, so there is no conflict warning.
    expect(html).not.toContain("Tidemark will not choose between them");
    // Replace and Retire are real buttons, one pair per current contact, in the row's right-hand group.
    expect(html.match(/<button(?=[^>]*type="button")(?=[^>]*aria-expanded="false")[^>]*>Replace<\/button>/g)).toHaveLength(2);
    expect(html.match(/<button(?=[^>]*type="button")(?=[^>]*aria-expanded="false")[^>]*>Retire<\/button>/g)).toHaveLength(2);
    expect(html).toMatch(/<div class="rowActions"><button[^>]*>Replace<\/button><button[^>]*>Retire<\/button><\/div>/);
    expect(html).not.toContain("<summary>Replace</summary>");
    // The carrier's display name leads, with the id as secondary text.
    expect(html).toMatch(/<span class="carrierName">Sample Line Logistics<\/span><span class="carrierSub">sample_line<\/span>/);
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
    // With no display name, the id is shown.
    expect(html).toMatch(/<span class="carrierId">other_line<\/span>/);
  });

  it("shows each contact's charge type and office, and does not call separate charge-type contacts a conflict (E7)", () => {
    const msc = [
      row({ id: "c1", email: "demurrage@msc.test", chargeType: "demurrage" }),
      row({ id: "c2", email: "detention@msc.test", chargeType: "detention" }),
      row({ id: "c3", email: "ny@msc.test", office: "New York" }),
    ];
    const html = render({
      customerId: "cust",
      customerName: "Harbor Home Goods",
      carriers: [{ billerId: "b1", partyId: "msc", kind: "ocean_carrier", current: current(msc), history: msc }],
    });
    expect(html).toContain("Email · Demurrage only");
    expect(html).toContain("Email · Detention only");
    expect(html).toContain("Email · Demurrage and detention · Office or desk: New York");
    expect(html).not.toContain("Tidemark will not choose between them");
    expect(html).toContain("A contact for one office or desk, or with another limit such as one trade lane, is never chosen automatically");
  });

  it("does not warn when the unlimited contacts all point at one destination, as the resolver treats them (review round 1)", () => {
    const same = [row({ id: "c1" }), row({ id: "c2", email: "Disputes@Example-Line.test" })];
    const carriers = (rows: ContactHistoryRow[]) => ({
      customerId: "cust",
      customerName: "Harbor Home Goods",
      carriers: [{ billerId: "b1", partyId: "sample_line", kind: "ocean_carrier", current: current(rows), history: rows }],
    });
    expect(render(carriers(same))).not.toContain("Tidemark will not choose between them");
    // A portal and an email are two destinations, and a third row repeating one of them is not a third.
    const mixed = [...same, row({ id: "c3", channel: "carrier_portal", email: null, portalUrl: "https://portal.example-line.test/disputes" })];
    expect(render(carriers(mixed))).toContain("2 contacts cover all of this carrier&#x27;s invoices. Tidemark will not choose between them.");
  });

  it("labels the add form for the default method and hides the limited-scope field", () => {
    const html = render({
      customerId: "cust",
      customerName: "Harbor Home Goods",
      carriers: [{ billerId: "b1", partyId: "sample_line", kind: "ocean_carrier", current: [], history: [] }],
    });
    expect(html).toContain(">Submission method</label>");
    expect(html).not.toContain("Sent by");
    expect(html).toContain(">Email address</label>");
    expect(html).not.toContain(">Portal link</label>");
    expect(html).not.toContain("Email address or portal link");
    expect(html).not.toContain("Where it applies");
    expect(html).not.toContain('name="scopeNote"');
  });

  it("says so when the customer has no carriers", () => {
    const html = render({ customerId: "cust", customerName: "Harbor Home Goods", carriers: [] });
    expect(html).toContain("This customer has no carriers yet.");
    expect(html).toContain('href="/customers/cust/settings"');
  });
});
