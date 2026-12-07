import { realizedNet, reversalRoom } from "dd-core";
import type { AuthorizationView } from "./finding-status";

/**
 * What a finding has recovered, from its own status and ledger. Null while no money was recorded
 * and the finding is not realized. Partial while the net is less than the agreed amount.
 * The finding header and the customer table's In dispute column both read this.
 */
export type RecoveredState = { recovered: string; agreed: string | null; currency: string; partial: boolean };

export function recoveredState(view: AuthorizationView | null, fallbackCurrency: string): RecoveredState | null {
  if (view === null) return null;
  if (view.status !== "realized" && view.ledger.length === 0) return null;
  const recovered = realizedNet(view.ledger);
  const agreed = view.reply?.agreedAmount ?? null;
  const currency = view.reply?.agreedCurrency ?? view.ledger[0]?.currency ?? fallbackCurrency;
  const partial = agreed !== null && reversalRoom(agreed, [recovered]) !== "0.00";
  return { recovered, agreed, currency, partial };
}
