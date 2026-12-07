"use client";

import { useState, type ReactNode } from "react";
import { Button, ListPanel, StatusPill, type PillTone } from "ui";
import type { HeaderField, LineField } from "../../../review-actions";
import type {
  BlockerItem,
  BlockerTarget,
  ScreenConflict,
  ScreenDecision,
  ScreenField,
  ScreenHeader,
  ScreenLineField,
  ScreenLineRow,
  ScreenPiece,
} from "../../../review-screen-model";
import { reviewAction } from "./actions";
import styles from "./review.module.css";

const LINE_FIELDS: readonly { field: LineField; name: string }[] = [
  { field: "container", name: "Container" },
  { field: "charge", name: "Charge type" },
  { field: "charged_from", name: "Charged from" },
  { field: "charged_to", name: "Charged to" },
  { field: "days", name: "Days" },
  { field: "rate", name: "Rate" },
  { field: "amount", name: "Amount" },
];

export type Run = (command: unknown) => Promise<boolean>;

/** The field the bottom bar acts on. */
export type Selection =
  | { kind: "element"; key: string }
  | { kind: "header"; field: HeaderField }
  | { kind: "line"; lineId: string; field: LineField }
  | { kind: "lineRow"; lineId: string };

/** The id of a field's row, which a "Before approval" row scrolls to. */
export function selectionId(selection: Selection): string {
  if (selection.kind === "element") return `review-element-${selection.key}`;
  if (selection.kind === "header") return `review-header-${selection.field}`;
  if (selection.kind === "lineRow") return `review-line-${selection.lineId}`;
  return `review-line-${selection.lineId}-${selection.field}`;
}

export const PANEL_IDS = {
  pdf: "review-pdf",
  lines: "review-panel-lines",
  pieces: "review-panel-pieces",
  decisions: "review-panel-decisions",
} as const;

/** Sends one review command and reports its sentence. True when it was saved. */
export function useRun(invoiceId: string, reviewRevision: string, onMessage: (message: string) => void): [Run, boolean] {
  const [busy, setBusy] = useState(false);
  const run: Run = async (command) => {
    if (busy) return false;
    setBusy(true);
    try {
      const result = await reviewAction(invoiceId, reviewRevision, command);
      onMessage(result.message);
      return result.message === "";
    } finally {
      setBusy(false);
    }
  };
  return [run, busy];
}

export function pillTone(tone: ScreenField["tone"]): PillTone {
  return tone === "flag" ? "warn" : "neutral";
}

export function FieldPill({ field }: { field: Pick<ScreenField, "label" | "tone"> }) {
  return <StatusPill tone={pillTone(field.tone)}>{field.label}</StatusPill>;
}

/** Things that keep this invoice from being approved, in the database's own order. Each row jumps to what it names. */
export function BlockerList({ items, onJump }: { items: readonly BlockerItem[]; onJump: (target: BlockerTarget) => void }) {
  return (
    <ListPanel
      aria-label="Before approval"
      title="Before approval"
      side={items.length === 0 ? "Nothing left to check" : `${items.length} ${items.length === 1 ? "item" : "items"}`}
    >
      {items.map((item) =>
        item.target === null ? (
          <div key={item.key} className={`${styles.row} ${styles.rowPlain}`}>
            <span className={styles.plainDot} aria-hidden="true" />
            <span className={styles.rowText}>
              <span className={styles.rowName}>{item.message}</span>
              <span className={styles.rowSub}>Nothing to open here.</span>
            </span>
          </div>
        ) : (
          <button key={item.key} type="button" className={styles.row} onClick={() => onJump(item.target as BlockerTarget)}>
            <span className={styles.blockerDot} aria-hidden="true" />
            <span className={styles.rowText}>{item.message}</span>
            <span className={styles.rowGo} aria-hidden="true">
              →
            </span>
          </button>
        ),
      )}
    </ListPanel>
  );
}

/**
 * Verify and Correct for one header or line field, shown in the bottom bar. Correct needs a value and a page.
 * The Page box starts with the page the value was read from. Verify sends what is in the box, as before.
 */
export function FieldActions({
  id,
  field,
  run,
  busy,
  onVerify,
  onCorrect,
  choices,
}: {
  id: string;
  field: ScreenField;
  run: Run;
  busy: boolean;
  onVerify: (page: number | null) => unknown;
  onCorrect: (value: string, page: number) => unknown;
  choices?: readonly { value: string; label: string }[] | undefined;
}) {
  const [correcting, setCorrecting] = useState(false);
  const [value, setValue] = useState(field.value);
  const [page, setPage] = useState(field.suggestedPage === null ? "" : String(field.suggestedPage));
  const needsPage = field.page === null;
  if (!correcting) {
    return (
      <span className={styles.inline}>
        {field.canVerify && needsPage ? (
          <span className={styles.fld}>
            <label htmlFor={`${id}-verify-page`}>Page</label>
            <input
              id={`${id}-verify-page`}
              className={`${styles.input} ${styles.pageInput}`}
              inputMode="numeric"
              value={page}
              onChange={(event) => setPage(event.target.value)}
            />
          </span>
        ) : null}
        <Button variant="secondary" disabled={busy} onClick={() => setCorrecting(true)}>
          Correct
        </Button>
        {field.canVerify ? (
          <Button
            variant="primary"
            disabled={busy || (needsPage && page.trim() === "")}
            onClick={() => void run(onVerify(needsPage ? Number(page) : null))}
          >
            Verify
          </Button>
        ) : null}
      </span>
    );
  }
  return (
    <form
      className={styles.inline}
      onSubmit={(event) => {
        event.preventDefault();
        void run(onCorrect(value, Number(page))).then((saved) => {
          if (saved) setCorrecting(false);
        });
      }}
    >
      <span className={styles.fld}>
        <label htmlFor={`${id}-value`}>Value</label>
        {choices === undefined ? (
          <input id={`${id}-value`} className={styles.input} value={value} autoComplete="off" onChange={(event) => setValue(event.target.value)} />
        ) : (
          <select id={`${id}-value`} className={styles.select} value={value} onChange={(event) => setValue(event.target.value)}>
            <option value="">Choose</option>
            {choices.map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </select>
        )}
      </span>
      <span className={styles.fld}>
        <label htmlFor={`${id}-page`}>Page</label>
        <input
          id={`${id}-page`}
          className={`${styles.input} ${styles.pageInput}`}
          inputMode="numeric"
          value={page}
          onChange={(event) => setPage(event.target.value)}
        />
      </span>
      <Button type="submit" variant="primary" disabled={busy || value.trim() === "" || page.trim() === ""}>
        Save
      </Button>
      <Button variant="quiet" onClick={() => setCorrecting(false)}>
        Cancel
      </Button>
    </form>
  );
}

function FieldNotes({ field }: { field: ScreenField }) {
  return (
    <>
      {field.entered === null ? null : <span className={styles.rowSub}>{field.entered}</span>}
      {field.readAs === null ? null : <span className={styles.rowSub}>{field.readAs}</span>}
    </>
  );
}

/** One selectable field row: name, value, notes, page and pill. */
function FieldRow({
  id,
  name,
  value,
  field,
  selected,
  onSelect,
}: {
  id: string;
  name: ReactNode;
  value: string;
  field: ScreenField;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button id={id} type="button" className={styles.row} aria-pressed={selected} onClick={onSelect}>
      <span className={styles.rowText}>
        <span className={styles.rowName}>{name}</span>
        <span className={styles.rowSub}>{value}</span>
        <FieldNotes field={field} />
      </span>
      {field.page === null ? null : <span className={styles.rowPage}>p. {field.page}</span>}
      <FieldPill field={field} />
    </button>
  );
}

export function HeaderPanel({
  headers,
  selected,
  onSelect,
}: {
  headers: readonly ScreenHeader[];
  selected: Selection | null;
  onSelect: (field: HeaderField) => void;
}) {
  return (
    <ListPanel aria-label="Invoice header" title="Invoice header" side={`${headers.filter((header) => header.open).length} to check`}>
      {headers.map((header) => (
        <FieldRow
          key={header.field}
          id={selectionId({ kind: "header", field: header.field })}
          name={header.name}
          value={header.value}
          field={header}
          selected={selected?.kind === "header" && selected.field === header.field}
          onSelect={() => onSelect(header.field)}
        />
      ))}
    </ListPanel>
  );
}

export const CHARGE_CHOICES = [
  { value: "demurrage", label: "Demurrage" },
  { value: "detention", label: "Detention" },
];

export function lineValue(item: Pick<ScreenLineField, "field" | "value">): string {
  if (item.field === "charge") {
    return item.value === "" ? "Not set" : (CHARGE_CHOICES.find((choice) => choice.value === item.value)?.label ?? item.value);
  }
  return item.value || "Not set";
}

export function LinesPanel({
  lines,
  liveLineIds,
  run,
  busy,
  selected,
  onSelect,
  readOnly = false,
}: {
  lines: readonly ScreenLineRow[];
  liveLineIds: readonly string[];
  run: Run;
  busy: boolean;
  selected: Selection | null;
  onSelect: (lineId: string, field: LineField) => void;
  /** A replaced original: the lines are shown with no edit controls. */
  readOnly?: boolean;
}) {
  const [adding, setAdding] = useState(false);
  return (
    <ListPanel id="review-panel-lines" tabIndex={-1} aria-label="Charge lines" title="Charge lines" side={`${lines.length} ${lines.length === 1 ? "line" : "lines"}`}>
      {lines.length === 0 ? <p className={styles.empty}>This invoice has no charge lines.</p> : null}
      {lines.map((line) => (
        <LineRow
          key={line.lineId}
          line={line}
          liveLineIds={liveLineIds}
          run={run}
          busy={busy}
          selectedField={
            selected?.kind === "line" && selected.lineId === line.lineId
              ? selected.field
              : selected?.kind === "lineRow" && selected.lineId === line.lineId
                ? "line"
                : null
          }
          onSelect={(field) => onSelect(line.lineId, field)}
          readOnly={readOnly}
        />
      ))}
      {readOnly ? null : adding ? (
        <AddLineForm run={run} busy={busy} onDone={() => setAdding(false)} />
      ) : (
        <div className={styles.row}>
          <Button variant="secondary" onClick={() => setAdding(true)}>
            Add a missed line
          </Button>
        </div>
      )}
    </ListPanel>
  );
}

function LineRow({
  line,
  liveLineIds,
  run,
  busy,
  selectedField,
  onSelect,
  readOnly,
}: {
  line: ScreenLineRow;
  liveLineIds: readonly string[];
  run: Run;
  busy: boolean;
  /** The selected field on this line, or "line" when a blocker selected the whole line. */
  selectedField: LineField | "line" | null;
  onSelect: (field: LineField) => void;
  readOnly: boolean;
}) {
  const [expanded, setExpanded] = useState(line.open);
  const [removing, setRemoving] = useState(false);
  // Selecting a field on this line (from "Before approval") opens it in the same render, so the row is there to scroll to.
  const [seenField, setSeenField] = useState(selectedField);
  if (seenField !== selectedField) {
    setSeenField(selectedField);
    if (selectedField !== null) setExpanded(true);
  }
  const field = (name: LineField) => line.fields.find((item) => item.field === name);
  const charge = field("charge");
  const amount = field("amount");
  const chargeName = charge?.value === "demurrage" ? "Demurrage" : charge?.value === "detention" ? "Detention" : "Charge type not set";
  return (
    <div
      className={`${styles.lineBlock} ${selectedField === "line" ? styles.lineSelected : ""}`}
      id={selectionId({ kind: "lineRow", lineId: line.lineId })}
      tabIndex={-1}
      aria-current={selectedField === "line" ? "true" : undefined}
    >
      <button type="button" className={styles.row} aria-expanded={expanded} onClick={() => setExpanded((current) => !current)}>
        <span className={styles.rowText}>
          <span className={`${styles.rowName} ${styles.mono}`}>
            {line.lineId} · {field("container")?.value ?? ""}
          </span>
          <span className={styles.rowSub}>
            {chargeName} · {field("charged_from")?.value ?? ""} to {field("charged_to")?.value ?? ""}
          </span>
        </span>
        <span className={styles.amount}>{amount?.value ?? ""}</span>
        <StatusPill tone={line.open ? "warn" : "good"}>{line.open ? "Check this line" : "Checked"}</StatusPill>
      </button>
      {expanded ? (
        <div className={styles.lineGroup} role="group" aria-label={`Line ${line.lineId}`}>
          {line.fields.map((item) => (
            <FieldRow
              key={item.field}
              id={selectionId({ kind: "line", lineId: line.lineId, field: item.field })}
              name={item.name}
              value={lineValue(item)}
              field={item}
              selected={selectedField === item.field}
              onSelect={() => onSelect(item.field)}
            />
          ))}
          {readOnly ? null : removing ? (
            <BasisForm
              id={`remove-${line.lineId}`}
              intro="Remove this line only if it is not a charge the customer owes."
              bases={[
                { value: "not_a_charge", label: "It is not a charge" },
                { value: "printed_twice", label: "It is printed twice" },
              ]}
              references={liveLineIds.filter((id) => id !== line.lineId)}
              submitLabel="Remove this line"
              busy={busy}
              onCancel={() => setRemoving(false)}
              onSubmit={(basis, basisRef, note) => run({ kind: "remove_line", lineId: line.lineId, basis, basisRef, note })}
            />
          ) : (
            <div className={styles.row}>
              <Button variant="quiet" onClick={() => setRemoving(true)}>
                Remove this line
              </Button>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

function AddLineForm({ run, busy, onDone }: { run: Run; busy: boolean; onDone: () => void }) {
  const [values, setValues] = useState<Record<string, { value: string; page: string }>>(() =>
    Object.fromEntries(LINE_FIELDS.map(({ field }) => [field, { value: "", page: "" }])),
  );
  const complete = LINE_FIELDS.every(({ field }) => values[field]?.value.trim() !== "" && values[field]?.page.trim() !== "");
  return (
    <form
      className={styles.formBox}
      aria-label="Add a missed line"
      onSubmit={(event) => {
        event.preventDefault();
        const fields = Object.fromEntries(
          LINE_FIELDS.map(({ field }) => [field, { value: values[field]?.value ?? "", page: Number(values[field]?.page ?? "") }]),
        );
        void run({ kind: "add_line", fields }).then((saved) => {
          if (saved) onDone();
        });
      }}
    >
      <p className={styles.note}>Enter every field as printed, with the page it is on.</p>
      {LINE_FIELDS.map(({ field, name }) => (
        <div key={field} className={styles.inline}>
          <span className={styles.fld}>
            <label htmlFor={`add-${field}`}>{name}</label>
            {field === "charge" ? (
              <select
                id={`add-${field}`}
                className={styles.select}
                value={values[field]?.value ?? ""}
                onChange={(event) => setValues((current) => ({ ...current, [field]: { value: event.target.value, page: current[field]?.page ?? "" } }))}
              >
                <option value="">Choose</option>
                {CHARGE_CHOICES.map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {choice.label}
                  </option>
                ))}
              </select>
            ) : (
              <input
                id={`add-${field}`}
                className={styles.input}
                value={values[field]?.value ?? ""}
                autoComplete="off"
                onChange={(event) => setValues((current) => ({ ...current, [field]: { value: event.target.value, page: current[field]?.page ?? "" } }))}
              />
            )}
          </span>
          <span className={styles.fld}>
            <label htmlFor={`add-${field}-page`}>Page</label>
            <input
              id={`add-${field}-page`}
              className={`${styles.input} ${styles.pageInput}`}
              inputMode="numeric"
              value={values[field]?.page ?? ""}
              onChange={(event) => setValues((current) => ({ ...current, [field]: { value: current[field]?.value ?? "", page: event.target.value } }))}
            />
          </span>
        </div>
      ))}
      <div className={styles.actions}>
        <Button type="submit" variant="primary" disabled={busy || !complete}>
          Add line
        </Button>
        <Button variant="quiet" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** A basis with no default, an optional reference, and a note of at least 10 characters. */
function BasisForm({
  id,
  intro,
  bases,
  references,
  submitLabel,
  busy,
  onCancel,
  onSubmit,
}: {
  id: string;
  intro: string;
  bases: readonly { value: string; label: string; needsRef?: boolean }[];
  references: readonly string[];
  submitLabel: string;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (basis: string, basisRef: string | null, note: string) => Promise<boolean>;
}) {
  const [basis, setBasis] = useState("");
  const [basisRef, setBasisRef] = useState("");
  const [note, setNote] = useState("");
  const needsRef = basis !== "" && basis !== "not_a_charge";
  const ready = basis !== "" && (!needsRef || basisRef !== "") && note.trim().length >= 10;
  return (
    <form
      className={styles.formBox}
      onSubmit={(event) => {
        event.preventDefault();
        void onSubmit(basis, needsRef ? basisRef : null, note.trim()).then((saved) => {
          if (saved) onCancel();
        });
      }}
    >
      <p className={styles.note}>{intro}</p>
      <fieldset className={styles.fieldset}>
        <legend>Basis</legend>
        {bases.map((item) => (
          <label key={item.value} className={styles.choice}>
            <input type="radio" name={`${id}-basis`} value={item.value} checked={basis === item.value} onChange={() => setBasis(item.value)} />
            {item.label}
          </label>
        ))}
      </fieldset>
      {needsRef ? (
        <div className={styles.fld}>
          <label htmlFor={`${id}-ref`}>Which one</label>
          <select id={`${id}-ref`} className={styles.select} value={basisRef} onChange={(event) => setBasisRef(event.target.value)}>
            <option value="">Choose</option>
            {references.map((ref) => (
              <option key={ref} value={ref}>
                {ref}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      <div className={styles.fld}>
        <label htmlFor={`${id}-note`}>Note</label>
        <textarea id={`${id}-note`} className={styles.textarea} value={note} maxLength={2000} onChange={(event) => setNote(event.target.value)} />
        <span className={styles.help}>At least 10 characters.</span>
      </div>
      <div className={styles.actions}>
        <Button type="submit" variant="primary" disabled={busy || !ready}>
          {submitLabel}
        </Button>
        <Button variant="quiet" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

export function PiecesPanel({
  pieces,
  liveLineIds,
  run,
  busy,
  onShowPage,
}: {
  pieces: readonly ScreenPiece[];
  liveLineIds: readonly string[];
  run: Run;
  busy: boolean;
  onShowPage: (page: number) => void;
}) {
  if (pieces.length === 0) return null;
  return (
    <ListPanel id="review-panel-pieces" tabIndex={-1} aria-label="Line pieces" title="Line pieces" side={`Join or dismiss: ${pieces.length}`}>
      {pieces.map((piece) => (
        <PieceRow key={piece.occurrenceId} piece={piece} pieces={pieces} liveLineIds={liveLineIds} run={run} busy={busy} onShowPage={onShowPage} />
      ))}
    </ListPanel>
  );
}

function PieceRow({
  piece,
  pieces,
  liveLineIds,
  run,
  busy,
  onShowPage,
}: {
  piece: ScreenPiece;
  pieces: readonly ScreenPiece[];
  liveLineIds: readonly string[];
  run: Run;
  busy: boolean;
  onShowPage: (page: number) => void;
}) {
  const [mode, setMode] = useState<"none" | "join" | "dismiss">("none");
  const [partner, setPartner] = useState<string>("");
  const partners = pieces.filter((other) => other.kind !== piece.kind);
  const suggested = piece.suggestedWith === null ? undefined : partners.find((other) => other.occurrenceId === piece.suggestedWith);
  return (
    <div className={styles.lineBlock}>
      <div className={styles.formBox}>
        <span className={styles.rowText}>
          <span className={styles.rowName}>
            {piece.kindLabel}
            {piece.page === null ? "" : `, page ${piece.page}`}
          </span>
          <span className={styles.rowSub}>{piece.fields.map((field) => `${field.name}: ${field.value}`).join(" · ") || "No fields"}</span>
        </span>
        <span className={styles.actions}>
          {piece.page === null ? null : (
            <Button variant="quiet" onClick={() => onShowPage(piece.page as number)}>
              Show page
            </Button>
          )}
          {suggested === undefined ? null : (
            <Button
              variant="secondary"
              onClick={() => {
                setPartner(suggested.occurrenceId);
                setMode("join");
              }}
            >
              Join with page {suggested.page ?? "?"} piece
            </Button>
          )}
          <Button
            variant="quiet"
            onClick={() => {
              setPartner("");
              setMode("join");
            }}
          >
            Join manually
          </Button>
          <Button variant="quiet" onClick={() => setMode("dismiss")}>
            Dismiss
          </Button>
        </span>
      </div>
      {mode === "join" ? (
        <JoinForm piece={piece} partners={partners} partner={partner} onPartner={setPartner} run={run} busy={busy} onCancel={() => setMode("none")} />
      ) : null}
      {mode === "dismiss" ? (
        <BasisForm
          id={`dismiss-${piece.occurrenceId}`}
          intro="Dismiss only if this piece is not a charge the customer owes. It will be left out of every check and every claim."
          bases={[
            { value: "not_a_charge", label: "It is not a charge" },
            { value: "already_counted", label: "It is already counted in a line" },
            { value: "printed_twice", label: "It is printed twice" },
          ]}
          references={[...liveLineIds, ...pieces.filter((other) => other.occurrenceId !== piece.occurrenceId).map((other) => other.occurrenceId)]}
          submitLabel="Dismiss"
          busy={busy}
          onCancel={() => setMode("none")}
          onSubmit={(basis, basisRef, note) => run({ kind: "dismiss", occurrence: piece.occurrenceId, basis, basisRef, note })}
        />
      ) : null}
    </div>
  );
}

type JoinChoice = "head" | "tail" | "enter" | "";

function JoinForm({
  piece,
  partners,
  partner,
  onPartner,
  run,
  busy,
  onCancel,
}: {
  piece: ScreenPiece;
  partners: readonly ScreenPiece[];
  partner: string;
  onPartner: (id: string) => void;
  run: Run;
  busy: boolean;
  onCancel: () => void;
}) {
  const other = partners.find((item) => item.occurrenceId === partner);
  const head = piece.kind === "head" ? piece : other;
  const tail = piece.kind === "tail" ? piece : other;
  const [choices, setChoices] = useState<Record<string, JoinChoice>>({});
  const [fills, setFills] = useState<Record<string, { value: string; page: string }>>({});
  const valueOf = (side: ScreenPiece | undefined, field: LineField) => side?.fields.find((item) => item.field === field)?.value;
  const rows = LINE_FIELDS.map(({ field, name }) => {
    const headValue = valueOf(head, field);
    const tailValue = valueOf(tail, field);
    const disagree = headValue !== undefined && tailValue !== undefined && headValue !== tailValue;
    const missing = headValue === undefined && tailValue === undefined;
    return { field, name, headValue, tailValue, disagree, missing };
  });
  const ready =
    head !== undefined &&
    tail !== undefined &&
    rows.every((row) => {
      const choice = choices[row.field] ?? "";
      const fill = fills[row.field];
      const filled = fill !== undefined && fill.value.trim() !== "" && fill.page.trim() !== "";
      if (row.missing) return filled;
      if (row.disagree) return choice === "head" || choice === "tail" || (choice === "enter" && filled);
      return true;
    });
  return (
    <form
      className={styles.formBox}
      aria-label="Join line pieces"
      onSubmit={(event) => {
        event.preventDefault();
        if (head === undefined || tail === undefined) return;
        const choose: Record<string, "head" | "tail"> = {};
        const fill: Record<string, { value: string; page: number }> = {};
        for (const row of rows) {
          const choice = choices[row.field] ?? "";
          const entry = fills[row.field];
          if (row.disagree && (choice === "head" || choice === "tail")) choose[row.field] = choice;
          if ((row.missing || (row.disagree && choice === "enter")) && entry !== undefined) {
            fill[row.field] = { value: entry.value, page: Number(entry.page) };
          }
        }
        void run({ kind: "join", head: head.occurrenceId, tail: tail.occurrenceId, choose, fill }).then((saved) => {
          if (saved) onCancel();
        });
      }}
    >
      <div className={styles.fld}>
        <label htmlFor={`join-${piece.occurrenceId}`}>Join with</label>
        <select id={`join-${piece.occurrenceId}`} className={styles.select} value={partner} onChange={(event) => onPartner(event.target.value)}>
          <option value="">Choose a piece</option>
          {partners.map((item) => (
            <option key={item.occurrenceId} value={item.occurrenceId}>
              {item.kindLabel}
              {item.page === null ? "" : `, page ${item.page}`}
            </option>
          ))}
        </select>
      </div>
      {head === undefined || tail === undefined ? null : (
        <div className={styles.lineGroup} role="group" aria-label="The joined line">
          {rows.map((row) => (
            <JoinField
              key={row.field}
              id={`join-${piece.occurrenceId}-${row.field}`}
              name={row.name}
              headValue={row.headValue}
              headPage={head.page}
              tailValue={row.tailValue}
              tailPage={tail.page}
              disagree={row.disagree}
              missing={row.missing}
              choice={choices[row.field] ?? ""}
              fill={fills[row.field] ?? { value: "", page: "" }}
              onChoice={(choice) => setChoices((current) => ({ ...current, [row.field]: choice }))}
              onFill={(fill) => setFills((current) => ({ ...current, [row.field]: fill }))}
            />
          ))}
        </div>
      )}
      <div className={styles.actions}>
        <Button type="submit" variant="primary" disabled={busy || !ready}>
          Join
        </Button>
        <Button variant="quiet" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function JoinField({
  id,
  name,
  headValue,
  headPage,
  tailValue,
  tailPage,
  disagree,
  missing,
  choice,
  fill,
  onChoice,
  onFill,
}: {
  id: string;
  name: string;
  headValue: string | undefined;
  headPage: number | null;
  tailValue: string | undefined;
  tailPage: number | null;
  disagree: boolean;
  missing: boolean;
  choice: JoinChoice;
  fill: { value: string; page: string };
  onChoice: (choice: JoinChoice) => void;
  onFill: (fill: { value: string; page: string }) => void;
}) {
  const entry = (
    <span className={styles.inline}>
      <span className={styles.fld}>
        <label htmlFor={`${id}-value`}>Value</label>
        <input id={`${id}-value`} className={styles.input} value={fill.value} onChange={(event) => onFill({ ...fill, value: event.target.value })} />
      </span>
      <span className={styles.fld}>
        <label htmlFor={`${id}-page`}>Page</label>
        <input
          id={`${id}-page`}
          className={`${styles.input} ${styles.pageInput}`}
          inputMode="numeric"
          value={fill.page}
          onChange={(event) => onFill({ ...fill, page: event.target.value })}
        />
      </span>
    </span>
  );
  let body: ReactNode;
  if (missing) {
    body = (
      <>
        <span className={styles.rowSub}>Neither piece has this. Enter it.</span>
        {entry}
      </>
    );
  } else if (disagree) {
    body = (
      <fieldset className={styles.fieldset}>
        <legend>Choose which value is right</legend>
        <label className={styles.choice}>
          <input type="radio" name={`${id}-choice`} checked={choice === "head"} onChange={() => onChoice("head")} /> {headValue}
          {headPage === null ? "" : ` (page ${headPage})`}
        </label>
        <label className={styles.choice}>
          <input type="radio" name={`${id}-choice`} checked={choice === "tail"} onChange={() => onChoice("tail")} /> {tailValue}
          {tailPage === null ? "" : ` (page ${tailPage})`}
        </label>
        <label className={styles.choice}>
          <input type="radio" name={`${id}-choice`} checked={choice === "enter"} onChange={() => onChoice("enter")} /> Enter a value
        </label>
        {choice === "enter" ? entry : null}
      </fieldset>
    );
  } else {
    body = <span className={styles.rowSub}>{headValue ?? tailValue}</span>;
  }
  return (
    <div className={styles.formBox}>
      <span className={styles.rowName}>{name}</span>
      {body}
    </div>
  );
}

/** Dismissed pieces and removed lines in one panel, each list as before. */
export function DecisionsPanel({
  dismissed,
  removed,
  showDismissed,
  dismissedReferences,
  removedReferences,
  run,
  busy,
  readOnly = false,
}: {
  dismissed: readonly ScreenDecision[];
  removed: readonly ScreenDecision[];
  /** Shown while there are pieces or dismissals. */
  showDismissed: boolean;
  dismissedReferences: readonly string[];
  removedReferences: readonly string[];
  run: Run;
  busy: boolean;
  /** A replaced original: decisions are shown as history with no actions. */
  readOnly?: boolean;
}) {
  const showRemoved = removed.length > 0;
  if (!showDismissed && !showRemoved) return null;
  return (
    <ListPanel
      id="review-panel-decisions"
      tabIndex={-1}
      aria-label="Dismissed and removed"
      title="Dismissed and removed"
      side={`${dismissed.length + removed.length}`}
    >
      {showDismissed ? (
        <section aria-label="Dismissed pieces">
          <h3 className={styles.subhead}>Dismissed pieces</h3>
          {dismissed.length === 0 ? <p className={styles.empty}>No pieces were dismissed.</p> : null}
          {dismissed.map((decision) => (
            <DecisionRow key={decision.seq} decision={decision} references={dismissedReferences} run={run} busy={busy} readOnly={readOnly} />
          ))}
        </section>
      ) : null}
      {showRemoved ? (
        <section aria-label="Removed lines">
          <h3 className={styles.subhead}>Removed lines</h3>
          {removed.map((decision) => (
            <DecisionRow key={decision.seq} decision={decision} references={removedReferences} run={run} busy={busy} readOnly={readOnly} />
          ))}
        </section>
      ) : null}
    </ListPanel>
  );
}

function DecisionRow({
  decision,
  references,
  run,
  busy,
  readOnly,
}: {
  decision: ScreenDecision;
  references: readonly string[];
  run: Run;
  busy: boolean;
  readOnly: boolean;
}) {
  const [mode, setMode] = useState<"none" | "restore" | "repoint" | "not_a_charge">("none");
  const [target, setTarget] = useState("");
  const [note, setNote] = useState("");
  const noteReady = note.trim().length >= 10;
  const id = `decision-${decision.seq}`;
  const close = (saved: boolean) => {
    if (saved) {
      setMode("none");
      setNote("");
      setTarget("");
    }
  };
  const noteField = (
    <span className={styles.fld}>
      <label htmlFor={`${id}-note`}>Note</label>
      <input id={`${id}-note`} className={styles.input} value={note} maxLength={2000} onChange={(event) => setNote(event.target.value)} />
    </span>
  );
  const others = references.filter((ref) => ref !== decision.lineId);
  return (
    <div className={styles.formBox}>
      <span className={styles.rowText}>
        <span className={styles.rowName}>
          {decision.what}
          {decision.amount === null ? "" : ` · ${decision.amount}`}
        </span>
        <span className={styles.rowSub}>
          {decision.basis}
          {decision.basisRef === null ? "" : ` ${decision.basisRef}`} · {decision.note}
        </span>
        <span className={styles.rowSub}>
          {decision.by}
          {decision.at === "" ? "" : ` · ${decision.at.slice(0, 16).replace("T", " ")}`}
        </span>
      </span>
      {decision.invalid ? (
        <span>
          <StatusPill tone="warn">Points at a line that is gone</StatusPill>
        </span>
      ) : null}
      {!readOnly && decision.invalid && mode === "none" ? (
        <span className={styles.actions}>
          {decision.kind === "dismiss" ? (
            <Button variant="secondary" onClick={() => setMode("restore")}>
              Restore this piece
            </Button>
          ) : null}
          {others.length === 0 ? null : (
            <Button variant="quiet" onClick={() => setMode("repoint")}>
              Point it at another line
            </Button>
          )}
          <Button variant="quiet" onClick={() => setMode("not_a_charge")}>
            It is not a charge
          </Button>
        </span>
      ) : null}
      {mode === "restore" ? (
        <form
          className={styles.inline}
          onSubmit={(event) => {
            event.preventDefault();
            void run({ kind: "restore", seq: decision.seq, note: note.trim() }).then(close);
          }}
        >
          {noteField}
          <Button type="submit" variant="primary" disabled={busy || !noteReady}>
            Restore this piece
          </Button>
          <Button variant="quiet" onClick={() => setMode("none")}>
            Cancel
          </Button>
        </form>
      ) : null}
      {mode === "repoint" ? (
        <form
          className={styles.inline}
          onSubmit={(event) => {
            event.preventDefault();
            void run({ kind: "repoint", seq: decision.seq, basisRef: target }).then(close);
          }}
        >
          <select aria-label="Point it at" className={styles.select} value={target} onChange={(event) => setTarget(event.target.value)}>
            <option value="">Choose</option>
            {others.map((ref) => (
              <option key={ref} value={ref}>
                {ref}
              </option>
            ))}
          </select>
          <Button type="submit" variant="primary" disabled={busy || target === ""}>
            Save
          </Button>
          <Button variant="quiet" onClick={() => setMode("none")}>
            Cancel
          </Button>
        </form>
      ) : null}
      {mode === "not_a_charge" ? (
        <form
          className={styles.inline}
          onSubmit={(event) => {
            event.preventDefault();
            void run({ kind: "repoint", seq: decision.seq, basis: "not_a_charge", note: note.trim() }).then(close);
          }}
        >
          <span className={styles.note}>No line on the invoice fits. Keep it out as not a charge.</span>
          {noteField}
          <Button type="submit" variant="primary" disabled={busy || !noteReady}>
            Save
          </Button>
          <Button variant="quiet" onClick={() => setMode("none")}>
            Cancel
          </Button>
        </form>
      ) : null}
    </div>
  );
}

/** Lists each candidate with its page. No default, and the reason is required. */
export function ConflictPick({
  conflict,
  elementKey,
  run,
  busy,
  onShowPage,
}: {
  conflict: ScreenConflict;
  elementKey: string;
  run: Run;
  busy: boolean;
  onShowPage: (page: number) => void;
}) {
  const [chosen, setChosen] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  if (conflict.picked !== null) {
    return (
      <p className={`${styles.note} ${styles.formBox}`}>
        Picked page {conflict.picked.page}
        {conflict.picked.byName === null ? "" : ` by ${conflict.picked.byName}`}
        {conflict.picked.reason === null ? "" : `: ${conflict.picked.reason}`}
      </p>
    );
  }
  const candidate = chosen === null ? null : conflict.values[chosen];
  return (
    <form
      className={styles.formBox}
      onSubmit={(event) => {
        event.preventDefault();
        if (candidate === null || candidate === undefined) return;
        void run({ kind: "element", key: elementKey, action: "pick", text: candidate.text, page: candidate.page, reason: reason.trim() });
      }}
    >
      <fieldset className={styles.fieldset}>
        <legend>Pages disagree. Pick which page is right.</legend>
        {conflict.values.map((value, index) => (
          <label key={`${value.page}-${index}`} className={styles.choice}>
            <input type="radio" name={`pick-${elementKey}`} checked={chosen === index} onChange={() => setChosen(index)} /> Page {value.page}:{" "}
            {value.text}
            <Button variant="quiet" onClick={() => onShowPage(value.page)}>
              Show page
            </Button>
          </label>
        ))}
      </fieldset>
      <span className={styles.inline}>
        <span className={styles.fld}>
          <label htmlFor={`pick-${elementKey}-reason`}>Reason</label>
          <input id={`pick-${elementKey}-reason`} className={styles.input} value={reason} onChange={(event) => setReason(event.target.value)} />
        </span>
        <Button type="submit" variant="primary" disabled={busy || candidate === null || reason.trim() === ""}>
          Use this value
        </Button>
      </span>
    </form>
  );
}
