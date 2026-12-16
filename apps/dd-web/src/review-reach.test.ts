import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import FindingDetailPage from "./app/(signed-in)/customers/[customerId]/findings/[findingId]/page";
import { FindingsTable } from "./app/(signed-in)/customers/findings-table";
import { ReviewScreen } from "./app/(signed-in)/review/review-screen";
import type { FindingDetail, FindingsBoard, FindingsTableRow } from "./findings-data";
import { setLog } from "./log";
import { encodeSession, setCookieReader } from "./session";
import { emptyScreenModel } from "./review-screen-fixture";

const found = vi.hoisted(() => ({ detail: null as FindingDetail | null }));

vi.mock("next/navigation", () => ({
  notFound: (): never => {
    throw new Error("NOT_FOUND");
  },
  redirect: (url: string): never => {
    const error = new Error("NEXT_REDIRECT");
    (error as Error & { digest: string }).digest = `NEXT_REDIRECT;replace;${url};307`;
    throw error;
  },
}));

vi.mock("./findings-data", async () => {
  const actual = await vi.importActual<typeof import("./findings-data")>("./findings-data");
  return {
    ...actual,
    readFindingDetail: async () => found.detail,
  };
});

const SECRET = "test-session-secret";
const invoiceId = "invoice-1";
const findingId = "finding-1";
const customerId = "customer-1";
let previousDatabase: string | undefined;

beforeEach(() => {
  previousDatabase = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  process.env.DD_SESSION_SECRET = SECRET;
  setLog(() => undefined);
  const token = encodeSession({ name: "Ada", sub: "sub-ada", exp: Math.floor(Date.now() / 1000) + 3600, mfa: true }, SECRET);
  setCookieReader(async () => token);
  found.detail = finding();
});

afterEach(() => {
  if (previousDatabase === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabase;
  delete process.env.DD_SESSION_SECRET;
  setCookieReader(async () => undefined);
});

describe("reaching an approved invoice", () => {
  it("links the finding page and the findings row to the review page", async () => {
    const table = renderToStaticMarkup(
      createElement(FindingsTable, {
        customerId,
        board: board([row({ invoiceId, findingId, checks: [{ label: "Late invoice", reason: "issued late", findingIds: [findingId] }] })]),
      }),
    );
    expect(table).toContain(`href="/customers/${customerId}/findings/${findingId}"`);
    expect(table).toContain(`href="/review/${invoiceId}"`);
    expect(table).toContain(">Invoice<");

    const page = renderToStaticMarkup(
      await FindingDetailPage({ params: Promise.resolve({ customerId, findingId }) }),
    );
    expect(page).toContain(`href="/review/${invoiceId}"`);
    expect(page).toContain("Open invoice");
    expect(page).toContain("SYN-1006");

    const review = renderToStaticMarkup(
      createElement(ReviewScreen, {
        invoiceId,
        customerId,
        customer: "Harbor",
        invoiceNumber: "SYN-1006",
        billingParty: "Sample",
        pageCount: 1,
        invoiceDate: "2026-02-20",
        total: "100.00",
        currency: "USD",
        position: "Approved",
        elements: [],
        model: emptyScreenModel(),
        signInAgain: null,
        approved: true,
        partyOptions: [],
        chosenPartyId: "sample_line",
        canBackfill: false,
        partyNote: null,
        rereadNote: null,
        settingsVersion: 1,
        approvedNote: null,
        reissue: {
          candidates: [{ id: "invoice-0", number: "SYN-1005", invoiceDate: "2026-02-01" }],
          currentOriginalId: null,
          currentOriginalNumber: null,
          replacedByNumber: null,
        },
      }),
    );
    expect(review).toContain('aria-label="Replaces invoice"');
    expect(review).toContain("Set this on the corrected invoice. Choose the invoice it replaces.");
  });

  it("keeps a row with no findings linked to the review page", () => {
    const clearId = "invoice-2";
    const table = renderToStaticMarkup(
      createElement(FindingsTable, { customerId, board: board([row({ invoiceId: clearId, findingId: null, checks: [] })]) }),
    );
    expect(table).toContain(`class="inv" href="/review/${clearId}"`);
    expect(table).not.toContain("/findings/");
    expect(table).toContain(`href="/review/${clearId}">Invoice`);
  });
});

function finding(): FindingDetail {
  return {
    id: findingId,
    customerName: "Harbor",
    invoiceId,
    invoiceNumber: "SYN-1006",
    pageCount: 1,
    page: 1,
    highlights: [],
    title: "Late invoice",
    rule: "R2",
    ruleVersion: 1,
    ruleSetLabel: null,
    citations: ["46 CFR 541.7(a)"],
    explain: "The invoice was late.",
    expected: "issued by 2026-02-01",
    actual: "issued 2026-02-20",
    amount: "100.00",
    currency: "USD",
    convention: "day1",
    otherAmount: "100.00",
    otherConvention: "day0",
    ranAt: "2026-11-10T16:00:00.000Z",
    settingsVersion: 1,
    inputs: [],
    timeLimit: null,
    fileBy: null,
    defenseOnly: false,
    unknownReason: null,
    partyKind: null,
    staffLines: [],
    dismissedPieces: [],
    runId: "run-1",
    findingStatusId: null,
    authorization: null,
    approveChoices: [],
    disputeContact: null,
  };
}

function board(rows: FindingsTableRow[]): FindingsBoard {
  return {
    ranAt: "",
    settingsVersion: 1,
    day0Total: null,
    day1Total: null,
    approved: rows.length,
    waiting: 0,
    rows,
  };
}

function row(input: {
  invoiceId: string;
  findingId: string | null;
  checks: FindingsTableRow["day1"]["checks"];
}): FindingsTableRow {
  const slice: FindingsTableRow["day1"] = {
    checks: input.checks,
    amounts: [],
    disputable: "0.00",
    recorded: true,
    doNotPursue: false,
    supersededBy: "",
    findingId: input.findingId,
    daysWarn: false,
    manual: false,
    needsInfo: false,
    notes: [],
    undetermined: false,
  };
  return {
    invoiceId: input.invoiceId,
    number: "SYN-1006",
    carrier: "Sample",
    initials: "S",
    container: null,
    bl: null,
    pages: 1,
    billed: "100.00",
    currency: "USD",
    invoiceDate: "2026-02-20",
    days: null,
    refused: false,
    partyNote: null,
    replacesNumber: null,
    replacedByNumber: null,
    day0: { ...slice, findingId: null, checks: [] },
    day1: slice,
  };
}
