import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { SENDER_NAME, isAddress, mailbox } from "./sample-mail";

const REGION = "us-east-2";

/**
 * Customer notices about disputes (D3a-2, docs/d3-dispute-sending.md 3.12). Short emails from the dispute sender
 * with a portal link and no dispute content: no carrier, amount, invoice number or attachment. The portal page
 * shows the rest to a signed-in approver.
 */
export type DisputeNotice = { to: string; subject: string; text: string };

/** Sends one notice and returns SES's message id. Throws when SES refuses. */
export type DisputeMailer = (notice: DisputeNotice) => Promise<string>;

/**
 * Null when no sender or portal address is configured. The From header is `Tidemark <address>`, as for sample
 * audit email. DISPUTE_FROM stays the bare address: SES reads the address part for the IAM ses:FromAddress condition.
 */
export function sesDisputeMailer(
  env: Record<string, string | undefined>,
  client: Pick<SESv2Client, "send"> = new SESv2Client({ region: REGION }),
): DisputeMailer | null {
  const from = env.DISPUTE_FROM;
  if (!isAddress(from)) return null;
  const fromHeader = mailbox(SENDER_NAME, from);
  return async (notice) => {
    const out = await client.send(
      new SendEmailCommand({
        FromEmailAddress: fromHeader,
        Destination: { ToAddresses: [notice.to] },
        Content: {
          Simple: {
            Subject: { Data: notice.subject, Charset: "UTF-8" },
            Body: { Text: { Data: notice.text, Charset: "UTF-8" } },
          },
        },
      }),
    );
    const id = out.MessageId;
    if (typeof id !== "string" || id === "" || id.length > 500) throw new Error("SES returned no message id.");
    return id;
  };
}

/** The portal's own origin, https only, no path. Null when unset or not a plain https origin. */
export function portalOrigin(value: string | undefined): string | null {
  if (value === undefined || value.trim() === "") return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") return null;
    if (url.pathname !== "/" && url.pathname !== "") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Approval requested: a link to the package page and, when the package has a deadline, the time by which it must
 * be sent ("Jan 6, 2027, 11:59 PM ET"). Nothing else about the dispute.
 */
export function approvalRequestedNotice(origin: string, packageId: string, to: string, sendBy: string | null = null): DisputeNotice {
  return {
    to,
    subject: "A dispute email is ready for your approval",
    text: [
      "Tidemark has prepared a dispute email for your approval.",
      ...(sendBy === null ? [] : ["", `It must be sent to the carrier by ${sendBy}, so please review it before then.`]),
      "",
      "Sign in to review it, preview its attachments, and approve, ask for changes or decline:",
      `${origin}/disputes/${packageId}`,
      "",
      "Nothing is sent to the carrier until an approver named in your authorization approves it.",
    ].join("\n"),
  };
}
