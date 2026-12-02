import { HEADER_FIELDS, LINE_FIELDS, type HeaderField, type LineField } from "./review-actions";
import { LINE_FIELD_NAMES, blockerMessage, fieldLabel, type LabelTone } from "./review-labels";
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
};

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

  const headers: ScreenHeader[] = HEADER_FIELDS.map((field) => {
    const view = state.headers[field];
    const blocker = fieldBlockers.get(`header_field:${field}`);
    const origin = view.origin;
    const readAs =
      view.status === "corrected" && origin !== null && origin.value !== null && (origin.value !== view.value || origin.page !== view.page)
        ? `Read as ${origin.value}${origin.page === null ? "" : ` on page ${origin.page}`}`
        : null;
    return {
      field,
      name: HEADER_NAMES[field],
      ...screenField(view, blocker, canReview),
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
    };
  }

  const live = state.lines.filter((line) => !line.retired);
  const lines: ScreenLineRow[] = live.map((line) => {
    const fields = LINE_FIELDS.map((field) => ({
      field,
      name: LINE_FIELD_NAMES[field] ?? field,
      ...screenField(line.fields[field], fieldBlockers.get(`line_field:${line.lineId}.${field}`), canReview),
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
    liveLineIds: live.map((line) => line.lineId),
    carrierUnconfirmed: blockers.some((blocker) => blocker.kind === "carrier_unconfirmed"),
  };
}

function screenField(view: FieldView, blocker: Blocker | undefined, canReview: boolean): Omit<ScreenField, "readAs"> & { readAs: null } {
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
  };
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
