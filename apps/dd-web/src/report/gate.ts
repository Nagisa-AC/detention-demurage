import { RUN_CHECKS_FOR_MONEY, RUN_CHECKS_FOR_RESULTS } from "dd-core";

export type ExportGate = {
  firmReady: boolean;
  hasSettings: boolean;
  checks: "missing" | "running" | "failed" | "ok";
  recorded: boolean;
  checksCurrent: boolean;
  /** False when the latest successful rules run is not the current money policy. */
  moneyCurrent: boolean;
  /** False when the latest successful rules run was saved before per-check outcomes were stored. */
  resultsRecorded: boolean;
  /** Invoices in scope. A replaced original is left out. */
  invoiceCount: number;
  /** Approved now, through invoice_is_approved(). */
  approved: number;
  /** Neither approved nor set aside. Includes incomplete reads, pending re-reads and replacements awaiting approval. */
  unapproved: number;
  /** Set aside. Not counted as unapproved; listed under Not audited. */
  setAside: number;
  /** Stored files with no invoice that are not closed, by where their read stands (file_read_state). Each blocks. */
  pendingFiles: { reading: number; manual: number; failed: number };
  /** Files closed as not audited. Listed under Not audited, never counted. */
  notAuditedFiles: number;
};

export const FILE_READING = "A file is still being read.";
export const FILE_MANUAL = "A scanned file needs manual entry. Enter it, mark it replaced, or close it as not audited.";
export const FILE_FAILED = "A file could not be read. Read it again, mark it replaced, or close it as not audited.";

/** The first reason the export is refused, or null when it may run. */
export function exportRefusal(gate: ExportGate): string | null {
  if (!gate.firmReady) return "The firm profile is not set.";
  if (!gate.hasSettings) return "This customer has no settings.";
  if (gate.checks === "missing") return "Checks have not run.";
  if (gate.checks === "running") return "Checks are still running.";
  if (gate.checks === "failed") return "The latest checks run did not succeed.";
  if (!gate.recorded) return "The latest checks run has no per-invoice amounts. Run checks again.";
  if (!gate.checksCurrent) return "Checks have not run on every approved invoice. Run checks again.";
  if (!gate.moneyCurrent) return RUN_CHECKS_FOR_MONEY;
  if (!gate.resultsRecorded) return RUN_CHECKS_FOR_RESULTS;
  if (gate.invoiceCount === 0) return "There are no invoices to report.";
  if (gate.unapproved > 0) return "An invoice is not approved.";
  if (gate.approved === 0) return "There are no approved invoices to report.";
  if (gate.pendingFiles.failed > 0) return FILE_FAILED;
  if (gate.pendingFiles.manual > 0) return FILE_MANUAL;
  if (gate.pendingFiles.reading > 0) return FILE_READING;
  return null;
}
