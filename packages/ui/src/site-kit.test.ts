import { describe, expect, it } from "vitest";
import { contrast, requiredRatio } from "./contrast";
import { site, sitePairs } from "./tokens";

describe("site tokens", () => {
  it("keeps every site text pair at 4.5 and every boundary at 3", () => {
    const failures = sitePairs.flatMap((pair) => {
      const minimum = requiredRatio(pair.kind);
      if (minimum === null) return [];
      const ratio = contrast(pair.fg, pair.bg);
      return ratio + 1e-9 < minimum ? [`${pair.name} ${ratio.toFixed(2)} needs ${minimum}`] : [];
    });
    expect(failures).toEqual([]);
  });

  it("keeps the drawn header-link gray off the hero gradient end for text", () => {
    expect(contrast(site.onNavyMute, site.heroEnd)).toBeLessThan(4.5);
  });
});
