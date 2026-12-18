import { extract, PageLimitError, TempDirError } from "dd-extract";
import { PDFDocument } from "pdf-lib";
import { readModelPages } from "./model.js";
import { describe, expect, it } from "vitest";
import { GroundingError, InferenceGeoError, ModelOutputError, NormalizeError, StitchFailure } from "./errors.js";
import { runOnce } from "./loop.js";
import type { ClaimedRun } from "./queue.js";
import { processDocument, sha256Hex, type ProcessResult } from "./process.js";

function claimedRun(id: string, attempts: number): ClaimedRun {
  return {
    kind: "extract",
    id,
    customerId: "cust",
    documentId: "doc",
    attempts,
    leaseToken: "token",
    storageKey: "documents/cust/file.pdf",
    storageVersion: null,
    sha256: "ab".repeat(32),
    rereadOf: null,
  };
}

const ignoreReport = async (): Promise<"finished" | "retry"> => "finished";
const live = async (): Promise<boolean> => true;

describe("runOnce", () => {
  it("stops before the download when the run's customer is no longer live, with no finish and no retry", async () => {
    const calls: string[] = [];
    const logs: string[] = [];
    const outcome = await runOnce({
      claim: async () => claimedRun("run-expired", 1),
      download: async () => {
        calls.push("download");
        return new Uint8Array([1]);
      },
      process: async () => {
        calls.push("process");
        throw new Error("should not process");
      },
      finish: async () => {
        calls.push("finish");
      },
      report: ignoreReport,
      stillLive: async (customerId) => {
        calls.push(`live ${customerId}`);
        return false;
      },
      log: (line) => logs.push(line),
    });
    expect(outcome).toBe("finished");
    expect(calls).toEqual(["live cust"]);
    expect(logs).toEqual(["run run-expired expired"]);
  });

  it("stops between the download and the model when the customer expires during the download", async () => {
    const calls: string[] = [];
    const logs: string[] = [];
    let live = true;
    const outcome = await runOnce({
      claim: async () => claimedRun("run-late", 1),
      download: async () => {
        calls.push("download");
        live = false;
        return new Uint8Array([1]);
      },
      process: async () => {
        calls.push("process");
        throw new Error("should not process");
      },
      finish: async () => {
        calls.push("finish");
      },
      report: ignoreReport,
      stillLive: async () => {
        calls.push("live");
        return live;
      },
      log: (line) => logs.push(line),
    });
    expect(outcome).toBe("finished");
    expect(calls).toEqual(["live", "download", "live"]);
    expect(logs).toEqual(["run run-late expired"]);
  });

  it("stops before any model request when the customer expires during PDF preprocessing", async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    const pdf = await doc.save();
    const hash = sha256Hex(pdf);
    let alive = true;
    let modelRequests = 0;
    const calls: string[] = [];
    const logs: string[] = [];
    const isLive = async (customerId: string) => customerId === "cust" && alive;
    const outcome = await runOnce({
      claim: async () => ({ ...claimedRun("run-pre", 1), sha256: hash }),
      download: async () => pdf,
      process: (bytes, declaredHash, log, customerId) =>
        processDocument({
          pdf: bytes,
          declaredHash,
          allow: new Set([hash]),
          readPages: async () => {
            calls.push("preprocess");
            alive = false; // day 30 passes while the text layer is read
            return ["Invoice SYN-1"];
          },
          // As main.ts wires it: the gate is the same stillLive, asked before every model request.
          extract: (file, pages) =>
            readModelPages(
              file,
              pages,
              (input, only, outDir, beforeRequest) =>
                extract({
                  pdf: input,
                  outDir,
                  provider: "fake",
                  onlyPages: only,
                  fake: () => {
                    modelRequests += 1;
                    throw new Error("no model request may start");
                  },
                  ...(beforeRequest === undefined ? {} : { beforeRequest }),
                }),
              () => isLive(customerId),
            ),
          log,
        }),
      finish: async () => {
        calls.push("finish");
      },
      report: ignoreReport,
      stillLive: isLive,
      log: (line) => logs.push(line),
    });
    expect(outcome).toBe("finished");
    expect(modelRequests).toBe(0);
    expect(calls).toEqual(["preprocess"]);
    expect(logs).toEqual(["run run-pre expired"]);
  });

  it("asks before the download and before the model, and otherwise runs as before", async () => {
    const calls: string[] = [];
    await runOnce({
      claim: async () => claimedRun("run-live", 1),
      download: async () => {
        calls.push("download");
        return new Uint8Array([1]);
      },
      process: () => {
        calls.push("process");
        return Promise.reject(new Error("boom"));
      },
      finish: async () => {
        calls.push("finish");
      },
      report: ignoreReport,
      stillLive: async () => {
        calls.push("live");
        return true;
      },
      log: () => undefined,
    });
    expect(calls).toEqual(["live", "download", "live", "process", "finish"]);
  });

  it("does not log a filename carried by a failed download", async () => {
    const secret = "marked-secret-filename";
    const logs: string[] = [];
    let finished: (ProcessResult & { permanent: boolean }) | undefined;
    const claimed: ClaimedRun = {
      kind: "extract",
      id: "run-1",
      customerId: "cust",
      documentId: "doc",
      attempts: 1,
      leaseToken: "token",
      storageKey: `documents/cust/${secret}.pdf`,
      storageVersion: null,
      sha256: "ab".repeat(32),
      rereadOf: null,
    };
    const downloadError = new Error(secret);
    downloadError.name = "NoSuchKey";
    Object.assign(downloadError, { $metadata: { httpStatusCode: 404 } });
    const outcome = await runOnce({
      claim: async () => claimed,
      download: async () => Promise.reject(downloadError),
      process: () => Promise.reject(new Error("should not process")),
      finish: async (_claimed, result) => {
        finished = result;
      },
      report: ignoreReport,
      stillLive: live,
      log: (line) => logs.push(line),
    });
    expect(outcome).toBe("finished");
    expect(logs).toEqual(["run run-1 failed download NoSuchKey 404", "run run-1 retry"]);
    expect(logs.join("\n")).not.toContain(secret);
    expect(logs.join("\n")).not.toContain(claimed.customerId);
    expect(logs.join("\n")).not.toContain(claimed.storageKey);
    expect(logs.join("\n")).not.toContain("stack");
    expect(JSON.stringify(finished)).not.toContain(secret);
    expect(finished?.pages[0]?.reason).toBe("download NoSuchKey 404");
    expect(finished?.permanent).toBe(false);
  });

  it("logs a process failure as the stage, name, and code", async () => {
    const secret = "process-secret-message";
    const logs: string[] = [];
    let finished: (ProcessResult & { permanent: boolean }) | undefined;
    const error = new Error(secret);
    Object.assign(error, { code: "ETIMEDOUT" });
    await runOnce({
      claim: async () => claimedRun("run-process", 1),
      download: async () => new Uint8Array([1]),
      process: () => Promise.reject(error),
      finish: async (_claimed, result) => {
        finished = result;
      },
      report: ignoreReport,
      stillLive: live,
      log: (line) => logs.push(line),
    });
    expect(logs).toEqual(["run run-process failed process Error ETIMEDOUT", "run run-process retry"]);
    expect(logs.join("\n")).not.toContain(secret);
    expect(finished?.pages[0]?.reason).toBe("process Error ETIMEDOUT");
    expect(finished?.permanent).toBe(false);
  });

  it("logs our own process failures by name and omits the message", async () => {
    const errors = [
      new ModelOutputError(),
      new InferenceGeoError(),
      new GroundingError(),
      new PageLimitError(),
      new TempDirError(),
      new TempDirError("EROFS"),
      new StitchFailure(),
      new NormalizeError(),
    ];
    for (const error of errors) {
      const logs: string[] = [];
      let reason = "";
      await runOnce({
        claim: async () => claimedRun("typed", 1),
        download: async () => new Uint8Array([1]),
        process: () => Promise.reject(error),
        finish: async (_claimed, result) => {
          reason = result.pages[0]?.reason ?? "";
        },
        report: ignoreReport,
        stillLive: live,
      log: (line) => logs.push(line),
      });
      const code = "code" in error && typeof error.code === "string" ? ` ${error.code}` : "";
      const line = `run typed failed process ${error.name}${code}`;
      expect(logs[0]).toBe(line);
      expect(reason).toBe(`process ${error.name}${code}`);
      expect(logs.join("\n")).not.toContain(error.message);
    }
  });

  it("logs a finish failure as the stage, name, and code", async () => {
    const secret = "finish-secret-message";
    const logs: string[] = [];
    const error = new Error(secret);
    error.name = "DatabaseError";
    Object.assign(error, { code: "28P01" });
    await runOnce({
      claim: async () => claimedRun("run-finish", 1),
      download: async () => new Uint8Array([1]),
      process: async () => ({
        finish: "ok",
        modelCalled: false,
        pages: [],
        modelVersion: null,
        promptVersion: null,
        schemaVersion: null,
      }),
      finish: () => Promise.reject(error),
      report: ignoreReport,
      stillLive: live,
      log: (line) => logs.push(line),
    });
    expect(logs).toEqual(["run run-finish failed finish DatabaseError 28P01"]);
    expect(logs.join("\n")).not.toContain(secret);
  });

  it("finishes a run on the third failure", async () => {
    let permanent = false;
    await runOnce({
      claim: async () => ({
        kind: "extract" as const,
        id: "run-3",
        customerId: "cust",
        documentId: "doc",
        attempts: 3,
        leaseToken: "token",
        storageKey: "documents/cust/file.pdf",
        storageVersion: null,
        sha256: "ab".repeat(32),
        rereadOf: null,
      }),
      download: async () => Promise.reject(new Error("down")),
      process: () => Promise.reject(new Error("no")),
      finish: async (_claimed, result) => {
        permanent = result.permanent;
      },
      report: ignoreReport,
      stillLive: live,
      log: () => undefined,
    });
    expect(permanent).toBe(true);
  });

  it("prefixes a document line with the processing run id", async () => {
    const logs: string[] = [];
    await runOnce({
      claim: async () => ({
        kind: "extract" as const,
        id: "run-9",
        customerId: "cust",
        documentId: "doc",
        attempts: 1,
        leaseToken: "token",
        storageKey: "documents/cust/file.pdf",
        storageVersion: null,
        sha256: "ab".repeat(32),
        rereadOf: null,
      }),
      download: async () => new Uint8Array([1]),
      process: async (_pdf, _hash, log) => {
        log("document read");
        return {
          finish: "ok",
          modelCalled: false,
          pages: [],
          modelVersion: null,
          promptVersion: null,
          schemaVersion: null,
        };
      },
      finish: async () => undefined,
      report: ignoreReport,
      stillLive: live,
      log: (line) => logs.push(line),
    });
    expect(logs).toEqual(["run run-9 document read", "run run-9 finished"]);
  });

  it("finishes a malformed real PDF and still claims the next run", async () => {
    const pdf = new Uint8Array([1, 2, 3, 4]);
    const hash = sha256Hex(pdf);
    const bad = claimedRun("run-bad", 1);
    const next = claimedRun("run-next", 1);
    if (bad.kind !== "extract" || next.kind !== "extract") throw new Error("expected an extract run");
    const claims: ClaimedRun[] = [
      { ...bad, sha256: hash },
      { ...next, sha256: hash },
    ];
    const finished: string[] = [];
    const step = () =>
      runOnce({
        claim: async () => claims.shift() ?? null,
        download: async () => pdf,
        process: (bytes, declaredHash) =>
          processDocument({
            pdf: bytes,
            declaredHash,
            allow: new Set(),
            acceptsReal: true,
            inspect: async () => ({ kind: "malformed" }),
            readPages: async () => {
              throw new Error("should not read");
            },
            extract: () => Promise.reject(new Error("model called")),
          }),
        finish: async (claimed) => {
          finished.push(claimed.id);
        },
        report: ignoreReport,
        stillLive: live,
        log: () => undefined,
      });
    expect(await step()).toBe("finished");
    expect(await step()).toBe("finished");
    expect(finished).toEqual(["run-bad", "run-next"]);
    expect(claims).toEqual([]);
  });
});
