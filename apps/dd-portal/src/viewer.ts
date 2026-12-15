/** The report viewer's page and zoom rules, kept apart from the drawing so they can be tested. */

/**
 * The page to show for a `?page=` value. Anything that is not a whole number from 1 to the page count is page 1.
 * Before the page count is known, any whole number of 1 or more is kept.
 */
export function parsePage(raw: string | null | undefined, pageCount: number | null): number {
  if (raw === null || raw === undefined || !/^[1-9]\d{0,5}$/.test(raw)) return 1;
  const page = Number(raw);
  if (pageCount !== null && page > pageCount) return 1;
  return page;
}

/** One page back or forward, never past the first or last page. */
export function stepPage(page: number, delta: -1 | 1, pageCount: number): number {
  return Math.min(Math.max(page + delta, 1), Math.max(pageCount, 1));
}

/** The viewer's URL for a page, keeping the path. */
export function pageUrl(pathname: string, page: number): string {
  return `${pathname}?page=${page}`;
}

type KeyLike = {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  target: { tagName?: string; isContentEditable?: boolean } | null;
};

/** Left and right arrow move a page, unless a modifier is held or the key is meant for a text field. */
export function arrowStep(event: KeyLike): -1 | 1 | 0 {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return 0;
  const tag = event.target?.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || event.target?.isContentEditable === true) return 0;
  if (event.key === "ArrowLeft") return -1;
  if (event.key === "ArrowRight") return 1;
  return 0;
}

/** Zoom levels in percent. "fit" is the default: the whole page on desktop, the width on a phone. */
export type Zoom = "fit" | number;
export const ZOOM_STEPS: readonly number[] = [50, 75, 100, 125, 150, 200, 300];

/** The next zoom step in or out from the percent now shown, which after "fit" can fall between steps. */
export function stepZoom(shown: number, direction: -1 | 1): number {
  const first = ZOOM_STEPS[0] ?? 50;
  const last = ZOOM_STEPS[ZOOM_STEPS.length - 1] ?? 300;
  // A step within 5 points of the shown zoom would look like no change, so it is skipped.
  if (direction === 1) return ZOOM_STEPS.find((step) => step > shown + 5) ?? last;
  return [...ZOOM_STEPS].reverse().find((step) => step < shown - 5) ?? first;
}

/**
 * At this width or less, "fit" fits the page's width: the phone layout, where the frame runs edge to edge
 * (globals.css, max-width: 760px). Wider, it fits the whole page under the toolbar.
 */
export const FIT_WIDTH_AT_MOST = 760;
/** A touch screen this short or shorter is a phone on its side, which also fits the width. */
export const SIDEWAYS_PHONE_AT_MOST = 500;
/** Space kept below the page at the bottom of the window. */
const BOTTOM_GAP = 12;

/**
 * Where the page is drawn. `frameTop` is the frame's top in the document (not the window), so the fit is
 * the same wherever the page is scrolled: the page fits in the window under the toolbar when scrolled to the top.
 * `padX` is everything across the frame that is not page: its padding and the page's own side borders.
 * `touch` is true when the main pointer is a finger (pointer: coarse).
 */
export type ViewerBox = {
  viewportWidth: number;
  viewportHeight: number;
  frameTop: number;
  frameWidth: number;
  padX: number;
  padY: number;
  touch: boolean;
};

/** Whether "fit" fits the width: a narrow window, or a phone turned on its side. A mouse never counts as sideways. */
export function fitsWidth(box: Pick<ViewerBox, "viewportWidth" | "viewportHeight" | "touch">): boolean {
  return box.viewportWidth <= FIT_WIDTH_AT_MOST || (box.touch && box.viewportHeight <= SIDEWAYS_PHONE_AT_MOST);
}

/** The drawing scale for a page of `page` points in `box`. */
export function scaleFor(zoom: Zoom, page: { width: number; height: number }, box: ViewerBox): number {
  if (zoom !== "fit") return zoom / 100;
  if (page.width <= 0 || page.height <= 0) return 1;
  const width = Math.max(box.frameWidth - box.padX, 1);
  const byWidth = width / page.width;
  if (fitsWidth(box)) return byWidth;
  // At least a quarter of the window tall, so a very short window still shows a readable page.
  const height = Math.max(box.viewportHeight - box.frameTop - box.padY - BOTTOM_GAP, box.viewportHeight / 4);
  return Math.min(byWidth, height / page.height);
}
