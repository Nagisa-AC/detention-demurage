import { describe, expect, it } from "vitest";
import { decisionText, endedText, expiredNote, explainAssessment, resolveHref, type AssessmentInput } from "./trip-links-view";

const base: AssessmentInput = {
  outcome: "queued",
  tripId: null,
  newShipment: false,
  containerValid: true,
  containerKey: "SLLU0000027",
  blKey: null,
  blTripIds: [],
  blShipmentIds: [],
  overlappingTripIds: [],
  overlappingInvoiceIds: [],
  sameContainerTripIds: [],
};
const labels = { trip: (id: string) => `Trip ${id}`, invoice: (id: string) => `INV-${id}` };

describe("staff matching words", () => {
  it("explains each thing the checks can do, from what the planner actually found", () => {
    expect(explainAssessment({ ...base, blKey: "MAEU1", blTripIds: ["2", "1"] }, labels)).toEqual([
      "B/L MAEU1 already has 2 trips for this container (Trip 1, Trip 2), so the checks can't tell which one.",
    ]);
    expect(explainAssessment({ ...base, blKey: "MAEU1", blShipmentIds: ["a", "b"] }, labels)[0]).toMatch(/is on 2 shipments and none has a trip/);
    expect(explainAssessment({ ...base, overlappingTripIds: ["1"], overlappingInvoiceIds: ["9"] }, labels)).toEqual([
      "The invoice has no B/L. Its charge dates overlap 1 trip (Trip 1) and 1 other unlinked invoice (INV-9) for this container, so the checks can't pick one.",
    ]);
    expect(explainAssessment(base, labels)[0]).toMatch(/could not settle this line/);
    expect(explainAssessment({ ...base, outcome: "would_link", tripId: "3" }, labels)[0]).toMatch(/^The checks would link this line to Trip 3 on their next run\./);
    expect(explainAssessment({ ...base, outcome: "would_create", newShipment: true }, labels)).toEqual([
      "No trip matches. The checks would start a new shipment and a new trip for it on their next run.",
    ]);
    const invalid = explainAssessment({ ...base, containerValid: false, containerKey: "SLLU0000028", outcome: "would_create" }, labels);
    expect(invalid[0]).toMatch(/does not pass the ISO 6346 check.*SLLU0000028.*corrected in review/);
    expect(invalid).toHaveLength(2);
  });

  it("writes the expiry note, decisions and endings in short sentences", () => {
    expect(expiredNote("line_edited", "Dec 14, 2026")).toBe("Earlier decision expired: line was edited on Dec 14, 2026.");
    expect(expiredNote("invoice_set_aside", "Dec 14, 2026")).toBe("Earlier decision expired: invoice was set aside on Dec 14, 2026.");
    expect(expiredNote("unknown", "Dec 14, 2026")).toBe("Earlier decision expired: line or invoice changed on Dec 14, 2026.");
    expect(decisionText("no_trip", null)).toBe("Belongs to no trip");
    expect(decisionText("trip", "Trip 1")).toBe("Linked to Trip 1");
    expect(endedText({ kind: "undone", reason: "Wrong line.", by: "Ada", when: "Dec 14" })).toBe("Undone by Ada Dec 14. Reason: Wrong line.");
    expect(endedText({ kind: "moved", reason: "March.", by: "Bea", when: "Dec 15" })).toBe("Replaced by Bea Dec 15. Reason: March.");
    expect(endedText({ kind: "expired", reason: "line_removed", by: null, when: "Dec 16" })).toBe("Expired Dec 16: line was removed from the invoice.");
    expect(resolveHref("c 1", "MSKU 1")).toBe("/containers/resolve?customer=c%201&container=MSKU%201");
  });
});
