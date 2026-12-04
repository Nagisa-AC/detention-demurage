import { internalDark, themeCss, themes } from "ui";

/**
 * The INTERNAL theme, scoped to `.tm-staff`. Light is `themes.internal`; dark swaps the same
 * variables when the toggle sets data-theme, with no reload.
 */
export const staffThemeCss =
  themeCss(".tm-staff", themes.internal) + themeCss("html[data-theme=dark] .tm-staff", internalDark);
