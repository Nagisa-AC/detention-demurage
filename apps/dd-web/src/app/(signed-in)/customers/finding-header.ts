import type { FindingDetail } from "../../../findings-data";
import { windowLines } from "../../../findings-view";
import { formatAmount } from "../../../review-format";
import { recoveredState } from "../../../recovered-state";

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
  const money = recoveredState(view, finding.currency);
  if (money !== null) {
    return {
      badge:
        money.partial && money.agreed !== null
          ? `${formatAmount(money.recovered)} of ${formatAmount(money.agreed)} ${money.currency} recovered`
          : `${formatAmount(money.recovered)} ${money.currency} recovered`,
      tone: "good",
      settled,
    };
  }
  return { badge: `${formatAmount(finding.amount)} ${finding.currency} in dispute`, tone: differs ? "warn" : "good", settled };
}

/**
 * The finding page's legal time limit line, in the findings table's words ("Legal time limit open", "Legal time limit
 * passed", "Legal time limit not checked", "Legal time limit unknown · ..."), with any file-by lines after it.
 */
export function findingWindow(
  finding: Pick<FindingDetail, "id" | "timeLimit" | "fileBy" | "defenseOnly" | "unknownReason" | "partyKind">,
  today: string,
): string {
  return windowLines(
    {
      findingId: finding.id,
      timeLimit: finding.timeLimit,
      fileBy: finding.fileBy,
      defenseOnly: finding.defenseOnly,
      unknownReason: finding.unknownReason,
      partyKind: finding.partyKind,
    },
    today,
  ).join(" · ");
}
