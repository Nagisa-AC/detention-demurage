import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as core from "../index.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const SKIP_DIRS = new Set(["node_modules", "dist", ".next", ".git", "coverage", ".turbo"]);
const ALLOWED_SETTER_FILES = new Set([
  "packages/dd-core/src/rules/moneyPolicy.ts",
  "packages/dd-core/src/testing.ts",
]);

describe("approval pause", () => {
  it("starts paused in production", () => {
    expect(core.approvalPaused()).toBe(true);
    expect("setApprovalPausedForTests" in core).toBe(false);
    const policy = fs.readFileSync(path.join(repoRoot, "packages/dd-core/src/rules/moneyPolicy.ts"), "utf8");
    expect(policy).toContain("let approvalIsPaused = true");
  });

  it("has no environment variable, endpoint, or runtime setting that turns the pause off", () => {
    const policy = fs.readFileSync(path.join(repoRoot, "packages/dd-core/src/rules/moneyPolicy.ts"), "utf8");
    const testing = fs.readFileSync(path.join(repoRoot, "packages/dd-core/src/testing.ts"), "utf8");
    expect(policy).not.toContain("process.env");
    expect(testing).not.toContain("process.env");
    const violations: string[] = [];
    for (const file of sourceFiles(repoRoot)) {
      if (isTestFile(file)) continue;
      const relative = path.relative(repoRoot, file);
      const text = fs.readFileSync(file, "utf8");
      const importsTestEntry = text.includes("dd-core/testing");
      const namesSetter = /\bsetApprovalPausedForTests\b/.test(text);
      const namesFlag = /\bapprovalIsPaused\b/.test(text);
      if (importsTestEntry) violations.push(`${relative} imports the test entry`);
      if (namesSetter && !ALLOWED_SETTER_FILES.has(relative)) violations.push(`${relative} names the setter`);
      if (namesFlag && relative !== "packages/dd-core/src/rules/moneyPolicy.ts") {
        violations.push(`${relative} names the pause flag`);
      }
    }
    expect(violations).toEqual([]);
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

function isTestFile(file: string): boolean {
  return /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/.test(file);
}
