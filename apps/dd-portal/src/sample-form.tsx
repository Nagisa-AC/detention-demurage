"use client";

import { useRef, useState, type FormEvent } from "react";
import { Button, Checkbox, DropZone, Field, Notice, StatusPill } from "ui";
import type { SampleLinks } from "./sample-audit";
import { SampleContact } from "./sample-contact";
import { addSamplePicks, sendLabel, type SamplePick } from "./sample-pick";
import { sampleSender, type SampleProgress, type SampleSendResult } from "./sample-send";
import {
  SAMPLE_CLOCK,
  SAMPLE_FEWER,
  SAMPLE_LIMITS_HINT,
  SAMPLE_REASSURANCE,
  SAMPLE_REFUSED,
  SAMPLE_ONE_PER_COMPANY,
  SAMPLE_RETENTION,
  SAMPLE_STATEMENT,
  SAMPLE_TRAP_FIELD,
} from "./sample-text";
import { formatSize } from "./upload-batch";
import { postToS3 } from "./upload-form";

type Done = { result: SampleSendResult; email: string };
type Problem = { message: string; contact: boolean };

/**
 * The public sample audit form. Nothing leaves the browser until Send. Then: open the submission, and for
 * each file ask for one signed POST and send the file straight to S3, then ask the server to check them all.
 * The steps live in sample-send.ts. The submission id and token stay in that sender, in this component's
 * memory only: never in a URL, never in storage. If checking is interrupted, the form locks and the button
 * becomes "Finish sending", which carries on with the same submission.
 */
export function SampleForm({ links }: { links: SampleLinks }) {
  const [picks, setPicks] = useState<SamplePick[]>([]);
  const [progress, setProgress] = useState<Record<string, SampleProgress>>({});
  const [problem, setProblem] = useState<Problem | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [done, setDone] = useState<Done | null>(null);
  const files = useRef(new Map<string, File>());
  const counter = useRef(0);
  const sender = useRef<ReturnType<typeof sampleSender<File>> | null>(null);
  const ready = picks.filter((row) => row.problem === null);
  const locked = busy || resuming;
  const refuse = (message: string) => setProblem({ message, contact: false });

  function pick(chosen: File[]) {
    setProblem(null);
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
    sender.current ??= sampleSender<File>({
      post: postJson,
      upload: postToS3,
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      onProgress: (rowKey, change) => setProgress((all) => ({ ...all, [rowKey]: change })),
      onNote: setNote,
    });
    const form = new FormData(event.currentTarget);
    const value = (name: string) => String(form.get(name) ?? "").trim();
    const email = value("email");
    // A resumed send reads nothing from the form: the submission is already open with what was entered.
    if (!sender.current.resuming()) {
      if (email === "" || value("name") === "" || value("company") === "") return refuse(SAMPLE_REFUSED.fields);
      if (form.get("statement") === null) return refuse(SAMPLE_REFUSED.statement);
      if (ready.length === 0) return refuse(SAMPLE_REFUSED.noFiles);
    }
    setProblem(null);
    setBusy(true);
    try {
      const outcome = await sender.current.send(
        { email, name: value("name"), company: value("company"), trap: value(SAMPLE_TRAP_FIELD) },
        ready.flatMap((row) => {
          const file = files.current.get(row.key);
          return file === undefined ? [] : [{ rowKey: row.key, name: row.name, size: file.size, type: file.type, file }];
        }),
      );
      setResuming(sender.current.resuming());
      if (outcome.kind === "error") return setProblem({ message: outcome.message, contact: outcome.contact });
      files.current.clear();
      setDone({ result: outcome.result, email: outcome.email });
    } finally {
      setBusy(false);
    }
  }

  if (done !== null) return <SampleDone done={done} />;

  return (
    <form className="sample-card" onSubmit={(event) => void send(event)} noValidate aria-label="Free sample audit">
      <DropZone
        title="Drop demurrage and detention invoices here"
        hint={SAMPLE_LIMITS_HINT}
        chooseLabel="choose files"
        accept="application/pdf,.pdf"
        disabled={locked}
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
                  {locked ? null : (
                    <button type="button" className="link-button" onClick={() => remove(row.key)} aria-label={`Remove ${row.name}`}>
                      Remove
                    </button>
                  )}
                </>
              ) : (
                <>
                  <span className="sample-file-problem">{row.problem} Not included.</span>
                  {locked ? null : (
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
        <Field kind="text" type="email" name="email" label="Work email" autoComplete="email" maxLength={254} required disabled={locked} />
        <Field kind="text" name="name" label="Your name" autoComplete="name" maxLength={100} required disabled={locked} />
        <Field kind="text" name="company" label="Company" autoComplete="organization" maxLength={150} required disabled={locked} />
      </div>
      {/* Not for people: hidden from sight, the tab order and screen readers. A filled value marks a bot. */}
      <div className="sample-trap" aria-hidden="true">
        <label>
          Website
          <input type="text" name={SAMPLE_TRAP_FIELD} tabIndex={-1} autoComplete="off" defaultValue="" />
        </label>
      </div>
      <Checkbox name="statement" required disabled={locked} className="sample-statement">
        {SAMPLE_STATEMENT.text}
      </Checkbox>
      {links.privacy === null ? null : (
        <p className="sample-note sample-privacy">
          How we handle your files:{" "}
          {links.handling === null ? null : (
            <>
              <a href={links.handling} target="_blank" rel="noopener noreferrer">
                Invoice handling
              </a>
              {" · "}
            </>
          )}
          <a href={links.privacy} target="_blank" rel="noopener noreferrer">
            Privacy policy
          </a>
        </p>
      )}
      {problem === null ? null : (
        <Notice tone="error" role="alert" title={problem.message}>
          {problem.contact ? <SampleContact links={links} /> : undefined}
        </Notice>
      )}
      {note === null ? null : (
        <p className="sample-note" role="status">
          {note}
        </p>
      )}
      <p className="sample-reassure">{SAMPLE_REASSURANCE}</p>
      <p className="sample-note">{SAMPLE_ONE_PER_COMPANY}</p>
      <div className="sample-foot">
        <p className="sample-note">
          {SAMPLE_RETENTION} {SAMPLE_CLOCK}
        </p>
        <Button variant="primary" type="submit" disabled={busy}>
          {busy ? "Sending…" : resuming ? "Finish sending" : sendLabel(ready.length)}
        </Button>
      </div>
    </form>
  );
}

function FileStatus({ progress }: { progress: SampleProgress | undefined }) {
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

function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), credentials: "omit" });
}
