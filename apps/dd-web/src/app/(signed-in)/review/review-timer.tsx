"use client";

import { useEffect, useRef, useState } from "react";
import {
  beatSeconds,
  formatReviewTime,
  markSent,
  noteActivity,
  startClock,
  tick,
  type ReviewClock,
} from "../../../review-clock";
import styles from "./review.module.css";

const ACTIVITY = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "scroll"] as const;

type Status = "logged" | "paused" | "not saved";

/**
 * "⏱ 3:42 on this invoice · logged". Counts only while the tab is visible and the screen was used in the
 * last two minutes, and sends counted seconds to the database as heartbeats. Informational: nothing reads
 * it for approval or money.
 */
export function ReviewTimer({ customerId, invoiceId, savedSeconds }: { customerId: string; invoiceId: string; savedSeconds: number }) {
  const clock = useRef<ReviewClock | null>(null);
  const visit = useRef<string | null>(null);
  const sending = useRef(false);
  // Seconds this visit stored since the page last rendered savedSeconds. A refresh brings them in savedSeconds.
  const [storedSinceRender, setStoredSinceRender] = useState(0);
  const [unsent, setUnsent] = useState(0);
  const [status, setStatus] = useState<Status>("logged");

  useEffect(() => {
    setStoredSinceRender(0);
  }, [savedSeconds]);

  useEffect(() => {
    const visible = () => document.visibilityState === "visible";
    clock.current = startClock(Date.now());
    visit.current = crypto.randomUUID();

    const send = (min: number) => {
      const current = clock.current;
      const id = visit.current;
      if (current === null || id === null || sending.current) return;
      const seconds = beatSeconds(current, min);
      if (seconds === 0) return;
      sending.current = true;
      fetch(`/api/review/${customerId}/invoices/${invoiceId}/time`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ visit: id, seconds }),
        keepalive: true,
      })
        .then(async (response) => {
          if (!response.ok) throw new Error(String(response.status));
          const body = (await response.json()) as { stored?: unknown };
          const stored = typeof body.stored === "number" ? body.stored : 0;
          if (clock.current !== null) clock.current = markSent(clock.current, seconds);
          setStoredSinceRender((value) => value + stored);
          setStatus((value) => (value === "not saved" ? "logged" : value));
        })
        .catch(() => setStatus("not saved"))
        .finally(() => {
          sending.current = false;
          if (clock.current !== null) setUnsent(Math.floor(clock.current.unsentMs / 1000));
        });
    };

    const advance = () => {
      if (clock.current === null) return;
      clock.current = tick(clock.current, Date.now(), visible());
      setUnsent(Math.floor(clock.current.unsentMs / 1000));
      const paused = clock.current.paused;
      setStatus((value) => (value === "not saved" ? value : paused ? "paused" : "logged"));
    };
    const onTick = () => {
      advance();
      send(15);
    };
    const onActivity = () => {
      if (clock.current !== null) clock.current = noteActivity(clock.current, Date.now());
    };
    const onHide = () => {
      advance();
      // Whatever is counted goes now: the tab may not come back.
      send(1);
    };
    const onVisibility = () => (visible() ? onActivity() : onHide());

    const timer = window.setInterval(onTick, 1000);
    for (const name of ACTIVITY) window.addEventListener(name, onActivity, { passive: true, capture: true });
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onHide);
    return () => {
      window.clearInterval(timer);
      for (const name of ACTIVITY) window.removeEventListener(name, onActivity, { capture: true });
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onHide);
      onHide();
    };
  }, [customerId, invoiceId]);

  const shown = savedSeconds + storedSinceRender + unsent;
  return (
    <span className={styles.timer} role="timer" aria-label={`${formatReviewTime(shown)} on this invoice, ${status}`}>
      <span aria-hidden="true">⏱</span>
      {formatReviewTime(shown)} on this invoice · {status}
    </span>
  );
}
