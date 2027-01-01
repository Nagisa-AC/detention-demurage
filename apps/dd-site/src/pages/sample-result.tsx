import { useEffect } from "react";
import { SitePage } from "../chrome";
import { Chart } from "../home/Chart";
import { cx, Finish, Kicker, Ledger, Pill } from "../inner/parts";
import { clearInvoices, findings, openFinding } from "../inner/sample-result";
import s from "../inner/inner.module.css";

// Runs script in the browser for one thing: a link such as /sample-result#cb-2207 opens that finding.
// Each finding is a <details>, so it opens and closes without script.

export default function SampleResult() {
  useEffect(() => {
    const open = () => openFinding(document, window.location.hash);
    open();
    window.addEventListener("hashchange", open);
    return () => window.removeEventListener("hashchange", open);
  }, []);
  return (
    <SitePage path="/sample-result" className={s.tm}>
      <section className={cx(s.reportlead, s.ink)}>
        <Chart />
        <div className={s.wrap}>
          <Kicker>Sample audit · Harbor Home Goods</Kicker>
          <h1>You may not owe <em>$4,100</em> <br />of the $9,720 billed.</h1>
          <p>8 invoices reviewed. We found charges to question on 4.</p>
        </div>
      </section>
      <div className={cx(s.wrap, s.reportbody)}>
        <section className={s.report} aria-label="Invoice findings">
          <div className={s.mast}><span>Illustrative example</span><span>Reviewed by Tidemark</span></div>
          <div className={cx(s.reportrow, s.columnheads)} aria-hidden="true"><span>Invoice</span><span>Finding</span><span>Billed</span><span>May not owe</span></div>
          {findings.map((item, index) => (
            <details key={item.id} className={s.issue} id={item.id.toLowerCase()} open={index === 0}>
              <summary className={s.reportrow}><Row {...item} /></summary>
              <div className={s.breakdown}>
                <div>
                  <p className={s.ref}>Container {item.container}</p>
                  <p><strong>{item.math}</strong></p>
                  <p>{item.why}</p>
                </div>
                <Ledger className={s.arithmetic} rows={[...item.steps, ["May not owe", item.flagged]]} />
              </div>
            </details>
          ))}
          {clearInvoices.map((item) => <div key={item.id} className={cx(s.reportrow, s.clear)}><Row {...item} reason="No issues" flagged="—" /></div>)}
        </section>
        <p className={s.aside}>“May not owe” means a finding we&apos;d dispute. The carrier decides whether to refund or waive it.</p>
      </div>
      <Finish>
        <h2>Have a bill you’d like to check?</h2>
        <p>Bring one invoice to a 20-minute call.</p>
        <Pill href="/book-a-call">Book a call</Pill>
      </Finish>
    </SitePage>
  );
}

function Row({ id, from, reason, billed, flagged }: { id: string; from: string; reason: string; billed: string; flagged: string }) {
  return (
    <>
      <span className={s.company}><b>{id}</b><span>{from}</span></span>
      <span className={s.reason}>{reason}</span>
      <span className={s.amt}><span>Billed </span>{billed}</span>
      <span className={s.flag}><span>May not owe </span>{flagged}</span>
    </>
  );
}
