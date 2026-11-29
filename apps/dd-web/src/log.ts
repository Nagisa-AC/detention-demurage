type LogFn = (line: string) => void;

let write: LogFn = (line) => {
  console.info(line);
};

/** Test seam. Production logs with console.info. */
export function setLog(fn: LogFn): void {
  write = fn;
}

/** Route and whether a session was present. Nothing else. */
export function logRequest(path: string, sessionPresent: boolean): void {
  write(`path ${path} session ${sessionPresent ? "yes" : "no"}`);
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * An allocation that failed after approval. Ids and the error class only.
 * The message can carry invoice text, so it stays out of the log.
 */
export function logAllocateFailure(invoiceId: string, customerId: string | null, error: unknown): void {
  write(`allocate invoice ${idOrUnknown(invoiceId)} customer ${idOrUnknown(customerId)} error ${errorClass(error)}`);
}

/** An evidence object already at the key has a different checksum. Ids only. */
export function logEvidenceChecksum(customerId: string, uploadId: string): void {
  write(`evidence customer ${idOrUnknown(customerId)} upload ${idOrUnknown(uploadId)} checksum mismatch`);
}

function idOrUnknown(value: string | null): string {
  return value !== null && ID.test(value) ? value : "unknown";
}

function errorClass(error: unknown): string {
  const name = error instanceof Error ? error.constructor.name : "";
  return /^[A-Za-z][A-Za-z0-9_]*$/.test(name) ? name : "Error";
}
