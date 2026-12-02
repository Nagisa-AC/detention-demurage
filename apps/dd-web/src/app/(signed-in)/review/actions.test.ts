import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SIGN_IN_AGAIN, encodeSession, setCookieReader } from "../../../session";
import { approveInvoice, markPageReviewed, reviewAction, setBillingParty, setReissueLink } from "./actions";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect ${path}`);
  },
}));

const SECRET = "test-secret-for-review-actions-000000";
const INVOICE = "00000000-0000-4000-8000-000000000001";
let savedSecret: string | undefined;

beforeEach(() => {
  savedSecret = process.env.DD_SESSION_SECRET;
  process.env.DD_SESSION_SECRET = SECRET;
});

afterEach(() => {
  if (savedSecret === undefined) delete process.env.DD_SESSION_SECRET;
  else process.env.DD_SESSION_SECRET = savedSecret;
  setCookieReader(async () => undefined);
});

/** A cookie written before sessions carried the reviewer id. */
function oldCookie(): string {
  const body = Buffer.from(
    JSON.stringify({ name: "Reviewer", exp: Math.floor(Date.now() / 1000) + 60, mfa: true }),
    "utf8",
  ).toString("base64url");
  return `${body}.${createHmac("sha256", SECRET).update(body).digest("base64url")}`;
}

describe("approveInvoice", () => {
  it("asks to sign in again before approving when the session has no reviewer id", async () => {
    setCookieReader(async () => oldCookie());
    const result = await approveInvoice(INVOICE, "0", "sample_line", 1);
    expect(result).toEqual({ message: SIGN_IN_AGAIN });
  });
});

describe("review actions", () => {
  it("refuse a session without a reviewer id and ask to sign in again", async () => {
    setCookieReader(async () => oldCookie());
    const command = { kind: "element", key: "dispute_contact", action: "confirm_absent" };
    expect(await reviewAction(INVOICE, "0", command)).toEqual({ message: SIGN_IN_AGAIN });
    expect(await markPageReviewed(INVOICE, 1)).toEqual({ message: SIGN_IN_AGAIN });
    expect(await setBillingParty(INVOICE, "0", "sample_line", false)).toEqual({ message: SIGN_IN_AGAIN });
    expect(await setReissueLink(INVOICE, "00000000-0000-4000-8000-000000000002", "Replaces the first one.")).toEqual({
      message: SIGN_IN_AGAIN,
    });
  });

  it("refuse a command that is not in the exact shape before touching the database", async () => {
    setCookieReader(async () =>
      encodeSession({ name: "Reviewer", sub: "sub-reviewer", exp: Math.floor(Date.now() / 1000) + 60, mfa: true }, SECRET),
    );
    expect(await reviewAction(INVOICE, "0", { kind: "element", key: "not_a_key", action: "verify", page: 1 })).toEqual({
      message: "That review action is not known.",
    });
    expect(
      await reviewAction(INVOICE, "0", { kind: "header", field: "currency", action: "correct", value: "EUR", page: 0 }),
    ).toEqual({ message: "That review action is not known." });
    expect(
      await reviewAction(INVOICE, "-1", { kind: "element", key: "dispute_contact", action: "confirm_absent" }),
    ).toEqual({ message: "This invoice changed. Reload it and try again." });
    for (const command of [
      { kind: "element", key: "bl_number", action: "remove_value" },
      { kind: "element", key: "dispute_timeframes", action: "attest_not_printed" },
      { kind: "restore", seq: 1 },
      { kind: "repoint", seq: 1, basis: "printed_twice", note: "Points at nothing now." },
      { kind: "repoint", seq: 1, basis: "not_a_charge", basisRef: "ln_1", note: "Points at nothing now." },
    ]) {
      expect(await reviewAction(INVOICE, "0", command)).toEqual({ message: "That review action is not known." });
    }
  });
});
