"use client";

import { Button } from "ui";
import { useKeptForm } from "../kept-form";
import styles from "./customers.module.css";
import { saveRealDocuments, type RealDocumentsState } from "./save-real-documents";

const initial: RealDocumentsState = { message: "", problems: [] };
const isSaved = (state: RealDocumentsState) => state.message.startsWith("Real documents are");

export function RealDocumentsForm({ customerId, accepts }: { customerId: string; accepts: boolean }) {
  const [state, form, pending] = useKeptForm(saveRealDocuments, initial, isSaved);
  const next = accepts ? "false" : "true";
  const saved = isSaved(state);
  return (
    <form className={styles.form} {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="accepts" value={next} />
      <p className={styles.help}>
        {accepts
          ? "Real customer PDFs are stored and read. Synthetic samples stay accepted either way."
          : "Only synthetic samples are accepted. Real customer PDFs are refused."}
      </p>
      <label className={styles.confirm} htmlFor="confirm-real-documents">
        <input id="confirm-real-documents" type="checkbox" name="confirm" value="yes" required />{" "}
        {accepts
          ? "Stop accepting real PDFs. New files that are not synthetic samples will be refused."
          : "Accept real customer PDFs. They will be stored and read."}
      </label>
      {saved ? <p className={styles.ok}>{state.message}</p> : null}
      {!saved && state.message !== "" ? <p className={styles.err}>{state.message}</p> : null}
      {state.problems.length === 0 ? null : (
        <ul className={styles.problems}>
          {state.problems.map((problem, index) => (
            <li key={`${problem.path}:${index}`}>
              <span>{problem.path}</span>: {problem.message}
            </li>
          ))}
        </ul>
      )}
      <Button type="submit" variant="primary" disabled={pending}>
        {accepts ? "Turn off real documents" : "Turn on real documents"}
      </Button>
    </form>
  );
}
