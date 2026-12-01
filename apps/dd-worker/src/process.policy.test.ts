import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { pageExtractionSchema } from "dd-core";
import { pageSetOf, processDocument, type GroundPage } from "./process.js";
import { pagesFromFixture, textOf } from "./synthetic-pages.js";

const pdf = new Uint8Array([1, 2, 3]);
const declared = createHash("sha256").update(pdf).digest("hex");

describe("extraction policy", () => {
  it("records extract-v1 only when the page set, identity, and grounding all pass", async () => {
    const [page] = pagesFromFixture("clean");
    if (page === undefined) throw new Error("missing page");
    const result = await run([textOf(page)], [ground(page)]);
    expect(result.finish).toBe("ok");
    expect(result.refusal).toBeUndefined();
    expect(result.extraction).toMatchObject({
      extraction_policy: "extract-v1",
      page_set: { pdf_page_count: 1, pages: [1], missing: [], duplicate: [], out_of_range: [], complete: true },
    });
    expect(result.extraction?.extraction_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("stamps nothing when a page is missing or the read failed", async () => {
    const [page] = pagesFromFixture("clean");
    if (page === undefined) throw new Error("missing page");
    const missing = await run([textOf(page), "second page"], [ground(page)]);
    expect(missing.finish).toBe("failed");
    expect(missing.refusal).toBe("page_set");
    expect(missing.extraction).toBeUndefined();
    expect(missing.read).toBeUndefined();
    expect(missing.pages).toEqual([
      { page: 1, status: "failed", reason: "page_set", ungrounded: [], missing: [2], duplicate: [], out_of_range: [] },
    ]);
    expect(JSON.stringify(missing.pages)).not.toContain("SYN-1001");

    const failedPage = ground(page);
    delete failedPage.extraction;
    const failed = await run([textOf(page)], [{ ...failedPage, status: "failed", reason: "The model stopped." }]);
    expect(failed.extraction).toBeUndefined();
    expect(failed.refusal).toBeUndefined();
  });

  it("keeps an identity conflict off the invoice and out of the page record", async () => {
    const [first] = pagesFromFixture("clean");
    if (first === undefined) throw new Error("missing page");
    const second = pageExtractionSchema.parse({
      ...first,
      page: 2,
      invoice_number: "SYN-OTHER",
      elements: {},
      charge_lines: [],
    });
    const logs: string[] = [];
    const result = await run([textOf(first), "SYN-OTHER"], [ground(first), ground(second)], (line) => logs.push(line));
    expect(result.finish).toBe("failed");
    expect(result.refusal).toBe("identity_conflict");
    expect(result.extraction).toBeUndefined();
    expect(result.read).toBeUndefined();
    expect(result.identityConflicts).toEqual([
      { field: "invoice_number", page: 1, text: "SYN-1001" },
      { field: "invoice_number", page: 2, text: "SYN-OTHER" },
    ]);
    const stored = JSON.stringify(result.pages);
    expect(stored).toContain("identity_conflict");
    expect(stored).not.toContain("SYN-1001");
    expect(stored).not.toContain("SYN-OTHER");
    expect(logs.join("\n")).not.toContain("SYN-1001");
    expect(logs.join("\n")).not.toContain("SYN-OTHER");
  });
});

describe("page set", () => {
  it("names gaps, duplicates, and pages outside the PDF", () => {
    expect(pageSetOf(3, [1, 2, 3])).toMatchObject({ complete: true, missing: [], duplicate: [], out_of_range: [] });
    expect(pageSetOf(3, [1, 3])).toMatchObject({ complete: false, missing: [2] });
    expect(pageSetOf(2, [1, 1])).toMatchObject({ complete: false, duplicate: [1], missing: [2] });
    expect(pageSetOf(1, [2])).toMatchObject({ complete: false, out_of_range: [2], missing: [1] });
    expect(pageSetOf(0, [])).toMatchObject({ complete: false });
  });
});

function ground(extraction: ReturnType<typeof pageExtractionSchema.parse>): GroundPage {
  return {
    page: extraction.page,
    status: "ok",
    attempts: 1,
    model: "test",
    promptVersion: "prompt",
    schemaVersion: "schema",
    values: [],
    extraction,
  };
}

function run(
  texts: readonly string[],
  pages: readonly GroundPage[],
  log?: (line: string) => void,
) {
  return processDocument({
    pdf,
    declaredHash: declared,
    allow: new Set([declared]),
    readPages: async () => texts,
    extract: async () => pages,
    ...(log === undefined ? {} : { log }),
  });
}
