import { useRef, useState, type MouseEvent, type ReactNode } from "react";
import { features } from "../../features";
import { SitePage } from "../chrome";
import { useWalk } from "../how/use-walk";
import { cx, Finish, Ledger, Pill, useEnhanced } from "../inner/parts";
import s from "../inner/inner.module.css";

// Runs script in the browser for the rail, Approve and the carrier's answers. Without it, the five stages read
// in order with all three answers shown, and the buttons are hidden.

const inbox = "audits@tidemarkaudit.com";

const steps = [
  { id: "send", label: "You send it", short: "Send" },
  { id: "check", label: "We check it", short: "Check" },
  { id: "approve-email", label: "You approve", short: "Approve" },
  { id: "reply", label: "Carrier reply", short: "Reply" },
  { id: "fee-example", label: "Your fee", short: "Fee" },
] as const;

/** What the carrier may say, and whether anything was recovered or stopped. Only then is there a fee. */
const answers = [
  { name: "Credit", title: "A $1,000 credit", body: "Norhaven Line issues Harbor Home Goods a final, unconditional credit it can use.", recovered: true },
  { name: "Refund", title: "A $1,000 refund", body: "Norhaven Line refunds $1,000 directly to Harbor Home Goods.", recovered: true },
  { name: "No", title: "The carrier says no.", body: "We show you the carrier’s answer and your options.", ifWeFileComplaints: " Where needed, we file a charge complaint with the Federal Maritime Commission (FMC).", recovered: false },
] as const;

export default function HowItWorks() {
  const enhanced = useEnhanced();
  const [approved, setApproved] = useState(false);
  const [answer, setAnswer] = useState(0);
  const voyage = useRef<HTMLDivElement | null>(null);
  const { current, goTo } = useWalk(voyage);
  const recovered = answers[answer]?.recovered ?? true;

  const link = (index: number) => ({ href: `#${steps[index]?.id ?? ""}`, onClick: (event: MouseEvent) => goTo(index, event) });
  const stage = (index: number) => ({ className: s.stage, id: steps[index]?.id, "aria-labelledby": `title${index}`, "data-stage": "" });
  const next = (index: number, children: ReactNode, hidden = false) => (
    <a className={cx(s.action, s.next, s.interactive)} {...link(index)} hidden={hidden}>{children}</a>
  );
  const startAgain = (event: MouseEvent) => {
    setApproved(false);
    setAnswer(0);
    goTo(0, event);
  };

  return (
    <SitePage path="/how-it-works" className={cx(s.tm, s.howItWorks, enhanced && s.enhanced)}>
      <div className={cx(s.voyage, s.ink)} ref={voyage}>
        <div className={s.waterback} aria-hidden="true" />
        <div className={s.wrap}>
          <div className={s.walknav} data-rail="">
            <div className={s.journeyTop}><h1>How it works</h1><span>Illustrative example · NH-1202</span></div>
            <nav aria-label="Follow invoice NH-1202" className={s.steps}>
              {steps.map((step, index) => (
                <a key={step.id} {...link(index)} data-step="" aria-current={index === current ? "step" : undefined}><span>{step.label}</span><span>{step.short}</span></a>
              ))}
            </nav>
          </div>
          <section {...stage(0)}>
            <div className={s.caption}>
              <h2 tabIndex={-1} id="title0">You send the invoice.</h2>
              <p>Upload the PDF in your portal{features.forwardingInbox.on ? <>, or email it to <a href={`mailto:${inbox}`}>{inbox}</a></> : null}. Add these if you have them.</p>
              <ul className={s.files}><li>Gate receipt</li><li>Contract</li></ul>
            </div>
            <div className={s.specimen}><SampleInvoice /></div>
            {next(1, "See what we check")}
          </section>
          <section {...stage(1)}>
            <div className={s.caption}>
              <h2 tabIndex={-1} id="title1">We check every line.</h2>
              <p>A person confirms every value. On NH-1202, we find two free days and two days already billed on NH-1201. That’s $1,000 to question.</p>
            </div>
            <div className={s.specimen}><SampleInvoice checked /></div>
            {next(2, "Review the email")}
          </section>
          <section {...stage(2)}>
            <div className={s.caption}>
              <h2 tabIndex={-1} id="title2">You decide what we send.</h2>
              <p>Read the email and try approving this example. Nothing is sent without your yes.</p>
            </div>
            <div className={s.specimen}>
              <article className={cx(s.paper, s.email)}>
                <div className={s.letterhead}><strong>To Norhaven Line</strong><span>Draft</span></div>
                <p>We are writing on behalf of Harbor Home Goods about invoice NH-1202, for container TSTU3001009.</p>
                <p>The invoice shows free time from December 3 through December 7, but charges for December 6 and 7. At $250 per day, that adds $500.</p>
                <p>Invoice NH-1201 already billed December 10 and 11 for the same container. Those two days add another $500. Please remove the four days and reduce this invoice by $1,000, from $1,500 to $500.</p>
                <p>Tidemark, on behalf of Harbor Home Goods</p>
                <div className={cx(s.approval, s.interactive)}>
                  {/* Stays focusable once approved, so the keyboard keeps its place. */}
                  <button className={s.action} type="button" aria-disabled={approved || undefined} onClick={() => setApproved(true)}>{approved ? "Approved" : "Approve"}</button>
                  <span role="status">{approved ? "Example approved. No email was sent." : "Example only. No email is sent."}</span>
                </div>
              </article>
            </div>
            {next(3, "See the carrier’s answer", !approved)}
          </section>
          <section {...stage(3)}>
            <div className={s.caption}>
              <h2 tabIndex={-1} id="title3">The carrier answers.</h2>
              <p>Try each possible answer. Refunds and credits go directly to you.</p>
            </div>
            <div className={s.specimen}>
              <article className={s.paper}>
                <div className={s.letterhead}><strong>Norhaven Line</strong><span>NH-1202</span></div>
                <div className={cx(s.answers, s.interactive)} role="group" aria-label="Choose a sample carrier answer">
                  {answers.map((item, index) => <button key={item.name} type="button" aria-pressed={index === answer} onClick={() => setAnswer(index)}>{item.name}</button>)}
                </div>
                <div aria-live="polite">
                  {answers.map((item, index) => <div key={item.name} className={s.response} hidden={enhanced && index !== answer}><h3>{item.title}</h3><p>{item.body}{"ifWeFileComplaints" in item && features.fmcComplaints.on ? item.ifWeFileComplaints : null}</p></div>)}
                </div>
              </article>
            </div>
            {next(4, "See how the fee works")}
          </section>
          <section {...stage(4)}>
            <div className={s.caption}>
              <h2 tabIndex={-1} id="title4">You pay only if it works.</h2>
              <p hidden={!recovered}>Our fee is 25% of what we recover or stop. On $1,000, you keep $750 and our fee is $250.</p>
              <p hidden={recovered}>The carrier said no. Nothing was recovered or stopped, so there’s no fee.</p>
            </div>
            <div className={s.specimen}>
              <article className={cx(s.paper, s.receipt)}>
                <div className={s.letterhead}><strong>Harbor Home Goods</strong><span>NH-1202</span></div>
                <div hidden={!recovered}>
                  <div className={s.docsum}><span>Recovered or stopped</span><b>$1,000</b></div>
                  <div className={s.share} aria-hidden="true" />
                  <Ledger rows={[["You keep 75%", "$750"], ["Our fee · 25%", "$250"]]} />
                </div>
                <div hidden={recovered}><Ledger rows={[["Recovered or stopped", "$0"], ["Our fee", "$0"]]} /></div>
              </article>
            </div>
            <a className={cx(s.action, s.next, s.interactive)} href="#send" onClick={startAgain}>Start again</a>
          </section>
        </div>
      </div>
      <Finish>
        <h2>See the whole audit.</h2>
        <p>Open the findings for Harbor Home Goods, including the $1,000 on NH-1202.</p>
        <Pill href="/sample-result">See the sample result</Pill>
      </Finish>
    </SitePage>
  );
}

/** Invoice NH-1202 as sent, or with the values we check highlighted. */
function SampleInvoice({ checked = false }: { checked?: boolean }) {
  const mark = (value: string) => (checked ? <mark>{value}</mark> : value);
  return (
    <article className={cx(s.paper, s.invoice, checked && s.checked)} aria-label="Illustrative invoice NH-1202">
      <div className={s.letterhead}><strong>Norhaven Line</strong><span>Invoice PDF</span></div>
      <div className={s.docline}><span>Harbor Home Goods</span><span>Dec 14</span></div>
      <Ledger rows={[["Invoice", mark("NH-1202")], ["Container", "TSTU3001009"], ["Free time", mark("Dec 3–7")]]} />
      <div className={s.itemline}><div><strong>Demurrage</strong><span>{mark("Dec 6–11")}</span></div><span>{mark("6 days × $250")}</span></div>
      <div className={s.docsum}><strong>Total billed</strong><b>{mark("$1,500")}</b></div>
    </article>
  );
}
