import { describe, expect, it } from "vitest";
import { buildDisputeMime, buildDisputeMimeText, mailDate, quotedPrintable, subjectHeader, type DisputeMimeInput } from "./mime.js";

const PDF = new TextEncoder().encode("%PDF-1.7\n".repeat(40));

function input(over: Partial<DisputeMimeInput> = {}): DisputeMimeInput {
  return {
    attemptId: "11111111-1111-4111-8111-111111111111",
    from: "Tidemark <audits@tidemarkaudit.com>",
    to: "disputes@sample-line.example",
    replyTo: "audits@tidemarkaudit.com",
    date: new Date("2026-12-20T21:22:00Z"),
    subject: "Invoice SL-1: request for review",
    body: "Dear team,\n\nPlease review.\n\nTidemark ref: TM-0123456789",
    attachments: [{ filename: "Invoice SL-1.pdf", bytes: PDF }],
    ...over,
  };
}

function headers(text: string): string {
  return text.slice(0, text.indexOf("\r\n\r\n"));
}

function decodeQp(text: string): string {
  const joined = text.replace(/=\r\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < joined.length; i += 1) {
    if (joined[i] === "=") {
      bytes.push(parseInt(joined.slice(i + 1, i + 3), 16));
      i += 2;
    } else bytes.push(joined.charCodeAt(i));
  }
  return new TextDecoder().decode(Uint8Array.from(bytes)).replace(/\r\n/g, "\n");
}

describe("dispute MIME (D3a-3)", () => {
  it("writes From, To, Reply-To, Date and Subject, and never a Message-ID or a Bcc header", () => {
    const text = buildDisputeMimeText(input());
    const head = headers(text);
    expect(head).toContain("From: Tidemark <audits@tidemarkaudit.com>\r\n");
    expect(head).toContain("To: disputes@sample-line.example\r\n");
    expect(head).toContain("Reply-To: audits@tidemarkaudit.com\r\n");
    expect(head).toContain("Date: Sun, 20 Dec 2026 21:22:00 +0000\r\n");
    expect(head).toContain("Subject: Invoice SL-1: request for review\r\n");
    expect(text).not.toMatch(/^Message-ID:/im);
    expect(text).not.toMatch(/^Bcc:/im);
  });

  it("uses CRLF only, 7-bit lines under 1000 characters, and is the same bytes for the same input", () => {
    const text = buildDisputeMimeText(input({ body: `${"é".repeat(300)}\nline two` }));
    expect(text.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
    expect([...text].every((c) => c.charCodeAt(0) < 128)).toBe(true);
    for (const line of text.split("\r\n")) expect(line.length).toBeLessThanOrEqual(998);
    // Body and attachment lines stay within 76 characters.
    for (const line of text.slice(text.indexOf("\r\n\r\n")).split("\r\n").filter((l) => !l.startsWith("Content-") && !l.startsWith("--"))) {
      expect(line.length).toBeLessThanOrEqual(76);
    }
    expect(buildDisputeMime(input())).toEqual(buildDisputeMime(input()));
  });

  it("keeps the body, with the TM reference, exactly after quoted-printable decoding", () => {
    const body = "Façade fee = $10.00 \nTrailing space \n\nTidemark ref: TM-0123456789";
    const text = buildDisputeMimeText(input({ body }));
    const start = text.indexOf("quoted-printable\r\n\r\n") + "quoted-printable\r\n\r\n".length;
    const end = text.indexOf("\r\n--tidemark-", start);
    expect(decodeQp(text.slice(start, end))).toBe(body);
    expect(quotedPrintable("a=b")).toBe("a=3Db");
    expect(quotedPrintable("end ")).toBe("end=20");
  });

  it("attaches each PDF in base64 that decodes to the same bytes", () => {
    const text = buildDisputeMimeText(input());
    expect(text).toContain('Content-Disposition: attachment; filename="Invoice SL-1.pdf"');
    const start = text.indexOf("base64\r\n\r\n") + "base64\r\n\r\n".length;
    const end = text.indexOf("\r\n--tidemark-", start);
    const decoded = Uint8Array.from(atob(text.slice(start, end).replace(/\r\n/g, "")), (c) => c.charCodeAt(0));
    expect(decoded).toEqual(PDF);
    expect(text.endsWith("--tidemark-11111111-1111-4111-8111-111111111111--\r\n")).toBe(true);
  });

  it("encodes a non-ASCII subject as UTF-8 encoded words, and keeps a plain one plain", () => {
    expect(subjectHeader("Resent: Invoice SL-1")).toBe("Resent: Invoice SL-1");
    const encoded = subjectHeader("Résumé of charges – SL-1");
    expect(encoded).toMatch(/^=\?UTF-8\?B\?/);
    const words = encoded.split("\r\n ").map((word) => word.replace(/^=\?UTF-8\?B\?/, "").replace(/\?=$/, ""));
    const bytes = words.flatMap((word) => Array.from(atob(word), (c) => c.charCodeAt(0)));
    expect(new TextDecoder().decode(Uint8Array.from(bytes))).toBe("Résumé of charges – SL-1");
    expect(subjectHeader("has =? in it")).toMatch(/^=\?UTF-8\?B\?/);
  });

  it("refuses header injection, bad addresses, bad attachment names and a bad date", () => {
    expect(() => buildDisputeMimeText(input({ subject: "x\r\nBcc: a@b.test" }))).toThrow("line break");
    expect(() => buildDisputeMimeText(input({ to: "a@b.test, c@d.test" }))).toThrow("address");
    expect(() => buildDisputeMimeText(input({ attachments: [{ filename: 'x".pdf', bytes: PDF }] }))).toThrow("attachment name");
    expect(() => buildDisputeMimeText(input({ attachments: [{ filename: "x.exe", bytes: PDF }] }))).toThrow("attachment name");
    expect(() => buildDisputeMimeText(input({ date: new Date("nope") }))).toThrow("date");
    expect(mailDate(new Date("2027-01-07T05:00:00Z"))).toBe("Thu, 07 Jan 2027 05:00:00 +0000");
  });
});
