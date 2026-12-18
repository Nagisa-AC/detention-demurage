import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pgSampleDb, withSampleDb, type SampleDb, type SampleKey } from "portal/sample-db";
import type { SampleMessage } from "portal/sample-mail";
import type { SampleObject, SampleStore } from "portal/sample-store";
import { appDatabaseUrl, testDatabaseUrl } from "./guard";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./test-role";
import { finalizeSample, openSample, signSample, type SampleDeps } from "../../../dd-portal/src/sample-audit";
import { FINALIZE_WAITS_MS, sampleSender, type SampleSendOutcome } from "../../../dd-portal/src/sample-send";
import { SAMPLE_REFUSED, SAMPLE_STATEMENT } from "../../../dd-portal/src/sample-text";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj << >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n");
const HTML = new TextEncoder().encode("<html>not a pdf, but long enough to pass the size check</html>");
const SALT = "0123456789abcdef0123456789abcdef-test-salt";
const TRY = "55555555-5555-4555-8555-555555555555";
const FUNCTIONS = [
  "portal_sample_open",
  "portal_sample_sign",
  "portal_sample_claim_finalize",
  "portal_sample_unchecked_files",
  "portal_sample_record_file",
  "portal_sample_release_finalize",
  "portal_sample_finish",
  "portal_sample_result",
  "portal_sample_email_details",
  "portal_sample_claim_email",
  "portal_sample_record_email",
  "staff_sample_claim_notification",
  "staff_sample_record_notification",
  // E3a: staff decisions and the repeat check.
  "staff_sample_decline",
  "staff_sample_matches",
  "staff_sample_matches_seen",
  "staff_sample_process",
  // E3b-1a: the private sample report link.
  "portal_sample_report_open",
  "staff_sample_report_link",
  "staff_sample_report_link_revoke",
  "staff_sample_report_link_sent",
  "staff_sample_report_links",
  // E3b-1b: making a customer from the sample.
  "staff_sample_convert",
  "staff_sample_conversion_cancel",
  "staff_sample_conversion_retry",
  "staff_sample_conversions",
];

/** The bucket as S3 keeps it with versioning on: every write to a key adds a version. */
function bucket() {
  const versions = new Map<string, { versionId: string; bytes: Uint8Array }[]>();
  let counter = 0;
  let failing: string | null = null;
  let failure: Error = new Error("unset");
  let held: { entered: () => void; gate: Promise<void> } | null = null;
  const put = (key: string, bytes: Uint8Array) => {
    counter += 1;
    const versionId = `v${counter}`;
    versions.set(key, [...(versions.get(key) ?? []), { versionId, bytes }]);
    return versionId;
  };
  const trip = (step: string) => {
    if (failing === step) throw failure;
  };
  const store: SampleStore = {
    sign: async (key, maxBytes) => ({ url: "https://bucket.test/", fields: { key, max: String(maxBytes) } }),
    head: async (key) => {
      trip("head");
      const latest = versions.get(key)?.at(-1);
      return latest === undefined ? null : ({ size: latest.bytes.byteLength, versionId: latest.versionId, etag: `"${latest.versionId}"` } satisfies SampleObject);
    },
    firstBytes: async (key, versionId) => {
      trip("first");
      const found = versions.get(key)?.find((version) => version.versionId === versionId);
      return found === undefined ? null : found.bytes.subarray(0, 5);
    },
    keep: async (from, object, to) => {
      trip("keep");
      const found = versions.get(from)?.find((version) => version.versionId === object.versionId);
      if (found === undefined) throw new Error("no such version");
      // A slow copy: the request is on its way to S3 and lands only when the test lets it.
      const hold = held;
      held = null;
      if (hold !== null) {
        hold.entered();
        await hold.gate;
      }
      // If-None-Match: *. S3 refuses the copy when the key already holds an object.
      if (versions.has(to)) throw Object.assign(new Error("PreconditionFailed"), { name: "PreconditionFailed", $metadata: { httpStatusCode: 412 } });
      return { versionId: put(to, found.bytes) };
    },
  };
  return {
    store,
    put,
    read: (key: string, versionId: string) => versions.get(key)?.find((version) => version.versionId === versionId)?.bytes ?? null,
    /** Every version id at the key, oldest first. The last is the current one. */
    versionsAt: (key: string) => (versions.get(key) ?? []).map((version) => version.versionId),
    keys: (prefix: string) => [...versions.keys()].filter((key) => key.startsWith(prefix)),
    /** Makes the next copy wait. `entered` resolves when a request reaches it; `release` lets it land. */
    holdNextKeep: () => {
      let release = () => {};
      let entered = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      const reached = new Promise<void>((resolve) => (entered = resolve));
      held = { entered, gate };
      return { entered: reached, release };
    },
    failAt: (step: string | null, error: Error = Object.assign(new Error("S3 is unreachable"), { name: "TimeoutError" })) => {
      failing = step;
      failure = error;
    },
  };
}

describe("sample audit intake", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let portal: Client;
  let db: SampleDb;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_sample_audit_test";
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
    await owner.query("ALTER ROLE dd_portal WITH LOGIN PASSWORD 'dd_portal_test'");
    app = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    portal = new Client({ connectionString: roleUrl(ownerUrl, "dd_portal", "dd_portal_test") });
    await app.connect();
    await portal.connect();
    db = pgSampleDb(portal);
    process.env.PORTAL_DATABASE_URL = roleUrl(ownerUrl, "dd_portal", "dd_portal_test");
  }, 60_000);

  afterAll(async () => {
    await portal?.end();
    await app?.end();
    await owner?.end();
  });

  beforeEach(async () => {
    await owner.query(`TRUNCATE TABLE "ReportExportLocation", "SampleConversionCopy", "SampleConversion", "SampleReportOpen", "SampleReportLink", "SampleIntake", "SampleDecision", "SampleProspect", "SampleFile", "SampleSubmission"`);
  });

  const hash = (token: string) => createHash("sha256").update(token, "utf8").digest();
  const ipOf = (n: number) => createHash("sha256").update(`ip-${n}`).digest("hex");

  async function open(overrides: Partial<Parameters<SampleDb["open"]>[0]> = {}, on: SampleDb = db) {
    const token = randomBytes(32).toString("base64url");
    const opened = await on.open({
      tokenHash: hash(token),
      email: `dana-${randomBytes(4).toString("hex")}@harborhome.com`,
      name: "Dana Reyes",
      company: "Harbor Home Goods",
      ipHash: ipOf(Math.floor(Math.random() * 1e9)),
      statementVersion: "test-v1",
      files: [
        { name: "SL-88213.pdf", size: 4000 },
        { name: "SL-88240.pdf", size: 4000 },
      ],
      dailyLimit: 1000,
      ...overrides,
    });
    if (opened.outcome !== "opened") return { opened, key: null as never, files: [] as { id: string; name: string; size: number }[] };
    const key: SampleKey = { submissionId: opened.submissionId, tokenHash: hash(token) };
    return { opened, key, files: opened.files, token };
  }

  /** The handlers as a deployment runs them, with the test bucket and a mailer that records what it sent. */
  function deps(s3: ReturnType<typeof bucket>, env: Record<string, string> = {}) {
    const sent: SampleMessage[] = [];
    const logs: string[] = [];
    let mailFails = false;
    const value: SampleDeps = {
      env: {
        VERCEL: "1",
        SAMPLE_AUDIT_INTAKE: "on",
        SAMPLE_AUDIT_IP_SALT: SALT,
        SAMPLE_AUDIT_NOTIFY: "audits@tidemark.test",
        SAMPLE_AUDIT_DAILY_LIMIT: "1000",
        ...env,
      },
      db: withSampleDb,
      store: () => s3.store,
      mailer: () => async (message) => {
        if (mailFails) throw new Error("SES refused");
        sent.push(message);
      },
      log: (message) => logs.push(message),
    };
    return { value, sent, logs, failMail: (fails: boolean) => (mailFails = fails) };
  }

  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    new Request(`https://portal.test${url}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vercel-forwarded-for": "203.0.113.7", ...headers },
      body: JSON.stringify(body),
    });

  const form = (overrides: Record<string, unknown> = {}) => ({
    email: "Dana@HarborHome.com",
    name: "Dana Reyes",
    company: "Harbor Home Goods",
    statement: SAMPLE_STATEMENT.version,
    website: "",
    files: [
      { name: "SL-88213.pdf", size: PDF.byteLength, type: "application/pdf" },
      { name: "notes.pdf", size: HTML.byteLength, type: "application/pdf" },
    ],
    ...overrides,
  });

  /** Opens through the route and uploads the given bytes to each file's incoming key. */
  async function submit(d: ReturnType<typeof deps>, s3: ReturnType<typeof bucket>, bodies: (Uint8Array | null)[], overrides: Record<string, unknown> = {}) {
    const response = await openSample(post("/api/sample-audit", form(overrides)), d.value);
    expect(response.status).toBe(200);
    const opened = (await response.json()) as { submissionId: string; token: string; files: { id: string; name: string }[] };
    const key = { submissionId: opened.submissionId, token: opened.token };
    for (const [index, bytes] of bodies.entries()) {
      const file = opened.files[index];
      if (file === undefined || bytes === null) continue;
      const signed = await signSample(post("/api/sample-audit/sign", { ...key, fileId: file.id }), d.value);
      expect(signed.status).toBe(200);
      s3.put(`samples/incoming/${opened.submissionId}/${file.id}.pdf`, bytes);
    }
    return { ...opened, key };
  }

  const fileRows = async (submissionId: string) =>
    (
      await owner.query<{ id: string; state: string; reason: string | null; storage_key: string | null; incoming_version: string | null; kept_version: string | null; sign_count: number }>(
        `SELECT id::text, state, reason, storage_key, incoming_version, kept_version, sign_count FROM "SampleFile" WHERE submission_id = $1 ORDER BY position`,
        [submissionId],
      )
    ).rows;
  const submissionRow = async (submissionId: string) =>
    (await owner.query<Record<string, string | null>>(`SELECT * FROM "SampleSubmission" WHERE id = $1`, [submissionId])).rows[0] ?? {};

  describe("privileges", () => {
    it("gives the portal roles nothing on the tables, and staff read only", async () => {
      for (const table of ["SampleSubmission", "SampleFile"]) {
        for (const role of ["dd_portal", "dd_portal_reader", "dd_portal_lookup"]) {
          for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
            const has = await owner.query<{ has: boolean }>(`SELECT has_table_privilege($1, $2::regclass, $3) AS has`, [role, `"${table}"`, privilege]);
            expect(has.rows[0]?.has, `${role} ${privilege} ${table}`).toBe(false);
          }
        }
        const read = await owner.query<{ s: boolean; i: boolean; u: boolean; d: boolean }>(
          `SELECT has_table_privilege('dd_app', $1::regclass, 'SELECT') AS s, has_table_privilege('dd_app', $1::regclass, 'INSERT') AS i,
                  has_table_privilege('dd_app', $1::regclass, 'UPDATE') AS u, has_table_privilege('dd_app', $1::regclass, 'DELETE') AS d`,
          [`"${table}"`],
        );
        expect(read.rows[0]).toEqual({ s: true, i: false, u: false, d: false });
      }
      await expect(portal.query(`SELECT * FROM "SampleSubmission"`)).rejects.toThrow(/permission denied/);
      await expect(portal.query(`INSERT INTO "SampleFile" (submission_id, position, file_name, declared_size) VALUES (gen_random_uuid(), 1, 'a.pdf', 10)`)).rejects.toThrow(/permission denied/);
    });

    it("fixes the search path of every function, and grants each to one role only", async () => {
      const rows = await owner.query<{ proname: string; prosecdef: boolean; proconfig: string[] | null; public: boolean; portal: boolean; app: boolean; reader: boolean }>(
        `SELECT p.proname, p.prosecdef, p.proconfig,
                has_function_privilege('public', p.oid, 'EXECUTE') AS public,
                has_function_privilege('dd_portal', p.oid, 'EXECUTE') AS portal,
                has_function_privilege('dd_app', p.oid, 'EXECUTE') AS app,
                has_function_privilege('dd_portal_reader', p.oid, 'EXECUTE') AS reader
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND (p.proname LIKE 'portal\\_sample\\_%' OR p.proname LIKE 'staff\\_sample\\_%')`,
      );
      expect(rows.rows.map((row) => row.proname).sort()).toEqual([...FUNCTIONS].sort());
      for (const row of rows.rows) {
        expect(row.prosecdef, row.proname).toBe(true);
        expect(row.proconfig, row.proname).toEqual(["search_path=pg_catalog, public"]);
        expect(row.public, row.proname).toBe(false);
        expect(row.reader, row.proname).toBe(false);
        const staff = row.proname.startsWith("staff_");
        const internal = row.proname === "portal_sample_email_details";
        expect(row.portal, row.proname).toBe(!staff && !internal);
        expect(row.app, row.proname).toBe(staff);
      }
    });
  });

  describe("opening and rate limits", () => {
    it("stores the token's sha256, a normalized email and server ids, and no customer", async () => {
      const made = await open({ email: "  Dana@HarborHome.COM " });
      expect(made.opened.outcome).toBe("opened");
      const row = await owner.query<{ token_hash: Buffer; email: string; status: string; customer_id: string | null; statement_version: string; accepted: boolean }>(
        `SELECT token_hash, email, status, customer_id, statement_version, statement_accepted_at IS NOT NULL AS accepted FROM "SampleSubmission" WHERE id = $1`,
        [made.key.submissionId],
      );
      expect(row.rows[0]).toMatchObject({ email: "dana@harborhome.com", status: "open", customer_id: null, statement_version: "test-v1", accepted: true });
      expect(row.rows[0]?.token_hash.equals(made.key.tokenHash)).toBe(true);
      expect(made.files.map((file) => file.name)).toEqual(["SL-88213.pdf", "SL-88240.pdf"]);
      expect((await owner.query(`SELECT 1 FROM "Customer"`)).rowCount).toBe(0);
    });

    it("refuses bad input in the database too", async () => {
      await expect(open({ files: [] })).rejects.toThrow(/1 to 10 files/);
      await expect(open({ files: Array.from({ length: 11 }, (_, i) => ({ name: `${i}.pdf`, size: 100 })) })).rejects.toThrow(/1 to 10 files/);
      await expect(open({ files: [{ name: "a.pdf", size: 26214401 }] })).rejects.toThrow(/size limits/);
      await expect(open({ files: Array.from({ length: 5 }, (_, i) => ({ name: `${i}.pdf`, size: 25 * 1024 * 1024 })) })).rejects.toThrow(/100 MB/);
      await expect(open({ email: "not-an-email" })).rejects.toThrow(/email/);
      await expect(open({ name: "x".repeat(101) })).rejects.toThrow(/name or company/);
      await expect(open({ ipHash: "203.0.113.7" })).rejects.toThrow(/IP hash/);
      await expect(open({ tokenHash: Buffer.from("short") })).rejects.toThrow(/sha256/);
    });

    it("allows 3 a day per IP hash and 3 per email, whatever the letter case", async () => {
      const ip = ipOf(1);
      for (let i = 0; i < 3; i += 1) expect((await open({ ipHash: ip })).opened.outcome).toBe("opened");
      expect((await open({ ipHash: ip })).opened.outcome).toBe("limited_ip");
      for (const email of ["a@b.co", "A@B.co", " a@b.CO "]) expect((await open({ email })).opened.outcome).toBe("opened");
      expect((await open({ email: "a@b.co" })).opened.outcome).toBe("limited_email");
      // A day later there is room again.
      await owner.query(`UPDATE "SampleSubmission" SET created_at = created_at - interval '25 hours'`);
      expect((await open({ ipHash: ip, email: "a@b.co" })).opened.outcome).toBe("opened");
    });

    it("stops at the global daily limit", async () => {
      for (let i = 0; i < 2; i += 1) expect((await open({ dailyLimit: 2 })).opened.outcome).toBe("opened");
      expect((await open({ dailyLimit: 2 })).opened.outcome).toBe("limited_global");
    });

    it("lets exactly 3 of 12 simultaneous opens through for one IP, and for one email", async () => {
      const clients = await Promise.all(
        Array.from({ length: 12 }, async () => {
          const client = new Client({ connectionString: roleUrl(ownerUrl, "dd_portal", "dd_portal_test") });
          await client.connect();
          return client;
        }),
      );
      try {
        const sameIp = await Promise.all(clients.map((client) => open({ ipHash: ipOf(7) }, pgSampleDb(client))));
        expect(sameIp.filter((made) => made.opened.outcome === "opened")).toHaveLength(3);
        expect(sameIp.filter((made) => made.opened.outcome === "limited_ip")).toHaveLength(9);
        const sameEmail = await Promise.all(clients.map((client) => open({ email: "race@harborhome.com" }, pgSampleDb(client))));
        expect(sameEmail.filter((made) => made.opened.outcome === "opened")).toHaveLength(3);
        expect((await owner.query(`SELECT 1 FROM "SampleSubmission" WHERE email = 'race@harborhome.com'`)).rowCount).toBe(3);
      } finally {
        await Promise.all(clients.map((client) => client.end()));
      }
    });
  });

  describe("authorization", () => {
    it("needs the token for every step: an id alone, or another submission's token, opens nothing", async () => {
      const a = await open();
      const b = await open();
      const wrong: SampleKey = { submissionId: a.key.submissionId, tokenHash: b.key.tokenHash };
      const fileA = a.files[0]?.id ?? "";
      expect(await db.sign(wrong, fileA)).toEqual({ outcome: "unknown" });
      expect(await db.claimFinalize(wrong)).toEqual({ outcome: "unknown" });
      expect(await db.result(wrong)).toBeNull();
      expect(await db.claimEmail(wrong, "notify")).toBeNull();
      // B's own token with A's file id: the file is not in B's submission.
      expect(await db.sign(b.key, fileA)).toEqual({ outcome: "unknown" });
      const claim = await db.claimFinalize(b.key);
      if (claim.outcome !== "claimed") throw new Error("not claimed");
      expect(await db.recordFile(b.key, claim.lease, fileA, { passed: false, reason: "missing", byteSize: null, incomingVersion: null })).toBe(false);
      expect(await db.recordFile(wrong, claim.lease, fileA, { passed: false, reason: "missing", byteSize: null, incomingVersion: null })).toBe(false);
      expect((await fileRows(a.key.submissionId)).every((row) => row.state === "open" && row.sign_count === 0)).toBe(true);
      expect((await submissionRow(a.key.submissionId)).status).toBe("open");
    });

    it("signs a file at most 3 times, also when 10 requests arrive together", async () => {
      const made = await open();
      const fileId = made.files[0]?.id ?? "";
      const clients = await Promise.all(
        Array.from({ length: 10 }, async () => {
          const client = new Client({ connectionString: roleUrl(ownerUrl, "dd_portal", "dd_portal_test") });
          await client.connect();
          return client;
        }),
      );
      try {
        const outcomes = await Promise.all(clients.map((client) => pgSampleDb(client).sign(made.key, fileId)));
        expect(outcomes.filter((signed) => signed.outcome === "ok")).toHaveLength(3);
        expect(outcomes.filter((signed) => signed.outcome === "limit")).toHaveLength(7);
      } finally {
        await Promise.all(clients.map((client) => client.end()));
      }
      expect((await fileRows(made.key.submissionId))[0]?.sign_count).toBe(3);
    });

    it("stops signing after an hour", async () => {
      const made = await open();
      await owner.query(`UPDATE "SampleSubmission" SET created_at = created_at - interval '61 minutes' WHERE id = $1`, [made.key.submissionId]);
      expect(await db.sign(made.key, made.files[0]?.id ?? "")).toEqual({ outcome: "closed" });
      expect(await db.claimFinalize(made.key)).toEqual({ outcome: "expired" });
    });
  });

  describe("finalization", () => {
    it("gives the lease to exactly one of 10 simultaneous claims, and signing stops there", async () => {
      const made = await open();
      const clients = await Promise.all(
        Array.from({ length: 10 }, async () => {
          const client = new Client({ connectionString: roleUrl(ownerUrl, "dd_portal", "dd_portal_test") });
          await client.connect();
          return client;
        }),
      );
      try {
        const claims = await Promise.all(clients.map((client) => pgSampleDb(client).claimFinalize(made.key)));
        expect(claims.filter((claim) => claim.outcome === "claimed")).toHaveLength(1);
        expect(claims.filter((claim) => claim.outcome === "busy")).toHaveLength(9);
      } finally {
        await Promise.all(clients.map((client) => client.end()));
      }
      expect(await db.sign(made.key, made.files[0]?.id ?? "")).toEqual({ outcome: "closed" });
    });

    it("records a file once: a second result, or a stale lease, changes nothing", async () => {
      const made = await open();
      const [first, second] = made.files.map((file) => file.id);
      const claim = await db.claimFinalize(made.key);
      if (claim.outcome !== "claimed" || first === undefined || second === undefined) throw new Error("not claimed");
      expect(await db.recordFile(made.key, claim.lease, first, { passed: true, byteSize: 4000, incomingVersion: "in-1", keptVersion: "kept-1", keptAttempt: TRY })).toBe(true);
      expect(await db.recordFile(made.key, claim.lease, first, { passed: false, reason: "malformed", byteSize: 9, incomingVersion: "in-2" })).toBe(false);
      // A file still unchecked: finish refuses.
      expect(await db.finish(made.key, claim.lease, false)).toBeNull();
      // The lease goes stale and another request takes over. The old holder can no longer write.
      await owner.query(`UPDATE "SampleSubmission" SET finalize_leased_at = finalize_leased_at - interval '3 minutes' WHERE id = $1`, [made.key.submissionId]);
      const again = await db.claimFinalize(made.key);
      if (again.outcome !== "claimed") throw new Error("not reclaimed");
      expect(await db.recordFile(made.key, claim.lease, second, { passed: false, reason: "missing", byteSize: null, incomingVersion: null })).toBe(false);
      expect(await db.finish(made.key, claim.lease, false)).toBeNull();
      expect((await db.uncheckedFiles(made.key, again.lease)).map((file) => file.fileId)).toEqual([second]);
      expect(await db.recordFile(made.key, again.lease, second, { passed: false, reason: "malformed", byteSize: 40, incomingVersion: "in-3" })).toBe(true);
      expect(await db.finish(made.key, again.lease, false)).toBe("received");
      const rows = await fileRows(made.key.submissionId);
      expect(rows[0]).toMatchObject({ state: "passed", incoming_version: "in-1", kept_version: "kept-1", storage_key: `samples/kept/${made.key.submissionId}/${first}/${TRY}.pdf` });
      expect(rows[1]).toMatchObject({ state: "rejected", reason: "malformed", storage_key: null, kept_version: null });
      expect(await db.claimFinalize(made.key)).toEqual({ outcome: "done" });
    });

    it("refuses a passed file without both version ids, and an unknown reason", async () => {
      const made = await open();
      const claim = await db.claimFinalize(made.key);
      if (claim.outcome !== "claimed") throw new Error("not claimed");
      const fileId = made.files[0]?.id ?? "";
      await expect(db.recordFile(made.key, claim.lease, fileId, { passed: true, byteSize: 4000, incomingVersion: "in-1", keptVersion: "", keptAttempt: TRY })).rejects.toThrow(/SampleFile_state_check/);
      await expect(db.recordFile(made.key, claim.lease, fileId, { passed: true, byteSize: 4001, incomingVersion: "in-1", keptVersion: "k", keptAttempt: TRY })).rejects.toThrow(/SampleFile_state_check/);
      await expect(db.recordFile(made.key, claim.lease, fileId, { passed: false, reason: "encrypted" as never, byteSize: 1, incomingVersion: null })).rejects.toThrow(/SampleFile_state_check/);
      // A passed file must name the kept copy this caller made.
      await expect(db.recordFile(made.key, claim.lease, fileId, { passed: true, byteSize: 4000, incomingVersion: "in-1", keptVersion: "k", keptAttempt: null as never })).rejects.toThrow(/kept copy/);
      await expect(
        owner.query(`UPDATE "SampleFile" SET state = 'passed', byte_size = 4000, incoming_version = 'a', kept_version = 'b', checked_at = now(), storage_key = $2 WHERE id = $1`, [
          fileId,
          `samples/kept/${made.key.submissionId}/${fileId}.pdf`,
        ]),
      ).rejects.toThrow(/SampleFile_state_check/);
    });
  });

  describe("the routes, end to end", () => {
    it("receives a submission: the PDF is kept at a pinned version, the other file is rejected, staff are told once", async () => {
      const s3 = bucket();
      const d = deps(s3);
      const made = await submit(d, s3, [PDF, HTML]);
      const response = await finalizeSample(post("/api/sample-audit/finalize", made.key), d.value);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        status: "received",
        files: [
          { id: made.files[0]?.id, name: "SL-88213.pdf", accepted: true, message: null },
          { id: made.files[1]?.id, name: "notes.pdf", accepted: false, message: "This file is not a readable PDF." },
        ],
      });
      const rows = await fileRows(made.submissionId);
      const keptKey = rows[0]?.storage_key ?? "";
      expect(keptKey).toMatch(new RegExp(`^samples/kept/${made.submissionId}/${made.files[0]?.id}/[0-9a-f-]{36}\\.pdf$`));
      expect(rows[0]).toMatchObject({ state: "passed" });
      expect(s3.read(keptKey, rows[0]?.kept_version ?? "")).toEqual(PDF);
      expect(rows[1]).toMatchObject({ state: "rejected", reason: "malformed", storage_key: null });
      const row = await submissionRow(made.submissionId);
      expect(row).toMatchObject({ status: "received", email: "dana@harborhome.com", notify_status: "sent", confirm_status: "off", customer_id: null, statement_version: SAMPLE_STATEMENT.version });
      expect(row.ip_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(row)).not.toContain("203.0.113.7");
      expect(d.sent).toHaveLength(1);
      expect(d.sent[0]).toMatchObject({ to: "audits@tidemark.test", subject: "Sample audit request: Harbor Home Goods" });
      expect(d.sent[0]?.text).toContain("Files: 1 PDF received, 1 refused");
      expect(d.sent[0]?.text).not.toContain(made.token);
      expect((await owner.query(`SELECT 1 FROM "Customer"`)).rowCount).toBe(0);
    });

    it("rejects the whole submission when no file is a PDF, and sends nothing", async () => {
      const s3 = bucket();
      const d = deps(s3);
      const made = await submit(d, s3, [HTML, null]);
      const response = await finalizeSample(post("/api/sample-audit/finalize", made.key), d.value);
      const body = (await response.json()) as { status: string; files: { message: string | null }[] };
      expect(body.status).toBe("rejected");
      expect(body.files.map((file) => file.message)).toEqual(["This file is not a readable PDF.", "This file did not arrive."]);
      expect(await submissionRow(made.submissionId)).toMatchObject({ status: "rejected", notify_status: "none", confirm_status: "none" });
      expect(d.sent).toHaveLength(0);
    });

    it("keeps the checked bytes when the object is replaced after finalization", async () => {
      const s3 = bucket();
      const d = deps(s3);
      const made = await submit(d, s3, [PDF, null]);
      await finalizeSample(post("/api/sample-audit/finalize", made.key), d.value);
      const before = (await fileRows(made.submissionId))[0];
      // The same presigned POST, used again inside its five minutes: a new version at the incoming key.
      s3.put(`samples/incoming/${made.submissionId}/${made.files[0]?.id}.pdf`, HTML);
      const again = await finalizeSample(post("/api/sample-audit/finalize", made.key), d.value);
      expect(((await again.json()) as { status: string }).status).toBe("received");
      const after = (await fileRows(made.submissionId))[0];
      expect(after).toEqual(before);
      expect(s3.read(after?.storage_key ?? "", after?.kept_version ?? "")).toEqual(PDF);
      expect(d.sent).toHaveLength(1);
      // Signing is closed too, so no new POST can be had for it.
      const signed = await signSample(post("/api/sample-audit/sign", { ...made.key, fileId: made.files[0]?.id }), d.value);
      expect(signed.status).toBe(409);
    });

    it("refuses another submission's token and file ids at every route", async () => {
      const s3 = bucket();
      const d = deps(s3);
      const a = await submit(d, s3, [PDF, null], { email: "a@harborhome.com" });
      const b = await submit(d, s3, [null, null], { email: "b@harborhome.com" });
      const crossed = { submissionId: a.submissionId, token: b.token };
      expect((await signSample(post("/api/sample-audit/sign", { ...crossed, fileId: a.files[1]?.id }), d.value)).status).toBe(404);
      expect((await signSample(post("/api/sample-audit/sign", { ...b.key, fileId: a.files[1]?.id }), d.value)).status).toBe(404);
      expect((await finalizeSample(post("/api/sample-audit/finalize", crossed), d.value)).status).toBe(404);
      expect((await finalizeSample(post("/api/sample-audit/finalize", { submissionId: a.submissionId }), d.value)).status).toBe(400);
      expect((await submissionRow(a.submissionId)).status).toBe("open");
      // Finalizing B checks only B's keys: A's uploaded PDF is not B's.
      const done = await finalizeSample(post("/api/sample-audit/finalize", b.key), d.value);
      expect(((await done.json()) as { status: string }).status).toBe("rejected");
      expect((await fileRows(a.submissionId)).every((row) => row.state === "open")).toBe(true);
    });

    it("finalizes once when 6 requests arrive together: one result, one notification", async () => {
      const s3 = bucket();
      const d = deps(s3);
      const made = await submit(d, s3, [PDF, PDF]);
      const responses = await Promise.all(Array.from({ length: 6 }, () => finalizeSample(post("/api/sample-audit/finalize", made.key), d.value)));
      const statuses = responses.map((response) => response.status);
      expect(statuses.filter((status) => status === 200).length).toBeGreaterThanOrEqual(1);
      expect(statuses.every((status) => status === 200 || status === 409)).toBe(true);
      const after = await finalizeSample(post("/api/sample-audit/finalize", made.key), d.value);
      expect(after.status).toBe(200);
      expect(d.sent).toHaveLength(1);
      const rows = await fileRows(made.submissionId);
      expect(rows.map((row) => row.state)).toEqual(["passed", "passed"]);
      expect(await submissionRow(made.submissionId)).toMatchObject({ status: "received", notify_status: "sent" });
    });

    it("keeps the recorded copy current when a stale lease holder's copy lands late", async () => {
      const s3 = bucket();
      const d = deps(s3);
      const made = await submit(d, s3, [PDF, PDF]);
      // Request A claims and starts copying the first file. Its copy is slow.
      const slow = s3.holdNextKeep();
      const a = finalizeSample(post("/api/sample-audit/finalize", made.key), d.value);
      await slow.entered;
      // A's lease goes stale. Request B takes over, copies both files and records them.
      await owner.query(`UPDATE "SampleSubmission" SET finalize_leased_at = finalize_leased_at - interval '3 minutes' WHERE id = $1`, [made.submissionId]);
      const b = await finalizeSample(post("/api/sample-audit/finalize", made.key), d.value);
      expect(b.status).toBe(200);
      const recorded = await fileRows(made.submissionId);
      expect(recorded.map((row) => row.state)).toEqual(["passed", "passed"]);
      // Now A's copy completes at S3. A no longer holds the lease, so it records nothing.
      slow.release();
      expect((await a).status).toBe(409);
      const after = await fileRows(made.submissionId);
      expect(after).toEqual(recorded);
      for (const row of after) {
        // The recorded key has exactly one version, the recorded one, and it is the current one.
        expect(s3.versionsAt(row.storage_key ?? "")).toEqual([row.kept_version]);
        expect(s3.read(row.storage_key ?? "", row.kept_version ?? "")).toEqual(PDF);
      }
      // A's copy went to its own key, which no row names. It expires with the prefix.
      const keys = s3.keys(`samples/kept/${made.submissionId}/`);
      expect(keys).toHaveLength(3);
      expect(keys.filter((key) => !after.some((row) => row.storage_key === key))).toHaveLength(1);
      // And nothing can be copied on top of a recorded key.
      const firstId = made.files[0]?.id ?? "";
      const incoming = await s3.store.head(`samples/incoming/${made.submissionId}/${firstId}.pdf`);
      if (incoming === null) throw new Error("missing");
      await expect(s3.store.keep(`samples/incoming/${made.submissionId}/${firstId}.pdf`, incoming, after[0]?.storage_key ?? "")).rejects.toThrow(/PreconditionFailed/);
      expect(s3.versionsAt(after[0]?.storage_key ?? "")).toEqual([after[0]?.kept_version]);
      expect(d.sent).toHaveLength(1);
    });

    it("answers each endpoint by the submission's state, and the token stops after 24 hours", async () => {
      const s3 = bucket();
      const d = deps(s3);
      const made = await submit(d, s3, [PDF, null]);
      const sign = () => signSample(post("/api/sample-audit/sign", { ...made.key, fileId: made.files[1]?.id }), d.value);
      const finalize = () => finalizeSample(post("/api/sample-audit/finalize", made.key), d.value);
      const key: SampleKey = { submissionId: made.submissionId, tokenHash: hash(made.token) };
      // Open: signing works.
      expect((await sign()).status).toBe(200);
      // Finalizing under another request's fresh lease: sign is closed, finalize is busy and says to retry.
      const claim = await db.claimFinalize(key);
      if (claim.outcome !== "claimed") throw new Error("not claimed");
      expect((await sign()).status).toBe(409);
      const busy = await finalize();
      expect(busy.status).toBe(409);
      expect(await busy.json()).toEqual({ error: SAMPLE_REFUSED.busy, retry: true });
      // Lease released: finalize takes over and finishes.
      await db.releaseFinalize(key, claim.lease);
      const done = await finalize();
      expect(done.status).toBe(200);
      const stored = await done.json();
      // Finished: sign stays closed, finalize repeats the stored result and checks nothing again.
      expect((await sign()).status).toBe(409);
      s3.failAt("head");
      const again = await finalize();
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual(stored);
      // The stored result holds file names and outcomes only.
      expect(JSON.stringify(stored)).not.toMatch(/harborhome|Dana|samples\/|kept/);
      // 24 hours after opening the token does nothing more.
      await owner.query(`UPDATE "SampleSubmission" SET created_at = created_at - interval '25 hours' WHERE id = $1`, [made.submissionId]);
      expect((await finalize()).status).toBe(410);
      expect((await sign()).status).toBe(409);
      expect(d.sent).toHaveLength(1);

      // An open submission over an hour old: sign closed, finalize 410.
      const old = await submit(d, s3, [PDF, null], { email: "old@harborhome.com" });
      await owner.query(`UPDATE "SampleSubmission" SET created_at = created_at - interval '61 minutes' WHERE id = $1`, [old.submissionId]);
      expect((await signSample(post("/api/sample-audit/sign", { ...old.key, fileId: old.files[1]?.id }), d.value)).status).toBe(409);
      expect((await finalizeSample(post("/api/sample-audit/finalize", old.key), d.value)).status).toBe(410);
    });

    describe("the browser's send, against the real routes", () => {
      /** The sender the form uses, wired to the route handlers and the test bucket. Waits take no time. */
      function browser(d: ReturnType<typeof deps>, s3: ReturnType<typeof bucket>) {
        const calls: string[] = [];
        const waits: number[] = [];
        const notes: (string | null)[] = [];
        const sender = sampleSender<Uint8Array>({
          post: async (url, body) => {
            calls.push(url);
            const request = post(url, body);
            if (url === "/api/sample-audit") return openSample(request, d.value);
            if (url === "/api/sample-audit/sign") return signSample(request, d.value);
            return finalizeSample(request, d.value);
          },
          upload: async (signed, bytes) => {
            s3.put(signed.fields.key ?? "", bytes);
            return true;
          },
          wait: async (ms) => {
            waits.push(ms);
          },
          onProgress: () => undefined,
          onNote: (note) => notes.push(note),
        });
        const send = () =>
          sender.send({ email: "dana@harborhome.com", name: "Dana Reyes", company: "Harbor Home Goods", trap: "" }, [
            { rowKey: "1-0", name: "SL-88213.pdf", size: PDF.byteLength, type: "application/pdf", file: PDF },
            { rowKey: "1-1", name: "SL-88240.pdf", size: PDF.byteLength, type: "application/pdf", file: PDF },
          ]);
        return { sender, send, calls, waits, notes };
      }
      const count = async () => Number((await owner.query<{ n: string }>(`SELECT count(*) AS n FROM "SampleSubmission"`)).rows[0]?.n);
      const resumed = (outcome: SampleSendOutcome) => expect(outcome).toEqual({ kind: "error", message: SAMPLE_REFUSED.resume, contact: false, resume: true });

      it("resumes the same submission after an interrupted check: no second submission, one confirmation", async () => {
        const s3 = bucket();
        const d = deps(s3, { SAMPLE_AUDIT_CONFIRM_EMAILS: "on" });
        const page = browser(d, s3);
        // S3 fails at the copy for the whole first click. Every try is a 503 and the retries run out.
        s3.failAt("keep");
        resumed(await page.send());
        expect(page.sender.resuming()).toBe(true);
        expect(page.waits).toEqual([...FINALIZE_WAITS_MS]);
        expect(page.calls.filter((url) => url === "/api/sample-audit")).toHaveLength(1);
        expect(await count()).toBe(1);
        expect(d.sent).toHaveLength(0);
        // The user clicks again. Nothing is opened and nothing is uploaded again: only the check runs.
        s3.failAt(null);
        const before = page.calls.length;
        const outcome = await page.send();
        expect(outcome.kind).toBe("done");
        if (outcome.kind !== "done") throw new Error("not done");
        expect(outcome.result.status).toBe("received");
        expect(outcome.result.files.map((file) => file.accepted)).toEqual([true, true]);
        expect(page.calls.slice(before)).toEqual(["/api/sample-audit/finalize"]);
        expect(page.sender.resuming()).toBe(false);
        expect(await count()).toBe(1);
        expect(d.sent.map((message) => message.to).sort()).toEqual(["audits@tidemark.test", "dana@harborhome.com"]);
        // A click after the end would be a new submission, which is what the finished page prevents.
        expect(page.notes.at(-1)).toBeNull();
      });

      it("waits out a request that died holding the lease, then finishes on the next click", async () => {
        const s3 = bucket();
        const d = deps(s3, { SAMPLE_AUDIT_CONFIRM_EMAILS: "on" });
        const page = browser(d, s3);
        // Another request for this submission claims the lease first and dies without giving it back.
        // This page's request finds the lease taken.
        let died = false;
        const realDb = d.value.db;
        d.value.db = (run) =>
          realDb((inner) =>
            run({
              ...inner,
              claimFinalize: async (key) => {
                if (died) return inner.claimFinalize(key);
                died = true;
                expect((await inner.claimFinalize(key)).outcome).toBe("claimed");
                return { outcome: "busy" };
              },
            }),
          );
        resumed(await page.send());
        // One click asked for longer than the 2-minute stale-lease threshold, and every later try was busy.
        expect(page.waits.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThan(120_000);
        expect(await count()).toBe(1);
        const id = (await owner.query<{ id: string }>(`SELECT id::text FROM "SampleSubmission"`)).rows[0]?.id ?? "";
        expect(await submissionRow(id)).toMatchObject({ status: "finalizing" });
        expect((await submissionRow(id)).finalize_lease).not.toBeNull();
        // In real time those waits made the lease stale. Here the clock is moved instead.
        await owner.query(`UPDATE "SampleSubmission" SET finalize_leased_at = finalize_leased_at - interval '3 minutes' WHERE id = $1`, [id]);
        const outcome = await page.send();
        expect(outcome.kind).toBe("done");
        expect(await count()).toBe(1);
        expect(d.sent.map((message) => message.to).sort()).toEqual(["audits@tidemark.test", "dana@harborhome.com"]);
      });

      it("sends again only the files that did not arrive, and starts over only when the server says the submission is gone", async () => {
        const s3 = bucket();
        const d = deps(s3);
        const page = browser(d, s3);
        s3.failAt("head");
        resumed(await page.send());
        expect(page.calls.filter((url) => url === "/api/sample-audit/sign")).toHaveLength(2);
        // The submission expires on the server. The next click is told so and the sender lets go of it.
        await owner.query(`UPDATE "SampleSubmission" SET created_at = created_at - interval '25 hours'`);
        s3.failAt(null);
        const gone = await page.send();
        expect(gone).toEqual({ kind: "error", message: SAMPLE_REFUSED.expired, contact: false, resume: false });
        expect(page.sender.resuming()).toBe(false);
        expect(page.calls.filter((url) => url === "/api/sample-audit")).toHaveLength(1);
        expect(page.calls.filter((url) => url === "/api/sample-audit/sign")).toHaveLength(2);
      });

      it("offers the contact fallback when intake is off or the limit is reached, and keeps nothing to resume", async () => {
        const s3 = bucket();
        const off = browser(deps(s3, { SAMPLE_AUDIT_INTAKE: "off" }), s3);
        expect(await off.send()).toEqual({ kind: "error", message: SAMPLE_REFUSED.unavailable, contact: true, resume: false });
        const limited = browser(deps(s3, { SAMPLE_AUDIT_DAILY_LIMIT: "1" }), s3);
        expect((await limited.send()).kind).toBe("done");
        const second = browser(deps(s3, { SAMPLE_AUDIT_DAILY_LIMIT: "1" }), s3);
        expect(await second.send()).toEqual({ kind: "error", message: SAMPLE_REFUSED.limited, contact: true, resume: false });
        expect(second.sender.resuming()).toBe(false);
      });
    });

    it("treats an S3 failure as retryable, never as a verdict on the file", async () => {
      const s3 = bucket();
      const d = deps(s3);
      const made = await submit(d, s3, [PDF, PDF]);
      for (const step of ["head", "first", "keep"]) {
        s3.failAt(step);
        const failed = await finalizeSample(post("/api/sample-audit/finalize", made.key), d.value);
        expect(failed.status).toBe(503);
        expect(((await failed.json()) as { retry: boolean }).retry).toBe(true);
        expect((await fileRows(made.submissionId)).map((row) => row.state)).toEqual(["open", "open"]);
        expect(await submissionRow(made.submissionId)).toMatchObject({ status: "finalizing", finalize_lease: null });
      }
      // A 403 is the same: it may be a policy or credential problem, so it is never "the file did not arrive".
      const denied = Object.assign(new Error("Forbidden"), { name: "AccessDenied", Code: "AccessDenied", $metadata: { httpStatusCode: 403 } });
      for (const step of ["head", "first", "keep"]) {
        s3.failAt(step, denied);
        expect((await finalizeSample(post("/api/sample-audit/finalize", made.key), d.value)).status).toBe(503);
        expect((await fileRows(made.submissionId)).map((row) => [row.state, row.reason])).toEqual([["open", null], ["open", null]]);
        expect(await submissionRow(made.submissionId)).toMatchObject({ status: "finalizing", finalize_lease: null });
      }
      expect(d.logs.every((line) => !line.includes(made.token) && !line.includes("harborhome"))).toBe(true);
      s3.failAt(null);
      // The lease was released, so the retry goes through at once.
      const done = await finalizeSample(post("/api/sample-audit/finalize", made.key), d.value);
      expect(((await done.json()) as { status: string }).status).toBe("received");
      expect((await fileRows(made.submissionId)).map((row) => row.state)).toEqual(["passed", "passed"]);
      expect(d.sent).toHaveLength(1);
    });

    it("recovers a finalization that stopped part way, keeping the checks already recorded", async () => {
      const s3 = bucket();
      const d = deps(s3);
      const made = await submit(d, s3, [PDF, PDF]);
      // A request claims, records the first file, and dies.
      const key: SampleKey = { submissionId: made.submissionId, tokenHash: hash(made.token) };
      const claim = await db.claimFinalize(key);
      if (claim.outcome !== "claimed") throw new Error("not claimed");
      const firstId = made.files[0]?.id ?? "";
      expect(await db.recordFile(key, claim.lease, firstId, { passed: true, byteSize: PDF.byteLength, incomingVersion: "v-first", keptVersion: "kept-first", keptAttempt: TRY })).toBe(true);
      // While its lease is fresh, another request waits.
      expect((await finalizeSample(post("/api/sample-audit/finalize", made.key), d.value)).status).toBe(409);
      await owner.query(`UPDATE "SampleSubmission" SET finalize_leased_at = finalize_leased_at - interval '3 minutes' WHERE id = $1`, [made.submissionId]);
      const done = await finalizeSample(post("/api/sample-audit/finalize", made.key), d.value);
      expect(((await done.json()) as { status: string }).status).toBe("received");
      const rows = await fileRows(made.submissionId);
      expect(rows[0]).toMatchObject({ state: "passed", incoming_version: "v-first", kept_version: "kept-first" });
      expect(rows[1]?.state).toBe("passed");
      expect(d.sent).toHaveLength(1);
    });

    it("still receives the submission when the notification fails, and staff can retry it", async () => {
      const s3 = bucket();
      const d = deps(s3);
      d.failMail(true);
      const made = await submit(d, s3, [PDF, null]);
      const response = await finalizeSample(post("/api/sample-audit/finalize", made.key), d.value);
      expect(response.status).toBe(200);
      expect(((await response.json()) as { status: string }).status).toBe("received");
      const failed = await submissionRow(made.submissionId);
      expect(failed).toMatchObject({ status: "received", notify_status: "failed" });
      expect(failed.notify_attempted_at).not.toBeNull();
      expect(d.logs).toEqual([`Sample audit ${made.submissionId}: the notify email was not sent.`]);
      // Asking again does not try the email again from the public route.
      d.failMail(false);
      await finalizeSample(post("/api/sample-audit/finalize", made.key), d.value);
      expect(d.sent).toHaveLength(0);
      // Staff (dd_app) list it and claim it. The portal role cannot.
      const listed = await app.query(`SELECT id::text FROM "SampleSubmission" WHERE notify_status = 'failed'`);
      expect(listed.rows.map((row: { id: string }) => row.id)).toEqual([made.submissionId]);
      await expect(portal.query(`SELECT staff_sample_claim_notification($1::uuid)`, [made.submissionId])).rejects.toThrow(/permission denied/);
      const claimed = await app.query<{ details: { company: string; files_passed: number } | null }>(`SELECT staff_sample_claim_notification($1::uuid) AS details`, [made.submissionId]);
      expect(claimed.rows[0]?.details).toMatchObject({ company: "Harbor Home Goods", files_passed: 1 });
      // Claimed: a second staff retry gets nothing while this one is sending.
      expect((await app.query(`SELECT staff_sample_claim_notification($1::uuid) AS details`, [made.submissionId])).rows[0]?.details).toBeNull();
      await app.query(`SELECT staff_sample_record_notification($1::uuid, true)`, [made.submissionId]);
      expect((await submissionRow(made.submissionId)).notify_status).toBe("sent");
      expect((await app.query(`SELECT staff_sample_claim_notification($1::uuid) AS details`, [made.submissionId])).rows[0]?.details).toBeNull();
    });

    it("sends the confirmation only when switched on, once, to the submitter only", async () => {
      const s3 = bucket();
      const off = deps(s3);
      const quiet = await submit(off, s3, [PDF, null], { email: "quiet@harborhome.com" });
      await finalizeSample(post("/api/sample-audit/finalize", quiet.key), off.value);
      expect(off.sent.map((message) => message.to)).toEqual(["audits@tidemark.test"]);
      expect((await submissionRow(quiet.submissionId)).confirm_status).toBe("off");
      // Switching it on later sends nothing for a submission received while it was off.
      const on = deps(s3, { SAMPLE_AUDIT_CONFIRM_EMAILS: "on" });
      await finalizeSample(post("/api/sample-audit/finalize", quiet.key), on.value);
      expect(on.sent).toHaveLength(0);

      const made = await submit(on, s3, [PDF, null], { email: "loud@harborhome.com", name: "Dana\r\nBcc: victim@example.com" });
      await finalizeSample(post("/api/sample-audit/finalize", made.key), on.value);
      await finalizeSample(post("/api/sample-audit/finalize", made.key), on.value);
      expect(on.sent.map((message) => message.to)).toEqual(["audits@tidemark.test", "loud@harborhome.com"]);
      const confirmation = on.sent[1];
      expect(confirmation?.subject).toBe("We received your invoices for a sample audit");
      expect(confirmation?.text.split("\n")[0]).toBe("Hello Dana Bcc: victim@example.com,");
      expect(confirmation?.text).not.toContain("Harbor Home Goods");
      expect(await submissionRow(made.submissionId)).toMatchObject({ notify_status: "sent", confirm_status: "sent" });
    });

    it("records a failed confirmation without failing the submission or the notification", async () => {
      const s3 = bucket();
      const d = deps(s3, { SAMPLE_AUDIT_CONFIRM_EMAILS: "on", SAMPLE_AUDIT_NOTIFY: "" });
      const made = await submit(d, s3, [PDF, null]);
      const response = await finalizeSample(post("/api/sample-audit/finalize", made.key), d.value);
      expect(response.status).toBe(200);
      // No notify address: recorded as failed for the staff retry. The confirmation still went.
      expect(await submissionRow(made.submissionId)).toMatchObject({ status: "received", notify_status: "failed", confirm_status: "sent" });
      expect(d.logs).toEqual([`Sample audit ${made.submissionId}: the notify email is not configured.`]);
    });

    it("counts the rate limit by the address Vercel reports, whatever x-forwarded-for claims", async () => {
      const s3 = bucket();
      const d = deps(s3);
      const statuses: number[] = [];
      for (let i = 0; i < 4; i += 1) {
        const response = await openSample(
          post("/api/sample-audit", form({ email: `spoof-${i}@harborhome.com` }), { "x-vercel-forwarded-for": "198.51.100.9", "x-forwarded-for": `10.0.0.${i}`, "x-real-ip": `10.1.0.${i}` }),
          d.value,
        );
        statuses.push(response.status);
      }
      expect(statuses).toEqual([200, 200, 200, 429]);
      expect((await owner.query(`SELECT DISTINCT ip_hash FROM "SampleSubmission"`)).rowCount).toBe(1);
      // A different real address is not held back by it.
      const other = await openSample(post("/api/sample-audit", form({ email: "other@harborhome.com" }), { "x-vercel-forwarded-for": "198.51.100.10" }), d.value);
      expect(other.status).toBe(200);
    });

    it("drops a filled honeypot with a normal-looking answer and no row", async () => {
      const s3 = bucket();
      const d = deps(s3);
      const response = await openSample(post("/api/sample-audit", form({ website: "https://spam.example" })), d.value);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { submissionId: string; token: string; files: { id: string }[] };
      expect(body.files).toHaveLength(2);
      expect((await owner.query(`SELECT 1 FROM "SampleSubmission"`)).rowCount).toBe(0);
      const key = { submissionId: body.submissionId, token: body.token };
      expect((await signSample(post("/api/sample-audit/sign", { ...key, fileId: body.files[0]?.id }), d.value)).status).toBe(404);
      expect((await finalizeSample(post("/api/sample-audit/finalize", key), d.value)).status).toBe(404);
      expect(d.sent).toHaveLength(0);
    });
  });
});

function roleUrl(ownerUrl: string, user: string, password: string): string {
  const url = new URL(ownerUrl);
  url.username = user;
  url.password = password;
  return url.toString();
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
