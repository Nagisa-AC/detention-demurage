import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: { customerId: string; invoiceIds: readonly string[]; trigger: string; actor: string }[] = [];
let session: { name: string; sub: string | null } = { name: "Ada", sub: "sub-ada" };

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("../../../session", async (original) => ({
  ...(await original<typeof import("../../../session")>()),
  requireSession: async () => session,
}));
vi.mock("../../../review-data", () => ({ withReviewDb: async (run: (sql: unknown) => Promise<unknown>) => run({}) }));
vi.mock("../../../dispute-drafts", () => ({
  draftCandidates: async () => ["11111111-1111-4111-8111-111111111111"],
  generateDisputeDrafts: async (_sql: unknown, args: (typeof calls)[number]) => {
    calls.push(args);
    return { results: [], deferred: [] };
  },
}));

const { generateDraftsNow } = await import("./dispute-drafts-actions");
const CUSTOMER = "00000000-0000-4000-8000-0000000000aa";
const INVOICE = "00000000-0000-4000-8000-0000000000bb";

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

describe("Generate now", () => {
  beforeEach(() => {
    calls.length = 0;
    session = { name: "Ada", sub: "sub-ada" };
  });

  it("writes as the signed-in reviewer, for one invoice or for the customer's missing drafts", async () => {
    await generateDraftsNow(form({ customerId: CUSTOMER, invoiceId: INVOICE }));
    await generateDraftsNow(form({ customerId: CUSTOMER }));
    expect(calls).toEqual([
      { customerId: CUSTOMER, invoiceIds: [INVOICE], trigger: "staff_retry", actor: "Ada" },
      { customerId: CUSTOMER, invoiceIds: ["11111111-1111-4111-8111-111111111111"], trigger: "staff_retry", actor: "Ada" },
    ]);
  });

  it("writes nothing for a session without the reviewer role, like the finding actions", async () => {
    session = { name: "Ada", sub: null };
    await generateDraftsNow(form({ customerId: CUSTOMER, invoiceId: INVOICE }));
    expect(calls).toEqual([]);
  });

  it("ignores ids that are not ids", async () => {
    await generateDraftsNow(form({ customerId: "x" }));
    await generateDraftsNow(form({ customerId: CUSTOMER, invoiceId: "x" }));
    expect(calls).toEqual([]);
  });
});
