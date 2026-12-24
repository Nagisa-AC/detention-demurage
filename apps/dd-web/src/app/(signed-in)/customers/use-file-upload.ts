"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

const EXPIRES = "This upload was not accepted. The incoming object expires within a day.";
/** The file was handed over and no answer came back: it may be recorded. */
export const UNKNOWN = "We don't know whether this was recorded. Reload this page and check before trying again.";
const MAX_BYTES = 20 * 1024 * 1024;

export type UploadKind = {
  purpose: "authorization" | "carrier_evidence" | "correspondence";
  types: readonly string[];
  confirmPath: string;
  /** Shown when no fitting file is chosen. */
  choose: string;
  /** Shown when it is recorded, unless the server says more. */
  done: string;
};

type Answer =
  | { ok: true; value: Record<string, unknown> }
  /** answered: the server said why. False for a server error without a reason, when the work may have been done. */
  | { ok: false; message: string; answered: boolean; value: Record<string, unknown> };

/**
 * Hashes the chosen file, PUTs it to incoming/ and asks the server to check and record it with the form's fields.
 * refused is the server's whole answer when it did not record the file, for a form that shows more than the message.
 */
export function useFileUpload() {
  const router = useRouter();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [refused, setRefused] = useState<Record<string, unknown> | null>(null);
  /** Returns the server's answer, refused or not. Undefined when it never answered. */
  async function run(form: HTMLFormElement, kind: UploadKind, fields: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    if (busy) return undefined;
    setDone(false);
    setRefused(null);
    let confirming = false;
    const input = form.elements.namedItem("file");
    const file = input instanceof HTMLInputElement ? input.files?.[0] : undefined;
    const contentType = file === undefined ? "" : fileType(file);
    if (file === undefined || !kind.types.includes(contentType)) {
      setMessage(kind.choose);
      return undefined;
    }
    if (file.size < 1 || file.size > MAX_BYTES) {
      setMessage(file.size > MAX_BYTES ? "This file is over 20 MB. No upload was started." : "Choose a file.");
      return undefined;
    }
    setBusy(true);
    setMessage("Checking the file.");
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      const sha256 = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      const issued = await postJson("/api/representation-files", {
        purpose: kind.purpose,
        customerId: fields.customerId,
        sha256,
        byteSize: bytes.byteLength,
        contentType,
      });
      if (!issued.ok) return void setMessage(issued.message);
      if (typeof issued.value.url !== "string" || typeof issued.value.uploadId !== "string") return void setMessage("Upload is not configured.");
      const put = await fetch(issued.value.url, {
        method: "PUT",
        headers: { "content-type": contentType, "x-amz-checksum-sha256": hexToBase64(sha256) },
        body: bytes,
      });
      if (!put.ok) return void setMessage(EXPIRES);
      confirming = true;
      const confirmed = await postJson(kind.confirmPath, {
        ...fields,
        purpose: kind.purpose,
        uploadId: issued.value.uploadId,
        sha256,
        byteSize: bytes.byteLength,
        contentType,
      });
      if (!confirmed.ok) {
        setRefused(confirmed.value);
        setMessage(confirmed.answered ? confirmed.message : UNKNOWN);
        return confirmed.value;
      }
      if (confirmed.value.accepted !== true) return void setMessage(UNKNOWN);
      setDone(true);
      setMessage(typeof confirmed.value.message === "string" ? confirmed.value.message : kind.done);
      form.reset();
      router.refresh();
      return confirmed.value;
    } catch {
      setMessage(confirming ? UNKNOWN : EXPIRES);
    } finally {
      setBusy(false);
    }
    return undefined;
  }
  /** Another file was chosen: what the server said about the last one no longer applies. */
  function forget() {
    setRefused(null);
  }
  return { message, busy, done, refused, run, forget };
}

/** Browsers do not all name the type of a saved email, so its extension does. */
function fileType(file: File): string {
  return file.name.toLowerCase().endsWith(".eml") ? "message/rfc822" : file.type;
}

async function postJson(path: string, body: unknown): Promise<Answer> {
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  let value: Record<string, unknown> = {};
  try {
    value = (await response.json()) as Record<string, unknown>;
  } catch {
    // No body: the status says enough.
  }
  if (!response.ok) {
    const said = typeof value.error === "string";
    return { ok: false, message: said ? String(value.error) : "This was not accepted. Sign in again if it keeps happening.", answered: said || response.status < 500, value };
  }
  return { ok: true, value };
}

function hexToBase64(hex: string): string {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
