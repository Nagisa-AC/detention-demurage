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

/** Zoom levels in percent. "fit" fits the page to the card's width, and is the default. */
export type Zoom = "fit" | number;
export const ZOOM_STEPS: readonly number[] = [50, 75, 100, 125, 150, 200, 300];

/** The next zoom step in or out from the percent now shown. */
export function stepZoom(shown: number, direction: -1 | 1): number {
  const first = ZOOM_STEPS[0] ?? 50;
  const last = ZOOM_STEPS[ZOOM_STEPS.length - 1] ?? 300;
  if (direction === 1) return ZOOM_STEPS.find((step) => step > shown) ?? last;
  return [...ZOOM_STEPS].reverse().find((step) => step < shown) ?? first;
}

/** The drawing scale for a page `pageWidth` points wide, in a frame `frameWidth` pixels wide. */
export function scaleFor(zoom: Zoom, pageWidth: number, frameWidth: number): number {
  if (zoom === "fit") return pageWidth > 0 && frameWidth > 0 ? frameWidth / pageWidth : 1;
  return zoom / 100;
}
