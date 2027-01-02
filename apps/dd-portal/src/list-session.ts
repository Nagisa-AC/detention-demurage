import { createHash } from "node:crypto";
import type { PortalAccount } from "portal";

/**
 * The value saved list filters are tied to (list-memory.ts). It is a one-way hash of the session's random
 * cookie together with the signed-in account, so it changes when either changes: a new sign-in, or another
 * account under a cookie that was not cleared. The browser gets only the hash. It holds no email, sub,
 * customer id or token, and none can be worked back from it, because the cookie is 32 random bytes.
 * No cookie means no value, and then nothing is saved or restored.
 */
export function listSessionOf(cookie: string | null, account: Pick<PortalAccount, "sub" | "customer">): string | null {
  if (cookie === null || cookie.length < 32) return null;
  return createHash("sha256").update(JSON.stringify(["list-session-v1", cookie, account.sub, account.customer.customerId])).digest("base64url");
}
