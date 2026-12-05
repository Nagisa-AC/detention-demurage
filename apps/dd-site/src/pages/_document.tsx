import { Head, Html, Main, NextScript } from "next/document";
import { site, themeCss, themes } from "ui";

/** The kit's light portal theme plus the site colors, as CSS variables. Light only. */
const siteVars = (Object.keys(site) as (keyof typeof site)[])
  .map((key) => `--site-${key.replace(/[A-Z0-9]/g, (letter) => `-${letter.toLowerCase()}`)}:${site[key]}`)
  .join(";");
const themeStyles = `${themeCss(":root", themes.portal)}:root{${siteVars}}`;

export default function Document() {
  return (
    <Html lang="en">
      <Head>
        <style dangerouslySetInnerHTML={{ __html: themeStyles }} />
        <link rel="icon" href="/icon.svg" type="image/svg+xml" />
      </Head>
      <body>
        <Main />
        <NextScript />
      </body>
    </Html>
  );
}
