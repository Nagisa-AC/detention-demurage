import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { customerConfigSchema, parseCustomerConfig, partyName, type CustomerConfig } from "dd-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import FindingDetailPage from "./app/(signed-in)/customers/[customerId]/findings/[findingId]/page";
import { FindingsTable } from "./app/(signed-in)/customers/findings-table";
import { SettingsForm } from "./app/(signed-in)/customers/settings-form";
import { SettingsView } from "./app/(signed-in)/customers/settings-view";
import { partyText } from "./app/(signed-in)/review/decision-bar";
import { ReviewScreen } from "./app/(signed-in)/review/review-screen";
import { partyOptions } from "./billing-party";
import type { ApprovedCarrier, FindingDetail, FindingsBoard, FindingsTableRow } from "./findings-data";
import { setLog } from "./log";
import { emptyScreenModel } from "./review-screen-fixture";
import { encodeSession, setCookieReader } from "./session";
import { insertSettingsVersion, unnamedNewCarriers, type SettingsSql } from "./settings";
import { settingsCards, termCards } from "./settings-cards";
import {
  CARRIER_NAME_REQUIRED,
  addCarrier,
  carrierNameProblems,
  draftFromConfig,
  settingsYaml,
  termDraftsFromCatalog,
  type SettingsDraft,
} from "./settings-draft";
import { catalogFromConfig } from "dd-core";

const found = vi.hoisted(() => ({ detail: null as FindingDetail | null }));

vi.mock("next/navigation", () => ({
  notFound: (): never => {
    throw new Error("NOT_FOUND");
  },
  redirect: (url: string): never => {
    throw new Error(`redirect ${url}`);
  },
}));

vi.mock("./findings-data", async () => {
  const actual = await vi.importActual<typeof import("./findings-data")>("./findings-data");
  return { ...actual, readFindingDetail: async () => found.detail };
});

const CUSTOMER = "1dd5e894-bac7-4ade-8d11-e60da1290c83";
const SECRET = "test-session-secret";
const harborPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../fixtures/config/harbor_home.yaml");
const NAMES = { sample_line: "Sample Line Logistics", northbay_line: "Northbay Line" };

/** Kit and module class names without their build hashes. */
function markup(html: string): string {
  return html.replace(/\b_([A-Za-z]+)_[a-z0-9]+\b/g, "$1");
}

function harbor(): CustomerConfig {
  return parseCustomerConfig(fs.readFileSync(harborPath, "utf8"), "settings");
}

function named(): CustomerConfig {
  return customerConfigSchema.parse({ ...harbor(), party_names: NAMES });
}

describe("carrier names in settings", () => {
  it("loads a version saved before names, and every carrier has no name", () => {
    const config = harbor();
    expect(config.party_names).toBeUndefined();
    expect(partyName(config, "sample_line")).toBeNull();
    expect(draftFromConfig(config).carriers.map((carrier) => carrier.name)).toEqual(["", "", ""]);
    expect(carrierNameProblems(draftFromConfig(config))).toEqual([]);
    expect(unnamedNewCarriers(config, config)).toEqual([]);
  });

  it("accepts a name for a listed carrier and refuses a blank name or an unlisted carrier", () => {
    expect(partyName(named(), "sample_line")).toBe("Sample Line Logistics");
    expect(partyName(named(), "cobalt_line")).toBeNull();
    const blank = customerConfigSchema.safeParse({ ...harbor(), party_names: { sample_line: "  " } });
    expect(blank.success).toBe(false);
    const unlisted = customerConfigSchema.safeParse({ ...harbor(), party_names: { other_line: "Other Line" } });
    expect(unlisted.success).toBe(false);
    expect(unlisted.error?.issues.map((issue) => issue.message)).toEqual(["other_line is not in authorization.covers"]);
  });

  it("refuses a new carrier with no name in the form, with a plain message on its row", () => {
    const draft = addCarrier(draftFromConfig(harbor()));
    const index = draft.carriers.length - 1;
    const typed = withCarrier(draft, index, { id: "harbor_line", kind: "ocean_carrier" });
    expect(carrierNameProblems(typed)).toEqual([{ path: `party_names.${index}`, message: CARRIER_NAME_REQUIRED }]);
    expect(CARRIER_NAME_REQUIRED).toBe("Type the carrier's name before saving.");
    // A saved carrier whose id is changed is a new carrier too.
    expect(carrierNameProblems(withCarrier(draftFromConfig(harbor()), 0, { id: "renamed_line" }))).toEqual([
      { path: "party_names.0", message: CARRIER_NAME_REQUIRED },
    ]);
    expect(carrierNameProblems(withCarrier(typed, index, { name: "Harbor Line" }))).toEqual([]);
  });

  it("refuses a new unnamed carrier in the save itself, and saves an older unnamed version unchanged", async () => {
    const old = harbor();
    const kept = fakeSql(old);
    expect(
      await insertSettingsVersion(kept, { customerId: CUSTOMER, yaml: settingsYaml(opened(old)), actor: "Ada", requireNewCarrierNames: true }),
    ).toEqual({ ok: true, version: 2 });
    expect(savedConfig(kept)).toEqual(old);

    const draft = addCarrier(opened(old));
    const added = withCarrier(draft, draft.carriers.length - 1, { id: "harbor_line", kind: "ocean_carrier" });
    const refused = fakeSql(old);
    expect(
      await insertSettingsVersion(refused, { customerId: CUSTOMER, yaml: settingsYaml(added), actor: "Ada", requireNewCarrierNames: true }),
    ).toEqual({ ok: false, problems: [{ path: "party_names.harbor_line", message: CARRIER_NAME_REQUIRED }] });
    expect(refused.inserts).toEqual([]);
  });

  it("leaves the carrier arrays byte for byte unchanged when a save only adds names, and shows names in the YAML view", async () => {
    const old = harbor();
    const draft = opened(old);
    const withNames: SettingsDraft = {
      ...draft,
      carriers: draft.carriers.map((carrier) => ({ ...carrier, name: NAMES[carrier.id as keyof typeof NAMES] ?? "" })),
    };
    const yaml = settingsYaml(withNames);
    expect(yaml).toContain("party_names:\n  sample_line: Sample Line Logistics\n  northbay_line: Northbay Line\n");
    const sql = fakeSql(old);
    expect(await insertSettingsVersion(sql, { customerId: CUSTOMER, yaml, actor: "Ada", requireNewCarrierNames: true })).toEqual({
      ok: true,
      version: 2,
    });
    const stored = JSON.parse(String(sql.inserts[0]?.[2])) as Record<string, Record<string, unknown>>;
    expect(JSON.stringify(stored.billing_parties)).toBe(JSON.stringify(old.billing_parties));
    expect(JSON.stringify(stored.authorization?.covers)).toBe(JSON.stringify(old.authorization?.covers));
    expect(stored.party_names).toEqual(NAMES);
    expect({ ...savedConfig(sql), party_names: undefined }).toEqual({ ...old, party_names: undefined });
  });
});

describe("carrier list order", () => {
  it("keeps covers, pursue and do_not_pursue byte for byte when a save only adds names, even when pursue is ordered differently from covers", async () => {
    const base = harbor();
    const old = customerConfigSchema.parse({
      ...base,
      authorization: { ...base.authorization, covers: ["sample_line", "cobalt_line", "northbay_line"] },
      billing_parties: { pursue: ["cobalt_line", "sample_line"], do_not_pursue: ["northbay_line"] },
    });
    const draft = opened(old);
    const withNames: SettingsDraft = {
      ...draft,
      carriers: draft.carriers.map((carrier) => ({ ...carrier, name: NAMES[carrier.id as keyof typeof NAMES] ?? "" })),
    };
    const sql = fakeSql(old);
    expect(
      await insertSettingsVersion(sql, { customerId: CUSTOMER, yaml: settingsYaml(withNames), actor: "Ada", requireNewCarrierNames: true }),
    ).toEqual({ ok: true, version: 2 });
    const stored = JSON.parse(String(sql.inserts[0]?.[2])) as CustomerConfig;
    expect(JSON.stringify(stored.authorization?.covers)).toBe('["sample_line","cobalt_line","northbay_line"]');
    expect(JSON.stringify(stored.billing_parties)).toBe('{"pursue":["cobalt_line","sample_line"],"do_not_pursue":["northbay_line"]}');
    expect(JSON.stringify(stored.billing_parties)).toBe(JSON.stringify(old.billing_parties));
    expect(JSON.stringify(stored.authorization?.covers)).toBe(JSON.stringify(old.authorization?.covers));
  });

  it("keeps the saved order for carriers still listed and puts a new carrier or a changed stance at the end", () => {
    const base = harbor();
    const old = customerConfigSchema.parse({
      ...base,
      authorization: { ...base.authorization, covers: ["sample_line", "cobalt_line", "northbay_line"] },
      billing_parties: { pursue: ["cobalt_line", "sample_line"], do_not_pursue: ["northbay_line"] },
    });
    const draft = addCarrier(opened(old));
    const last = draft.carriers.length - 1;
    const changed = withCarrier(
      withCarrier(draft, last, { id: "harbor_line", kind: "ocean_carrier", name: "Harbor Line" }),
      draft.carriers.findIndex((carrier) => carrier.id === "northbay_line"),
      { stance: "pursue" },
    );
    const saved = parseCustomerConfig(settingsYaml(changed), "settings");
    expect(saved.authorization?.covers).toEqual(["sample_line", "cobalt_line", "northbay_line", "harbor_line"]);
    expect(saved.billing_parties.pursue).toEqual(["cobalt_line", "sample_line", "northbay_line", "harbor_line"]);
    expect(saved.billing_parties.do_not_pursue).toEqual([]);
  });
});

describe("the settings form", () => {
  it("shows a Name field next to each carrier id, Name not set for a saved carrier without one, and Required for a new one", () => {
    const config = named();
    const html = renderToStaticMarkup(
      createElement(SettingsForm, { customerId: CUSTOMER, configId: config.id, displayName: config.name, config }),
    );
    expect(html).toContain(">Name</label><input");
    expect(html).toContain('value="Sample Line Logistics"');
    expect(html).toContain('value="Northbay Line"');
    expect(html).toContain(">Carrier ID</label>");
    // cobalt_line is saved with no name.
    expect(html.match(/Name not set/g)).toHaveLength(1);
    expect(html.indexOf("Name not set")).toBeLessThan(html.indexOf('value="cobalt_line"'));
  });
});

describe("carrier names on staff screens", () => {
  let previousDatabase: string | undefined;

  beforeEach(() => {
    previousDatabase = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    process.env.DD_SESSION_SECRET = SECRET;
    setLog(() => undefined);
    const token = encodeSession({ name: "Ada", sub: "sub-ada", exp: Math.floor(Date.now() / 1000) + 3600, mfa: true }, SECRET);
    setCookieReader(async () => token);
  });

  afterEach(() => {
    if (previousDatabase === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabase;
    delete process.env.DD_SESSION_SECRET;
    setCookieReader(async () => undefined);
  });

  it("settings view: name, id underneath, and the carrier's invoice count", () => {
    const config = named();
    const customer = {
      id: CUSTOMER,
      displayName: "Harbor Home Goods",
      configId: config.id,
      kind: "customer" as const,
      fromSample: false,
      versions: [{ version: 2, createdBy: "Ada", createdAt: "2026-12-04T15:00:00.000Z", config }],
    };
    const terms = termCards(termDraftsFromCatalog(catalogFromConfig(config)));
    const cards = settingsCards(customer, terms, new Map([["sample_line", 8]]));
    const html = markup(renderToStaticMarkup(createElement(SettingsView, { cards, configId: config.id, config, editable: true })));
    expect(html).toContain(
      '<span class="carrierLabel"><span class="carrierName">Sample Line Logistics</span><span class="carrierSub">sample_line</span></span><span class="sub">Kind not set · 8 invoices</span>',
    );
    expect(html).toContain(
      '<span class="carrierLabel"><span class="carrierId">cobalt_line</span></span><span class="sub">Name not set · Kind not set · 0 invoices</span>',
    );
    expect(html).toContain(
      '<span class="carrierLabel"><span class="carrierName">Northbay Line</span><span class="carrierSub">northbay_line</span></span><span class="sub">Kind not set · 0 invoices</span>',
    );
    // Contract terms name their carrier the same way.
    expect(html).toContain(
      '<dt>Carrier</dt><dd><span class="carrierLabel"><span class="carrierName">Sample Line Logistics</span><span class="carrierSub">sample_line</span></span></dd>',
    );
  });

  it("review screen: the Carrier dropdown shows the name first and the id second, and the id alone without a name", () => {
    const options = partyOptions(named());
    expect(options.map(partyText)).toEqual([
      "Sample Line Logistics · sample_line",
      "cobalt_line",
      "Northbay Line · northbay_line (do not pursue)",
    ]);
    const open = markup(renderToStaticMarkup(createElement(ReviewScreen, screen({ approved: false, partyOptions: options }))));
    expect(open).toContain('<option value="sample_line" selected="">Sample Line Logistics · sample_line</option>');
    expect(open).toContain('<option value="cobalt_line">cobalt_line</option>');
    expect(open).toContain('<option value="northbay_line">Northbay Line · northbay_line (do not pursue)</option>');
    // Once approved with no other carrier to choose, the carrier is shown through the label.
    const approved = markup(
      renderToStaticMarkup(createElement(ReviewScreen, screen({ approved: true, partyOptions: [], chosenPartyId: "sample_line" }))),
    );
    expect(approved).toContain('<span class="carrierLabel"><span class="carrierId">sample_line</span></span>');
  });

  it("customer page: an approved row shows its carrier's name and id", () => {
    const html = markup(
      renderToStaticMarkup(
        createElement(FindingsTable, {
          customerId: CUSTOMER,
          board: board([
            row("invoice-1", { id: "sample_line", name: "Sample Line Logistics" }),
            row("invoice-2", { id: "cobalt_line", name: null }),
          ]),
        }),
      ),
    );
    expect(html).toContain(
      'Carrier <span class="carrierLabel"><span class="carrierName">Sample Line Logistics</span><span class="carrierSub">sample_line</span></span>',
    );
    expect(html).toContain('Carrier <span class="carrierLabel"><span class="carrierId">cobalt_line</span></span>');
  });

  it("finding page: labels the invoice's current approved carrier, with its name and id", async () => {
    found.detail = finding({ id: "sample_line", name: "Sample Line Logistics" });
    const html = markup(
      renderToStaticMarkup(await FindingDetailPage({ params: Promise.resolve({ customerId: CUSTOMER, findingId: "finding-1" }) })),
    );
    expect(html).toContain(
      'Current invoice carrier <span class="carrierLabel"><span class="carrierName">Sample Line Logistics</span><span class="carrierSub">sample_line</span></span>',
    );
    found.detail = finding(null);
    const none = renderToStaticMarkup(await FindingDetailPage({ params: Promise.resolve({ customerId: CUSTOMER, findingId: "finding-1" }) }));
    expect(none).not.toContain("approved-carrier");
  });

  describe("finding page in the design, and the sent-carrier warning on the review screen", () => {
    it("finding page renders with settings: the frame, the carrier, the side panels and the page viewer", async () => {
      found.detail = {
        ...finding({ id: "sample_line", name: "Sample Line Logistics" }),
        inputs: [{ label: "Invoice date", detail: "2026-02-20 · page 1", value: "2026-02-20", confirmed: true }],
      };
      const html = markup(renderToStaticMarkup(await FindingDetailPage({ params: Promise.resolve({ customerId: CUSTOMER, findingId: "finding-1" }) })));
      expect(html).toContain('class="tm-staff');
      expect(html).toContain("Late invoice");
      expect(html).toContain("100.00 USD in dispute");
      for (const title of ["Why", "Math", "Rule", "Inputs a person confirmed"]) expect(html).toContain(`<h2>${title}</h2>`);
      expect(html).toContain("· settings v1");
      expect(html).toContain('<span class="pill pillGood">Confirmed</span>');
      expect(html).toContain('aria-label="Invoice page"');
      expect(html).toContain("Page 1 of 1");
    });

    it("finding page renders without settings: no settings version and no carrier, and still the same frame", async () => {
      found.detail = { ...finding(null), settingsVersion: null };
      const html = markup(renderToStaticMarkup(await FindingDetailPage({ params: Promise.resolve({ customerId: CUSTOMER, findingId: "finding-1" }) })));
      expect(html).toContain("· no settings version");
      expect(html).not.toContain("Current invoice carrier");
      expect(html).toContain("No inputs on this finding.");
      expect(html).toContain('aria-label="Invoice page"');
    });

    it("finding header after recovery: recovered in full, recovered in part, and in dispute before any money", async () => {
      const entry = (id: string, amount: string) => ({
        id,
        kind: "refund_confirmed",
        amount,
        currency: "USD",
        proofRef: "R1",
        reason: null,
        byName: "Ada",
        at: "2026-12-05T15:00:00Z",
        reversesId: null,
        left: amount,
      });
      const view = (status: string, ledger: ReturnType<typeof entry>[]): FindingDetail["authorization"] => ({
        state: "current",
        status,
        message: "",
        authorized: { amount: "750.00", currency: "USD", byName: "Ada", at: "2026-12-05T14:00:00Z" },
        latestAmount: null,
        latestRunId: null,
        sentIsCurrent: true,
        sends: [],
        replies: [],
        reply: { outcome: "accepted", ref: "Reply 9", agreedAmount: "750.00", agreedCurrency: "USD", sendId: null, byName: "Ada", at: "2026-12-05T14:30:00Z" },
        ledger,
      });
      const render = async (authorization: FindingDetail["authorization"]) => {
        found.detail = { ...finding(null), amount: "750.00", timeLimit: "open", partyKind: "carrier", findingStatusId: "status-1", authorization };
        return markup(renderToStaticMarkup(await FindingDetailPage({ params: Promise.resolve({ customerId: CUSTOMER, findingId: "finding-1" }) })));
      };
      const full = await render(view("realized", [entry("e1", "750.00")]));
      expect(full).toContain('<span class="pill pillGood">750.00 USD recovered</span>');
      expect(full).not.toContain("in dispute</span>");
      expect(full).toContain('<span class="limits">Realized</span>');
      expect(full).not.toContain('<span class="limits">Open');
      const part = await render(view("realized", [entry("e1", "500.00")]));
      expect(part).toContain('<span class="pill pillGood">500.00 of 750.00 USD recovered</span>');
      const before = await render(view("disputed", []));
      expect(before).toContain("750.00 USD in dispute</span>");
      expect(before).not.toContain("recovered</span>");
    });

    it("warns on the Carrier dropdown only when a finding on the invoice was already sent, by name or by id", () => {
      const options = partyOptions(named());
      const warning = "Changing the carrier means sending it again.";
      for (const approved of [false, true]) {
        const none = renderToStaticMarkup(createElement(ReviewScreen, screen({ approved, partyOptions: options })));
        expect(none).not.toContain(warning);
        const byName = renderToStaticMarkup(
          createElement(ReviewScreen, { ...screen({ approved, partyOptions: options }), sentTo: { id: "sample_line", name: "Sample Line Logistics" } }),
        );
        expect(byName).toContain(`A dispute was already sent to Sample Line Logistics. ${warning}`);
        // The dropdown stays usable: the warning does not block the change.
        expect(byName).toMatch(/<select[^>]*id="review-carrier"(?![^>]*disabled)/);
        const byId = renderToStaticMarkup(
          createElement(ReviewScreen, { ...screen({ approved, partyOptions: options }), sentTo: { id: "cobalt_line", name: null } }),
        );
        expect(byId).toContain(`A dispute was already sent to cobalt_line. ${warning}`);
      }
    });
  });
});

/** The form as it opens: the config plus its contract terms from the catalog. */
function opened(config: CustomerConfig): SettingsDraft {
  const terms = termDraftsFromCatalog(catalogFromConfig(config)).map((term) => ({ ...term, openedVersionId: "" }));
  return { ...draftFromConfig(config), terms, contractTermsPresent: terms.length > 0 };
}

function withCarrier(draft: SettingsDraft, index: number, patch: Partial<SettingsDraft["carriers"][number]>): SettingsDraft {
  return { ...draft, carriers: draft.carriers.map((carrier, at) => (at === index ? { ...carrier, ...patch } : carrier)) };
}

function savedConfig(sql: { inserts: readonly unknown[][] }): CustomerConfig {
  const values = sql.inserts[0];
  if (values === undefined) throw new Error("no insert");
  return customerConfigSchema.parse(JSON.parse(String(values[2])));
}

function fakeSql(current: CustomerConfig): SettingsSql & { inserts: unknown[][] } {
  const inserts: unknown[][] = [];
  return {
    inserts,
    async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<{ rows: T[] }> {
      const row = (value: unknown): T => value as unknown as T;
      if (text.includes('FROM "Customer"')) return { rows: [row({ config_id: "harbor_home" })] };
      if (text.includes('FROM "Biller"')) {
        return { rows: [row({ id: "00000000-0000-4000-8000-0000000000b1", party_id: "sample_line", kind: "ocean_carrier" })] };
      }
      if (text.includes("RETURNING")) return { rows: [row({ id: "00000000-0000-4000-8000-0000000000c1" })] };
      if (text.includes("SELECT version, config")) return { rows: [row({ version: 1, config: current })] };
      if (text.includes("MAX(version)")) return { rows: [row({ version: 1 })] };
      if (text.includes('INSERT INTO "CustomerConfigVersion"')) {
        inserts.push([...(values ?? [])]);
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
}

function screen(patch: {
  approved: boolean;
  partyOptions: ReturnType<typeof partyOptions>;
  chosenPartyId?: string;
}): Parameters<typeof ReviewScreen>[0] {
  return {
    invoiceId: "invoice-1",
    customerId: CUSTOMER,
    customer: "Harbor",
    invoiceNumber: "SYN-1006",
    billingParty: "Sample",
    pageCount: 1,
    invoiceDate: "2026-02-20",
    total: "100.00",
    currency: "USD",
    position: patch.approved ? "Approved" : "Waiting",
    elements: [],
    model: emptyScreenModel(),
    signInAgain: null,
    approved: patch.approved,
    partyOptions: patch.partyOptions,
    chosenPartyId: patch.chosenPartyId ?? "sample_line",
    canBackfill: false,
    partyNote: null,
    rereadNote: null,
    settingsVersion: 2,
    approvedNote: null,
    reissue: { candidates: [], currentOriginalId: null, currentOriginalNumber: null, replacedByNumber: null },
  };
}

function board(rows: FindingsTableRow[]): FindingsBoard {
  return { ranAt: "", settingsVersion: 1, day0Total: null, day1Total: null, approved: rows.length, waiting: 0, rows };
}

function row(invoiceId: string, party: ApprovedCarrier | null): FindingsTableRow {
  const slice: FindingsTableRow["day1"] = {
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
    invoiceId,
    number: `SYN-${invoiceId}`,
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
    party,
    partyNote: null,
    replacesNumber: null,
    replacedByNumber: null,
    day0: slice,
    day1: slice,
  };
}

function finding(party: ApprovedCarrier | null): FindingDetail {
  return {
    id: "finding-1",
    customerName: "Harbor",
    invoiceId: "invoice-1",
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
    party,
  };
}
