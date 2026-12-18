"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Button, Field, Notice } from "ui";
import type { RepresentationField } from "../../../dispute-representation";
import { useKeptForm } from "../kept-form";
import {
  addApproverAction,
  removeApproverAction,
  retireRepresentationAction,
  revokeAuthorizationAction,
  saveLegalName,
  saveRepresentation,
  type RepresentationFormState,
} from "./representation-actions";
import styles from "./dispute-contacts.module.css";

const initial: RepresentationFormState = { message: "" };
const DONE = new Set([
  "Legal name saved.",
  "Authorization revoked.",
  "Approver added.",
  "Approver removed.",
  "Representation saved.",
  "Representation retired.",
]);
const saved = (state: RepresentationFormState) => DONE.has(state.message);

function errorFor(state: RepresentationFormState, field: RepresentationField): { error?: string } {
  return state.field === field ? { error: state.message } : {};
}

function FormStatus({ state }: { state: RepresentationFormState }) {
  if (state.message === "" || state.field !== undefined) return null;
  return <Notice tone={saved(state) ? "success" : "error"} role="status" title={state.message} />;
}

export function LegalNameForm({ customerId, current }: { customerId: string; current: { id: string; legalName: string; aliases: string[] } | null }) {
  const [state, form, pending] = useKeptForm(saveLegalName, initial, saved);
  return (
    <form className={styles.form} {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="replaces" value={current?.id ?? ""} />
      <Field
        kind="text"
        label="Legal name"
        name="legalName"
        required
        autoComplete="off"
        defaultValue={current?.legalName ?? ""}
        hint="Exactly as registered. The dispute email names it."
        {...errorFor(state, "legalName")}
      />
      <label className={styles.note} htmlFor={`aliases-${customerId}`}>
        Other names this customer is billed as, one per line (optional, up to 10)
      </label>
      <textarea id={`aliases-${customerId}`} name="aliases" rows={3} defaultValue={current?.aliases.join("\n") ?? ""} />
      {state.field === "aliases" ? <p className={styles.warn}>{state.message}</p> : null}
      <Field
        kind="text"
        label="Where it was checked"
        name="source"
        required
        autoComplete="off"
        hint="Such as the state business registry entry or the signed agreement."
        {...errorFor(state, "source")}
      />
      <div className={styles.actions}>
        <Button type="submit" variant="primary" disabled={pending}>
          {current === null ? "Save legal name" : "Save new legal name"}
        </Button>
      </div>
      {current === null ? null : (
        <p className={styles.note}>A new legal name means the current authorization no longer applies. A new one, signed under the new name, is needed before any dispute is sent.</p>
      )}
      <FormStatus state={state} />
    </form>
  );
}

export function ReasonForm({
  kind,
  customerId,
  id,
  label,
}: {
  kind: "revoke" | "remove_approver" | "retire_representation";
  customerId: string;
  id: string;
  label: string;
}) {
  const action = kind === "revoke" ? revokeAuthorizationAction : kind === "remove_approver" ? removeApproverAction : retireRepresentationAction;
  const idName = kind === "revoke" ? "authorizationId" : kind === "remove_approver" ? "approverId" : "representationId";
  const [state, form, pending] = useKeptForm(action, initial, saved);
  return (
    <form className={styles.form} {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name={idName} value={id} />
      <Field kind="text" label="Reason" name="reason" required autoComplete="off" {...errorFor(state, "reason")} />
      <div className={styles.actions}>
        <Button type="submit" variant="secondary" disabled={pending}>
          {label}
        </Button>
      </div>
      <FormStatus state={state} />
    </form>
  );
}

export function AddApproverForm({
  customerId,
  authorizationId,
  users,
}: {
  customerId: string;
  authorizationId: string;
  users: readonly { id: string; email: string }[];
}) {
  const [state, form, pending] = useKeptForm(addApproverAction, initial, saved);
  return (
    <form className={styles.form} {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="authorizationId" value={authorizationId} />
      <Field
        kind="select"
        label="Portal user"
        name="portalUserId"
        options={[{ value: "", label: "Choose a person" }, ...users.map((user) => ({ value: user.id, label: user.email }))]}
        defaultValue=""
        hint="Only someone the signed authorization names."
        {...errorFor(state, "portalUser")}
      />
      <div className={styles.actions}>
        <Button type="submit" variant="primary" disabled={pending}>
          Add approver
        </Button>
      </div>
      <FormStatus state={state} />
    </form>
  );
}

const CHANNELS = [
  { value: "email", label: "Email" },
  { value: "carrier_portal", label: "Carrier portal" },
] as const;

const REQUIREMENTS = [
  { value: "general_confirmation", label: "A general confirmation is enough" },
  { value: "customer_registration", label: "A registration for this customer" },
] as const;

/**
 * Records one carrier's acceptance on one channel. There is no shared carrier identity, so nothing can check that
 * the chosen confirmation is really from this biller: the form shows the confirmation's own carrier label beside
 * the biller and asks staff to confirm the pairing. The database refuses the write without that confirmation.
 */
export function RepresentationForm({
  customerId,
  billerId,
  billerLabel,
  channel,
  replaces,
  evidence,
}: {
  customerId: string;
  billerId: string;
  billerLabel: string;
  channel?: "email" | "carrier_portal";
  replaces?: string;
  evidence: readonly { id: string; label: string; carrierLabel: string }[];
}) {
  const [state, form, pending] = useKeptForm(saveRepresentation, initial, saved);
  const [chosenChannel, setChosenChannel] = useState<string>(channel ?? "email");
  const [evidenceId, setEvidenceId] = useState("");
  const chosen = evidence.find((item) => item.id === evidenceId) ?? null;
  const channelLabel = CHANNELS.find((item) => item.value === chosenChannel)?.label.toLowerCase() ?? chosenChannel;
  return (
    <form className={styles.form} {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="billerId" value={billerId} />
      <input type="hidden" name="replaces" value={replaces ?? ""} />
      {channel === undefined ? (
        <Field
          kind="select"
          label="Channel"
          name="channel"
          options={CHANNELS}
          value={chosenChannel}
          onChange={(event) => setChosenChannel(event.target.value)}
        />
      ) : (
        <input type="hidden" name="channel" value={channel} />
      )}
      <Field
        kind="select"
        label="What the carrier requires"
        name="requirement"
        options={REQUIREMENTS}
        defaultValue="general_confirmation"
        hint="A carrier that needs a registration per customer is never satisfied by a general confirmation."
      />
      <Field
        kind="select"
        label="Carrier's confirmation"
        name="evidenceId"
        options={[{ value: "", label: "Choose a stored confirmation" }, ...evidence.map((item) => ({ value: item.id, label: item.label }))]}
        value={evidenceId}
        onChange={(event) => setEvidenceId(event.target.value)}
        {...errorFor(state, "evidence")}
      />
      <dl className={styles.pairing} aria-label="Carrier and confirmation">
        <dt>Carrier</dt>
        <dd>{billerLabel}</dd>
        <dt>Confirmation names</dt>
        <dd>{chosen === null ? "Choose a confirmation" : chosen.carrierLabel}</dd>
      </dl>
      {/* A new key whenever the evidence or channel changes remounts the checkbox unticked: staff confirm the
          selection actually submitted. */}
      <Field
        key={`${evidenceId}:${chosenChannel}`}
        kind="checkbox"
        label={`This confirmation is from ${billerLabel} for ${channelLabel}`}
        name="evidenceConfirmed"
        value="yes"
        required
        hint="Check the file. The confirmation's carrier is not matched to this carrier automatically."
        {...errorFor(state, "evidenceConfirmed")}
      />
      <Field kind="text" type="date" label="Accepted on" name="acceptedOn" required {...errorFor(state, "acceptedOn")} />
      <div className={styles.actions}>
        <Button type="submit" variant="primary" disabled={pending}>
          {replaces === undefined ? "Record representation" : "Record again"}
        </Button>
      </div>
      <FormStatus state={state} />
    </form>
  );
}

const EXPIRES = "This upload was not accepted. The incoming object expires within a day.";
const MAX_BYTES = 20 * 1024 * 1024;

/** Uploads the signed authorization PDF and records it, signed under the current legal name. */
export function AuthorizationUploadForm({
  customerId,
  legalNameId,
  replaces,
  carriers,
}: {
  customerId: string;
  legalNameId: string;
  replaces: string | null;
  carriers: readonly { partyId: string; label: string }[];
}) {
  const upload = useUpload();
  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const covers = data.getAll("covers").filter((item): item is string => typeof item === "string");
    await upload.run(form, "authorization", ["application/pdf"], {
      customerId,
      replaces,
      legalNameId,
      signedOn: field(data, "signedOn"),
      validFrom: field(data, "validFrom"),
      validUntil: field(data, "validUntil"),
      covers,
      signerName: field(data, "signerName"),
      signerTitle: field(data, "signerTitle"),
    });
  }
  return (
    <form className={styles.form} onSubmit={onSubmit}>
      <div className="fld">
        <label htmlFor={`authorization-file-${customerId}`}>Signed authorization (PDF)</label>
        <input id={`authorization-file-${customerId}`} name="file" type="file" accept="application/pdf,.pdf" />
      </div>
      <Field kind="text" type="date" label="Signed on" name="signedOn" required />
      <Field kind="text" type="date" label="Valid from" name="validFrom" required />
      <Field kind="text" type="date" label="Valid until" name="validUntil" required hint="The last day it applies, New York time." />
      <fieldset className={styles.form}>
        <legend className={styles.note}>Carriers it covers</legend>
        {carriers.map((carrier) => (
          <Field key={carrier.partyId} kind="checkbox" label={carrier.label} name="covers" value={carrier.partyId} />
        ))}
      </fieldset>
      <Field kind="text" label="Signed by" name="signerName" required autoComplete="off" />
      <Field kind="text" label="Signer's title" name="signerTitle" required autoComplete="off" />
      <div className={styles.actions}>
        <Button type="submit" variant="primary" disabled={upload.busy}>
          {replaces === null ? "Upload and record" : "Upload and record a new authorization"}
        </Button>
      </div>
      {upload.message === "" ? null : <Notice tone={upload.done ? "success" : "info"} role="status" title={upload.message} />}
    </form>
  );
}

const SCOPES = [
  { value: "general", label: "General: the carrier accepts Tidemark for all customers" },
  { value: "customer_specific", label: "For this customer only" },
] as const;

/** Uploads a carrier's confirmation that it accepts Tidemark as representative. */
export function EvidenceUploadForm({ customerId }: { customerId: string }) {
  const upload = useUpload();
  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    await upload.run(form, "carrier_evidence", ["application/pdf", "image/png", "image/jpeg"], {
      customerId,
      scope: field(data, "scope"),
      carrierLabel: field(data, "carrierLabel"),
      receivedOn: field(data, "receivedOn"),
    });
  }
  return (
    <form className={styles.form} onSubmit={onSubmit}>
      <div className="fld">
        <label htmlFor={`representation-file-${customerId}`}>Carrier's confirmation (PDF, PNG or JPEG)</label>
        <input id={`representation-file-${customerId}`} name="file" type="file" accept="application/pdf,image/png,image/jpeg,.pdf,.png,.jpg,.jpeg" />
      </div>
      <Field kind="select" label="Applies to" name="scope" options={SCOPES} defaultValue="general" />
      <Field kind="text" label="Carrier" name="carrierLabel" required autoComplete="off" hint="As the carrier names itself in the confirmation." />
      <Field kind="text" type="date" label="Received on" name="receivedOn" required />
      <div className={styles.actions}>
        <Button type="submit" variant="primary" disabled={upload.busy}>
          Upload confirmation
        </Button>
      </div>
      {upload.message === "" ? null : <Notice tone={upload.done ? "success" : "info"} role="status" title={upload.message} />}
    </form>
  );
}

function useUpload() {
  const router = useRouter();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  async function run(form: HTMLFormElement, purpose: "authorization" | "carrier_evidence", types: readonly string[], fields: Record<string, unknown>) {
    if (busy) return;
    setDone(false);
    const input = form.elements.namedItem("file");
    const file = input instanceof HTMLInputElement ? input.files?.[0] : undefined;
    if (file === undefined || !types.includes(file.type)) {
      setMessage(purpose === "authorization" ? "Choose a PDF." : "Choose a PDF, PNG, or JPEG.");
      return;
    }
    if (file.size < 1 || file.size > MAX_BYTES) {
      setMessage(file.size > MAX_BYTES ? "This file is over 20 MB. No upload was started." : "Choose a file.");
      return;
    }
    setBusy(true);
    setMessage("Checking the file.");
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      const sha256 = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      const issued = await postJson("/api/representation-files", {
        purpose,
        customerId: fields.customerId,
        sha256,
        byteSize: bytes.byteLength,
        contentType: file.type,
      });
      if (!issued.ok) return setMessage(issued.message);
      if (typeof issued.value.url !== "string" || typeof issued.value.uploadId !== "string") return setMessage("Upload is not configured.");
      const put = await fetch(issued.value.url, {
        method: "PUT",
        headers: { "content-type": file.type, "x-amz-checksum-sha256": hexToBase64(sha256) },
        body: bytes,
      });
      if (!put.ok) return setMessage(EXPIRES);
      const confirmed = await postJson("/api/representation-files/confirm", {
        ...fields,
        purpose,
        uploadId: issued.value.uploadId,
        sha256,
        byteSize: bytes.byteLength,
        contentType: file.type,
      });
      if (!confirmed.ok) return setMessage(confirmed.message);
      setDone(true);
      setMessage(purpose === "authorization" ? "Authorization recorded." : "Confirmation stored.");
      form.reset();
      router.refresh();
    } catch {
      setMessage(EXPIRES);
    } finally {
      setBusy(false);
    }
  }
  return { message, busy, done, run };
}

function field(data: FormData, name: string): string {
  const value = data.get(name);
  return typeof value === "string" ? value : "";
}

async function postJson(path: string, body: unknown): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; message: string }> {
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  let value: Record<string, unknown> = {};
  try {
    value = (await response.json()) as Record<string, unknown>;
  } catch {
    // No body: the status says enough.
  }
  if (!response.ok) return { ok: false, message: typeof value.error === "string" ? value.error : "This was not accepted. Sign in again if it keeps happening." };
  return { ok: true, value };
}

function hexToBase64(hex: string): string {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
