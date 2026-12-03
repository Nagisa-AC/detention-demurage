import type { Metadata } from "next";
import type { ReactNode } from "react";
import { portalDark, themeCss, themes } from "ui";
import { tidemarkFontClass } from "ui/fonts";
import { readTheme } from "../theme";
import "./globals.css";

/** Light is the PORTAL theme. Dark swaps the same variables when the toggle sets data-theme, with no reload. */
const themeStyles = themeCss(":root", themes.portal) + themeCss('html[data-theme="dark"]', portalDark);

export const metadata: Metadata = {
  title: "Tidemark",
  robots: { index: false, follow: false },
};

export const dynamic = "force-dynamic";

export default async function RootLayout({ children }: { children: ReactNode }) {
  const theme = await readTheme();
  return (
    <html lang="en" data-theme={theme} className={tidemarkFontClass}>
      <head>
        <style dangerouslySetInnerHTML={{ __html: themeStyles }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
