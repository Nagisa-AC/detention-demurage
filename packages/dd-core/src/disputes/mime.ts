/**
 * The raw email Tidemark sends a carrier (D3a-3, docs/d3-dispute-sending.md 3.7). A pure function: the same input
 * gives the same bytes. From, To, Reply-To, Date and Subject headers, a quoted-printable UTF-8 text body and the
 * PDF attachments in base64. Tidemark never writes a Message-ID (SES writes its own) and never a Bcc header (the
 * copy to audits@ goes in SES's envelope only).
 */
export type DisputeMimeInput = {
  /** The attempt id. The multipart boundary is made from it. */
  attemptId: string;
  /** The From header, already a mailbox such as `Tidemark <audits@example.com>`. */
  from: string;
  to: string;
  replyTo: string;
  date: Date;
  subject: string;
  /** The package body, which ends with `Tidemark ref: TM-…`. */
  body: string;
  attachments: { filename: string; bytes: Uint8Array }[];
};

const CRLF = "\r\n";
const FILENAME = /^[A-Za-z0-9._ -]{1,120}\.pdf$/;
const ADDRESS = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

export function buildDisputeMime(input: DisputeMimeInput): Uint8Array {
  return new TextEncoder().encode(buildDisputeMimeText(input));
}

/** The same email as text (every line 7-bit ASCII). */
export function buildDisputeMimeText(input: DisputeMimeInput): string {
  for (const value of [input.from, input.to, input.replyTo, input.subject, input.attemptId]) {
    if (/[\r\n\0]/.test(value)) throw new Error("A header value has a line break.");
  }
  if (!ADDRESS.test(input.to) || !ADDRESS.test(input.replyTo)) throw new Error("An address is not valid.");
  if (!/^[A-Za-z0-9-]{1,64}$/.test(input.attemptId)) throw new Error("The attempt id is not valid.");
  if (Number.isNaN(input.date.getTime())) throw new Error("The date is not valid.");
  const boundary = `tidemark-${input.attemptId}`;
  const lines: string[] = [
    `From: ${input.from}`,
    `To: ${input.to}`,
    `Reply-To: ${input.replyTo}`,
    `Date: ${mailDate(input.date)}`,
    `Subject: ${subjectHeader(input.subject)}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    quotedPrintable(input.body),
  ];
  for (const attachment of input.attachments) {
    if (!FILENAME.test(attachment.filename)) throw new Error("An attachment name is not valid.");
    lines.push(
      `--${boundary}`,
      `Content-Type: application/pdf; name="${attachment.filename}"`,
      `Content-Disposition: attachment; filename="${attachment.filename}"`,
      "Content-Transfer-Encoding: base64",
      "",
      base64Lines(attachment.bytes),
    );
  }
  lines.push(`--${boundary}--`, "");
  return lines.join(CRLF);
}

/** RFC 5322 date in UTC, such as `Sun, 20 Dec 2026 21:22:00 +0000`. */
export function mailDate(date: Date): string {
  return date.toUTCString().replace(/GMT$/, "+0000");
}

/** Printable ASCII stays as it is; anything else becomes RFC 2047 UTF-8 encoded words, folded. */
export function subjectHeader(subject: string): string {
  if (/^[\x20-\x7e]{0,900}$/.test(subject) && !subject.includes("=?")) return subject;
  const words: string[] = [];
  let chunk: number[] = [];
  for (const char of subject) {
    const bytes = Array.from(new TextEncoder().encode(char));
    if (chunk.length + bytes.length > 45) {
      words.push(`=?UTF-8?B?${base64(Uint8Array.from(chunk))}?=`);
      chunk = [];
    }
    chunk.push(...bytes);
  }
  if (chunk.length > 0) words.push(`=?UTF-8?B?${base64(Uint8Array.from(chunk))}?=`);
  return words.join(`${CRLF} `);
}

/** Quoted-printable (RFC 2045) of the UTF-8 text, with CRLF line breaks and soft breaks under 76 characters. */
export function quotedPrintable(text: string): string {
  const out: string[] = [];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const bytes = new TextEncoder().encode(line);
    let current = "";
    for (let i = 0; i < bytes.length; i += 1) {
      const byte = bytes[i] as number;
      const last = i === bytes.length - 1;
      const plain = (byte >= 33 && byte <= 126 && byte !== 61) || ((byte === 32 || byte === 9) && !last);
      const piece = plain ? String.fromCharCode(byte) : `=${byte.toString(16).toUpperCase().padStart(2, "0")}`;
      if (current.length + piece.length > 75) {
        out.push(`${current}=`);
        current = "";
      }
      current += piece;
    }
    out.push(current);
  }
  return out.join(CRLF);
}

function base64Lines(bytes: Uint8Array): string {
  const all = base64(bytes);
  const lines: string[] = [];
  for (let i = 0; i < all.length; i += 76) lines.push(all.slice(i, i + 76));
  return lines.join(CRLF);
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}
