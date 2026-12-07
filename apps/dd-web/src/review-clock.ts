/**
 * The review timer's clock. Pure, so tests can drive it with fake times.
 * Time counts only while the review screen is visible and someone used it in the last two minutes.
 */

/** Idle for more than this pauses the timer. */
export const IDLE_MS = 2 * 60 * 1000;
/** Counted seconds sent per heartbeat, at most. record_review_time refuses more than 60. */
export const BEAT_MAX_SECONDS = 60;
/** A heartbeat goes out once this many counted seconds are waiting. */
export const BEAT_EVERY_SECONDS = 15;
/** A gap between ticks longer than this (a sleeping laptop, a frozen tab) counts as this much at most. */
const MAX_TICK_MS = 5 * 1000;

export type ReviewClock = {
  /** The last tick time, in ms. */
  lastTick: number;
  /** The last time someone used the screen, in ms. */
  lastActivity: number;
  /** Counted ms not yet sent. */
  unsentMs: number;
  /** Seconds counted and sent in this visit. */
  sentSeconds: number;
  paused: boolean;
};

export function startClock(now: number): ReviewClock {
  return { lastTick: now, lastActivity: now, unsentMs: 0, sentSeconds: 0, paused: false };
}

export function noteActivity(clock: ReviewClock, now: number): ReviewClock {
  return { ...clock, lastActivity: Math.max(clock.lastActivity, now) };
}

/** True when time counts now: the tab is visible and the screen was used within IDLE_MS. */
export function counting(clock: ReviewClock, now: number, visible: boolean): boolean {
  return visible && now - clock.lastActivity <= IDLE_MS;
}

/**
 * Moves the clock to `now`. The time since the last tick counts only when the screen is visible and not
 * idle at `now`, and only up to the moment it went idle.
 */
export function tick(clock: ReviewClock, now: number, visible: boolean): ReviewClock {
  const from = clock.lastTick;
  if (now <= from) return clock;
  let counted = 0;
  if (visible) {
    const idleAt = clock.lastActivity + IDLE_MS;
    counted = Math.max(0, Math.min(now, idleAt) - from);
    counted = Math.min(counted, MAX_TICK_MS);
  }
  return { ...clock, lastTick: now, unsentMs: clock.unsentMs + counted, paused: !counting(clock, now, visible) };
}

/** Takes seconds off the unsent time once the database answered for them. */
export function markSent(clock: ReviewClock, seconds: number): ReviewClock {
  return { ...clock, unsentMs: Math.max(0, clock.unsentMs - seconds * 1000), sentSeconds: clock.sentSeconds + seconds };
}

/** One numbered heartbeat. A retry sends the same seq and seconds, and the database answers it once. */
export type Beat = { seq: number; seconds: number; inFlight: boolean };
export type BeatQueue = { nextSeq: number; beats: Beat[] };

export function emptyQueue(): BeatQueue {
  return { nextSeq: 1, beats: [] };
}

/** Counted whole seconds not yet in any heartbeat. */
export function unqueuedSeconds(clock: ReviewClock, queue: BeatQueue): number {
  return Math.floor(clock.unsentMs / 1000) - queue.beats.reduce((sum, beat) => sum + beat.seconds, 0);
}

/**
 * Adds heartbeats for counted seconds. On a regular tick one new beat waits until the last one is answered and
 * BEAT_EVERY_SECONDS are counted. On a flush (hide, leave, Approve) every counted second goes now, in beats of
 * at most BEAT_MAX_SECONDS, even with one in flight.
 */
export function queueBeats(clock: ReviewClock, queue: BeatQueue, flush: boolean): BeatQueue {
  if (!flush && queue.beats.length > 0) return queue;
  const beats = [...queue.beats];
  let nextSeq = queue.nextSeq;
  let left = unqueuedSeconds(clock, queue);
  if (!flush && left < BEAT_EVERY_SECONDS) return queue;
  while (left >= 1) {
    const seconds = Math.min(left, BEAT_MAX_SECONDS);
    beats.push({ seq: nextSeq, seconds, inFlight: false });
    nextSeq += 1;
    left -= seconds;
    if (!flush) break;
  }
  return { nextSeq, beats };
}

export function markInFlight(queue: BeatQueue, seq: number, inFlight: boolean): BeatQueue {
  return { ...queue, beats: queue.beats.map((beat) => (beat.seq === seq ? { ...beat, inFlight } : beat)) };
}

/** The database answered this beat (stored or refused for good): it leaves the queue and the unsent time. */
export function settleBeat(clock: ReviewClock, queue: BeatQueue, seq: number): { clock: ReviewClock; queue: BeatQueue } {
  const beat = queue.beats.find((item) => item.seq === seq);
  if (beat === undefined) return { clock, queue };
  return { clock: markSent(clock, beat.seconds), queue: { ...queue, beats: queue.beats.filter((item) => item.seq !== seq) } };
}

/** "3:42", or "1:05:09" past an hour. */
export function formatReviewTime(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = String(seconds % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}

/** "4.2 minutes". Rounded to one decimal place. Informational, never money. */
export function formatAverageMinutes(seconds: number): string {
  const tenths = Math.round(seconds / 6);
  const text = `${Math.floor(tenths / 10)}.${tenths % 10}`;
  return `${text} ${text === "1.0" ? "minute" : "minutes"}`;
}

/** The queue footer's average: invoices approved today for the chosen customer ("all" for everyone). */
export function customerAverage(rows: readonly { customer: string; reviewSeconds?: number | null }[], customer: string): number | null {
  return averageSeconds(rows.filter((row) => customer === "all" || row.customer === customer).map((row) => row.reviewSeconds));
}

/** The average of each invoice's total, over invoices that have time. Null when none do. */
export function averageSeconds(totals: readonly (number | null | undefined)[]): number | null {
  const timed = totals.filter((value): value is number => typeof value === "number" && value > 0);
  if (timed.length === 0) return null;
  return timed.reduce((sum, value) => sum + value, 0) / timed.length;
}
