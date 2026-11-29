import { Client } from "pg";
import { allocateAll } from "./allocate";

const url = process.env.DATABASE_URL;
if (url === undefined || url === "") {
  process.stderr.write("DATABASE_URL is not set. Nothing was allocated.\n");
  process.exitCode = 1;
} else {
  const client = new Client({ connectionString: url });
  try {
    await client.connect();
    const totals = await allocateAll({
      query: async <T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) => {
        const result = await client.query(text, values === undefined ? undefined : [...values]);
        return { rows: result.rows as T[] };
      },
    });
    process.stdout.write(
      `Allocated ${totals.suggested} charge line${totals.suggested === 1 ? "" : "s"} across ${totals.customers} customer${totals.customers === 1 ? "" : "s"}. ${totals.queued} line${totals.queued === 1 ? "" : "s"} need the matching queue.\n`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Allocation failed.";
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
