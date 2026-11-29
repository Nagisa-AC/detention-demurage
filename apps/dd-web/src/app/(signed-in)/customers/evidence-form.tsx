"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { EVIDENCE_SOURCE_LABELS, EVIDENCE_SOURCES } from "../../../events-model";

const MAX_BYTES = 20 * 1024 * 1024;
const EXPIRES = "This upload was not accepted. The incoming object expires within a day.";

const TYPES: Record<string, string> = {
  "application/pdf": "application/pdf",
  "image/png": "image/png",
  "image/jpeg": "image/jpeg",
};

export function EvidenceFileForm({ customerId, tripId }: { customerId: string; tripId: string }) {
  const router = useRouter();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const input = form.elements.namedItem("file");
    const file = input instanceof HTMLInputElement ? input.files?.[0] : undefined;
    const contentType = file === undefined ? "" : (TYPES[file.type] ?? "");
    const capturedOn = valueOf(form, "capturedOn");
    const source = valueOf(form, "source");
    if (file === undefined || contentType === "") {
      setMessage("Choose a PDF, PNG, or JPEG.");
      return;
    }
    if (file.size < 1 || file.size > MAX_BYTES) {
      setMessage(file.size > MAX_BYTES ? "This file is over 20 MB. No upload was started." : "Choose a file.");
      return;
    }
    if (capturedOn === "" || source === "") {
      setMessage("Enter the date on the source.");
      return;
    }
    setBusy(true);
    setMessage("Checking the file.");
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      const sha256 = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      const issued = await postJson("/api/evidence", {
        customerId,
        tripId,
        sha256,
        byteSize: bytes.byteLength,
        contentType,
      });
      if (!issued.ok) {
        setMessage(issued.message);
        return;
      }
      if (issued.value.duplicate === true) {
        setMessage("This file is already stored.");
        router.refresh();
        return;
      }
      if (typeof issued.value.url !== "string" || typeof issued.value.uploadId !== "string") {
        setMessage("Upload is not configured.");
        return;
      }
      const put = await fetch(issued.value.url, {
        method: "PUT",
        headers: {
          "content-type": contentType,
          "x-amz-checksum-sha256": hexToBase64(sha256),
        },
        body: bytes,
      });
      if (!put.ok) {
        setMessage(EXPIRES);
        return;
      }
      const confirmed = await postJson("/api/evidence/confirm", {
        customerId,
        tripId,
        uploadId: issued.value.uploadId,
        sha256,
        byteSize: bytes.byteLength,
        contentType,
        capturedOn,
        source,
      });
      if (!confirmed.ok) {
        setMessage(confirmed.message);
        return;
      }
      setMessage("The file is stored.");
      router.refresh();
    } catch {
      setMessage(EXPIRES);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="firm-form" onSubmit={onSubmit}>
      <div className="fld">
        <label htmlFor="evidence-file">File</label>
        <input id="evidence-file" name="file" type="file" accept="application/pdf,image/png,image/jpeg,.pdf,.png,.jpg,.jpeg" />
      </div>
      <div className="fld">
        <label htmlFor="evidence-file-date">Date on the source</label>
        <input id="evidence-file-date" name="capturedOn" type="date" required />
      </div>
      <div className="fld">
        <label htmlFor="evidence-file-source">Source</label>
        <select id="evidence-file-source" name="source" defaultValue="gate_receipt">
          {EVIDENCE_SOURCES.map((item) => (
            <option key={item} value={item}>
              {EVIDENCE_SOURCE_LABELS[item]}
            </option>
          ))}
        </select>
      </div>
      <button className="btn primary" type="submit" disabled={busy}>
        Add evidence
      </button>
      {message === "" ? null : (
        <p className="form-status" role="status">
          {message}
        </p>
      )}
    </form>
  );
}

function valueOf(form: HTMLFormElement, name: string): string {
  const field = form.elements.namedItem(name);
  return field instanceof HTMLInputElement || field instanceof HTMLSelectElement ? field.value : "";
}

async function postJson(path: string, body: unknown): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; message: string }> {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const value = (await response.json()) as Record<string, unknown>;
  if (!response.ok) return { ok: false, message: typeof value.error === "string" ? value.error : "This upload was not accepted." };
  return { ok: true, value };
}

function hexToBase64(hex: string): string {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
