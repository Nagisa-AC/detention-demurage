import { partyName } from "dd-core";
import { notFound } from "next/navigation";
import { contractsOf } from "../../../../../contract-terms";
import { loadContractCatalog } from "../../../../../contracts";
import { withReviewDb } from "../../../../../review-data";
import { requireSession } from "../../../../../session";
import { readCustomerSettings } from "../../../../../settings";
import { shellFrame } from "../../../../../shell-frame";
import { StaffFrame } from "../../../../../staff-frame";
import { ContractTermsView } from "../../contract-terms-view";
import { ExpiredSample, expiredSample } from "../../../expired-sample";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function ContractTermsPage({
  params,
  searchParams,
}: {
  params: Promise<{ customerId: string }>;
  searchParams: Promise<{ contract?: string; version?: string }>;
}) {
  const session = await requireSession({ path: "/customers/contracts" });
  const { customerId } = await params;
  const { contract, version } = await searchParams;
  const wanted = version !== undefined && /^\d{1,6}$/.test(version) ? Number(version) : null;
  const frame = await shellFrame();
  if (await expiredSample({ customerId })) return <ExpiredSample session={session} frame={frame} />;
  const customer = (await readCustomerSettings()).find((item) => item.id === customerId);
  if (customer === undefined) notFound();
  const contracts = contractsOf((await withReviewDb((sql) => loadContractCatalog(sql, customer.id))) ?? []);
  const config = customer.versions[0]?.config ?? null;
  const names = Object.fromEntries(contracts.map((item) => [item.partyId, config === null ? null : partyName(config, item.partyId)]));
  return (
    <StaffFrame session={session} active="customers" theme={frame.theme} waiting={frame.waiting}>
      <ContractTermsView customer={{ id: customer.id, displayName: customer.displayName }} contracts={contracts} selected={contract ?? null} selectedVersion={wanted} names={names} />
    </StaffFrame>
  );
}
