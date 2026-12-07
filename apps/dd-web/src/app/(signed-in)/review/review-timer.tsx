"use client";

import { useEffect, useRef, useState } from "react";
import {
  emptyQueue,
  formatReviewTime,
  markInFlight,
  noteActivity,
  queueBeats,
  settleBeat,
  startClock,
  tick,
  type BeatQueue,
  type ReviewClock,
} from "../../../review-clock";
import styles from "./review.module.css";

const ACTIVITY = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "scroll"] as const;
/** How long Approve waits for the last heartbeat before it goes ahead anyway. */
const FLUSH_WAIT_MS = 2000;

type Status = "logged" | "paused" | "not saved";

/** The open timer's flush, so Approve can send the last seconds first. One review screen is open at a time. */
let activeFlush: (() => Promise<void>) | null = null;

/**
 * Sends every counted second now and waits for the answers, at most FLUSH_WAIT_MS. Never throws and never
 * holds up approval for longer than that: review time is informational.
 */
export async function flushReviewTime(): Promise<void> {
  const flush = activeFlush;
  if (flush === null) return;
  await Promise.race([flush().catch(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, FLUSH_WAIT_MS))]);
}

/**
 * "⏱ 3:42 on this invoice · logged". Counts only while the tab is visible and the screen was used in the
 * last two minutes, and sends counted seconds as numbered heartbeats. With `running` false (approved,
 * replaced or set aside) it shows the stored time and does not count.
 *
 * Leaving is best effort: on hide and pagehide the counted seconds go out with keepalive, even when a
 * heartbeat is in flight. A request the browser drops while the page closes loses those few seconds.
 */
export function ReviewTimer({
  customerId,
  invoiceId,
  savedSeconds,
  running,
}: {
  customerId: string;
  invoiceId: string;
  savedSeconds: number;
  running: boolean;
}) {
  const clock = useRef<ReviewClock | null>(null);
  const queue = useRef<BeatQueue>(emptyQueue());
  const visit = useRef<string | null>(null);
  // Seconds this visit stored since the page last rendered savedSeconds. A refresh brings them in savedSeconds.
  const [storedSinceRender, setStoredSinceRender] = useState(0);
  const [unsent, setUnsent] = useState(0);
  const [status, setStatus] = useState<Status>("logged");

  useEffect(() => {
    setStoredSinceRender(0);
  }, [savedSeconds]);

  useEffect(() => {
    if (!running) return;
    const visible = () => document.visibilityState === "visible";
    clock.current = startClock(Date.now());
    queue.current = emptyQueue();
    visit.current = crypto.randomUUID();

    const show = () => {
      if (clock.current !== null) setUnsent(Math.floor(clock.current.unsentMs / 1000));
    };
    const settle = (seq: number, stored: number) => {
      if (clock.current === null) return;
      const next = settleBeat(clock.current, queue.current, seq);
      clock.current = next.clock;
      queue.current = next.queue;
      setStoredSinceRender((value) => value + stored);
      show();
    };
    const sendOne = async (seq: number, seconds: number): Promise<void> => {
      queue.current = markInFlight(queue.current, seq, true);
      try {
        const response = await fetch(`/api/review/${customerId}/invoices/${invoiceId}/time`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ visit: visit.current, seq, seconds }),
          keepalive: true,
        });
        if (response.ok) {
          const body = (await response.json()) as { stored?: unknown };
          settle(seq, typeof body.stored === "number" ? body.stored : 0);
          setStatus((value) => (value === "not saved" ? "logged" : value));
          return;
        }
        // Refused for good (bad request, wrong invoice): drop it rather than retry forever.
        if (response.status >= 400 && response.status < 500 && response.status !== 401 && response.status !== 408 && response.status !== 429) {
          settle(seq, 0);
          return;
        }
        throw new Error(String(response.status));
      } catch {
        // Kept with the same seq; the next tick retries it and the database answers it once.
        queue.current = markInFlight(queue.current, seq, false);
        setStatus("not saved");
      }
    };
    const sendWaiting = (flush: boolean): Promise<void> => {
      if (clock.current === null) return Promise.resolve();
      queue.current = queueBeats(clock.current, queue.current, flush);
      const waiting = queue.current.beats.filter((beat) => !beat.inFlight);
      return Promise.all(waiting.map((beat) => sendOne(beat.seq, beat.seconds))).then(() => undefined);
    };
    const advance = () => {
      if (clock.current === null) return;
      clock.current = tick(clock.current, Date.now(), visible());
      show();
      const paused = clock.current.paused;
      setStatus((value) => (value === "not saved" ? value : paused ? "paused" : "logged"));
    };
    const onTick = () => {
      advance();
      void sendWaiting(false);
    };
    const onActivity = () => {
      if (clock.current !== null) clock.current = noteActivity(clock.current, Date.now());
    };
    const flush = (): Promise<void> => {
      advance();
      return sendWaiting(true);
    };
    const onVisibility = () => (visible() ? onActivity() : void flush());
    const onHide = () => void flush();

    activeFlush = flush;
    const timer = window.setInterval(onTick, 1000);
    for (const name of ACTIVITY) window.addEventListener(name, onActivity, { passive: true, capture: true });
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onHide);
    return () => {
      window.clearInterval(timer);
      for (const name of ACTIVITY) window.removeEventListener(name, onActivity, { capture: true });
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onHide);
      if (activeFlush === flush) activeFlush = null;
      void flush();
    };
  }, [customerId, invoiceId, running]);

  const shown = savedSeconds + storedSinceRender + (running ? unsent : 0);
  const label = running ? status : "stopped";
  return (
    <span className={styles.timer} role="timer" aria-label={`${formatReviewTime(shown)} on this invoice, ${label}`}>
      <span aria-hidden="true">⏱</span>
      {formatReviewTime(shown)} on this invoice · {label}
    </span>
  );
}
