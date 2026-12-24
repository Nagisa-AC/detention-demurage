/**
 * Reads From, Subject and the arrival day from a saved email so staff do not type them. Runs in the browser on the
 * chosen file, before any upload. Everything in the file is untrusted text: values are read as plain text, control and
 * direction characters are dropped, and no body is decoded or shown. A value that cannot be read for certain is null,
 * and staff type it.
 */

export type EmlFacts = {
  /** The one address in From, without its display name. */
  from: string | null;
  subject: string | null;
  /** The New York day it reached the mailbox: the newest Received header, or Date when there is none. ISO day. */
  receivedOn: string | null;
  /** A delivery status report that says delivery failed. A report of a delay is not one. */
  deliveryFailure: boolean;
};

/** Headers and a report's status part sit at the start. The form slices this much off the file and never reads the rest. */
export const EML_READ_BYTES = 1024 * 1024;

export function readEml(bytes: Uint8Array): EmlFacts {
  // One character per byte, so each value keeps its bytes until its charset is known.
  const raw = latin1(bytes.subarray(0, EML_READ_BYTES));
  const end = /\r?\n\r?\n/.exec(raw);
  const headers = headersOf(end === null ? raw : raw.slice(0, end.index));
  const all = (name: string) => headers.filter((header) => header.name === name).map((header) => header.value);
  const received = all("received");
  const arrived = received[0] === undefined ? single(all("date")) : received[0].slice(received[0].lastIndexOf(";") + 1);
  const from = single(all("from"));
  const subject = single(all("subject"));
  return {
    from: from === null ? null : oneAddress(from),
    subject: subject === null ? null : decodeText(subject),
    receivedOn: arrived === null ? null : newYorkDay(arrived),
    deliveryFailure: isDeliveryFailure(single(all("content-type")), end === null ? "" : raw.slice(end.index)),
  };
}

type Header = { name: string; value: string };

/** Unfolded headers, top to bottom. A folded line's break goes and its leading space stays (RFC 5322 2.2.3). */
function headersOf(block: string): Header[] {
  const found: Header[] = [];
  for (const line of block.split(/\r?\n/)) {
    const last = found.at(-1);
    if (/^[ \t]/.test(line)) {
      if (last !== undefined) last.value += line;
      continue;
    }
    const match = /^([!-9;-~]+)[ \t]*:(.*)$/.exec(line);
    if (match !== null) found.push({ name: String(match[1]).toLowerCase(), value: String(match[2]) });
  }
  return found;
}

/** A header that must stand once. Twice is not a valid email, and either could be the forged one. */
function single(values: readonly string[]): string | null {
  return values.length === 1 ? (values[0] ?? null) : null;
}

/** The address in a From header that names exactly one. Commas inside quotes and comments separate nothing. */
function oneAddress(value: string): string | null {
  let plain = "";
  let quoted = false;
  let depth = 0;
  for (let i = 0; i < value.length; i += 1) {
    const char = value.charAt(i);
    if (char === "\\" && (quoted || depth > 0)) {
      i += 1;
    } else if (quoted) {
      if (char === '"') quoted = false;
    } else if (depth > 0) {
      if (char === "(") depth += 1;
      if (char === ")") depth -= 1;
    } else if (char === '"') {
      quoted = true;
    } else if (char === "(") {
      depth = 1;
    } else {
      plain += char;
    }
  }
  if (quoted || depth > 0 || /[,;:]/.test(plain)) return null;
  const angle = /^[^<>]*<([^<>]*)>\s*$/.exec(plain);
  const address = (angle === null ? plain : String(angle[1])).trim();
  return /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(address) && address.length <= 320 ? address : null;
}

const WORD = /=\?([^?\s]+)\?([bq])\?([^?\s]*)\?=/gi;

/** Decodes encoded words (RFC 2047). Null when a charset is unknown or the text is not valid in it. */
function decodeText(value: string): string | null {
  // The space between two encoded words is not part of the text.
  const joined = value.replace(/(\?=)[ \t]+(?==\?[^?\s]+\?[bq]\?)/gi, "$1");
  const parts: { charset: string; bytes: string }[] = [];
  const push = (charset: string, bytes: string) => {
    const last = parts.at(-1);
    // One character may be split over two words of the same charset, so their bytes are decoded together.
    if (last !== undefined && last.charset === charset) last.bytes += bytes;
    else parts.push({ charset, bytes });
  };
  let at = 0;
  try {
    for (const match of joined.matchAll(WORD)) {
      push("utf-8", joined.slice(at, match.index));
      const charset = String(match[1]).split("*")[0]?.toLowerCase() ?? "";
      push(charset, String(match[2]).toLowerCase() === "b" ? atob(String(match[3])) : unquote(String(match[3])));
      at = match.index + match[0].length;
    }
    push("utf-8", joined.slice(at));
    const text = parts.map((part) => (part.bytes === "" ? "" : new TextDecoder(part.charset, { fatal: true }).decode(bytesOf(part.bytes)))).join("");
    const clean = text.replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu, " ").replace(/\s+/g, " ").trim();
    return clean === "" ? null : clean;
  } catch {
    return null;
  }
}

function unquote(value: string): string {
  return value.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const ZONES: Readonly<Record<string, string>> = { ut: "+0000", utc: "+0000", gmt: "+0000", z: "+0000", est: "-0500", edt: "-0400", cst: "-0600", cdt: "-0500", mst: "-0700", mdt: "-0600", pst: "-0800", pdt: "-0700" };

/** The New York day of an RFC 5322 date. Null for anything else: a day read without a zone could be the wrong one. */
function newYorkDay(value: string): string | null {
  const match = /^\s*(?:[a-z]{3}\s*,)?\s*(\d{1,2})\s+([a-z]{3})\s+(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?\s+([+-]\d{4}|[a-z]{1,3})\s*(?:\([^()]*\)\s*)?$/i.exec(value);
  if (match === null) return null;
  const month = MONTHS.indexOf(String(match[2]).toLowerCase());
  const zone = /^[+-]/.test(String(match[7])) ? String(match[7]) : ZONES[String(match[7]).toLowerCase()];
  const [day, year, hour, minute, second] = [match[1], match[3], match[4], match[5], match[6] ?? "0"].map(Number) as [number, number, number, number, number];
  if (month < 0 || zone === undefined || hour > 23 || minute > 59 || second > 60) return null;
  const local = new Date(Date.UTC(year, month, day, hour, minute, second));
  if (local.getUTCMonth() !== month || day < 1) return null;
  const offset = (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(3))) * (zone.startsWith("-") ? -1 : 1);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(local.getTime() - offset * 60_000));
}

/**
 * A report (RFC 3464) whose status part says failed for someone. Only the report's own message/delivery-status part
 * counts: the text before it and the email attached after it can hold any words.
 */
function isDeliveryFailure(contentType: string | null, body: string): boolean {
  if (contentType === null || !/^\s*multipart\/report\s*(?:;|$)/i.test(contentType)) return false;
  const parameters = parametersOf(contentType);
  const boundary = parameters.get("boundary") ?? "";
  if (parameters.get("report-type")?.toLowerCase() !== "delivery-status" || boundary === "") return false;
  return partsOf(body, boundary).some((part) => {
    // A part with no headers starts with its blank line.
    const end = /(?:^|\r?\n)\r?\n/.exec(part);
    if (end === null) return false;
    const type = single(headersOf(part.slice(0, end.index)).flatMap((header) => (header.name === "content-type" ? [header.value] : [])));
    return type !== null && /^\s*message\/(?:global-)?delivery-status\s*(?:;|$)/i.test(type) && /^action:[ \t]*failed\b/im.test(part.slice(end.index));
  });
}

/** The parameters of an unfolded Content-Type, in any order, quoted or not. The first of a name counts. */
function parametersOf(value: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of value.matchAll(/;\s*([^\s=;"]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s;"]*))/g)) {
    const name = String(match[1]).toLowerCase();
    if (!found.has(name)) found.set(name, match[2] === undefined ? String(match[3]) : match[2].replace(/\\(.)/g, "$1"));
  }
  return found;
}

/** The parts between the boundary's own lines (RFC 2046 5.1.1). One cut off by the read limit still counts. */
function partsOf(body: string, boundary: string): string[] {
  const parts: string[][] = [];
  for (const line of body.split(/\r?\n/)) {
    const mark = line.trimEnd();
    if (mark === `--${boundary}--`) break;
    if (mark === `--${boundary}`) parts.push([]);
    else parts.at(-1)?.push(line);
  }
  return parts.map((lines) => lines.join("\n"));
}

function latin1(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return text;
}

function bytesOf(text: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
  return bytes;
}
