import { contrast, formatRatio, requiredRatio } from "./contrast";
import { brand, cssVarNames, pairs } from "./tokens";
import type { CSSProperties, ReactNode } from "react";
import { Button } from "./button";
import { Card } from "./card";
import { Chip } from "./chip";
import { CodeText } from "./code-text";
import { Eyebrow } from "./eyebrow";
import { Field } from "./field";
import { Header, type HeaderLink } from "./header";
import { Logo } from "./logo";
import { Money } from "./money";
import { Notice } from "./notice";
import { PageTitle } from "./page-title";
import { Panel } from "./panel";
import { Segmented } from "./segmented";
import { StatTile, StatTiles } from "./stat-tile";
import { StatusPill, type PillTone } from "./status-pill";
import { Steps } from "./steps";
import { TabLinks } from "./tab-links";
import { Table, type Column } from "./table";
import { Tabs } from "./tabs";
import { Tidemark } from "./tidemark";
import styles from "./styles";
import type { ThemeName } from "./tokens";

const carrierOptions = [
  { value: "sample_line", label: "Sample Line Logistics" },
  { value: "cobalt_line", label: "Cobalt Line" },
] as const;

const staffLinks: readonly HeaderLink[] = [
  { href: "#customers", label: "Customers", current: true },
  { href: "#review", label: "Review queue", count: 1 },
  { href: "#cases", label: "Cases", count: 2 },
  { href: "#money", label: "Money" },
];

const portalLinks: readonly HeaderLink[] = [
  { href: "#overview", label: "Overview", current: true },
  { href: "#containers", label: "Containers" },
  { href: "#invoices", label: "Invoices" },
  { href: "#disputes", label: "Disputes" },
  { href: "#protect", label: "Protect", badge: <Chip tone="premium">Premium</Chip> },
];

type InvoiceRow = { invoice: string; carrier: string; container: string; billed: string; status: string; tone: PillTone };

const invoiceRows: readonly InvoiceRow[] = [
  { invoice: "SYN-1003", carrier: "Sample Line Logistics", container: "SLLU0000032", billed: "1,100.00", status: "Disputed", tone: "bad" },
  { invoice: "SL-88407", carrier: "Sample Line Logistics", container: "SLLU0004417", billed: "300.00", status: "Check the date", tone: "warn" },
  { invoice: "CB-55102", carrier: "Cobalt Line", container: "CBLU2201877", billed: "12,900.00", status: "Confirmed", tone: "good" },
];

const invoiceColumns: readonly Column<InvoiceRow>[] = [
  { key: "invoice", header: "Invoice", kind: "code", cell: (row) => row.invoice },
  { key: "carrier", header: "Carrier", cell: (row) => row.carrier },
  { key: "container", header: "Container", kind: "code", cell: (row) => row.container },
  { key: "billed", header: "Billed", kind: "numeric", cell: (row) => row.billed },
  { key: "status", header: "Status", cell: (row) => <StatusPill tone={row.tone}>{row.status}</StatusPill> },
];

export function Gallery() {
  return (
    <>
      <Tidemark theme="internal">
        <Specimens theme="internal" />
      </Tidemark>
      <Tidemark theme="portal">
        <Specimens theme="portal" />
      </Tidemark>
      <Tidemark theme="internal">
        <DrawnApplied />
        <ContrastTable />
      </Tidemark>
    </>
  );
}

function Specimens({ theme }: { theme: ThemeName }) {
  const name = theme === "internal" ? "Internal" : "Portal";
  return (
    <>
      <Eyebrow>Design kit</Eyebrow>
      <h1 className={styles.display}>{name}</h1>
      <p className={styles.lede}>Every control and composite, in this theme.</p>

      <section className={styles.block}>
        <Eyebrow>Logo</Eyebrow>
        <div className={styles.row}>
          <div className={styles.navyBand}>
            {theme === "internal" ? <Logo variant="on-dark" label="STAFF" /> : <Logo variant="on-dark" />}
          </div>
          <Logo variant="on-light" />
          <Logo variant="on-light" wordmark={false} />
        </div>
      </section>

      <section className={styles.block}>
        <Eyebrow>Buttons</Eyebrow>
        <p className={styles.lede}>Hover is not drawn on Nov 28. Each variant takes a small step on hover.</p>
        <div className={styles.row}>
          <Button variant="primary">Save</Button>
          <Button variant="secondary">Cancel</Button>
          <Button variant="quiet">Back</Button>
          <Button variant="destructive">Withdraw</Button>
          <Button variant="primary" disabled>
            Approve invoice
          </Button>
        </div>
      </section>

      <section className={styles.block}>
        <Eyebrow>Status</Eyebrow>
        <div className={styles.row}>
          <StatusPill tone="good">Confirmed</StatusPill>
          <StatusPill tone="warn">Check the date</StatusPill>
          <StatusPill tone="bad">Disputed</StatusPill>
          <StatusPill tone="neutral">Waiting</StatusPill>
        </div>
      </section>

      <section className={styles.block}>
        <Eyebrow>Chips</Eyebrow>
        <div className={styles.row}>
          <Chip tone="count">3</Chip>
          <Chip tone="premium">Premium</Chip>
          <Chip tone="tag">Synthetic</Chip>
          <Chip tone="carrier">Carrier</Chip>
          <Chip tone="terminal">Terminal</Chip>
          <Chip tone="trucker">Trucker</Chip>
        </div>
      </section>

      <section className={styles.block}>
        <Eyebrow>Fields</Eyebrow>
        <div className={styles.grid}>
          <Field kind="text" label="Invoice number" name={`${theme}-invoice`} placeholder="As printed" defaultValue="" />
          <Field
            kind="text"
            label="Dispute contact"
            name={`${theme}-contact`}
            hint="Shown on the letter"
            error="That date is missing"
            defaultValue=""
          />
          <Field kind="select" label="Carrier" name={`${theme}-carrier`} options={carrierOptions} defaultValue="sample_line" />
          <Field kind="checkbox" label="Findings only" name={`${theme}-findings`} defaultChecked />
          <Field kind="text" type="email" label="Email" name={`${theme}-email`} placeholder="name@company.com" autoComplete="email" />
          <Field kind="text" type="password" label="Password" name={`${theme}-password`} autoComplete="current-password" />
          <Field kind="text" type="number" label="Free days" name={`${theme}-days`} defaultValue="4" min={0} />
          <Field kind="text" type="date" label="Discharged" name={`${theme}-date`} defaultValue="2026-11-21" />
        </div>
      </section>

      <section className={styles.block}>
        <Eyebrow>Money and codes</Eyebrow>
        <div className={styles.row}>
          <Money amount="3,000.00" currency="USD" size="headline" />
          <Money amount="1,400.00" currency="USD" size="headline" tone="good" />
          <Money amount="500.00" currency="USD" size="headline" tone="bad" />
          <Money amount="300.00" currency="USD" size="body" />
          <CodeText>SLLU0004417</CodeText>
          <CodeText>SYN-1002</CodeText>
        </div>
      </section>

      <Composites theme={theme} />

      <section className={styles.block}>
        <Eyebrow>Card and panel</Eyebrow>
        <div className={styles.grid}>
          <Card title="This upload">
            <CodeText>SL-88407.pdf</CodeText>
          </Card>
          <Panel title="Carriers" side="3 carriers">
            Sample Line Logistics
          </Panel>
        </div>
      </section>
    </>
  );
}

function Composites({ theme }: { theme: ThemeName }) {
  const internal = theme === "internal";
  return (
    <>
      <section className={styles.block}>
        <Eyebrow>Header</Eyebrow>
        {internal ? (
          <Header label="STAFF" links={staffLinks} userName="Dana Reyes" signOutAction="#sign-out" />
        ) : (
          <Header
            links={portalLinks}
            userName="Dana"
            signOutAction="#sign-out"
            extra={<span className={styles.headerName}>Harbor Home Goods</span>}
          />
        )}
      </section>

      <section className={styles.block}>
        <Eyebrow>Page title</Eyebrow>
        <PageTitle
          eyebrow={internal ? "Customers" : "Overview · since Jun 2022"}
          title="Harbor Home Goods"
          meta={internal ? "Fee 25% · checks ran 2 min ago" : undefined}
          actions={
            <>
              <Button variant="secondary">Settings</Button>
              <Button variant="primary">Export report</Button>
            </>
          }
        />
        <PageTitle eyebrow="Invoices · 214" title="Every bill you have sent us" />
      </section>

      <section className={styles.block}>
        <Eyebrow>Stat tiles</Eyebrow>
        <StatTiles>
          <StatTile label="Disputable" value={<Money amount="3,000.00" currency="USD" size="headline" />} sub="Day 1 count" />
          <StatTile label="Invoices" value="8" sub="8 approved · 0 waiting for review" />
          <StatTile label="Largest finding" value="SYN-1003" sub="Late invoice · 1,100.00" />
          <StatTile label="Recovered" value={<Money amount="0.00" currency="USD" size="headline" />} />
        </StatTiles>
      </section>

      <section className={styles.block}>
        <Eyebrow>Table</Eyebrow>
        <p className={styles.lede}>The second row is selected. Rows take the light panel on hover.</p>
        <Table
          label="Invoices"
          columns={invoiceColumns}
          rows={invoiceRows}
          rowKey={(row) => row.invoice}
          selected="SL-88407"
          empty="No invoices yet."
          data-gallery="rows"
        />
      </section>

      <section className={styles.block}>
        <Eyebrow>Empty table</Eyebrow>
        <Table
          label="Invoices with findings"
          columns={invoiceColumns}
          rows={[]}
          rowKey={(row) => row.invoice}
          empty="No invoices yet. Upload one to start."
          data-gallery="empty"
        />
      </section>

      <section className={styles.block}>
        <Eyebrow>Tabs</Eyebrow>
        <p className={styles.lede}>Tabs switch panels on this page. Use the arrow keys to move between them.</p>
        <Tabs
          label="Invoice filter"
          items={[
            { id: "all", label: "All", count: 8, panel: "All 8 invoices." },
            { id: "findings", label: "Findings", count: 5, panel: "5 invoices have findings." },
            { id: "none", label: "No findings", count: 3, panel: "3 invoices have no findings." },
            { id: "review", label: "Needs review", count: 0, panel: "Nothing needs review." },
          ]}
        />
      </section>

      <section className={styles.block}>
        <Eyebrow>Page tabs</Eyebrow>
        <p className={styles.lede}>Page tabs are links to other pages. The current one is marked.</p>
        <TabLinks
          label="Container record"
          links={[
            { href: "#record", label: "Record", current: true },
            { href: "#record-invoices", label: "Invoices", count: 3 },
            { href: "#record-evidence", label: "Evidence", count: 5 },
            { href: "#record-disputes", label: "Disputes", count: 2 },
          ]}
        />
      </section>

      <section className={styles.block}>
        <Eyebrow>Segmented</Eyebrow>
        <div className={styles.row}>
          <Segmented
            label="Party"
            name={`${theme}-party`}
            options={[
              { value: "all", label: "All" },
              { value: "carrier", label: "Carrier" },
              { value: "terminal", label: "Terminal" },
              { value: "trucker", label: "Trucker" },
            ]}
          />
          <Segmented
            label="Status"
            name={`${theme}-status`}
            defaultValue="findings"
            options={[
              { value: "any", label: "Any status" },
              { value: "findings", label: "Findings" },
              { value: "pay", label: "To pay" },
              { value: "passed", label: "Passed" },
            ]}
          />
        </div>
      </section>

      <section className={styles.block}>
        <Eyebrow>Notices</Eyebrow>
        <div className={styles.stack}>
          <Notice tone="info" title="Checks are running" action={<Button variant="secondary">View progress</Button>}>
            Results show here when they finish.
          </Notice>
          <Notice tone="success" title="Report sent" action={<Button variant="secondary">Open report</Button>}>
            Harbor Home Goods has the November report.
          </Notice>
          <Notice tone="warn" title="Check the date" action={<Button variant="secondary">Review</Button>}>
            The carrier and the terminal give different availability dates.
          </Notice>
          <Notice tone="error" title="Upload failed" action={<Button variant="secondary">Try again</Button>}>
            We could not read SL-88407.pdf.
          </Notice>
        </div>
      </section>

      <section className={styles.block}>
        <Eyebrow>Steps as a list</Eyebrow>
        <Steps
          label="Case steps"
          layout="list"
          steps={[
            { label: "Findings grouped", state: "done" },
            { label: "Client approved this carrier", state: "done" },
            { label: "Send to the carrier's dispute contact", state: "current" },
            { label: "Refund or credit confirmed", state: "todo" },
          ]}
        />
      </section>
    </>
  );
}

/** The two color changes a reader can see, as drawn on Nov 28 and as the kit applies them. */
function DrawnApplied() {
  const drawnDim = { [cssVarNames.dimReadable]: brand.dim } as CSSProperties;
  const drawnBorder = { [cssVarNames.controlBorder]: brand.line } as CSSProperties;
  return (
    <section className={styles.block}>
      <Eyebrow>Drawn and applied</Eyebrow>
      <h1 className={styles.display}>What changed from the drawing</h1>
      <p className={styles.lede}>Each pair shows the Nov 28 drawing on the left and the kit on the right.</p>
      <h2 className={styles.compareTitle}>Placeholder and helper text</h2>
      <div className={styles.compare}>
        <Comparison label="drawn" value={brand.dim} style={drawnDim}>
          <Field kind="text" label="Invoice number" name="drawn-dim" placeholder="As printed" hint="Shown on the letter" />
        </Comparison>
        <Comparison label="applied" value={brand.dimReadable}>
          <Field kind="text" label="Invoice number" name="applied-dim" placeholder="As printed" hint="Shown on the letter" />
        </Comparison>
      </div>
      <h2 className={styles.compareTitle}>Input border</h2>
      <div className={styles.compare}>
        <Comparison label="drawn" value={brand.line} style={drawnBorder}>
          <Field kind="text" label="Container" name="drawn-border" defaultValue="SLLU0004417" />
        </Comparison>
        <Comparison label="applied" value={brand.controlBorder}>
          <Field kind="text" label="Container" name="applied-border" defaultValue="SLLU0004417" />
        </Comparison>
      </div>
    </section>
  );
}

function Comparison({
  label,
  value,
  style,
  children,
}: {
  label: "drawn" | "applied";
  value: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  return (
    <figure className={styles.compareItem} style={style} data-compare={label}>
      <figcaption className={styles.compareLabel}>
        {label} <CodeText>{value}</CodeText>
      </figcaption>
      {children}
    </figure>
  );
}

function ContrastTable() {
  return (
    <section className={styles.block}>
      <Eyebrow>Contrast</Eyebrow>
      <h1 className={styles.display}>Every pair</h1>
      <p className={styles.lede}>Text needs 4.5. A control boundary needs 3. Dividers stay the drawn line color.</p>
      <div className={styles.ratiosWrap}>
        <table className={styles.ratios}>
          <caption className={styles.lede}>Ratio of every recorded pair.</caption>
          <thead>
            <tr>
              <th>Pair</th>
              <th>Sample</th>
              <th>Ratio</th>
              <th>Needs</th>
              <th>Note</th>
            </tr>
          </thead>
          <tbody>
            {pairs.map((pair) => {
              const ratio = contrast(pair.fg, pair.bg);
              const minimum = requiredRatio(pair.kind);
              return (
                <tr key={pair.name}>
                  <td>{pair.name}</td>
                  <td>
                    <span className={styles.swatch} style={{ color: pair.fg, background: pair.bg }}>
                      Sample
                    </span>
                  </td>
                  <td>{formatRatio(ratio)}</td>
                  <td>{minimum === null ? "Shown" : minimum.toFixed(1)}</td>
                  <td>{pair.note}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
