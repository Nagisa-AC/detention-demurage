import { SAMPLE_MAX_FILES, SAMPLE_MAX_TOTAL_BYTES } from "portal/sample-limits";
import { fileProblem, type FileMeta } from "./upload-batch";
import { SAMPLE_REFUSED } from "./sample-text";

/** A file in the sample audit list: ready to send, or left out with the reason. */
export type SamplePick = { key: string; name: string; size: number; problem: string | null };

/**
 * Adds chosen files to the list. A file that is not a PDF or is outside the size limits is listed with its
 * reason and never sent. Past 10 ready files, or 100 MB together, the rest are left out the same way.
 */
export function addSamplePicks(list: readonly SamplePick[], files: readonly FileMeta[], keyOf: (index: number) => string): SamplePick[] {
  let ready = list.filter((row) => row.problem === null).length;
  let bytes = list.reduce((sum, row) => (row.problem === null ? sum + row.size : sum), 0);
  const added = files.map((file, index): SamplePick => {
    let problem = fileProblem(file);
    if (problem === null && ready >= SAMPLE_MAX_FILES) problem = SAMPLE_REFUSED.tooMany;
    if (problem === null && bytes + file.size > SAMPLE_MAX_TOTAL_BYTES) problem = SAMPLE_REFUSED.tooBig;
    if (problem === null) {
      ready += 1;
      bytes += file.size;
    }
    return { key: keyOf(index), name: file.name, size: file.size, problem };
  });
  return [...list, ...added];
}

/** "Send 6 invoices for review" */
export function sendLabel(count: number): string {
  if (count === 0) return "Send invoices for review";
  return `Send ${count} ${count === 1 ? "invoice" : "invoices"} for review`;
}
