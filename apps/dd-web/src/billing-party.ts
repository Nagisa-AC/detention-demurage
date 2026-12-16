import { customerConfigSchema, partyName, type CustomerConfig } from "dd-core";

/** `label` is the id, marked when the customer does not pursue it. `name` is the display name staff typed, or null. */
export type PartyOption = { id: string; label: string; name: string | null; doNotPursue: boolean };

export type BillingPartyPayload = {
  invoice_id: string;
  party_id: string;
  settings_version: number;
  /** The reviewer's Cognito sub. Events written before H2c-1 have none. */
  reviewer_sub?: string;
};

/** A billing_party_set payload. Extra fields are refused; reviewer_sub is the only optional one. */
export function parseBillingParty(value: unknown): BillingPartyPayload | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as Record<string, unknown>;
  const keys = Object.keys(row);
  const hasSub = keys.includes("reviewer_sub");
  if (keys.length !== (hasSub ? 4 : 3)) return null;
  if (typeof row.invoice_id !== "string" || row.invoice_id === "") return null;
  if (typeof row.party_id !== "string" || row.party_id === "") return null;
  if (typeof row.settings_version !== "number" || !Number.isInteger(row.settings_version) || row.settings_version < 1) {
    return null;
  }
  if (hasSub && (typeof row.reviewer_sub !== "string" || row.reviewer_sub === "" || row.reviewer_sub.length > 200)) {
    return null;
  }
  return {
    invoice_id: row.invoice_id,
    party_id: row.party_id,
    settings_version: row.settings_version,
    ...(hasSub ? { reviewer_sub: row.reviewer_sub as string } : {}),
  };
}

/**
 * Pursue ids, then do-not-pursue ids, then check-only ids (audit_parties: checked and approved, never disputed).
 * The printed invoice name is not matched.
 */
export function partyOptions(config: CustomerConfig): PartyOption[] {
  return [
    ...config.billing_parties.pursue.map((id) => ({ id, label: id, name: partyName(config, id), doNotPursue: false })),
    ...config.billing_parties.do_not_pursue.map((id) => ({
      id,
      label: `${id} (do not pursue)`,
      name: partyName(config, id),
      doNotPursue: true,
    })),
    ...(config.audit_parties ?? []).map((id) => ({ id, label: `${id} (check only)`, name: partyName(config, id), doNotPursue: false })),
  ];
}

export function partyInConfig(config: CustomerConfig, partyId: string): boolean {
  return (
    config.billing_parties.pursue.includes(partyId) ||
    config.billing_parties.do_not_pursue.includes(partyId) ||
    (config.audit_parties?.includes(partyId) ?? false)
  );
}

/** Options from the highest version. An older version is ignored. */
export function optionsFromVersions(versions: readonly { version: number; config: unknown }[]): PartyOption[] {
  const current = versions.reduce<{ version: number; config: unknown } | null>((best, row) => {
    if (best === null || row.version > best.version) return row;
    return best;
  }, null);
  if (current === null) return [];
  const parsed = customerConfigSchema.safeParse(current.config);
  if (!parsed.success) return [];
  return partyOptions(parsed.data);
}

/**
 * Events are oldest first. The last payload for this invoice is the choice.
 * At approval, that is the latest event before the approval is written.
 */
export function latestParty(events: readonly { payload: unknown }[], invoiceId: string): BillingPartyPayload | null {
  let found: BillingPartyPayload | null = null;
  for (const event of events) {
    const parsed = parseBillingParty(event.payload);
    if (parsed === null || parsed.invoice_id !== invoiceId) continue;
    found = parsed;
  }
  return found;
}

/** The fields every reader takes from current_approval(). Null when the invoice is not currently approved. */
export type CurrentApproval = {
  party_id?: unknown;
  decided_by?: unknown;
  decided_at?: unknown;
  review_revision?: unknown;
};

/**
 * The current approval's carrier. When the invoice is not currently approved, the latest billing_party_set.
 * An older or superseded approval is never read.
 */
export function shownPartyId(
  invoiceId: string,
  approval: CurrentApproval | null,
  events: readonly { payload: unknown }[],
): string | null {
  if (approval !== null && typeof approval.party_id === "string" && approval.party_id !== "") return approval.party_id;
  return latestParty(events, invoiceId)?.party_id ?? null;
}

/** current_approval() comes back as jsonb or null. Anything else is no approval. */
export function approvalOf(value: unknown): CurrentApproval | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as CurrentApproval;
}
