import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { features, type Feature } from "../../features";
import { availabilityProblems } from "../release";
import { homeMedia } from "../seo";
import { initialPortal, openingRecord, portalReducer, rootOf, searchMatches, waitingByDue, type PortalAction, type PortalState } from "./portal-state";
import { Portal, Upload, Detail } from "./portal-views";
import { feePercent, split, usdFromCents } from "./PriceSlider";
import { byStatus, containerData, containerIds, emailParagraphs, invoice, invoices, sampleCsv, statuses, summary, usd } from "./sample-data";

vi.mock("next/head", () => ({ default: ({ children }: { children: ReactNode }) => createElement("head-tags", null, children) }));
vi.mock("next/image", () => ({ default: ({ src, alt }: { src: string; alt: string }) => createElement("img", { src, alt }) }));

const here = path.dirname(fileURLToPath(import.meta.url));
const none: ReadonlySet<string> = new Set();
const both = new Set(["NH-1202", "ST-3924"]);
const play = (actions: PortalAction[], from: PortalState = initialPortal) => actions.reduce(portalReducer, from);
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replaceAll("&amp;", "&").replaceAll("&#x27;", "’").replace(/\s+/g, " ");

async function renderHome(env: Record<string, string> = {}): Promise<string> {
  vi.stubEnv("PORTAL_URL", "https://portal.example.com");
  vi.stubEnv("BOOK_CALL_URL", "mailto:hello@example.com");
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const page = (await import("../pages/index")) as { default: () => ReactNode; config?: unknown };
  const markup = renderToStaticMarkup(createElement(page.default));
  vi.unstubAllEnvs();
  return markup;
}

describe("sample data", () => {
  it("carries the design's nine invoices and six containers unchanged", () => {
    expect(invoices.map((item) => [item.id, item.name, item.container, item.kind, item.rate, item.dates.length, item.billed, item.checked, item.flagged])).toEqual([
      ["NH-1202", "Norhaven Line", "TSTU3001009", "Carrier", 250, 6, 1500, 500, 1000],
      ["NH-1201", "Norhaven Line", "TSTU3001009", "Carrier", 250, 2, 500, 500, 0],
      ["T-40912", "Newark terminal", "TSTU3001009", "Terminal", 150, 2, 300, 300, 0],
      ["RT-7731", "Local trucker", "TSTU3001009", "Trucker", 0, 0, 855, null, null],
      ["CB-2207", "Cobalt Line", "CBLU4410027", "Carrier", 150, 4, 600, 0, 600],
      ["CB-3091", "Cobalt Line", "NBYU2209416", "Carrier", 400, 6, 3000, 2400, 600],
      ["AF-6188", "Ashford Line", "MERU3301827", "Carrier", 300, 3, 900, 900, 0],
      ["ST-3924", "Stonebridge Line", "ORCU1273612", "Carrier", 380, 6, 2280, 380, 1900],
      ["AF-0195", "Ashford Line", "EWLU1426023", "Carrier", 320, 2, 640, 640, 0],
    ]);
    expect(containerIds).toEqual(["TSTU3001009", "CBLU4410027", "NBYU2209416", "MERU3301827", "ORCU1273612", "EWLU1426023"]);
    expect(invoices.map((item) => [item.issued, item.due, item.refunded, item.dates[0], item.dates.at(-1)])).toEqual([
      ["Dec 14", "Jan 13", undefined, "Dec 6", "Dec 11"], ["Dec 13", undefined, undefined, "Dec 10", "Dec 11"], [undefined, undefined, undefined, "Dec 8", "Dec 9"],
      [undefined, undefined, undefined, undefined, undefined], ["Dec 12", undefined, undefined, "Oct 29", "Nov 1"], [undefined, undefined, "Dec 22", "Dec 1", "Dec 6"],
      [undefined, undefined, undefined, "Dec 2", "Dec 4"], [undefined, "Jan 3", undefined, "Nov 26", "Dec 1"], [undefined, undefined, undefined, "Nov 25", "Nov 26"],
    ]);
  });

  it("computes the totals from days and rates", () => {
    expect(summary(none)).toEqual({ billed: 10575, flagged: 4100, waiting: 2900, sent: 600, paid: 600 });
    expect(usd(summary(none).billed)).toBe("$10,575");
    // Each computed amount is days times rate, or the printed total where the invoice prints one.
    for (const item of invoices) {
      if (item.checked === null) continue;
      expect(item.checked, item.id).toBe(item.lines.filter((line) => !line.issue).length * item.rate);
      expect(item.flagged, item.id).toBe(item.billed - item.checked);
      expect(item.checked, item.id).toBeLessThanOrEqual(item.billed);
    }
  });

  it("moves both approvals to With carriers and leaves the rest alone", () => {
    expect(summary(new Set(["NH-1202"]))).toEqual({ billed: 10575, flagged: 4100, waiting: 1900, sent: 1600, paid: 600 });
    expect(summary(both)).toEqual({ billed: 10575, flagged: 4100, waiting: 0, sent: 3500, paid: 600 });
    expect(byStatus("waiting", both)).toEqual([]);
  });

  it("totals the first container, with the unaudited trucker bill at its billed amount", () => {
    const record = containerData("TSTU3001009");
    expect([record.billed, record.should, record.flagged]).toEqual([3155, 2155, 1000]);
    expect(record.files.map((item) => item.id)).toEqual(["NH-1201", "NH-1202", "T-40912", "RT-7731"]);
    expect(record.primary.id).toBe("NH-1202");
    expect(statuses.pending).toBe("Not audited");
  });

  it("writes all four emails with the same opening and sign-off", () => {
    const withEmail = invoices.filter((item) => item.email);
    expect(withEmail.map((item) => item.id)).toEqual(["NH-1202", "CB-2207", "CB-3091", "ST-3924"]);
    for (const item of withEmail) {
      const paragraphs = emailParagraphs(item);
      expect(paragraphs[0]).toBe(`We are writing on behalf of Harbor Home Goods about invoice ${item.id}, for container ${item.container}.`);
      expect(paragraphs.at(-1)).toBe("Tidemark, on behalf of Harbor Home Goods");
      expect(paragraphs.join(" ")).not.toMatch(/Please review invoice|Hello |Thank you|Tidemark LLC/);
    }
    expect(emailParagraphs(invoice("CB-2207"))[1]).toBe("It covers October 29 through November 1 at $150 per day. The invoice was issued December 12, 41 days after the last charge. This is beyond the 30-day billing limit. Please waive all four days, a total of $600.");
    expect(emailParagraphs(invoice("CB-3091"))[1]).toBe("Six days at $400 per day add up to $2,400. The total billed was $3,000. Please refund the $600 difference.");
    expect(emailParagraphs(invoice("AF-6188"))).toEqual([]);
  });

  it("builds the CSV from the same records", () => {
    const rows = sampleCsv(both).split("\r\n");
    expect(rows).toHaveLength(10);
    expect(rows[1]).toBe("Norhaven Line,NH-1202,TSTU3001009,With the carrier,1500,1000");
    expect(rows[4]).toBe("Local trucker,RT-7731,TSTU3001009,Not audited,855,");
  });
});

describe("portal state", () => {
  it("starts on the first container, with nothing approved", () => {
    expect(initialPortal).toMatchObject({ path: openingRecord, previous: [], search: "", preview: true });
    expect(initialPortal.approved.size).toBe(0);
  });

  it("approves only the dispute on screen, only once, and announces it", () => {
    expect(play([{ type: "approve", id: "NH-1202" }]).approved.size).toBe(0); // not on that page
    const one = play([{ type: "go", path: "detail/NH-1202" }, { type: "approve", id: "NH-1202" }]);
    expect([...one.approved]).toEqual(["NH-1202"]);
    expect(one).toMatchObject({ path: "overview", previous: [], message: "Norhaven Line approved. $1,000 moved to With carriers." });
    const two = play([{ type: "go", path: "detail/ST-3924" }, { type: "approve", id: "ST-3924" }], one);
    expect(two.message).toBe("Stonebridge Line approved. $1,900 moved to With carriers. You are all caught up.");
    expect(summary(two.approved).sent).toBe(3500);
    // A bill that is not waiting cannot be approved.
    for (const id of ["CB-2207", "CB-3091", "AF-6188", "NH-1202"]) {
      expect(play([{ type: "go", path: `detail/${id}` }, { type: "approve", id }], two).approved.size, id).toBe(2);
    }
  });

  it("resets to the first view", () => {
    const state = play([{ type: "go", path: "detail/NH-1202" }, { type: "approve", id: "NH-1202" }, { type: "page", page: "reports" }, { type: "reset" }]);
    expect(state).toMatchObject({ path: openingRecord, previous: [], preview: true, search: "", message: "Sample restored. Container TSTU3001009." });
    expect(state.approved.size).toBe(0);
  });

  it("remembers the way back, and a top-level page starts over", () => {
    const state = play([{ type: "page", page: "invoices" }, { type: "go", path: "detail/CB-2207" }, { type: "go", path: "container/CBLU4410027" }]);
    expect(state.previous).toEqual(["invoices", "detail/CB-2207"]);
    expect(play([{ type: "back" }], state)).toMatchObject({ path: "detail/CB-2207", previous: ["invoices"] });
    expect(play([{ type: "back" }, { type: "back" }, { type: "back" }], state)).toMatchObject({ path: openingRecord, previous: [] });
    expect(play([{ type: "page", page: "overview" }], state).previous).toEqual([]);
    expect(play([{ type: "tab", tab: "evidence" }], state)).toMatchObject({ path: "container/CBLU4410027/evidence", previous: ["invoices", "detail/CB-2207"] });
  });

  it("highlights the right page for every view", () => {
    expect(["overview", "container/TSTU3001009", "detail/NH-1202", "detail/NH-1201", "search", "upload"].map(rootOf)).toEqual(["overview", "containers", "disputes", "invoices", "invoices", "upload"]);
  });

  it("searches invoices, containers, carriers and statuses, and returns from a search", () => {
    expect(searchMatches("Newark terminal", none).map((item) => item.id)).toEqual(["T-40912"]);
    expect(searchMatches("tstu 3001009", none)).toHaveLength(4);
    expect(searchMatches("money back", none).map((item) => item.id)).toEqual(["CB-3091"]);
    const found = play([{ type: "page", page: "disputes" }, { type: "openSearch" }, { type: "search", value: "cobalt" }]);
    expect(found).toMatchObject({ path: "search", previous: ["disputes"], message: "2 matching invoices", searchOpen: true });
    const opened = play([{ type: "go", path: "detail/CB-2207" }], found);
    expect(opened.search).toBe("cobalt");
    expect(play([{ type: "closeSearch" }], opened)).toMatchObject({ path: "disputes", search: "", searchOpen: false, previous: [] });
    expect(play([{ type: "search", value: "" }], found)).toMatchObject({ path: "disputes", search: "" });
  });

  it("lists what needs an OK by send-by date", () => {
    expect(waitingByDue(none).map((item) => [item.id, item.due])).toEqual([["ST-3924", "Jan 3"], ["NH-1202", "Jan 13"]]);
  });
});

describe("pricing slider", () => {
  it("splits a whole-dollar amount in whole cents", () => {
    expect(feePercent).toBe(25);
    expect(split(1000)).toEqual({ keep: 75000, fee: 25000 });
    expect([usdFromCents(75000), usdFromCents(25000)]).toEqual(["$750", "$250"]);
    expect(split(50)).toEqual({ keep: 3750, fee: 1250 });
    expect([usdFromCents(3750), usdFromCents(1250)]).toEqual(["$37.50", "$12.50"]);
    expect(split(0)).toEqual({ keep: 0, fee: 0 });
    for (let amount = 0; amount <= 10000; amount += 50) {
      const { keep, fee } = split(amount);
      expect(Number.isInteger(keep) && Number.isInteger(fee) && keep + fee === amount * 100, String(amount)).toBe(true);
    }
    expect(usdFromCents(1000000)).toBe("$10,000");
  });
});

describe("home page HTML, before any script runs", () => {
  afterEach(() => {
    for (const [id, entry] of Object.entries(features) as [string, Feature][]) entry.on = shipped[id] ?? false;
  });
  // Off here whatever features.ts ships, so turning it on needs no change to these tests.
  (features.sampleAudit as Feature).on = false;
  const shipped = Object.fromEntries(Object.entries(features).map(([id, entry]: [string, Feature]) => [id, entry.on]));

  it("holds the headline, the copy and the first view of the sample portal", async () => {
    const page = text(await renderHome());
    expect(page).toContain("Pay what you owe. Not a dollar more.");
    expect(page).toContain("We check demurrage and detention invoices for U.S. importers.");
    expect(page).toContain("No upfront fees. You keep 75% of what we recover or stop.");
    expect(page).toMatch(/TSTU3001009 December · 3 companies billed this container\. \$1,000 of \$3,155 may not be owed\./);
    expect(page).toMatch(/Billed \$3,155 Should be \$2,155 May not owe \$1,000/);
    expect(page).toContain("Trucker invoice · not audited");
    expect(page).toContain("“Should be” includes the $855 trucker invoice at its billed amount.");
    expect(page).not.toMatch(/not audited yet|until we audit/i);
    expect(page).toContain("Where did the $1,000 come from?");
    expect(page).toContain("That brings the bill from $1,500 to $500.");
    expect(page).toMatch(/Recovered or stopped \$1,000 .*You keep \$750 Tidemark’s fee \$250/);
    expect(page).toContain("You keep 75% of what we recover or stop.");
    expect(page).toContain("Our fee is 25% of what we recover or stop.");
  });

  it("is the one page that runs script, and keeps the video out of the first load", async () => {
    const page = (await import("../pages/index")) as { config?: unknown };
    expect(page.config).toBeUndefined();
    const markup = await renderHome();
    const videos = markup.match(/<video[^>]*>/g) ?? [];
    expect(videos).toHaveLength(2);
    for (const tag of videos) {
      expect(tag).toContain('preload="none"');
      expect(tag).not.toMatch(/\ssrc=|autoplay|poster=/i);
    }
    expect(markup).not.toMatch(/drone|Full portal preview|Portal preview|concept\.html|data-film/i);
    expect(markup).toMatch(/<button type="button" class="[^"]*voyageToggle[^"]*" aria-label="Play animation"[^>]*hidden=""/);
  });

  it("opens Protect with a disclosure, not a button, and passes the release check", async () => {
    expect(features.protect.on).toBe(false);
    const markup = await renderHome();
    const block = /<details[^>]*data-feature="protect"[^>]*>[\s\S]*?<\/details>/.exec(markup)?.[0] ?? "";
    expect(block).toMatch(/<summary><span>Protect<span[^>]*data-coming-soon[^>]*>Coming soon<\/span><\/span>/);
    expect(block).not.toMatch(/<(button|form|input|select|textarea)[\s>]/);
    expect([...block.matchAll(/href="([^"]*)"/g)].map((match) => match[1])).toEqual(["/protect"]);
    expect(markup.match(/<details class="[^"]*offer[^"]*" name="services"/g)).toHaveLength(3);
    expect(markup.match(/<details class="[^"]*offer[^"]*" name="services" open=""/g)).toHaveLength(1);
    expect(availabilityProblems([{ route: "/", html: markup }], features, "mailto:hello@example.com")).toEqual([]);
    // The check still bites on this page: a button in the Protect row fails it.
    const broken = markup.replace(block, block.replace("<summary>", "<summary><button>Open</button>"));
    expect(availabilityProblems([{ route: "/", html: broken }], features, "mailto:hello@example.com")).toEqual(["/: protect has a form or button, so it looks available."]);
  });

  it("sends every sample audit link through sampleAuditLink, the one inside the portal too", async () => {
    const upload = (href: string) => renderToStaticMarkup(createElement(Portal.Provider, { value: { approved: none, dispatch: () => {}, sampleAuditHref: href } }, createElement(Upload)));
    const off = await renderHome();
    expect(off.match(/href="\/sample-audit"/g)).toHaveLength(4); // header button, Menu, hero, closing
    expect(upload("/sample-audit")).toMatch(/<a href="\/sample-audit" class="[^"]*mainBtn[^"]*">Get a free sample audit<\/a>/);
    (features.sampleAudit as Feature).on = true;
    const on = await renderHome({ PORTAL_URL: "https://portal.example.com/" });
    expect(on.match(/href="https:\/\/portal\.example\.com\/sample-audit"/g)).toHaveLength(4);
    expect(on).not.toContain('href="/sample-audit"');
  });

  it("shows the approve button only while a dispute waits", () => {
    const detail = (id: string, approved: ReadonlySet<string>) => renderToStaticMarkup(createElement(Portal.Provider, { value: { approved, dispatch: () => {}, sampleAuditHref: "/sample-audit" } }, createElement(Detail, { id })));
    expect(detail("NH-1202", none)).toContain("Approve this dispute");
    expect(detail("NH-1202", none)).toContain("Sample only. No email will be sent.");
    expect(detail("NH-1202", both)).not.toContain("Approve this dispute");
    expect(detail("CB-2207", none)).not.toContain("Approve this dispute");
    expect(text(detail("CB-3091", none))).toContain("We are writing on behalf of Harbor Home Goods about invoice CB-3091, for container NBYU2209416. Six days at $400 per day");
  });
});

describe("home page source", () => {
  const files = readdirSync(here).filter((file) => /\.(ts|tsx|css)$/.test(file) && !file.endsWith(".test.ts"));
  const source = (file: string) => readFileSync(path.join(here, file), "utf8");

  it("never calls out, sends mail or stores anything", () => {
    for (const file of files) {
      expect(source(file), file).not.toMatch(/\bfetch\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource|localStorage|sessionStorage|indexedDB|document\.cookie|mailto:|<form|action=/);
    }
  });

  it("has no hardcoded site or portal address", () => {
    for (const file of [...files, "../pages/index.tsx"]) expect(source(file), file).not.toMatch(/tidemarkaudit\.com|https?:\/\//);
  });

  it("commits every media file the page names, and nothing from the Drone film", () => {
    const folder = path.join(here, "../../public", homeMedia);
    const committed = readdirSync(folder).sort();
    expect(committed).toEqual(["dawn.svg", "harbor.webp", "quay.webp", "underway-small.mp4", "underway-small.webp", "underway-water-small.mp4", "underway-water.mp4", "underway.mp4", "underway.webp"]);
    const named = new Set<string>();
    for (const file of files) for (const match of source(file).matchAll(/(?:\/home\/v7|\$\{media\})\/([\w-]+(?:\$\{size\})?\.\w+)/g)) named.add(match[1] ?? "");
    const expanded = [...named].flatMap((name) => (name.includes("${size}") ? [name.replace("${size}", ""), name.replace("${size}", "-small")] : [name])).sort();
    expect([...new Set(expanded)]).toEqual(committed);
  });

  it("keeps the Lucide license beside the icons", () => {
    expect(readFileSync(path.join(here, "LUCIDE-LICENSE.txt"), "utf8")).toMatch(/ISC License[\s\S]*Lucide/);
  });
});
