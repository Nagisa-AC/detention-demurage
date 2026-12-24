import { RUN_CHECKS_FOR_MONEY, RUN_CHECKS_FOR_RESULTS } from "dd-core";

/** Fixed sentences stored on a failed report run. The page shows one of these and nothing else. */
export const REPORT_FAILURES = {
  build: "The report could not be built.",
  store: "The report could not be stored.",
  large: "This report is too large to build at once.",
  money: RUN_CHECKS_FOR_MONEY,
  results: RUN_CHECKS_FOR_RESULTS,
  held: "The days behind an amount do not add up. Run checks again.",
  stale: "Checks have not run on every approved invoice. Run checks again.",
  changed: "An invoice was approved, set aside or replaced after the export was queued. Export again.",
  closed: "A sample audit report can only be built in the first 16 days.",
  firm: "Set a real reply-to email on the Firm page, then build the report again.",
} as const;

export type ReportFailure = keyof typeof REPORT_FAILURES;

export class ReportJobError extends Error {
  readonly reason: ReportFailure;

  constructor(reason: ReportFailure) {
    super(REPORT_FAILURES[reason]);
    this.name = "ReportJobError";
    this.reason = reason;
  }
}

export class LeaseLost extends Error {
  constructor() {
    super("The run lease was lost.");
    this.name = "LeaseLost";
  }
}
