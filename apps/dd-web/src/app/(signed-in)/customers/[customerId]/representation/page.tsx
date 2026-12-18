import { partyName } from "dd-core";
import { notFound } from "next/navigation";
import { readRepresentation } from "../../../../../dispute-representation";
import { withReviewDb } from "../../../../../review-data";
import { requireSession } from "../../../../../session";
import { readCustomerSettings } from "../../../../../settings";
import { shellFrame } from "../../../../../shell-frame";
import { StaffFrame } from "../../../../../staff-frame";
import { RepresentationPage } from "../../representation-view";
import { ExpiredSample, expiredSample } from "../../../expired-sample";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function AuthorizationPage({ params }: { params: Promise<{ customerId: string }> }) {
  const session = await requireSession({ path: "/customers/representation" });
  const { customerId } = await params;
  const frame = await shellFrame();
  if (await expiredSample({ customerId })) return <ExpiredSample session={session} frame={frame} />;
  const customer = (await readCustomerSettings()).find((item) => item.id === customerId);
  if (customer === undefined) notFound();
  // A sample audit prospect has none of this: readRepresentation returns null for it.
  const view = await withReviewDb((sql) => readRepresentation(sql, customer.id));
  if (view === null || view === undefined) notFound();
  const config = customer.versions[0]?.config ?? null;
  const names = Object.fromEntries(view.carriers.map((carrier) => [carrier.partyId, config === null ? null : partyName(config, carrier.partyId)]));
  return (
    <StaffFrame session={session} active="customers" theme={frame.theme} waiting={frame.waiting}>
      <RepresentationPage view={view} names={names} />
    </StaffFrame>
  );
}
