import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadCustomerConfig, type CustomerConfig } from "../config.js";
import { ELEMENT_KEYS } from "../elements.js";
import { addDays, dayCount } from "../normalize/dates.js";
import { assignPresence } from "../presence.js";
import { startReview } from "../review.js";
import { catalogFromConfig, CONTRACT_MISSING } from "../contracts.js";
import { freeTime, type FreeInvoice, type FreeLine } from "./freeTime.js";
import { rateCurrencyRules } from "./rateCurrency.js";
import { parseRateTiers, PRINTED_MISSING, rateCurrencyConflict } from "./printedFreeTime.js";
import {
  fixtureTruthSchema,
  pageExtractionSchema,
  type ElementRecord,
  type FixtureTruth,
  type PageExtraction,
  type PrintedChargeLine,
  type StitchedInvoice,
} from "../schema.js";
import { stitch } from "../stitch.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const fixtureDir = path.join(repoRoot, "fixtures/synthetic");
const harborPath = path.join(repoRoot, "fixtures/config/harbor_home.yaml");
const party = "sample_line";
const citation = "Sample Line Logistics demurrage schedule SL-1";
const others = ["clean", "missing_elements", "late_37", "arithmetic", "duplicate_a", "duplicate_b", "split_row"];

describe("freeTime", () => {
  it("returns one finding for an invoice", () => {
    const result = judge(overbill(), harbor(), party, "day1");
    expect(result.outcome).toBe("finding");
    if (result.outcome !== "finding") return;
    expect(result.findings).toHaveLength(1);
  });

  it("prices only billed days after free time, at their tariff index", () => {
    const first = overbill().lines[0];
    if (first === undefined) throw new Error("overbill has a line");
    const lateStart = {
      ...overbill(),
      lines: [{ ...first, charged_from: "2026-02-18", charged_to: "2026-02-20", amount: "1000.00" }],
    };
    const day1 = judge(lateStart, harbor(), party, "day1");
    const day0 = judge(lateStart, harbor(), party, "day0");
    expect(day1).toMatchObject({
      outcome: "finding",
      findings: [{ disputable_amount: "350.00", expected: expect.stringContaining("650.00 USD") }],
    });
    expect(day0).toMatchObject({
      outcome: "finding",
      findings: [{ disputable_amount: "450.00", expected: expect.stringContaining("550.00 USD") }],
    });
  });

  it("prices billed days inside free time at zero", () => {
    const first = overbill().lines[0];
    if (first === undefined) throw new Error("overbill has a line");
    const inside = {
      ...overbill(),
      lines: [{ ...first, charged_from: "2026-02-10", charged_to: "2026-02-12", amount: "300.00" }],
    };
    expect(judge(inside, harbor(), party, "day1")).toMatchObject({
      outcome: "finding",
      findings: [{ disputable_amount: "300.00", expected: expect.stringContaining("0 chargeable days, 0.00 USD") }],
    });
    expect(judge(inside, harbor(), party, "day0")).toMatchObject({
      outcome: "finding",
      findings: [{ disputable_amount: "300.00" }],
    });
  });

  it("is not evaluable while a fragment is unresolved", () => {
    const result = judge({ ...overbill(), unresolved: [{ page: 2 }] }, harbor(), party, "day1");
    expect(result).toEqual({ outcome: "not_evaluable", missing: "A charge line on this invoice is unresolved. The checks are held." });
  });

  it("prices free_time_overbill at 500 under day 1 and 750 under day 0", () => {
    const invoice = overbill();
    const config = harbor();
    expect(dayCount("2026-02-10", "2026-02-20", "day1") - 5).toBe(6);
    expect(dayCount("2026-02-10", "2026-02-20", "day0") - 5).toBe(5);

    const day1 = judge(invoice, config, party, "day1");
    const day0 = judge(invoice, config, party, "day0");
    expect(day1).toEqual({
      outcome: "finding",
      basis: "contract",
      contractVersionId: "cfg:sample_line:SC-SYNTH-001:1",
      convention_sensitive: true,
      findings: [
        {
          rule: "R3",
          rule_version: 3,
          ground: "billing_error",
          citations: [citation],
          invoice_id: "SYN-1004",
          line_ids: ["ln_1", "ln_2"],
          expected: "6 chargeable days, 1100.00 USD (counting 2026-02-10 as day 1)",
          actual: "billed 8 days, 1600.00 USD",
          disputable_amount: "500.00",
          currency: "USD",
          convention: "day1",
          evidence: [
            { page: 1, field: "container_availability_date" },
            { page: 1, field: "applicable_rule" },
            { page: 1, field: "charged_from" },
            { page: 1, field: "charged_to" },
            { page: 1, field: "amount" },
            { page: 1, field: "charged_from" },
            { page: 1, field: "charged_to" },
            { page: 1, field: "amount" },
          ],
          explain:
            "Availability 2026-02-10, 5 free days, last free day 2026-02-14. Charged through 2026-02-20 is 6 chargeable days, expected 1100.00 USD. Billed 1600.00 USD.",
          day_amounts: owedDays(["0.00", "0.00", "150.00", "150.00", "150.00", "150.00", "250.00", "250.00"]),
        },
      ],
    });
    expect(day0).toEqual({
      outcome: "finding",
      basis: "contract",
      contractVersionId: "cfg:sample_line:SC-SYNTH-001:1",
      convention_sensitive: true,
      findings: [
        {
          rule: "R3",
          rule_version: 3,
          ground: "billing_error",
          citations: [citation],
          invoice_id: "SYN-1004",
          line_ids: ["ln_1", "ln_2"],
          expected: "5 chargeable days, 850.00 USD (counting 2026-02-10 as day 0)",
          actual: "billed 8 days, 1600.00 USD",
          disputable_amount: "750.00",
          currency: "USD",
          convention: "day0",
          evidence: [
            { page: 1, field: "container_availability_date" },
            { page: 1, field: "applicable_rule" },
            { page: 1, field: "charged_from" },
            { page: 1, field: "charged_to" },
            { page: 1, field: "amount" },
            { page: 1, field: "charged_from" },
            { page: 1, field: "charged_to" },
            { page: 1, field: "amount" },
          ],
          explain:
            "Availability 2026-02-10, 5 free days, last free day 2026-02-15. Charged through 2026-02-20 is 5 chargeable days, expected 850.00 USD. Billed 1600.00 USD.",
          day_amounts: owedDays(["0.00", "0.00", "0.00", "150.00", "150.00", "150.00", "150.00", "250.00"]),
        },
      ],
    });
  });

  it("does not match the printed billing-party name to a contract, and uses no contract terms without them", () => {
    const invoice = overbill();
    const config = harbor();
    // No contract for the printed name: the check falls back to the free time printed on the invoice.
    for (const result of [
      judge(invoice, config, "Sample Line Logistics", "day1"),
      judge(invoice, { contract_terms: [] }, party, "day1"),
      judge(invoice, {}, party, "day0"),
    ]) {
      expect(result).toMatchObject({ outcome: "finding", basis: "printed", contractVersionId: null });
    }
    // With the printed free time confirmed absent too, R3 keeps the contract reason and says why printed was not used.
    const bare = withElements(invoice, { free_time_end: absent("free_time_end"), free_time_start: absent("free_time_start") });
    expect(judge(bare, {}, party, "day1")).toEqual({
      outcome: "needs_info",
      missing: CONTRACT_MISSING.noContract,
      printed: PRINTED_MISSING.none,
    });
  });

  it("returns none when the billed amount equals or is under the expected amount", () => {
    const config = harbor();
    const equal = withAmounts(overbill(), ["600.00", "500.00"]);
    expect(judge(equal, config, party, "day1")).toMatchObject({ outcome: "none", convention_sensitive: true });
    expect(judge(equal, config, party, "day0")).toMatchObject({
      outcome: "finding",
      convention_sensitive: true,
      findings: [{ disputable_amount: "250.00", convention: "day0" }],
    });

    const under = withAmounts(overbill(), ["100.00", "100.00"]);
    expect(judge(under, config, party, "day1")).toMatchObject({ outcome: "none", convention_sensitive: false });
    expect(judge(under, config, party, "day0")).toMatchObject({ outcome: "none", convention_sensitive: false });
  });

  it("is not evaluable for a second container", () => {
    const invoice = overbill();
    const first = invoice.lines[0];
    const second = invoice.lines[1];
    if (first === undefined || second === undefined) throw new Error("overbill has two lines");
    const two = { ...invoice, lines: [first, { ...second, container: "SLLU0000099" }] };
    expect(judge(two, harbor(), party, "day1")).toEqual({ outcome: "not_evaluable" });
  });

  it("is not evaluable for detention, an overlap, a gap, or a currency that is not the invoice currency", () => {
    const config = harbor();
    const detention = mapLines(overbill(), (line, index) => (index === 1 ? { ...line, charge: "detention" } : line));
    expect(judge(detention, config, party, "day1")).toEqual({ outcome: "not_evaluable" });

    const overlap = mapLines(overbill(), (line, index) => (index === 1 ? { ...line, charged_from: "2026-02-16" } : line));
    expect(judge(overlap, config, party, "day1")).toEqual({ outcome: "not_evaluable" });

    const gap = mapLines(overbill(), (line, index) => (index === 1 ? { ...line, charged_from: "2026-02-18" } : line));
    expect(judge(gap, config, party, "day1")).toEqual({ outcome: "not_evaluable" });

    const lineCurrency = mapLines(overbill(), (line, index) => (index === 0 ? { ...line, amount: "600.00 EUR" } : line));
    expect(judge(lineCurrency, config, party, "day1")).toEqual({ outcome: "not_evaluable" });

    const tierCurrency = harbor();
    const rate = tierCurrency.contract_terms?.[0]?.rates[0];
    if (rate === undefined) throw new Error("harbor_home has a rate");
    rate.currency = "EUR";
    expect(judge(overbill(), tierCurrency, party, "day1")).toEqual({ outcome: "not_evaluable" });
  });

  it("uses the printed free time when the contract does not cover the charge period", () => {
    // late_37 charges only after its printed free time ends, so nothing is found.
    const none = { outcome: "none", convention_sensitive: false, basis: "printed", contractVersionId: null, method: "tiers" };
    expect(judge(preparedInvoice("late_37"), harbor(), party, "day1")).toEqual(none);
    expect(judge(preparedInvoice("late_37"), harbor(), party, "day0")).toEqual(none);
  });

  it("does not price any other synthetic invoice under harbor_home", () => {
    const config = harbor();
    for (const id of others) {
      const result = judge(truthInvoice(id), config, party, "day1");
      const quiet = result.outcome === "not_evaluable"
        || (result.outcome === "none" && result.basis === "printed")
        || (result.outcome === "needs_info" && result.missing === CONTRACT_MISSING.uncovered);
      expect(quiet, id).toBe(true);
    }
  });

  it("is not evaluable when the printed applicable rule is confirmed absent", () => {
    const { invoice } = prepared("free_time_overbill");
    const stripped = structuredClone(invoice);
    delete stripped.elements.applicable_rule;
    const elements = assignPresence(stripped, "import");
    const session = startReview({
      documentHash: "hash-free",
      invoice: stripped,
      elements,
      pages: 1,
      name: "Reviewer",
      at: "2026-11-09T22:50:00Z",
    });
    session.acknowledge(1);
    session.confirmAbsent("applicable_rule");
    session.approveLines();
    const reviewed = session.finish();
    const result = judge(
      {
        invoice_number: "SYN-1004",
        currency: "USD",
        elements: reviewed.elements,
        lines: toLines(invoice),
      },
      harbor(),
      party,
      "day1",
    );
    expect(result).toEqual({ outcome: "not_evaluable" });
    expect(JSON.stringify(result)).not.toContain("46 CFR");
    expect(JSON.stringify(result)).not.toContain(citation);
  });

  it("does not read an unreadable element", () => {
    const invoice = overbill();
    invoice.elements = {
      ...invoice.elements,
      bl_number: { state: "unreadable", text: "SECRET-UNREADABLE", page: 1 },
    };
    const result = judge(invoice, harbor(), party, "day1");
    expect(result).toEqual({ outcome: "not_evaluable" });
    expect(JSON.stringify(result)).not.toContain("SECRET-UNREADABLE");
  });

  it("needs a review when two versions cover the same charge dates", () => {
    const config = harbor();
    const term = config.contract_terms?.[0];
    if (term === undefined || config.contract_terms === undefined) throw new Error("harbor_home has terms");
    config.contract_terms.push(structuredClone(term));
    expect(judge(overbill(), config, party, "day1")).toEqual({
      outcome: "needs_info",
      missing: CONTRACT_MISSING.span,
    });
  });

  it("is not evaluable when free time is counted in business days", () => {
    const config = harbor();
    const term = config.contract_terms?.[0];
    if (term === undefined) throw new Error("harbor_home has terms");
    term.demurrage.day_basis = "business";
    expect(judge(overbill(), config, party, "day1")).toEqual({ outcome: "not_evaluable" });
  });

  it("accepts a line amount that already names the invoice currency", () => {
    const invoice = withAmounts(overbill(), ["600.00 USD", "1000.00 USD"]);
    expect(judge(invoice, harbor(), party, "day1")).toMatchObject({
      outcome: "finding",
      findings: [{ disputable_amount: "500.00", convention: "day1" }],
    });
  });
});

describe("freeTime from the free time printed on the invoice", () => {
  const none = {};

  it("SYN-1004 with no contract: printed tiers give 500.00 under both conventions", () => {
    for (const convention of ["day1", "day0"] as const) {
      const result = judge(overbill(), none, party, convention);
      expect(result).toEqual({
        outcome: "finding",
        basis: "printed",
        contractVersionId: null,
        method: "tiers",
        convention_sensitive: false,
        findings: [
          {
            rule: "R3",
            rule_version: 4,
            ground: "billing_error",
            citations: [citation],
            invoice_id: "SYN-1004",
            line_ids: ["ln_1", "ln_2"],
            expected: "6 chargeable days, 1100.00 USD (after the last free day printed, 2026-02-14)",
            actual: "billed 8 days, 1600.00 USD",
            disputable_amount: "500.00",
            currency: "USD",
            convention,
            evidence: [
              { page: 1, field: "free_time_end" },
              { page: 1, field: "rates" },
              { page: 1, field: "applicable_rule" },
              { page: 1, field: "charged_from" },
              { page: 1, field: "charged_to" },
              { page: 1, field: "amount" },
              { page: 1, field: "charged_from" },
              { page: 1, field: "charged_to" },
              { page: 1, field: "amount" },
            ],
            explain:
              "Based on the free time printed on the invoice, last free day 2026-02-14. No contract terms are on file. Charged through 2026-02-20 is 6 chargeable days, expected 1100.00 USD at the rate tiers printed on the invoice. Billed 1600.00 USD.",
            day_amounts: owedDays(["0.00", "0.00", "150.00", "150.00", "150.00", "150.00", "250.00", "250.00"]),
          },
        ],
      });
    }
  });

  it("says when the contract on file does not cover the dates", () => {
    const config = harbor();
    const term = config.contract_terms?.[0];
    if (term === undefined) throw new Error("harbor_home has terms");
    term.valid_from = "2026-03-01";
    term.valid_to = "2026-03-31";
    const result = judge(overbill(), config, party, "day1");
    expect(result).toMatchObject({ outcome: "finding", basis: "printed", findings: [{ disputable_amount: "500.00" }] });
    if (result.outcome !== "finding") return;
    expect(result.findings[0]?.explain).toContain("The contract terms on file do not cover these dates.");
  });

  it("tiers not printed: removes only the days charged inside printed free time, at the billed rate", () => {
    const flat = withElements(overbill(), { rates: present("150.00 USD and 250.00 USD per day as billed") });
    const result = judge(flat, none, party, "day1");
    expect(result).toMatchObject({
      outcome: "finding",
      basis: "printed",
      method: "billed",
      findings: [{ disputable_amount: "300.00", expected: "6 chargeable days, 1300.00 USD (after the last free day printed, 2026-02-14)" }],
    });
    if (result.outcome !== "finding") return;
    expect(result.findings[0]?.explain).toContain("removing only the days charged inside the printed free time, at the rates billed for them");
    expect(result.findings[0]?.evidence).toContainEqual({ page: 1, field: "rate" });
    // The same answer whatever the billed lines' own split suggests: tier boundaries are never read from the lines.
    expect(judge(flat, none, party, "day0")).toMatchObject({ findings: [{ disputable_amount: "300.00" }] });
  });

  it("rates that name another currency go to review, and are never priced at the billed rates instead", () => {
    // Priced with the tiers this is 500.00 or more; at the billed rates it would be 300.00. Neither is reported.
    for (const text of ["USD 150.00 EUR per day", "150.00 EUR per day", "150.00 EUR per day for the first 4 charged days, then 250.00 USD per day"]) {
      for (const convention of ["day1", "day0"] as const) {
        expect(judge(withElements(overbill(), { rates: present(text) }), none, party, convention), text).toEqual({
          outcome: "needs_info",
          missing: CONTRACT_MISSING.noContract,
          printed: PRINTED_MISSING.currency,
        });
      }
    }
  });

  it("free time starting before availability: flagged, and only charges inside printed free time count", () => {
    const early = withElements(overbill(), {
      free_time_start: present("2026-02-08"),
      free_time_days: present("7 days"),
    });
    const result = judge(early, none, party, "day1");
    // Printed tiers are not re-applied here: only Feb 13 and 14, inside printed free time, at the billed 150.00.
    expect(result).toMatchObject({
      outcome: "finding",
      basis: "printed",
      method: "billed",
      flag: PRINTED_MISSING.early,
      findings: [{
        disputable_amount: "300.00",
        // Free time may really run past Feb 14, so the balance is what remains, never "chargeable".
        expected: "1300.00 USD remaining after identified overcharges (last free day printed 2026-02-14; the printed start 2026-02-08, before availability on 2026-02-10, is unresolved)",
      }],
    });
    if (result.outcome !== "finding") return;
    expect(result.findings[0]?.explain).toBe(
      "Based on the free time printed on the invoice, last free day 2026-02-14. No contract terms are on file. Charged through 2026-02-20, 1300.00 USD remains after the identified overcharges, removing only the days charged inside the printed free time, at the rates billed for them. Billed 1600.00 USD. The printed free time starts 2026-02-08, before the container was available on 2026-02-10. That start date is flagged for review: some of the days charged after the printed free time may also be free once it is verified.",
    );
    expect(judge(early, none, party, "day0")).toMatchObject({ findings: [{ disputable_amount: "300.00" }] });

    // Nothing charged inside printed free time: no amount, and the mismatch is reported for review.
    const after = withCharges(early, "2026-02-15");
    expect(judge(after, none, party, "day1")).toEqual({
      outcome: "needs_info",
      missing: CONTRACT_MISSING.noContract,
      printed: PRINTED_MISSING.early,
    });
  });

  it("free time starting before availability combined with day 0 and charges before the start: every open point is said, none is priced", () => {
    const early = (start: string) => `The printed free time starts ${start}, before the container was available on 2026-02-10. That start date is flagged for review`;
    const later = ": some of the days charged after the printed free time may also be free once it is verified.";
    const dayZero = (start: string, days: number) => `The printed free time starts ${start}, one day more than its ${days} free days, so that day may be day 0.`;
    const before = (day: string, start: string) => `The invoice charges ${day} to ${day}, before its printed free time starts on ${start}.`;
    // SYN-1004's 8 charged days (4 at 150.00, then 4 at 250.00), moved to start on `from`. Free time ends Feb 14.
    const cases: { name: string; from: string; start: string; days: string; flag: string; dispute: string; remaining: string; says: string[]; last: string }[] = [
      {
        // Feb 9 to 14 are clearly free: 3 at 150.00 and 3 at 250.00. Feb 8 may be day 0.
        name: "early and day 0", from: "2026-02-08", start: "2026-02-08", days: "6 days", flag: PRINTED_MISSING.dayZero,
        dispute: "1200.00", remaining: "400.00", says: [dayZero("2026-02-08", 6)], last: `${early("2026-02-08")}${later}`,
      },
      {
        // Feb 8 is charged before the printed start. Feb 9 to 14 are free, as above.
        name: "early and charged before the start", from: "2026-02-08", start: "2026-02-09", days: "6 days", flag: PRINTED_MISSING.before,
        dispute: "1200.00", remaining: "400.00", says: [before("2026-02-08", "2026-02-09")], last: `${early("2026-02-09")}${later}`,
      },
      {
        // Feb 8 before the start, Feb 9 possibly day 0: Feb 10 to 14 are free, 2 at 150.00 and 3 at 250.00.
        name: "all three", from: "2026-02-08", start: "2026-02-09", days: "5 days", flag: PRINTED_MISSING.before,
        dispute: "1050.00", remaining: "550.00", says: [before("2026-02-08", "2026-02-09"), dayZero("2026-02-09", 5)], last: `${early("2026-02-09")}${later}`,
      },
      {
        // Every charged day is inside printed free time, so no later day is said to be free.
        name: "early, nothing charged after the end", from: "2026-02-07", start: "2026-02-07", days: "8 days", flag: PRINTED_MISSING.early,
        dispute: "1600.00", remaining: "0.00", says: [], last: `${early("2026-02-07")}.`,
      },
    ];
    for (const { name, from, start, days, flag, dispute, remaining, says, last } of cases) {
      const invoice = withElements(withCharges(overbill(), from), { free_time_start: present(start), free_time_days: present(days) });
      for (const convention of ["day1", "day0"] as const) {
        const result = judge(invoice, none, party, convention);
        expect(result, name).toMatchObject({ outcome: "finding", method: "billed", flag, findings: [{ disputable_amount: dispute }] });
        if (result.outcome !== "finding") continue;
        const finding = result.findings[0];
        expect(finding?.expected, name).toMatch(new RegExp(`^${remaining} USD remaining after identified overcharges .*; the printed start ${start}, before availability on 2026-02-10, is unresolved\\)$`));
        expect(finding?.explain, name).toContain(`, ${remaining} USD remains after the identified overcharges,`);
        for (const sentence of says) expect(finding?.explain, name).toContain(sentence);
        expect(finding?.explain.endsWith(last), name).toBe(true);
        expect(`${finding?.expected} ${finding?.explain}`, name).not.toMatch(/chargeable|\bexpected\b|correct/);
      }
    }
  });

  it("does not count days charged before a printed start as inside printed free time: flagged, only the overlap counts", () => {
    // Printed free time is Feb 14 only. Feb 13 is charged before it starts: flagged, not counted. Feb 14 is the
    // only day inside printed free time, at its billed 150.00. The printed tiers are not re-applied here.
    const late = withElements(overbill(), { free_time_start: present("2026-02-14"), free_time_days: present("1 day") });
    const result = judge(late, none, party, "day1");
    expect(result).toMatchObject({
      outcome: "finding",
      basis: "printed",
      method: "billed",
      flag: PRINTED_MISSING.before,
      findings: [{
        disputable_amount: "150.00",
        // Feb 13 stays in the balance pending review, so the balance is what remains, never "chargeable".
        expected: "1450.00 USD remaining after identified overcharges (last free day printed 2026-02-14; the 2026-02-13 charge before the printed start is unresolved)",
      }],
    });
    if (result.outcome !== "finding") return;
    expect(result.findings[0]?.explain).toBe(
      "Based on the free time printed on the invoice, last free day 2026-02-14. No contract terms are on file. Charged through 2026-02-20, 1450.00 USD remains after the identified overcharges, removing only the days charged inside the printed free time, at the rates billed for them. Billed 1600.00 USD. The invoice charges 2026-02-13 to 2026-02-13, before its printed free time starts on 2026-02-14. That charge is flagged for review: no amount is based on it yet, and it may warrant additional recovery once verified.",
    );
    expect(result.findings[0]?.explain).not.toMatch(/chargeable|expected/);

    // Every charged day before the printed start: nothing overlaps, so no amount, and the mismatch is reported.
    const first = overbill().lines[0];
    if (first === undefined) throw new Error("overbill has a line");
    const allBefore = withElements(
      { ...late, lines: [{ ...first, charged_from: "2026-02-12", charged_to: "2026-02-13", days: "2", amount: "300.00" }] },
      { charged_dates: present("2026-02-12 through 2026-02-13") },
    );
    expect(judge(allBefore, none, party, "day1")).toEqual({
      outcome: "needs_info",
      missing: CONTRACT_MISSING.noContract,
      printed: PRINTED_MISSING.before,
    });
  });

  it("reports no free-time finding without a billed day inside printed free time, whatever the printed tiers say", () => {
    // Charges start the day after printed free time, but the carrier moved to 250.00 on day 5 while the printed
    // tiers keep 150.00 through day 6. That is a rate-tier difference, not a free-time charge.
    const after = withElements(withCharges(overbill(), "2026-02-15"), {
      rates: present("150.00 USD per day for the first 6 charged days, then 250.00 USD per day"),
    });
    expect(judge(after, none, party, "day1")).toEqual({
      outcome: "none",
      convention_sensitive: false,
      basis: "printed",
      contractVersionId: null,
      method: "tiers",
    });
  });

  it("handles zero chargeable days: every charged day inside printed free time is disputed", () => {
    const first = overbill().lines[0];
    if (first === undefined) throw new Error("overbill has a line");
    const inside = withElements(
      { ...overbill(), lines: [{ ...first, charged_from: "2026-02-13", charged_to: "2026-02-14", days: "2", amount: "300.00" }] },
      { charged_dates: present("2026-02-13 through 2026-02-14") },
    );
    const result = judge(inside, none, party, "day1");
    expect(result).toMatchObject({
      outcome: "finding",
      method: "tiers",
      findings: [{ disputable_amount: "300.00", expected: "0 chargeable days, 0.00 USD (after the last free day printed, 2026-02-14)" }],
    });
    if (result.outcome !== "finding") return;
    expect(result.findings[0]?.explain).toContain("Charged through 2026-02-14 is 0 chargeable days, expected 0.00 USD");
  });

  it("accepts a printed window that counts its start as day 0", () => {
    const day0Window = withElements(overbill(), { free_time_end: present("2026-02-15") });
    expect(judge(day0Window, none, party, "day1")).toMatchObject({
      outcome: "finding",
      findings: [{ disputable_amount: "750.00", expected: expect.stringContaining("after the last free day printed, 2026-02-15") }],
    });
  });

  it("returns none when nothing is charged inside printed free time", () => {
    expect(judge(withCharges(overbill(), "2026-02-15"), none, party, "day1")).toMatchObject({ outcome: "none", basis: "printed" });
  });

  it("is Not checked, with the contract reason kept, when printed values conflict or are missing", () => {
    const cases: [FreeInvoice, string][] = [
      [withElements(overbill(), { free_time_days: present("3 days") }), PRINTED_MISSING.conflict],
      [withElements(overbill(), { free_time_end: present("2026-02-09"), free_time_start: absent("free_time_start") }), PRINTED_MISSING.conflict],
      [withElements(overbill(), { free_time_days: present("5 working days") }), PRINTED_MISSING.business],
      [withElements(overbill(), { charged_dates: present("2026-02-12 through 2026-02-20") }), PRINTED_MISSING.charged],
      [withAmounts(overbill(), ["650.00", "1000.00"]), PRINTED_MISSING.lines],
      [withElements(overbill(), { rates: present("175.00 USD per day") }), PRINTED_MISSING.rates],
      [withElements(overbill(), { free_time_end: absent("free_time_end") }), PRINTED_MISSING.none],
    ];
    for (const [invoice, printed] of cases) {
      expect(judge(invoice, none, party, "day1"), printed).toEqual({ outcome: "needs_info", missing: CONTRACT_MISSING.noContract, printed });
    }
  });

  it("with no printed start, counts no more free days than the invoice states", () => {
    const noStart = (days: string) => withElements(overbill(), { free_time_start: absent("free_time_start"), free_time_days: present(days) });
    const stop = { outcome: "needs_info", missing: CONTRACT_MISSING.noContract, printed: PRINTED_MISSING.conflict };

    // 5 days ending Feb 14 start Feb 10: the charges from Feb 13 sit inside that window, the same 500.00 as SYN-1004.
    // 3 days start Feb 12: still before the first charge, so the answer does not change.
    for (const days of ["5 days", "3 days"]) {
      for (const convention of ["day1", "day0"] as const) {
        expect(judge(noStart(days), none, party, convention), days).toMatchObject({
          outcome: "finding",
          method: "tiers",
          findings: [{ disputable_amount: "500.00" }],
        });
      }
    }

    // 1 day ending Feb 14 is Feb 14 alone. Feb 13 is charged before that window, so it cannot be placed: no amount.
    // Before this check, Feb 13 and Feb 14 both counted as free, two free days where the invoice states one.
    expect(judge(noStart("1 day"), none, party, "day1")).toEqual(stop);
    // 7 days ending Feb 14 would start Feb 8, before the container was available on Feb 10: contradictory dates.
    expect(judge(noStart("7 days"), none, party, "day1")).toEqual(stop);
  });

  it("never turns zero printed free days or contradictory dates into an amount", () => {
    const stop = { outcome: "needs_info", missing: CONTRACT_MISSING.noContract, printed: PRINTED_MISSING.conflict };
    const cases: [string, FreeInvoice][] = [
      ["0 days, no start", withElements(overbill(), { free_time_start: absent("free_time_start"), free_time_days: present("0 days") })],
      // Start and end on Feb 14 read as day 0 and a 0-day window, which the span check alone accepted.
      ["0 days, start = end", withElements(overbill(), { free_time_start: present("2026-02-14"), free_time_days: present("0") })],
      // Free time printed Feb 5 to 9 ends before the container was available on Feb 10. Feb 8 and 9 are charged:
      // before this check that was an early-start flag with Feb 8 and 9 disputed.
      [
        "ends before availability",
        withElements(withCharges(overbill(), "2026-02-08"), {
          free_time_start: present("2026-02-05"),
          free_time_end: present("2026-02-09"),
          free_time_days: present("5 days"),
        }),
      ],
    ];
    for (const [name, invoice] of cases) {
      for (const convention of ["day1", "day0"] as const) {
        expect(judge(invoice, none, party, convention), name).toEqual(stop);
      }
    }
  });

  it("printed window one day longer than its free days: a charged start day is flagged and never recovered", () => {
    // Feb 10 to 14 is 5 days counting both ends, but the invoice prints 4 free days, so Feb 10 may be day 0.
    // Charges from Feb 10: Feb 10 is flagged and kept as billed (150.00). Feb 11 to 13 at 150.00 and Feb 14 at
    // 250.00 are clearly free: 700.00, under both conventions.
    const window = withElements(withCharges(overbill(), "2026-02-10"), { free_time_days: present("4 days") });
    for (const convention of ["day1", "day0"] as const) {
      const result = judge(window, none, party, convention);
      expect(result, convention).toMatchObject({
        outcome: "finding",
        basis: "printed",
        method: "billed",
        flag: PRINTED_MISSING.dayZero,
        findings: [{
          disputable_amount: "700.00",
          expected: "900.00 USD remaining after identified overcharges (last free day printed 2026-02-14; the 2026-02-10 charge may be day 0)",
        }],
      });
      if (result.outcome !== "finding") continue;
      expect(result.findings[0]?.explain).toBe(
        "Based on the free time printed on the invoice, last free day 2026-02-14. No contract terms are on file. Charged through 2026-02-17, 900.00 USD remains after the identified overcharges, removing only the days charged inside the printed free time, at the rates billed for them. Billed 1600.00 USD. The printed free time starts 2026-02-10, one day more than its 4 free days, so that day may be day 0. The invoice charges it. That charge is flagged for review: no amount is based on it yet, and it may warrant additional recovery once verified.",
      );
    }

    // Only the ambiguous start day is charged: no amount, and the mismatch is reported for review.
    const first = overbill().lines[0];
    if (first === undefined) throw new Error("overbill has a line");
    const onlyStart = withElements(
      { ...overbill(), lines: [{ ...first, charged_from: "2026-02-10", charged_to: "2026-02-10", days: "1", amount: "150.00" }] },
      { charged_dates: present("2026-02-10 through 2026-02-10"), free_time_days: present("4 days") },
    );
    for (const convention of ["day1", "day0"] as const) {
      expect(judge(onlyStart, none, party, convention), convention).toEqual({
        outcome: "needs_info",
        missing: CONTRACT_MISSING.noContract,
        printed: PRINTED_MISSING.dayZero,
      });
    }

    // The start day not charged: nothing is ambiguous, and the printed tiers still apply (SYN-1004's charges).
    for (const convention of ["day1", "day0"] as const) {
      const unchanged = judge(withElements(overbill(), { free_time_days: present("4 days") }), none, party, convention);
      expect(unchanged, convention).toMatchObject({ outcome: "finding", method: "tiers", findings: [{ disputable_amount: "500.00" }] });
      expect(unchanged).not.toHaveProperty("flag");
    }
  });

  it("never falls back when the contract question itself is open", () => {
    const config = harbor();
    const term = config.contract_terms?.[0];
    if (term === undefined || config.contract_terms === undefined) throw new Error("harbor_home has terms");
    config.contract_terms.push(structuredClone(term));
    expect(judge(overbill(), config, party, "day1")).toEqual({ outcome: "needs_info", missing: CONTRACT_MISSING.span });
  });

  it("never disputes more than the billed lines", () => {
    const variants = [
      overbill(),
      withCharges(overbill(), "2026-02-10"),
      withElements(overbill(), { rates: present("10.00 USD per day") }),
      withElements(overbill(), { rates: present("150.00 USD per day for days 1-2, then 250.00 USD per day") }),
    ];
    for (const invoice of variants) {
      const result = judge(invoice, none, party, "day1");
      if (result.outcome !== "finding") continue;
      for (const finding of result.findings) expect(Number(finding.disputable_amount)).toBeLessThanOrEqual(1600);
    }
  });
});

describe("parseRateTiers", () => {
  it("reads tiers that say where they start and end", () => {
    expect(parseRateTiers("150.00 USD per day for the first 4 charged days, then 250.00 USD per day", "USD")).toEqual([
      { from_day: 1, to_day: 4, per_day: "150.00" },
      { from_day: 5, per_day: "250.00" },
    ]);
    expect(parseRateTiers("USD 100.00 per day days 1-3; USD 200.00 per day day 4 onwards", "USD")).toEqual([
      { from_day: 1, to_day: 3, per_day: "100.00" },
      { from_day: 4, per_day: "200.00" },
    ]);
    expect(parseRateTiers("$75 per day for the first 2 days, $125 per day for the next 3 days, then $200 per day thereafter", "USD")).toEqual([
      { from_day: 1, to_day: 2, per_day: "75.00" },
      { from_day: 3, to_day: 5, per_day: "125.00" },
      { from_day: 6, per_day: "200.00" },
    ]);
    expect(parseRateTiers("150.00 USD per day", "USD")).toEqual([{ from_day: 1, per_day: "150.00" }]);
    expect(parseRateTiers("USD 150.00 USD per day", "USD")).toEqual([{ from_day: 1, per_day: "150.00" }]);
  });

  it("knows when the printed rates name another currency, and never takes a word for one", () => {
    for (const text of ["USD 150.00 EUR per day", "EUR 150.00 USD per day", "150.00 EUR per day", "eur150 per day, then 250.00 USD per day", "€150 per day", "CA rate: 150 CAD a day"]) {
      expect(rateCurrencyConflict(text, "USD"), text).toBe(true);
      expect(parseRateTiers(text, "USD"), text).toBeNull();
    }
    expect(rateCurrencyConflict("$150.00 per day", "EUR")).toBe(true);
    expect(rateCurrencyConflict("US$150.00 per day", "CAD")).toBe(true);
    for (const text of [
      "150.00 USD per day for the first 4 charged days, then 250.00 USD per day",
      "$75 per day for the first 2 days, $125 per day for the next 3 days, then $200 per day thereafter",
      "150.00 USD and 250.00 USD per day as billed",
      "150.00 per day for all 5 days, then 250.00 per day",
      "see tariff",
    ]) {
      expect(rateCurrencyConflict(text, "USD"), text).toBe(false);
    }
    expect(rateCurrencyConflict("$150.00 per day", "CAD")).toBe(false);
  });

  it("keeps words in prose separate from currencies and checks every tier", () => {
    for (const text of [
      "Try the top rate of $250 per day", "on TOP of the daily rate", "TRY $250 per day",
      "a cup of tea", "pen and paper", "mad rush", "gel packs", "for all 5 days",
      "$250 (top rate)", "rates in all tiers", "try 2 days at $250",
      "a $250 per day rate", "USD 250 per day for the first 4 days, then US$300 per day",
    ]) expect(rateCurrencyConflict(text, "USD"), text).toBe(false);
    for (const code of ["TOP", "TRY", "CUP", "PEN", "MAD", "GEL"]) {
      expect(rateCurrencyConflict(`250.00 per day (${code})`, "USD")).toBe(true);
      expect(rateCurrencyConflict(`${code} 250 per day`, "USD")).toBe(true);
    }
    expect(rateCurrencyConflict("C$250 per day", "CAD")).toBe(false);
    expect(rateCurrencyConflict("250 euros per day", "EUR")).toBe(false);
    expect(rateCurrencyConflict("US$250 per day for the first 4 days, then HK$300 per day", "USD")).toBe(true);
    expect(parseRateTiers("US$250 per day", "USD")).toEqual([{ from_day: 1, per_day: "250.00" }]);
  });

  it("keeps the read-only rollout query in sync with every currency rule", () => {
    const sql = fs.readFileSync(path.join(repoRoot, "docs/queries/printed-free-time-v4.sql"), "utf8");
    const values = rateCurrencyRules.map(([pattern, allowed]) =>
      `    ('${pattern.source}', ${allowed === null ? "NULL" : `'${allowed}'`})`,
    );
    expect(sql).toContain(`  VALUES\n${values.join(",\n")}\n), latest_run AS (`);
  });

  it("refuses anything that does not print where each tier starts and ends", () => {
    for (const text of [
      "250.00 USD per day and 145.00 USD per day",
      "150.00 USD per day for the first 4 days",
      "150.00 USD per day days 2-4, then 250.00 USD per day",
      "150.00 USD per day days 1-4, then 250.00 USD per day days 6-9, then 300.00 USD per day",
      "150.00 EUR per day",
      "USD 150.00 EUR per day",
      "see tariff",
      "",
    ]) {
      expect(parseRateTiers(text, "USD"), text).toBeNull();
    }
  });
});

/** SYN-1004's billed days, February 13 to 20, with what is still owed for each. */
function owedDays(amounts: readonly string[]): { day: string; amount: string }[] {
  return amounts.map((amount, index) => ({ day: `2026-02-${13 + index}`, amount }));
}

function present(text: string): FreeInvoice["elements"]["free_time_end"] {
  return { state: "present", text, page: 1 };
}

/** Move every charge line so the first starts on `from`, keeping lengths and amounts. */
function withCharges(invoice: FreeInvoice, from: string): FreeInvoice {
  const first = invoice.lines[0];
  if (first === undefined) throw new Error("the invoice has a line");
  const shift = dayCount(first.charged_from, from, "day0");
  const moved = mapLines(invoice, (line) => ({
    ...line,
    charged_from: addDays(line.charged_from, shift),
    charged_to: addDays(line.charged_to, shift),
  }));
  const last = moved.lines[moved.lines.length - 1];
  return withElements(moved, { charged_dates: present(`${from} through ${last?.charged_to ?? from}`) });
}

function harbor(): CustomerConfig {
  return structuredClone(loadCustomerConfig(harborPath));
}

function judge(
  invoice: FreeInvoice,
  config: Pick<CustomerConfig, "contract_terms" | "store_contract_terms">,
  party: string,
  convention: "day0" | "day1",
) {
  return freeTime(invoice, catalogFromConfig(config), party, convention);
}

function overbill(): FreeInvoice {
  return preparedInvoice("free_time_overbill");
}

function withElements(invoice: FreeInvoice, changes: Partial<FreeInvoice["elements"]>): FreeInvoice {
  return { ...invoice, elements: { ...invoice.elements, ...changes } as FreeInvoice["elements"] };
}

/** A reviewer-confirmed absent element, made through the review session like a real one. */
function absent(key: (typeof ELEMENT_KEYS)[number]): FreeInvoice["elements"][typeof key] {
  const { invoice } = prepared("free_time_overbill");
  const stripped = structuredClone(invoice);
  delete stripped.elements[key];
  const session = startReview({
    documentHash: "hash-absent",
    invoice: stripped,
    elements: assignPresence(stripped, "import"),
    pages: 1,
    name: "Reviewer",
    at: "2026-11-09T22:50:00Z",
  });
  session.acknowledge(1);
  session.confirmAbsent(key);
  session.approveLines();
  return session.finish().elements[key];
}

function withAmounts(invoice: FreeInvoice, amounts: readonly string[]): FreeInvoice {
  return mapLines(invoice, (line, index) => {
    const amount = amounts[index];
    return amount === undefined ? line : { ...line, amount };
  });
}

function mapLines(invoice: FreeInvoice, edit: (line: FreeLine, index: number) => FreeLine): FreeInvoice {
  return { ...invoice, lines: invoice.lines.map(edit) };
}

function truthInvoice(id: string): FreeInvoice {
  const truth = readTruth(id);
  return {
    invoice_number: truth.invoice_number,
    currency: truth.currency,
    elements: truth.elements,
    lines: truth.charge_lines.map((line, index) => ({
      id: `ln_${index + 1}`,
      container: line.container,
      charge: line.charge,
      charged_from: line.charged_from,
      charged_to: line.charged_to,
      amount: line.amount,
      days: line.days,
      rate: line.rate,
      from_page: linePage(line),
      to_page: linePage(line),
      amount_page: linePage(line),
      rate_page: linePage(line),
    })),
  };
}

function linePage(line: FixtureTruth["charge_lines"][number]): number {
  return line.placement.kind === "row" ? line.placement.page : line.placement.head_page;
}

function preparedInvoice(id: string): FreeInvoice {
  const { invoice, elements } = prepared(id);
  return {
    invoice_number: invoice.invoice_number?.text ?? "",
    currency: invoice.currency?.text ?? "",
    elements,
    lines: toLines(invoice),
  };
}

function toLines(invoice: StitchedInvoice): FreeLine[] {
  return invoice.charge_lines.map((line) => ({
    id: line.id,
    container: line.container.text,
    charge: line.charge?.text ?? "",
    charged_from: line.charged_from?.text ?? "",
    charged_to: line.charged_to?.text ?? "",
    amount: line.amount.text,
    from_page: line.charged_from?.page ?? 0,
    to_page: line.charged_to?.page ?? 0,
    amount_page: line.amount.page,
    ...(line.days === undefined ? {} : { days: line.days.text }),
    ...(line.rate === undefined ? {} : { rate: line.rate.text, rate_page: line.rate.page }),
  }));
}

function prepared(id: string): { invoice: StitchedInvoice; elements: ElementRecord } {
  const stitched = stitch(pagesFromPrinted(readTruth(id)));
  return { invoice: stitched, elements: assignPresence(stitched, "import") };
}

function readTruth(id: string): FixtureTruth {
  return fixtureTruthSchema.parse(JSON.parse(fs.readFileSync(path.join(fixtureDir, `${id}.json`), "utf8"))) as FixtureTruth;
}

function pagesFromPrinted(truth: FixtureTruth): PageExtraction[] {
  const elements: PageExtraction["elements"] = {};
  for (const key of ELEMENT_KEYS) {
    const element = truth.elements[key];
    if (element.state !== "present" || element.page === null || element.text === undefined || element.text === "") continue;
    elements[key] = { text: element.text, page: element.page };
  }
  const charge_lines: PrintedChargeLine[] = truth.charge_lines
    .filter((line) => line.placement.kind === "row")
    .map((line) => ({
      page: line.placement.kind === "row" ? line.placement.page : 1,
      container: line.container,
      charge: line.charge,
      charged_from: line.charged_from,
      charged_to: line.charged_to,
      days: line.days,
      rate: line.rate,
      amount: line.amount,
    }));
  return [
    pageExtractionSchema.parse({
      page: 1,
      invoice_number: truth.invoice_number,
      billing_party: truth.billing_party,
      billed_party: truth.billed_party,
      currency: truth.currency,
      elements,
      charge_lines,
    }),
  ];
}
