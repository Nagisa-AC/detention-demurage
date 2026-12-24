import { formatDeadlineDay } from "./dispute-deadline";

/**
 * A customer update on a sent dispute, and the words the portal shows for it. The portal page and the preview staff
 * confirm in dd-web both render updateView, so staff see what the customer will see. No server imports: a browser
 * component may use it.
 */

/**
 * at: the day it is shown under, which is when it was first written. changedAt: when it was corrected or withdrawn.
 * update is null only when withdrawn: the old words never leave the database. dueOn is an ISO day, only with an action.
 */
export type DisputeUpdate = {
  id: string;
  at: string;
  state: "current" | "corrected" | "withdrawn";
  changedAt: string | null;
  update: string | null;
  action: string | null;
  dueOn: string | null;
};

/** One line on the page. Plain text; mail is an address to link, between text and after. */
export type UpdateLine = { label: string | null; text: string; mail?: { address: string; href: string }; after?: string };

export type UpdateView = { day: string; corrected: string | null; lines: UpdateLine[] };

const NEW_YORK_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric" });

/** replyTo: the address customers write to (disputeAddress). Null when none is configured; the reference still says which dispute it is. */
export function updateView(item: DisputeUpdate, reference: string, replyTo: string | null): UpdateView {
  const day = NEW_YORK_DAY.format(new Date(item.at));
  const changed = item.changedAt === null ? day : NEW_YORK_DAY.format(new Date(item.changedAt));
  if (item.state === "withdrawn" || item.update === null) {
    return { day, corrected: null, lines: [{ label: null, text: `Tidemark withdrew this update on ${changed}.` }] };
  }
  const lines: UpdateLine[] = [{ label: null, text: item.update }];
  if (item.action !== null) {
    lines.push({ label: "What we need from you:", text: item.action });
    const quote = ` and quote the dispute reference ${reference}.`;
    lines.push(
      replyTo === null
        ? { label: "How to send it:", text: `Email it to your Tidemark contact${quote}` }
        : { label: "How to send it:", text: "Email it to ", mail: { address: replyTo, href: `mailto:${replyTo}?subject=${encodeURIComponent(reference)}` }, after: quote },
    );
  }
  if (item.dueOn !== null) lines.push({ label: "Due by:", text: formatDeadlineDay(item.dueOn) });
  return { day, corrected: item.state === "corrected" ? `Corrected ${changed}` : null, lines };
}
