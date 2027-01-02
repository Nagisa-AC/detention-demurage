import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { DisputeLists } from "../../../dispute-correspondence";
import type { SentDisputes } from "../../../sent-disputes";

const refuse = async () => ({ message: "" });
vi.mock("../customers/dispute-package-actions", () => ({
  resendNoticeAction: refuse,
  resolveBounceAction: refuse,
  setFollowUpAction: refuse,
  finishFollowUpAction: refuse,
  resolveNoticeAction: refuse,
  sendUpdateNoticeAction: refuse,
  addNoticeRecipientAction: refuse,
  preparePackageAction: refuse,
  selectRecipientAction: refuse,
  recordWithdrawalAction: refuse,
  sendPackageAction: refuse,
  settleSendAction: refuse,
  acknowledgeResendAction: refuse,
  prepareResendAction: refuse,
}));
vi.mock("./sent-disputes-action", () => ({ searchSentDisputes: async () => null }));
const { DisputesView } = await import("./disputes-view");

const CUSTOMER = "11111111-1111-4111-8111-111111111111";
const ref = { customerId: CUSTOMER, customer: "Acme Imports", invoiceId: "22222222-2222-4222-8222-222222222222", invoiceNumber: "SL-1", carrier: "Sample Line" };
const empty: DisputeLists = { followUps: [], uncertain: [], notices: [], authorizations: [] };
const noneSent: SentDisputes = { total: 0, rows: [] };

function text(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ");
}

describe("the staff Disputes page", () => {
  it("says when nothing needs anyone", () => {
    const html = text(renderToStaticMarkup(createElement(DisputesView, { lists: empty, sent: noneSent })));
    expect(html).toContain("0 items need someone, plus 0 authorization reminders");
    expect(html).toContain("No follow-up is due and no bounce is waiting.");
    expect(html).toContain("Every send has a known outcome.");
    expect(html).toContain("Every customer notice was sent or resolved.");
    expect(html).toContain("No authorization ends in the next 30 days");
  });

  it("shows a bounce with the deadline and without a resend flow, a follow-up with Done, and the other lists", () => {
    const html = renderToStaticMarkup(
      createElement(DisputesView, {
        lists: {
          followUps: [
            { ...ref, type: "bounce", id: "b1", dueOn: "2026-12-20", text: "disputes@sample-line.test", addressBlocked: true, cutoffAt: "2026-12-24T05:00:00Z", deadlineState: "close", late: false, lastDay: null },
            { ...ref, type: "next_action", id: "n1", dueOn: "2026-12-21", text: "Call the carrier.", addressBlocked: false, cutoffAt: null, deadlineState: "none", late: false, lastDay: null },
          ],
          uncertain: [{ ...ref, id: "a1", reference: "TM-ABC", recipientEmail: "disputes@sample-line.test", startedAt: "2026-12-21T15:00:00Z", confirmed: false, cutoffAt: "2026-12-10T05:00:00Z", deadlineState: "passed", late: false, lastDay: null }],
          notices: [
            { ...ref, late: false, noticeId: null, claimId: null, recipientId: "r1", status: "not_sent", addable: [], kind: "carrier_response", correspondenceId: "c1", packageId: "p1", portalUserId: "u1", email: "dana@acme.test", error: null, at: "2026-12-21T15:00:00Z", canSend: true, version: 0, reached: false },
            { ...ref, late: false, noticeId: null, claimId: null, recipientId: "r3", status: "sending", addable: [], kind: "carrier_response", correspondenceId: "c1", packageId: "p1", portalUserId: "u2", email: "lee@acme.test", error: null, at: "2026-12-21T15:00:00Z", canSend: false, version: 0, reached: false },
            { ...ref, late: false, noticeId: "x1", claimId: null, recipientId: null, status: "failed", addable: [], kind: "approval_requested", correspondenceId: null, packageId: "p1", portalUserId: "u1", email: "dana@acme.test", error: "SES refused: Throttling", at: "2026-12-21T15:00:00Z", canSend: true, version: 0, reached: false },
            { ...ref, late: false, noticeId: null, claimId: null, recipientId: "r2", status: "nobody", addable: [{ portalUserId: "u9", email: "new@acme.test" }], kind: "action_required", correspondenceId: "c2", packageId: "p1", portalUserId: null, email: null, error: null, at: "2026-12-21T15:00:00Z", canSend: false, version: 0, reached: false },
          ],
          authorizations: [
            { customerId: CUSTOMER, customer: "Acme Imports", state: "current", validUntil: "2027-01-05", openDisputes: 2 },
            { customerId: "33333333-3333-4333-8333-333333333333", customer: "Harbor Goods", state: "revoked", validUntil: "2026-12-01", openDisputes: 1 },
          ],
        },
        sent: noneSent,
      }),
    );
    const plain = text(html);
    // The two authorization reminders are named, not counted in.
    expect(plain).toContain("7 items need someone, plus 2 authorization reminders");
    expect(plain).toContain("Bounced");
    expect(plain).toContain("Deadline close");
    expect(plain).toContain("The dispute email to disputes@sample-line.test bounced, Dec 20, 2026.");
    expect(plain).toContain("Tidemark cannot send this dispute again; contact the carrier another way");
    expect(plain).toContain("Dispute deadline: Dec 23, 2026, 11:59 PM ET.");
    expect(plain).not.toMatch(/resend/i);
    expect(plain).toContain("Dec 21, 2026: Call the carrier.");
    expect(html).toContain(">Done<");
    expect(plain).toContain("We don't know whether TM-ABC reached disputes@sample-line.test.");
    expect(plain).toContain("Deadline passed");
    expect(plain).toContain("Carrier answered, to dana@acme.test: not sent yet.");
    expect(plain).toContain("Carrier answered, to lee@acme.test: being sent now.");
    expect(plain).toContain("Approval request, to dana@acme.test: failed (SES refused: Throttling).");
    expect(plain).toContain("Something needed from the customer: not sent. The customer had no active approver.");
    expect(plain).toContain("Send this update to new@acme.test");
    expect(html.match(/>Send notice</g)?.length).toBe(1);
    expect(html.match(/>Send again</g)?.length).toBe(1);
    // Every notice but the one being sent now. The arrow that shows it opens is drawn by the stylesheet.
    expect(html.match(/<summary>Resolve by hand/g)?.length).toBe(3);
    expect(html).toContain('name="recipientId" value="r1"');
    expect(plain).toContain("Ends soon");
    expect(plain).toContain("Last day: Jan 5, 2027. 2 open disputes. Ask for a new one before then.");
    expect(plain).toContain("Revoked");
    expect(plain).toContain("It was valid until Dec 1, 2026. 1 open dispute. Nothing new can be sent. Replies and money can still be recorded.");
    expect(html).toContain(`href="/customers/${CUSTOMER}/dispute-drafts/${ref.invoiceId}"`);
    expect(html).toContain(`href="/customers/${CUSTOMER}/representation"`);
  });

  it("labels a late request in every list, with its missed day and never as having no deadline", () => {
    const late = { cutoffAt: null, deadlineState: "none" as const, late: true, lastDay: "2025-03-05" };
    const html = renderToStaticMarkup(
      createElement(DisputesView, {
        lists: {
          ...empty,
          followUps: [
            { ...ref, type: "bounce", id: "b1", dueOn: "2026-12-20", text: "disputes@sample-line.test", addressBlocked: false, ...late },
            { ...ref, type: "next_action", id: "n1", dueOn: "2026-12-21", text: "Call the carrier.", addressBlocked: false, ...late },
          ],
          uncertain: [{ ...ref, id: "a1", reference: "TM-ABC", recipientEmail: "disputes@sample-line.test", startedAt: "2026-12-21T15:00:00Z", confirmed: false, ...late }],
        },
        sent: { total: 1, rows: [{ ...ref, id: "s1", reference: "TM-0123ABCDEF", recipientEmail: "disputes@sample-line.test", late: true, sentOn: "2026-12-20", status: "sent", latest: null }] },
      }),
    );
    expect(text(html).match(/Late request\. The last day to dispute was Mar 5, 2025\./g)).toHaveLength(3);
    // The label itself: once per row, the sent dispute included.
    expect(html.match(/>Late request</g)).toHaveLength(4);
    expect(html).not.toContain("No dispute deadline was found.");
  });

  it("labels a late request in 'Notices not sent', and only a late one", () => {
    const notice = { ...ref, noticeId: "x1", claimId: null, recipientId: null, status: "failed" as const, addable: [], kind: "approval_requested", correspondenceId: null, packageId: "p1", portalUserId: "u1", email: "dana@acme.test", error: "SES refused: Throttling", at: "2026-12-21T15:00:00Z", canSend: true, version: 0, reached: false };
    const render = (late: boolean) => renderToStaticMarkup(createElement(DisputesView, { lists: { ...empty, notices: [{ ...notice, late }] }, sent: { total: 0, rows: [] } }));
    expect(render(true).match(/>Late request</g)).toHaveLength(1);
    expect(render(false)).not.toContain("Late request");
  });

  it("lists sent disputes last, never counts them as work, and keeps the search out of the URL", () => {
    const sent: SentDisputes = {
      total: 63,
      rows: [
        { ...ref, id: "s1", reference: "TM-0123ABCDEF", recipientEmail: "disputes@sample-line.test", late: false, sentOn: "2026-12-20", status: "sent", latest: { kind: "auto_reply", receivedOn: "2026-12-21" } },
        { ...ref, id: "s2", reference: "TM-1123ABCDEF", recipientEmail: "disputes@sample-line.test", late: false, sentOn: "2026-12-19", status: "bounced", latest: null },
      ],
    };
    const html = renderToStaticMarkup(createElement(DisputesView, { lists: empty, sent }));
    const plain = text(html);
    expect(plain).toContain("0 items need someone, plus 0 authorization reminders");
    expect(plain.indexOf("Sent disputes")).toBeGreaterThan(plain.indexOf("Authorizations ending soon"));
    expect(plain).toContain("Showing 2 of 63. Search to find older ones.");
    expect(plain).toContain("TM-0123ABCDEF, to disputes@sample-line.test. First send Dec 20, 2026.");
    expect(plain).toContain("Latest email back: Automatic reply, Dec 21, 2026. Not an answer from the carrier.");
    expect(plain).toContain("No reply recorded.");
    expect(html).toContain(`href="/customers/${CUSTOMER}/dispute-drafts/${ref.invoiceId}"`);
    // No GET form anywhere in the source, and nothing pushes the text to the router.
    const source = readFileSync(new URL("./sent-disputes-list.tsx", import.meta.url), "utf8");
    expect(source).not.toMatch(/method="get"|useRouter|useSearchParams|console\./);
    expect(text(renderToStaticMarkup(createElement(DisputesView, { lists: empty, sent: noneSent })))).toContain("No dispute has been sent yet.");
  });
});
