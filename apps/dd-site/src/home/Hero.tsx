import { useRef } from "react";
import { useHeroVideo } from "./use-hero-video";
import s from "./home.module.css";

/**
 * The home hero. The headline, copy and the ship still are in the HTML and CSS. The video elements start
 * empty (`preload="none"`, no source), so no video is requested while the page loads.
 */
export function Hero({ sampleAuditHref, portalAnchor }: { sampleAuditHref: string; portalAnchor: string }) {
  const hero = useRef<HTMLElement>(null);
  const ship = useRef<HTMLVideoElement>(null);
  const water = useRef<HTMLVideoElement>(null);
  const { playing, toggle } = useHeroVideo(ship, water, hero);
  const label = playing ? "Pause animation" : "Play animation";
  return (
    <section className={s.homeHero} aria-labelledby="headline" ref={hero}>
      <div className={s["open-sea"]} aria-hidden="true">
        <video ref={water} muted loop playsInline preload="none" disablePictureInPicture tabIndex={-1} />
      </div>
      <div className={s.photo} aria-hidden="true">
        <video className={s.voyage} ref={ship} muted loop playsInline preload="none" disablePictureInPicture tabIndex={-1} />
      </div>
      <div className={s.heroCopy}>
        <div className={`${s.eye} ${s.eye_fog}`}>Independent audit of container shipping charges</div>
        <h1 className={s.homeTitle} id="headline">Pay what you owe.<br />Not a dollar more.</h1>
        <p className={s.homeLede}>We check demurrage and detention invoices for U.S. importers. Recover overcharges on past shipments and catch mistakes before you pay the next bill.</p>
        <div className={s.ctaRow}>
          <a href={sampleAuditHref} className={`${s.pill} ${s.teal} ${s.lg}`}>Get a free sample audit</a>
          <a href={portalAnchor} className={`${s.pill} ${s.outline} ${s.lg}`}>Explore the portal</a>
        </div>
        <p className={s.homeNote}>No upfront fees. You keep 75% of what we recover or stop.</p>
      </div>
      <div className={s.filmControls}>
        <button type="button" className={s.voyageToggle} aria-label={label} title={label} data-state={playing ? "playing" : "paused"} hidden={playing === null} onClick={toggle}>
          <svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
            <path className={s.pauseMark} d="M5 3h3.5v14H5zM11.5 3H15v14h-3.5z" />
            <path className={s.playMark} d="M5 3Q5 2 6 2.5l11 6.8q1 .7 0 1.4L6 17.5Q5 18 5 17Z" />
          </svg>
        </button>
      </div>
    </section>
  );
}
