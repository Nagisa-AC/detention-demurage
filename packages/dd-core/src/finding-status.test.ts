import { describe, expect, it } from "vitest";
import {
  APPROVAL_REFERENCE,
  CHECKS_WAITING,
  DECIDED_FINDING_MISMATCH,
  FindingStatusError,
  FINDING_STATUSES,
  findingIdentity,
  findingMismatches,
  planQualifyingEntry,
  planReversal,
  planSendTransition,
  planStaffTransition,
  realizedNet,
  type FindingStatusName,
  type StaffStep,
} from "./finding-status.js";

const lines = ["ln_2", "ln_1"];
const evidence = [{ field: "amount" }];

describe("finding identity", () => {
  it("ignores convention and the order of line ids", () => {
    const day0 = findingIdentity({ rule: "R3", ground: "billing_error", lineIds: lines, evidence });
    const day1 = findingIdentity({ rule: "R3", ground: "billing_error", lineIds: ["ln_1", "ln_2"], evidence });
    expect(day1).toEqual(day0);
    expect(day0.lineKey).toBe("ln_1|ln_2");
    expect(day0.part).toBe("lines");
  });

  it("keeps an R4 total apart from the line finding that shares its line ids", () => {
    const line = findingIdentity({ rule: "R4", ground: "billing_error", lineIds: ["ln_1"], evidence });
    const total = findingIdentity({
      rule: "R4",
      ground: "billing_error",
      lineIds: ["ln_1"],
      evidence: [{ field: "total_due" }],
    });
    expect(line.part).toBe("lines");
    expect(total.part).toBe("total");
    expect(total.lineKey).toBe(line.lineKey);
  });
});

describe("staff transitions", () => {
  const allowed: { from: FindingStatusName; step: StaffStep }[] = [
    { from: "identified", step: { to: "validated", actor: "Ada" } },
    { from: "identified", step: { to: "dropped", actor: "Ada", reason: "Not worth sending" } },
    { from: "validated", step: { to: "dropped", actor: "Ada", reason: "Customer declined" } },
    {
      from: "validated",
      step: { to: "approved", actor: "Ada", source: "customer", convention: "day1", instructionNote: "Call with Harbor, May 3" },
    },
    {
      from: "validated",
      step: { to: "approved", actor: "Ada", source: "staff", convention: "day0", instructionNote: "Email on May 2" },
    },
    {
      from: "disputed",
      step: { to: "accepted", actor: "Ada", replyRef: "reply-1", agreedAmount: "450.00", disputableAmount: "500.00", currency: "USD" },
    },
    { from: "disputed", step: { to: "rejected", actor: "Ada", replyRef: "reply-2" } },
    { from: "approved", step: { to: "dropped", actor: "Ada", reason: "The latest checks no longer find this." } },
    { from: "accepted", step: { to: "dropped", actor: "Ada", reason: "Customer walked away" } },
    { from: "rejected", step: { to: "dropped", actor: "Ada", reason: "Closed" } },
  ];

  it("allows each staff step and keeps the reason off the result's status name", () => {
    expect(allowed.map((row) => planStaffTransition(row.from, row.step).status)).toEqual([
      "validated",
      "dropped",
      "dropped",
      "approved",
      "approved",
      "accepted",
      "rejected",
      "dropped",
      "dropped",
      "dropped",
    ]);
    const dropped = planStaffTransition("identified", { to: "dropped", actor: "Ada", reason: "Not worth sending" });
    expect(dropped.dropReason).toBe("Not worth sending");
    const staff = planStaffTransition("validated", {
      to: "approved",
      actor: "Ada",
      source: "staff",
      convention: "day0",
      instructionNote: "Email on May 2",
    });
    expect(staff).toMatchObject({ approvedConvention: "day0", approvalSource: "staff", instructionNote: "Email on May 2" });
  });

  it("caps a partial agreement by the disputable amount of the approved convention", () => {
    expect(() =>
      planStaffTransition("disputed", {
        to: "accepted",
        actor: "Ada",
        replyRef: "reply-1",
        agreedAmount: "501.00",
        disputableAmount: "500.00",
        currency: "USD",
      }),
    ).toThrow(FindingStatusError);
    expect(() =>
      planStaffTransition("disputed", {
        to: "accepted",
        actor: "Ada",
        replyRef: "reply-1",
        agreedAmount: "501.00",
        disputableAmount: "500.00",
        currency: "USD",
      }),
    ).toThrow("The agreed amount cannot exceed the disputable amount.");
  });

  it("refuses every staff jump that is not a single allowed step", () => {
    const ok = new Set(allowed.map((row) => `${row.from}>${row.step.to}`));
    for (const from of FINDING_STATUSES) {
      for (const to of FINDING_STATUSES) {
        if (ok.has(`${from}>${to}`)) continue;
        const step = stepFor(to);
        if (step === null) continue;
        expect(() => planStaffTransition(from, step), `${from} to ${to}`).toThrow(
          `A finding cannot go from ${from} to ${to}.`,
        );
      }
    }
  });

  it("refuses a drop without a reason and any approval without a reference, the customer's too", () => {
    expect(() => planStaffTransition("identified", { to: "dropped", actor: "Ada", reason: "  " })).toThrow(
      "A dropped finding needs a reason.",
    );
    for (const source of ["staff", "customer"] as const) {
      expect(() =>
        planStaffTransition("validated", { to: "approved", actor: "Ada", source, convention: "day1" }),
      ).toThrow(APPROVAL_REFERENCE);
    }
    expect(
      planStaffTransition("validated", {
        to: "approved",
        actor: "Ada",
        source: "customer",
        convention: "day1",
        instructionNote: " Email from Harbor, ref 88 ",
      }),
    ).toMatchObject({ approvalSource: "customer", approvedBy: "Ada", instructionNote: "Email from Harbor, ref 88" });
  });
});

describe("send gate", () => {
  it("disputes an approved finding and a rejected one, and sends a disputed one again", () => {
    expect(planSendTransition("approved").status).toBe("disputed");
    expect(planSendTransition("rejected").status).toBe("disputed");
    expect(planSendTransition("disputed").status).toBe("disputed");
  });

  it("refuses every other status, including identified to disputed", () => {
    for (const from of FINDING_STATUSES) {
      if (from === "approved" || from === "rejected" || from === "disputed") continue;
      expect(() => planSendTransition(from), from).toThrow(`A finding cannot go from ${from} to disputed.`);
    }
  });
});

describe("qualifying ledger entries", () => {
  it("realizes 450 of a 500 agreement and then fills it to 500", () => {
    expect(planQualifyingEntry("accepted", "500.00", [], "450.00")).toBe("realized");
    expect(planQualifyingEntry("realized", "500.00", [credit("paid", "300.00")], "200.00")).toBe("realized");
  });

  it("refuses an entry that would pass the agreed amount, and a jump to realized", () => {
    expect(() => planQualifyingEntry("realized", "500.00", [credit("paid", "500.00")], "1.00")).toThrow(
      "Recorded entries would pass the agreed amount.",
    );
    expect(() => planQualifyingEntry("identified", "500.00", [], "500.00")).toThrow(
      "A finding cannot go from identified to realized.",
    );
  });

  it("frees room from the net, so a reversed credit can be recorded again on a 500 agreement", () => {
    const paid = [credit("credit", "500.00"), reversal("undo", "500.00", "credit")];
    expect(realizedNet(paid)).toBe("0.00");
    expect(planQualifyingEntry("realized", "500.00", paid, "500.00")).toBe("realized");
    expect(realizedNet([...paid, credit("again", "500.00")])).toBe("500.00");
  });

  it("lets a 200 reversal on a 500 credit make room for another 200, and refuses 300", () => {
    const paid = [credit("credit", "500.00"), reversal("undo", "200.00", "credit")];
    expect(realizedNet(paid)).toBe("300.00");
    expect(planQualifyingEntry("realized", "500.00", paid, "200.00")).toBe("realized");
    expect(realizedNet([...paid, credit("rest", "200.00")])).toBe("500.00");
    expect(() => planQualifyingEntry("realized", "500.00", paid, "300.00")).toThrow(
      "Recorded entries would pass the agreed amount.",
    );
  });

  it("nets a 500 credit and a 500 reversal to zero", () => {
    const entries = [
      { id: "credit", kind: "credit_issued", amount: "500.00", reversesId: null },
      { id: "undo", kind: "reversed", amount: "500.00", reversesId: "credit" },
    ];
    expect(realizedNet(entries)).toBe("0.00");
    expect(() => planReversal("0.00", "1.00")).toThrow("A reversal cannot exceed the realized total.");
  });
});

describe("decided findings the latest run does not produce", () => {
  it("flags the invoice once and leaves an identified status alone", () => {
    const flagged = findingMismatches(
      [
        { id: "past", customerId: "c", invoiceId: "inv", status: "approved" },
        { id: "fresh", customerId: "c", invoiceId: "inv", status: "identified" },
        { id: "other", customerId: "c", invoiceId: "kept", status: "validated" },
        { id: "aside", customerId: "c", invoiceId: "skipped", status: "validated" },
      ],
      [{ customerId: "c", invoiceIds: ["inv", "kept"], statusIds: ["other"] }],
    );
    expect(flagged).toEqual([{ customerId: "c", invoiceId: "inv", message: DECIDED_FINDING_MISMATCH }]);
  });

  it("says the checks are out of date when the latest run failed, and never compares an older run", () => {
    const flagged = findingMismatches(
      [
        { id: "past", customerId: "c", invoiceId: "inv", status: "approved" },
        { id: "fresh", customerId: "c", invoiceId: "new", status: "identified" },
      ],
      [{ customerId: "c", invoiceIds: [], statusIds: [], waiting: true }],
    );
    expect(flagged).toEqual([{ customerId: "c", invoiceId: "inv", message: CHECKS_WAITING }]);
  });
});

function credit(id: string, amount: string) {
  return { id, kind: "credit_issued", amount, reversesId: null };
}

function reversal(id: string, amount: string, reversesId: string) {
  return { id, kind: "reversed", amount, reversesId };
}

function stepFor(to: FindingStatusName): StaffStep | null {
  if (to === "validated") return { to, actor: "Ada" };
  if (to === "dropped") return { to, actor: "Ada", reason: "Closed" };
  if (to === "approved") return { to, actor: "Ada", source: "customer", convention: "day1", instructionNote: "Call, May 3" };
  if (to === "accepted") {
    return { to, actor: "Ada", replyRef: "reply", agreedAmount: "1.00", disputableAmount: "1.00", currency: "USD" };
  }
  if (to === "rejected") return { to, actor: "Ada", replyRef: "reply" };
  return null;
}
