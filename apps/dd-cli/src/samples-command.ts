import { Client } from "pg";
import { isAddress, notificationMessage, sesSampleMailer, type SampleEmailDetails, type SampleMailer } from "portal/sample-mail";
import { purgeDueSamples, s3PurgeObjectsFor, type PurgeObjects } from "dd-worker/sample-purge";
import { CliError, fail } from "./cli-error.js";

/** The database calls the command makes. Tests pass a fake. */
export type SamplesDb = {
  query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<{ rows: T[] }>;
  end(): Promise<void>;
};

export type SamplesIo = {
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  stdout: { write(chunk: string): void };
  stderr: { write(chunk: string): void };
  connect?: (url: string) => Promise<SamplesDb>;
  mailer?: () => SampleMailer | null;
  purgeObjects?: (bucket: string) => PurgeObjects;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function samplesUsage(): string {
  return [
    "Usage: dd samples               list sample audit requests whose staff notification did not go out",
    "       dd samples notify <id>   send that notification again",
    "       dd samples purge         delete the sample files and data that are due now (the worker does this hourly)",
    "",
    "A retry can occasionally send a duplicate: if SES accepted the first email but the answer was lost,",
    "the first try is recorded as failed and the retry sends it again. A duplicate is harmless.",
    "Staff only. Needs DATABASE_URL (the staff role). notify also needs SAMPLE_AUDIT_NOTIFY, SAMPLE_AUDIT_FROM",
    "and your own AWS credentials with ses:SendEmail. The confirmation to the submitter is never sent again.",
    "purge also needs DD_BUCKET, AWS_REGION and your own AWS credentials with s3:ListBucketVersions and",
    "s3:DeleteObjectVersion on samples/kept/. It runs the worker's own step: stored files first, then the rows.",
    "",
  ].join("\n");
}

type Waiting = { id: string; company: string; email: string; contact_name: string; notify_status: string; attempted: string | null; received: string | null; files: number };

/**
 * `dd samples`: the received sample audit requests staff were not told about. A notification is failed
 * when SES refused it or it was not configured. One left in sending or pending for ten minutes stopped part
 * way. `dd samples notify <id>` claims it in the database first, so two people cannot both send it.
 */
export async function runSamples(io: SamplesIo): Promise<number> {
  let db: SamplesDb | null = null;
  let claimed = false;
  try {
    const [action, id, ...rest] = io.argv;
    if (action === "purge") {
      if (id !== undefined || rest.length > 0) throw new CliError(samplesUsage());
      return await runPurge(io);
    }
    if ((action !== undefined && action !== "notify") || rest.length > 0 || (action === undefined && id !== undefined)) throw new CliError(samplesUsage());
    if (action === "notify" && (id === undefined || !UUID.test(id))) throw new CliError("notify needs a submission id.");
    const url = io.env.DATABASE_URL;
    if (url === undefined || url === "") throw new CliError("DATABASE_URL is not set.");

    if (action === undefined) {
      db = await (io.connect ?? connectPg)(url);
      const found = await db.query<Waiting>(
        `SELECT s.id::text AS id, s.company, s.email, s.contact_name, s.notify_status,
                s.notify_attempted_at::text AS attempted, s.finalized_at::text AS received,
                (SELECT count(*)::int FROM "SampleFile" f WHERE f.submission_id = s.id AND f.state = 'passed') AS files
         FROM "SampleSubmission" s
         WHERE s.status = 'received'
           AND (s.notify_status = 'failed'
             OR (s.notify_status = 'sending' AND s.notify_attempted_at < now() - interval '10 minutes')
             OR (s.notify_status = 'pending' AND s.finalized_at < now() - interval '10 minutes'))
         ORDER BY s.finalized_at`,
      );
      if (found.rows.length === 0) {
        io.stdout.write("Every sample audit notification went out.\n");
        return 0;
      }
      io.stdout.write(`${found.rows.length} sample audit ${found.rows.length === 1 ? "request" : "requests"} with no notification:\n`);
      for (const row of found.rows) {
        io.stdout.write(`${row.id}  ${row.notify_status}  received ${row.received ?? "?"}  ${row.company} · ${row.contact_name} <${row.email}> · ${row.files} PDFs\n`);
      }
      io.stdout.write("Send one again with: dd samples notify <id>\n");
      return 0;
    }

    const to = io.env.SAMPLE_AUDIT_NOTIFY;
    if (!isAddress(to)) throw new CliError("SAMPLE_AUDIT_NOTIFY is not set to an email address.");
    const mailer = (io.mailer ?? (() => sesSampleMailer(io.env)))();
    if (mailer === null) throw new CliError("SAMPLE_AUDIT_FROM is not set to an email address.");
    db = await (io.connect ?? connectPg)(url);
    const claim = await db.query<{ details: SampleEmailDetails | null }>(`SELECT staff_sample_claim_notification($1::uuid) AS details`, [id]);
    const details = claim.rows[0]?.details ?? null;
    if (details === null) {
      io.stdout.write("Nothing to send: that request is unknown, already notified, or being sent right now.\n");
      return 1;
    }
    claimed = true;
    let sent = false;
    try {
      await mailer(notificationMessage(details, to));
      sent = true;
    } finally {
      await db.query(`SELECT staff_sample_record_notification($1::uuid, $2::boolean)`, [id, sent]);
    }
    io.stdout.write(`Notification sent to ${to}.\n`);
    return 0;
  } catch (error) {
    if (error instanceof CliError) return fail(io, error);
    // No database or SES detail on the terminal: either can carry an address or a connection string.
    return fail(io, new Error(claimed ? "The notification was not sent. It is still listed by dd samples." : "The command could not reach the database."));
  } finally {
    await db?.end().catch(() => undefined);
  }
}

/** `dd samples purge`: the worker's hourly sample purge, run once by hand (for when the worker is stopped). */
async function runPurge(io: SamplesIo): Promise<number> {
  const url = io.env.DATABASE_URL;
  if (url === undefined || url === "") throw new CliError("DATABASE_URL is not set.");
  const bucket = io.env.DD_BUCKET;
  if (bucket === undefined || bucket === "") throw new CliError("DD_BUCKET is not set.");
  if (io.purgeObjects === undefined && (io.env.AWS_REGION ?? "") === "") throw new CliError("AWS_REGION is not set.");
  const objects = (io.purgeObjects ?? ((name: string) => s3PurgeObjectsFor(name, io.env.AWS_REGION ?? "")))(bucket);
  const db = await (io.connect ?? connectPg)(url);
  try {
    const outcome = await purgeDueSamples({ pool: db, objects, log: (line) => io.stdout.write(`${line}\n`) });
    if (outcome.purged + outcome.failed === 0) io.stdout.write("Nothing is due for deletion.\n");
    else io.stdout.write(`${outcome.purged} deleted, ${outcome.failed} failed.\n`);
    return outcome.failed === 0 ? 0 : 1;
  } finally {
    await db.end().catch(() => undefined);
  }
}

async function connectPg(url: string): Promise<SamplesDb> {
  const client = new Client({ connectionString: url });
  await client.connect();
  return {
    query: async <T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) => {
      const result = await client.query(text, values === undefined ? undefined : [...values]);
      return { rows: result.rows as T[] };
    },
    end: () => client.end(),
  };
}
