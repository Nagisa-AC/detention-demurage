import { describe, expect, it } from "vitest";
import { readEml } from "./eml";

const read = (lines: string[], body = "Hello") => readEml(new TextEncoder().encode([...lines, "", body].join("\r\n")));
const b64 = (value: string | Uint8Array) => Buffer.from(value).toString("base64");

describe("reading a saved email's headers", () => {
  it("reads folded headers, and the newest Received header is the arrival", () => {
    expect(
      read([
        "Delivered-To: audits@example.test",
        "Received: by 2002:a05:6402 with SMTP id x;",
        "        Wed, 23 Dec 2026 09:15:00 -0800 (PST)",
        "Received: from mail.line.test (mail.line.test [192.0.2.1]); Tue, 22 Dec 2026 01:00:00 +0000",
        "Date: Mon, 21 Dec 2026 01:00:00 +0000",
        'From: "Line, Claims Desk"',
        " <claims@line.test>",
        "Subject: RE: Invoice SL-1",
        "\tdispute",
      ]),
    ).toEqual({ from: "claims@line.test", subject: "RE: Invoice SL-1 dispute", receivedOn: "2026-12-23", deliveryFailure: false });
  });

  it("decodes encoded words: Q, B, other charsets, and a character split over two words", () => {
    const subject = (value: string) => read([`Subject: ${value}`]).subject;
    expect(subject("=?UTF-8?Q?R=C3=A9ponse_=C3=A0_la_facture?= 12")).toBe("Réponse à la facture 12");
    expect(subject(`=?utf-8?B?${b64("请查收")}?=`)).toBe("请查收");
    expect(subject("=?ISO-8859-1?Q?Se=F1or?=")).toBe("Señor");
    const bytes = Buffer.from("é");
    expect(subject(`=?UTF-8?B?${b64(bytes.subarray(0, 1))}?=\r\n =?UTF-8?B?${b64(bytes.subarray(1))}?=`)).toBe("é");
    // Raw UTF-8 without encoding.
    expect(subject("Café")).toBe("Café");
  });

  it("leaves a value empty when it is missing or cannot be read", () => {
    expect(read(["X-Other: 1"])).toEqual({ from: null, subject: null, receivedOn: null, deliveryFailure: false });
    expect(read(["Subject: =?x-unknown?B?AAAA?="]).subject).toBeNull();
    expect(read(["Subject: =?UTF-8?B?/w==?="]).subject).toBeNull();
    expect(read(["Subject: one", "Subject: two"]).subject).toBeNull();
    expect(read(["Date: yesterday"]).receivedOn).toBeNull();
    expect(read(["Date: Wed, 23 Dec 2026 09:15:00"]).receivedOn).toBeNull();
    expect(read(["Date: Thu, 31 Feb 2026 09:15:00 +0000"]).receivedOn).toBeNull();
    // An unreadable Received header is not replaced by the sender's own Date.
    expect(read(["Received: by mail.test", "Date: Wed, 23 Dec 2026 09:15:00 +0000"]).receivedOn).toBeNull();
    expect(readEml(new Uint8Array()).from).toBeNull();
    expect(readEml(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 1, 2])).subject).toBeNull();
  });

  it("fills From only when it names one address", () => {
    const from = (value: string) => read([`From: ${value}`]).from;
    expect(from("claims@line.test")).toBe("claims@line.test");
    expect(from("claims@line.test (Claims, Desk)")).toBe("claims@line.test");
    expect(from('"a@evil.test, x" <claims@line.test>')).toBe("claims@line.test");
    expect(from(`=?UTF-8?Q?Claims=2C?= <claims@line.test>`)).toBe("claims@line.test");
    expect(from("a@line.test, b@line.test")).toBeNull();
    expect(from("Team: a@line.test, b@line.test;")).toBeNull();
    expect(from("Claims Desk")).toBeNull();
    expect(from('"unclosed <claims@line.test>')).toBeNull();
  });

  it("gives the New York day when it differs from UTC, in winter and summer", () => {
    const day = (value: string) => read([`Date: ${value}`]).receivedOn;
    expect(day("Thu, 24 Dec 2026 04:59:00 +0000")).toBe("2026-12-23");
    expect(day("Thu, 24 Dec 2026 05:00:00 GMT")).toBe("2026-12-24");
    expect(day("24 Jun 2026 03:59 +0000")).toBe("2026-06-23");
    expect(day("Fri, 25 Dec 2026 08:00:00 +0800")).toBe("2026-12-24");
  });

  it("keeps markup as plain text and drops control and direction characters", () => {
    expect(read(["Subject: <img src=x onerror=alert(1)>"]).subject).toBe("<img src=x onerror=alert(1)>");
    expect(read([`Subject: =?UTF-8?B?${b64("in\u202evoice\u0000 1")}?=`]).subject).toBe("in voice 1");
  });

  it("knows a delivery failure report from a delay, a normal email, and an email with a report attached", () => {
    const report = 'Content-Type: multipart/report; boundary="b"; report-type=delivery-status';
    const body = (action: string) => `--b\r\nContent-Type: text/plain\r\n\r\nSorry.\r\n--b\r\nContent-Type: message/delivery-status\r\n\r\nReporting-MTA: dns; mx\r\n\r\nFinal-Recipient: rfc822; a@line.test\r\nAction: ${action}\r\nStatus: 5.1.1\r\n--b--`;
    expect(read([report], body("failed")).deliveryFailure).toBe(true);
    expect(read(["Content-Type: multipart/report;", "\treport-type=delivery-status;", ' boundary="b"'], body("failed")).deliveryFailure).toBe(true);
    expect(read([report], body("delayed")).deliveryFailure).toBe(false);
    expect(read(["Content-Type: text/plain"], "Action: failed").deliveryFailure).toBe(false);
    expect(read(['Content-Type: multipart/mixed; boundary="b"'], body("failed")).deliveryFailure).toBe(false);
  });

  it("reads only the report's own status part: a delay with an attached email that says failed is not a bounce", () => {
    const report = 'Content-Type: multipart/report; report-type=delivery-status; boundary="outer"';
    const status = (action: string) => ["--outer", "Content-Type: message/delivery-status", "", "Reporting-MTA: dns; mx.line.test", "", "Final-Recipient: rfc822; claims@line.test", `Action: ${action}`, "Status: 4.4.1", ""];
    const attached = ["--outer", "Content-Type: message/rfc822", "", 'Content-Type: multipart/report; report-type=delivery-status; boundary="inner"', "", "--inner", "Content-Type: message/delivery-status", "", "Action: failed", "--inner--", "Action: failed", "--outer--"];
    const words = ["--outer", "Content-Type: text/plain", "", "Content-Type: message/delivery-status", "", "Action: failed", ""];
    expect(read([report], [...words, ...status("delayed"), ...attached].join("\r\n")).deliveryFailure).toBe(false);
    expect(read([report], [...words, ...status("failed"), ...attached].join("\r\n")).deliveryFailure).toBe(true);
    // No status part of its own, no boundary, or text after the report's end.
    expect(read([report], [...words, ...attached].join("\r\n")).deliveryFailure).toBe(false);
    expect(read(["Content-Type: multipart/report; report-type=delivery-status"], status("failed").join("\r\n")).deliveryFailure).toBe(false);
    expect(read([report], ["--outer--", ...status("failed")].join("\r\n")).deliveryFailure).toBe(false);
  });

  it("recognizes an Amazon SES failure report: a folded Content-Type with the boundary before the report type", () => {
    const boundary = "----=_Part_1234_567890.1766534400000";
    const headers = [
      "Date: Thu, 24 Dec 2026 04:10:00 +0000",
      "From: MAILER-DAEMON@us-east-2.amazonses.test",
      "To: audits@tidemark.test",
      "Subject: Delivery Status Notification (Failure)",
      "MIME-Version: 1.0",
      "Content-Type: multipart/report; ",
      `\tboundary="${boundary}"; `,
      "\treport-type=delivery-status",
    ];
    const body = [
      `--${boundary}`, "Content-Type: text/plain; charset=us-ascii", "Content-Transfer-Encoding: 7bit", "Content-Description: Notification", "",
      "An error occurred while trying to deliver the mail to the following recipients:", "claims@line.test",
      `--${boundary}`, "Content-Type: message/delivery-status", "Content-Transfer-Encoding: 7bit", "Content-Description: Delivery Status Notification", "",
      "Reporting-MTA: dns; a1-2.smtp-out.amazonses.test", "", "Action: failed", "Final-Recipient: rfc822; claims@line.test", "Diagnostic-Code: smtp; 550 5.1.1 user unknown", "Status: 5.1.1", "",
      `--${boundary}`, "Content-Type: message/rfc822", "Content-Description: Undelivered Message", "", "Subject: Dispute", "", "Hello",
      `--${boundary}--`, "",
    ].join("\r\n");
    expect(read(headers, body)).toEqual({ from: "MAILER-DAEMON@us-east-2.amazonses.test", subject: "Delivery Status Notification (Failure)", receivedOn: "2026-12-23", deliveryFailure: true });
  });
});
