import { createHash } from "node:crypto";
import { encodeSampleSummary, SAMPLE_SUMMARY_KEY } from "dd-core/sample-summary";
import { PDFDocument, PDFDict, PDFHexString, PDFName, rgb } from "pdf-lib";
import { renderExhibits } from "./exhibits.js";
import { embedReportFonts, fitLine, fontFile, printable } from "./fonts.js";
import type { ReportBuild } from "./model.js";
import { renderFront, renderScope } from "./pdf.js";

const mute = rgb(102 / 255, 101 / 255, 94 / 255);

/** Body from react-pdf, exhibit pages from the stored invoice PDFs, dates and id from the rules run. */
export async function renderReport(model: ReportBuild): Promise<Uint8Array> {
  const front = await renderFront(model);
  const scope = await renderScope(model);
  const exhibits = await renderExhibits(model);
  const pdf = await PDFDocument.create();
  await append(pdf, front);
  if (exhibits !== null) await append(pdf, exhibits);
  await append(pdf, scope);
  await stampFooters(pdf, model);
  pdf.setTitle(`Demurrage and Detention Audit — ${model.customerName}`);
  pdf.setAuthor(model.firmName);
  pdf.setCreator(model.firmName);
  pdf.setProducer(model.firmName);
  pdf.setCreationDate(model.finishedAt);
  pdf.setModificationDate(model.finishedAt);
  if (model.summary !== null) stampSummary(pdf, model.summary);
  const id = model.runId.replaceAll("-", "").toLowerCase();
  pdf.context.trailerInfo.ID = pdf.context.obj([PDFHexString.of(id), PDFHexString.of(id)]);
  return pdf.save({ useObjectStreams: false, updateFieldAppearances: false });
}

/** Puts a sample report's own result in its document information, where the sample report page reads it. */
function stampSummary(pdf: PDFDocument, summary: NonNullable<ReportBuild["summary"]>): void {
  const hex = encodeSampleSummary(summary);
  const info = pdf.context.lookup(pdf.context.trailerInfo.Info);
  // Without it the page offers the PDF alone. The report itself is complete either way.
  if (hex === null || !(info instanceof PDFDict)) return;
  info.set(PDFName.of(SAMPLE_SUMMARY_KEY), PDFHexString.of(hex));
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function append(pdf: PDFDocument, bytes: Uint8Array): Promise<void> {
  const part = await PDFDocument.load(bytes);
  const pages = await pdf.copyPages(part, part.getPageIndices());
  for (const page of pages) pdf.addPage(page);
}

async function stampFooters(pdf: PDFDocument, model: ReportBuild): Promise<void> {
  // The report's own fonts, so a name prints here as it does in the letter.
  const { regular: font, mono } = await embedReportFonts(pdf);
  const pages = pdf.getPages();
  const label = printable(`${model.firmName} · Confidential · prepared for ${model.customerName}`);
  pages.forEach((page, index) => {
    const num = `${index + 1} / ${pages.length}`;
    const width = mono.widthOfTextAtSize(num, 8);
    // One line that stops short of the page number.
    page.drawText(fitLine(label, fontFile.regular, 8, page.getWidth() - 122 - width - 16), { x: 61, y: 32, size: 8, font, color: mute });
    page.drawText(num, { x: page.getWidth() - 61 - width, y: 32, size: 8, font: mono, color: mute });
  });
}
