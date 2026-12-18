import { Notice, PageTitle } from "ui";
import { sampleExpiredFor, SAMPLE_EXPIRED_TEXT, SAMPLE_EXPIRED_TITLE } from "../../customer-label";
import { withReviewDb } from "../../review-data";
import type { Session } from "../../session";
import { StaffFrame } from "../../staff-frame";
import type { ThemeName } from "../../theme";

/**
 * Every staff page that shows one customer's invoices, findings, settings or files asks this first, with the
 * id from its URL. An expired sample audit gets the notice below and none of its data is read.
 */
export async function expiredSample(by: Parameters<typeof sampleExpiredFor>[1]): Promise<boolean> {
  return (await withReviewDb((sql) => sampleExpiredFor(sql, by))) === true;
}

export function ExpiredSample({ session, frame }: { session: Session; frame: { theme: ThemeName; waiting: number | null } }) {
  return (
    <StaffFrame session={session} active="samples" theme={frame.theme} waiting={frame.waiting}>
      <PageTitle eyebrow="Sample audit" title="Expired" />
      <Notice tone="warn" title={SAMPLE_EXPIRED_TITLE}>
        <p>{SAMPLE_EXPIRED_TEXT}</p>
        <p>
          <a href="/samples?show=all">Back to Sample audits</a>
        </p>
      </Notice>
    </StaffFrame>
  );
}
