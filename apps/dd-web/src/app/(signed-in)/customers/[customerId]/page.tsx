import { realPdfLimits } from "dd-core";
import { notFound } from "next/navigation";
import { MAX_PDF_BYTES } from "../../../../intake/limits";
import { readUploadRefusals } from "../../../../intake/refusals";
import { readLatestChecks } from "../../../../rules-run";
import { readFindingsBoard } from "../../../../findings-data";
import { readRecovered } from "../../../../finding-status";
import { withReviewDb } from "../../../../review-data";
import { requireSession } from "../../../../session";
import { feePercent, formatSavedAt, NO_AUTHORIZATION, readCustomerSettings } from "../../../../settings";
import { shellFrame } from "../../../../shell-frame";
import { StaffFrame } from "../../../../staff-frame";
import { exportStatus, readSameRunExport } from "../../../../report/export";
import { readPublishState } from "../../../../publish";
import { readWaitingInvoices } from "../../../../waiting-invoices";
import { readClosedFiles } from "../../../../file-closure";
import { CustomerView } from "../customer-view";
import { UploadForm } from "../upload-form";
import { loadCustomerTrips } from "../../../../events";
import { TripTable } from "../../../../events-view";
import styles from "../customer-page.module.css";
import { ExpiredSample, expiredSample } from "../../expired-sample";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function CustomerPage({ params }: { params: Promise<{ customerId: string }> }) {
  const session = await requireSession({ path: "/customers/customer" });
  const { customerId } = await params;
  const frame = await shellFrame();
  if (await expiredSample({ customerId })) return <ExpiredSample session={session} frame={frame} />;
  const settings = await readCustomerSettings();
  const customer = settings.find((item) => item.id === customerId);
  if (customer === undefined) notFound();
  const checks = (await readLatestChecks()).get(customer.id) ?? null;
  const board = await readFindingsBoard(customer.id);
  const recovered = await withReviewDb((sql) => readRecovered(sql, customer.id));
  const exported = await exportStatus(customer.id);
  const publication = await readPublishState(customer.id);
  const waiting = (await withReviewDb((sql) => readWaitingInvoices(sql, customer.id, formatSavedAt))) ?? [];
  const closedFiles = (await withReviewDb((sql) => readClosedFiles(sql, { customerId: customer.id }))) ?? [];
  const duplicate = (await withReviewDb((sql) => readSameRunExport(sql, customer.id))) ?? null;
  const current = customer.versions[0];
  const config = current?.config ?? null;
  const acceptsReal = config?.accepts_real_documents === true;
  const refusals = await readUploadRefusals(customer.id);
  const trips = await loadCustomerTrips(customer.id);
  const prospect = customer.kind === "prospect";
  const meta = [
    prospect ? "Sample audit prospect, not a customer" : null,
    config === null ? null : `Fee ${feePercent(config.fee_pct)}`,
    config === null ? null : config.authorization === null ? NO_AUTHORIZATION : `authorization valid to ${config.authorization.valid_until}`,
    acceptsReal ? "Real documents on" : "Real documents off",
    current === undefined ? null : `settings v${current.version}`,
    checks?.status === "ok" ? `checks ran ${formatSavedAt(checks.ranAt)}` : null,
  ].filter((part): part is string => part !== null);

  return (
    <StaffFrame session={session} active="customers" theme={frame.theme} waiting={frame.waiting}>
      <CustomerView
        customer={{ id: customer.id, displayName: customer.displayName, configId: customer.configId }}
        meta={meta}
        hasSettings={config !== null}
        checksFailed={checks?.status === "failed" ? checks.message : null}
        board={board}
        recovered={recovered?.byCustomer.get(customer.id) ?? []}
        waiting={waiting}
        closedFiles={closedFiles}
        exported={exported}
        publication={publication}
        duplicate={duplicate}
        sample={prospect}
        trips={<TripTable customerId={customer.id} trips={trips} />}
        upload={
          prospect ? (
            <p className={styles.empty}>
              Files come only from the sample audit. <a href="/samples">Sample audits</a>
            </p>
          ) : (
          <UploadForm
            customers={[{ id: customer.id, displayName: customer.displayName }]}
            maxBytes={acceptsReal ? realPdfLimits().maxBytes : MAX_PDF_BYTES}
          />
          )
        }
        refusals={
          refusals.length === 0 ? (
            <p className={styles.empty}>No refused uploads.</p>
          ) : (
            <ul className={styles.rows}>
              {refusals.map((refusal) => (
                <li key={refusal.id} className={styles.row}>
                  {formatSavedAt(refusal.at)} — {refusal.label}
                </li>
              ))}
            </ul>
          )
        }
      />
    </StaffFrame>
  );
}
