export const packageId = "dd-extract";

export { priceUsage } from "./cost.js";
export type { Priced } from "./cost.js";
export type { Usage } from "./cost.js";

export { MAX_PAGES, PageLimitError, RequestStopped, TempDirError, tempDirError } from "./errors.js";
export type { RequestGate } from "./errors.js";
export { readAnthropicPage } from "./anthropic.js";
export { extract } from "./extract.js";
export { splitPdf } from "./pdf.js";
export type { ExtractedPage, ExtractOptions, ExtractResult, PageReader, PageRecord } from "./extract.js";
export { DEFAULT_EFFORT, DEFAULT_MODEL, PROMPT_VERSION, SCHEMA_VERSION } from "./extract.js";
export type { Effort } from "./extract.js";
