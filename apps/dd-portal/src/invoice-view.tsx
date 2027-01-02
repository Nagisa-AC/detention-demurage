import type { ReactNode } from "react";
import type { FindingRow, InvoiceDetail, Together } from "./model";
import { Badge, Box, ContainerLink } from "./records-view";
import {
  anyAboveZero,
  findingStatus,
  BEING_PREPARED,
  formatDate,
  formatRange,
  NO_CONTRACT_ISSUES,
  NO_ISSUES,
  invoiceStatus,
  isNotAudited,
  shortMoney,
  shortMoneyList,
  type InvoiceRow,
} from "./records";

const GROUPS = { carrier: "Carrier", terminal: "Terminal", trucker: "Trucker" } as const;

/** One invoice: where it stands in a sentence, what was read from it, and what we found. */
export function InvoiceDetailView({ detail }: { detail: InvoiceDetail }) {
  const { invoice, findings, together } = detail;
  const status = invoiceStatus(invoice);
  const hint =
    invoice.fromName === null
      ? `Received ${formatDate(invoice.receivedOn)}`
      : invoice.fromGroup === null
        ? invoice.fromName
        : `${invoice.fromName} · ${GROUPS[invoice.fromGroup]}`;
  // One badge at the top is enough when every finding stands where the invoice does.
  const common = findings.every((finding) => findingStatus(finding.status).label === status.label);
  const pages = new Set(findings.map((finding) => finding.page));
  const [onePage] = [...pages];
  const side = pages.size === 1 && onePage !== null && onePage !== undefined ? <span>Page {onePage}</span> : undefined;
  return (
    <div className="w-wrap w-stack w-page w-narrow">
      <a className="w-text w-back" href="/invoices">
        All invoices
      </a>
      <div className="w-title">
        <div>
          <p className="w-eyebrow">Invoice</p>
          <h1>{invoice.invoiceNumber}</h1>
          <p className="w-hint">{hint}</p>
        </div>
        <Badge status={status} />
      </div>
      <div className="w-box w-pad w-stack">
        {summary(invoice, findings).map((line) => (
          <p key={line}>{line}</p>
        ))}
        {invoice.approved ? (
          <dl className="w-facts">
            <Fact label="Billed">{invoice.billed === null ? "Unknown" : shortMoney(invoice.billed, invoice.currency)}</Fact>
            <Fact label="Container">
              <ContainerLink row={invoice} />
            </Fact>
            <Fact label="Issued">{invoice.invoiceDate === null ? "—" : formatDate(invoice.invoiceDate)}</Fact>
            <Fact label="Charged dates">{invoice.chargedFrom === null ? "—" : formatRange(invoice.chargedFrom, invoice.chargedTo)}</Fact>
            <Fact label="Received">{formatDate(invoice.receivedOn)}</Fact>
          </dl>
        ) : null}
      </div>
      {findings.length === 0 ? null : (
        <Box title="What we found" side={side}>
          {findings.map((finding, index) => (
            <div className="w-finding" key={index}>
              <div>
                <h3>{finding.title}</h3>
                <p>{finding.reason}</p>
                {side === undefined && finding.page !== null ? <small>Page {finding.page}</small> : null}
              </div>
              <div className="w-finding-value">
                <FindingAmount finding={finding} />
                {common ? null : <Badge status={findingStatus(finding.status)} />}
              </div>
            </div>
          ))}
          {together.map((item, index) => (
            <p className="w-together" key={index}>
              <TogetherLine item={item} />
            </p>
          ))}
        </Box>
      )}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** An open amount is red: it may not be owed, and is never drawn as savings. Only confirmed proof is green. */
function FindingAmount({ finding }: { finding: FindingRow }) {
  const value = finding.value;
  if (value.kind === "confirmed") return <b className="w-green">{shortMoneyList(value.list)} confirmed</b>;
  if (value.kind === "amount") return <b className="w-red">{shortMoney(value.amount, value.currency)}</b>;
  if (value.kind === "unknown") return <b className="w-red">Amount unknown</b>;
  return null;
}

function TogetherLine({ item }: { item: Together }) {
  if (item.kind === "unknown") return <>Each day counts once. The amount for these findings together is unknown.</>;
  return (
    <>
      Each day counts once. Together these findings come to <b>{shortMoney(item.amount, item.currency)}</b>.
    </>
  );
}

/**
 * Where the invoice stands, in the approved words. A sentence names an amount only when one finding carries
 * it; with several, the amounts are in the rows below and nothing is added up here.
 */
export function summary(invoice: InvoiceRow, findings: readonly FindingRow[]): string[] {
  const label = invoiceStatus(invoice).label;
  const only = findings.length === 1 ? findings[0] : undefined;
  // What the carrier agreed to: the database gives an accepted finding its agreed amount, and nothing else is one.
  const agreed =
    only !== undefined && (only.status === "Accepted" || only.status === "Partially recovered") && only.amount !== null && only.currency !== null
      ? shortMoney(only.amount, only.currency)
      : null;
  const confirmed = anyAboveZero(invoice.recovered) ? shortMoneyList(invoice.recovered) : null;
  if (isNotAudited(invoice)) {
    const reason = invoice.asideReason?.trim() ?? "";
    return reason === "" ? ["This invoice is excluded from all totals."] : [reason, "This invoice is excluded from all totals."];
  }
  switch (label) {
    case "Checked · Contract missing":
      return ["We checked the bill, but we need your contract to verify how many days were free."];
    case "May not owe":
      return ["We found charges to question. No recovery has been confirmed."];
    case BEING_PREPARED:
      return ["We’re preparing a dispute for this invoice. Nothing is sent to the carrier without an approver’s OK."];
    case NO_ISSUES:
      return ["We checked the charges and found nothing to dispute."];
    case NO_CONTRACT_ISSUES:
      return ["We ran the contract checks on this bill and found nothing to dispute."];
    case "Being checked":
    case "Received":
      return ["We’re checking this invoice. The amounts and carrier details will appear after review."];
    case "With the carrier":
      return ["Tidemark sent the approved email. We’re waiting for the carrier to reply."];
    case "Confirmed savings":
      return [
        confirmed === null
          ? "Only refunds, credits or reductions backed by proof count here."
          : `${confirmed} in confirmed savings. Only refunds, credits or reductions backed by proof count here.`,
      ];
    case "Partly recovered":
      // "The rest is outstanding" is said only of an amount the carrier agreed to. Without one, nothing is promised.
      if (confirmed === null) return ["Part of this dispute is confirmed so far."];
      return [agreed === null ? `${confirmed} is confirmed so far.` : `${confirmed} of the ${agreed} the carrier agreed to is confirmed. The rest is still outstanding.`];
    case "Carrier declined":
      return ["The carrier said no. No savings have been confirmed."];
    case "Agreed, awaiting proof":
      return [agreed === null ? "The carrier agreed. It won’t count as savings until we have proof." : `The carrier agreed to ${agreed}. It won’t count as savings until we have proof.`];
    case "Checked":
      return ["We checked this invoice. Nothing on it is ready to dispute."];
    case "Not pursued":
      return ["This biller is on your do-not-pursue list, so we don’t dispute its invoices."];
    case "Replaced":
      return ["A newer invoice replaced this one."];
    case "Closed":
      return ["This dispute is closed."];
    default:
      return [];
  }
}
