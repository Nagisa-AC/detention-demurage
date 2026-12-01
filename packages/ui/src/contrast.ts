import type { PairKind } from "./tokens";

function channel(value: number): number {
  const unit = value / 255;
  return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
}

export function contrast(foreground: string, background: string): number {
  const lighter = Math.max(luminance(foreground), luminance(background));
  const darker = Math.min(luminance(foreground), luminance(background));
  return (lighter + 0.05) / (darker + 0.05);
}

export function requiredRatio(kind: PairKind): number | null {
  if (kind === "text") return 4.5;
  if (kind === "boundary") return 3;
  return null;
}

export function formatRatio(value: number): string {
  return value.toFixed(2);
}

function luminance(hex: string): number {
  const body = hex.slice(1);
  const red = channel(Number.parseInt(body.slice(0, 2), 16));
  const green = channel(Number.parseInt(body.slice(2, 4), 16));
  const blue = channel(Number.parseInt(body.slice(4, 6), 16));
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}
