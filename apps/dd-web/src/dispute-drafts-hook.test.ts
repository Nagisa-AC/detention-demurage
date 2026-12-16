import { beforeEach, describe, expect, it, vi } from "vitest";

const pending: (() => Promise<void>)[] = [];
const calls: { customerId: string; invoiceIds: readonly string[]; trigger: string; actor: string }[] = [];
let fail = false;

vi.mock("next/server", () => ({ after: (work: () => Promise<void>) => void pending.push(work) }));
vi.mock("./review-data", () => ({ withReviewDb: async (run: (sql: unknown) => Promise<unknown>) => run({}) }));
vi.mock("./dispute-drafts", () => ({
  draftCandidates: async () => ["invoice-a", "invoice-b"],
  invoiceOfFindingStatus: async (_sql: unknown, _customer: string, statusId: string) => (statusId === "status-1" ? "invoice-of-status" : null),
  generateDisputeDrafts: async (_sql: unknown, args: (typeof calls)[number]) => {
    if (fail) throw new Error("connection lost");
    calls.push(args);
    return { results: [], deferred: [] };
  },
}));

const { scheduleDisputeDrafts } = await import("./dispute-drafts-hook");

describe("dispute draft hook", () => {
  beforeEach(() => {
    pending.length = 0;
    calls.length = 0;
    fail = false;
  });

  it("does nothing until the response is sent, then generates for the customer's missing drafts", async () => {
    scheduleDisputeDrafts({ customerId: "customer-1", trigger: "publish", actor: "Ada" });
    expect(calls).toEqual([]);
    expect(pending).toHaveLength(1);
    await pending[0]?.();
    expect(calls).toEqual([{ customerId: "customer-1", invoiceIds: ["invoice-a", "invoice-b"], trigger: "publish", actor: "Ada" }]);
  });

  it("looks only at the finding's invoice after a finding step", async () => {
    scheduleDisputeDrafts({ customerId: "customer-1", trigger: "finding_status", actor: "Ada", findingStatusId: "status-1" });
    scheduleDisputeDrafts({ customerId: "customer-1", trigger: "finding_status", actor: "Ada", findingStatusId: "unknown" });
    for (const work of pending) await work();
    expect(calls.map((call) => call.invoiceIds)).toEqual([["invoice-of-status"], []]);
  });

  it("never throws back into the action that scheduled it", async () => {
    fail = true;
    scheduleDisputeDrafts({ customerId: "customer-1", trigger: "contact", actor: "Ada" });
    await expect(pending[0]?.()).resolves.toBeUndefined();
  });
});
