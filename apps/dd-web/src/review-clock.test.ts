import { describe, expect, it } from "vitest";
import {
  IDLE_MS,
  averageSeconds,
  customerAverage,
  emptyQueue,
  formatAverageMinutes,
  formatReviewTime,
  markInFlight,
  noteActivity,
  queueBeats,
  settleBeat,
  unqueuedSeconds,
  startClock,
  tick,
  type ReviewClock,
} from "./review-clock";

/** Ticks once a second from `from` to `to`, the way the review screen does. */
function run(clock: ReviewClock, from: number, to: number, visible: boolean, active = false): ReviewClock {
  let next = clock;
  for (let now = from + 1000; now <= to; now += 1000) {
    if (active) next = noteActivity(next, now);
    next = tick(next, now, visible);
  }
  return next;
}

const seconds = (clock: ReviewClock) => Math.floor(clock.unsentMs / 1000) + clock.sentSeconds;

describe("review clock", () => {
  it("counts time while the screen is visible and in use", () => {
    const clock = run(startClock(0), 0, 90_000, true, true);
    expect(seconds(clock)).toBe(90);
    expect(clock.paused).toBe(false);
  });

  it("does not count time while the tab is hidden", () => {
    let clock = run(startClock(0), 0, 30_000, true, true);
    clock = run(clock, 30_000, 330_000, false);
    expect(seconds(clock)).toBe(30);
    expect(clock.paused).toBe(true);
    // Back on the tab: counting starts again.
    clock = noteActivity(clock, 331_000);
    clock = run(clock, 330_000, 340_000, true, true);
    expect(seconds(clock)).toBe(40);
  });

  it("stops counting after two minutes without input, and starts again on input", () => {
    let clock = run(startClock(0), 0, 10_000, true, true);
    // Visible but nobody touches it for ten minutes: only the first two minutes count.
    clock = run(clock, 10_000, 610_000, true);
    expect(seconds(clock)).toBe(10 + IDLE_MS / 1000);
    expect(clock.paused).toBe(true);
    clock = noteActivity(clock, 611_000);
    clock = run(clock, 610_000, 620_000, true, true);
    // Ticks at 611 s through 620 s, all after the input.
    expect(seconds(clock)).toBe(10 + IDLE_MS / 1000 + 10);
    expect(clock.paused).toBe(false);
  });

  it("counts a long gap between ticks (a sleeping laptop) as a few seconds at most", () => {
    const clock = tick(startClock(0), 3_600_000, true);
    expect(clock.unsentMs).toBeLessThanOrEqual(5_000);
  });

  it("numbers heartbeats, keeps a failed one for a retry with the same number, and flushes past one in flight", () => {
    let clock = run(startClock(0), 0, 14_000, true, true);
    let queue = emptyQueue();
    // Fewer than 15 counted seconds: nothing yet on a tick, everything on a flush.
    expect(queueBeats(clock, queue, false)).toBe(queue);
    expect(queueBeats(clock, queue, true).beats).toEqual([{ seq: 1, seconds: 14, inFlight: false }]);
    clock = run(clock, 14_000, 100_000, true, true);
    queue = queueBeats(clock, queue, false);
    expect(queue.beats).toEqual([{ seq: 1, seconds: 60, inFlight: false }]);
    queue = markInFlight(queue, 1, true);
    // A regular tick waits for the answer.
    expect(queueBeats(clock, queue, false)).toBe(queue);
    // A failed send keeps seq 1 for the retry.
    queue = markInFlight(queue, 1, false);
    expect(queue.beats).toEqual([{ seq: 1, seconds: 60, inFlight: false }]);
    // Hiding the tab with seq 1 in flight still sends the rest, under the next number.
    queue = markInFlight(queue, 1, true);
    queue = queueBeats(clock, queue, true);
    expect(queue.beats).toEqual([
      { seq: 1, seconds: 60, inFlight: true },
      { seq: 2, seconds: 40, inFlight: false },
    ]);
    expect(unqueuedSeconds(clock, queue)).toBe(0);
    // Answers settle each beat once.
    let settled = settleBeat(clock, queue, 1);
    settled = settleBeat(settled.clock, settled.queue, 1);
    settled = settleBeat(settled.clock, settled.queue, 2);
    expect(settled.queue.beats).toEqual([]);
    expect(settled.clock.sentSeconds).toBe(100);
    expect(seconds(settled.clock)).toBe(100);
  });

  it("averages the queue footer over the chosen customer only", () => {
    const rows = [
      { customer: "Harbor Home Goods", reviewSeconds: 240 },
      { customer: "Harbor Home Goods", reviewSeconds: 300 },
      { customer: "Acme Imports", reviewSeconds: 60 },
      { customer: "Acme Imports", reviewSeconds: null },
      { customer: "Blue Fin", reviewSeconds: null },
    ];
    expect(formatAverageMinutes(required(customerAverage(rows, "all")))).toBe("3.3 minutes");
    expect(formatAverageMinutes(required(customerAverage(rows, "Harbor Home Goods")))).toBe("4.5 minutes");
    expect(formatAverageMinutes(required(customerAverage(rows, "Acme Imports")))).toBe("1.0 minute");
    expect(customerAverage(rows, "Blue Fin")).toBeNull();
    expect(customerAverage(rows, "Nobody")).toBeNull();
  });

  it("formats times and averages", () => {
    expect(formatReviewTime(222)).toBe("3:42");
    expect(formatReviewTime(5)).toBe("0:05");
    expect(formatReviewTime(3909)).toBe("1:05:09");
    expect(formatAverageMinutes(252)).toBe("4.2 minutes");
    expect(formatAverageMinutes(60)).toBe("1.0 minute");
    expect(averageSeconds([120, null, 0, 240])).toBe(180);
    expect(averageSeconds([null, undefined])).toBeNull();
  });
});

function required(value: number | null): number {
  if (value === null) throw new Error("expected a number");
  return value;
}
