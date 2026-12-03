// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewState } from "../../../review-state";

/** Every review action is recorded and saved. Nothing reaches a database. */
const calls = vi.hoisted(() => ({ review: [] as { invoiceId: string; revision: string; command: unknown }[] }));

vi.mock("./actions", () => ({
  reviewAction: async (invoiceId: string, revision: string, command: unknown) => {
    calls.review.push({ invoiceId, revision, command });
    return { message: "" };
  },
  markPageReviewed: async () => ({ message: "" }),
  approveInvoice: async () => ({ message: "" }),
  setReissueLink: async () => ({ message: "" }),
  setBillingParty: async () => ({ message: "" }),
}));

// The real pane draws with pdf.js. This one shows which page the screen asked for.
vi.mock("./pdf-pane", () => ({
  PdfPane: ({ page, query }: { page: number; query: string }) =>
    createElement("div", { "data-testid": "pdf", "data-page": String(page), "data-query": query }),
}));

const { ReviewScreen } = await import("./review-screen");
const { screenModel } = await import("../../../review-screen-model");
const { parseReviewCommand } = await import("../../../review-actions");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
let scrolled: string[] = [];

beforeEach(() => {
  calls.review.length = 0;
  scrolled = [];
  Element.prototype.scrollIntoView = function scrollIntoView(this: Element) {
    scrolled.push(this.id);
  };
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function field(value: string, page: number | null, status = "automatic") {
  return { value, page, status, fieldVersion: 1, snapshot: null, source: "extracted" as const, enteredByName: null, byName: null };
}

/**
 * Three pages. Billing party has no stored page and was read from page 2. Line ln_1 sits on page 3
 * and its charge type has no stored page. One element needs a decision on page 2. Page 3 is unreviewed.
 */
function state(): ReviewState {
  const lineFields = {
    container: field("SLLU0000027", 3),
    charge: field("demurrage", null),
    charged_from: field("2026-06-13", 3),
    charged_to: field("2026-06-15", 3),
    days: field("3", 3),
    rate: field("100.00", 3),
    amount: field("300.00", 3),
  };
  return {
    invoiceId: "inv-1",
    reviewRevision: "7",
    extractionPolicy: "extract-v1",
    extractionId: "ex-1",
    pages: [1, 2, 3],
    acknowledged: [1, 2],
    headers: {
      invoice_number: { ...field("SYN-1002", 1), origin: { value: "SYN-1002", page: 1 } },
      billing_party: { ...field("Sample Line Logistics", null), origin: { value: "Sample Line Logistics", page: 2 } },
      billed_party: { ...field("Harbor Home Goods", 1), origin: { value: "Harbor Home Goods", page: 1 } },
      currency: { ...field("USD", 1), origin: { value: "USD", page: 1 } },
    },
    elements: [
      { key: "bl_number", state: "present", text: "SYN-BL-1002", value: "SYN-BL-1002", page: 1, status: "automatic", fieldVersion: 1, snapshot: null },
      { key: "free_time_start", state: "present", text: "2026-06-08", value: "2026-06-08", page: 2, status: "ungrounded", fieldVersion: 1, snapshot: null },
    ],
    lines: [{ lineId: "ln_1", retired: false, currency: "USD", occurrenceIds: null, fields: lineFields }],
    pieces: [
      { occurrenceId: "occ-a", kind: "open_head", page: 2, suggestedWith: null, fields: { container: "SLLU0000099" } },
    ],
    decisions: [],
    conflicts: [],
    blockers: [
      { kind: "page_not_acknowledged", pages: [3] },
      { kind: "header_field", target: "billing_party", status: "no_page" },
      { kind: "element_field", target: "free_time_start", status: "ungrounded" },
      { kind: "line_field", target: "ln_1.charge", status: "no_page" },
      { kind: "fragment_unresolved", count: 1 },
    ],
    input: {} as ReviewState["input"],
  };
}

function render(input: ReviewState = state()): void {
  const model = screenModel(input);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      createElement(ReviewScreen, {
        invoiceId: "inv-1",
        customerId: "cust-1",
        customer: "Harbor Home Goods",
        invoiceNumber: "SYN-1002",
        billingParty: "Sample Line Logistics",
        pageCount: 3,
        invoiceDate: "2026-06-20",
        total: "300.00",
        currency: "USD",
        position: "1 of 1",
        elements: [
          { key: "bl_number", label: "Bill of lading number", pill: "Present", tone: "settled", needsDecision: false, text: "SYN-BL-1002", page: 1, storedState: "present", canVerify: true, conflictOpen: false },
          { key: "free_time_start", label: "Free time start", pill: "Check against the page", tone: "flag", needsDecision: true, text: "2026-06-08", page: 2, storedState: "present", canVerify: true, conflictOpen: false },
        ],
        model,
        signInAgain: null,
        approved: false,
        partyOptions: [{ id: "sample_line", label: "sample_line" }],
        chosenPartyId: "sample_line",
        canBackfill: false,
        partyNote: null,
        settingsVersion: 1,
        approvedNote: null,
        reissue: null,
        rereadNote: null,
      }),
    );
  });
}

function blockerButton(text: string): HTMLButtonElement {
  const panel = document.querySelector('[aria-label="Before approval"]');
  const button = [...(panel?.querySelectorAll("button") ?? [])].find((item) => item.textContent?.includes(text));
  if (button === undefined) throw new Error(`no blocker row: ${text}`);
  return button;
}

function click(element: Element): void {
  act(() => {
    (element as HTMLElement).click();
  });
}

function pdfPage(): string | null {
  return document.querySelector('[data-testid="pdf"]')?.getAttribute("data-page") ?? null;
}

function bar(): HTMLElement {
  const found = document.querySelector('[aria-label="Decision"]');
  if (!(found instanceof HTMLElement)) throw new Error("no decision bar");
  return found;
}

function barButton(label: string): HTMLButtonElement {
  const button = [...bar().querySelectorAll("button")].find((item) => item.textContent === label);
  if (button === undefined) throw new Error(`no bar button: ${label}`);
  return button;
}

describe("Before approval rows", () => {
  it("lists the panels in review order", () => {
    render();
    const panels = [...document.querySelectorAll("section[aria-label]")].map((item) => item.getAttribute("aria-label"));
    expect(panels.filter((name) => name !== "Dismissed pieces" && name !== "Removed lines")).toEqual([
      "Before approval",
      "Invoice header",
      "Required elements",
      "Charge lines",
      "Line pieces",
      "Dismissed and removed",
    ]);
  });

  it("jumps to a header field: selects it, shows its read page, and scrolls to it", () => {
    render();
    expect(pdfPage()).toBe("1");
    click(blockerButton("Billing party"));
    const row = document.getElementById("review-header-billing_party");
    expect(row?.getAttribute("aria-pressed")).toBe("true");
    expect(scrolled).toEqual(["review-header-billing_party"]);
    expect(document.activeElement).toBe(row);
    expect(pdfPage()).toBe("2");
    expect(bar().textContent).toContain("Selected: Billing party");
  });

  it("jumps to an element and shows its page", () => {
    render();
    click(blockerButton("Free time start"));
    expect(document.getElementById("review-element-free_time_start")?.getAttribute("aria-pressed")).toBe("true");
    expect(scrolled).toEqual(["review-element-free_time_start"]);
    expect(pdfPage()).toBe("2");
    expect(bar().textContent).toContain("Selected: Free time start");
    expect(barButton("Verify")).toBeDefined();
  });

  it("jumps to a line field: opens the line, selects the field, and shows the line's page", () => {
    render();
    // ln_1 is open because a field on it needs a decision. Close it first, so the jump has to open it.
    const summary = document.querySelector('button[aria-expanded="true"]');
    if (summary === null) throw new Error("no open line");
    click(summary);
    expect(document.getElementById("review-line-ln_1-charge")).toBeNull();
    click(blockerButton("line ln_1, charge type"));
    const row = document.getElementById("review-line-ln_1-charge");
    expect(row?.getAttribute("aria-pressed")).toBe("true");
    expect(row?.closest('[role="group"]')?.getAttribute("aria-label")).toBe("Line ln_1");
    expect(scrolled).toEqual(["review-line-ln_1-charge"]);
    expect(pdfPage()).toBe("3");
    expect(bar().textContent).toContain("Selected: ln_1 · Charge type");
  });

  it("jumps to an unreviewed page in the PDF", () => {
    render();
    click(blockerButton("Mark page 3 reviewed"));
    expect(pdfPage()).toBe("3");
    expect(scrolled).toEqual(["review-pdf"]);
  });

  it("jumps to the line pieces and shows the first piece's page", () => {
    render();
    click(blockerButton("Join or dismiss line pieces"));
    expect(pdfPage()).toBe("2");
    expect(scrolled).toEqual(["review-panel-pieces"]);
  });
});

describe("Page box", () => {
  it("starts with the page a header value was read from, and Verify sends that page as typing it did", async () => {
    render();
    click(blockerButton("Billing party"));
    const box = bar().querySelector<HTMLInputElement>("#header-billing_party-verify-page");
    expect(box?.value).toBe("2");
    click(barButton("Verify"));
    await act(async () => undefined);
    expect(calls.review).toEqual([
      { invoiceId: "inv-1", revision: "7", command: { kind: "header", field: "billing_party", action: "verify", page: 2 } },
    ]);
    // The server action parses it to the same command as a typed 2.
    expect(parseReviewCommand(calls.review[0]?.command)).toEqual({ kind: "header", field: "billing_party", action: "verify", page: 2 });
  });

  it("starts a line field with the line's page, and staff can change it", async () => {
    render();
    click(blockerButton("line ln_1, charge type"));
    const box = bar().querySelector<HTMLInputElement>("#ln_1-charge-verify-page");
    expect(box?.value).toBe("3");
    if (box === null) return;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(box, "1");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    click(barButton("Verify"));
    await act(async () => undefined);
    expect(calls.review.map((call) => call.command)).toEqual([{ kind: "line_verify", lineId: "ln_1", field: "charge", page: 1 }]);
  });

  it("sends no page for a field that already has one, as before", async () => {
    render();
    const row = document.getElementById("review-line-ln_1-amount");
    if (row === null) throw new Error("no amount row");
    click(row);
    expect(bar().querySelector("#ln_1-amount-verify-page")).toBeNull();
    expect(pdfPage()).toBe("3");
    click(barButton("Verify"));
    await act(async () => undefined);
    expect(calls.review.map((call) => call.command)).toEqual([{ kind: "line_verify", lineId: "ln_1", field: "amount", page: null }]);
  });
});

describe("screen model", () => {
  it("suggests a page only from where the value was read", () => {
    const model = screenModel(state());
    const header = (name: string) => model.headers.find((item) => item.field === name);
    expect(header("billing_party")).toMatchObject({ page: null, suggestedPage: 2 });
    expect(header("invoice_number")).toMatchObject({ page: 1, suggestedPage: 1 });
    const charge = model.lines[0]?.fields.find((item) => item.field === "charge");
    expect(charge).toMatchObject({ page: null, suggestedPage: 3 });

    // A corrected value was not read from the origin page, and line fields on different pages agree on none.
    const changed = state();
    changed.headers.billing_party = { ...field("Other Line", null), origin: { value: "Sample Line Logistics", page: 2 } };
    const line = changed.lines[0];
    if (line === undefined) throw new Error("no line");
    line.fields.amount = field("300.00", 2);
    const other = screenModel(changed);
    expect(other.headers.find((item) => item.field === "billing_party")?.suggestedPage).toBeNull();
    expect(other.lines[0]?.fields.find((item) => item.field === "charge")?.suggestedPage).toBeNull();

    // A one-page read can only be page 1.
    const single = state();
    single.pages = [1];
    single.headers.billing_party = { ...field("Other Line", null), origin: null };
    expect(screenModel(single).headers.find((item) => item.field === "billing_party")?.suggestedPage).toBe(1);
  });

  it("gives each blocker its target and keeps the database's order", () => {
    expect(screenModel(state()).blockerItems).toEqual([
      { key: "page:3", message: "Mark page 3 reviewed", target: { kind: "page", page: 3 } },
      {
        key: "header_field:billing_party:no_page",
        message: "Add the page this was read from: Billing party",
        target: { kind: "header", field: "billing_party" },
      },
      {
        key: "element_field:free_time_start:ungrounded",
        message: "Check against the page: Free time start",
        target: { kind: "element", key: "free_time_start" },
      },
      {
        key: "line_field:ln_1.charge:no_page",
        message: "Add the page this was read from: line ln_1, charge type",
        target: { kind: "line", lineId: "ln_1", field: "charge" },
      },
      { key: "message:Join or dismiss line pieces: 1", message: "Join or dismiss line pieces: 1", target: { kind: "panel", panel: "pieces", page: 2 } },
    ]);
  });
});

describe("review fixes", () => {
  function plainRows(): string[] {
    const panel = document.querySelector('[aria-label="Before approval"]');
    return [...(panel?.querySelectorAll("div") ?? [])]
      .filter((item) => item.parentElement?.closest("section") === panel && item.querySelector("span") !== null && item.closest("button") === null)
      .map((item) => item.textContent ?? "");
  }

  it("gives two fields with the same sentence a row each, and each jumps to its own field", () => {
    const input = state();
    input.blockers = [
      { kind: "header_field", target: "billing_party", status: "needs_reground" },
      { kind: "header_field", target: "billed_party", status: "needs_reground" },
      { kind: "invoice_not_extract_v1" },
      { kind: "page_set_incomplete" },
    ];
    render(input);
    click(blockerButton("Billing party: This invoice was read before the new checks"));
    expect(document.getElementById("review-header-billing_party")?.getAttribute("aria-pressed")).toBe("true");
    expect(scrolled).toEqual(["review-header-billing_party"]);
    click(blockerButton("Billed party: This invoice was read before the new checks"));
    expect(document.getElementById("review-header-billed_party")?.getAttribute("aria-pressed")).toBe("true");
    expect(document.getElementById("review-header-billing_party")?.getAttribute("aria-pressed")).toBe("false");
    expect(scrolled).toEqual(["review-header-billing_party", "review-header-billed_party"]);
    // The two global blockers share one sentence and have nowhere to go: one plain row, not a button.
    const plain = plainRows().filter((text) => text.startsWith("This invoice was read before the new checks"));
    expect(plain).toHaveLength(1);
    expect(screenModel(input).blockerItems).toHaveLength(3);
  });

  it("names a line-currency blocker's line and currencies, and jumps to that line", () => {
    const input = state();
    const line = input.lines[0];
    if (line === undefined) throw new Error("no line");
    line.currency = "EUR";
    input.blockers = [{ kind: "line_currency", target: "ln_1" }];
    render(input);
    const summary = document.querySelector('button[aria-expanded="true"]');
    if (summary !== null) click(summary);
    expect(document.querySelector('[role="group"][aria-label="Line ln_1"]')).toBeNull();
    click(blockerButton("Line ln_1: currency EUR does not match the invoice's USD."));
    const block = document.getElementById("review-line-ln_1");
    expect(block?.getAttribute("aria-current")).toBe("true");
    expect(block?.querySelector('[role="group"]')?.getAttribute("aria-label")).toBe("Line ln_1");
    expect(scrolled).toEqual(["review-line-ln_1"]);
    expect(document.activeElement).toBe(block);
    expect(pdfPage()).toBe("3");
    expect(bar().textContent).toContain("Selected: Line ln_1");
  });

  it("shows the same count in the title pill and the panel for two unreviewed pages", () => {
    const input = state();
    input.acknowledged = [1];
    input.blockers = [{ kind: "page_not_acknowledged", pages: [2, 3] }, ...input.blockers.slice(1)];
    render(input);
    const rows = document.querySelectorAll('[aria-label="Before approval"] button');
    expect(rows).toHaveLength(6);
    expect(document.body.textContent).toContain("6 items before approval");
    expect(document.querySelector('[aria-label="Before approval"]')?.textContent).toContain("6 items");
  });

  it("focuses the carrier select from the carrier blocker", () => {
    const input = state();
    input.blockers = [{ kind: "carrier_unconfirmed" }];
    render(input);
    click(blockerButton("Choose the carrier again"));
    expect(scrolled).toEqual(["review-carrier"]);
    expect(document.activeElement?.id).toBe("review-carrier");
    expect(document.activeElement?.tagName).toBe("SELECT");
  });

  it("takes an invalid dismissal reference to the Dismissed and removed panel", () => {
    const input = state();
    input.decisions = [
      {
        seq: 4,
        kind: "dismiss",
        occurrenceId: "occ-b",
        lineId: "ln_9",
        page: 2,
        amount: null,
        basis: "already_counted",
        basisRef: "ln_9",
        note: "",
        reviewerName: "Avery",
        at: "2026-12-01",
        targetSeq: null,
      },
    ];
    input.blockers = [{ kind: "dismissal_reference_invalid", seqs: [4] }];
    render(input);
    click(blockerButton("A dismissed piece points at a line"));
    expect(scrolled).toEqual(["review-panel-decisions"]);
    const panel = document.getElementById("review-panel-decisions");
    expect(panel?.getAttribute("aria-label")).toBe("Dismissed and removed");
    expect(document.activeElement).toBe(panel);
  });
});
