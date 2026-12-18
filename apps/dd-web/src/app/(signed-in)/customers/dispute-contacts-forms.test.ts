import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ContactRow } from "../../../dispute-contacts";
import type { ContactFormState } from "./dispute-contacts-actions";

vi.mock("./dispute-contacts-actions", () => ({
  saveDisputeContact: async () => ({ message: "" }),
  retireContact: async () => ({ message: "" }),
}));

// The form's state comes from the server action. Each test sets what the action last returned.
let state: ContactFormState = { message: "" };
vi.mock("../kept-form", () => ({
  useKeptForm: () => [state, {}, false] as const,
}));

const { ContactForm, RetireForm } = await import("./dispute-contacts-forms");

function render(node: Parameters<typeof renderToStaticMarkup>[0]): string {
  return renderToStaticMarkup(node).replace(/\b_([A-Za-z]+)_[a-z0-9]+\b/g, "$1");
}

/** The kit field (its wrapper div) that holds the control with this name. */
function fieldOf(html: string, name: string): string {
  const fields = html.split('<div class="field">').slice(1);
  const found = fields.find((field) => field.includes(`name="${name}"`));
  if (found === undefined) throw new Error(`no field ${name}`);
  return found.slice(0, found.indexOf("</div>"));
}

const limitedPortal: ContactRow = {
  id: "c1",
  channel: "carrier_portal",
  email: null,
  portalUrl: "https://portal.example-line.test/disputes",
  scope: "limited",
  scopeNote: "Gulf Coast office only",
  chargeType: "detention",
  office: "Rail",
  sourceRef: "Carrier tariff rule 12",
  verifiedAt: "2026-12-14T15:00:00.000Z",
  verifiedBy: "Ada",
  retireReason: null,
};

describe("Dispute contact forms", () => {
  beforeEach(() => {
    state = { message: "" };
  });

  it("names the address field after the chosen method and shows the limited-scope field only for a limited contact", () => {
    const add = render(createElement(ContactForm, { customerId: "cust", billerId: "b1" }));
    expect(add).toContain(">Submission method</label>");
    expect(fieldOf(add, "destination")).toContain(">Email address</label>");
    expect(fieldOf(add, "destination")).toContain('type="email"');
    expect(add).not.toContain('name="scopeNote"');

    const replace = render(createElement(ContactForm, { customerId: "cust", billerId: "b1", replaces: limitedPortal }));
    expect(fieldOf(replace, "destination")).toContain(">Portal link</label>");
    expect(fieldOf(replace, "destination")).toContain('value="https://portal.example-line.test/disputes"');
    expect(fieldOf(replace, "destination")).not.toContain("Email address");
    expect(fieldOf(replace, "scopeNote")).toContain(">Describe the limit</label>");
    expect(fieldOf(replace, "scopeNote")).toContain('value="Gulf Coast office only"');
    expect(replace).toContain("Save replacement");
  });

  it("offers the charge type and an optional office or desk, and keeps a replaced contact's limits (E7)", () => {
    const add = render(createElement(ContactForm, { customerId: "cust", billerId: "b1" }));
    expect(fieldOf(add, "chargeType")).toContain(">Charges</label>");
    expect(fieldOf(add, "chargeType")).toMatch(/<option value="both" selected="">Demurrage and detention<\/option>/);
    expect(fieldOf(add, "chargeType")).toContain(">Demurrage only</option>");
    expect(fieldOf(add, "chargeType")).toContain(">Detention only</option>");
    expect(add).not.toMatch(/direction|import|export/i);
    expect(fieldOf(add, "office")).toContain(">Office or desk</label>");
    expect(fieldOf(add, "office")).toContain("&quot;Rail&quot; or &quot;New York&quot;");
    expect(fieldOf(add, "office")).not.toContain("required");
    // Review round 1: the two limits say what each is for.
    expect(fieldOf(add, "office")).toContain("The carrier office or desk that takes these disputes");
    // The older "Only some invoices" choice is worded as what it is: a limit other than the two above.
    expect(fieldOf(add, "scope")).toContain(">Other limit</label>");
    expect(fieldOf(add, "scope")).toMatch(/<option value="all_invoices" selected="">No other limit<\/option>/);
    expect(fieldOf(add, "scope")).toContain('<option value="limited">Another limit, such as one trade lane or account</option>');
    expect(fieldOf(add, "scope")).toContain("Only for a limit that is not a charge type or an office or desk. For one office or desk, fill in Office or desk above instead.");
    expect(add).not.toMatch(/Only some invoices|Applies to|Where it applies/);

    const replace = render(createElement(ContactForm, { customerId: "cust", billerId: "b1", replaces: limitedPortal }));
    expect(fieldOf(replace, "chargeType")).toMatch(/<option value="detention" selected="">/);
    expect(fieldOf(replace, "office")).toContain('value="Rail"');

    state = { message: "Keep the office or desk between 2 and 200 characters.", field: "office" };
    const refused = render(createElement(ContactForm, { customerId: "cust", billerId: "b1" }));
    expect(fieldOf(refused, "office")).toMatch(/<p class="error"[^>]*>Keep the office or desk between 2 and 200 characters\.<\/p>/);
  });

  it("shows a field's error under that field, not under the button", () => {
    state = { message: "Enter one email address.", field: "destination" };
    let html = render(createElement(ContactForm, { customerId: "cust", billerId: "b1" }));
    expect(fieldOf(html, "destination")).toMatch(/aria-invalid="true"/);
    expect(fieldOf(html, "destination")).toMatch(/<p class="error"[^>]*>Enter one email address\.<\/p>/);
    expect(fieldOf(html, "sourceRef")).not.toContain("Enter one email address.");
    expect(html.match(/Enter one email address\./g)).toHaveLength(1);
    expect(html).not.toContain('role="status"');

    state = { message: "Say where this contact came from.", field: "sourceRef" };
    html = render(createElement(ContactForm, { customerId: "cust", billerId: "b1" }));
    expect(fieldOf(html, "sourceRef")).toMatch(/<p class="error"[^>]*>Say where this contact came from\.<\/p>/);
    expect(fieldOf(html, "destination")).not.toContain("aria-invalid");

    state = { message: "Say where this contact applies.", field: "scopeNote" };
    html = render(createElement(ContactForm, { customerId: "cust", billerId: "b1", replaces: limitedPortal }));
    expect(fieldOf(html, "scopeNote")).toMatch(/<p class="error"[^>]*>Say where this contact applies\.<\/p>/);

    state = { message: "Enter a reason for retiring this contact.", field: "reason" };
    html = render(createElement(RetireForm, { customerId: "cust", contactId: "c1" }));
    expect(fieldOf(html, "reason")).toMatch(/<p class="error"[^>]*>Enter a reason for retiring this contact\.<\/p>/);
    expect(html).not.toContain('role="status"');
  });

  it("keeps a refusal about the whole form, and a success, under the button", () => {
    state = { message: "This changed since you opened it. Reload." };
    let html = render(createElement(ContactForm, { customerId: "cust", billerId: "b1" }));
    expect(html).toMatch(/role="status"[^>]*data-tone="error"|data-tone="error"[^>]*role="status"/);
    expect(html).not.toContain('class="error"');
    state = { message: "Contact saved." };
    html = render(createElement(ContactForm, { customerId: "cust", billerId: "b1" }));
    expect(html).toMatch(/data-tone="success"/);
  });
});
