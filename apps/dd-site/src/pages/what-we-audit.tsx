import { Chip, StatusPill, type PillTone } from "ui";
import { Hero, SitePage } from "../chrome";
import s from "../site.module.css";

export const config = { unstable_runtimeJS: false };

type When = "Now" | "Contract checks" | "Later";

const charges: { title: string; who: string; what: string; when: When }[] = [
  { title: "Demurrage and detention", who: "Ocean carriers", what: "Required items, late billing, free time, math, double billing, charges you couldn’t avoid", when: "Now" },
  { title: "Terminal storage and demurrage", who: "Marine terminals", what: "Same 20 required items and 30-day billing rule as carriers, for terminal bills from May 28, 2024; storage billed twice", when: "Now" },
  { title: "Drayage and trucking", who: "Your truckers", what: "Wait time, pre-pulls, storage, chassis and dry runs checked against your trucking contract", when: "Contract checks" },
  { title: "Chassis and other fees", who: "Truckers, chassis pools, carriers", what: "Chassis days, pre-pulls and other add-on fees checked against your contract", when: "Contract checks" },
  { title: "Ocean freight and surcharges", who: "Carriers and forwarders", what: "Base rate, fuel, peak-season and congestion surcharges against your contract", when: "Later" },
];

const tone: Record<When, PillTone> = { Now: "good", "Contract checks": "warn", Later: "neutral" };

const lines: { party: "carrier" | "terminal" | "trucker"; label: string; charge: string; amount: string }[] = [
  { party: "carrier", label: "Carrier", charge: "Demurrage Feb 13–20", amount: "$1,600" },
  { party: "carrier", label: "Carrier", charge: "Terminal storage pass-through", amount: "$450" },
  { party: "terminal", label: "Terminal", charge: "Storage Feb 15–17", amount: "$450" },
  { party: "trucker", label: "Trucker", charge: "Wait time, 3 hours", amount: "$225" },
];

export default function WhatWeAudit() {
  return (
    <SitePage path="/what-we-audit">
      <Hero dark={false} eyebrow="What we audit" title="Every charge a container picks up between the ship and your warehouse." lede="We start with demurrage and detention, where federal rules give you the most leverage, and add each charge type as it’s ready." />
      <section className={`${s.sec} ${s.white}`} style={{ paddingTop: 30 }}>
        <ul className={s.card}>
          {charges.map((charge) => (
            <li key={charge.title} className={s.auditRow} style={{ listStyle: "none" }}>
              <h2 className={s.rowTitle}>{charge.title}</h2>
              <p className={s.sub} style={{ fontSize: 13.5 }}>Billed by {charge.who}</p>
              <p className={s.ink2}>{charge.what}</p>
              <p className={s.rowPill}><StatusPill tone={tone[charge.when]}>{charge.when}</StatusPill></p>
            </li>
          ))}
        </ul>
        <div className={s.match}>
          <div>
            <h2 className={s.h2} style={{ fontSize: 34 }}>One container, one record.</h2>
            <p className={s.ink2} style={{ marginTop: 12, fontSize: 16 }}>We match the carrier, terminal and trucker invoices for the same container, so charges billed twice by two companies don’t slip through.</p>
          </div>
          <div className={s.card} style={{ padding: 20 }}>
            {lines.map((line) => (
              <p key={line.charge} className={s.matchLine}>
                <span><span className={s.party}><Chip tone={line.party}>{line.label}</Chip></span>{line.charge}</span>
                <span style={{ fontWeight: 500 }}>{line.amount}</span>
              </p>
            ))}
            <p className={s.matchNote}>$450 storage billed twice · trucker bills checked against your contract</p>
          </div>
        </div>
      </section>
    </SitePage>
  );
}
