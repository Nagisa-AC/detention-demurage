import { cssVarNames, type ThemeTokens } from "./tokens";

/**
 * The theme as one CSS rule, such as `:root{--tm-bg:...;--tm-ink:...}`, for a page-level <style>.
 * Use it where the theme must switch without a reload (light and dark under one selector each).
 * `<Tidemark>` sets the same variables inline on one section instead.
 */
export function themeCss(selector: string, tokens: ThemeTokens): string {
  const declarations = (Object.keys(cssVarNames) as (keyof ThemeTokens)[]).map((key) => `${cssVarNames[key]}:${tokens[key]}`);
  return `${selector}{${declarations.join(";")}}`;
}
