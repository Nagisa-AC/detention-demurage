import { customerConfigSchema, type CustomerConfig } from "dd-core";
import { syncBillers } from "./billers";
import { contractWriteProblem, importCustomerContracts, type ContractImport } from "./contracts";
import type { SettingsSql } from "./settings";

export type MissingBiller = { customerId: string; partyId: string };

export type ImportTotals = {
  customers: number;
  versions: number;
  skipped: number;
  missingBillers: MissingBiller[];
  drifted: string[];
};

/** Copy each customer's settings into contract versions. A second run adds nothing. */
export async function importAllContracts(sql: SettingsSql): Promise<ImportTotals> {
  const customers = await sql.query<{ id: string }>(`SELECT id FROM "Customer" WHERE sample_prospect_state(id) IS DISTINCT FROM 'expired' ORDER BY id`);
  const totals: ImportTotals = { customers: 0, versions: 0, skipped: 0, missingBillers: [], drifted: [] };
  for (const customer of customers.rows) {
    const imported = await importOne(sql, customer.id);
    if (imported === null) {
      totals.skipped += 1;
      continue;
    }
    totals.customers += 1;
    totals.versions += imported.versions;
    for (const partyId of imported.skippedParties) totals.missingBillers.push({ customerId: customer.id, partyId });
    if (imported.drifted) totals.drifted.push(customer.id);
  }
  return totals;
}

async function importOne(sql: SettingsSql, customerId: string): Promise<ContractImport | null> {
  await sql.query("BEGIN");
  try {
    const locked = await sql.query<{ id: string }>(`SELECT id FROM "Customer" WHERE id = $1::uuid FOR UPDATE`, [customerId]);
    if (locked.rows[0] === undefined) {
      await sql.query("ROLLBACK");
      return null;
    }
    const latest = await sql.query<{ config: unknown; created_by: string }>(
      `SELECT config, created_by FROM "CustomerConfigVersion"
       WHERE customer_id = $1::uuid
       ORDER BY version DESC
       LIMIT 1`,
      [customerId],
    );
    const row = latest.rows[0];
    const parsed = customerConfigSchema.safeParse(row?.config);
    if (row === undefined || !parsed.success || row.created_by.trim() === "") {
      await sql.query("ROLLBACK");
      return null;
    }
    const config: CustomerConfig = parsed.data;
    await syncBillers(sql, customerId, config);
    const result = await importCustomerContracts(sql, customerId, config, row.created_by);
    await sql.query("COMMIT");
    if (result.versions === 0 && result.skippedParties.length === 0 && !result.drifted) return null;
    return result;
  } catch (error) {
    await sql.query("ROLLBACK");
    const problem = contractWriteProblem(error);
    throw new Error(`Customer ${customerId}: ${problem.message}`, { cause: error });
  }
}
