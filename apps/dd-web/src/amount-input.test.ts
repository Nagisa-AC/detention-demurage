import { describe, expect, it } from "vitest";
import { normalizeAmount } from "./amount-input";

describe("normalizeAmount", () => {
  it("fills in the cents staff leave out and keeps two decimals unchanged", () => {
    expect(normalizeAmount("350")).toEqual({ ok: true, amount: "350.00" });
    expect(normalizeAmount("350.5")).toEqual({ ok: true, amount: "350.50" });
    expect(normalizeAmount("350.50")).toEqual({ ok: true, amount: "350.50" });
    expect(normalizeAmount(" 125.00 ")).toEqual({ ok: true, amount: "125.00" });
    expect(normalizeAmount("0")).toEqual({ ok: true, amount: "0.00" });
    expect(normalizeAmount("0.5")).toEqual({ ok: true, amount: "0.50" });
    expect(normalizeAmount("007")).toEqual({ ok: true, amount: "7.00" });
  });

  it("refuses what it would have to guess at, with a plain message", () => {
    expect(normalizeAmount("")).toEqual({ ok: false, message: "Enter an amount, for example 125.00." });
    expect(normalizeAmount("   ")).toEqual({ ok: false, message: "Enter an amount, for example 125.00." });
    expect(normalizeAmount("-350")).toEqual({ ok: false, message: "An amount cannot be negative." });
    expect(normalizeAmount("350.555")).toEqual({ ok: false, message: "An amount has at most two decimal places." });
    for (const separated of ["1,250.00", "1 250.00", "1'250.00", "1,250"]) {
      expect(normalizeAmount(separated)).toEqual({ ok: false, message: "Enter the amount without commas or spaces, for example 1250.00." });
    }
    for (const other of ["$350", "350 USD", "350.", ".5", "3e2", "abc", "350.5.0"]) {
      expect(normalizeAmount(other).ok, other).toBe(false);
    }
  });
});
