import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";

const REGION = "us-east-2";

/** What portal_sample_claim_email and staff_sample_claim_notification return. No other file is imported here, so the staff CLI can use this module. */
export type SampleEmailDetails = {
  submission_id: string;
  email: string;
  name: string;
  company: string;
  received_at: string | null;
  files_passed: number;
  files_rejected: number;
};

/** Display name on every sample audit email. SAMPLE_AUDIT_FROM stays the bare address. */
export const SENDER_NAME = "Tidemark";

export type SampleMessage = { to: string; subject: string; text: string };
/** Sends one plain-text email from the configured sender. Throws when SES refuses. */
export type SampleMailer = (message: SampleMessage) => Promise<void>;

/**
 * Null when no sender is configured. The credentials are the caller's: dd-portal's key, or a staff member's for a retry.
 * The From header is `Tidemark <address>`. SES reads the address part for the IAM ses:FromAddress condition, so that
 * condition still names the bare SAMPLE_AUDIT_FROM.
 */
export function sesSampleMailer(env: Record<string, string | undefined>, client: Pick<SESv2Client, "send"> = new SESv2Client({ region: REGION })): SampleMailer | null {
  const from = env.SAMPLE_AUDIT_FROM;
  if (!isAddress(from)) return null;
  const fromHeader = mailbox(SENDER_NAME, from);
  return async (message) => {
    await client.send(
      new SendEmailCommand({
        FromEmailAddress: fromHeader,
        Destination: { ToAddresses: [message.to] },
        Content: {
          Simple: {
            Subject: { Data: message.subject, Charset: "UTF-8" },
            Body: { Text: { Data: message.text, Charset: "UTF-8" } },
          },
        },
      }),
    );
  };
}

export function isAddress(value: string | undefined): value is string {
  return value !== undefined && value.length <= 254 && /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(value);
}

const ATOM = /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+( [A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+)*$/;

/**
 * An RFC 5322 mailbox, `name <address>`. The name stays as atoms when it can and becomes a quoted string (with `\`
 * and `"` escaped) when it holds other printable ASCII. Anything else throws: a non-ASCII name would need an RFC 2047
 * encoded word, and no sender name here needs one.
 */
export function mailbox(name: string, address: string): string {
  if (!isAddress(address)) throw new Error("A sender needs one plain email address.");
  if (!/^[\x20-\x7e]{1,64}$/.test(name) || name.trim() !== name) throw new Error("A sender name must be 1 to 64 printable ASCII characters.");
  const phrase = ATOM.test(name) ? name : `"${name.replace(/[\\"]/g, (char) => `\\${char}`)}"`;
  return `${phrase} <${address}>`;
}

/** One line of plain text: control characters and line breaks become spaces. */
export function oneLine(value: string, max: number): string {
  return Array.from(value)
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 ? " " : char;
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** To staff. Contact details and counts only: no file names, no token, no link that opens a file. */
export function notificationMessage(details: SampleEmailDetails, to: string): SampleMessage {
  const company = oneLine(details.company, 150);
  const files = `${details.files_passed} PDF${details.files_passed === 1 ? "" : "s"} received`;
  const refused = details.files_rejected > 0 ? `, ${details.files_rejected} refused` : "";
  return {
    to,
    subject: `Sample audit request: ${company}`,
    text: [
      "A sample audit request came in.",
      "",
      `Company: ${company}`,
      `Contact: ${oneLine(details.name, 100)}`,
      `Email: ${oneLine(details.email, 254)}`,
      `Files: ${files}${refused}`,
      `Submission: ${details.submission_id}`,
      "",
      "The files are in the bucket under samples/kept/. Open them only through the extraction worker.",
    ].join("\n"),
  };
}

/**
 * To the submitter. A fixed template: the only text from the form is the name, as one line. It goes to
 * the address stored on the submission and nowhere else.
 */
export function confirmationMessage(details: SampleEmailDetails): SampleMessage {
  const name = oneLine(details.name, 100);
  const files = `${details.files_passed} invoice${details.files_passed === 1 ? "" : "s"}`;
  return {
    to: details.email,
    subject: "We received your invoices for a sample audit",
    text: [
      `Hello ${name},`,
      "",
      `We received ${files} for your free sample audit. A person reviews every one.`,
      "You will hear from us within 3 business days of receiving enough documents to review.",
      "",
      "If you did not send these, reply to this email and we will delete them.",
      "",
      "Tidemark",
    ].join("\n"),
  };
}
