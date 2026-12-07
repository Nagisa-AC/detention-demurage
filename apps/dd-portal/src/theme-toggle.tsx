"use client";

import { useEffect, useState } from "react";
import { THEME_COOKIE, type ThemeName } from "./theme";

const YEAR = 60 * 60 * 24 * 365;
const THEME_EVENT = "tm-theme";

/** Sets the theme on the page and in the cookie, and tells every other theme control on the page. */
export function applyTheme(next: ThemeName): void {
  document.documentElement.dataset.theme = next;
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${THEME_COOKIE}=${next}; Path=/; Max-Age=${YEAR}; SameSite=Lax${secure}`;
  window.dispatchEvent(new CustomEvent<ThemeName>(THEME_EVENT, { detail: next }));
}

/** The current theme, kept in step when another control on the page changes it. */
export function useTheme(start: ThemeName): ThemeName {
  const [current, setCurrent] = useState(start);
  useEffect(() => {
    const follow = (event: Event) => setCurrent((event as CustomEvent<ThemeName>).detail);
    window.addEventListener(THEME_EVENT, follow);
    return () => window.removeEventListener(THEME_EVENT, follow);
  }, []);
  return current;
}

export function ThemeToggle({ theme }: { theme: ThemeName }) {
  const current = useTheme(theme);
  return (
    <div className="theme" role="group" aria-label="Theme">
      <button type="button" aria-pressed={current === "light"} onClick={() => applyTheme("light")}>
        Light
      </button>
      <button type="button" aria-pressed={current === "dark"} onClick={() => applyTheme("dark")}>
        Dark
      </button>
    </div>
  );
}
