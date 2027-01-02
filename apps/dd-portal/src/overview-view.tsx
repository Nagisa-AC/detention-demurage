import type { ReactNode } from "react";
import type { BillerType, PortalOverview } from "portal";
import { ApprovalTasks } from "./approval-tasks";
import { Greeting } from "./greeting";
import { Icon, type IconName } from "./icons";
import { TASK_LIMIT, type Approvals, type OverviewModel } from "./model";
import { Box, Info, InvoiceTable } from "./records-view";
import { countOf, easternYear, greetingAt, shortMoney, shortMoneyList, type Money } from "./records";
import { UPLOAD_HREF } from "./shell-links";

/**
 * The Overview. Every amount is one the portal server already built, per currency; this file formats them
 * and never adds them. An amount someone may not owe is not shown here as savings: "Confirmed savings" is
 * confirmed recoveries only.
 */
export function OverviewView({ model, hour, year = easternYear() }: { model: OverviewModel; hour: number; year?: number }) {
  if (model.firstDay !== null) return <FirstDay model={model} firstDay={model.firstDay} hour={hour} />;
  const { overview, approvals } = model;
  const intro = introOf(approvals);
  const zero = zeroText(model);
  const notes = overviewNotes(overview);
  const billed = billedMetric(model, zero);
  const types = billerFacts(overview);
  return (
    <>
      <Dawn company={model.displayName} title={<Greeting initial={greetingAt(hour)} />} intro={intro} />
      <div className="w-wrap w-stack w-home">
        <Tasks approvals={approvals} />
        <dl className="w-metrics">
          <Metric label="With the carrier" value={stageValue(overview, zero)} note={carrierNote(overview)} />
          <Metric label="Confirmed savings" value={overview.realized.length === 0 ? zero : shortMoneyList(overview.realized)} note="Backed by proof" tone="w-green" />
          <Metric label="Billed so far" value={billed.value} note={billed.note} />
        </dl>
        {notes.length === 0 ? null : <Info>{notes.join(" ")}</Info>}
        <Box
          title="Recent invoices"
          side={
            <a className="w-text" href="/invoices">
              See all invoices
            </a>
          }
        >
          <InvoiceTable rows={model.recent} year={year} showMayNotOwe={false} />
        </Box>
        <details className="w-box w-explain">
          <summary>How we count the money</summary>
          <div className="w-pad w-stack">
            <p>“With the carrier” counts amounts already sent for review. Approving an email does not send it.</p>
            <p>
              “Confirmed savings” counts confirmed refunds, credits and reductions before payment, less any reversals. A possible overcharge or a
              promise from the carrier doesn’t count.
            </p>
            <p>We leave out unaudited bills and keep each currency separate.</p>
            {types.length === 0 ? null : (
              <dl className="w-facts">
                {types.map((item) => (
                  <div key={item.label}>
                    <dt>{item.label}</dt>
                    <dd>{item.text}</dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
        </details>
      </div>
    </>
  );
}

/** A company name too long for the bar is written out above the greeting. */
const LONG_NAME = 24;

function Dawn({ company, title, intro }: { company: string | null; title: ReactNode; intro: string }) {
  return (
    <div className="w-dawn">
      <div className="w-wrap">
        {company !== null && company.length > LONG_NAME ? <div className="w-longcompany">{company}</div> : null}
        <h1>{title}</h1>
        <p>{intro}</p>
      </div>
    </div>
  );
}

const STEPS: readonly { icon: IconName; title: string; text: string }[] = [
  { icon: "FileSearch", title: "We check each bill", text: "A person reviews the charges. You’ll see the results under Invoices." },
  {
    icon: "Mail",
    title: "You decide",
    text: "If we find an issue, an approver can read the exact email and attachments. We send nothing to the carrier without approval.",
  },
  { icon: "HandCoins", title: "Follow the result", text: "We count savings only after we have proof of a refund, credit or a lower bill." },
];

/** Before the first invoice is in the account: nothing to total, so no totals are drawn. */
function FirstDay({ model, firstDay, hour }: { model: OverviewModel; firstDay: NonNullable<OverviewModel["firstDay"]>; hour: number }) {
  const first = firstDay.uploads === 0;
  return (
    <>
      <Dawn
        company={model.displayName}
        title={first ? "Welcome to Tidemark" : <Greeting initial={greetingAt(hour)} />}
        intro={first ? "Start with your first invoice." : "Your files are with Tidemark."}
      />
      <div className="w-wrap w-stack w-home">
        <Box title={first ? "Send us your invoices" : "Your first upload"} className="w-tasks">
          <div className="w-pad w-split">
            <div>
              <p>
                {!first
                  ? "Check the status of each file on the Upload page."
                  : firstDay.acceptsUploads
                    ? "Choose one PDF per invoice. You can send up to 20 at a time."
                    : "Uploads are not turned on for your account yet. Email invoices to your Tidemark contact."}
              </p>
            </div>
            {first && !firstDay.acceptsUploads ? null : (
              <a className="w-btn w-primary" href={UPLOAD_HREF}>
                <Icon name="Upload" size={18} />
                {first ? "Upload invoices" : "See your files"}
              </a>
            )}
          </div>
        </Box>
        <Box title="What happens next">
          <div className="w-steps">
            {STEPS.map((step) => (
              <article key={step.title}>
                <Icon name={step.icon} size={25} />
                <h3>{step.title}</h3>
                <p>{step.text}</p>
              </article>
            ))}
          </div>
        </Box>
      </div>
    </>
  );
}

/**
 * The dispute emails waiting for this person. Someone who can't approve gets the plain sentence and nothing
 * about a dispute: the server gave this page no email, amount or attachment for them.
 */
function Tasks({ approvals }: { approvals: Approvals }) {
  if (!approvals.approver) {
    return (
      <Box title="Dispute approvals" className="w-tasks">
        <div className="w-pad">
          Only your company’s named approvers can see dispute emails and attachments. You can still follow progress on{" "}
          <a className="w-text" href="/invoices">
            your invoices
          </a>
          .
        </div>
      </Box>
    );
  }
  const n = approvals.waiting.length;
  // A full page from the database may have left older requests out: then no definite count, and never "caught up".
  const side = approvals.cutOff ? (n > 0 ? <span>At least {n} left</span> : undefined) : <span>{n} left</span>;
  return (
    <Box title="Needs your OK" side={side} className="w-tasks">
      {n > 0 ? (
        <ApprovalTasks tasks={approvals.waiting} limit={TASK_LIMIT} />
      ) : approvals.cutOff ? null : (
        <div className="w-pad w-done">
          <Icon name="CheckCircle2" size={22} /> You’re all caught up.
        </div>
      )}
      {approvals.cutOff ? (
        <div className="w-pad w-more">
          This list may be incomplete. Older requests may still be waiting.{" "}
          <a className="w-text" href="/disputes">
            See all dispute emails
          </a>
        </div>
      ) : null}
    </Box>
  );
}

function introOf(approvals: Approvals): string {
  if (!approvals.approver) return "Here’s where your invoices stand.";
  const n = approvals.waiting.length;
  if (approvals.cutOff) return n > 0 ? `At least ${countOf(n, "dispute")} ${n === 1 ? "needs" : "need"} your OK.` : "Some disputes may need your OK.";
  return n > 0 ? `${countOf(n, "dispute")} ${n === 1 ? "needs" : "need"} your OK.` : "No disputes need your OK.";
}

/**
 * "Billed so far". An invoice with no readable total is never counted as $0: the total is called partial and
 * the invoices it leaves out are counted. A printed total of zero is a real amount and stays.
 */
function billedMetric(model: OverviewModel, zero: string): { value: string; note: string } {
  const { totals, missing } = model.billed;
  const counted = totals.reduce((sum, item) => sum + item.invoices, 0);
  if (missing === 0) return { value: totals.length === 0 ? zero : shortMoneyList(totals), note: countOf(counted, "invoice") };
  const gap = `${missing === 1 ? "1 invoice has" : `${missing} invoices have`} no readable total yet.`;
  if (totals.length === 0) return { value: "Unknown", note: gap };
  return { value: shortMoneyList(totals), note: `Partial total of ${countOf(counted, "invoice")}. ${gap}` };
}

function Metric({ label, value, note, tone }: { label: string; value: string; note: string; tone?: string }) {
  // A dollar figure is drawn large; words and several currencies are drawn smaller so they fit.
  const words = !/^\S+$/.test(value) || !/\d/.test(value);
  const classes = ["w-amount", tone ?? "", words ? "w-words" : ""].filter((name) => name !== "").join(" ");
  return (
    <div className="w-box w-metric">
      <dt>{label}</dt>
      <dd className={classes}>{value}</dd>
      <dd>{note}</dd>
    </div>
  );
}

/** "$0" in the customer's one currency. With several currencies there is no single zero to print. */
function zeroText(model: OverviewModel): string {
  const currencies = new Set<string>([...model.billed.totals, ...model.overview.dispute, ...model.overview.realized].map((item) => item.currency));
  if (currencies.size > 1) return "None";
  const [only] = [...currencies];
  return shortMoney("0.00", only ?? "USD");
}

function disputeCounts(overview: PortalOverview): { counted: number; unknown: number } {
  let counted = 0;
  let unknown = overview.unallocated.dispute;
  for (const stage of overview.dispute) {
    counted += stage.invoices;
    unknown += stage.changed + stage.pending;
  }
  return { counted, unknown };
}

function stageValue(overview: PortalOverview, zero: string): string {
  const { counted, unknown } = disputeCounts(overview);
  const amounts: Money[] = overview.dispute.filter((stage) => stage.invoices > 0);
  if (amounts.length > 0) return shortMoneyList(amounts);
  return counted + unknown > 0 ? "Unknown" : zero;
}

function carrierNote(overview: PortalOverview): string {
  const { counted, unknown } = disputeCounts(overview);
  return counted + unknown > 0 ? `${countOf(counted + unknown, "invoice")} awaiting a reply` : "No replies pending";
}

export function overviewNotes(overview: PortalOverview): string[] {
  const notes: string[] = [];
  if (overview.accepted.findings > 0) {
    const owed = overview.accepted.outstanding;
    notes.push(
      owed !== null && owed.length > 0
        ? `${shortMoneyList(owed)} agreed by the carrier, still awaiting proof.`
        : `${countOf(overview.accepted.findings, "finding")} agreed by the carrier, still awaiting proof.`,
    );
  }
  if (overview.checking > 0) notes.push(overview.checking === 1 ? "1 invoice is still being checked." : `${overview.checking} invoices are still being checked.`);
  const { unknown } = disputeCounts(overview);
  if (unknown > 0) notes.push(unknown === 1 ? "1 amount is being confirmed." : `${unknown} amounts are being confirmed.`);
  return notes;
}

const TYPE_LABELS: readonly { type: BillerType; label: string }[] = [
  { type: "carrier", label: "Carrier bills" },
  { type: "terminal", label: "Terminal bills" },
  { type: "drayage", label: "Trucker bills" },
  { type: "chassis", label: "Chassis bills" },
  { type: "unclassified", label: "Other bills" },
];

/** What each kind of biller charged, per currency, as the portal server totalled it. */
function billerFacts(overview: PortalOverview): { label: string; text: string }[] {
  return TYPE_LABELS.flatMap(({ type, label }) => {
    const amounts: Money[] = overview.billerTypes.flatMap((table) => {
      const row = table.rows.find((item) => item.type === type);
      return row === undefined ? [] : [{ currency: table.currency, amount: row.billed }];
    });
    return amounts.length === 0 ? [] : [{ label, text: shortMoneyList(amounts) }];
  });
}
