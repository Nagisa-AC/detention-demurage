// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { features, type Feature } from "../features";
import { currentStage, stageMotion, stepPortion } from "./how/walk";
import { split } from "./home/PriceSlider";
import { invoice } from "./home/sample-data";
import { deletionPolicy } from "./inner/deletion";
import { clearInvoices, findings, openFinding } from "./inner/sample-result";
import { canTravel, stepsDone, tripEnd, tripFrame, tripStep } from "./protect/trip";
import { availabilityProblems } from "./release";

vi.mock("next/head", () => ({ default: () => null }));
vi.mock("next/image", () => ({ default: ({ src, alt }: { src: string; alt: string }) => createElement("img", { src, alt }) }));

const here = path.dirname(fileURLToPath(import.meta.url));
const bookCallUrl = "mailto:hello@example.com";
type Page = { default: () => ReactNode };
const load = {
  how: () => import("./pages/how-it-works") as Promise<Page>,
  pricing: () => import("./pages/pricing") as Promise<Page>,
  protect: () => import("./pages/protect") as Promise<Page>,
  result: () => import("./pages/sample-result") as Promise<Page>,
  privacy: () => import("./pages/privacy") as Promise<Page>,
  handling: () => import("./pages/invoice-handling") as Promise<Page>,
  missing: () => import("./pages/404") as Promise<Page>,
};

// Off here whatever features.ts ships, so turning it on needs no change to these tests. site.test.ts covers both.
(features.sampleAudit as Feature).on = false;

let root: Root | null = null;
let reduced = false;
/** Each element's box by id, for the scroll logic. jsdom has no layout. */
let tops: Record<string, number> = {};
const scrolled: string[] = [];

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  vi.stubEnv("PORTAL_URL", "https://portal.example.com");
  vi.stubEnv("BOOK_CALL_URL", bookCallUrl);
  reduced = false;
  tops = {};
  scrolled.length = 0;
  window.matchMedia = ((query: string) => ({ matches: query.includes("reduced-motion:reduce") ? reduced : !reduced, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const top = tops[this.id || (this.hasAttribute("aria-label") ? "trip" : "")] ?? 0;
    return { top, bottom: top + 800, height: 800, width: 1000, left: 0, right: 1000, x: 0, y: top, toJSON: () => ({}) };
  };
  Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this.id); };
  // Run scroll work at once, so a test sees the result of the event it just sent.
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => { run(); return 0; });
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function markup(page: () => Promise<Page>): Promise<string> {
  return renderToStaticMarkup(createElement((await page()).default));
}

async function open(page: () => Promise<Page>): Promise<void> {
  const { default: Component } = await page();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(createElement(Component)));
}

const one = <T extends HTMLElement = HTMLElement>(selector: string) => {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error(`No ${selector}`);
  return found;
};
const named = (tag: string, text: string) => {
  const found = [...document.querySelectorAll<HTMLElement>(tag)].find((element) => element.textContent === text);
  if (!found) throw new Error(`No ${tag} "${text}"`);
  return found;
};
/** The text a reader can see: nothing inside a `hidden` element. */
const visible = (element: Element): string => (element.hasAttribute("hidden") ? "" : [...element.childNodes].map((node) => (node instanceof Element ? visible(node) : (node.textContent ?? ""))).join(""));
const click = (element: HTMLElement) => act(() => element.click());

describe("How it works", () => {
  const ids = ["send", "check", "approve-email", "reply", "fee-example"];

  it("shows every step, all three answers and the fee before script runs", async () => {
    document.body.innerHTML = await markup(load.how);
    for (const id of ids) expect(visible(one(`#${id}`)), id).not.toBe("");
    const reply = visible(one("#reply"));
    for (const answer of ["A $1,000 credit", "A $1,000 refund", "The carrier says no."]) expect(reply).toContain(answer);
    expect(visible(one("#fee-example"))).toContain("On $1,000, you keep $750 and our fee is $250.");
    expect([...document.querySelectorAll("[data-step]")].map((step) => step.getAttribute("href"))).toEqual(ids.map((id) => `#${id}`));
  });

  it("follows the scroll position through the steps, down and back up", async () => {
    await open(load.how);
    const at = (index: number) => {
      ids.forEach((id, stage) => { tops[id] = (stage - index) * 800; });
      act(() => { window.dispatchEvent(new Event("scroll")); });
      return [...document.querySelectorAll("[data-step]")].map((step) => step.getAttribute("aria-current")).indexOf("step");
    };
    expect([0, 1, 2, 3, 4, 3, 2, 1, 0].map(at)).toEqual([0, 1, 2, 3, 4, 3, 2, 1, 0]);
  });

  it("goes to a step on a click, moving focus to its heading, and leaves modified clicks to the browser", async () => {
    await open(load.how);
    const step = one('[data-step][href="#reply"]');
    click(step);
    expect(scrolled).toEqual(["reply"]);
    expect(document.activeElement).toBe(one("#title3"));
    const modified = new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true });
    // jsdom cannot open tabs, so stop the event after the page has had its say.
    let prevented: boolean | null = null;
    window.addEventListener("click", (event) => { prevented = event.defaultPrevented; event.preventDefault(); }, { once: true });
    act(() => { step.dispatchEvent(modified); });
    expect(prevented).toBe(false);
    expect(scrolled).toEqual(["reply"]);
  });

  it("approves the example, says no email was sent, and only then offers the carrier's answer", async () => {
    await open(load.how);
    const approval = () => visible(one("#approve-email"));
    expect(approval()).toContain("Example only. No email is sent.");
    expect(approval()).not.toContain("See the carrier’s answer");
    click(named("button", "Approve"));
    expect(approval()).toContain("Example approved. No email was sent.");
    expect(approval()).toContain("See the carrier’s answer");
    expect(named("button", "Approved").getAttribute("aria-disabled")).toBe("true");
    click(named("a", "Start again"));
    expect(approval()).toContain("Example only. No email is sent.");
  });

  it("shows the right fee for Credit, Refund and No", async () => {
    await open(load.how);
    const { keep, fee } = split(1000);
    expect([keep, fee]).toEqual([75000, 25000]);
    for (const [name, title] of [["Credit", "A $1,000 credit"], ["Refund", "A $1,000 refund"]] as const) {
      click(named("button", name));
      expect(named("button", name).getAttribute("aria-pressed")).toBe("true");
      expect(visible(one("#reply"))).toContain(title);
      expect(visible(one("#reply"))).not.toContain("The carrier says no.");
      const shown = visible(one("#fee-example"));
      expect(shown).toContain("You keep 75%$750");
      expect(shown).toContain("Our fee · 25%$250");
      expect(shown).not.toContain("$0");
    }
    click(named("button", "No"));
    expect(visible(one("#reply"))).toContain("The carrier says no.");
    const shown = visible(one("#fee-example"));
    expect(shown).toContain("Recovered or stopped$0");
    expect(shown).toContain("Our fee$0");
    expect(shown).not.toMatch(/\$750|\$250|\$1,000/);
  });

  it("works out the stage and motion from positions alone", () => {
    const boxes = [-900, -100, 700].map((top) => ({ top, height: 800 }));
    expect(currentStage(boxes, 100, 900)).toBe(1);
    expect(currentStage([{ top: 700, height: 800 }], 100, 900)).toBe(0);
    expect(stepPortion({ top: 2000, height: 800 }, 100, 900)).toBeCloseTo(0.18);
    expect(stepPortion({ top: -2000, height: 800 }, 100, 900)).toBeCloseTo(1);
    expect(stageMotion({ top: 100, height: 800 }, 100, 900)).toEqual({ lift: -0, solid: 1, marker: 100 });
  });
});

describe("Pricing", () => {
  const amounts = () => ["gross", "keep", "fee"].map((id) => one(`#${id}`).textContent);

  it("moves the amounts with the slider, and Reset goes back to $1,000 and to the slider", async () => {
    await open(load.pricing);
    const range = one<HTMLInputElement>("#estimate");
    expect(amounts()).toEqual(["$1,000", "$750", "$250"]);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(range, "4100");
      range.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(amounts()).toEqual(["$4,100", "$3,075", "$1,025"]);
    click(named("button", "Reset"));
    expect(amounts()).toEqual(["$1,000", "$750", "$250"]);
    expect(document.activeElement).toBe(range);
  });

  it("opens each question under When do I pay?", async () => {
    await open(load.pricing);
    const rows = [...document.querySelectorAll<HTMLDetailsElement>("main details")];
    expect(named("h2", "When do I pay?")).toBeTruthy();
    expect(rows.map((row) => row.querySelector("summary")?.textContent)).toEqual(["What if I have to pay to get my container?", "Who gets the refund or credit?", "What does Recover include?", "Do I pay if the carrier says no?"]);
    for (const row of rows) {
      expect(row.open).toBe(false);
      click(row.querySelector("summary") as HTMLElement);
      expect(row.open).toBe(true);
    }
  });
});

describe("Protect", () => {
  const titles = ["The cheapest charge is the one you never get.", "Ten days. Two alerts. $0 billed.", "Which containers need you?", "Live tracking for every container.", "Off the ship at Port Newark.", "Ready for pickup.", "An email before time runs out.", "Picked up in time.", "The empty is back.", "What’s included", "Monthly, plus a lower recovery fee."];
  /** Scrolls so the trip is at `p`. jsdom's probe has no height, so the trip is 4.15 window heights long. */
  const scrollTo = (p: number) => {
    tops["trip"] = -(p / tripEnd) * Math.round(window.innerHeight * 4.15);
    act(() => { window.dispatchEvent(new Event("scroll")); });
  };
  const scene = () => [...document.querySelectorAll("[data-art] svg, [data-part], [data-part=cords] path")].map((node) => [node.getAttribute("viewBox"), node.getAttribute("transform"), node.getAttribute("d"), node.getAttribute("style")].join("|"));

  it("keeps the design's order", async () => {
    await open(load.protect);
    expect([...document.querySelectorAll("main h1, main h2")].map((heading) => heading.textContent)).toEqual(titles);
  });

  it("stays one Coming soon block whose only links book a call, and the release check still bites", async () => {
    const page = await markup(load.protect);
    const main = /<main[\s\S]*<\/main>/.exec(page)?.[0] ?? "";
    expect(main).toMatch(/^<main[^>]*><div data-feature="protect">/);
    expect(main).not.toMatch(/<(form|button|input|select|textarea)[\s>]/);
    expect([...main.matchAll(/\shref="([^"]*)"/g)].map((match) => match[1])).toEqual([bookCallUrl, bookCallUrl]);
    expect(availabilityProblems([{ route: "/protect", html: page }], features, bookCallUrl)).toEqual([]);
    const broken = page.replace("<b>TSTU3001009</b>", "<button>Track</button>");
    expect(availabilityProblems([{ route: "/protect", html: broken }], features, bookCallUrl)).toEqual(["/protect: protect has a form or button, so it looks available."]);
  });

  it("opens and closes the container rows", async () => {
    await open(load.protect);
    const rows = [...document.querySelectorAll<HTMLDetailsElement>("main details")];
    expect(rows.map((row) => row.open)).toEqual([true, false, false, false, false, false]);
    for (const row of rows) {
      const before = row.open;
      click(row.querySelector("summary") as HTMLElement);
      expect(row.open).toBe(!before);
    }
  });

  it("shows each caption in turn and retraces the same picture on the way back", async () => {
    await open(load.protect);
    const shown = () => [...document.querySelectorAll<HTMLElement>("h2")].filter((heading) => heading.parentElement?.style.opacity === "1").map((heading) => heading.textContent);
    const stops = [0, 0.5, 1, 2, 3, 4, 5, tripEnd];
    const down = stops.map((p) => { scrollTo(p); return { scene: scene(), shown: shown() }; });
    expect(down.map((stop) => stop.shown)).toEqual([3, 3, 4, 5, 6, 7, 8, 8].map((index) => [titles[index]]));
    const up = [...stops].reverse().map((p) => { scrollTo(p); return { scene: scene(), shown: shown() }; }).reverse();
    expect(up).toEqual(down);
  });

  it("stays a still picture with every caption when motion is reduced", async () => {
    reduced = true;
    document.body.innerHTML = await markup(load.protect);
    const still = scene();
    document.body.replaceChildren();
    await open(load.protect);
    scrollTo(3);
    expect(scene()).toEqual(still);
    expect([...document.querySelectorAll<HTMLElement>("h2")].filter((heading) => heading.parentElement?.style.opacity)).toEqual([]);
  });

  it("moves without jumps: a small scroll makes a small change", () => {
    const step = 0.005;
    for (const [width, height] of [[1440, 800], [768, 850], [390, 560], [320, 400]] as const) {
      for (let p = 0; p + step <= tripEnd; p += step) {
        const [from, to] = [tripFrame(p, width, height), tripFrame(p + step, width, height)];
        for (const part of ["ship", "load", "lift", "spreader", "land"] as const) {
          expect(Math.hypot(to[part].x - from[part].x, to[part].y - from[part].y), `${part} at ${p.toFixed(3)}, ${width} wide`).toBeLessThan(12);
        }
        expect(Math.abs(to.label.top - from.label.top)).toBeLessThan(3);
      }
    }
  });

  it("keeps the container in the picture from ship to empty return", () => {
    for (const [width, height] of [[1440, 800], [768, 850], [390, 560], [320, 400]] as const) {
      for (let p = 0; p <= tripEnd; p += 0.05) {
        const { label } = tripFrame(p, width, height);
        expect(label.left).toBeGreaterThan(25);
        expect(label.left).toBeLessThan(75);
        expect(label.top).toBeGreaterThan(25);
        expect(label.top).toBeLessThan(95);
      }
    }
  });

  it("fills the steps in order and turns the truck around only while it is out of sight", () => {
    expect([0, 0.7, 0.71, 1.72, 2.55, 3.56, 4.83, tripEnd].map(tripStep)).toEqual([0, 0, 1, 2, 3, 4, 5, 5]);
    expect(stepsDone(0)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(stepsDone(tripEnd)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(tripFrame(4.38, 1440, 800).loadOpacity).toBe(0);
    expect(tripFrame(4.4, 1440, 800).loadOpacity).toBe(0);
    expect(canTravel(390, 700, false)).toBe(true);
    for (const still of [canTravel(390, 700, true), canTravel(390, 500, false), canTravel(290, 700, false)]) expect(still).toBe(false);
  });
});

describe("Sample result", () => {
  it("opens each finding, and the one a link names", async () => {
    await open(load.result);
    const rows = [...document.querySelectorAll<HTMLDetailsElement>("main details")];
    expect(rows.map((row) => row.id)).toEqual(["nh-1202", "st-3924", "cb-2207", "cb-3091"]);
    for (const row of rows) row.open = false;
    openFinding(document, "#nh-1202");
    expect(rows.map((row) => row.open)).toEqual([true, false, false, false]);
    for (const row of rows) {
      const before = row.open;
      click(row.querySelector("summary") as HTMLElement);
      expect(row.open).toBe(!before);
    }
    openFinding(document, "#nothing-here");
    openFinding(document, "");
  });

  it("opens the named finding on arrival and when the address changes", async () => {
    window.history.replaceState(null, "", "#cb-2207");
    await open(load.result);
    expect(one<HTMLDetailsElement>("#cb-2207").open).toBe(true);
    window.history.replaceState(null, "", "#st-3924");
    act(() => { window.dispatchEvent(new Event("hashchange")); });
    expect(one<HTMLDetailsElement>("#st-3924").open).toBe(true);
    window.history.replaceState(null, "", "/");
  });

  it("adds up, and matches the home page's sample portal", async () => {
    const dollars = (value: string) => Number(value.replace(/[$,]/g, ""));
    const sum = (values: string[]) => values.reduce((total, value) => total + dollars(value), 0);
    expect(sum([...findings, ...clearInvoices].map((item) => item.billed))).toBe(9720);
    expect(sum(findings.map((item) => item.flagged))).toBe(4100);
    for (const item of findings) {
      const same = invoice(item.id);
      expect([item.from, item.container, dollars(item.billed), dollars(item.flagged)]).toEqual([same.name, same.container, same.billed, same.flagged]);
      expect(sum(item.steps.map(([, amount]) => amount.split(" = ")[1] ?? "")), item.id).toBe(same.flagged);
    }
    for (const item of clearInvoices) expect([dollars(item.billed), 0]).toEqual([invoice(item.id).billed, invoice(item.id).flagged]);
    expect(await markup(load.result)).toContain("8 invoices reviewed. We found charges to question on 4.");
  });
});

describe("Menu", () => {
  const script = readFileSync(path.join(here, "../public/menu.js"), "utf8");
  const setup = async () => {
    await open(load.missing);
    new Function(script)();
    const menu = one<HTMLDetailsElement>("[data-menu]");
    menu.open = true;
    return menu;
  };

  it("lists every page once, sign in, and not Page not found", async () => {
    await open(load.missing);
    const links = [...document.querySelectorAll("[data-menu] a")].map((link) => link.getAttribute("href"));
    expect(links).toEqual(["/how-it-works", "/what-we-audit", "/the-rules", "/pricing", "/protect", "/about", "/", "/sample-result", "/sample-audit", "/book-a-call", "/invoice-handling", "/privacy", "https://portal.example.com"]);
    expect(one("[data-menu]").textContent).not.toMatch(/not found/i);
  });

  it("closes with Escape and puts focus back on the Menu button", async () => {
    const menu = await setup();
    menu.querySelector("a")?.focus();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(menu.open).toBe(false);
    expect(document.activeElement).toBe(menu.querySelector("summary"));
  });

  it("closes on a click outside, and stays open on a click inside", async () => {
    const menu = await setup();
    menu.querySelector("nav")?.click();
    expect(menu.open).toBe(true);
    one("main").click();
    expect(menu.open).toBe(false);
  });

  it("closes when focus moves away", async () => {
    const menu = await setup();
    menu.querySelector<HTMLElement>("nav a:last-child")?.focus();
    expect(menu.open).toBe(true);
    one("main a").focus();
    expect(menu.open).toBe(false);
  });
});

describe("shared wording", () => {
  it("keeps one deletion policy on both pages, and the sentence about our Google mailbox", async () => {
    const text = async (page: () => Promise<Page>) => (await markup(page)).replace(/<[^>]+>/g, "").replaceAll("&#x27;", "'");
    for (const page of [load.privacy, load.handling]) expect(await text(page)).toContain(deletionPolicy);
    expect(await text(load.handling)).toContain("If you email us an invoice, it also stays in our Google mailbox.");
  });
});

describe("page source", () => {
  it("never calls out or stores anything, and takes every link from the config", () => {
    const files = [...["how", "inner", "protect", "pages"].flatMap((folder) => readdirSync(path.join(here, folder)).filter((file) => /\.tsx?$/.test(file)).map((file) => `${folder}/${file}`)), "chrome.tsx", "../public/menu.js"];
    for (const file of files) {
      const source = readFileSync(path.join(here, file), "utf8");
      expect(source, file).not.toMatch(/\bfetch\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource|localStorage|sessionStorage|indexedDB|document\.cookie|https?:\/\/(?!www\.w3\.org)/);
      // Nothing takes over the wheel or touch: every page scrolls normally.
      expect(source, file).not.toMatch(/["'](wheel|touchmove|touchstart)["']/);
    }
  });
});
