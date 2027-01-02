/**
 * The result a sample audit report carries inside its own PDF, for the page that opens it.
 *
 * The worker writes it into the document information of a sample report; the page reads it from the PDF it just
 * received, so the page can never show another report's numbers. It holds only text already printed in that report.
 * The reader trusts nothing: a missing, damaged or inconsistent summary is null, and the page offers the PDF alone.
 */

export const SAMPLE_SUMMARY_KEY = "TidemarkSummary";

/**
 * One currency of the report. Amounts are as printed: "$500.00", "EUR 500.00". `over` is null when no amount is counted
 * in it, `billed` when an invoice in it shows no total. `problem` is true when a finding without an amount is in it.
 */
export type SampleSummaryMoney = { currency: string; over: string | null; billed: string | null; problem: boolean };

/**
 * Why a finding has no amount: it could not be confirmed, a time limit, how free days are counted, or its invoice is
 * not pursued or was replaced.
 */
const WHY = ["amount", "limit", "days", "other"] as const;
export type SampleSummaryWhy = (typeof WHY)[number];

/**
 * One line per invoice with a finding. `amount` is null exactly when `why` says why. `detail` names each part of an
 * amount that has more than one.
 */
export type SampleSummaryFinding = {
  invoice: string;
  title: string;
  detail: string | null;
  amount: string | null;
  why: SampleSummaryWhy | null;
  notice: string | null;
};

export type SampleSummary = {
  version: 1;
  report: string;
  /** How many invoices the report covers, and how many have a finding with an amount. */
  invoices: number;
  withFindings: number;
  money: SampleSummaryMoney[];
  findings: SampleSummaryFinding[];
  /** True when a check could not run on some invoice. */
  skipped: boolean;
  /** The report's own sentence on invoices and files that were not audited. */
  notAudited: string | null;
};

const MAX_ITEMS = 500;
const MAX_TEXT = 600;
/** Hex characters. 500 findings stay well under it. */
const MAX_HEX = 2_000_000;
const PRINTED = /^(\$|[A-Z]{3} )(\d{1,3}(?:,\d{3})*)\.(\d{2})$/;

/** The summary as the hex of its UTF-8 JSON, or null when it would not pass its own checks. */
export function encodeSampleSummary(summary: SampleSummary): string | null {
  const bytes = new TextEncoder().encode(JSON.stringify(summary));
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return hex.length <= MAX_HEX && decodeSampleSummary(hex) !== null ? hex : null;
}

export function decodeSampleSummary(hex: string): SampleSummary | null {
  if (hex.length === 0 || hex.length > MAX_HEX || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  try {
    return checked(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  } catch {
    return null;
  }
}

/**
 * Reads the summary of the report with this number from its PDF. Only the document information the PDF's own trailer
 * names is read, so text inside an invoice picture is never taken for it. Anything unclear is null.
 */
export function readSampleSummary(pdf: Uint8Array, report: string): SampleSummary | null {
  const text = new TextDecoder("latin1").decode(pdf);
  const trailer = text.lastIndexOf("trailer");
  if (trailer < 0) return null;
  const info = /\/Info (\d+) (\d+) R/.exec(text.slice(trailer));
  if (info === null) return null;
  const head = `\n${info[1]} ${info[2]} obj`;
  const at = text.indexOf(head);
  if (at < 0 || text.indexOf(head, at + 1) >= 0) return null;
  const end = text.indexOf("endobj", at);
  if (end < 0) return null;
  const found = [...text.slice(at, end).matchAll(new RegExp(`/${SAMPLE_SUMMARY_KEY} <([0-9A-Fa-f]*)>`, "g"))];
  const hex = found.length === 1 ? found[0]?.[1] : undefined;
  const summary = hex === undefined ? null : decodeSampleSummary(hex);
  return summary !== null && summary.report === report ? summary : null;
}

function checked(value: unknown): SampleSummary | null {
  if (!isRecord(value) || value.version !== 1) return null;
  const { report, invoices, withFindings, skipped, notAudited } = value;
  if (!isText(report) || !isCount(invoices) || !isCount(withFindings) || withFindings > invoices) return null;
  if (typeof skipped !== "boolean" || !(notAudited === null || isText(notAudited))) return null;
  if (!Array.isArray(value.money) || value.money.length > MAX_ITEMS || !Array.isArray(value.findings) || value.findings.length > MAX_ITEMS) return null;

  const money: SampleSummaryMoney[] = [];
  const over = new Map<string, bigint>();
  const currencies = new Set<string>();
  for (const item of value.money as unknown[]) {
    if (!isRecord(item) || typeof item.currency !== "string" || !/^[A-Z]{3}$/.test(item.currency) || typeof item.problem !== "boolean") return null;
    const { currency } = item;
    const billed = item.billed === null ? null : printed(item.billed);
    const found = item.over === null ? null : printed(item.over);
    if (currencies.has(currency) || (item.billed !== null && billed?.currency !== currency)) return null;
    currencies.add(currency);
    if (item.over !== null) {
      // An overcharge is above zero and never more than what was billed.
      if (found === null || found.currency !== currency || found.cents <= 0n || (billed !== null && found.cents > billed.cents)) return null;
      over.set(found.currency, found.cents);
    }
    money.push({ currency, over: item.over as string | null, billed: item.billed as string | null, problem: item.problem });
  }

  const findings: SampleSummaryFinding[] = [];
  const sums = new Map<string, bigint>();
  let counted = 0;
  for (const item of value.findings as unknown[]) {
    if (!isRecord(item) || !isText(item.invoice) || !isText(item.title) || !(item.notice === null || isText(item.notice)) || !(item.detail === null || isText(item.detail))) return null;
    const why = item.why === null ? null : WHY.find((known) => known === item.why);
    if (why === undefined || (why === null) !== (item.amount !== null)) return null;
    if (item.amount !== null) {
      const amount = printed(item.amount);
      if (amount === null || amount.cents <= 0n) return null;
      sums.set(amount.currency, (sums.get(amount.currency) ?? 0n) + amount.cents);
      counted += 1;
    }
    findings.push({ invoice: item.invoice, title: item.title, detail: item.detail, amount: item.amount as string | null, why, notice: item.notice });
  }
  // The lines must add up to the totals, currency by currency, and to the number of invoices with findings.
  if (counted !== withFindings || findings.length > invoices || sums.size !== over.size) return null;
  for (const [currency, cents] of sums) if (over.get(currency) !== cents) return null;
  return { version: 1, report, invoices, withFindings, money, findings, skipped, notAudited };
}

function printed(value: unknown): { currency: string; cents: bigint } | null {
  const match = typeof value === "string" && value.length <= 40 ? PRINTED.exec(value) : null;
  if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) return null;
  return { currency: match[1] === "$" ? "USD" : match[1].trim(), cents: BigInt(`${match[2].replaceAll(",", "")}${match[3]}`) };
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= MAX_TEXT;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
