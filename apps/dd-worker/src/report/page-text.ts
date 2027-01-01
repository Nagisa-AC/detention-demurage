import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AnnotationMode, getDocument, GlobalWorkerOptions, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";

/** One printed character and the box it fills on the page, in the page's own points. */
export type Char = { text: string; x0: number; y0: number; x1: number; y1: number };

/**
 * One printed line, left to right. `text` and `chars` have the same length. A gap between words is one space; a wide
 * gap, as between table columns, is a tab. Neither has a box.
 */
export type PrintedLine = { text: string; chars: (Char | null)[] };

type Matrix = readonly [number, number, number, number, number, number];
type Placed = { char: Char; along: number; end: number; across: number; size: number; turn: number };

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/**
 * The page's printed lines, with each character placed by its own width in the invoice's font. An average width per
 * character would shift a box drawn on a number that shares its line with words.
 */
export async function printedLines(pdf: Uint8Array, pageNumber: number): Promise<PrintedLine[]> {
  useBundledWorker();
  // No image is decoded: only the text is read, and a scanned page can be very large.
  const task = getDocument({ data: pdf.slice(), verbosity: 0, maxImageSize: 1 });
  try {
    const doc = await task.promise;
    const page = await doc.getPage(pageNumber);
    const list = await page.getOperatorList({ annotationMode: AnnotationMode.DISABLE });
    const fontMatrix = (name: string): readonly number[] => {
      const font: unknown = page.commonObjs.has(name) ? page.commonObjs.get(name) : null;
      const matrix = typeof font === "object" && font !== null && "fontMatrix" in font ? font.fontMatrix : null;
      return Array.isArray(matrix) && typeof matrix[0] === "number" ? matrix : [0.001];
    };
    return linesOf(placeChars(list.fnArray, list.argsArray, fontMatrix));
  } finally {
    await task.destroy();
  }
}

function useBundledWorker(): void {
  const beside = new URL("./pdf.worker.mjs", import.meta.url);
  if (existsSync(fileURLToPath(beside))) GlobalWorkerOptions.workerSrc = beside.href;
}

type TextState = { ctm: Matrix; size: number; unit: number; charSpace: number; wordSpace: number; scale: number; leading: number; rise: number };

/** Follows the page's text operators, as a PDF viewer does, and places every character. */
function placeChars(fns: readonly number[], args: readonly unknown[], fontMatrix: (name: string) => readonly number[]): Placed[] {
  const placed: Placed[] = [];
  let state: TextState = { ctm: IDENTITY, size: 0, unit: 0.001, charSpace: 0, wordSpace: 0, scale: 1, leading: 0, rise: 0 };
  const stack: TextState[] = [];
  let text: Matrix = IDENTITY;
  let x = 0;
  let y = 0;
  let lineX = 0;
  let lineY = 0;
  const move = (dx: number, dy: number) => {
    lineX += dx;
    lineY += dy;
    x = lineX;
    y = lineY;
  };
  const setText = (matrix: Matrix) => {
    text = matrix;
    lineX = 0;
    lineY = 0;
    x = 0;
    y = 0;
  };
  const show = (glyphs: unknown) => {
    if (!Array.isArray(glyphs)) return;
    for (const glyph of glyphs as unknown[]) {
      if (typeof glyph === "number") {
        x -= (glyph * state.size * state.scale) / 1000;
        continue;
      }
      if (typeof glyph !== "object" || glyph === null) continue;
      const { width, unicode, isSpace } = glyph as { width?: unknown; unicode?: unknown; isSpace?: unknown };
      const wide = (typeof width === "number" ? width : 0) * state.size * state.unit * state.scale;
      const spacing = (state.charSpace + (isSpace === true ? state.wordSpace : 0)) * state.scale;
      if (typeof unicode === "string" && unicode.trim() !== "" && wide > 0) {
        placed.push(...place(unicode, multiply(state.ctm, text), x, y + state.rise, wide, state.size));
      }
      x += wide + spacing;
    }
  };
  fns.forEach((fn, index) => {
    const given = args[index];
    const list: readonly unknown[] = Array.isArray(given) ? given : [];
    const n = (at: number): number => (typeof list[at] === "number" ? list[at] : 0);
    switch (fn) {
      case OPS.save:
        stack.push(state);
        break;
      case OPS.restore:
      case OPS.paintFormXObjectEnd:
        state = stack.pop() ?? state;
        break;
      case OPS.paintFormXObjectBegin: {
        stack.push(state);
        const matrix = toMatrix(list[0]);
        if (matrix !== null) state = { ...state, ctm: multiply(state.ctm, matrix) };
        break;
      }
      case OPS.transform:
        state = { ...state, ctm: multiply(state.ctm, [n(0), n(1), n(2), n(3), n(4), n(5)]) };
        break;
      case OPS.beginText:
        setText(IDENTITY);
        break;
      case OPS.setTextMatrix:
        setText(toMatrix(list[0]) ?? IDENTITY);
        break;
      case OPS.setFont:
        state = { ...state, size: n(1), unit: Math.abs(fontMatrix(String(list[0]))[0] ?? 0.001) };
        break;
      case OPS.setCharSpacing:
        state = { ...state, charSpace: n(0) };
        break;
      case OPS.setWordSpacing:
        state = { ...state, wordSpace: n(0) };
        break;
      case OPS.setHScale:
        state = { ...state, scale: n(0) / 100 };
        break;
      case OPS.setLeading:
        state = { ...state, leading: n(0) };
        break;
      case OPS.setTextRise:
        state = { ...state, rise: n(0) };
        break;
      case OPS.moveText:
        move(n(0), n(1));
        break;
      case OPS.setLeadingMoveText:
        state = { ...state, leading: -n(1) };
        move(n(0), n(1));
        break;
      case OPS.nextLine:
        move(0, -state.leading);
        break;
      case OPS.showText:
        show(list[0]);
        break;
    }
  });
  return placed;
}

/** One glyph as its characters, sharing its width. Only text printed along or across the page is kept, not slanted text. */
function place(unicode: string, matrix: Matrix, x: number, y: number, width: number, size: number): Placed[] {
  const angle = (Math.atan2(matrix[1], matrix[0]) * 180) / Math.PI;
  const turn = ((Math.round(angle / 90) % 4) + 4) % 4;
  if (Math.abs(angle - Math.round(angle / 90) * 90) > 3) return [];
  const along = turn === 0 ? [1, 0] : turn === 1 ? [0, 1] : turn === 2 ? [-1, 0] : [0, -1];
  const up = [-(along[1] ?? 0), along[0] ?? 0];
  const letters = [...unicode];
  return letters.map((letter, index) => {
    const from = x + (width * index) / letters.length;
    const to = x + (width * (index + 1)) / letters.length;
    const corners = [apply(matrix, from, y - size * 0.2), apply(matrix, to, y - size * 0.2), apply(matrix, from, y + size * 0.8), apply(matrix, to, y + size * 0.8)];
    const xs = corners.map((corner) => corner[0]);
    const ys = corners.map((corner) => corner[1]);
    const start = apply(matrix, from, y);
    const end = apply(matrix, to, y);
    const on = (point: readonly [number, number], axis: readonly number[]) => point[0] * (axis[0] ?? 0) + point[1] * (axis[1] ?? 0);
    return {
      char: { text: letter, x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) },
      along: Math.min(on(start, along), on(end, along)),
      end: Math.max(on(start, along), on(end, along)),
      across: on(start, up),
      size: Math.abs(size) * Math.hypot(matrix[2], matrix[3]),
      turn,
    };
  });
}

function linesOf(placed: readonly Placed[]): PrintedLine[] {
  const rows: Placed[][] = [];
  for (const item of [...placed].sort((left, right) => left.turn - right.turn || right.across - left.across)) {
    const row = rows[rows.length - 1];
    const first = row?.[0];
    if (row !== undefined && first !== undefined && first.turn === item.turn && first.across - item.across < 2) row.push(item);
    else rows.push([item]);
  }
  return rows.map((row) => {
    row.sort((left, right) => left.along - right.along);
    let text = "";
    const chars: (Char | null)[] = [];
    let last: Placed | null = null;
    for (const item of row) {
      // Some invoices print bold text by drawing it twice, a hair apart. It is one character.
      if (last !== null && last.char.text === item.char.text && item.along - last.along < item.size * 0.1) continue;
      const gap = last === null ? 0 : item.along - last.end;
      if (gap > item.size * 0.15) {
        text += gap > item.size * 1.2 ? "\t" : " ";
        chars.push(null);
      }
      // One box for each UTF-16 unit, so positions in `text` and `chars` agree.
      text += item.char.text;
      for (let unit = 0; unit < item.char.text.length; unit += 1) chars.push(item.char);
      last = item;
    }
    return { text, chars };
  });
}

/** `inner` first, then `outer`. */
function multiply(outer: Matrix, inner: Matrix): Matrix {
  return [
    outer[0] * inner[0] + outer[2] * inner[1],
    outer[1] * inner[0] + outer[3] * inner[1],
    outer[0] * inner[2] + outer[2] * inner[3],
    outer[1] * inner[2] + outer[3] * inner[3],
    outer[0] * inner[4] + outer[2] * inner[5] + outer[4],
    outer[1] * inner[4] + outer[3] * inner[5] + outer[5],
  ];
}

function apply(matrix: Matrix, x: number, y: number): readonly [number, number] {
  return [matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5]];
}

function toMatrix(value: unknown): Matrix | null {
  if (!(Array.isArray(value) || ArrayBuffer.isView(value))) return null;
  const [a, b, c, d, e, f] = Array.from(value as ArrayLike<unknown>);
  if (typeof a !== "number" || typeof b !== "number" || typeof c !== "number" || typeof d !== "number" || typeof e !== "number" || typeof f !== "number") return null;
  return [a, b, c, d, e, f];
}
