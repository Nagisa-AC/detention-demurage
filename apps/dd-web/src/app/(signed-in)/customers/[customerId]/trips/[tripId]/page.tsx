import { notFound } from "next/navigation";
import { loadTripPage } from "../../../../../../events";
import { TripDetail } from "../../../../../../events-view";
import { requireSession } from "../../../../../../session";
import { shellFrame } from "../../../../../../shell-frame";
import { Shell } from "../../../../../../shell";
import { ExpiredSample, expiredSample } from "../../../../expired-sample";
import { EvidenceFileForm } from "../../../evidence-form";
import { AddEventForm, AddUrlForm } from "../../../trip-forms";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function TripPage({ params }: { params: Promise<{ customerId: string; tripId: string }> }) {
  const session = await requireSession({ path: "/customers/trip" });
  const { customerId, tripId } = await params;
  const frame = await shellFrame();
  if (await expiredSample({ customerId })) return <ExpiredSample session={session} frame={frame} />;
  const page = await loadTripPage(customerId, tripId);
  if (page === null) notFound();
  return (
    <Shell session={session} active="customers" theme={frame.theme} waiting={frame.waiting}>
      <div className="crumb">
        <a href="/customers">Customers</a> / <a href={`/customers/${customerId}`}>Customer</a> / {page.container}
      </div>
      <TripDetail
        page={page}
        renderCorrect={(event) => (
          <AddEventForm
            customerId={customerId}
            tripId={tripId}
            documents={page.documents}
            evidence={page.evidenceChoices}
            supersedes={event}
          />
        )}
      />
      <div className="page">
        <section className="panel" aria-label="Add event">
          <div className="ph">
            <h2>Add event</h2>
          </div>
          <AddEventForm customerId={customerId} tripId={tripId} documents={page.documents} evidence={page.evidenceChoices} />
        </section>
        <section className="panel" aria-label="Add evidence">
          <div className="ph">
            <h2>Add evidence</h2>
          </div>
          <EvidenceFileForm customerId={customerId} tripId={tripId} />
          <AddUrlForm customerId={customerId} tripId={tripId} />
        </section>
      </div>
    </Shell>
  );
}
