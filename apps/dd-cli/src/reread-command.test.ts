import { describe, expect, it } from "vitest";
import { runReread, type RereadDb } from "./reread-command.js";

const customerId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function fakeDb(statuses: string[]): { db: RereadDb; queued: unknown[][] } {
  const queued: unknown[][] = [];
  const db: RereadDb = {
    async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      if (text.includes("queue_reread")) {
        queued.push([...(values ?? [])]);
        return { rows: [] as T[] };
      }
      const rows = statuses.map((status, index) => ({
        customer_id: customerId,
        display_name: "Harbor",
        id: `inv-${index}`,
        invoice_number: `SYN-${index}`,
        document_id: `doc-${index}`,
        page_count: 2,
        status,
        real: "false",
      }));
      return { rows: rows as unknown as T[] };
    },
    end: async () => undefined,
  };
  return { db, queued };
}

async function run(argv: string[], statuses: string[], confirm = true) {
  const { db, queued } = fakeDb(statuses);
  const out: string[] = [];
  const err: string[] = [];
  const code = await runReread({
    argv,
    env: { DATABASE_URL: "postgres://unused", DD_ACTOR: "ops" },
    stdout: { write: (chunk) => out.push(chunk) },
    stderr: { write: (chunk) => err.push(chunk) },
    connect: async () => db,
    confirm: async () => confirm,
  });
  return { code, out: out.join(""), err: err.join(""), queued };
}

describe("dd reread", () => {
  it("needs one customer or --all to queue, and never both", async () => {
    expect((await run([], ["eligible"])).err).toContain("Name one customer with --customer, or use --all.");
    expect((await run(["--all", "--customer", customerId], ["eligible"])).err).toContain("not both");
    expect((await run(["--customer", "nope"], ["eligible"])).err).toContain("--customer needs a customer id.");
  });

  it("prints estimates in the dry run and queues nothing", async () => {
    const result = await run(["--dry-run"], ["eligible", "eligible", "history"]);
    expect(result.code).toBe(0);
    expect(result.queued).toEqual([]);
    expect(result.out).toContain("Stored pages to read: 4");
    expect(result.out).toContain("Estimated model calls: 4 (one per page)");
    expect(result.out).toContain("Retry-adjusted estimate: 8");
    expect(result.out).toContain("Real documents are off for: Harbor.");
    // Every listed invoice line names the invoice id, not just its number.
    const lines = result.out.split("\n").filter((line) => line.includes(" invoice "));
    expect(lines).toHaveLength(3);
    lines.forEach((line, index) => expect(line).toContain(`invoice SYN-${index} (inv-${index})`));
  });

  it("queues only eligible invoices for one customer, and asks before --all", async () => {
    const one = await run(["--customer", customerId], ["eligible", "set_aside", "pending"]);
    expect(one.queued).toEqual([[customerId, "inv-0", "cli:ops"]]);
    expect(one.out).toContain("Queued 1 re-read.");
    const declined = await run(["--all"], ["eligible"], false);
    expect(declined.queued).toEqual([]);
    expect(declined.out).toContain("Nothing was queued.");
  });
});
