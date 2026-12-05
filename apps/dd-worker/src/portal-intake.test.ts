import { describe, expect, it } from "vitest";
import { serveOnce } from "./portal-intake.js";

describe("serveOnce", () => {
  it("alternates one portal intake with one run when both queues are full", async () => {
    let uploads = 4;
    let runs = 4;
    const order: string[] = [];
    const step = () =>
      serveOnce({
        intake: async () => {
          if (uploads === 0) return "idle";
          uploads -= 1;
          order.push("intake");
          return "accepted";
        },
        run: async () => {
          if (runs === 0) return "idle";
          runs -= 1;
          order.push("run");
          return "finished";
        },
        log: () => undefined,
      });
    const outcomes: string[] = [];
    for (let i = 0; i < 6; i += 1) outcomes.push(await step());
    expect(order).toEqual(["intake", "run", "intake", "run", "intake", "run", "intake", "run"]);
    expect(outcomes).toEqual(["worked", "worked", "worked", "worked", "idle", "idle"]);
  });

  it("still runs the extraction queue when an intake throws", async () => {
    const log: string[] = [];
    let ran = 0;
    const outcome = await serveOnce({
      intake: async () => {
        throw new TypeError("database went away");
      },
      run: async () => {
        ran += 1;
        return "finished";
      },
      log: (line) => log.push(line),
    });
    expect(ran).toBe(1);
    expect(outcome).toBe("worked");
    expect(log).toEqual(["upload failed TypeError"]);
  });
});
