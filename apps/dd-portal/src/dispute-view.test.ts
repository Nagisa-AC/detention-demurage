import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DisputePackageDetail } from "portal";
import { describe, expect, it, vi } from "vitest";

vi.mock("./app/dispute-actions", () => ({
  approveDispute: async () => ({ message: "" }),
  declineDispute: async () => ({ message: "" }),
  requestDisputeChanges: async () => ({ message: "" }),
  withdrawDispute: async () => ({ message: "" }),
}));

const { DisputeDetailView } = await import("./dispute-view");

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
    subject: "Invoice SL-1: request for review",
    body: "Body\n\nTidemark ref: TM-0123456789",
    recipientEmail: "disputes@example-line.test",
    legalName: "Harbor Home Goods LLC",
    deadline: { kind: "no_deadline_found", lastDay: null, timeZone: null, cutoffAt: null },
    materialSha256: "a".repeat(64),
    attachments: [],
    approval: { email: "a@harbor.test", at: "2026-12-18T13:00:00Z" },
    changeRequest: null,
    decline: null,
    withdrawal: null,
    ...over,
  };
}

const text = (value: DisputePackageDetail) => renderToStaticMarkup(createElement(DisputeDetailView, { detail: value })).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("portal dispute page after sending (D3a-3)", () => {
  it("names the send state, and an uncertain send reads as still being sent", () => {
    expect(text(detail())).toContain("Dispute · Sent to the carrier");
    expect(text(detail({ state: { ...detail().state, state: "outcome_unknown" } }))).toContain("Dispute · Being sent");
  });

  it("tells the customer when a withdrawal came after sending began", () => {
    const after = text(detail({ withdrawal: { email: "a@harbor.test", byStaff: false, at: "2026-12-19T12:00:00Z", afterSendStarted: true } }));
    expect(after).toContain("Approval withdrawn after sending began. The carrier may already have this email.");
    const before = text(detail({ state: { ...detail().state, state: "withdrawn" }, withdrawal: { email: "a@harbor.test", byStaff: false, at: "2026-12-19T12:00:00Z", afterSendStarted: false } }));
    expect(before).toContain("Approval withdrawn.");
    expect(before).not.toContain("after sending began");
  });
});
