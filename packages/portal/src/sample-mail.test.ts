import { SendEmailCommand, type SESv2Client } from "@aws-sdk/client-sesv2";
import { describe, expect, it } from "vitest";
import { confirmationMessage, isAddress, mailbox, notificationMessage, oneLine, SENDER_NAME, sesSampleMailer } from "./sample-mail";

const details = {
  submission_id: "11111111-1111-4111-8111-111111111111",
  email: "dana@harborhome.com",
  name: "Dana Reyes",
  company: "Harbor Home Goods",
  received_at: "2026-12-16T12:00:00Z",
  files_passed: 6,
  files_rejected: 0,
};

describe("sample audit emails", () => {
  it("tells staff the company, the contact and the file count", () => {
    const message = notificationMessage(details, "audits@tidemark.test");
    expect(message.to).toBe("audits@tidemark.test");
    expect(message.subject).toBe("Sample audit request: Harbor Home Goods");
    expect(message.text).toContain("Company: Harbor Home Goods");
    expect(message.text).toContain("Contact: Dana Reyes");
    expect(message.text).toContain("Email: dana@harborhome.com");
    expect(message.text).toContain("Files: 6 PDFs received");
    expect(message.text).toContain(details.submission_id);
  });

  it("keeps the confirmation a fixed template: only the name comes from the form, as one line", () => {
    const hostile = { ...details, name: "Dana\r\nSubject: Buy now\nhttps://spam.example x", company: "SPAM CO https://spam.example" };
    const message = confirmationMessage(hostile);
    expect(message.to).toBe("dana@harborhome.com");
    expect(message.subject).toBe("We received your invoices for a sample audit");
    const lines = message.text.split("\n");
    expect(lines[0]).toBe("Hello Dana Subject: Buy now https://spam.example x,");
    expect(lines.slice(1)).toEqual(confirmationMessage(details).text.split("\n").slice(1));
    expect(message.text).not.toContain("SPAM CO");
    expect(confirmationMessage({ ...details, name: "x".repeat(500) }).text.split("\n")[0]?.length).toBe("Hello ,".length + 100);
    expect(notificationMessage(hostile, "audits@tidemark.test").subject).toBe("Sample audit request: SPAM CO https://spam.example");
    expect(notificationMessage({ ...hostile, company: "A\r\nBcc: x@y.z" }, "a@b.co").subject).not.toMatch(/[\r\n]/);
  });

  it("strips control characters to single spaces", () => {
    expect(oneLine("  a\tb\r\n\u0000c\u0085d  ", 50)).toBe("a b c d");
    expect(oneLine("abcdef", 3)).toBe("abc");
  });

  it("sends from the configured sender only, to exactly one address, and is off without a sender", async () => {
    expect(sesSampleMailer({})).toBeNull();
    expect(sesSampleMailer({ SAMPLE_AUDIT_FROM: "Audits <audits@tidemark.test>" })).toBeNull();
    const sent: SendEmailCommand[] = [];
    const client = { send: async (command: SendEmailCommand) => void sent.push(command) } as unknown as SESv2Client;
    const mailer = sesSampleMailer({ SAMPLE_AUDIT_FROM: "audits@tidemark.test" }, client);
    await mailer?.(confirmationMessage(details));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.input).toMatchObject({ FromEmailAddress: "Tidemark <audits@tidemark.test>", Destination: { ToAddresses: ["dana@harborhome.com"] } });
    expect(sent[0]?.input.Destination).toEqual({ ToAddresses: ["dana@harborhome.com"] });
    expect(sent[0]?.input.Content?.Simple?.Body?.Html).toBeUndefined();
  });

  it("sends as Tidemark while the address part stays the bare sender the IAM ses:FromAddress condition names", async () => {
    const sent: SendEmailCommand[] = [];
    const client = { send: async (command: SendEmailCommand) => void sent.push(command) } as unknown as SESv2Client;
    await sesSampleMailer({ SAMPLE_AUDIT_FROM: "audits@tidemarkaudit.com" }, client)?.(notificationMessage(details, "audits@tidemarkaudit.com"));
    const header = sent[0]?.input.FromEmailAddress ?? "";
    expect(SENDER_NAME).toBe("Tidemark");
    expect(header).toBe("Tidemark <audits@tidemarkaudit.com>");
    // RFC 5322 name-addr: display-name SP "<" addr-spec ">". SES takes ses:FromAddress from the addr-spec only.
    const parsed = /^([^<>]+) <([^<>]+)>$/.exec(header);
    expect(parsed?.[1]).toBe("Tidemark");
    expect(parsed?.[2]).toBe("audits@tidemarkaudit.com");
    expect(isAddress(parsed?.[2])).toBe(true);
    expect(header).not.toMatch(/[\r\n]/);
  });

  it("writes a sender name as an atom, a quoted string, or not at all", () => {
    expect(mailbox("Tidemark", "a@b.co")).toBe("Tidemark <a@b.co>");
    expect(mailbox("Tidemark Audit", "a@b.co")).toBe("Tidemark Audit <a@b.co>");
    expect(mailbox("Tidemark, Inc.", "a@b.co")).toBe('"Tidemark, Inc." <a@b.co>');
    expect(mailbox('Say "hi" \\ bye', "a@b.co")).toBe('"Say \\"hi\\" \\\\ bye" <a@b.co>');
    for (const bad of ["", " Tidemark", "Tidemark ", "Tide\r\nBcc: x@y.zz", "Tidémark", "x".repeat(65)]) expect(() => mailbox(bad, "a@b.co"), bad).toThrow();
    for (const bad of ["Audits <a@b.co>", "a@b.co, x@y.zz", "a"]) expect(() => mailbox("Tidemark", bad), bad).toThrow();
  });

  it("knows an address from a header", () => {
    expect(isAddress("audits@tidemark.test")).toBe(true);
    for (const bad of [undefined, "", "audits", "a@b", "a b@c.de", "a@b.co, x@y.zz", "A <a@b.co>", "a@b.co\r\nBcc: x@y.zz"]) expect(isAddress(bad), String(bad)).toBe(false);
  });
});
