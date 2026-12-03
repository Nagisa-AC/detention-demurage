import { formatAmount } from "./review-format";

/** The three kinds of money received that realize a finding. Shared by the server panel and the client form. */
export const MONEY_KIND_NAMES: Record<string, string> = {
  refund_confirmed: "Refund confirmed",
  credit_issued: "Credit issued",
  prepayment_reduction_confirmed: "Prepayment reduction confirmed",
};

/** What Recovered counts, under the tile. */
export const RECOVERED_NOTE = "Refunds, credits and prepayment reductions, less reversals";

export type RecoveredAmount = { currency: string; amount: string };

/** Recovered as text, one amount per currency. No entries is 0.00, not a dash. */
export function recoveredText(totals: readonly RecoveredAmount[]): string {
  if (totals.length === 0) return "0.00";
  return totals.map((total) => `${formatAmount(total.amount)} ${total.currency}`).join(" · ");
}

/** The Recovered tile's value: one currency shows like the other money tiles, several are listed. */
export function RecoveredValue({ totals }: { totals: readonly RecoveredAmount[] }) {
  const only = totals.length === 1 ? totals[0] : undefined;
  if (only !== undefined) {
    return (
      <div className="v">
        {formatAmount(only.amount)}
        <small>{only.currency}</small>
      </div>
    );
  }
  return <div className={totals.length === 0 ? "v" : "v word"}>{recoveredText(totals)}</div>;
}
