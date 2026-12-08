// @vitest-environment jsdom
import { act, createElement, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManualInvoice } from "../../../../manual-entry";

/** Every action is recorded and succeeds unless a test says otherwise. Nothing reaches a database. */
const calls = vi.hoisted(() => ({
  save: [] as { revision: string; commands: unknown[] }[],
  start: [] as { header: unknown }[],
  carrier: [] as string[],
  reply: "",
  refresh: 0,
  replaced: [] as string[],
}));
/** The page image: whether the page asked for finishes drawing. */
const pdf = vi.hoisted(() => ({ ready: true }));

vi.mock("./actions", () => ({
  saveManual: async (_doc: string, _invoice: string, revision: string, commands: unknown[]) => {
    calls.save.push({ revision, commands });
    return { message: calls.reply };
  },
  startManual: async (_doc: string, _run: string, _stamp: string, header: unknown) => {
    calls.start.push({ header });
    return { message: calls.reply };
  },
  chooseManualCarrier: async (_doc: string, _invoice: string, _revision: string, partyId: string) => {
    calls.carrier.push(partyId);
    return { message: calls.reply };
  },
}));
vi.mock("../actions", () => ({ setAside: async () => ({ message: "" }) }));
vi.mock("next/navigation", () => {
  const router = {
    refresh: () => {
      calls.refresh += 1;
    },
    replace: (href: string) => {
      calls.replaced.push(href);
    },
  };
  return { useRouter: () => router };
});
// The real pane draws with pdf.js. This one shows the page asked for and reports it drawn only when pdf.ready.
vi.mock("../pdf-pane", () => ({
  PdfPane: ({ page, onPage, onShown }: { page: number; onPage: (page: number) => void; onShown?: (page: number | null) => void }) => {
    useEffect(() => {
      onShown?.(pdf.ready ? page : null);
    }, [page, onShown]);
    return createElement(
      "div",
      { "data-testid": "pdf", "data-page": String(page) },
      createElement("button", { type: "button", "data-testid": "prev", onClick: () => onPage(page - 1) }, "Prev"),
      createElement("button", { type: "button", "data-testid": "next", onClick: () => onPage(page + 1) }, "Next"),
    );
  },
}));

const { ManualEntryForm, ManualStart } = await import("./manual-entry-view");
const { QueueView } = await import("../queue-view");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => {
  calls.save.length = 0;
  calls.start.length = 0;
  calls.carrier.length = 0;
  calls.replaced.length = 0;
  calls.refresh = 0;
  calls.reply = "";
  pdf.ready = true;
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function render(node: ReactNode): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(node));
  return host;
}

function rerender(node: ReactNode): void {
  act(() => root?.render(node));
}

function field(view: HTMLElement, name: string): HTMLInputElement | HTMLSelectElement {
  const found = view.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`);
  if (found === null) throw new Error(`Missing field ${name}`);
  return found;
}

/** Types or chooses a value the way a browser does, so React's controlled fields see it too. */
function fill(view: HTMLElement, values: Record<string, string>): void {
  act(() => {
    for (const [name, value] of Object.entries(values)) {
      const element = field(view, name);
      const proto = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, value);
      element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
    }
  });
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function click(view: HTMLElement, text: string): Promise<void> {
  const button = [...view.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === text);
  if (button === undefined) throw new Error(`Missing button ${text}`);
  await act(async () => {
    button.click();
  });
  await settle();
}

async function turn(view: HTMLElement, direction: "next" | "prev"): Promise<void> {
  const button = view.querySelector<HTMLButtonElement>(`[data-testid="${direction}"]`);
  await act(async () => {
    button?.click();
  });
}

function shownPage(view: HTMLElement): string | null {
  return view.querySelector('[data-testid="pdf"]')?.getAttribute("data-page") ?? null;
}

function invoice(overrides: Partial<ManualInvoice> = {}): ManualInvoice {
  return {
    invoiceId: "invoice-1",
    customerId: "customer-1",
    customer: "Acme Imports",
    documentId: "document-1",
    fileName: "scan_0412.pdf",
    pageCount: 3,
    reviewRevision: "4",
    startedBy: "Dana Reviewer",
    startedAt: "2026-12-07T12:00:00.000Z",
    header: {
      invoice_number: { value: "SYN-1003", page: 1 },
      billing_party: { value: "Sample Line Logistics", page: 1 },
      billed_party: { value: "Harbor Home Goods", page: 1 },
      currency: { value: "USD", page: 1 },
    },
    elements: [
      { key: "bl_number", label: "Bill of lading number", state: "not_entered", text: null, page: null },
      { key: "invoice_date", label: "Invoice date", state: "not_entered", text: null, page: null },
      { key: "free_time_end", label: "Free time end", state: "not_entered", text: null, page: null },
      { key: "dispute_contact", label: "Dispute contact", state: "not_entered", text: null, page: null },
    ],
    lines: [],
    entered: 0,
    applicable: 4,
    locked: null,
    setAside: null,
    incomplete: true,
    ...overrides,
  };
}

const CARRIER = { options: [{ id: "party-1", label: "Sample Line Logistics" }], chosenPartyId: null };

function entry(value: ManualInvoice = invoice()): ReactNode {
  return createElement(ManualEntryForm, { invoice: value, carrier: CARRIER });
}

describe("manual entry keeps the page each value was typed from", () => {
  it("saves values typed on page 1 with page 1 after the reviewer moves to page 2", async () => {
    const view = render(entry());
    fill(view, { bl_number: "SYN-BL-1003", invoice_date: "2026-04-08" });
    await turn(view, "next");
    expect(shownPage(view)).toBe("2");
    fill(view, { free_time_end: "2026-02-19" });
    await click(view, "Save and next");
    expect(calls.save).toHaveLength(1);
    expect(calls.save[0]?.commands).toEqual([
      { kind: "element", key: "bl_number", action: "mark_present", text: "SYN-BL-1003", page: 1 },
      { kind: "element", key: "invoice_date", action: "mark_present", text: "2026-04-08", page: 1 },
      { kind: "element", key: "free_time_end", action: "mark_present", text: "2026-02-19", page: 2 },
    ]);
  });

  it("keeps each header value's page when the header is spread over two pages", async () => {
    const view = render(
      createElement(ManualStart, {
        source: { documentId: "document-1", customerId: "customer-1", customer: "Acme Imports", fileName: "scan_0412.pdf", runId: "run-1", stamp: "s", pageCount: 2 },
      }),
    );
    fill(view, { invoice_number: "SYN-1003", billing_party: "Sample Line Logistics" });
    await turn(view, "next");
    fill(view, { billed_party: "Harbor Home Goods", currency: "USD" });
    await click(view, "Save and next");
    expect(calls.start[0]?.header).toEqual({
      invoice_number: { value: "SYN-1003", page: 1 },
      billing_party: { value: "Sample Line Logistics", page: 1 },
      billed_party: { value: "Harbor Home Goods", page: 2 },
      currency: { value: "USD", page: 2 },
    });
    // The entry form opens on the next page, through the address, so the page survives the switch.
    expect(calls.replaced).toEqual(["/review/manual/document-1?page=2"]);
  });

  it("keeps each charge line value's page", async () => {
    const view = render(entry());
    fill(view, { charge: "demurrage", line_container: "SLLU0000032" });
    await turn(view, "next");
    fill(view, { line_charged_from: "2026-02-20", line_charged_to: "2026-03-02", line_days: "11", line_rate: "100.00", line_amount: "1100.00" });
    await click(view, "Add charge line");
    expect(calls.save[0]?.commands).toEqual([
      {
        kind: "add_line",
        fields: {
          charge: { value: "demurrage", page: 1 },
          container: { value: "SLLU0000032", page: 1 },
          charged_from: { value: "2026-02-20", page: 2 },
          charged_to: { value: "2026-03-02", page: 2 },
          days: { value: "11", page: 2 },
          rate: { value: "100.00", page: 2 },
          amount: { value: "1100.00", page: 2 },
        },
      },
    ]);
  });

  it("takes no typing while the page is loading or failed to load, so it is never given that page", async () => {
    const view = render(entry());
    fill(view, { bl_number: "SYN-BL-1003" });
    pdf.ready = false;
    await turn(view, "next");
    expect(shownPage(view)).toBe("2");
    expect(field(view, "invoice_date").disabled).toBe(true);
    expect(view.textContent).toContain("Wait for page 2 to finish loading.");
    fill(view, { invoice_date: "2026-04-08" });
    await click(view, "Save and next");
    expect(calls.save[0]?.commands).toEqual([{ kind: "element", key: "bl_number", action: "mark_present", text: "SYN-BL-1003", page: 1 }]);

    const start = render(
      createElement(ManualStart, {
        source: { documentId: "document-2", customerId: "customer-1", customer: "Acme Imports", fileName: null, runId: "run-2", stamp: "s", pageCount: 2 },
      }),
    );
    expect(field(start, "invoice_number").disabled).toBe(true);
    fill(start, { invoice_number: "SYN-1003" });
    expect(field(start, "invoice_number").value).toBe("");
  });
});

describe("manual entry never drops unsaved values", () => {
  it("keeps typed values when the carrier is chosen", async () => {
    const view = render(entry());
    fill(view, { bl_number: "SYN-BL-1003", invoice_date: "2026-04-08" });
    fill(view, { carrier: "party-1" });
    await settle();
    expect(calls.carrier).toEqual(["party-1"]);
    expect(field(view, "bl_number").value).toBe("SYN-BL-1003");
    expect(field(view, "invoice_date").value).toBe("2026-04-08");
    await click(view, "Save and next");
    expect(calls.save[0]?.commands).toHaveLength(2);
  });

  it("keeps typed values when a charge line is added or a value is confirmed not printed", async () => {
    const view = render(entry());
    fill(view, { bl_number: "SYN-BL-1003" });
    fill(view, { charge: "demurrage", line_container: "SLLU0000032", line_charged_from: "2026-02-20", line_charged_to: "2026-03-02", line_days: "11", line_rate: "100.00", line_amount: "1100.00" });
    await click(view, "Add charge line");
    expect(field(view, "bl_number").value).toBe("SYN-BL-1003");
    expect(field(view, "line_container").value).toBe("");

    act(() => field(view, "dispute_contact").focus());
    await click(view, "Mark missing");
    await click(view, "Not printed anywhere on this scan");
    expect(calls.save[1]?.commands).toEqual([{ kind: "element", key: "dispute_contact", action: "confirm_absent" }]);
    expect(field(view, "bl_number").value).toBe("SYN-BL-1003");
  });

  it("stays on the next page after Save and next and the refresh that follows", async () => {
    const view = render(entry());
    fill(view, { bl_number: "SYN-BL-1003" });
    await turn(view, "next");
    fill(view, { invoice_date: "2026-04-08" });
    await click(view, "Save and next");
    expect(calls.refresh).toBe(1);
    expect(shownPage(view)).toBe("3");
    // The refresh brings the saved values and a new revision. The form keeps its page and its other drafts.
    rerender(
      entry(
        invoice({
          reviewRevision: "6",
          entered: 2,
          elements: [
            { key: "bl_number", label: "Bill of lading number", state: "present", text: "SYN-BL-1003", page: 1 },
            { key: "invoice_date", label: "Invoice date", state: "present", text: "2026-04-08", page: 2 },
            { key: "free_time_end", label: "Free time end", state: "not_entered", text: null, page: null },
            { key: "dispute_contact", label: "Dispute contact", state: "not_entered", text: null, page: null },
          ],
        }),
      ),
    );
    expect(shownPage(view)).toBe("3");
    expect(field(view, "invoice_date").value).toBe("2026-04-08");
    expect(view.textContent).toContain("Entered from page 2");
  });

  it("keeps every typed value after a refused save", async () => {
    calls.reply = "This invoice changed since you opened it. Reload.";
    const view = render(entry());
    fill(view, { bl_number: "SYN-BL-1003" });
    await click(view, "Save and next");
    expect(view.textContent).toContain("This invoice changed since you opened it. Reload.");
    expect(field(view, "bl_number").value).toBe("SYN-BL-1003");
    expect(shownPage(view)).toBe("1");
    expect(calls.refresh).toBe(0);
  });
});

describe("the review queue offers Resume entry", () => {
  it("links an unfinished manual invoice back to its entry page and keeps the review link", () => {
    const view = render(
      createElement(QueueView, {
        waiting: [
          {
            id: "invoice-1",
            customer: "Acme Imports",
            invoiceNumber: "SYN-1003",
            billingParty: "Sample Line Logistics",
            pageCount: 2,
            total: null,
            openCount: 19,
            received: "Nov 18, 2026, 9:02 AM ET",
            note: "Typed from a scan. Entry not finished.",
            resumeHref: "/review/manual/document-1",
          },
          {
            id: "invoice-2",
            customer: "Acme Imports",
            invoiceNumber: "SYN-1002",
            billingParty: "Sample Line Logistics",
            pageCount: 1,
            total: "300.00 USD",
            openCount: 4,
            received: "Nov 17, 2026, 8:41 PM ET",
            note: null,
          },
        ],
        manual: [],
        approved: [],
      }),
    );
    const links = [...view.querySelectorAll("a")].map((link) => [link.textContent?.trim() ?? "", link.getAttribute("href")]);
    expect(links).toContainEqual(["Resume entry", "/review/manual/document-1"]);
    expect(links.filter(([, href]) => href === "/review/invoice-1").length).toBeGreaterThan(0);
    expect(links).toContainEqual(["Review", "/review/invoice-2"]);
  });
});
