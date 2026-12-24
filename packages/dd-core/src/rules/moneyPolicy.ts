/** Stamped on every rules run. Send and acceptance refuse any other value, including a missing one. */
export const MONEY_POLICY = "money-v2";

/** The policy before days were priced one by one. Published results and sent disputes made under it keep its figures. */
export const MONEY_POLICY_V1 = "money-v1";

/** Stamped on an extraction that passed the H2a checks. Older rows have no record. */
export const EXTRACTION_POLICY = "extract-v1";

/** The only approval marker that counts. */
export const REVIEW_POLICY = "review-v1";

export const SET_BILLER_KIND = "Set this billing party's kind in customer settings.";

export const TOTAL_UNREADABLE = "The invoice total could not be read. The checks are held.";

export const TOTAL_NEGATIVE = "The invoice total is negative. The checks are held.";

export const TOTAL_UNRESOLVED = "The invoice total is unresolved. The checks are held.";

export const FRAGMENTS_UNRESOLVED = "A charge line on this invoice is unresolved. The checks are held.";

export const R5_OVERLAP_UNDETERMINED =
  "The overlapping charge amount cannot be established from the printed invoice. Additional billing information is required.";

export const R5_SAME_DATE = "Another invoice with the same date bills the same days, so it is not clear which one repeats the other.";

/** Marks an R1 result whose dollars are not established. It is not a stored finding of 0.00. */
export const AMOUNT_UNDETERMINED = "The disputable amount is undetermined.";

/** A rule found dollars, and there is no valid printed total to cap them. Not a stored finding of 0.00. */
export const NO_PRINTED_TOTAL = `An amount was found, but it cannot be claimed because the invoice has no printed total. ${AMOUNT_UNDETERMINED}`;

export const RUN_CHECKS_FOR_MONEY = "Run the checks again before authorizing an amount.";

/** A report needs each check's stored result per invoice. A checks run saved before they were stored has none. */
export const RUN_CHECKS_FOR_RESULTS = "The latest checks run has no per-check results. Run checks again.";

export const CAP_UNAVAILABLE = "The printed amount could not be used as a cap. The checks are held.";
