// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

const { CHECK_LIST, UploadForm } = await import("./upload-form");
const { REMOVE_BODY, RemoveUpload } = await import("./upload-remove");
const { addPicked, formatSize, pickedSummary } = await import("./upload-batch");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const UPLOAD = "33333333-3333-4333-8333-333333333333";

let root: Root | null = null;
let host: HTMLElement | null = null;
let fetchMock: ReturnType<typeof vi.fn>;
let xhrSends: number;

beforeEach(() => {
  refresh.mockReset();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  xhrSends = 0;
  // Any S3 POST counts as sent. It answers 204, as S3 does.
  class FakeXhr {
    upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
    status = 0;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    open() {}
    send() {
      xhrSends += 1;
      this.status = 204;
      queueMicrotask(() => this.onload?.());
    }
  }
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
});

function render(node: Parameters<Root["render"]>[0]): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(node));
  return host;
}

function pdf(name: string, bytes = 1500): File {
  return new File([`%PDF-1.7 ${"x".repeat(Math.max(0, bytes - 9))}`], name, { type: "application/pdf" });
}

function drop(view: HTMLElement, files: File[]): void {
  const zone = view.querySelector("input[type=file]")?.closest("div");
  if (!zone) throw new Error("no drop zone");
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { files } });
  act(() => {
    zone.dispatchEvent(event);
  });
}

function buttonNamed(view: ParentNode, name: string | RegExp): HTMLButtonElement {
  const found = Array.from(view.querySelectorAll("button")).find((button) =>
    typeof name === "string" ? (button.getAttribute("aria-label") ?? button.textContent) === name : name.test(button.textContent ?? ""),
  );
  if (!found) throw new Error(`no button ${String(name)}`);
  return found;
}

const rowsText = (view: HTMLElement) => Array.from(view.querySelectorAll("tbody tr")).map((row) => row.textContent?.replace(/\s+/g, " ").trim());

describe("This upload, before anything is sent", () => {
  it("lists dropped files as Ready, refuses a non-PDF at once, and sends nothing", () => {
    const view = render(createElement(UploadForm));
    drop(view, [pdf("SL-88407.pdf"), pdf("RT-7790.pdf"), pdf("CB-12093-november.pdf"), new File(["png"], "photo.png", { type: "image/png" })]);
    expect(rowsText(view)).toEqual([
      "PDFSL-88407.pdfReadyRemove",
      "PDFRT-7790.pdfReadyRemove",
      "PDFCB-12093-november.pdfReadyRemove",
      "photo.pngOnly PDF files can be uploaded. Not included.",
    ]);
    expect(view.textContent).toContain(CHECK_LIST);
    expect(view.querySelector(".upload-count")?.textContent).toBe("3 invoices · 4 KB");
    expect(buttonNamed(view, /^Upload/).textContent).toBe("Upload 3 invoices");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(xhrSends).toBe(0);
  });

  it("removes a Ready file before upload, updates the count, and uploads only what is left when the button is clicked", async () => {
    fetchMock.mockImplementation(async (url: string, init: { body: string }) => {
      if (url === "/api/uploads") {
        const files = (JSON.parse(init.body) as { files: { name: string }[] }).files;
        return Response.json({
          files: files.map((file, index) => ({ name: file.name, ok: true, uploadId: UPLOAD.replace(/3$/, String(index)), post: { url: "https://s3.test/", fields: {} } })),
        });
      }
      return Response.json({ status: "Received" });
    });
    const view = render(createElement(UploadForm));
    drop(view, [pdf("SL-88407.pdf"), pdf("RT-7790.pdf"), pdf("CB-12093-november.pdf")]);
    act(() => buttonNamed(view, "Remove RT-7790.pdf").click());
    expect(buttonNamed(view, /^Upload/).textContent).toBe("Upload 2 invoices");
    expect(view.querySelector(".upload-count")?.textContent).toBe("2 invoices · 3 KB");
    expect(fetchMock).not.toHaveBeenCalled();

    await act(async () => {
      buttonNamed(view, /^Upload/).click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const sign = fetchMock.mock.calls.find(([url]) => url === "/api/uploads");
    expect((JSON.parse((sign?.[1] as { body: string }).body) as { files: { name: string }[] }).files.map((file) => file.name)).toEqual([
      "SL-88407.pdf",
      "CB-12093-november.pdf",
    ]);
    expect(xhrSends).toBe(2);
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/uploads/confirm")).toHaveLength(2);
    expect(rowsText(view)).toEqual(["PDFSL-88407.pdfReceived", "PDFCB-12093-november.pdfReceived"]);
    expect(view.textContent).not.toContain(CHECK_LIST);
  });

  it("keeps a 21st file out of the count, and Clear empties the list without sending", () => {
    const view = render(createElement(UploadForm));
    drop(
      view,
      Array.from({ length: 21 }, (_, i) => pdf(`${i + 1}.pdf`)),
    );
    expect(buttonNamed(view, /^Upload/).textContent).toBe("Upload 20 invoices");
    expect(rowsText(view).at(-1)).toBe("PDF21.pdfUpload up to 20 files at a time. Not included.");
    act(() => buttonNamed(view, "Clear").click());
    expect(view.querySelector("tbody")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(xhrSends).toBe(0);
  });

  it("counts only Ready files across drops, and sizes the total", () => {
    const first = addPicked([], [{ name: "a.pdf", size: 1024 * 1024, type: "application/pdf" }], (i) => `a${i}`);
    const second = addPicked(first, [{ name: "b.pdf", size: 3 * 1024 * 1024 + 200 * 1024, type: "" }, { name: "c.txt", size: 9, type: "text/plain" }], (i) => `b${i}`);
    expect(pickedSummary(second)).toEqual({ count: 2, bytes: 4 * 1024 * 1024 + 200 * 1024 });
    expect(formatSize(pickedSummary(second).bytes)).toBe("4.2 MB");
  });
});

describe("Remove in Your uploads", () => {
  it("asks first, sends nothing on Keep it, and posts only the upload id on Remove", async () => {
    fetchMock.mockResolvedValue(Response.json({ status: "Removed" }));
    const view = render(createElement(RemoveUpload, { uploadId: UPLOAD, name: "SL-88407.pdf" }));
    act(() => buttonNamed(view, "Remove SL-88407.pdf").click());
    const dialog = view.querySelector("dialog");
    expect(dialog?.hasAttribute("open")).toBe(true);
    expect(dialog?.querySelector("h2")?.textContent).toBe("Remove SL-88407.pdf?");
    expect(dialog?.textContent).toContain(REMOVE_BODY);
    act(() => buttonNamed(view, "Keep it").click());
    expect(dialog?.hasAttribute("open")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    act(() => buttonNamed(view, "Remove SL-88407.pdf").click());
    await act(async () => {
      buttonNamed(dialog as HTMLElement, "Remove").click();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/uploads/remove");
    expect(JSON.parse((fetchMock.mock.calls[0]?.[1] as { body: string }).body)).toEqual({ uploadId: UPLOAD });
    expect(dialog?.hasAttribute("open")).toBe(false);
    expect(refresh).toHaveBeenCalled();
  });

  it("shows the email-us sentence and refreshes when the file was claimed meanwhile", async () => {
    const started = "We've started reading this file, so it can't be removed here. Email us and we'll remove it.";
    fetchMock.mockResolvedValue(Response.json({ error: started }, { status: 409 }));
    const view = render(createElement(RemoveUpload, { uploadId: UPLOAD, name: "SL-88407.pdf" }));
    act(() => buttonNamed(view, "Remove SL-88407.pdf").click());
    const dialog = view.querySelector("dialog") as HTMLElement;
    await act(async () => {
      buttonNamed(dialog, "Remove").click();
    });
    expect(dialog.querySelector("[role=alert]")?.textContent).toBe(started);
    expect(refresh).toHaveBeenCalled();
  });
});
