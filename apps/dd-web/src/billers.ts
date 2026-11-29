import { listedBillingParties, type CustomerConfig } from "dd-core";

export type BillerSql = {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: T[] }>;
};

/** Insert a biller for each listed party, and update the kind when settings change. Rows that leave the config stay. */
export async function syncBillers(sql: BillerSql, customerId: string, config: CustomerConfig): Promise<void> {
  const existing = await sql.query<{ id: string; party_id: string; kind: string }>(
    `SELECT id, party_id, kind FROM "Biller" WHERE customer_id = $1::uuid`,
    [customerId],
  );
  const byParty = new Map(existing.rows.map((row) => [row.party_id, row]));
  for (const party of listedBillingParties(config)) {
    const row = byParty.get(party.id);
    if (row === undefined) {
      await sql.query(`INSERT INTO "Biller" (customer_id, party_id, kind) VALUES ($1::uuid, $2, $3)`, [
        customerId,
        party.id,
        party.kind,
      ]);
      continue;
    }
    if (row.kind === party.kind) continue;
    await sql.query(`UPDATE "Biller" SET kind = $3 WHERE customer_id = $1::uuid AND party_id = $2`, [
      customerId,
      party.id,
      party.kind,
    ]);
  }
}
