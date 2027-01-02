// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalTask, InvoiceRow } from "./records";

// What the frame and the lists do when someone uses them, in a browser-like page. The words and the markup
// are in reskin.test.ts and containers.test.ts.

let pathname = "/invoices";
vi.mock("next/navigation", () => ({ usePathname: () => pathname }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) =>
    createElement("a", { href, ...rest, onClick: (event: MouseEvent) => (event.preventDefault(), (rest as { onClick?: (event: MouseEvent) => void }).onClick?.(event)) }, children),
}));
const readSearchIndex = vi.fn();
vi.mock("./app/search-action", () => ({ readSearchIndex }));

const { ApprovalTasks } = await import("./approval-tasks");
const { ContainerList } = await import("./container-list");
const { InvoiceList } = await import("./invoice-list");
const { parseSaved, shouldRestore } = await import("./list-memory");
const { Shell } = await import("./shell");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
let navigationType = "navigate";

/** jsdom has no navigation timing. This stands in for how the browser says the page was reached. */
class FakeNavigationTiming {
  get type() {
    return navigationType;
  }
}

beforeEach(() => {
  pathname = "/invoices";
  navigationType = "navigate";
  window.sessionStorage.clear();
  readSearchIndex.mockReset();
  readSearchIndex.mockResolvedValue({ invoices: [], containers: [], year: 2026 });
  vi.stubGlobal("PerformanceNavigationTiming", FakeNavigationTiming);
  vi.spyOn(performance, "getEntriesByType").mockImplementation(() => [new FakeNavigationTiming() as unknown as PerformanceEntry]);
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => (run(0), 0));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function draw(node: ReactNode): void {
  act(() => root?.render(node));
}

function redraw(node: ReactNode): void {
  act(() => root?.unmount());
  root = createRoot(host as HTMLElement);
  draw(node);
}

const $ = <T extends Element>(selector: string): T => {
  const found = document.querySelector<T>(selector);
  if (found === null) throw new Error(`nothing matches ${selector}`);
  return found;
};

function type(input: HTMLInputElement, text: string): void {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function choose(select: HTMLSelectElement, value: string): void {
  const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  act(() => {
    set?.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

const click = (element: Element) => act(() => element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
const press = (element: Element, key: string) => act(() => element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));

const row = (n: number, values: Partial<InvoiceRow> = {}): InvoiceRow => ({
  id: `id-${n}`,
  invoiceNumber: `SL-${1000 + n}`,
  receivedOn: "2026-02-25",
  currency: "USD",
  status: "Validated",
  recovered: [],
  approved: true,
  invoiceDate: "2026-02-25",
  fromName: "Sample Line",
  fromGroup: "carrier",
  container: "SLLU0000048",
  containerKey: null,
  billed: "2050.00",
  chargedFrom: null,
  chargedTo: null,
  asideReason: null,
  needsContract: false,
  contractOnly: false,
  mayNotOwe: { kind: "unknown" },
  ...values,
});

describe("the frame", () => {
  const shell = () => createElement(Shell, { company: "Harbor", children: createElement("p", null, "page") });
  const searchButton = () => $<HTMLButtonElement>('button[aria-label="Search invoices and containers"]');
  const menuButton = () => $<HTMLButtonElement>('button[aria-label="Menu"]');

  it("closes search when the current page's own tab is chosen", async () => {
    draw(shell());
    click(searchButton());
    await act(async () => undefined);
    type($<HTMLInputElement>("#w-searchbar input"), "SL-1001");
    expect(searchButton().getAttribute("aria-expanded")).toBe("true");
    expect(document.body.textContent).toContain("Search results");
    // Invoices is the page already open: the address does not change, so only the click can close search.
    click($('nav.w-desk a[aria-current="page"]'));
    expect(searchButton().getAttribute("aria-expanded")).toBe("false");
    expect($("#w-searchbar").hasAttribute("hidden")).toBe(true);
    expect(document.body.textContent).not.toContain("Search results");
    expect($<HTMLInputElement>("#w-searchbar input").value).toBe("");
  });

  it("closes the menu when the current page is chosen in it", () => {
    draw(shell());
    click(menuButton());
    expect($("#w-navlinks").hasAttribute("hidden")).toBe(false);
    click($('#w-navlinks a[aria-current="page"]'));
    expect($("#w-navlinks").hasAttribute("hidden")).toBe(true);
  });

  it("returns keyboard focus to the menu button when Escape closes the menu", () => {
    draw(shell());
    click(menuButton());
    const first = $<HTMLAnchorElement>("#w-navlinks a");
    first.focus();
    expect(document.activeElement).toBe(first);
    press(first, "Escape");
    expect($("#w-navlinks").hasAttribute("hidden")).toBe(true);
    expect(menuButton().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(menuButton());
  });

  it("returns focus to the search button when Escape closes search", async () => {
    draw(shell());
    click(searchButton());
    await act(async () => undefined);
    const input = $<HTMLInputElement>("#w-searchbar input");
    expect(document.activeElement).toBe(input);
    press(input, "Escape");
    expect(document.activeElement).toBe(searchButton());
  });
});

describe("filters survive Back", () => {
  const rows = Array.from({ length: 40 }, (_, index) => row(index, index % 2 === 0 ? {} : { fromGroup: "terminal", fromName: "PNCT", status: "No issues found", mayNotOwe: { kind: "none" } }));
  const list = () => createElement(InvoiceList, { rows, year: 2026 });
  const word = () => $<HTMLInputElement>('input[aria-label="Invoice or container number"]');
  const selects = () => [...document.querySelectorAll<HTMLSelectElement>("select")];
  const next = () => [...document.querySelectorAll<HTMLButtonElement>(".w-pager button")].find((button) => button.textContent === "Next") as HTMLButtonElement;
  const state = () => ({ word: word().value, biller: selects()[0]?.value, status: selects()[1]?.value, range: document.querySelector(".w-pager span")?.textContent ?? null });

  it("restores the typed text, both filters and the page after a record is opened and Back is pressed", () => {
    draw(list());
    type(word(), "sl-10");
    choose(selects()[0] as HTMLSelectElement, "carrier");
    choose(selects()[1] as HTMLSelectElement, "findings");
    click(next());
    const before = state();
    expect(before).toEqual({ word: "sl-10", biller: "carrier", status: "findings", range: "16–20 of 20 invoices" });

    // Opening a record loads another page; Back loads the list again. The browser reports a back_forward load.
    navigationType = "back_forward";
    redraw(list());
    expect(state()).toEqual(before);
    // What is remembered is in this tab's sessionStorage, and nowhere in the address.
    expect(JSON.parse(window.sessionStorage.getItem("tm.invoices") ?? "{}")).toEqual({ word: "sl-10", biller: "carrier", status: "findings", page: 2 });
    expect(window.location.search).toBe("");
    expect(window.location.hash).toBe("");
    expect(window.location.href).not.toContain("sl-10");
  });

  it("starts clean on a fresh visit or a reload, and forgets what was saved", () => {
    draw(list());
    type(word(), "sl-10");
    choose(selects()[1] as HTMLSelectElement, "findings");
    for (const kind of ["navigate", "reload"]) {
      navigationType = kind;
      redraw(list());
      expect(state(), kind).toEqual({ word: "", biller: "", status: "", range: "1–15 of 40 invoices" });
      expect(window.sessionStorage.getItem("tm.invoices"), kind).toBeNull();
    }
  });

  it("ignores anything saved that is not a list state, and a filter value that does not exist", () => {
    navigationType = "back_forward";
    window.sessionStorage.setItem("tm.invoices", JSON.stringify({ word: "sl-10", biller: "pirate", status: "findings", page: 99 }));
    draw(list());
    // An unknown biller is dropped; a page past the end shows the last page.
    expect(state()).toEqual({ word: "sl-10", biller: "", status: "findings", range: "16–20 of 20 invoices" });
    window.sessionStorage.setItem("tm.invoices", "{not json");
    redraw(list());
    expect(state().word).toBe("");
    expect(parseSaved(JSON.stringify({ word: { nested: true } }))).toBeNull();
    expect(parseSaved(JSON.stringify(["a"]))).toBeNull();
    expect(parseSaved(JSON.stringify({ word: "x".repeat(101) }))).toBeNull();
    expect(parseSaved(null)).toBeNull();
  });

  it("restores the Containers list the same way", () => {
    const card = (n: number) => ({
      container: `SLLU${String(n).padStart(7, "0")}`,
      line: "",
      invoices: 1,
      status: { label: "May not owe", tone: "gold" as const },
      notes: [],
      billed: [],
      filters: { findings: n % 2 === 0, dispute: false, clean: false },
      shared: 0,
      search: [`SLLU${String(n).padStart(7, "0")}`],
      carriers: [],
    });
    const cards = Array.from({ length: 40 }, (_, index) => card(index));
    const view = () => createElement(ContainerList, { cards, unplaced: 0, invoices: 40 });
    draw(view());
    type($<HTMLInputElement>('input[aria-label="Container, bill of lading or invoice"]'), "sllu");
    choose($<HTMLSelectElement>("select"), "findings");
    click(next());
    navigationType = "back_forward";
    redraw(view());
    expect($<HTMLInputElement>('input[aria-label="Container, bill of lading or invoice"]').value).toBe("sllu");
    expect($<HTMLSelectElement>("select").value).toBe("findings");
    expect(document.querySelector(".w-pager span")?.textContent).toBe("16–20 of 20 containers");
  });

  it("restores only when the reader came back", () => {
    // The page the document was loaded for: the browser says how it was reached.
    expect(shouldRestore({ firstPage: true, navigationType: "back_forward", popped: false })).toBe(true);
    expect(shouldRestore({ firstPage: true, navigationType: "navigate", popped: false })).toBe(false);
    expect(shouldRestore({ firstPage: true, navigationType: "reload", popped: true })).toBe(false);
    // After moving between pages without a load, only Back or Forward counts, whatever the first load was.
    expect(shouldRestore({ firstPage: false, navigationType: "back_forward", popped: false })).toBe(false);
    expect(shouldRestore({ firstPage: false, navigationType: "navigate", popped: true })).toBe(true);
  });
});

describe("waiting requests beyond the first page", () => {
  it("lists the first 20 and shows the rest in place", () => {
    const tasks: ApprovalTask[] = Array.from({ length: 23 }, (_, index) => ({
      id: `pkg-${index + 1}`,
      carrier: `Carrier ${index + 1}`,
      invoiceNumber: `INV-${index + 1}`,
      reference: `TM-${index + 1}`,
      requested: null,
      reviewBy: "Jan 6, 2027, 11:59 PM ET",
      late: false,
    }));
    draw(createElement(ApprovalTasks, { tasks, limit: 20 }));
    const links = () => [...document.querySelectorAll<HTMLAnchorElement>('a[href^="/disputes/"]')].map((link) => link.getAttribute("href"));
    expect(links()).toHaveLength(20);
    expect(links()).not.toContain("/disputes/pkg-23");
    const more = $<HTMLButtonElement>(".w-more button");
    expect(more.textContent).toBe("Show 3 more");
    click(more);
    expect(links()).toHaveLength(23);
    expect(links()[22]).toBe("/disputes/pkg-23");
    expect(document.querySelector(".w-more")).toBeNull();
  });
});
