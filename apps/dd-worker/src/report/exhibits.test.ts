import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PDFDict, PDFDocument, PDFName } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { drawInvoice, partOf, type Cell, type Drawn } from "./drawn-invoice.testing.js";
import { clipInvoicePage, picturesOf, renderExhibits, type Clip } from "./exhibits.js";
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

async function clipOf(cells: readonly Cell[], needles: readonly Needle[], required: readonly string[] | null = [], rates: readonly string[] = []) {
  const { pdf, drawn } = await drawInvoice([cells]);
  return { clip: await clipInvoicePage(pdf, 1, needles, required, rates), drawn };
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
    for (const shown of ["13450.00", "13,450.00", "3450.001", "INV-3450.00", "-3450.00", "(3450.00)", "3450.00-", "3450", "3,450.50", "3450.00.1", "REF3450.00", "- 3450.00", "( $3450.00 )", "( 3450.00 )", "3450.00XYZ", "3450.00 CR", "(3450.00 USD)", "(USD 3450.00)", "-USD 3450.00", "- USD 3450.00", "3450.00 -", "3450.00 cr", "3450.00 Credit", "3450.00     CR", "- USD 3,450", "-$3450"]) {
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
      exhibits: [{ letter: "A", who: "INV-1", caption: "The total.", clips: [{ invoiceId: "inv-1", pdf, page: 1, needles, must: [], required, rates: ["250.00", "250.00"] }] }],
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

  it("shows the whole page, with that amount unmarked, when a number that may be the charge looks like a credit or a reference", async () => {
    // The owner's page. The dash only separates, so the first line is the charge. It is not dropped: the total is not
    // taken for the charge, nothing is cut off, and no 250.00 is marked.
    const separated = await clipOf(
      [{ text: "Demurrage 5 days - $250.00", x: 50, y: 600 }, { text: "Total due $250.00", x: 50, y: 150 }],
      [amount("250.00")], ["250.00"], ["50.00"],
    );
    expect(separated.clip).toMatchObject({ whole: true, bottom: 0, top: 792, boxes: [] });

    const credits = [
      "- 250.00", "( $250.00 )", "250.00XYZ", "(250.00)", "250.00 CR", "250.00-",
      "(250.00 USD)", "(USD 250.00)", "-USD 250.00", "- USD 250.00", "250.00 -", "250.00 cr", "250.00 Credit",
    ];
    for (const shown of credits) {
      const page: Cell[] = [
        { text: "Invoice INV-1", x: 50, y: 740 },
        { text: `Adjustment ${shown}`, x: 50, y: 700 },
        { text: "5 x $50.00 = $250.00", x: 50, y: 200 },
      ];
      // One real charge beside it, with one charge required and with two: the whole page either way, the credit never marked.
      for (const required of [["250.00"], ["250.00", "250.00"]]) {
        const { clip } = await clipOf(page, [amount("250.00")], required, ["50.00"]);
        expect(clip, `${shown} with ${required.length} required`).toMatchObject({ whole: true, bottom: 0, top: 792 });
        expect(clip?.boxes.every((box) => box.y < 300), shown).toBe(true);
      }
      // Alone, it is not marked either.
      const alone = await clipOf([{ text: `Adjustment ${shown}`, x: 50, y: 700 }], [amount("250.00")], ["250.00"]);
      expect(alone.clip, shown).toMatchObject({ whole: true, boxes: [] });
    }
    // A credit written without cents, above a total with them. The page is whole and nothing with that amount is marked.
    for (const shown of ["- USD 250", "-$250", "- 250", "-USD 250", "(250)", "250 CR"]) {
      for (const required of [["250.00"], ["250.00", "250.00"]]) {
        const { clip } = await clipOf(
          [{ text: `Adjustment ${shown}`, x: 50, y: 700 }, { text: "Total due $250.00", x: 50, y: 200 }],
          [amount("250.00")], required, ["50.00"],
        );
        expect(clip, `${shown} with ${required.length} required`).toMatchObject({ whole: true, bottom: 0, top: 792, boxes: [] });
      }
    }
    // The credit marker is in the next column, its own piece of text, or after several spaces.
    const gaps: Cell[][] = [
      [{ text: "Adjustment 250.00", x: 50, y: 700 }, { text: "CR", x: 400, y: 700 }],
      [{ text: "Adjustment 250.00", x: 50, y: 700 }, { text: "Credit", x: 400, y: 700 }],
      [{ text: "Adjustment 250.00", x: 50, y: 700 }, { text: "-", x: 400, y: 700 }],
      [{ text: "Adjustment 250.00     CR", x: 50, y: 700 }],
      [{ text: "Adjustment 250.00     Credit", x: 50, y: 700 }],
      [{ text: "Adjustment 250.00     -", x: 50, y: 700 }],
      [{ text: "Adjustment", x: 50, y: 700 }, { text: "-", x: 300, y: 700 }, { text: "250.00", x: 400, y: 700 }],
    ];
    for (const [at, credit] of gaps.entries()) {
      for (const required of [["250.00"], ["250.00", "250.00"]]) {
        const { clip } = await clipOf([...credit, { text: "5 x $50.00 = $250.00", x: 50, y: 200 }], [amount("250.00")], required, ["50.00"]);
        expect(clip, `gap ${at} with ${required.length} required`).toMatchObject({ whole: true, bottom: 0, top: 792, boxes: [] });
      }
    }
    // Another amount on such a page is marked as before, and a date or an invoice number is not a credit.
    const other = await clipOf(
      [{ text: "Invoice INV-250 dated 2026-02-13", x: 50, y: 740 }, { text: "Adjustment 250.00", x: 50, y: 700 }, { text: "CR", x: 400, y: 700 }, { text: "Total due $600.00", x: 50, y: 200 }],
      [amount("600.00"), amount("250.00")], ["600.00"], ["50.00"],
    );
    expect(other.clip?.boxes).toHaveLength(1);
    expect(other.clip?.whole).toBe(false);
    const dated = await clipOf(
      [{ text: "Invoice INV-250 dated 2026-02-13", x: 50, y: 740 }, { text: "5 x $50.00 = $250.00", x: 50, y: 200 }],
      [amount("250.00")], ["250.00"], ["50.00"],
    );
    expect(dated.clip?.boxes).toHaveLength(1);
    // A currency before or after an amount is still a charge: marked, and certain.
    for (const shown of ["USD 250.00", "250.00 USD", "USD250.00", "$250.00"]) {
      const { clip } = await clipOf([{ text: "Invoice INV-1", x: 50, y: 740 }, { text: `Charge ${shown}`, x: 50, y: 300 }], [amount("250.00")], ["250.00"]);
      expect(clip?.boxes, shown).toHaveLength(1);
      expect(clip?.whole, shown).toBe(false);
      expect(clip?.top, shown).toBeLessThan(740);
    }
  });

  it("keeps everything the picture must show inside it, not only somewhere on the page", async () => {
    // Free time starts at the top of the page and the charges are near the bottom.
    const free: Cell[] = [
      { text: "Available 2026-02-10", x: 60, y: 735 },
      { text: "4 x $150.00 = $600.00", x: 60, y: 140 },
      { text: "Page footer", x: 60, y: 40 },
    ];
    const drawn = await drawInvoice([free]);
    const charge = [amount("600.00")];
    // Without the date, the picture is the charges' part of the page: the date would be cut off.
    expect((await clipInvoicePage(drawn.pdf, 1, charge, ["600.00"], ["150.00"]))?.top).toBeLessThan(735);
    const start = await clipInvoicePage(drawn.pdf, 1, charge, ["600.00"], ["150.00"], [...charge, date("2026-02-10")]);
    expect(start?.top).toBeGreaterThan(735 + 7);
    expect(start?.bottom).toBeLessThan(140);
    // Only what the text points to is marked.
    expect(start?.boxes).toHaveLength(1);

    // A duplicate bill: the shared days are at the bottom, and the invoice's own dates and container go beyond them.
    const twice: Cell[] = [
      { text: "Container SLLU0000048 charged from 2026-02-19", x: 60, y: 735 },
      { text: "2026-02-21 and 2026-02-22: 2 x $250.00 = $500.00", x: 60, y: 140 },
      { text: "Page footer", x: 60, y: 40 },
    ];
    const bill = await drawInvoice([twice]);
    const shared = [date("2026-02-21"), date("2026-02-22"), amount("500.00")];
    const must = [text("SLLU0000048"), date("2026-02-19"), date("2026-02-22")];
    expect((await clipInvoicePage(bill.pdf, 1, shared, ["500.00"], ["250.00"]))?.top).toBeLessThan(735);
    const whole = await clipInvoicePage(bill.pdf, 1, shared, ["500.00"], ["250.00"], must);
    expect(whole?.top).toBeGreaterThan(735 + 7);
    expect(whole?.boxes).toHaveLength(3);
    // In the report the same holds.
    const pictures = await picturesOf(await PDFDocument.create(), [{ invoiceId: "inv-1", pdf: bill.pdf, page: 1, needles: shared, must, required: ["500.00"], rates: ["250.00"] }]);
    expect(pictures[0]?.clip.top).toBeGreaterThan(735 + 7);
    // Unsure: the start date can be read two ways. The whole page.
    const unsure = await drawInvoice([[{ text: "Available 02/03/2026", x: 60, y: 735 }, ...free.slice(1)]]);
    expect(await clipInvoicePage(unsure.pdf, 1, charge, ["600.00"], ["150.00"], [...charge, date("2026-02-03")])).toMatchObject({ whole: true, bottom: 0, top: 792 });
  });

  it("shows a page stored sideways whole, with the marks on it, and no picture for a page that is not there", async () => {
    const { pdf } = await drawInvoice([[{ text: "Total 3450.00", x: 50, y: 600 }]], { rotate: 90 });
    expect(await clipInvoicePage(pdf, 1, [amount("3450.00")])).toMatchObject({ whole: true, turn: 90, boxes: [{}] });
    expect(await clipInvoicePage(pdf, 2, [amount("3450.00")])).toBeNull();
    expect(await clipInvoicePage(new TextEncoder().encode("not a PDF"), 1, [])).toBeNull();
  });

  it("shows the whole page when a date, an amount or a text the finding rests on is not found with certainty", async () => {
    // A late invoice: its date is at the top. The last day charged is lower down, printed in words no search can read.
    const late: Cell[] = [
      { text: "Invoice date 2026-04-08", x: 60, y: 720 },
      { text: "Charged through the second of March", x: 60, y: 300 },
      { text: "Total 1,100.00", x: 400, y: 280 },
    ];
    const dates = [date("2026-03-02"), date("2026-04-08")];
    const { pdf } = await drawInvoice([late]);
    const clip = await clipInvoicePage(pdf, 1, dates, [], [], dates);
    // The date found is still marked, and nothing is cut off: the reader can find the last day charged.
    expect(clip).toMatchObject({ whole: true, left: 0, bottom: 0, right: 612, top: 792 });
    expect(clip?.boxes).toHaveLength(1);
    // Both found, each readable one way only: the picture is the part of the page that holds them.
    const found = await drawInvoice([[late[0] ?? never(), { text: "Charged through 2026-03-02", x: 60, y: 680 }, late[2] ?? never()]]);
    const cropped = await clipInvoicePage(found.pdf, 1, dates, [], [], dates);
    expect(cropped?.whole).toBe(false);
    expect(cropped?.bottom).toBeGreaterThan(300);

    // Every kind of thing looked for: a date that can be read two ways, an amount and a text that are not there.
    const page: Cell[] = [{ text: "Container SLLU0000069 from 03/02/2026 to 2026-03-12", x: 60, y: 700 }, { text: "Amount 1,000.00", x: 60, y: 200 }];
    const drawn = await drawInvoice([page]);
    const shown = (must: readonly Needle[]) => clipInvoicePage(drawn.pdf, 1, [text("SLLU0000069"), date("2026-03-12")], [], [], must);
    expect((await shown([text("SLLU0000069"), date("2026-03-12")]))?.whole).toBe(false);
    expect((await shown([date("2026-03-02")]))?.whole).toBe(true);
    expect((await shown([amount("950.00")]))?.whole).toBe(true);
    expect((await shown([text("SLLU0000070")]))?.whole).toBe(true);

    // In the report the same holds, and an invoice on two pages is one search: what one page lacks the other may print.
    const source = (file: Uint8Array, number: number) => ({ invoiceId: "inv-1", pdf: file, page: number, needles: dates, must: dates, required: [], rates: [] });
    const pictures = async (sources: Parameters<typeof picturesOf>[1]) => (await picturesOf(await PDFDocument.create(), sources)).map((item) => item.clip.whole);
    expect(await pictures([source(pdf, 1)])).toEqual([true]);
    expect(await pictures([source(found.pdf, 1)])).toEqual([false]);
    const two = await drawInvoice([[late[0] ?? never(), { text: "Page 1 footer", x: 60, y: 60 }], [{ text: "Charged through 2026-03-02", x: 60, y: 700 }, { text: "Page 2 footer", x: 60, y: 60 }]]);
    expect(await pictures([source(two.pdf, 1), source(two.pdf, 2)])).toEqual([false, false]);
    // The second page can't be shown, and it may be the one that prints the date: the first is shown whole.
    expect(await pictures([source(two.pdf, 1), source(two.pdf, 9)])).toEqual([true]);
    // Another invoice's page settles nothing.
    expect(await pictures([source(two.pdf, 1), { ...source(two.pdf, 2), invoiceId: "inv-2" }])).toEqual([true, true]);
  });

  it("prints names in the report's own fonts, never fails on a letter they lack, and keeps long names on the page", async () => {
    const { pdf } = await drawInvoice([[{ text: "Total 3450.00", x: 50, y: 600 }]]);
    const exhibit = (name: string) => ({
      exhibits: [{ letter: "A", who: `${name} · p.1`, caption: `The total on the invoice sent to ${name}.`, clips: [{ invoiceId: "inv-1", pdf, page: 1, needles: [amount("3450.00")], must: [], required: [], rates: [] }] }],
      exhibitIntro: `Pictures for ${name}.`,
      firmName: name,
      customerName: name,
      reportNumber: "TMR-2026-001",
    });
    const render = async (name: string) => {
      const bytes = (await renderExhibits(exhibit(name))) ?? new Uint8Array();
      const lines = await printedLines(bytes, 1);
      const right = Math.max(...lines.flatMap((line) => line.chars.flatMap((char) => (char === null ? [] : [char.x1]))));
      return { text: lines.map((line) => line.text.replaceAll("\t", " ")).join(" "), right, fonts: fontNames(await PDFDocument.load(bytes)) };
    };
    const polish = await render("Łódź Imports");
    expect(polish.text).toContain("ŁÓDŹ IMPORTS");
    expect(polish.text).toContain("Łódź Imports · TMR-2026-001");
    expect(polish.text).toContain("Pictures for Łódź Imports.");
    expect(polish.text).toContain("The total on the invoice sent to Łódź Imports.");
    // The fonts of the letter and the findings, and none of the PDF's built-in ones.
    expect(polish.fonts.some((name) => name.includes("Inter"))).toBe(true);
    expect(polish.fonts.some((name) => name.includes("DejaVu"))).toBe(true);
    expect(polish.fonts.filter((name) => name.includes("Courier"))).toEqual([]);
    // Letters the report's fonts lack print as "?", and the report is made.
    expect((await render("山田 🙂 Imports")).text).toContain("?? ? Imports · TMR-2026-001");
    // Long names are cut with "…" in the one-line header, wrap in the caption, and never pass the right margin.
    for (const long of ["Przedsiębiorstwo Handlowe Łódź ".repeat(8).trim(), "Ł".repeat(200)]) {
      const wide = await render(long);
      expect(wide.right).toBeLessThanOrEqual(612 - 40);
      expect(wide.text).toContain("… · TMR-2026-001");
      expect(wide.text.replaceAll(" ", "")).toContain(`Picturesfor${long.replaceAll(" ", "")}.`);
    }
  });

  it("never draws an empty box: a missing page is left out and the caption says so", async () => {
    const { pdf } = await drawInvoice([[{ text: "Total 3450.00", x: 50, y: 600 }]]);
    const exhibit = (pages: readonly { pdf: Uint8Array; page: number }[]) => ({
      exhibits: [{
        letter: "A",
        who: "SYN-1",
        caption: "The total.",
        clips: pages.map((item) => ({ invoiceId: "inv-1", ...item, needles: [amount("3450.00")], must: [], required: [], rates: [] })),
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

function never(): never {
  throw new Error("missing");
}

/** The base font names in a PDF's pages. */
function fontNames(doc: PDFDocument): string[] {
  const names: string[] = [];
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFDict) || object.get(PDFName.of("Type")) !== PDFName.of("Font")) continue;
    const base = object.get(PDFName.of("BaseFont"));
    if (base instanceof PDFName) names.push(base.decodeText());
  }
  return names;
}
