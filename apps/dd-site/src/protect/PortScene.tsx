import { memo } from "react";
import { portScene as c, site } from "ui";
import * as art from "./port-art";
import s from "./protect.module.css";

/**
 * The port illustration: sky, skyline, water, ship, crane, truck and container TSTU3001009. Decoration, so it
 * is hidden from assistive technology. The parts marked `data-part` are moved by use-trip.ts as the page
 * scrolls. Drawn here in their resting places, they make the still picture shown without script or motion.
 *
 * Repeated shapes are components, not <use href>: the release check reads every href inside a Coming soon
 * block as a link (src/release.ts).
 */

function Shapes({ of }: { of: art.Layer }) {
  return of.map(([color, d]) => <path key={`${color}${d.slice(0, 24)}`} d={d} fill={c[color]} />);
}

function Boxes({ of }: { of: art.BoxRow }) {
  return of.map(([x, y, scale, color]) => <Box key={`${x},${y}`} transform={`translate(${x} ${y}) scale(${scale})`} color={c[color]} />);
}

function Box({ transform, color }: { transform?: string; color: string }) {
  return (
    <g transform={transform} color={color}>
      <rect width="102" height="43" rx="1.6" fill="currentColor" stroke={c.box} strokeWidth="1.2" />
      <path d="M1 1H101M1 2V41" stroke={c.box2} opacity=".5" />
      <path d="M3 41H100V2" fill="none" stroke={c.box3} strokeWidth="2" opacity=".45" />
      <rect x="3" y="1" width="96" height="40" fill="url(#port-ribs)" />
      <path d="M8 8h11M8 11h7M88 8h6" stroke={c.box4} opacity=".61" strokeWidth="1.2" />
    </g>
  );
}

function Bird({ transform }: { transform: string }) {
  return (
    <g transform={transform}>
      <path d="M0 4Q7 1 12 7Q14 0 22 0" fill="none" stroke={site.soon} strokeWidth="1.5" strokeLinecap="round" />
    </g>
  );
}

function Lamp({ transform }: { transform: string }) {
  return (
    <g transform={transform}>
      <circle r="15" fill="url(#port-led)" />
      <circle r="2.4" fill={c.lamp} />
    </g>
  );
}

function Tower({ transform, color }: { transform?: string; color: string }) {
  return (
    <g transform={transform} color={color} stroke="currentColor" fill="none" strokeLinejoin="round">
      <path d="M0 0L26 -191H103L142 0M10 -56H129M26 -191L13 0M104 -191L120 0" strokeWidth="8" />
      <path d="M0 -12H22M115 -12H150M19 -115H111M26 -190L39 -306H52L105 -190" strokeWidth="5" />
      <path d="M40 -304L-286 -193M40 -304L-128 -193M52 -304L210 -193M52 -304L150 -193M40 -304L40 -194M48 -304V-204M8 -54L109 -113M20 -116L126 -55M25 -190L111 -116M19 -116L103 -190" strokeWidth="2" />
      <path d="M-289 -192H215V-205H-289Z" strokeWidth="3" fill="currentColor" fillOpacity=".49" />
      <path d="M-289 -199H215" strokeWidth="2" />
      <path d="M155 -210V-243H201V-210ZM-58 -190H-21V-174H-58Z" fill="currentColor" />
      <path d="M-289 -206H215M-289 -214H214M35 -306V-315H53V-306M-286 -192V-215" strokeWidth="1.25" />
    </g>
  );
}

function Tyre({ transform }: { transform: string }) {
  return (
    <g transform={transform}>
      <circle r="11.5" fill={c.tyre} />
      <circle r="6.8" fill={c.tyre2} />
      <circle r="4.3" fill={c.tyre3} />
      <circle r="2" fill={c.tyre4} />
    </g>
  );
}

function Rig() {
  return (
    <g>
      <path d="M-4 46H112V25L120 14H143L157 40L169 45V64H109V54H-4Z" fill={c.rig} />
      <path d="M109 41V13Q109 5 116 5H137L145 15L159 40L170 43V58H158L148 51H136L127 58H111Z" fill={c.rig2} />
      <path d="M127 16H142L153 38H127Z" fill={c.rig3} />
      <path d="M121 41V12H142M109 45H167M112 47H168" fill="none" stroke={c.rig4} strokeWidth="2" />
      <rect x="93" y="53" width="33" height="12" rx="3" fill={c.rig5} />
      <path d="M161 55h9M-4 47h108" stroke={c.rig6} strokeWidth="2" />
      <Tyre transform="translate(9 64)" />
      <Tyre transform="translate(34 64)" />
      <Tyre transform="translate(83 64)" />
      <Tyre transform="translate(143 64)" />
      <Lamp transform="translate(168 53)" />
    </g>
  );
}

function Pole({ transform }: { transform: string }) {
  return (
    <g transform={transform}>
      <path d="M0 0V-128M-10 -130H12" fill="none" stroke={c.pole} strokeWidth="3.5" />
      <Lamp transform="translate(-7 -128)" />
      <Lamp transform="translate(8 -128)" />
    </g>
  );
}

/** The quay: 49 piles, 58 apart, with a fender and its cap between each two. */
const along = (count: number, x: number, rest: string) => Array.from({ length: count }, (_, index) => `M${x + index * 58} ${rest}`).join("");
const piles = along(49, 1074, "561h8v76h-8z");
const posts = along(48, 1122, "503h9v58h-9z");
const caps = along(48, 1127, "494h15v7h-15z");
/** The lattice under the crane's arm. */
const braces = Array.from({ length: 26 }, (_, index) => `M${800 + index * 20} 240l10 15 10 -15`).join("");
/** Cranes on the far shore: [x, scale]. */
const farCranes = [[55, 0.41], [120, 0.46], [225, 0.55], [680, 0.33], [965, 0.44], [1130, 0.46], [1540, 0.52], [1670, 0.42], [1690, 0.48], [1900, 0.5], [2020, 0.62], [2350, 0.52], [2580, 0.54], [2710, 0.67], [2800, 0.58]] as const;

export const PortScene = memo(function PortScene() {
  return (
    <svg className={s.portFilm} viewBox="0 0 1440 650" preserveAspectRatio="xMidYMax slice" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="port-sky" x2="0" y2="1">
          <stop offset="0" stopColor={site.navy} />
          <stop offset=".35" stopColor={site.navy} />
          <stop offset=".57" stopColor={c.sky} />
          <stop offset=".76" stopColor={c.sky2} />
          <stop offset=".92" stopColor={c.sky3} />
          <stop offset="1" stopColor={c.sky4} />
        </linearGradient>
        <linearGradient id="port-sea" x2="0" y2="1">
          <stop offset="0" stopColor={c.sea} />
          <stop offset=".31" stopColor={c.sea2} />
          <stop offset=".75" stopColor={c.sea3} />
          <stop offset="1" stopColor={site.navy} />
        </linearGradient>
        <linearGradient id="port-hull" x2="0" y2="1">
          <stop offset="0" stopColor={c.hull} />
          <stop offset=".25" stopColor={c.hull2} />
          <stop offset="1" stopColor={c.hull3} />
        </linearGradient>
        <linearGradient id="port-sun" x2="0" y2="1">
          <stop offset="0" stopColor={c.sun} />
          <stop offset="1" stopColor={c.sun2} />
        </linearGradient>
        <linearGradient id="port-last" x2="0" y2="1">
          <stop offset="0" stopColor={c.fade} />
          <stop offset="1" stopColor={site.navy} />
        </linearGradient>
        <radialGradient id="port-light">
          <stop stopColor={c.light} stopOpacity=".88" />
          <stop offset=".37" stopColor={c.light2} stopOpacity=".48" />
          <stop offset="1" stopColor={c.light3} stopOpacity="0" />
        </radialGradient>
        <radialGradient id="port-led">
          <stop stopColor={c.led} />
          <stop offset=".16" stopColor={c.led2} stopOpacity=".77" />
          <stop offset="1" stopColor={c.led2} stopOpacity="0" />
        </radialGradient>
        <pattern id="port-ribs" width="4" height="44" patternUnits="userSpaceOnUse">
          <path d="M1 2.5V39" stroke={site.white} opacity=".19" />
          <path d="M2 2.5V39" stroke={c.ribs} opacity=".36" />
        </pattern>
      </defs>
      <rect x="-2400" y="-300" width="8200" height="732" fill="url(#port-sky)" />
      <g data-part="sun">
        <ellipse cx="985" cy="331" rx="454" ry="262" fill="url(#port-light)" />
        <circle cx="985" cy="331" r="62" fill="url(#port-sun)" />
        <g opacity=".16">
          <Shapes of={art.sun} />
        </g>
      </g>
      <g data-part="birds" opacity=".7">
        <Bird transform="translate(707 193) scale(1.2)" />
        <Bird transform="translate(673 181) scale(0.83)" />
        <Bird transform="translate(762 173) scale(0.64)" />
        <Bird transform="translate(810 146) scale(0.76)" />
        <Bird transform="translate(827 162) scale(0.87)" />
        <Bird transform="translate(892 135) scale(0.52)" />
        <Bird transform="translate(735 214) scale(0.48)" />
      </g>
      <g data-part="city" opacity=".66">
        <Shapes of={art.city} />
      </g>
      <g data-part="port" opacity=".8">
        <Shapes of={art.shore} />
        {farCranes.map(([x, scale]) => <Tower key={x} transform={`translate(${x} 423) scale(${scale})`} color={c.shore2} />)}
      </g>
      <rect x="-1800" y="423" width="6200" height="240" fill="url(#port-sea)" />
      <g data-part="glitter" opacity=".62">
        <Shapes of={art.glitter} />
      </g>
      <g opacity=".36" data-part="ripples">
        <Shapes of={art.ripples} />
      </g>
      <g data-part="land">
        <Shapes of={art.quay} />
        <path d={piles} fill={site.navy} opacity=".55" />
        <path d={posts} fill={c.land7} />
        <path d={caps} fill={c.land8} />
        <Boxes of={art.yardBoxes} />
        <Shapes of={art.warehouse} />
        <path d="M1419 329L1507 284H1728L1810 329Z" fill={c.land22} />
        <Boxes of={art.depotBoxes} />
        <Pole transform="translate(1411 449) scale(0.76)" />
        <Pole transform="translate(1720 449) scale(0.9)" />
        <Pole transform="translate(1910 449) scale(1.2)" />
        <Pole transform="translate(2210 449) scale(0.92)" />
        <Pole transform="translate(2680 449) scale(1.16)" />
        <Pole transform="translate(3020 449) scale(1)" />
        <path d="M1905 451V304L2121 245L2395 304V451Z" fill={c.land23} />
        <path d="M1905 304L2121 245L2395 304" fill="none" stroke={c.land24} strokeWidth="5" />
        <Shapes of={art.depot} />
        <Lamp transform="translate(1979 361) scale(0.7)" />
        <rect x="2045" y="365" width="90" height="86" fill={c.land29} />
        <rect x="2049" y="369" width="82" height="86" fill={c.land30} />
        <rect x="2045" y="365" width="90" height="7" fill={c.land31} />
        <Lamp transform="translate(2089 361) scale(0.7)" />
        <rect x="2155" y="365" width="90" height="86" fill={c.land29} />
        <rect x="2159" y="369" width="82" height="86" fill={c.land30} />
        <rect x="2155" y="365" width="90" height="7" fill={c.land31} />
        <Lamp transform="translate(2199 361) scale(0.7)" />
        <rect x="2265" y="365" width="90" height="86" fill={c.land29} />
        <rect x="2269" y="369" width="82" height="86" fill={c.land30} />
        <rect x="2265" y="365" width="90" height="7" fill={c.land31} />
        <Lamp transform="translate(2309 361) scale(0.7)" />
        <Tower transform="translate(1096 457) scale(1.05)" color={c.land32} />
        <Lamp transform="translate(1139 132) scale(0.89)" />
        <Lamp transform="translate(796 240) scale(0.75)" />
        <path d="M798 236H1321M1098 398L1122 259M1231 394L1206 259" stroke={c.land33} strokeWidth="2.3" opacity=".88" />
        <path d={braces} stroke={c.land34} fill="none" strokeWidth="2" />
        <Shapes of={art.crane} />
        <g data-part="wake" opacity=".6">
          <Shapes of={art.wake} />
        </g>
        <g data-part="ship" transform="translate(-168 0)">
          <ellipse cx="682" cy="539" rx="359" ry="15" fill={c.ship} opacity=".44" />
          <g fill="none" stroke={c.ship2} strokeWidth="2">
            <path d="M378 465V383H410V462M425 463V361M969 459V371M954 383H988M963 391H980M970 385L1004 441M982 447L970 386M449 383V302M414 316H484M435 307H465M451 302L433 360M451 302L470 362M450 328L396 388M447 327L500 370" />
          </g>
          <path d="M366 463V370H400V463" fill={c.ship3} />
          <path d="M364 383H402V396H364Z" fill={c.ship4} />
          <path d="M415 455V356H482V455Z" fill={c.ship5} />
          <path d="M445 356H482V455H445Z" fill={c.ship6} />
          <path d="M397 350H500L488 369H410Z" fill={c.ship7} />
          <Shapes of={art.bridge} />
          <Lamp transform="translate(450 300) scale(0.95)" />
          <Lamp transform="translate(969 370) scale(0.55)" />
          <Boxes of={art.deckBoxes} />
          <path d="M329 458H922L960 438H1052Q1034 461 1015 490L1010 519L984 531H379L349 505Z" fill="url(#port-hull)" stroke={c.ship16} strokeWidth="2" />
          <path d="M355 510H1011L1010 519L984 531H379Z" fill={c.ship17} />
          <path d="M351 505H1013M329 458H922L960 438H1052" stroke={c.ship18} strokeWidth="2" fill="none" />
          <Shapes of={art.rail} />
          <Lamp transform="translate(1014 436) scale(0.8)" />
          <g opacity=".44">
            <Shapes of={art.reflection} />
          </g>
        </g>
        <g data-part="truck" transform="translate(1280 399)">
          <Rig />
        </g>
        <g data-part="lift" transform="translate(842 0)">
          <rect x="23" y="248" width="56" height="15" fill={c.lift} stroke={c.lift2} strokeWidth="2" />
          <path d="M25 252H74" stroke={c.lift3} strokeWidth="2" />
          <g data-part="cords" fill="none" stroke={c.cords} strokeWidth="2">
            <path d="M27 260L4 279M74 260L99 279M42 260L4 279M60 260L99 279" />
          </g>
          <g data-part="spreader" transform="translate(0 279)">
            <rect width="106" x="-2" y="-6" height="8" fill={c.spreader} stroke={c.spreader2} strokeWidth="2" />
          </g>
        </g>
        <g data-part="load" transform="translate(674 344)">
          <Box color={c.load} />
          <path d="M0 1H101V42H0Z" fill="none" stroke={c.load2} strokeWidth="1.6" />
          <path d="M13 9H19V12H13ZM85 32H93V37H85Z" fill={c.load3} />
        </g>
        <g data-part="shade">
          <path d="M1829 454V289H1836V454M2450 455V291H2456V455" fill={c.shade} />
          <path d="M1816 289H1848M2434 291H2470" fill="none" stroke={c.shade2} strokeWidth="5" />
        </g>
      </g>
      <rect x="-2000" y="557" width="6900" height="94" fill="url(#port-last)" />
    </svg>
  );
});
