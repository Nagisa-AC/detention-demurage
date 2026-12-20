"use client";

import { useId } from "react";
import { Button, Notice } from "ui";
import { configIdFromName, type SampleConversionRow } from "../../../samples";
import { useKeptForm } from "../kept-form";
import { cancelConversion, makeCustomer, retryConversion, type SampleFormState } from "./sample-actions";
import styles from "./samples.module.css";

const initial: SampleFormState = { message: "", ok: false };
const done = (state: { ok: boolean }) => state.ok;

/**
 * Make customer (E3b-1b). While a conversion is open the prospect cannot change. No authorization is recorded here:
 * disputes stay refused until staff record a signed authorization on the customer's page.
 */
export function SampleConversionPanel({
  submissionId,
  company,
  canStart,
  conversions,
}: {
  submissionId: string;
  company: string;
  /** False after day 26, or while a conversion is open or done. */
  canStart: boolean;
  conversions: readonly SampleConversionRow[];
}) {
  const [made, makeForm, making] = useKeptForm(makeCustomer, initial, done);
  const base = useId();
  return (
    <div className={styles.share}>
      {canStart ? (
        <form className={styles.form} {...makeForm}>
          <input type="hidden" name="submissionId" value={submissionId} />
          <div>
            <label className={styles.label} htmlFor={`${base}-name`}>
              Customer name
            </label>
            <input id={`${base}-name`} className={styles.linkInput} name="displayName" defaultValue={company} required maxLength={200} />
          </div>
          <div>
            <label className={styles.label} htmlFor={`${base}-config`}>
              Config id
            </label>
            <input id={`${base}-config`} className={styles.linkInput} name="configId" defaultValue={configIdFromName(company)} required maxLength={63} />
          </div>
          <div>
            <label className={styles.label} htmlFor={`${base}-agreement`}>
              Agreement reference
            </label>
            <input
              id={`${base}-agreement`}
              className={styles.linkInput}
              name="agreement"
              placeholder="Engagement letter signed 2027-01-05"
              required
              maxLength={500}
            />
          </div>
          <label className={styles.check} htmlFor={`${base}-agreed`}>
            <input id={`${base}-agreed`} type="checkbox" name="agreed" value="yes" required />
            <span>The prospect agreed to become a customer.</span>
          </label>
          <p className={styles.note}>
            The files are copied to the customer&apos;s storage and the sample report link stops working. Disputes stay
            off until you record a signed authorization.
          </p>
          <div className={styles.actions}>
            <Button type="submit" variant="primary" disabled={making}>
              Make customer
            </Button>
          </div>
          {made.message === "" ? null : <Notice tone={made.ok ? "success" : "error"} role="status" title={made.message} />}
        </form>
      ) : null}
      {conversions.length === 0 ? null : (
        <ul className={styles.list}>
          {conversions.map((conversion) => (
            <ConversionRow key={conversion.id} conversion={conversion} submissionId={submissionId} />
          ))}
        </ul>
      )}
    </div>
  );
}

function ConversionRow({ conversion, submissionId }: { conversion: SampleConversionRow; submissionId: string }) {
  const [cancelled, cancelForm, cancelling] = useKeptForm(cancelConversion, initial, done);
  const [retried, retryForm, retrying] = useKeptForm(retryConversion, initial, done);
  const message = cancelled.message !== "" ? cancelled : retried;
  const open = conversion.state === "queued" || conversion.state === "copying" || conversion.state === "failed";
  return (
    <li>
      {conversion.displayName} <span className={styles.mono}>({conversion.configId})</span>, asked by {conversion.requestedBy}{" "}
      {formatAt(conversion.requestedAt)}
      <span className={styles.sub}>{conversionState(conversion)}</span>
      <span className={styles.sub}>Agreement: {conversion.agreement}</span>
      {conversion.error === null || conversion.state === "done" ? null : <span className={styles.sub}>Last error: {conversion.error}</span>}
      {open ? (
        <span className={styles.actions}>
          {conversion.state === "failed" ? (
            <form {...retryForm}>
              <input type="hidden" name="submissionId" value={submissionId} />
              <input type="hidden" name="conversionId" value={conversion.id} />
              <Button type="submit" variant="secondary" disabled={cancelling || retrying}>
                Retry
              </Button>
            </form>
          ) : null}
          <form {...cancelForm}>
            <input type="hidden" name="submissionId" value={submissionId} />
            <input type="hidden" name="conversionId" value={conversion.id} />
            <Button type="submit" variant="quiet" disabled={cancelling || retrying || conversion.holding}>
              Cancel
            </Button>
          </form>
        </span>
      ) : null}
      {message.message === "" ? null : <Notice tone={message.ok ? "success" : "error"} role="status" title={message.message} />}
    </li>
  );
}

function conversionState(conversion: SampleConversionRow): string {
  const missing = conversion.missing === 0 ? "" : ` ${conversion.missing} expired report ${conversion.missing === 1 ? "file was" : "files were"} not copied.`;
  switch (conversion.state) {
    case "queued":
      return "Waiting to copy the files.";
    case "copying":
      return `Copying files: ${conversion.staged + conversion.missing} of ${conversion.files}.${conversion.holding ? "" : " Paused; the worker will try again."}`;
    case "failed":
      return "Failed three times. Retry it, or cancel it to reopen the sample audit.";
    case "cancelled":
      return `Cancelled by ${conversion.endedBy ?? ""}.`;
    case "done":
      return conversion.movedAt === null
        ? `Became a customer ${formatAt(conversion.finishedAt ?? conversion.requestedAt)}. Moving files: ${conversion.moved} of ${conversion.staged}.${missing}`
        : `Became a customer ${formatAt(conversion.finishedAt ?? conversion.requestedAt)}.${missing}`;
  }
}

/** The same format as formatSavedAt (settings.ts), which this client file cannot import. */
function formatAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const formatted = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
  return `${formatted} ET`;
}
