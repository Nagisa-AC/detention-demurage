import { realizedNet, reversalRoom } from "dd-core";
import type { FindingDetail } from "../../../findings-data";
import { formatAmount } from "../../../review-format";

/** Statuses where the finding's time limit no longer matters: the header names the status instead. */
const SETTLED: Record<string, string> = { accepted: "Accepted", realized: "Realized", dropped: "Dropped" };

/**
 * The finding page's header badge and status line, from the finding's own status and ledger.
 * Once money was recorded (or the finding is realized), the badge is what was recovered,
 * "X of Y CUR recovered" while less than the agreed amount. Otherwise it is the amount in dispute.
 */
export function findingHeader(finding: FindingDetail, differs: boolean): { badge: string; tone: "good" | "warn"; settled: string | null } {
  const view = finding.authorization;
  const status = view?.status ?? null;
  const settled = status === null ? null : (SETTLED[status] ?? null);
  if (view !== null && (status === "realized" || view.ledger.length > 0)) {
    const recovered = realizedNet(view.ledger);
    const agreed = view.reply?.agreedAmount ?? null;
    const currency = view.reply?.agreedCurrency ?? view.ledger[0]?.currency ?? finding.currency;
    const partial = agreed !== null && reversalRoom(agreed, [recovered]) !== "0.00";
    return {
      badge: partial
        ? `${formatAmount(recovered)} of ${formatAmount(agreed)} ${currency} recovered`
        : `${formatAmount(recovered)} ${currency} recovered`,
      tone: "good",
      settled,
    };
  }
  return { badge: `${formatAmount(finding.amount)} ${finding.currency} in dispute`, tone: differs ? "warn" : "good", settled };
}
