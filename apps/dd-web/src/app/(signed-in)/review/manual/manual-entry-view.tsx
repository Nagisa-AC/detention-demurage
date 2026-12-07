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

const HINT = "Type each value as printed. Mark an element missing only after checking every page.";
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

type Header = { invoice_number: string; billing_party: string; billed_party: string; currency: string };

/** The I08 frame: crumb, title, the page image on the left and the entry panel on the right. */
function Frame({
  customer,
  fileName,
  pageCount,
  pdfUrl,
  page,
  onPage,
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
          <PdfPane url={pdfUrl} pageCount={pageCount} page={page} query="" onPage={onPage} caption={HINT} />
        </div>
        <div className={reviewStyles.stack}>{children}</div>
      </div>
    </div>
  );
}

/** Before entry starts: the four header values, typed from the page shown. They create the invoice. */
export function ManualStart({ source }: { source: StartSource }) {
  const router = useRouter();
  const [page, setPage] = useState(1);
  const [header, setHeader] = useState<Header>({ invoice_number: "", billing_party: "", billed_party: "", currency: "" });
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const ready = Object.values(header).every((value) => value.trim() !== "");
  const set = (field: keyof Header) => (event: React.ChangeEvent<HTMLInputElement>) =>
    setHeader((current) => ({ ...current, [field]: event.target.value }));
  return (
    <Frame
      customer={source.customer}
      fileName={source.fileName}
      pageCount={source.pageCount}
      pdfUrl={`/api/review/${source.customerId}/documents/${source.documentId}/pdf`}
      page={page}
      onPage={(next) => next >= 1 && next <= source.pageCount && setPage(next)}
      pill="Not started"
    >
      <Panel title="Enter the invoice" side={`page ${page}`}>
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault();
            if (busy || !ready) return;
            setBusy(true);
            startManual(source.documentId, source.runId, source.stamp, page, header)
              .then((result) => {
                setMessage(result.message);
                if (result.message === "") router.refresh();
              })
              .finally(() => setBusy(false));
          }}
        >
          <p className={styles.lead}>Start with the header as printed on page {page}. Saving creates the invoice for review.</p>
          <Field kind="text" label="Invoice number" name="invoice_number" value={header.invoice_number} onChange={set("invoice_number")} autoComplete="off" />
          <Field kind="text" label="Carrier, as printed" name="billing_party" value={header.billing_party} onChange={set("billing_party")} autoComplete="off" />
          <Field kind="text" label="Billed party" name="billed_party" value={header.billed_party} onChange={set("billed_party")} autoComplete="off" />
          <Field kind="text" label="Currency" name="currency" value={header.currency} onChange={set("currency")} placeholder="USD" maxLength={3} autoComplete="off" />
          {message === "" ? null : <p className={styles.error} role="alert">{message}</p>}
          <div className={styles.actions}>
            <Button type="submit" variant="primary" disabled={busy || !ready} className={styles.push}>
              Save and next
            </Button>
          </div>
        </form>
      </Panel>
    </Frame>
  );
}

/** After entry starts: every applicable element, the carrier and the charge lines. */
export function ManualEntryForm({ invoice, carrier }: { invoice: ManualInvoice; carrier: CarrierChoice }) {
  const router = useRouter();
  const [page, setPage] = useState(1);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [focused, setFocused] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [asideReason, setAsideReason] = useState("");
  const locked = invoice.locked !== null;
  const done = invoice.entered === invoice.applicable && invoice.lines.length > 0;
  const showPage = (next: number) => {
    if (next >= 1 && next <= invoice.pageCount) setPage(next);
  };
  const run = (pending: Promise<{ message: string }>, after?: () => void) => {
    setBusy(true);
    pending
      .then((result) => {
        setMessage(result.message);
        if (result.message === "") {
          setTyped({});
          setConfirming(false);
          after?.();
          router.refresh();
        }
      })
      .finally(() => setBusy(false));
  };
  const valueOf = (key: string, stored: string) => typed[key] ?? stored;
  const elements = invoice.elements.filter((element) => element.state !== "not_applicable");
  const focusedElement = elements.find((element) => element.key === focused) ?? null;

  const commands = (): unknown[] => {
    const out: unknown[] = [];
    for (const field of ["invoice_number", "billed_party"] as const) {
      const value = typed[`header.${field}`];
      if (value !== undefined && value.trim() !== "" && value.trim() !== invoice.header[field].value) {
        out.push({ kind: "header", field, action: "correct", value: value.trim(), page });
      }
    }
    for (const element of elements) {
      const value = typed[element.key];
      if (value === undefined || value.trim() === "" || value.trim() === (element.text ?? "")) continue;
      out.push({ kind: "element", key: element.key, action: element.state === "present" ? "correct" : "mark_present", text: value.trim(), page });
    }
    return out;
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
      pill={`${invoice.entered} of ${invoice.applicable} entered`}
      notice={<EntryNotice invoice={invoice} done={done} />}
    >
      <Panel title="Enter the invoice" side={`page ${page}`}>
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault();
            if (busy || locked) return;
            if (pending.length === 0) {
              showPage(page + 1);
              return;
            }
            run(saveManual(invoice.documentId, invoice.invoiceId, invoice.reviewRevision, pending), () => showPage(page + 1));
          }}
        >
          <Field
            kind="text"
            label="Invoice number"
            name="invoice_number"
            value={valueOf("header.invoice_number", invoice.header.invoice_number.value)}
            onChange={(event) => setTyped((current) => ({ ...current, "header.invoice_number": event.target.value }))}
            onFocus={() => setFocused(null)}
            disabled={locked}
            autoComplete="off"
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
              {...(hintOf(element) === undefined ? {} : { hint: hintOf(element) as string })}
              onChange={(event) => setTyped((current) => ({ ...current, [element.key]: event.target.value }))}
              onFocus={() => {
                setFocused(element.key);
                setConfirming(false);
              }}
              disabled={locked}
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
              {pending.length === 0 && page < invoice.pageCount ? "Next page" : "Save and next"}
            </Button>
          </div>
        </form>
      </Panel>
      <LinesPanel invoice={invoice} page={page} locked={locked} busy={busy} run={run} />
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
            <Field kind="text" label="Reason for setting aside" name="reason" value={asideReason} maxLength={500} onChange={(event) => setAsideReason(event.target.value)} />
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
  page,
  locked,
  busy,
  run,
}: {
  invoice: ManualInvoice;
  page: number;
  locked: boolean;
  busy: boolean;
  run: (pending: Promise<{ message: string }>, after?: () => void) => void;
}) {
  const empty = { container: "", charge: "", charged_from: "", charged_to: "", days: "", rate: "", amount: "" };
  const [line, setLine] = useState<Record<string, string>>(empty);
  const ready = Object.values(line).every((value) => value.trim() !== "");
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
            const fields: Record<string, { value: string; page: number }> = {};
            for (const [field, value] of Object.entries(line)) fields[field] = { value: value.trim(), page };
            run(saveManual(invoice.documentId, invoice.invoiceId, invoice.reviewRevision, [{ kind: "add_line", fields }]), () => setLine(empty));
          }}
        >
          <Field
            kind="select"
            label="Charge"
            name="charge"
            value={line.charge}
            options={[
              { value: "", label: "Choose" },
              { value: "demurrage", label: "Demurrage" },
              { value: "detention", label: "Detention" },
            ]}
            onChange={(event) => setLine((current) => ({ ...current, charge: event.target.value }))}
          />
          {LINE_INPUTS.map((input) => (
            <Field
              key={input.field}
              kind="text"
              label={input.label}
              name={`line_${input.field}`}
              value={line[input.field] ?? ""}
              autoComplete="off"
              onChange={(event) => setLine((current) => ({ ...current, [input.field]: event.target.value }))}
            />
          ))}
          <div className={styles.actions}>
            <span className={styles.note}>Saved as typed from page {page}.</span>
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
