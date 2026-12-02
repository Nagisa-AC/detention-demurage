import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as core from "../index.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const SKIP_DIRS = new Set(["node_modules", "dist", ".next", ".git", "coverage", ".turbo"]);
const PAUSE = "Approval is paused while review checks are updated.";

describe("approval pause", () => {
  it("is lifted: dd-core has no pause switch and no test entry", () => {
    expect("approvalPaused" in core).toBe(false);
    expect("APPROVAL_PAUSED" in core).toBe(false);
    expect("setApprovalPausedForTests" in core).toBe(false);
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "packages/dd-core/package.json"), "utf8")) as {
      exports: Record<string, string>;
    };
    expect(Object.keys(pkg.exports)).not.toContain("./testing");
    expect(fs.existsSync(path.join(repoRoot, "packages/dd-core/src/testing.ts"))).toBe(false);
  });

  it("leaves no source file that refuses with the pause sentence", () => {
    const hits: string[] = [];
    for (const file of sourceFiles(repoRoot)) {
      if (/\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/.test(file)) continue;
      const text = fs.readFileSync(file, "utf8");
      if (text.includes(PAUSE) || /\bapprovalPaused\b|\bsetApprovalPausedForTests\b|dd-core\/testing/.test(text)) {
        hits.push(path.relative(repoRoot, file));
      }
    }
    expect(hits).toEqual([]);
  });
});

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}
