import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { windowLines, type FindingLimitView } from "../../../findings-view";
import { findingWindow } from "./finding-header";

const today = "2026-12-18";

function finding(over: Partial<Parameters<typeof findingWindow>[0]> = {}): Parameters<typeof findingWindow>[0] {
  return { id: "f-1", timeLimit: "open", fileBy: null, defenseOnly: false, unknownReason: null, partyKind: null, ...over };
}

describe("finding page dispute window", () => {
  it("uses the findings table's words, never a bare Open or Expired", () => {
    expect(findingWindow(finding(), today)).toBe("Legal time limit open");
    expect(findingWindow(finding({ timeLimit: "expired" }), today)).toBe("Legal time limit passed");
    expect(findingWindow(finding({ timeLimit: null }), today)).toBe("Legal time limit not checked");
    expect(findingWindow(finding({ timeLimit: "straddles" }), today)).toBe("Legal time limit unknown · Charge dates fall on both sides of a boundary.");
    expect(findingWindow(finding({ timeLimit: "unknown" }), today)).toBe("Legal time limit unknown · The time limit could not be checked.");
    expect(findingWindow(finding({ timeLimit: "expired", defenseOnly: true }), today)).toBe("Defense only — for review · Legal time limit passed");
    expect(findingWindow(finding({ timeLimit: "contract" }), today)).toBe("Contract review — FMC eligibility not assessed");
  });

  it("is the findings table's windowLines for every state, joined the same way", () => {
    for (const timeLimit of [null, "open", "expired", "unknown", "straddles", "contract", "something_new"]) {
      for (const defenseOnly of [false, true]) {
        for (const [partyKind, fileBy] of [[null, null], ["terminal", "2027-06-01"], ["terminal", "2026-12-20"], ["terminal", null]] as const) {
          const input = finding({ timeLimit, defenseOnly, partyKind, fileBy, unknownReason: timeLimit === "unknown" ? "missing_charge_date" : null });
          const limit: FindingLimitView = { findingId: input.id, timeLimit, fileBy, defenseOnly, unknownReason: input.unknownReason, partyKind };
          const text = findingWindow(input, today);
          expect(text).toBe(windowLines(limit, today).join(" · "));
          expect(text.split(" · ")).not.toContain("Open");
          expect(text.split(" · ")).not.toContain("Expired");
        }
      }
    }
  });

  it("is what the finding page shows", () => {
    const page = readFileSync(fileURLToPath(new URL("./[customerId]/findings/[findingId]/page.tsx", import.meta.url)), "utf8");
    expect(page).toContain("findingWindow(finding, newYorkDate())");
    expect(page).not.toContain("limitLines");
  });
});
