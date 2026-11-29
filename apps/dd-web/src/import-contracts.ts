import { customerConfigSchema, type CustomerConfig } from "dd-core";
import { syncBillers } from "./billers";
import { contractWriteProblem, importCustomerContracts } from "./contracts";
import type { SettingsSql } from "./settings";

export type ImportTotals = { customers: number; versions: number; skipped: number };

/** Copy each customer's settings into contract versions. A second run adds nothing. */
export async function importAllContracts(sql: SettingsSql): Promise<ImportTotals> {
  const customers = await sql.query<{ id: string }>(`SELECT id FROM "Customer" ORDER BY id`);
  const totals: ImportTotals = { customers: 0, versions: 0, skipped: 0 };
  for (const customer of customers.rows) {
    const imported = await importOne(sql, customer.id);
    if (imported === null) {
      totals.skipped += 1;
      continue;
    }
    totals.customers += 1;
    totals.versions += imported;
  }
  return totals;
}

async function importOne(sql: SettingsSql, customerId: string): Promise<number | null> {
  await sql.query("BEGIN");
  try {
    const locked = await sql.query<{ id: string }>(`SELECT id FROM "Customer" WHERE id = $1::uuid FOR UPDATE`, [customerId]);
    if (locked.rows[0] === undefined) {
      await sql.query("ROLLBACK");
      return null;
    }
    const latest = await sql.query<{ config: unknown }>(
      `SELECT config FROM "CustomerConfigVersion"
       WHERE customer_id = $1::uuid
       ORDER BY version DESC
       LIMIT 1`,
      [customerId],
    );
    const parsed = customerConfigSchema.safeParse(latest.rows[0]?.config);
    if (!parsed.success) {
      await sql.query("ROLLBACK");
      return null;
    }
    const config: CustomerConfig = parsed.data;
    await syncBillers(sql, customerId, config);
    const result = await importCustomerContracts(sql, customerId, config);
    await sql.query("COMMIT");
    return result.skipped ? null : result.versions;
  } catch (error) {
    await sql.query("ROLLBACK");
    const problem = contractWriteProblem(error);
    throw new Error(`Customer ${customerId}: ${problem.message}`, { cause: error });
  }
}
