import { ELEMENTS } from "dd-core";
import { FactList, ListPanel, Notice, PageTitle, StatusPill, type Fact, type PillTone } from "ui";
import type { DraftPreview, PreviewCandidate, PreviewContact, PreviewDeadline, PreviewEvidence, PreviewVersion } from "../../../dispute-draft-preview";
import { CONTACT_NOTES, candidateLimits, routingText } from "../../../contact-routing";
import { ruleLabel } from "../../../findings-view";
import { formatAmount } from "../../../review-format";
import { formatSavedAt } from "../../../settings";
import { draftRow, FAILURES } from "./dispute-drafts-view";
import { DisputePackagesSection } from "./dispute-packages-view";
import titles from "./dispute-contacts.module.css";
import styles from "./dispute-draft-preview.module.css";

export type PreviewStatus = { tone: PillTone; label: string; note: string; /** The stored version matches the inputs and the wording now. */ current: boolean };

const NO_DRAFT: Readonly<Record<string, string>> = {
  invoice_replaced: "The invoice was replaced by a later read.",
  invoice_set_aside: "The invoice is set aside.",
  invoice_not_approved: "The invoice is not approved.",
  invoice_not_in_checks: "The invoice is not in the latest checks.",
  do_not_pursue: "The latest checks mark this invoice as not to be pursued.",
  superseded_by_reissue: "The invoice was replaced by a reissued invoice.",
  not_a_carrier_invoice: "The biller is not an ocean carrier or an NVOCC.",
  no_eligible_findings: "No finding on this invoice can be disputed now.",
  amount_held: "The amount on this invoice can't be proven.",
};

const AMOUNT_REASONS: Readonly<Record<string, string>> = {
  whole_invoice_only: "A finding concerns the whole invoice, so the email asks for a review and names no amount.",
  manual_finding_not_combined: "A manual finding can't be combined with the other findings.",
  currency_mismatch: "The findings are not all in the invoice's currency.",
  printed_total_not_valid: "The invoice has no valid printed total.",
  calculated_amount_zero: "The calculated amount is zero.",
  calculated_amount_unknown: "The calculated amount is not known.",
};

const CHANNELS: Readonly<Record<string, string>> = { email: "Email", carrier_portal: "Carrier portal", unknown: "Not known" };

const TRIGGERS: Readonly<Record<string, string>> = {
  publish: "after results were published",
  finding_status: "after a finding step",
  contact: "after a contact change",
  staff_retry: "when staff asked",
  reconcile: "by the reconcile command",
};

const ROLES: Readonly<Record<string, string>> = {
  whole_invoice: "Concerns the whole invoice. It requests no separate adjustment amount.",
  counted: "Included in the overlap-adjusted calculation.",
  manual_not_combined: "Manual finding. Not combined with the others.",
};

/** The status line of the preview. One rule with the Dispute drafts list (draftRow), plus the two states the list leaves out. */
export function previewStatus(preview: Pick<DraftPreview, "state" | "version" | "recipientOptions">): PreviewStatus {
  const state = preview.state;
  const stored = preview.version !== null;
  if (state === null) {
    return { tone: "neutral", label: stored ? "Withdrawn" : "No draft", note: stored ? "The draft below is kept for the record and can't be used." : "This invoice has no dispute draft and no finding that asks for one.", current: false };
  }
  const row = draftRow(state);
  if (row !== null) return { tone: row.tone, label: row.label, note: row.note, current: false };
  if (state.state === "available" && state.recipient !== null) {
    // The email text is current, but the draft can't go anywhere yet. Never shown as simply ready.
    const label = state.recipient.kind === "confirm" ? "Email ready · recipient to confirm" : "Email ready · recipient missing";
    return { tone: "warn", label, note: `The email matches the invoice and its findings as they are now. ${state.recipient.why}`, current: true };
  }
  if (state.state === "available" && preview.recipientOptions !== null && preview.recipientOptions.blockedRecipient !== null) {
    return {
      tone: "warn",
      label: "Email ready · address bounced",
      note: `The email matches the invoice and its findings as they are now. An email to ${preview.recipientOptions.blockedRecipient} bounced, so nothing can be sent there. See Customer approval below.`,
      current: true,
    };
  }
  if (state.state === "available") {
    return { tone: "good", label: "Draft ready", note: "The draft matches the invoice, its findings and the contact as they are now.", current: true };
  }
  const why = (state.reason === null ? undefined : NO_DRAFT[state.reason]) ?? "Nothing on this invoice can be disputed now.";
  if (stored) return { tone: "neutral", label: "Withdrawn", note: `${why} The draft below is kept for the record and can't be used.`, current: false };
  return { tone: "neutral", label: "No draft", note: why, current: false };
}

export function amountText(amount: string | null, currency: string): string {
  return amount === null ? "Not known" : `${currency} ${formatAmount(amount)}`;
}

/** One line for an evidence reference. Describes where the fact is; it never repeats reviewer notes. */
export function evidenceText(item: PreviewEvidence): string {
  const invoice = item.invoiceNumber === null ? "" : ` ${item.invoiceNumber}`;
  const page = item.page === null ? "" : `, page ${item.page}`;
  if (item.kind === "invoice_page") return `Invoice${invoice}${page}`;
  if (item.kind === "charge_line") return `A charge line on invoice${invoice}`;
  if (item.kind === "element") {
    const key = item.elementKey ?? "";
    const label = key in ELEMENTS ? ELEMENTS[key as keyof typeof ELEMENTS].label : key;
    return `${label}, as reviewed on invoice${invoice}`;
  }
  if (item.kind === "contract_term") {
    // Terms imported from customer settings carry the settings field as their source; the email never prints it.
    if (item.section === "demurrage.free_days") return "Contract term, from the customer's settings";
    return `Contract term${item.section === null ? "" : `, ${item.section}`}${item.sectionPage === null ? "" : `, page ${item.sectionPage}`}`;
  }
  if (item.kind === "related_invoice") return `Earlier invoice${invoice}${page}`;
  if (item.kind === "related_line") return `A charge line on earlier invoice${invoice}`;
  return item.kind;
}

/** Evidence lines for one finding. References that read the same are shown once, with how many there are. */
export function evidenceLines(items: readonly PreviewEvidence[]): string[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    const line = evidenceText(item);
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return [...counts].map(([line, count]) => (count === 1 ? line : `${line} (${count} references)`));
}

/** The staff name of a check. R5 is named by what it found, overlapping dates, never as a duplicate. */
function checkName(rule: string): string {
  return rule === "R5" ? "Overlapping dates" : ruleLabel(rule);
}

function candidateText(item: PreviewCandidate): string {
  const verified = item.verifiedAt === null ? "" : ` Verified ${formatSavedAt(item.verifiedAt)}${item.verifiedBy === null ? "" : ` by ${item.verifiedBy}`}.`;
  const scope = item.scope === "limited" ? ` Other limit${item.scopeNote === null ? "" : `: ${item.scopeNote}`}.` : "";
  const limits = item.chargeType === "both" && item.office === null ? "" : ` ${candidateLimits(item)}.`;
  const source = item.sourceRef === null ? "" : ` Source: ${item.sourceRef}`;
  return `${CHANNELS[item.channel] ?? item.channel}: ${item.destination}.${scope}${limits}${verified}${source}`;
}

function contactFacts(contact: PreviewContact): Fact[] {
  const to = contact.channel === "email" ? contact.recipientEmail : contact.channel === "carrier_portal" ? contact.portalUrl : null;
  const source =
    contact.source === "invoice"
      ? `Read from the invoice${contact.invoicePage === null ? "" : `, page ${contact.invoicePage}`}.`
      : contact.source === "directory" && contact.chosen !== null
        ? `Dispute contact on file.${contact.chosen.verifiedAt === null ? "" : ` Verified ${formatSavedAt(contact.chosen.verifiedAt)}${contact.chosen.verifiedBy === null ? "" : ` by ${contact.chosen.verifiedBy}`}.`}${contact.chosen.sourceRef === null ? "" : ` Source: ${contact.chosen.sourceRef}`}`
        : contact.source === "directory"
          ? "Dispute contact on file."
          : "None. No recipient was selected.";
  const facts: Fact[] = [
    { label: "Submission method", value: CHANNELS[contact.channel] ?? contact.channel },
    { label: "Recipient", value: <span className={styles.wrap}>{to ?? "Not known"}</span> },
    { label: "Contact source", value: <span className={styles.wrap}>{source}</span> },
  ];
  // When the invoice's own text left the recipient open, the note below gives that reason, not a general rule.
  if (contact.routing !== null && !(contact.routing.reason === "invoice_contact" && contact.source !== "invoice")) facts.push({ label: "Why this recipient", value: <span className={styles.wrap}>{routingText(contact.routing)}</span> });
  if (contact.invoiceInstructions !== null) facts.push({ label: "Invoice instructions", value: <span className={styles.wrap}>{contact.invoiceInstructions}</span> });
  if (contact.invoiceEmails.length > 1) facts.push({ label: "Addresses on the invoice", value: <span className={styles.wrap}>{contact.invoiceEmails.join(", ")}</span> });
  if (contact.instructionsLink !== null) facts.push({ label: "Dispute instructions link", value: <span className={styles.wrap}>{contact.instructionsLink}</span> });
  return facts;
}

function deadlineText(deadline: PreviewDeadline): string {
  if (deadline.state === "printed" && deadline.text !== null) return `${deadline.text}${deadline.page === null ? "" : ` (invoice page ${deadline.page})`}`;
  if (deadline.state === "conflicting") {
    return `The invoice's pages disagree${deadline.values.length === 0 ? "." : `: ${deadline.values.join("; ")}.`} No deadline is stated.`;
  }
  return "Not known. The reviewed invoice states no deadline.";
}

function excludedText(reason: string): string {
  if (reason === "not_counted") return "Not counted in the published results.";
  if (reason === "not_a_carrier_finding") return "Not a carrier finding.";
  if (reason === "unknown_rule") return "From a check the email wording does not cover.";
  if (reason === "already_sent") return "Already sent.";
  if (reason.startsWith("authorization_")) return "Approved, but the approval is not current.";
  if (reason.startsWith("status_")) return `Its status is ${reason.slice("status_".length).replaceAll("_", " ")}.`;
  return "Left out.";
}

function Draft({ customerId, version, current }: { customerId: string; version: PreviewVersion; current: boolean }) {
  // A routing note says what "Why this recipient" already says, so it is not repeated.
  const contactNotes = version.contact.notes.filter((note) => !note.startsWith("routing_")).map((note) => CONTACT_NOTES[note] ?? `Contact note: ${note.replaceAll("_", " ")}.`);
  if (version.contact.needsConfirmation && version.contact.routing === null && contactNotes.length === 0) contactNotes.push("A person must confirm the recipient.");
  const original =
    version.originalTotalState === "not_calculable" || version.originalTotal === null
      ? "Not calculable"
      : `${amountText(version.originalTotal, version.currency)}${version.originalTotalState === "excludes_manual" ? ". This leaves out manual findings; it is not the complete total." : ""}`;
  const requested =
    version.amountState === "established" && version.requestedAmount !== null
      ? amountText(version.requestedAmount, version.currency)
      : `No amount is requested. ${(version.amountReason === null ? undefined : AMOUNT_REASONS[version.amountReason]) ?? "A reliable amount could not be established."}`;
  return (
    <div className={styles.grid}>
      <div className={styles.stack}>
        <ListPanel title={current ? "Draft email" : "Draft email (not current)"} side={`Version ${version.number}`}>
          <p className={styles.subject}>
            <span>Subject</span>
            {version.subject}
          </p>
          <pre className={styles.email}>{version.body}</pre>
        </ListPanel>
        <ListPanel title="Findings in this draft" side={`${version.findings.length}`}>
          <ul className={styles.rows}>
            {version.findings.map((finding) => {
              const evidence = evidenceLines(version.evidence.filter((item) => item.findingStatusId === finding.findingStatusId));
              return (
                <li key={finding.findingStatusId}>
                  <strong>
                    <a href={`/customers/${customerId}/findings/${finding.findingId}`}>
                      {finding.position}. {finding.rule} · {checkName(finding.rule)}
                    </a>{" "}
                    · {amountText(finding.amount, finding.currency)}
                  </strong>
                  <span>
                    {finding.status === "approved" ? "Approved" : "Validated"} when the draft was written. {ROLES[finding.role] ?? ""}
                  </span>
                  {evidence.length === 0 ? null : (
                    <ul aria-label={`Evidence for finding ${finding.position}`}>
                      {evidence.map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
          <p className={`${styles.text} ${styles.mute}`}>
            Evidence references identify the records used when the draft was written. Linked records and the invoice identifiers shown here may reflect
            later changes.
          </p>
        </ListPanel>
      </div>
      <div className={styles.stack}>
        <ListPanel title="Recipient">
          <FactList label="Recipient and submission method" facts={contactFacts(version.contact)} />
          {contactNotes.map((note) => (
            <p key={note} className={styles.text}>
              {note}
            </p>
          ))}
          {version.contact.others.length === 0 ? null : (
            <ul className={styles.rows} aria-label="Dispute contacts not used as the recipient">
              {version.contact.others.map((item) => (
                <li key={`${item.channel}-${item.destination}-${item.scope}`}>
                  <span>Not used as the recipient. </span>
                  {candidateText(item)}
                </li>
              ))}
            </ul>
          )}
        </ListPanel>
        <ListPanel title="Amounts">
          <FactList
            label="Amounts"
            facts={[
              { label: "Requested adjustment", value: requested },
              ...(version.calculation === null ? [] : [{ label: "How it was calculated", value: <span className={styles.wrap}>{version.calculation}</span> }]),
              { label: "Original calculated total", value: original },
              { label: "Dispute deadline", value: <span className={styles.wrap}>{deadlineText(version.deadline)}</span> },
            ]}
          />
          <p className={`${styles.text} ${styles.mute}`}>Finding amounts can cover the same dollars, so they are not added together.</p>
        </ListPanel>
        <ListPanel title="Suggested attachments">
          <ul className={styles.rows}>
            {version.attachments.map((item) => (
              <li key={`${item.role}-${item.invoiceNumber}`}>
                <strong>Invoice {item.invoiceNumber}</strong>
                <span>
                  {item.role === "invoice" ? "The disputed invoice." : "An earlier invoice named in a finding."}{" "}
                  {item.suggested ? "Suggested." : "Not suggested: it may disclose other charges."}
                  {item.findings.length === 0 ? "" : ` Supports finding ${item.findings.join(", ")}.`}
                </span>
              </li>
            ))}
            {version.authorizationRequired ? (
              <li>
                <strong>Customer authorization</strong>
                <span>Required before submission. No document is stored yet, so nothing is attached.</span>
              </li>
            ) : null}
          </ul>
          <p className={`${styles.text} ${styles.mute}`}>Evidence listed under a finding is not sent unless it is also listed here.</p>
        </ListPanel>
      </div>
    </div>
  );
}

/**
 * The staff-only, read-only preview of one invoice's dispute email draft. It shows the stored version exactly
 * as it was written; only the status line is live. Nothing here edits, approves, sends or writes a draft.
 */
export function DisputeDraftPreviewView({ customerName, preview }: { customerName: string; preview: DraftPreview }) {
  const { customerId, version } = preview;
  const status = previewStatus(preview);
  const crumb = (
    <>
      <a href="/customers">Customers</a> · <a href={`/customers/${customerId}`}>{customerName}</a> ·{" "}
      <a href={`/customers/${customerId}/dispute-drafts`}>Dispute drafts</a> · {preview.invoiceNumber}
    </>
  );
  const timeline = [
    ...preview.history.map((item, index) => {
      const next = preview.history[index - 1];
      return {
        at: item.createdAt,
        key: `v${item.number}`,
        title: `Version ${item.number} written ${formatSavedAt(item.createdAt)}, ${TRIGGERS[item.trigger] ?? item.trigger}`,
        note: `${item.summary}${next === undefined ? "" : ` Replaced by version ${next.number}: ${next.summary}`}`,
      };
    }),
    ...preview.events.map((event, index) => ({
      at: event.at,
      key: `e${index}`,
      title: `${event.outcome === "withdrawn" ? "Withdrawn" : "Generation failed"} ${formatSavedAt(event.at)}`,
      note:
        event.outcome === "withdrawn"
          ? (NO_DRAFT[event.reason] ?? "Nothing on this invoice could be disputed.")
          : `${FAILURES[event.reason] ?? FAILURES.generation_error ?? ""}${event.detail === null || event.detail === FAILURES[event.reason] ? "" : ` ${event.detail}`}`,
    })),
  ].sort((left, right) => (left.at < right.at ? 1 : left.at > right.at ? -1 : 0));
  return (
    <>
      <PageTitle
        eyebrow={crumb}
        className={titles.title}
        title="Dispute email"
        meta={
          <>
            Invoice {preview.invoiceNumber} · <a href={`/review/${preview.invoiceId}`}>Open invoice</a>
            {version === null ? "" : ` · Version ${version.number}, written ${formatSavedAt(version.createdAt)}`}
          </>
        }
        actions={<StatusPill tone={status.tone}>{status.label}</StatusPill>}
      />
      <Notice tone="info" className={styles.notice} title="This is a draft. The draft itself is never sent.">
        Nothing on this page edits or approves it. Only a package the customer approved is sent, from Customer approval below. Opening this page does not write or change a draft.
      </Notice>
      {status.current ? null : (
        <Notice tone={status.tone === "bad" ? "error" : status.tone === "warn" ? "warn" : "info"} className={styles.notice} title={status.label}>
          {status.note}
          {version !== null && status.label !== "Withdrawn" ? " The draft below is the last one written. It is not current and can't be used." : ""}{" "}
          {preview.state?.work === true ? <a href={`/customers/${customerId}/dispute-drafts`}>Write it again from Dispute drafts.</a> : null}
        </Notice>
      )}
      {version === null || version.differsFrom === null || !status.current ? null : (
        <Notice tone="warn" className={styles.notice} title="Do not send this email yet.">
          It requests {amountText(version.requestedAmount, version.currency)}, but the findings it lists add up to {amountText(version.differsFrom, version.currency)}, and the email
          does not explain the difference. Emails with a difference can be sent once the wording that explains it is live.
        </Notice>
      )}
      {version === null ? null : <Draft customerId={customerId} version={version} current={status.current} />}
      <DisputePackagesSection preview={preview} current={status.current} />
      {preview.excluded.length === 0 ? null : (
        <ListPanel title="Findings left out (latest checks)" side={`${preview.excluded.length}`} className={styles.below}>
          <p className={`${styles.text} ${styles.mute}`}>These are from the latest checks. They are not necessarily the findings left out of the draft shown above.</p>
          <ul className={styles.rows}>
            {preview.excluded.map((item) => (
              <li key={item.findingId}>
                <a href={`/customers/${customerId}/findings/${item.findingId}`}>Open finding</a> <span>{excludedText(item.reason)}</span>
              </li>
            ))}
          </ul>
        </ListPanel>
      )}
      <ListPanel title="History" side={`${preview.history.length} ${preview.history.length === 1 ? "version" : "versions"}`} className={styles.below}>
        {timeline.length === 0 ? <p className={styles.text}>No draft has been written for this invoice.</p> : null}
        <ul className={styles.rows}>
          {timeline.map((item) => (
            <li key={item.key}>
              <strong>{item.title}</strong>
              <span>{item.note}</span>
            </li>
          ))}
        </ul>
      </ListPanel>
    </>
  );
}
