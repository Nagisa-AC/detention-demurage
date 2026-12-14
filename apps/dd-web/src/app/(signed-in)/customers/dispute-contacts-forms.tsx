"use client";

import { Button, Field, Notice } from "ui";
import type { ContactRow } from "../../../dispute-contacts";
import { useKeptForm } from "../kept-form";
import { retireContact, saveDisputeContact, type ContactFormState } from "./dispute-contacts-actions";
import styles from "./dispute-contacts.module.css";

const initial: ContactFormState = { message: "" };
const saved = (state: ContactFormState) => state.message === "Contact saved." || state.message === "Contact retired.";

const CHANNELS = [
  { value: "email", label: "Email address" },
  { value: "carrier_portal", label: "Carrier portal link" },
] as const;

const SCOPES = [
  { value: "all_invoices", label: "All of this carrier's invoices" },
  { value: "limited", label: "Only some invoices" },
] as const;

/** Adds a contact for one carrier. With `replaces`, records a new row in place of that current one. */
export function ContactForm({ customerId, billerId, replaces }: { customerId: string; billerId: string; replaces?: ContactRow }) {
  const [state, form, pending] = useKeptForm(saveDisputeContact, initial, saved);
  return (
    <form className={styles.form} {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="billerId" value={billerId} />
      <input type="hidden" name="replaces" value={replaces?.id ?? ""} />
      <Field kind="select" label="Sent by" name="channel" options={CHANNELS} defaultValue={replaces?.channel ?? "email"} />
      <Field
        kind="text"
        label="Email address or portal link"
        name="destination"
        required
        defaultValue={replaces?.email ?? replaces?.portalUrl ?? ""}
        hint="One email address, or a portal link that starts with https://."
      />
      <Field kind="select" label="Applies to" name="scope" options={SCOPES} defaultValue={replaces?.scope ?? "all_invoices"} />
      <Field
        kind="text"
        label="Where it applies"
        name="scopeNote"
        defaultValue={replaces?.scopeNote ?? ""}
        hint="Only for a contact that covers some invoices, such as one port or office. Such a contact is never chosen automatically."
      />
      <Field
        kind="text"
        label="Where this came from"
        name="sourceRef"
        required
        defaultValue={replaces?.sourceRef ?? ""}
        hint="The page, tariff rule or message that gives this contact."
      />
      <div className={styles.actions}>
        <Button type="submit" variant={replaces === undefined ? "primary" : "secondary"} disabled={pending}>
          {replaces === undefined ? "Add contact" : "Save replacement"}
        </Button>
      </div>
      {state.message === "" ? null : <Notice tone={saved(state) ? "success" : "error"} role="status" title={state.message} />}
    </form>
  );
}

export function RetireForm({ customerId, contactId }: { customerId: string; contactId: string }) {
  const [state, form, pending] = useKeptForm(retireContact, initial, saved);
  return (
    <form className={styles.form} {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="contactId" value={contactId} />
      <Field kind="text" label="Reason" name="reason" required hint="Kept in the history. Drafts already written keep the contact they used." />
      <div className={styles.actions}>
        <Button type="submit" variant="secondary" disabled={pending}>
          Retire contact
        </Button>
      </div>
      {state.message === "" ? null : <Notice tone={saved(state) ? "success" : "error"} role="status" title={state.message} />}
    </form>
  );
}
