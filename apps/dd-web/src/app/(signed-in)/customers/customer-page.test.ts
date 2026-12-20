// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FindingsBoard } from "../../../findings-data";
import type { ReviewSql } from "../../../review-data";
import type { WaitingItem } from "../../../waiting-invoices";

/** The export and publish actions record what they were sent. Neither may run without its confirm step. */
const calls = vi.hoisted(() => ({ exported: [] as FormData[], published: [] as FormData[] }));
vi.mock("./export-report", () => ({
  exportReport: async (_previous: unknown, formData: FormData) => {
    calls.exported.push(formData);
    return { message: "", queued: true };
  },
}));
vi.mock("./publish-results", () => ({
  publishResults: async (formData: FormData) => {
    calls.published.push(formData);
  },
}));
vi.mock("./rerun-checks", () => ({ rerunChecks: async () => undefined }));
vi.mock("./unpaid-action", () => ({ saveUnpaidAction: async () => ({ message: "" }) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));

const { CustomerView, RECOVERED_NO_SETTINGS } = await import("./customer-view");
const { ReportFlow, PUBLISH_CONFIRM } = await import("./report-flow");
const { readWaitingInvoices } = await import("../../../waiting-invoices");
const { fileNameOf, readConfirmFields } = await import("../../../intake/body");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CUSTOMER = "1dd5e894-bac7-4ade-8d11-e60da1290c83";

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => {
  calls.exported.length = 0;
  calls.published.length = 0;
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

async function press(view: HTMLElement, label: string): Promise<void> {
  const button = [...view.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === label);
  if (button === undefined) throw new Error(`Missing button ${label}`);
  await act(async () => {
    button.click();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function buttons(view: HTMLElement): string[] {
  return [...view.querySelectorAll("button")].map((button) => button.textContent ?? "");
}

const board: FindingsBoard = {
  ranAt: "2026-12-05T14:00:00Z",
  settingsVersion: 1,
  rows: [],
  approved: 2,
  waiting: 1,
  day0Total: { amount: "3250.00", currency: "USD" },
  day1Total: { amount: "3000.00", currency: "USD" },
  outOfDate: false,
};

const ready = { phase: "ready" as const, reason: null, latest: null };

function view(patch: Partial<Parameters<typeof CustomerView>[0]>): string {
  return renderToStaticMarkup(
    createElement(CustomerView, {
      customer: { id: CUSTOMER, displayName: "Harbor Home Goods", configId: "harbor_home" },
      meta: ["Fee 25%", "settings v1"],
      hasSettings: true,
      checksFailed: null,
      board,
      recovered: [],
      waiting: [],
      exported: ready,
      publication: { state: "ready", reason: null },
      duplicate: null,
      trips: null,
      upload: null,
      refusals: null,
      today: "2026-12-05",
      ...patch,
    }),
  );
}

const waiting: WaitingItem[] = [
  { key: "upload-1", label: "march.pdf", sub: "Customer upload", status: "Uploading", href: null },
  { key: "document-1", label: "staff-scan.pdf", sub: "Not read yet", status: "Being read", href: null },
  { key: "invoice-1", label: "SYN-1009", sub: "Sample Line", status: "Waiting for review", href: "/review/invoice-1" },
];

describe("customer page", () => {
  it("renders with settings: the title, the meta line, Recovered 0.00 and the reports section", () => {
    const html = view({});
    expect(html).toContain("Harbor Home Goods");
    expect(html).toContain("Fee 25% · settings v1");
    expect(html).toContain(">0.00<");
    expect(html).not.toContain(RECOVERED_NO_SETTINGS);
    expect(html).not.toContain("This customer has no settings yet.");
    expect(html).toContain('id="reports"');
    expect(html).toContain('href="#reports"');
  });

  it("renders without settings: Recovered is a dash with a short note, never 0.00", () => {
    const html = view({ hasSettings: false, meta: [] });
    expect(html).toContain("harbor_home");
    expect(html).toContain("This customer has no settings yet.");
    expect(html).toContain(RECOVERED_NO_SETTINGS);
    const recovered = html.slice(html.indexOf(">Recovered<"), html.indexOf(RECOVERED_NO_SETTINGS));
    expect(recovered).toContain("—");
    expect(recovered).not.toContain("0.00");
  });

  it("lists waiting invoices with their status, the invoice linked to its review screen", () => {
    const html = view({ waiting });
    expect(html).toContain("Waiting invoices");
    expect(html).toContain("3 waiting");
    expect(html).toContain("march.pdf");
    expect(html).toContain(">Uploading<");
    expect(html).toContain(">Being read<");
    expect(html).toContain('href="/review/invoice-1">SYN-1009</a>');
    expect(html).toContain(">Waiting for review<");
    expect(view({})).not.toContain("Waiting invoices");
  });
});

describe("waiting invoices reader", () => {
  it("reads queued uploads, unread files, files that need manual entry and unapproved invoices, in that order", async () => {
    const sql: ReviewSql = {
      async query<T extends Record<string, unknown>>(text: string) {
        const rows: Record<string, unknown>[] = text.includes('FROM "PortalUpload"\n')
          ? [
              { id: "u1", file_name: "queued.pdf", created_at: "2026-12-05T14:00:00Z", leased: false },
              { id: "u2", file_name: "claimed.pdf", created_at: "2026-12-05T14:01:00Z", leased: true },
            ]
          : text.includes('FROM "Document" d')
            ? [
                { id: "d1", received_at: "2026-12-05T13:00:00Z", file_name: null },
                { id: "d2", received_at: "2026-12-05T13:30:00Z", file_name: "scan.pdf" },
              ]
            : text.includes('FROM "ProcessingRun"')
              ? [{ document_id: "d2", invoice_id: null, finished_at: "2026-12-05T13:31:00Z", page_records: [{ page: 1, status: "no_text_layer" }] }]
              : [{ id: "i1", invoice_number: "SYN-1009", billing_party: "Sample Line", created_at: "2026-12-05T12:00:00Z" }];
        return { rows: rows as T[] };
      },
    };
    const items = await readWaitingInvoices(sql, CUSTOMER, (iso) => iso.slice(0, 10));
    expect(items.map((item) => [item.label, item.status, item.href])).toEqual([
      ["queued.pdf", "Uploading", null],
      ["claimed.pdf", "Being read", null],
      ["Name not recorded", "Being read", null],
      ["scan.pdf", "Needs manual entry", "/review/manual/d2"],
      ["SYN-1009", "Waiting for review", "/review/i1"],
    ]);
  });
});

describe("uploaded file names", () => {
  it("keeps a staff upload's file name for display only: trimmed, no control characters, capped, and optional", () => {
    const base = { customerId: CUSTOMER, uploadId: CUSTOMER, sha256: "a".repeat(64), byteSize: 10 };
    expect(readConfirmFields({ ...base, fileName: "  march scan.pdf " })).toEqual({ ok: true, value: { ...base, fileName: "march scan.pdf" } });
    expect(readConfirmFields(base)).toEqual({ ok: true, value: base });
    expect(fileNameOf("a\u0000b\nc.pdf")).toBe("abc.pdf");
    expect(fileNameOf("   ")).toBeNull();
    expect(fileNameOf(42)).toBeNull();
    expect(fileNameOf("x".repeat(500))?.length).toBe(200);
  });
});

describe("reports flow", () => {
  it("builds straight away when no report was built from these checks and settings", async () => {
    const page = render(createElement(ReportFlow, { customerId: CUSTOMER, exported: ready, publication: { state: "none", reason: null }, duplicate: null }));
    await press(page, "Build report");
    expect(page.textContent).not.toContain("was already built");
    expect(calls.exported).toHaveLength(1);
    expect(calls.exported[0]?.get("customerId")).toBe(CUSTOMER);
  });

  it("warns before building another report from the same checks and settings, and builds only after Build another", async () => {
    const page = render(
      createElement(ReportFlow, {
        customerId: CUSTOMER,
        exported: { ...ready, latest: { id: "e1", number: "TM-2026-0003" } },
        publication: { state: "ready", reason: null },
        duplicate: { number: "TM-2026-0003", settingsVersion: 2 },
      }),
    );
    expect(page.textContent).not.toContain("was already built");
    await press(page, "Build report");
    expect(page.textContent).toContain("Report TM-2026-0003 was already built from these checks and settings v2.");
    expect(calls.exported).toHaveLength(0);
    await press(page, "Cancel");
    expect(page.textContent).not.toContain("was already built");
    expect(calls.exported).toHaveLength(0);
    await press(page, "Build report");
    await press(page, "Build another");
    expect(calls.exported).toHaveLength(1);
  });

  it("asks before publishing, says the customer will see the report in the portal, and publishes only on Publish now", async () => {
    const page = render(createElement(ReportFlow, { customerId: CUSTOMER, exported: ready, publication: { state: "ready", reason: null }, duplicate: null }));
    expect(page.textContent).not.toContain(PUBLISH_CONFIRM);
    expect(buttons(page)).not.toContain("Publish now");
    await press(page, "Publish to customer");
    expect(page.textContent).toContain(PUBLISH_CONFIRM);
    expect(calls.published).toHaveLength(0);
    await press(page, "Cancel");
    expect(page.textContent).not.toContain(PUBLISH_CONFIRM);
    await press(page, "Publish to customer");
    await press(page, "Publish now");
    expect(calls.published).toHaveLength(1);
    expect(calls.published[0]?.get("customerId")).toBe(CUSTOMER);
  });

  it("keeps a sample report's step 2 sentence in one box, so the link does not break it onto its own line", () => {
    const page = render(createElement(ReportFlow, { customerId: CUSTOMER, exported: ready, publication: { state: "none", reason: null }, duplicate: null, sample: true }));
    const link = page.querySelector('a[href="/samples"]');
    const sentence = link?.parentElement;
    expect(sentence?.textContent?.replace(/\s+/g, " ").trim()).toBe(
      "Share the report with the requester from Sample audits. A sample report can be built until day 16.",
    );
    // The step's text column is a flex column: it must hold that one sentence box and no loose text beside it.
    const column = sentence?.parentElement;
    const parts = [...(column?.childNodes ?? [])].filter((node) => node.nodeType !== 3 || (node.textContent ?? "").trim() !== "");
    expect(parts).toEqual([sentence]);
  });

  it("keeps publish shut when the checks are not ready, and shows Published once done", () => {
    const blocked = render(
      createElement(ReportFlow, { customerId: CUSTOMER, exported: ready, publication: { state: "blocked", reason: "Run checks again." }, duplicate: null }),
    );
    const publish = [...blocked.querySelectorAll("button")].find((button) => button.textContent === "Publish to customer");
    expect(publish?.disabled).toBe(true);
    expect(blocked.textContent).toContain("Run checks again.");
    act(() => root?.unmount());
    const done = render(createElement(ReportFlow, { customerId: CUSTOMER, exported: ready, publication: { state: "published", reason: null }, duplicate: null }));
    expect(buttons(done)).toContain("Published");
    expect(buttons(done)).not.toContain("Publish to customer");
  });
});
