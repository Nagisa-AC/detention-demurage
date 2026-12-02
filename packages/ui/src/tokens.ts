/**
 * Every color in the kit. Components read CSS variables generated from these
 * objects. Drawn values are the November 28 reference. Applied values are the
 * ones that meet WCAG AA.
 */
export const brand = {
  navy: "#0B2340",
  navy2: "#16365C",
  navy3: "#24405F",
  cream: "#F4EFE6",
  white: "#FFFFFF",
  teal: "#2F7F74",
  headerLink: "#8FA6BF",
  line: "#DDD5C6",
  line2: "#ECE5D8",
  panel2: "#FAF7F1",
  mute: "#5B6B7F",
  dim: "#93A0B0",
  dimReadable: "#5F6E82",
  good: "#E4F0EE",
  goodInk: "#1F5F56",
  warn: "#FBF1DE",
  warnInk: "#8A5A0B",
  bad: "#FBEDE8",
  badInk: "#9A3A26",
  chip: "#ECE5D8",
  neutralInk: "#59687C",
  eyebrow: "#2D796E",
  portalGoodInk: "#2C776D",
  portalWarnInk: "#9B6211",
  portalBadInk: "#B8472F",
  drawnAmber: "#A86A12",
  redBar: "#C8553D",
  blueBg: "#E8EEF4",
  free: "#C9D3DD",
  charged: "#7F98B3",
  controlBorder: "#75869B",
  shadow: "0 6px 24px rgba(11, 35, 64, 0.15)",
} as const;

export type ThemeName = "internal" | "portal";

export type ThemeTokens = {
  bg: string;
  bg2: string;
  panel: string;
  panel2: string;
  line: string;
  line2: string;
  ink: string;
  ink2: string;
  mute: string;
  dim: string;
  dimReadable: string;
  accent: string;
  accentInk: string;
  good: string;
  goodInk: string;
  warn: string;
  warnInk: string;
  bad: string;
  badInk: string;
  chip: string;
  neutralInk: string;
  eyebrow: string;
  controlBorder: string;
  focus: string;
  focusOnAccent: string;
  header: string;
  headerLink: string;
  navy2: string;
  teal: string;
  blueBg: string;
  info: string;
  infoInk: string;
  carrierInk: string;
  terminalInk: string;
  truckerInk: string;
  free: string;
  charged: string;
  redBar: string;
  shadow: string;
};

const shared = {
  panel: brand.white,
  panel2: brand.panel2,
  line: brand.line,
  line2: brand.line2,
  ink: brand.navy,
  ink2: brand.navy3,
  mute: brand.mute,
  dim: brand.dim,
  dimReadable: brand.dimReadable,
  accent: brand.navy,
  accentInk: brand.white,
  good: brand.good,
  warn: brand.warn,
  bad: brand.bad,
  chip: brand.chip,
  neutralInk: brand.neutralInk,
  eyebrow: brand.eyebrow,
  controlBorder: brand.controlBorder,
  focus: brand.navy,
  focusOnAccent: brand.cream,
  header: brand.navy,
  headerLink: brand.headerLink,
  navy2: brand.navy2,
  teal: brand.teal,
  blueBg: brand.blueBg,
  info: brand.blueBg,
  infoInk: brand.navy3,
  carrierInk: brand.navy3,
  terminalInk: brand.warnInk,
  truckerInk: brand.goodInk,
  free: brand.free,
  charged: brand.charged,
  redBar: brand.redBar,
  shadow: brand.shadow,
} as const;

export const themes: Record<ThemeName, ThemeTokens> = {
  internal: {
    ...shared,
    bg: brand.cream,
    bg2: brand.cream,
    goodInk: brand.goodInk,
    warnInk: brand.warnInk,
    badInk: brand.badInk,
  },
  portal: {
    ...shared,
    bg: brand.white,
    bg2: brand.cream,
    goodInk: brand.portalGoodInk,
    warnInk: brand.portalWarnInk,
    badInk: brand.portalBadInk,
  },
};

export const cssVarNames: Record<keyof ThemeTokens, `--tm-${string}`> = {
  bg: "--tm-bg",
  bg2: "--tm-bg-2",
  panel: "--tm-panel",
  panel2: "--tm-panel-2",
  line: "--tm-line",
  line2: "--tm-line-2",
  ink: "--tm-ink",
  ink2: "--tm-ink-2",
  mute: "--tm-mute",
  dim: "--tm-dim",
  dimReadable: "--tm-dim-readable",
  accent: "--tm-accent",
  accentInk: "--tm-accent-ink",
  good: "--tm-good",
  goodInk: "--tm-good-ink",
  warn: "--tm-warn",
  warnInk: "--tm-warn-ink",
  bad: "--tm-bad",
  badInk: "--tm-bad-ink",
  chip: "--tm-chip",
  neutralInk: "--tm-neutral-ink",
  eyebrow: "--tm-eyebrow",
  controlBorder: "--tm-control-border",
  focus: "--tm-focus",
  focusOnAccent: "--tm-focus-on-accent",
  header: "--tm-header",
  headerLink: "--tm-header-link",
  navy2: "--tm-navy-2",
  teal: "--tm-teal",
  blueBg: "--tm-blue-bg",
  info: "--tm-info",
  infoInk: "--tm-info-ink",
  carrierInk: "--tm-carrier-ink",
  terminalInk: "--tm-terminal-ink",
  truckerInk: "--tm-trucker-ink",
  free: "--tm-free",
  charged: "--tm-charged",
  redBar: "--tm-red-bar",
  shadow: "--tm-shadow",
};

export type PairKind = "text" | "boundary" | "divider" | "decorative" | "measured";

export type ContrastPair = {
  name: string;
  fg: string;
  bg: string;
  kind: PairKind;
  note: string;
};

const internal = themes.internal;
const portal = themes.portal;

/** Text pairs must clear 4.5:1. Control boundaries must clear 3:1. */
export const pairs: readonly ContrastPair[] = [
  { name: "Ink on cream", fg: internal.ink, bg: internal.bg, kind: "text", note: "" },
  { name: "Ink on white", fg: internal.ink, bg: internal.panel, kind: "text", note: "" },
  { name: "Ink on panel 2", fg: internal.ink, bg: internal.panel2, kind: "text", note: "" },
  { name: "Secondary ink on white", fg: internal.ink2, bg: internal.panel, kind: "text", note: "" },
  { name: "Secondary ink on cream", fg: internal.ink2, bg: internal.bg, kind: "text", note: "" },
  { name: "Mute on cream", fg: internal.mute, bg: internal.bg, kind: "text", note: "" },
  { name: "Mute on white", fg: internal.mute, bg: internal.panel, kind: "text", note: "" },
  { name: "Mute on panel 2", fg: internal.mute, bg: internal.panel2, kind: "text", note: "" },
  { name: "Internal good text", fg: internal.goodInk, bg: internal.good, kind: "text", note: "Drawn as, already passing." },
  { name: "Internal good text on cream", fg: internal.goodInk, bg: internal.bg, kind: "text", note: "Headline money on the internal page." },
  { name: "Internal good text on white", fg: internal.goodInk, bg: internal.panel, kind: "text", note: "" },
  { name: "Portal good text", fg: portal.goodInk, bg: portal.good, kind: "text", note: "Applied. Drawn as #2F7F74." },
  { name: "Portal good text on white", fg: portal.goodInk, bg: portal.bg, kind: "text", note: "Headline money on the portal page." },
  { name: "Internal warn text", fg: internal.warnInk, bg: internal.warn, kind: "text", note: "Drawn as, already passing." },
  { name: "Portal warn text", fg: portal.warnInk, bg: portal.warn, kind: "text", note: "Applied. Drawn as #A86A12." },
  { name: "Internal bad text", fg: internal.badInk, bg: internal.bad, kind: "text", note: "Destructive button and the internal bad pill." },
  { name: "Internal bad text on white", fg: internal.badInk, bg: internal.panel, kind: "text", note: "Error text and headline money." },
  { name: "Internal bad text on cream", fg: internal.badInk, bg: internal.bg, kind: "text", note: "" },
  { name: "Portal bad text", fg: portal.badInk, bg: portal.bad, kind: "text", note: "Drawn as, already passing." },
  { name: "Portal bad text on white", fg: portal.badInk, bg: portal.bg, kind: "text", note: "" },
  { name: "Neutral pill text", fg: internal.neutralInk, bg: internal.chip, kind: "text", note: "Applied. Drawn as #5B6B7F." },
  { name: "Eyebrow on cream", fg: internal.eyebrow, bg: internal.bg, kind: "text", note: "Applied. Drawn as #2F7F74." },
  { name: "Eyebrow on white", fg: portal.eyebrow, bg: portal.bg, kind: "text", note: "" },
  { name: "Eyebrow on panel 2", fg: internal.eyebrow, bg: internal.panel2, kind: "text", note: "" },
  { name: "Readable dim on white", fg: internal.dimReadable, bg: internal.panel, kind: "text", note: "Placeholders and helper text. Applied. Drawn as #93A0B0." },
  { name: "Readable dim on cream", fg: internal.dimReadable, bg: internal.bg, kind: "text", note: "" },
  { name: "Readable dim on panel 2", fg: internal.dimReadable, bg: internal.panel2, kind: "text", note: "" },
  { name: "White on navy", fg: internal.accentInk, bg: internal.accent, kind: "text", note: "Primary button and the wordmark on the header." },
  { name: "Header link on navy", fg: internal.headerLink, bg: internal.header, kind: "text", note: "" },
  { name: "White on teal", fg: brand.white, bg: brand.teal, kind: "text", note: "Premium chip. Teal is the drawn brand teal." },
  { name: "Carrier chip", fg: internal.carrierInk, bg: internal.blueBg, kind: "text", note: "" },
  { name: "Terminal chip", fg: internal.terminalInk, bg: internal.warn, kind: "text", note: "" },
  { name: "Trucker chip", fg: internal.truckerInk, bg: internal.good, kind: "text", note: "" },
  { name: "Control border on white", fg: brand.controlBorder, bg: brand.white, kind: "boundary", note: "Inputs, selects, checkboxes, secondary buttons." },
  { name: "Control border on cream", fg: brand.controlBorder, bg: brand.cream, kind: "boundary", note: "" },
  { name: "Control border on panel 2", fg: brand.controlBorder, bg: brand.panel2, kind: "boundary", note: "" },
  { name: "Primary button on cream", fg: brand.navy, bg: brand.cream, kind: "boundary", note: "The navy fill is the boundary." },
  { name: "Primary button on white", fg: brand.navy, bg: brand.white, kind: "boundary", note: "" },
  { name: "Focus ring on navy", fg: brand.cream, bg: brand.navy, kind: "boundary", note: "Cream ring drawn inside a primary button." },
  { name: "Focus ring on cream", fg: brand.navy, bg: brand.cream, kind: "boundary", note: "Navy ring on the internal page." },
  { name: "Focus ring on white", fg: brand.navy, bg: brand.white, kind: "boundary", note: "Navy ring on the portal page and on fields." },
  { name: "Focus ring on panel 2", fg: brand.navy, bg: brand.panel2, kind: "boundary", note: "" },
  // Part 2: header, tabs, table, notices, and hover states.
  { name: "White on navy 2", fg: brand.white, bg: brand.navy2, kind: "text", note: "Active header link and the primary button on hover." },
  { name: "Secondary ink on panel 2", fg: internal.ink2, bg: internal.panel2, kind: "text", note: "A segment on hover." },
  { name: "Ink on chip", fg: internal.ink, bg: internal.chip, kind: "text", note: "The quiet button on hover. Not drawn." },
  { name: "Internal info notice", fg: internal.infoInk, bg: internal.info, kind: "text", note: "" },
  { name: "Internal success notice", fg: internal.goodInk, bg: internal.good, kind: "text", note: "" },
  { name: "Internal warn notice", fg: internal.warnInk, bg: internal.warn, kind: "text", note: "" },
  { name: "Internal error notice", fg: internal.badInk, bg: internal.bad, kind: "text", note: "" },
  { name: "Portal info notice", fg: portal.infoInk, bg: portal.info, kind: "text", note: "" },
  { name: "Portal success notice", fg: portal.goodInk, bg: portal.good, kind: "text", note: "" },
  { name: "Portal warn notice", fg: portal.warnInk, bg: portal.warn, kind: "text", note: "" },
  { name: "Portal error notice", fg: portal.badInk, bg: portal.bad, kind: "text", note: "" },
  { name: "Focus ring on navy 2", fg: brand.cream, bg: brand.navy2, kind: "boundary", note: "The active header link." },
  { name: "Primary hover on cream", fg: brand.navy2, bg: brand.cream, kind: "boundary", note: "Not drawn. One step lighter navy." },
  { name: "Primary hover on white", fg: brand.navy2, bg: brand.white, kind: "boundary", note: "" },
  { name: "Destructive hover edge on cream", fg: internal.badInk, bg: brand.cream, kind: "boundary", note: "Not drawn. The edge takes the bad text color." },
  { name: "Destructive hover edge on white", fg: internal.badInk, bg: brand.white, kind: "boundary", note: "" },
  { name: "Control border on info", fg: brand.controlBorder, bg: brand.blueBg, kind: "boundary", note: "A notice action button." },
  { name: "Control border on success", fg: brand.controlBorder, bg: brand.good, kind: "boundary", note: "" },
  { name: "Control border on warn", fg: brand.controlBorder, bg: brand.warn, kind: "boundary", note: "" },
  { name: "Control border on error", fg: brand.controlBorder, bg: brand.bad, kind: "boundary", note: "" },
  { name: "Selected row inset", fg: brand.navy, bg: brand.panel2, kind: "boundary", note: "Navy inset on the selected row." },
  { name: "Selected tab underline on cream", fg: brand.navy, bg: brand.cream, kind: "boundary", note: "Page tabs and the selected segment." },
  { name: "Selected tab underline on white", fg: brand.navy, bg: brand.white, kind: "boundary", note: "" },
  { name: "Divider on white", fg: brand.line, bg: brand.white, kind: "divider", note: "Kept as drawn for cards, panels, and dividers." },
  { name: "Divider on cream", fg: brand.line, bg: brand.cream, kind: "divider", note: "" },
  { name: "Divider on panel 2", fg: brand.line, bg: brand.panel2, kind: "divider", note: "" },
  { name: "Decorative dash on white", fg: brand.dim, bg: brand.white, kind: "decorative", note: "An empty-cell dash. Drawn dim stays." },
  { name: "Decorative dash on cream", fg: brand.dim, bg: brand.cream, kind: "decorative", note: "" },
  { name: "Portal warn text on cream", fg: brand.portalWarnInk, bg: brand.cream, kind: "measured", note: "Not used. Warn text sits on the warn background." },
];
