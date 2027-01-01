import { SitePage } from "../chrome";
import { cx, Finish, Kicker, Ledger, Pill } from "../inner/parts";
import s from "../inner/inner.module.css";

export const config = { unstable_runtimeJS: false };

const charges = [
  { title: "Demurrage and detention", who: "Billed by ocean carriers", what: "Required details, late bills, free time, math, duplicate charges and delays you couldn’t avoid.", when: "Now" },
  { title: "Terminal storage and demurrage", who: "Billed by marine terminals", what: "Required details, billing dates and storage charges billed twice.", when: "Now" },
  { title: "Drayage and trucking", who: "Billed by your truckers", what: "We’ll check wait time, pre-pulls, storage, chassis and dry runs against your trucking contract.", when: "Coming soon" },
  { title: "Chassis and other fees", who: "Billed by truckers, chassis pools and carriers", what: "We’ll check chassis days, pre-pulls and other add-ons against your contract.", when: "Coming soon" },
  { title: "Ocean freight and surcharges", who: "Billed by carriers and forwarders", what: "The price to move your container by sea, plus add-ons like fuel and peak season fees.", when: "Planned" },
];

/** One sample container's bills. The same record the home page's sample portal opens with. */
const bills = [
  ["Norhaven Line", "NH-1201 · Demurrage", "$500"],
  ["Norhaven Line", "NH-1202 · Demurrage", "$1,500"],
  ["Newark terminal", "T-40912 · Storage", "$300"],
  ["Local trucker", "RT-7731 · Not audited", "$855"],
] as const;

export default function WhatWeAudit() {
  return (
    <SitePage path="/what-we-audit" className={cx(s.tm, s.whatWeAudit)}>
      <section className={cx(s.ink, s.coverage)}>
        <div className={cx(s.wrap, s.split)}>
          <div>
            <Kicker>What we audit</Kicker>
            <h1>Which charges do we check?</h1>
            <p>We check demurrage, detention and terminal storage. You can keep the trucker bill in the same record, but we don’t audit it today.</p>
          </div>
          <div className={cx(s.paper, s.cargo)}>
            <div className={s.letterhead}><strong>TSTU3001009</strong><span>Port Newark</span></div>
            <Ledger rows={bills.map(([from, what, amount]) => [<>{from} <span>{what}</span></>, amount])} />
            <div className={s.docsum}><span>May not owe on NH-1202</span><b>$1,000</b></div>
          </div>
        </div>
      </section>
      <section className={cx(s.wrap, s.block, s.chargeList)}>
        <h2>What we check and when</h2>
        <ul>
          {charges.map((charge) => <li key={charge.title}><div><h3>{charge.title}</h3><span>{charge.who}</span></div><p>{charge.what}</p><strong>{charge.when}</strong></li>)}
        </ul>
      </section>
      <Finish>
        <h2>Look inside the finding.</h2>
        <p>See why we’d question $1,000 on NH-1202.</p>
        <Pill href="/sample-result#nh-1202">Open the sample result</Pill>
      </Finish>
    </SitePage>
  );
}
