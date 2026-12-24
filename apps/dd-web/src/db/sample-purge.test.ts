import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { customerConfigSchema, realPdfLimits } from "dd-core";
import { stringifyCustomerConfig } from "dd-core/config-write";
import { appDatabaseUrl, testDatabaseUrl } from "./guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./test-role";
import { closeFile } from "../file-closure";
import { recordApproval, recordBillingParty } from "../review-data";
import { runCustomerChecks } from "../rules-run";
import { readPurgeDeadline, readSampleDetail } from "../samples";
import { insertSettingsVersion } from "../settings";
import { sampleIntakeNext, type SampleObjects } from "../../../dd-worker/src/sample-intake";
import { claimNext, finishRun, runCustomerLive } from "../../../dd-worker/src/queue";
import { assembleRead } from "../../../dd-worker/src/read";
import { pagesFromFixture, textOf } from "../../../dd-worker/src/synthetic-pages";
import { purgeDueSamples, type PurgeObjects, type StoredVersion } from "../../../dd-worker/src/sample-purge";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MISSING_PDF = new Uint8Array(fs.readFileSync(path.resolve(webRoot, "../../fixtures/synthetic/missing_elements.pdf")));
const REVIEWER = "staff-sub-1";
const ADA = { sub: REVIEWER, name: "Ada" };
const SAMPLE_TABLES = `"ReportExportLocation", "SampleConversionCopy", "SampleConversion", "SamplePurge", "SampleIntake", "SampleDecision", "SampleProspect", "SampleFile", "SampleSubmission"`;

type Seeded = { id: string; files: { id: string; key: string; version: string; bytes: Uint8Array }[] };
type Sample = { submission: string; customer: string; invoice: string; seeded: Seeded };

/** A versioned bucket in memory: every key keeps each version, and delete markers count as versions. */
class Bucket implements PurgeObjects {
  versions = new Map<string, string[]>();
  failAfter: number | null = null;
  keepOne = false;
  deleted = 0;

  add(key: string, version: string): void {
    this.versions.set(key, [...(this.versions.get(key) ?? []), version]);
  }

  count(prefix = ""): number {
    let total = 0;
    for (const [key, list] of this.versions) if (key.startsWith(prefix)) total += list.length;
    return total;
  }

  async listVersions(prefix: string): Promise<StoredVersion[]> {
    const found: StoredVersion[] = [];
    for (const [key, list] of this.versions) if (key.startsWith(prefix)) for (const versionId of list) found.push({ key, versionId });
    return found;
  }

  async deleteVersions(items: StoredVersion[]): Promise<void> {
    for (const [index, item] of items.entries()) {
      if (this.failAfter !== null && index >= this.failAfter) throw new Error("S3 refused the delete.");
      if (this.keepOne && index === items.length - 1) continue;
      const list = (this.versions.get(item.key) ?? []).filter((version) => version !== item.versionId);
      if (list.length === 0) this.versions.delete(item.key);
      else this.versions.set(item.key, list);
      this.deleted += 1;
    }
  }

  objects(): SampleObjects {
    return { getVersion: async (key, version) => (this.versions.get(key)?.includes(version) ? MISSING_PDF : null) };
  }
}

describe("sample audit data purge", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let worker: Pool;
  let bucket: Bucket;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_sample_purge_test";
    ownerUrl = base.toString();
    await ensureDatabase(ownerUrl);
    await ensureRoles(ownerUrl);
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: webRoot,
      env: { ...process.env, DATABASE_URL: ownerUrl },
      stdio: "inherit",
    });
    owner = new Client({ connectionString: ownerUrl });
    await owner.connect();
    await allowDdAppLogin(owner);
    app = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    await app.connect();
    worker = new Pool({ connectionString: appDatabaseUrl(ownerUrl), max: 3 });
  }, 60_000);

  afterAll(async () => {
    await worker?.end();
    await app?.end();
    await owner?.end();
  });

  beforeEach(async () => {
    // The proof table is append-only, so a test resets it the way only the owner can: with triggers off.
    await owner.query(`SET session_replication_role = replica`);
    await owner.query(`TRUNCATE TABLE ${SAMPLE_TABLES}, "ProcessingRun", "Document", "AuditEvent", "PortalUser",
      "CustomerConfigVersion", "Biller", "Customer" CASCADE`);
    await owner.query(`SET session_replication_role = DEFAULT`);
    bucket = new Bucket();
  });

  /** A received submission with passed files whose kept copies are in the bucket (plus an older stray attempt). */
  async function seedSubmission(options: { company?: string; email?: string; files?: number; receivedDaysAgo?: number; status?: "received" | "open" } = {}): Promise<Seeded> {
    const status = options.status ?? "received";
    const days = options.receivedDaysAgo ?? 0;
    const inserted = await owner.query<{ id: string }>(
      `INSERT INTO "SampleSubmission" (token_hash, email, contact_name, company, ip_hash, status, statement_version, finalized_at, created_at)
       VALUES ($1, $2, 'Dana Reyes', $3, $4, $5, 'v1',
               CASE WHEN $5 = 'open' THEN NULL ELSE now() - make_interval(days => $6) END, now() - make_interval(days => $6))
       RETURNING id`,
      [randomBytes(32), options.email ?? "dana@acme-imports.com", options.company ?? "Acme Imports, Inc.", "a".repeat(64), status, days],
    );
    const id = inserted.rows[0]?.id ?? "";
    const files: Seeded["files"] = [];
    if (status !== "received") return { id, files };
    for (let position = 1; position <= (options.files ?? 1); position += 1) {
      const fileId = randomUUID();
      const key = `samples/kept/${id}/${fileId}/${randomUUID()}.pdf`;
      const version = `kept-${position}-${randomUUID()}`;
      await owner.query(
        `INSERT INTO "SampleFile" (id, submission_id, position, file_name, declared_size, state, byte_size,
                                   incoming_version, storage_key, kept_version, checked_at)
         VALUES ($1, $2, $3, $4, $5, 'passed', $5, 'incoming-1', $6, $7, now())`,
        [fileId, id, position, `SL-${position}.pdf`, MISSING_PDF.byteLength, key, version],
      );
      bucket.add(key, version);
      // A late copy from an attempt that lost its lease (its own key, which no row names), and a noncurrent
      // version: the purge finds both.
      bucket.add(`samples/kept/${id}/${fileId}/${randomUUID()}.pdf`, `stray-${position}`);
      bucket.add(key, `noncurrent-${position}`);
      files.push({ id: fileId, key, version, bytes: MISSING_PDF });
    }
    return { id, files };
  }

  const seenNow = async (submission: string) =>
    (await app.query<{ seen: string }>(`SELECT staff_sample_matches_seen($1::uuid) AS seen`, [submission])).rows[0]?.seen ?? "";

  async function accept(submission: string, note: string | null = "The invoices show Sample Line charges."): Promise<string> {
    const result = await app.query<{ customer: string }>(`SELECT staff_sample_process($1::uuid, $2, 'Ada', $3, $4) AS customer`, [
      submission,
      REVIEWER,
      note,
      await seenNow(submission),
    ]);
    return result.rows[0]?.customer ?? "";
  }

  const decline = async (submission: string, note: string | null = "Second request this month.") =>
    app.query(`SELECT staff_sample_decline($1::uuid, $2, 'Ada', 'repeat', $3, $4)`, [submission, REVIEWER, note, await seenNow(submission)]);

  /** Accept & process, intake, read, review, check-only approval and the checks: rows in most pipeline tables. */
  async function auditedSample(options: { company?: string; email?: string } = {}): Promise<Sample> {
    const seeded = await seedSubmission({ ...options, files: 1 });
    const customer = await accept(seeded.id);
    expect(await sampleIntakeNext({ pool: worker, leaseSeconds: 300, objects: bucket.objects(), limits: realPdfLimits({}), log: () => undefined })).toBe(
      "accepted",
    );
    const claimed = await claimNext(worker, 900);
    if (claimed === null || claimed.kind !== "extract" || claimed.customerId !== customer) throw new Error("no extract run");
    await finishRun(worker, claimed, readOf("missing_elements"));
    const invoice = (await owner.query<{ id: string }>(`SELECT id FROM "Invoice" WHERE customer_id = $1`, [customer])).rows[0]?.id ?? "";

    const base = (await owner.query<{ config: Record<string, unknown> }>(`SELECT config FROM "CustomerConfigVersion" WHERE customer_id = $1`, [customer])).rows[0]?.config ?? {};
    const yaml = stringifyCustomerConfig(
      customerConfigSchema.parse({ ...base, audit_parties: ["sample_line"], billing_party_kinds: { sample_line: "ocean_carrier" }, party_names: { sample_line: "Sample Line" } }),
    );
    const settings = await insertSettingsVersion(sqlOf(app), { customerId: customer, yaml, actor: "Ada" });
    if (!settings.ok) throw new Error(JSON.stringify(settings.problems));
    const revision = async () => Number((await owner.query<{ r: string }>(`SELECT review_revision::text AS r FROM "Invoice" WHERE id = $1`, [invoice])).rows[0]?.r);
    const absent = await owner.query<{ element_key: string }>(`SELECT element_key FROM "ElementValue" WHERE invoice_id = $1 AND state = 'suggested_absent' ORDER BY element_key`, [invoice]);
    for (const row of absent.rows) {
      await app.query(`SELECT record_element_state($1::uuid, $2::uuid, $3::bigint, $4, 'confirm_absent', NULL, NULL, NULL, NULL, NULL, $5, $6)`, [
        customer,
        invoice,
        await revision(),
        row.element_key,
        ADA.sub,
        ADA.name,
      ]);
    }
    const pages = (await owner.query<{ page_count: number }>(`SELECT page_count FROM "Invoice" WHERE id = $1`, [invoice])).rows[0]?.page_count ?? 0;
    for (let page = 1; page <= pages; page += 1) await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, $4)`, [customer, invoice, ADA.sub, page]);
    await app.query(`SELECT record_review_time($1::uuid, $2::uuid, $3, $4::uuid, 1, 60)`, [customer, invoice, ADA.sub, randomUUID()]);
    expect(
      await recordBillingParty(sqlOf(app), { invoiceId: invoice, expectedRevision: await revision(), partyId: "sample_line", actor: ADA.name, reviewerSub: ADA.sub, at: new Date().toISOString(), backfill: false }),
    ).toEqual({ ok: true });
    expect(
      await recordApproval(sqlOf(app), { invoiceId: invoice, reviewer: ADA, expectedRevision: await revision(), partyId: "sample_line", settingsVersion: settings.version }),
    ).toEqual({ ok: true });
    await runCustomerChecks(sqlOf(app), customer);
    return { submission: seeded.id, customer, invoice, seeded };
  }

  const expire = (submission: string, days = 31) =>
    owner.query(
      `UPDATE "SampleSubmission"
       SET finalized_at = CASE WHEN finalized_at IS NULL THEN NULL ELSE now() - make_interval(days => $2) END,
           created_at = now() - make_interval(days => $2)
       WHERE id = $1`,
      [
      submission,
      days,
    ]);

  const purge = () => purgeDueSamples({ pool: worker, objects: bucket, log: () => undefined });

  /** A prospect's day-30 prefixes: its kept files, then its sample reports (E3b-1a). */
  const prefixesOf = (sample: { submission: string; customer: string }) => [
    `samples/kept/${sample.submission}/`,
    `samples/reports/${sample.customer}/`,
    `samples/converting/${sample.submission}/`,
  ];

  /** Rows per table with a customer_id, for one customer. The proof table is not the customer's data. */
  async function rowsOf(customer: string): Promise<Record<string, number>> {
    const tables = (await customerTables()).filter((table) => table !== "SamplePurge");
    const counts: Record<string, number> = {};
    for (const table of tables) {
      const row = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${table}" WHERE customer_id = $1`, [customer]);
      counts[table] = row.rows[0]?.n ?? 0;
    }
    return counts;
  }

  async function customerTables(): Promise<string[]> {
    const rows = await owner.query<{ table_name: string }>(
      `SELECT c.table_name FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
       WHERE c.table_schema = 'public' AND c.column_name = 'customer_id' ORDER BY c.table_name`,
    );
    return rows.rows.map((row) => row.table_name);
  }

  async function proofOf(submission: string, stage: string) {
    return (await owner.query<{ customer_id: string | null; counts: Record<string, number> }>(
      `SELECT customer_id, counts FROM "SamplePurge" WHERE submission_id = $1 AND stage = $2`,
      [submission, stage],
    )).rows[0];
  }

  it("deletes an expired prospect in full: every stored version first, then every row, with one proof row", async () => {
    const sample = await auditedSample();
    // A second, untouched prospect and a real customer.
    const other = await auditedSample({ company: "Other Co", email: "lee@other.com" });
    const real = (await owner.query<{ id: string }>(`INSERT INTO "Customer" (config_id, display_name) VALUES ('harbor_home', 'Harbor Home Goods') RETURNING id`)).rows[0]?.id ?? "";
    const before = await rowsOf(sample.customer);
    const otherBefore = await rowsOf(other.customer);
    // Most pipeline tables hold rows for this prospect, so the purge is exercised on them, not just counted.
    const filled = Object.entries(before).filter(([, n]) => n > 0).map(([table]) => table);
    for (const table of ["Document", "Invoice", "ElementValue", "ElementValueOrigin", "ChargeLine", "ChargeLineOrigin", "ProcessingRun", "Finding", "FindingStatus", "PageAcknowledgement", "ReviewTime", "Biller", "CustomerConfigVersion", "AuditEvent", "SampleIntake", "SampleProspect"]) {
      expect(filled, table).toContain(table);
    }
    expect(sample.seeded.files).toHaveLength(1);
    const prefix = `samples/kept/${sample.submission}/`;
    expect(bucket.count(prefix)).toBe(3);

    await expire(sample.submission);
    expect(await purge()).toEqual({ purged: 1, done: 0, failed: 0 });

    // Storage: every version under the submission's prefix, the stray attempt and the noncurrent version included.
    expect(bucket.count(prefix)).toBe(0);
    expect(bucket.count(`samples/kept/${other.submission}/`)).toBe(3);
    // Rows: nothing with this customer id is left in any table, and the Customer row is gone.
    expect(Object.values(await rowsOf(sample.customer)).every((n) => n === 0)).toBe(true);
    expect((await owner.query(`SELECT count(*)::int AS n FROM "Customer" WHERE id = $1`, [sample.customer])).rows[0]).toEqual({ n: 0 });
    // The proof: ids, a time and counts that equal what was there.
    const proof = await proofOf(sample.submission, "day30");
    expect(proof?.customer_id).toBe(sample.customer);
    for (const [table, n] of Object.entries(before)) if (table !== "SampleSubmission") expect(proof?.counts[table] ?? 0, table).toBe(n);
    expect(proof?.counts).toMatchObject({ Customer: 1, s3_versions: 3, decision_note: 1 });
    const columns = Object.keys((await owner.query(`SELECT * FROM "SamplePurge" LIMIT 1`)).rows[0] ?? {}).sort();
    expect(columns).toEqual(["counts", "customer_id", "id", "purge_xid", "purged_at", "stage", "submission_id"]);
    expect(JSON.stringify(proof)).not.toMatch(/Acme|Dana|acme-imports|SL-1|Sample Line/);
    // What stays for 12 months: the submission details for repeat detection, the decision without its note.
    const decision = (await owner.query(`SELECT decision, note, matches FROM "SampleDecision" WHERE submission_id = $1`, [sample.submission])).rows[0];
    expect(decision).toMatchObject({ decision: "accepted", note: null });
    expect((await owner.query(`SELECT company, file_name FROM "SampleSubmission" s JOIN "SampleFile" f ON f.submission_id = s.id WHERE s.id = $1`, [sample.submission])).rows).toEqual([
      { company: "Acme Imports, Inc.", file_name: "SL-1.pdf" },
    ]);
    // Readers: history and the staff page say expired and when it was deleted; the worker no longer calls it live.
    expect((await owner.query(`SELECT sample_history_status($1::uuid) AS s`, [sample.submission])).rows[0]).toEqual({ s: "expired" });
    const detail = await readSampleDetail(sqlOf(app), sample.submission);
    expect(detail).toMatchObject({ stage: "expired", customerId: null });
    expect(detail?.filesDeletedAt).not.toBeNull();
    expect(await runCustomerLive(worker, sample.customer)).toBe(false);
    // The other prospect and the real customer are untouched.
    expect(await rowsOf(other.customer)).toEqual(otherBefore);
    expect((await owner.query(`SELECT count(*)::int AS n FROM "Customer" WHERE id = $1`, [real])).rows[0]).toEqual({ n: 1 });

    // Rerunning is a no-op: nothing is listed, and finishing the same step again changes nothing.
    expect(await purge()).toEqual({ purged: 0, done: 0, failed: 0 });
    expect((await app.query(`SELECT sample_purge_finish($1::uuid, 'day30', $2::text[], 0) AS r`, [sample.submission, [prefix]])).rows[0]).toEqual({ r: "done" });
    expect((await owner.query(`SELECT count(*)::int AS n FROM "SamplePurge"`)).rows[0]).toEqual({ n: 1 });
  }, 120_000);

  it("leaves an unexpired prospect and a converted customer untouched, and never lists them", async () => {
    const active = await auditedSample();
    const activeBefore = await rowsOf(active.customer);
    await expire(active.submission, 29);
    const converted = await auditedSample({ company: "Converted Co", email: "kim@converted.com" });
    await convert(converted.customer);
    await expire(converted.submission, 45);
    const convertedBefore = await rowsOf(converted.customer);

    expect(await purge()).toEqual({ purged: 0, done: 0, failed: 0 });
    expect(await rowsOf(active.customer)).toEqual(activeBefore);
    expect(await rowsOf(converted.customer)).toEqual(convertedBefore);
    expect(bucket.count(`samples/kept/${active.submission}/`)).toBe(3);
    expect(bucket.count(`samples/kept/${converted.submission}/`)).toBe(3);
    expect((await app.query(`SELECT count(*)::int AS n FROM sample_purge_targets()`)).rows[0]).toEqual({ n: 0 });

    // Called directly anyway: refused for both, and nothing is written.
    await expectCode(app.query(`SELECT sample_purge_finish($1::uuid, 'day30', $2::text[], 0)`, [active.submission, prefixesOf(active)]), "42501");
    await expectCode(app.query(`SELECT sample_purge_finish($1::uuid, 'day30', $2::text[], 0)`, [converted.submission, prefixesOf(converted)]), "42501");
    expect((await owner.query(`SELECT count(*)::int AS n FROM "SamplePurge"`)).rows[0]).toEqual({ n: 0 });
  }, 120_000);

  it("refuses a real customer even when the deleting function is called directly, and dd_app cannot call it", async () => {
    const real = (await owner.query<{ id: string }>(`INSERT INTO "Customer" (config_id, display_name) VALUES ('harbor_home', 'Harbor Home Goods') RETURNING id`)).rows[0]?.id ?? "";
    await owner.query("BEGIN");
    try {
      await expect(owner.query(`SELECT sample_purge_prospect($1::uuid)`, [real])).rejects.toThrow("A customer's data is never deleted by the sample purge.");
    } finally {
      await owner.query("ROLLBACK");
    }
    // An expired prospect without a proof row from this transaction is refused too: not part of a purge.
    const sample = await auditedSample();
    await expire(sample.submission);
    await owner.query("BEGIN");
    try {
      await expect(owner.query(`SELECT sample_purge_prospect($1::uuid)`, [sample.customer])).rejects.toThrow("Only the sample data purge deletes a prospect.");
    } finally {
      await owner.query("ROLLBACK");
    }
    // dd_app: no direct call, no proof row of its own, no change to one.
    await expectCode(app.query(`SELECT sample_purge_prospect($1::uuid)`, [sample.customer]), "42501");
    await expectCode(
      app.query(`INSERT INTO "SamplePurge" (stage, submission_id, customer_id, counts) VALUES ('day30', $1, $2, '{}')`, [sample.submission, sample.customer]),
      "42501",
    );
    expect(await purge()).toEqual({ purged: 1, done: 0, failed: 0 });
    await expectCode(app.query(`UPDATE "SamplePurge" SET counts = '{}'`), "42501");
    await expectCode(app.query(`DELETE FROM "SamplePurge"`), "42501");
    // Not even the owner may change or delete a proof row.
    await expectCode(owner.query(`UPDATE "SamplePurge" SET counts = '{}'`), "42501");
    await expectCode(owner.query(`DELETE FROM "SamplePurge"`), "42501");
    // A proof row can never be written for a customer or for an active prospect, even by the owner.
    const active = await auditedSample({ company: "Active Co", email: "a@active.com" });
    await expectCode(
      owner.query(`INSERT INTO "SamplePurge" (stage, submission_id, customer_id, counts) VALUES ('day30', $1, $2, '{}')`, [active.submission, active.customer]),
      "42501",
    );
    await expectCode(
      owner.query(`INSERT INTO "SamplePurge" (stage, submission_id, customer_id, counts) VALUES ('day30', $1, $2, '{}')`, [active.submission, real]),
      "42501",
    );
    await expectCode(
      owner.query(`INSERT INTO "SamplePurge" (stage, submission_id, customer_id, counts, purge_xid) VALUES ('day30', $1, $2, '{}', '1')`, [
        active.submission,
        active.customer,
      ]),
      "42501",
    );
  }, 120_000);

  it("lets a delete through only for the exact prospect and transaction being purged", async () => {
    const first = await auditedSample();
    const second = await auditedSample({ company: "Second Co", email: "b@second.com" });
    await expire(first.submission);
    await expire(second.submission);
    // Outside a purge every guarded delete is still refused, for the owner too.
    await expect(owner.query(`DELETE FROM "ChargeLine" WHERE customer_id = $1`, [first.customer])).rejects.toThrow("A charge line cannot be deleted.");
    await expect(owner.query(`DELETE FROM "ElementValueOrigin" WHERE customer_id = $1`, [first.customer])).rejects.toThrow();
    await expect(owner.query(`DELETE FROM "SampleProspect" WHERE customer_id = $1`, [first.customer])).rejects.toThrow("SampleProspect rows cannot be changed or deleted.");
    await expect(owner.query(`UPDATE "SampleDecision" SET note = NULL WHERE submission_id = $1`, [first.submission])).rejects.toThrow();

    // In the purge's own transaction, right after it: the second prospect's rows are still refused.
    const client = await worker.connect();
    try {
      await client.query("BEGIN");
      bucket.versions.clear();
      expect((await client.query(`SELECT sample_purge_finish($1::uuid, 'day30', $2::text[], 0) AS r`, [first.submission, prefixesOf(first)])).rows[0]).toEqual({
        r: "purged",
      });
      await expect(client.query(`DELETE FROM "ChargeLine" WHERE customer_id = $1`, [second.customer])).rejects.toThrow("A charge line cannot be deleted.");
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    // That rollback took the proof row with it: nothing was recorded and nothing was deleted.
    expect(await proofOf(first.submission, "day30")).toBeUndefined();
    expect((await owner.query(`SELECT count(*)::int AS n FROM "Customer" WHERE id = $1`, [first.customer])).rows[0]).toEqual({ n: 1 });
  }, 120_000);

  it("never records a purge until storage and rows are both deleted, and a retry after a partial S3 delete is safe", async () => {
    const seeded = await seedSubmission({ files: 2 });
    const customer = await accept(seeded.id);
    await expire(seeded.id);
    const prefix = `samples/kept/${seeded.id}/`;
    expect(bucket.count(prefix)).toBe(6);

    // S3 refuses part way: nothing is recorded and every row stays.
    bucket.failAfter = 2;
    expect(await purge()).toEqual({ purged: 0, done: 0, failed: 1 });
    expect(bucket.count(prefix)).toBe(4);
    expect(await proofOf(seeded.id, "day30")).toBeUndefined();
    expect((await owner.query(`SELECT count(*)::int AS n FROM "Customer" WHERE id = $1`, [customer])).rows[0]).toEqual({ n: 1 });

    // S3 says it deleted everything but one version is still listed: still not recorded.
    bucket.failAfter = null;
    bucket.keepOne = true;
    expect(await purge()).toEqual({ purged: 0, done: 0, failed: 1 });
    expect(bucket.count(prefix)).toBe(1);
    expect(await proofOf(seeded.id, "day30")).toBeUndefined();

    // The next run finishes the job.
    bucket.keepOne = false;
    expect(await purge()).toEqual({ purged: 1, done: 0, failed: 0 });
    expect(bucket.count(prefix)).toBe(0);
    expect(await proofOf(seeded.id, "day30")).toMatchObject({ customer_id: customer, counts: { s3_versions: 1 } });

    // The database refuses a finish that names any other prefix than the one it listed.
    const other = await seedSubmission({ company: "Other Co", email: "o@other.com" });
    await expire(other.id);
    for (const cleared of [[], ["documents/"], [`samples/kept/${seeded.id}/`], [`samples/kept/${other.id}/`, "reports/"]]) {
      await expectCode(app.query(`SELECT sample_purge_finish($1::uuid, 'day30', $2::text[], 0)`, [other.id, cleared]), "22023");
    }
  }, 120_000);

  it("stops one prospect whose dispute or portal tables are not empty, and still deletes the others", async () => {
    const bad = await auditedSample();
    const good = await auditedSample({ company: "Good Co", email: "g@good.com" });
    // A prospect can never get a portal user (prospect_refused). Forced in here with triggers off.
    await owner.query(`SET session_replication_role = replica`);
    await owner.query(`INSERT INTO "PortalUser" (customer_id, email, cognito_sub) VALUES ($1, 'x@acme-imports.com', 'sub-x')`, [bad.customer]);
    await owner.query(`SET session_replication_role = DEFAULT`);
    const badBefore = await rowsOf(bad.customer);
    await expire(bad.submission);
    await expire(good.submission);
    expect(await purge()).toEqual({ purged: 1, done: 0, failed: 1 });
    expect(await rowsOf(bad.customer)).toEqual(badBefore);
    expect(await proofOf(bad.submission, "day30")).toBeUndefined();
    expect(await proofOf(good.submission, "day30")).toBeDefined();
    // Still due, so the staff page shows it as overdue.
    expect(await readPurgeDeadline(sqlOf(app))).not.toBeNull();
  }, 120_000);

  it("clears the note of a request declined for 'other' and keeps the reason; staff still need a note to decline for 'other'", async () => {
    const declined = await seedSubmission({ company: "Other Co", email: "o@other.com" });
    // Staff still need a note: the function refuses, and so does the constraint for any other writer.
    await expect(
      app.query(`SELECT staff_sample_decline($1::uuid, $2, 'Ada', 'other', NULL, $3)`, [declined.id, REVIEWER, await seenNow(declined.id)]),
    ).rejects.toThrow("Say why in the note.");
    await expect(
      owner.query(
        `INSERT INTO "SampleDecision" (submission_id, decision, reason, note, decided_by, decided_by_name) VALUES ($1, 'declined', 'other', NULL, 'x', 'x')`,
        [declined.id],
      ),
    ).rejects.toThrow("SampleDecision_other_note_check");
    // No decision arrives with its note already marked deleted.
    await expect(
      owner.query(
        `INSERT INTO "SampleDecision" (submission_id, decision, reason, note, note_deleted_at, decided_by, decided_by_name)
         VALUES ($1, 'declined', 'other', NULL, now(), 'x', 'x')`,
        [declined.id],
      ),
    ).rejects.toThrow("A new decision cannot have a deleted note.");
    await app.query(`SELECT staff_sample_decline($1::uuid, $2, 'Ada', 'other', 'Asked us to stop.', $3)`, [
      declined.id,
      REVIEWER,
      await seenNow(declined.id),
    ]);
    // Outside the purge the note cannot be cleared, even with the deletion time set.
    await expect(
      owner.query(`UPDATE "SampleDecision" SET note = NULL, note_deleted_at = now() WHERE submission_id = $1`, [declined.id]),
    ).rejects.toThrow("SampleDecision rows cannot be changed or deleted.");

    await expire(declined.id);
    expect(await purge()).toEqual({ purged: 1, done: 0, failed: 0 });
    const row = (await owner.query<{ reason: string; note: string | null; deleted: boolean }>(
      `SELECT reason, note, note_deleted_at IS NOT NULL AS deleted FROM "SampleDecision" WHERE submission_id = $1`,
      [declined.id],
    )).rows[0];
    expect(row).toEqual({ reason: "other", note: null, deleted: true });
    expect(await proofOf(declined.id, "day30")).toMatchObject({ counts: { decision_note: 1 } });
    const detail = await readSampleDetail(sqlOf(app), declined.id);
    expect(detail?.decision).toMatchObject({ reason: "other", note: null, noteDeleted: true });
  });

  it("refuses a staff decision once the request's 30-day step is done", async () => {
    const waiting = await seedSubmission({ company: "Late Co", email: "l@late.com" });
    await expire(waiting.id);
    expect(await purge()).toEqual({ purged: 1, done: 0, failed: 0 });
    const seen = await seenNow(waiting.id);
    await expect(app.query(`SELECT staff_sample_decline($1::uuid, $2, 'Ada', 'repeat', NULL, $3)`, [waiting.id, REVIEWER, seen])).rejects.toThrow(
      "It can no longer be decided.",
    );
    // Accept & process refuses on its own day-10 rule first; the insert guard refuses any writer that gets past it.
    await expect(app.query(`SELECT staff_sample_process($1::uuid, $2, 'Ada', NULL, $3)`, [waiting.id, REVIEWER, seen])).rejects.toThrow();
    await expect(
      owner.query(
        `INSERT INTO "SampleDecision" (submission_id, decision, decided_by, decided_by_name) VALUES ($1, 'accepted', 'x', 'x')`,
        [waiting.id],
      ),
    ).rejects.toThrow("It can no longer be decided.");
    expect((await owner.query(`SELECT count(*)::int AS n FROM "SampleDecision" WHERE submission_id = $1`, [waiting.id])).rows[0]).toEqual({ n: 0 });
    const detail = await readSampleDetail(sqlOf(app), waiting.id);
    expect(detail?.filesDeletedAt).not.toBeNull();
  });

  describe("conversion and the purge", () => {
    it("a prospect cannot become a customer once its 30 days have passed", async () => {
      const seeded = await seedSubmission();
      const customer = await accept(seeded.id);
      await expectCode(owner.query(`UPDATE "Customer" SET kind = 'customer' WHERE id = $1`, [customer]), "42501");
      await expire(seeded.id);
      await expect(owner.query(`UPDATE "Customer" SET kind = 'customer' WHERE id = $1`, [customer])).rejects.toThrow(
        "This sample audit has expired. It can no longer become a customer.",
      );
    });

    it("a conversion that holds the Customer row first wins: the purge skips it, then never lists it", async () => {
      const sample = await auditedSample();
      await expire(sample.submission, 29);
      const converting = new Client({ connectionString: ownerUrl });
      await converting.connect();
      try {
        // Stands in for E3b's conversion function, which locks the Customer row and changes kind.
        await converting.query("BEGIN");
        await converting.query(`SET LOCAL session_replication_role = replica`);
        await converting.query(`UPDATE "Customer" SET kind = 'customer' WHERE id = $1`, [sample.customer]);
        // Day 30 passes while the conversion is still open.
        await expire(sample.submission);
        expect(await purge()).toEqual({ purged: 0, done: 0, failed: 0 });
        expect(bucket.count(`samples/kept/${sample.submission}/`)).toBe(3);
        await converting.query("COMMIT");
      } finally {
        await converting.end();
      }
      expect(await purge()).toEqual({ purged: 0, done: 0, failed: 0 });
      expect((await owner.query(`SELECT kind FROM "Customer" WHERE id = $1`, [sample.customer])).rows[0]).toEqual({ kind: "customer" });
      expect(bucket.count(`samples/kept/${sample.submission}/`)).toBe(3);
    }, 120_000);

    it("a purge that holds the Customer row first wins: the conversion then finds no prospect", async () => {
      const sample = await auditedSample();
      await expire(sample.submission);
      const purging = await worker.connect();
      const converting = new Client({ connectionString: ownerUrl });
      await converting.connect();
      try {
        await purging.query("BEGIN");
        expect((await purging.query(`SELECT sample_purge_finish($1::uuid, 'day30', $2::text[], 0) AS r`, [sample.submission, prefixesOf(sample)])).rows[0]).toEqual({
          r: "purged",
        });
        // The conversion waits on the row the purge holds, with the expiry check off as if it had started earlier.
        await converting.query("BEGIN");
        await converting.query(`SET LOCAL session_replication_role = replica`);
        const waiting = converting.query(`UPDATE "Customer" SET kind = 'customer' WHERE id = $1`, [sample.customer]);
        await new Promise((resolve) => setTimeout(resolve, 200));
        await purging.query("COMMIT");
        expect((await waiting).rowCount).toBe(0);
        await converting.query("ROLLBACK");
      } finally {
        purging.release();
        await converting.end();
      }
      expect((await owner.query(`SELECT count(*)::int AS n FROM "Customer" WHERE id = $1`, [sample.customer])).rows[0]).toEqual({ n: 0 });
    }, 120_000);
  });

  // A built sample report for each prospect. The export row is forced in with triggers off (building one needs
  // the worker's report job, covered in sample-processing.test.ts); its key is the real samples/reports/ key.
  let reportSequence = 0;
  const exportFor = async (who: Sample) => {
    const id = randomUUID();
    await owner.query(`SET session_replication_role = replica`);
    await owner.query(
      `INSERT INTO "ReportExport" (id, customer_id, processing_run_id, firm_profile_id, report_number, series, year, sequence, firm_version,
                                   convention, pdf_sha256, csv_sha256, pdf_key, csv_key, created_by)
       SELECT $1, $2, (SELECT id FROM "ProcessingRun" WHERE customer_id = $2 LIMIT 1), gen_random_uuid(), 'TM-2026-' || $3, 'TM', 2026, $3::int,
              1, 'day0', repeat('a', 64), repeat('b', 64), $4, $5, 'sub-ada'`,
      [id, who.customer, ++reportSequence, `samples/reports/${who.customer}/${id}.pdf`, `samples/reports/${who.customer}/${id}.csv`],
    );
    await owner.query(`SET session_replication_role = DEFAULT`);
    bucket.add(`samples/reports/${who.customer}/${id}.pdf`, "pdf");
    bucket.add(`samples/reports/${who.customer}/${id}.pdf`, "pdf again");
    bucket.add(`samples/reports/${who.customer}/${id}.csv`, "csv");
    const email = (await owner.query<{ email: string }>(`SELECT email FROM "SampleSubmission" WHERE id = $1`, [who.submission])).rows[0]?.email;
    const token = randomBytes(32);
    const hash = createHash("sha256").update(token).digest();
    await app.query(`SELECT staff_sample_report_link($1::uuid, $2, $3, $4, $5::bytea)`, [who.submission, ADA.sub, ADA.name, email, hash]);
    return hash;
  };
  const open = async (hash: Buffer, ip: string) => {
    await owner.query("BEGIN");
    await owner.query("SET LOCAL ROLE dd_portal");
    const result = await owner.query<{ r: { outcome: string } }>(`SELECT portal_sample_report_open($1::bytea, $2) AS r`, [hash, ip]);
    await owner.query("COMMIT");
    return result.rows[0]?.r.outcome;
  };
  it("deletes a prospect's sample report with it: its files under samples/reports/, its exports, links and open records", async () => {
    const sample = await auditedSample();
    const other = await auditedSample({ company: "Other Co", email: "lee@other.com" });
    const hash = await exportFor(sample);
    const otherHash = await exportFor(other);
    expect(await open(hash, "a".repeat(64))).toBe("opened");
    expect(await open(otherHash, "a".repeat(64))).toBe("opened");
    expect(await open(randomBytes(32), "b".repeat(64))).toBe("refused");
    const before = await rowsOf(sample.customer);
    expect(before).toMatchObject({ ReportExport: 1, SampleReportLink: 1, SampleReportOpen: 1 });

    // Outside the purge the rows stay put, even for the owner.
    await expect(owner.query(`DELETE FROM "SampleReportOpen" WHERE customer_id = $1`, [sample.customer])).rejects.toThrow("cannot be changed or deleted");
    await expect(owner.query(`DELETE FROM "SampleReportLink" WHERE customer_id = $1`, [sample.customer])).rejects.toThrow("cannot be deleted");

    await expire(sample.submission);
    expect((await app.query(`SELECT target_prefixes FROM sample_purge_targets()`)).rows).toEqual([{ target_prefixes: prefixesOf(sample) }]);
    // The kept files alone are not enough for a prospect.
    await expectCode(app.query(`SELECT sample_purge_finish($1::uuid, 'day30', $2::text[], 0)`, [sample.submission, [`samples/kept/${sample.submission}/`]]), "22023");
    await expectCode(app.query(`SELECT sample_purge_finish($1::uuid, 'day30', $2::text[], 0)`, [sample.submission, [...prefixesOf(sample)].reverse()]), "22023");

    expect(await purge()).toEqual({ purged: 1, done: 0, failed: 0 });
    expect(bucket.count(`samples/reports/${sample.customer}/`)).toBe(0);
    expect(bucket.count(`samples/kept/${sample.submission}/`)).toBe(0);
    expect(Object.values(await rowsOf(sample.customer)).every((n) => n === 0)).toBe(true);
    expect(await proofOf(sample.submission, "day30")).toMatchObject({
      counts: { ReportExport: 1, SampleReportLink: 1, SampleReportOpen: 1, s3_versions: 6 },
    });
    // The other prospect keeps its report, link and files; the unmatched attempt (no prospect) stays as a rate-limit record.
    expect(bucket.count(`samples/reports/${other.customer}/`)).toBe(3);
    expect(await rowsOf(other.customer)).toMatchObject({ ReportExport: 1, SampleReportLink: 1, SampleReportOpen: 1 });
    expect((await owner.query(`SELECT count(*)::int AS n FROM "SampleReportOpen" WHERE customer_id IS NULL`)).rows[0]).toEqual({ n: 1 });
    // The purged link now opens nothing, like any unknown token.
    expect(await open(hash, "c".repeat(64))).toBe("refused");
    expect(await open(otherHash, "c".repeat(64))).toBe("opened");
  }, 120_000);


  it("deletes a prospect's closed files with it, and keeps them outside the purge", async () => {
    const sample = await auditedSample();
    const other = await auditedSample({ company: "Other Co", email: "lee@other.com" });
    const invoiceDoc = (await owner.query<{ id: string }>(`SELECT id FROM "Document" WHERE customer_id = $1`, [sample.customer])).rows[0]?.id ?? "";
    // A second file of the request, stored as the intake stores it, whose read failed; replaced by the one that read.
    const fileId = randomUUID();
    const key = `samples/kept/${sample.submission}/${fileId}/${randomUUID()}.pdf`;
    await owner.query(
      `INSERT INTO "SampleFile" (id, submission_id, position, file_name, declared_size, state, byte_size, incoming_version, storage_key, kept_version, checked_at)
       VALUES ($1, $2, 2, 'SL-2.pdf', 32, 'passed', 32, 'incoming-1', $3, 'kept-1', now())`,
      [fileId, sample.submission, key],
    );
    bucket.add(key, "kept-1");
    const failed = (await owner.query<{ id: string }>(`INSERT INTO "Document" (customer_id, sha256, byte_size, storage_key, storage_version) VALUES ($1, $2, 32, $3, 'kept-1') RETURNING id`, [sample.customer, "d".repeat(64), key])).rows[0]?.id ?? "";
    await owner.query(
      `INSERT INTO "SampleIntake" (file_id, submission_id, customer_id, state, document_id, attempts, finished_at) VALUES ($1, $2, $3, 'accepted', $4, 1, now())`,
      [fileId, sample.submission, sample.customer, failed],
    );
    await owner.query(
      `INSERT INTO "ProcessingRun" (customer_id, document_id, kind, finished_at, attempts, page_records)
       VALUES ($1, $2, 'extract', now(), 3, '[{"page":1,"status":"failed","reason":"download Error 503","ungrounded":[]}]')`,
      [sample.customer, failed],
    );
    const closed = await closeFile(sqlOf(app), { customerId: sample.customer, documentId: failed, outcome: "replaced", reason: "", staffNote: "Staff only", replacements: [invoiceDoc], coversAll: true, reviewer: ADA });
    expect(closed).toMatchObject({ ok: true });
    const before = await rowsOf(sample.customer);
    expect(before).toMatchObject({ FileClosure: 1, FileReplacement: 1 });
    // Outside the purge the rows stay put, even for the owner.
    await expect(owner.query(`DELETE FROM "FileReplacement" WHERE customer_id = $1`, [sample.customer])).rejects.toThrow("A file replacement is kept.");
    await expect(owner.query(`DELETE FROM "FileClosure" WHERE customer_id = $1`, [sample.customer])).rejects.toThrow("A file closure is kept.");

    await expire(sample.submission);
    expect(await purge()).toEqual({ purged: 1, done: 0, failed: 0 });
    expect(Object.values(await rowsOf(sample.customer)).every((n) => n === 0)).toBe(true);
    expect(await proofOf(sample.submission, "day30")).toMatchObject({ counts: { FileClosure: 1, FileReplacement: 1 } });
    expect(JSON.stringify(await proofOf(sample.submission, "day30"))).not.toContain("Staff only");
    expect(await rowsOf(other.customer)).toMatchObject({ FileClosure: 0, Document: 1 });
  }, 120_000);

  it("deletes report attempts that matched no link once they are 24 hours old, and keeps the rate limit", async () => {
    const sample = await auditedSample();
    const hash = await exportFor(sample);
    expect(await open(hash, "a".repeat(64))).toBe("opened");
    const guesser = "b".repeat(64);
    for (let attempt = 0; attempt < 10; attempt += 1) expect(await open(randomBytes(32), guesser)).toBe("refused");
    // Older attempts, as the table holds them after a day: unmatched ones and one that matched the link.
    const linkId = (await owner.query<{ id: string }>(`SELECT id FROM "SampleReportLink"`)).rows[0]?.id ?? "";
    await owner.query(
      `INSERT INTO "SampleReportOpen" (link_id, customer_id, ip_hash, outcome, at)
       VALUES (NULL, NULL, $1, 'refused', now() - interval '25 hours'), (NULL, NULL, $1, 'limited', now() - interval '3 days'),
              (NULL, NULL, $1, 'refused', now() - interval '23 hours'), ($2, $3, $1, 'opened', now() - interval '3 days')`,
      ["c".repeat(64), linkId, sample.customer],
    );
    // Nobody deletes a recent unmatched attempt, or one that matched a link, outside the purge.
    await expect(owner.query(`DELETE FROM "SampleReportOpen" WHERE link_id IS NULL AND at > now() - interval '1 hour'`)).rejects.toThrow("cannot be changed or deleted");
    await expectCode(app.query(`DELETE FROM "SampleReportOpen"`), "42501");

    // The hourly purge step, with no sample due, deletes exactly the two unmatched attempts older than 24 hours.
    expect(await purge()).toEqual({ purged: 0, done: 0, failed: 0 });
    const left = await owner.query<{ link: boolean; outcome: string; old: boolean }>(
      `SELECT link_id IS NOT NULL AS link, outcome, at < now() - interval '24 hours' AS old FROM "SampleReportOpen" ORDER BY at, outcome`,
    );
    expect(left.rows.filter((row) => !row.link && row.old)).toEqual([]);
    expect(left.rows.filter((row) => row.link)).toHaveLength(2);
    expect(left.rows.filter((row) => !row.link)).toHaveLength(11);
    // The guesser's last hour is untouched, so the limit still holds; another IP still opens the report.
    expect(await open(hash, guesser)).toBe("limited");
    expect(await open(hash, "d".repeat(64))).toBe("opened");
    expect((await app.query(`SELECT sample_purge_report_attempts() AS n`)).rows[0]).toEqual({ n: 0 });
  }, 120_000);

  it("keeps no copy of the requester's email after a converted customer's 12-month step", async () => {
    const sample = await auditedSample({ company: "Converted Co", email: "kim@converted.com" });
    const hash = await exportFor(sample);
    expect(await open(hash, "a".repeat(64))).toBe("opened");
    const linkId = (await owner.query<{ id: string }>(`SELECT id FROM "SampleReportLink"`)).rows[0]?.id ?? "";
    await app.query(`SELECT staff_sample_report_link_sent($1::uuid, $2, $3)`, [linkId, ADA.sub, ADA.name]);
    await convert(sample.customer);
    // Every table, every column, as text: where does the address appear?
    const holders = async () => {
      const tables = await owner.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> '_prisma_migrations' ORDER BY table_name`,
      );
      const found: string[] = [];
      for (const { table_name } of tables.rows) {
        const hit = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${table_name}" t WHERE to_jsonb(t)::text ILIKE '%kim@converted.com%'`);
        if ((hit.rows[0]?.n ?? 0) > 0) found.push(table_name);
      }
      return found;
    };
    // Before 12 months the submission holds it, and nothing else: not the link, not its audit events.
    expect(await holders()).toEqual(["SampleSubmission"]);
    await expire(sample.submission, 370);
    expect(await purge()).toEqual({ purged: 1, done: 0, failed: 0 });
    expect(await proofOf(sample.submission, "month12")).toMatchObject({ customer_id: sample.customer });
    expect(await holders()).toEqual([]);
    // The link and its sent record stay with the customer, without the address.
    expect((await owner.query(`SELECT sent_at IS NOT NULL AS sent FROM "SampleReportLink" WHERE id = $1`, [linkId])).rows[0]).toEqual({ sent: true });
  }, 120_000);

  describe("12 months", () => {
    it("deletes a declined, an abandoned and a purged prospect's submission, after their 30-day step", async () => {
      const declined = await seedSubmission({ company: "Declined Co", email: "d@declined.com" });
      await decline(declined.id);
      const abandoned = await seedSubmission({ company: "Abandoned Co", email: "x@abandoned.com", status: "open" });
      const sample = await auditedSample({ company: "Purged Co", email: "p@purged.com" });
      const young = await seedSubmission({ company: "Young Co", email: "y@young.com" });
      await decline(young.id);
      for (const id of [declined.id, abandoned.id, sample.submission]) await expire(id, 370);
      await expire(young.id, 330);

      // First run: every 30-day step (files and notes); the 12-month steps follow their 30-day step.
      expect(await purge()).toEqual({ purged: 4, done: 0, failed: 0 });
      expect((await owner.query(`SELECT note FROM "SampleDecision" WHERE submission_id = $1`, [declined.id])).rows[0]).toEqual({ note: null });
      expect(await proofOf(declined.id, "day30")).toMatchObject({ customer_id: null, counts: { decision_note: 1, s3_versions: 3 } });
      expect(await proofOf(abandoned.id, "day30")).toMatchObject({ customer_id: null, counts: { decision_note: 0, s3_versions: 0 } });

      // Second run: the 12-month steps.
      expect(await purge()).toEqual({ purged: 3, done: 0, failed: 0 });
      for (const id of [declined.id, abandoned.id, sample.submission]) {
        expect((await owner.query(`SELECT count(*)::int AS n FROM "SampleSubmission" WHERE id = $1`, [id])).rows[0], id).toEqual({ n: 0 });
        expect((await owner.query(`SELECT count(*)::int AS n FROM "SampleFile" WHERE submission_id = $1`, [id])).rows[0], id).toEqual({ n: 0 });
        expect((await owner.query(`SELECT count(*)::int AS n FROM "SampleDecision" WHERE submission_id = $1`, [id])).rows[0], id).toEqual({ n: 0 });
        expect(await proofOf(id, "month12"), id).toMatchObject({ customer_id: null, counts: { SampleSubmission: 1 } });
      }
      expect((await owner.query(`SELECT company FROM "SampleSubmission" WHERE id = $1`, [young.id])).rows[0]).toEqual({ company: "Young Co" });
      expect(await purge()).toEqual({ purged: 0, done: 0, failed: 0 });
      // Next: the young submission's 12 months.
      const next = await readPurgeDeadline(sqlOf(app));
      const created = (await owner.query<{ at: Date }>(`SELECT created_at + interval '12 months' AS at FROM "SampleSubmission" WHERE id = $1`, [young.id])).rows[0]?.at;
      expect(next).toBe(created?.toISOString());
    }, 180_000);

    it("keeps a converted customer and its link, and deletes the submission's personal details", async () => {
      const sample = await auditedSample({ company: "Converted Co", email: "kim@converted.com" });
      await convert(sample.customer);
      const before = await rowsOf(sample.customer);
      await expire(sample.submission, 370);
      // Never deleted at day 30.
      expect(await purge()).toEqual({ purged: 1, done: 0, failed: 0 });
      expect(await proofOf(sample.submission, "day30")).toBeUndefined();
      const proof = await proofOf(sample.submission, "month12");
      expect(proof).toMatchObject({ customer_id: sample.customer, counts: { SampleSubmission_redacted: 1, SampleFile_redacted: 1, SampleDecision: 1 } });

      expect(await rowsOf(sample.customer)).toEqual({ ...before, SampleSubmission: 0 });
      const kept = (await owner.query(`SELECT email, contact_name, company, ip_hash, status, redacted_at IS NOT NULL AS redacted FROM "SampleSubmission" WHERE id = $1`, [sample.submission])).rows[0];
      expect(kept).toEqual({ email: null, contact_name: null, company: null, ip_hash: null, status: "received", redacted: true });
      expect((await owner.query(`SELECT file_name FROM "SampleFile" WHERE submission_id = $1`, [sample.submission])).rows).toEqual([{ file_name: null }]);
      expect((await owner.query(`SELECT count(*)::int AS n FROM "SampleDecision" WHERE submission_id = $1`, [sample.submission])).rows[0]).toEqual({ n: 0 });
      expect((await owner.query(`SELECT submission_id FROM "SampleProspect" WHERE customer_id = $1`, [sample.customer])).rows).toEqual([{ submission_id: sample.submission }]);
      expect((await owner.query(`SELECT sample_prospect_state($1::uuid) AS s`, [sample.customer])).rows[0]).toEqual({ s: "converted" });

      // A new request from the same company no longer matches the deleted details.
      const fresh = await seedSubmission({ company: "Converted Co", email: "lee@converted.com" });
      const matches = (await app.query<{ m: { submissions: { id: string }[] } }>(`SELECT staff_sample_matches($1::uuid) AS m`, [fresh.id])).rows[0]?.m;
      expect(matches?.submissions.map((item) => item.id)).not.toContain(sample.submission);
      const detail = await readSampleDetail(sqlOf(app), sample.submission);
      expect(detail).toMatchObject({ company: null, email: null, contactName: null });
      expect(detail?.detailsDeletedAt).not.toBeNull();
      expect(await purge()).toEqual({ purged: 0, done: 0, failed: 0 });
    }, 120_000);
  });

  it("keeps the sample report tables on the purge list after D3a-2 redefines the must-be-empty list", async () => {
    // 20261226120000_dispute_packages replaces sample_purge_empty_tables() after 20261221120000_sample_report_link.
    // It must keep that migration's classification: report exports, links and open records are purged with the
    // prospect, and the D3a-2 package tables (refused for a prospect) must be empty.
    const lists = (await owner.query<{ purged: string[]; empty: string[] }>(`SELECT sample_purge_tables() AS purged, sample_purge_empty_tables() AS empty`)).rows[0];
    expect(lists?.purged).toEqual(expect.arrayContaining(["SampleReportOpen", "SampleReportLink", "ReportExport"]));
    expect(lists?.empty).not.toEqual(expect.arrayContaining(["ReportExport"]));
    expect(lists?.empty.filter((table) => ["SampleReportOpen", "SampleReportLink", "ReportExport"].includes(table))).toEqual([]);
    expect(lists?.empty).toEqual(
      expect.arrayContaining([
        "DisputeRecipientSelection", "DisputePackage", "DisputePackageFinding", "DisputePackageAttachment", "DisputePackageApproval",
        "DisputePackageChangeRequest", "DisputePackageDecline", "DisputePackageWithdrawal", "DisputePackageLapse", "DisputeCustomerNotice",
        "DisputeSendAttempt", "DisputeResendAcknowledgment", "DisputeSendEvidence",
        "DisputeCorrespondence", "DisputeBounceResolution", "DisputeNextAction", "DisputeNextActionDone",
        "DisputeNoticeRecipient", "DisputeNoticeClaim", "DisputeApprovalNoticeClaim", "DisputeNoticeResolution", "DisputeUpdateChange",
      ]),
    );
    // And the combined schema still purges an expired prospect that has a sample report and a private link
    // (end to end in "deletes a prospect's sample report with it" above, run against both migrations).
  });

  it("classifies every table with a customer_id, and every purged table's delete guard knows the purge", async () => {
    const lists = (await owner.query<{ purged: string[]; empty: string[] }>(`SELECT sample_purge_tables() AS purged, sample_purge_empty_tables() AS empty`)).rows[0];
    const purged = lists?.purged ?? [];
    const empty = lists?.empty ?? [];
    expect(purged.filter((table) => empty.includes(table))).toEqual([]);
    // Kept: SampleSubmission until its own 12 months, and SamplePurge (the proof, ids and counts only).
    expect([...purged, ...empty, "SamplePurge", "SampleSubmission"].sort()).toEqual(await customerTables());
    // The must-be-empty tables are the ones E3a refuses for a prospect.
    for (const table of empty) {
      const refused = await owner.query(`SELECT 1 FROM pg_trigger WHERE tgrelid = format('%I', $1::text)::regclass AND tgname = 'prospect_refused'`, [table]);
      expect(refused.rows, table).toHaveLength(1);
    }
    // Every trigger that fires on DELETE of a purged table lets the purge through (and nothing else).
    const guards = await owner.query<{ table_name: string; fn: string; src: string }>(
      `SELECT c.relname AS table_name, p.proname AS fn, p.prosrc AS src
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE NOT t.tgisinternal AND (t.tgtype & 8) <> 0 AND c.relname = ANY($1::text[])`,
      [purged],
    );
    expect(guards.rows.length).toBeGreaterThanOrEqual(20);
    for (const row of guards.rows) expect(row.src, `${row.table_name}.${row.fn}`).toContain("sample_purging");
  });

  /** Stands in for E3b's conversion while the prospect is active: the kind change only conversion may make. */
  async function convert(customer: string): Promise<void> {
    await owner.query("BEGIN");
    await owner.query(`SET LOCAL session_replication_role = replica`);
    await owner.query(`UPDATE "Customer" SET kind = 'customer' WHERE id = $1`, [customer]);
    await owner.query("COMMIT");
  }
});

/** What the worker's read step hands to finishRun for a synthetic fixture: the same shape as a model read. */
function readOf(fixture: Parameters<typeof pagesFromFixture>[0]) {
  const pages = pagesFromFixture(fixture);
  const read = assembleRead(pages, pages.map((page) => textOf(page)));
  const numbers = Array.from({ length: read.pageCount }, (_, index) => index + 1);
  return {
    permanent: true,
    finish: "ok" as const,
    pages: numbers.map((page) => ({ page, status: "ok" as const, ungrounded: [] })),
    read,
    extraction: {
      extraction_policy: "extract-v1" as const,
      extraction_id: randomUUID(),
      page_set: { complete: true, pages: numbers, pdf_page_count: read.pageCount, missing: [] as number[], duplicate: [] as number[], out_of_range: [] as number[] },
    },
    modelVersion: "test",
    promptVersion: "test",
    schemaVersion: "test",
  };
}

function sqlOf(client: Client) {
  return {
    async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      const result = await client.query(text, values === undefined ? undefined : [...values]);
      return { rows: result.rows as T[] };
    },
  };
}

async function expectCode(run: Promise<unknown>, code: string): Promise<void> {
  try {
    await run;
  } catch (error) {
    const actual = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
    expect(actual).toBe(code);
    return;
  }
  throw new Error(`expected SQLSTATE ${code}`);
}

async function ensureRoles(url: string): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await queryIgnoringDuplicateRole(client, `CREATE ROLE dd_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    await queryIgnoringDuplicateRole(client, `CREATE ROLE dd_portal LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    await queryIgnoringDuplicateRole(client, `CREATE ROLE dd_portal_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    await queryIgnoringDuplicateRole(client, `CREATE ROLE dd_portal_lookup NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    await client.query(`GRANT dd_portal_reader TO CURRENT_USER`);
    await client.query(`GRANT dd_portal_lookup TO CURRENT_USER`);
  } finally {
    await client.end();
  }
}

async function ensureDatabase(url: string): Promise<void> {
  const parsed = new URL(url);
  const name = parsed.pathname.replace(/^\//, "");
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error("Test database name is not a simple identifier.");
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const client = new Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    const existing = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (existing.rowCount === 0) await client.query(`CREATE DATABASE ${name}`);
  } finally {
    await client.end();
  }
}
