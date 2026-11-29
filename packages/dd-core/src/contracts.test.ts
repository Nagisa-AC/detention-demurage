import { describe, expect, it } from "vitest";
import {
  CONTRACT_MISSING,
  ContractPlanError,
  pickContract,
  planAmendment,
  planCorrection,
  type ContractVersionView,
} from "./contracts.js";

const february = version("v1", 1, "2026-02-01", "2026-02-28", 5, "150.00", null);
const march = version("v2", 2, "2026-03-01", "2026-03-31", 7, "180.00", null);

describe("contract version pick", () => {
  it("uses February's 5 free days and March's 7", () => {
    const catalog = [february, march];
    expect(pickContract(catalog, "sample_line", { from: "2026-02-10", to: "2026-02-20" }, "USD")).toMatchObject({
      status: "priced",
      versionId: "v1",
      freeDays: 5,
    });
    expect(pickContract(catalog, "sample_line", { from: "2026-03-04", to: "2026-03-10" }, "USD")).toMatchObject({
      status: "priced",
      versionId: "v2",
      freeDays: 7,
    });
  });

  it("needs info when free time starts in February and the charges are in March", () => {
    expect(pickContract([february, march], "sample_line", { from: "2026-02-26", to: "2026-03-04" }, "USD")).toEqual({
      status: "needs_info",
      missing: CONTRACT_MISSING.span,
    });
  });

  it("needs info when the period spans two versions even if the terms match", () => {
    const same = version("v2", 2, "2026-03-01", "2026-03-31", 5, "150.00", null);
    expect(pickContract([february, same], "sample_line", { from: "2026-02-26", to: "2026-03-04" }, "USD")).toEqual({
      status: "needs_info",
      missing: CONTRACT_MISSING.span,
    });
  });

  it("produces no price when a required term is not confirmed", () => {
    const unconfirmed = {
      ...february,
      terms: february.terms.map((term) => (term.kind === "free_time" && term.charge === "demurrage" ? { ...term, status: "needs_second_look" as const } : term)),
    };
    expect(pickContract([unconfirmed], "sample_line", { from: "2026-02-10", to: "2026-02-20" }, "USD")).toEqual({
      status: "not_evaluable",
    });
  });

  it("stops when the biller has no contract", () => {
    expect(pickContract([february], "other_line", { from: "2026-02-10", to: "2026-02-12" }, "USD")).toEqual({
      status: "needs_info",
      missing: CONTRACT_MISSING.noContract,
    });
  });

  it("prices from the correction and leaves the superseded version for old findings", () => {
    const corrected = version("v2", 2, "2026-02-01", "2026-02-28", 7, "150.00", null);
    const superseded = { ...february, supersededBy: "v2" };
    const picked = pickContract([superseded, corrected], "sample_line", { from: "2026-02-10", to: "2026-02-20" }, "USD");
    expect(picked).toMatchObject({ status: "priced", versionId: "v2", freeDays: 7 });
    expect(superseded.id).toBe("v1");
  });
});

describe("version writes", () => {
  it("shortens a Jan 1–Dec 31 version to Mar 2 when the next version starts Mar 3", () => {
    expect(planAmendment({ effectiveFrom: "2026-01-01", effectiveTo: "2026-12-31", supersededBy: null }, "2026-03-03")).toEqual({
      closeTo: "2026-03-02",
    });
    expect(planAmendment({ effectiveFrom: "2026-01-01", effectiveTo: null, supersededBy: null }, "2026-03-03")).toEqual({
      closeTo: "2026-03-02",
    });
  });

  it("refuses to extend an end date or to supersede a version twice", () => {
    expect(() => planAmendment({ effectiveFrom: "2026-01-01", effectiveTo: "2026-03-01", supersededBy: null }, "2026-06-01")).toThrow(
      ContractPlanError,
    );
    expect(() => planCorrection({ supersededBy: "v2" })).toThrow("A superseded version cannot be superseded twice.");
    expect(() => planCorrection({ supersededBy: null })).not.toThrow();
  });
});

function version(
  id: string,
  number: number,
  from: string,
  to: string | null,
  freeDays: number,
  perDay: string,
  supersededBy: string | null,
): ContractVersionView {
  return {
    id,
    contractId: "contract-1",
    partyId: "sample_line",
    reference: "SC-SYNTH-001",
    sourceKind: "service_contract",
    version: number,
    effectiveFrom: from,
    effectiveTo: to,
    supersededBy,
    terms: [
      {
        kind: "free_time",
        charge: "demurrage",
        freeDays,
        dayBasis: "calendar",
        countsWeekendsHolidays: true,
        status: "confirmed",
        sourceSection: "demurrage.free_days",
        sourcePage: null,
      },
      {
        kind: "free_time",
        charge: "detention",
        freeDays: 7,
        dayBasis: "calendar",
        countsWeekendsHolidays: true,
        status: "confirmed",
        sourceSection: "detention.free_days",
        sourcePage: null,
      },
      {
        kind: "rate",
        charge: "demurrage",
        fromDay: 1,
        toDay: null,
        perDay,
        currency: "USD",
        status: "confirmed",
        sourceSection: "rates.0",
        sourcePage: null,
      },
    ],
  };
}
