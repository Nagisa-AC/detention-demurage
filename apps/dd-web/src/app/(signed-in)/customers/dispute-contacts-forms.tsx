"use client";

import { useState, type ReactNode } from "react";
import { Button, Field, Notice } from "ui";
import type { ContactChannel, ContactField, ContactRow, ContactScope } from "../../../dispute-contacts";
import { useKeptForm } from "../kept-form";
import { retireContact, saveDisputeContact, type ContactFormState } from "./dispute-contacts-actions";
import styles from "./dispute-contacts.module.css";

const initial: ContactFormState = { message: "" };
const saved = (state: ContactFormState) => state.message === "Contact saved." || state.message === "Contact retired.";

const CHANNELS = [
  { value: "email", label: "Email" },
  { value: "carrier_portal", label: "Carrier portal" },
] as const;

const CHARGE_TYPES = [
  { value: "both", label: "Demurrage and detention" },
  { value: "demurrage", label: "Demurrage only" },
  { value: "detention", label: "Detention only" },
] as const;

const SCOPES = [
  { value: "all_invoices", label: "All of this carrier's invoices" },
  { value: "limited", label: "Only some invoices (another limit)" },
] as const;

/** The error prop for one field. Empty when the refusal is about another field or the whole form. */
function errorFor(state: ContactFormState, field: ContactField): { error?: string } {
  return state.field === field ? { error: state.message } : {};
}

/** A refusal that names no field, or a success, shows under the button. A field's own error shows under the field. */
function FormStatus({ state }: { state: ContactFormState }) {
  if (state.message === "" || state.field !== undefined) return null;
  return <Notice tone={saved(state) ? "success" : "error"} role="status" title={state.message} />;
}

/** Adds a contact for one carrier. With `replaces`, records a new row in place of that current one. */
export function ContactForm({ customerId, billerId, replaces }: { customerId: string; billerId: string; replaces?: ContactRow }) {
  const [state, form, pending] = useKeptForm(saveDisputeContact, initial, saved);
  const [channel, setChannel] = useState<ContactChannel>(replaces?.channel ?? "email");
  const [scope, setScope] = useState<ContactScope>(replaces?.scope ?? "all_invoices");
  return (
    <form className={styles.form} {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="billerId" value={billerId} />
      <input type="hidden" name="replaces" value={replaces?.id ?? ""} />
      <Field
        kind="select"
        label="Submission method"
        name="channel"
        options={CHANNELS}
        value={channel}
        onChange={(event) => setChannel(event.target.value === "carrier_portal" ? "carrier_portal" : "email")}
      />
      {channel === "email" ? (
        <Field
          key="email"
          kind="text"
          type="email"
          label="Email address"
          name="destination"
          required
          autoComplete="off"
          defaultValue={replaces?.email ?? ""}
          hint="One address."
          {...errorFor(state, "destination")}
        />
      ) : (
        <Field
          key="portal"
          kind="text"
          type="url"
          label="Portal link"
          name="destination"
          required
          autoComplete="off"
          defaultValue={replaces?.portalUrl ?? ""}
          hint="Starts with https://."
          {...errorFor(state, "destination")}
        />
      )}
      <Field
        kind="select"
        label="Charges"
        name="chargeType"
        options={CHARGE_TYPES}
        defaultValue={replaces?.chargeType ?? "both"}
        hint="A contact for one charge type is used only when every charge line on the invoice is that type."
      />
      <Field
        kind="text"
        label="Office or desk"
        name="office"
        autoComplete="off"
        defaultValue={replaces?.office ?? ""}
        hint={'Optional. The carrier office or desk that takes these disputes, such as "Rail" or "New York". Leave blank for any office. A contact for one office is never chosen automatically.'}
        {...errorFor(state, "office")}
      />
      <Field
        kind="select"
        label="Applies to"
        name="scope"
        options={SCOPES}
        value={scope}
        onChange={(event) => setScope(event.target.value === "limited" ? "limited" : "all_invoices")}
        hint="Choose only some invoices for a limit that is not a charge type or an office, such as one trade lane or one account. Use the fields above for those."
      />
      {scope === "limited" ? (
        <Field
          kind="text"
          label="Where it applies"
          name="scopeNote"
          required
          defaultValue={replaces?.scopeNote ?? ""}
          hint="Such as one trade lane or one account. A contact for only some invoices is never chosen automatically."
          {...errorFor(state, "scopeNote")}
        />
      ) : null}
      <Field
        kind="text"
        label="Where this came from"
        name="sourceRef"
        required
        defaultValue={replaces?.sourceRef ?? ""}
        hint="The page, tariff rule or message that gives this contact."
        {...errorFor(state, "sourceRef")}
      />
      <div className={styles.actions}>
        <Button type="submit" variant="primary" disabled={pending}>
          {replaces === undefined ? "Add contact" : "Save replacement"}
        </Button>
      </div>
      <FormStatus state={state} />
    </form>
  );
}

export function RetireForm({ customerId, contactId }: { customerId: string; contactId: string }) {
  const [state, form, pending] = useKeptForm(retireContact, initial, saved);
  return (
    <form className={styles.form} {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="contactId" value={contactId} />
      <Field
        kind="text"
        label="Reason"
        name="reason"
        required
        hint="Kept in the history. Drafts already written keep the contact they used."
        {...errorFor(state, "reason")}
      />
      <div className={styles.actions}>
        <Button type="submit" variant="destructive" disabled={pending}>
          Retire contact
        </Button>
      </div>
      <FormStatus state={state} />
    </form>
  );
}

/**
 * One current contact: its details on the left, Replace and Retire as buttons on the right, and the chosen form
 * below across the full width. Only one of the two forms is open at a time.
 */
export function ContactRowActions({ customerId, billerId, row, children }: { customerId: string; billerId: string; row: ContactRow; children: ReactNode }) {
  const [open, setOpen] = useState<"replace" | "retire" | null>(null);
  const panel = `contact-${row.id}-panel`;
  const toggle = (next: "replace" | "retire") => setOpen((now) => (now === next ? null : next));
  return (
    <li className={styles.row}>
      <div className={styles.rowTop}>
        <div className={styles.rowMain}>{children}</div>
        <div className={styles.rowActions}>
          <Button type="button" variant="secondary" aria-expanded={open === "replace"} aria-controls={panel} onClick={() => toggle("replace")}>
            Replace
          </Button>
          <Button type="button" variant="secondary" aria-expanded={open === "retire"} aria-controls={panel} onClick={() => toggle("retire")}>
            Retire
          </Button>
        </div>
      </div>
      <div id={panel} className={styles.rowPanel} hidden={open === null}>
        {open === "replace" ? <ContactForm customerId={customerId} billerId={billerId} replaces={row} /> : null}
        {open === "retire" ? <RetireForm customerId={customerId} contactId={row.id} /> : null}
      </div>
    </li>
  );
}
