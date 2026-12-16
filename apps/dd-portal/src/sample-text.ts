/** Words for the public sample audit page. Shared by the page, the browser form and the server routes. No server imports. */

/**
 * The confidentiality statement the sender must tick. PLACEHOLDER: the owner supplies the final wording.
 * Each submission stores `version` and the time it was accepted. A production deployment refuses to take
 * submissions while `final` is false, so the page cannot go live with this text.
 * When the final wording arrives: replace `text`, give it a new `version`, set `final: true`.
 */
export const SAMPLE_STATEMENT = {
  version: "placeholder-2026-12-16",
  final: false,
  text: "I am allowed to share these invoices, and I agree that Tidemark may read them to prepare my sample audit. (Placeholder wording.)",
} as const;

export const SAMPLE_HEADLINE = "Send us 5–10 invoices. We’ll show you what you overpaid.";
export const SAMPLE_SUB = "A person reviews every one. Results in 3 business days.";
export const SAMPLE_FEWER = "Fewer than five is fine. Send what you have, up to 10 PDFs.";
export const SAMPLE_CLOCK = "The 3 business days start when we have enough documents to review.";
/** No exact deletion time: storage removes files in a daily pass, so the day is approximate. */
export const SAMPLE_RETENTION = "We delete sample audit files after about 30 days unless you become a customer.";
/** Shown beside the form (E3). Staff see repeat requests and may decline them; nothing is refused automatically. */
export const SAMPLE_ONE_PER_COMPANY = "One complimentary sample audit per company, covering up to 10 invoices. No commitment. We may decline repeat requests.";
export const SAMPLE_REASSURANCE = "No charge and no commitment. We never contact a carrier without your written authorization.";
export const SAMPLE_LIMITS_HINT = "PDFs, any carrier · up to 25 MB each, 100 MB together";
export const SAMPLE_STILL_CHECKING = "Still checking your files. This can take up to two minutes.";

export const SAMPLE_REFUSED = {
  invalid: "That request could not be read. Refresh the page and try again.",
  fields: "Enter your work email, your name and your company.",
  email: "Enter a valid work email.",
  statement: "Tick the box to confirm you can share these invoices.",
  noFiles: "Add at least one PDF invoice.",
  tooMany: "Send up to 10 files.",
  tooBig: "These files are over 100 MB together. Send fewer or smaller files.",
  badFile: "One of these files can't be sent. Remove it and try again.",
  limited: "We've had too many requests today. Try again tomorrow, or email us.",
  unavailable: "The sample audit form is not available right now. Try again later, or email us.",
  notFound: "We couldn't find that request. Refresh the page and start again.",
  closed: "This request is already being checked, so no more files can be added.",
  expired: "This request took too long. Refresh the page and start again.",
  signLimit: "This file was tried too many times. Refresh the page and start again.",
  busy: "We're still checking your files. Try again in a moment.",
  retry: "We couldn't finish checking your files. Try again.",
  resume:
    "We couldn't finish checking your files yet. They are uploaded, so nothing needs to be sent again. Wait two minutes, then press “Finish sending”.",
} as const;

export function sampleFileMessage(reason: string | null): string {
  if (reason === "too_large") return "This file is over the size limit.";
  if (reason === "malformed") return "This file is not a readable PDF.";
  if (reason === "missing") return "This file did not arrive.";
  return "We couldn't accept this file.";
}

/** The honeypot field. A person never sees it. A filled one is answered like a success and dropped. */
export const SAMPLE_TRAP_FIELD = "website";
