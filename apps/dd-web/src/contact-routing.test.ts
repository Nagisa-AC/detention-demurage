import { describe, expect, it } from "vitest";
import { recipientState } from "./contact-routing";

const candidate = { id: "c1", channel: "email", email: "demurrage@msc.test", portal_url: null, scope: "all_invoices", scope_note: null, charge_type: "demurrage", office: null };
const open = { channel: "unknown", recipient_email: null, source: "none", contact_id: null, candidates: [candidate] };
const invoiceFirst = { policy: "contact-routing-v1", reason: "invoice_contact", charge_types: ["demurrage"], charge_types_known: true };

describe("recipientState", () => {
  it("gives the invoice's own reason, not the general rule, when the carrier also has limited contacts", () => {
    for (const [note, words] of [
      ["invoice_contact_ambiguous", "The invoice names more than one address. A person must confirm the recipient."],
      ["invoice_contact_unsupported", "The invoice shows an address that could not be read whole. A person must confirm the recipient."],
      ["invoice_contact_instructions", "The invoice gives instructions and no address. A person must confirm the recipient."],
    ] as const) {
      const state = recipientState({ ...open, needs_confirmation: true, notes: ["limited_scope_candidates", note], routing: invoiceFirst });
      expect(state.kind, note).toBe("confirm");
      expect(state.why, note).toBe(words);
      expect(state.why, note).not.toContain("comes first");
      expect(state.candidates.map((item) => [item.destination, item.chargeType]), note).toEqual([["demurrage@msc.test", "demurrage"]]);
    }
    // The invoice's reason also comes before an open routing reason.
    const both = recipientState({ ...open, needs_confirmation: true, notes: ["invoice_contact_ambiguous", "routing_tie"], routing: { ...invoiceFirst, reason: "tie" } });
    expect(both.why).toContain("names more than one address");
  });

  it("reads the open routing reasons as a recipient to confirm", () => {
    for (const reason of ["tie", "office_unresolved", "charge_types_mixed", "charge_types_unknown"]) {
      const state = recipientState({ ...open, needs_confirmation: true, notes: ["invoice_contact_phone_only", `routing_${reason}`], routing: { ...invoiceFirst, reason } });
      expect(state.kind, reason).toBe("confirm");
      expect(state.why, reason).toMatch(/person must confirm the recipient\.$/);
    }
  });

  it("derives what the stored JSON does not flag: unlimited contacts that disagree, and no recipient on file", () => {
    // D1a's JSON for two unlimited contacts with different addresses carries no needs_confirmation and no routing.
    const conflicting = recipientState({ ...open, notes: ["conflicting"], candidates: [{ ...candidate, charge_type: undefined }, { ...candidate, id: "c2", email: "billing@msc.test", charge_type: undefined }] });
    expect(conflicting).toMatchObject({ kind: "confirm", why: "More than one contact on file covers this invoice, with different addresses. A person must confirm the recipient." });
    expect(conflicting.candidates.map((item) => item.chargeType)).toEqual(["both", "both"]);

    expect(recipientState({ ...open, candidates: [], notes: ["no_contact"] })).toEqual({ kind: "missing", why: "No dispute contact is on file for this carrier.", candidates: [] });
    expect(recipientState({ ...open, notes: ["invoice_contact_phone_only", "routing_no_match"], routing: { ...invoiceFirst, reason: "no_match" } })).toMatchObject({
      kind: "missing",
      why: "No contact on file fits this invoice's charges.",
    });
    expect(recipientState({ ...open, notes: ["limited_scope_candidates"] })).toMatchObject({ kind: "confirm" });
    // Nothing readable at all is missing, never set.
    expect(recipientState(null).kind).toBe("missing");
  });

  it("reads a draft with a recipient as set, whatever notes it carries", () => {
    expect(recipientState({ channel: "email", recipient_email: "ar@line.test", source: "invoice", notes: ["directory_differs"], routing: invoiceFirst, candidates: [candidate] }).kind).toBe("set");
    expect(recipientState({ channel: "carrier_portal", portal_url: "https://portal.line.test", source: "directory", notes: [], candidates: [] }).kind).toBe("set");
  });
});
