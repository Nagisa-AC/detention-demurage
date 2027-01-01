import { useEffect, useRef, useState, type MouseEvent, type RefObject } from "react";
import { currentStage, stageMotion, stepPortion } from "./walk";

/** The layout with a side-by-side document, for readers who have not asked for less motion. */
const movingLayout = "(min-width:921px) and (prefers-reduced-motion:no-preference)";

/**
 * Keeps the rail on the stage being read, and moves the documents as the page scrolls. The page scrolls
 * normally: nothing captures the wheel or touch. `current` is null until script runs.
 */
export function useWalk(root: RefObject<HTMLDivElement | null>): { current: number | null; goTo: (index: number, event: MouseEvent) => void } {
  const [current, setCurrent] = useState<number | null>(null);
  const moving = useRef<MediaQueryList | null>(null);

  useEffect(() => {
    const voyage = root.current;
    const rail = voyage?.querySelector<HTMLElement>("[data-rail]");
    if (!voyage || !rail) return;
    const stages = [...voyage.querySelectorAll<HTMLElement>("[data-stage]")];
    const steps = [...voyage.querySelectorAll<HTMLElement>("[data-step]")];
    const canMove = window.matchMedia(movingLayout);
    moving.current = canMove;
    let frame = 0;
    // On a very short screen the rail scrolls away, so it covers nothing.
    const railHeight = () => (getComputedStyle(rail).position === "sticky" ? rail.offsetHeight : 0);
    const render = () => {
      frame = 0;
      const covered = railHeight();
      const boxes = stages.map((stage) => stage.getBoundingClientRect());
      setCurrent(currentStage(boxes, covered, window.innerHeight));
      boxes.forEach((box, index) => {
        steps[index]?.style.setProperty("--portion", String(canMove.matches ? stepPortion(box, covered, window.innerHeight) : 1));
        if (!canMove.matches || box.bottom < 0 || box.top > window.innerHeight) return;
        const { lift, solid, marker } = stageMotion(box, covered, window.innerHeight);
        const style = stages[index]?.style;
        style?.setProperty("--lift", `${lift.toFixed(1)}px`);
        style?.setProperty("--solid", String(solid));
        style?.setProperty("--marker", `${marker}%`);
      });
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(render);
    };
    const measure = () => {
      voyage.style.setProperty("--railheight", `${railHeight()}px`);
      schedule();
    };
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", measure);
    canMove.addEventListener("change", measure);
    const resized = "ResizeObserver" in window ? new ResizeObserver(measure) : null;
    resized?.observe(rail);
    measure();
    return () => {
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", measure);
      canMove.removeEventListener("change", measure);
      resized?.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [root]);

  /** A plain click moves focus to the stage's heading and scrolls there. A modified click stays the browser's. */
  const goTo = (index: number, event: MouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const stage = root.current?.querySelectorAll<HTMLElement>("[data-stage]")[index];
    if (!stage) return;
    event.preventDefault();
    stage.querySelector("h2")?.focus({ preventScroll: true });
    stage.scrollIntoView({ block: "start", behavior: moving.current?.matches ? "smooth" : "instant" });
  };
  return { current, goTo };
}
