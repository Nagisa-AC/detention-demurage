import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { formatDeadlineDay } from "./dispute-deadline";
import { SENDER_NAME, isAddress, mailbox } from "./sample-mail";

const REGION = "us-east-2";

/**
 * Customer notices about disputes (D3a-2, docs/d3-dispute-sending.md 3.12). Short emails from the dispute sender
 * with a portal link and no dispute content: no carrier, amount, invoice number or attachment. The portal page
 * shows the rest to a signed-in approver.
 */
export type DisputeNotice = { to: string; subject: string; text: string };

/** Sends one notice and returns SES's message id. Throws whatever SES or the network threw: carrierSendOutcome says what it means. */
export type DisputeMailer = (notice: DisputeNotice) => Promise<string>;

/**
 * Null when no sender or portal address is configured. The From header is `Tidemark <address>`, as for sample
 * audit email. DISPUTE_FROM stays the bare address: SES reads the address part for the IAM ses:FromAddress condition.
 * One SES call per notice, as for carrier email: the client never retries, because a retry after an answer that was
 * lost would be a second copy the caller could not know about.
 */
export function sesDisputeMailer(
  env: Record<string, string | undefined>,
  client: Pick<SESv2Client, "send"> = carrierSesClient(),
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
    if (typeof id !== "string" || id === "" || id.length > 500) throw new MissingMessageId();
    return id;
  };
}

/** The address customers write to about a dispute: DISPUTE_FROM, the audits mailbox. Null when it is not set. */
export function disputeAddress(env: Record<string, string | undefined>): string | null {
  return isAddress(env.DISPUTE_FROM) ? env.DISPUTE_FROM : null;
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
 * be sent ("Jan 6, 2027, 11:59 PM ET"). Nothing else about the dispute. late: the carrier's dispute window has passed.
 */
export function approvalRequestedNotice(origin: string, packageId: string, to: string, sendBy: string | null = null, late = false): DisputeNotice {
  if (late) {
    return {
      to,
      subject: "A late dispute request is ready for your approval",
      text: [
        "Tidemark has prepared a late dispute request for your approval.",
        "",
        "The carrier's dispute window has passed, so the carrier may refuse it.",
        "",
        "Sign in to review it, preview its attachments, and approve, ask for changes or decline:",
        `${origin}/disputes/${packageId}`,
        "",
        "Nothing is sent to the carrier until an approver named in your authorization approves it.",
      ].join("\n"),
    };
  }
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

/** action_required: the update asks for something. update_corrected, update_withdrawn: an update they may have read changed. */
export type UpdateNoticeKind = "carrier_response" | "action_required" | "update_corrected" | "update_withdrawn";

/**
 * An update about a sent dispute (D3a-4a): the carrier answered, the customer has something to do, with the day it is
 * due, or an earlier update was corrected or withdrawn. Like every notice it carries a portal link and nothing about
 * the dispute; the page shows the update.
 */
export function disputeUpdateNotice(origin: string, packageId: string, to: string, kind: UpdateNoticeKind, dueOn: string | null = null): DisputeNotice {
  const link = `${origin}/disputes/${packageId}`;
  if (kind === "update_corrected") {
    return {
      to,
      subject: "A correction to an update on your dispute",
      text: [
        "Tidemark corrected an update on a dispute it sent for you. Please use the corrected version.",
        ...(dueOn === null ? [] : ["", `Please do what it asks by ${formatDeadlineDay(dueOn)}.`]),
        "",
        "Sign in to read it:",
        link,
      ].join("\n"),
    };
  }
  if (kind === "update_withdrawn") {
    return {
      to,
      subject: "Tidemark withdrew an update on your dispute",
      text: ["Tidemark withdrew an update on a dispute it sent for you. Please disregard that update.", "", "Sign in to see the dispute:", link].join("\n"),
    };
  }
  const action = kind === "action_required";
  return {
    to,
    subject: action ? "A dispute needs something from you" : "An update on your dispute",
    text: [
      action ? "Tidemark needs something from you for a dispute with a carrier." : "There is an update on a dispute Tidemark sent for you.",
      ...(action && dueOn !== null ? ["", `Please do this by ${formatDeadlineDay(dueOn)}.`] : []),
      "",
      action ? "Sign in to see the update and what is needed:" : "Sign in to read it:",
      link,
    ].join("\n"),
  };
}

/**
 * For carrier dispute emails (D3a-3, docs/d3-dispute-sending.md 3.7) and customer notices. One SES call per attempt:
 * the client never retries (maxAttempts 1) and gives up after about 10 seconds, so an email is never sent twice by the SDK.
 */
export function carrierSesConfig(): { region: string; maxAttempts: number; requestHandler: { requestTimeout: number; connectionTimeout: number } } {
  return { region: REGION, maxAttempts: 1, requestHandler: { requestTimeout: 10_000, connectionTimeout: 5_000 } };
}

export function carrierSesClient(): SESv2Client {
  return new SESv2Client(carrierSesConfig());
}

export type CarrierEmail = { raw: Uint8Array; to: string; attemptId: string; reference: string };

/** Sends one raw carrier email and returns SES's message id. Throws whatever SES or the network threw. */
export type CarrierMailer = (email: CarrierEmail) => Promise<string>;

/**
 * From `Tidemark <DISPUTE_FROM>`, To the carrier and a blind copy to DISPUTE_FROM (audits@) through the envelope
 * only. Reply-To is in the raw message (buildDisputeMime); SES ignores ReplyToAddresses for raw content. Tags carry the attempt id and the TM reference for a later event pipeline; nothing reads them yet. Null
 * when DISPUTE_FROM is not set.
 */
export function sesCarrierMailer(env: Record<string, string | undefined>, client: Pick<SESv2Client, "send"> = carrierSesClient()): CarrierMailer | null {
  const from = env.DISPUTE_FROM;
  if (!isAddress(from)) return null;
  const fromHeader = mailbox(SENDER_NAME, from);
  return async (email) => {
    const out = await client.send(
      new SendEmailCommand({
        FromEmailAddress: fromHeader,
        Destination: { ToAddresses: [email.to], BccAddresses: [from] },
        Content: { Raw: { Data: email.raw } },
        EmailTags: [
          { Name: "tidemark_attempt", Value: email.attemptId },
          { Name: "tidemark_ref", Value: email.reference },
        ],
      }),
    );
    const id = out.MessageId;
    if (typeof id !== "string" || id === "" || id.length > 500) throw new MissingMessageId();
    return id;
  };
}

/** SES answered 200 without a message id: whether it took the email is unknown. */
export class MissingMessageId extends Error {
  constructor() {
    super("SES returned no message id.");
    this.name = "MissingMessageId";
  }
}

const THROTTLING = new Set(["TooManyRequestsException", "TooManyRequests", "Throttling", "ThrottlingException"]);

/** SES errors that mean the email was not accepted, for certain. Throttling is not one of them (plan 3.6). */
const DEFINITE = new Set([
  "MessageRejected",
  "MailFromDomainNotVerifiedException",
  "MailFromDomainNotVerified",
  "AccountSuspendedException",
  "AccountSuspended",
  "SendingPausedException",
  "SendingPaused",
  "BadRequestException",
  "BadRequest",
  "NotFoundException",
  "NotFound",
  "LimitExceededException",
  "LimitExceeded",
  "AccessDeniedException",
  "AccessDenied",
  "InvalidParameterValue",
  "ValidationException",
]);

/**
 * What an SES failure says about the email. rejected: SES answered that it did not take it (a named refusal, or a
 * 4xx other than a timeout or 429). unknown: a timeout, a network failure, a 5xx, throttling or a 429, or anything
 * else, so the email may or may not have gone out.
 */
export function carrierSendOutcome(error: unknown): { outcome: "rejected" | "unknown"; code: string } {
  const name = typeof error === "object" && error !== null ? (error as { name?: unknown }).name : undefined;
  const status =
    typeof error === "object" && error !== null ? (error as { $metadata?: { httpStatusCode?: unknown } }).$metadata?.httpStatusCode : undefined;
  const code = typeof name === "string" && /^[A-Za-z]{1,80}$/.test(name) ? name : "Error";
  if (typeof status === "number" && status >= 500) return { outcome: "unknown", code };
  // Throttling and any 429 read as unknown, as the plan says: one rule is easier to trust than a list of exceptions.
  if (THROTTLING.has(code) || status === 429) return { outcome: "unknown", code };
  if (DEFINITE.has(code)) return { outcome: "rejected", code };
  if (typeof status === "number" && status >= 400 && status < 500 && status !== 408) return { outcome: "rejected", code };
  return { outcome: "unknown", code };
}
