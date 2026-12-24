import { readFileStatuses } from "./read-status";
import type { ReviewSql } from "./review-data";
import { readSampleDetail, type SampleDetail } from "./samples";

/** One sample audit request, with where each accepted file's read stands while the sample is live. Apart from samples.ts, which browser code imports. */
export async function readSampleReads(sql: ReviewSql, submissionId: string): Promise<SampleDetail | null> {
  const detail = await readSampleDetail(sql, submissionId);
  if (detail === null || detail.customerId === null) return detail;
  // Once the sample expired nothing read from its files is loaded, even before the purge deletes it.
  if (detail.stage === "expired") return detail;
  const statuses = await readFileStatuses(sql, { customerId: detail.customerId });
  return {
    ...detail,
    files: detail.files.map((file) => {
      const status = statuses.get(file.documentId ?? "");
      return status === undefined ? file : { ...file, status };
    }),
  };
}
