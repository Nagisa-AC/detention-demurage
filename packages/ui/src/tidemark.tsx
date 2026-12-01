import type { CSSProperties, ReactNode } from "react";
import { cssVarNames, themes, type ThemeName, type ThemeTokens } from "./tokens";
import styles from "./styles";

export function themeStyle(theme: ThemeName): CSSProperties {
  const source = themes[theme];
  const style: Record<string, string> = {};
  for (const key of Object.keys(cssVarNames) as (keyof ThemeTokens)[]) {
    style[cssVarNames[key]] = source[key];
  }
  return style as CSSProperties;
}

export function Tidemark({ theme, children }: { theme: ThemeName; children: ReactNode }) {
  return (
    <section className={styles.root} data-tidemark={theme} style={themeStyle(theme)}>
      {children}
    </section>
  );
}
