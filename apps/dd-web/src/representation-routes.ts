import type { Client } from "pg";
import type { RepresentationFilePurpose } from "./dispute-representation";
import type { ReviewSql } from "./review-data";
import { ReviewerRequired, isSessionRequired } from "./session";

/** The answer when requireSession or reviewerOf refused: 401 without a session, 403 without a reviewer identity. */
export function refusal(error: unknown): Response | null {
  if (isSessionRequired(error)) return new Response(null, { status: 401, headers: { "cache-control": "no-store" } });
  if (error instanceof ReviewerRequired) return new Response(null, { status: 403, headers: { "cache-control": "no-store" } });
  return null;
}

export function purposeOf(value: unknown): RepresentationFilePurpose | null {
  return value === "authorization" || value === "carrier_evidence" || value === "correspondence" ? value : null;
}

export function sqlOf(client: Client): ReviewSql {
  return {
    query: async <T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) => {
      const result = await client.query(text, values === undefined ? undefined : [...values]);
      return { rows: result.rows as T[] };
    },
  };
}

/** Only a customer (not a sample audit prospect) has an authorization or carrier representation. */
export async function isCustomer(sql: ReviewSql, customerId: string): Promise<boolean> {
  const found = await sql.query<{ kind: string }>(`SELECT kind FROM "Customer" WHERE id = $1::uuid`, [customerId]);
  return found.rows[0]?.kind === "customer";
}
