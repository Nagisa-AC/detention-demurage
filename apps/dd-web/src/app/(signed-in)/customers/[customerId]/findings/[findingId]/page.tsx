import { notFound } from "next/navigation";
import { newYorkDate } from "dd-core";
import { limitLines } from "../../../../../../findings-view";
import { formatAmount } from "../../../../../../review-format";
import { readFindingDetail } from "../../../../../../findings-data";
import { requireSession } from "../../../../../../session";
import { formatSavedAt } from "../../../../../../settings";
import { shellFrame } from "../../../../../../shell-frame";
import { Shell } from "../../../../../../shell";
import { FindingPdf } from "../../../finding-pdf";
import {
  ApproveFindingForm,
  DropFindingForm,
  ReauthorizeForm,
  RecordReplyForm,
  SendFindingForm,
  ValidateFindingForm,
} from "../../../finding-status-forms";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function FindingDetailPage({ params }: { params: Promise<{ customerId: string; findingId: string }> }) {
  const session = await requireSession({ path: "/customers/finding" });
  const { customerId, findingId } = await params;
  const frame = await shellFrame();
  const finding = await readFindingDetail(customerId, findingId);
  if (finding === null) notFound();
  const confirmed = finding.inputs.filter((input) => input.confirmed).length;
  const differs = finding.otherAmount !== null && finding.otherAmount !== finding.amount;
  const missing = finding.otherAmount === null;
  const convention = finding.convention === "day0" ? "Day 0" : "Day 1";
  const otherName = finding.otherConvention === "day0" ? "Day 0" : "Day 1";

  return (
    <Shell session={session} active="customers" theme={frame.theme} waiting={frame.waiting}>
      <div className="crumb">
        <a href="/customers">Customers</a> / <a href={`/customers/${customerId}`}>{finding.customerName}</a> / Findings /{" "}
        <span className="mono2">{finding.invoiceNumber}</span>
      </div>
      <div className="title">
        <h1>{finding.title}</h1>
        <div className="meta mono">
          {finding.rule} · {finding.invoiceNumber} · <a href={`/review/${finding.invoiceId}`}>Open invoice</a>
        </div>
        <div className="meta">
          {limitLines(
            {
              findingId: finding.id,
              timeLimit: finding.timeLimit,
              fileBy: finding.fileBy,
              defenseOnly: finding.defenseOnly,
              unknownReason: finding.unknownReason,
              partyKind: finding.partyKind,
            },
            newYorkDate(),
          ).join(" · ")}
        </div>
        <div className="actions">
          <span className={differs ? "pill warn" : "pill"}>
            {formatAmount(finding.amount)} {finding.currency} in dispute
          </span>
        </div>
      </div>
      {differs || missing ? (
        <p className="latest-checks">
          {convention} is {formatAmount(finding.amount)} {finding.currency}.{" "}
          {missing
            ? `${otherName} has no matching finding.`
            : `${otherName} is ${formatAmount(finding.otherAmount ?? finding.amount)} ${finding.currency}.`}
        </p>
      ) : null}
      <div className="grid2 finding-grid">
        <FindingPdf
          url={`/api/review/${customerId}/invoices/${finding.invoiceId}/pdf`}
          pageCount={finding.pageCount}
          page={finding.page}
          queries={finding.highlights}
          caption={`Invoice ${finding.invoiceNumber}, page ${finding.page}, as received.`}
        />
        <div>
          <section className="panel">
            <div className="ph">
              <h2>Why</h2>
            </div>
            <p className="why-body">{finding.explain}</p>
          </section>
          <section className="panel">
            <div className="ph">
              <h2>Math</h2>
            </div>
            <table className="calc">
              <tbody>
                <tr>
                  <td>Expected</td>
                  <td className="r">{finding.expected}</td>
                </tr>
                <tr>
                  <td>Actual</td>
                  <td className="r">{finding.actual}</td>
                </tr>
                <tr>
                  <td>In dispute</td>
                  <td className="r">
                    {formatAmount(finding.amount)} {finding.currency}
                  </td>
                </tr>
              </tbody>
            </table>
          </section>
          <StatusPanel customerId={customerId} finding={finding} />
          {finding.staffLines.length === 0 && finding.dismissedPieces.length === 0 ? null : (
            <section className="panel">
              <div className="ph">
                <h2>Lines</h2>
              </div>
              {[...finding.staffLines, ...finding.dismissedPieces].map((line) => (
                <p key={line} className="why-body">
                  {line}
                </p>
              ))}
            </section>
          )}
          <section className="panel">
            <div className="ph">
              <h2>Rule</h2>
            </div>
            <div className="kv">
              <div className="k">Citation</div>
              <div className="mono2">{finding.citations.join(", ")}</div>
              <div className="k">Rule version</div>
              <div>
                {finding.rule} v{finding.ruleVersion}
              </div>
              {finding.ruleSetLabel === null ? null : (
                <>
                  <div className="k">Rule set</div>
                  <div>{finding.ruleSetLabel}</div>
                </>
              )}
              <div className="k">Checks run</div>
              <div>
                {formatSavedAt(finding.ranAt)}
                {finding.settingsVersion === null ? "" : ` · settings v${finding.settingsVersion}`}
              </div>
            </div>
          </section>
          <section className="panel">
            <div className="ph">
              <h2>Inputs a person confirmed</h2>
              <div className="side">
                {confirmed} of {finding.inputs.length}
              </div>
            </div>
            {finding.inputs.map((input) => (
              <div key={`${input.label}-${input.detail}`} className="row">
                <span className="l">
                  {input.label}
                  <span className="s">{input.detail}</span>
                </span>
                <span className={input.confirmed ? "st good" : "st"}>{input.confirmed ? "Confirmed" : "Not confirmed"}</span>
              </div>
            ))}
          </section>
        </div>
      </div>
    </Shell>
  );
}

const STATUS_LABELS: Record<string, string> = {
  identified: "Identified",
  validated: "Validated",
  approved: "Approved",
  disputed: "Sent",
  accepted: "Accepted",
  rejected: "Rejected",
  realized: "Realized",
  dropped: "Dropped",
};

/**
 * The finding's status, its authorization against the latest finished run, and the next staff step.
 * Each button goes through its server action, and the database function decides.
 */
function StatusPanel({
  customerId,
  finding,
}: {
  customerId: string;
  finding: NonNullable<Awaited<ReturnType<typeof readFindingDetail>>>;
}) {
  const view = finding.authorization;
  const findingStatusId = finding.findingStatusId;
  if (view === null || findingStatusId === null) return null;
  const ids = { customerId, findingStatusId };
  const status = view.status;
  const authorized = view.authorized;
  const amount = (value: string | null, currency?: string) =>
    value === null ? "no amount" : `${formatAmount(value)} ${currency ?? authorized?.currency ?? finding.currency}`;
  // Send needs a current authorization. Send again from disputed needs one newer than the last send.
  const canSend =
    view.state === "current" &&
    (status === "approved" || status === "rejected" || (status === "disputed" && !view.sentIsCurrent));
  const sends = view.sends.map((send) => ({
    id: send.id,
    label: `${amount(send.amount, send.currency)}, sent ${formatSavedAt(send.at)} by ${send.byName}`,
  }));
  return (
    <section className="panel">
      <div className="ph">
        <h2>Status</h2>
        <div className="side">{STATUS_LABELS[status] ?? status}</div>
      </div>
      {authorized === null ? null : (
        <p className="why-body">
          Authorized {amount(authorized.amount)} by {authorized.byName}, {formatSavedAt(authorized.at)}.
        </p>
      )}
      {view.message === "" ? null : <p className="why-body">{view.message}</p>}
      {view.state === "changed" && view.latestAmount !== null ? (
        <p className="why-body">The latest checks find {amount(view.latestAmount)}.</p>
      ) : null}
      {sends.map((send) => (
        <p key={send.id} className="why-body">
          {send.label}.
        </p>
      ))}
      {status === "identified" ? <ValidateFindingForm {...ids} /> : null}
      {status === "validated" ? <ApproveFindingForm {...ids} runId={finding.runId} convention={finding.convention} /> : null}
      {canSend ? <SendFindingForm {...ids} again={status === "disputed"} /> : null}
      {status === "disputed" && sends.length > 0 ? <RecordReplyForm {...ids} sends={sends} /> : null}
      {view.state === "changed" && view.latestRunId !== null && ["approved", "disputed", "rejected"].includes(status) ? (
        <ReauthorizeForm customerId={customerId} findingStatusId={findingStatusId} runId={view.latestRunId} />
      ) : null}
      {view.state === "not_found" && status === "approved" ? (
        <DropFindingForm customerId={customerId} findingStatusId={findingStatusId} />
      ) : null}
    </section>
  );
}
