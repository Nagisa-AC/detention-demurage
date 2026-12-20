"use client";

import { useActionState, useEffect, useState } from "react";
import { useFormStatus } from "react-dom";
import { useRouter } from "next/navigation";
import { Button, ButtonLink, ListPanel, Notice, Steps, type Step } from "ui";
import type { ExportView } from "../../../report/export";
import type { PublishState } from "../../../publish";
import { exportReport, type ExportFormState } from "./export-report";
import { publishResults } from "./publish-results";
import styles from "./customer-page.module.css";

/** Said on the confirm step before publishing. */
export const PUBLISH_CONFIRM = "The customer will see the report in the portal.";

const initial: ExportFormState = { message: "", queued: false };

/**
 * Build the report, then publish it, as one flow in the Reports section. Each step calls the same
 * server action as before (exportReport, publishResults), so the export gate and the database guards decide.
 * Publishing always asks first. Building again from the same checks and settings asks first too.
 */
export function ReportFlow({
  customerId,
  exported,
  publication,
  duplicate,
  sample = false,
}: {
  customerId: string;
  exported: ExportView;
  publication: PublishState;
  /** A report already built from the latest checks and the current settings version. */
  duplicate: { number: string; settingsVersion: number } | null;
  /** A sample audit prospect: no portal to publish to. Its report is shared by a private link from Sample audits. */
  sample?: boolean;
}) {
  const router = useRouter();
  const [state, action, pending] = useActionState(exportReport, initial);
  const [askBuild, setAskBuild] = useState(false);
  const [askPublish, setAskPublish] = useState(false);
  const generating = exported.phase === "generating" || pending;
  useEffect(() => {
    if (state.queued) router.refresh();
  }, [state.queued, router]);
  useEffect(() => {
    if (exported.phase !== "generating") return;
    const timer = setInterval(() => router.refresh(), 3000);
    return () => clearInterval(timer);
  }, [exported.phase, router]);
  const note = state.message !== "" ? state.message : exported.reason;
  const built = duplicate !== null;
  const published = publication.state === "published";
  const steps: Step[] = [
    { label: "Build the report", state: built ? "done" : "current", sub: built ? `${duplicate.number} · settings v${duplicate.settingsVersion}` : buildSub(exported, generating) },
    sample
      ? { label: "Share a private link", state: built ? "current" : "todo", sub: "From Sample audits" }
      : { label: "Publish to the customer", state: published ? "done" : built ? "current" : "todo", sub: publishSub(publication) },
  ];

  return (
    <ListPanel id="reports" title="Reports" side={exported.latest === null ? "None built yet" : `Latest ${exported.latest.number}`} aria-label="Reports">
      <div className={styles.flow}>
        <Steps label="Report steps" steps={steps} />
        <form
          className={styles.flowRow}
          action={async (formData) => {
            setAskBuild(false);
            await action(formData);
            router.refresh();
          }}
        >
          <input type="hidden" name="customerId" value={customerId} />
          <span className={styles.flowNum}>1</span>
          <span className={styles.flowText}>
            Build the report from the latest checks.
            {!generating && note !== null && note !== "" ? <Refusal note={note} /> : null}
          </span>
          {askBuild && duplicate !== null ? null : (
            <Button
              variant="primary"
              type={duplicate === null ? "submit" : "button"}
              disabled={exported.phase === "blocked" || generating}
              onClick={duplicate === null ? undefined : () => setAskBuild(true)}
            >
              {generating ? "Building…" : "Build report"}
            </Button>
          )}
          {askBuild && duplicate !== null ? (
            <Notice
              className={styles.flowNotice}
              tone="warn"
              role="alert"
              title={`Report ${duplicate.number} was already built from these checks and settings v${duplicate.settingsVersion}.`}
              action={
                <span className={styles.flowActions}>
                  <Button variant="secondary" onClick={() => setAskBuild(false)}>
                    Cancel
                  </Button>
                  <Button variant="primary" type="submit" disabled={generating}>
                    Build another
                  </Button>
                </span>
              }
            >
              A second report would show the same amounts under a new number.
            </Notice>
          ) : null}
        </form>
        {exported.latest === null ? null : (
          <p className={styles.flowLinks}>
            <span className={styles.mono}>{exported.latest.number}</span>
            <ButtonLink variant="quiet" href={`/api/reports/${customerId}/${exported.latest.id}?format=pdf`}>
              PDF
            </ButtonLink>
            <ButtonLink variant="quiet" href={`/api/reports/${customerId}/${exported.latest.id}?format=csv`}>
              CSV
            </ButtonLink>
          </p>
        )}
        {sample ? (
          <div className={styles.flowRow}>
            <span className={styles.flowNum}>2</span>
            <span className={styles.flowText}>
              {/* One box: flowText is a flex column, so loose text and the link would each get their own line. */}
              <span>
                Share the report with the requester from <a href="/samples">Sample audits</a>. A sample report can be built
                until day 16.
              </span>
            </span>
          </div>
        ) : null}
        {sample ? null : (
        <div className={styles.flowRow}>
          <span className={styles.flowNum}>2</span>
          <span className={styles.flowText}>
            Publish these checks to the customer.
            {publication.state === "blocked" && publication.reason !== null && publication.reason !== "" ? (
              <span className={styles.flowReason} role="status">
                {publication.reason}
              </span>
            ) : null}
          </span>
          {published ? (
            <Button id="publish-to-customer" variant="secondary" disabled>
              Published
            </Button>
          ) : askPublish ? null : (
            <Button id="publish-to-customer" variant="secondary" disabled={publication.state !== "ready"} onClick={() => setAskPublish(true)}>
              Publish to customer
            </Button>
          )}
        </div>
        )}
        {askPublish && !published && !sample ? (
          <form action={publishResults}>
            <input type="hidden" name="customerId" value={customerId} />
            <Notice
              tone="info"
              role="alert"
              title={PUBLISH_CONFIRM}
              action={
                <span className={styles.flowActions}>
                  <Button variant="secondary" onClick={() => setAskPublish(false)}>
                    Cancel
                  </Button>
                  <PublishNow />
                </span>
              }
            >
              {built ? `They will see ${duplicate.number} and the findings from these checks.` : "No report is built from these checks yet. They will see the findings, and any report built from them later."}
            </Notice>
          </form>
        ) : null}
      </div>
    </ListPanel>
  );
}

function PublishNow() {
  const { pending } = useFormStatus();
  return (
    <Button id="publish-confirm" variant="primary" type="submit" disabled={pending} aria-busy={pending}>
      {pending ? "Publishing…" : "Publish now"}
    </Button>
  );
}

function buildSub(exported: ExportView, generating: boolean): string {
  if (generating) return "Building…";
  if (exported.phase === "blocked") return "Waiting";
  if (exported.phase === "failed") return "Last try failed";
  return "Ready";
}

function publishSub(publication: PublishState): string {
  if (publication.state === "published") return "Customer can see it";
  if (publication.state === "ready") return "Asks before publishing";
  if (publication.state === "blocked") return "Waiting";
  return "Run checks first";
}

const CHECKS_LINK = new Set(["Checks have not run.", "The latest checks run did not succeed."]);

/** The gate's reason, with "Run checks again" linked to the Run checks button. */
function Refusal({ note }: { note: string }) {
  const phrase = "Run checks again";
  const at = note.indexOf(phrase);
  if (at < 0) {
    return (
      <span className={styles.flowReason} role="status">
        {CHECKS_LINK.has(note) ? <a href="#run-checks">{note}</a> : note}
      </span>
    );
  }
  const withPeriod = note.startsWith(".", at + phrase.length);
  return (
    <span className={styles.flowReason} role="status">
      {note.slice(0, at)}
      <a href="#run-checks">{withPeriod ? `${phrase}.` : phrase}</a>
      {note.slice(at + phrase.length + (withPeriod ? 1 : 0))}
    </span>
  );
}
