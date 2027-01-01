import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { drawInvoice, partOf, type Cell, type Drawn } from "./drawn-invoice.testing.js";
import { clipInvoicePage, renderExhibits, type Clip } from "./exhibits.js";
import { printedLines } from "./page-text.js";
import { missingFileCaption, missingPageNote, type Needle } from "./wording.js";

const amount = (value: string): Needle => ({ kind: "amount", value });
const date = (value: string): Needle => ({ kind: "date", value });
const text = (value: string): Needle => ({ kind: "text", value });

function cell(drawn: readonly Drawn[], value: string): Drawn {
  const found = drawn.find((item) => item.text.includes(value));
  if (found === undefined) throw new Error(value);
  return found;
}

/** The box covers the whole of `part`, and no more than a few points around it. */
async function covers(clip: Clip | null, drawn: readonly Drawn[], inCell: string, part: string): Promise<void> {
  const where = cell(drawn, inCell);
  const { x0, x1 } = await partOf(where, part);
  const box = clip?.boxes.find((item) => Math.abs(item.x - x0) < 3 && item.y < where.y && item.y + item.h > where.y);
  expect(box, `${part} in ${inCell}`).toBeDefined();
  if (box === undefined) return;
  expect(box.x).toBeLessThanOrEqual(x0);
  expect(box.x + box.w).toBeGreaterThanOrEqual(x1);
  expect(box.x + box.w).toBeLessThan(x1 + 3);
  // Digits are about 0.72 of the font size tall.
  expect(box.y + box.h).toBeGreaterThanOrEqual(where.y + where.size * 0.72);
}

async function clipOf(cells: readonly Cell[], needles: readonly Needle[], required: readonly string[] | null = []) {
  const { pdf, drawn } = await drawInvoice([cells]);
  return { clip: await clipInvoicePage(pdf, 1, needles, required), drawn };
}

describe("invoice pictures", () => {
  it("covers the whole number on the real SYN-1005 invoice, from its first digit to its last", async () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
    const pdf = new Uint8Array(fs.readFileSync(path.join(root, "fixtures/synthetic/arithmetic.pdf")));
    const clip = await clipInvoicePage(pdf, 1, [amount("1750.00"), amount("1450.00"), amount("3450.00")], ["1750.00", "1450.00", "3450.00"]);
    expect(clip?.whole).toBe(false);
    expect(clip?.boxes).toHaveLength(3);
    // The characters before and after the number are outside its box.
    const line = (await printedLines(pdf, 1)).find((item) => item.text.startsWith("Total amount due:"));
    const at = line?.text.indexOf("3450.00") ?? -1;
    const first = line?.chars[at];
    const last = line?.chars[at + 6];
    const box = clip?.boxes.find((item) => first != null && Math.abs(item.y - first.y0) < 2);
    expect(first?.text).toBe("3");
    expect(box?.x).toBeLessThanOrEqual(first?.x0 ?? 0);
    expect((box?.x ?? 0) + (box?.w ?? 0)).toBeGreaterThanOrEqual(last?.x1 ?? Infinity);
    expect(box?.x).toBeGreaterThan(line?.chars[at - 2]?.x1 ?? Infinity);
  });

  it("finds an amount with commas, with a dollar sign, and without cents only when the invoice prints none with cents", async () => {
    const printed = await clipOf([{ text: "Total amount due: $3,450.00 USD", x: 50, y: 600 }, { text: "Line total 3,450", x: 50, y: 560 }], [amount("3450.00")]);
    // 3,450 is not marked: this invoice prints the amount with cents.
    expect(printed.clip?.boxes).toHaveLength(1);
    await covers(printed.clip, printed.drawn, "Total amount", "$3,450.00");

    for (const shown of ["3,450", "$3,450", "$3450"]) {
      const { clip, drawn } = await clipOf([{ text: `Will pay WWW ${shown} now`, x: 50, y: 600 }], [amount("3450.00")]);
      expect(clip?.boxes, shown).toHaveLength(1);
      await covers(clip, drawn, "Will pay", shown);
    }
  });

  it("never marks part of a longer number, a reference, a credit, or a bare number that may not be an amount", async () => {
    for (const shown of ["13450.00", "13,450.00", "3450.001", "INV-3450.00", "-3450.00", "(3450.00)", "3450.00-", "3450", "3,450.50", "3450.00.1", "REF3450.00"]) {
      const { clip } = await clipOf([{ text: `Amount ${shown} here`, x: 50, y: 600 }], [amount("3450.00")]);
      expect(clip?.boxes, shown).toEqual([]);
      expect(clip?.whole, shown).toBe(true);
    }
    const container = await clipOf([{ text: "Box SLLU00000531", x: 50, y: 600 }], [text("SLLU0000053")]);
    expect(container.clip?.boxes).toEqual([]);
  });

  it("marks a date printed any clear way, whole", async () => {
    for (const shown of ["2026-03-02", "2026/3/2", "Mar 2, 2026", "March 2, 2026", "2 March 2026", "02-MAR-2026", "3/3/2026"]) {
      const day = shown === "3/3/2026" ? "2026-03-03" : "2026-03-02";
      const { clip, drawn } = await clipOf([{ text: `Charged through ${shown} inclusive`, x: 50, y: 600 }], [date(day)]);
      expect(clip?.boxes, shown).toHaveLength(1);
      expect(clip?.whole).toBe(false);
      await covers(clip, drawn, "Charged", shown);
    }
  });

  it("shows but never marks a date that can be read two ways, whichever reading was looked for", async () => {
    for (const looked of ["2026-03-02", "2026-02-03"]) {
      for (const shown of ["03/02/2026", "03-02-2026", "03.02.2026", "3/2/26"]) {
        const { clip } = await clipOf([{ text: "Invoice", x: 50, y: 700 }, { text: `Charged to ${shown}`, x: 50, y: 400 }], [date(looked)]);
        expect(clip?.boxes, `${shown} for ${looked}`).toEqual([]);
        // That part of the page, not the whole of it.
        expect(clip?.whole).toBe(false);
        expect(clip?.bottom).toBeLessThan(400);
        expect(clip?.top).toBeGreaterThan(408);
        expect(clip?.top).toBeLessThan(450);
      }
    }
    // A named month with two two-digit numbers near enough to both be years.
    const named = await clipOf([{ text: "Charged to 26-MAR-27", x: 50, y: 400 }], [date("2027-03-26")]);
    expect(named.clip?.boxes).toEqual([]);
  });

  it("marks such a date when the invoice's other dates settle the order, and never the other reading", async () => {
    const monthFirst: Cell[] = [{ text: "Issued 03/25/2026", x: 50, y: 700 }, { text: "Charged to 03/02/2026", x: 50, y: 400 }];
    const march = await clipOf(monthFirst, [date("2026-03-02")]);
    expect(march.clip?.boxes).toHaveLength(1);
    await covers(march.clip, march.drawn, "Charged", "03/02/2026");
    expect((await clipOf(monthFirst, [date("2026-02-03")])).clip).toMatchObject({ whole: true, boxes: [] });

    const dayFirst: Cell[] = [{ text: "Issued 25/03/2026", x: 50, y: 700 }, { text: "Charged to 03/02/2026", x: 50, y: 400 }];
    expect((await clipOf(dayFirst, [date("2026-02-03")])).clip?.boxes).toHaveLength(1);
    expect((await clipOf(dayFirst, [date("2026-03-02")])).clip).toMatchObject({ whole: true, boxes: [] });

    // Two dates that disagree settle nothing, and a date written another way says nothing about this one.
    const both = [...monthFirst, { text: "Due 25/04/2026", x: 50, y: 680 }];
    expect((await clipOf(both, [date("2026-03-02")])).clip?.boxes).toEqual([]);
    const other = [{ text: "Issued 2026-03-25", x: 50, y: 700 }, { text: "Charged to 03/02/2026", x: 50, y: 400 }];
    expect((await clipOf(other, [date("2026-03-02")])).clip?.boxes).toEqual([]);
  });

  it("shows the whole page with no marks when nothing is found, and when a required amount is not", async () => {
    const none = await clipOf([{ text: "Nothing to see", x: 50, y: 600 }], [amount("3450.00"), date("2026-03-02")]);
    expect(none.clip).toMatchObject({ whole: true, boxes: [], left: 0, bottom: 0, right: 612, top: 792 });
    // Two lines print 100.00 and only one can be found: the whole page, with the one found marked.
    const short = await clipOf([{ text: "100.00", x: 400, y: 600 }], [amount("100.00")], ["100.00", "100.00"]);
    expect(short.clip?.whole).toBe(true);
    expect(short.clip?.boxes).toHaveLength(1);
    const unknown = await clipOf([{ text: "100.00", x: 400, y: 600 }], [amount("100.00")], null);
    expect(unknown.clip?.whole).toBe(true);
  });

  it("shows the whole page when a required charge could be a daily rate or is printed more than once", async () => {
    // The owner's page. $250.00 is the rate on the second line and $250 is the charge on the third.
    const page: Cell[] = [
      { text: "Total due $850.00", x: 50, y: 720 },
      { text: "2 x $250.00 = $500.00", x: 50, y: 660 },
      { text: "1 x $250 = $250", x: 50, y: 120 },
    ];
    const needles = ["850.00", "500.00", "250.00"].map(amount);
    const required = ["500.00", "250.00", "850.00"];
    const { pdf } = await drawInvoice([page]);
    expect(await clipInvoicePage(pdf, 1, needles, required, ["250.00", "250.00"])).toMatchObject({ whole: true, bottom: 0, top: 792 });
    // The same page when the rate was not read: $250 is printed more often than it is charged.
    expect(await clipInvoicePage(pdf, 1, needles, required, [])).toMatchObject({ whole: true });
    // The finished picture holds the last line.
    const bytes = (await renderExhibits({
      exhibits: [{ letter: "A", who: "INV-1", caption: "The total.", clips: [{ invoiceId: "inv-1", pdf, page: 1, needles, required, rates: ["250.00", "250.00"] }] }],
      exhibitIntro: "Intro.", firmName: "Tidemark", customerName: "Acme", reportNumber: "TMR-2026-001",
    })) ?? new Uint8Array();
    expect((await printedLines(bytes, 1)).map((line) => line.text.replaceAll("\t", " ")).join(" ")).toContain("1 x $250 = $250");
  });

  it("crops the page only to a part that holds every required charge, marked or not", async () => {
    const page: Cell[] = [
      { text: "Invoice INV-1", x: 50, y: 740 },
      { text: "3 x $200.00 = $600.00", x: 50, y: 500 },
      { text: "1 x $75.00 = 75", x: 50, y: 380 },
      { text: "Total due $675.00", x: 50, y: 340 },
    ];
    const { clip } = await clipOf(page, [amount("675.00")], ["600.00", "675.00"]);
    expect(clip?.whole).toBe(false);
    expect(clip?.top).toBeGreaterThan(508);
    expect(clip?.bottom).toBeLessThan(340);
    // Only what was looked for is marked.
    expect(clip?.boxes).toHaveLength(1);
  });

  it("shows a page stored sideways whole, with the marks on it, and no picture for a page that is not there", async () => {
    const { pdf } = await drawInvoice([[{ text: "Total 3450.00", x: 50, y: 600 }]], { rotate: 90 });
    expect(await clipInvoicePage(pdf, 1, [amount("3450.00")])).toMatchObject({ whole: true, turn: 90, boxes: [{}] });
    expect(await clipInvoicePage(pdf, 2, [amount("3450.00")])).toBeNull();
    expect(await clipInvoicePage(new TextEncoder().encode("not a PDF"), 1, [])).toBeNull();
  });

  it("never draws an empty box: a missing page is left out and the caption says so", async () => {
    const { pdf } = await drawInvoice([[{ text: "Total 3450.00", x: 50, y: 600 }]]);
    const exhibit = (pages: readonly { pdf: Uint8Array; page: number }[]) => ({
      exhibits: [{
        letter: "A",
        who: "SYN-1",
        caption: "The total.",
        clips: pages.map((item) => ({ invoiceId: "inv-1", ...item, needles: [amount("3450.00")], required: [], rates: [] })),
      }],
      exhibitIntro: "Intro.",
      firmName: "Tidemark",
      customerName: "Acme",
      reportNumber: "TMR-2026-001",
    });
    const words = async (pages: readonly { pdf: Uint8Array; page: number }[]) => {
      const bytes = (await renderExhibits(exhibit(pages))) ?? new Uint8Array();
      expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
      return (await printedLines(bytes, 1)).map((line) => line.text.replaceAll("\t", " ")).join(" ");
    };
    const gone = await words([{ pdf: new Uint8Array([1, 2, 3]), page: 1 }]);
    expect(gone).toContain(missingFileCaption());
    expect(gone).not.toContain("The total.");
    const some = await words([{ pdf, page: 1 }, { pdf, page: 9 }]);
    expect(some).toContain(`The total. ${missingPageNote()}`);
    expect(some).toContain("Total 3450.00");
    const all = await words([{ pdf, page: 1 }]);
    expect(all).not.toContain(missingPageNote());
  });
});
