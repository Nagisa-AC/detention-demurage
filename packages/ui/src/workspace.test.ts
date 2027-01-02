import { describe, expect, it } from "vitest";
import { contrast, requiredRatio } from "./contrast";
import { brand, dark, darkPairs, pairs, portalDark, portalPairs, themes, workspace, workspaceDark, workspacePairs, workspaceVarNames } from "./tokens";
import { themeCss } from "./theme-css";
import { workspaceCss } from "./workspace-css";

describe("portal workspace tokens", () => {
  it("keeps every text pair at 4.5 and every control edge at 3, in light and dark", () => {
    const failures = workspacePairs.flatMap((pair) => {
      const minimum = requiredRatio(pair.kind);
      if (minimum === null) return [];
      const ratio = contrast(pair.fg, pair.bg);
      return ratio + 1e-9 < minimum ? [`${pair.name} ${ratio.toFixed(2)} needs ${minimum}`] : [];
    });
    expect(failures).toEqual([]);
    expect(workspacePairs.length).toBeGreaterThan(70);
  });

  it("names each pair once, apart from the kit's own pairs", () => {
    const names = workspacePairs.map((pair) => pair.name);
    expect(new Set(names).size).toBe(names.length);
    const kit = new Set([...pairs, ...darkPairs, ...portalPairs].map((pair) => pair.name));
    expect(names.filter((name) => kit.has(name))).toEqual([]);
  });

  it("defines the same tokens in light and dark, each with its own --ws- variable", () => {
    expect(Object.keys(workspaceDark).sort()).toEqual(Object.keys(workspace).sort());
    expect(Object.keys(workspaceVarNames).sort()).toEqual(Object.keys(workspace).sort());
    const names = Object.values(workspaceVarNames);
    expect(new Set(names).size).toBe(names.length);
    expect(names.every((name) => name.startsWith("--ws-"))).toBe(true);
  });

  it("writes every variable into one rule", () => {
    const css = workspaceCss(":root", workspace);
    expect(css.startsWith(":root{")).toBe(true);
    for (const name of Object.values(workspaceVarNames)) expect(css).toContain(`${name}:`);
    expect(css).toContain(`--ws-paper:${brand.cream}`);
  });

  it("leaves the shared themes as they were: no --ws- variable in them, and the portal theme's values unchanged", () => {
    expect(themeCss(":root", themes.portal)).not.toContain("--ws-");
    expect(themeCss(":root", themes.internal)).not.toContain("--ws-");
    expect(themes.portal.bg2).toBe(brand.cream);
    expect(themes.portal.header).toBe(brand.navy);
    expect(portalDark.bg).toBe(dark.bg);
  });
});
