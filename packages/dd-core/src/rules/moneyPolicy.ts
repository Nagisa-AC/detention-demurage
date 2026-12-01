/** Stamped on every rules run. Send and acceptance refuse any other value, including a missing one. */
export const MONEY_POLICY = "money-v1";

/** Stamped on an extraction that passed the H2a checks. Older rows have no record. */
export const EXTRACTION_POLICY = "extract-v1";

/** The only approval marker that counts. It is not written during the review freeze. */
export const REVIEW_POLICY = "review-v1";

export const APPROVAL_PAUSED = "Approval is paused while review checks are updated.";

/**
 * Production stays paused until H2c.
 * The only way to change this is setApprovalPausedForTests, and that function
 * is exported only from the test entry. Nothing here reads the environment.
 */
let approvalIsPaused = true;

export function approvalPaused(): boolean {
  return approvalIsPaused;
}

/** Test-only. Production source must not call this. */
export function setApprovalPausedForTests(paused: boolean): void {
  approvalIsPaused = paused;
}

export const SET_BILLER_KIND = "Set this billing party's kind in customer settings.";

export const TOTAL_UNREADABLE = "The invoice total could not be read. The checks are held.";

export const TOTAL_NEGATIVE = "The invoice total is negative. The checks are held.";

export const TOTAL_UNRESOLVED = "The invoice total is unresolved. The checks are held.";

export const FRAGMENTS_UNRESOLVED = "A charge line on this invoice is unresolved. The checks are held.";

export const R5_OVERLAP_UNDETERMINED =
  "The overlapping charge amount cannot be established from the printed invoice. Additional billing information is required.";

/** Marks an R1 result whose dollars are not established. It is not a stored finding of 0.00. */
export const AMOUNT_UNDETERMINED = "The disputable amount is undetermined.";

/** A rule found dollars, and there is no valid printed total to cap them. Not a stored finding of 0.00. */
export const NO_PRINTED_TOTAL = `An amount was found, but it cannot be claimed because the invoice has no printed total. ${AMOUNT_UNDETERMINED}`;

export const RUN_CHECKS_FOR_MONEY = "Run the checks again before authorizing an amount.";

export const CAP_UNAVAILABLE = "The printed amount could not be used as a cap. The checks are held.";
