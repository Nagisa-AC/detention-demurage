import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { contrast, requiredRatio } from "./contrast";
import { brand, darkPairs, pairs, portalDark, portalPairs, themes, type ThemeTokens } from "./tokens";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("contrast", () => {
  it("keeps every text pair at 4.5 and every control boundary at 3", () => {
    const failures = pairs.flatMap((pair) => {
      const minimum = requiredRatio(pair.kind);
      if (minimum === null) return [];
      const ratio = contrast(pair.fg, pair.bg);
      return ratio + 1e-9 < minimum ? [`${pair.name} ${ratio.toFixed(2)} needs ${minimum}`] : [];
    });
    expect(failures).toEqual([]);
  });

  it("still shows the decorative dash, which stays below 4.5", () => {
    const dash = pairs.find((pair) => pair.name === "Decorative dash on white");
    expect(dash?.kind).toBe("decorative");
    expect(dash).toBeDefined();
    if (dash === undefined) return;
    expect(contrast(dash.fg, dash.bg)).toBeLessThan(4.5);
  });

  it("keeps readable dim at 4.5 on white, cream and panel 2", () => {
    for (const [name, bg] of [
      ["Readable dim on white", brand.white],
      ["Readable dim on cream", brand.cream],
      ["Readable dim on panel 2", brand.panel2],
    ] as const) {
      const pair = pairs.find((item) => item.name === name);
      expect(pair, name).toMatchObject({ fg: brand.dimReadable, bg, kind: "text" });
      expect(contrast(brand.dimReadable, bg), name).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("lists the applied readable dim in the design README", () => {
    const readme = readFileSync(path.join(root, "../../design/tidemark/README.md"), "utf8");
    const row = readme.split("\n").find((line) => line.startsWith("| Placeholder and helper text |"));
    expect(row).toContain(`| \`${brand.dimReadable}\` | \`${brand.dim}\` |`);
  });

  it("pins the navy on white ratio", () => {
    const ratio = contrast(brand.navy, brand.white);
    expect(ratio).toBeGreaterThan(15.8);
    expect(ratio).toBeLessThan(15.81);
  });
});

describe("portal reskin contrast", () => {
  it("keeps every dark and added light text pair at 4.5 and every control boundary at 3", () => {
    const failures = [...darkPairs, ...portalPairs].flatMap((pair) => {
      const minimum = requiredRatio(pair.kind);
      if (minimum === null) return [];
      const ratio = contrast(pair.fg, pair.bg);
      return ratio + 1e-9 < minimum ? [`${pair.name} ${ratio.toFixed(2)} needs ${minimum}`] : [];
    });
    expect(failures).toEqual([]);
  });

  it("lists each added pair once, under a name the existing pairs do not use", () => {
    const names = [...darkPairs, ...portalPairs].map((pair) => pair.name);
    expect(new Set(names).size).toBe(names.length);
    const light = new Set(pairs.map((pair) => pair.name));
    expect(names.filter((name) => light.has(name))).toEqual([]);
  });

  it("defines every token the light portal theme defines", () => {
    const keys = (tokens: ThemeTokens) => Object.keys(tokens).sort();
    expect(keys(portalDark)).toEqual(keys(themes.portal));
  });
});

describe("color literals", () => {
  it("keeps hex and rgb values in the token module", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(path.join(root, "src"))) {
      if (file.endsWith(`${path.sep}tokens.ts`)) continue;
      const text = readFileSync(file, "utf8");
      if (/#[0-9A-Fa-f]{3,8}\b/.test(text) || /\brgba?\(/.test(text) || /\bhsla?\(/.test(text)) {
        offenders.push(path.relative(root, file));
      }
    }
    expect(offenders).toEqual([]);
  });
});

function sourceFiles(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) found.push(...sourceFiles(full));
    else if (/\.(ts|tsx|css)$/.test(entry)) found.push(full);
  }
  return found;
}
