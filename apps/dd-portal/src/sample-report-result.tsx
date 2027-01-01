import type { SampleSummary } from "dd-core/sample-summary";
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
  const unpriced = summary.findings.filter((finding) => finding.amount === null).length;
  return (
    <div className="sample-result">
      {over.length > 0
        ? summary.money.map((item) => (
            <p key={item.billed} className="sample-result-main">
              {item.over === null
                ? `We found no confirmed overcharge in the ${item.billed} billed.`
                : `You may not owe ${item.over} of the ${item.billed} billed.`}
            </p>
          ))
        : <p className="sample-result-main">{noAmountText(summary, unpriced)}</p>}
      {over.length === 0 ? null : (
        <p className="sample-done-text">
          If you already paid, you may be able to get this back, but the carrier decides.
        </p>
      )}
      {summary.withFindings === 0 ? null : (
        <p className="sample-done-text">
          {`${summary.withFindings} of ${summary.invoices} ${summary.invoices === 1 ? "invoice" : "invoices"} ${summary.withFindings === 1 ? "has a finding" : "have findings"}.`}
          {unpriced === 0 ? null : ` We found a problem on ${unpriced} more, but could not confirm an amount.`}
        </p>
      )}
      {summary.findings.length === 0 ? null : (
        <ul className="sample-result-list">
          {summary.findings.map((finding) => (
            <li key={finding.invoice}>
              <span className="sample-result-what">{`${finding.invoice}: ${finding.title}`}</span>
              {finding.amount === null ? null : <strong>{finding.amount}</strong>}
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

/** The result when no finding has an amount. It says the invoices are clear only when every check ran. */
function noAmountText(summary: SampleSummary, unpriced: number): string {
  if (unpriced > 0) return `We found a problem on ${unpriced} ${unpriced === 1 ? "invoice" : "invoices"}, but could not confirm an amount.`;
  if (summary.skipped) return "We found no confirmed overcharge. Some checks could not run. The report lists them.";
  return `We found no overcharges on the ${summary.invoices === 1 ? "invoice" : `${summary.invoices} invoices`} we checked.`;
}
