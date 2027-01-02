import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DisputePackageDetail, DisputeSendState } from "portal";
import { describe, expect, it, vi } from "vitest";

vi.mock("./app/dispute-actions", () => ({
  approveDispute: async () => ({ message: "" }),
  declineDispute: async () => ({ message: "" }),
  requestDisputeChanges: async () => ({ message: "" }),
  withdrawDispute: async () => ({ message: "" }),
}));

const { DisputeDetailView, DisputeListView } = await import("./dispute-view");

function detail(over: Partial<DisputePackageDetail> = {}): DisputePackageDetail {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    reference: "TM-0123456789",
    invoiceNumber: "SL-1",
    carrier: "Sample Line",
    preparedAt: "2026-12-18T12:00:00Z",
    state: { state: "submitted", waitingForChecks: false, expiresAt: null, lapseReason: null, approvedAt: "2026-12-18T13:00:00Z" },
    requestedAmount: "100",
    currency: "USD",
    amountState: "established",
    late: false,
    subject: "Invoice SL-1: request for review",
    body: "Body\n\nTidemark ref: TM-0123456789",
    recipientEmail: "disputes@example-line.test",
    legalName: "Harbor Home Goods LLC",
    deadline: { kind: "no_deadline_found", lastDay: null, timeZone: null, cutoffAt: null, source: null },
    materialSha256: "a".repeat(64),
    attachments: [],
    approval: { email: "a@harbor.test", at: "2026-12-18T13:00:00Z" },
    changeRequest: null,
    decline: null,
    withdrawal: null,
    sendState: "sent",
    otherSendState: "none",
    updates: [],
    ...over,
  };
}

const REPLY_TO = "audits@example.test";
const text = (value: DisputePackageDetail) => renderToStaticMarkup(createElement(DisputeDetailView, { detail: value, replyTo: REPLY_TO })).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("an open deadline that comes from the carrier", () => {
  it("says where the last day comes from, and never that it is printed on the invoice", () => {
    const open = (source: string) => text(detail({ deadline: { kind: "carrier_open", lastDay: "2027-01-07", timeZone: "America/New_York", cutoffAt: "2027-01-08T05:00:00Z", source } })).replace(/&#x27;/g, "'");
    expect(open("carrier_terms")).toContain("Must be sent by Jan 7, 2027, 11:59 PM ET. From the carrier's tariff or terms. Last day to dispute: Jan 7, 2027, until the end of that day in America/New_York.");
    expect(open("carrier_told_us")).toContain("Must be sent by Jan 7, 2027, 11:59 PM ET. As the carrier told Tidemark. Last day to dispute: Jan 7, 2027");
    for (const page of [open("carrier_terms"), open("carrier_told_us")]) {
      expect(page).not.toContain("printed on the invoice");
      expect(page).not.toContain("carrier_open");
      expect(page).not.toContain("Late request");
    }
  });
});

describe("portal dispute page after sending (D3a-3)", () => {
  it("names the send state, and an uncertain send reads as still being sent", () => {
    expect(text(detail())).toContain("Dispute · Sent to the carrier");
    expect(text(detail({ state: { ...detail().state, state: "outcome_unknown" } }))).toContain("Dispute · Being sent");
  });

  it("tells the customer when a withdrawal came after sending began", () => {
    const withdrawal = { email: "a@harbor.test", byStaff: false, at: "2026-12-19T12:00:00Z", afterSendStarted: true };
    const told = "Tidemark sends no further dispute emails about it, and will tell the carrier it is withdrawn.";
    const after: [DisputeSendState, string][] = [
      ["sent", "The email was already sent to the carrier, and it is not recalled."],
      ["sending", "The email was already being sent, and it is not recalled."],
      ["uncertain", "We do not know whether the carrier has the email, and it is not recalled if it does."],
    ];
    for (const [sendState, says] of after) expect(text(detail({ withdrawal, sendState }))).toContain(`Approval withdrawn after sending began. ${says} ${told}`);
    const before = text(detail({ state: { ...detail().state, state: "withdrawn" }, withdrawal: { email: "a@harbor.test", byStaff: false, at: "2026-12-19T12:00:00Z", afterSendStarted: false } }));
    expect(before).toContain("Approval withdrawn.");
    expect(before).not.toContain("after sending began");
  });
});

describe("what withdrawing does, by send state (D3a-4a)", () => {
  const offered = (sendState: DisputeSendState, state: DisputePackageDetail["state"]["state"]) => text(detail({ sendState, state: { ...detail().state, state } }));

  it("before a send it stops the email; after one it stops further emails and recalls nothing", () => {
    expect(offered("none", "approved")).toContain("This email has not been sent. Withdrawing stops Tidemark from sending it.");
    expect(offered("none", "approved")).not.toContain("recall");
    expect(offered("sending", "sending")).toContain("This email is being sent now. Withdrawing stops any further emails about this dispute. It does not recall this one.");
    expect(offered("sent", "submitted")).toContain("This email was sent to the carrier. Withdrawing stops any further emails about this dispute. It does not recall the first one.");
    for (const state of ["none", "sending", "uncertain", "sent"] as const) expect(offered(state, "submitted")).toContain("Withdraw approval");
  });

  it("an older or resend package that was not sent never claims its own email was, whatever the dispute's other emails came to", () => {
    const withdrawal = { email: "a@harbor.test", byStaff: false, at: "2026-12-19T12:00:00Z", afterSendStarted: true };
    const states = { ...detail().state, state: "lapsed" as const };
    const others: [DisputeSendState, string, string][] = [
      ["sending", "another email about this dispute is being sent now.", "Another email about this dispute was already being sent, and it is not recalled."],
      ["uncertain", "Tidemark tried to send another email about this dispute and does not know whether the carrier has it.", "We do not know whether the carrier has another email about this dispute, and it is not recalled if it does."],
      ["sent", "another email about this dispute was sent to the carrier.", "Another email about this dispute was already sent to the carrier, and it is not recalled."],
    ];
    for (const [otherSendState, before, after] of others) {
      const open = text(detail({ sendState: "none", otherSendState, state: states }));
      expect(open).toContain("This email has not been sent");
      expect(open).toContain(before);
      expect(open).toContain("Withdrawing stops any further emails about this dispute.");
      const done = text(detail({ sendState: "none", otherSendState, state: states, withdrawal }));
      expect(done).toContain(`Approval withdrawn after sending began. This email was not sent. ${after}`);
      for (const page of [open, done]) expect(page).not.toMatch(/This email was sent|The email was already/);
    }
    expect(text(detail({ sendState: "none", otherSendState: "none", withdrawal }))).toContain("The send was refused, so the carrier did not get the email.");
  });

  it("an uncertain send is never said to have arrived", () => {
    const uncertain = offered("uncertain", "outcome_unknown");
    expect(uncertain).toContain("does not know whether the carrier has it. Withdrawing stops any further emails about this dispute. It does not recall the first one if it was sent.");
    expect(uncertain).not.toContain("was sent to the carrier");
  });
});

describe("updates from Tidemark (D3a-4a)", () => {
  it("shows the customer-facing update, the requested action and the due date, and nothing else", () => {
    const html = renderToStaticMarkup(
      createElement(DisputeDetailView, {
        detail: detail({
          updates: [
            { id: "22222222-2222-4222-8222-222222222222", at: "2026-12-21T15:00:00Z", state: "current", changedAt: null, update: "The carrier agreed to review the charges.", action: "Send us the gate receipt.", dueOn: "2027-01-10" },
            { id: "33333333-3333-4333-8333-333333333333", at: "2026-12-20T15:00:00Z", state: "current", changedAt: null, update: "The carrier confirmed it received the dispute.", action: null, dueOn: null },
          ],
        }),
        replyTo: REPLY_TO,
      }),
    );
    expect(html).toContain("Updates from Tidemark");
    expect(html).toContain("The carrier agreed to review the charges.");
    expect(html).toContain("What we need from you:</strong> Send us the gate receipt.");
    expect(html).toContain("Due by:</strong> Jan 10, 2027");
    expect(html).toContain("The carrier confirmed it received the dispute.");
    expect(html.match(/What we need from you/g)?.length).toBe(1);
    // How to send it goes with the action only, with the configured address and the reference to quote.
    expect(html.match(/How to send it/g)?.length).toBe(1);
    expect(html.replace(/<[^>]+>/g, "")).toContain(`How to send it: Email it to ${REPLY_TO} and quote the dispute reference TM-0123456789.`);
    expect(html).toContain(`href="mailto:${REPLY_TO}?subject=TM-0123456789"`);
  });

  it("without a configured address it names no address, and still gives the reference", () => {
    const updates: DisputePackageDetail["updates"] = [{ id: "22222222-2222-4222-8222-222222222222", at: "2026-12-21T15:00:00Z", state: "current", changedAt: null, update: "The carrier wants a receipt.", action: "Send us the gate receipt.", dueOn: null }];
    const html = renderToStaticMarkup(createElement(DisputeDetailView, { detail: detail({ updates }), replyTo: null }));
    expect(html.replace(/<[^>]+>/g, "")).toContain("How to send it: Email it to your Tidemark contact and quote the dispute reference TM-0123456789.");
    expect(html).not.toContain("mailto:");
  });

  it("marks a corrected update with its date, and a withdrawn one says so with no words of it", () => {
    const text = (updates: DisputePackageDetail["updates"]) => renderToStaticMarkup(createElement(DisputeDetailView, { detail: detail({ updates }), replyTo: REPLY_TO })).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    const corrected = text([{ id: "2", at: "2026-12-21T15:00:00Z", state: "corrected", changedAt: "2026-12-24T03:00:00Z", update: "The carrier did not get the email.", action: null, dueOn: null }]);
    expect(corrected).toContain("Dec 21, 2026 · Corrected Dec 23, 2026 The carrier did not get the email.");
    const withdrawn = text([{ id: "2", at: "2026-12-21T15:00:00Z", state: "withdrawn", changedAt: "2026-12-24T15:00:00Z", update: null, action: null, dueOn: null }]);
    expect(withdrawn).toContain("Dec 21, 2026 Tidemark withdrew this update on Dec 24, 2026.");
    expect(withdrawn).not.toMatch(/Corrected|What we need|Due by|How to send/);
  });

  it("shows no updates section before anything came back", () => {
    expect(renderToStaticMarkup(createElement(DisputeDetailView, { detail: detail(), replyTo: REPLY_TO }))).not.toContain("Updates from Tidemark");
  });
});

describe("late requests", () => {
  const plain = (value: DisputePackageDetail) => text(value).replace(/&#x27;/g, "'");
  const waiting = { ...detail().state, state: "awaiting_approval" as const, approvedAt: null };
  const late = (source: string | null = "invoice") =>
    detail({ late: true, approval: null, sendState: "none", state: waiting, deadline: { kind: "late_request", lastDay: "2025-03-05", timeZone: null, cutoffAt: null, source } });

  it("says late and that the carrier may refuse before the email, and asks for two boxes", () => {
    const page = plain(late());
    expect(page).toContain("Late request · Waiting for your approval");
    expect(page).toContain("Late request ready for your approval");
    const warning =
      "The carrier's dispute window has passed. The last day to dispute this invoice was March 5, 2025. This email asks the carrier to review the charges anyway. The carrier may refuse because the request is late.";
    expect(page).toContain(warning);
    expect(page.indexOf(warning)).toBeLessThan(page.indexOf("Subject:"));
    expect(page).toContain("Passed. Last day to dispute: March 5, 2025. Source: printed on the invoice.");
    const first = "I understand that the carrier's dispute window has passed and the carrier may refuse this request.";
    const second = "I approve Tidemark sending this email to Sample Line on our behalf.";
    expect(page.indexOf(first)).toBeGreaterThan(0);
    expect(page.indexOf(second)).toBeGreaterThan(page.indexOf(first));
    expect(page).toContain("Your approval lasts 30 days, or until your authorization ends if that is sooner.");
    const html = renderToStaticMarkup(createElement(DisputeDetailView, { detail: late(), replyTo: REPLY_TO }));
    expect(html.match(/<input[^>]*type="checkbox"[^>]*>/g)).toHaveLength(2);
    for (const box of html.match(/<input[^>]*type="checkbox"[^>]*>/g) ?? []) expect(box).toContain("required");
  });

  it("names each source, and nothing unknown", () => {
    for (const [source, says] of [["carrier_terms", "the carrier's tariff or terms"], ["carrier_told_us", "the carrier told us"], ["other", "another source Tidemark checked"], [null, "another source Tidemark checked"]] as const) {
      expect(plain(late(source))).toContain(`Last day to dispute: March 5, 2025. Source: ${says}.`);
    }
  });

  it("leaves a normal dispute with one box and no late words", () => {
    const html = renderToStaticMarkup(createElement(DisputeDetailView, { detail: detail({ approval: null, sendState: "none", state: waiting }), replyTo: REPLY_TO }));
    expect(html.match(/type="checkbox"/g)).toHaveLength(1);
    expect(html).toContain("Dispute ready for your approval");
    expect(html).not.toMatch(/late|dispute window/i);
  });

  it("labels it in the list", () => {
    const rows = (value: boolean) => renderToStaticMarkup(createElement(DisputeListView, { list: { approver: true, packages: [detail({ late: value })] } }));
    expect(rows(true)).toContain("Late request · Sent to the carrier");
    expect(rows(false)).not.toContain("Late request");
  });

  it("explains a normal email that missed its deadline, and only that one", () => {
    const says = "This email was not sent before its deadline, so it can no longer be sent. Tidemark may ask you to approve a late request instead.";
    const expired = (expiresAt: string) =>
      plain(detail({ sendState: "none", state: { ...waiting, state: "expired", expiresAt }, deadline: { kind: "printed_open", lastDay: "2027-01-07", timeZone: null, cutoffAt: "2027-01-07T05:00:00+00:00", source: null } }));
    expect(expired("2027-01-07T05:00:00Z")).toContain(says);
    expect(expired("2027-01-02T05:00:00Z")).not.toContain(says);
    expect(plain(detail())).not.toContain(says);
  });
});
