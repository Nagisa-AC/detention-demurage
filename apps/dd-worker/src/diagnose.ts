import { RequestStopped, type RequestGate } from "dd-extract";
import { sha256Hex, type ProcessResult } from "./process.js";

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type DiagnoseDocument = {
  storageKey: string;
  /** S3 VersionId for a sample audit file. Absent or null reads the current object. */
  storageVersion?: string | null;
  sha256: string;
  customerId?: string;
  /** True for a run of a sample audit prospect whose 30 days have passed. Its file is not fetched. */
  expired?: boolean;
};

/**
 * Process one run and write the outcome to `write`.
 * A hash outside the synthetic allowlist is refused before download.
 * A thrown error's message and stack are written here, never to the journal by this function.
 */
export async function diagnoseRun(input: {
  runId: string;
  allow: ReadonlySet<string>;
  acceptsReal?: (customerId: string) => Promise<boolean>;
  load: (runId: string) => Promise<DiagnoseDocument | null>;
  /** False once the run's customer is an expired sample prospect (wall clock). Regular customers are always live. */
  stillLive: (customerId: string) => Promise<boolean>;
  download: (key: string, version: string | null) => Promise<Uint8Array>;
  /** `beforeRequest` must be asked before every model request. */
  process: (pdf: Uint8Array, declaredHash: string, beforeRequest: RequestGate) => Promise<ProcessResult>;
  write: (line: string) => void;
  secrets?: readonly string[];
}): Promise<number> {
  if (!RUN_ID.test(input.runId)) {
    input.write("Run id must be a UUID.");
    return 1;
  }
  const secrets = input.secrets ?? [];
  let document: DiagnoseDocument | null;
  try {
    document = await input.load(input.runId);
  } catch (error) {
    input.write(formatFailure(error, secrets));
    return 1;
  }
  if (document === null) {
    input.write("No run was found.");
    return 1;
  }
  if (document.expired === true) {
    input.write(EXPIRED);
    return 1;
  }
  if (!input.allow.has(document.sha256)) {
    const accepts =
      document.customerId !== undefined && input.acceptsReal !== undefined
        ? await input.acceptsReal(document.customerId)
        : false;
    if (!accepts) {
      input.write("refused not_synthetic");
      return 1;
    }
  }
  // load's expired flag is read once. Day 30 can pass after it, during the download, or between model requests.
  const customerId = document.customerId;
  const live: RequestGate = () => (customerId === undefined ? Promise.resolve(true) : input.stillLive(customerId));
  if (!(await live())) {
    input.write(EXPIRED);
    return 1;
  }
  let pdf: Uint8Array;
  try {
    pdf = await input.download(document.storageKey, document.storageVersion ?? null);
  } catch (error) {
    input.write(formatFailure(error, secrets));
    return 1;
  }
  if (!(await live())) {
    input.write(EXPIRED);
    return 1;
  }
  if (sha256Hex(pdf) !== document.sha256) {
    input.write("refused checksum");
    return 1;
  }
  try {
    const result = await input.process(pdf, document.sha256, live);
    if (result.finish === "failed") {
      input.write("finish failed");
      for (const page of result.pages) {
        if (page.reason !== undefined) input.write(`page ${page.page} ${page.reason}`);
      }
      return 1;
    }
    input.write("diagnose ok");
    return 0;
  } catch (error) {
    if (error instanceof RequestStopped) {
      input.write(EXPIRED);
      return 1;
    }
    input.write(formatFailure(error, secrets));
    return 1;
  }
}

const EXPIRED = "This sample audit has expired. Its files are no longer read.";

/** Message and stack, with the supplied secret values removed. */
export function formatFailure(error: unknown, secrets: readonly string[]): string {
  const text = error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : "Error";
  return redact(text, secrets);
}

function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret === "") continue;
    out = out.split(secret).join("[redacted]");
  }
  return out;
}
