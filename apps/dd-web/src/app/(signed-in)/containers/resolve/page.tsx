import { notFound } from "next/navigation";
import { withReviewDb } from "../../../../review-data";
import { requireSession } from "../../../../session";
import { shellFrame } from "../../../../shell-frame";
import { StaffFrame } from "../../../../staff-frame";
import { readResolvePage } from "../../../../trip-links";
import { ExpiredSample, expiredSample } from "../../expired-sample";
import { ResolveView } from "./resolve-view";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Staff matching for one customer's lines printed with one container number. */
export default async function ResolvePage({
  searchParams,
}: {
  searchParams: Promise<{ customer?: string | string[]; container?: string | string[] }>;
}) {
  const session = await requireSession({ path: "/containers" });
  const frame = await shellFrame();
  const { customer, container } = await searchParams;
  if (typeof customer !== "string" || typeof container !== "string") notFound();
  if (await expiredSample({ customerId: customer })) return <ExpiredSample session={session} frame={frame} />;
  const page = await withReviewDb((sql) => readResolvePage(sql, customer, container));
  if (page === null) notFound();
  return (
    <StaffFrame session={session} active="containers" theme={frame.theme} waiting={frame.waiting}>
      <ResolveView page={page} />
    </StaffFrame>
  );
}
