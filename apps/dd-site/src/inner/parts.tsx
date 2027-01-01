import { useEffect, useState, type ReactNode } from "react";
import { features, type FeatureId } from "../../features";
import { Chart } from "../home/Chart";
import h from "../home/home.module.css";
import s from "./inner.module.css";

/** Class names, without the ones that do not apply. */
export function cx(...names: (string | false | null | undefined)[]): string {
  return names.filter(Boolean).join(" ");
}

/** Small green capitals above a heading, as on the home page. */
export function Kicker({ children, className }: { children: ReactNode; className?: string | undefined }) {
  return <div className={cx(h.kicker, s.kicker, className)}>{children}</div>;
}

/** The teal button link, as on the home page. */
export function Pill({ href, children }: { href: string; children: ReactNode }) {
  return <a className={cx(h.pill, h.teal, h.lg, s.pill)} href={href}>{children}</a>;
}

/** The cream closing band over the harbor drawing, as on the home page. */
export function Finish({ children }: { children: ReactNode }) {
  return <section className={cx(s.finish, h.closing)}><div className={s.wrap}>{children}</div></section>;
}

/** The navy opening of a reading page: kicker, h1 and one sentence over the sounding lines. */
export function Intro({ kicker, title, children }: { kicker: string; title: string; children: ReactNode }) {
  return (
    <section className={cx(s.intro, s.ink)}>
      <Chart />
      <div className={s.wrap}><Kicker>{kicker}</Kicker><h1>{title}</h1><p>{children}</p></div>
    </section>
  );
}

/** A list of labels and amounts, one per row. */
export function Ledger({ rows, className }: { rows: readonly (readonly [ReactNode, ReactNode])[]; className?: string | undefined }) {
  return (
    <dl className={cx(s.ledger, className)}>
      {rows.map(([label, value], index) => <div key={index}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl>
  );
}

/**
 * False in the built HTML and until script runs. Controls that need script stay hidden until then, and
 * everything they would reveal stays readable.
 */
export function useEnhanced(): boolean {
  const [enhanced, setEnhanced] = useState(false);
  useEffect(() => setEnhanced(true), []);
  return enhanced;
}

/** "<label> · Coming soon" as plain text, for a label inside a feature's block. Once the feature is on, the label alone. */
export function SoonLabel({ feature, children }: { feature: FeatureId; children: ReactNode }) {
  if (features[feature].on) return <span>{children}</span>;
  return <span>{children} · <span data-coming-soon="">Coming soon</span></span>;
}
