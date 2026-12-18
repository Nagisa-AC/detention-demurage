import { notFound } from "next/navigation";
import { readCarrierInvoiceCounts, readContractTermDrafts, readCustomerSettings } from "../../../../../settings";
import { requireSession } from "../../../../../session";
import { settingsCards, termCards } from "../../../../../settings-cards";
import { shellFrame } from "../../../../../shell-frame";
import { StaffFrame } from "../../../../../staff-frame";
import { SettingsView } from "../../settings-view";
import { ExpiredSample, expiredSample } from "../../../expired-sample";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function CustomerSettingsPage({ params }: { params: Promise<{ customerId: string }> }) {
  const session = await requireSession({ path: "/customers/settings" });
  const { customerId } = await params;
  const frame = await shellFrame();
  if (await expiredSample({ customerId })) return <ExpiredSample session={session} frame={frame} />;
  const settings = await readCustomerSettings();
  const customer = settings.find((item) => item.id === customerId);
  if (customer === undefined) notFound();
  const current = customer.versions[0];
  const terms = await readContractTermDrafts(customerId);
  const counts = await readCarrierInvoiceCounts(customerId);
  return (
    <StaffFrame session={session} active="customers" theme={frame.theme} waiting={frame.waiting}>
      <SettingsView
        cards={settingsCards(customer, termCards(terms), counts)}
        terms={terms}
        configId={customer.configId}
        config={current?.config ?? null}
        editable={current === undefined || current.config !== null}
        canRecordAuthorization={customer.kind === "customer" && customer.fromSample}
      />
    </StaffFrame>
  );
}
