"use client";

import { useState, type ReactNode } from "react";
import type { LineField } from "../../../review-actions";
import type {
  ScreenConflict,
  ScreenDecision,
  ScreenField,
  ScreenHeader,
  ScreenLineRow,
  ScreenPiece,
} from "../../../review-screen-model";
import { reviewAction } from "./actions";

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

function toneClass(tone: ScreenField["tone"]): string {
  if (tone === "flag") return "st warn";
  if (tone === "export") return "st out";
  return "st";
}

export function StatusPill({ field }: { field: Pick<ScreenField, "label" | "tone"> }) {
  return <span className={toneClass(field.tone)}>{field.label}</span>;
}

/** Things that keep this invoice from being approved, in the database's own order. */
export function BlockerList({ blockers }: { blockers: readonly string[] }) {
  if (blockers.length === 0) {
    return (
      <section className="panel" aria-label="Before approval">
        <div className="ph">
          <h2>Before approval</h2>
          <div className="side">Nothing left to check</div>
        </div>
      </section>
    );
  }
  return (
    <section className="panel" aria-label="Before approval">
      <div className="ph">
        <h2>Before approval</h2>
        <div className="side">
          {blockers.length} {blockers.length === 1 ? "item" : "items"}
        </div>
      </div>
      {blockers.map((message) => (
        <div key={message} className="row">
          <span className="l">{message}</span>
          <span className="st warn">Open</span>
        </div>
      ))}
    </section>
  );
}

/** Verify and Correct for one field. Correct needs a value and a page. */
function FieldActions({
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
  const [page, setPage] = useState(field.page === null ? "" : String(field.page));
  const needsPage = field.page === null;
  if (!correcting) {
    return (
      <span className="bar-actions">
        {field.canVerify ? (
          <button
            type="button"
            className="btn"
            disabled={busy || (needsPage && page.trim() === "")}
            onClick={() => void run(onVerify(needsPage ? Number(page) : null))}
          >
            Verify
          </button>
        ) : null}
        {field.canVerify && needsPage ? (
          <span className="fld bar-field page">
            <label htmlFor={`${id}-verify-page`}>Page</label>
            <input id={`${id}-verify-page`} inputMode="numeric" value={page} onChange={(event) => setPage(event.target.value)} />
          </span>
        ) : null}
        <button type="button" className="btn ghost" disabled={busy} onClick={() => setCorrecting(true)}>
          Correct
        </button>
      </span>
    );
  }
  return (
    <form
      className="bar-form"
      onSubmit={(event) => {
        event.preventDefault();
        void run(onCorrect(value, Number(page))).then((saved) => {
          if (saved) setCorrecting(false);
        });
      }}
    >
      <span className="fld bar-field">
        <label htmlFor={`${id}-value`}>Value</label>
        {choices === undefined ? (
          <input id={`${id}-value`} value={value} autoComplete="off" onChange={(event) => setValue(event.target.value)} />
        ) : (
          <select id={`${id}-value`} value={value} onChange={(event) => setValue(event.target.value)}>
            <option value="">Choose</option>
            {choices.map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </select>
        )}
      </span>
      <span className="fld bar-field page">
        <label htmlFor={`${id}-page`}>Page</label>
        <input id={`${id}-page`} inputMode="numeric" value={page} onChange={(event) => setPage(event.target.value)} />
      </span>
      <button type="submit" className="btn primary" disabled={busy || value.trim() === "" || page.trim() === ""}>
        Save
      </button>
      <button type="button" className="btn ghost" onClick={() => setCorrecting(false)}>
        Cancel
      </button>
    </form>
  );
}

function FieldNotes({ field }: { field: ScreenField }) {
  return (
    <>
      {field.entered === null ? null : <span className="s">{field.entered}</span>}
      {field.readAs === null ? null : <span className="s">{field.readAs}</span>}
    </>
  );
}

export function HeaderPanel({
  headers,
  run,
  busy,
  onShowPage,
}: {
  headers: readonly ScreenHeader[];
  run: Run;
  busy: boolean;
  onShowPage: (page: number) => void;
}) {
  return (
    <section className="panel" aria-label="Invoice header">
      <div className="ph">
        <h2>Invoice header</h2>
        <div className="side">{headers.filter((header) => header.open).length} to check</div>
      </div>
      {headers.map((header) => (
        <div key={header.field} className="row">
          <span className="l">
            {header.name}
            <span className="s">
              {header.value}
              {header.page === null ? null : (
                <>
                  {" · "}
                  <button type="button" className="btn ghost" onClick={() => onShowPage(header.page as number)}>
                    Show page {header.page}
                  </button>
                </>
              )}
            </span>
            <FieldNotes field={header} />
          </span>
          <StatusPill field={header} />
          <FieldActions
            id={`header-${header.field}`}
            field={header}
            run={run}
            busy={busy}
            onVerify={(page) => ({ kind: "header", field: header.field, action: "verify", page: page ?? header.page })}
            onCorrect={(value, page) => ({ kind: "header", field: header.field, action: "correct", value, page })}
          />
        </div>
      ))}
    </section>
  );
}

const CHARGE_CHOICES = [
  { value: "demurrage", label: "Demurrage" },
  { value: "detention", label: "Detention" },
];

export function LinesPanel({
  lines,
  liveLineIds,
  run,
  busy,
  onShowPage,
}: {
  lines: readonly ScreenLineRow[];
  liveLineIds: readonly string[];
  run: Run;
  busy: boolean;
  onShowPage: (page: number) => void;
}) {
  const [adding, setAdding] = useState(false);
  return (
    <section className="panel" aria-label="Charge lines">
      <div className="ph">
        <h2>Charge lines</h2>
        <div className="side">
          {lines.length} {lines.length === 1 ? "line" : "lines"}
        </div>
      </div>
      {lines.length === 0 ? <p className="empty">This invoice has no charge lines.</p> : null}
      {lines.map((line) => (
        <LineRow key={line.lineId} line={line} liveLineIds={liveLineIds} run={run} busy={busy} onShowPage={onShowPage} />
      ))}
      <div className="row">
        {adding ? (
          <AddLineForm run={run} busy={busy} onDone={() => setAdding(false)} />
        ) : (
          <button type="button" className="btn" onClick={() => setAdding(true)}>
            Add a missed line
          </button>
        )}
      </div>
    </section>
  );
}

function LineRow({
  line,
  liveLineIds,
  run,
  busy,
  onShowPage,
}: {
  line: ScreenLineRow;
  liveLineIds: readonly string[];
  run: Run;
  busy: boolean;
  onShowPage: (page: number) => void;
}) {
  const [expanded, setExpanded] = useState(line.open);
  const [removing, setRemoving] = useState(false);
  const field = (name: LineField) => line.fields.find((item) => item.field === name);
  const charge = field("charge");
  const amount = field("amount");
  const chargeName = charge?.value === "demurrage" ? "Demurrage" : charge?.value === "detention" ? "Detention" : "Charge type not set";
  return (
    <div>
      <button
        type="button"
        className={expanded ? "row sel" : "row"}
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
      >
        <span className="l mono2">
          {line.lineId} · {field("container")?.value ?? ""}
          <span className="s">
            {chargeName} · {field("charged_from")?.value ?? ""} to {field("charged_to")?.value ?? ""}
          </span>
        </span>
        <span className="line-amount">{amount?.value ?? ""}</span>
        <span className={line.open ? "st warn" : "st"}>{line.open ? "Check this line" : "Checked"}</span>
      </button>
      {expanded ? (
        <>
          {line.fields.map((item) => (
            <div key={item.field} className="row">
              <span className="l">
                {item.name}
                <span className="s">
                  {item.field === "charge" ? (item.value === "" ? "Not set" : CHARGE_CHOICES.find((c) => c.value === item.value)?.label ?? item.value) : item.value || "Not set"}
                  {item.page === null ? null : (
                    <>
                      {" · "}
                      <button type="button" className="btn ghost" onClick={() => onShowPage(item.page as number)}>
                        Show page {item.page}
                      </button>
                    </>
                  )}
                </span>
                <FieldNotes field={item} />
              </span>
              <StatusPill field={item} />
              <FieldActions
                id={`${line.lineId}-${item.field}`}
                field={item}
                run={run}
                busy={busy}
                choices={item.field === "charge" ? CHARGE_CHOICES : undefined}
                onVerify={(page) => ({ kind: "line_verify", lineId: line.lineId, field: item.field, page })}
                onCorrect={(value, page) => ({ kind: "line_correct", lineId: line.lineId, field: item.field, value, page })}
              />
            </div>
          ))}
          <div className="row">
            {removing ? (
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
                onSubmit={(basis, basisRef, note) =>
                  run({ kind: "remove_line", lineId: line.lineId, basis, basisRef, note })
                }
              />
            ) : (
              <button type="button" className="btn ghost" onClick={() => setRemoving(true)}>
                Remove this line
              </button>
            )}
          </div>
        </>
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
      className="stack"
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
      <p className="why-body">Enter every field as printed, with the page it is on.</p>
      {LINE_FIELDS.map(({ field, name }) => (
        <div key={field} className="bar-form">
          <span className="fld bar-field">
            <label htmlFor={`add-${field}`}>{name}</label>
            {field === "charge" ? (
              <select
                id={`add-${field}`}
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
                value={values[field]?.value ?? ""}
                autoComplete="off"
                onChange={(event) => setValues((current) => ({ ...current, [field]: { value: event.target.value, page: current[field]?.page ?? "" } }))}
              />
            )}
          </span>
          <span className="fld bar-field page">
            <label htmlFor={`add-${field}-page`}>Page</label>
            <input
              id={`add-${field}-page`}
              inputMode="numeric"
              value={values[field]?.page ?? ""}
              onChange={(event) => setValues((current) => ({ ...current, [field]: { value: current[field]?.value ?? "", page: event.target.value } }))}
            />
          </span>
        </div>
      ))}
      <div className="bar-form">
        <button type="submit" className="btn primary" disabled={busy || !complete}>
          Add line
        </button>
        <button type="button" className="btn ghost" onClick={onDone}>
          Cancel
        </button>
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
      className="stack"
      onSubmit={(event) => {
        event.preventDefault();
        void onSubmit(basis, needsRef ? basisRef : null, note.trim()).then((saved) => {
          if (saved) onCancel();
        });
      }}
    >
      <p className="why-body">{intro}</p>
      <fieldset className="fld">
        <legend>Basis</legend>
        {bases.map((item) => (
          <label key={item.value} className="choice">
            <input
              type="radio"
              name={`${id}-basis`}
              value={item.value}
              checked={basis === item.value}
              onChange={() => setBasis(item.value)}
            />{" "}
            {item.label}
          </label>
        ))}
      </fieldset>
      {needsRef ? (
        <div className="fld">
          <label htmlFor={`${id}-ref`}>Which one</label>
          <select id={`${id}-ref`} value={basisRef} onChange={(event) => setBasisRef(event.target.value)}>
            <option value="">Choose</option>
            {references.map((ref) => (
              <option key={ref} value={ref}>
                {ref}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      <div className="fld">
        <label htmlFor={`${id}-note`}>Note</label>
        <textarea id={`${id}-note`} value={note} maxLength={2000} onChange={(event) => setNote(event.target.value)} />
        <span className="help">At least 10 characters.</span>
      </div>
      <div className="bar-form">
        <button type="submit" className="btn primary" disabled={busy || !ready}>
          {submitLabel}
        </button>
        <button type="button" className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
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
    <section className="panel" aria-label="Line pieces">
      <div className="ph">
        <h2>Line pieces</h2>
        <div className="side">Join or dismiss: {pieces.length}</div>
      </div>
      {pieces.map((piece) => (
        <PieceRow key={piece.occurrenceId} piece={piece} pieces={pieces} liveLineIds={liveLineIds} run={run} busy={busy} onShowPage={onShowPage} />
      ))}
    </section>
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
    <div>
      <div className="row">
        <span className="l">
          {piece.kindLabel}
          {piece.page === null ? "" : `, page ${piece.page}`}
          <span className="s">{piece.fields.map((field) => `${field.name}: ${field.value}`).join(" · ") || "No fields"}</span>
        </span>
        <span className="bar-actions">
          {piece.page === null ? null : (
            <button type="button" className="btn ghost" onClick={() => onShowPage(piece.page as number)}>
              Show page
            </button>
          )}
          {suggested === undefined ? null : (
            <button
              type="button"
              className="btn"
              onClick={() => {
                setPartner(suggested.occurrenceId);
                setMode("join");
              }}
            >
              Join with page {suggested.page ?? "?"} piece
            </button>
          )}
          <button
            type="button"
            className="btn ghost"
            onClick={() => {
              setPartner("");
              setMode("join");
            }}
          >
            Join manually
          </button>
          <button type="button" className="btn ghost" onClick={() => setMode("dismiss")}>
            Dismiss
          </button>
        </span>
      </div>
      {mode === "join" ? (
        <JoinForm
          piece={piece}
          partners={partners}
          partner={partner}
          onPartner={setPartner}
          run={run}
          busy={busy}
          onCancel={() => setMode("none")}
        />
      ) : null}
      {mode === "dismiss" ? (
        <div className="row">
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
        </div>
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
      className="stack"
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
      <div className="fld">
        <label htmlFor={`join-${piece.occurrenceId}`}>Join with</label>
        <select id={`join-${piece.occurrenceId}`} value={partner} onChange={(event) => onPartner(event.target.value)}>
          <option value="">Choose a piece</option>
          {partners.map((item) => (
            <option key={item.occurrenceId} value={item.occurrenceId}>
              {item.kindLabel}
              {item.page === null ? "" : `, page ${item.page}`}
            </option>
          ))}
        </select>
      </div>
      {head === undefined || tail === undefined
        ? null
        : rows.map((row) => (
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
      <div className="bar-form">
        <button type="submit" className="btn primary" disabled={busy || !ready}>
          Join
        </button>
        <button type="button" className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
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
    <span className="bar-form">
      <span className="fld bar-field">
        <label htmlFor={`${id}-value`}>Value</label>
        <input id={`${id}-value`} value={fill.value} onChange={(event) => onFill({ ...fill, value: event.target.value })} />
      </span>
      <span className="fld bar-field page">
        <label htmlFor={`${id}-page`}>Page</label>
        <input id={`${id}-page`} inputMode="numeric" value={fill.page} onChange={(event) => onFill({ ...fill, page: event.target.value })} />
      </span>
    </span>
  );
  let body: ReactNode;
  if (missing) {
    body = (
      <>
        <span className="s">Neither piece has this. Enter it.</span>
        {entry}
      </>
    );
  } else if (disagree) {
    body = (
      <fieldset className="fld">
        <legend>Choose which value is right</legend>
        <label className="choice">
          <input type="radio" name={`${id}-choice`} checked={choice === "head"} onChange={() => onChoice("head")} /> {headValue}
          {headPage === null ? "" : ` (page ${headPage})`}
        </label>
        <label className="choice">
          <input type="radio" name={`${id}-choice`} checked={choice === "tail"} onChange={() => onChoice("tail")} /> {tailValue}
          {tailPage === null ? "" : ` (page ${tailPage})`}
        </label>
        <label className="choice">
          <input type="radio" name={`${id}-choice`} checked={choice === "enter"} onChange={() => onChoice("enter")} /> Enter a value
        </label>
        {choice === "enter" ? entry : null}
      </fieldset>
    );
  } else {
    body = <span className="s">{headValue ?? tailValue}</span>;
  }
  return (
    <div className="row">
      <span className="l">
        {name}
        {body}
      </span>
    </div>
  );
}

export function DecisionList({
  title,
  empty,
  decisions,
  references,
  run,
  busy,
}: {
  title: string;
  empty: string;
  decisions: readonly ScreenDecision[];
  references: readonly string[];
  run: Run;
  busy: boolean;
}) {
  return (
    <section className="panel" aria-label={title}>
      <div className="ph">
        <h2>{title}</h2>
        <div className="side">{decisions.length}</div>
      </div>
      {decisions.length === 0 ? <p className="empty">{empty}</p> : null}
      {decisions.map((decision) => (
        <DecisionRow key={decision.seq} decision={decision} references={references} run={run} busy={busy} />
      ))}
    </section>
  );
}

function DecisionRow({
  decision,
  references,
  run,
  busy,
}: {
  decision: ScreenDecision;
  references: readonly string[];
  run: Run;
  busy: boolean;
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
    <span className="fld bar-field">
      <label htmlFor={`${id}-note`}>Note</label>
      <input id={`${id}-note`} value={note} maxLength={2000} onChange={(event) => setNote(event.target.value)} />
    </span>
  );
  const others = references.filter((ref) => ref !== decision.lineId);
  return (
    <div className="row">
      <span className="l">
        {decision.what}
        {decision.amount === null ? "" : ` · ${decision.amount}`}
        <span className="s">
          {decision.basis}
          {decision.basisRef === null ? "" : ` ${decision.basisRef}`} · {decision.note}
        </span>
        <span className="s">
          {decision.by}
          {decision.at === "" ? "" : ` · ${decision.at.slice(0, 16).replace("T", " ")}`}
        </span>
      </span>
      {decision.invalid ? <span className="st warn">Points at a line that is gone</span> : null}
      {decision.invalid && mode === "none" ? (
        <span className="bar-actions">
          {decision.kind === "dismiss" ? (
            <button type="button" className="btn" onClick={() => setMode("restore")}>
              Restore this piece
            </button>
          ) : null}
          {others.length === 0 ? null : (
            <button type="button" className="btn ghost" onClick={() => setMode("repoint")}>
              Point it at another line
            </button>
          )}
          <button type="button" className="btn ghost" onClick={() => setMode("not_a_charge")}>
            It is not a charge
          </button>
        </span>
      ) : null}
      {mode === "restore" ? (
        <form
          className="bar-form"
          onSubmit={(event) => {
            event.preventDefault();
            void run({ kind: "restore", seq: decision.seq, note: note.trim() }).then(close);
          }}
        >
          {noteField}
          <button type="submit" className="btn primary" disabled={busy || !noteReady}>
            Restore this piece
          </button>
          <button type="button" className="btn ghost" onClick={() => setMode("none")}>
            Cancel
          </button>
        </form>
      ) : null}
      {mode === "repoint" ? (
        <form
          className="bar-form"
          onSubmit={(event) => {
            event.preventDefault();
            void run({ kind: "repoint", seq: decision.seq, basisRef: target }).then(close);
          }}
        >
          <select aria-label="Point it at" value={target} onChange={(event) => setTarget(event.target.value)}>
            <option value="">Choose</option>
            {others.map((ref) => (
              <option key={ref} value={ref}>
                {ref}
              </option>
            ))}
          </select>
          <button type="submit" className="btn primary" disabled={busy || target === ""}>
            Save
          </button>
          <button type="button" className="btn ghost" onClick={() => setMode("none")}>
            Cancel
          </button>
        </form>
      ) : null}
      {mode === "not_a_charge" ? (
        <form
          className="bar-form"
          onSubmit={(event) => {
            event.preventDefault();
            void run({ kind: "repoint", seq: decision.seq, basis: "not_a_charge", note: note.trim() }).then(close);
          }}
        >
          <span className="bar-note">No line on the invoice fits. Keep it out as not a charge.</span>
          {noteField}
          <button type="submit" className="btn primary" disabled={busy || !noteReady}>
            Save
          </button>
          <button type="button" className="btn ghost" onClick={() => setMode("none")}>
            Cancel
          </button>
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
      <span className="bar-note">
        Picked page {conflict.picked.page}
        {conflict.picked.byName === null ? "" : ` by ${conflict.picked.byName}`}
        {conflict.picked.reason === null ? "" : `: ${conflict.picked.reason}`}
      </span>
    );
  }
  const candidate = chosen === null ? null : conflict.values[chosen];
  return (
    <form
      className="bar-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (candidate === null || candidate === undefined) return;
        void run({ kind: "element", key: elementKey, action: "pick", text: candidate.text, page: candidate.page, reason: reason.trim() });
      }}
    >
      <fieldset className="fld">
        <legend>Pages disagree. Pick which page is right.</legend>
        {conflict.values.map((value, index) => (
          <label key={`${value.page}-${index}`} className="choice">
            <input type="radio" name={`pick-${elementKey}`} checked={chosen === index} onChange={() => setChosen(index)} /> Page{" "}
            {value.page}: {value.text}{" "}
            <button type="button" className="btn ghost" onClick={() => onShowPage(value.page)}>
              Show page
            </button>
          </label>
        ))}
      </fieldset>
      <span className="fld bar-field">
        <label htmlFor={`pick-${elementKey}-reason`}>Reason</label>
        <input id={`pick-${elementKey}-reason`} value={reason} onChange={(event) => setReason(event.target.value)} />
      </span>
      <button type="submit" className="btn primary" disabled={busy || candidate === null || reason.trim() === ""}>
        Use this value
      </button>
    </form>
  );
}
