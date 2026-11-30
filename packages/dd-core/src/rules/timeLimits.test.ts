import { describe, expect, it } from "vitest";
import { addDays } from "../normalize/dates.js";
import {
  CONTRACT_REVIEW_LABEL,
  DEFENSE_ONLY_LABEL,
  ESTIMATED_DEADLINE_PASSED,
  NOT_CHECKED_LABEL,
  addCalendarYears,
  classifyWindow,
  deadlineSoonText,
  deadlineState,
  findingGroup,
  selectChargeDays,
} from "./timeLimits.js";

describe("time limit dates", () => {
  it("lands February 29 plus three years on February 28", () => {
    expect(addCalendarYears("2024-02-29", 3)).toBe("2027-02-28");
    expect(addCalendarYears("2024-02-28", 3)).toBe("2027-02-28");
    expect(addCalendarYears("2020-02-29", 4)).toBe("2024-02-29");
  });

  it("warns at 60 days, stays quiet at 61, and marks the day after", () => {
    const today = "2026-11-30";
    expect(deadlineState(addDays(today, 61), today)).toBe("none");
    expect(deadlineState(addDays(today, 60), today)).toBe("soon");
    expect(deadlineSoonText(addDays(today, 60))).toBe(`Deadline soon · estimated file by ${addDays(today, 60)}`);
    expect(deadlineState(today, today)).toBe("soon");
    expect(deadlineState(addDays(today, -1), today)).toBe("passed");
    expect(ESTIMATED_DEADLINE_PASSED).toBe("Estimated deadline passed — review required");
  });

  it("does not treat a missing result as open", () => {
    expect(findingGroup({ timeLimit: null, defenseOnly: false })).toBe("outside");
    expect(findingGroup({ timeLimit: "expired", defenseOnly: true })).toBe("defense");
    expect(findingGroup({ timeLimit: "contract", defenseOnly: false })).toBe("disputable");
    expect(NOT_CHECKED_LABEL).toBe("Not checked");
    expect(DEFENSE_ONLY_LABEL).toBe("Defense only — for review");
    expect(CONTRACT_REVIEW_LABEL).toBe("Contract review — FMC eligibility not assessed");
  });

  it("separates the chosen dates from the cutoff", () => {
    const lines = [
      { id: "a", charged_from: "2022-06-01", charged_to: "2022-06-15" },
      { id: "b", charged_from: "2022-06-16", charged_to: "2022-06-18" },
    ];
    const window = selectChargeDays(lines, ["a", "b"]);
    expect(window).toEqual({ ok: true, earliest: "2022-06-01", latest: "2022-06-18" });
    expect(classifyWindow({ kind: "ocean_carrier", window, asOf: "2026-11-30" }).time_limit).toBe("straddles");
    const none = selectChargeDays(lines, []);
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.reason).toBe("no_lines");
  });

  it("returns unknown when a finding names a line that is not on the invoice", () => {
    const lines = [{ id: "a", charged_from: "2024-01-01", charged_to: "2024-01-02" }];
    expect(selectChargeDays(lines, ["a", "gone"])).toEqual({ ok: false, reason: "missing_line" });
    expect(selectChargeDays(lines, ["gone"])).toEqual({ ok: false, reason: "missing_line" });
  });
});
