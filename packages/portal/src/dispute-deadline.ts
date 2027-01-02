/**
 * Plain wording for a dispute package's deadline, shared by the staff package panel, the portal approval page and
 * the approval notice email. Display only: the stored last day, time zone and cutoff are unchanged.
 *
 * The cutoff is the moment from which the email may no longer be sent: the start of the day after the last day in
 * the carrier's time zone when one was entered, otherwise the START of the last day in New York (a conservative
 * reading). The actual send-by time is one minute before the cutoff, shown in Eastern time.
 */
export type PackageDeadline = { kind: string; lastDay: string | null; timeZone: string | null; cutoffAt: string | null };

/** Where the missed last day of a late request comes from, as the customer reads it. */
const LATE_SOURCES: Readonly<Record<string, string>> = {
  invoice: "printed on the invoice",
  carrier_terms: "the carrier's tariff or terms",
  carrier_told_us: "the carrier told us",
  other: "another source Tidemark checked",
};

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** "Jan 7, 2027" for an ISO day. Anything else comes back as given. */
export function formatDeadlineDay(isoDay: string): string {
  const match = DAY.exec(isoDay);
  if (match === null) return isoDay;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (Number.isNaN(date.getTime())) return isoDay;
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }).format(date);
}

/** "Jan 6, 2027, 11:59 PM ET": the last minute before the cutoff, in Eastern time. Null without a valid cutoff. */
export function sendByText(cutoffAt: string | null): string | null {
  if (cutoffAt === null) return null;
  const cutoff = new Date(cutoffAt);
  if (Number.isNaN(cutoff.getTime())) return null;
  const last = new Date(cutoff.getTime() - 60_000);
  const formatted = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(last);
  return `${formatted.replace(/\u202f/g, " ")} ET`;
}

/** "Must be sent by Jan 6, 2027, 11:59 PM ET", or null when the package has no cutoff. */
export function mustBeSentBy(deadline: PackageDeadline): string | null {
  const by = sendByText(deadline.cutoffAt);
  return by === null ? null : `Must be sent by ${by}`;
}

/** Why the cutoff falls where it does, in one sentence. Null when there is no last day. */
export function cutoffBasis(deadline: PackageDeadline): string | null {
  if (deadline.lastDay === null) return null;
  const day = formatDeadlineDay(deadline.lastDay);
  return deadline.timeZone === null
    ? `Last day to dispute: ${day}. No carrier time zone was entered, so the cutoff is the start of that day in New York.`
    : `Last day to dispute: ${day}, until the end of that day in ${deadline.timeZone}.`;
}

/** "March 5, 2025", as the late email itself writes the day. Anything that is not an ISO day comes back as given. */
export function formatLongDay(isoDay: string): string {
  const match = DAY.exec(isoDay);
  if (match === null) return isoDay;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (Number.isNaN(date.getTime())) return isoDay;
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", day: "numeric", year: "numeric" }).format(date);
}

/** A late request's deadline line: "Passed. Last day to dispute: March 5, 2025. Source: printed on the invoice." */
export function lateDeadlineText(lastDay: string, source: string | null): string {
  return `Passed. Last day to dispute: ${formatLongDay(lastDay)}. Source: ${LATE_SOURCES[source ?? "other"] ?? LATE_SOURCES.other}.`;
}
