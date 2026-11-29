/**
 * The only place the rule-set dates live.
 * 2022-06-16 is the day OSRA 2022 took effect (Public Law 117-146).
 * 2024-05-28 is the effective date of the FMC's demurrage and detention billing rule (46 CFR 541).
 * The invoice date is the field that picks the set.
 */
export const RULE_SET_TRIGGER = "invoice_date" as const;

export const OSRA_2022_START = "2022-06-16";

export const PART_541_START = "2024-05-28";
