import { Client } from "pg";
import { importAllContracts } from "./import-contracts";

const url = process.env.DATABASE_URL;
if (url === undefined || url === "") {
  process.stderr.write("DATABASE_URL is not set. Nothing was imported.\n");
  process.exitCode = 1;
} else {
  const client = new Client({ connectionString: url });
  try {
    await client.connect();
    const totals = await importAllContracts({
      query: async <T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) => {
        const result = await client.query(text, values === undefined ? undefined : [...values]);
        return { rows: result.rows as T[] };
      },
    });
    const lines = [
      `Imported ${totals.versions} contract version${totals.versions === 1 ? "" : "s"} for ${totals.customers} customer${totals.customers === 1 ? "" : "s"}. Skipped ${totals.skipped}.`,
    ];
    for (const missing of totals.missingBillers) {
      lines.push(`No biller: customer ${missing.customerId} party ${missing.partyId}`);
    }
    for (const customerId of totals.drifted) {
      lines.push(`Settings differ from the imported version: ${customerId}`);
    }
    process.stdout.write(`${lines.join("\n")}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Contract terms could not be saved.";
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
