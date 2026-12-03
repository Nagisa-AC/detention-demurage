// Imported by client forms, so nothing from dd-core here (it pulls in node:crypto).

/** How and where staff sent the dispute by hand. Checked again by finding_delivery_fields in the database. */
export type DeliveryInput = {
  channel: string;
  recipient: string;
  /** YYYY-MM-DD, not after today in New York. */
  sentOn: string;
  reference: string;
  note?: string;
};

export const DELIVERY_CHANNELS = ["email", "carrier_portal", "mail", "other"] as const;

/** The same messages finding_delivery_fields raises in the database, which decides. */
export const DELIVERY_MESSAGES = {
  channel: "Choose how it was sent: email, carrier portal, mail, or other.",
  recipient: "Enter who it was sent to.",
  sentOn: "Enter the date it was sent.",
  future: "The date sent cannot be in the future.",
  reference: "Enter a reference: the email subject or message id, the portal ticket, or the tracking number.",
  note: "The note is too long.",
} as const;

export const CHANNEL_NAMES: Record<string, string> = {
  email: "Email",
  carrier_portal: "Carrier portal",
  mail: "Mail",
  other: "Other",
};

const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * The early check of a delivery record from a form. The database checks the same rules again,
 * with its own New York date. `today` is today in New York, YYYY-MM-DD.
 */
export function parseDelivery(
  values: { channel: string; recipient: string; sentOn: string; reference: string; note: string },
  today: string,
): { ok: true; delivery: DeliveryInput } | { ok: false; message: string } {
  const channel = values.channel.trim();
  if (!(DELIVERY_CHANNELS as readonly string[]).includes(channel)) return { ok: false, message: DELIVERY_MESSAGES.channel };
  const recipient = values.recipient.trim();
  if (recipient === "" || recipient.length > 1000) return { ok: false, message: DELIVERY_MESSAGES.recipient };
  const sentOn = values.sentOn.trim();
  if (!isRealDate(sentOn)) return { ok: false, message: DELIVERY_MESSAGES.sentOn };
  // ISO dates compare as strings.
  if (sentOn > today) return { ok: false, message: DELIVERY_MESSAGES.future };
  const reference = values.reference.trim();
  if (reference === "" || reference.length > 2000) return { ok: false, message: DELIVERY_MESSAGES.reference };
  const note = values.note.trim();
  if (note.length > 2000) return { ok: false, message: DELIVERY_MESSAGES.note };
  return { ok: true, delivery: { channel, recipient, sentOn, reference, ...(note === "" ? {} : { note }) } };
}

function isRealDate(value: string): boolean {
  const match = ISO.exec(value);
  if (match === null) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
