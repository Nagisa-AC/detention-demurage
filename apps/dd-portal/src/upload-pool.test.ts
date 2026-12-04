import { describe, expect, it } from "vitest";
import { inPool } from "./upload-pool";

describe("inPool", () => {
  it("finishes every file when one of them throws", async () => {
    const done: number[] = [];
    await inPool(3, [1, 2, 3, 4, 5, 6, 7], async (n) => {
      await new Promise((resolve) => setTimeout(resolve, n % 3));
      if (n === 2) throw new Error("network");
      done.push(n);
    });
    expect(done.sort()).toEqual([1, 3, 4, 5, 6, 7]);
  });

  it("never runs more than the pool size at once", async () => {
    let active = 0;
    let peak = 0;
    await inPool(2, [1, 2, 3, 4, 5], async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
    });
    expect(peak).toBe(2);
  });
});
