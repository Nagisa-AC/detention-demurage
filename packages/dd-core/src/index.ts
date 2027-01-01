export const packageId = "dd-core";

export {
  CustomerConfigError,
  UNCONFIGURED_BILLING_PARTY,
  billerKind,
  billingPartyListed,
  listedBillingParties,
  partyName,
  customerConfigSchema,
  loadCustomerConfig,
  parseCustomerConfig,
} from "./config.js";
export { stringifyCustomerConfig } from "./config-write.js";
export { isPlaceholderAddress, placeholderAddressesIn } from "./placeholder-address.js";
export {
  REAL_PDF_MAX_BYTES,
  REAL_PDF_MAX_PAGES,
  REAL_PDF_PAGE_CEILING,
  REAL_PDF_REASONS,
  pdfReadFailure,
  realPdfLimits,
  realPdfMessage,
  refusalForRealPdf,
  trailerEncrypts,
} from "./real-pdf.js";
export type { PdfRead, RealPdfLimits, RealPdfReason } from "./real-pdf.js";
export type { ConfigProblem, CustomerConfig } from "./config.js";

export {
  CONTRACT_MISSING,
  CONTRACT_SOURCE_KINDS,
  ContractPlanError,
  catalogFromConfig,
  pickContract,
  planAmendment,
  planCorrection,
  sameTerms,
  termsFromWindow,
} from "./contracts.js";
export type {
  ContractCatalog,
  ContractMissing,
  ContractPick,
  ContractSourceKind,
  ContractTermView,
  ContractVersionView,
} from "./contracts.js";

export { addDays, dayCount, isUnreadable, parseDate, unreadable } from "./normalize/dates.js";
export type { DayConvention, FormatHint, Unreadable } from "./normalize/dates.js";

export { parseContainer } from "./normalize/container.js";

export { currencyCode, parseMoney } from "./normalize/money.js";
export type { Money, MoneyHint } from "./normalize/money.js";

export { ELEMENT_KEYS, ELEMENTS } from "./elements.js";
export type { Applicability, ElementEntry, ElementKey } from "./elements.js";

export { assignPresence, forRules } from "./presence.js";
export type { Movement, RuleElement } from "./presence.js";

export { OSRA_2022_ELEMENTS, part541Elements } from "./rules/elementLists.js";
export type { ListedElement } from "./rules/elementLists.js";

export {
  BILLER_KINDS,
  OSRA_2022_START,
  PART_541_START,
  RULE_SET_IDS,
  RULE_SET_TRIGGER,
  isBillerKind,
  isRuleSetId,
  ruleSetFor,
  ruleSetLabel,
} from "./rules/ruleSet.js";

export {
  AMOUNT_UNDETERMINED,
  CAP_UNAVAILABLE,
  NO_PRINTED_TOTAL,
  EXTRACTION_POLICY,
  FRAGMENTS_UNRESOLVED,
  MONEY_POLICY,
  MONEY_POLICY_V1,
  REVIEW_POLICY,
  R5_OVERLAP_UNDETERMINED,
  R5_SAME_DATE,
  RUN_CHECKS_FOR_MONEY,
  RUN_CHECKS_FOR_RESULTS,
  SET_BILLER_KIND,
  TOTAL_NEGATIVE,
  TOTAL_UNREADABLE,
  TOTAL_UNRESOLVED,
} from "./rules/moneyPolicy.js";

export {
  CONTRACT_REVIEW_LABEL,
  DATE_BASIS,
  DEFENSE_ONLY_LABEL,
  ESTIMATED_DEADLINE_PASSED,
  NOT_CHECKED_LABEL,
  REPARATIONS_YEARS,
  TIME_LIMIT_POLICY,
  TIME_LIMITS,
  UNKNOWN_REASONS,
  addCalendarYears,
  classifyWindow,
  deadlineSoonText,
  deadlineState,
  estimatedFileByText,
  findingGroup,
  newYorkDate,
  recordedPartyKind,
  selectChargeDays,
  unknownReasonText,
} from "./rules/timeLimits.js";
export type { ChargeWindow, DatedLine, DeadlineState, FindingGroup, TimeLimit, TimeLimitStamp, UnknownReason } from "./rules/timeLimits.js";
export type { BillerKind, ElementListId, LateClock, RuleSetId, RuleSetPlan } from "./rules/ruleSet.js";

export { requiredElements } from "./rules/requiredElements.js";
export type { RequiredElementsResult, RuleInvoice } from "./rules/requiredElements.js";

export { lateIssuance } from "./rules/lateIssuance.js";
export type { LateConfig, LateInvoice, LateResult } from "./rules/lateIssuance.js";

export { contractVersionUsed, freeTime } from "./rules/freeTime.js";
export type { FreeInvoice, FreeLine, FreeResult } from "./rules/freeTime.js";
export { PRINTED_BASIS_OPENING, PRINTED_MISSING, PRINTED_RULE_VERSION, parseRateTiers } from "./rules/printedFreeTime.js";
export type { PrintedMethod, PrintedMissing, RateTier } from "./rules/printedFreeTime.js";

export { arithmetic } from "./rules/arithmetic.js";
export type { ArithmeticInvoice, ArithmeticLine, ArithmeticResult } from "./rules/arithmetic.js";

export { duplicates } from "./rules/duplicates.js";
export type { DuplicateInvoice, DuplicateLine, DuplicateResult, ReissueLink } from "./rules/duplicates.js";

export { capStoredFinding, classifyPrintedTotal, counted, countedParts, countedV1, holdText, present, runRules } from "./rules/runRules.js";
export type { Counted, CountedFinding, CountedInvoice, CountedLine, CountedParts, HoldReason } from "./rules/counted.js";
export type {
  InvoiceHold,
  ReportElement,
  ReportFinding,
  ReportInvoice,
  RuleOutcome,
  RunInvoice,
  RunLine,
  RunReport,
} from "./rules/runRules.js";

export { findingsCsv, reportJson } from "./findings.js";

export { assessLine, blKey, blText, containerKey, planAllocations } from "./trips.js";
export type {
  AllocatedSpan,
  AllocationPlan,
  LineAssessment,
  PendingLine,
  PlannedAllocation,
  PlannedShipment,
  PlannedTrip,
  ShipmentRow,
  TripRow,
} from "./trips.js";

export {
  carryDecisions,
  confirmedAbsentFromStore,
  decisionApproves,
  isConfirmedAbsent,
  loadReview,
  startReview,
  ReviewError,
  ReviewSession,
  reviewElementValue,
  savedDecisionSchema,
} from "./review.js";
export type { ConfirmedAbsent, ReviewResult, ReviewedElement, SavedDecision } from "./review.js";

export { StitchError, stitch } from "./stitch.js";

export {
  chargeLineSchema,
  dayAmountsFromStore,
  elementConflictSchema,
  elementKeySchema,
  elementRecordSchema,
  elementValueSchema,
  findingSchema,
  fixtureTruthSchema,
  headerConflictSchema,
  invoiceExtractionSchema,
  pageExtractionSchema,
  printedChargeLineSchema,
  printedElementSchema,
  regionSchema,
  stitchedChargeLineSchema,
  stitchedInvoiceSchema,
  unresolvedFragmentSchema,
} from "./schema.js";

export {
  DECIDED_FINDING_MISMATCH,
  CHECKS_WAITING,
  APPROVAL_REFERENCE,
  FINDING_STATUSES,
  FindingStatusError,
  LEDGER_KINDS,
  QUALIFYING_LEDGER_KINDS,
  findingIdentity,
  findingMismatches,
  isQualifyingKind,
  netOf,
  planQualifyingEntry,
  planReversal,
  planSendTransition,
  planStaffTransition,
  realizedNet,
  reversalRoom,
} from "./finding-status.js";
export type {
  FindingIdentity,
  FindingPart,
  FindingStatusName,
  LedgerKind,
  LedgerView,
  MismatchRun,
  MismatchStatus,
  QualifyingLedgerKind,
  StaffStep,
  StatusWrite,
} from "./finding-status.js";

export type {
  ChargeLine,
  ElementConflict,
  ElementRecord,
  DayAmount,
  ElementValue,
  Finding,
  FixtureTruth,
  HeaderConflict,
  InvoiceExtraction,
  PageExtraction,
  PrintedChargeLine,
  PrintedElement,
  Region,
  StitchedChargeLine,
  StitchedInvoice,
  UnresolvedFragment,
} from "./schema.js";

export { buildDisputeDraft, dateText as disputeDateText, disputeAmounts, informationState, moneyText as disputeMoneyText, printedFindingProblem } from "./disputes/draft.js";
export type {
  DisputeAmounts,
  DisputeDraftFailure,
  DisputeDraftInput,
  DisputeDraftPayload,
  DisputeDraftResult,
  DraftContract,
  DraftContractTerm,
  DraftElement,
  DraftFinding,
  DraftInvoice,
  DraftLine,
} from "./disputes/draft.js";
export {
  DISPUTE_ELEMENT_PHRASES,
  DISPUTE_MONTHS,
  DISPUTE_TEMPLATES,
  DISPUTE_TEMPLATE_VERSION,
  DISPUTE_TEMPLATE_VERSIONS,
  DisputeTemplateError,
  fillTemplate as fillDisputeTemplate,
  LATE_REQUEST_TEXT,
  LATE_REQUEST_VERSION,
} from "./disputes/templates.js";
export { buildDisputeMime, buildDisputeMimeText, mailDate, quotedPrintable, subjectHeader } from "./disputes/mime.js";
export type { DisputeMimeInput } from "./disputes/mime.js";
