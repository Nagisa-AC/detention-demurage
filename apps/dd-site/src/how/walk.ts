/** Where the reader is on /how-it-works, worked out from the page's own scroll position. No DOM here. */

export type Box = { top: number; height: number };

const clamp = (value: number) => Math.max(0, Math.min(1, value));

/** How far down the space under the rail a stage's top must be to count as the current one. */
const line = 0.46;

/** The area under the rail, and the line a stage crosses to become the current one. */
function area(rail: number, screen: number): { span: number; mid: number } {
  const span = Math.max(1, screen - rail);
  return { span, mid: rail + span * line };
}

/** The last stage whose top has passed the line; the first one before that. */
export function currentStage(boxes: readonly Box[], rail: number, screen: number): number {
  const { mid } = area(rail, screen);
  return Math.max(0, boxes.filter((box) => box.top <= mid).length - 1);
}

/** How much of a step's underline is drawn, from a short start to the full width. */
export function stepPortion(box: Box, rail: number, screen: number): number {
  const { mid } = area(rail, screen);
  return 0.18 + 0.82 * clamp((mid - box.top) / box.height);
}

/** The document's drift in pixels, its opacity, and how much of the highlighter is drawn (percent). */
export function stageMotion(box: Box, rail: number, screen: number): { lift: number; solid: number; marker: number } {
  const { span } = area(rail, screen);
  const distance = (box.top + box.height * 0.5 - rail - span * 0.5) / span;
  return { lift: -distance * 54, solid: 1 - clamp((Math.abs(distance) - 0.22) * 1.5) * 0.72, marker: 100 * clamp((0.54 - distance) * 3.4) };
}
