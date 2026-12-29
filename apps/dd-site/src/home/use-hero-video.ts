import { useEffect, useRef, useState, type RefObject } from "react";
import { homeMedia } from "../seo";

/** Phones and short touch screens get the small files. The same query picks the small still in the CSS. */
export const smallScreen = "(max-width: 760px), (pointer: coarse) and (max-height: 500px)";
/** Every screen `smallScreen` does not match. */
export const largeScreen = "(not (max-width: 760px)) and (not ((pointer: coarse) and (max-height: 500px)))";
export const media = homeMedia;

type SaveData = { saveData?: boolean; addEventListener?: (type: "change", listener: () => void) => void; removeEventListener?: (type: "change", listener: () => void) => void };

/** Whether the visitor has asked for less motion or less data. Then nothing plays, and no video is fetched, until they press Play. */
function asksForLess(): boolean {
  const connection = (navigator as Navigator & { connection?: SaveData }).connection;
  return matchMedia("(prefers-reduced-motion: reduce)").matches || matchMedia("(prefers-reduced-data: reduce)").matches || connection?.saveData === true;
}

export type HeroVideo = {
  /** `null` until the script has started, and again if the video cannot play: the pause button is hidden then. */
  playing: boolean | null;
  toggle: () => void;
};

/**
 * Plays the ship video over its still. The still is a CSS background, so it shows before any script runs.
 * The video files are requested only after the still has been decoded and painted, and only when allowed.
 */
export function useHeroVideo(ship: RefObject<HTMLVideoElement | null>, water: RefObject<HTMLVideoElement | null>, hero: RefObject<HTMLElement | null>): HeroVideo {
  const [playing, setPlaying] = useState<boolean | null>(null);
  const toggleRef = useRef<() => void>(() => {});

  useEffect(() => {
    const movie = ship.current;
    const wave = water.current;
    if (!movie) return;
    const size = matchMedia(smallScreen).matches ? "-small" : "";
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    const connection = (navigator as Navigator & { connection?: SaveData }).connection;
    let preference: boolean | null = null; // the visitor's own choice, once they press the button
    let painted = false;
    let visible = true;
    let blocked = false;
    let failed = false;
    let disposed = false;
    let generation = 0;

    const sync = () => {
      if (disposed) return;
      const current = ++generation;
      const wanted = (preference ?? !asksForLess()) && !blocked && !failed;
      setPlaying(failed ? null : wanted);
      if (!wanted || !visible || document.hidden) {
        wave?.pause();
        movie.pause();
        return;
      }
      if (!painted) return;
      movie.muted = true; // React does not write the muted attribute into the HTML
      if (!movie.getAttribute("src")) movie.src = `${media}/underway${size}.mp4`;
      if (wave) {
        wave.muted = true;
        if (!wave.getAttribute("src")) wave.src = `${media}/underway-water${size}.mp4`;
        wave.play().catch(() => {});
      }
      movie.play().catch(() => {
        if (disposed || current !== generation || movie.error) return;
        // Some devices require a tap even for silent inline video.
        wave?.pause();
        blocked = true;
        setPlaying(false);
      });
    };

    const onError = () => {
      if (failed) return;
      failed = true;
      movie.removeAttribute("src");
      movie.load(); // back to the still
      sync();
    };
    const onWaterPlaying = () => wave?.setAttribute("data-ready", "");
    const onWaterError = () => wave?.removeAttribute("data-ready");
    const systemChange = () => {
      preference = null;
      blocked = false;
      sync();
    };
    toggleRef.current = () => {
      preference = blocked || !(preference ?? !asksForLess());
      blocked = false;
      sync();
    };

    const observer = "IntersectionObserver" in window
      ? new IntersectionObserver((entries) => {
          const next = entries[entries.length - 1]?.isIntersecting ?? true;
          if (visible !== next) {
            visible = next;
            sync();
          }
        })
      : null;
    if (hero.current) observer?.observe(hero.current);
    movie.addEventListener("error", onError);
    wave?.addEventListener("playing", onWaterPlaying);
    wave?.addEventListener("error", onWaterError);
    document.addEventListener("visibilitychange", sync);
    reduced.addEventListener("change", systemChange);
    connection?.addEventListener?.("change", systemChange);

    // Decode the still, then let a full paint happen, before any video is requested.
    const still = new Image();
    still.src = `${media}/underway${size}.webp`;
    const afterPaint = () => requestAnimationFrame(() => requestAnimationFrame(() => {
      painted = true;
      sync();
    }));
    still.decode().then(afterPaint, afterPaint);
    sync();

    return () => {
      disposed = true;
      observer?.disconnect();
      movie.removeEventListener("error", onError);
      wave?.removeEventListener("playing", onWaterPlaying);
      wave?.removeEventListener("error", onWaterError);
      document.removeEventListener("visibilitychange", sync);
      reduced.removeEventListener("change", systemChange);
      connection?.removeEventListener?.("change", systemChange);
      for (const player of [movie, wave]) {
        if (!player) continue;
        player.pause();
        player.removeAttribute("src");
        player.load();
      }
    };
  }, [ship, water, hero]);

  return { playing, toggle: () => toggleRef.current() };
}
