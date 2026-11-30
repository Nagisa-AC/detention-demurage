import type { CustomerConfig } from "../config.js";
import { parseDate } from "../normalize/dates.js";
import type { BillerKind } from "./ruleSet.js";
import { OSRA_2022_START } from "./cutoffs.js";

/** Version of the charge-day classification. A later switch of the legal date changes this string. */
export const TIME_LIMIT_POLICY = "time-limits-v1";

/** Which dates the cutoff math reads. Charge days for now. */
export const DATE_BASIS = "charge_days" as const;

export const REPARATIONS_YEARS = 3;

export const TIME_LIMITS = ["open", "expired", "straddles", "unknown", "contract"] as const;

export type TimeLimit = (typeof TIME_LIMITS)[number];

export const UNKNOWN_REASONS = ["no_kind", "no_lines", "missing_line", "missing_date", "unparseable_date", "reversed_dates"] as const;

export type UnknownReason = (typeof UNKNOWN_REASONS)[number];

export const CONTRACT_REVIEW_LABEL = "Contract review — FMC eligibility not assessed";

export const DEFENSE_ONLY_LABEL = "Defense only — for review";

export const NOT_CHECKED_LABEL = "Not checked";

export const ESTIMATED_DEADLINE_PASSED = "Estimated deadline passed — review required";

export type DatedLine = {
  id: string;
  charged_from: string;
  charged_to: string;
};

export type ChargeWindow =
  | { ok: true; earliest: string; latest: string }
  | { ok: false; reason: Exclude<UnknownReason, "no_kind"> };

export type TimeLimitStamp = {
  time_limit: TimeLimit;
  file_by: string | null;
  unknown_reason: UnknownReason | null;
  party_kind: BillerKind | null;
};

/**
 * Which dates count. Charge days on the finding's lines, for now.
 * Switching to the invoice date later is a change in this function only.
 */
export function selectChargeDays(lines: readonly DatedLine[], lineIds: readonly string[]): ChargeWindow {
  if (lineIds.length === 0) return { ok: false, reason: "no_lines" };
  const byId = new Map(lines.map((line) => [line.id, line]));
  if (lineIds.some((id) => !byId.has(id))) return { ok: false, reason: "missing_line" };
  const chosen = lineIds.flatMap((id) => {
    const line = byId.get(id);
    return line === undefined ? [] : [line];
  });
  let earliest = "";
  let latest = "";
  for (const line of chosen) {
    const fromRaw = line.charged_from.trim();
    const toRaw = line.charged_to.trim();
    if (fromRaw === "" || toRaw === "") return { ok: false, reason: "missing_date" };
    const from = parseDate(fromRaw);
    const to = parseDate(toRaw);
    if (typeof from !== "string" || typeof to !== "string") return { ok: false, reason: "unparseable_date" };
    if (from > to) return { ok: false, reason: "reversed_dates" };
    if (earliest === "" || from < earliest) earliest = from;
    if (latest === "" || to > latest) latest = to;
  }
  return { ok: true, earliest, latest };
}

/**
 * Cutoff math for one already-chosen window.
 * A party with no kind stored in settings is unknown. This does not use the rule-set ocean-carrier default.
 */
export function classifyWindow(input: {
  kind: BillerKind | null;
  window: ChargeWindow;
  asOf: string;
}): TimeLimitStamp {
  if (!input.window.ok) {
    return { time_limit: "unknown", file_by: null, unknown_reason: input.window.reason, party_kind: input.kind };
  }
  if (input.kind === null) {
    return { time_limit: "unknown", file_by: null, unknown_reason: "no_kind", party_kind: null };
  }
  if (input.kind === "trucker" || input.kind === "chassis_provider") {
    return { time_limit: "contract", file_by: null, unknown_reason: null, party_kind: input.kind };
  }
  if (input.kind === "ocean_carrier" || input.kind === "nvocc") {
    return { ...carrierLimit(input.window), party_kind: input.kind };
  }
  return { ...terminalLimit(input.window, input.asOf), party_kind: "terminal" };
}

/** The kind stored for this party. Missing is null, never an ocean carrier. */
export function recordedPartyKind(config: CustomerConfig, partyId: string): BillerKind | null {
  return config.billing_party_kinds?.[partyId] ?? null;
}

/** Add calendar years. February 29 lands on February 28 when the later year is not a leap year. */
export function addCalendarYears(iso: string, years: number): string {
  if (!Number.isInteger(years)) throw new TypeError("years must be an integer");
  const parsed = parseDate(iso);
  if (typeof parsed !== "string") throw new TypeError("date must be YYYY-MM-DD");
  const [yearText, monthText, dayText] = parsed.split("-");
  const year = Number(yearText) + years;
  const month = Number(monthText);
  const day = Number(dayText);
  const used = Math.min(day, lastDayOfMonth(year, month));
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(used, 2)}`;
}

/** Calendar date in America/New_York. */
export function newYorkDate(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export type DeadlineState = "none" | "soon" | "passed";

/** Display state from a stored file-by. The deadline day itself is still inside the window. */
export function deadlineState(fileBy: string, today: string): DeadlineState {
  if (!isIsoDate(fileBy) || !isIsoDate(today)) return "passed";
  if (fileBy < today) return "passed";
  const left = utcDaysBetween(today, fileBy);
  if (left > 60) return "none";
  return "soon";
}

export function deadlineSoonText(fileBy: string): string {
  return `Deadline soon · estimated file by ${fileBy}`;
}

export function estimatedFileByText(fileBy: string): string {
  return `Estimated file-by ${fileBy}`;
}

export function unknownReasonText(reason: UnknownReason): string {
  if (reason === "no_kind") return "Billing party has no kind";
  if (reason === "no_lines") return "Finding has no charge lines";
  if (reason === "missing_line") return "A charge line was not found";
  if (reason === "missing_date") return "A charge date is missing";
  if (reason === "unparseable_date") return "A charge date could not be read";
  return "The charge dates are reversed";
}

export type FindingGroup = "disputable" | "defense" | "outside";

/** Null is not open. It stays outside the disputable group. */
export function findingGroup(input: { timeLimit: TimeLimit | null; defenseOnly: boolean }): FindingGroup {
  if (input.defenseOnly) return "defense";
  if (input.timeLimit === "open" || input.timeLimit === "contract") return "disputable";
  return "outside";
}

function carrierLimit(window: { earliest: string; latest: string }): Omit<TimeLimitStamp, "party_kind"> {
  if (window.earliest >= OSRA_2022_START) {
    return { time_limit: "open", file_by: null, unknown_reason: null };
  }
  if (window.latest < OSRA_2022_START) {
    return { time_limit: "expired", file_by: null, unknown_reason: null };
  }
  return { time_limit: "straddles", file_by: null, unknown_reason: null };
}

function terminalLimit(window: { earliest: string; latest: string }, asOf: string): Omit<TimeLimitStamp, "party_kind"> {
  const fileBy = addCalendarYears(window.earliest, REPARATIONS_YEARS);
  const endBy = addCalendarYears(window.latest, REPARATIONS_YEARS);
  if (fileBy >= asOf) return { time_limit: "open", file_by: fileBy, unknown_reason: null };
  if (endBy < asOf) return { time_limit: "expired", file_by: null, unknown_reason: null };
  return { time_limit: "straddles", file_by: null, unknown_reason: null };
}

function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

function isIsoDate(value: string): boolean {
  return typeof parseDate(value) === "string" && value === parseDate(value);
}

function utcDaysBetween(from: string, to: string): number {
  const start = Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)) - 1, Number(from.slice(8, 10)));
  const end = Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)) - 1, Number(to.slice(8, 10)));
  return Math.round((end - start) / 86_400_000);
}
