import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)));

describe("design gallery", () => {
  it("is a signed-in page and does not use the current shell", () => {
    const page = readFileSync(path.join(src, "app/(signed-in)/design/page.tsx"), "utf8");
    expect(page).toContain("requireSession");
    expect(page).toContain('from "ui"');
    expect(page).toContain('from "ui/fonts"');
    expect(page).not.toContain("Shell");
  });

  it("is the only staff file that imports the kit", () => {
    const importers = sourceFiles(src).filter((file) => /from ["']ui["'/]/.test(readFileSync(file, "utf8")));
    expect(importers.map((file) => path.relative(src, file))).toEqual(["app/(signed-in)/design/page.tsx"]);
  });
});

function sourceFiles(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    if (entry === "design-gallery.test.ts") continue;
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) found.push(...sourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry)) found.push(full);
  }
  return found;
}
