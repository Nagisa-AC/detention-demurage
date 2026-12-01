import { contrast, formatRatio, requiredRatio } from "./contrast";
import { brand, cssVarNames, pairs } from "./tokens";
import type { CSSProperties, ReactNode } from "react";
import { Button } from "./button";
import { Card } from "./card";
import { Chip } from "./chip";
import { CodeText } from "./code-text";
import { Eyebrow } from "./eyebrow";
import { Field } from "./field";
import { Logo } from "./logo";
import { Money } from "./money";
import { Panel } from "./panel";
import { StatusPill } from "./status-pill";
import { Tidemark } from "./tidemark";
import styles from "./styles";
import type { ThemeName } from "./tokens";

const carrierOptions = [
  { value: "sample_line", label: "Sample Line Logistics" },
  { value: "cobalt_line", label: "Cobalt Line" },
] as const;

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
      <p className={styles.lede}>Every simple control, in this theme.</p>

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
    </section>
  );
}
