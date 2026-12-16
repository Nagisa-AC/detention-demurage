import { inPool } from "./upload-pool";
import { SAMPLE_REFUSED, SAMPLE_STATEMENT, SAMPLE_STILL_CHECKING, SAMPLE_TRAP_FIELD } from "./sample-text";

/** The browser's side of one sample audit: open, upload, finalize. No React and no DOM, so it can be tested whole. */

export type SampleProgress = { state: "waiting" | "uploading" | "sent" | "failed"; percent: number };
export type SampleSendResult = { status: string; files: { id: string; name: string; accepted: boolean; message: string | null }[] };
export type SampleSendFile<F> = { rowKey: string; name: string; size: number; type: string; file: F };
export type SampleSendForm = { email: string; name: string; company: string; trap: string };
export type SampleSendOutcome =
  | { kind: "done"; result: SampleSendResult; email: string }
  /** contact: show the email and booking fallback. resume: the next click carries on with the same submission. */
  | { kind: "error"; message: string; contact: boolean; resume: boolean };

export type SampleSendIo<F> = {
  post(url: string, body: unknown): Promise<Response>;
  upload(post: { url: string; fields: Record<string, string> }, file: F, onPercent: (percent: number) => void): Promise<boolean>;
  wait(ms: number): Promise<void>;
  onProgress(rowKey: string, progress: SampleProgress): void;
  /** A line to show while a click is still working, or null to clear it. */
  onNote(note: string | null): void;
};

/**
 * The waits before each finalize try after the first. The server lets a new request take over a
 * finalization whose lease is 2 minutes old, so one click keeps asking for a little over 2 minutes:
 * long enough to outlast a request that died holding the lease.
 */
export const FINALIZE_WAITS_MS = [2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 35_000] as const;

type Pending<F> = {
  key: { submissionId: string; token: string };
  email: string;
  items: { rowKey: string; id: string | undefined; file: F; sent: boolean }[];
};

/**
 * One sender per page. After the server opens a submission, its id and token stay here, in memory, until the
 * submission is finished or the server says it is gone. They are never stored and never put in a URL.
 * If uploading or checking is interrupted, the next send() carries on with the same submission: it sends
 * only the files that did not arrive and asks for the check again. It never opens a second submission, so
 * the sender is not counted twice against the daily limits and gets one confirmation.
 */
export function sampleSender<F>(io: SampleSendIo<F>) {
  let pending: Pending<F> | null = null;

  async function open(form: SampleSendForm, files: SampleSendFile<F>[]): Promise<SampleSendOutcome | null> {
    const response = await io
      .post("/api/sample-audit", {
        email: form.email,
        name: form.name,
        company: form.company,
        statement: SAMPLE_STATEMENT.version,
        [SAMPLE_TRAP_FIELD]: form.trap,
        files: files.map((file) => ({ name: file.name, size: file.size, type: file.type })),
      })
      .catch(() => null);
    if (response === null) return { kind: "error", message: SAMPLE_REFUSED.retry, contact: false, resume: false };
    if (!response.ok) {
      return { kind: "error", message: await errorOf(response), contact: response.status === 429 || response.status === 503, resume: false };
    }
    const opened = (await response.json()) as { submissionId: string; token: string; files: { id: string }[] };
    pending = {
      key: { submissionId: opened.submissionId, token: opened.token },
      email: form.email,
      items: files.map((file, index) => ({ rowKey: file.rowKey, id: opened.files[index]?.id, file: file.file, sent: false })),
    };
    for (const file of files) io.onProgress(file.rowKey, { state: "waiting", percent: 0 });
    return null;
  }

  async function upload(current: Pending<F>): Promise<void> {
    await inPool(
      3,
      current.items.filter((item) => !item.sent),
      async (item) => {
        const id = item.id;
        if (id === undefined) return io.onProgress(item.rowKey, { state: "failed", percent: 0 });
        // Two tries per file. Each asks for a fresh signature, so the five-minute window starts when the file does.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          io.onProgress(item.rowKey, { state: "uploading", percent: 0 });
          const signed = await io.post("/api/sample-audit/sign", { ...current.key, fileId: id }).catch(() => null);
          if (signed === null) continue;
          // Checking has started or the file used its three signatures. Asking again changes nothing.
          if (signed.status === 409 || signed.status === 429) break;
          if (!signed.ok) continue;
          const { post } = (await signed.json()) as { post: { url: string; fields: Record<string, string> } };
          if (await io.upload(post, item.file, (percent) => io.onProgress(item.rowKey, { state: "uploading", percent }))) {
            item.sent = true;
            return io.onProgress(item.rowKey, { state: "sent", percent: 100 });
          }
        }
        io.onProgress(item.rowKey, { state: "failed", percent: 0 });
      },
    );
  }

  /** Asks the server to check the files. A busy or interrupted check is asked again for a little over 2 minutes. */
  async function finalize(current: Pending<F>): Promise<SampleSendOutcome> {
    for (let attempt = 0; attempt <= FINALIZE_WAITS_MS.length; attempt += 1) {
      if (attempt > 0) {
        io.onNote(SAMPLE_STILL_CHECKING);
        await io.wait(FINALIZE_WAITS_MS[attempt - 1] ?? 0);
      }
      const response = await io.post("/api/sample-audit/finalize", current.key).catch(() => null);
      if (response === null) continue;
      if (response.ok) {
        pending = null;
        return { kind: "done", result: (await response.json()) as SampleSendResult, email: current.email };
      }
      // 400, 404 and 410: the server does not know this submission or it is over. Only a new one can work.
      if (response.status === 400 || response.status === 404 || response.status === 410) {
        pending = null;
        return { kind: "error", message: await errorOf(response), contact: false, resume: false };
      }
      // 409 (another request is checking) and 503 or any other server error (the check was interrupted): ask again.
    }
    return { kind: "error", message: SAMPLE_REFUSED.resume, contact: false, resume: true };
  }

  return {
    /** True while a submission is open on the server and not finished. The form is locked and the button resumes. */
    resuming: () => pending !== null,
    /** `form` and `files` are read only when no submission is open. A resumed send uses what was opened. */
    async send(form: SampleSendForm, files: SampleSendFile<F>[]): Promise<SampleSendOutcome> {
      try {
        if (pending === null) {
          const refused = await open(form, files);
          if (refused !== null) return refused;
        }
        const current = pending;
        if (current === null) return { kind: "error", message: SAMPLE_REFUSED.retry, contact: false, resume: false };
        await upload(current);
        return await finalize(current);
      } catch {
        return { kind: "error", message: pending === null ? SAMPLE_REFUSED.retry : SAMPLE_REFUSED.resume, contact: false, resume: pending !== null };
      } finally {
        io.onNote(null);
      }
    },
  };
}

async function errorOf(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    return typeof body.error === "string" ? body.error : SAMPLE_REFUSED.retry;
  } catch {
    return SAMPLE_REFUSED.retry;
  }
}
