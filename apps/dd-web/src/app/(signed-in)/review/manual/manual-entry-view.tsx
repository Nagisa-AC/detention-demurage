"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button, ButtonLink, Field, Notice, PageTitle, Panel, StatusPill } from "ui";
import type { EntryElement, ManualInvoice } from "../../../../manual-entry";
import { setAside } from "../actions";
import { PdfPane } from "../pdf-pane";
import reviewStyles from "../review.module.css";
import { chooseManualCarrier, saveManual, startManual } from "./actions";
import styles from "./manual.module.css";
import { RESOLVE_LINK } from "../../reads/read-text";

const HINT = "Type each value as printed. Mark an element missing only after checking every page.";
const CANNOT_TYPE = "Can't be typed, or covered by other files?";
const NOT_PRINTED = "Not printed anywhere on this scan";
const SUBTITLE = "no text layer, so the AI could not read it";

export type StartSource = {
  documentId: string;
  customerId: string;
  customer: string;
  fileName: string | null;
  runId: string;
  stamp: string;
  pageCount: number;
};

export type CarrierChoice = { options: { id: string; label: string }[]; chosenPartyId: string | null };

type HeaderField = "invoice_number" | "billing_party" | "billed_party" | "currency";

/** A typed value and the page it was typed from: the page shown, fully drawn, when it was typed. */
export type Draft = { value: string; page: number };

/** Waiting for the page image. Nothing can be typed until it is drawn, so no value gets a page nobody saw. */
function loadingNote(page: number): string {
  return `Wait for page ${page} to finish loading. A value is saved with the page shown when it was typed.`;
}

function draftHint(draft: Draft | undefined): string | undefined {
  return draft === undefined ? undefined : `Typed from page ${draft.page}. Not saved yet.`;
}

function withHint(hint: string | undefined): { hint?: string } {
  return hint === undefined ? {} : { hint };
}

function clampPage(page: number, pageCount: number): number {
  return Math.min(Math.max(1, page), Math.max(1, pageCount));
}

/** The I08 frame: crumb, title, the page image on the left and the entry panel on the right. */
function Frame({
  customer,
  fileName,
  pageCount,
  pdfUrl,
  page,
  onPage,
  onShown,
  pill,
  notice,
  children,
}: {
  customer: string;
  fileName: string | null;
  pageCount: number;
  pdfUrl: string;
  page: number;
  onPage: (page: number) => void;
  onShown: (page: number | null) => void;
  pill: string | null;
  notice?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className={reviewStyles.reviewPage}>
      <div className={reviewStyles.crumb}>
        <a href="/review">Review queue</a> / {customer} / Needs manual entry
      </div>
      <PageTitle
        title={fileName ?? "Scanned file"}
        meta={`${pageCount} ${pageCount === 1 ? "page" : "pages"} · ${SUBTITLE}`}
        actions={pill === null ? undefined : <StatusPill tone="neutral">{pill}</StatusPill>}
      />
      {notice}
      <div className={`${reviewStyles.grid} ${styles.grid}`}>
        <div className={reviewStyles.pdfCol} aria-label="Scanned pages">
          <PdfPane url={pdfUrl} pageCount={pageCount} page={page} query="" onPage={onPage} onShown={onShown} caption={HINT} />
        </div>
        <div className={reviewStyles.stack}>{children}</div>
      </div>
    </div>
  );
}

const START_FIELDS: { field: HeaderField; label: string; placeholder?: string; maxLength?: number }[] = [
  { field: "invoice_number", label: "Invoice number" },
  { field: "billing_party", label: "Carrier, as printed" },
  { field: "billed_party", label: "Billed party" },
  { field: "currency", label: "Currency", placeholder: "USD", maxLength: 3 },
];

/**
 * Before entry starts: the four header values. Each keeps the page it was typed from, so they can come
 * from different pages. Saving creates the invoice and opens the entry form on the next page.
 */
export function ManualStart({ source, initialPage = 1 }: { source: StartSource; initialPage?: number }) {
  const router = useRouter();
  const [page, setPage] = useState(clampPage(initialPage, source.pageCount));
  const [shown, setShown] = useState<number | null>(null);
  const [header, setHeader] = useState<Partial<Record<HeaderField, Draft>>>({});
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const ready = START_FIELDS.every(({ field }) => (header[field]?.value.trim() ?? "") !== "");
  const set = (field: HeaderField) => (event: React.ChangeEvent<HTMLInputElement>) => {
    if (shown === null) return;
    const value = event.target.value;
    setHeader((current) => ({ ...current, [field]: { value, page: shown } }));
  };
  return (
    <Frame
      customer={source.customer}
      fileName={source.fileName}
      pageCount={source.pageCount}
      pdfUrl={`/api/review/${source.customerId}/documents/${source.documentId}/pdf`}
      page={page}
      onPage={(next) => next >= 1 && next <= source.pageCount && setPage(next)}
      onShown={setShown}
      pill="Not started"
    >
      <Panel title="Enter the invoice" side={`page ${page}`}>
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault();
            if (busy || !ready) return;
            const typed = header as Record<HeaderField, Draft>;
            setBusy(true);
            startManual(source.documentId, source.runId, source.stamp, typed)
              .then((result) => {
                setMessage(result.message);
                if (result.message === "") {
                  const next = clampPage(page + 1, source.pageCount);
                  router.replace(`/review/manual/${source.documentId}?page=${next}`);
                }
              })
              .finally(() => setBusy(false));
          }}
        >
          <p className={styles.lead}>
            {shown === null ? loadingNote(page) : "Type each header value as printed, from the page it is on. Saving creates the invoice for review."}
          </p>
          {START_FIELDS.map(({ field, label, placeholder, maxLength }) => (
            <Field
              key={field}
              kind="text"
              label={label}
              name={field}
              value={header[field]?.value ?? ""}
              onChange={set(field)}
              disabled={busy || shown === null}
              autoComplete="off"
              {...(placeholder === undefined ? {} : { placeholder })}
              {...(maxLength === undefined ? {} : { maxLength })}
              {...withHint(draftHint(header[field]))}
            />
          ))}
          <p className={styles.note}>
            If one of these can&apos;t be read on any page, this file can&apos;t be entered by hand yet. Nothing is filled in for it,
            and the file stays under Needs manual entry.
          </p>
          {message === "" ? null : <p className={styles.error} role="alert">{message}</p>}
          <div className={styles.actions}>
            <Button type="submit" variant="primary" disabled={busy || !ready} className={styles.push}>
              Save and next
            </Button>
          </div>
        </form>
        <p className={reviewStyles.note}>
          {CANNOT_TYPE} <a href={`/reads/${source.documentId}`}>{RESOLVE_LINK}</a>
        </p>
      </Panel>
    </Frame>
  );
}

type Run = (pending: Promise<{ message: string }>, done?: { clear?: readonly string[]; after?: () => void }) => void;

/**
 * After entry starts: every applicable element, the carrier and the charge lines. Each typed value keeps
 * the page it was typed from until it is saved. A save clears only the values it saved.
 */
export function ManualEntryForm({ invoice, carrier, initialPage = 1 }: { invoice: ManualInvoice; carrier: CarrierChoice; initialPage?: number }) {
  const router = useRouter();
  const [page, setPage] = useState(clampPage(initialPage, invoice.pageCount));
  const [shown, setShown] = useState<number | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState<Record<string, Draft>>({});
  const [focused, setFocused] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [asideReason, setAsideReason] = useState("");
  const locked = invoice.locked !== null;
  const done = invoice.entered === invoice.applicable && invoice.lines.length > 0;
  const editable = !locked && !busy && shown !== null;
  const showPage = (next: number) => {
    if (next >= 1 && next <= invoice.pageCount) setPage(next);
  };
  const run: Run = (pending, finished) => {
    setBusy(true);
    pending
      .then((result) => {
        setMessage(result.message);
        if (result.message === "") {
          const cleared = new Set(finished?.clear ?? []);
          if (cleared.size > 0) setTyped((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !cleared.has(key))));
          setConfirming(false);
          finished?.after?.();
          router.refresh();
        }
      })
      .finally(() => setBusy(false));
  };
  const type = (key: string, value: string) => {
    if (shown === null) return;
    setTyped((current) => ({ ...current, [key]: { value, page: shown } }));
  };
  const valueOf = (key: string, stored: string) => typed[key]?.value ?? stored;
  const elements = invoice.elements.filter((element) => element.state !== "not_applicable");
  const focusedElement = elements.find((element) => element.key === focused) ?? null;

  const commands = (): { keys: string[]; commands: unknown[] } => {
    const keys: string[] = [];
    const out: unknown[] = [];
    for (const field of ["invoice_number", "billed_party"] as const) {
      const draft = typed[`header.${field}`];
      if (draft !== undefined && draft.value.trim() !== "" && draft.value.trim() !== invoice.header[field].value) {
        keys.push(`header.${field}`);
        out.push({ kind: "header", field, action: "correct", value: draft.value.trim(), page: draft.page });
      }
    }
    for (const element of elements) {
      const draft = typed[element.key];
      if (draft === undefined || draft.value.trim() === "" || draft.value.trim() === (element.text ?? "")) continue;
      keys.push(element.key);
      out.push({
        kind: "element",
        key: element.key,
        action: element.state === "present" ? "correct" : "mark_present",
        text: draft.value.trim(),
        page: draft.page,
      });
    }
    return { keys, commands: out };
  };
  const pending = commands();

  return (
    <Frame
      customer={invoice.customer}
      fileName={invoice.fileName}
      pageCount={invoice.pageCount}
      pdfUrl={`/api/review/${invoice.customerId}/documents/${invoice.documentId}/pdf`}
      page={page}
      onPage={showPage}
      onShown={setShown}
      pill={`${invoice.entered} of ${invoice.applicable} entered`}
      notice={<EntryNotice invoice={invoice} done={done} />}
    >
      <Panel title="Enter the invoice" side={`page ${page}`}>
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault();
            if (busy || locked) return;
            if (pending.commands.length === 0) {
              showPage(page + 1);
              return;
            }
            const next = page + 1;
            run(saveManual(invoice.documentId, invoice.invoiceId, invoice.reviewRevision, pending.commands), {
              clear: pending.keys,
              after: () => showPage(next),
            });
          }}
        >
          {!locked && shown === null ? <p className={styles.lead}>{loadingNote(page)}</p> : null}
          <Field
            kind="text"
            label="Invoice number"
            name="invoice_number"
            value={valueOf("header.invoice_number", invoice.header.invoice_number.value)}
            onChange={(event) => type("header.invoice_number", event.target.value)}
            onFocus={() => setFocused(null)}
            disabled={!editable}
            autoComplete="off"
            {...withHint(draftHint(typed["header.invoice_number"]))}
          />
          <Field
            kind="select"
            label="Carrier"
            name="carrier"
            value={carrier.chosenPartyId ?? ""}
            options={[{ value: "", label: "Choose from settings" }, ...carrier.options.map((option) => ({ value: option.id, label: option.label }))]}
            hint={`As printed: ${invoice.header.billing_party.value}`}
            disabled={locked || busy}
            onChange={(event) => {
              if (event.target.value !== "") run(chooseManualCarrier(invoice.documentId, invoice.invoiceId, invoice.reviewRevision, event.target.value));
            }}
          />
          {elements.map((element) => (
            <Field
              key={element.key}
              kind="text"
              label={element.label}
              name={element.key}
              value={valueOf(element.key, element.text ?? "")}
              placeholder="As printed, or mark missing"
              {...withHint(draftHint(typed[element.key]) ?? hintOf(element))}
              onChange={(event) => type(element.key, event.target.value)}
              onFocus={() => {
                setFocused(element.key);
                setConfirming(false);
              }}
              disabled={!editable}
              autoComplete="off"
            />
          ))}
          {confirming && focusedElement !== null ? (
            <div className={styles.confirm} role="group" aria-label="Confirm not printed">
              <p className={styles.lead}>
                <strong>{focusedElement.label}:</strong> {NOT_PRINTED}. Confirm only after checking every page. This can create a finding.
              </p>
              <div className={styles.actions}>
                <Button variant="quiet" onClick={() => setConfirming(false)}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  className={styles.push}
                  disabled={busy}
                  onClick={() =>
                    run(
                      saveManual(invoice.documentId, invoice.invoiceId, invoice.reviewRevision, [
                        { kind: "element", key: focusedElement.key, action: "confirm_absent" },
                      ]),
                      { clear: [focusedElement.key] },
                    )
                  }
                >
                  {NOT_PRINTED}
                </Button>
              </div>
            </div>
          ) : null}
          {message === "" ? null : <p className={styles.error} role="alert">{message}</p>}
          <div className={styles.actions}>
            <Button
              variant="secondary"
              disabled={locked || busy || focusedElement === null || focusedElement.state !== "not_entered"}
              title={focusedElement === null ? "Select an element first." : undefined}
              onClick={() => setConfirming(true)}
            >
              Mark missing
            </Button>
            <Button type="submit" variant="primary" disabled={locked || busy} className={styles.push}>
              {pending.commands.length === 0 && page < invoice.pageCount ? "Next page" : "Save and next"}
            </Button>
          </div>
        </form>
      </Panel>
      <LinesPanel invoice={invoice} shown={shown} page={page} locked={locked} busy={busy} run={run} />
      {invoice.incomplete && !locked ? (
        <Panel title="Can't finish this invoice?">
          <form
            className={styles.form}
            onSubmit={(event) => {
              event.preventDefault();
              if (!busy && asideReason.trim() !== "") run(setAside(invoice.invoiceId, asideReason));
            }}
          >
            <p className={styles.lead}>
              If a value can&apos;t be read, leave it Not entered. Set the invoice aside with a reason. It is not audited and is not
              counted as $0. The reason appears in the customer&apos;s report.
            </p>
            <Field kind="text" label="Reason for setting aside" name="reason" value={asideReason} maxLength={500} disabled={busy} onChange={(event) => setAsideReason(event.target.value)} />
            <div className={styles.actions}>
              <Button type="submit" variant="secondary" disabled={busy || asideReason.trim() === ""}>
                Set aside
              </Button>
            </div>
          </form>
        </Panel>
      ) : null}
    </Frame>
  );
}

function EntryNotice({ invoice, done }: { invoice: ManualInvoice; done: boolean }) {
  const review = (
    <ButtonLink variant="secondary" href={`/review/${invoice.invoiceId}`}>
      Open the review screen
    </ButtonLink>
  );
  if (invoice.locked === "replaced") {
    return (
      <Notice tone="info" style={{ marginBottom: 18 }} action={review}>
        This invoice was replaced by a new read. It is view-only.
      </Notice>
    );
  }
  if (invoice.locked === "set_aside") {
    return (
      <Notice tone="warn" title="Set aside" style={{ marginBottom: 18 }} action={review}>
        Set aside by {invoice.setAside?.by}. Reason: {invoice.setAside?.reason}. Undo it on the review screen to keep entering values.
      </Notice>
    );
  }
  if (invoice.locked === "approved") {
    return (
      <Notice tone="success" style={{ marginBottom: 18 }} action={review}>
        This invoice is approved. Change it on the review screen.
      </Notice>
    );
  }
  return (
    <Notice tone={done ? "success" : "info"} style={{ marginBottom: 18 }} action={review}>
      {done
        ? "Every value is entered. Mark each page reviewed and approve it on the review screen, like any other invoice."
        : `Typed from a scan by ${invoice.startedBy}. It is reviewed and approved like any other invoice. Saving a value does not mark a page reviewed.`}
    </Notice>
  );
}

const LINE_INPUTS = [
  { field: "container", label: "Container" },
  { field: "charged_from", label: "From" },
  { field: "charged_to", label: "To" },
  { field: "days", label: "Days" },
  { field: "rate", label: "Rate" },
  { field: "amount", label: "Amount" },
] as const;

function LinesPanel({
  invoice,
  shown,
  page,
  locked,
  busy,
  run,
}: {
  invoice: ManualInvoice;
  shown: number | null;
  page: number;
  locked: boolean;
  busy: boolean;
  run: Run;
}) {
  // Each field keeps the page it was typed from, like the elements above.
  const [line, setLine] = useState<Record<string, Draft>>({});
  const fields = ["charge", ...LINE_INPUTS.map((input) => input.field)];
  const ready = fields.every((field) => (line[field]?.value.trim() ?? "") !== "");
  const editable = !busy && shown !== null;
  const type = (field: string, value: string) => {
    if (shown === null) return;
    setLine((current) => ({ ...current, [field]: { value, page: shown } }));
  };
  return (
    <Panel title="Charge lines" side={`${invoice.lines.length} entered`}>
      {invoice.lines.length === 0 ? (
        <p className={styles.lead}>No charge line yet. Approval needs at least one.</p>
      ) : (
        <ul className={styles.lines}>
          {invoice.lines.map((item) => (
            <li key={item.lineId}>
              <span className={styles.mono}>{item.container}</span> · {item.charge} · {item.chargedFrom} to {item.chargedTo} · {item.days} days ·{" "}
              {item.rate} · <strong>{item.amount} {invoice.header.currency.value}</strong>
            </li>
          ))}
        </ul>
      )}
      {locked ? null : (
        <form
          className={`${styles.form} ${styles.lineForm}`}
          onSubmit={(event) => {
            event.preventDefault();
            if (busy || !ready) return;
            const sent: Record<string, { value: string; page: number }> = {};
            for (const field of fields) {
              const draft = line[field] as Draft;
              sent[field] = { value: draft.value.trim(), page: draft.page };
            }
            run(saveManual(invoice.documentId, invoice.invoiceId, invoice.reviewRevision, [{ kind: "add_line", fields: sent }]), {
              after: () => setLine({}),
            });
          }}
        >
          <Field
            kind="select"
            label="Charge"
            name="charge"
            value={line.charge?.value ?? ""}
            options={[
              { value: "", label: "Choose" },
              { value: "demurrage", label: "Demurrage" },
              { value: "detention", label: "Detention" },
            ]}
            disabled={!editable}
            onChange={(event) => type("charge", event.target.value)}
            {...withHint(draftHint(line.charge))}
          />
          {LINE_INPUTS.map((input) => (
            <Field
              key={input.field}
              kind="text"
              label={input.label}
              name={`line_${input.field}`}
              value={line[input.field]?.value ?? ""}
              autoComplete="off"
              disabled={!editable}
              onChange={(event) => type(input.field, event.target.value)}
              {...withHint(draftHint(line[input.field]))}
            />
          ))}
          <div className={styles.actions}>
            <span className={styles.note}>{shown === null ? loadingNote(page) : "Each value is saved with the page it was typed from."}</span>
            <Button type="submit" variant="secondary" disabled={busy || !ready} className={styles.push}>
              Add charge line
            </Button>
          </div>
        </form>
      )}
    </Panel>
  );
}

function hintOf(element: EntryElement): string | undefined {
  if (element.state === "present") return element.page === null ? "Entered" : `Entered from page ${element.page}`;
  if (element.state === "not_printed") return NOT_PRINTED;
  return undefined;
}
