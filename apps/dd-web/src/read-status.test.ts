// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MAX_READ_TRIES, readStatus, type ReadFailure, type ReadRun } from "./read-status";
import type { SampleDetail } from "./samples";

const clicks = vi.hoisted(() => ({ sent: [] as FormData[], release: () => {} }));
vi.mock("./app/(signed-in)/reads/read-again-action", () => ({
  readAgainAction: async (_previous: unknown, formData: FormData) => {
    clicks.sent.push(formData);
    await new Promise<void>((resolve) => (clicks.release = resolve));
    return { ok: true, message: "Queued. The file will be read again." };
  },
}));
const { ReadFailureDetail } = await import("./app/(signed-in)/reads/read-failure");
const { BLOCKS_REPORTS, TRIES_USED } = await import("./app/(signed-in)/reads/read-text");
const { QueueView } = await import("./app/(signed-in)/review/queue-view");
const { ManualClosed } = await import("./app/(signed-in)/review/manual/manual-closed");
const { SampleDetailView } = await import("./app/(signed-in)/samples/samples-view");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CUSTOMER = { customerId: "11111111-1111-4111-8111-111111111111", documentId: "33333333-3333-4333-8333-333333333333", prospect: false };
const RUN = "22222222-2222-4222-8222-222222222222";

function run(patch: Partial<ReadRun> = {}): ReadRun {
  return {
    id: RUN, finishedAt: "2026-12-21T15:00:00.000Z", attempts: 3, leased: false, stopped: false, pageRecords: [], manualPages: null, stamp: "stamp-1", ...patch,
  };
}

function failedWith(reason: string, patch: Partial<ReadRun> = {}, prospect = false): ReadFailure {
  const status = readStatus({ ...CUSTOMER, prospect }, [run({ pageRecords: [{ page: 1, status: "failed", reason, ungrounded: [] }], ...patch })]);
  if (status.kind !== "failed") throw new Error(status.kind);
  return status.failure;
}

describe("read status", () => {
  it("is Being read while a try is left, and counts only the tries that failed", () => {
    const open = { finishedAt: null };
    expect(readStatus(CUSTOMER, [])).toEqual({ kind: "reading", failedTries: 0 });
    expect(readStatus(CUSTOMER, [run({ ...open, attempts: 0 })])).toEqual({ kind: "reading", failedTries: 0 });
    expect(readStatus(CUSTOMER, [run({ ...open, attempts: 1, leased: true })])).toEqual({ kind: "reading", failedTries: 0 });
    const pageRecords = [{ page: 1, status: "failed", reason: "download Error 503", ungrounded: [] }];
    expect(readStatus(CUSTOMER, [run({ ...open, attempts: 1, pageRecords })])).toEqual({ kind: "reading", failedTries: 1 });
    expect(readStatus(CUSTOMER, [run({ ...open, attempts: 3, leased: true, pageRecords })])).toEqual({ kind: "reading", failedTries: 2 });
  });

  it("never shows a finished read with no invoice as Being read, whatever the worker stored", () => {
    const cases = [
      ["download Error 503", "The file could not be fetched from storage."],
      ["process ModelOutputError", "The read did not produce a usable invoice."],
      ["process StitchFailure", "The read did not produce a usable invoice."],
      ["APIConnectionError", "The read stopped with an error."],
      ["reread_refused", "The read stopped with an error."],
    ] as const;
    for (const [code, reason] of cases) {
      const failure = failedWith(code);
      expect(failure).toMatchObject({ reason, retry: true, exhausted: true, runId: RUN });
      expect(JSON.stringify(failure)).not.toContain(code);
    }
    for (const pageRecords of [null, [], {}, [{ page: 1, status: "ok" }]]) {
      expect(readStatus(CUSTOMER, [run({ pageRecords })])).toMatchObject({ kind: "failed", failure: { reason: "The read finished without an invoice.", retry: true } });
    }
  });

  it("says the tries were used only when all of them were", () => {
    expect(MAX_READ_TRIES).toBe(3);
    expect(failedWith("process StitchFailure", { attempts: 1 }).exhausted).toBe(false);
    expect(failedWith("process StitchFailure", { attempts: 3 }).exhausted).toBe(true);
    expect(failedWith("page_set", { attempts: 1 }).exhausted).toBe(false);
    // The file itself is the problem, so the page says that, not how often it was tried.
    expect(failedWith("encrypted", { attempts: 3 }).exhausted).toBe(false);
  });

  it("keeps the existing refusal labels and says what to do, with no Read again when the file is the problem", () => {
    const labels = [
      ["too_large", "This PDF is over 25 MB."],
      ["too_many_pages", "This PDF has more than 30 pages."],
      ["process PageLimitError", "This PDF has more than 30 pages."],
      ["encrypted", "This PDF is encrypted or password-protected."],
      ["malformed", "This PDF could not be read."],
      ["identity_conflict", "More than one invoice."],
    ] as const;
    for (const [code, reason] of labels) {
      const failure = failedWith(code, { attempts: 1 });
      expect(failure).toMatchObject({ reason, retry: false });
      expect(failure.next).toContain("does not clear this file");
      expect(failedWith(code, { attempts: 1 }, true).next).toBe(
        "A sample audit can't take a new copy of a file. Mark it replaced by another file from the same request, or close it as not audited.",
      );
    }
    expect(failedWith("not_synthetic")).toMatchObject({ reason: "Only a synthetic sample is accepted.", retry: true });
    expect(failedWith("checksum")).toMatchObject({ reason: "The file did not match its checksum.", retry: true });
    const pages = readStatus(CUSTOMER, [
      run({ pageRecords: [{ page: 1, status: "failed", reason: "page_set", ungrounded: [], missing: [], duplicate: [1], out_of_range: [] }] }),
    ]);
    expect(pages).toMatchObject({ kind: "failed", failure: { reason: "The page set was refused.", note: "Duplicate pages: 1." } });
  });

  it("is failed when the worker stopped on its last try, even with page records from an earlier one", () => {
    const pageRecords = [{ page: 1, status: "no_text_layer", ungrounded: [] }];
    expect(readStatus(CUSTOMER, [run({ finishedAt: null, leased: true, stopped: true, pageRecords })])).toMatchObject({
      kind: "failed",
      failure: { reason: "The worker stopped during its last try.", exhausted: true, retry: true },
    });
  });

  it("keeps a page with no text layer for manual entry, with its page count only when the records qualify", () => {
    const pageRecords = [{ page: 1, status: "failed", reason: "APIError 500" }, { page: 2, status: "no_text_layer" }];
    expect(readStatus(CUSTOMER, [run({ pageRecords, manualPages: [1, 2] })])).toEqual({ kind: "manual", pageCount: 2 });
    expect(readStatus(CUSTOMER, [run({ pageRecords })])).toEqual({ kind: "manual", pageCount: null });
  });

  it("goes by the run that is still open, then by the last one to finish", () => {
    const old = run({ id: "old", finishedAt: "2026-12-20T10:00:00.000Z", pageRecords: [{ page: 1, status: "failed", reason: "encrypted" }] });
    const later = run({ id: "later", finishedAt: "2026-12-21T10:00:00.000Z" });
    expect(readStatus(CUSTOMER, [old, later])).toMatchObject({ failure: { runId: "later" } });
    expect(readStatus(CUSTOMER, [later, old])).toMatchObject({ failure: { runId: "later" } });
    expect(readStatus(CUSTOMER, [later, run({ finishedAt: null, attempts: 0 })])).toEqual({ kind: "reading", failedTries: 0 });
  });
});

describe("a failed read on the staff pages", () => {
  const failure = failedWith("download Error 503");
  const stopped = failedWith("encrypted", { attempts: 1 });
  const blocks = BLOCKS_REPORTS.replace("'", "&#x27;");
  const text = (value: ReadFailure, open = true) => renderToStaticMarkup(createElement(ReadFailureDetail, { failure: value, open }));

  it("shows the reason, the next step, the run id and that it blocks reports", () => {
    const html = text(failure);
    for (const part of [failure.reason, TRIES_USED, failure.next, blocks, RUN, "Read again</button>"]) expect(html).toContain(part);
    const password = text(stopped);
    for (const part of [stopped.reason, blocks, RUN]) expect(password).toContain(part);
    expect(password).not.toContain(TRIES_USED);
    expect(password).not.toContain("</button>");
  });

  it("has its own tab in the review queue, apart from scans that need typing", () => {
    const html = renderToStaticMarkup(
      createElement(QueueView, {
        waiting: [],
        manual: [{ id: "scan", customer: "Harbor Home Goods", received: "Dec 21, 2026", fileName: "scan.pdf", href: "/review/manual/scan" }],
        failed: [{ id: "bad", customer: "Harbor Home Goods", received: "Dec 21, 2026", fileName: "bad.pdf", failure }],
        approved: [],
      }),
    );
    const panels = html.split('role="tabpanel"');
    expect(panels[2]).toContain("scan.pdf");
    expect(panels[2]).not.toContain("bad.pdf");
    expect(panels[3]).toContain("bad.pdf");
    expect(panels[3]).toContain(blocks);
  });

  it("explains a file that is not waiting for manual entry", () => {
    const closed = (status: Parameters<typeof ManualClosed>[0]["status"]) => renderToStaticMarkup(createElement(ManualClosed, { fileName: "a.pdf", status }));
    expect(closed(null)).toContain("It already has an invoice.");
    expect(closed({ kind: "reading", failedTries: 0 })).toContain("It is still being read.");
    const failed = closed({ kind: "failed", failure });
    expect(failed).toContain("could not be read");
    expect(failed).toContain(blocks);
    expect(failed).not.toContain("still being read");
  });

  it("shows an accepted sample file's read, not only its intake", () => {
    const shown = (status: SampleDetail["files"][number]["status"], stage: SampleDetail["stage"] = "processing") =>
      renderToStaticMarkup(createElement(SampleDetailView, { detail: sample(status, stage), now: new Date("2026-12-21T15:00:00Z") }));
    expect(shown(undefined)).toContain("Read into review");
    expect(shown({ kind: "reading", failedTries: 0 })).toContain("Being read");
    expect(shown({ kind: "manual", pageCount: 2 })).toContain("Needs manual entry");
    const failed = shown({ kind: "failed", failure });
    expect(failed).toContain("Could not be read");
    expect(failed).toContain(blocks);
    expect(failed).not.toContain("Read into review");
    // Once the sample expired the server loads no read status. Even if one were given, nothing read is shown.
    expect(shown(undefined, "expired")).toContain("Not shown: the sample expired");
    const expired = shown({ kind: "failed", failure: { ...failure, conflicts: [{ field: "invoice_number", page: 2, text: "SYN-2" }] } }, "expired");
    expect(expired).toContain("Not shown: the sample expired");
    for (const part of [failure.reason, blocks, "Read again", RUN, "SYN-2"]) expect(expired).not.toContain(part);
    expect(shown({ kind: "reading", failedTries: 0 }, "expired")).toContain("Not shown: the sample expired");
  });

  it("sends one retry for a double-click and names the run and version the page showed", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    act(() => root.render(createElement(ReadFailureDetail, { failure })));
    const button = host.querySelector("button");
    await act(async () => button?.click());
    expect(button?.disabled).toBe(true);
    await act(async () => button?.click());
    expect(clicks.sent).toHaveLength(1);
    expect(Object.fromEntries(clicks.sent[0] ?? [])).toMatchObject({ customerId: CUSTOMER.customerId, runId: RUN, stamp: "stamp-1" });
    await act(async () => clicks.release());
    expect(host.textContent).toContain("Queued. The file will be read again.");
    act(() => root.unmount());
    host.remove();
  });
});

function sample(status: SampleDetail["files"][number]["status"], stage: SampleDetail["stage"]): SampleDetail {
  return {
    id: "33333333-3333-4333-8333-333333333333", company: "Acme Imports", contactName: "Lee", email: "lee@acme-imports.example", receivedAt: "2026-12-20T15:00:00Z",
    filesPassed: 1, filesRejected: 0, notifyStatus: "sent", stage, customerId: CUSTOMER.customerId, filesDeletedAt: null, detailsDeletedAt: null, statementVersion: "v1",
    files: [{ id: "f1", position: 1, fileName: "a.pdf", byteSize: 10, check: "passed", checkReason: null, read: "accepted", readReason: null, ...(status === undefined ? {} : { status }) }],
    decision: { decision: "accepted", reason: null, note: null, noteDeleted: false, by: "Ada", at: "2026-12-20T16:00:00Z" },
    report: null, conversions: [], deadlines: null, matches: { personalEmail: false, domain: null, submissions: [], customers: [], seen: "a".repeat(64) },
  };
}
