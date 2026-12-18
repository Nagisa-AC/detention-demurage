import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import { customerConfigSchema, realPdfLimits, type CustomerConfig } from "dd-core";
import { stringifyCustomerConfig } from "dd-core/config-write";
import { appDatabaseUrl, testDatabaseUrl } from "./guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./test-role";
import { readContainers } from "../containers-data";
import { sampleExpiredFor } from "../customer-label";
import { loadFindingDetail, readFindingsBoard } from "../findings-data";
import { transitionFinding } from "../finding-status";
import { readManualFile } from "../manual-entry";
import { readInvoice, readQueue, recordApproval, recordBillingParty } from "../review-data";
import { runCustomerChecks } from "../rules-run";
import { declineSample, processSample, readSampleDetail, readSampleList } from "../samples";
import { listInvoices } from "../screen-data";
import { insertSettingsVersion, listedCustomers, readCustomerSettings } from "../settings";
import { carrierMarkProblems, CHOOSE_MARK, draftFromConfig, recordAuthorization, settingsYaml } from "../settings-draft";
import { diagnoseRun } from "../../../dd-worker/src/diagnose";
import { claimSampleFile, intakeSampleFile, recoverStuckSamples, sampleIntakeNext, type SampleObjects } from "../../../dd-worker/src/sample-intake";
import { claimNext, finishRun, loadRunDocument, runCustomerLive } from "../../../dd-worker/src/queue";
import { runOnce } from "../../../dd-worker/src/loop";
import { versionedGet } from "../../../dd-worker/src/object-read";
import { assembleRead } from "../../../dd-worker/src/read";
import { pagesFromFixture, textOf } from "../../../dd-worker/src/synthetic-pages";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj << >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n");
const OTHER = new TextEncoder().encode("%PDF-1.7\n2 0 obj << >> endobj\ntrailer << /Root 2 0 R >>\n%%EOF\n");
const REVIEWER = "staff-sub-1";
const ADA = { sub: REVIEWER, name: "Ada" };
const CHANGED = "The repeat warnings changed. Review them again.";
const MISSING_PDF = new Uint8Array(fs.readFileSync(path.resolve(webRoot, "../../fixtures/synthetic/missing_elements.pdf")));
const SAMPLE_TABLES = `"SampleIntake", "SampleDecision", "SampleProspect", "SampleFile", "SampleSubmission"`;

type Seeded = { id: string; files: { id: string; key: string; version: string; bytes: Uint8Array }[] };

describe("sample audit processing database (E3a)", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let worker: Pool;
  let savedUrl: string | undefined;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_sample_processing_test";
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
    worker = new Pool({ connectionString: appDatabaseUrl(ownerUrl), max: 2 });
    // The readers the pages call open their own connection from DATABASE_URL, as dd_app.
    savedUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = appDatabaseUrl(ownerUrl);
  }, 60_000);

  afterAll(async () => {
    if (savedUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedUrl;
    await worker?.end();
    await app?.end();
    await owner?.end();
  });

  beforeEach(async () => {
    await owner.query(`TRUNCATE TABLE ${SAMPLE_TABLES}, "ProcessingRun", "Document", "AuditEvent", "PortalUser",
      "CustomerConfigVersion", "Biller", "Customer" CASCADE`);
  });

  /** A received submission with passed files (and optionally one rejected file), as E2 leaves it. */
  async function seedSubmission(options: {
    company?: string;
    email?: string;
    files?: Uint8Array[];
    rejected?: boolean;
    receivedDaysAgo?: number;
    status?: "received" | "rejected" | "open";
    createdHoursAgo?: number;
  } = {}): Promise<Seeded> {
    const status = options.status ?? "received";
    const inserted = await owner.query<{ id: string }>(
      `INSERT INTO "SampleSubmission" (token_hash, email, contact_name, company, ip_hash, status, statement_version,
                                       finalized_at, created_at)
       VALUES ($1, $2, 'Dana Reyes', $3, $4, $5, 'v1',
               CASE WHEN $5 = 'open' THEN NULL ELSE now() - make_interval(days => $6) END,
               now() - make_interval(hours => $7))
       RETURNING id`,
      [
        randomBytes(32),
        options.email ?? "dana@acme-imports.com",
        options.company ?? "Acme Imports, Inc.",
        "a".repeat(64),
        status,
        options.receivedDaysAgo ?? 0,
        options.createdHoursAgo ?? (options.receivedDaysAgo ?? 0) * 24,
      ],
    );
    const id = inserted.rows[0]?.id ?? "";
    const files: Seeded["files"] = [];
    if (status !== "received") return { id, files };
    let position = 0;
    for (const bytes of options.files ?? [PDF]) {
      position += 1;
      const fileId = randomUUID();
      const key = `samples/kept/${id}/${fileId}/${randomUUID()}.pdf`;
      const version = `kept-${position}-${randomUUID()}`;
      await owner.query(
        `INSERT INTO "SampleFile" (id, submission_id, position, file_name, declared_size, state, byte_size,
                                   incoming_version, storage_key, kept_version, checked_at)
         VALUES ($1, $2, $3, $4, $5, 'passed', $5, 'incoming-1', $6, $7, now())`,
        [fileId, id, position, `SL-${position}.pdf`, bytes.byteLength, key, version],
      );
      files.push({ id: fileId, key, version, bytes });
    }
    if (options.rejected === true) {
      await owner.query(
        `INSERT INTO "SampleFile" (submission_id, position, file_name, declared_size, state, reason, checked_at)
         VALUES ($1, $2, 'notes.docx', 100, 'rejected', 'malformed', now())`,
        [id, position + 1],
      );
    }
    return { id, files };
  }

  /** The hash of the warnings the detail page shows now, as its decision form would send it back. */
  async function seenNow(submission: string): Promise<string> {
    return (await app.query<{ seen: string }>(`SELECT staff_sample_matches_seen($1::uuid) AS seen`, [submission])).rows[0]?.seen ?? "";
  }

  const accept = async (submission: string, note: string | null = null, seen?: string) =>
    app.query<{ customer: string }>(`SELECT staff_sample_process($1::uuid, $2, 'Ada', $3, $4) AS customer`, [
      submission,
      REVIEWER,
      note,
      seen ?? (await seenNow(submission)),
    ]);

  const decline = async (submission: string, reason: string, note: string | null = null, seen?: string) =>
    app.query(`SELECT staff_sample_decline($1::uuid, $2, 'Ada', $3, $4, $5)`, [submission, REVIEWER, reason, note, seen ?? (await seenNow(submission))]);

  async function acceptAndProcess(submission: string): Promise<string> {
    const result = await accept(submission);
    const customer = result.rows[0]?.customer;
    if (customer === undefined) throw new Error("no prospect");
    return customer;
  }

  /** A versioned bucket: every key keeps each version written to it. */
  function bucket(seeded: Seeded, extra: (key: string) => { versionId: string; bytes: Uint8Array }[] = () => []) {
    const versions = new Map<string, { versionId: string; bytes: Uint8Array }[]>();
    for (const file of seeded.files) versions.set(file.key, [{ versionId: file.version, bytes: file.bytes }, ...extra(file.key)]);
    const reads: { key: string; version: string }[] = [];
    const objects: SampleObjects = {
      getVersion: async (key, version) => {
        reads.push({ key, version });
        return versions.get(key)?.find((entry) => entry.versionId === version)?.bytes ?? null;
      },
    };
    return { objects, reads };
  }

  const intake = (objects: SampleObjects) =>
    sampleIntakeNext({ pool: worker, leaseSeconds: 300, objects, limits: realPdfLimits({}), log: () => undefined });

  async function expireSubmission(submission: string): Promise<void> {
    await owner.query(`UPDATE "SampleSubmission" SET finalized_at = now() - interval '31 days' WHERE id = $1`, [submission]);
  }

  it("Accept & process records one decision and creates a prospect, never a customer", async () => {
    const seeded = await seedSubmission({ files: [PDF, OTHER], rejected: true });
    const customer = await acceptAndProcess(seeded.id);

    const row = await owner.query(`SELECT kind, config_id, display_name FROM "Customer" WHERE id = $1`, [customer]);
    expect(row.rows[0]).toEqual({ kind: "prospect", config_id: `sample_${seeded.id.replace(/-/g, "").slice(0, 12)}`, display_name: "Acme Imports, Inc." });
    expect((await owner.query(`SELECT submission_id FROM "SampleProspect" WHERE customer_id = $1`, [customer])).rows).toEqual([
      { submission_id: seeded.id },
    ]);
    // The submission is not linked as a customer until conversion (E3b).
    expect((await owner.query(`SELECT customer_id FROM "SampleSubmission" WHERE id = $1`, [seeded.id])).rows[0]).toEqual({ customer_id: null });

    const decision = await owner.query(`SELECT decision, reason, decided_by, decided_by_name FROM "SampleDecision" WHERE submission_id = $1`, [seeded.id]);
    expect(decision.rows).toEqual([{ decision: "accepted", reason: null, decided_by: REVIEWER, decided_by_name: "Ada" }]);

    // Starter settings parse with the app's own schema: no authorization, nothing pursued.
    const config = await owner.query<{ config: unknown }>(`SELECT config FROM "CustomerConfigVersion" WHERE customer_id = $1`, [customer]);
    const parsed = customerConfigSchema.parse(config.rows[0]?.config);
    expect(parsed.authorization).toBeNull();
    expect(parsed.billing_parties.pursue).toEqual([]);
    expect(parsed.fee_pct).toBe("0.25");
    expect(parsed.lookback_from).toBe("2022-06-16");

    // One queued read per passed file; the rejected file is not queued.
    const queued = await owner.query(`SELECT file_id, state FROM "SampleIntake" WHERE submission_id = $1 ORDER BY created_at, file_id`, [seeded.id]);
    expect(queued.rows.map((r) => r.state)).toEqual(["queued", "queued"]);
    expect(new Set(queued.rows.map((r) => r.file_id))).toEqual(new Set(seeded.files.map((f) => f.id)));

    const events = await owner.query(`SELECT action FROM "AuditEvent" WHERE customer_id = $1 ORDER BY action`, [customer]);
    expect(events.rows.map((r) => r.action)).toEqual(["customer_added", "sample_processing_started", "settings_saved"]);

    // One decision per submission: a second Accept, or a Decline, is refused and creates nothing.
    await expect(accept(seeded.id)).rejects.toThrow("This request already has a decision.");
    await expect(decline(seeded.id, "repeat")).rejects.toThrow("This request already has a decision.");
    expect((await owner.query(`SELECT count(*)::int AS n FROM "Customer"`)).rows[0]).toEqual({ n: 1 });
  });

  it("Decline needs a reason (and a note for other), creates nothing, and is final", async () => {
    const seeded = await seedSubmission();
    await expect(decline(seeded.id, "spam")).rejects.toThrow("Choose a reason.");
    await expect(decline(seeded.id, "other")).rejects.toThrow("Say why in the note.");
    await decline(seeded.id, "repeat", "Second request this month.");
    const decision = await owner.query(`SELECT decision, reason, note FROM "SampleDecision" WHERE submission_id = $1`, [seeded.id]);
    expect(decision.rows).toEqual([{ decision: "declined", reason: "repeat", note: "Second request this month." }]);
    expect((await owner.query(`SELECT count(*)::int AS n FROM "Customer"`)).rows[0]).toEqual({ n: 0 });
    await expect(accept(seeded.id)).rejects.toThrow("This request already has a decision.");
    expect((await owner.query(`SELECT sample_history_status($1::uuid) AS s`, [seeded.id])).rows[0]).toEqual({ s: "declined" });
  });

  it("refuses to process a request past day 10, one with no passed file, or one not received", async () => {
    const old = await seedSubmission({ receivedDaysAgo: 11 });
    await expect(accept(old.id)).rejects.toThrow("more than 10 days old");
    const none = await seedSubmission({ files: [] });
    await expect(accept(none.id)).rejects.toThrow("no file to read");
    const open = await seedSubmission({ status: "open" });
    await expect(accept(open.id)).rejects.toThrow("Only a received request can be processed.");
    expect((await owner.query(`SELECT count(*)::int AS n FROM "SampleDecision"`)).rows[0]).toEqual({ n: 0 });
  });

  it("the worker reads each file at its exact kept version, never a later object under the same key", async () => {
    const seeded = await seedSubmission({ files: [PDF] });
    const customer = await acceptAndProcess(seeded.id);
    const file = seeded.files[0];
    if (file === undefined) throw new Error("no file");
    // A later object under the same key (which the bucket policy forbids) must never be read in its place.
    const { objects, reads } = bucket(seeded, () => [{ versionId: "later", bytes: OTHER }]);
    expect(await intake(objects)).toBe("accepted");
    expect(reads).toEqual([{ key: file.key, version: file.version }]);

    const document = await owner.query(`SELECT id, storage_key, storage_version, sha256, byte_size FROM "Document" WHERE customer_id = $1`, [customer]);
    expect(document.rows).toHaveLength(1);
    expect(document.rows[0]).toMatchObject({
      storage_key: file.key,
      storage_version: file.version,
      sha256: createHash("sha256").update(PDF).digest("hex"),
      byte_size: PDF.byteLength,
    });
    const intakeRow = await owner.query(`SELECT state, document_id FROM "SampleIntake" WHERE file_id = $1`, [file.id]);
    expect(intakeRow.rows[0]).toEqual({ state: "accepted", document_id: document.rows[0]?.id });
    const events = await owner.query(`SELECT actor, action FROM "AuditEvent" WHERE customer_id = $1 AND action = 'upload_received'`, [customer]);
    expect(events.rows).toEqual([{ actor: `sample:${seeded.id}`, action: "upload_received" }]);

    // The extract run is claimed with the same key and version, and the reader asks S3 for exactly that version.
    const claimed = await claimNext(worker, 900);
    expect(claimed).toMatchObject({ kind: "extract", customerId: customer, storageKey: file.key, storageVersion: file.version });
    expect(versionedGet("bucket", file.key, file.version).input).toEqual({ Bucket: "bucket", Key: file.key, VersionId: file.version });
    expect(() => versionedGet("bucket", file.key, null)).toThrow("needs its stored version");
    expect(() => versionedGet("bucket", "documents/c/x.pdf", "v1")).toThrow("Only sample audit files");
    expect(versionedGet("bucket", "documents/c/x.pdf", null).input).toEqual({ Bucket: "bucket", Key: "documents/c/x.pdf" });
  });

  it("a missing version is refused as missing, S3 trouble is retried, and bytes that differ are refused", async () => {
    const seeded = await seedSubmission({ files: [PDF, OTHER] });
    await acceptAndProcess(seeded.id);
    const [first, second] = seeded.files;
    if (first === undefined || second === undefined) throw new Error("no files");
    let failing = true;
    const objects: SampleObjects = {
      getVersion: async (key, version) => {
        if (key === first.key) {
          if (failing) throw Object.assign(new Error("AccessDenied"), { name: "AccessDenied" });
          return version === first.version ? first.bytes : null;
        }
        // The second file's kept version is gone.
        return null;
      },
    };
    const outcomes: string[] = [];
    for (let step = 0; step < 4; step += 1) {
      const outcome = await intake(objects);
      outcomes.push(outcome);
      // S3 recovers after the first failure.
      if (outcome === "retry") failing = false;
    }
    expect(outcomes.filter((o) => o === "retry")).toHaveLength(1);
    expect(outcomes).toContain("rejected");
    expect(outcomes).toContain("accepted");
    expect(outcomes.at(-1)).toBe("idle");
    // A 403 is never "missing": the first file was retried and then read.
    expect((await owner.query(`SELECT state, reason, attempts FROM "SampleIntake" WHERE file_id = $1`, [first.id])).rows[0]).toEqual({
      state: "accepted",
      reason: null,
      attempts: 2,
    });
    expect((await owner.query(`SELECT state, reason FROM "SampleIntake" WHERE file_id = $1`, [second.id])).rows[0]).toEqual({ state: "rejected", reason: "missing" });

    // Same key and version, other bytes than the size the form checked: refused.
    const changed = await seedSubmission({ company: "Other Co", email: "x@other.com", files: [PDF] });
    await acceptAndProcess(changed.id);
    const claimed = await claimSampleFile(worker, 300);
    if (claimed === null) throw new Error("not claimed");
    const outcome = await intakeSampleFile({
      pool: worker,
      claimed,
      objects: { getVersion: async () => OTHER.subarray(0, OTHER.byteLength - 1) },
      limits: realPdfLimits({}),
    });
    expect(outcome).toBe("rejected");
    expect((await owner.query(`SELECT reason FROM "SampleIntake" WHERE file_id = $1`, [claimed.fileId])).rows[0]).toEqual({ reason: "checksum" });
  });

  it("the same PDF sent twice in one sample becomes one document", async () => {
    const seeded = await seedSubmission({ files: [PDF, PDF] });
    const customer = await acceptAndProcess(seeded.id);
    const { objects } = bucket(seeded);
    expect(await intake(objects)).toBe("accepted");
    expect(await intake(objects)).toBe("duplicate");
    expect((await owner.query(`SELECT count(*)::int AS n FROM "Document" WHERE customer_id = $1`, [customer])).rows[0]).toEqual({ n: 1 });
    expect((await owner.query(`SELECT count(DISTINCT document_id)::int AS n FROM "SampleIntake" WHERE customer_id = $1`, [customer])).rows[0]).toEqual({ n: 1 });
    expect((await owner.query(`SELECT count(*)::int AS n FROM "ProcessingRun" WHERE customer_id = $1`, [customer])).rows[0]).toEqual({ n: 1 });
  });

  it("isolates a prospect: no portal, billing, disputes, publishing, reports or other documents", async () => {
    const seeded = await seedSubmission();
    const prospect = await acceptAndProcess(seeded.id);
    // Staff cannot make a prospect by hand, and kind never changes.
    await expectCode(app.query(`INSERT INTO "Customer" (config_id, display_name, kind) VALUES ('fake_prospect', 'Fake', 'prospect')`), "42501");
    await expectCode(app.query(`UPDATE "Customer" SET kind = 'customer' WHERE id = $1`, [prospect]), "42501");

    await expectCode(app.query(`INSERT INTO "PortalUser" (customer_id, cognito_sub, email) VALUES ($1, 'sub-x', 'x@acme-imports.com')`, [prospect]), "42501");
    await expectCode(
      app.query(`INSERT INTO "AuditEvent" (customer_id, actor, action, payload) VALUES ($1, 'Ada', 'results_published', '{}'::jsonb)`, [prospect]),
      "42501",
    );
    await expectCode(app.query(`INSERT INTO "ProcessingRun" (customer_id, kind) VALUES ($1, 'report')`, [prospect]), "42501");
    // A staff upload under documents/ is refused for a prospect; so is another submission's file.
    await expectCode(
      app.query(`INSERT INTO "Document" (customer_id, sha256, byte_size, storage_key) VALUES ($1, $2, 10, $3)`, [prospect, "c".repeat(64), `documents/${prospect}/x.pdf`]),
      "42501",
    );
    const other = await seedSubmission({ company: "Someone Else", email: "a@else.com" });
    const otherFile = other.files[0];
    if (otherFile === undefined) throw new Error("no file");
    await expectCode(
      app.query(`INSERT INTO "Document" (customer_id, sha256, byte_size, storage_key, storage_version) VALUES ($1, $2, 10, $3, $4)`, [
        prospect,
        "d".repeat(64),
        otherFile.key,
        otherFile.version,
      ]),
      "42501",
    );
    // A customer's document is never under samples/, and a sample key always carries its version.
    const real = await owner.query<{ id: string }>(`INSERT INTO "Customer" (config_id, display_name) VALUES ('harbor_home', 'Harbor') RETURNING id`);
    const realId = real.rows[0]?.id ?? "";
    await expectCode(
      app.query(`INSERT INTO "Document" (customer_id, sha256, byte_size, storage_key, storage_version) VALUES ($1, $2, 10, $3, $4)`, [
        realId,
        "e".repeat(64),
        otherFile.key,
        otherFile.version,
      ]),
      "42501",
    );
    await expect(
      app.query(`INSERT INTO "Document" (customer_id, sha256, byte_size, storage_key) VALUES ($1, $2, 10, 'samples/kept/x.pdf')`, [prospect, "f".repeat(64)]),
    ).rejects.toThrow();

    // Dispute permission is separate from audit permission.
    const may = await owner.query(`SELECT customer_may_dispute($1::uuid) AS prospect, customer_may_dispute($2::uuid) AS customer`, [prospect, realId]);
    expect(may.rows[0]).toEqual({ prospect: false, customer: true });
  });

  it("settings: no authorization only for a sample prospect, never a signed one, and nothing pursued without it", async () => {
    const seeded = await seedSubmission();
    const prospect = await acceptAndProcess(seeded.id);
    const base = (await owner.query<{ config: Record<string, unknown> }>(`SELECT config FROM "CustomerConfigVersion" WHERE customer_id = $1`, [prospect])).rows[0]?.config ?? {};
    const save = (customer: string, version: number, config: Record<string, unknown>) =>
      app.query(`INSERT INTO "CustomerConfigVersion" (customer_id, version, config, created_by) VALUES ($1, $2, $3::jsonb, 'Ada')`, [
        customer,
        version,
        JSON.stringify(config),
      ]);
    const authorization = { document: "auth.pdf", signed_on: "2027-01-10", valid_until: "2028-01-10", covers: ["sample_line"] };
    await expect(save(prospect, 2, { ...base, authorization })).rejects.toThrow("A sample audit prospect has no signed authorization.");
    await expect(save(prospect, 2, { ...base, billing_parties: { pursue: ["sample_line"], do_not_pursue: [] } })).rejects.toThrow(
      "Pursuing a carrier needs the signed authorization.",
    );
    await save(prospect, 2, { ...base, audit_parties: ["sample_line"] });

    const real = await owner.query<{ id: string }>(`INSERT INTO "Customer" (config_id, display_name) VALUES ('harbor_home', 'Harbor') RETURNING id`);
    const realId = real.rows[0]?.id ?? "";
    await expect(save(realId, 1, { ...base, id: "harbor_home", authorization: null })).rejects.toThrow("Settings need the signed authorization.");
    await save(realId, 1, { ...base, id: "harbor_home", authorization });

    // Check only is not for a regular customer, however the document is shaped.
    const CHECK_ONLY = "Check only is for a sample audit with no signed authorization.";
    await expect(save(realId, 2, { ...base, id: "harbor_home", authorization, audit_parties: ["cobalt_line"] })).rejects.toThrow(CHECK_ONLY);
    const keyless = Object.fromEntries(Object.entries(base).filter(([key]) => key !== "authorization"));
    await expect(save(realId, 2, { ...keyless, id: "harbor_home", audit_parties: ["cobalt_line"] })).rejects.toThrow(CHECK_ONLY);
    await expect(save(realId, 2, { ...base, id: "harbor_home", authorization, audit_parties: "cobalt_line" })).rejects.toThrow(CHECK_ONLY);
    // The settings save staff use refuses it first, with the problem on the list.
    const yaml = stringifyCustomerConfig({ ...base, id: "harbor_home", authorization, audit_parties: ["cobalt_line"] } as unknown as CustomerConfig);
    expect(await insertSettingsVersion(sqlOf(app), { customerId: realId, yaml, actor: "Ada" })).toEqual({
      ok: false,
      problems: [{ path: "audit_parties", message: "check only needs authorization to be null; mark each carrier pursue or do not pursue" }],
    });
    expect((await owner.query(`SELECT count(*)::int AS n FROM "CustomerConfigVersion" WHERE customer_id = $1`, [realId])).rows[0]).toEqual({ n: 1 });
  });

  it("a customer converted from a sample waits for its signed authorization before any dispute work", async () => {
    const seeded = await seedSubmission();
    const customer = await acceptAndProcess(seeded.id);
    // Conversion itself is E3b. Here the row is flipped by the owner, as that function will.
    await owner.query(`SET session_replication_role = replica`);
    await owner.query(`UPDATE "Customer" SET kind = 'customer' WHERE id = $1`, [customer]);
    await owner.query(`SET session_replication_role = DEFAULT`);
    expect((await owner.query(`SELECT sample_prospect_state($1::uuid) AS s`, [customer])).rows[0]).toEqual({ s: "converted" });
    expect((await owner.query(`SELECT customer_may_dispute($1::uuid) AS ok`, [customer])).rows[0]).toEqual({ ok: false });
    const base = (await owner.query<{ config: Record<string, unknown> }>(`SELECT config FROM "CustomerConfigVersion" WHERE customer_id = $1`, [customer])).rows[0]?.config ?? {};
    const waiting = { ...base, audit_parties: ["sample_line", "cobalt_line"], billing_party_kinds: { sample_line: "ocean_carrier", cobalt_line: "ocean_carrier" } };
    await app.query(`INSERT INTO "CustomerConfigVersion" (customer_id, version, config, created_by) VALUES ($1, 2, $2::jsonb, 'Ada')`, [
      customer,
      JSON.stringify(waiting),
    ]);
    expect((await owner.query(`SELECT customer_may_dispute($1::uuid) AS ok`, [customer])).rows[0]).toEqual({ ok: false });

    // Recording the signed authorization, through the settings form's own draft and the save staff use.
    const recorded = {
      ...recordAuthorization(draftFromConfig(customerConfigSchema.parse(waiting))),
      document: "auth.pdf",
      signedOn: "2027-01-10",
      validUntil: "2028-01-10",
    };
    // Every carrier must leave check only in the same save. The form says so per carrier, and a save posted
    // anyway is refused by the settings check and, for a document written straight to the table, by the database.
    expect(carrierMarkProblems(recorded)).toEqual([
      { path: "audit_parties.0", message: CHOOSE_MARK },
      { path: "audit_parties.1", message: CHOOSE_MARK },
    ]);
    const half = { ...recorded, carriers: recorded.carriers.map((row, index) => (index === 0 ? { ...row, stance: "pursue" as const } : row)) };
    expect(await insertSettingsVersion(sqlOf(app), { customerId: customer, yaml: settingsYaml(half), actor: "Ada" })).toEqual({
      ok: false,
      problems: [{ path: "audit_parties", message: "check only needs authorization to be null; mark each carrier pursue or do not pursue" }],
    });
    const authorization = { document: "auth.pdf", signed_on: "2027-01-10", valid_until: "2028-01-10", covers: ["sample_line"] };
    await expect(
      app.query(`INSERT INTO "CustomerConfigVersion" (customer_id, version, config, created_by) VALUES ($1, 3, $2::jsonb, 'Ada')`, [
        customer,
        JSON.stringify({ ...waiting, authorization, billing_parties: { pursue: ["sample_line"], do_not_pursue: [] }, audit_parties: ["cobalt_line"] }),
      ]),
    ).rejects.toThrow("Check only is for a sample audit with no signed authorization.");
    expect((await owner.query(`SELECT customer_may_dispute($1::uuid) AS ok`, [customer])).rows[0]).toEqual({ ok: false });

    const moved = { ...recorded, carriers: recorded.carriers.map((row, index) => ({ ...row, stance: index === 0 ? ("pursue" as const) : ("skip" as const) })) };
    expect(carrierMarkProblems(moved)).toEqual([]);
    expect(await insertSettingsVersion(sqlOf(app), { customerId: customer, yaml: settingsYaml(moved), actor: "Ada" })).toMatchObject({ ok: true, version: 3 });
    const latest = await owner.query<{ config: CustomerConfig }>(`SELECT config FROM "CustomerConfigVersion" WHERE customer_id = $1 AND version = 3`, [customer]);
    expect(latest.rows[0]?.config.audit_parties).toEqual([]);
    expect(latest.rows[0]?.config.billing_parties).toEqual({ pursue: ["sample_line"], do_not_pursue: ["cobalt_line"] });
    expect(latest.rows[0]?.config.authorization?.covers).toEqual(["sample_line", "cobalt_line"]);
    // That save is what opens dispute work.
    expect((await owner.query(`SELECT customer_may_dispute($1::uuid) AS ok`, [customer])).rows[0]).toEqual({ ok: true });
  });

  it("after day 30 nothing more is read or written for the prospect, and the queues skip it", async () => {
    const seeded = await seedSubmission({ files: [PDF, OTHER] });
    const customer = await acceptAndProcess(seeded.id);
    const { objects } = bucket(seeded);
    expect(await intake(objects)).toBe("accepted");
    await expireSubmission(seeded.id);
    expect((await owner.query(`SELECT sample_prospect_state($1::uuid) AS s`, [customer])).rows[0]).toEqual({ s: "expired" });
    // The second file is never claimed, and the first file's extract run is never claimed.
    expect(await intake(objects)).toBe("idle");
    expect(await claimNext(worker, 900)).toBeNull();
    await expectCode(
      app.query(`INSERT INTO "CustomerConfigVersion" (customer_id, version, config, created_by)
                 SELECT customer_id, 2, config, 'Ada' FROM "CustomerConfigVersion" WHERE customer_id = $1`, [customer]),
      "55000",
    );
    await expectCode(app.query(`UPDATE "ProcessingRun" SET attempts = attempts WHERE customer_id = $1`, [customer]), "55000");
  });

  it("repeat checks: normalized company and work email domain, with what became of each earlier request", async () => {
    const delivered = await seedSubmission({ company: "ACME Imports LLC", email: "lee@acme-imports.com" });
    await acceptAndProcess(delivered.id);
    const declined = await seedSubmission({ company: "The Acme Imports Co.", email: "pat@elsewhere.com" });
    await decline(declined.id, "not_a_fit");
    const abandoned = await seedSubmission({ company: "acme imports", email: "sam@acme-imports.com", status: "open", createdHoursAgo: 48 });
    const unfinished = await seedSubmission({ company: "Acme Imports", email: "kim@acme-imports.com", status: "open", createdHoursAgo: 1 });
    const rejected = await seedSubmission({ company: "Unrelated", email: "ops@acme-imports.com", status: "rejected" });
    const personal = await seedSubmission({ company: "Nobody Alike", email: "someone@gmail.com" });
    await seedSubmission({ company: "Different Ltd", email: "x@gmail.com" });
    await owner.query(`INSERT INTO "Customer" (config_id, display_name) VALUES ('acme', 'Acme Imports Inc')`);

    const current = await seedSubmission({ company: "Acme Imports, Inc.", email: "dana@acme-imports.com" });
    const matches = (await app.query<{ m: MatchJson }>(`SELECT staff_sample_matches($1::uuid) AS m`, [current.id])).rows[0]?.m;
    if (matches === undefined) throw new Error("no matches");
    expect(matches.personal_email).toBe(false);
    expect(matches.company_key).toBe("acme imports");
    const byId = new Map(matches.submissions.map((s) => [s.id, s]));
    expect(byId.get(delivered.id)).toMatchObject({ history: "in_progress", by: ["company", "domain"] });
    expect(byId.get(declined.id)).toMatchObject({ history: "declined", by: ["company"] });
    expect(byId.get(abandoned.id)).toMatchObject({ history: "abandoned", by: ["company", "domain"] });
    expect(byId.get(unfinished.id)).toMatchObject({ history: "unfinished" });
    expect(byId.get(rejected.id)).toMatchObject({ history: "rejected", by: ["domain"] });
    expect(byId.has(personal.id)).toBe(false);
    // Real customers only; the prospect appears through its submission.
    expect(matches.customers.map((c) => c.name)).toEqual(["Acme Imports Inc"]);

    // A free mail domain is flagged and never matched on.
    const gmail = (await app.query<{ m: MatchJson }>(`SELECT staff_sample_matches($1::uuid) AS m`, [personal.id])).rows[0]?.m;
    expect(gmail?.personal_email).toBe(true);
    expect(gmail?.submissions).toEqual([]);

    // A match warns; it never blocks. Accept & process stores the summary staff saw.
    await acceptAndProcess(current.id);
    const stored = await owner.query<{ matches: { submissions: { id: string }[] } }>(`SELECT matches FROM "SampleDecision" WHERE submission_id = $1`, [current.id]);
    expect(stored.rows[0]?.matches.submissions.map((s) => s.id).sort()).toEqual(
      [delivered.id, declined.id, abandoned.id, unfinished.id, rejected.id].sort(),
    );
  });

  /**
   * The whole path for one sample, each step through the code that does it in production: Accept & process,
   * the worker's intake of the kept version, the worker's claim and finish of the extract run (the read is the
   * synthetic fixture's, in place of the model call), review, a check-only carrier in settings, approval, and
   * the checks. Returns the prospect and its one invoice, approved, with the checks run.
   */
  type Sample = { submission: string; customer: string; invoice: string; document: string; run: string; file: Seeded["files"][number] };

  /** Accept & process, the worker's intake, and the worker's read: one invoice waiting for review. */
  async function readSample(): Promise<Sample> {
    const seeded = await seedSubmission({ files: [MISSING_PDF] });
    const file = seeded.files[0];
    if (file === undefined) throw new Error("no file");
    const customer = await acceptAndProcess(seeded.id);
    const { objects } = bucket(seeded);
    expect(await intake(objects)).toBe("accepted");
    const claimed = await claimNext(worker, 900);
    if (claimed === null || claimed.kind !== "extract") throw new Error("no extract run");
    expect(claimed).toMatchObject({ customerId: customer, storageKey: file.key, storageVersion: file.version });
    await finishRun(worker, claimed, readOf("missing_elements"));
    const stored = await owner.query<{ id: string; document_id: string }>(`SELECT id, document_id FROM "Invoice" WHERE customer_id = $1`, [customer]);
    expect(stored.rows).toHaveLength(1);
    return { submission: seeded.id, customer, invoice: stored.rows[0]?.id ?? "", document: stored.rows[0]?.document_id ?? "", run: claimed.id, file };
  }

  async function auditedSample(): Promise<Sample> {
    const sample = await readSample();
    const { customer, invoice } = sample;

    // Settings: the carrier is listed for checking only. Nothing is signed and nothing is pursued.
    const base = (await owner.query<{ config: Record<string, unknown> }>(`SELECT config FROM "CustomerConfigVersion" WHERE customer_id = $1`, [customer])).rows[0]?.config ?? {};
    const yaml = stringifyCustomerConfig(
      customerConfigSchema.parse({ ...base, audit_parties: ["sample_line"], billing_party_kinds: { sample_line: "ocean_carrier" }, party_names: { sample_line: "Sample Line" } }),
    );
    const settings = await insertSettingsVersion(sqlOf(app), { customerId: customer, yaml, actor: "Ada" });
    if (!settings.ok) throw new Error(JSON.stringify(settings.problems));

    // Review as staff do it: confirm what the read found absent, look at every page, choose the carrier, approve.
    const revision = async () => Number((await owner.query<{ r: string }>(`SELECT review_revision::text AS r FROM "Invoice" WHERE id = $1`, [invoice])).rows[0]?.r);
    const absent = await owner.query<{ element_key: string }>(`SELECT element_key FROM "ElementValue" WHERE invoice_id = $1 AND state = 'suggested_absent' ORDER BY element_key`, [invoice]);
    expect(absent.rows.length).toBeGreaterThan(0);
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
    for (let page = 1; page <= pages; page += 1) {
      await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, $4)`, [customer, invoice, ADA.sub, page]);
    }
    expect(
      await recordBillingParty(sqlOf(app), {
        invoiceId: invoice,
        expectedRevision: await revision(),
        partyId: "sample_line",
        actor: ADA.name,
        reviewerSub: ADA.sub,
        at: new Date().toISOString(),
        backfill: false,
      }),
    ).toEqual({ ok: true });
    expect(
      await recordApproval(sqlOf(app), { invoiceId: invoice, reviewer: ADA, expectedRevision: await revision(), partyId: "sample_line", settingsVersion: settings.version }),
    ).toEqual({ ok: true });
    expect((await owner.query(`SELECT invoice_is_approved($1::uuid, $2::uuid) AS ok`, [customer, invoice])).rows[0]).toEqual({ ok: true });

    await runCustomerChecks(sqlOf(app), customer);
    return sample;
  }

  async function latestRules(customer: string): Promise<{ id: string; failed: boolean; message: string | null } | null> {
    const run = await owner.query<{ id: string; failed: boolean; message: string | null }>(
      `SELECT id, COALESCE(page_records->>'failed' = 'true', false) AS failed, page_records->>'message' AS message
       FROM "ProcessingRun" WHERE customer_id = $1 AND kind = 'rules' AND finished_at IS NOT NULL
       ORDER BY finished_at DESC, id DESC LIMIT 1`,
      [customer],
    );
    return run.rows[0] ?? null;
  }

  it("a prospect's checks store their findings: accept, intake, read, review, check-only approval, checks", async () => {
    const real = await owner.query<{ id: string }>(`INSERT INTO "Customer" (config_id, display_name) VALUES ('harbor_home', 'Harbor Home Goods') RETURNING id`);
    const sample = await auditedSample();
    const sql = sqlOf(app);
    const run = await latestRules(sample.customer);
    expect(run).toMatchObject({ failed: false, message: null });

    // The findings are stored, each linked to a status row that says identified and nothing else.
    const findings = await owner.query<{ id: string; rule: string; amount: string; convention: string; finding_status_id: string }>(
      `SELECT id, rule, disputable_amount::text AS amount, convention, finding_status_id FROM "Finding" WHERE processing_run_id = $1 ORDER BY convention`,
      [run?.id],
    );
    expect(findings.rows.map((row) => [row.rule, row.amount, row.convention])).toEqual([
      ["R1", "300.00", "day0"],
      ["R1", "300.00", "day1"],
    ]);
    const statuses = await owner.query<Record<string, unknown>>(`SELECT * FROM "FindingStatus" WHERE customer_id = $1`, [sample.customer]);
    expect(statuses.rows).toHaveLength(1);
    const status = statuses.rows[0] ?? {};
    expect(status).toMatchObject({ id: findings.rows[0]?.finding_status_id, status: "identified", rule: "R1", invoice_id: sample.invoice });
    const filled = Object.entries(status).filter(([, value]) => value !== null).map(([key]) => key).sort();
    expect(filled).toEqual(["created_at", "customer_id", "ground", "id", "invoice_id", "line_key", "part", "rule", "status"]);

    // Staff can read them: the findings table and the finding page.
    const board = await readFindingsBoard(sample.customer);
    expect(board?.approved).toBe(1);
    expect(board?.day0Total).toMatchObject({ amount: "300.00" });
    expect(board?.rows.map((row) => [row.invoiceId, row.partyNote])).toEqual([[sample.invoice, null]]);
    const detail = await loadFindingDetail(sql, sample.customer, findings.rows[0]?.id ?? "");
    expect(detail).not.toBeNull();

    // Running the checks again attaches the same status row and changes nothing on it.
    await runCustomerChecks(sql, sample.customer);
    expect(await latestRules(sample.customer)).toMatchObject({ failed: false });
    expect((await owner.query(`SELECT * FROM "FindingStatus" WHERE customer_id = $1`, [sample.customer])).rows).toEqual(statuses.rows);

    // No dispute step moves a prospect's finding: not the staff commands, not a direct write, not a definer function.
    const statusId = String(status.id);
    await expect(transitionFinding(sql, { customerId: sample.customer, findingStatusId: statusId, step: { to: "validated", actor: "Ada" } })).rejects.toThrow();
    await expect(
      transitionFinding(sql, { customerId: sample.customer, findingStatusId: statusId, step: { to: "dropped", actor: "Ada", reason: "No" } }),
    ).rejects.toThrow();
    await expect(
      transitionFinding(sql, {
        customerId: sample.customer,
        findingStatusId: statusId,
        step: { to: "approved", actor: "Ada", sub: REVIEWER, runId: run?.id ?? "", source: "staff", convention: "day0", instructionNote: "Call" },
      }),
    ).rejects.toThrow();
    await expectCode(app.query(`UPDATE "FindingStatus" SET status = 'validated' WHERE id = $1`, [statusId]), "42501");
    await expectCode(app.query(`UPDATE "FindingStatus" SET status = 'dropped', drop_reason = 'No' WHERE id = $1`, [statusId]), "42501");
    await expectCode(owner.query(`UPDATE "FindingStatus" SET authorized_amount = 300.00, authorized_currency = 'USD' WHERE id = $1`, [statusId]), "42501");
    await expectCode(owner.query(`UPDATE "FindingStatus" SET agreed_amount = 300.00, agreed_currency = 'USD' WHERE id = $1`, [statusId]), "42501");
    await expectCode(owner.query(`UPDATE "FindingStatus" SET mismatch_note = 'x' WHERE id = $1`, [statusId]), "42501");
    await expectCode(
      owner.query(
        `INSERT INTO "FindingStatus" (customer_id, invoice_id, rule, ground, part, line_key, status)
         VALUES ($1, $2, 'R2', 'late_invoice', 'total', 'x', 'validated')`,
        [sample.customer, sample.invoice],
      ),
      "42501",
    );
    expect((await owner.query(`SELECT * FROM "FindingStatus" WHERE customer_id = $1`, [sample.customer])).rows).toEqual(statuses.rows);
    for (const table of ["FindingAuthorization", "FindingSubmission", "FindingDelivery", "DisputeDraftVersion", "LedgerEntry", "Submission"]) {
      expect((await owner.query(`SELECT count(*)::int AS n FROM "${table}" WHERE customer_id = $1`, [sample.customer])).rows[0], table).toEqual({ n: 0 });
    }

    // Readers: the prospect is labelled wherever its invoice is listed, and is never among the customers.
    expect(await readInvoice(sql, sample.invoice)).not.toBeNull();
    expect((await listInvoices())?.find((row) => row.id === sample.invoice)).toMatchObject({ customer: "Sample audit · Acme Imports, Inc.", approved: true });
    const settings = await readCustomerSettings();
    expect(settings.find((row) => row.id === sample.customer)).toMatchObject({ kind: "prospect", fromSample: true });
    expect(listedCustomers(settings).map((row) => row.id)).toEqual([real.rows[0]?.id]);
    expect(await sampleExpiredFor(sql, { customerId: sample.customer })).toBe(false);
    expect(await sampleExpiredFor(sql, { invoiceId: sample.invoice })).toBe(false);
    expect(await loadRunDocument(worker, sample.run)).toMatchObject({ storageVersion: sample.file.version, expired: false });

    // Day 30: no new checks, and every staff read of the prospect's invoices, findings and files refuses.
    await expireSubmission(sample.submission);
    const before = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "ProcessingRun" WHERE customer_id = $1`, [sample.customer]);
    await expect(runCustomerChecks(sql, sample.customer)).rejects.toThrow("This sample audit has expired.");
    expect((await owner.query(`SELECT count(*)::int AS n FROM "ProcessingRun" WHERE customer_id = $1`, [sample.customer])).rows[0]).toEqual(before.rows[0]);
    await expectCode(
      app.query(`INSERT INTO "FindingStatus" (customer_id, invoice_id, rule, ground, part, line_key) VALUES ($1, $2, 'R2', 'late_invoice', 'total', 'y')`, [sample.customer, sample.invoice]),
      "55000",
    );

    expect(await sampleExpiredFor(sql, { customerId: sample.customer })).toBe(true);
    expect(await sampleExpiredFor(sql, { invoiceId: sample.invoice })).toBe(true);
    expect(await sampleExpiredFor(sql, { documentId: sample.document })).toBe(true);
    expect(await sampleExpiredFor(sql, { customerId: real.rows[0]?.id ?? "" })).toBe(false);
    expect(await sampleExpiredFor(sql, { customerId: "not-a-uuid" })).toBe(false);
    expect(await readInvoice(sql, sample.invoice)).toBeNull();
    expect(await readManualFile(sql, sample.document)).toBeNull();
    expect(await loadFindingDetail(sql, sample.customer, findings.rows[0]?.id ?? "")).toBeNull();
    expect((await listInvoices())?.find((row) => row.id === sample.invoice)).toBeUndefined();
    expect((await readContainers(sql)).filter((row) => row.customerId === sample.customer)).toEqual([]);
    expect(await readSampleDetail(sql, sample.submission)).toMatchObject({ stage: "expired" });

    // Diagnostics: the run is named expired and its file is never fetched.
    expect(await loadRunDocument(worker, sample.run)).toMatchObject({ expired: true });
    const lines: string[] = [];
    let downloads = 0;
    const code = await diagnoseRun({
      runId: sample.run,
      allow: new Set(),
      load: (id) => loadRunDocument(worker, id),
      stillLive: (customerId) => runCustomerLive(worker, customerId),
      download: async () => {
        downloads += 1;
        return sample.file.bytes;
      },
      process: async () => {
        throw new Error("not reached");
      },
      write: (line) => lines.push(line),
    });
    expect({ code, downloads, lines }).toEqual({ code: 1, downloads: 0, lines: ["This sample audit has expired. Its files are no longer read."] });
  }, 60_000);

  it("the review queue names a prospect's invoice as a sample audit, and drops it after day 30", async () => {
    const real = await owner.query<{ id: string }>(`INSERT INTO "Customer" (config_id, display_name) VALUES ('harbor_home', 'Harbor Home Goods') RETURNING id`);
    const sample = await readSample();
    const sql = sqlOf(app);
    const LABEL = "Sample audit · Acme Imports, Inc.";
    expect((await readQueue(sql)).invoices.find((row) => row.id === sample.invoice)).toMatchObject({ customer: LABEL, customerId: sample.customer });
    expect((await readInvoice(sql, sample.invoice))?.customer).toBe(LABEL);
    expect((await listInvoices())?.find((row) => row.id === sample.invoice)).toMatchObject({ customer: LABEL, approved: false });
    // Never among the customers, before or after.
    expect(listedCustomers(await readCustomerSettings()).map((row) => row.id)).toEqual([real.rows[0]?.id]);

    await expireSubmission(sample.submission);
    const queue = await readQueue(sql);
    expect(queue.invoices.find((row) => row.id === sample.invoice)).toBeUndefined();
    expect(queue.aside.find((row) => row.id === sample.invoice)).toBeUndefined();
    expect(queue.manual).toEqual([]);
    expect(await readInvoice(sql, sample.invoice)).toBeNull();
    expect((await listInvoices())?.find((row) => row.id === sample.invoice)).toBeUndefined();
    expect(listedCustomers(await readCustomerSettings()).map((row) => row.id)).toEqual([real.rows[0]?.id]);
  });

  describe("a file claimed before day 30 and finished after it changes nothing", () => {
    async function claimedThenExpired(files: Uint8Array[] = [PDF]) {
      const seeded = await seedSubmission({ files });
      const customer = await acceptAndProcess(seeded.id);
      const claimed = await claimSampleFile(worker, 300);
      if (claimed === null) throw new Error("no claim");
      await expireSubmission(seeded.id);
      const snapshot = async () => ({
        intake: (await owner.query(`SELECT state, reason, document_id, attempts, lease_token, finished_at FROM "SampleIntake" WHERE submission_id = $1 ORDER BY file_id`, [seeded.id])).rows,
        documents: (await owner.query(`SELECT count(*)::int AS n FROM "Document" WHERE customer_id = $1`, [customer])).rows[0],
        runs: (await owner.query(`SELECT count(*)::int AS n FROM "ProcessingRun" WHERE customer_id = $1`, [customer])).rows[0],
        events: (await owner.query(`SELECT count(*)::int AS n FROM "AuditEvent" WHERE customer_id = $1`, [customer])).rows[0],
      });
      return { seeded, customer, claimed, before: await snapshot(), snapshot };
    }
    const limits = realPdfLimits({});

    it("accept", async () => {
      const w = await claimedThenExpired();
      const b = bucket(w.seeded);
      expect(await intakeSampleFile({ pool: worker, claimed: w.claimed, objects: b.objects, limits })).toBe("idle");
      // The file is not even fetched: expiry is checked again right before the S3 read.
      expect(b.reads).toEqual([]);
      expect(await w.snapshot()).toEqual(w.before);
      expect(w.before.intake).toMatchObject([{ state: "queued", document_id: null }]);
    });

    it("reject", async () => {
      const w = await claimedThenExpired([new TextEncoder().encode("not a pdf at all")]);
      const b = bucket(w.seeded);
      expect(await intakeSampleFile({ pool: worker, claimed: w.claimed, objects: b.objects, limits })).toBe("idle");
      expect(b.reads).toEqual([]);
      expect(await w.snapshot()).toEqual(w.before);
      // The same file before day 30 is recorded as rejected, so the idle above is the expiry and nothing else.
      const live = await seedSubmission({ company: "Live Co", email: "a@live-co.com", files: [new TextEncoder().encode("not a pdf at all")] });
      await acceptAndProcess(live.id);
      expect(await intake(bucket(live).objects)).toBe("rejected");
    });

    it("retry", async () => {
      const w = await claimedThenExpired();
      let calls = 0;
      const failing: SampleObjects = {
        getVersion: async () => {
          calls += 1;
          throw new Error("503 SlowDown");
        },
      };
      expect(await intakeSampleFile({ pool: worker, claimed: w.claimed, objects: failing, limits })).toBe("idle");
      expect(calls).toBe(0);
      // The lease is not released either: the row is exactly as the claim left it.
      expect(await w.snapshot()).toEqual(w.before);
      expect(w.before.intake[0]?.lease_token).toBe(w.claimed.leaseToken);
    });

    it("the last attempt's refusal", async () => {
      const w = await claimedThenExpired();
      let calls = 0;
      const failing: SampleObjects = {
        getVersion: async () => {
          calls += 1;
          throw new Error("503 SlowDown");
        },
      };
      expect(await intakeSampleFile({ pool: worker, claimed: { ...w.claimed, attempts: 3 }, objects: failing, limits })).toBe("idle");
      expect(calls).toBe(0);
      expect(await w.snapshot()).toEqual(w.before);
    });

    it("lease recovery", async () => {
      const w = await claimedThenExpired();
      // A crashed third attempt: out of attempts, with a lease long expired.
      await owner.query(`SET session_replication_role = replica`);
      await owner.query(`UPDATE "SampleIntake" SET attempts = 3, leased_at = now() - interval '1 hour' WHERE submission_id = $1`, [w.seeded.id]);
      await owner.query(`SET session_replication_role = DEFAULT`);
      const before = await w.snapshot();
      expect(await recoverStuckSamples(worker, 300)).toBe(0);
      expect(await intake(bucket(w.seeded).objects)).toBe("idle");
      expect(await w.snapshot()).toEqual(before);
      // The guard itself refuses the recovery write, whoever makes it and whatever its WHERE clause says.
      await expectCode(
        app.query(`UPDATE "SampleIntake" SET state = 'rejected', reason = 'failed', finished_at = now(), lease_token = NULL, leased_at = NULL WHERE submission_id = $1`, [w.seeded.id]),
        "55000",
      );
      await expectCode(app.query(`UPDATE "SampleIntake" SET lease_token = NULL, leased_at = NULL WHERE submission_id = $1`, [w.seeded.id]), "55000");
      // Before day 30 the same stuck row is recovered, so the refusal above is the expiry.
      const live = await seedSubmission({ company: "Live Co", email: "a@live-co.com" });
      await acceptAndProcess(live.id);
      await claimSampleFile(worker, 300);
      await owner.query(`SET session_replication_role = replica`);
      await owner.query(`UPDATE "SampleIntake" SET attempts = 3, leased_at = now() - interval '1 hour' WHERE submission_id = $1`, [live.id]);
      await owner.query(`SET session_replication_role = DEFAULT`);
      expect(await recoverStuckSamples(worker, 300)).toBe(1);
    });
  });

  describe("day 30 is read on the wall clock, not the transaction's start time", () => {
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    /** An accepted sample whose day 30 arrives `ms` from now. */
    async function expiringIn(ms: number) {
      const seeded = await seedSubmission();
      const customer = await acceptAndProcess(seeded.id);
      await owner.query(
        `UPDATE "SampleSubmission" SET finalized_at = clock_timestamp() - interval '30 days' + make_interval(secs => $2::double precision) WHERE id = $1`,
        [seeded.id, ms / 1000],
      );
      return { seeded, customer };
    }

    it("a claim made before day 30 and read after it makes zero S3 reads, with no data changed in between", async () => {
      const { seeded } = await expiringIn(1500);
      const claimed = await claimSampleFile(worker, 300);
      if (claimed === null) throw new Error("no claim");
      await sleep(2000);
      const b = bucket(seeded);
      expect(await intakeSampleFile({ pool: worker, claimed, objects: b.objects, limits: realPdfLimits({}) })).toBe("idle");
      expect(b.reads).toEqual([]);
      expect((await owner.query(`SELECT state, lease_token FROM "SampleIntake" WHERE submission_id = $1`, [seeded.id])).rows).toEqual([
        { state: "queued", lease_token: claimed.leaseToken },
      ]);
    }, 15_000);

    it("a transaction that began before day 30 cannot write after it", async () => {
      const { seeded, customer } = await expiringIn(1500);
      const tx = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
      await tx.connect();
      try {
        await tx.query("BEGIN");
        // Before day 30 a write in this transaction passes the guards.
        await tx.query(`UPDATE "SampleIntake" SET leased_at = NULL WHERE submission_id = $1`, [seeded.id]);
        await sleep(2000);
        // now() is still the transaction's start, before day 30; the guards read the wall clock.
        expect((await tx.query<{ before: boolean }>(`SELECT now() < $1::timestamptz AS before`, [
          (await owner.query<{ at: Date }>(`SELECT finalized_at + interval '30 days' AS at FROM "SampleSubmission" WHERE id = $1`, [seeded.id])).rows[0]?.at,
        ])).rows[0]).toEqual({ before: true });
        await tx.query("SAVEPOINT intake");
        await expectCode(tx.query(`UPDATE "SampleIntake" SET lease_token = NULL WHERE submission_id = $1`, [seeded.id]), "55000");
        await tx.query("ROLLBACK TO SAVEPOINT intake");
        await expectCode(
          tx.query(`INSERT INTO "Document" (customer_id, sha256, byte_size, storage_key, storage_version) VALUES ($1, $2, 1, $3, $4)`, [
            customer,
            "b".repeat(64),
            seeded.files[0]?.key,
            seeded.files[0]?.version,
          ]),
          "55000",
        );
      } finally {
        await tx.query("ROLLBACK").catch(() => undefined);
        await tx.end();
      }
    }, 15_000);

    it("a write that waits on the prospect's lock across day 30 is refused once it gets the lock", async () => {
      const { seeded, customer } = await expiringIn(1500);
      const holder = new Client({ connectionString: ownerUrl });
      await holder.connect();
      try {
        await holder.query("BEGIN");
        await holder.query(`SELECT 1 FROM "Customer" WHERE id = $1 FOR UPDATE`, [customer]);
        // Both statements start before day 30 and block on the guard's FOR SHARE.
        const intakeWrite = worker.query(`UPDATE "SampleIntake" SET leased_at = NULL WHERE submission_id = $1`, [seeded.id]);
        const documentWrite = app.query(
          `INSERT INTO "Document" (customer_id, sha256, byte_size, storage_key, storage_version) VALUES ($1, $2, 1, $3, $4)`,
          [customer, "c".repeat(64), seeded.files[0]?.key, seeded.files[0]?.version],
        );
        const settled = Promise.allSettled([intakeWrite, documentWrite]);
        await sleep(2000);
        await holder.query("COMMIT");
        const [intakeResult, documentResult] = await settled;
        expect(intakeResult.status === "rejected" && (intakeResult.reason as { code?: string }).code).toBe("55000");
        expect(documentResult.status === "rejected" && (documentResult.reason as { code?: string }).code).toBe("55000");
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        await holder.end();
      }
      expect((await owner.query(`SELECT count(*)::int AS n FROM "Document" WHERE customer_id = $1`, [customer])).rows[0]).toEqual({ n: 0 });
    }, 15_000);

    /** A prospect whose file was taken in, with its extract run claimed, and day 30 `ms` after the claim. */
    async function claimedExtractExpiringIn(ms: number) {
      const seeded = await seedSubmission({ files: [MISSING_PDF] });
      const customer = await acceptAndProcess(seeded.id);
      expect(await intake(bucket(seeded).objects)).toBe("accepted");
      await owner.query(
        `UPDATE "SampleSubmission" SET finalized_at = clock_timestamp() - interval '30 days' + make_interval(secs => $2::double precision) WHERE id = $1`,
        [seeded.id, ms / 1000],
      );
      const claimed = await claimNext(worker, 900);
      if (claimed === null || claimed.kind !== "extract") throw new Error("no extract run");
      expect(claimed.customerId).toBe(customer);
      const run = async () =>
        (await owner.query(`SELECT attempts, lease_token, finished_at, page_records, invoice_id FROM "ProcessingRun" WHERE id = $1`, [claimed.id])).rows[0];
      const calls = { download: 0, process: 0, finish: 0 };
      const logs: string[] = [];
      const deps = (download: () => Promise<Uint8Array>): Parameters<typeof runOnce>[0] => ({
        claim: async () => claimed,
        download: async () => {
          calls.download += 1;
          return download();
        },
        process: async () => {
          calls.process += 1;
          return { ...readOf("missing_elements"), modelCalled: true };
        },
        finish: async (c, result) => {
          calls.finish += 1;
          await finishRun(worker, c, result);
        },
        report: async () => "finished",
        stillLive: (customerId) => runCustomerLive(worker, customerId),
        log: (line) => {
          logs.push(line);
        },
      });
      return { seeded, customer, claimed, run, before: await run(), calls, logs, deps };
    }

    /** No retry: even with its lease long gone, the expired run is never claimed again. */
    async function expectNeverReclaimed(runId: string) {
      await owner.query(`SET session_replication_role = replica`);
      await owner.query(`UPDATE "ProcessingRun" SET leased_at = now() - interval '2 hours' WHERE id = $1`, [runId]);
      await owner.query(`SET session_replication_role = DEFAULT`);
      expect(await claimNext(worker, 900)).toBeNull();
    }

    it("an extract run claimed before day 30 and downloaded after it is never downloaded, read or finished", async () => {
      const w = await claimedExtractExpiringIn(1500);
      await sleep(2000);
      expect(await runOnce(w.deps(async () => MISSING_PDF))).toBe("finished");
      expect(w.calls).toEqual({ download: 0, process: 0, finish: 0 });
      expect(w.logs).toEqual([`run ${w.claimed.id} expired`]);
      expect(await w.run()).toEqual(w.before);
      expect((await owner.query(`SELECT count(*)::int AS n FROM "Invoice" WHERE customer_id = $1`, [w.customer])).rows[0]).toEqual({ n: 0 });
      await expectNeverReclaimed(w.claimed.id);
    }, 15_000);

    it("an extract run whose download ends after day 30 never reaches the model and writes nothing", async () => {
      const w = await claimedExtractExpiringIn(1500);
      // The download itself straddles day 30.
      expect(await runOnce(w.deps(async () => sleep(2000).then(() => MISSING_PDF)))).toBe("finished");
      expect(w.calls).toEqual({ download: 1, process: 0, finish: 0 });
      expect(w.logs).toEqual([`run ${w.claimed.id} expired`]);
      expect(await w.run()).toEqual(w.before);
      expect((await owner.query(`SELECT count(*)::int AS n FROM "Invoice" WHERE customer_id = $1`, [w.customer])).rows[0]).toEqual({ n: 0 });
      await expectNeverReclaimed(w.claimed.id);
    }, 15_000);

    it("dd diagnose: a download that ends after day 30 is never processed", async () => {
      const w = await claimedExtractExpiringIn(1500);
      // Loaded while still active, so the load-time flag alone would let it through.
      expect(await loadRunDocument(worker, w.claimed.id)).toMatchObject({ expired: false });
      const lines: string[] = [];
      let processed = 0;
      const code = await diagnoseRun({
        runId: w.claimed.id,
        allow: new Set([w.claimed.sha256]),
        load: (id) => loadRunDocument(worker, id),
        stillLive: (customerId) => runCustomerLive(worker, customerId),
        download: async () => sleep(2000).then(() => MISSING_PDF),
        process: async () => {
          processed += 1;
          throw new Error("not reached");
        },
        write: (line) => lines.push(line),
      });
      expect({ code, processed, lines }).toEqual({ code: 1, processed: 0, lines: ["This sample audit has expired. Its files are no longer read."] });
    }, 15_000);

    it("an active prospect's and a regular customer's extract runs are processed as before", async () => {
      const w = await claimedExtractExpiringIn(60_000);
      expect(await runOnce(w.deps(async () => MISSING_PDF))).toBe("finished");
      expect(w.calls).toEqual({ download: 1, process: 1, finish: 1 });
      expect((await owner.query(`SELECT count(*)::int AS n FROM "Invoice" WHERE customer_id = $1`, [w.customer])).rows[0]).toEqual({ n: 1 });
      const real = await owner.query<{ id: string }>(`INSERT INTO "Customer" (config_id, display_name) VALUES ('harbor', 'Harbor Home') RETURNING id`);
      expect(await runCustomerLive(worker, real.rows[0]?.id ?? "")).toBe(true);
    }, 15_000);

    it("Accept & process that waits on the request's lock across day 10 is refused", async () => {
      const seeded = await seedSubmission();
      await owner.query(
        `UPDATE "SampleSubmission" SET finalized_at = clock_timestamp() - interval '10 days' + interval '1.5 seconds' WHERE id = $1`,
        [seeded.id],
      );
      const seen = await seenNow(seeded.id);
      const holder = new Client({ connectionString: ownerUrl });
      await holder.connect();
      try {
        await holder.query("BEGIN");
        await holder.query(`SELECT 1 FROM "SampleSubmission" WHERE id = $1 FOR UPDATE`, [seeded.id]);
        const waiting = Promise.allSettled([accept(seeded.id, null, seen)]);
        await sleep(2000);
        await holder.query("COMMIT");
        const [result] = await waiting;
        expect(result.status === "rejected" && String(result.reason)).toContain("more than 10 days old");
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        await holder.end();
      }
      expect((await owner.query(`SELECT count(*)::int AS n FROM "SampleDecision"`)).rows[0]).toEqual({ n: 0 });
    }, 15_000);
  });

  it("a decision stores exactly the summary whose hash it checked, computed once", async () => {
    await seedSubmission({ company: "ACME Imports LLC", email: "lee@acme-imports.com" });
    const accepted = await seedSubmission({ company: "Acme Imports, Inc.", email: "dana@acme-imports.com" });
    const declined = await seedSubmission({ company: "Acme Imports", email: "kim@acme-imports.com" });
    const acceptSeen = await seenNow(accepted.id);
    await accept(accepted.id, null, acceptSeen);
    const declineSeen = await seenNow(declined.id);
    await decline(declined.id, "repeat", null, declineSeen);
    const stored = await owner.query<{ submission_id: string; hash: string; n: number }>(
      `SELECT submission_id, encode(sha256(convert_to(matches::text, 'UTF8')), 'hex') AS hash,
              jsonb_array_length(matches->'submissions') AS n
       FROM "SampleDecision" WHERE submission_id IN ($1, $2)`,
      [accepted.id, declined.id],
    );
    expect(Object.fromEntries(stored.rows.map((r) => [r.submission_id, r.hash]))).toEqual({ [accepted.id]: acceptSeen, [declined.id]: declineSeen });
    expect(stored.rows.every((r) => r.n === 2)).toBe(true);
    // Each decision function builds the summary once and uses that value for both the check and the row,
    // so a change between two separate reads cannot split them.
    const bodies = await owner.query<{ proname: string; src: string }>(
      `SELECT proname, prosrc AS src FROM pg_proc WHERE proname IN ('staff_sample_process', 'staff_sample_decline')`,
    );
    expect(bodies.rows).toHaveLength(2);
    for (const body of bodies.rows) {
      expect(body.src.match(/sample_match_summary\(/g)?.length, body.proname).toBe(1);
      expect(body.src, body.proname).not.toContain("staff_sample_matches_seen");
      expect(body.src, body.proname).toContain("sample_summary_hash(v_summary)");
      expect(body.src, body.proname).toMatch(/VALUES \([^;]*v_summary/);
    }
  });

  it("a decision is refused when the warnings are no longer the ones the page showed, and stores the ones it did", async () => {
    const earlier = await seedSubmission({ company: "ACME Imports LLC", email: "lee@acme-imports.com" });
    const current = await seedSubmission({ company: "Acme Imports, Inc.", email: "dana@acme-imports.com" });
    const other = await seedSubmission({ company: "Acme Imports", email: "kim@acme-imports.com" });
    const sql = sqlOf(app);
    const shown = (await readSampleDetail(sql, current.id))?.matches;
    if (shown === undefined) throw new Error("no detail");
    expect(shown.seen).toMatch(/^[0-9a-f]{64}$/);
    expect(shown.submissions.find((item) => item.id === earlier.id)?.history).toBe("waiting");

    // Another reviewer accepts the earlier request while this page is open: its warning now reads differently.
    await acceptAndProcess(earlier.id);
    const input = { submissionId: current.id, reviewerSub: REVIEWER, actor: "Ada", note: "", seen: shown.seen };
    expect(await processSample(sql, input)).toEqual({ ok: false, message: CHANGED });
    expect(await declineSample(sql, { ...input, reason: "repeat" })).toEqual({ ok: false, message: CHANGED });
    // No hash, or one from another request, is refused the same way.
    expect(await processSample(sql, { ...input, seen: "" })).toEqual({ ok: false, message: CHANGED });
    expect(await declineSample(sql, { ...input, reason: "repeat", seen: await seenNow(other.id) })).toEqual({ ok: false, message: CHANGED });
    await expect(app.query(`SELECT staff_sample_process($1::uuid, $2, 'Ada', NULL, NULL)`, [current.id, REVIEWER])).rejects.toThrow(CHANGED);
    expect((await owner.query(`SELECT count(*)::int AS n FROM "SampleDecision" WHERE submission_id = $1`, [current.id])).rows[0]).toEqual({ n: 0 });

    // Looking again gives the new warnings and their hash; the decision then stores exactly those.
    const again = (await readSampleDetail(sql, current.id))?.matches;
    if (again === undefined) throw new Error("no detail");
    expect(again.seen).not.toBe(shown.seen);
    expect(again.submissions.find((item) => item.id === earlier.id)?.history).toBe("in_progress");
    expect(await declineSample(sql, { ...input, reason: "repeat", seen: again.seen })).toEqual({ ok: true, customerId: null });
    const declined = await owner.query<{ matches: StoredSummary }>(`SELECT matches FROM "SampleDecision" WHERE submission_id = $1`, [current.id]);
    expect(declined.rows[0]?.matches).toEqual({
      personal_email: false,
      customers: [],
      submissions: [
        { id: earlier.id, history: "in_progress", by: ["company", "domain"] },
        { id: other.id, history: "waiting", by: ["company", "domain"] },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    });

    const third = (await readSampleDetail(sql, other.id))?.matches;
    expect(await processSample(sql, { ...input, submissionId: other.id, seen: third?.seen ?? "" })).toMatchObject({ ok: true });
    const accepted = await owner.query<{ matches: StoredSummary }>(`SELECT matches FROM "SampleDecision" WHERE submission_id = $1`, [other.id]);
    expect(accepted.rows[0]?.matches.submissions).toEqual(
      [
        { id: earlier.id, history: "in_progress", by: ["company", "domain"] },
        { id: current.id, history: "declined", by: ["company", "domain"] },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    );
  });

  it("every table that carries a customer_id is guarded or refused for a prospect", async () => {
    const tables = await owner.query<{ table_name: string; guarded: boolean; refused: boolean }>(
      `SELECT c.table_name,
              EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = format('%I', c.table_name)::regclass AND t.tgname = 'prospect_write_guard') AS guarded,
              EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = format('%I', c.table_name)::regclass AND t.tgname = 'prospect_refused') AS refused
       FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
       WHERE c.table_schema = 'public' AND c.column_name = 'customer_id'
       ORDER BY c.table_name`,
    );
    expect(tables.rows.length).toBeGreaterThan(40);
    // The only tables left open, and why: AuditEvent records the refusals and intake events themselves
    // (publishing is refused by its own trigger); the Sample* tables are written only by the database functions,
    // SamplePurge included (the purge's proof, written only by sample_purge_finish).
    const open = tables.rows.filter((row) => !row.guarded && !row.refused).map((row) => row.table_name);
    expect(open).toEqual(["AuditEvent", "SampleIntake", "SampleProspect", "SamplePurge", "SampleSubmission"]);
    // A table added later with a customer_id fails here until it is classified.
    expect(tables.rows.filter((row) => row.guarded && row.refused)).toEqual([]);
  });

  it("staff list and detail read every submission with its stage and deadlines", async () => {
    const waiting = await seedSubmission({ company: "Waiting Co", email: "a@waiting.com", receivedDaysAgo: 2 });
    const processing = await seedSubmission({ company: "Processing Co", email: "b@processing.com" });
    await acceptAndProcess(processing.id);
    await seedSubmission({ company: "Open Co", email: "c@open.com", status: "open", createdHoursAgo: 1 });
    const sql = sqlOf(app);
    const list = await readSampleList(sql);
    const names = list.map((row) => row.company);
    expect(names).toContain("Waiting Co");
    expect(names).toContain("Processing Co");
    // Unfinished uploads are not staff work.
    expect(names).not.toContain("Open Co");
    const row = list.find((item) => item.id === waiting.id);
    expect(row).toMatchObject({ stage: "waiting", filesPassed: 1, filesRejected: 0 });
    const detail = await readSampleDetail(sql, processing.id);
    expect(detail).toMatchObject({ stage: "processing", decision: { decision: "accepted", by: "Ada" } });
    expect(detail?.files).toHaveLength(1);
    expect(detail?.files[0]).toMatchObject({ read: "queued" });
    expect(await readSampleDetail(sql, randomUUID())).toBeNull();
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

type StoredSummary = { personal_email: boolean; submissions: { id: string; history: string; by: string[] }[]; customers: { id: string; by: string[] }[] };

type MatchJson = {
  personal_email: boolean;
  domain: string | null;
  company_key: string | null;
  submissions: { id: string; history: string; by: string[] }[];
  customers: { id: string; name: string; by: string[] }[];
};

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
