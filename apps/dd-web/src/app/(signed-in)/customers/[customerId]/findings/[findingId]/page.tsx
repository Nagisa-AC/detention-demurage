import { notFound } from "next/navigation";
import { CarrierLabel, ListPanel, PageTitle, StatusPill } from "ui";
import { newYorkDate } from "dd-core";
import { limitLines } from "../../../../../../findings-view";
import { formatAmount } from "../../../../../../review-format";
import { readFindingDetail } from "../../../../../../findings-data";
import { requireSession } from "../../../../../../session";
import { formatSavedAt } from "../../../../../../settings";
import { shellFrame } from "../../../../../../shell-frame";
import { StaffFrame } from "../../../../../../staff-frame";
import { FindingPdf } from "../../../finding-pdf";
import { findingHeader } from "../../../finding-header";
import { StatusPanel } from "../../../finding-status-panel";
import styles from "../../../customer-page.module.css";
import { ExpiredSample, expiredSample } from "../../../../expired-sample";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function FindingDetailPage({ params }: { params: Promise<{ customerId: string; findingId: string }> }) {
  const session = await requireSession({ path: "/customers/finding" });
  const { customerId, findingId } = await params;
  const frame = await shellFrame();
  if (await expiredSample({ customerId })) return <ExpiredSample session={session} frame={frame} />;
  const finding = await readFindingDetail(customerId, findingId);
  if (finding === null) notFound();
  const confirmed = finding.inputs.filter((input) => input.confirmed).length;
  const differs = finding.otherAmount !== null && finding.otherAmount !== finding.amount;
  const missing = finding.otherAmount === null;
  const convention = finding.convention === "day0" ? "Day 0" : "Day 1";
  const otherName = finding.otherConvention === "day0" ? "Day 0" : "Day 1";

  const limits = limitLines(
    {
      findingId: finding.id,
      timeLimit: finding.timeLimit,
      fileBy: finding.fileBy,
      defenseOnly: finding.defenseOnly,
      unknownReason: finding.unknownReason,
      partyKind: finding.partyKind,
    },
    newYorkDate(),
  ).join(" · ");

  const header = findingHeader(finding, differs);

  return (
    <StaffFrame session={session} active="customers" theme={frame.theme} waiting={frame.waiting}>
      <div className={styles.page}>
        <div className={styles.crumb}>
          <a href="/customers">Customers</a> / <a href={`/customers/${customerId}`}>{finding.customerName}</a> / Findings /{" "}
          <span className={styles.mono}>{finding.invoiceNumber}</span>
        </div>
        <PageTitle
          className={styles.title}
          title={finding.title}
          meta={
            <>
              <span className={styles.mono}>
                {finding.rule} · {finding.invoiceNumber}
              </span>{" "}
              · <a href={`/review/${finding.invoiceId}`}>Open invoice</a>
              {" "}
              · <a href={`/customers/${customerId}/dispute-drafts/${finding.invoiceId}`}>Dispute email</a>
              {finding.party === undefined || finding.party === null ? null : (
                <>
                  {" "}
                  · <span className={`${styles.carrier} approved-carrier`}>Current invoice carrier <CarrierLabel id={finding.party.id} name={finding.party.name} /></span>
                </>
              )}
              {header.settled !== null ? (
                <span className={styles.limits}>{header.settled}</span>
              ) : limits === "" ? null : (
                <span className={styles.limits}>{limits}</span>
              )}
            </>
          }
          actions={
<StatusPill tone={header.tone}>{header.badge}</StatusPill>
          }
        />
        {differs || missing ? (
          <p className={styles.differs}>
            {convention} is {formatAmount(finding.amount)} {finding.currency}.{" "}
            {missing
              ? `${otherName} has no matching finding.`
              : `${otherName} is ${formatAmount(finding.otherAmount ?? finding.amount)} ${finding.currency}.`}
          </p>
        ) : null}
        <div className={styles.grid}>
          <div className={styles.pdf}>
            <FindingPdf
              url={`/api/review/${customerId}/invoices/${finding.invoiceId}/pdf`}
              pageCount={finding.pageCount}
              page={finding.page}
              queries={finding.highlights}
              caption={`Invoice ${finding.invoiceNumber}, page ${finding.page}, as received.`}
            />
          </div>
          <div className={styles.stack}>
            <ListPanel title="Why">
              <p className={styles.body}>{finding.explain}</p>
            </ListPanel>
            <ListPanel title="Math">
              <table className={styles.calc}>
                <tbody>
                  <tr>
                    <td>Expected</td>
                    <td>{finding.expected}</td>
                  </tr>
                  <tr>
                    <td>Actual</td>
                    <td>{finding.actual}</td>
                  </tr>
                  <tr>
                    <td>In dispute</td>
                    <td>
                      {formatAmount(finding.amount)} {finding.currency}
                    </td>
                  </tr>
                </tbody>
              </table>
            </ListPanel>
            <StatusPanel customerId={customerId} finding={finding} />
            {finding.staffLines.length === 0 && finding.dismissedPieces.length === 0 ? null : (
              <ListPanel title="Lines">
                {[...finding.staffLines, ...finding.dismissedPieces].map((line) => (
                  <p key={line} className={styles.body}>
                    {line}
                  </p>
                ))}
              </ListPanel>
            )}
            <ListPanel title="Rule">
              <dl className={styles.kv}>
                <dt>Citation</dt>
                <dd className={styles.mono}>{finding.citations.join(", ")}</dd>
                <dt>Rule version</dt>
                <dd>
                  {finding.rule} v{finding.ruleVersion}
                </dd>
                {finding.ruleSetLabel === null ? null : (
                  <>
                    <dt>Rule set</dt>
                    <dd>{finding.ruleSetLabel}</dd>
                  </>
                )}
                <dt>Checks run</dt>
                <dd>
                  {formatSavedAt(finding.ranAt)}
                  {finding.settingsVersion === null ? " · no settings version" : ` · settings v${finding.settingsVersion}`}
                </dd>
              </dl>
            </ListPanel>
            <ListPanel title="Inputs a person confirmed" side={`${confirmed} of ${finding.inputs.length}`}>
              {finding.inputs.length === 0 ? <p className={styles.empty}>No inputs on this finding.</p> : null}
              <ul className={styles.rows}>
                {finding.inputs.map((input) => (
                  <li key={`${input.label}-${input.detail}`} className={styles.row}>
                    <span className={styles.rowMain}>
                      {input.label}
                      <span className={styles.sub}>{input.detail}</span>
                    </span>
                    <StatusPill tone={input.confirmed ? "good" : "neutral"}>{input.confirmed ? "Confirmed" : "Not confirmed"}</StatusPill>
                  </li>
                ))}
              </ul>
            </ListPanel>
          </div>
        </div>
      </div>
    </StaffFrame>
  );
}
