/**
 * The trip on /protect as numbers: where each part of the drawing is at any point of the scroll. No DOM and no
 * memory here, so scrolling back gives exactly the picture scrolling down did. Units are the drawing's own
 * (1440 by 650). `p` runs from 0 to `tripEnd`.
 */

export const tripEnd = 5.4;
/** Where each of the six captions starts, then the end. */
const marks = [0, 0.71, 1.72, 2.55, 3.56, 4.83, tripEnd] as const;

const limit = (value: number) => Math.max(0, Math.min(1, value));
/** 0 before `from`, 1 after `to`, eased between. */
const phase = (p: number, from: number, to: number) => {
  const t = limit((p - from) / (to - from));
  return t * t * (3 - 2 * t);
};

/** The caption shown at `p`: 0 to 5. */
export function tripStep(p: number): number {
  return marks.slice(1, 6).filter((mark) => p >= mark).length;
}

/** How much of each step's bar is filled, 0 to 1. */
export function stepsDone(p: number): number[] {
  return marks.slice(0, 6).map((mark, index) => limit((p - mark) / ((marks[index + 1] ?? tripEnd) - mark)));
}

export type Point = { x: number; y: number };
export type Backdrop = "sun" | "city" | "port" | "birds" | "glitter" | "ripples" | "wake";
export type Frame = {
  ship: Point; load: Point; lift: Point; spreader: Point; land: Point; cords: string;
  truck: string; loadOpacity: number; wakeOpacity: number;
  backdrop: Record<Backdrop, Point>;
  viewBox: string;
  /** Where the container's label points, as a percent of the picture. */
  label: { left: number; top: number };
};

/** The drawing at `p`, for a picture `width` by `height` pixels. */
export function tripFrame(p: number, width: number, height: number): Frame {
  const sailing = phase(p, 0, 0.57);
  const pick = phase(p, 0.55, 0.71);
  const rise = phase(p, 0.71, 0.94);
  const trolley = phase(p, 0.93, 1.38);
  const down = phase(p, 1.38, 1.69);
  const release = phase(p, 1.7, 1.94);
  const terminal = phase(p, 1.98, 3.18);
  const outbound = phase(p, 3.24, 4.37);
  const returning = phase(p, 4.4, 5.13);

  const shift = -168 * (1 - sailing);
  const bob = 1.5 * Math.sin(13 * p) * (1 - sailing);
  const load = { x: 842 + shift + 438 * trolley + 898 * outbound - 687 * returning, y: 344 - 58 * rise + 113 * down + bob };
  const hook = 279 + 65 * pick - 58 * rise + 113 * down - 121 * release;
  const truckX = 1280 + 898 * outbound - 687 * returning;

  // Pull in on the crane, then follow the load along the quay. Narrow pictures show more of the height.
  const [drawn, pull, across] = width < 700 ? [768, 65, 0.5] : width < 921 ? [709, 86, 0.59] : [659, 86, 0.565 + 0.1 * phase(p, 0.02, 0.92) + 0.04 * phase(p, 1.25, 2.08)];
  const zoom = phase(p, 0.3, 1.3) - phase(p, 1.4, 2.3) + terminal * 0.75 - 0.48 * outbound;
  const viewHeight = drawn - pull * zoom;
  const viewWidth = (viewHeight * width) / height;
  const top = 650 - viewHeight;
  const pan = load.x + 51 - across * viewWidth + viewWidth / 2 - 720;
  const behind = (share: number, x = 0, y = 0): Point => ({ x: -pan * share + x, y });

  return {
    ship: { x: shift, y: bob },
    load,
    lift: { x: 842 + 438 * trolley - 176 * phase(p, 1.95, 2.8), y: 0 },
    spreader: { x: 0, y: hook },
    land: { x: -pan, y: 0 },
    cords: `M27 260L4 ${hook}M74 260L99 ${hook}M42 260L4 ${hook}M60 260L99 ${hook}`,
    // The truck turns around out of sight, between leaving with the full container and bringing it back empty.
    truck: p < 4.4 ? `translate(${truckX} 399)` : `translate(${truckX + 102} 399) scale(-1 1)`,
    loadOpacity: 1 - phase(p, 4.27, 4.36) + phase(p, 4.4, 4.49),
    wakeOpacity: 0.65 * (1 - sailing),
    backdrop: {
      sun: behind(0.09),
      city: behind(0.24),
      port: behind(0.46),
      birds: behind(0.14, -38 * p, -11 * p),
      glitter: behind(0.09),
      ripples: behind(0.62, 26 * Math.sin(p * 3)),
      wake: behind(1, shift),
    },
    viewBox: [720 - viewWidth / 2, top, viewWidth, viewHeight].join(" "),
    label: { left: across * 100, top: ((load.y + 16 - top) / viewHeight) * 100 },
  };
}

/** The moving version needs a screen this size, and a reader who has not asked for less motion. */
export function canTravel(width: number, screenHeight: number, reducedMotion: boolean): boolean {
  return !reducedMotion && screenHeight >= 548 && width >= 300;
}
