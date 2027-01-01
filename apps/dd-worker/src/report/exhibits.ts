import { degrees, PDFDocument, StandardFonts, rgb, type PDFEmbeddedPage, type PDFFont } from "pdf-lib";
import { certainCharges, findOnPage, type Match } from "./find.js";
import type { ExhibitClip, ReportBuild } from "./model.js";
import { printedLines, type PrintedLine } from "./page-text.js";
import { missingFileCaption, missingPageNote, type Needle } from "./wording.js";

const ink = rgb(26 / 255, 26 / 255, 23 / 255);
const mute = rgb(102 / 255, 101 / 255, 94 / 255);
const line = rgb(225 / 255, 223 / 255, 215 / 255);
const panel = rgb(247 / 255, 246 / 255, 242 / 255);
const blue = rgb(42 / 255, 76 / 255, 142 / 255);
const blueFill = rgb(42 / 255, 76 / 255, 142 / 255);

const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;
const MARGIN_X = 61;
const MARGIN_TOP = 58;
const MARGIN_BOTTOM = 56;
/** What drawHead takes from the top of a page. */
const HEAD_HEIGHT = 24;

type Hit = { x: number; y: number; w: number; h: number };

/** The part of an invoice page to show. `whole` when it is the whole page. */
export type Clip = {
  page: number;
  whole: boolean;
  left: number;
  bottom: number;
  right: number;
  top: number;
  /** Clockwise turn a viewer gives the page: 0, 90, 180 or 270. */
  turn: number;
  boxes: Hit[];
};

const CLIP_MARGIN = 8;

type PageRead = { lines: PrintedLine[]; left: number; bottom: number; right: number; top: number; turn: number };

/** The part of the page around the cited figures, or the whole page. Null when the page can't be shown. */
export async function clipInvoicePage(
  pdf: Uint8Array,
  pageNumber: number,
  needles: readonly Needle[],
  required: ExhibitClip["required"] = [],
  rates: readonly string[] = [],
): Promise<Clip | null> {
  const page = await readPage(pdf, pageNumber);
  return page === null ? null : clipOf(page, pageNumber, needles, required, rates, []);
}

/** One-page PDF of the clip, with the blue outline, for tests. */
export async function renderClip(pdf: Uint8Array, pageNumber: number, needles: readonly Needle[]): Promise<Uint8Array | null> {
  const clip = await clipInvoicePage(pdf, pageNumber, needles);
  if (clip === null) return null;
  const out = await PDFDocument.create();
  const embedded = await embedClip(out, pdf, clip);
  const page = out.addPage([clip.right - clip.left + 16, clip.top - clip.bottom + 16]);
  page.drawPage(embedded, { x: 8, y: 8 });
  return out.save({ useObjectStreams: false, updateFieldAppearances: false });
}

/** The exhibit's pictures, in order. A page that is not in the file, or a file that can't be opened, has none. */
async function picturesOf(pdf: PDFDocument, sources: readonly ExhibitClip[]): Promise<{ page: PDFEmbeddedPage; clip: Clip }[]> {
  const pages: (PageRead | null)[] = [];
  for (const source of sources) pages.push(await readPage(source.pdf, source.page));
  const pictures: { page: PDFEmbeddedPage; clip: Clip }[] = [];
  for (const [index, source] of sources.entries()) {
    const page = pages[index];
    if (page === undefined || page === null) continue;
    const others = sources.flatMap((other, at) => (at !== index && other.invoiceId === source.invoiceId ? [pages[at]?.lines ?? []] : []));
    const clip = clipOf(page, source.page, source.needles, source.required, source.rates, others);
    pictures.push({ page: await embedClip(pdf, source.pdf, clip), clip });
  }
  return pictures;
}

export async function renderExhibits(model: Pick<ReportBuild, "exhibits" | "exhibitIntro" | "firmName" | "customerName" | "reportNumber">): Promise<Uint8Array | null> {
  if (model.exhibits.length === 0) return null;
  const pdf = await PDFDocument.create();
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const semi = bold;
  const mono = await pdf.embedFont(StandardFonts.Courier);
  let page = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  let cursor = PAGE_HEIGHT - MARGIN_TOP;
  const drawHead = () => {
    const firm = model.firmName.toUpperCase();
    page.drawText(firm, { x: MARGIN_X, y: cursor, size: 9, font: bold, color: ink });
    const meta = `${model.customerName} · ${model.reportNumber}`;
    const metaWidth = mono.widthOfTextAtSize(meta, 7.5);
    page.drawText(meta, { x: PAGE_WIDTH - MARGIN_X - metaWidth, y: cursor, size: 7.5, font: mono, color: mute });
    cursor -= 8;
    page.drawLine({ start: { x: MARGIN_X, y: cursor }, end: { x: PAGE_WIDTH - MARGIN_X, y: cursor }, thickness: 0.75, color: line });
    cursor -= 16;
  };
  drawHead();
  page.drawText("Exhibits", { x: MARGIN_X, y: cursor, size: 11.5, font: semi, color: ink });
  cursor -= 14;
  const introLines = wrap(model.exhibitIntro, regular, 8, PAGE_WIDTH - MARGIN_X * 2);
  for (const intro of introLines) {
    page.drawText(intro, { x: MARGIN_X, y: cursor, size: 8, font: regular, color: mute });
    cursor -= 11;
  }
  cursor -= 6;

  const contentWidth = PAGE_WIDTH - MARGIN_X * 2;
  const imageWidth = contentWidth - 20;
  let first = true;
  for (const exhibit of model.exhibits) {
    const pictures = await picturesOf(pdf, exhibit.clips);
    const captionText = pictures.length === 0
      ? missingFileCaption()
      : pictures.length < exhibit.clips.length ? `${exhibit.caption} ${missingPageNote()}` : exhibit.caption;
    // Invoice numbers with a company name wrap too, so they never run under the caption.
    const whoLines = wrap(drawable(exhibit.who, mono), mono, 8, 190);
    const whoWidth = Math.max(...whoLines.map((who) => mono.widthOfTextAtSize(who, 8)));
    const captionWidth = Math.max(120, contentWidth - 96 - whoWidth);
    const captionLines = wrap(drawable(captionText, regular), regular, 8, captionWidth);
    const headerH = Math.max(26, 8 + Math.max(captionLines.length, whoLines.length) * 11 + 8);
    // A picture is never taller than the space a page has for it. The first exhibit shares its page with the heading.
    const room = (first ? cursor : PAGE_HEIGHT - MARGIN_TOP - HEAD_HEIGHT) - headerH - 20 - MARGIN_BOTTOM;
    first = false;
    const clips = pictures.map(({ page: picture, clip }) => {
      const sideways = clip.turn === 90 || clip.turn === 270;
      const wide = sideways ? clip.top - clip.bottom : clip.right - clip.left;
      const tall = sideways ? clip.right - clip.left : clip.top - clip.bottom;
      const scale = Math.min(imageWidth / wide, room / tall);
      return { page: picture, scale, turn: clip.turn, width: wide * scale, height: tall * scale };
    });
    const freshPage = () => {
      page = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
      cursor = PAGE_HEIGHT - MARGIN_TOP;
      drawHead();
    };
    const paintHeader = () => {
      page.drawRectangle({
        x: MARGIN_X,
        y: cursor - headerH,
        width: contentWidth,
        height: headerH,
        color: panel,
        borderColor: line,
        borderWidth: 0.75,
      });
      const headerTextY = cursor - 16;
      page.drawText(`EXHIBIT ${exhibit.letter}`, { x: MARGIN_X + 8, y: headerTextY, size: 7, font: mono, color: mute });
      whoLines.forEach((who, index) => page.drawText(who, { x: MARGIN_X + 78, y: headerTextY - index * 11, size: 8, font: mono, color: ink }));
      let captionY = headerTextY;
      for (const caption of captionLines) {
        page.drawText(caption, { x: MARGIN_X + 86 + whoWidth, y: captionY, size: 8, font: regular, color: mute });
        captionY -= 11;
      }
      cursor -= headerH;
    };
    const closeBox = (top: number) => {
      page.drawRectangle({
        x: MARGIN_X,
        y: cursor,
        width: contentWidth,
        height: top - cursor,
        borderColor: line,
        borderWidth: 0.75,
      });
    };
    if (cursor - (headerH + 20 + (clips[0]?.height ?? 0)) < MARGIN_BOTTOM - 0.01 && cursor < PAGE_HEIGHT - MARGIN_TOP - 1) freshPage();
    let top = cursor;
    paintHeader();
    if (clips.length === 0) {
      cursor -= 8;
      closeBox(top);
      cursor -= 12;
      continue;
    }
    for (let index = 0; index < clips.length; index += 1) {
      const clip = clips[index];
      if (clip === undefined) continue;
      if (cursor - clip.height - 18 < MARGIN_BOTTOM - 0.01 && index > 0) {
        cursor -= 8;
        closeBox(top);
        cursor -= 12;
        freshPage();
        top = cursor;
        paintHeader();
      }
      cursor -= 10;
      cursor -= clip.height;
      const x = MARGIN_X + 10 + (imageWidth - clip.width) / 2;
      // A page stored sideways is turned the way a viewer turns it.
      const at = clip.turn === 90
        ? { x, y: cursor + clip.height }
        : clip.turn === 180
          ? { x: x + clip.width, y: cursor + clip.height }
          : clip.turn === 270 ? { x: x + clip.width, y: cursor } : { x, y: cursor };
      page.drawPage(clip.page, { ...at, xScale: clip.scale, yScale: clip.scale, rotate: degrees(-clip.turn) });
    }
    cursor -= 8;
    closeBox(top);
    cursor -= 12;
  }
  if (pdf.getPageCount() === 0) return null;
  return pdf.save({ useObjectStreams: false, updateFieldAppearances: false });
}

async function embedClip(pdf: PDFDocument, bytes: Uint8Array, clip: Clip): Promise<PDFEmbeddedPage> {
  const source = await PDFDocument.load(bytes);
  const page = source.getPage(clip.page - 1);
  for (const box of clip.boxes) {
    page.drawRectangle({
      x: box.x,
      y: box.y,
      width: box.w,
      height: box.h,
      color: blueFill,
      opacity: 0.14,
      borderColor: blue,
      borderWidth: 1.25,
    });
  }
  return pdf.embedPage(page, { left: clip.left, bottom: clip.bottom, right: clip.right, top: clip.top });
}

/** Null when the file can't be opened or has no such page. A page whose text can't be read has no lines. */
async function readPage(pdf: Uint8Array, pageNumber: number): Promise<PageRead | null> {
  let box: { x: number; y: number; width: number; height: number };
  let turn: number;
  try {
    const source = await PDFDocument.load(pdf);
    const page = source.getPages()[pageNumber - 1];
    // A page with no content can't be drawn into another file.
    if (page === undefined || page.node.Contents() === undefined) return null;
    box = page.getCropBox();
    turn = ((page.getRotation().angle % 360) + 360) % 360;
  } catch {
    return null;
  }
  const lines = await printedLines(pdf, pageNumber).catch(() => []);
  return { lines, left: box.x, bottom: box.y, right: box.x + box.width, top: box.y + box.height, turn };
}

function clipOf(
  page: PageRead,
  pageNumber: number,
  needles: readonly Needle[],
  required: ExhibitClip["required"],
  rates: readonly string[],
  others: readonly (readonly PrintedLine[])[],
): Clip {
  const matches = findOnPage(page.lines, needles, others, required ?? []);
  const boxes = matches.filter((match) => match.sure).map(hitOf);
  const whole: Clip = { page: pageNumber, whole: true, left: page.left, bottom: page.bottom, right: page.right, top: page.top, turn: page.turn, boxes };
  const charges = required === null ? null : certainCharges(page.lines, required, rates);
  if (matches.length === 0 || page.turn !== 0 || charges === null) return whole;
  const areas = [...matches, ...charges].map(hitOf);
  const bottom = Math.max(page.bottom, Math.min(...areas.map((area) => area.y)) - CLIP_MARGIN);
  const top = Math.min(page.top, Math.max(...areas.map((area) => area.y + area.h)) + CLIP_MARGIN);
  return top - bottom < 1 ? whole : { ...whole, whole: false, bottom, top };
}

/** The box around a match, with a little space on each side. */
function hitOf(match: Match): Hit {
  const chars = match.line.chars.slice(match.from, match.to).filter((char) => char !== null);
  const x = Math.min(...chars.map((char) => char.x0)) - 1;
  const y = Math.min(...chars.map((char) => char.y0)) - 1;
  return { x, y, w: Math.max(...chars.map((char) => char.x1)) + 1 - x, h: Math.max(...chars.map((char) => char.y1)) + 1 - y };
}

/** A company name can hold a letter the built-in fonts don't have. It prints as "?" instead of stopping the report. */
function drawable(text: string, font: PDFFont): string {
  const known = new Set(font.getCharacterSet());
  return Array.from(text, (char) => (known.has(char.codePointAt(0) ?? 0) ? char : "?")).join("");
}

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const words = text.split(/\s+/).filter((word) => word !== "");
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const next = current === "" ? word : `${current} ${word}`;
    if (font.widthOfTextAtSize(next, size) > width && current !== "") {
      lines.push(current);
      current = word;
    } else current = next;
  }
  if (current !== "") lines.push(current);
  return lines;
}
