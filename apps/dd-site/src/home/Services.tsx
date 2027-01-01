import Image from "next/image";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ComingSoon, scope } from "../chrome";
import type { FeatureId } from "../../features";
import { Icon, type IconName } from "./icons";
import { invoice, usd } from "./sample-data";
import { media } from "./use-hero-video";
import s from "./home.module.css";

const bill = invoice("NH-1202");
const freeDays = bill.lines.filter((line) => line.issue === "free").length * bill.rate;

/** The card on the photo: an illustration of the open row. Sample data, no live figures. */
const examples: { icon: IconName; title: string; sum: string; note: string }[] = [
  { icon: "ReceiptText", title: "Credit issued", sum: usd(bill.flagged ?? 0), note: "Sample outcome · Invoice NH-1202" },
  { icon: "FileSearch", title: "Check before payment", sum: usd(freeDays), note: "Sample finding · Two days billed during free time" },
  { icon: "BellRing", title: "Free time ends", sum: "Dec 7", note: "Preview · Free time alert for TSTU3001009" },
];

const offers: { id: string; name: string; feature?: FeatureId; body: ReactNode }[] = [
  { id: "recover", name: "Recover", body: "Already paid? We review invoices dating back to June 2022. If we find a charge worth challenging, we prepare a dispute for your approval." },
  { id: "before", name: "Check before pay", feature: "checkBeforePay", body: "Upload a new invoice. Within two business days, we’ll show your accounts payable team which charges look right and which ones to question." },
  { id: "protect", name: "Protect", feature: "protect", body: <>Get an alert before free time runs out and save evidence as events unfold. <a className={s.inlineLink} href="/protect">Learn about Protect</a></> },
];

/**
 * "Before and after you pay." Each row is a native disclosure (details and summary), so it opens with a
 * click, the keyboard or a screen reader, and with scripts off. A row for a feature that is off holds its
 * Coming soon badge and no form control. The rows share a name, so opening one closes the others.
 */
export function Services() {
  const [open, setOpen] = useState(0);
  const example = useRef<HTMLDivElement>(null);
  const first = useRef(true);
  const shown = examples[open] ?? examples[0];

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
      example.current?.animate?.([{ opacity: 0, transform: "translateY(10px)" }, { opacity: 1, transform: "none" }], { duration: 380 });
    }
  }, [open]);

  return (
    <section className={s.services} id="services" aria-labelledby="servicesTitle">
      <div className={`${s.inner} ${s.serviceGrid}`}>
        <div className={s.servicesImage}>
          {/* The photo is twice as wide as it is tall and fills a much squarer box, so it is drawn at twice the
              box's height and cropped. `sizes` is that drawn width, not the box's: up to 340px tall on phones, 530px beside the text. */}
          <Image src={`${media}/quay.webp`} width={1774} height={887} sizes="(max-width: 680px) 680px, (max-width: 860px) 100vw, 1060px" alt="A container ship alongside cranes at a shipping terminal" />
          {shown ? (
            <div className={s.serviceExample} aria-live="polite" ref={example}>
              <div><Icon name={shown.icon} size={20} /><strong>{shown.title}</strong><b>{shown.sum}</b></div>
              <span>{shown.note}</span>
            </div>
          ) : null}
        </div>
        <div className={s.serviceText}>
          <div className={s.kicker}>When we can help</div>
          <h2 id="servicesTitle">Before and after <br />you pay.</h2>
          {offers.map((offer, index) => (
            <details
              key={offer.id} className={s.offer} name="services" open={open === index} {...(offer.feature ? scope(offer.feature) : {})}
              onToggle={(event) => {
                if (event.currentTarget.open) setOpen(index);
              }}
            >
              {/* One row always stays open, as designed: a click on the open row's heading does nothing. */}
              <summary onClick={(event) => { if (open === index) event.preventDefault(); }}>
                <span>{offer.name}{offer.feature ? <ComingSoon feature={offer.feature} /> : null}</span>
                <span><Icon name="Plus" size={22} /></span>
              </summary>
              <div id={offer.id}>{offer.body}</div>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}
