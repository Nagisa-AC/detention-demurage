import { describe, expect, it } from "vitest";
import type { SampleMessage } from "portal/sample-mail";
import type { PurgeObjects } from "dd-worker/sample-purge";
import { runSamples, type SamplesDb } from "./samples-command.js";

const ID = "11111111-1111-4111-8111-111111111111";
const details = { submission_id: ID, email: "dana@harborhome.com", name: "Dana Reyes", company: "Harbor Home Goods", received_at: null, files_passed: 2, files_rejected: 0 };

async function run(
  argv: string[],
  options: { rows?: Record<string, unknown>[]; claim?: unknown; mailFails?: boolean; env?: Record<string, string>; objects?: PurgeObjects } = {},
) {
  const queries: { text: string; values: unknown[] }[] = [];
  const sent: SampleMessage[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const db: SamplesDb = {
    async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      queries.push({ text, values: [...(values ?? [])] });
      if (text.includes("staff_sample_claim_notification")) return { rows: [{ details: options.claim ?? null }] as unknown as T[] };
      if (text.includes("staff_sample_record_notification")) return { rows: [] as T[] };
      if (text.includes("sample_purge_finish")) return { rows: [{ result: "purged" }] as unknown as T[] };
      return { rows: (options.rows ?? []) as T[] };
    },
    end: async () => undefined,
  };
  const code = await runSamples({
    argv,
    env: { DATABASE_URL: "postgres://unused", SAMPLE_AUDIT_NOTIFY: "audits@tidemark.test", SAMPLE_AUDIT_FROM: "audits@tidemark.test", ...options.env },
    stdout: { write: (chunk) => out.push(chunk) },
    stderr: { write: (chunk) => err.push(chunk) },
    connect: async () => db,
    ...(options.objects === undefined ? {} : { purgeObjects: () => options.objects as PurgeObjects }),
    mailer: () => async (message) => {
      if (options.mailFails) throw new Error("SES refused: secret detail");
      sent.push(message);
    },
  });
  return { code, out: out.join(""), err: err.join(""), queries, sent };
}

describe("dd samples", () => {
  it("lists the requests staff were not told about", async () => {
    const none = await run([]);
    expect(none.code).toBe(0);
    expect(none.out).toBe("Every sample audit notification went out.\n");
    const some = await run([], { rows: [{ id: ID, company: "Harbor Home Goods", email: "dana@harborhome.com", contact_name: "Dana Reyes", notify_status: "failed", attempted: "t", received: "2026-12-16", files: 2 }] });
    expect(some.out).toContain("1 sample audit request with no notification:");
    expect(some.out).toContain(`${ID}  failed  received 2026-12-16  Harbor Home Goods · Dana Reyes <dana@harborhome.com> · 2 PDFs`);
    expect(some.queries[0]?.text).toContain("notify_status = 'failed'");
    expect(some.sent).toHaveLength(0);
  });

  it("claims, sends to the notify address, and records the result", async () => {
    const done = await run(["notify", ID], { claim: details });
    expect(done.code).toBe(0);
    expect(done.sent).toHaveLength(1);
    expect(done.sent[0]).toMatchObject({ to: "audits@tidemark.test", subject: "Sample audit request: Harbor Home Goods" });
    expect(done.queries.map((query) => query.values)).toEqual([[ID], [ID, true]]);
    expect(done.out).toBe("Notification sent to audits@tidemark.test.\n");
  });

  it("sends nothing when the database gives no claim", async () => {
    const none = await run(["notify", ID]);
    expect(none.code).toBe(1);
    expect(none.sent).toHaveLength(0);
    expect(none.queries).toHaveLength(1);
  });

  it("records a failed send, and says so without the SES detail", async () => {
    const failed = await run(["notify", ID], { claim: details, mailFails: true });
    expect(failed.code).toBe(1);
    expect(failed.queries.at(-1)?.values).toEqual([ID, false]);
    expect(failed.err).toBe("The notification was not sent. It is still listed by dd samples.\n");
  });

  it("refuses bad arguments and missing settings before the database", async () => {
    expect((await run(["notify"])).err).toContain("notify needs a submission id.");
    expect((await run(["notify", "nope"])).err).toContain("notify needs a submission id.");
    expect((await run(["remove"])).err).toContain("Usage: dd samples");
    expect((await run(["purge", ID])).err).toContain("Usage: dd samples");
    expect((await run(["notify", ID, "extra"])).err).toContain("Usage: dd samples");
    const noNotify = await run(["notify", ID], { env: { SAMPLE_AUDIT_NOTIFY: "" }, claim: details });
    expect(noNotify.err).toContain("SAMPLE_AUDIT_NOTIFY");
    expect(noNotify.queries).toHaveLength(0);
    expect((await run([], { env: { DATABASE_URL: "" } })).err).toContain("DATABASE_URL is not set.");
  });

  it("purge runs the worker's step once: stored versions first, then the database", async () => {
    const prefix = `samples/kept/${ID}/`;
    const deleted: string[] = [];
    let left = [{ key: `${prefix}f/a.pdf`, versionId: "v1" }];
    const objects: PurgeObjects = {
      listVersions: async () => left,
      deleteVersions: async (versions) => {
        deleted.push(...versions.map((item) => item.versionId));
        left = [];
      },
    };
    const env = { DD_BUCKET: "bucket", AWS_REGION: "us-east-2" };
    const done = await run(["purge"], { env, objects, rows: [{ target_submission: ID, target_stage: "day30", target_prefixes: [prefix] }] });
    expect(done.code).toBe(0);
    expect(deleted).toEqual(["v1"]);
    expect(done.queries.map((query) => query.text.includes("sample_purge_finish") ? query.values : null).filter(Boolean)).toEqual([[ID, "day30", [prefix], 1]]);
    expect(done.out).toContain("1 deleted, 0 failed.");

    const nothing = await run(["purge"], { env, objects, rows: [] });
    expect(nothing.out).toBe("Nothing is due for deletion.\n");
    expect((await run(["purge"], { env: { DD_BUCKET: "" }, objects })).err).toContain("DD_BUCKET is not set.");
    expect((await run(["purge"], { env: { DD_BUCKET: "bucket", AWS_REGION: "" } })).err).toContain("AWS_REGION is not set.");

    const failing: PurgeObjects = { listVersions: async () => [{ key: `${prefix}f/a.pdf`, versionId: "v1" }], deleteVersions: async () => Promise.reject(new Error("AccessDenied")) };
    const failed = await run(["purge"], { env, objects: failing, rows: [{ target_submission: ID, target_stage: "day30", target_prefixes: [prefix] }] });
    expect(failed.code).toBe(1);
    expect(failed.queries.some((query) => query.text.includes("sample_purge_finish"))).toBe(false);
  });
});
