import type { SampleSummary, SampleSummaryWhy } from "dd-core/sample-summary";
import { ButtonLink } from "ui";

/**
 * The opened sample report: its result, when the PDF carries one, then the buttons to open or save the PDF. Every
 * number and title comes from the summary inside that PDF and is shown as plain text.
 */
export function SampleReportResult({ company, file, url, summary }: { company: string; file: string; url: string; summary: SampleSummary | null }) {
  return (
    <div className="sample-card">
      <p className="sample-done-title">{company}</p>
      {summary === null ? null : <Result summary={summary} />}
      <p className="sample-done-text">
        The amounts in this report are potential overcharges. Nothing has been disputed with a carrier and nothing has
        been recovered.
      </p>
      <div className="sample-foot">
        <ButtonLink className="sample-button" variant="primary" href={url} target="_blank" rel="noopener">
          Open the report
        </ButtonLink>
        <ButtonLink className="sample-button" variant="secondary" href={url} download={file}>
          Save the PDF
        </ButtonLink>
      </div>
      <p className="sample-note">This link is private. Please do not forward it.</p>
    </div>
  );
}

function Result({ summary }: { summary: SampleSummary }) {
  const over = summary.money.filter((item) => item.over !== null);
  const left = summary.findings.filter((finding) => finding.amount === null);
  return (
    <div className="sample-result">
      {over.length > 0
        ? summary.money.map((item) => <p key={item.currency} className="sample-result-main">{moneyText(item)}</p>)
        : <p className="sample-result-main">{noAmountText(summary)}</p>}
      {over.length === 0 ? null : (
        <p className="sample-done-text">
          If you already paid, you may be able to get this back, but the carrier decides.
        </p>
      )}
      {summary.withFindings === 0 ? null : (
        <p className="sample-done-text">
          {[
            `${summary.withFindings} of ${summary.invoices} ${summary.invoices === 1 ? "invoice" : "invoices"} ${summary.withFindings === 1 ? "has a finding" : "have findings"}${left.length === 0 ? "" : " with an amount"}.`,
            ...leftText(left, true),
          ].join(" ")}
        </p>
      )}
      {summary.findings.length === 0 ? null : (
        <ul className="sample-result-list">
          {summary.findings.map((finding, index) => (
            <li key={index}>
              <span className="sample-result-what">{`${finding.invoice}: ${finding.title}`}</span>
              {finding.amount === null ? null : <strong>{finding.amount}</strong>}
              {finding.detail === null ? null : <span className="sample-note sample-result-notice">{finding.detail}</span>}
              {finding.notice === null ? null : <span className="sample-note sample-result-notice">{finding.notice}</span>}
            </li>
          ))}
        </ul>
      )}
      {summary.skipped && summary.findings.length > 0 ? <p className="sample-note">Some checks could not run. The report lists them.</p> : null}
      {summary.notAudited === null ? null : <p className="sample-note">{summary.notAudited}</p>}
    </div>
  );
}

/** One currency's sentence. What was billed is named only when every invoice in it shows a total. */
function moneyText(item: SampleSummary["money"][number]): string {
  const billed = item.billed === null ? `on the ${item.currency} invoices` : `in the ${item.billed} billed`;
  if (item.over !== null) return item.billed === null ? `You may not owe ${item.over}.` : `You may not owe ${item.over} of the ${item.billed} billed.`;
  return item.problem ? `We found a problem but counted no amount ${billed}.` : `We found no confirmed overcharge ${billed}.`;
}

/** The findings that have no amount, one sentence for each reason. `more` when others have one. */
function leftText(findings: SampleSummary["findings"], more: boolean): string[] {
  const on = (why: SampleSummaryWhy) => {
    const count = findings.filter((finding) => finding.why === why).length;
    return count === 0 ? null : `${count} ${more ? "more " : ""}${count === 1 ? "invoice" : "invoices"}`;
  };
  const [amount, limit, days, other] = [on("amount"), on("limit"), on("days"), on("other")];
  return [
    ...(amount === null ? [] : [`We found a problem on ${amount}, but could not confirm an amount.`]),
    ...(limit === null ? [] : [`We found a problem on ${limit}, but can't pursue it because of a time limit.`]),
    ...(days === null ? [] : [`On ${days}, the amount depends on how free days are counted.`]),
    ...(other === null ? [] : [`We found a problem on ${other} that this report does not count.`]),
  ];
}

/** The result when no finding has an amount. It says the invoices are clear only when every check ran and found nothing. */
function noAmountText(summary: SampleSummary): string {
  if (summary.findings.length > 0) return leftText(summary.findings, false).join(" ");
  if (summary.skipped) return "We found no confirmed overcharge. Some checks could not run. The report lists them.";
  return `We found no overcharges on the ${summary.invoices === 1 ? "invoice" : `${summary.invoices} invoices`} we checked.`;
}
