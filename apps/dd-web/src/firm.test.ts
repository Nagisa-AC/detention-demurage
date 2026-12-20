import { describe, expect, it } from "vitest";
import { saveFirmProfile } from "./firm";
import type { ReviewSql } from "./review-data";

describe("firm profile", () => {
  it("refuses a reserved placeholder reply-to, which a report would print", async () => {
    const queries: string[] = [];
    const sql: ReviewSql = {
      query: async <T extends Record<string, unknown>>(text: string) => {
        queries.push(text);
        return { rows: [] as T[] };
      },
    };
    const base = { firmName: "Tidemark", cityState: "New Haven, CT", signerName: "Ada", signerTitle: "Founder", actor: "Ada" };
    for (const replyTo of ["disputes@tidemark.example", "ops@example.com", "a@firm.test"]) {
      expect(await saveFirmProfile(sql, { ...base, replyTo })).toEqual({ ok: false, message: "Enter a real reply-to email address." });
    }
    expect(queries).toEqual([]);
    expect(await saveFirmProfile(sql, { ...base, replyTo: "audits@tidemarkaudit.com" })).toEqual({ ok: true, version: 1, unchanged: false });
  });
});
