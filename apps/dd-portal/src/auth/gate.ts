/** Pages that do not need a portal session. */
const OPEN = new Set(["/sign-in", "/sign-in/code", "/sign-out"]);

/** Where to send a request that has no verified portal ID token. */
export function unsignedRedirect(pathname: string, hasIdToken: boolean): string | null {
  if (OPEN.has(pathname) || pathname.startsWith("/sign-in/")) return null;
  if (!hasIdToken) return "/sign-in";
  return null;
}

/** Download routes answer 401 when signed out, instead of sending the browser to sign-in. */
export function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

/**
 * The public sample audit: its page and its API. No sign-in, and the middleware does not read, refresh or
 * clear session cookies for these. Exact matches, plus the API prefix with its slash: /sample-audit-x,
 * /sample-audit/x and /api/sample-auditx still need a session.
 */
export function isPublicPath(pathname: string): boolean {
  return pathname === "/sample-audit" || pathname === "/api/sample-audit" || pathname.startsWith("/api/sample-audit/");
}
