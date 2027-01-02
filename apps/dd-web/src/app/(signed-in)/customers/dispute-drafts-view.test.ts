import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { DraftState } from "../../../dispute-drafts";
import type { SentDisputes } from "../../../sent-disputes";

vi.mock("./dispute-drafts-actions", () => ({ generateDraftsNow: async () => undefined }));
vi.mock("../disputes/sent-disputes-action", () => ({ searchSentDisputes: async () => null }));

const { DisputeDraftsView, draftRow, draftSections } = await import("./dispute-drafts-view");

function state(over: Partial<DraftState>): DraftState {
  return { invoiceId: "inv-1", invoiceNumber: "EXL-1", state: "awaiting", reason: null, detail: null, versionId: null, failure: null, newerTemplate: false, work: true, recipient: null, held: null, ...over };
}

function render(rows: DraftState[], sent: SentDisputes = { total: 0, rows: [] }): string {
  return renderToStaticMarkup(createElement(DisputeDraftsView, { customerId: "c-1", customerName: "Harbor Home Goods", rows, sent }));
}

describe("Dispute drafts list", () => {
  it("gives each state its own words, and no row to a draft that is ready or not wanted", () => {
    expect(draftRow(state({}))).toMatchObject({ label: "No draft yet", tone: "warn", action: "Generate now" });
    expect(draftRow(state({ state: "available", versionId: "v1", work: false }))).toBeNull();
    expect(draftRow(state({ state: "none", reason: "no_eligible_findings", work: false }))).toBeNull();
    expect(draftRow(state({ state: "none", reason: "no_eligible_findings", versionId: "v1", work: false }))).toBeNull();
    expect(draftRow(state({ state: "none", reason: "no_eligible_findings", versionId: "v1", work: true }))).toMatchObject({ label: "Out of date", action: "Update now" });
    expect(draftRow(state({ state: "stale", reason: "inputs_changed", versionId: "v1" }))).toMatchObject({
      label: "Out of date",
      note: "The invoice, its findings or the contact changed. The draft needs to be written again.",
      action: "Generate now",
    });
    expect(draftRow(state({ state: "stale", reason: "template_changed", versionId: "v1" }))?.note).toBe("The email wording was updated. The draft needs to be written again.");
    expect(draftRow(state({ state: "stale", reason: "checks_stale", versionId: "v1", work: false }))).toMatchObject({
      label: "Waiting for checks",
      note: "Something was reviewed after the latest checks. Run the checks again and publish them. The earlier draft is kept and is out of date.",
      action: null,
    });
    expect(draftRow(state({ state: "none", reason: "checks_not_published", work: false }))).toMatchObject({ label: "Waiting for checks", note: "The latest checks are not published yet.", action: null });
    expect(draftRow(state({ state: "available", versionId: "v1", newerTemplate: true, work: false }))).toMatchObject({ label: "Written by a newer version", action: null });
  });

  it("says why an amount is held and when the dispute deadline is, and offers no button", () => {
    const held = { reasons: ["The same days are billed on invoice EXL-A."], deadline: "No dispute deadline is known." };
    expect(draftRow(state({ state: "none", reason: "amount_held", work: false, held }))).toMatchObject({
      label: "Amount held",
      tone: "warn",
      note: "No amount can be requested yet. The same days are billed on invoice EXL-A. No dispute deadline is known.",
      action: null,
    });
    expect(draftRow(state({ state: "none", reason: "amount_held", versionId: "v1", held }))?.note).toMatch(/The earlier draft can't be used\.$/);
  });

  it("shows a failure as failed even when an older draft is stored, with what failed and when", () => {
    const failure = { reason: "facts_unavailable", detail: "R4 on ln_2: the expected figure is not in the rule's format", at: "2026-12-15T15:00:00.000Z" };
    const row = draftRow(state({ state: "stale", reason: "template_changed", versionId: "v1", failure }));
    expect(row).toMatchObject({ label: "Generation failed", tone: "bad", action: "Try again" });
    expect(row?.note).toBe(
      "A fact for the email could not be confirmed from the reviewed invoice. R4 on ln_2: the expected figure is not in the rule's format. Tried Dec 15, 2026, 10:00 AM ET. The earlier draft is kept and is out of date.",
    );
    expect(draftRow(state({ state: "failed", failure: { ...failure, reason: "something_new", detail: null } }))?.note).toMatch(/^The draft could not be written\. Tried /);
  });

  it("renders the rows with one form each, counts the ready ones, and offers the batch only when there is work", () => {
    const html = render([
      state({}),
      state({ invoiceId: "inv-2", invoiceNumber: "EXL-2", state: "available", versionId: "v2", work: false }),
      state({ invoiceId: "inv-3", invoiceNumber: "EXL-3", state: "stale", reason: "checks_stale", versionId: "v3", work: false }),
    ]);
    expect(html).toContain("1 draft is ready · 2 need attention");
    expect(html).toContain("Generate missing drafts");
    expect(html).toContain('aria-label="Generate now: invoice EXL-1"');
    // D1c: a ready draft is listed under "Ready drafts" as a link to its preview, with no form of its own.
    expect(html.match(/EXL-2/g)).toHaveLength(2);
    expect(html).toContain('href="/customers/c-1/dispute-drafts/inv-2" aria-label="Dispute email for invoice EXL-2">EXL-2</a>');
    expect(html).toContain('href="/customers/c-1/dispute-drafts/inv-1"');
    expect(html).not.toContain('value="inv-2"');
    expect(html).toContain("Nothing is sent from this page.");
    expect(html.match(/name="invoiceId"/g)).toHaveLength(1);

    // A draft a newer version wrote is listed, with no button, and is not counted as needing attention.
    const newer = render([state({}), state({ invoiceId: "inv-9", invoiceNumber: "EXL-9", state: "stale", reason: "template_changed", versionId: "v9", newerTemplate: true, work: false })]);
    expect(newer).toContain("0 drafts are ready · 1 needs attention");
    expect(newer).toContain("EXL-9");
    expect(newer).toContain("Written by a newer version");
    const only = render([state({ invoiceNumber: "EXL-9", state: "available", versionId: "v9", newerTemplate: true, work: false })]);
    expect(only).toContain("0 need attention");
    expect(only).not.toContain("Generate missing drafts");

    // E7: a stored draft with no recipient is listed with the reason and the contacts on file. Nothing chooses one here.
    const open = render([
      state({
        invoiceId: "inv-5",
        invoiceNumber: "EXL-5",
        state: "available",
        versionId: "v5",
        work: false,
        recipient: {
          kind: "confirm",
          why: "The invoice has demurrage and detention lines, and the carrier has a separate address for one charge type. A person must confirm the recipient.",
          candidates: [
            { channel: "email", destination: "demurrage@msc.example", scope: "all_invoices", scopeNote: null, chargeType: "demurrage", office: null },
            { channel: "email", destination: "rail@msc.example", scope: "all_invoices", scopeNote: null, chargeType: "both", office: "Rail" },
          ],
        },
      }),
    ]);
    expect(open).toContain("Recipient to confirm");
    expect(open).toContain("The invoice has demurrage and detention lines");
    expect(open).toContain("demurrage@msc.example · Demurrage only");
    expect(open).toContain("rail@msc.example · Demurrage and detention · Office or desk: Rail");
    expect(open).toContain("Confirming a recipient comes with sending, which is not built yet.");
    expect(open.match(/<form/g)).toBeNull();
    // Its email is ready, but it is never counted or shown as simply ready.
    expect(open).toContain("0 drafts are ready · 1 with no recipient yet · 0 need attention");
    expect(open).toContain("Email ready");
    expect(open).not.toContain("Draft ready");
    // Review round 2: with no draft that has a recipient, there is no Ready drafts table to contradict the count.
    expect(open).not.toContain("Ready drafts");
    // One row: the number is in the link text and in its label.
    expect(open.match(/EXL-5/g)).toHaveLength(2);
    expect(open).not.toContain("Missing recipient");

    // Review round 1: a draft nothing on file fits is listed apart, as missing, with a way to add a contact.
    const both = render([
      state({ invoiceId: "inv-6", invoiceNumber: "EXL-6", state: "available", versionId: "v6", work: false, recipient: { kind: "missing", why: "No dispute contact is on file for this carrier.", candidates: [] } }),
      state({ invoiceId: "inv-7", invoiceNumber: "EXL-7", state: "available", versionId: "v7", work: false, recipient: { kind: "confirm", why: "The invoice names more than one address. A person must confirm the recipient.", candidates: [] } }),
      state({ invoiceId: "inv-8", invoiceNumber: "EXL-8", state: "available", versionId: "v8", work: false }),
    ]);
    expect(both).toContain("1 draft is ready · 2 with no recipient yet");
    const missing = both.slice(both.indexOf("Missing recipient"));
    const confirm = both.slice(both.indexOf("Recipient to confirm"), both.indexOf("Missing recipient"));
    expect(confirm).toContain("EXL-7");
    expect(confirm).toContain("The invoice names more than one address.");
    expect(confirm).not.toContain("EXL-6");
    expect(missing).toContain("EXL-6");
    expect(missing).toContain("No dispute contact is on file for this carrier.");
    expect(missing).toContain('href="/customers/c-1/dispute-contacts"');
    // Review round 2: Ready drafts holds only the draft with a recipient. Each unresolved draft is in its own table, once.
    const readyTable = both.slice(both.indexOf("Ready drafts"));
    expect(readyTable).toContain("EXL-8");
    expect(readyTable).toContain("Draft ready");
    expect(readyTable).not.toContain("EXL-6");
    expect(readyTable).not.toContain("EXL-7");
    expect(readyTable).not.toContain("Email ready");
    expect(both.match(/>EXL-6</g)).toHaveLength(1);
    expect(both.match(/>EXL-7</g)).toHaveLength(1);
    expect(both.match(/Draft ready/g)).toHaveLength(1);
    expect(confirm).toContain("Email ready");
    expect(missing.slice(0, missing.indexOf("Ready drafts"))).toContain("Email ready");

    // A draft that is out of date, failed or withdrawn carries no recipient row: it is listed for what it is.
    const stale = render([state({ invoiceId: "inv-4", invoiceNumber: "EXL-4", state: "stale", reason: "inputs_changed", versionId: "v4" })]);
    expect(stale).toContain("Out of date");
    expect(stale).not.toContain("Recipient to confirm");
    expect(stale).not.toContain("Missing recipient");

    const quiet = render([state({ invoiceNumber: "EXL-2", state: "available", versionId: "v2", work: false })]);
    expect(quiet).toContain("Every draft is up to date.");
    expect(quiet).not.toContain("Generate missing drafts");
  });

  it("never counts a draft a newer version wrote as ready, and lists it once", () => {
    const newer = state({ invoiceId: "inv-9", invoiceNumber: "EXL-9", state: "available", versionId: "v9", newerTemplate: true, work: false });
    const html = render([newer, state({ invoiceId: "inv-8", invoiceNumber: "EXL-8", state: "available", versionId: "v8", work: false })]);
    expect(html).toContain("1 draft is ready · 0 need attention");
    const readyTable = html.slice(html.indexOf("Ready drafts"));
    expect(readyTable).toContain("EXL-8");
    expect(readyTable).not.toContain("EXL-9");
    expect(html.match(/>EXL-9</g)).toHaveLength(1);
    expect(render([newer])).toContain("0 drafts are ready · 0 need attention");
    expect(render([newer])).not.toContain("Ready drafts");
  });

  it("names a contact's older limited scope as another limit, in the form's words", () => {
    const candidate = { channel: "email", destination: "gulf@msc.example", scope: "limited", scopeNote: "Gulf Coast trade lane", chargeType: "both", office: null };
    const html = render([
      state({ state: "available", versionId: "v1", work: false, recipient: { kind: "confirm", why: "A contact with another limit is on file and could apply.", candidates: [candidate] } }),
    ]);
    expect(html).toContain("gulf@msc.example · Demurrage and detention · Other limit: Gulf Coast trade lane");
    expect(html).not.toContain("Only:");
  });

  it("keeps every header count equal to the rows of its table, for every kind of draft state", () => {
    const failure = { reason: "generation_error", detail: null, at: "2026-12-15T15:00:00.000Z" };
    const recipients: DraftState["recipient"][] = [
      null,
      { kind: "confirm", why: "The invoice names more than one address. A person must confirm the recipient.", candidates: [] },
      { kind: "missing", why: "No dispute contact is on file for this carrier.", candidates: [] },
    ];
    const all: DraftState[] = [];
    let n = 0;
    for (const draftState of ["available", "awaiting", "stale", "failed", "none"])
      for (const reason of [null, "template_changed", "checks_stale", "no_eligible_findings"])
        for (const failed of [false, true])
          for (const newerTemplate of [false, true])
            for (const recipient of recipients)
              for (const versionId of [null, "v"])
                for (const work of [false, true]) {
                  n += 1;
                  all.push(state({ invoiceId: `inv-${n}`, invoiceNumber: `EXL-${n}`, state: draftState, reason, failure: failed ? failure : null, newerTemplate, recipient, versionId, work }));
                }
    // Each state alone, then every state on one page.
    for (const rows of [...all.map((row) => [row]), all]) {
      const html = render(rows);
      const sections = draftSections(rows);
      const meta = /(\d+) drafts? (?:is|are) ready(?: · (\d+) with no recipient yet)? · (\d+) needs? attention/.exec(html);
      expect(meta, JSON.stringify(rows[0])).not.toBeNull();
      const [ready, unresolved, attention] = [Number(meta?.[1]), Number(meta?.[2] ?? 0), Number(meta?.[3])];
      // The counts are the tables' lengths...
      expect(ready).toBe(sections.ready.length);
      expect(unresolved).toBe(sections.confirm.length + sections.missing.length);
      expect(attention).toBe(sections.shown.filter((row) => row.attention).length);
      // ...and the tables on the page hold exactly those rows: one "Draft ready" pill per ready draft, one
      // "Email ready" pill per draft waiting for a recipient.
      expect(html.match(/>Draft ready</g)?.length ?? 0).toBe(ready);
      expect(html.match(/>Email ready</g)?.length ?? 0).toBe(unresolved);
      expect(html.includes("Ready drafts")).toBe(ready > 0);
      // No invoice is in two tables.
      const listed = [...sections.shown.map((row) => row.invoiceId), ...sections.ready, ...sections.confirm, ...sections.missing].map((row) =>
        typeof row === "string" ? row : row.invoiceId,
      );
      expect(new Set(listed).size).toBe(listed.length);
    }
  });

  it("lists the customer's sent disputes under Ready drafts, and hides the list when there is none", () => {
    const ready = [state({ state: "available", versionId: "v1", work: false })];
    expect(render(ready)).not.toContain("Sent disputes");
    const row = { id: "s1", customerId: "c-1", customer: "Harbor Home Goods", invoiceId: "inv-9", invoiceNumber: "EXL-9", carrier: "Sample Line", reference: "TM-0123ABCDEF", recipientEmail: "d@line.test", late: false, sentOn: "2026-12-20", status: "sent" as const, latest: null };
    const html = render(ready, { total: 1, rows: [row] });
    expect(html.indexOf("Sent disputes")).toBeGreaterThan(html.indexOf("Ready drafts"));
    expect(html).toContain('href="/customers/c-1/dispute-drafts/inv-9"');
    // The search stays with this customer.
    expect(html).toContain('<input type="hidden" name="customerId" value="c-1"/>');
    expect(html).toContain("1 draft is ready · 0 need attention");
  });
});
