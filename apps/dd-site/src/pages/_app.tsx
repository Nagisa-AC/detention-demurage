import type { AppProps } from "next/app";
import { tidemarkFontClass } from "ui/fonts";
import "../globals.css";

export default function App({ Component, pageProps }: AppProps) {
  return (
    <div className={tidemarkFontClass}>
      <Component {...pageProps} />
    </div>
  );
}
