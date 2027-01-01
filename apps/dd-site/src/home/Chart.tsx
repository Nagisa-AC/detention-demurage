import s from "./home.module.css";

/** Fine sounding lines, loosely spaced around a shallow bank. Decoration behind the walkthrough card, pricing and the inner pages' navy bands. */
const lines = Array.from({ length: 31 }, (_, index) => {
  const h = index * 12;
  return `M -90 ${75 + h} C 190 ${290 + h}, 480 ${-190 + h * 1.2}, 710 ${55 + h * 0.75} S 1230 ${185 + h}, 1600 ${-230 + h * 1.5}`;
});

export function Chart() {
  return (
    <svg className={s.chart} viewBox="0 0 1440 520" preserveAspectRatio="xMidYMid slice" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth=".9">
      {lines.map((d) => <path key={d} d={d} />)}
    </svg>
  );
}
