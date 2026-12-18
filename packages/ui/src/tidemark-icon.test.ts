import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** dd-site's copy is the source of truth. The two app-router apps serve theirs through the app/icon.svg file convention. */
const SOURCE = "apps/dd-site/public/icon.svg";
const COPIES = ["apps/dd-portal/src/app/icon.svg", "apps/dd-web/src/app/icon.svg"];

describe("the Tidemark tab icon", () => {
  const source = readFileSync(path.join(root, SOURCE));

  it("is the Tidemark mark", () => {
    const svg = source.toString("utf8");
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(svg).toContain('viewBox="0 0 46 46"');
  });

  it.each(COPIES)("%s is byte for byte the dd-site icon", (copy) => {
    expect(readFileSync(path.join(root, copy)).equals(source), `${copy} differs from ${SOURCE}. Copy ${SOURCE} over it.`).toBe(true);
  });
});
