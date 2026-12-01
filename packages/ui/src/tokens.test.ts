import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { contrast, requiredRatio } from "./contrast";
import { brand, pairs } from "./tokens";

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

  it("pins the navy on white ratio", () => {
    const ratio = contrast(brand.navy, brand.white);
    expect(ratio).toBeGreaterThan(15.8);
    expect(ratio).toBeLessThan(15.81);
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
