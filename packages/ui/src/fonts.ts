import localFont from "next/font/local";

const fraunces = localFont({
  src: [
    { path: "../fonts/fraunces/fraunces-latin-300-normal.woff2", weight: "300", style: "normal" },
    { path: "../fonts/fraunces/fraunces-latin-400-normal.woff2", weight: "400", style: "normal" },
    { path: "../fonts/fraunces/fraunces-latin-600-normal.woff2", weight: "600", style: "normal" },
  ],
  variable: "--tm-font-serif",
  display: "swap",
  adjustFontFallback: false,
});

const inter = localFont({
  src: [
    { path: "../fonts/inter/inter-latin-300-normal.woff2", weight: "300", style: "normal" },
    { path: "../fonts/inter/inter-latin-400-normal.woff2", weight: "400", style: "normal" },
    { path: "../fonts/inter/inter-latin-500-normal.woff2", weight: "500", style: "normal" },
    { path: "../fonts/inter/inter-latin-600-normal.woff2", weight: "600", style: "normal" },
    { path: "../fonts/inter/inter-latin-700-normal.woff2", weight: "700", style: "normal" },
  ],
  variable: "--tm-font-sans",
  display: "swap",
  adjustFontFallback: false,
});

/** Local Fraunces and Inter. The gallery applies this class. No font file is requested from the network. */
export const tidemarkFontClass = `${fraunces.variable} ${inter.variable}`;
