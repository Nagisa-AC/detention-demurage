import { isUnreadable, parseContainer, parseDate, parseMoney, type Money, type Unreadable } from "dd-core";

export type GroundHit = "verbatim" | "normalized" | "miss";

export type GroundKind = "money" | "date" | "days" | "container" | "identifier" | "text";

export type GroundOptions = {
  kind?: GroundKind;
  /** Invoice currency. A bare model amount matches a labeled page amount only when this agrees. */
  currency?: string;
};

type Span = { start: number; end: number; kind: "date" | "money" };

const CURRENCIES = new Set([
  "USD", "EUR", "GBP", "CAD", "AUD", "JPY", "CNY", "CHF", "SEK", "NOK", "DKK",
  "NZD", "SGD", "HKD", "INR", "MXN", "BRL", "ZAR", "KRW", "THB", "AED", "SAR",
]);

const MONTHS = new Set([
  "january", "february", "march", "april", "may", "june", "july", "august",
  "september", "october", "november", "december",
  "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
]);

/** Same fold as fixtures/synthetic/extract-text.mjs. Folding happens after tokens are chosen. */
export function foldText(value: string): string {
  return value.replace(/\s+/g, "");
}

/**
 * A value is found only in this page's text.
 * Tokens are split on whitespace before any fold, so a shorter number cannot match inside a longer one.
 * A money or date window keeps the sign, grouping, and currency around it.
 */
export function groundValue(pageText: string, modelText: string, options?: GroundOptions): GroundHit {
  if (modelText.trim() === "") return "miss";
  const tokens = tokenize(pageText);
  const spans = expressionSpans(tokens);
  if (verbatimHit(tokens, modelText, spans, options?.kind)) return "verbatim";
  if (normalizedHit(tokens, modelText, spans, options)) return "normalized";
  return "miss";
}

export function tokenize(pageText: string): string[] {
  const tokens: string[] = [];
  for (const token of pageText.split(/\s+/)) {
    if (token.length === 0) continue;
    tokens.push(...splitGlued(token));
  }
  return tokens;
}

/** A dropped space still leaves a letter/digit or lower/upper boundary. Digits stay with their grouping. */
function splitGlued(token: string): string[] {
  const parts: string[] = [];
  let current = "";
  for (let index = 0; index < token.length; index += 1) {
    const char = token[index] ?? "";
    const prev = current[current.length - 1];
    const after = token[index + 1];
    if (prev !== undefined && gluedBoundary(current, prev, char, after)) {
      parts.push(current);
      current = char;
    } else {
      current += char;
    }
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

function gluedBoundary(current: string, prev: string, next: string, after: string | undefined): boolean {
  const prevDigit = /\d/.test(prev);
  const nextDigit = /\d/.test(next);
  const prevLetter = /[A-Za-z]/.test(prev);
  const nextLetter = /[A-Za-z]/.test(next);
  if (prevDigit !== nextDigit && prevLetter !== nextLetter && (prevDigit || prevLetter) && (nextDigit || nextLetter)) return true;
  if (/[a-z]/.test(prev) && /[A-Z]/.test(next)) return true;
  if (/[.!?]/.test(prev) && nextLetter) return true;
  return after !== undefined && /[a-z]/.test(after) && /[A-Z]/.test(next) && /[A-Z]{2,}$/.test(current);
}

function verbatimHit(tokens: readonly string[], modelText: string, spans: readonly Span[], kind: GroundKind | undefined): boolean {
  if (kind === "date") return false;
  const folded = foldText(modelText);
  if (folded.length === 0) return false;
  for (let start = 0; start < tokens.length; start += 1) {
    let acc = "";
    for (let end = start; end < tokens.length; end += 1) {
      acc += foldText(tokens[end] ?? "");
      if (acc.length > folded.length) break;
      if (acc !== folded) continue;
      if (isStrictSubset(start, end + 1, spans) && (/\d/.test(folded) || end !== start)) continue;
      if (kind === "days" && !isPlainIntegerSpan(tokens, start, end + 1)) continue;
      if (kind === "money" && !spanCoversMoney(start, end + 1, spans) && !isPlainAmount(tokens[start] ?? "")) continue;
      return true;
    }
  }
  return false;
}

function normalizedHit(
  tokens: readonly string[],
  modelText: string,
  spans: readonly Span[],
  options: GroundOptions | undefined,
): boolean {
  const kind = options?.kind;
  if (kind === "identifier" || kind === "text") return false;
  const modelDate = parseDate(modelText);
  const modelMoney = parseMoney(modelText);
  const modelContainer = parseContainer(modelText);
  const modelDays = /^\d+$/.test(modelText.trim()) ? modelText.trim() : null;

  for (const span of spans) {
    const slice = tokens.slice(span.start, span.end);
    const spaced = slice.join(" ");
    if (span.kind === "date") {
      if (kind === "money" || kind === "days" || kind === "container") continue;
      const pageDate = parseDate(tightDate(spaced));
      if (!isUnreadable(modelDate) && !isUnreadable(pageDate) && modelDate === pageDate) return true;
      continue;
    }
    if (kind === "date" || kind === "container") continue;
    if (kind !== "days") {
      for (const candidate of moneyTexts(spaced)) {
        if (moneyAgrees(modelMoney, parseMoney(candidate), options?.currency)) return true;
      }
    }
    if (kind === "money") continue;
    if (modelDays !== null && isPlainIntegerSpan(tokens, span.start, span.end) && slice[0] === modelDays) return true;
  }

  if (kind === "money" || kind === "days" || kind === "date") return false;
  if (isUnreadable(modelContainer)) return false;
  for (let start = 0; start < tokens.length; start += 1) {
    for (let size = 1; size <= 4 && start + size <= tokens.length; size += 1) {
      if (isStrictSubset(start, start + size, spans)) continue;
      const parsed = parseContainer(tokens.slice(start, start + size).join(" "));
      if (!isUnreadable(parsed) && parsed === modelContainer) return true;
    }
  }
  return false;
}

function expressionSpans(tokens: readonly string[]): Span[] {
  const used = tokens.map(() => false);
  const spans: Span[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const end = dateEnd(tokens, index);
    if (end === null) continue;
    spans.push({ start: index, end, kind: "date" });
    for (let mark = index; mark < end; mark += 1) used[mark] = true;
    index = end - 1;
  }
  for (let index = 0; index < tokens.length; index += 1) {
    if (used[index] === true) continue;
    const end = moneyEnd(tokens, index, used);
    if (end === null) continue;
    spans.push({ start: index, end, kind: "money" });
    for (let mark = index; mark < end; mark += 1) used[mark] = true;
    index = end - 1;
  }
  return spans;
}

function dateEnd(tokens: readonly string[], start: number): number | null {
  const first = tokens[start] ?? "";
  if (isMonth(first)) {
    let cursor = start + 1;
    if (cursor < tokens.length && /^\d{1,2},?$/.test(tokens[cursor] ?? "")) cursor += 1;
    if (cursor < tokens.length && tokens[cursor] === ",") cursor += 1;
    if (cursor < tokens.length && /^\d{4}$/.test(tokens[cursor] ?? "")) return cursor + 1;
    return null;
  }
  const last = Math.min(tokens.length, start + 5);
  let found: number | null = null;
  for (let end = start + 1; end <= last; end += 1) {
    const tight = tightDate(tokens.slice(start, end).join(" "));
    if (isCompleteDate(tight)) found = end;
  }
  return found;
}

function moneyEnd(tokens: readonly string[], start: number, used: readonly boolean[]): number | null {
  if (used[start] === true) return null;
  const first = tokens[start] ?? "";
  if (!isMoneyStart(first)) return null;
  let end = start + 1;
  let text = first;
  while (end < tokens.length && used[end] !== true) {
    const next = tokens[end] ?? "";
    if (!canAppendMoney(text, next)) break;
    text = `${text} ${next}`;
    end += 1;
  }
  if (!/\d/.test(tokens.slice(start, end).join(""))) return null;
  return end;
}

function canAppendMoney(text: string, next: string): boolean {
  if (isCurrencyToken(next) && !hasCurrency(text) && /\d/.test(text)) return true;
  if (next === ")" && text.includes("(") && !text.includes(")")) return true;
  if (/^\d/.test(next) || next === "," || next === "." || /^[,.]\d/.test(next)) {
    if (isCompleteMoney(text) && !needsMore(text, next)) return false;
    return true;
  }
  return false;
}

function needsMore(text: string, next: string): boolean {
  const trimmed = text.trim();
  if (/[.,]$/.test(trimmed)) return true;
  if ((next === "," || next === ".") && !/[.]/.test(trimmed)) return true;
  if (/^\d{1,3}$/.test(trimmed) && /^,\d{3}/.test(next.replace(/\s/g, ""))) return true;
  if (next.startsWith(".") && !trimmed.includes(".")) return true;
  return false;
}

function isCompleteMoney(text: string): boolean {
  return moneyTexts(text).some((candidate) => !isUnreadMoney(parseMoney(candidate)));
}

function moneyTexts(spaced: string): string[] {
  const tight = spaced
    .replace(/\s*([,])\s*/g, "$1")
    .replace(/\s*([.])\s*/g, "$1")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/^-\s+/, "-")
    .replace(/\s+/g, " ")
    .trim();
  return tight === spaced ? [spaced] : [spaced, tight];
}

function tightDate(spaced: string): string {
  return spaced.replace(/\s*([./-])\s*/g, "$1").replace(/\s+/g, " ").trim();
}

function isCompleteDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) || /^\d{1,2}[./]\d{1,2}[./]\d{4}$/.test(value);
}

function isMonth(token: string): boolean {
  return MONTHS.has(token.replace(/,/g, "").toLowerCase());
}

function isCurrencyToken(token: string): boolean {
  if (token === "$" || token === "€" || token === "£") return true;
  return CURRENCIES.has(token.toUpperCase());
}

function hasCurrency(text: string): boolean {
  return /(?:^|\s)(?:USD|EUR|GBP|CAD|AUD|JPY|CNY|CHF|\$|€|£)(?:\s|$)/i.test(text) || text.includes("$");
}

function isMoneyStart(token: string): boolean {
  if (isCurrencyToken(token) || token === "-" || token === "−" || token === "–" || token === "(") return true;
  return /\d/.test(token);
}

function isPlainAmount(token: string): boolean {
  return /^-?\d[\d,]*(?:\.\d+)?$/.test(token) || /^\(\d[\d,]*(?:\.\d+)?\)$/.test(token);
}

function isPlainIntegerSpan(tokens: readonly string[], start: number, end: number): boolean {
  if (end - start !== 1) return false;
  return /^\d+$/.test(tokens[start] ?? "");
}

function spanCoversMoney(start: number, end: number, spans: readonly Span[]): boolean {
  return spans.some((span) => span.kind === "money" && span.start === start && span.end === end);
}

function isStrictSubset(start: number, end: number, spans: readonly Span[]): boolean {
  return spans.some((span) => start >= span.start && end <= span.end && (start > span.start || end < span.end));
}

function moneyAgrees(model: Money | Unreadable, page: Money | Unreadable, fieldCurrency: string | undefined): boolean {
  if (isUnreadMoney(model) || isUnreadMoney(page)) return false;
  if (!model.amount.eq(page.amount)) return false;
  if (model.currency === page.currency) return true;
  if (model.currency === null && page.currency !== null) {
    return fieldCurrency !== undefined && page.currency === fieldCurrency;
  }
  return false;
}

function isUnreadMoney(value: Money | Unreadable): value is Unreadable {
  return "status" in value;
}
