import { createHash, randomUUID } from "node:crypto";
import {
  ELEMENT_KEYS,
  ELEMENTS,
  EXTRACTION_POLICY,
  pdfReadFailure,
  realPdfLimits,
  refusalForRealPdf,
  StitchError,
  type ElementKey,
  type PageExtraction,
  type PdfRead,
  type RealPdfLimits,
} from "dd-core";
import { MAX_PAGES, PageLimitError } from "dd-extract";
import { GroundingError, IdentityConflict, StitchFailure } from "./errors.js";
import { foldText, groundValue, type GroundKind } from "./ground.js";
import { MOVEMENT, assembleRead, type SavedRead } from "./read.js";

export type GroundPage = {
  page: number;
  status: "ok" | "failed";
  attempts: number;
  model: string;
  promptVersion: string;
  schemaVersion: string;
  reason?: string;
  values: readonly { field: string; text: string }[];
  extraction?: PageExtraction;
};

export type StoredPage = {
  page: number;
  status: "ok" | "failed" | "no_text_layer";
  reason?: string;
  attempts?: number;
  model?: string;
  prompt_version?: string;
  schema_version?: string;
  ungrounded: string[];
  /** Field names only. Conflicting text is not stored here. */
  fields?: string[];
};

export type PageSetResult = {
  pdf_page_count: number;
  pages: number[];
  missing: number[];
  duplicate: number[];
  out_of_range: number[];
  complete: boolean;
};

export type ExtractionRecord = {
  extraction_policy: typeof EXTRACTION_POLICY;
  extraction_id: string;
  page_set: PageSetResult;
};

export type ProcessResult = {
  finish: "ok" | "failed";
  modelCalled: boolean;
  pages: StoredPage[];
  modelVersion: string | null;
  promptVersion: string | null;
  schemaVersion: string | null;
  read?: SavedRead;
  /** Present only when this read passed every H2a check. Failures and the manual list get none. */
  extraction?: ExtractionRecord;
  /** Staff-only. Never copied into page_records or logs. */
  identityConflicts?: { field: string; page: number; text: string }[];
  /** A structural refusal is permanent. The model is not asked again. */
  refusal?: "identity_conflict" | "page_set";
};

export async function processDocument(input: {
  pdf: Uint8Array;
  declaredHash: string;
  allow: ReadonlySet<string>;
  acceptsReal?: boolean;
  limits?: RealPdfLimits;
  inspect?: (pdf: Uint8Array) => Promise<PdfRead>;
  readPages: (pdf: Uint8Array) => Promise<readonly string[]>;
  extract: (pdf: Uint8Array, pages: readonly number[]) => Promise<readonly GroundPage[]>;
  log?: (line: string) => void;
}): Promise<ProcessResult> {
  const actual = sha256Hex(input.pdf);
  if (actual !== input.declaredHash) return skipped("checksum", input.log);
  const synthetic = input.allow.has(actual);
  if (!synthetic) {
    if (input.acceptsReal !== true) return skipped("not_synthetic", input.log);
    const refused = await refuseReal(input.pdf, input.limits ?? realPdfLimits(), input.inspect, input.log);
    if (refused !== null) return refused;
  }

  let texts: readonly string[];
  try {
    texts = await input.readPages(input.pdf);
  } catch (error) {
    if (!synthetic && input.acceptsReal === true) return skipped(pdfReadFailure(error), input.log);
    throw error;
  }
  const pageCap = input.limits ?? realPdfLimits();
  if (!synthetic && texts.length > pageCap.maxPages) return skipped("too_many_pages", input.log);
  if (texts.length > MAX_PAGES) throw new PageLimitError();
  const withText: number[] = [];
  const stored: StoredPage[] = [];
  texts.forEach((text, index) => {
    if (foldText(text).length === 0) {
      stored.push({
        page: index + 1,
        status: "no_text_layer",
        reason: "The page has no text layer.",
        ungrounded: [],
      });
    } else {
      withText.push(index + 1);
    }
  });
  if (withText.length === 0) {
    input.log?.("document no-text");
    return done("ok", false, stored);
  }

  const extracted = await input.extract(input.pdf, withText);
  input.log?.("document read");
  const pageSet = pageSetOf(texts.length, [...stored.map((page) => page.page), ...extracted.map((page) => page.page)]);
  if (!pageSet.complete) {
    input.log?.("document page-set");
    for (const page of extracted) {
      if (page.page < 1 || page.page > texts.length) continue;
      const pageText = texts[page.page - 1];
      if (pageText === undefined) continue;
      stored.push(storePage(page, pageText));
    }
    const have = new Set(stored.map((page) => page.page));
    for (const page of pageSet.missing) {
      if (!have.has(page)) stored.push({ page, status: "failed", reason: "page_set", ungrounded: [] });
    }
    for (const page of pageSet.out_of_range) stored.push({ page, status: "failed", reason: "page_set", ungrounded: [] });
    stored.sort((left, right) => left.page - right.page);
    const version = extracted.find((page) => page.status === "ok") ?? extracted[0];
    return {
      finish: "failed",
      modelCalled: true,
      pages: stored,
      modelVersion: version?.model ?? null,
      promptVersion: version?.promptVersion ?? null,
      schemaVersion: version?.schemaVersion ?? null,
      refusal: "page_set",
    };
  }
  for (const page of extracted) {
    const pageText = texts[page.page - 1];
    if (pageText === undefined) throw new GroundingError();
    try {
      stored.push(storePage(page, pageText));
    } catch (error) {
      if (error instanceof GroundingError) throw error;
      throw new GroundingError(error);
    }
  }
  stored.sort((left, right) => left.page - right.page);
  const failed = stored.some((page) => page.status === "failed");
  const version = extracted.find((page) => page.status === "ok") ?? extracted[0];
  const result: ProcessResult = {
    finish: failed ? "failed" : "ok",
    modelCalled: true,
    pages: stored,
    modelVersion: version?.model ?? null,
    promptVersion: version?.promptVersion ?? null,
    schemaVersion: version?.schemaVersion ?? null,
  };
  // A page with no text layer is reviewed by hand. Do not save the other pages as an invoice.
  if (failed || stored.some((page) => page.status === "no_text_layer")) return result;
  const extractions = extractionsOf(extracted);
  if (extractions === null) return result;
  try {
    result.read = assembleRead(extractions, texts);
  } catch (error) {
    if (error instanceof IdentityConflict) {
      input.log?.("document identity-conflict");
      return {
        ...result,
        finish: "failed",
        read: undefined,
        refusal: "identity_conflict",
        identityConflicts: error.values,
        pages: [
          ...stored,
          { page: 1, status: "failed", reason: "identity_conflict", ungrounded: [], fields: [...error.fields] },
        ],
      };
    }
    if (error instanceof StitchError) throw new StitchFailure();
    throw error;
  }
  result.extraction = {
    extraction_policy: EXTRACTION_POLICY,
    extraction_id: randomUUID(),
    page_set: pageSet,
  };
  return result;
}

export function pageSetOf(pdfPageCount: number, returned: readonly number[]): PageSetResult {
  const duplicate: number[] = [];
  const outOfRange: number[] = [];
  const seen = new Set<number>();
  for (const page of returned) {
    if (!Number.isInteger(page) || page < 1 || page > pdfPageCount) {
      outOfRange.push(page);
      continue;
    }
    if (seen.has(page)) duplicate.push(page);
    seen.add(page);
  }
  const missing: number[] = [];
  for (let page = 1; page <= pdfPageCount; page += 1) {
    if (!seen.has(page)) missing.push(page);
  }
  const pages = [...seen].sort((left, right) => left - right);
  return {
    pdf_page_count: pdfPageCount,
    pages,
    missing,
    duplicate,
    out_of_range: outOfRange,
    complete: pdfPageCount > 0 && missing.length === 0 && duplicate.length === 0 && outOfRange.length === 0,
  };
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function refuseReal(
  pdf: Uint8Array,
  limits: RealPdfLimits,
  inspect: ((pdf: Uint8Array) => Promise<PdfRead>) | undefined,
  log?: (line: string) => void,
): Promise<ProcessResult | null> {
  if (pdf.byteLength > limits.maxBytes) return skipped("too_large", log);
  let read: PdfRead;
  try {
    read = inspect === undefined ? { kind: "malformed" } : await inspect(pdf);
  } catch (error) {
    read = { kind: pdfReadFailure(error) };
  }
  const reason = refusalForRealPdf({ byteSize: pdf.byteLength, read, limits });
  if (reason !== null) return skipped(reason, log);
  return null;
}

function skipped(
  reason: "checksum" | "not_synthetic" | "too_large" | "too_many_pages" | "encrypted" | "malformed",
  log?: (line: string) => void,
): ProcessResult {
  log?.(`document ${reason}`);
  return {
    finish: "failed",
    modelCalled: false,
    pages: [{ page: 1, status: "failed", reason, ungrounded: [] }],
    modelVersion: null,
    promptVersion: null,
    schemaVersion: null,
  };
}

function done(finish: "ok" | "failed", modelCalled: boolean, pages: StoredPage[]): ProcessResult {
  return { finish, modelCalled, pages, modelVersion: null, promptVersion: null, schemaVersion: null };
}

function storePage(page: GroundPage, pageText: string): StoredPage {
  if (page.status === "failed") {
    const failed: StoredPage = {
      page: page.page,
      status: "failed",
      reason: safeReason(page.reason),
      attempts: page.attempts,
      model: page.model,
      prompt_version: page.promptVersion,
      schema_version: page.schemaVersion,
      ungrounded: missed(page, pageText),
    };
    return failed;
  }
  const stored: StoredPage = {
    page: page.page,
    status: "ok",
    attempts: page.attempts,
    model: page.model,
    prompt_version: page.promptVersion,
    schema_version: page.schemaVersion,
    ungrounded: missed(page, pageText),
  };
  return stored;
}

function extractionsOf(pages: readonly GroundPage[]): PageExtraction[] | null {
  const ok = pages.filter((page) => page.status === "ok");
  if (ok.length === 0) return null;
  const extractions: PageExtraction[] = [];
  for (const page of ok) {
    if (page.extraction === undefined) return null;
    extractions.push(page.extraction);
  }
  return extractions;
}

/**
 * Ungrounded means the model returned a value this page does not contain.
 * A value the model never returned is suggested_absent. An export-only element is not applicable.
 */
function missed(page: GroundPage, pageText: string): string[] {
  const ungrounded = new Set<string>();
  for (const value of page.values) {
    if (!countsAsUngrounded(value.field)) continue;
    const kind = kindOf(value.field);
    const currency = page.extraction?.currency;
    if (groundValue(pageText, value.text, kind === "money" && currency !== undefined ? { kind, currency } : { kind }) === "miss") {
      ungrounded.add(value.field);
    }
  }
  return [...ungrounded].sort();
}

function kindOf(field: string): GroundKind {
  const name = field.includes(".") ? field.slice(field.lastIndexOf(".") + 1) : field;
  if (name === "amount" || name === "rate" || name === "total_due") return "money";
  if (name === "days") return "days";
  if (name === "container" || name === "container_number") return "container";
  if (name === "charged_from" || name === "charged_to" || name.endsWith("_date")) return "date";
  if (name === "invoice_number" || name === "bl_number" || name === "currency" || name === "billing_party" || name === "billed_party") {
    return "identifier";
  }
  return "text";
}

function countsAsUngrounded(field: string): boolean {
  if (!isElementKey(field)) return true;
  const applicability = ELEMENTS[field].applicability;
  return applicability === "both" || applicability === MOVEMENT;
}

function isElementKey(field: string): field is ElementKey {
  return (ELEMENT_KEYS as readonly string[]).includes(field);
}

function safeReason(reason: string | undefined): string {
  if (reason === undefined || reason.includes("{") || reason.length > 180) return "The page did not match the schema.";
  return reason;
}
