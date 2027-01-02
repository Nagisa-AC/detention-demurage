import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { DraftPreview, PreviewExcluded, PreviewVersion } from "../../../dispute-draft-preview";
import type { DraftState } from "../../../dispute-drafts";
import type { StaffAttempt, StaffPackage } from "../../../dispute-packages";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));
vi.mock("./dispute-drafts-actions", () => ({ generateDraftsNow: async () => undefined }));
vi.mock("./dispute-package-actions", () => ({
  preparePackageAction: async () => ({ message: "" }),
  selectRecipientAction: async () => ({ message: "" }),
  recordWithdrawalAction: async () => ({ message: "" }),
  resendNoticeAction: async () => ({ message: "" }),
  sendPackageAction: async () => ({ message: "" }),
  settleSendAction: async () => ({ message: "" }),
  acknowledgeResendAction: async () => ({ message: "" }),
  prepareResendAction: async () => ({ message: "" }),
  resolveBounceAction: async () => ({ message: "" }),
  setFollowUpAction: async () => ({ message: "" }),
  finishFollowUpAction: async () => ({ message: "" }),
  resolveNoticeAction: async () => ({ message: "" }),
  sendUpdateNoticeAction: async () => ({ message: "" }),
  addNoticeRecipientAction: async () => ({ message: "" }),
}));

const { DisputeDraftPreviewView, amountText, evidenceLines, evidenceText, previewStatus } = await import("./dispute-draft-preview-view");

const BODY = "Hello,\n\nWe are writing about invoice EXL-1.\n\n1. Free time\nPlease review <this> & that.\n\nThank you.";

function state(over: Partial<DraftState> = {}): DraftState {
  return { invoiceId: "inv-1", invoiceNumber: "EXL-1", state: "available", reason: null, detail: null, versionId: "v-2", failure: null, newerTemplate: false, work: false, recipient: null, held: null, ...over };
}

function version(over: Partial<PreviewVersion> = {}): PreviewVersion {
  return {
    id: "v-2",
    number: 2,
    createdAt: "2026-12-16T15:00:00Z",
    templateVersion: "dispute-email-v1",
    trigger: "publish",
    subject: "Invoice EXL-1 (B/L EXLN4471029): request for review",
    body: BODY,
    contact: {
      channel: "email",
      recipientEmail: "disputes@sample-line.example",
      portalUrl: null,
      source: "directory",
      invoiceContact: "none",
      invoiceEmails: [],
      invoiceInstructions: null,
      invoicePage: null,
      instructionsLink: null,
      needsConfirmation: false,
      notes: ["limited_scope_candidates"],
      routing: null,
      chosen: { channel: "email", destination: "disputes@sample-line.example", scope: "all_invoices", scopeNote: null, chargeType: "both", office: null, verifiedAt: "2026-12-10T15:00:00Z", verifiedBy: "Ada", sourceRef: "Carrier website, disputes page" },
      others: [{ channel: "email", destination: "west@sample-line.example", scope: "limited", scopeNote: "West coast offices", chargeType: "both", office: null, verifiedAt: null, verifiedBy: null, sourceRef: null }],
    },
    deadline: { state: "printed", text: "Within 30 days of the invoice date", page: 2, values: [] },
    originalTotal: "500.00",
    originalTotalState: "complete",
    requestedAmount: "500.00",
    currency: "USD",
    amountState: "established",
    amountReason: null,
    calculation: null,
    authorizationRequired: true,
    findings: [
      { findingId: "f-3", findingStatusId: "s-3", position: 1, rule: "R3", status: "validated", amount: "500.00", currency: "USD", role: "counted", printedFreeTime: false },
      { findingId: "f-5", findingStatusId: "s-5", position: 2, rule: "R5", status: "approved", amount: "250.00", currency: "USD", role: "counted", printedFreeTime: false },
    ],
    evidence: [
      { findingStatusId: "s-3", position: 1, kind: "invoice_page", invoiceNumber: "EXL-1", page: 1, elementKey: null, section: null, sectionPage: null },
      { findingStatusId: "s-3", position: 2, kind: "contract_term", invoiceNumber: null, page: null, elementKey: null, section: "Clause 7.2", sectionPage: 4 },
      { findingStatusId: "s-5", position: 1, kind: "related_invoice", invoiceNumber: "EXL-A", page: 1, elementKey: null, section: null, sectionPage: null },
    ],
    attachments: [
      { documentId: "d-1", role: "invoice", suggested: true, reason: "disputed_invoice", invoiceNumber: "EXL-1", findings: [1, 2] },
      { documentId: "d-a", role: "related_invoice", suggested: false, reason: "may_disclose_other_charges", invoiceNumber: "EXL-A", findings: [2] },
    ],
    ...over,
  };
}

function preview(over: Partial<DraftPreview> = {}): DraftPreview {
  return {
    customerId: "c-1",
    invoiceId: "inv-1",
    invoiceNumber: "EXL-1",
    state: state(),
    version: version(),
    history: [
      { number: 2, createdAt: "2026-12-16T15:00:00Z", trigger: "publish", summary: "Findings were added.", templateVersion: "dispute-email-v1" },
      { number: 1, createdAt: "2026-12-15T15:00:00Z", trigger: "reconcile", summary: "First draft for this invoice.", templateVersion: "dispute-email-v1" },
    ],
    events: [],
    excluded: [],
    blocking: [],
    packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [] },
    recipientOptions: { blockedRecipient: null, mode: "none", afterBounce: false, options: [] },
    prepareProblems: { billedParty: null, sender: null },
    ...over,
  };
}

function left(findingId: string, reason: string, over: Partial<PreviewExcluded> = {}): PreviewExcluded {
  return { findingId, reason, rule: "R3", amount: "150.00", currency: "USD", problem: null, ...over };
}

function render(value: DraftPreview): string {
  return renderToStaticMarkup(createElement(DisputeDraftPreviewView, { customerName: "Harbor Home Goods", preview: value }));
}

function textOf(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
}

describe("Dispute email preview", () => {
  it("shows the whole stored email, who it goes to, the findings, the amounts, the evidence and the attachments", () => {
    const html = render(preview());
    const text = textOf(html);
    // The body is printed whole, with its line breaks, and escaped.
    expect(html).toContain(`>${BODY.replace("&", "&amp;").replace("<this>", "&lt;this&gt;")}</pre>`);
    expect(html.match(/<pre\b/g)).toHaveLength(1);
    expect(text).toContain("Subject Invoice EXL-1 (B/L EXLN4471029): request for review");
    expect(text).toContain("Invoice EXL-1 · Open invoice · Version 2, written");
    expect(text).toContain("Draft ready");
    expect(text).toContain("Submission method Email");
    expect(text).toContain("Recipient disputes@sample-line.example");
    expect(text).toContain("Dispute contact on file. Verified");
    expect(text).toContain("by Ada. Source: Carrier website, disputes page");
    expect(text).toContain("A dispute contact with another limit is on file. It was not used as the recipient.");
    expect(text).toContain("Not used as the recipient. Email: west@sample-line.example. Other limit: West coast offices.");
    expect(text).toContain("1. R3 · Free time · USD 500.00");
    // R5 is named by what it found. The page never calls the charges a duplicate.
    expect(text).toContain("2. R5 · Overlapping dates · USD 250.00");
    expect(text).not.toMatch(/duplicate/i);
    expect(text).toContain("Approved when the draft was written. Included in the overlap-adjusted calculation.");
    expect(text).not.toContain("Counted once in the total");
    expect(text).toContain("Evidence references identify the records used when the draft was written. Linked records and the invoice identifiers shown here may reflect later changes.");
    expect(text).toContain("Requested adjustment USD 500.00");
    expect(text).toContain("Original calculated total USD 500.00");
    expect(text).toContain("Finding amounts can cover the same dollars, so they are not added together.");
    expect(text).not.toContain("750.00");
    expect(text).toContain("Dispute deadline Within 30 days of the invoice date (invoice page 2)");
    expect(text).toContain("Invoice EXL-1, page 1");
    expect(text).toContain("Contract term, Clause 7.2, page 4");
    expect(text).toContain("Earlier invoice EXL-A, page 1");
    expect(text).toContain("Invoice EXL-1 The disputed invoice. Suggested. Supports finding 1, 2.");
    expect(text).toContain("Invoice EXL-A An earlier invoice named in a finding. Not suggested: it may disclose other charges. Supports finding 2.");
    expect(text).toContain("Customer authorization Required before submission. No document is stored yet, so nothing is attached.");
    expect(html).toContain('href="/customers/c-1/findings/f-3"');
    expect(html).toContain('href="/customers/c-1/dispute-drafts"');
    expect(html).toContain('href="/review/inv-1"');
  });

  it("shows how the amount was made, and no longer warns about a difference: the email explains it (v4)", () => {
    const parts = "500.00 free time + 300.00 already billed on invoice EXL-A";
    const text = textOf(render(preview({ version: version({ requestedAmount: "800.00", originalTotal: "800.00", calculation: parts }) })));
    expect(text).toContain(`How it was calculated ${parts}`);
    expect(text).not.toContain("Do not send this email yet");
    expect(textOf(render(preview()))).not.toContain("How it was calculated");
  });

  it("warns before Prepare about each finding left out, with its amount, and that only one dispute can be sent", () => {
    const problem = "The free time printed on the invoice conflicts in more than one way.";
    const text = textOf(render(preview({ excluded: [left("f-9", "already_sent"), left("f-8", "status_dropped"), left("f-7", "status_identified", { amount: "1150.00", problem }), left("f-6", "authorization_changed", { rule: "R5" })] })));
    const warning = "2 findings are left out of this email. Only one initial dispute can be sent per invoice, so a finding left out now can't be sent on its own later.";
    expect(text).toContain(`${warning} R3 · USD 1,150.00 Its status is identified. ${problem} R5 · USD 150.00 Approved, but the approval is not current.`);
    expect(text.indexOf(warning)).toBeLessThan(text.indexOf("Prepare for customer approval"));
    expect(textOf(render(preview({ excluded: [left("f-7", "status_identified")] })))).toContain("1 finding is left out of this email.");
    // Dropped and sent findings are settled, and a draft that can't be used has nothing to prepare.
    expect(textOf(render(preview({ excluded: [left("f-9", "already_sent"), left("f-8", "status_dropped")] })))).not.toContain("left out of this email");
    expect(textOf(render(preview({ state: state({ state: "stale", reason: "inputs_changed" }), excluded: [left("f-7", "status_identified")] })))).not.toContain("left out of this email");
  });

  it("reminds staff to ask about a contract when a finding rests on printed free time, without blocking", () => {
    const reminder = "No contract is on file for these dates. Ask the customer if one applies before you send this.";
    const printed = version({ findings: version().findings.map((item) => ({ ...item, printedFreeTime: item.rule === "R3" })) });
    const text = textOf(render(preview({ version: printed })));
    expect(text).toContain(reminder);
    expect(text.indexOf(reminder)).toBeLessThan(text.indexOf("Prepare for customer approval"));
    expect(textOf(render(preview()))).not.toContain(reminder);
  });

  it("says which finding holds back the email, and where to act", () => {
    const text = render(preview({ state: state({ state: "failed", reason: "facts_unavailable", work: true }), blocking: [{ findingId: "f-3", rule: "R3", kind: "conflicts", text: "The dates conflict." }] }));
    expect(textOf(text)).toContain("R3 holds back this email. The dates conflict. Open the finding and set it back to Identified.");
    expect(text).toContain('href="/customers/c-1/findings/f-3"');
    expect(textOf(render(preview({ blocking: [{ findingId: "f-3", rule: "R3", kind: "stale", text: "Run the checks again." }] })))).not.toContain("set it back");
  });

  it("says it is a draft and offers nothing to edit, approve or send", () => {
    const html = render(preview({ state: state({ state: "stale", reason: "inputs_changed", work: true }) }));
    // D3a-3: packages are now sent from this page, so the notice no longer says nothing here sends.
    expect(textOf(html)).toContain("This is a draft. The draft itself is never sent.");
    expect(html).not.toMatch(/<(form|button|input|textarea|select)\b/);
    expect(textOf(html)).not.toMatch(/\b(Approve|Send|Edit|Save)\b/);
  });

  it("never shows a draft that is not current as ready", () => {
    const stale = preview({ state: state({ state: "stale", reason: "inputs_changed", work: true }) });
    expect(previewStatus(stale)).toMatchObject({ label: "Out of date", tone: "warn", current: false });
    const text = textOf(render(stale));
    expect(text).toContain("The invoice, its findings or the contact changed. The draft needs to be written again. The draft below is the last one written. It is not current and can't be used.");
    expect(text).toContain("Write it again from Dispute drafts.");
    expect(text).toContain("Draft email (not current)");
    expect(text).not.toContain("Draft ready");

    const failed = preview({ state: state({ state: "stale", reason: "template_changed", work: true, failure: { reason: "facts_unavailable", detail: "The invoice date is not reviewed.", at: "2026-12-16T16:00:00Z" } }) });
    expect(previewStatus(failed)).toMatchObject({ label: "Generation failed", tone: "bad", current: false });
    expect(textOf(render(failed))).toContain("A fact for the email could not be confirmed from the reviewed invoice. The invoice date is not reviewed.");

    expect(previewStatus(preview({ state: state({ state: "stale", reason: "checks_stale" }) }))).toMatchObject({ label: "Waiting for checks", current: false });
    expect(previewStatus(preview({ state: state({ newerTemplate: true }) }))).toMatchObject({ label: "Written by a newer version", current: false });
    expect(previewStatus(preview({ state: state({ state: "none", reason: "invoice_set_aside" }) }))).toEqual({
      tone: "neutral",
      label: "Withdrawn",
      note: "The invoice is set aside. The draft below is kept for the record and can't be used.",
      current: false,
    });
    expect(previewStatus(preview({ state: state({ state: "awaiting", versionId: null, work: true }), version: null }))).toMatchObject({ label: "No draft yet", current: false });
    expect(previewStatus(preview({ state: null, version: null }))).toMatchObject({ label: "No draft", current: false });
  });

  it("keeps an unknown amount unknown, never 0.00, and says why no amount is requested", () => {
    expect(amountText(null, "USD")).toBe("Not known");
    expect(amountText("1175.00", "USD")).toBe("USD 1,175.00");
    const text = textOf(
      render(
        preview({
          version: version({
            originalTotal: null,
            originalTotalState: "not_calculable",
            requestedAmount: null,
            amountState: "not_established",
            amountReason: "manual_finding_not_combined",
            findings: [{ findingId: "f-m", findingStatusId: "s-m", position: 1, rule: "manual", status: "validated", amount: null, currency: "USD", role: "manual_not_combined", printedFreeTime: false }],
            evidence: [],
          }),
        }),
      ),
    );
    expect(text).toContain("1. manual · Manual · Not known");
    expect(text).toContain("Manual finding. Not combined with the others.");
    expect(text).toContain("Requested adjustment No amount is requested. A manual finding can't be combined with the other findings.");
    expect(text).toContain("Original calculated total Not calculable");
    expect(text).not.toContain("0.00");

    const partial = textOf(render(preview({ version: version({ originalTotalState: "excludes_manual", requestedAmount: null, amountState: "not_established", amountReason: "whole_invoice_only" }) })));
    expect(partial).toContain("Original calculated total USD 500.00. This leaves out manual findings; it is not the complete total.");
    const whole = textOf(render(preview({ version: version({ findings: [{ findingId: "f-1", findingStatusId: "s-1", position: 1, rule: "R1", status: "validated", amount: "1000.00", currency: "USD", role: "whole_invoice", printedFreeTime: false }], evidence: [] }) })));
    expect(whole).toContain("Validated when the draft was written. Concerns the whole invoice. It requests no separate adjustment amount.");
    expect(whole).not.toContain("Not added to a total");
    expect(partial).toContain("No amount is requested. A finding concerns the whole invoice, so the email asks for a review and names no amount.");
  });

  it("says why a contact for one charge type was chosen, and why a person must choose when routing is open (E7)", () => {
    const base = version().contact;
    const demurrage = { channel: "email", destination: "demurrage@msc.example", scope: "all_invoices", scopeNote: null, chargeType: "demurrage", office: null, verifiedAt: null, verifiedBy: null, sourceRef: null };
    const detention = { ...demurrage, destination: "detention@msc.example", chargeType: "detention" };
    const chosen = textOf(
      render(
        preview({
          version: version({
            contact: {
              ...base,
              recipientEmail: "demurrage@msc.example",
              notes: [],
              routing: { reason: "charge_type_match", chargeTypes: ["demurrage"], chargeTypesKnown: true },
              chosen: demurrage,
              others: [detention],
            },
          }),
        }),
      ),
    );
    expect(chosen).toContain("Why this recipient Every charge line on the invoice is demurrage, and this contact is for demurrage only. It comes before a contact for both.");
    expect(chosen).toContain("Not used as the recipient. Email: detention@msc.example. Detention only.");

    const office = { ...demurrage, destination: "ny@evergreen.example", chargeType: "both", office: "New York" };
    const open = textOf(
      render(
        preview({
          version: version({
            contact: {
              ...base,
              channel: "unknown",
              recipientEmail: null,
              source: "none",
              needsConfirmation: true,
              notes: ["routing_office_unresolved"],
              routing: { reason: "office_unresolved", chargeTypes: ["demurrage"], chargeTypesKnown: true },
              chosen: null,
              others: [office, { ...office, destination: "la@evergreen.example", office: "Los Angeles" }],
            },
          }),
        }),
      ),
    );
    expect(open).toContain("Recipient Not known");
    expect(open).toContain("The reviewed invoice does not say which office handles it, so a person must confirm the recipient.");
    expect(open).toContain("Email: ny@evergreen.example. Demurrage and detention · Office or desk: New York.");
    expect(open).toContain("Email: la@evergreen.example. Demurrage and detention · Office or desk: Los Angeles.");
    // The routing note is the same sentence as the reason, so it is shown once and never as a raw code.
    expect(open.match(/a person must confirm the recipient/g)).toHaveLength(1);
    expect(open).not.toContain("routing office unresolved");
  });

  it("never shows an email with no recipient as simply ready, and gives the invoice's own reason first (review round 1)", () => {
    const why = "The invoice names more than one address. A person must confirm the recipient.";
    expect(previewStatus(preview({ state: state({ recipient: { kind: "confirm", why, candidates: [] } }) }))).toEqual({
      tone: "warn",
      label: "Email ready · recipient to confirm",
      note: `The email matches the invoice and its findings as they are now. ${why}`,
      current: true,
    });
    expect(previewStatus(preview({ state: state({ recipient: { kind: "missing", why: "No dispute contact is on file for this carrier.", candidates: [] } }) })).label).toBe(
      "Email ready · recipient missing",
    );
    expect(previewStatus(preview({ state: state() })).label).toBe("Draft ready");

    // Limited contacts on file and several addresses on the invoice: the invoice's reason is shown, not the general rule.
    const text = textOf(
      render(
        preview({
          version: version({
            contact: {
              ...version().contact,
              channel: "unknown",
              recipientEmail: null,
              source: "none",
              invoiceContact: "ambiguous",
              invoiceEmails: ["a@sample-line.example", "b@sample-line.example"],
              needsConfirmation: true,
              notes: ["invoice_contact_ambiguous"],
              routing: { reason: "invoice_contact", chargeTypes: ["demurrage"], chargeTypesKnown: true },
              chosen: null,
            },
          }),
        }),
      ),
    );
    expect(text).toContain("The invoice names more than one address. A person must confirm the recipient.");
    expect(text).not.toContain("Why this recipient");
    expect(text).not.toContain("The contacts on file did not decide the recipient.");
  });

  it("shows an unknown recipient and deadline as unknown, with the uncertainty", () => {
    const text = textOf(
      render(
        preview({
          version: version({
            contact: {
              channel: "unknown",
              recipientEmail: null,
              portalUrl: null,
              source: "none",
              invoiceContact: "ambiguous",
              invoiceEmails: ["a@sample-line.example", "b@sample-line.example"],
              invoiceInstructions: null,
              invoicePage: 1,
              instructionsLink: null,
              needsConfirmation: true,
              notes: ["invoice_contact_ambiguous", "conflicting"],
              routing: null,
              chosen: null,
              others: [],
            },
            deadline: { state: "conflicting", text: null, page: null, values: ["30 days", "45 days"] },
          }),
        }),
      ),
    );
    expect(text).toContain("Submission method Not known");
    expect(text).toContain("Recipient Not known");
    expect(text).toContain("Contact source None. No recipient was selected.");
    expect(text).toContain("Addresses on the invoice a@sample-line.example, b@sample-line.example");
    expect(text).toContain("The invoice names more than one address. A person must confirm the recipient.");
    expect(text).toContain("The dispute contacts on file disagree. None was used.");
    expect(text).toContain("Dispute deadline The invoice's pages disagree: 30 days; 45 days. No deadline is stated.");
    const none = textOf(render(preview({ version: version({ deadline: { state: "unknown", text: null, page: null, values: [] } }) })));
    expect(none).toContain("Dispute deadline Not known. The reviewed invoice states no deadline.");
    const portal = textOf(render(preview({ version: version({ contact: { ...version().contact, channel: "carrier_portal", recipientEmail: null, portalUrl: "https://portal.sample-line.example/disputes" } }) })));
    expect(portal).toContain("Submission method Carrier portal");
    expect(portal).toContain("Recipient https://portal.sample-line.example/disputes");
  });

  it("lists earlier versions with why each was replaced, withdrawals, failures and the findings left out", () => {
    const text = textOf(
      render(
        preview({
          state: state({ state: "none", reason: "no_eligible_findings" }),
          events: [
            { outcome: "withdrawn", reason: "no_eligible_findings", detail: null, trigger: "finding_status", at: "2026-12-16T18:00:00Z" },
            { outcome: "failed", reason: "store_refused", detail: "The requested amount is above the checks' figure.", trigger: "publish", at: "2026-12-15T16:00:00Z" },
          ],
          excluded: [
            left("f-9", "already_sent"),
            left("f-8", "status_dropped"),
            left("f-7", "authorization_stale"),
          ],
        }),
      ),
    );
    expect(text).toContain("History 2 versions");
    expect(text).toMatch(/Withdrawn Dec 16.* No finding on this invoice can be disputed now\./);
    expect(text).toMatch(/Version 2 written Dec 16.*, after results were published Findings were added\./);
    expect(text).toMatch(/Version 1 written Dec 15.*, by the reconcile command First draft for this invoice\. Replaced by version 2: Findings were added\./);
    expect(text).toMatch(/Generation failed Dec 15.* The draft was refused when it was saved\. The requested amount is above the checks' figure\./);
    expect(text.indexOf("Withdrawn Dec 16")).toBeLessThan(text.indexOf("Version 2 written"));
    expect(text).toContain("Findings left out (latest checks) 3");
    expect(text).toContain("These are from the latest checks. They are not necessarily the findings left out of the draft shown above.");
    expect(text).toContain("Open finding Already sent.");
    expect(text).toContain("Open finding Its status is dropped.");
    expect(text).toContain("Open finding Approved, but the approval is not current.");
  });

  it("describes evidence by where it is, for every kind", () => {
    const base = { findingStatusId: "s", position: 1, invoiceNumber: "EXL-1", page: null, elementKey: null, section: null, sectionPage: null };
    expect(evidenceText({ ...base, kind: "charge_line" })).toBe("A charge line on invoice EXL-1");
    expect(evidenceText({ ...base, kind: "element", elementKey: "container_number" })).toBe("Container number, as reviewed on invoice EXL-1");
    expect(evidenceText({ ...base, kind: "related_line", invoiceNumber: "EXL-A" })).toBe("A charge line on earlier invoice EXL-A");
    expect(evidenceText({ ...base, kind: "contract_term", invoiceNumber: null })).toBe("Contract term");
    expect(evidenceText({ ...base, kind: "contract_term", invoiceNumber: null, section: "demurrage.free_days" })).toBe("Contract term, from the customer's settings");
    expect(evidenceLines([{ ...base, kind: "charge_line" }, { ...base, kind: "invoice_page", page: 1 }, { ...base, kind: "charge_line" }])).toEqual([
      "A charge line on invoice EXL-1 (2 references)",
      "Invoice EXL-1, page 1",
    ]);
  });

  it("with no draft, shows the status and an empty history, and no email", () => {
    const html = render(preview({ state: state({ state: "awaiting", versionId: null, work: true }), version: null, history: [] }));
    const text = textOf(html);
    expect(text).toContain("No draft yet");
    expect(text).toContain("No draft has been written for this invoice.");
    expect(html).not.toContain("<pre");
  });

  it("is linked from every finding page, by the finding's invoice", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const page = readFileSync(path.join(here, "[customerId]/findings/[findingId]/page.tsx"), "utf8");
    expect(page).toContain("<a href={`/customers/${customerId}/dispute-drafts/${finding.invoiceId}`}>Dispute email</a>");
  });
});

describe("Dispute packages on the preview", () => {
  function pkg(over: Partial<StaffPackage> = {}): StaffPackage {
    return {
      id: "11111111-1111-4111-8111-111111111111", reference: "TM-5TYWF9NPR9", state: "awaiting_approval", waitingForChecks: false,
      expiresAt: "2027-01-07T05:00:00Z", lapseReason: null, preparedAt: "2026-12-18T21:00:00Z", preparedBy: "Ada",
      recipientEmail: "disputes@sample-line.example", recipientSource: "directory", requestedAmount: "100.00", currency: "USD", amountState: "established",
      deadline: { kind: "printed_open", lastDay: "2027-01-07", timeZone: null, cutoffAt: "2027-01-07T05:00:00Z", source: null, note: null },
      late: null, noDeadlineReason: null, legalName: "Harbor Home Goods LLC", staffNote: null, attachments: [], approval: null, changeRequest: null, decline: null, withdrawal: null, notices: [], unnotified: [], unfinishedNotices: [],
      kind: "initial", resendOfAttemptId: null, hold: false, attempts: [], recipientBounced: false, correspondence: [],
      ...over,
    };
  }
  const notice = (id: string, resend: boolean) => ({ id, portalUserId: `user-${id}`, email: `${id}@harbor.test`, state: "failed" as const, error: "SES refused: Throttling", at: "2026-12-18T21:01:00Z", resend });

  it("shows the deadline as the actual send-by time in plain dates, never ISO", () => {
    const text = textOf(render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [pkg()] } })));
    expect(text).toContain("Deadline Must be sent by Jan 6, 2027, 11:59 PM ET. Printed on the invoice. Last day to dispute: Jan 7, 2027. No carrier time zone was entered, so the cutoff is the start of that day in New York.");
    expect(text).not.toMatch(/2027-01-0\d/);
    const zoned = textOf(render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [pkg({ deadline: { kind: "conflicting_resolved", lastDay: "2027-01-07", timeZone: "America/Los_Angeles", cutoffAt: "2027-01-08T08:00:00Z", source: null, note: "Invoice says 30 days; tariff says 45." } })] } })));
    expect(zoned).toContain("Must be sent by Jan 8, 2027, 2:59 AM ET. Sources disagree, resolved by staff. Last day to dispute: Jan 7, 2027, until the end of that day in America/Los_Angeles.");
    const none = textOf(render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [pkg({ deadline: { kind: "no_deadline_found", lastDay: null, timeZone: null, cutoffAt: null, source: null, note: "Nothing printed." } })] } })));
    expect(none).toContain("Deadline No deadline found.");
  });

  it("shows a late request as late, with its source and the staff-only facts, and never as 'No deadline found'", () => {
    const item = pkg({
      deadline: { kind: "late_request", lastDay: "2025-03-05", timeZone: null, cutoffAt: null, source: "carrier_terms", note: "Tariff item 12." },
      late: { reason: "The gate log proves it.", noInvoiceDateCheck: "The vessel sailed in February." },
    });
    const text = textOf(render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [item] } })));
    expect(text).toContain("TM-5TYWF9NPR9 Awaiting customer approval Late request");
    expect(text).toContain("Deadline Late request. The last day to dispute was Mar 5, 2025.");
    expect(text).toContain("Last day from The carrier's tariff or terms");
    expect(text).toContain("Why it is worth sending (staff only) The gate log proves it.");
    expect(text).toContain("No invoice date, checked by (staff only) The vessel sailed in February.");
    expect(text).toContain("Source details (staff only) Tariff item 12.");
    expect(text).not.toContain("No deadline found.");
    expect(textOf(render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [pkg()] } })))).not.toContain("Late request");
  });

  it("shows what stops a package before Prepare is offered, the billed party on an open package too", () => {
    const billedParty = 'The invoice is billed to "Buyer", which is not the customer\'s legal name or an alias on file.';
    const sender = "The firm profile still has a placeholder address. Fix it on the Firm page first.";
    const plain = (html: string) => textOf(html).replace(/&quot;/g, '"');
    expect(plain(render(preview()))).toContain("Prepare for customer approval");
    for (const problems of [{ billedParty, sender: null }, { billedParty: null, sender }, { billedParty, sender }]) {
      const text = plain(render(preview({ prepareProblems: problems })));
      for (const problem of [problems.billedParty, problems.sender]) if (problem !== null) expect(text).toContain(problem);
      expect(text).not.toContain("Prepare for customer approval");
    }
    // An open package keeps its own signature, so the firm profile no longer matters. Its billed party still does.
    const open = plain(render(preview({ prepareProblems: { billedParty, sender }, packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [pkg()] } })));
    expect(open).toContain(billedParty);
    expect(open).not.toContain(sender);
    const sent = plain(render(preview({ prepareProblems: { billedParty, sender }, packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [pkg({ state: "submitted" })] } })));
    expect(sent).not.toContain(billedParty);
  });

  it("says why a package lapsed when the email wording changed", () => {
    const text = textOf(render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [pkg({ state: "lapsed", lapseReason: "template_changed" })] } })));
    expect(text).toContain("Tidemark's email wording changed, so this version can't be sent. Prepare a new package for the customer to approve.");
  });

  it("offers Send again only for a notice the reader marks as outstanding on an eligible package", () => {
    const html = render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [pkg({ notices: [notice("a", true), notice("b", false)] })] } }));
    expect(html.match(/Send again/g)).toHaveLength(1);
    expect(html).toContain('value="user-a"');
    expect(html).not.toContain('value="user-b"');
    const closed = render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [pkg({ state: "declined", notices: [notice("a", false)] })] } }));
    expect(closed).not.toContain("Send again");
  });

  it("offers Send notice to an approver with no notice recorded, so staff can recover when notifying stopped with an error", () => {
    const html = render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [pkg({ unnotified: [{ portalUserId: "user-c", email: "c@harbor.test" }] })] } }));
    const text = textOf(html);
    expect(text).toContain("Approval notice to c@harbor.test: not sent yet");
    expect(text).toContain("Send notice to c@harbor.test");
    expect(html).toContain('value="user-c"');
    expect(html).not.toContain("Send again");
  });

  const attempt = (over: Partial<StaffAttempt> = {}): StaffAttempt => ({
    id: "22222222-2222-4222-8222-222222222222", state: "outcome_unknown", resendOfAttemptId: null, recipientEmail: "disputes@sample-line.example",
    startedBy: "Ada", startedAt: "2026-12-19T15:00:00Z", finishedAt: "2026-12-19T15:00:10Z", sesMessageId: null, observedMessageId: null,
    errorCode: "TimeoutError", errorText: "SES did not answer", submissionWritten: false, resendAfter: "2026-12-20T15:00:00Z",
    acknowledgment: null, resentByAttemptId: null, otherSends: 0, canAcknowledge: false, canPrepareResend: false, evidence: [], ...over,
  });

  it("offers Send to carrier only on an approved package with current checks and no hold", () => {
    const approved = render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [pkg({ state: "approved", approval: { email: "a@harbor.test", at: "2026-12-19T14:00:00Z" } })] } }));
    expect(approved).toContain("Send to carrier");
    expect(textOf(approved)).toContain("Send this approved email to disputes@sample-line.example now");
    for (const over of [{ state: "approved" as const, waitingForChecks: true }, { state: "approved" as const, hold: true }, { state: "awaiting_approval" as const }, { state: "submitted" as const }]) {
      expect(render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [pkg(over)] } }))).not.toContain("Send to carrier");
    }
    expect(textOf(render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [pkg({ state: "approved", hold: true })] } })))).toContain("On hold: the customer's authorization is not current");
  });

  it("shows an uncertain send with the reference to search for, the settle form, and no resend before 24 hours", () => {
    const html = render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [pkg({ state: "outcome_unknown", attempts: [attempt()] })] } }));
    const text = textOf(html);
    expect(text).toContain("Send outcome uncertain");
    expect(text).toContain("search All Mail and Spam for TM-5TYWF9NPR9");
    expect(text).toContain("Confirm it was sent");
    expect(text).toContain("outcome uncertain. SES answer: TimeoutError, SES did not answer.");
    expect(text).not.toContain("Not sent");
    expect(html).not.toContain("Acknowledge the risk");
    expect(html).not.toContain("Prepare a resend");
    // One send: "only this send" is offered, "subject" is not.
    expect(html).toContain('value="only_attempt"');
    expect(html).not.toContain('value="subject"');
  });

  it("offers the risk acknowledgment, then the resend package, as the reader allows", () => {
    const ack = render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [pkg({ state: "outcome_unknown", attempts: [attempt({ canAcknowledge: true })] })] } }));
    expect(ack).toContain("Acknowledge the risk");
    expect(ack).not.toContain("Prepare a resend");
    const ready = render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [pkg({ state: "outcome_unknown", attempts: [attempt({ canPrepareResend: true, acknowledgment: { by: "Ada", at: "2026-12-20T16:00:00Z" } })] })] } }));
    expect(ready).toContain("Prepare a resend for customer approval");
    expect(textOf(ready)).toContain("Duplicate risk acknowledged by Ada");
    // Two sends that did not fail, as the database counts them: the subject can tell them apart, "only this send" cannot.
    const two = render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [pkg({ state: "outcome_unknown", attempts: [attempt({ resentByAttemptId: "33333333-3333-4333-8333-333333333333", otherSends: 1 })] })] } }));
    expect(two).toContain('value="subject"');
    expect(two).not.toContain('value="only_attempt"');
    // A resend SES refused does not count: the first send is the only one again.
    const refused = render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [pkg({ state: "outcome_unknown", attempts: [attempt({ resentByAttemptId: "33333333-3333-4333-8333-333333333333", otherSends: 0 })] })] } }));
    expect(refused).toContain('value="only_attempt"');
    expect(refused).not.toContain('value="subject"');
    expect(textOf(refused)).not.toContain("you may resend once");
  });

  it("shows a sent package's history and offers no new package once a send started", () => {
    const sent = pkg({
      state: "submitted",
      attempts: [attempt({ state: "submitted", errorCode: null, errorText: null, sesMessageId: "0100018c-abc", submissionWritten: true })],
    });
    const html = render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [sent] } }));
    const text = textOf(html);
    expect(text).toContain("Sent to the carrier");
    expect(text).toContain("accepted by SES. SES id 0100018c-abc.");
    // Uncertain first, then confirmed by staff from the email they found: not "accepted by SES".
    const settled = pkg({ state: "submitted", attempts: [attempt({ state: "submitted", submissionWritten: true, evidence: [{ basis: "only_attempt", foundIn: "bcc_copy", observedMessageId: null, note: null, by: "Ada", at: "2026-12-19T16:00:00Z" }] })] });
    const settledText = textOf(render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [settled] } })));
    expect(settledText).toContain("confirmed sent from the email found");
    expect(settledText).not.toContain("accepted by SES");
    expect(settledText).toContain("Only send for this reference, found in the audits@ copy.");
    expect(html).not.toContain("Confirm it was sent");
    expect(html).not.toContain("Prepare for customer approval");
    // A package whose only attempt SES refused can be prepared again (nothing reached the carrier).
    const failed = pkg({ state: "declined", attempts: [attempt({ state: "failed", errorCode: "MessageRejected" })] });
    expect(render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [failed] } }))).toContain("Prepare for customer approval");
  });

  describe("a recipient whose address bounced (D3a-4a)", () => {
    const PRINTED = "ar@sample-line.example";
    const candidate = { channel: "email" as const, destination: "claims@sample-line.example", scope: "all_invoices" as const, scopeNote: null, chargeType: "both" as const, office: null, verifiedAt: "2026-12-10T15:00:00Z", verifiedBy: "Ada", sourceRef: "Phone", id: "d-1" };
    const contact = { ...version().contact, source: "invoice" as const, recipientEmail: PRINTED, invoiceEmails: [PRINTED], chosen: null, others: [candidate] };
    const blocked = (over: Partial<DraftPreview>, emails: string[] = [PRINTED], packages: StaffPackage[] = []) =>
      preview({ version: version({ contact }), packages: { selection: null, followUp: null, blockedAddresses: emails, invoiceUndated: false, earlierLastDay: null, packages }, ...over });
    const chosen = { id: "s-1", draftVersionId: "v-2", kind: "directory" as const, contactId: "d-1", email: "claims@sample-line.example", reason: "The printed one bounced.", by: "Ada", at: "2026-12-24T15:00:00Z" };
    const afterBounce = { blockedRecipient: PRINTED, mode: "directory" as const, afterBounce: true, options: [{ kind: "directory" as const, contactId: "d-1", email: "claims@sample-line.example" }] };

    it("says the printed address bounced and offers the contacts that can be chosen; Prepare waits for the choice", () => {
      const html = render(blocked({ recipientOptions: afterBounce }));
      expect(textOf(html)).toContain(`The address printed on the invoice bounced: ${PRINTED}. Choose a dispute contact on file for this carrier below.`);
      expect(html).toContain('value="contact:d-1"');
      expect(html).not.toContain("Prepare for customer approval");
      const base = blocked({ recipientOptions: afterBounce });
      const ready = render({ ...base, packages: { ...base.packages, selection: chosen } });
      expect(textOf(ready)).toContain("Chosen: claims@sample-line.example by Ada");
      expect(ready).toContain("Prepare for customer approval");
      // The chosen address bounced too: the choice no longer counts.
      const stale = render({ ...base, recipientOptions: { ...afterBounce, options: [] }, packages: { ...base.packages, selection: chosen } });
      expect(stale).not.toContain("Prepare for customer approval");
    });

    it("says to add and verify a contact when none fits", () => {
      const html = render(blocked({ recipientOptions: { ...afterBounce, options: [] } }));
      expect(textOf(html)).toContain("No dispute contact on file fits this invoice. Add and verify one on Dispute contacts , wait for the draft to be written again, then choose it here.");
      expect(html).toContain('href="/customers/c-1/dispute-contacts"');
      expect(html).not.toContain('value="contact:');
      expect(html).not.toContain("Prepare for customer approval");
    });

    it("offers only the invoice's other addresses while one of them works", () => {
      const two = { ...contact, invoiceEmails: [PRINTED, "desk@sample-line.example"] };
      const html = render(
        blocked({ version: version({ contact: two }), recipientOptions: { blockedRecipient: null, mode: "invoice_addresses", afterBounce: false, options: [{ kind: "invoice_address", contactId: null, email: "desk@sample-line.example" }] } }),
      );
      expect(textOf(html)).toContain(`An email to ${PRINTED} bounced. Choose one of the invoice's other addresses.`);
      expect(html).toContain('value="invoice:desk@sample-line.example"');
      expect(html).not.toContain('value="contact:');
    });

    it("a directory contact that bounced is corrected or verified, and nothing can be prepared to it", () => {
      const directory = version().contact.recipientEmail ?? "";
      const html = render(blocked({ version: version(), recipientOptions: { blockedRecipient: directory, mode: "none", afterBounce: false, options: [] } }, [directory]));
      expect(textOf(html)).toContain(`The dispute contact on file bounced: ${directory}. Correct it on Dispute contacts and wait for the draft to be written again, or verify the address on its latest bounce.`);
      expect(html).not.toContain("Prepare for customer approval");
    });

    it("names steps that work on an open package, by where its address came from", () => {
      const say = (over: Partial<StaffPackage>) => textOf(render(blocked({ recipientOptions: afterBounce }, [PRINTED], [pkg({ state: "approved", recipientBounced: true, ...over })])));
      expect(say({ recipientSource: "invoice" })).toContain("Verify the address on its latest bounce, or prepare the email again to another recipient, which ends this package.");
      expect(say({ recipientSource: "directory" })).toContain("or correct it on Dispute contacts and prepare the email again.");
      expect(say({ kind: "resend" })).toContain("A resend goes to the same address, so verify the address on its latest bounce first.");
    });
  });

  it("shows an approval notice with no result, and Retry only while the person may still be told", () => {
    const tried = { id: "k1", portalUserId: "u1", email: "dana@harbor.test", at: "2026-12-24T15:00:00Z" };
    const show = (item: StaffPackage) => textOf(render(preview({ packages: { selection: null, followUp: null, blockedAddresses: [], invoiceUndated: false, earlierLastDay: null, packages: [item] } })));
    const stopped = show(pkg({ unfinishedNotices: [{ ...tried, status: "interrupted", canSend: true }] }));
    expect(stopped).toContain("Approval notice to dana@harbor.test: sending stopped with no result. The email may have gone out, so a retry may be a second copy");
    expect(stopped).toContain("Retry notice to dana@harbor.test");
    const under = show(pkg({ unfinishedNotices: [{ ...tried, status: "sending", canSend: false }] }));
    expect(under).toContain("being sent now");
    expect(under).not.toContain("Retry notice");
  });

  it("tells staff about Send notice, not only Send again, when notifying stopped with an error", async () => {
    const { NOTICES_STOPPED } = await import("../../../dispute-packages");
    expect(NOTICES_STOPPED).toContain("Send notice");
    expect(NOTICES_STOPPED).toMatch(/^Prepared, but/);
  });
});
