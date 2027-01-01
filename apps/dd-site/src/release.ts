/**
 * The production check on the built pages: no feature that is off may look available.
 *
 * Only type imports here, so check-release.mjs can load this file with Node's type stripping.
 */
import type { Feature } from "../features";

export type BuiltPage = { route: string; html: string };

const voidTags = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const actionTags = /<(form|button|input|select|textarea)[\s>]/i;

/** The end index (exclusive) of the element whose start tag begins at `start`. */
function elementEnd(html: string, start: number): number {
  const name = /^<([a-zA-Z0-9]+)/.exec(html.slice(start))?.[1]?.toLowerCase();
  if (!name) throw new Error(`No element at ${start}`);
  const openEnd = html.indexOf(">", start) + 1;
  if (voidTags.has(name) || html[openEnd - 2] === "/") return openEnd;
  const tags = new RegExp(`<(/?)${name}(?=[\\s>/])[^>]*>`, "gi");
  tags.lastIndex = openEnd;
  let depth = 1;
  for (let match = tags.exec(html); match; match = tags.exec(html)) {
    depth += match[1] === "/" ? -1 : 1;
    if (depth === 0) return match.index + match[0].length;
  }
  throw new Error(`Unclosed <${name}> at ${start}`);
}

/** Every block marked `data-feature="<id>"`, outermost first, with its start and end. */
function blocks(html: string): { id: string; start: number; end: number }[] {
  const found: { id: string; start: number; end: number }[] = [];
  const marks = /<[a-zA-Z0-9]+\s[^>]*data-feature="([^"]+)"[^>]*>/g;
  for (let match = marks.exec(html); match; match = marks.exec(html)) {
    found.push({ id: match[1] ?? "", start: match.index, end: elementEnd(html, match.index) });
  }
  return found;
}

function decode(value: string): string {
  return value.replaceAll("&amp;", "&").replaceAll("&quot;", '"').replaceAll("&#x27;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">");
}

function attributeValues(html: string, name: string): string[] {
  return [...html.matchAll(new RegExp(`\\s${name}="([^"]*)"`, "g"))].map((match) => decode(match[1] ?? ""));
}

/** Visible text: no head, title, scripts, styles or tags. */
function visibleText(html: string): string {
  return decode(
    html
      .replace(/<head[\s>][\s\S]*?<\/head>/gi, " ")
      .replace(/<(script|style|title)[\s>][\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  ).replace(/\s+/g, " ");
}

/**
 * Features that are on, and named on the site, that the check would not notice if they were switched off. Run
 * on the built pages, so the check is proven against the wording that actually ships. Empty means none.
 */
export function blindSpots(pages: BuiltPage[], features: Record<string, Feature>, bookCallUrl: string): string[] {
  const missed: string[] = [];
  for (const [id, entry] of Object.entries(features)) {
    if (!entry.on || entry.mentions.length === 0) continue;
    const off = { ...features, [id]: { ...entry, on: false } };
    const before = new Set(availabilityProblems(pages, features, bookCallUrl));
    if (!availabilityProblems(pages, off, bookCallUrl).some((problem) => !before.has(problem))) missed.push(`${id} is on and named on the site, but the check would not catch it if it were switched off.`);
  }
  return missed;
}

/**
 * Why the built site would show an off feature as available. Empty means it may ship.
 * `bookCallUrl` is the early-access link, allowed inside a badged block.
 */
export function availabilityProblems(pages: BuiltPage[], features: Record<string, Feature>, bookCallUrl: string): string[] {
  const problems: string[] = [];
  const off = new Map(Object.entries(features).filter(([, entry]) => !entry.on));
  for (const { route, html } of pages) {
    const all = blocks(html);
    for (const block of all) {
      const entry = features[block.id];
      if (!entry) {
        problems.push(`${route}: data-feature="${block.id}" is not in features.ts.`);
        continue;
      }
      if (entry.on) continue;
      const inner = html.slice(block.start, block.end);
      if (!inner.includes("data-coming-soon")) problems.push(`${route}: ${block.id} is shown without a Coming soon badge.`);
      if (actionTags.test(inner)) problems.push(`${route}: ${block.id} has a form or button, so it looks available.`);
      for (const href of attributeValues(inner, "href")) {
        if (href !== bookCallUrl && !entry.readMore.includes(href)) problems.push(`${route}: ${block.id} links to ${href}, so it looks available.`);
      }
    }
    for (const [id, entry] of off) {
      if (!entry.placeholder.startsWith("/")) continue;
      const targets = [...attributeValues(html, "href"), ...attributeValues(html, "action")];
      if (targets.includes(entry.placeholder)) problems.push(`${route}: a link or form goes to ${id}'s placeholder ${entry.placeholder}, so it looks available.`);
    }
    // Names of off features, outside every badged block of an off feature.
    let outside = "";
    let from = 0;
    for (const block of all.filter((item) => off.has(item.id) && html.slice(item.start, item.end).includes("data-coming-soon"))) {
      if (block.start < from) continue; // nested inside a block already left out
      outside += `${html.slice(from, block.start)} `;
      from = block.end;
    }
    const text = visibleText(outside + html.slice(from));
    for (const [id, entry] of off) {
      const checked = (entry.allowed ?? []).filter((item) => item.route === route).reduce((rest, item) => rest.replace(item.text, " "), text);
      for (const mention of entry.mentions) {
        const found = mention.exec(checked);
        if (found) problems.push(`${route}: "${found[0]}" (${id}) appears without a Coming soon badge.`);
      }
    }
  }
  return problems;
}
