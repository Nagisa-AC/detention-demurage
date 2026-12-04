/** Plain sentences for the upload screen. Shared by the server routes and the browser form. */
export const REFUSED = {
  invalid: "That request could not be read. Refresh the page and try again.",
  tooMany: "Upload up to 20 files at a time.",
  unavailable: "Uploads are not available right now. Try again later.",
  off: "Uploads are not turned on for your account yet.",
  notPdf: "Only PDF files can be uploaded.",
  empty: "This file is empty.",
  failed: "This file did not upload. Try again.",
} as const;

/** The reason codes staff intake and the worker write, as the customer sees them. */
export function refusalMessage(reason: string | null): string {
  if (reason === "too_large") return "This file is over 25 MB.";
  if (reason === "malformed") return "This file is not a readable PDF.";
  if (reason === "encrypted") return "This PDF is password-protected. Remove the password and try again.";
  if (reason === "too_many_pages") return "This PDF has too many pages. Split it and try again.";
  if (reason === "missing") return "This file did not arrive. Try again.";
  if (reason === "not_synthetic") return REFUSED.off;
  return "This file was not accepted.";
}
