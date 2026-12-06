import os from "node:os";
import readline from "node:readline";
import type { Readable } from "node:stream";
import { Client } from "pg";
import { CliError } from "./cli-error.js";

/** Where an incomplete invoice stands, from invoice_reread_status(). */
export type RereadStatus = "eligible" | "replaced" | "set_aside" | "pending" | "history" | "no_document";

export type RereadRow = {
  customerId: string;
  customer: string;
  invoiceId: string;
  invoiceNumber: string;
  documentId: string;
  pageCount: number;
  status: RereadStatus;
  realDocuments: boolean;
};

/** The database calls the command makes. Tests pass a client on a test database. */
export type RereadDb = {
  query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<{ rows: T[] }>;
  end(): Promise<void>;
};

export type RereadIo = {
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  stdout: { write(chunk: string): void };
  stderr: { write(chunk: string): void };
  stdin?: Readable;
  connect?: (url: string) => Promise<RereadDb>;
  confirm?: (question: string) => Promise<boolean>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SECTIONS: { status: RereadStatus; title: string }[] = [
  { status: "eligible", title: "Eligible for a re-read" },
  { status: "set_aside", title: "Already set aside" },
  { status: "replaced", title: "Already replaced" },
  { status: "pending", title: "Re-read pending or active" },
  { status: "no_document", title: "No source document" },
  { status: "history", title: "Excluded: approval, finding or money history" },
];

/** One model call per page. A page whose answer fails validation is asked once more. */
export const CALLS_PER_PAGE = 1;
export const RETRY_CALLS_PER_PAGE = 2;

export function usage(): string {
  return "Usage: dd reread --dry-run [--customer <id>] | dd reread --customer <id> | dd reread --all\n";
}

export async function runReread(io: RereadIo): Promise<number> {
  let db: RereadDb | null = null;
  try {
    const args = parseArgs(io.argv);
    const url = io.env.DATABASE_URL;
    if (url === undefined || url === "") throw new CliError("DATABASE_URL is not set.");
    db = await (io.connect ?? connectPg)(url);
    const rows = await readCandidates(db, args.customer);
    if (args.dryRun) {
      io.stdout.write(dryRunReport(rows));
      return 0;
    }
    const eligible = rows.filter((row) => row.status === "eligible");
    if (eligible.length === 0) {
      io.stdout.write("No invoices are eligible for a re-read.\n");
      return 0;
    }
    if (args.all) {
      const customers = new Set(eligible.map((row) => row.customerId)).size;
      const question = `Queue ${eligible.length} re-reads for ${customers} ${customers === 1 ? "customer" : "customers"}? Type yes to continue: `;
      const ok = await (io.confirm ?? promptYes(io))(question);
      if (!ok) {
        io.stdout.write("Nothing was queued.\n");
        return 1;
      }
    }
    const actor = actorOf(io.env);
    let queued = 0;
    let skipped = 0;
    for (const row of eligible) {
      try {
        await db.query(`SELECT queue_reread($1::uuid, $2::uuid, $3)`, [row.customerId, row.invoiceId, actor]);
        queued += 1;
      } catch (error) {
        // Another run queued it first, or it stopped being eligible. The database refused it.
        if (!isRaised(error)) throw error;
        skipped += 1;
      }
    }
    io.stdout.write(`Queued ${queued} ${queued === 1 ? "re-read" : "re-reads"}.${skipped === 0 ? "" : ` Skipped ${skipped} that were no longer eligible.`}\n`);
    return 0;
  } catch (error) {
    io.stderr.write(`${error instanceof CliError ? error.message : "The re-read command failed."}\n`);
    return 1;
  } finally {
    await db?.end();
  }
}

export function parseArgs(argv: readonly string[]): { dryRun: boolean; all: boolean; customer: string | null } {
  let dryRun = false;
  let all = false;
  let customer: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--dry-run") dryRun = true;
    else if (token === "--all") all = true;
    else if (token === "--customer") {
      const value = argv[index + 1];
      if (value === undefined || !UUID.test(value)) throw new CliError("--customer needs a customer id.");
      customer = value;
      index += 1;
    } else throw new CliError(usage().trimEnd());
  }
  if (all && customer !== null) throw new CliError("Use --customer or --all, not both.");
  if (!dryRun && !all && customer === null) throw new CliError("Name one customer with --customer, or use --all.");
  return { dryRun, all, customer };
}

export async function readCandidates(db: RereadDb, customer: string | null): Promise<RereadRow[]> {
  const result = await db.query<{
    customer_id: string;
    display_name: string;
    id: string;
    invoice_number: string;
    document_id: string;
    page_count: number;
    status: RereadStatus;
    real: string | null;
  }>(
    `SELECT i.customer_id, c.display_name, i.id, i.invoice_number, i.document_id, i.page_count, s.status,
            (SELECT v.config->>'accepts_real_documents' FROM "CustomerConfigVersion" v
             WHERE v.customer_id = i.customer_id ORDER BY v.version DESC LIMIT 1) AS real
     FROM "Invoice" i
     JOIN "Customer" c ON c.id = i.customer_id
     CROSS JOIN LATERAL invoice_reread_status(i.id) AS s(status)
     WHERE s.status IS NOT NULL AND ($1::uuid IS NULL OR i.customer_id = $1::uuid)
     ORDER BY c.display_name, i.customer_id, i.invoice_number, i.id`,
    [customer],
  );
  return result.rows.map((row) => ({
    customerId: row.customer_id,
    customer: row.display_name,
    invoiceId: row.id,
    invoiceNumber: row.invoice_number,
    documentId: row.document_id,
    pageCount: row.page_count,
    status: row.status,
    realDocuments: row.real === "true",
  }));
}

export function dryRunReport(rows: readonly RereadRow[]): string {
  const out: string[] = ["Dry run. Nothing was changed.", ""];
  for (const section of SECTIONS) {
    const listed = rows.filter((row) => row.status === section.status);
    out.push(`${section.title}: ${listed.length}`);
    for (const row of listed) {
      out.push(`  ${row.customer} (${row.customerId})  invoice ${row.invoiceNumber} (${row.invoiceId})  document ${row.documentId}  pages ${row.pageCount}`);
    }
    out.push("");
  }
  const eligible = rows.filter((row) => row.status === "eligible");
  const pages = eligible.reduce((sum, row) => sum + row.pageCount, 0);
  out.push(`Stored pages to read: ${pages}`);
  out.push(`Estimated model calls: ${pages * CALLS_PER_PAGE} (one per page)`);
  out.push(`Retry-adjusted estimate: ${pages * RETRY_CALLS_PER_PAGE} (a page whose answer fails validation is asked once more)`);
  out.push("This is an estimate, not a limit. A run that fails is tried again, up to 3 times. Pages with no text layer are not sent.");
  const off = [...new Set(eligible.filter((row) => !row.realDocuments).map((row) => row.customer))];
  if (off.length > 0) {
    out.push(`Real documents are off for: ${off.join(", ")}. Only the synthetic test documents can be read there.`);
  }
  return `${out.join("\n")}\n`;
}

function actorOf(env: NodeJS.ProcessEnv): string {
  const name = env.DD_ACTOR?.trim() || os.userInfo().username;
  return `cli:${name}`.slice(0, 200);
}

function isRaised(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === "P0001" || code === "23505";
}

function promptYes(io: RereadIo): (question: string) => Promise<boolean> {
  return (question) =>
    new Promise((resolve) => {
      const rl = readline.createInterface({ input: io.stdin ?? process.stdin, output: process.stderr });
      rl.question(question, (answer) => {
        rl.close();
        resolve(answer.trim().toLowerCase() === "yes");
      });
    });
}

async function connectPg(url: string): Promise<RereadDb> {
  const client = new Client({ connectionString: url });
  await client.connect();
  return {
    async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      const result = await client.query(text, values === undefined ? undefined : [...values]);
      return { rows: result.rows as T[] };
    },
    end: () => client.end(),
  };
}
