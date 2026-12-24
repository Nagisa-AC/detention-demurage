import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadCustomerConfig, UNCONFIGURED_BILLING_PARTY, billerKind, type CustomerConfig } from "../config.js";
import { ELEMENT_KEYS, type ElementKey } from "../elements.js";
import { catalogFromConfig, CONTRACT_MISSING } from "../contracts.js";
import { findingsCsv, reportJson } from "../findings.js";
import { assignPresence } from "../presence.js";
import { startReview, type ReviewedElement } from "../review.js";
import {
  fixtureTruthSchema,
  pageExtractionSchema,
  type ElementRecord,
  type Finding,
  type FixtureTruth,
  type PageExtraction,
  type PrintedChargeLine,
  type StitchedInvoice,
} from "../schema.js";
import { stitch } from "../stitch.js";
import { OSRA_2022_ELEMENTS } from "./elementLists.js";
import { R5_SAME_DATE } from "./moneyPolicy.js";
import { PRINTED_MISSING } from "./printedFreeTime.js";
import { runRules, type ReportFinding, type RunInvoice, type RunLine, type RunReport } from "./runRules.js";
import { ruleSetFor, ruleSetLabel, type BillerKind, type RuleSetId } from "./ruleSet.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const fixtureDir = path.join(repoRoot, "fixtures/synthetic");
const harborPath = path.join(repoRoot, "fixtures/config/harbor_home.yaml");
const fixtureIds = [
  "clean",
  "missing_elements",
  "late_37",
  "free_time_overbill",
  "arithmetic",
  "duplicate_a",
  "duplicate_b",
  "split_row",
] as const;
const removed = ["free_time_start", "free_time_end", "cert_rules_compliance", "cert_no_contribution"] as const;

function fixtureRules(
  invoices: Parameters<typeof runRules>[0],
  config: Parameters<typeof runRules>[1],
  convention: Parameters<typeof runRules>[2],
  parties: Parameters<typeof runRules>[3],
  reissues: Parameters<typeof runRules>[4],
  options?: Parameters<typeof runRules>[6],
) {
  return runRules(invoices, config, convention, parties, reissues, catalogFromConfig(config), options);
}

describe("runRules", () => {
  it("finds SYN-1004's 500.00 from its printed free time with no contract, and nothing else from printed free time", () => {
    const loaded = fixtureIds.map((id) => load(id));
    const invoices = loaded.map((entry) => entry.invoice);
    const parties = partyMap(invoices, "sample_line");
    const config = { ...harbor(), contract_terms: [] };
    for (const convention of ["day1", "day0"] as const) {
      const report = fixtureRules(invoices, config, convention, parties, []);
      expect(amounts(report, "SYN-1004")).toEqual([{ rule: "R3", ground: "billing_error", disputable_amount: "500.00", currency: "USD" }]);
      expect(outcome(report, "SYN-1004", "R3")).toEqual({ rule: "R3", outcome: "finding", convention_sensitive: false, basis: "printed" });
      expect(report.findings.filter((finding) => finding.rule === "R3").map((finding) => finding.invoice_id)).toEqual(["SYN-1004"]);
      // SYN-1005's first line does not add up (6 x 250.00 is not 1750.00), so its printed free time is not used.
      expect(outcome(report, "SYN-1005", "R3")).toMatchObject({
        outcome: "needs_info",
        missing: CONTRACT_MISSING.noContract,
        printed: PRINTED_MISSING.lines,
      });
    }
  });

  it("matches all eight fixtures under both conventions", () => {
    const loaded = fixtureIds.map((id) => load(id));
    const invoices = loaded.map((entry) => entry.invoice);
    const parties = partyMap(invoices, "sample_line");
    const day1 = fixtureRules(invoices, harbor(), "day1", parties, []);
    const day0 = fixtureRules(invoices, harbor(), "day0", parties, []);

    expect(amounts(day1, "SYN-1004")).toEqual([{ rule: "R3", ground: "billing_error", disputable_amount: "500.00", currency: "USD" }]);
    expect(amounts(day0, "SYN-1004")).toEqual([{ rule: "R3", ground: "billing_error", disputable_amount: "750.00", currency: "USD" }]);
    expect(outcome(day1, "SYN-1004", "R3")?.convention_sensitive).toBe(true);
    expect(outcome(day0, "SYN-1004", "R3")?.convention_sensitive).toBe(true);

    for (const report of [day1, day0]) {
      expect(report.findings.filter((finding) => finding.invoice_id === "SYN-1003")).toEqual([
        expect.objectContaining({
          rule: "R2",
          ground: "late_invoice",
          citations: ["46 CFR 541.7(a)"],
          disputable_amount: "1100.00",
          currency: "USD",
          do_not_pursue: false,
        }),
      ]);
      expect(outcome(report, "SYN-1003", "R2")?.convention_sensitive).toBe(false);
      expect(partOf(report, "SYN-1005")).toEqual([
        { rule: "R4", ground: "billing_error", part: "line", disputable_amount: "250.00", currency: "USD" },
        { rule: "R4", ground: "billing_error", part: "total", disputable_amount: "250.00", currency: "USD" },
      ]);
      expect(overlapOf(report, "SYN-1007")).toEqual([
        { rule: "R5", ground: "duplicate_charge", overlapping_days: 3, disputable_amount: "600.00", currency: "USD" },
      ]);
      expect(amounts(report, "SYN-1006")).toEqual([]);
      expect(amounts(report, "SYN-1001")).toEqual([]);
      expect(amounts(report, "SYN-1008")).toEqual([]);
      expect(amounts(report, "SYN-1002")).toEqual([]);
      for (const rule of ["R1", "R2", "R3", "R4", "R5"] as const) {
        expect(report.not_evaluable).toContainEqual({ invoice_id: "SYN-1002", rule });
      }
    }

    expect(day1.total_disputable).toEqual([{ currency: "USD", amount: "2700.00" }]);
    expect(day0.total_disputable).toEqual([{ currency: "USD", amount: "2950.00" }]);
    expect(findingsCsv(day1)).toBe(findingsCsv(fixtureRules([...invoices].reverse(), harbor(), "day1", parties, [])));
    expect(reportJson(day1)).toBe(reportJson(fixtureRules(invoices, harbor(), "day1", parties, [])));
    expect(findingsCsv(day1).endsWith("\n")).toBe(true);
    expect(findingsCsv(day1).includes("\r")).toBe(false);

    const parsed = JSON.parse(reportJson(day1)) as { invoices: { invoice_id: string; elements: Record<string, unknown> }[] };
    expect(Object.keys(parsed)).toEqual([
      "convention",
      "total_disputable",
      "total_defense",
      "findings",
      "not_evaluable",
      "needs_info",
      "invoices",
    ]);
    const clean = parsed.invoices.find((invoice) => invoice.invoice_id === "SYN-1001");
    expect(clean).toBeDefined();
    expect(Object.keys(clean ?? {})).toEqual([
      "invoice_id",
      "rule_set",
      "elements",
      "outcomes",
      "disputable",
      "hold",
      "defense",
      "currency",
      "do_not_pursue",
      "superseded_by",
    ]);
    expect(day1.findings.every((finding) => finding.rule_set === "part541")).toBe(true);
    expect(day1.findings.filter((finding) => finding.rule === "R1" || finding.rule === "R2").every((finding) => finding.rule_version === 2)).toBe(true);
    expect(day1.findings.filter((finding) => finding.rule === "R3").every((finding) => finding.rule_version === 3)).toBe(true);
    expect(day1.findings.filter((finding) => finding.rule === "R4" || finding.rule === "R5").every((finding) => finding.rule_version === 1)).toBe(true);
    expect(Object.keys(clean?.elements ?? {})).toEqual([...ELEMENT_KEYS]);
  });

  it("gives a prospect with audit_parties and no authorization the same findings and amounts as a customer", () => {
    const invoices = fixtureIds.map((id) => load(id).invoice);
    const parties = partyMap(invoices, "sample_line");
    const customer = harbor();
    const prospect: CustomerConfig = {
      ...structuredClone(customer),
      authorization: null,
      billing_parties: { pursue: [], do_not_pursue: [] },
      audit_parties: ["sample_line", "cobalt_line", "northbay_line"],
    };
    for (const convention of ["day0", "day1"] as const) {
      const asCustomer = fixtureRules(invoices, customer, convention, parties, []);
      const asProspect = fixtureRules(invoices, prospect, convention, parties, []);
      expect(reportJson(asProspect)).toBe(reportJson(asCustomer));
      expect(findingsCsv(asProspect)).toBe(findingsCsv(asCustomer));
      expect(asProspect.total_disputable).toEqual(asCustomer.total_disputable);
      // No invoice is held for an unset carrier: every one gets its rule set.
      expect(asProspect.invoices.every((invoice) => invoice.rule_set !== null)).toBe(true);
    }
    // Without audit_parties and without an authorization, every invoice would be held: the fix is what lists them.
    const unlisted: CustomerConfig = { ...prospect, audit_parties: [], billing_party_kinds: {}, party_names: {}, contract_terms: [], store_contract_terms: false };
    const held = fixtureRules(invoices, unlisted, "day1", parties, []);
    expect(held.findings).toEqual([]);
  });

  it("stores each invoice's counted amount, and the included amounts sum to the total", () => {
    const loaded = fixtureIds.map((id) => load(id));
    const invoices = loaded.map((entry) => entry.invoice);
    const parties = partyMap(invoices, "sample_line");
    for (const convention of ["day0", "day1"] as const) {
      const report = fixtureRules(invoices, harbor(), convention, parties, []);
      expect(invoiceOf(report, "SYN-1005")?.disputable).toBe("500.00");
      expectCounted(report);
      for (const entry of loaded) {
        expectCounted(fixtureRules([entry.invoice], harbor(), convention, partyMap([entry.invoice], "sample_line"), []));
      }
    }
  });

  it("finds the confirmed absences after review", () => {
    const { invoice, stitched, elements, truth } = load("missing_elements");
    const session = startReview({
      documentHash: "hash-missing",
      invoice: stitched,
      elements,
      pages: truth.pages,
      name: "Reviewer",
      at: "2026-11-09T21:13:00Z",
    });
    for (let page = 1; page <= truth.pages; page += 1) session.acknowledge(page);
    for (const key of removed) session.confirmAbsent(key);
    session.approveLines();
    const reviewed = toRun(stitched, session.finish().elements);
    const expected = truth.review_cases?.after_review.finding;
    if (expected === undefined) throw new Error("missing_elements records the review");

    for (const convention of ["day0", "day1"] as const) {
      const report = fixtureRules([reviewed], harbor(), convention, { [reviewed.invoice_number]: "sample_line" }, []);
      expect(report.findings).toEqual([
        expect.objectContaining({
          rule: "R1",
          ground: "missing_information",
          citations: expected.citations,
          disputable_amount: expected.disputable_amount,
          currency: expected.currency,
        }),
      ]);
      expect(amounts(fixtureRules([invoice], harbor(), convention, { [invoice.invoice_number]: "sample_line" }, []), "SYN-1002")).toEqual([]);
    }
  });

  it("counts an overlapping line once", () => {
    const later = overbillLine("SYN-9001", "2026-02-25", "2000.00");
    const earlier = earlierOverlap();
    const parties = partyMap([earlier, later], "sample_line");
    const report = fixtureRules([later, earlier], harbor(), "day1", parties, []);
    expect(amounts(report, "SYN-9001")).toEqual([
      { rule: "R3", ground: "billing_error", disputable_amount: "900.00", currency: "USD" },
      { rule: "R4", ground: "billing_error", disputable_amount: "400.00", currency: "USD" },
    ]);
    expect(report.needs_info.some((note) => note.rule === "R5" && note.missing?.includes("cannot be established"))).toBe(true);
    // The overlap can't be priced, so nothing is counted until a person looks at both invoices (money-v2).
    expect(report.total_disputable).toEqual([{ currency: "USD", amount: "0.00" }]);
    expect(invoiceOf(report, "SYN-9001")).toMatchObject({
      disputable: "0.00",
      hold: { reasons: [{ code: "overlap_amount", invoices: [earlier.invoice_number] }] },
    });

    const alone = fixtureRules([later], harbor(), "day1", partyMap([later], "sample_line"), []);
    expect(amounts(alone, "SYN-9001").map((finding) => finding.disputable_amount)).toEqual(["900.00", "400.00"]);
    expect(alone.total_disputable).toEqual([{ currency: "USD", amount: "900.00" }]);

    const gap = overbillLine("SYN-9001", "2026-02-25", "2100.00");
    const withGap = fixtureRules([gap, earlier], harbor(), "day1", partyMap([gap, earlier], "sample_line"), []);
    expect(amounts(withGap, "SYN-9001").map((finding) => finding.disputable_amount).sort()).toEqual(["100.00", "400.00", "900.00"]);
    expect(withGap.needs_info.some((note) => note.rule === "R5")).toBe(true);
    expect(withGap.total_disputable).toEqual([{ currency: "USD", amount: "0.00" }]);
    const gapAlone = fixtureRules([gap], harbor(), "day1", partyMap([gap], "sample_line"), []);
    expect(gapAlone.total_disputable).toEqual([{ currency: "USD", amount: "1000.00" }]);

    const late = overbillLine("SYN-9001", "2026-04-01", "2100.00");
    const withLate = fixtureRules([late, earlier], harbor(), "day1", partyMap([late, earlier], "sample_line"), []);
    expect(amounts(withLate, "SYN-9001").map((finding) => finding.rule).sort()).toEqual(["R2", "R3", "R4", "R4"]);
    expect(withLate.findings.find((finding) => finding.rule === "R2")?.disputable_amount).toBe("2100.00");
    expect(withLate.total_disputable).toEqual([{ currency: "USD", amount: "0.00" }]);
    const lateAlone = fixtureRules([late], harbor(), "day1", partyMap([late], "sample_line"), []);
    expect(lateAlone.total_disputable).toEqual([{ currency: "USD", amount: "2100.00" }]);
  });

  it("does not net an underbilled line against an overbilled line", () => {
    const invoice = load("arithmetic").invoice;
    const first = invoice.lines[0];
    const second = invoice.lines[1];
    if (first === undefined || second === undefined) throw new Error("arithmetic has two lines");
    const under = withLines(withElement(invoice, "total_due", "3150.00", "3150.00"), [first, { ...second, amount: "1400.00" }]);
    const report = fixtureRules([under], harbor(), "day1", partyMap([under], "sample_line"), []);
    expect(report.findings.map((finding) => finding.disputable_amount)).toEqual(["250.00"]);
    expect(report.total_disputable).toEqual([{ currency: "USD", amount: "250.00" }]);
  });

  it("reports R2 on a reissue only when both dates are late", () => {
    const original = load("late_37").invoice;
    const onTime = withNumber(withElement(original, "invoice_date", "2026-03-10", "2026-03-10"), "SYN-2003");
    const bothLate = withNumber(withElement(withElement(original, "invoice_date", "2026-05-15", "2026-05-15"), "total_due", "800.00", "800.00"), "SYN-2003");
    const ownClock = withNumber(
      withElement(withChargedTo(original, "2026-04-01"), "invoice_date", "2026-04-20", "2026-04-20"),
      "SYN-2003",
    );
    const link = { invoice_number: "SYN-2003", reissue_of: original.invoice_number };

    const quiet = fixtureRules([original, onTime], harbor(), "day1", partyMap([original, onTime], "sample_line"), [link]);
    expect(quiet.findings.filter((finding) => finding.rule === "R2")).toEqual([]);

    const lateOriginal = withElement(original, "invoice_date", "2026-03-10", "2026-03-10");
    const lateReissue = withNumber(withElement(original, "invoice_date", "2026-05-01", "2026-05-01"), "SYN-2004");
    const oneSide = fixtureRules(
      [lateOriginal, lateReissue],
      harbor(),
      "day1",
      partyMap([lateOriginal, lateReissue], "sample_line"),
      [{ invoice_number: "SYN-2004", reissue_of: lateOriginal.invoice_number }],
    );
    expect(oneSide.findings.filter((finding) => finding.rule === "R2")).toEqual([]);

    const reported = fixtureRules([original, bothLate], harbor(), "day0", partyMap([original, bothLate], "sample_line"), [link]);
    expect(reported.findings.filter((finding) => finding.rule === "R2")).toEqual([
      expect.objectContaining({ invoice_id: "SYN-2003", disputable_amount: "800.00", currency: "USD" }),
    ]);

    const separate = fixtureRules([original, ownClock], harbor(), "day1", partyMap([original, ownClock], "sample_line"), [link]);
    expect(separate.findings.filter((finding) => finding.rule === "R2")).toEqual([]);
  });

  it("keeps a finding when another R5 pair cannot be judged", () => {
    const earlier = load("duplicate_a").invoice;
    const later = load("duplicate_b").invoice;
    const twin = withNumber(later, "SYN-1099");
    const report = fixtureRules([twin, earlier, later], harbor(), "day1", partyMap([earlier, later, twin], "sample_line"), []);
    expect(overlapOf(report, "SYN-1007")).toEqual([
      { rule: "R5", ground: "duplicate_charge", overlapping_days: 3, disputable_amount: "600.00", currency: "USD" },
    ]);
    expect(report.not_evaluable).toContainEqual({ invoice_id: "SYN-1007", rule: "R5", missing: R5_SAME_DATE });
    expect(outcome(report, "SYN-1007", "R5")).toEqual({ rule: "R5", outcome: "finding", not_evaluable: true, missing: R5_SAME_DATE });
  });

  it("uses the resolved party id and never the printed name", () => {
    const earlier = load("duplicate_a").invoice;
    const later = load("duplicate_b").invoice;
    const split = fixtureRules([earlier, later], harbor(), "day1", { "SYN-1006": "sample_line", "SYN-1007": "cobalt_line" }, []);
    expect(split.findings.filter((finding) => finding.rule === "R5")).toEqual([]);

    const named = load("free_time_overbill").invoice;
    const report = fixtureRules([named], harbor(), "day1", { "SYN-1004": "Sample Line Logistics" }, []);
    expect(report.findings.filter((finding) => finding.rule === "R3")).toEqual([]);
    expect(outcome(report, "SYN-1004", "R3")?.outcome).toBe("not_evaluable");

    const missing = fixtureRules([earlier, later], harbor(), "day1", { "SYN-1006": "sample_line" }, []);
    expect(missing.findings.filter((finding) => finding.rule === "R5")).toEqual([]);
    expect(outcome(missing, "SYN-1007", "R5")?.outcome).toBe("not_evaluable");
    expect(outcome(missing, "SYN-1006", "R5")?.outcome).toBe("none");
  });

  it("lists an NVOCC invoice as needs_info and leaves it out of the total", () => {
    const invoice = load("late_37").invoice;
    const config = { ...harbor(), billing_party_kinds: { sample_line: "nvocc" as const } };
    const report = fixtureRules([invoice], config, "day1", partyMap([invoice], "sample_line"), []);
    expect(report.invoices.find((row) => row.invoice_id === "SYN-1003")?.rule_set).toBe("part541_nvocc");
    expect(report.findings.filter((finding) => finding.rule === "R2")).toEqual([]);
    // R3 has no contract terms for these dates, so it checks the free time printed on the invoice: nothing inside it is charged.
    expect(report.needs_info).toEqual([{ invoice_id: "SYN-1003", rule: "R2" }]);
    expect(outcome(report, "SYN-1003", "R3")).toMatchObject({ outcome: "none", basis: "printed" });
    expect(report.total_disputable).toEqual([{ currency: "USD", amount: "0.00" }]);
  });

  it("ignores the deprecated billed-party role when the biller is an ocean carrier", () => {
    const invoice = load("late_37").invoice;
    const config = { ...harbor(), billed_party_role: "nvocc_passthrough" as const, nvocc: "Harbor Forwarding" };
    const report = fixtureRules([invoice], config, "day1", partyMap([invoice], "sample_line"), []);
    expect(report.findings.some((finding) => finding.rule === "R2" && finding.rule_set === "part541")).toBe(true);
    expect(report.needs_info).toEqual([]);
    expect(outcome(report, "SYN-1003", "R3")).toMatchObject({ outcome: "none", basis: "printed" });
  });

  it("marks do-not-pursue findings and leaves them out of the total", () => {
    const late = load("late_37").invoice;
    const arith = load("arithmetic").invoice;
    const report = fixtureRules(
      [late, arith],
      harbor(),
      "day1",
      { "SYN-1003": "northbay_line", "SYN-1005": "sample_line" },
      [],
    );
    const refused = report.findings.filter((finding) => finding.invoice_id === "SYN-1003");
    expect(refused.map((finding) => finding.disputable_amount)).toEqual(["1100.00"]);
    expect(refused.every((finding) => finding.do_not_pursue)).toBe(true);
    expect(report.findings.filter((finding) => finding.invoice_id === "SYN-1005").every((finding) => finding.do_not_pursue)).toBe(false);
    expect(report.total_disputable).toEqual([{ currency: "USD", amount: "500.00" }]);
    expect(invoiceOf(report, "SYN-1003")).toMatchObject({ disputable: "1100.00", currency: "USD", do_not_pursue: true, superseded_by: "" });
    expect(invoiceOf(report, "SYN-1005")).toMatchObject({ disputable: "500.00", currency: "USD", do_not_pursue: false, superseded_by: "" });
    expectCounted(report);
    expect(findingsCsv(report)).toContain("1100.00,USD,true,");
    expect(findingsCsv(report)).toContain("250.00,USD,false,");
  });

  it("counts a reissued overbill once", () => {
    const original = load("free_time_overbill").invoice;
    const reissue = withNumber(original, "SYN-2004");
    const report = fixtureRules([original, reissue], harbor(), "day1", partyMap([original, reissue], "sample_line"), [
      { invoice_number: "SYN-2004", reissue_of: "SYN-1004" },
    ]);
    const originals = report.findings.filter((finding) => finding.invoice_id === "SYN-1004");
    const reissued = report.findings.filter((finding) => finding.invoice_id === "SYN-2004");
    expect(originals.map((finding) => finding.disputable_amount)).toEqual(["500.00"]);
    expect(originals.every((finding) => finding.superseded_by === "SYN-2004")).toBe(true);
    expect(reissued.map((finding) => finding.disputable_amount)).toEqual(["500.00"]);
    expect(reissued.every((finding) => finding.superseded_by === "")).toBe(true);
    expect(report.total_disputable).toEqual([{ currency: "USD", amount: "500.00" }]);
    expect(invoiceOf(report, "SYN-1004")).toMatchObject({ disputable: "500.00", do_not_pursue: false, superseded_by: "SYN-2004" });
    expect(invoiceOf(report, "SYN-2004")).toMatchObject({ disputable: "500.00", do_not_pursue: false, superseded_by: "" });
    expectCounted(report);
    expect(findingsCsv(report)).toContain("500.00,USD,false,SYN-2004,");
    expect(findingsCsv(report)).toContain("500.00,USD,false,,");
  });

  it("lists a superseded arithmetic finding and leaves it out of the total", () => {
    const original = load("arithmetic").invoice;
    const first = original.lines[0];
    const second = original.lines[1];
    if (first === undefined || second === undefined) throw new Error("arithmetic has two lines");
    const reissue = withNumber(
      withLines(withElement(original, "total_due", "2950.00", "2950.00"), [{ ...first, amount: "1500.00" }, second]),
      "SYN-2005",
    );
    const report = fixtureRules([original, reissue], harbor(), "day1", partyMap([original, reissue], "sample_line"), [
      { invoice_number: "SYN-2005", reissue_of: original.invoice_number },
    ]);
    expect(report.findings.map((finding) => ({ invoice_id: finding.invoice_id, amount: finding.disputable_amount, superseded_by: finding.superseded_by }))).toEqual([
      { invoice_id: "SYN-1005", amount: "250.00", superseded_by: "SYN-2005" },
      { invoice_id: "SYN-1005", amount: "250.00", superseded_by: "SYN-2005" },
    ]);
    expect(report.total_disputable).toEqual([{ currency: "USD", amount: "0.00" }]);
    expect(invoiceOf(report, "SYN-1005")).toMatchObject({ disputable: "500.00", superseded_by: "SYN-2005" });
    expect(invoiceOf(report, "SYN-2005")).toMatchObject({ disputable: "0.00", superseded_by: "" });
    expectCounted(report);
  });
});

describe("findings report", () => {
  it("sorts disputable amounts as decimals", () => {
    const report = bare([
      fake("1000.00", "largest"),
      fake("20.00", "middle"),
      fake("3.00", "smallest"),
    ]);
    const rows = findingsCsv(report).trim().split("\n").slice(1);
    expect(rows.map((row) => row.split(",")[6])).toEqual(["3.00", "20.00", "1000.00"]);
    const parsed = JSON.parse(reportJson(report)) as { findings: { disputable_amount: string }[] };
    expect(parsed.findings.map((finding) => finding.disputable_amount)).toEqual(["3.00", "20.00", "1000.00"]);
  });

  it("prefixes formula characters in untrusted cells", () => {
    const prefixes = ["=SUM(A1)", "+1", "-1", "@cmd", "\tnote", "\rnote", "=a,b"];
    const report = bare(prefixes.map((explain, index) => fake("10.00", explain, { invoice_id: `SYN-${index}` })));
    const csv = findingsCsv(report);
    expect(csv).toContain("'=SUM(A1)");
    expect(csv).toContain("'+1");
    expect(csv).toContain("'-1");
    expect(csv).toContain("'@cmd");
    expect(csv).toContain("'\tnote");
    expect(csv).toContain("\"'\rnote\"");
    expect(csv).toContain("\"'=a,b\"");
    expect(csv).toContain(",10.00,");
    expect(csv.startsWith("invoice_id,rule,rule_version,rule_set,ground,line_ids,disputable_amount,currency,do_not_pursue,superseded_by,convention,citations,expected,actual,explain,evidence\n")).toBe(true);
  });

  it("prefixes a citation taken from the invoice", () => {
    const invoice = withElement(load("arithmetic").invoice, "applicable_rule", "=SUM(A1)", "=SUM(A1)");
    const csv = findingsCsv(fixtureRules([invoice], harbor(), "day1", partyMap([invoice], "sample_line"), []));
    expect(csv).toContain("'=SUM(A1)");
    expect(csv.includes(",=SUM(A1)")).toBe(false);
  });
});

function invoiceOf(report: RunReport, invoiceId: string): RunReport["invoices"][number] | undefined {
  return report.invoices.find((invoice) => invoice.invoice_id === invoiceId);
}

/** Included per-invoice amounts, seeded from the total so an all-excluded currency stays 0.00. */
function expectCounted(report: RunReport): void {
  const cents = new Map<string, number>();
  for (const total of report.total_disputable) cents.set(total.currency, 0);
  for (const invoice of report.invoices) {
    expect(invoice.disputable).toMatch(/^\d+\.\d{2}$/);
    if (invoice.do_not_pursue || invoice.superseded_by !== "") continue;
    const match = /^(\d+)\.(\d{2})$/.exec(invoice.disputable);
    if (match === null) throw new Error(invoice.disputable);
    cents.set(invoice.currency, (cents.get(invoice.currency) ?? 0) + Number(match[1]) * 100 + Number(match[2]));
  }
  const summed = [...cents.entries()]
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([currency, value]) => ({ currency, amount: `${Math.trunc(value / 100)}.${String(value % 100).padStart(2, "0")}` }));
  expect(summed).toEqual([...report.total_disputable].sort((left, right) => left.currency.localeCompare(right.currency)));
}

function amounts(report: RunReport, invoiceId: string): { rule: string; ground: string; disputable_amount: string; currency: string }[] {
  return report.findings
    .filter((finding) => finding.invoice_id === invoiceId)
    .map((finding) => ({
      rule: finding.rule,
      ground: finding.ground,
      disputable_amount: finding.disputable_amount,
      currency: finding.currency,
    }));
}

function partOf(report: RunReport, invoiceId: string): { rule: string; ground: string; part: string; disputable_amount: string; currency: string }[] {
  return report.findings
    .filter((finding) => finding.invoice_id === invoiceId)
    .map((finding) => ({
      rule: finding.rule,
      ground: finding.ground,
      part: finding.evidence.some((item) => item.field === "total_due") ? "total" : "line",
      disputable_amount: finding.disputable_amount,
      currency: finding.currency,
    }));
}

function overlapOf(report: RunReport, invoiceId: string): { rule: string; ground: string; overlapping_days: number; disputable_amount: string; currency: string }[] {
  return report.findings
    .filter((finding) => finding.invoice_id === invoiceId)
    .map((finding) => ({
      rule: finding.rule,
      ground: finding.ground,
      overlapping_days: leadingDays(finding.actual),
      disputable_amount: finding.disputable_amount,
      currency: finding.currency,
    }));
}

function leadingDays(actual: string): number {
  const match = /^(\d+) day/.exec(actual);
  if (match?.[1] === undefined) throw new Error(`No day count in ${actual}`);
  return Number(match[1]);
}

function outcome(report: RunReport, invoiceId: string, rule: string): RunReport["invoices"][number]["outcomes"][number] | undefined {
  return report.invoices.find((invoice) => invoice.invoice_id === invoiceId)?.outcomes.find((item) => item.rule === rule);
}

function harbor(): CustomerConfig {
  return recordOceanCarriers(structuredClone(loadCustomerConfig(harborPath)));
}

/** The saved harbor file stores no kinds. Money tests record ocean carrier explicitly. */
function recordOceanCarriers(config: CustomerConfig): CustomerConfig {
  const ids = [
    ...(config.authorization?.covers ?? []),
    ...(config.audit_parties ?? []),
    ...config.billing_parties.pursue,
    ...config.billing_parties.do_not_pursue,
  ];
  const kinds = { ...(config.billing_party_kinds ?? {}) };
  for (const id of ids) {
    if (kinds[id] === undefined) kinds[id] = "ocean_carrier";
  }
  return { ...config, billing_party_kinds: kinds };
}

function partyMap(invoices: readonly RunInvoice[], partyId: string): Record<string, string> {
  return Object.fromEntries(invoices.map((invoice) => [invoice.invoice_number, partyId]));
}

function overbillLine(invoiceNumber: string, invoiceDate: string, total: string): RunInvoice {
  const base = withNumber(load("free_time_overbill").invoice, invoiceNumber);
  return withLines(withElement(withElement(base, "invoice_date", invoiceDate, invoiceDate), "total_due", total, total), [
    line({ amount: "2000.00" }),
  ]);
}

function earlierOverlap(): RunInvoice {
  const base = withNumber(withElement(load("free_time_overbill").invoice, "invoice_date", "2026-02-18", "2026-02-18"), "SYN-9000");
  return withLines(withElement(base, "total_due", "800.00", "800.00"), [
    line({ charged_to: "2026-02-15", days: "3", amount: "600.00" }),
    line({
      id: "ln_2",
      container: "SLLU0000099",
      charged_from: "2026-02-01",
      charged_to: "2026-02-02",
      days: "2",
      rate: "100.00",
      amount: "200.00",
    }),
  ]);
}

function line(overrides: Partial<RunLine>): RunLine {
  return {
    id: "ln_1",
    container: "SLLU0000048",
    charge: "demurrage",
    charged_from: "2026-02-13",
    charged_to: "2026-02-20",
    days: "8",
    rate: "200.00",
    amount: "2000.00",
    container_page: 1,
    from_page: 1,
    to_page: 1,
    days_page: 1,
    rate_page: 1,
    amount_page: 1,
    ...overrides,
  };
}

function withNumber(invoice: RunInvoice, invoiceNumber: string): RunInvoice {
  return { ...structuredClone(invoice), invoice_number: invoiceNumber };
}

function withElement(invoice: RunInvoice, key: ElementKey, text: string, value: string): RunInvoice {
  const current = invoice.elements[key];
  if (current.state !== "present") throw new Error(`${key} is present on this invoice`);
  return { ...invoice, elements: { ...invoice.elements, [key]: { ...current, text, value } } };
}

function withLines(invoice: RunInvoice, lines: readonly RunLine[]): RunInvoice {
  return { ...invoice, lines };
}

function withChargedTo(invoice: RunInvoice, chargedTo: string): RunInvoice {
  return { ...invoice, lines: invoice.lines.map((entry) => ({ ...entry, charged_to: chargedTo })) };
}

function bare(findings: ReportFinding[]): RunReport {
  return { convention: "day1", total_disputable: [], total_defense: [], findings, not_evaluable: [], needs_info: [], invoices: [] };
}

function fake(amount: string, explain: string, extra?: Partial<Finding>): ReportFinding {
  return {
    rule: "R4",
    rule_version: 1,
    ground: "billing_error",
    citations: ["schedule"],
    invoice_id: "SYN-1",
    line_ids: ["ln_1"],
    expected: "ok",
    actual: "no",
    disputable_amount: amount,
    currency: "USD",
    do_not_pursue: false,
    superseded_by: "",
    time_limit: "open",
    file_by: null,
    defense_only: false,
    unknown_reason: null,
    party_kind: "ocean_carrier",
    evidence: [{ page: 1, field: "amount" }],
    explain,
    ...extra,
  };
}

function load(id: string): { invoice: RunInvoice; stitched: StitchedInvoice; elements: ElementRecord; truth: FixtureTruth } {
  const truth = readTruth(id);
  const stitched = stitch(pagesFromTruth(truth));
  const elements = assignPresence(stitched, "import");
  return { invoice: toRun(stitched, elements), stitched, elements, truth };
}

function toRun(stitched: StitchedInvoice, elements: Record<ElementKey, ReviewedElement>): RunInvoice {
  return {
    invoice_number: stitched.invoice_number?.text ?? "",
    currency: stitched.currency?.text ?? "",
    elements,
    unresolved: stitched.unresolved,
    lines: stitched.charge_lines.map((entry) => ({
      id: entry.id,
      container: entry.container.text,
      charge: entry.charge?.text ?? "",
      charged_from: entry.charged_from?.text ?? "",
      charged_to: entry.charged_to?.text ?? "",
      days: entry.days?.text ?? "",
      rate: entry.rate?.text ?? "",
      amount: entry.amount.text,
      container_page: entry.container.page,
      from_page: entry.charged_from?.page ?? 0,
      to_page: entry.charged_to?.page ?? 0,
      days_page: entry.days?.page ?? 0,
      rate_page: entry.rate?.page ?? 0,
      amount_page: entry.amount.page,
    })),
  };
}

function readTruth(id: string): FixtureTruth {
  return fixtureTruthSchema.parse(JSON.parse(fs.readFileSync(path.join(fixtureDir, `${id}.json`), "utf8"))) as FixtureTruth;
}

function pagesFromTruth(truth: FixtureTruth): PageExtraction[] {
  const buckets = new Map<number, { elements: PageExtraction["elements"]; charge_lines: PrintedChargeLine[] }>();
  for (let number = 1; number <= truth.pages; number += 1) buckets.set(number, { elements: {}, charge_lines: [] });
  for (const key of ELEMENT_KEYS) {
    const element = truth.elements[key];
    if (element.state !== "present" || element.page === null || element.text === undefined || element.text === "") continue;
    const bucket = buckets.get(element.page);
    if (bucket === undefined) continue;
    bucket.elements[key] = { text: element.text, page: element.page };
  }
  for (const entry of truth.charge_lines) {
    if (entry.placement.kind === "row") {
      buckets.get(entry.placement.page)?.charge_lines.push({
        page: entry.placement.page,
        container: entry.container,
        charge: entry.charge,
        charged_from: entry.charged_from,
        charged_to: entry.charged_to,
        days: entry.days,
        rate: entry.rate,
        amount: entry.amount,
      });
      continue;
    }
    buckets.get(entry.placement.head_page)?.charge_lines.push({
      page: entry.placement.head_page,
      container: entry.container,
      charge: entry.charge,
      charged_from: entry.charged_from,
      charged_to: entry.charged_to,
      days: entry.days,
      rate: entry.rate,
    });
    buckets.get(entry.placement.tail_page)?.charge_lines.push({ page: entry.placement.tail_page, amount: entry.amount });
  }
  return [...buckets.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([number, bucket]) => {
      const value: Record<string, unknown> = { page: number, elements: bucket.elements, charge_lines: bucket.charge_lines };
      if (number === 1) {
        value["invoice_number"] = truth.invoice_number;
        value["billing_party"] = truth.billing_party;
        value["billed_party"] = truth.billed_party;
        value["currency"] = truth.currency;
      }
      return pageExtractionSchema.parse(value);
    });
}

describe("rule set by biller kind and invoice date", () => {
  const cells: { kind: BillerKind; date: string; id: RuleSetId; r1: string; r2: string }[] = [
    { kind: "ocean_carrier", date: "2022-06-15", id: "pre_osra", r1: "not_applicable", r2: "not_applicable" },
    { kind: "nvocc", date: "2022-06-15", id: "pre_osra", r1: "not_applicable", r2: "not_applicable" },
    { kind: "terminal", date: "2022-06-15", id: "pre_osra", r1: "not_applicable", r2: "not_applicable" },
    { kind: "trucker", date: "2022-06-15", id: "contract_only", r1: "not_applicable", r2: "not_applicable" },
    { kind: "chassis_provider", date: "2022-06-15", id: "contract_only", r1: "not_applicable", r2: "not_applicable" },
    { kind: "ocean_carrier", date: "2022-06-16", id: "osra_2022_carrier", r1: "none", r2: "not_applicable" },
    { kind: "nvocc", date: "2023-03-01", id: "osra_2022_carrier", r1: "none", r2: "not_applicable" },
    { kind: "terminal", date: "2024-05-27", id: "osra_2022_other", r1: "not_applicable", r2: "not_applicable" },
    { kind: "trucker", date: "2023-03-01", id: "contract_only", r1: "not_applicable", r2: "not_applicable" },
    { kind: "chassis_provider", date: "2024-05-27", id: "contract_only", r1: "not_applicable", r2: "not_applicable" },
    { kind: "ocean_carrier", date: "2024-05-28", id: "part541", r1: "none", r2: "none" },
    { kind: "terminal", date: "2025-01-15", id: "part541", r1: "none", r2: "none" },
    { kind: "nvocc", date: "2025-01-15", id: "part541_nvocc", r1: "none", r2: "needs_info" },
    { kind: "trucker", date: "2025-01-15", id: "contract_only", r1: "not_applicable", r2: "not_applicable" },
    { kind: "chassis_provider", date: "2026-02-01", id: "contract_only", r1: "not_applicable", r2: "not_applicable" },
  ];

  it("covers every cell of the rule-set table", () => {
    for (const cell of cells) {
      const invoice = onDate(load("clean").invoice, cell.date);
      const report = fixtureRules([invoice], kindConfig(cell.kind), "day1", { [invoice.invoice_number]: "sample_line" }, []);
      const row = report.invoices[0];
      expect(row?.rule_set, `${cell.kind} ${cell.date}`).toBe(cell.id);
      expect(outcome(report, invoice.invoice_number, "R1")?.outcome, `${cell.kind} ${cell.date} R1`).toBe(cell.r1);
      expect(outcome(report, invoice.invoice_number, "R2")?.outcome, `${cell.kind} ${cell.date} R2`).toBe(cell.r2);
      const r3 = outcome(report, invoice.invoice_number, "R3")?.outcome;
      if (cell.id === "contract_only") expect(r3, `${cell.kind} ${cell.date} R3`).toBe("not_applicable");
      else expect(r3, `${cell.kind} ${cell.date} R3`).not.toBe("not_applicable");
      expect(outcome(report, invoice.invoice_number, "R4")?.outcome).not.toBe("not_applicable");
      expect(outcome(report, invoice.invoice_number, "R5")?.outcome).not.toBe("not_applicable");
      expect(ruleSetFor(cell.kind, cell.date).id).toBe(cell.id);
    }
  });

  it("puts the boundary days on the later side", () => {
    const invoice = load("clean").invoice;
    expect(runSet(onDate(invoice, "2022-06-15"), "ocean_carrier")).toBe("pre_osra");
    expect(runSet(onDate(invoice, "2022-06-16"), "ocean_carrier")).toBe("osra_2022_carrier");
    expect(runSet(onDate(invoice, "2024-05-27"), "ocean_carrier")).toBe("osra_2022_carrier");
    expect(runSet(onDate(invoice, "2024-05-28"), "ocean_carrier")).toBe("part541");
    expect(runSet(onDate(invoice, "2024-05-27"), "terminal")).toBe("osra_2022_other");
    expect(runSet(onDate(invoice, "2024-05-28"), "terminal")).toBe("part541");
    expect(runSet(onDate(invoice, "2024-05-27"), "nvocc")).toBe("osra_2022_carrier");
    expect(runSet(onDate(invoice, "2024-05-28"), "nvocc")).toBe("part541_nvocc");
  });

  it("does not cite a pre-2024 carrier for invoice_due_date, and does cite a missing free-time start", () => {
    const dueOnly = absentOn(load("clean"), ["invoice_due_date"], "2023-06-01");
    const dueReport = fixtureRules([dueOnly], harbor(), "day1", { [dueOnly.invoice_number]: "sample_line" }, []);
    expect(dueReport.findings.filter((finding) => finding.rule === "R1")).toEqual([]);
    expect(outcome(dueReport, dueOnly.invoice_number, "R1")?.outcome).toBe("none");

    const missingStart = absentOn(load("clean"), ["invoice_due_date", "free_time_start"], "2023-06-01");
    const startReport = fixtureRules([missingStart], harbor(), "day1", { [missingStart.invoice_number]: "sample_line" }, []);
    const finding = startReport.findings.find((item) => item.rule === "R1");
    expect(finding?.rule_set).toBe("osra_2022_carrier");
    expect(finding?.rule_version).toBe(2);
    expect(finding?.citations).toEqual(["46 U.S.C. 41104(d)(2)(F)"]);
    expect(finding?.citations.join(" ")).not.toContain("541.6");
    expect(OSRA_2022_ELEMENTS.map((item) => item.key)).toHaveLength(13);
  });

  it("does not flag a 2023 invoice issued 40 days after the last charge", () => {
    const invoice = withChargeDates(onDate(load("clean").invoice, "2023-06-01"), "2023-04-20", "2023-04-22");
    const report = fixtureRules([invoice], harbor(), "day1", { [invoice.invoice_number]: "sample_line" }, []);
    expect(report.findings.filter((finding) => finding.rule === "R2")).toEqual([]);
    expect(outcome(report, invoice.invoice_number, "R2")?.outcome).toBe("not_applicable");
    expect(report.invoices[0]?.rule_set).toBe("osra_2022_carrier");
  });

  it("marks R1 not applicable on a 2023 terminal invoice", () => {
    const invoice = onDate(load("clean").invoice, "2023-08-01");
    const report = fixtureRules([invoice], kindConfig("terminal"), "day1", { [invoice.invoice_number]: "sample_line" }, []);
    expect(outcome(report, invoice.invoice_number, "R1")?.outcome).toBe("not_applicable");
    expect(report.findings.filter((finding) => finding.rule === "R1")).toEqual([]);
    expect(report.invoices[0]?.rule_set).toBe("osra_2022_other");
  });

  it("returns needs_info for a 2025 NVOCC invoice with no upstream invoice date", () => {
    const invoice = onDate(load("clean").invoice, "2025-02-02");
    const report = fixtureRules([invoice], kindConfig("nvocc"), "day1", { [invoice.invoice_number]: "sample_line" }, []);
    expect(outcome(report, invoice.invoice_number, "R2")?.outcome).toBe("needs_info");
    expect(report.needs_info).toEqual([{ invoice_id: invoice.invoice_number, rule: "R2" }]);
    expect(outcome(report, invoice.invoice_number, "R3")?.outcome).toBe("not_evaluable");
    expect(report.findings.filter((finding) => finding.rule === "R2")).toEqual([]);
    expect(report.invoices[0]?.rule_set).toBe("part541_nvocc");
  });

  it("picks the set from the latest charge when the invoice date is confirmed absent", () => {
    const entry = load("clean");
    const in2023 = withElement(
      withChargeDates(absentOn(entry, ["invoice_date"], "2023-06-01"), "2023-04-20", "2023-04-22"),
      "container_availability_date",
      "2023-04-18",
      "2023-04-18",
    );
    const term = harbor().contract_terms?.[0];
    if (term === undefined) throw new Error("harbor has a contract");
    const covered = { ...harbor(), contract_terms: [{ ...term, valid_from: "2023-01-01", valid_to: "2023-12-31" }] };
    const report = fixtureRules([in2023], covered, "day1", { [in2023.invoice_number]: "sample_line" }, []);
    expect(report.invoices[0]?.rule_set).toBe("osra_2022_carrier");
    expect(outcome(report, in2023.invoice_number, "R2")?.outcome).toBe("needs_info");
    for (const rule of ["R3", "R4"] as const) {
      const result = outcome(report, in2023.invoice_number, rule)?.outcome;
      expect(result, rule).not.toBe("not_evaluable");
      expect(result, rule).not.toBe("not_applicable");
    }
    // R5 ran. It cannot order a duplicate without an invoice date, so it is not_evaluable rather than skipped.
    expect(outcome(report, in2023.invoice_number, "R5")?.outcome).toBe("not_evaluable");

    const after = withChargeDates(absentOn(entry, ["invoice_date"], "2026-02-02"), "2024-05-28", "2024-06-02");
    const part541 = fixtureRules([after], harbor(), "day1", { [after.invoice_number]: "sample_line" }, []);
    const finding = part541.findings.find((item) => item.rule === "R1");
    expect(part541.invoices[0]?.rule_set).toBe("part541");
    expect(finding?.citations).toContain("46 CFR 541.6(b)(1)");
    expect(finding?.explain).toContain("Invoice date");
    expect(outcome(part541, after.invoice_number, "R2")?.outcome).toBe("needs_info");

    const terminal = withChargeDates(absentOn(entry, ["invoice_date"], "2023-06-01"), "2023-04-20", "2023-04-22");
    const terminalReport = fixtureRules([terminal], kindConfig("terminal"), "day1", { [terminal.invoice_number]: "sample_line" }, []);
    expect(terminalReport.invoices[0]?.rule_set).toBe("osra_2022_other");
  });

  it("holds every rule when a charged date cannot be read or the invoice date is unresolved", () => {
    const missing = absentOn(load("clean"), ["invoice_date"], "2026-02-02");
    const broken = withChargeDates(missing, "2024-06-01", "not-a-date");
    const held = fixtureRules([broken], harbor(), "day1", { [broken.invoice_number]: "sample_line" }, []);
    expect(held.invoices[0]?.rule_set).toBeNull();
    expect(held.findings).toEqual([]);
    for (const rule of ["R1", "R2", "R3", "R4", "R5"] as const) {
      expect(outcome(held, broken.invoice_number, rule)?.outcome).toBe("not_evaluable");
    }

    const unread = load("clean").invoice;
    unread.elements = { ...unread.elements, invoice_date: { state: "unreadable", text: "sometime", page: 1 } };
    const unreadable = fixtureRules([withChargeDates(unread, "2026-06-01", "2026-06-02")], harbor(), "day1", { [unread.invoice_number]: "sample_line" }, []);
    expect(unreadable.invoices[0]?.rule_set).toBeNull();
    expect(unreadable.not_evaluable.map((note) => note.rule)).toEqual(["R1", "R2", "R3", "R4", "R5"]);
  });

  it("holds a 2023 invoice from a party that is not in the customer config", () => {
    const invoice = onDate(load("clean").invoice, "2023-06-01");
    const report = fixtureRules([invoice], harbor(), "day1", { [invoice.invoice_number]: "retired_line" }, []);
    expect(report.findings).toEqual([]);
    expect(report.invoices[0]?.rule_set).toBeNull();
    for (const rule of ["R1", "R2", "R3", "R4", "R5"] as const) {
      expect(outcome(report, invoice.invoice_number, rule)?.outcome).toBe("not_evaluable");
    }
    expect(billerKind(harbor(), "retired_line")).toBeNull();
    expect(billerKind(harbor(), "sample_line")).toBe("ocean_carrier");
    expect(UNCONFIGURED_BILLING_PARTY).toBe("Billing party not set up for this customer");
  });

  it("keeps two customers' kinds apart when they name the same party", () => {
    const invoice = onDate(load("clean").invoice, "2023-04-04");
    const parties = { [invoice.invoice_number]: "sample_line" };
    const carrier = fixtureRules([invoice], kindConfig("ocean_carrier"), "day1", parties, []);
    const terminal = fixtureRules([invoice], kindConfig("terminal"), "day1", parties, []);
    expect(carrier.invoices[0]?.rule_set).toBe("osra_2022_carrier");
    expect(terminal.invoices[0]?.rule_set).toBe("osra_2022_other");
    expect(outcome(carrier, invoice.invoice_number, "R1")?.outcome).toBe("none");
    expect(outcome(terminal, invoice.invoice_number, "R1")?.outcome).toBe("not_applicable");
  });

  it("requires container availability and port of discharge on an export under the 13-item list", () => {
    const entry = load("clean");
    const invoice = {
      ...absentOn(entry, ["container_availability_date", "port_of_discharge", "earliest_return_date"], "2023-06-01"),
      movement: "export" as const,
    };
    const report = fixtureRules([invoice], harbor(), "day1", { [invoice.invoice_number]: "sample_line" }, []);
    const finding = report.findings.find((item) => item.rule === "R1");
    expect(finding?.citations).toEqual([
      "46 U.S.C. 41104(d)(2)(A)",
      "46 U.S.C. 41104(d)(2)(B)",
      "46 U.S.C. 41104(d)(2)(D)",
    ]);
    const imported = absentOn(entry, ["earliest_return_date"], "2023-06-01");
    const importReport = fixtureRules([imported], harbor(), "day1", { [imported.invoice_number]: "sample_line" }, []);
    expect(importReport.findings.filter((item) => item.rule === "R1")).toEqual([]);
  });

  it("keeps the biller kind when the invoice date is inferred from the charges", () => {
    const entry = load("clean");
    const nvocc = withChargeDates(absentOn(entry, ["invoice_date"], "2026-02-02"), "2024-05-28", "2024-05-29");
    const nvoccReport = fixtureRules([nvocc], kindConfig("nvocc"), "day1", { [nvocc.invoice_number]: "sample_line" }, []);
    expect(nvoccReport.invoices[0]?.rule_set).toBe("part541_nvocc");
    expect(nvoccReport.findings.find((item) => item.rule === "R1")?.citations).toContain("46 CFR 541.6(b)(1)");
    expect(outcome(nvoccReport, nvocc.invoice_number, "R2")?.outcome).toBe("needs_info");

    const trucker = withChargeDates(absentOn(entry, ["invoice_date"], "2026-02-02"), "2024-05-28", "2024-05-29");
    const truckerReport = fixtureRules([trucker], kindConfig("trucker"), "day1", { [trucker.invoice_number]: "sample_line" }, []);
    expect(truckerReport.invoices[0]?.rule_set).toBe("contract_only");
    expect(truckerReport.findings.filter((item) => item.rule === "R1")).toEqual([]);
    expect(outcome(truckerReport, trucker.invoice_number, "R2")?.outcome).toBe("not_applicable");
  });

  it("does not treat a Part 541 not-applicable mark as a reading of a 13-item element", () => {
    const invoice = onDate(load("clean").invoice, "2023-06-01");
    invoice.movement = "export";
    invoice.elements = {
      ...invoice.elements,
      container_availability_date: { state: "not_applicable", page: null },
      port_of_discharge: { state: "not_applicable", page: null },
    };
    const report = fixtureRules([invoice], harbor(), "day1", { [invoice.invoice_number]: "sample_line" }, []);
    expect(outcome(report, invoice.invoice_number, "R1")?.outcome).toBe("not_evaluable");
    expect(report.findings.filter((item) => item.rule === "R1")).toEqual([]);
  });

  it("speaks the cutoff dates from the cutoff module", () => {
    expect(ruleSetLabel("part541")).toBe("20-item rules, invoice dated on or after May 28, 2024");
    expect(ruleSetLabel("part541_nvocc")).toBe("20-item rules, NVOCC invoice dated on or after May 28, 2024");
    expect(ruleSetLabel("osra_2022_carrier")).toBe("13-item rules, invoice dated June 16, 2022 through May 27, 2024");
    expect(ruleSetLabel("pre_osra")).toBe("No required-element list, invoice dated before June 16, 2022");
    expect(ruleSetLabel("contract_only")).toBe("Contract rules only");
    expect(ruleSetLabel("osra_2022_other")).toBe(
      "No required-element list, terminal invoice dated June 16, 2022 through May 27, 2024",
    );
  });
});

function kindConfig(kind: BillerKind): CustomerConfig {
  return { ...harbor(), billing_party_kinds: { sample_line: kind } };
}

function runSet(invoice: RunInvoice, kind: BillerKind): RuleSetId | null {
  const report = fixtureRules([invoice], kindConfig(kind), "day1", { [invoice.invoice_number]: "sample_line" }, []);
  return report.invoices[0]?.rule_set ?? null;
}

function onDate(invoice: RunInvoice, date: string): RunInvoice {
  return withChargeDates(withElement(invoice, "invoice_date", date, date), date, date);
}

function withChargeDates(invoice: RunInvoice, from: string, to: string): RunInvoice {
  return {
    ...invoice,
    lines: invoice.lines.map((line) => ({ ...line, charged_from: from, charged_to: to })),
  };
}

function absentOn(entry: ReturnType<typeof load>, keys: readonly ElementKey[], date: string): RunInvoice {
  const elements: ElementRecord = { ...entry.elements };
  for (const key of keys) elements[key] = { state: "suggested_absent", page: null };
  if (!keys.includes("invoice_date")) {
    const current = elements.invoice_date;
    if (current.state === "present") elements.invoice_date = { ...current, text: date, value: date };
  }
  const session = startReview({
    documentHash: "hash-rule-set",
    invoice: entry.stitched,
    elements,
    pages: entry.truth.pages,
    name: "Reviewer",
    at: "2026-11-09T21:13:00Z",
  });
  for (let page = 1; page <= entry.truth.pages; page += 1) session.acknowledge(page);
  for (const key of keys) session.confirmAbsent(key);
  session.approveLines();
  const invoice = toRun(entry.stitched, session.finish().elements);
  if (keys.includes("invoice_date")) return withChargeDates(invoice, date, date);
  return withChargeDates(invoice, date, date);
}

describe("time limits", () => {
  const asOf = "2026-11-30";

  it("leaves a party with no stored kind unknown and out of the total", () => {
    const config = structuredClone(loadCustomerConfig(harborPath));
    delete config.billing_party_kinds;
    expect(billerKind(config, "sample_line")).toBeNull();
    const invoice = withChargeDates(overbillLine("SYN-1", "2026-02-25", "2000.00"), "2026-02-13", "2026-02-20");
    const report = fixtureRules([invoice], config, "day1", { "SYN-1": "sample_line" }, [], { asOf });
    expect(report.findings).toEqual([]);
    expect(report.invoices[0]?.rule_set).toBeNull();
    expect(report.not_evaluable.every((note) => note.missing === "Set this billing party's kind in customer settings.")).toBe(true);
    expect(report.total_disputable).toEqual([{ currency: "USD", amount: "0.00" }]);
  });

  it("marks missing, invalid, and reversed dates, and a finding with no lines, unknown", () => {
    const missing = withLines(reviewedR1(), [line({ charged_from: "", charged_to: "2026-02-20" })]);
    const invalid = withLines(reviewedR1(), [line({ charged_from: "not-a-date", charged_to: "2026-02-20" })]);
    const reversed = withLines(reviewedR1(), [line({ charged_from: "2026-02-20", charged_to: "2026-02-13" })]);
    const empty = withLines(reviewedR1(), []);
    expect(new Set(limitsOf(missing))).toEqual(new Set(["unknown:missing_date"]));
    expect(new Set(limitsOf(invalid))).toEqual(new Set(["unknown:unparseable_date"]));
    expect(new Set(limitsOf(reversed))).toEqual(new Set(["unknown:reversed_dates"]));
    expect(new Set(limitsOf(empty))).toEqual(new Set(["unknown:no_lines"]));
    for (const invoice of [missing, invalid, reversed, empty]) {
      const report = fixtureRules([invoice], harbor(), "day1", { [invoice.invoice_number]: "sample_line" }, [], { asOf });
      expect(report.total_disputable).toEqual([{ currency: "USD", amount: "0.00" }]);
    }
  });

  it("marks lines on both sides of June 16, 2022 as straddles", () => {
    const invoice = withLines(reviewedR1(), [
      line({ charged_from: "2022-06-01", charged_to: "2022-06-15" }),
      line({ id: "ln_2", charged_from: "2022-06-16", charged_to: "2022-06-20", amount: "100.00" }),
    ]);
    const report = fixtureRules([invoice], harbor(), "day1", { [invoice.invoice_number]: "sample_line" }, [], { asOf });
    expect(report.findings.length).toBeGreaterThan(0);
    expect(report.findings.every((finding) => finding.time_limit === "straddles")).toBe(true);
    expect(report.total_disputable).toEqual([{ currency: "USD", amount: "0.00" }]);
  });

  it("treats February 29 plus three years as February 28, and the deadline day as open", () => {
    const open = withLines(reviewedR1(), [line({ charged_from: "2024-02-29", charged_to: "2024-02-29" })]);
    const onDay = fixtureRules([open], kindConfig("terminal"), "day1", partyMap([open], "sample_line"), [], { asOf: "2027-02-28" });
    expect(onDay.findings.length).toBeGreaterThan(0);
    expect(onDay.findings.every((finding) => finding.time_limit === "open" && finding.file_by === "2027-02-28")).toBe(true);
    const next = fixtureRules([open], kindConfig("terminal"), "day1", partyMap([open], "sample_line"), [], { asOf: "2027-03-01" });
    expect(next.findings.every((finding) => finding.time_limit === "expired")).toBe(true);
  });

  it("classifies a carrier or NVOCC on each side of June 16, 2022", () => {
    const before = datedOverbill("2022-06-01", "2022-06-15");
    const on = datedOverbill("2022-06-16", "2022-06-20");
    for (const kind of ["ocean_carrier", "nvocc"] as const) {
      const early = fixtureRules([before], kindConfig(kind), "day1", partyMap([before], "sample_line"), [], { asOf });
      const later = fixtureRules([on], kindConfig(kind), "day1", partyMap([on], "sample_line"), [], { asOf });
      expect(early.findings.every((finding) => finding.time_limit === "expired")).toBe(true);
      expect(later.findings.every((finding) => finding.time_limit === "open" && finding.file_by === null)).toBe(true);
      expect(early.total_disputable).toEqual([{ currency: "USD", amount: "0.00" }]);
      expect(later.total_disputable).not.toEqual([{ currency: "USD", amount: "0.00" }]);
    }
  });

  it("classifies a terminal on the three-year boundary and a day either side", () => {
    const on = datedOverbill("2023-11-30", "2023-11-30");
    const before = datedOverbill("2023-11-29", "2023-11-29");
    const after = datedOverbill("2023-12-01", "2023-12-01");
    const crossing = datedOverbill("2023-11-01", "2023-12-15");
    const parties = { [on.invoice_number]: "sample_line" };
    expect(new Set(limitNames(on, "2026-11-30"))).toEqual(new Set(["open:2026-11-30"]));
    expect(new Set(limitNames(before, "2026-11-30"))).toEqual(new Set(["expired"]));
    expect(new Set(limitNames(after, "2026-11-30"))).toEqual(new Set(["open:2026-12-01"]));
    expect(new Set(limitNames(crossing, "2026-11-30"))).toEqual(new Set(["straddles"]));
    void parties;
  });

  it("counts a trucker or chassis provider the same as before the time limit", () => {
    const invoice = datedOverbill("2020-01-01", "2020-01-08");
    for (const kind of ["trucker", "chassis_provider"] as const) {
      const report = fixtureRules([invoice], kindConfig(kind), "day1", partyMap([invoice], "sample_line"), [], { asOf });
      expect(report.findings.every((finding) => finding.time_limit === "contract")).toBe(true);
      expect(report.total_disputable).toEqual(
        fixtureRules([invoice], kindConfig(kind), "day1", partyMap([invoice], "sample_line"), []).total_disputable,
      );
    }
  });

  it("uses every line for a whole-invoice finding, and both day counts agree", () => {
    const invoice = withLines(reviewedR1(), [
      line({ charged_from: "2022-06-01", charged_to: "2022-06-10" }),
      line({ id: "ln_2", charged_from: "2022-06-20", charged_to: "2022-06-21", amount: "50.00" }),
    ]);
    const day0 = fixtureRules([invoice], harbor(), "day0", partyMap([invoice], "sample_line"), [], { asOf });
    const day1 = fixtureRules([invoice], harbor(), "day1", partyMap([invoice], "sample_line"), [], { asOf });
    expect(day0.findings.filter((finding) => finding.rule === "R1").map((finding) => finding.time_limit)).toEqual(["straddles"]);
    expect(day1.findings.map((finding) => finding.time_limit)).toEqual(day0.findings.map((finding) => finding.time_limit));
  });

  it("keeps do-not-pursue and superseded invoices out of the defense total", () => {
    const pursued = datedOverbill("2020-01-01", "2020-01-08");
    const skipped = { ...datedOverbill("2020-01-01", "2020-01-08"), invoice_number: "SYN-SKIP" };
    const config = {
      ...kindConfig("terminal"),
      billing_party_kinds: { sample_line: "terminal" as const, northbay_line: "terminal" as const },
    };
    const kept = fixtureRules(
      [pursued, skipped],
      config,
      "day1",
      { [pursued.invoice_number]: "sample_line", "SYN-SKIP": "northbay_line" },
      [],
      { asOf: "2030-01-01", defenseInvoiceIds: [pursued.invoice_number, "SYN-SKIP"] },
    );
    const pursuedOnly = fixtureRules([pursued], config, "day1", partyMap([pursued], "sample_line"), [], {
      asOf: "2030-01-01",
      defenseInvoiceIds: [pursued.invoice_number],
    });
    expect(kept.findings.every((finding) => finding.time_limit === "expired")).toBe(true);
    expect(kept.findings.filter((finding) => finding.invoice_id === "SYN-SKIP").every((finding) => finding.defense_only)).toBe(true);
    expect(kept.total_defense).toEqual(pursuedOnly.total_defense);
    expect(kept.total_disputable).toEqual([{ currency: "USD", amount: "0.00" }]);

    const successor = { ...datedOverbill("2020-01-01", "2020-01-08"), invoice_number: "SYN-NEW" };
    const linked = fixtureRules(
      [pursued, successor],
      kindConfig("terminal"),
      "day1",
      { [pursued.invoice_number]: "sample_line", "SYN-NEW": "sample_line" },
      [{ invoice_number: "SYN-NEW", reissue_of: pursued.invoice_number }],
      { asOf: "2030-01-01", defenseInvoiceIds: [pursued.invoice_number] },
    );
    expect(linked.invoices.find((invoice) => invoice.invoice_id === pursued.invoice_number)?.superseded_by).toBe("SYN-NEW");
    expect(linked.total_defense).toEqual([{ currency: "USD", amount: "0.00" }]);
    expect(pursuedOnly.total_defense).not.toEqual([{ currency: "USD", amount: "0.00" }]);
  });

  it("does not add overlapping defense findings twice, and counts only the open amount on a mixed invoice", () => {
    const later = overbillLine("SYN-9001", "2026-02-25", "2000.00");
    const defense = fixtureRules([later], kindConfig("terminal"), "day1", partyMap([later], "sample_line"), [], {
      asOf: "2030-01-01",
      defenseInvoiceIds: ["SYN-9001"],
    });
    const summed = defense.findings.reduce((total, finding) => total + Number(finding.disputable_amount), 0);
    expect(defense.findings.length).toBeGreaterThan(1);
    expect(defense.findings.every((finding) => finding.defense_only && finding.time_limit === "expired")).toBe(true);
    expect(Number(defense.total_defense[0]?.amount)).toBeLessThan(summed);
    expect(defense.total_defense).toEqual([{ currency: "USD", amount: "900.00" }]);

    const mixed = withLines(overbillLine("SYN-9001", "2026-02-25", "2900.00"), [
      line({ charged_from: "2026-02-13", charged_to: "2026-02-20", amount: "2000.00" }),
      line({
        id: "ln_2",
        charged_from: "2022-01-01",
        charged_to: "2022-01-03",
        days: "3",
        rate: "100.00",
        amount: "900.00",
      }),
    ]);
    const report = fixtureRules([mixed], harbor(), "day1", partyMap([mixed], "sample_line"), [], { asOf });
    const open = report.findings.filter((finding) => finding.time_limit === "open");
    const expired = report.findings.filter((finding) => finding.time_limit === "expired");
    expect(open.length).toBeGreaterThan(0);
    expect(expired.length).toBeGreaterThan(0);
    expect(report.total_disputable).toEqual([{ currency: "USD", amount: report.invoices[0]?.disputable }]);
    const openSum = open.reduce((total, finding) => total + Number(finding.disputable_amount), 0);
    expect(Number(report.total_disputable[0]?.amount)).toBeLessThanOrEqual(openSum);
    expect(Number(report.total_disputable[0]?.amount)).toBeGreaterThan(0);
  });
});

function limitsOf(invoice: RunInvoice): string[] {
  const report = fixtureRules([invoice], harbor(), "day1", { [invoice.invoice_number]: "sample_line" }, [], { asOf: "2026-11-30" });
  return report.findings.map((finding) => `${finding.time_limit}:${finding.unknown_reason ?? ""}`);
}

function limitNames(invoice: RunInvoice, asOf: string): string[] {
  const report = fixtureRules([invoice], kindConfig("terminal"), "day1", partyMap([invoice], "sample_line"), [], { asOf });
  return report.findings.map((finding) => (finding.file_by === null ? finding.time_limit : `${finding.time_limit}:${finding.file_by}`));
}

function datedOverbill(from: string, to: string): RunInvoice {
  return withChargeDates(overbillLine("SYN-1", "2026-02-25", "2000.00"), from, to);
}

function reviewedR1(): RunInvoice {
  const entry = load("missing_elements");
  const session = startReview({
    documentHash: "hash-missing",
    invoice: entry.stitched,
    elements: entry.elements,
    pages: entry.truth.pages,
    name: "Reviewer",
    at: "2026-11-09T21:13:00Z",
  });
  for (let page = 1; page <= entry.truth.pages; page += 1) session.acknowledge(page);
  for (const key of removed) session.confirmAbsent(key);
  session.approveLines();
  return toRun(entry.stitched, session.finish().elements);
}
