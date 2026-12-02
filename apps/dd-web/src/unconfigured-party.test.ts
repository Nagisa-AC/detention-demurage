import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ELEMENT_KEYS,
  UNCONFIGURED_BILLING_PARTY,
  loadCustomerConfig,
  runRules,
  type ElementKey,
} from "dd-core";
import { describe, expect, it } from "vitest";
import { FindingsTable } from "./app/(signed-in)/customers/findings-table";
import { DecisionBar } from "./app/(signed-in)/review/decision-bar";
import type { FindingsBoard, FindingsTableRow } from "./findings-data";

const harborPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../fixtures/config/harbor_home.yaml",
);

describe("unconfigured billing party", () => {
  it("gives a 2023 invoice from an unlisted party no findings and shows the message", () => {
    const elements = Object.fromEntries(
      ELEMENT_KEYS.map((key) => [key, { state: "not_applicable", page: null }]),
    ) as Record<ElementKey, { state: "not_applicable"; page: null } | { state: "present"; text: string; value: string; page: number }>;
    elements.invoice_date = { state: "present", text: "2023-06-01", value: "2023-06-01", page: 1 };
    const invoice = {
      invoice_number: "SYN-2023",
      currency: "USD",
      elements,
      lines: [
        {
          id: "ln_1",
          container: "SLLU0000011",
          charge: "demurrage",
          charged_from: "2023-04-20",
          charged_to: "2023-04-22",
          days: "3",
          rate: "150.00",
          amount: "450.00",
          container_page: 1,
          from_page: 1,
          to_page: 1,
          days_page: 1,
          rate_page: 1,
          amount_page: 1,
        },
      ],
      unresolved: [],
    };
    const report = runRules([invoice], loadCustomerConfig(harborPath), "day1", { "SYN-2023": "retired_line" }, []);
    expect(report.findings).toEqual([]);
    expect(report.invoices[0]?.rule_set).toBeNull();
    for (const rule of ["R1", "R2", "R3", "R4", "R5"] as const) {
      expect(report.invoices[0]?.outcomes.find((item) => item.rule === rule)?.outcome).toBe("not_evaluable");
    }

    const findings = renderToStaticMarkup(
      createElement(FindingsTable, { customerId: "harbor", board: board() }),
    );
    const review = renderToStaticMarkup(
      createElement(DecisionBar, {
        invoiceId: "inv",
        reviewRevision: "0",
        customerId: "harbor",
        selected: null,
        approved: true,
        ready: false,
        message: "",
        onMessage: () => undefined,
        onApprove: async () => undefined,
        run: async () => false,
        busy: false,
        printedName: "Retired Line",
        partyOptions: [{ id: "sample_line", label: "sample_line" }],
        chosenPartyId: "retired_line",
        canBackfill: false,
        partyNote: UNCONFIGURED_BILLING_PARTY,
      }),
    );
    expect(findings).toContain(UNCONFIGURED_BILLING_PARTY);
    expect(review).toContain(UNCONFIGURED_BILLING_PARTY);
  });
});

function board(): FindingsBoard {
  const slice: FindingsTableRow["day0"] = {
    checks: [],
    amounts: [],
    disputable: "0.00",
    recorded: true,
    doNotPursue: false,
    supersededBy: "",
    findingId: null,
    daysWarn: false,
    manual: false,
    needsInfo: false,
    notes: [],
    undetermined: false,
  };
  return {
    ranAt: "",
    settingsVersion: 1,
    day0Total: null,
    day1Total: null,
    approved: 1,
    waiting: 0,
    rows: [
      {
        invoiceId: "inv",
        number: "SYN-2023",
        carrier: "Retired Line",
        initials: "RL",
        container: null,
        bl: null,
        pages: 1,
        billed: "450.00",
        currency: "USD",
        invoiceDate: "2023-06-01",
        days: null,
        refused: false,
        partyNote: UNCONFIGURED_BILLING_PARTY,
        replacesNumber: null,
        replacedByNumber: null,
        day0: slice,
        day1: slice,
      },
    ],
  };
}
