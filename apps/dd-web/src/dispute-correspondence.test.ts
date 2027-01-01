import { describe, expect, it } from "vitest";
import { NOTICE_UNCERTAIN, NOT_TICKED, noticesText, oneNoticeText, parseDisputeLists, correspondenceFieldsProblem, type CorrespondenceFields } from "./dispute-correspondence";
import { looksLikeEmail, representationFileKey, representationFileTypes, fileRejectMessage } from "./dispute-representation";
import { disputeUpdateNotice } from "portal/dispute-mail";

const CUSTOMER = "11111111-1111-4111-8111-111111111111";
const PACKAGE = "22222222-2222-4222-8222-222222222222";

function fields(over: Partial<CorrespondenceFields> = {}): CorrespondenceFields {
  return {
    packageId: PACKAGE,
    attemptId: "",
    kind: "carrier_reply",
    receivedOn: "2026-12-21",
    from: "claims@example-line.test",
    subject: "RE: dispute",
    summary: "They will review it.",
    tellCustomer: false,
    customerUpdate: "",
    customerAction: "",
    customerDueOn: "",
    ...over,
  };
}

describe("saved emails as evidence (D3a-4a)", () => {
  it("accepts only message/rfc822 under disputes/correspondence/<customer>/<sha>.eml", () => {
    expect(representationFileTypes("correspondence")).toEqual(["message/rfc822"]);
    const sha = "a".repeat(64);
    expect(representationFileKey("correspondence", CUSTOMER.toUpperCase(), sha, "message/rfc822")).toBe(`disputes/correspondence/${CUSTOMER}/${sha}.eml`);
    expect(representationFileKey("correspondence", CUSTOMER, sha, "application/pdf")).toBeNull();
    expect(fileRejectMessage("type", "correspondence")).toBe("Only a saved email (.eml) can be uploaded.");
  });

  it("recognises a saved email by its first header line, with or without the mbox From line or a BOM", () => {
    const encode = (text: string) => new TextEncoder().encode(text);
    expect(looksLikeEmail(encode("Delivered-To: audits@tidemark.test\r\nReceived: from x\r\n"))).toBe(true);
    expect(looksLikeEmail(encode("From claims@example-line.test Mon Dec 21 10:00:00 2026\nReturn-Path: <x>\n"))).toBe(true);
    expect(looksLikeEmail(encode("\ufeffMIME-Version: 1.0\n"))).toBe(true);
    expect(looksLikeEmail(encode("%PDF-1.7\n"))).toBe(false);
    expect(looksLikeEmail(encode("<!doctype html><html>"))).toBe(false);
    expect(looksLikeEmail(encode("hello there: no\n"))).toBe(false);
    expect(looksLikeEmail(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe(false);
  });

  it("checks the form before anything is copied", () => {
    expect(correspondenceFieldsProblem(fields())).toBeNull();
    expect(correspondenceFieldsProblem(fields({ kind: "bounce" }))).toBe("Choose the send that bounced.");
    expect(correspondenceFieldsProblem(fields({ kind: "bounce", attemptId: PACKAGE }))).toBeNull();
    expect(correspondenceFieldsProblem(fields({ kind: "spam" }))).toBe("Choose what came back.");
    expect(correspondenceFieldsProblem(fields({ receivedOn: "yesterday" }))).toBe("Enter the day it arrived.");
    expect(correspondenceFieldsProblem(fields({ summary: "ok" }))).toBe("Say in 3 to 2,000 characters what it says.");
    // Without "Also tell the customer" no customer field may be sent at all.
    for (const over of [{ customerUpdate: "bounce" }, { customerAction: "Send the receipt." }, { customerDueOn: "2027-01-01" }]) expect(correspondenceFieldsProblem(fields(over))).toBe(NOT_TICKED);
    const told = { tellCustomer: true, customerUpdate: "The carrier agreed." };
    expect(correspondenceFieldsProblem(fields({ tellCustomer: true }))).toBe('Write the update for the customer, or untick "Also tell the customer".');
    expect(correspondenceFieldsProblem(fields({ tellCustomer: true, customerAction: "Send the receipt." }))).toBe('Write the update for the customer, or untick "Also tell the customer".');
    expect(correspondenceFieldsProblem(fields({ ...told, customerDueOn: "2027-01-01" }))).toBe("A due date needs a requested action.");
    expect(correspondenceFieldsProblem(fields({ tellCustomer: true, customerUpdate: "The carrier agreed.", customerAction: "Send the receipt.", customerDueOn: "2027-01-01" }))).toBeNull();
    expect(correspondenceFieldsProblem(fields({ attemptId: "nope" }))).toBe("This changed since you opened it. Reload.");
  });

  it("writes the two update notices with a link and the due day, and nothing about the dispute", () => {
    const action = disputeUpdateNotice("https://portal.test", PACKAGE, "dana@acme.test", "action_required", "2027-01-10");
    expect(action.subject).toBe("A dispute needs something from you");
    expect(action.text).toContain("Please do this by Jan 10, 2027.");
    expect(action.text).toContain(`https://portal.test/disputes/${PACKAGE}`);
    const response = disputeUpdateNotice("https://portal.test", PACKAGE, "dana@acme.test", "carrier_response");
    expect(response.subject).toBe("An update on your dispute");
    expect(response.text).not.toContain("Please do this by");
    expect(response.text).toContain(`https://portal.test/disputes/${PACKAGE}`);
  });

  it("reads the Disputes page's lists and ignores rows it cannot place", () => {
    const lists = parseDisputeLists({
      follow_ups: [{ type: "bounce", id: "b1", customer_id: CUSTOMER, customer: "Acme", invoice_id: "i1", invoice_number: "SL-1", carrier: "Line", due_on: "2026-12-20", text: "x@y.test", address_blocked: true, cutoff_at: null, deadline_state: "none", late: true, last_day: "2025-03-05" }],
      uncertain: [{ id: "a1", customer_id: CUSTOMER, reference: "TM-1", recipient_email: "x@y.test", started_at: "2026-12-21T00:00:00Z", confirmed: false, cutoff_at: "2027-01-01T05:00:00Z", deadline_state: "close" }],
      notices: [{ notice_id: null, recipient_id: "r1", status: "nobody", addable: [{ portal_user_id: "u9", email: "new@acme.test" }], kind: "carrier_response", correspondence_id: "c1", package_id: PACKAGE, portal_user_id: null, email: null, error: null, at: "2026-12-21T00:00:00Z", can_send: false, customer_id: CUSTOMER }],
      authorizations: [{ customer_id: CUSTOMER, customer: "Acme", state: "current", valid_until: "2027-01-05", open_disputes: 2 }],
    });
    expect(lists.followUps).toEqual([expect.objectContaining({ type: "bounce", id: "b1", addressBlocked: true, deadlineState: "none", cutoffAt: null, late: true, lastDay: "2025-03-05" })]);
    expect(lists.uncertain).toEqual([expect.objectContaining({ id: "a1", deadlineState: "close", confirmed: false, late: false, lastDay: null })]);
    expect(lists.notices).toEqual([expect.objectContaining({ noticeId: null, recipientId: "r1", status: "nobody", addable: [{ portalUserId: "u9", email: "new@acme.test" }], correspondenceId: "c1", canSend: false, email: null })]);
    expect(lists.authorizations).toEqual([{ customerId: CUSTOMER, customer: "Acme", state: "current", validUntil: "2027-01-05", openDisputes: 2 }]);
    expect(parseDisputeLists(undefined)).toEqual({ followUps: [], uncertain: [], notices: [], authorizations: [] });
    expect(noticesText({ sent: 0, failed: 0, uncertain: 0, skipped: ["nobody"] })).toBe("No active approver to tell. Tell the customer another way, then resolve the notice.");
    expect(noticesText({ sent: 1, failed: 1, uncertain: 0, skipped: [] })).toBe("Some approvers could not be told. Retry each one on the update.");
    expect(noticesText({ sent: 1, failed: 0, uncertain: 0, skipped: ["inactive"] })).toBe("That person is no longer an active approver, so nothing was sent to them. Tell the customer another way, then resolve the notice.");
    expect(noticesText({ sent: 0, failed: 0, uncertain: 0, skipped: ["sending"] })).toBe("That notice is already being sent. Reload in a few minutes.");
    expect(noticesText({ sent: 0, failed: 0, uncertain: 0, skipped: [] })).toBe("Nobody is left to tell.");
    expect(noticesText({ sent: 1, failed: 0, uncertain: 1, skipped: [] })).toBe("We don't know whether every notice went out. Check each one on the update; a retry may be a second copy.");
    // One person's notice: an uncertain one is never called a failure, and a stale tab is told why nothing was sent.
    const one = (over: Partial<Parameters<typeof oneNoticeText>[0]>) => oneNoticeText({ sent: 0, failed: 0, uncertain: 0, skipped: [], ...over });
    expect(one({ sent: 1 })).toBe("Sent.");
    expect(one({ failed: 1 })).toBe("It failed. The failure is recorded.");
    expect(one({ uncertain: 1 })).toBe(NOTICE_UNCERTAIN);
    expect(one({ skipped: ["resolved"] })).toBe("This notice was already resolved by hand, so nothing was sent.");
    expect(one({ skipped: ["sent"] })).toBe("That person was already told, so nothing was sent.");
    expect(one({ skipped: ["closed"] })).toBe("Nothing was sent. The package is no longer waiting for approval.");
  });
});
