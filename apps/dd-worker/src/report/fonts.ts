import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fontkit from "@pdf-lib/fontkit";
import { Font } from "@react-pdf/renderer";
import type { PDFDocument, PDFFont } from "pdf-lib";

const dir = fontDir();

function fontDir(): string {
  const candidates = [
    path.join(path.dirname(fileURLToPath(import.meta.url)), "fonts"),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../fonts"),
    path.join(process.cwd(), "fonts"),
    path.join(process.cwd(), "apps/dd-worker/fonts"),
  ];
  return candidates.find((candidate) => fs.existsSync(path.join(candidate, "Inter-Regular.ttf"))) ?? candidates[0] ?? "fonts";
}

export const fontFile = {
  regular: path.join(dir, "Inter-Regular.ttf"),
  medium: path.join(dir, "Inter-Medium.ttf"),
  semibold: path.join(dir, "Inter-SemiBold.ttf"),
  bold: path.join(dir, "Inter-Bold.ttf"),
  mono: path.join(dir, "DejaVuSansMono.ttf"),
  monoBold: path.join(dir, "DejaVuSansMono-Bold.ttf"),
};

let ready = false;

/** Inter and DejaVu Sans Mono. Registered once so two renders subset the same faces. */
export function registerReportFonts(): void {
  if (ready) return;
  ready = true;
  Font.register({
    family: "Inter",
    fonts: [
      { src: fontFile.regular, fontWeight: 400 },
      { src: fontFile.medium, fontWeight: 500 },
      { src: fontFile.semibold, fontWeight: 600 },
      { src: fontFile.bold, fontWeight: 700 },
    ],
  });
  Font.register({
    family: "Mono",
    fonts: [
      { src: fontFile.mono, fontWeight: 400 },
      { src: fontFile.monoBold, fontWeight: 700 },
    ],
  });
  // Words are never hyphenated. A word too long for any line, such as a company name with no spaces, is cut into
  // pieces so that it wraps instead of running off the page.
  Font.registerHyphenationCallback((word) => (word.length <= LONG_WORD ? [word] : pieces(word, LONG_WORD / 2)));
}

let primed: Promise<void> | null = null;

/**
 * Names every letter of the registered fonts once, before the first report is drawn. Call after registerReportFonts.
 *
 * The font library keeps one object per glyph for the life of the process, with the letter it was first asked for.
 * An accented letter such as "Ź" is drawn from the glyph of "Z": if that glyph is first fetched as a part of "Ź", it
 * has no letter of its own, and every later report that prints a plain "Z" breaks its lines in the wrong places and
 * loses the letter from the PDF's text. Asking for each letter by itself first gives each glyph its own letter.
 */
export function primeReportFonts(): Promise<void> {
  primed ??= (async () => {
    for (const [fontFamily, weights] of [["Inter", [400, 500, 600, 700]], ["Mono", [400, 700]]] as const) {
      for (const fontWeight of weights) {
        const source = Font.getFont({ fontFamily, fontWeight });
        await source?.load();
        const font = source?.data as { characterSet?: readonly number[]; glyphForCodePoint?: (code: number) => unknown } | null | undefined;
        // Letters, digits and plain ASCII only, from the lowest. The font swaps some signs by context, such as the
        // colon in "1:35", for a glyph that another sign also uses; those keep the letter the text gives them.
        for (const code of [...(font?.characterSet ?? [])].sort((a, b) => a - b)) {
          if (isPlain(code)) font?.glyphForCodePoint?.(code);
        }
      }
    }
  })();
  return primed;
}

function isPlain(code: number): boolean {
  return (code >= 0x20 && code <= 0x7e) || /[\p{L}\p{Nd}]/u.test(String.fromCodePoint(code));
}

/** No word in the report's own wording is this long. */
const LONG_WORD = 32;

function pieces(word: string, size: number): string[] {
  const letters = Array.from(word);
  return Array.from({ length: Math.ceil(letters.length / size) }, (_, at) => letters.slice(at * size, (at + 1) * size).join(""));
}

export function readFont(file: string): Uint8Array {
  return new Uint8Array(fs.readFileSync(file));
}

type Face = { hasGlyphForCodePoint: (code: number) => boolean; unitsPerEm: number; layout: (text: string) => { advanceWidth: number } };
const faces = new Map<string, Face>();

function face(file: string): Face {
  const known = faces.get(file);
  if (known !== undefined) return known;
  const opened = fontkit.create(Buffer.from(readFont(file))) as unknown as Face;
  faces.set(file, opened);
  return opened;
}

/** The report's own fonts in a pdf-lib document: the same Inter and DejaVu Sans Mono the letter and findings use. */
export async function embedReportFonts(pdf: PDFDocument): Promise<{ regular: PDFFont; bold: PDFFont; mono: PDFFont }> {
  pdf.registerFontkit(fontkit);
  const embed = (file: string) => pdf.embedFont(readFont(file), { subset: true });
  return { regular: await embed(fontFile.regular), bold: await embed(fontFile.bold), mono: await embed(fontFile.mono) };
}

/** Shown in place of a letter neither of the report's fonts has. */
const NO_GLYPH = "?";

/**
 * Text the report's fonts can print. A name may be printed in either font, so a letter stays only when both have it;
 * any other becomes "?". A name never stops a report.
 */
export function printable(text: string): string {
  let out = "";
  for (const letter of text.normalize("NFC")) {
    const code = letter.codePointAt(0) ?? 0;
    if (letter === "\n" || letter === "\t") out += letter;
    else if (code < 0x20 || (code >= 0x7f && code < 0xa0)) out += " ";
    else out += face(fontFile.regular).hasGlyphForCodePoint(code) && face(fontFile.mono).hasGlyphForCodePoint(code) ? letter : NO_GLYPH;
  }
  return out;
}

/** Every piece of text in a value, made printable. Files, dates and numbers are left as they are. */
export function printableText<T>(value: T, skip: readonly string[] = []): T {
  if (typeof value === "string") return printable(value) as T;
  if (Array.isArray(value)) return value.map((item: unknown) => printableText(item)) as T;
  if (typeof value !== "object" || value === null || value instanceof Uint8Array || value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, skip.includes(key) ? item : printableText(item)])) as T;
}

/** The text cut to fit one line of this width, ending in "…" when it was cut. */
export function fitLine(text: string, file: string, size: number, width: number): string {
  const wide = (value: string) => (face(file).layout(value).advanceWidth / face(file).unitsPerEm) * size;
  if (wide(text) <= width) return text;
  const letters = Array.from(text);
  let keep = letters.length;
  while (keep > 0 && wide(`${letters.slice(0, keep).join("").trimEnd()}…`) > width) keep -= 1;
  return `${letters.slice(0, keep).join("").trimEnd()}…`;
}
