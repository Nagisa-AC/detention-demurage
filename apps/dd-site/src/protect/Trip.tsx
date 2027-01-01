import { useRef } from "react";
import t from "../inner/inner.module.css";
import { cx, Kicker, SoonLabel } from "../inner/parts";
import { PortScene } from "./PortScene";
import { useTrip } from "./use-trip";
import s from "./protect.module.css";

/** One container's trip, from the ship to the empty return. `place` is its step on the line below the picture. */
const shots = [
  { place: "At sea", label: "Est. arrival Dec 3", title: "Live tracking for every container.", body: "Follow each container from the ship to the empty return. Act before a charge starts." },
  { place: "At port", label: "Unloading", title: "Off the ship at Port Newark.", body: "A crane lifts TSTU3001009 off the ship. The terminal still needs to clear it for pickup." },
  { place: "Dec 3", label: "Free time starts", title: "Ready for pickup.", body: "Free time starts today. The last free day is Dec 7." },
  { place: "Dec 5", label: "Email alert", title: "An email before time runs out.", body: "No pickup is booked. Free time ends Dec 7. After that, demurrage is $250 a day." },
  { place: "Dec 7", label: "Picked up", title: "Picked up in time.", body: "The truck leaves the terminal on the last free day. Demurrage is $0." },
  { place: "Empty return", label: "Returned on time", title: "The empty is back.", body: "After a reminder email on Dec 11, the empty container came back on time on Dec 12." },
] as const;

/** The port illustration. With script it follows the scroll both ways; without, all six captions follow a still picture. */
export function Trip() {
  const passage = useRef<HTMLElement | null>(null);
  const step = useTrip(passage, s.travelling ?? "");
  return (
    <section className={s.passage} ref={passage} aria-label="Example trip for container TSTU3001009">
      <div className={s.probe} data-probe="" aria-hidden="true" />
      <div className={s.tripSticky}>
        <div className={s.pArt} data-art="">
          <PortScene />
          <div className={s.cargoLabel} data-label="" aria-hidden="true">
            <strong>TSTU3001009</strong>
            {shots.map((shot, index) => <span key={shot.label} className={index === step ? s.active : undefined}>{shot.label}</span>)}
          </div>
        </div>
        <div className={cx(s.pCopy, t.wrap, s.wrap)}>
          {shots.map((shot, index) => (
            <div key={shot.title} className={cx(s.pShot, index === step && s.live)} style={step === null ? undefined : { opacity: index === step ? 1 : 0, transform: `translateY(${16 * Math.sign(index - step)}px)` }}>
              <div className={s.pEyebrow}><Kicker className={s.kicker}><SoonLabel feature="protect">Protect</SoonLabel></Kicker><span>{shot.place}</span></div>
              <h2>{shot.title}</h2>
              <p>{shot.body}{index === 0 ? <span className={s.stillEta}> Estimated arrival at Port Newark is Dec 3.</span> : null}</p>
            </div>
          ))}
        </div>
        <div className={cx(s.chartline, t.wrap, s.wrap)}>
          <div className={s.trackId}><span>Example · TSTU3001009</span><span>Norhaven Line · Port Newark</span></div>
          <ol aria-hidden="true">{shots.map((shot, index) => <li key={shot.place} data-bar="" className={index === step ? s.now : undefined}>{shot.place}</li>)}</ol>
        </div>
      </div>
    </section>
  );
}
