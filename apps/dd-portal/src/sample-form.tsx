"use client";

import { useRef, useState, type FormEvent } from "react";
import { Button, Checkbox, DropZone, Field, Notice, StatusPill } from "ui";
import { addSamplePicks, sendLabel, type SamplePick } from "./sample-pick";
import { SAMPLE_CLOCK, SAMPLE_FEWER, SAMPLE_REFUSED, SAMPLE_RETENTION, SAMPLE_STATEMENT, SAMPLE_TRAP_FIELD } from "./sample-text";
import { formatSize } from "./upload-batch";
import { postToS3 } from "./upload-form";
import { inPool } from "./upload-pool";

type Progress = { state: "waiting" | "uploading" | "sent" | "failed"; percent: number };
type Opened = { submissionId: string; token: string; files: { id: string; name: string }[] };
type Result = { status: string; files: { id: string; name: string; accepted: boolean; message: string | null }[] };
type Done = { result: Result; email: string };

const FINALIZE_TRIES = 6;

/**
 * The public sample audit form. Nothing leaves the browser until Send. Then: open the submission, and for
 * each file ask for one signed POST and send the file straight to S3, then ask the server to check them all.
 * The token from the open call lives in this component's memory only. It is never put in a URL or stored.
 */
export function SampleForm() {
  const [picks, setPicks] = useState<SamplePick[]>([]);
  const [progress, setProgress] = useState<Record<string, Progress>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Done | null>(null);
  const files = useRef(new Map<string, File>());
  const counter = useRef(0);
  const ready = picks.filter((row) => row.problem === null);

  function pick(chosen: File[]) {
    setError(null);
    const batch = (counter.current += 1);
    const next = addSamplePicks(picks, chosen, (index) => `${batch}-${index}`);
    next.slice(picks.length).forEach((row, index) => {
      const file = chosen[index];
      if (row.problem === null && file !== undefined) files.current.set(row.key, file);
    });
    setPicks(next);
  }

  function remove(key: string) {
    files.current.delete(key);
    setPicks((all) => all.filter((row) => row.key !== key));
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const value = (name: string) => String(form.get(name) ?? "").trim();
    const email = value("email");
    if (email === "" || value("name") === "" || value("company") === "") return setError(SAMPLE_REFUSED.fields);
    if (form.get("statement") === null) return setError(SAMPLE_REFUSED.statement);
    if (ready.length === 0) return setError(SAMPLE_REFUSED.noFiles);
    setError(null);
    setBusy(true);
    try {
      const sending = ready.map((row) => ({ row, file: files.current.get(row.key) }));
      const opened = await postJson("/api/sample-audit", {
        email,
        name: value("name"),
        company: value("company"),
        statement: SAMPLE_STATEMENT.version,
        [SAMPLE_TRAP_FIELD]: value(SAMPLE_TRAP_FIELD),
        files: sending.map(({ row, file }) => ({ name: row.name, size: file?.size ?? row.size, type: file?.type ?? "" })),
      });
      if (!opened.ok) return setError(await errorOf(opened));
      const submission = (await opened.json()) as Opened;
      const key = { submissionId: submission.submissionId, token: submission.token };
      const mark = (rowKey: string, change: Progress) => setProgress((all) => ({ ...all, [rowKey]: change }));
      setProgress(Object.fromEntries(sending.map(({ row }) => [row.key, { state: "waiting", percent: 0 }])));

      await inPool(3, sending.map((item, index) => ({ ...item, id: submission.files[index]?.id })), async ({ row, file, id }) => {
        if (file === undefined || id === undefined) return mark(row.key, { state: "failed", percent: 0 });
        // Two tries per file. Each asks for a fresh signature, so the five-minute window starts when the file does.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          mark(row.key, { state: "uploading", percent: 0 });
          const signed = await postJson("/api/sample-audit/sign", { ...key, fileId: id }).catch(() => null);
          if (signed === null || !signed.ok) continue;
          const { post } = (await signed.json()) as { post: { url: string; fields: Record<string, string> } };
          if (await postToS3(post, file, (percent) => mark(row.key, { state: "uploading", percent }))) {
            return mark(row.key, { state: "sent", percent: 100 });
          }
        }
        mark(row.key, { state: "failed", percent: 0 });
      });

      const result = await finalize(key);
      if (typeof result === "string") return setError(result);
      files.current.clear();
      setDone({ result, email });
    } catch {
      setError(SAMPLE_REFUSED.retry);
    } finally {
      setBusy(false);
    }
  }

  if (done !== null) return <SampleDone done={done} />;

  return (
    <form className="sample-card" onSubmit={(event) => void send(event)} noValidate aria-label="Free sample audit">
      <DropZone
        title="Drop demurrage and detention invoices here"
        hint="PDFs, any carrier · up to 25 MB each"
        chooseLabel="choose files"
        accept="application/pdf,.pdf"
        disabled={busy}
        onFiles={pick}
      />
      <p className="sample-note">{SAMPLE_FEWER}</p>
      {picks.length === 0 ? null : (
        <ul className="sample-files" aria-label="Files" aria-live="polite">
          {picks.map((row) => (
            <li key={row.key}>
              <span className="sample-file-name">{row.name}</span>
              {row.problem === null ? (
                <>
                  <span className="sample-file-size">{formatSize(row.size)}</span>
                  <FileStatus progress={progress[row.key]} />
                  {busy ? null : (
                    <button type="button" className="link-button" onClick={() => remove(row.key)} aria-label={`Remove ${row.name}`}>
                      Remove
                    </button>
                  )}
                </>
              ) : (
                <>
                  <span className="sample-file-problem">{row.problem} Not included.</span>
                  {busy ? null : (
                    <button type="button" className="link-button" onClick={() => remove(row.key)} aria-label={`Remove ${row.name}`}>
                      Remove
                    </button>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="sample-fields">
        <Field kind="text" type="email" name="email" label="Work email" autoComplete="email" maxLength={254} required disabled={busy} />
        <Field kind="text" name="name" label="Your name" autoComplete="name" maxLength={100} required disabled={busy} />
        <Field kind="text" name="company" label="Company" autoComplete="organization" maxLength={150} required disabled={busy} />
      </div>
      {/* Not for people: hidden from sight, the tab order and screen readers. A filled value marks a bot. */}
      <div className="sample-trap" aria-hidden="true">
        <label>
          Website
          <input type="text" name={SAMPLE_TRAP_FIELD} tabIndex={-1} autoComplete="off" defaultValue="" />
        </label>
      </div>
      <Checkbox name="statement" required disabled={busy} className="sample-statement">
        {SAMPLE_STATEMENT.text}
      </Checkbox>
      {error === null ? null : <Notice tone="error" role="alert" title={error} />}
      <div className="sample-foot">
        <p className="sample-note">
          {SAMPLE_RETENTION} {SAMPLE_CLOCK}
        </p>
        <Button variant="primary" type="submit" disabled={busy}>
          {busy ? "Sending…" : sendLabel(ready.length)}
        </Button>
      </div>
    </form>
  );
}

function FileStatus({ progress }: { progress: Progress | undefined }) {
  if (progress === undefined) return <StatusPill tone="good">Ready</StatusPill>;
  if (progress.state === "waiting") return <StatusPill tone="neutral">Waiting</StatusPill>;
  if (progress.state === "uploading") return <StatusPill tone="neutral">{`Uploading ${progress.percent}%`}</StatusPill>;
  if (progress.state === "sent") return <StatusPill tone="neutral">Checking</StatusPill>;
  return <StatusPill tone="bad">Did not upload</StatusPill>;
}

/** The on-screen confirmation. It is always shown, whether or not a confirmation email is sent. */
function SampleDone({ done }: { done: Done }) {
  const accepted = done.result.files.filter((file) => file.accepted);
  const refused = done.result.files.filter((file) => !file.accepted);
  const received = done.result.status === "received";
  return (
    <div className="sample-card" role="status">
      <h2 className="sample-done-title">
        {received ? `We received ${accepted.length} ${accepted.length === 1 ? "invoice" : "invoices"}.` : "We couldn't accept these files."}
      </h2>
      {received ? (
        <p className="sample-done-text">
          A person reviews every one. We’ll write to {done.email} within 3 business days of receiving enough documents to review.
        </p>
      ) : (
        <p className="sample-done-text">Nothing was received. Check that each file is a PDF invoice, then refresh this page and try again.</p>
      )}
      {done.result.files.length === 0 ? null : (
        <ul className="sample-files" aria-label="Files">
          {accepted.map((file) => (
            <li key={file.id}>
              <span className="sample-file-name">{file.name}</span>
              <StatusPill tone="good">Received</StatusPill>
            </li>
          ))}
          {refused.map((file) => (
            <li key={file.id}>
              <span className="sample-file-name">{file.name}</span>
              <span className="sample-file-problem">{file.message} Not included.</span>
            </li>
          ))}
        </ul>
      )}
      {received ? <p className="sample-note">{SAMPLE_RETENTION}</p> : null}
    </div>
  );
}

/** Asks the server to check the files. A busy or interrupted check is asked again a few times. */
async function finalize(key: { submissionId: string; token: string }): Promise<Result | string> {
  let message: string = SAMPLE_REFUSED.retry;
  for (let attempt = 0; attempt < FINALIZE_TRIES; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    const response = await postJson("/api/sample-audit/finalize", key).catch(() => null);
    if (response === null) continue;
    if (response.ok) return (await response.json()) as Result;
    message = await errorOf(response);
    if (response.status !== 409 && response.status !== 503) return message;
  }
  return message;
}

function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), credentials: "omit" });
}

async function errorOf(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    return typeof body.error === "string" ? body.error : SAMPLE_REFUSED.retry;
  } catch {
    return SAMPLE_REFUSED.retry;
  }
}
