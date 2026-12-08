import { HEADER_FIELDS, LINE_FIELDS, type HeaderField, type LineField } from "./review-actions";
import { LINE_FIELD_NAMES, blockerMessage, fieldLabel, targetName, type LabelTone } from "./review-labels";
import type { Blocker } from "./review-ready";
import type { FieldView, ReviewState } from "./review-state";

/** One field row on the review screen. Everything is worked out on the server. */
export type ScreenField = {
  value: string;
  page: number | null;
  label: string;
  tone: LabelTone;
  /** True when a blocker names this field. */
  open: boolean;
  /** "Entered by <name>, page N" for a staff-entered value. */
  entered: string | null;
  /** "Read as <original> on page N" under a corrected header field. */
  readAs: string | null;
  canVerify: boolean;
  /**
   * The page the Verify box starts with when no page is stored: where the value was read from.
   * Null when the read does not say. Verify still sends only what staff leave in the box.
   */
  suggestedPage: number | null;
};

/** Where a "Before approval" row jumps to. */
export type BlockerTarget =
  | { kind: "header"; field: HeaderField }
  | { kind: "element"; key: string }
  | { kind: "line"; lineId: string; field: LineField }
  | { kind: "lineRow"; lineId: string }
  | { kind: "page"; page: number }
  | { kind: "panel"; panel: "lines" | "pieces" | "decisions"; page: number | null }
  | { kind: "carrier" };

/** One "Before approval" row. `key` is the blocker's identity: two rows never share one. */
export type BlockerItem = { key: string; message: string; target: BlockerTarget | null };

export type ScreenHeader = ScreenField & { field: HeaderField; name: string };

export type ScreenLineField = ScreenField & { field: LineField; name: string };

export type ScreenLineRow = {
  lineId: string;
  open: boolean;
  fields: ScreenLineField[];
};

export type ScreenPiece = {
  occurrenceId: string;
  kind: "head" | "tail";
  kindLabel: string;
  page: number | null;
  suggestedWith: string | null;
  fields: { field: LineField; name: string; value: string }[];
};

export type ScreenDecision = {
  seq: number;
  kind: "dismiss" | "remove_line";
  /** The removed line, for a removal. A removal cannot point at itself. */
  lineId: string | null;
  what: string;
  page: number | null;
  amount: string | null;
  basis: string;
  basisRef: string | null;
  note: string;
  by: string;
  at: string;
  invalid: boolean;
};

export type ScreenConflict = {
  key: string;
  values: { page: number; text: string }[];
  picked: { page: number; value: string; reason: string | null; byName: string | null } | null;
};

export type ScreenModel = {
  reviewRevision: string;
  pages: number[];
  acknowledged: number[];
  canReview: boolean;
  headers: ScreenHeader[];
  elements: Record<string, ScreenField & { state: string }>;
  lines: ScreenLineRow[];
  pieces: ScreenPiece[];
  dismissed: ScreenDecision[];
  removed: ScreenDecision[];
  conflicts: ScreenConflict[];
  blockers: string[];
  /** The same blockers as rows that jump to what they name. Unreviewed pages get one row each. */
  blockerItems: BlockerItem[];
  liveLineIds: string[];
  /** The printed billing party was corrected after the carrier was chosen. */
  carrierUnconfirmed: boolean;
};

const HEADER_NAMES: Record<HeaderField, string> = {
  invoice_number: "Invoice number",
  billing_party: "Billing party",
  billed_party: "Billed party",
  currency: "Currency",
};

const BASIS_LABELS: Record<string, string> = {
  not_a_charge: "It is not a charge",
  already_counted: "It is already counted in",
  printed_twice: "It is printed twice",
};

export function screenModel(state: ReviewState): ScreenModel {
  const blockers = state.blockers;
  const fieldBlockers = new Map<string, Blocker>();
  for (const blocker of blockers) {
    if (blocker.target === undefined) continue;
    if (blocker.kind === "header_field" || blocker.kind === "element_field" || blocker.kind === "line_field") {
      fieldBlockers.set(`${blocker.kind}:${blocker.target}`, blocker);
    }
  }
  const canReview = state.extractionPolicy === "extract-v1";
  // A one-page read can only have been read from that page.
  const onlyPage = state.pages.length === 1 ? (state.pages[0] ?? null) : null;

  // A manual invoice's origin header is an empty shell ('' and currency XXX), never a read. It is never shown.
  const manual = state.extractionSource === "manual_entry";

  const headers: ScreenHeader[] = HEADER_FIELDS.map((field) => {
    const view = state.headers[field];
    const blocker = fieldBlockers.get(`header_field:${field}`);
    const origin = manual ? null : view.origin;
    // On a manual invoice the line says which page staff typed the value from instead.
    const readAs = manual
      ? view.page === null || view.value === ""
        ? null
        : `Typed from page ${view.page}`
      : view.status === "corrected" && origin !== null && origin.value !== null && (origin.value !== view.value || origin.page !== view.page)
        ? `Read as ${origin.value}${origin.page === null ? "" : ` on page ${origin.page}`}`
        : null;
    // The first read's page, while the value is still the one that was read.
    const readPage = origin !== null && origin.value === view.value ? origin.page : null;
    return {
      field,
      name: HEADER_NAMES[field],
      ...screenField(view, blocker, canReview, readPage ?? onlyPage),
      readAs,
    };
  });

  const elements: ScreenModel["elements"] = {};
  for (const element of state.elements) {
    const blocker = fieldBlockers.get(`element_field:${element.key}`);
    const shown = fieldLabel({
      state: element.state,
      status: element.status,
      page: element.page,
      changed: blocker?.status === "changed",
    });
    elements[element.key] = {
      state: element.state,
      value: element.text ?? "",
      page: element.page,
      label: shown.label,
      tone: shown.tone,
      open: blocker !== undefined,
      entered: null,
      readAs: null,
      canVerify: canReview && element.state === "present" && element.status !== "needs_reground",
      suggestedPage: null,
    };
  }

  const live = state.lines.filter((line) => !line.retired);
  const lines: ScreenLineRow[] = live.map((line) => {
    const linePage = sharedPage(LINE_FIELDS.map((field) => line.fields[field].page));
    const fields = LINE_FIELDS.map((field) => ({
      field,
      name: LINE_FIELD_NAMES[field] ?? field,
      ...screenField(line.fields[field], fieldBlockers.get(`line_field:${line.lineId}.${field}`), canReview, linePage ?? onlyPage),
    }));
    return { lineId: line.lineId, open: fields.some((field) => field.open), fields };
  });

  const pieces: ScreenPiece[] = state.pieces
    .filter((piece) => piece.occurrenceId !== null)
    .map((piece) => ({
      occurrenceId: piece.occurrenceId as string,
      kind: piece.kind === "open_head" ? "head" : "tail",
      kindLabel: piece.kind === "open_head" ? "Start of a line" : "End of a line",
      page: piece.page,
      suggestedWith: piece.suggestedWith,
      fields: LINE_FIELDS.filter((field) => piece.fields[field] !== undefined).map((field) => ({
        field,
        name: LINE_FIELD_NAMES[field] ?? field,
        value: piece.fields[field] as string,
      })),
    }));

  const invalid = new Set(blockers.flatMap((blocker) => (blocker.kind === "dismissal_reference_invalid" ? (blocker.seqs ?? []) : [])));
  const shownDecisions = currentDecisions(state.decisions).map((decision) => ({
    seq: decision.seq,
    kind: decision.kind as "dismiss" | "remove_line",
    lineId: decision.lineId,
    // The occurrence id stays in the stored record. Staff see the page.
    what:
      decision.kind === "remove_line"
        ? `Line ${decision.lineId ?? ""}`
        : decision.page === null
          ? "Piece"
          : `Piece on page ${decision.page}`,
    page: decision.page,
    amount: decision.amount,
    basis: BASIS_LABELS[decision.basis ?? ""] ?? decision.basis ?? "",
    basisRef: decision.basisRef,
    note: decision.note ?? "",
    by: decision.reviewerName ?? "",
    at: decision.at ?? "",
    invalid: invalid.has(decision.seq),
  }));

  return {
    reviewRevision: state.reviewRevision,
    pages: state.pages,
    acknowledged: state.acknowledged,
    canReview,
    headers,
    elements,
    lines,
    pieces,
    dismissed: shownDecisions.filter((decision) => decision.kind === "dismiss"),
    removed: shownDecisions.filter((decision) => decision.kind === "remove_line"),
    conflicts: state.conflicts,
    blockers: [...new Set(blockers.map(blockerMessage))],
    blockerItems: blockerItems(blockers, pieces, state),
    liveLineIds: live.map((line) => line.lineId),
    carrierUnconfirmed: blockers.some((blocker) => blocker.kind === "carrier_unconfirmed"),
  };
}

function screenField(
  view: FieldView,
  blocker: Blocker | undefined,
  canReview: boolean,
  readPage: number | null,
): Omit<ScreenField, "readAs"> & { readAs: null } {
  const shown = fieldLabel({ status: view.status, page: view.page, changed: blocker?.status === "changed" });
  const entered =
    view.source === "staff" && view.enteredByName !== null
      ? `Entered by ${view.enteredByName}${view.page === null ? "" : `, page ${view.page}`}`
      : null;
  return {
    value: view.value,
    page: view.page,
    label: shown.label,
    tone: shown.tone,
    open: blocker !== undefined,
    entered,
    readAs: null,
    canVerify: canReview && view.status !== "needs_reground" && view.value !== "",
    suggestedPage: view.page ?? readPage,
  };
}

/** The page every field of a line that has a page was read from, when they all agree. */
function sharedPage(pages: readonly (number | null)[]): number | null {
  const known = [...new Set(pages.filter((page): page is number => page !== null))];
  return known.length === 1 ? (known[0] ?? null) : null;
}

/**
 * The blockers as rows, in the database's order, each with the field, page or panel it names.
 * A row's identity is its kind and target (and status, for a field), so two fields with the same
 * sentence get a row each. Blockers with no target are shown once per sentence, as `blockers` does.
 */
function blockerItems(blockers: readonly Blocker[], pieces: readonly ScreenPiece[], state: ReviewState): BlockerItem[] {
  const items: BlockerItem[] = [];
  const seen = new Set<string>();
  const add = (key: string, message: string, target: BlockerTarget | null): void => {
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ key, message, target });
  };
  for (const blocker of blockers) {
    const pages = blocker.kind === "page_not_acknowledged" ? (blocker.pages ?? []) : [];
    if (pages.length > 0) {
      for (const page of pages) add(`page:${page}`, `Mark page ${page} reviewed`, { kind: "page", page });
      continue;
    }
    const message = itemMessage(blocker, state);
    const key =
      blocker.target === undefined
        ? `message:${message}`
        : FIELD_KINDS.has(blocker.kind)
          ? `${blocker.kind}:${blocker.target}:${blocker.status ?? ""}`
          : `${blocker.kind}:${blocker.target}`;
    add(key, message, blockerTarget(blocker, pieces, state));
  }
  return items;
}

const FIELD_KINDS = new Set<Blocker["kind"]>(["header_field", "element_field", "line_field"]);

/** The blocker's sentence, naming the field or line when the shared sentence does not. */
function itemMessage(blocker: Blocker, state: ReviewState): string {
  if (blocker.kind === "line_currency" && blocker.target !== undefined) {
    const line = state.lines.find((item) => item.lineId === blocker.target);
    const invoice = state.headers.currency.value;
    return line === undefined
      ? `Line ${blocker.target}: its currency does not match the invoice's ${invoice}.`
      : `Line ${blocker.target}: currency ${line.currency} does not match the invoice's ${invoice}.`;
  }
  const message = blockerMessage(blocker);
  if (FIELD_KINDS.has(blocker.kind) && (blocker.status === "needs_reground" || blocker.status === "malformed" || blocker.status === "bad_page")) {
    const name = targetName(blocker.kind, blocker.target);
    return `${name.charAt(0).toUpperCase()}${name.slice(1)}: ${message}`;
  }
  return message;
}

function blockerTarget(blocker: Blocker, pieces: readonly ScreenPiece[], state: ReviewState): BlockerTarget | null {
  const target = blocker.target;
  switch (blocker.kind) {
    case "header_field":
      return target !== undefined && (HEADER_FIELDS as readonly string[]).includes(target)
        ? { kind: "header", field: target as HeaderField }
        : null;
    case "element_field":
    case "conflict_unpicked":
      return target === undefined ? null : { kind: "element", key: target };
    case "line_field": {
      const dot = target === undefined ? -1 : target.lastIndexOf(".");
      if (target === undefined || dot < 1) return null;
      const field = target.slice(dot + 1);
      return (LINE_FIELDS as readonly string[]).includes(field)
        ? { kind: "line", lineId: target.slice(0, dot), field: field as LineField }
        : null;
    }
    case "line_currency":
      return target === undefined || !state.lines.some((line) => line.lineId === target && !line.retired)
        ? null
        : { kind: "lineRow", lineId: target };
    case "no_live_lines":
      return { kind: "panel", panel: "lines", page: null };
    case "fragment_unresolved":
      return { kind: "panel", panel: "pieces", page: pieces[0]?.page ?? null };
    case "dismissal_reference_invalid":
      return { kind: "panel", panel: "decisions", page: null };
    case "carrier_unconfirmed":
      return { kind: "carrier" };
    default:
      return null;
  }
}

/**
 * The dismissals and removals as they stand now: a restore takes its entry off the list,
 * and a repoint replaces the entry's reference.
 */
function currentDecisions(decisions: ReviewState["decisions"]): ReviewState["decisions"] {
  const byTarget = new Map<number, ReviewState["decisions"][number]>();
  for (const decision of decisions) {
    if (decision.kind === "dismiss" || decision.kind === "remove_line") {
      byTarget.set(decision.seq, decision);
    } else if (decision.kind === "restore" && decision.targetSeq !== null) {
      byTarget.delete(decision.targetSeq);
    } else if (decision.kind === "repoint" && decision.targetSeq !== null) {
      const target = byTarget.get(decision.targetSeq);
      if (target !== undefined) {
        byTarget.set(decision.targetSeq, {
          ...target,
          basis: decision.basis ?? target.basis,
          basisRef: decision.basisRef,
          note: decision.note ?? target.note,
        });
      }
    }
  }
  return [...byTarget.values()].sort((left, right) => left.seq - right.seq);
}
