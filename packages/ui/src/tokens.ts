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
  /** Added for the review screen: a lighter lift for stacked panels. */
  shadowSoft: "0 1px 3px rgba(11, 35, 64, 0.08)",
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
  shadowSoft: string;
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
  shadowSoft: brand.shadowSoft,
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
  shadowSoft: "--tm-shadow-soft",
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

/**
 * The portal in dark mode. Not drawn: the Nov 28 screens are light only. Deep navy surfaces,
 * cream ink, and lighter versions of the portal's good, warn and bad colors. The header stays
 * brand navy. Every pair the portal uses is listed in `darkPairs` and held to the same ratios.
 */
export const dark = {
  bg: "#0A1626",
  /** The signed-in page background, behind the cards, as cream is in light. Same as the page. */
  bg2: "#0A1626",
  panel: "#0F2034",
  panel2: "#13263D",
  line: "#2B4361",
  line2: "#1F3550",
  ink2: "#D2DBE6",
  mute: "#A9B6C6",
  dim: "#5F7089",
  dimReadable: "#9DABBD",
  accent: "#3D73A8",
  accentHover: "#4279AF",
  good: "#123A34",
  goodInk: "#9FDACD",
  warn: "#3A2C12",
  warnInk: "#F1C98A",
  bad: "#40201A",
  badInk: "#F4AE9A",
  chip: "#22395A",
  neutralInk: "#CBD5E1",
  eyebrow: "#7FC7BB",
  controlBorder: "#7D90A8",
  info: "#1C3556",
  infoInk: "#CFDDEE",
  free: "#4A6076",
  charged: "#7F98B3",
  shadow: "0 6px 24px rgba(0, 0, 0, 0.45)",
  shadowSoft: "0 1px 3px rgba(0, 0, 0, 0.35)",
} as const;

export const portalDark: ThemeTokens = {
  bg: dark.bg,
  bg2: dark.bg2,
  panel: dark.panel,
  panel2: dark.panel2,
  line: dark.line,
  line2: dark.line2,
  ink: brand.cream,
  ink2: dark.ink2,
  mute: dark.mute,
  dim: dark.dim,
  dimReadable: dark.dimReadable,
  accent: dark.accent,
  accentInk: brand.white,
  good: dark.good,
  goodInk: dark.goodInk,
  warn: dark.warn,
  warnInk: dark.warnInk,
  bad: dark.bad,
  badInk: dark.badInk,
  chip: dark.chip,
  neutralInk: dark.neutralInk,
  eyebrow: dark.eyebrow,
  controlBorder: dark.controlBorder,
  focus: brand.cream,
  focusOnAccent: brand.cream,
  header: brand.navy,
  headerLink: brand.headerLink,
  navy2: dark.accentHover,
  teal: brand.teal,
  blueBg: dark.info,
  info: dark.info,
  infoInk: dark.infoInk,
  carrierInk: dark.infoInk,
  terminalInk: dark.warnInk,
  truckerInk: dark.goodInk,
  free: dark.free,
  charged: dark.charged,
  redBar: brand.redBar,
  shadow: dark.shadow,
  shadowSoft: dark.shadowSoft,
};

const d = portalDark;

/** The dark portal's pairs, held to the same 4.5:1 and 3:1 as `pairs`. */
export const darkPairs: readonly ContrastPair[] = [
  { name: "Dark: ink on page", fg: d.ink, bg: d.bg, kind: "text", note: "" },
  { name: "Dark: ink on panel", fg: d.ink, bg: d.panel, kind: "text", note: "" },
  { name: "Dark: ink on panel 2", fg: d.ink, bg: d.panel2, kind: "text", note: "Table header and row hover." },
  { name: "Dark: ink on section", fg: d.ink, bg: d.bg2, kind: "text", note: "" },
  { name: "Dark: secondary ink on panel", fg: d.ink2, bg: d.panel, kind: "text", note: "" },
  { name: "Dark: secondary ink on panel 2", fg: d.ink2, bg: d.panel2, kind: "text", note: "" },
  { name: "Dark: mute on page", fg: d.mute, bg: d.bg, kind: "text", note: "" },
  { name: "Dark: mute on panel", fg: d.mute, bg: d.panel, kind: "text", note: "" },
  { name: "Dark: mute on panel 2", fg: d.mute, bg: d.panel2, kind: "text", note: "" },
  { name: "Dark: readable dim on panel", fg: d.dimReadable, bg: d.panel, kind: "text", note: "Placeholders and helper text." },
  { name: "Dark: readable dim on page", fg: d.dimReadable, bg: d.bg, kind: "text", note: "" },
  { name: "Dark: readable dim on panel 2", fg: d.dimReadable, bg: d.panel2, kind: "text", note: "" },
  { name: "Dark: good text", fg: d.goodInk, bg: d.good, kind: "text", note: "" },
  { name: "Dark: good text on panel", fg: d.goodInk, bg: d.panel, kind: "text", note: "" },
  { name: "Dark: warn text", fg: d.warnInk, bg: d.warn, kind: "text", note: "" },
  { name: "Dark: bad text", fg: d.badInk, bg: d.bad, kind: "text", note: "" },
  { name: "Dark: bad text on panel", fg: d.badInk, bg: d.panel, kind: "text", note: "Error text and amounts." },
  { name: "Dark: bad text on page", fg: d.badInk, bg: d.bg, kind: "text", note: "" },
  { name: "Dark: bad text on panel 2", fg: d.badInk, bg: d.panel2, kind: "text", note: "An amount on a hovered table row." },
  { name: "Dark: neutral pill text", fg: d.neutralInk, bg: d.chip, kind: "text", note: "" },
  { name: "Dark: ink on chip", fg: d.ink, bg: d.chip, kind: "text", note: "The quiet button on hover." },
  { name: "Dark: eyebrow on page", fg: d.eyebrow, bg: d.bg, kind: "text", note: "" },
  { name: "Dark: eyebrow on panel", fg: d.eyebrow, bg: d.panel, kind: "text", note: "" },
  { name: "Dark: white on accent", fg: d.accentInk, bg: d.accent, kind: "text", note: "Primary button." },
  { name: "Dark: white on accent hover", fg: d.accentInk, bg: d.navy2, kind: "text", note: "Primary button on hover and the active header link." },
  { name: "Dark: header link on navy", fg: d.headerLink, bg: d.header, kind: "text", note: "" },
  { name: "Dark: white on navy", fg: d.accentInk, bg: d.header, kind: "text", note: "The wordmark and name on the header." },
  { name: "Dark: info notice", fg: d.infoInk, bg: d.info, kind: "text", note: "" },
  { name: "Dark: success notice", fg: d.goodInk, bg: d.good, kind: "text", note: "" },
  { name: "Dark: warn notice", fg: d.warnInk, bg: d.warn, kind: "text", note: "" },
  { name: "Dark: error notice", fg: d.badInk, bg: d.bad, kind: "text", note: "" },
  { name: "Dark: white on teal", fg: brand.white, bg: d.teal, kind: "text", note: "A finished step's check mark." },
  { name: "Dark: control border on panel", fg: d.controlBorder, bg: d.panel, kind: "boundary", note: "Inputs, selects, secondary buttons." },
  { name: "Dark: control border on page", fg: d.controlBorder, bg: d.bg, kind: "boundary", note: "" },
  { name: "Dark: control border on panel 2", fg: d.controlBorder, bg: d.panel2, kind: "boundary", note: "" },
  { name: "Dark: control border on info", fg: d.controlBorder, bg: d.info, kind: "boundary", note: "" },
  { name: "Dark: control border on success", fg: d.controlBorder, bg: d.good, kind: "boundary", note: "" },
  { name: "Dark: control border on warn", fg: d.controlBorder, bg: d.warn, kind: "boundary", note: "" },
  { name: "Dark: control border on error", fg: d.controlBorder, bg: d.bad, kind: "boundary", note: "" },
  { name: "Dark: primary button on page", fg: d.accent, bg: d.bg, kind: "boundary", note: "The fill is the boundary." },
  { name: "Dark: primary button on panel", fg: d.accent, bg: d.panel, kind: "boundary", note: "" },
  { name: "Dark: primary hover on page", fg: d.navy2, bg: d.bg, kind: "boundary", note: "" },
  { name: "Dark: primary hover on panel", fg: d.navy2, bg: d.panel, kind: "boundary", note: "" },
  { name: "Dark: focus ring on page", fg: d.focus, bg: d.bg, kind: "boundary", note: "" },
  { name: "Dark: focus ring on panel", fg: d.focus, bg: d.panel, kind: "boundary", note: "" },
  { name: "Dark: focus ring on panel 2", fg: d.focus, bg: d.panel2, kind: "boundary", note: "" },
  { name: "Dark: focus ring on accent", fg: d.focusOnAccent, bg: d.accent, kind: "boundary", note: "Ring drawn inside a primary button." },
  { name: "Dark: focus ring on accent hover", fg: d.focusOnAccent, bg: d.navy2, kind: "boundary", note: "The active header link." },
  { name: "Dark: focus ring on navy", fg: d.focusOnAccent, bg: d.header, kind: "boundary", note: "Header links and sign out." },
  { name: "Dark: theme toggle edge on navy", fg: d.headerLink, bg: d.header, kind: "boundary", note: "The light and dark switch in the header." },
  { name: "Dark: selected underline on panel", fg: d.accent, bg: d.panel, kind: "boundary", note: "Page tabs and the selected segment." },
  { name: "Dark: selected row inset", fg: d.accent, bg: d.panel2, kind: "boundary", note: "" },
  { name: "Dark: divider on panel", fg: d.line, bg: d.panel, kind: "divider", note: "" },
  { name: "Dark: decorative dash on panel", fg: d.dim, bg: d.panel, kind: "decorative", note: "An empty-cell dash and a status dot beside its label." },  { name: "Dark: drop zone edge on page", fg: d.teal, bg: d.bg2, kind: "boundary", note: "The dashed upload area." },
  { name: "Dark: drop zone title", fg: d.ink, bg: d.good, kind: "text", note: "" },
  { name: "Dark: drop zone hint", fg: d.goodInk, bg: d.good, kind: "text", note: "" },
  { name: "Dark: warn amount on panel", fg: d.warnInk, bg: d.panel, kind: "text", note: "The Under dispute amount on P01." },
  { name: "Dark: ink bar on track", fg: d.ink, bg: d.line2, kind: "boundary", note: "A money bar on P01." },
  { name: "Dark: warn bar on track", fg: d.warnInk, bg: d.line2, kind: "boundary", note: "" },
  { name: "Dark: good bar on track", fg: d.goodInk, bg: d.line2, kind: "boundary", note: "" },
];

/** Light portal pairs the reskin adds beyond `pairs`, held to the same ratios. */
export const portalPairs: readonly ContrastPair[] = [
  { name: "Portal bad text on panel 2", fg: portal.badInk, bg: portal.panel2, kind: "text", note: "An amount on a hovered table row." },
  { name: "Theme toggle edge on navy", fg: portal.headerLink, bg: portal.header, kind: "boundary", note: "The light and dark switch in the header." },
  { name: "Portal bad text on cream", fg: portal.badInk, bg: portal.bg2, kind: "text", note: "Signed-in pages sit on cream." },
  { name: "Portal secondary ink on cream", fg: portal.ink2, bg: portal.bg2, kind: "text", note: "" },
  { name: "Header link on navy 2", fg: portal.headerLink, bg: portal.navy2, kind: "text", note: "The sign-in container strip caption." },
  { name: "Control border on cream, portal", fg: portal.controlBorder, bg: portal.bg2, kind: "boundary", note: "The title-row search box." },  { name: "Drop zone edge on cream", fg: portal.teal, bg: portal.bg2, kind: "boundary", note: "The dashed upload area on P12." },
  { name: "Drop zone title", fg: portal.ink, bg: portal.good, kind: "text", note: "" },
  { name: "Drop zone hint", fg: portal.goodInk, bg: portal.good, kind: "text", note: "" },
  { name: "Portal warn amount on white", fg: portal.warnInk, bg: portal.panel, kind: "text", note: "The Under dispute amount on P01." },
  { name: "Portal ink bar on track", fg: portal.ink, bg: portal.line2, kind: "boundary", note: "A money bar on P01. Drawn as navy." },
  { name: "Portal warn bar on track", fg: portal.warnInk, bg: portal.line2, kind: "boundary", note: "Drawn as #A86A12." },
  { name: "Portal good bar on track", fg: portal.goodInk, bg: portal.line2, kind: "boundary", note: "Drawn as #2F7F74." },
];

/**
 * The staff tool in dark mode. Not drawn. The staff tool uses the same dark set as the portal, so
 * `darkPairs` covers it; the pairs the review screen adds are in `staffPairs`.
 */
export const internalDark: ThemeTokens = portalDark;

const di = internalDark;

/** Pairs the staff review screen adds, light and dark, held to the same ratios as `pairs`. */
export const staffPairs: readonly ContrastPair[] = [
  { name: "Staff: invoice badge", fg: internal.carrierInk, bg: internal.blueBg, kind: "text", note: "The initials badge in the review queue." },
  { name: "Staff: check mark on a checked box", fg: internal.accentInk, bg: internal.accent, kind: "boundary", note: "The drawn check in a Checkbox." },
  { name: "Staff: control border on panel 2", fg: internal.controlBorder, bg: internal.panel2, kind: "boundary", note: "Inputs inside a grouped charge line." },
  { name: "Staff: mute on selected row", fg: internal.mute, bg: internal.panel2, kind: "text", note: "The value under a selected field." },
  { name: "Staff: warn pill on panel 2", fg: internal.warnInk, bg: internal.warn, kind: "text", note: "A pill on a selected row keeps its own fill." },
  { name: "Staff: value outline on the page", fg: internal.header, bg: brand.white, kind: "boundary", note: "The outline where a selected value was read. The PDF page is white and the header navy in both themes." },
  { name: "Staff dark: invoice badge", fg: di.carrierInk, bg: di.blueBg, kind: "text", note: "" },
  { name: "Staff dark: check mark on a checked box", fg: di.accentInk, bg: di.accent, kind: "boundary", note: "" },
  { name: "Staff dark: mute on selected row", fg: di.mute, bg: di.panel2, kind: "text", note: "" },
  { name: "Staff dark: ink on selected row", fg: di.ink, bg: di.panel2, kind: "text", note: "" },
  { name: "Staff dark: control border on panel 2", fg: di.controlBorder, bg: di.panel2, kind: "boundary", note: "" },
];

/**
 * The public site (apps/dd-site), drawn in S00 to S06. Light only. Each key becomes `--site-<kebab-key>`.
 * Drawn values are kept where the pair passes; `onNavy` replaces the drawn header-link gray for small
 * text low on the home hero gradient, where the drawn pair falls to about 4.5:1.
 */
export const site = {
  navy: brand.navy,
  navy2: brand.navy2,
  heroEnd: "#1F4B6E",
  cream: brand.cream,
  white: brand.white,
  panel2: brand.panel2,
  line: brand.line,
  line2: brand.line2,
  ink2: brand.navy3,
  mute: brand.mute,
  dim: brand.dim,
  dimReadable: brand.dimReadable,
  onNavy: brand.free,
  onNavyMute: brand.headerLink,
  teal: brand.teal,
  eyebrowTeal: brand.eyebrow,
  checkOnNavy: "#7FD3C4",
  money: brand.portalBadInk,
  statute: "#2B4A8B",
  dropLine: "#9FB8B3",
  dropBg: "#F4FAF8",
  controlBorder: brand.controlBorder,
  free: brand.free,
  charged: brand.charged,
  redBar: brand.redBar,
  /** The Coming soon badge: amber on light backgrounds, translucent white on navy. */
  soon: brand.warn,
  soonInk: brand.warnInk,
  soonOnNavy: "rgba(255, 255, 255, 0.12)",
  soonOnNavyInk: brand.cream,
  /** Protect page alerts and timeline: icon squares, dots and their labels. White glyphs sit on them. */
  alertRed: brand.portalBadInk,
  alertAmber: brand.portalWarnInk,
  alertTeal: brand.teal,
  shadowHero: "0 30px 80px rgba(11, 35, 64, 0.3)",
  shadowCard: "0 20px 60px rgba(11, 35, 64, 0.15)",
} as const;

/** Site pairs, held to the same ratios as `pairs`. */
export const sitePairs: readonly ContrastPair[] = [
  { name: "Site: light text on navy", fg: site.onNavy, bg: site.navy, kind: "text", note: "Hero copy, nav links, the Protect card." },
  { name: "Site: light text at the hero gradient end", fg: site.onNavy, bg: site.heroEnd, kind: "text", note: "The line under the home hero buttons." },
  { name: "Site: header-link gray on navy", fg: site.onNavyMute, bg: site.navy, kind: "text", note: "Footer, hero eyebrows." },
  { name: "Site: header-link gray on navy 2", fg: site.onNavyMute, bg: site.navy2, kind: "text", note: "Hero eyebrow where the gradient lightens." },
  { name: "Site: outline button edge at the hero gradient end", fg: site.onNavyMute, bg: site.heroEnd, kind: "boundary", note: "How it works button." },
  { name: "Site: white on teal button", fg: site.white, bg: site.teal, kind: "text", note: "Get a free sample audit." },
  { name: "Site: navy on cream button", fg: site.navy, bg: site.cream, kind: "text", note: "Free sample audit in the header." },
  { name: "Site: mute on cream", fg: site.mute, bg: site.cream, kind: "text", note: "Eyebrows on cream heroes." },
  { name: "Site: mute on white", fg: site.mute, bg: site.white, kind: "text", note: "" },
  { name: "Site: secondary ink on white", fg: site.ink2, bg: site.white, kind: "text", note: "" },
  { name: "Site: teal eyebrow on white", fg: site.eyebrowTeal, bg: site.white, kind: "text", note: "" },
  { name: "Site: teal on white", fg: site.teal, bg: site.white, kind: "text", note: "Step numbers and check marks." },
  { name: "Site: money on white", fg: site.money, bg: site.white, kind: "text", note: "" },
  { name: "Site: statute on white", fg: site.statute, bg: site.white, kind: "text", note: "Citations on The rules." },
  { name: "Site: check on navy", fg: site.checkOnNavy, bg: site.navy, kind: "text", note: "" },
  { name: "Site: mute in the drop zone", fg: site.mute, bg: site.dropBg, kind: "text", note: "" },
  { name: "Site: readable dim on white", fg: site.dimReadable, bg: site.white, kind: "text", note: "Weekend dates on Book a call." },
  { name: "Site: control border on white", fg: site.controlBorder, bg: site.white, kind: "boundary", note: "Inputs and time buttons." },
  { name: "Site: Coming soon on amber", fg: site.soonInk, bg: site.soon, kind: "text", note: "The badge on white and cream." },
  // 12% white over navy and navy 2, flattened: #283D57 and #324E70.
  { name: "Site: Coming soon on navy", fg: site.soonOnNavyInk, bg: "#283D57", kind: "text", note: "The badge on the Protect card, heroes and the header." },
  { name: "Site: Coming soon on navy 2", fg: site.soonOnNavyInk, bg: "#324E70", kind: "text", note: "Where a navy gradient lightens." },
  { name: "Site: alert red label on white", fg: site.alertRed, bg: site.white, kind: "text", note: "Protect timeline Alert steps." },
  { name: "Site: white on alert red", fg: site.white, bg: site.alertRed, kind: "text", note: "The ! in the alert icon." },
  { name: "Site: alert amber label on white", fg: site.alertAmber, bg: site.white, kind: "text", note: "Protect timeline Evidence step." },
  { name: "Site: white on alert amber", fg: site.white, bg: site.alertAmber, kind: "text", note: "The diamond in the evidence icon." },
  { name: "Site: alert teal label on white", fg: site.alertTeal, bg: site.white, kind: "text", note: "Protect timeline Returned step." },
  { name: "Site: white on alert teal", fg: site.white, bg: site.alertTeal, kind: "text", note: "The check in the picked-up icon." },
  { name: "Site: drop zone edge", fg: site.dropLine, bg: site.dropBg, kind: "decorative", note: "Drawn dashed edge. The control inside is the choose files label." },
];
