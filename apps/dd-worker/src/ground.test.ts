import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SYNTHETIC_DOCUMENTS } from "../../../fixtures/synthetic/hashes.js";
import { groundValue } from "./ground.js";
import { readPdfPages } from "./pdf-text.js";
import { elementGrounded, lineGrounded } from "./read.js";
import { ELEMENT_KEYS, type ElementKey, type ElementValue, type StitchedChargeLine } from "dd-core";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("grounding", () => {
  it("finds a value only in the page it was given", () => {
    expect(groundValue("Invoice SYN-1001", "SYN-1001")).toBe("verbatim");
    expect(groundValue("INV 100", "INV100")).toBe("verbatim");
    expect(groundValue("March 2, 2026", "2026-03-02")).toBe("normalized");
    expect(groundValue("other page", "SYN-1001")).toBe("miss");
    expect(groundValue("", "SYN-1001")).toBe("miss");
  });

  it("keeps sign, grouping, currency, and date parts on both paths", () => {
    const misses: [string, string, { kind?: "money" | "days" | "date" | "identifier"; currency?: string }?][] = [
      ["1500.00", "500.00", { kind: "money" }],
      ["1,500.00", "500.00", { kind: "money" }],
      ["21,500.00", "500.00", { kind: "money" }],
      ["-500.00", "500.00", { kind: "money" }],
      ["- 500.00", "500.00", { kind: "money" }],
      ["1, 500.00", "500.00", { kind: "money" }],
      ["1 , 500 . 00", "500.00", { kind: "money" }],
      ["EUR 500.00", "500.00", { kind: "money" }],
      ["EUR 500.00", "500.00", { kind: "money", currency: "USD" }],
      ["USD 500.00", "EUR 500.00", { kind: "money" }],
      ["EUR 500.00", "USD 500.00", { kind: "money", currency: "EUR" }],
      ["5.00", "5", { kind: "days" }],
      ["SLLU00000480", "SLLU0000048", { kind: "identifier" }],
      ["03/02/2026", "5", { kind: "days" }],
      ["03 / 02 / 2026", "02", { kind: "days" }],
      ["03 / 02 / 2026", "2026-03-02", { kind: "date" }],
      ["March 2, 2026", "2", { kind: "days" }],
    ];
    for (const [page, model, options] of misses) {
      expect(groundValue(page, model, options), `${page} :: ${model}`).toBe("miss");
    }

    expect(groundValue("500.00", "500.00", { kind: "money" })).toBe("verbatim");
    expect(groundValue("- 500.00", "-500.00", { kind: "money" })).toBe("verbatim");
    expect(groundValue("1, 500.00", "1,500.00", { kind: "money" })).toBe("verbatim");
    expect(groundValue("1 , 500 . 00", "1500.00", { kind: "money" })).toBe("normalized");
    expect(groundValue("EUR 500.00", "EUR 500.00", { kind: "money" })).toBe("verbatim");
    expect(groundValue("USD 500.00", "500.00", { kind: "money", currency: "USD" })).toBe("normalized");
    expect(groundValue("EUR 500.00", "500.00", { kind: "money", currency: "EUR" })).toBe("normalized");
    expect(groundValue("5", "5", { kind: "days" })).toBe("verbatim");
    expect(groundValue("2026 - 03 - 02", "2026-03-02", { kind: "date" })).toBe("normalized");
    expect(groundValue("March 2, 2026", "2026-03-02", { kind: "date" })).toBe("normalized");
  });

  it("does not let a glued piece ground another kind, and keeps a whole identifier", () => {
    expect(groundValue("INV100", "100", { kind: "days" })).toBe("miss");
    expect(groundValue("ABC500", "500", { kind: "money" })).toBe("miss");
    expect(groundValue("ABC500", "500.00", { kind: "money" })).toBe("miss");
    expect(groundValue("INV100", "100", { kind: "identifier" })).toBe("miss");
    expect(groundValue("SLLU00000480", "SLLU0000048", { kind: "identifier" })).toBe("miss");
    expect(groundValue("PLN 500.00", "500.00", { kind: "money", currency: "USD" })).toBe("miss");
    expect(groundValue("500ABC", "500", { kind: "money" })).toBe("miss");
    expect(groundValue("ABCD500.00", "500.00", { kind: "money" })).toBe("miss");
    expect(groundValue("ABCD500.00", "500.00", { kind: "money", currency: "USD" })).toBe("miss");
    expect(groundValue("USD500.00", "500.00", { kind: "money", currency: "USD" })).toBe("normalized");
    expect(groundValue("500.00USD", "500.00", { kind: "money", currency: "USD" })).toBe("normalized");
    expect(groundValue("USD EUR 500.00", "500.00", { kind: "money", currency: "USD" })).toBe("miss");

    expect(groundValue("INV100", "INV100", { kind: "identifier" })).toBe("verbatim");
    expect(groundValue("INV 100", "INV100", { kind: "identifier" })).toBe("verbatim");
    expect(groundValue("- 500.00", "-500.00", { kind: "money" })).toBe("verbatim");
    expect(groundValue("1, 500.00", "1,500.00", { kind: "money" })).toBe("verbatim");
    expect(groundValue("USD 500.00", "500.00", { kind: "money", currency: "USD" })).toBe("normalized");
    expect(groundValue("PLN 500.00", "500.00", { kind: "money", currency: "PLN" })).toBe("normalized");
  });

  it("applies the same split and currency rules on the production field path", () => {
    const page = ["SLLU0000048 demurrage 2026-02-13 2026-02-17 10.00"];
    expect(lineGrounded(chargeLine({ days: { text: "100", page: 1 } }), [`${page[0]} INV100`], "USD")).toBe(false);
    expect(lineGrounded(chargeLine({ amount: { text: "500.00", page: 1 } }), [`${page[0]} ABC500 5`], "USD")).toBe(false);
    expect(lineGrounded(chargeLine({ container: { text: "0000048", page: 1 } }), [`${page[0]} SLLU0000048 5 50.00`], "USD")).toBe(false);
    expect(lineGrounded(chargeLine({ amount: { text: "500.00", page: 1 } }), [`${page[0]} PLN 500.00 5`], "USD")).toBe(false);
    expect(lineGrounded(chargeLine({ container: { text: "INV100", page: 1 } }), ["INV100 demurrage 2026-02-13 2026-02-17 5 10.00 50.00"], "USD")).toBe(true);
    expect(lineGrounded(chargeLine({ container: { text: "INV100", page: 1 } }), ["INV 100 demurrage 2026-02-13 2026-02-17 5 10.00 50.00"], "USD")).toBe(true);
    expect(lineGrounded(chargeLine({ amount: { text: "-500.00", page: 1 }, days: { text: "5", page: 1 } }), ["SLLU0000048 demurrage 2026-02-13 2026-02-17 5 10.00 - 500.00"], "USD")).toBe(true);

    const present = (text: string): ElementValue => ({ state: "present", text, page: 1 });
    expect(elementGrounded("bl_number", present("100"), ["INV100"], "USD")).toBe(false);
    expect(elementGrounded("bl_number", present("INV100"), ["INV100"], "USD")).toBe(true);
    expect(elementGrounded("bl_number", present("INV100"), ["INV 100"], "USD")).toBe(true);
    expect(elementGrounded("total_due", present("500.00"), ["PLN 500.00"], "USD")).toBe(false);
    expect(elementGrounded("total_due", present("500.00"), ["USD 500.00"], "USD")).toBe(true);
    expect(elementGrounded("total_due", present("500.00"), ["ABCD500.00"], "USD")).toBe(false);
    expect(elementGrounded("total_due", present("500.00"), ["USD500.00"], "USD")).toBe(true);
    expect(lineGrounded(chargeLine({ amount: { text: "500.00", page: 1 } }), ["ABCD500.00 SLLU0000048 demurrage 2026-02-13 2026-02-17 5 10.00"], "USD")).toBe(false);
    expect(lineGrounded(chargeLine({ amount: { text: "500.00", page: 1 } }), ["USD500.00 SLLU0000048 demurrage 2026-02-13 2026-02-17 5 10.00"], "USD")).toBe(true);
  });

  it("matches the 274 synthetic values on their own page, 21 of them three characters or fewer", async () => {
    let passed = 0;
    let short = 0;
    const failures: string[] = [];
    for (const document of SYNTHETIC_DOCUMENTS) {
      const pdf = new Uint8Array(fs.readFileSync(path.join(repoRoot, "fixtures/synthetic", `${document.id}.pdf`)));
      const pages = await readPdfPages(pdf);
      const pageDir = path.join(repoRoot, "evals/synthetic", document.id, "pages");
      for (const dir of fs.readdirSync(pageDir).sort()) {
        const extractionPath = path.join(pageDir, dir, "extraction.json");
        if (!fs.existsSync(extractionPath)) continue;
        const pageNumber = Number(dir);
        const text = pages[pageNumber - 1] ?? "";
        const body = JSON.parse(fs.readFileSync(extractionPath, "utf8")) as Record<string, unknown>;
        for (const value of valuesOf(body)) {
          const hit = groundValue(text, value.text);
          if (hit === "miss") {
            failures.push(`${document.id} page ${pageNumber} ${value.field}`);
            continue;
          }
          passed += 1;
          if (value.text.length <= 3) short += 1;
        }
      }
    }
    expect(failures).toEqual([]);
    expect(passed).toBe(274);
    expect(short).toBe(21);
  });

  it("grounds the synthetic values through elementGrounded and lineGrounded", async () => {
    const failures: string[] = [];
    for (const document of SYNTHETIC_DOCUMENTS) {
      const pdf = new Uint8Array(fs.readFileSync(path.join(repoRoot, "fixtures/synthetic", `${document.id}.pdf`)));
      const pages = await readPdfPages(pdf);
      const pageDir = path.join(repoRoot, "evals/synthetic", document.id, "pages");
      for (const dir of fs.readdirSync(pageDir).sort()) {
        const extractionPath = path.join(pageDir, dir, "extraction.json");
        if (!fs.existsSync(extractionPath)) continue;
        const pageNumber = Number(dir);
        const body = JSON.parse(fs.readFileSync(extractionPath, "utf8")) as Record<string, unknown>;
        const currency = typeof body.currency === "string" ? body.currency : "USD";
        const elements = body.elements;
        if (elements !== null && typeof elements === "object") {
          for (const [key, element] of Object.entries(elements as Record<string, { text?: string }>)) {
            if (typeof element?.text !== "string" || element.text.length === 0) continue;
            if (!isElementKey(key)) continue;
            const grounded = elementGrounded(key, { state: "present", text: element.text, page: pageNumber }, pages, currency);
            if (grounded !== true) failures.push(`${document.id} ${key}`);
          }
        }
        const lines = body.charge_lines;
        if (!Array.isArray(lines)) continue;
        lines.forEach((line, index) => {
          if (line === null || typeof line !== "object") return;
          const printed = line as Record<string, unknown>;
          if (typeof printed.container !== "string" || typeof printed.amount !== "string") return;
          const grounded = lineGrounded(printedLine(printed, pageNumber), pages, currency);
          if (!grounded) failures.push(`${document.id} line${index + 1}`);
        });
      }
    }
    expect(failures).toEqual([]);
  });
});

function isElementKey(key: string): key is ElementKey {
  return (ELEMENT_KEYS as readonly string[]).includes(key);
}

function printedLine(printed: Record<string, unknown>, page: number): StitchedChargeLine {
  const shown = (field: string): { text: string; page: number } | undefined => {
    const value = printed[field];
    return typeof value === "string" && value.length > 0 ? { text: value, page } : undefined;
  };
  const container = shown("container");
  const amount = shown("amount");
  if (container === undefined || amount === undefined) {
    throw new Error(`synthetic line is missing a container or an amount on page ${page}`);
  }
  const charge = shown("charge");
  const chargedFrom = shown("charged_from");
  const chargedTo = shown("charged_to");
  const days = shown("days");
  const rate = shown("rate");
  return {
    id: "ln_1",
    container,
    amount,
    placement: { kind: "row", page },
    ...(charge === undefined ? {} : { charge }),
    ...(chargedFrom === undefined ? {} : { charged_from: chargedFrom }),
    ...(chargedTo === undefined ? {} : { charged_to: chargedTo }),
    ...(days === undefined ? {} : { days }),
    ...(rate === undefined ? {} : { rate }),
  };
}

function chargeLine(overrides: Partial<StitchedChargeLine> = {}): StitchedChargeLine {
  return {
    id: "ln_1",
    container: { text: "SLLU0000048", page: 1 },
    charge: { text: "demurrage", page: 1 },
    charged_from: { text: "2026-02-13", page: 1 },
    charged_to: { text: "2026-02-17", page: 1 },
    days: { text: "5", page: 1 },
    rate: { text: "10.00", page: 1 },
    amount: { text: "50.00", page: 1 },
    placement: { kind: "row", page: 1 },
    ...overrides,
  };
}

function valuesOf(body: Record<string, unknown>): { field: string; text: string }[] {
  const found: { field: string; text: string }[] = [];
  for (const field of ["invoice_number", "billing_party", "billed_party", "currency"]) {
    const text = body[field];
    if (typeof text === "string" && text.length > 0) found.push({ field, text });
  }
  const elements = body.elements;
  if (elements !== null && typeof elements === "object") {
    for (const [key, element] of Object.entries(elements as Record<string, { text?: string }>)) {
      if (typeof element?.text === "string" && element.text.length > 0) found.push({ field: key, text: element.text });
    }
  }
  const lines = body.charge_lines;
  if (Array.isArray(lines)) {
    lines.forEach((line, index) => {
      if (line === null || typeof line !== "object") return;
      for (const field of ["container", "charge", "charged_from", "charged_to", "days", "rate", "amount"]) {
        const text = (line as Record<string, unknown>)[field];
        if (typeof text === "string" && text.length > 0) found.push({ field: `line${index + 1}.${field}`, text });
      }
    });
  }
  return found;
}
