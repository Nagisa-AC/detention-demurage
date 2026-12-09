// @vitest-environment jsdom
import { act, createElement, type AnchorHTMLAttributes, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button } from "./button";
import { Field, textTypes, type TextType } from "./field";
import { Header } from "./header";
import type { LinkComponent } from "./link";
import { Notice } from "./notice";
import { PageTitle } from "./page-title";
import { Segmented } from "./segmented";
import { StatTile, StatTiles } from "./stat-tile";
import { TabLinks } from "./tab-links";
import { Table, type Column } from "./table";
import { Tabs } from "./tabs";
import styles from "./styles";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

function render(node: ReactNode): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(node));
  return host;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function one<T extends Element>(scope: ParentNode, selector: string): T {
  const found = scope.querySelector<T>(selector);
  if (found === null) throw new Error(`Missing ${selector}`);
  return found;
}

function all<T extends Element>(scope: ParentNode, selector: string): T[] {
  return [...scope.querySelectorAll<T>(selector)];
}

function press(target: Element, key: string) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

const tabItems = [
  { id: "all", label: "All", count: 8, panel: "All panel" },
  { id: "findings", label: "Findings", count: 5, panel: "Findings panel" },
  { id: "none", label: "No findings", panel: "None panel" },
];

describe("Tabs", () => {
  it("uses tablist, tab, and tabpanel roles, tied together by id", () => {
    const view = render(createElement(Tabs, { label: "Invoice filter", items: tabItems }));
    const list = one<HTMLElement>(view, '[role="tablist"]');
    expect(list.getAttribute("aria-label")).toBe("Invoice filter");
    const tabs = all<HTMLButtonElement>(list, '[role="tab"]');
    expect(tabs).toHaveLength(3);
    for (const tab of tabs) {
      const panel = document.getElementById(tab.getAttribute("aria-controls") ?? "");
      expect(panel?.getAttribute("role")).toBe("tabpanel");
      expect(panel?.getAttribute("aria-labelledby")).toBe(tab.id);
      expect(tab.type).toBe("button");
    }
  });

  it("selects the first tab, keeps only it in the Tab order, and hides the other panels", () => {
    const view = render(createElement(Tabs, { label: "Invoice filter", items: tabItems }));
    const tabs = all<HTMLButtonElement>(view, '[role="tab"]');
    expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["true", "false", "false"]);
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1]);
    const panels = all<HTMLElement>(view, '[role="tabpanel"]');
    expect(panels.map((panel) => panel.hidden)).toEqual([false, true, true]);
    expect(panels[0]?.textContent).toBe("All panel");
  });

  it("moves focus and selection with the arrow keys, wrapping at the ends, and jumps with Home and End", () => {
    const view = render(createElement(Tabs, { label: "Invoice filter", items: tabItems }));
    const tabs = all<HTMLButtonElement>(view, '[role="tab"]');
    const selected = () => tabs.findIndex((tab) => tab.getAttribute("aria-selected") === "true");
    const focused = () => tabs.indexOf(document.activeElement as HTMLButtonElement);
    act(() => tabs[0]?.focus());

    press(tabs[0] as Element, "ArrowRight");
    expect([selected(), focused()]).toEqual([1, 1]);
    press(tabs[1] as Element, "ArrowRight");
    press(tabs[2] as Element, "ArrowRight");
    expect([selected(), focused()]).toEqual([0, 0]);
    press(tabs[0] as Element, "ArrowLeft");
    expect([selected(), focused()]).toEqual([2, 2]);
    press(tabs[2] as Element, "Home");
    expect([selected(), focused()]).toEqual([0, 0]);
    press(tabs[0] as Element, "End");
    expect([selected(), focused()]).toEqual([2, 2]);
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([-1, -1, 0]);
    expect(all<HTMLElement>(view, '[role="tabpanel"]').map((panel) => panel.hidden)).toEqual([true, true, false]);
  });

  it("ignores other keys and selects on click", () => {
    const onSelect = vi.fn();
    const view = render(createElement(Tabs, { label: "Invoice filter", items: tabItems, onSelect }));
    const tabs = all<HTMLButtonElement>(view, '[role="tab"]');
    press(tabs[0] as Element, "a");
    expect(onSelect).not.toHaveBeenCalled();
    act(() => tabs[1]?.click());
    expect(onSelect).toHaveBeenCalledWith("findings");
    expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
  });

  it("follows a controlled selection", () => {
    const onSelect = vi.fn();
    const view = render(createElement(Tabs, { label: "Invoice filter", items: tabItems, selected: "none", onSelect }));
    const tabs = all<HTMLButtonElement>(view, '[role="tab"]');
    expect(tabs[2]?.getAttribute("aria-selected")).toBe("true");
    press(tabs[2] as Element, "ArrowRight");
    expect(onSelect).toHaveBeenCalledWith("all");
    // The parent did not change `selected`, so the selection stays.
    expect(tabs[2]?.getAttribute("aria-selected")).toBe("true");
  });
});

describe("TabLinks", () => {
  it("renders plain links in a nav with aria-current, not ARIA tabs", () => {
    const view = render(
      createElement(TabLinks, {
        label: "Container record",
        links: [
          { href: "/record", label: "Record", current: true },
          { href: "/invoices", label: "Invoices", count: 3, target: "_self" },
        ],
      }),
    );
    const nav = one<HTMLElement>(view, "nav");
    expect(nav.getAttribute("aria-label")).toBe("Container record");
    const links = all<HTMLAnchorElement>(nav, "a");
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["/record", "/invoices"]);
    expect(links.map((link) => link.getAttribute("aria-current"))).toEqual(["page", null]);
    expect(links[1]?.getAttribute("target")).toBe("_self");
    expect(links[1]?.textContent).toBe("Invoices3");
    expect(view.querySelector('[role="tab"], [role="tablist"], [aria-selected]')).toBeNull();
  });
});

describe("Segmented", () => {
  const options = [
    { value: "any", label: "Any status" },
    { value: "findings", label: "Findings" },
    { value: "pay", label: "To pay" },
  ];

  // Native radios: the browser gives Tab and arrow-key movement. jsdom does not run that, so the
  // PR shows it in Chromium.
  it("is a labelled group of native radios sharing one name", () => {
    const view = render(createElement(Segmented, { label: "Status", name: "status", options }));
    const group = one<HTMLElement>(view, '[role="radiogroup"]');
    expect(group.getAttribute("aria-label")).toBe("Status");
    const radios = all<HTMLInputElement>(group, 'input[type="radio"]');
    expect(radios.map((radio) => radio.name)).toEqual(["status", "status", "status"]);
    expect(radios.map((radio) => radio.checked)).toEqual([true, false, false]);
    for (const radio of radios) expect(radio.labels?.[0]?.textContent).toBe(options[radios.indexOf(radio)]?.label);
  });

  it("selects on a label click and submits the chosen value", () => {
    const seen: string[] = [];
    const view = render(
      createElement(
        "form",
        {
          onSubmit: (event: SubmitEvent & { currentTarget: HTMLFormElement; preventDefault(): void }) => {
            event.preventDefault();
            seen.push(String(new FormData(event.currentTarget).get("status")));
          },
        },
        createElement(Segmented, { label: "Status", name: "status", options, defaultValue: "findings" }),
        createElement(Button, { variant: "primary", type: "submit" }, "Apply"),
      ),
    );
    const labels = all<HTMLLabelElement>(view, "label");
    act(() => labels[2]?.click());
    act(() => one<HTMLButtonElement>(view, "button").click());
    expect(seen).toEqual(["pay"]);
  });

  it("calls onChange with the event when controlled", () => {
    const seen: string[] = [];
    const view = render(
      createElement(Segmented, {
        label: "Status",
        name: "status",
        options,
        value: "any",
        onChange: (event) => seen.push(event.target.value),
      }),
    );
    act(() => all<HTMLLabelElement>(view, "label")[1]?.click());
    expect(seen).toEqual(["findings"]);
  });

  it("disables every segment", () => {
    const view = render(createElement(Segmented, { label: "Status", name: "status", options, disabled: true }));
    expect(all<HTMLInputElement>(view, "input").every((radio) => radio.disabled)).toBe(true);
  });
});

type Row = { id: string; carrier: string; billed: string };

const columns: readonly Column<Row>[] = [
  { key: "id", header: "Invoice", kind: "code", cell: (row) => row.id },
  { key: "carrier", header: "Carrier", cell: (row) => row.carrier },
  { key: "billed", header: "Billed", kind: "numeric", cell: (row) => row.billed },
];

describe("Table", () => {
  const rows: Row[] = [
    { id: "SL-1", carrier: "Sample Line", billed: "1,100.00" },
    { id: "SL-2", carrier: "Cobalt Line", billed: "300.00" },
  ];

  it("labels the table, scopes headers, right-aligns numeric columns, and puts codes in CodeText", () => {
    const view = render(
      createElement(Table<Row>, { label: "Invoices", columns, rows, rowKey: (row) => row.id, empty: "None", id: "invoices" }),
    );
    const table = one<HTMLTableElement>(view, "table");
    expect(table.getAttribute("aria-label")).toBe("Invoices");
    expect(table.id).toBe("invoices");
    expect(all<HTMLElement>(table, "th").map((th) => th.getAttribute("scope"))).toEqual(["col", "col", "col"]);
    expect(all<HTMLElement>(table, "th").map((th) => th.className)).toEqual(["", "", styles.numeric]);
    const cells = all<HTMLElement>(table, "tbody tr:first-child td");
    expect(cells[2]?.className).toBe(styles.numeric);
    expect(one<HTMLElement>(cells[0] as Element, "code").className).toBe(styles.code);
    expect(cells[0]?.textContent).toBe("SL-1");
    expect(cells[1]?.querySelector("code")).toBeNull();
  });

  it("marks only the selected row", () => {
    const view = render(
      createElement(Table<Row>, { label: "Invoices", columns, rows, rowKey: (row) => row.id, selected: "SL-2", empty: "None" }),
    );
    expect(all<HTMLElement>(view, "tbody tr").map((row) => row.getAttribute("aria-current"))).toEqual([null, "true"]);
  });

  it("shows the empty state across every column when there are no rows", () => {
    const view = render(
      createElement(Table<Row>, { label: "Invoices", columns, rows: [], rowKey: (row) => row.id, empty: "No invoices yet." }),
    );
    const cells = all<HTMLTableCellElement>(view, "tbody td");
    expect(cells).toHaveLength(1);
    expect(cells[0]?.colSpan).toBe(3);
    expect(cells[0]?.textContent).toBe("No invoices yet.");
    expect(cells[0]?.className).toBe(styles.emptyCell);
    expect(all(view, "thead th")).toHaveLength(3);
  });

  it("stacks only when asked, and then leads each cell with its header", () => {
    const plain = render(createElement(Table<Row>, { label: "Invoices", columns, rows, rowKey: (row) => row.id, empty: "None" }));
    expect(one<HTMLTableElement>(plain, "table").className).toBe(styles.table);
    expect(all<HTMLElement>(plain, "td[data-label]")).toHaveLength(0);
    const stacked = render(createElement(Table<Row>, { label: "Invoices", columns, rows, rowKey: (row) => row.id, empty: "None", stack: true }));
    expect(one<HTMLTableElement>(stacked, "table").className).toBe(`${styles.table} ${styles.tableStack}`);
    expect(all<HTMLElement>(stacked, "tbody tr:first-child td").map((cell) => cell.dataset.label)).toEqual(["Invoice", "Carrier", "Billed"]);
  });

  it("stacks beside: the first cell and stackLead cells lead the row unlabelled, the rest keep their header", () => {
    const withLead: Column<Row>[] = [...columns, { key: "status", header: "Status", stackLead: true, cell: () => "Open" }, { key: "open", header: "", cell: () => "Review" }];
    const view = render(createElement(Table<Row>, { label: "Invoices", columns: withLead, rows, rowKey: (row) => row.id, empty: "None", stack: "beside" }));
    expect(one<HTMLTableElement>(view, "table").className).toBe(`${styles.table} ${styles.tableStack} ${styles.tableBeside}`);
    const cells = all<HTMLElement>(view, "tbody tr:first-child td");
    expect(cells.map((cell) => cell.dataset.label ?? null)).toEqual([null, "Carrier", "Billed", null, null]);
    expect(cells.map((cell) => cell.classList.contains(styles.stackLead ?? "-"))).toEqual([true, false, false, true, false]);
    expect(cells[2]?.className).toBe(styles.numeric);
    // The DOM order is unchanged, so the wide layout and screen readers see the same table.
    expect(all<HTMLElement>(view, "thead th").map((th) => th.textContent)).toEqual(["Invoice", "Carrier", "Billed", "Status", ""]);
  });
});

describe("Header", () => {
  it("marks the current link, shows counts, and posts Sign out to the given action", () => {
    const view = render(
      createElement(Header, {
        label: "STAFF",
        links: [
          { href: "/customers", label: "Customers", current: true },
          { href: "/review", label: "Review queue", count: 1, "data-testid": "review" } as never,
        ],
        userName: "Dana Reyes",
        signOutAction: "/sign-out",
        id: "top",
      }),
    );
    const header = one<HTMLElement>(view, "header");
    expect(header.id).toBe("top");
    expect(header.textContent).toContain("STAFF");
    const nav = one<HTMLElement>(header, "nav");
    expect(nav.getAttribute("aria-label")).toBe("Main");
    const links = all<HTMLAnchorElement>(nav, "a");
    expect(links.map((link) => link.getAttribute("aria-current"))).toEqual(["page", null]);
    expect(links[1]?.getAttribute("data-testid")).toBe("review");
    expect(links[1]?.textContent).toBe("Review queue1");
    expect(header.textContent).toContain("Dana Reyes");
    const form = one<HTMLFormElement>(header, "form");
    expect(form.getAttribute("action")).toBe("/sign-out");
    const signOut = one<HTMLButtonElement>(form, "button");
    expect(signOut.type).toBe("submit");
    expect(signOut.textContent).toBe("Sign out");
  });
});

describe("Header menu", () => {
  const props = {
    links: [{ href: "/customers", label: "Customers", current: true }],
    userName: "Dana",
    signOutAction: "/sign-out",
  };

  it("adds nothing without `menu`", () => {
    const view = render(createElement(Header, props));
    expect(view.querySelector("button[aria-expanded]")).toBeNull();
    expect(one<HTMLElement>(view, "header").className).toBe(styles.header);
  });

  it("folds the nav and the user area behind a Menu button that reports and toggles its state", () => {
    const view = render(createElement(Header, { ...props, menu: true }));
    expect(one<HTMLElement>(view, "header").className).toBe(`${styles.header} ${styles.headerFolds}`);
    const button = one<HTMLButtonElement>(view, "button[aria-expanded]");
    expect(button.type).toBe("button");
    expect(button.textContent).toBe("Menu");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    const panel = one<HTMLElement>(view, `[id="${button.getAttribute("aria-controls") ?? ""}"]`);
    expect(panel.querySelector("nav a")?.getAttribute("href")).toBe("/customers");
    expect(panel.querySelector("form")?.getAttribute("action")).toBe("/sign-out");
    act(() => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(panel.parentElement?.dataset.open).toBe("true");
    act(() => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });

  it("closes on Escape and returns focus to the button", () => {
    const view = render(createElement(Header, { ...props, menu: true }));
    const button = one<HTMLButtonElement>(view, "button[aria-expanded]");
    act(() => button.click());
    const link = one<HTMLAnchorElement>(view, "nav a");
    link.focus();
    act(() => {
      link.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(button);
  });

  it("closes on a press outside it", () => {
    const view = render(createElement(Header, { ...props, menu: true }));
    const button = one<HTMLButtonElement>(view, "button[aria-expanded]");
    act(() => button.click());
    act(() => {
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("custom link component", () => {
  // Stands in for next/link: renders its own anchor and records every prop it was given.
  const received: Record<string, unknown>[] = [];
  const CustomLink: LinkComponent = (props: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => {
    received.push({ ...props });
    return createElement("a", { ...props, "data-custom-link": "yes" });
  };

  // next/link must fit the prop type, so the apps can pass it as is.
  const nextLinkFits: LinkComponent = null as unknown as typeof import("next/link").default;
  void nextLinkFits;

  afterEach(() => {
    received.length = 0;
  });

  it("renders Header links through it, with href, class, aria-current, and native props", () => {
    const view = render(
      createElement(Header, {
        links: [
          { href: "/customers", label: "Customers", current: true },
          { href: "/review", label: "Review queue", count: 1, target: "_self", "aria-label": "Review queue, 1 waiting" },
        ],
        userName: "Dana",
        signOutAction: "/sign-out",
        linkComponent: CustomLink,
      }),
    );
    const links = all<HTMLAnchorElement>(one(view, "nav"), "a");
    expect(links.map((link) => link.getAttribute("data-custom-link"))).toEqual(["yes", "yes"]);
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["/customers", "/review"]);
    expect(links.map((link) => link.getAttribute("aria-current"))).toEqual(["page", null]);
    expect(links.map((link) => link.className)).toEqual([styles.headerLink, styles.headerLink]);
    expect(links[1]?.getAttribute("target")).toBe("_self");
    expect(links[1]?.getAttribute("aria-label")).toBe("Review queue, 1 waiting");
    expect(links[1]?.textContent).toBe("Review queue1");
    expect(received[0]).toMatchObject({ href: "/customers", "aria-current": "page", className: styles.headerLink });
  });

  it("renders TabLinks through it, with href, class, aria-current, and native props", () => {
    const view = render(
      createElement(TabLinks, {
        label: "Container record",
        links: [
          { href: "/record", label: "Record", current: true },
          { href: "/invoices", label: "Invoices", count: 3, className: "extra" },
        ],
        linkComponent: CustomLink,
      }),
    );
    const links = all<HTMLAnchorElement>(one(view, "nav"), "a");
    expect(links.map((link) => link.getAttribute("data-custom-link"))).toEqual(["yes", "yes"]);
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["/record", "/invoices"]);
    expect(links.map((link) => link.getAttribute("aria-current"))).toEqual(["page", null]);
    expect(links[1]?.className).toBe(`${styles.tabLink} extra`);
    expect(received[0]).toMatchObject({ href: "/record", "aria-current": "page", className: styles.tabLink });
  });

  it("uses a plain anchor when no link component is given", () => {
    const view = render(createElement(TabLinks, { label: "Record", links: [{ href: "/record", label: "Record" }] }));
    expect(one<HTMLAnchorElement>(view, "a").getAttribute("data-custom-link")).toBeNull();
    expect(received).toEqual([]);
  });
});

describe("PageTitle, StatTile, and Notice", () => {
  it("renders the eyebrow, one h1, meta, and actions", () => {
    const view = render(
      createElement(PageTitle, {
        eyebrow: "Customers",
        title: "Harbor Home Goods",
        meta: "Fee 25%",
        actions: createElement(Button, { variant: "primary" }, "Export report"),
      }),
    );
    expect(all(view, "h1")).toHaveLength(1);
    expect(one(view, "h1").textContent).toBe("Harbor Home Goods");
    expect(view.textContent).toContain("Customers");
    expect(view.textContent).toContain("Fee 25%");
    expect(one(view, "button").textContent).toBe("Export report");
  });

  it("shows a stat tile's label, value, and optional sub-line", () => {
    const view = render(
      createElement(
        StatTiles,
        { "aria-label": "Totals" },
        createElement(StatTile, { label: "Invoices", value: "8", sub: "8 approved" }),
        createElement(StatTile, { label: "Recovered", value: "0.00" }),
      ),
    );
    const tiles = all<HTMLElement>(view, `.${styles.statTile}`);
    expect(tiles.map((tile) => [...tile.children].map((child) => child.textContent))).toEqual([
      ["Invoices", "8", "8 approved"],
      ["Recovered", "0.00"],
    ]);
    expect(one(view, `.${styles.statTiles}`).getAttribute("aria-label")).toBe("Totals");
  });

  it.each(["info", "success", "warn", "error"] as const)("shows a %s notice with its action", (tone) => {
    const onClick = vi.fn();
    const view = render(
      createElement(
        Notice,
        { tone, title: "Report sent", action: createElement(Button, { variant: "secondary", onClick }, "Open") },
        "Body text",
      ),
    );
    const notice = one<HTMLElement>(view, `[data-tone="${tone}"]`);
    expect(notice.textContent).toBe("Report sentBody textOpen");
    expect(notice.getAttribute("role")).toBeNull();
    act(() => one<HTMLButtonElement>(notice, "button").click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("passes a live role through and leaves the action out when there is none", () => {
    const view = render(createElement(Notice, { tone: "error", role: "alert" }, "Upload failed"));
    const notice = one<HTMLElement>(view, '[data-tone="error"]');
    expect(notice.getAttribute("role")).toBe("alert");
    expect(notice.querySelector("button")).toBeNull();
  });
});

describe("Field type", () => {
  it("defaults a text field to type text", () => {
    const view = render(createElement(Field, { kind: "text", label: "Invoice number", name: "invoice" }));
    expect(one<HTMLInputElement>(view, "input").getAttribute("type")).toBe("text");
  });

  it.each(textTypes.map((type) => [type]))("passes type %s to the input", (type: TextType) => {
    const view = render(createElement(Field, { kind: "text", type, label: "Value", name: "value" }));
    const input = one<HTMLInputElement>(view, "input");
    expect(input.getAttribute("type")).toBe(type);
    expect(input.type).toBe(type);
  });

  it("keeps a type outside the text list as text", () => {
    const view = render(
      createElement(Field, { kind: "text", type: "checkbox" as TextType, label: "Value", name: "value" }),
    );
    expect(one<HTMLInputElement>(view, "input").getAttribute("type")).toBe("text");
  });

  it("still uses checkbox for a checkbox field", () => {
    const view = render(createElement(Field, { kind: "checkbox", label: "Findings only", name: "findings" }));
    expect(one<HTMLInputElement>(view, "input").type).toBe("checkbox");
  });
});
