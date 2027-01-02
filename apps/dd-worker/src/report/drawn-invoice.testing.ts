import { degrees, PDFDocument, StandardFonts, type PDFFont } from "pdf-lib";

/** Test only. Where a piece of text was drawn, measured with the font's own widths and not by the code under test. */
export type Drawn = { text: string; page: number; x0: number; x1: number; y: number; size: number };

export type Cell = { text: string; x: number; y: number; size?: number; bold?: boolean };

/** Test only. A PDF with this text on each page, and where each piece is. */
export async function drawInvoice(pages: readonly (readonly Cell[])[], options: { rotate?: number } = {}): Promise<{ pdf: Uint8Array; drawn: Drawn[] }> {
  const doc = await PDFDocument.create();
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const heavy = await doc.embedFont(StandardFonts.HelveticaBold);
  const drawn: Drawn[] = [];
  pages.forEach((cells, index) => {
    const page = doc.addPage([612, 792]);
    if (options.rotate !== undefined) page.setRotation(degrees(options.rotate));
    for (const { text, x, y, size = 10, bold = false } of cells) {
      const font: PDFFont = bold ? heavy : regular;
      page.drawText(text, { x, y, size, font });
      drawn.push({ text, page: index + 1, x0: x, x1: x + widthOf(font, text, size), y, size });
    }
  });
  return { pdf: await doc.save(), drawn };
}

/** Test only. Where `part` of a drawn cell starts and ends. */
export async function partOf(cell: Drawn, part: string): Promise<{ x0: number; x1: number }> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const at = cell.text.indexOf(part);
  if (at < 0) throw new Error(`${part} is not in ${cell.text}`);
  const x0 = cell.x0 + widthOf(font, cell.text.slice(0, at), cell.size);
  return { x0, x1: x0 + widthOf(font, part, cell.size) };
}

/** pdf-lib draws without kerning, so the widths are added one character at a time. */
function widthOf(font: PDFFont, text: string, size: number): number {
  return [...text].reduce((sum, letter) => sum + font.widthOfTextAtSize(letter, size), 0);
}
