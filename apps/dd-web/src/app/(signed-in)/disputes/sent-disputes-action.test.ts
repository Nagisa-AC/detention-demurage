import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewSql } from "../../../review-data";

const asked: unknown[][] = [];
let fails = false;
const requireSession = vi.fn(async () => ({}));
vi.mock("../../../session", () => ({ requireSession }));
vi.mock("../../../review-data", () => ({
  withReviewDb: async (run: (sql: ReviewSql) => Promise<unknown>) =>
    run({
      query: async (_text: string, values?: readonly unknown[]) => {
        asked.push([...(values ?? [])]);
        if (fails) throw new Error(`failed near ${String(values?.[1])}`);
        return { rows: [{ v: { total: 0, rows: [] } }] as never[] };
      },
    }),
}));
const { searchSentDisputes } = await import("./sent-disputes-action");

const CUSTOMER = "11111111-1111-4111-8111-111111111111";

function form(values: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(values)) data.set(name, value);
  return data;
}

describe("searching sent disputes", () => {
  afterEach(() => {
    asked.length = 0;
    fails = false;
  });

  it("searches every customer, or only the page's one, and never widens a bad id to everyone", async () => {
    expect(await searchSentDisputes(null, form({ search: "TM-1" }))).toEqual({ result: { total: 0, rows: [] } });
    await searchSentDisputes(null, form({ search: "TM-1", customerId: CUSTOMER }));
    expect(asked).toEqual([
      [null, "TM-1"],
      [CUSTOMER, "TM-1"],
    ]);
    expect(await searchSentDisputes(null, form({ search: "TM-1", customerId: "" }))).toEqual({ result: { total: 0, rows: [] } });
    expect(asked).toHaveLength(2);
    expect(requireSession).toHaveBeenCalledTimes(3);
  });

  it("goes back to the page's own list for a blank search and for Show all", async () => {
    expect(await searchSentDisputes(null, form({ search: "  " }))).toBeNull();
    expect(await searchSentDisputes(null, form({ search: "TM-1", clear: "1" }))).toBeNull();
    expect(asked).toEqual([]);
  });

  it("logs nothing and repeats nothing of the search when it fails", async () => {
    const spies = (["log", "info", "warn", "error"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => undefined));
    fails = true;
    expect(await searchSentDisputes(null, form({ search: "dana@acme.test" }))).toEqual({ message: "The search could not run. Try again." });
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
    // The session check logs its path only, and the path holds no search text.
    expect(requireSession).toHaveBeenLastCalledWith({ path: "/disputes/search" });
  });
});
