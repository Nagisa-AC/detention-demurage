import { useEffect, useRef, useState, type RefObject } from "react";
import { canTravel, stepsDone, tripEnd, tripFrame, tripStep, type Backdrop, type Point } from "./trip";

const backdrops: Backdrop[] = ["sun", "city", "port", "birds", "glitter", "ripples", "wake"];

/**
 * Ties the port illustration to the scroll position. The page scrolls normally: nothing captures the wheel or
 * touch. Returns the caption to show, or null while the trip is a still picture with every caption listed
 * (before script runs, with reduced motion, or on a tiny screen). `travelling` is the class of the moving layout.
 */
export function useTrip(passage: RefObject<HTMLElement | null>, travellingClass: string): number | null {
  const [step, setStep] = useState<number | null>(null);
  const resting = useRef(new Map<Element, { transform: string | null; d: string | null }>());

  useEffect(() => {
    const trip = passage.current;
    const art = trip?.querySelector<HTMLElement>("[data-art]");
    const svg = art?.querySelector("svg");
    const probe = trip?.querySelector<HTMLElement>("[data-probe]");
    if (!trip || !art || !svg || !probe) return;
    const part = (name: string) => svg.querySelector<SVGGElement>(`[data-part="${name}"]`);
    const label = art.querySelector<HTMLElement>("[data-label]");
    const bars = [...trip.querySelectorAll<HTMLElement>("[data-bar]")];
    const cords = part("cords")?.querySelector("path") ?? null;
    const moved = [...svg.querySelectorAll<SVGElement>("[data-part]"), ...(cords ? [cords] : [])];
    const saved = resting.current;
    for (const node of moved) if (!saved.has(node)) saved.set(node, { transform: node.getAttribute("transform"), d: node.getAttribute("d") });
    const stillBox = "0 0 1440 650";
    const reduced = window.matchMedia("(prefers-reduced-motion:reduce)");
    const move = (name: string, { x, y }: Point) => part(name)?.setAttribute("transform", `translate(${x.toFixed(2)} ${y.toFixed(2)})`);
    const fade = (name: string, opacity: number) => {
      const node = part(name);
      if (node) node.style.opacity = String(opacity);
    };
    let frame = 0;
    let travelling = false;
    let range = 1;
    let size = { width: 1, height: 1 };
    let last = -1;

    const draw = () => {
      frame = 0;
      if (!travelling) return;
      const p = Math.max(0, Math.min(1, -trip.getBoundingClientRect().top / range)) * tripEnd;
      if (p === last) return;
      last = p;
      setStep(tripStep(p));
      stepsDone(p).forEach((done, index) => bars[index]?.style.setProperty("--done", String(done)));
      const scene = tripFrame(p, size.width, size.height);
      svg.setAttribute("viewBox", scene.viewBox);
      for (const name of ["ship", "load", "lift", "spreader", "land"] as const) move(name, scene[name]);
      for (const name of backdrops) move(name, scene.backdrop[name]);
      cords?.setAttribute("d", scene.cords);
      part("truck")?.setAttribute("transform", scene.truck);
      fade("truck", scene.loadOpacity);
      fade("load", scene.loadOpacity);
      fade("wake", scene.wakeOpacity);
      if (label) label.style.opacity = String(scene.loadOpacity);
      art.style.setProperty("--loadx", `${scene.label.left}%`);
      art.style.setProperty("--loady", `${scene.label.top}%`);
    };
    const rest = () => {
      setStep(null);
      svg.setAttribute("viewBox", stillBox);
      for (const [node, { transform, d }] of saved) {
        if (transform === null) node.removeAttribute("transform");
        else node.setAttribute("transform", transform);
        if (d !== null) node.setAttribute("d", d);
        (node as SVGElement).style.opacity = "";
      }
    };
    const resize = () => {
      // On phones, the browser's bars hide and show as the page scrolls, which changes innerHeight. The probe is
      // as tall as the smallest screen (100svh), which does not change, so the trip's length never jumps.
      const screen = probe.offsetHeight || window.innerHeight;
      travelling = canTravel(window.innerWidth, screen, reduced.matches);
      trip.classList.toggle(travellingClass, travelling);
      if (!travelling) return rest();
      range = Math.round(screen * 4.15);
      trip.style.setProperty("--porth", `${Math.max(screen, window.innerHeight)}px`);
      trip.style.setProperty("--distance", `${range}px`);
      size = { width: art.clientWidth, height: art.clientHeight };
      last = -1;
      draw();
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(draw);
    };
    resize();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", resize);
    reduced.addEventListener("change", resize);
    return () => {
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", resize);
      reduced.removeEventListener("change", resize);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [passage, travellingClass]);

  return step;
}
