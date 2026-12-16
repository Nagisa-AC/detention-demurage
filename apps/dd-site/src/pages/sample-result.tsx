import { siteConfig } from "../config";
import { Eye, Pill, SitePage } from "../chrome";
import s from "../site.module.css";

export const config = { unstable_runtimeJS: false };

/** Sample content as drawn. The real result is a placeholder: see `features.sampleResult`. */
const rows = [
  { invoice: "SL-88213", carrier: "Sample Line", finding: "Charged during free time", billed: "$1,600", owed: "$500" },
  { invoice: "CB-55102", carrier: "Cobalt Line", finding: "Required information missing", billed: "$900", owed: "$900" },
  { invoice: "SL-88240", carrier: "Sample Line", finding: "Days billed twice", billed: "$1,250", owed: "$500" },
  { invoice: "NB-30911", carrier: "Northbay Line", finding: "No issues", billed: "$525", owed: null },
  { invoice: "SL-88301", carrier: "Sample Line", finding: "No issues", billed: "$750", owed: null },
  { invoice: "SL-88377", carrier: "Sample Line", finding: "Invoice issued 41 days late", billed: "$600", owed: "$600" },
];

export default function SampleResult() {
  return (
    <SitePage path="/sample-result">
      <div className={s.wrap} style={{ maxWidth: 1050, paddingTop: 44 }}>
        <Eye>Sample audit · Harbor Home Goods · reviewed by Ibrahim Kebbeh</Eye>
        <h1 className={`${s.pageTitle} ${s.t46}`} style={{ margin: "10px 0" }}>
          In 6 invoices, you may not owe <span className={s.money}>$2,500</span> of <span>$5,625</span>.
        </h1>
        <p className={s.illustrative}>Illustrative example: sample data, not a real customer.</p>
        <p className={s.ink2}>That’s 44% of what was billed, across 4 of 6 invoices. Your full history since June 2022 likely holds more.</p>
        <div className={s.card} style={{ margin: "22px 0" }}>
          <table className={s.table}>
            <thead>
              <tr><th scope="col">Invoice</th><th scope="col">Carrier</th><th scope="col">Finding</th><th scope="col" className={s.r}>Billed</th><th scope="col" className={s.r}>May not owe</th></tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.invoice}>
                  <td className={s.code}>{row.invoice}</td>
                  <td>{row.carrier}</td>
                  <td>{row.finding}</td>
                  <td className={s.r} data-label="Billed">{row.billed}</td>
                  <td className={`${s.r} ${row.owed ? s.owed : s.dash}`} data-label="May not owe">{row.owed ?? <span aria-label="None">—</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className={s.dark}>
          <div style={{ flex: 1 }}>
            <h2 className={s.serif} style={{ fontSize: 24, fontWeight: 400 }}>Recover this, and check the rest of your history.</h2>
            <p style={{ color: "var(--site-on-navy)", marginTop: 6 }}>25% of what comes back. Nothing if it doesn’t.</p>
          </div>
          <Pill href={siteConfig().bookCallUrl} tone="teal" size="tall">Book a 20-minute call</Pill>
        </div>
        <p className={s.sub} style={{ marginTop: 12 }}>“May not owe” means a finding we’d dispute. The carrier decides whether to refund or waive it.</p>
      </div>
    </SitePage>
  );
}
