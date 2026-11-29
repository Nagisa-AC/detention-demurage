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
    process.stdout.write(
      `Imported ${totals.versions} contract version${totals.versions === 1 ? "" : "s"} for ${totals.customers} customer${totals.customers === 1 ? "" : "s"}. Skipped ${totals.skipped}.\n`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Contract terms could not be saved.";
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
