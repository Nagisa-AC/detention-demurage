import { Head, Html, Main, NextScript } from "next/document";
import { home, page, site, themeCss, themes } from "ui";

const vars = (group: string, tokens: Record<string, string>) =>
  Object.entries(tokens).map(([key, value]) => `--${group}-${key.replace(/[A-Z0-9]/g, (letter) => `-${letter.toLowerCase()}`)}:${value}`).join(";");

/** The kit's light portal theme plus the site's colors, as CSS variables. Light only. */
const themeStyles = `${themeCss(":root", themes.portal)}:root{${vars("site", site)};${vars("home", home)};${vars("page", page)}}`;

export default function Document() {
  return (
    <Html lang="en">
      <Head>
        <style dangerouslySetInnerHTML={{ __html: themeStyles }} />
        <link rel="icon" href="/icon.svg" type="image/svg+xml" />
        {/* Closes the Menu. The only script on pages that set `unstable_runtimeJS: false`. */}
        <script src="/menu.js" defer />
      </Head>
      <body>
        <Main />
        <NextScript />
      </body>
    </Html>
  );
}
