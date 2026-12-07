"use client";

import { Segmented } from "ui";
import { applyTheme, useTheme } from "./theme-toggle";
import type { ThemeName } from "./theme";

const OPTIONS = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const;

/** The Account page's theme setting. It changes the same cookie as the header toggle, and both stay in step. */
export function AccountTheme({ theme }: { theme: ThemeName }) {
  const current = useTheme(theme);
  return (
    <Segmented
      label="Theme"
      name="theme"
      options={OPTIONS}
      value={current}
      onChange={(event) => applyTheme(event.target.value === "dark" ? "dark" : "light")}
    />
  );
}
