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
    // Nothing readable at all is missing, never set.
    expect(recipientState(null).kind).toBe("missing");
  });

  it("reads a limited-scope contact that could apply as a recipient to confirm, even when no all-invoices contact fits (review round 2)", () => {
    const limited = { ...candidate, id: "c2", email: "gulf@msc.test", scope: "limited", scope_note: "Gulf Coast lane", charge_type: undefined };
    const detentionOnly = { ...candidate, id: "c3", email: "detention@msc.test", charge_type: "detention" };
    const noMatch = { ...invoiceFirst, reason: "no_match" };
    const notes = ["invoice_contact_phone_only", "limited_scope_candidates", "routing_no_match"];
    const why = "A contact for only some invoices is on file and could apply. It is never chosen automatically, so a person must confirm the recipient.";

    // A demurrage invoice, a general limited-scope contact and a detention-only contact: the resolver says
    // no_match, and the limited contact could still be the right one.
    const state = recipientState({ ...open, notes, routing: noMatch, candidates: [limited, detentionOnly] });
    expect(state).toMatchObject({ kind: "confirm", why });
    expect(state.candidates.map((item) => item.destination)).toEqual(["gulf@msc.test", "detention@msc.test"]);
    // The same for a limited contact for the invoice's own charge type, and for an invoice whose types are mixed or not known.
    expect(recipientState({ ...open, notes, routing: noMatch, candidates: [{ ...limited, charge_type: "demurrage" }, detentionOnly] }).kind).toBe("confirm");
    const unknown = { ...noMatch, charge_types: [], charge_types_known: false };
    expect(recipientState({ ...open, notes, routing: unknown, candidates: [{ ...limited, charge_type: "detention" }] }).kind).toBe("confirm");
    const mixed = { ...noMatch, charge_types: ["demurrage", "detention"] };
    expect(recipientState({ ...open, notes, routing: mixed, candidates: [{ ...limited, charge_type: "detention" }] }).kind).toBe("confirm");
    // No limits anywhere (D1a's JSON): the only contact is limited-scope.
    expect(recipientState({ ...open, notes: ["limited_scope_candidates"], candidates: [limited] })).toMatchObject({ kind: "confirm", why });

    // Genuinely missing: the limited contact is for detention only and every line is demurrage.
    const ruledOut = recipientState({ ...open, notes, routing: noMatch, candidates: [{ ...limited, charge_type: "detention" }, detentionOnly] });
    expect(ruledOut).toMatchObject({ kind: "missing", why: "No contact on file fits this invoice's charges." });
  });

  it("reads a draft with a recipient as set, whatever notes it carries", () => {
    expect(recipientState({ channel: "email", recipient_email: "ar@line.test", source: "invoice", notes: ["directory_differs"], routing: invoiceFirst, candidates: [candidate] }).kind).toBe("set");
    expect(recipientState({ channel: "carrier_portal", portal_url: "https://portal.line.test", source: "directory", notes: [], candidates: [] }).kind).toBe("set");
  });
});
