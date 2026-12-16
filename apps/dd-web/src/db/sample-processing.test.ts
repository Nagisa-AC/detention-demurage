import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { customerConfigSchema, realPdfLimits } from "dd-core";
import { appDatabaseUrl, testDatabaseUrl } from "./guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./test-role";
import { readSampleDetail, readSampleList } from "../samples";
import { claimSampleFile, intakeSampleFile, sampleIntakeNext, type SampleObjects } from "../../../dd-worker/src/sample-intake";
import { claimNext } from "../../../dd-worker/src/queue";
import { versionedGet } from "../../../dd-worker/src/object-read";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj << >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n");
const OTHER = new TextEncoder().encode("%PDF-1.7\n2 0 obj << >> endobj\ntrailer << /Root 2 0 R >>\n%%EOF\n");
const REVIEWER = "staff-sub-1";
const SAMPLE_TABLES = `"SampleIntake", "SampleDecision", "SampleProspect", "SampleFile", "SampleSubmission"`;

type Seeded = { id: string; files: { id: string; key: string; version: string; bytes: Uint8Array }[] };

describe("sample audit processing database (E3a)", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let worker: Pool;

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
  }, 60_000);

  afterAll(async () => {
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

  const accept = (submission: string, note: string | null = null) =>
    app.query<{ customer: string }>(`SELECT staff_sample_process($1::uuid, $2, 'Ada', $3) AS customer`, [submission, REVIEWER, note]);

  const decline = (submission: string, reason: string, note: string | null = null) =>
    app.query(`SELECT staff_sample_decline($1::uuid, $2, 'Ada', $3, $4)`, [submission, REVIEWER, reason, note]);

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
    await app.query(`INSERT INTO "CustomerConfigVersion" (customer_id, version, config, created_by) VALUES ($1, 2, $2::jsonb, 'Ada')`, [
      customer,
      JSON.stringify({ ...base, audit_parties: ["sample_line"] }),
    ]);
    expect((await owner.query(`SELECT customer_may_dispute($1::uuid) AS ok`, [customer])).rows[0]).toEqual({ ok: false });
    // Recording the signed authorization is what opens dispute work.
    await app.query(`INSERT INTO "CustomerConfigVersion" (customer_id, version, config, created_by) VALUES ($1, 3, $2::jsonb, 'Ada')`, [
      customer,
      JSON.stringify({
        ...base,
        authorization: { document: "auth.pdf", signed_on: "2027-01-10", valid_until: "2028-01-10", covers: ["sample_line"] },
        billing_parties: { pursue: ["sample_line"], do_not_pursue: [] },
        audit_parties: [],
      }),
    ]);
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
    // (publishing is refused by its own trigger); the Sample* tables are written only by the database functions.
    const open = tables.rows.filter((row) => !row.guarded && !row.refused).map((row) => row.table_name);
    expect(open).toEqual(["AuditEvent", "SampleIntake", "SampleProspect", "SampleSubmission"]);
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
