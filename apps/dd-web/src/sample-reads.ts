import { readFileStatuses } from "./read-status";
import type { ReviewSql } from "./review-data";
import { readSampleDetail, type SampleDetail } from "./samples";

/** One sample audit request, with where each accepted file's read stands. Apart from samples.ts, which browser code imports. */
export async function readSampleReads(sql: ReviewSql, submissionId: string): Promise<SampleDetail | null> {
  const detail = await readSampleDetail(sql, submissionId);
  if (detail === null || detail.customerId === null) return detail;
  const statuses = await readFileStatuses(sql, { customerId: detail.customerId, expired: true });
  return {
    ...detail,
    files: detail.files.map((file) => {
      const status = statuses.get(file.documentId ?? "");
      return status === undefined ? file : { ...file, status };
    }),
  };
}
