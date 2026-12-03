"use client";

import { useKeptForm } from "../kept-form";
import {
  EVENT_LABELS,
  EVENT_TYPES,
  EVIDENCE_SOURCE_LABELS,
  EVIDENCE_SOURCES,
  VALUE_LABELS,
  VALUE_TYPES,
  VERIFIED_HELP,
  type TripChoice,
  type TripEventView,
} from "../../../events-model";
import { addEvent, addUrlEvidence, type TripFormState } from "./trip-actions";

const initial: TripFormState = { message: "" };
const saved = (state: TripFormState) => state.message.endsWith("saved.");

export function AddEventForm({
  customerId,
  tripId,
  documents,
  evidence,
  supersedes,
}: {
  customerId: string;
  tripId: string;
  documents: TripChoice[];
  evidence: TripChoice[];
  supersedes?: TripEventView;
}) {
  const [state, form, pending] = useKeptForm(addEvent, initial, saved);
  const correcting = supersedes !== undefined;
  return (
    <form className="firm-form" {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="tripId" value={tripId} />
      <input type="hidden" name="supersedesId" value={supersedes?.id ?? ""} />
      <input type="hidden" name="linkEvidence" value="yes" />
      {correcting ? <input type="hidden" name="eventType" value={supersedes.eventType} /> : null}
      <div className="fld">
        <label htmlFor={fieldId("eventType", supersedes)}>{correcting ? "Event" : "Event type"}</label>
        {correcting ? (
          <p>{supersedes.label}. A correction keeps this type.</p>
        ) : (
          <select id={fieldId("eventType", supersedes)} name="eventType" defaultValue="available">
            {EVENT_TYPES.map((type) => (
              <option key={type} value={type}>
                {EVENT_LABELS[type]}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="fld">
        <label htmlFor={fieldId("occurredOn", supersedes)}>Date</label>
        <input id={fieldId("occurredOn", supersedes)} name="occurredOn" type="date" required defaultValue={supersedes?.occurredOn ?? ""} />
      </div>
      <div className="fld">
        <label htmlFor={fieldId("occurredTime", supersedes)}>Time</label>
        <input id={fieldId("occurredTime", supersedes)} name="occurredTime" type="time" defaultValue={timeValue(supersedes?.occurredTime ?? null)} />
        <p className="help">Leave this blank when the source has no clock time. The time is stored as printed.</p>
      </div>
      <div className="fld">
        <label htmlFor={fieldId("sourceKind", supersedes)}>Source</label>
        <select id={fieldId("sourceKind", supersedes)} name="sourceKind" defaultValue={supersedes?.sourceKind ?? "staff_note"}>
          <option value="staff_note">Staff note</option>
          <option value="invoice_page">Invoice page</option>
          <option value="evidence">Evidence</option>
        </select>
      </div>
      <div className="fld">
        <label htmlFor={fieldId("documentId", supersedes)}>Invoice</label>
        <select id={fieldId("documentId", supersedes)} name="documentId" defaultValue="">
          <option value="">None</option>
          {documents.map((document) => (
            <option key={document.id} value={document.id}>
              {document.label}
            </option>
          ))}
        </select>
      </div>
      <div className="fld">
        <label htmlFor={fieldId("page", supersedes)}>Page</label>
        <input id={fieldId("page", supersedes)} name="page" inputMode="numeric" />
      </div>
      <div className="fld">
        <label htmlFor={fieldId("evidenceId", supersedes)}>Evidence</label>
        <select id={fieldId("evidenceId", supersedes)} name="evidenceId" defaultValue="">
          <option value="">None</option>
          {evidence.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
        <p className="help">Choosing evidence links it to this trip and records the event together.</p>
      </div>
      <div className="fld">
        <label htmlFor={fieldId("valueType", supersedes)}>How the date is known</label>
        <select id={fieldId("valueType", supersedes)} name="valueType" defaultValue={supersedes?.valueType ?? "staff_asserted"}>
          {VALUE_TYPES.map((type) => (
            <option key={type} value={type}>
              {VALUE_LABELS[type]}
            </option>
          ))}
        </select>
        <p className="help">{VERIFIED_HELP}</p>
      </div>
      <div className="fld">
        <label htmlFor={fieldId("note", supersedes)}>Note</label>
        <input id={fieldId("note", supersedes)} name="note" defaultValue={supersedes?.note ?? ""} />
      </div>
      <button className="btn primary" type="submit" disabled={pending}>
        {correcting ? "Correct" : "Add event"}
      </button>
      {state.message === "" ? null : (
        <p className={`form-status ${saved(state) ? "ok" : "err"}`} role="status">
          {state.message}
        </p>
      )}
    </form>
  );
}

export function AddUrlForm({ customerId, tripId }: { customerId: string; tripId: string }) {
  const [state, form, pending] = useKeptForm(addUrlEvidence, initial, saved);
  return (
    <form className="firm-form" {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="tripId" value={tripId} />
      <div className="fld">
        <label htmlFor="evidence-url">Link</label>
        <input id="evidence-url" name="url" type="url" required placeholder="https://" />
      </div>
      <div className="fld">
        <label htmlFor="evidence-captured">Date on the source</label>
        <input id="evidence-captured" name="capturedOn" type="date" required />
      </div>
      <div className="fld">
        <label htmlFor="evidence-source">Source</label>
        <select id="evidence-source" name="source" defaultValue="other">
          {EVIDENCE_SOURCES.map((source) => (
            <option key={source} value={source}>
              {EVIDENCE_SOURCE_LABELS[source]}
            </option>
          ))}
        </select>
      </div>
      <button className="btn" type="submit" disabled={pending}>
        Add link
      </button>
      {state.message === "" ? null : (
        <p className={`form-status ${saved(state) ? "ok" : "err"}`} role="status">
          {state.message}
        </p>
      )}
    </form>
  );
}

function fieldId(name: string, supersedes: TripEventView | undefined): string {
  return supersedes === undefined ? `event-${name}` : `correct-${supersedes.id}-${name}`;
}

function timeValue(value: string | null): string {
  if (value === null) return "";
  return value.slice(0, 5);
}
