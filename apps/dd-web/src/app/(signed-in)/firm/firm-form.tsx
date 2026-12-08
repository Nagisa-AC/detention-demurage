"use client";

import { Button, Field, Notice } from "ui";
import { useKeptForm } from "../kept-form";
import { saveFirm, type FirmFormState } from "./save-firm";
import styles from "./firm.module.css";

const initial: FirmFormState = { message: "" };
const saved = (state: FirmFormState) => state.message.startsWith("Saved version") || state.message === "No change to save.";

export function FirmForm({
  firmName,
  cityState,
  replyTo,
  signerName,
  signerTitle,
}: {
  firmName: string;
  cityState: string;
  replyTo: string;
  signerName: string;
  signerTitle: string;
}) {
  const [state, form, pending] = useKeptForm(saveFirm, initial, saved);
  return (
    <form className={styles.form} {...form}>
      <Field kind="text" label="Firm name" name="firmName" defaultValue={firmName} autoComplete="organization" hint="Printed at the top of the client's report." />
      <Field kind="text" label="City and state" name="cityState" defaultValue={cityState} autoComplete="address-level2" hint="Printed with the firm name." />
      <Field kind="text" label="Reply-to email" name="replyTo" defaultValue={replyTo} autoComplete="email" hint="The address on the report." />
      <Field kind="text" label="Signer" name="signerName" defaultValue={signerName} autoComplete="name" hint="The name in the report signature." />
      <Field kind="text" label="Title" name="signerTitle" defaultValue={signerTitle} autoComplete="organization-title" hint="The title under the signature." />
      <div className={styles.actions}>
        <Button type="submit" variant="primary" disabled={pending}>
          Save firm profile
        </Button>
      </div>
      {state.message === "" ? null : (
        <Notice tone={saved(state) ? "success" : "error"} role="status" title={state.message} />
      )}
    </form>
  );
}
