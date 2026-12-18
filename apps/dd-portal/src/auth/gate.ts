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
 * The public sample audit (its page and its API), the private sample report link (its page and its route, exact
 * paths only) and the tab icon. No sign-in, and the middleware does not
 * read, refresh or clear session cookies for these. Exact matches, plus the sample API prefix with its slash:
 * /sample-audit-x, /sample-audit/x, /api/sample-auditx and /icon.svg/x still need a session.
 */
export function isPublicPath(pathname: string): boolean {
  return (
    pathname === "/sample-audit" ||
    pathname === "/sample-report" ||
    pathname === "/api/sample-report" ||
    pathname === "/api/sample-audit" ||
    pathname.startsWith("/api/sample-audit/") ||
    pathname === ICON_PATH
  );
}

/** The tab icon, from app/icon.svg. Browsers fetch it signed out too, from the sign-in page. */
export const ICON_PATH = "/icon.svg";
