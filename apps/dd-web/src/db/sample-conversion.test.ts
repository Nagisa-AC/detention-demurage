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
import { recordAuthorization, recordLegalName, revokeAuthorization } from "../dispute-representation";
import { closeFile, readCloseView } from "../file-closure";
import { openReport } from "../report/export";
import { recordApproval, recordBillingParty } from "../review-data";
import { runCustomerChecks } from "../rules-run";
import { readSampleDetail, requestConversion, updateConversion } from "../samples";
import { insertSettingsVersion } from "../settings";
import { sampleIntakeNext, type SampleObjects } from "../../../dd-worker/src/sample-intake";
import { claimNext, finishRun, runCustomerLive } from "../../../dd-worker/src/queue";
import { assembleRead } from "../../../dd-worker/src/read";
import { pagesFromFixture, textOf } from "../../../dd-worker/src/synthetic-pages";
import { purgeDueSamples, type StoredVersion } from "../../../dd-worker/src/sample-purge";
import { conversionNext, stagingPrefixAllowed, type ConversionObjects } from "../../../dd-worker/src/sample-conversion";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const repoRoot = path.resolve(webRoot, "../..");
const MISSING_PDF = new Uint8Array(fs.readFileSync(path.resolve(repoRoot, "fixtures/synthetic/missing_elements.pdf")));
const ADA = { sub: "staff-sub-1", name: "Ada" };
const AGREEMENT = "Signed order form, 2026-12-18";
const TABLES = `"ReportExportLocation", "SampleConversionCopy", "SampleConversion", "SamplePurge", "SampleReportOpen", "SampleReportLink",
  "SampleIntake", "SampleDecision", "SampleProspect", "SampleFile", "SampleSubmission", "ReportExport", "ProcessingRun", "Document",
  "AuditEvent", "PortalUser", "CustomerConfigVersion", "Biller", "Customer"`;

type Sample = { submission: string; customer: string; invoice: string; documentId: string; kept: { key: string; version: string } };
type Report = { id: string; pdf: Uint8Array; csv: Uint8Array };

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A versioned bucket in memory, with the conditional put the worker uses. Failures can be injected per call. */
class Bucket implements ConversionObjects {
  objects = new Map<string, { versionId: string; bytes: Uint8Array }[]>();
  /** Keys whose plain GET S3 refuses (403), as it does for any missing key when the caller has no s3:ListBucket. */
  deniedGets = new Set<string>();
  /** Keys whose current object is a delete marker (an expired file): the plain GET is refused, the listing has no latest version. */
  expired = new Set<string>();
  listings: string[] = [];
  failPuts = 0;
  puts: string[] = [];
  private counter = 0;

  add(key: string, bytes: Uint8Array): string {
    const versionId = `v${++this.counter}`;
    this.objects.set(key, [...(this.objects.get(key) ?? []), { versionId, bytes }]);
    return versionId;
  }

  count(prefix: string): number {
    let total = 0;
    for (const [key, list] of this.objects) if (key.startsWith(prefix)) total += list.length;
    return total;
  }

  keys(prefix: string): string[] {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
  }

  current(key: string): Uint8Array | null {
    return this.objects.get(key)?.at(-1)?.bytes ?? null;
  }

  async listVersions(prefix: string): Promise<StoredVersion[]> {
    const found: StoredVersion[] = [];
    for (const [key, list] of this.objects) if (key.startsWith(prefix)) for (const item of list) found.push({ key, versionId: item.versionId });
    return found;
  }

  async deleteVersions(items: StoredVersion[]): Promise<void> {
    for (const item of items) {
      const list = (this.objects.get(item.key) ?? []).filter((entry) => entry.versionId !== item.versionId);
      if (list.length === 0) this.objects.delete(item.key);
      else this.objects.set(item.key, list);
    }
  }

  async getVersion(key: string, version: string): Promise<Uint8Array | null> {
    return this.objects.get(key)?.find((item) => item.versionId === version)?.bytes ?? null;
  }

  async getCurrent(key: string): Promise<{ bytes: Uint8Array; versionId: string | null } | null | "denied"> {
    if (this.deniedGets.has(key) || this.expired.has(key)) return "denied";
    const last = this.objects.get(key)?.at(-1);
    return last === undefined ? null : { bytes: last.bytes, versionId: last.versionId };
  }

  async hasCurrent(key: string): Promise<boolean> {
    this.listings.push(key);
    return !this.expired.has(key) && (this.objects.get(key)?.length ?? 0) > 0;
  }

  async putOnce(key: string, bytes: Uint8Array): Promise<{ versionId: string | null } | "exists"> {
    if (this.failPuts > 0) {
      this.failPuts -= 1;
      throw new Error("S3 refused the put.");
    }
    if ((this.objects.get(key)?.length ?? 0) > 0) return "exists";
    this.puts.push(key);
    return { versionId: this.add(key, bytes) };
  }

  intake(): SampleObjects {
    return { getVersion: (key, version) => this.getVersion(key, version) };
  }
}

describe("sample audit conversion (E3b-1b)", () => {
  let owner: Client;
  let app: Client;
  let worker: Pool;
  let bucket: Bucket;
  let ownerUrl = "";

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_sample_conversion_test";
    ownerUrl = base.toString();
    await ensureDatabase(ownerUrl);
    await ensureRoles(ownerUrl);
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], { cwd: webRoot, env: { ...process.env, DATABASE_URL: ownerUrl }, stdio: "inherit" });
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
    await owner.query(`SET session_replication_role = replica`);
    await owner.query(`TRUNCATE TABLE ${TABLES} CASCADE`);
    await owner.query(`SET session_replication_role = DEFAULT`);
    bucket = new Bucket();
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Setup: an audited sample, as E3a and E3b-1a leave it
  // ---------------------------------------------------------------------------------------------------------------

  async function seedSubmission(company = "Acme Imports, Inc.", email = "dana@acme-imports.com"): Promise<{ id: string; key: string; version: string }> {
    const inserted = await owner.query<{ id: string }>(
      `INSERT INTO "SampleSubmission" (token_hash, email, contact_name, company, ip_hash, status, statement_version, finalized_at, created_at)
       VALUES ($1, $2, 'Dana Reyes', $3, $4, 'received', 'v1', now(), now()) RETURNING id`,
      [randomBytes(32), email, company, "a".repeat(64)],
    );
    const id = inserted.rows[0]?.id ?? "";
    const fileId = randomUUID();
    const key = `samples/kept/${id}/${fileId}/${randomUUID()}.pdf`;
    const version = bucket.add(key, MISSING_PDF);
    await owner.query(
      `INSERT INTO "SampleFile" (id, submission_id, position, file_name, declared_size, state, byte_size, incoming_version, storage_key, kept_version, checked_at)
       VALUES ($1, $2, 1, 'SL-1.pdf', $3, 'passed', $3, 'incoming-1', $4, $5, now())`,
      [fileId, id, MISSING_PDF.byteLength, key, version],
    );
    return { id, key, version };
  }

  const seenNow = async (submission: string) =>
    (await app.query<{ seen: string }>(`SELECT staff_sample_matches_seen($1::uuid) AS seen`, [submission])).rows[0]?.seen ?? "";

  /** Accept & process, intake, read, review, check-only approval and the checks (the sample's own rules run). */
  async function auditedSample(company?: string, email?: string): Promise<Sample> {
    const seeded = await seedSubmission(company, email);
    const customer =
      (await app.query<{ c: string }>(`SELECT staff_sample_process($1::uuid, $2, 'Ada', NULL, $3) AS c`, [seeded.id, ADA.sub, await seenNow(seeded.id)])).rows[0]?.c ?? "";
    expect(await sampleIntakeNext({ pool: worker, leaseSeconds: 300, objects: bucket.intake(), limits: realPdfLimits({}), log: () => undefined })).toBe("accepted");
    const claimed = await claimNext(worker, 900);
    if (claimed === null || claimed.kind !== "extract" || claimed.customerId !== customer) throw new Error("no extract run");
    await finishRun(worker, claimed, readOf("missing_elements"));
    const invoice = (await owner.query<{ id: string }>(`SELECT id FROM "Invoice" WHERE customer_id = $1`, [customer])).rows[0]?.id ?? "";
    const documentId = (await owner.query<{ id: string }>(`SELECT id FROM "Document" WHERE customer_id = $1`, [customer])).rows[0]?.id ?? "";
    const base = await latestConfig(customer);
    const settings = await saveSettings(customer, { ...base, audit_parties: ["sample_line"], billing_party_kinds: { sample_line: "ocean_carrier" }, party_names: { sample_line: "Sample Line" } });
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
    expect(await recordApproval(sqlOf(app), { invoiceId: invoice, reviewer: ADA, expectedRevision: await revision(), partyId: "sample_line", settingsVersion: settings })).toEqual({ ok: true });
    await runCustomerChecks(sqlOf(app), customer);
    return { submission: seeded.id, customer, invoice, documentId, kept: { key: seeded.key, version: seeded.version } };
  }


  /** Another file of the request, stored as the intake stores it: a passed SampleFile, its Document and the intake row. */
  async function sampleFile(sample: Sample, position: number, fileName: string): Promise<string> {
    const fileId = randomUUID();
    const key = `samples/kept/${sample.submission}/${fileId}/${randomUUID()}.pdf`;
    const bytes = new TextEncoder().encode(`%PDF-1.7 ${fileName}`);
    const version = bucket.add(key, bytes);
    await owner.query(
      `INSERT INTO "SampleFile" (id, submission_id, position, file_name, declared_size, state, byte_size, incoming_version, storage_key, kept_version, checked_at)
       VALUES ($1, $2, $3, $4, $5, 'passed', $5, 'incoming-1', $6, $7, now())`,
      [fileId, sample.submission, position, fileName, bytes.byteLength, key, version],
    );
    const documentId = (await owner.query<{ id: string }>(`INSERT INTO "Document" (customer_id, sha256, byte_size, storage_key, storage_version) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [sample.customer, sha256(bytes), bytes.byteLength, key, version])).rows[0]?.id ?? "";
    await owner.query(
      `INSERT INTO "SampleIntake" (file_id, submission_id, customer_id, state, document_id, attempts, finished_at) VALUES ($1, $2, $3, 'accepted', $4, 1, now())`,
      [fileId, sample.submission, sample.customer, documentId],
    );
    return documentId;
  }

  async function latestConfig(customer: string): Promise<Record<string, unknown>> {
    return (await owner.query<{ config: Record<string, unknown> }>(`SELECT config FROM "CustomerConfigVersion" WHERE customer_id = $1 ORDER BY version DESC LIMIT 1`, [customer])).rows[0]?.config ?? {};
  }

  async function saveSettings(customer: string, config: Record<string, unknown>): Promise<number> {
    const saved = await insertSettingsVersion(sqlOf(app), { customerId: customer, yaml: stringifyCustomerConfig(customerConfigSchema.parse(config)), actor: "Ada" });
    if (!saved.ok) throw new Error(JSON.stringify(saved.problems));
    return saved.version;
  }

  /** A built sample report with a link, its two files in the bucket under samples/reports/. Forced in as in sample-purge.test.ts. */
  let reportSequence = 0;
  async function reportFor(sample: Sample): Promise<Report> {
    const id = randomUUID();
    const pdf = randomBytes(64);
    const csv = randomBytes(32);
    await owner.query(`SET session_replication_role = replica`);
    await owner.query(
      `INSERT INTO "ReportExport" (id, customer_id, processing_run_id, firm_profile_id, report_number, series, year, sequence, firm_version,
                                   convention, pdf_sha256, csv_sha256, pdf_key, csv_key, created_by)
       SELECT $1, $2, (SELECT id FROM "ProcessingRun" WHERE customer_id = $2 AND kind = 'rules' LIMIT 1), gen_random_uuid(), 'TM-2026-' || $3, 'TM', 2026, $3::int,
              1, 'day0', $4, $5, $6, $7, 'sub-ada'`,
      [id, sample.customer, 9000 + ++reportSequence, sha256(pdf), sha256(csv), `samples/reports/${sample.customer}/${id}.pdf`, `samples/reports/${sample.customer}/${id}.csv`],
    );
    await owner.query(`SET session_replication_role = DEFAULT`);
    bucket.add(`samples/reports/${sample.customer}/${id}.pdf`, pdf);
    bucket.add(`samples/reports/${sample.customer}/${id}.csv`, csv);
    return { id, pdf, csv };
  }

  async function link(sample: Sample): Promise<void> {
    const email = (await owner.query<{ email: string }>(`SELECT email FROM "SampleSubmission" WHERE id = $1`, [sample.submission])).rows[0]?.email;
    await app.query(`SELECT staff_sample_report_link($1::uuid, $2, $3, $4, $5::bytea)`, [sample.submission, ADA.sub, ADA.name, email, createHash("sha256").update(randomBytes(32)).digest()]);
  }

  const convert = async (sample: Sample, configId = "acme_imports") =>
    (await app.query<{ id: string }>(`SELECT staff_sample_convert($1::uuid, $2, $3, 'Acme Imports', $4, $5, true) AS id`, [sample.submission, ADA.sub, ADA.name, configId, AGREEMENT])).rows[0]?.id ?? "";

  const step = (lease?: string) => conversionNext({ pool: worker, objects: bucket, log: () => undefined, ...(lease === undefined ? {} : { lease }) });

  const stateOf = async (customer: string) => (await owner.query<{ s: string | null }>(`SELECT sample_prospect_state($1::uuid) AS s`, [customer])).rows[0]?.s;

  const conversion = async (id: string) =>
    (await owner.query<{ state: string; attempts: number; error: string | null; lease_token: string | null; leased_at: Date | null; moved_at: Date | null; staging_cleared_at: Date | null }>(
      `SELECT state, attempts, error, lease_token, leased_at, moved_at, staging_cleared_at FROM "SampleConversion" WHERE id = $1`,
      [id],
    )).rows[0];

  const copies = async (id: string) =>
    (await owner.query<{ kind: string; stage_key: string; final_key: string; staged: boolean; moved: boolean; missing: boolean }>(
      `SELECT kind, stage_key, final_key, staged_at IS NOT NULL AS staged, moved_at IS NOT NULL AS moved, missing_at IS NOT NULL AS missing
       FROM "SampleConversionCopy" WHERE conversion_id = $1 ORDER BY kind`,
      [id],
    )).rows;

  /** Sets the submission's day: finalized `days` days ago (plus `hours`). */
  const dayOf = (submission: string, days: number, hours = 0) =>
    owner.query(`UPDATE "SampleSubmission" SET finalized_at = now() - make_interval(days => $2, hours => $3), created_at = now() - make_interval(days => $2, hours => $3) WHERE id = $1`, [
      submission,
      days,
      hours,
    ]);

  const reportFile = async (exportId: string, ext: "pdf" | "csv") =>
    (await app.query<{ k: string | null }>(`SELECT report_export_file($1::uuid, $2) AS k`, [exportId, ext])).rows[0]?.k ?? null;

  // ---------------------------------------------------------------------------------------------------------------
  // Happy path
  // ---------------------------------------------------------------------------------------------------------------

  it("makes a customer: stages every file under samples/converting/, converts in one step, then moves the files out", async () => {
    const sample = await auditedSample();
    const report = await reportFor(sample);
    await link(sample);
    const ruleRuns = (await owner.query(`SELECT count(*)::int AS n FROM "ProcessingRun" WHERE customer_id = $1`, [sample.customer])).rows[0];

    // Staff: "Make customer". The request is checked and the prospect freezes.
    const result = await requestConversion(sqlOf(app), { reviewerSub: ADA.sub, actor: ADA.name, submissionId: sample.submission, displayName: "Acme Imports", configId: "acme_imports", agreement: AGREEMENT, agreed: true });
    expect(result).toMatchObject({ ok: true });
    const id = (await owner.query<{ id: string }>(`SELECT id FROM "SampleConversion"`)).rows[0]?.id ?? "";
    expect(await stateOf(sample.customer)).toBe("converting");
    expect(await runCustomerLive(worker, sample.customer)).toBe(false);
    expect((await readSampleDetail(sqlOf(app), sample.submission))?.conversions).toMatchObject([{ id, state: "queued", files: 3, staged: 0, moved: 0 }]);

    // Stage, then the finish.
    expect(await step()).toBe("converted");
    const stage = `samples/converting/${sample.submission}/`;
    expect(bucket.keys(stage)).toEqual([
      `${stage}documents/${sha256(MISSING_PDF)}.pdf`,
      `${stage}reports/${report.id}.csv`,
      `${stage}reports/${report.id}.pdf`,
    ]);
    // Nothing was written outside samples/ before the conversion committed.
    expect(bucket.puts.every((key) => key.startsWith(stage))).toBe(true);
    expect(bucket.count(`documents/`) + bucket.count(`reports/`)).toBe(0);

    // The customer, with the same id and every row it had.
    expect((await owner.query(`SELECT kind, config_id, display_name FROM "Customer" WHERE id = $1`, [sample.customer])).rows[0]).toEqual({
      kind: "customer",
      config_id: "acme_imports",
      display_name: "Acme Imports",
    });
    expect((await owner.query(`SELECT count(*)::int AS n FROM "ProcessingRun" WHERE customer_id = $1`, [sample.customer])).rows[0]).toEqual(ruleRuns);
    expect(await latestConfig(sample.customer)).toMatchObject({ id: "acme_imports", name: "Acme Imports", authorization: null, audit_parties: ["sample_line"] });
    expect(await stateOf(sample.customer)).toBe("converted");
    expect(await runCustomerLive(worker, sample.customer)).toBe(true);
    expect((await owner.query(`SELECT customer_id FROM "SampleSubmission" WHERE id = $1`, [sample.submission])).rows[0]).toEqual({ customer_id: sample.customer });
    expect((await owner.query(`SELECT revoke_reason FROM "SampleReportLink" WHERE customer_id = $1`, [sample.customer])).rows).toEqual([{ revoke_reason: "converted" }]);
    expect((await owner.query(`SELECT action FROM "AuditEvent" WHERE customer_id = $1 AND action = 'customer_converted'`, [sample.customer])).rows).toHaveLength(1);
    // No authorization yet: no dispute work.
    expect((await owner.query(`SELECT customer_may_dispute($1::uuid) AS ok`, [sample.customer])).rows[0]).toEqual({ ok: false });

    // Until it is moved, the document and the report point at the staged copies.
    const docAfterFinish = (await owner.query<{ storage_key: string; storage_version: string | null }>(`SELECT storage_key, storage_version FROM "Document" WHERE id = $1`, [sample.documentId])).rows[0];
    expect(docAfterFinish?.storage_key).toBe(`${stage}documents/${sha256(MISSING_PDF)}.pdf`);
    expect(docAfterFinish?.storage_version).not.toBeNull();
    expect(await reportFile(report.id, "pdf")).toBe(`${stage}reports/${report.id}.pdf`);
    const store = { get: async (key: string) => bucket.current(key) };
    expect(await openReport(sqlOf(app), store, sample.customer, report.id, "pdf")).toBeNull();

    // The move: each file to documents/<customer>/ or reports/<customer>/, then the staged copies are deleted.
    expect(await step()).toBe("moved");
    const docKey = `documents/${sample.customer}/${sha256(MISSING_PDF)}.pdf`;
    const hashAt = (key: string) => {
      const bytes = bucket.current(key);
      return bytes === null ? null : sha256(bytes);
    };
    expect(hashAt(docKey)).toBe(sha256(MISSING_PDF));
    expect(hashAt(`reports/${sample.customer}/${report.id}.pdf`)).toBe(sha256(report.pdf));
    expect(hashAt(`reports/${sample.customer}/${report.id}.csv`)).toBe(sha256(report.csv));
    expect(bucket.count(stage)).toBe(0);
    expect((await owner.query(`SELECT storage_key, storage_version FROM "Document" WHERE id = $1`, [sample.documentId])).rows[0]).toEqual({ storage_key: docKey, storage_version: null });
    expect(await reportFile(report.id, "pdf")).toBe(`reports/${sample.customer}/${report.id}.pdf`);
    expect(await reportFile(report.id, "csv")).toBe(`reports/${sample.customer}/${report.id}.csv`);
    const opened = await openReport(sqlOf(app), store, sample.customer, report.id, "csv");
    expect(opened === null ? null : sha256(opened.bytes)).toBe(sha256(report.csv));
    // The export row itself never changes: the location is the record of the move.
    expect((await owner.query(`SELECT pdf_key FROM "ReportExport" WHERE id = $1`, [report.id])).rows[0]).toEqual({ pdf_key: `samples/reports/${sample.customer}/${report.id}.pdf` });
    expect(await conversion(id)).toMatchObject({ state: "done", lease_token: null });
    expect((await conversion(id))?.staging_cleared_at).not.toBeNull();
    expect((await copies(id)).every((row) => row.staged && row.moved)).toBe(true);
    expect(await step()).toBe("idle");
    // The kept sample file is untouched (it follows the submission's own 12-month rule).
    expect(hashAt(sample.kept.key)).toBe(sha256(MISSING_PDF));
  }, 120_000);


  it("converts once a crashed read is closed, and lets a sample file be replaced only by another file of the same request", async () => {
    const sample = await auditedSample();
    // A second file of the request whose read crashed on its last try: the worker's lease is long over.
    const crashed = await sampleFile(sample, 2, "SL-2.pdf");
    const run = (await owner.query<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, document_id, kind, attempts, lease_token, leased_at)
       VALUES ($1, $2, 'extract', 3, gen_random_uuid(), now() - interval '25 minutes') RETURNING id`,
      [sample.customer, crashed],
    )).rows[0]?.id ?? "";
    await expect(convert(sample)).rejects.toThrow("Wait until every read, check and report has finished.");
    // A stray stored file of the prospect that came from no request (forced in; the document guard never lets one in)
    // cannot stand in for it; the request's own file can.
    await owner.query(`SET session_replication_role = replica`);
    const stray = (await owner.query<{ id: string }>(`INSERT INTO "Document" (customer_id, sha256, byte_size, storage_key) VALUES ($1, $2, 32, 'documents/stray.pdf') RETURNING id`, [sample.customer, "c".repeat(64)])).rows[0]?.id ?? "";
    await owner.query(`SET session_replication_role = DEFAULT`);
    const close = (replacements: string[]) =>
      closeFile(sqlOf(app), { customerId: sample.customer, documentId: crashed, outcome: "replaced", reason: "", staffNote: "", replacements, coversAll: true, reviewer: ADA });
    expect(await close([stray])).toEqual({ ok: false, message: "A sample audit file can be replaced only by another file from the same request." });
    await owner.query(`SET session_replication_role = replica`);
    await owner.query(`DELETE FROM "Document" WHERE id = $1`, [stray]);
    await owner.query(`SET session_replication_role = DEFAULT`);
    const view = await readCloseView(sqlOf(app), crashed);
    expect(view).toMatchObject({ prospect: true, fileName: "SL-2.pdf", status: { kind: "failed" } });
    expect(view?.candidates.map((candidate) => candidate.documentId)).toEqual([sample.documentId]);
    expect(await close([sample.documentId])).toMatchObject({ ok: true });
    // Closing ended the crashed run in the same transaction: its tries are kept, its lease is gone.
    expect((await owner.query(`SELECT finished_at IS NOT NULL AS ended, attempts, lease_token FROM "ProcessingRun" WHERE id = $1`, [run])).rows).toEqual([{ ended: true, attempts: 3, lease_token: null }]);
    expect(await claimNext(worker, 900)).toBeNull();
    // The conversion goes through now, and carries the closure with the customer.
    const id = await convert(sample);
    expect(id).not.toBe("");
    expect(await step()).toBe("converted");
    expect((await owner.query(`SELECT outcome, undone_at FROM "FileClosure" WHERE customer_id = $1`, [sample.customer])).rows).toEqual([{ outcome: "replaced", undone_at: null }]);
    expect((await owner.query(`SELECT kind FROM "Customer" WHERE id = $1`, [sample.customer])).rows).toEqual([{ kind: "customer" }]);
  }, 120_000);

  it("treats a refused report read as missing only when the version listing shows no current object", async () => {
    const sample = await auditedSample();
    const report = await reportFor(sample);
    const pdfKey = `samples/reports/${sample.customer}/${report.id}.pdf`;
    const csvKey = `samples/reports/${sample.customer}/${report.id}.csv`;
    const id = await convert(sample);
    // The lifecycle expired the PDF: S3 answers the GET with 403 (the worker has no s3:ListBucket). The listing,
    // which the worker may make, shows no current object, so the file is missing and the conversion goes on.
    bucket.expired.add(pdfKey);
    // The CSV is still there, but S3 refuses its GET too. The listing shows it: that is not missing, and the
    // conversion is not finished on a guess.
    bucket.deniedGets.add(csvKey);
    expect(await step()).toBe("retry");
    expect((await conversion(id))?.error).toBe("S3 refused to read a sample report file that is still there.");
    // (Copies are worked in kind order: the CSV came first and stopped the attempt.)
    expect(bucket.listings).toEqual([csvKey]);
    expect((await copies(id)).filter((row) => row.kind === "report_csv")).toMatchObject([{ missing: false, staged: false }]);
    expect((await owner.query(`SELECT kind FROM "Customer" WHERE id = $1`, [sample.customer])).rows[0]).toEqual({ kind: "prospect" });
    // Once the CSV reads, the PDF's refused read is checked against the listing, found missing, and the conversion
    // finishes with the report kept and no file (both or neither).
    bucket.deniedGets.delete(csvKey);
    expect(await step()).toBe("converted");
    expect(bucket.listings).toEqual([csvKey, pdfKey]);
    expect((await copies(id)).filter((row) => row.kind === "report_pdf")).toMatchObject([{ missing: true }]);
    expect(await reportFile(report.id, "pdf")).toBeNull();
    expect(await reportFile(report.id, "csv")).toBeNull();
    expect(await step()).toBe("moved");
    // A sample file (a document) is never missing: a refused or absent read fails the attempt.
    const other = await auditedSample("Other Co", "lee@other.com");
    const otherId = await convert(other, "other_co");
    bucket.objects.delete(other.kept.key);
    expect(await step()).toBe("retry");
    expect((await conversion(otherId))?.error).toBe("A sample file is missing.");
    expect((await owner.query(`SELECT kind FROM "Customer" WHERE id = $1`, [other.customer])).rows[0]).toEqual({ kind: "prospect" });
  }, 120_000);

  it("keeps a report whose sample file already expired listed with no file, and still converts", async () => {
    const sample = await auditedSample();
    const report = await reportFor(sample);
    // The 14-day lifecycle removed the PDF; the CSV is still there. A report keeps both files or neither.
    bucket.objects.delete(`samples/reports/${sample.customer}/${report.id}.pdf`);
    const id = await convert(sample);
    expect(await step()).toBe("converted");
    expect(await reportFile(report.id, "pdf")).toBeNull();
    expect(await reportFile(report.id, "csv")).toBeNull();
    expect((await copies(id)).filter((row) => row.kind !== "document").every((row) => row.missing && !row.staged)).toBe(true);
    expect(await step()).toBe("moved");
    expect(bucket.count(`reports/`)).toBe(0);
    expect(bucket.count(`samples/converting/`)).toBe(0);
  }, 120_000);

  // ---------------------------------------------------------------------------------------------------------------
  // The request
  // ---------------------------------------------------------------------------------------------------------------

  it("refuses a request that is not agreed, badly named, late, early, or a second one, and dd_app cannot write the tables", async () => {
    const sample = await auditedSample();
    const ask = (overrides: Partial<{ name: string; config: string; agreement: string; agreed: boolean }> = {}) =>
      app.query(`SELECT staff_sample_convert($1::uuid, $2, $3, $4, $5, $6, $7)`, [
        sample.submission,
        ADA.sub,
        ADA.name,
        overrides.name ?? "Acme Imports",
        overrides.config ?? "acme_imports",
        overrides.agreement ?? AGREEMENT,
        overrides.agreed ?? true,
      ]);
    await expect(ask({ agreed: false })).rejects.toThrow("Confirm that the prospect agreed to become a customer.");
    await expect(ask({ config: "Acme Imports" })).rejects.toThrow("Enter a config id like harbor_home.");
    await expect(ask({ agreement: " " })).rejects.toThrow("Say where the agreement is recorded.");
    await owner.query(`INSERT INTO "Customer" (config_id, display_name) VALUES ('harbor_home', 'Harbor Home Goods')`);
    await expect(ask({ config: "harbor_home" })).rejects.toThrow("A customer with that config id already exists.");
    // A run still open (a read, check or report) blocks it.
    const open = (await owner.query<{ id: string }>(`INSERT INTO "ProcessingRun" (customer_id, kind) VALUES ($1, 'rules') RETURNING id`, [sample.customer])).rows[0]?.id;
    await expect(ask()).rejects.toThrow("Wait until every read, check and report has finished.");
    await owner.query(`UPDATE "ProcessingRun" SET finished_at = now(), page_records = '{"failed": true}'::jsonb WHERE id = $1`, [open]);
    // Day 26 on the wall clock is the last moment to ask.
    await dayOf(sample.submission, 26, 1);
    await expect(ask()).rejects.toThrow("A sample audit can become a customer only in its first 26 days.");
    await dayOf(sample.submission, 25);
    const first = (await ask()).rows[0];
    expect(first).toBeDefined();
    await expect(ask()).rejects.toThrow("This sample audit is already becoming a customer.");

    for (const table of ["SampleConversion", "SampleConversionCopy", "ReportExportLocation"]) {
      await expectCode(app.query(`DELETE FROM "${table}"`), "42501");
      await expectCode(app.query(`UPDATE "${table}" SET customer_id = customer_id`), "42501");
    }
    await expectCode(app.query(`INSERT INTO "SampleConversion" (customer_id, submission_id, display_name, config_id, agreement, requested_by, requested_by_name, manifest)
                                 VALUES ($1, $2, 'x', 'xx', 'x', 'x', 'x', '{}')`, [sample.customer, sample.submission]), "42501");
    // Even the owner cannot change them outside the conversion functions.
    await expectCode(owner.query(`UPDATE "SampleConversion" SET state = 'done'`), "42501");
    await expectCode(owner.query(`DELETE FROM "SampleConversion"`), "42501");
    // Nor change kind by hand.
    await expectCode(owner.query(`UPDATE "Customer" SET kind = 'customer' WHERE id = $1`, [sample.customer]), "42501");
  }, 120_000);

  // ---------------------------------------------------------------------------------------------------------------
  // Races and expiry
  // ---------------------------------------------------------------------------------------------------------------

  it("freezes the prospect while it converts: a review write waiting on the request is refused, and the worker leaves it alone", async () => {
    const sample = await auditedSample();
    const requesting = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    const reviewing = new Client({ connectionString: ownerUrl });
    await requesting.connect();
    await reviewing.connect();
    try {
      await requesting.query("BEGIN");
      await requesting.query(`SELECT staff_sample_convert($1::uuid, $2, $3, 'Acme Imports', 'acme_imports', $4, true)`, [sample.submission, ADA.sub, ADA.name, AGREEMENT]);
      // Any write to the prospect's rows takes the Customer row FOR SHARE in prospect_write_guard, so it waits for
      // the request (here an invoice update, as the review functions make).
      const write = reviewing.query(`UPDATE "Invoice" SET page_count = page_count WHERE id = $1`, [sample.invoice]);
      const settled = write.then(
        () => "written",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      await requesting.query("COMMIT");
      expect(await settled).toBe("This sample audit is becoming a customer. Wait for that to finish, or cancel it.");
    } finally {
      await requesting.end();
      await reviewing.end();
    }
    // A new rules run cannot be started for it either.
    const runs = (await owner.query(`SELECT count(*)::int AS n FROM "ProcessingRun" WHERE customer_id = $1`, [sample.customer])).rows[0];
    await runCustomerChecks(sqlOf(app), sample.customer).catch(() => undefined);
    expect((await owner.query(`SELECT count(*)::int AS n FROM "ProcessingRun" WHERE customer_id = $1`, [sample.customer])).rows[0]).toEqual(runs);
    // The worker: no run is claimed for it, and its live check says stop.
    expect(await claimNext(worker, 900)).toBeNull();
    expect(await runCustomerLive(worker, sample.customer)).toBe(false);
    // Links are frozen too.
    await expect(link(sample)).rejects.toThrow();
  }, 120_000);

  it("never claims after day 28, never stages or finishes after day 29, and the day-30 purge then deletes the staged copies and rows", async () => {
    const late = await auditedSample();
    const lateId = await convert(late);
    await dayOf(late.submission, 28, 1);
    expect(await step()).toBe("idle");
    expect(await conversion(lateId)).toMatchObject({ state: "queued", attempts: 0 });

    const sample = await auditedSample("Other Co", "lee@other.com");
    await reportFor(sample);
    const id = await convert(sample, "other_co");
    // The clock passes day 29 while the worker is copying: the copy just put is never recorded as staged, the
    // attempt ends, no later claim is made (past day 28), and the finish is refused.
    const lease = randomUUID();
    let puts = 0;
    const realPut = bucket.putOnce.bind(bucket);
    bucket.putOnce = async (key, bytes) => {
      puts += 1;
      const done = await realPut(key, bytes);
      if (puts === 1) await dayOf(sample.submission, 29, 1);
      return done;
    };
    expect(await step(lease)).toBe("retry");
    bucket.putOnce = realPut;
    expect(puts).toBe(1);
    expect(await step()).toBe("idle");
    expect(puts).toBe(1);
    await owner.query(`SET session_replication_role = replica`);
    await owner.query(`UPDATE "SampleConversion" SET lease_token = $2, leased_at = now() WHERE id = $1`, [id, lease]);
    await owner.query(`SET session_replication_role = DEFAULT`);
    await expect(app.query(`SELECT sample_conversion_finish($1::uuid, $2::uuid)`, [id, lease])).rejects.toThrow("This sample audit can no longer become a customer.");
    expect((await owner.query(`SELECT kind FROM "Customer" WHERE id = $1`, [sample.customer])).rows[0]).toEqual({ kind: "prospect" });
    // Every copy has its row, written before any PUT.
    expect(await copies(id)).toHaveLength(3);
    expect((await copies(id)).filter((row) => row.staged)).toHaveLength(0);
    expect(await app.query<{ ok: boolean }>(`SELECT sample_conversion_may_stage($1::uuid, $2::uuid) AS ok`, [id, lease]).then((r) => r.rows[0]?.ok)).toBe(false);

    // Day 30: the prospect is expired whatever its conversion says, and the purge takes everything.
    await dayOf(sample.submission, 31);
    expect(await stateOf(sample.customer)).toBe("expired");
    expect(bucket.count(`samples/converting/${sample.submission}/`)).toBe(1);
    expect(await purgeDueSamples({ pool: worker, objects: bucket, log: () => undefined })).toMatchObject({ purged: 1 });
    expect(bucket.count(`samples/converting/${sample.submission}/`)).toBe(0);
    expect(bucket.count(`samples/reports/${sample.customer}/`)).toBe(0);
    expect((await owner.query(`SELECT count(*)::int AS n FROM "SampleConversion" WHERE customer_id = $1`, [sample.customer])).rows[0]).toEqual({ n: 0 });
    expect((await owner.query(`SELECT counts FROM "SamplePurge" WHERE submission_id = $1`, [sample.submission])).rows[0]?.counts).toMatchObject({
      SampleConversion: 1,
      SampleConversionCopy: 3,
    });
  }, 120_000);

  // ---------------------------------------------------------------------------------------------------------------
  // Failure and recovery
  // ---------------------------------------------------------------------------------------------------------------

  it("retries after an S3 failure, fails after three, and staff can retry or cancel; every attempted copy keeps its row", async () => {
    const sample = await auditedSample();
    await reportFor(sample);
    const id = await convert(sample);
    bucket.failPuts = 1;
    expect(await step()).toBe("retry");
    expect(await conversion(id)).toMatchObject({ state: "copying", attempts: 1, error: "S3 refused the put.", lease_token: null });
    expect(await copies(id)).toHaveLength(3);
    expect(await stateOf(sample.customer)).toBe("converting");

    bucket.failPuts = 100;
    expect(await step()).toBe("retry");
    expect(await step()).toBe("retry");
    // The next claim records the failure; the prospect is active again and staff see why.
    expect(await step()).toBe("idle");
    expect(await conversion(id)).toMatchObject({ state: "failed", attempts: 3 });
    expect(await stateOf(sample.customer)).toBe("active");
    expect((await readSampleDetail(sqlOf(app), sample.submission))?.conversions).toMatchObject([{ id, state: "failed", error: "S3 refused the put." }]);

    // Retry: queued again with fresh attempts, and this time it works.
    bucket.failPuts = 0;
    expect(await updateConversion(sqlOf(app), { conversionId: id, step: "retry", reviewerSub: ADA.sub, actor: ADA.name })).toMatchObject({ ok: true });
    expect(await conversion(id)).toMatchObject({ state: "queued", attempts: 0, error: null });
    expect(await step()).toBe("converted");
    expect(await step()).toBe("moved");
    expect(await copies(id)).toHaveLength(3);
  }, 120_000);

  it("cancels a queued or failed conversion (never one the worker holds) and the prospect is editable again", async () => {
    const sample = await auditedSample();
    const id = await convert(sample);
    // The worker holds it: cancel waits for the lease to end.
    const lease = randomUUID();
    const claimed = (await app.query<{ c: { id: string } | null }>(`SELECT sample_conversion_claim($1::uuid) AS c`, [lease])).rows[0]?.c;
    expect(claimed?.id).toBe(id);
    expect(await updateConversion(sqlOf(app), { conversionId: id, step: "cancel", reviewerSub: ADA.sub, actor: ADA.name })).toMatchObject({ ok: false });
    await app.query(`SELECT sample_conversion_release($1::uuid, $2::uuid, 'stopped')`, [id, lease]);
    expect(await updateConversion(sqlOf(app), { conversionId: id, step: "cancel", reviewerSub: ADA.sub, actor: ADA.name })).toMatchObject({ ok: true });
    expect(await conversion(id)).toMatchObject({ state: "cancelled" });
    expect(await stateOf(sample.customer)).toBe("active");
    expect(await copies(id)).toHaveLength(1);
    // Editable again: a review write goes through, and a new request may be made.
    expect((await owner.query(`UPDATE "Invoice" SET page_count = page_count WHERE id = $1`, [sample.invoice])).rowCount).toBe(1);
    expect(await step()).toBe("idle");
    expect(await updateConversion(sqlOf(app), { conversionId: id, step: "retry", reviewerSub: ADA.sub, actor: ADA.name })).toMatchObject({ ok: false });
    const again = await convert(sample);
    expect(again).not.toBe(id);
  }, 120_000);

  it("refuses to finish or retry when the prospect's files changed since the request", async () => {
    const sample = await auditedSample();
    const id = await convert(sample);
    const lease = randomUUID();
    await app.query(`SELECT sample_conversion_claim($1::uuid) AS c`, [lease]);
    // A report appears that the request never listed (forced in; the prospect is frozen to every real writer).
    await reportFor(sample);
    const copy = (await owner.query<{ id: string }>(`SELECT id FROM "SampleConversionCopy" WHERE conversion_id = $1`, [id])).rows[0]?.id;
    await app.query(`SELECT sample_conversion_staged($1::uuid, $2::uuid, $3::uuid, 'v-staged', false)`, [id, lease, copy]);
    await expect(app.query(`SELECT sample_conversion_finish($1::uuid, $2::uuid)`, [id, lease])).rejects.toThrow(
      "The sample audit changed since this conversion was asked for. Cancel it and start again.",
    );
    // Three failures later staff cannot retry it either: it must be cancelled and asked for again.
    await app.query(`SELECT sample_conversion_release($1::uuid, $2::uuid, 'changed')`, [id, lease]);
    bucket.failPuts = 100;
    expect(await step()).toBe("retry");
    expect(await step()).toBe("retry");
    expect(await step()).toBe("idle");
    expect(await conversion(id)).toMatchObject({ state: "failed" });
    expect(await updateConversion(sqlOf(app), { conversionId: id, step: "retry", reviewerSub: ADA.sub, actor: ADA.name })).toMatchObject({
      ok: false,
      message: "The sample audit changed since this conversion was asked for. Cancel it and start again.",
    });
  }, 120_000);

  it("accepts an object already at a conversion key only when its bytes match", async () => {
    const sample = await auditedSample();
    const id = await convert(sample);
    const stageKey = `samples/converting/${sample.submission}/documents/${sha256(MISSING_PDF)}.pdf`;
    bucket.add(stageKey, randomBytes(16));
    expect(await step()).toBe("retry");
    expect((await conversion(id))?.error).toBe("A different file is already stored at a conversion key.");
    expect((await owner.query(`SELECT kind FROM "Customer" WHERE id = $1`, [sample.customer])).rows[0]).toEqual({ kind: "prospect" });
    // The same bytes (a retry after a lost response) are accepted.
    bucket.objects.delete(stageKey);
    bucket.add(stageKey, MISSING_PDF);
    expect(await step()).toBe("converted");
    // Same at the final key.
    const finalKey = `documents/${sample.customer}/${sha256(MISSING_PDF)}.pdf`;
    bucket.add(finalKey, randomBytes(16));
    expect(await step()).toBe("retry");
    expect((await owner.query(`SELECT storage_key FROM "Document" WHERE id = $1`, [sample.documentId])).rows[0]?.storage_key).toBe(stageKey);
    bucket.objects.delete(finalKey);
    // A failed move waits 5 minutes before the next try.
    expect(await step()).toBe("idle");
    await retryMoveNow(id);
    expect(await step()).toBe("moved");
    expect((await owner.query(`SELECT storage_key FROM "Document" WHERE id = $1`, [sample.documentId])).rows[0]?.storage_key).toBe(finalKey);
  }, 120_000);

  /** Five minutes pass for a failed move (its leased_at is the time of the failure). */
  async function retryMoveNow(id: string): Promise<void> {
    await owner.query(`SET session_replication_role = replica`);
    await owner.query(`UPDATE "SampleConversion" SET leased_at = now() - interval '6 minutes' WHERE id = $1 AND state = 'done'`, [id]);
    await owner.query(`SET session_replication_role = DEFAULT`);
  }

  it("lets another conversion move while one move keeps failing, and the failing one recovers later", async () => {
    const a = await auditedSample();
    const aId = await convert(a);
    expect(await step()).toBe("converted");
    // A's final key holds different bytes, so its move fails every time.
    const aFinal = `documents/${a.customer}/${sha256(MISSING_PDF)}.pdf`;
    bucket.add(aFinal, randomBytes(16));
    expect(await step()).toBe("retry");
    expect(await conversion(aId)).toMatchObject({ state: "done", lease_token: null });
    expect((await conversion(aId))?.leased_at).not.toBeNull();
    // A is the oldest conversion but is not claimed again for 5 minutes, so B converts and moves behind it.
    const b = await auditedSample("Other Co", "lee@other.com");
    const bId = await convert(b, "other_co");
    expect(await step()).toBe("converted");
    expect(await step()).toBe("moved");
    expect((await conversion(bId))?.staging_cleared_at).not.toBeNull();
    expect(await step()).toBe("idle");
    expect((await owner.query(`SELECT storage_key FROM "Document" WHERE id = $1`, [a.documentId])).rows[0]?.storage_key).toMatch(/^samples\/converting\//);
    // Five minutes later A is tried again and fails again (still waiting, B unaffected); with the stray object
    // gone, the try after that recovers it.
    await retryMoveNow(aId);
    expect(await step()).toBe("retry");
    expect(await step()).toBe("idle");
    bucket.objects.delete(aFinal);
    await retryMoveNow(aId);
    expect(await step()).toBe("moved");
    expect((await conversion(aId))?.staging_cleared_at).not.toBeNull();
    expect((await owner.query(`SELECT storage_key FROM "Document" WHERE id = $1`, [a.documentId])).rows[0]).toEqual({ storage_key: aFinal });
    expect(await step()).toBe("idle");
  }, 120_000);

  it("deletes only one submission's staged prefix", () => {
    expect(stagingPrefixAllowed(`samples/converting/${randomUUID()}/`)).toBe(true);
    expect(stagingPrefixAllowed("samples/converting/")).toBe(false);
    expect(stagingPrefixAllowed(`samples/kept/${randomUUID()}/`)).toBe(false);
    expect(stagingPrefixAllowed(`documents/${randomUUID()}/`)).toBe(false);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Portal money and "on file"
  // ---------------------------------------------------------------------------------------------------------------

  async function authorize(customer: string): Promise<string> {
    // In force whatever the year: January 5 of last year through December 31 of next year.
    const year = new Date().getUTCFullYear();
    const name = await recordLegalName(sqlOf(app), { customerId: customer, replaces: null, legalName: "Acme Imports LLC", aliases: "", source: "State registry entry", staff: ADA });
    if (!name.ok) throw new Error(name.message);
    const sha = "a".repeat(64);
    const saved = await recordAuthorization(sqlOf(app), {
      customerId: customer,
      file: { key: `authorizations/${customer}/${sha}.pdf`, versionId: "v-1", sha256: sha, byteSize: 1200, contentType: "application/pdf" },
      fields: { replaces: null, legalNameId: name.id, signedOn: `${year - 1}-01-02`, validFrom: `${year - 1}-01-05`, validUntil: `${year + 1}-12-31`, covers: ["sample_line"], signerName: "Grace Hopper", signerTitle: "Controller" },
      staff: ADA,
    });
    if (!saved.ok) throw new Error(saved.message);
    return saved.id;
  }

  const latestRun = async (customer: string) =>
    (await owner.query<{ id: string }>(`SELECT id FROM "ProcessingRun" WHERE customer_id = $1 AND kind = 'rules' AND finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1`, [customer])).rows[0]?.id ?? "";

  /** What the portal would count for this run's findings, with the run marked published (the portal's other gate). */
  async function portalCounts(customer: string, run: string): Promise<{ counts: boolean; listed: boolean }[]> {
    // Forced in: publishing has its own checks, covered elsewhere. This test is about the money gate alone.
    await owner.query(`SET session_replication_role = replica`);
    await owner.query(`INSERT INTO "AuditEvent" (customer_id, actor, action, payload) VALUES ($1, 'Ada', 'results_published', jsonb_build_object('processing_run_id', $2::text))`, [customer, run]);
    await owner.query(`SET session_replication_role = DEFAULT`);
    const rows = await owner.query<{ counts: boolean; listed: boolean }>(
      `SELECT portal_finding_counts($1::uuid, f.id) AS counts,
              (portal_run_item(r.page_records, f.convention, f.invoice_id)->>'do_not_pursue' IS DISTINCT FROM 'true') AS listed
       FROM "Finding" f JOIN "ProcessingRun" r ON r.id = f.processing_run_id
       WHERE f.processing_run_id = $2 AND f.convention IN ('day0', 'day1') ORDER BY f.id`,
      [customer, run],
    );
    return rows.rows;
  }

  const countsMoney = async (customer: string, run: string) =>
    (await owner.query<{ ok: boolean }>(`SELECT portal_run_counts_money($1::uuid, $2::uuid) AS ok`, [customer, run])).rows[0]?.ok;

  it("never counts a check-only carrier in the portal: not before an authorization, not after it until a new run with the carrier marked", async () => {
    const sample = await auditedSample();
    await convert(sample);
    expect(await step()).toBe("converted");
    const sampleRun = await latestRun(sample.customer);
    // The sample's run has findings the old portal code would have counted: the check-only carrier is not do_not_pursue.
    const before = await portalCounts(sample.customer, sampleRun);
    expect(before.length).toBeGreaterThan(0);
    expect(before.every((row) => row.listed)).toBe(true);
    expect(before.every((row) => !row.counts)).toBe(true);
    expect(await countsMoney(sample.customer, sampleRun)).toBe(false);

    // A new run with no authorization on file: still nothing.
    await runCustomerChecks(sqlOf(app), sample.customer);
    const unauthorized = await latestRun(sample.customer);
    expect(unauthorized).not.toBe(sampleRun);
    expect((await portalCounts(sample.customer, unauthorized)).every((row) => !row.counts)).toBe(true);

    // The authorization is recorded. Runs made before it still never count.
    await authorize(sample.customer);
    expect(await countsMoney(sample.customer, sampleRun)).toBe(false);
    expect(await countsMoney(sample.customer, unauthorized)).toBe(false);
    // A run after it, on settings that still say check only (no authorization in the settings): not counted.
    await runCustomerChecks(sqlOf(app), sample.customer);
    const stillCheckOnly = await latestRun(sample.customer);
    expect((await portalCounts(sample.customer, stillCheckOnly)).every((row) => !row.counts)).toBe(true);

    // Staff mark the carrier (pursue) with the authorization in the settings; the next run counts.
    const config = await latestConfig(sample.customer);
    await saveSettings(sample.customer, {
      ...config,
      audit_parties: [],
      billing_parties: { pursue: ["sample_line"], do_not_pursue: [] },
      authorization: { document: "auth.pdf", signed_on: "2026-12-01", valid_until: "2027-12-31", covers: ["sample_line"] },
    });
    await runCustomerChecks(sqlOf(app), sample.customer);
    const marked = await latestRun(sample.customer);
    expect(await countsMoney(sample.customer, marked)).toBe(true);
    expect((await portalCounts(sample.customer, marked)).some((row) => row.counts)).toBe(true);
    // The older runs stay uncounted.
    expect(await countsMoney(sample.customer, stillCheckOnly)).toBe(false);
  }, 180_000);

  it("leaves a customer that never was a sample unchanged", async () => {
    const real = (await owner.query<{ id: string }>(`INSERT INTO "Customer" (config_id, display_name) VALUES ('harbor_home', 'Harbor Home Goods') RETURNING id`)).rows[0]?.id ?? "";
    expect(await countsMoney(real, randomUUID())).toBe(true);
    expect((await owner.query(`SELECT customer_may_dispute($1::uuid) AS ok`, [real])).rows[0]).toEqual({ ok: true });
  });

  it("reads authorization on file only from customer_authorization_state", async () => {
    const sample = await auditedSample();
    await convert(sample);
    expect(await step()).toBe("converted");
    const agree = async () => {
      const row = (await owner.query<{ state: string; authorized: boolean; may: boolean }>(
        `SELECT customer_authorization_state($1::uuid, clock_timestamp())->>'state' AS state, sample_customer_authorized($1::uuid) AS authorized,
                customer_may_dispute($1::uuid) AS may`,
        [sample.customer],
      )).rows[0];
      expect(row?.authorized).toBe(row?.state === "current");
      expect(row?.may).toBe(row?.state === "current");
      return row?.state;
    };
    expect(await agree()).toBe("none");
    // An authorization object in the settings alone is not "on file".
    const config = await latestConfig(sample.customer);
    await saveSettings(sample.customer, {
      ...config,
      audit_parties: [],
      billing_parties: { pursue: ["sample_line"], do_not_pursue: [] },
      authorization: { document: "auth.pdf", signed_on: "2026-12-01", valid_until: "2027-12-31", covers: ["sample_line"] },
    });
    expect(await agree()).toBe("none");
    const authorization = await authorize(sample.customer);
    expect(await agree()).toBe("current");
    expect(await revokeAuthorization(sqlOf(app), { customerId: sample.customer, authorizationId: authorization, reason: "Customer withdrew it", staff: ADA })).toMatchObject({ ok: true });
    expect(await agree()).toBe("revoked");
  }, 120_000);

  // ---------------------------------------------------------------------------------------------------------------
  // Pinned: every reader of a report's stored key goes through report_export_file
  // ---------------------------------------------------------------------------------------------------------------

  it("reads a report's stored key only through report_export_file", async () => {
    // Database functions that name the key columns: the writer's guard, the conversion (which copies the keys) and
    // report_export_file itself. Every other reader calls report_export_file.
    const named = await owner.query<{ proname: string; uses: boolean }>(
      `SELECT p.proname, p.prosrc ~ 'report_export_file\\(' AS uses FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.prosrc ~ '(pdf_key|csv_key)' ORDER BY p.proname`,
    );
    const writersAndCopies = ["report_export_file", "sample_conversion_claim", "sample_conversion_finish", "sample_conversion_manifest", "sample_conversion_moved", "sample_report_export_guard"];
    expect(named.rows.filter((row) => !writersAndCopies.includes(row.proname))).toEqual([
      { proname: "portal_report_rows", uses: true },
      { proname: "staff_sample_report_link", uses: true },
    ]);
    const opener = await owner.query<{ src: string }>(`SELECT prosrc AS src FROM pg_proc WHERE proname = 'portal_sample_report_open'`);
    expect(opener.rows[0]?.src).toContain("report_export_file(");

    // Application code: the worker's report job writes the keys, the portal reads portal_report_rows' columns, and the
    // staff app reads report_export_file. Nothing else names them.
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === ".next" || entry.name === "dist" || entry.name === "prisma") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) && /\b(pdf_key|csv_key)\b/.test(fs.readFileSync(full, "utf8"))) {
          found.push(path.relative(repoRoot, full));
        }
      }
    };
    walk(path.join(repoRoot, "apps"));
    walk(path.join(repoRoot, "packages"));
    expect(found.sort()).toEqual(["apps/dd-portal/src/reports.ts", "apps/dd-worker/src/report/run.ts", "packages/portal/src/query.ts"]);
    expect(fs.readFileSync(path.join(repoRoot, "packages/portal/src/query.ts"), "utf8")).toContain("FROM portal_report ");
    expect(fs.readFileSync(path.join(webRoot, "src/report/export.ts"), "utf8")).toContain("report_export_file(e.id, $3)");
  });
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
