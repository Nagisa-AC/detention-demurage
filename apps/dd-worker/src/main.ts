import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GetObjectCommand, ListObjectVersionsCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { fromInstanceMetadata } from "@aws-sdk/credential-providers";
import { realPdfLimits } from "dd-core";
import { extract } from "dd-extract";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import pg from "pg";
import { syntheticAllowlist } from "./allow.js";
import { diagnoseRun, formatFailure } from "./diagnose.js";
import { runOnce } from "./loop.js";
import { readModelPages } from "./model.js";
import { inspectPdf, readPdfPages } from "./pdf-text.js";
import { intakeNext, serveOnce, type UploadObjects } from "./portal-intake.js";
import { processDocument, sha256Hex } from "./process.js";
import { documentReader, versionedGet } from "./object-read.js";
import { conversionNext, type ConversionObjects } from "./sample-conversion.js";
import { sampleIntakeNext, type SampleObjects } from "./sample-intake.js";
import { hourlyPurge, purgeDueSamples, s3PurgeObjects } from "./sample-purge.js";
import { acceptsRealDocuments } from "./real-documents.js";
import { alternatingClaim, finishRun, loadRunDocument, requeueRun, REREAD_PAUSED, REREAD_RUN, runCustomerLive } from "./queue.js";
import { renderProbePage } from "./report/check.js";
import { runReport } from "./report/run.js";
import { assertDatabaseTls, DATABASE_PARAMETER, readWorkerSecrets } from "./ssm.js";

const REGION = "us-east-2";

export async function main(): Promise<void> {
  // DynamicUser has no home directory. The AWS SDK calls os.homedir() while loading
  // shared config, and that throws ENOENT. /tmp is private to this service.
  ensureRuntimeEnv();
  const credentials = fromInstanceMetadata();
  const ssm = new SSMClient({ region: REGION, credentials });
  const secrets = await readWorkerSecrets(async (name) => {
    const out = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
    const value = out.Parameter?.Value;
    if (value === undefined || value === "") throw new Error("A worker parameter is missing.");
    return value;
  });
  process.env.ANTHROPIC_API_KEY = secrets.anthropicKey;
  const bucket = process.env.DD_BUCKET;
  if (bucket === undefined || bucket === "") throw new Error("DD_BUCKET is not set.");
  const pool = new pg.Pool({ connectionString: secrets.databaseUrl, max: 2 });
  const s3 = new S3Client({ region: REGION, credentials });
  const allow = syntheticAllowlist();
  const uploads = uploadObjects(s3, bucket);
  const claim = alternatingClaim(pool, 900);
  // Sample audit files and the data read from them go at day 30, submission details at 12 months.
  const purge = hourlyPurge(
    () => purgeDueSamples({ pool, objects: s3PurgeObjects(s3, bucket), log: (line) => console.info(line) }),
    (line) => console.info(line),
  );
  const conversions = conversionObjects(s3, bucket);
  for (;;) {
    await purge();
    // A sample audit becoming a customer (E3b-1b): one stage or move step per loop. A failure is logged and retried.
    let converted = "idle";
    try {
      converted = await conversionNext({ pool, objects: conversions, log: (line) => console.info(line) });
    } catch (error) {
      console.info(`sample conversion could not run. ${error instanceof Error ? error.message : String(error)}`);
    }
    const outcome = await serveOnce({
      intake: () =>
        intakeNext({
          pool,
          leaseSeconds: 300,
          objects: uploads,
          acceptsReal: (customerId) => acceptsRealDocuments(pool, customerId),
          limits: realPdfLimits(),
          log: (line) => console.info(line),
        }),
      samples: () =>
        sampleIntakeNext({
          pool,
          leaseSeconds: 300,
          objects: sampleObjects(s3, bucket),
          limits: realPdfLimits(),
          log: (line) => console.info(line),
        }),
      log: (line) => console.info(line),
      run: () =>
        runOnce({
          claim,
          download: documentReader(s3, bucket),
          process: async (pdf, declaredHash, log, customerId) =>
            processDocument({
              pdf,
              declaredHash,
              allow,
              acceptsReal: await acceptsRealDocuments(pool, customerId),
              limits: realPdfLimits(),
              inspect: inspectPdf,
              readPages: readPdfPages,
              // Asked before every model request, SDK retries included: an expired sample sends nothing more.
              extract: (file, pages) => readModelPages(file, pages, undefined, () => runCustomerLive(pool, customerId)),
              log,
            }),
          finish: (claimed, result) => finishRun(pool, claimed, result),
          stillLive: (customerId) => runCustomerLive(pool, customerId),
          report: (claimed) =>
            runReport({
              pool,
              claimed,
              // A sample audit file is read only at the version its Document names, like the extract run.
              download: documentReader(s3, bucket),
              // AES256 like every other write: the bucket refuses a write under samples/ without it.
              put: async (key, body, contentType) => {
                await s3.send(
                  new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType, ServerSideEncryption: "AES256" }),
                );
              },
            }),
          log: (line) => console.info(line),
        }),
    });
    if (outcome === "idle" && converted === "idle") await delay(5000);
  }
}

/** Read a whole upload, and store checked bytes onto documents/ with PutObject (AES256). */
function uploadObjects(s3: S3Client, bucket: string): UploadObjects {
  return {
    async get(key) {
      try {
        const out = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        const bytes = await out.Body?.transformToByteArray();
        return bytes ?? null;
      } catch (error) {
        const name = typeof error === "object" && error !== null && "name" in error ? String(error.name) : "";
        if (name === "NoSuchKey" || name === "NotFound") return null;
        throw error;
      }
    },
    async put(key, bytes) {
      await s3.send(
        new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes, ContentType: "application/pdf", ServerSideEncryption: "AES256" }),
      );
    },
  };
}

/** Reads a sample audit file at exactly its kept version. Only a missing key or version reads as missing. */
function sampleObjects(s3: S3Client, bucket: string): SampleObjects {
  return {
    async getVersion(key, version) {
      try {
        const out = await s3.send(versionedGet(bucket, key, version));
        const bytes = await out.Body?.transformToByteArray();
        return bytes ?? null;
      } catch (error) {
        const name = typeof error === "object" && error !== null && "name" in error ? String(error.name) : "";
        if (name === "NoSuchKey" || name === "NoSuchVersion" || name === "NotFound") return null;
        throw error;
      }
    },
  };
}

/**
 * S3 for a conversion: read a sample file at its version, read a current object with its version, write once
 * (If-None-Match: *, AES256), and list and delete the staged copies of one submission.
 */
function conversionObjects(s3: S3Client, bucket: string): ConversionObjects {
  const purge = s3PurgeObjects(s3, bucket);
  const nameOf = (error: unknown): string => (typeof error === "object" && error !== null && "name" in error ? String(error.name) : "");
  const statusOf = (error: unknown): number | undefined =>
    typeof error === "object" && error !== null && "$metadata" in error ? (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode : undefined;
  const missing = (error: unknown): boolean => ["NoSuchKey", "NoSuchVersion", "NotFound"].includes(nameOf(error));
  const denied = (error: unknown): boolean => nameOf(error) === "AccessDenied" || statusOf(error) === 403;
  return {
    listVersions: purge.listVersions,
    deleteVersions: purge.deleteVersions,
    async getVersion(key, version) {
      try {
        const out = await s3.send(versionedGet(bucket, key, version));
        return (await out.Body?.transformToByteArray()) ?? null;
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    async getCurrent(key) {
      try {
        const out = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        const bytes = await out.Body?.transformToByteArray();
        return bytes === undefined ? null : { bytes, versionId: out.VersionId ?? null };
      } catch (error) {
        if (missing(error)) return null;
        if (denied(error)) return "denied";
        throw error;
      }
    },
    async hasCurrent(key) {
      // The worker has no s3:ListBucket, so a GET of a missing key is a 403. It does have ListBucketVersions on
      // the sample prefixes (the purge's permission): a current object shows as a version that is latest, while an
      // expired file shows only a delete marker.
      const out = await s3.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: key, MaxKeys: 1000 }));
      return (out.Versions ?? []).some((item) => item.Key === key && item.IsLatest === true);
    },
    async putOnce(key, bytes, contentType) {
      try {
        const out = await s3.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: bytes,
            ContentType: contentType,
            ServerSideEncryption: "AES256",
            IfNoneMatch: "*",
          }),
        );
        return { versionId: out.VersionId ?? null };
      } catch (error) {
        if (statusOf(error) === 412 || nameOf(error) === "PreconditionFailed") return "exists";
        throw error;
      }
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

const entry = process.argv[1];
if (entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  if (command === "--self-check") {
    void checkSelf().then((code) => process.exit(code));
  } else if (command === "--check-pdf") {
    void checkPdf(process.argv[3]).then((code) => process.exit(code));
  } else if (command === "--requeue") {
    void requeue(process.argv[3] ?? "");
  } else if (command === "--diagnose") {
    void diagnose(process.argv[3] ?? "");
  } else {
    void main();
  }
}

async function checkSelf(): Promise<number> {
  // Importing the modules above evaluates them. Stop before SSM, S3, Postgres, or the model.
  if (
    typeof S3Client !== "function" ||
    typeof SSMClient !== "function" ||
    typeof pg.Pool !== "function" ||
    typeof getDocument !== "function" ||
    typeof extract !== "function"
  ) {
    console.error("The bundle self-check did not load S3, SSM, pg, pdfjs, and extract.");
    return 1;
  }
  try {
    const page = await renderProbePage();
    if (page.length < 5 || page[0] !== 0x25 || page[1] !== 0x50 || page[2] !== 0x44 || page[3] !== 0x46) {
      console.error("The bundle self-check did not render a report page.");
      return 1;
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Error";
    console.error(`The bundle self-check did not render a report page. ${detail}`);
    return 1;
  }
  return 0;
}

/**
 * Read one synthetic PDF the way the worker does, and do not call the network.
 * pdfjs runs first, then extract's pdf-lib split. A stub stands in for the model.
 */
async function checkPdf(file: string | undefined): Promise<number> {
  if (file === undefined || file === "") {
    console.error("Pass the PDF path.");
    return 1;
  }
  const pdf = new Uint8Array(readFileSync(file));
  let sawText = false;
  try {
    const result = await processDocument({
      pdf,
      declaredHash: sha256Hex(pdf),
      allow: syntheticAllowlist(),
      readPages: readPdfPages,
      extract: async (fileBytes, pages) => {
        const outDir = mkdtempSync(path.join(os.tmpdir(), "dd-worker-check-"));
        try {
          const extracted = await extract({
            pdf: fileBytes,
            outDir,
            provider: "fake",
            onlyPages: pages,
            fake: () => ({
              text: "{}",
              stopReason: "end_turn",
              usage: {
                input_tokens: 0,
                output_tokens: 0,
                cache_5m_tokens: 0,
                cache_1h_tokens: 0,
                cache_read_tokens: 0,
              },
              inferenceGeo: "us",
            }),
          });
          sawText = pages.length > 0 && extracted.pages.length > 0;
        } finally {
          rmSync(outDir, { recursive: true, force: true });
        }
        return [];
      },
    });
    const reason = result.pages[0]?.reason;
    if (reason === "checksum" || reason === "not_synthetic") {
      console.error("The bundled reader did not accept the PDF.");
      return 1;
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Error";
    console.error(`The bundled reader could not split the PDF. ${detail}`);
    return 1;
  }
  if (!sawText) {
    console.error("The bundled reader returned an empty text layer.");
    return 1;
  }
  return 0;
}

async function requeue(runId: string): Promise<void> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(runId)) {
    console.error("Run id must be a UUID.");
    process.exit(1);
  }
  ensureRuntimeEnv();
  const credentials = fromInstanceMetadata();
  const ssm = new SSMClient({ region: REGION, credentials });
  let databaseUrl = "";
  try {
    const out = await ssm.send(new GetParameterCommand({ Name: DATABASE_PARAMETER, WithDecryption: true }));
    databaseUrl = out.Parameter?.Value ?? "";
  } catch (error) {
    console.error(`The database parameter was not read. ${errorToken(error)}`);
    process.exit(1);
  }
  try {
    requireAppDatabase(databaseUrl);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    console.error(message === "The database URL must set sslmode=require or stricter." ? message : "The database URL must connect as dd_app.");
    process.exit(1);
  }
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  try {
    const updated = await requeueRun(pool, runId);
    if (!updated) {
      console.error("No run was requeued.");
      process.exit(1);
    }
    console.log(`requeued ${runId}`);
  } catch (error) {
    if (error instanceof Error && (error.message === REREAD_PAUSED || error.message === REREAD_RUN)) {
      console.error(error.message);
      process.exit(1);
    }
    console.error(`The run was not requeued. ${errorToken(error)}`);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

function requireAppDatabase(databaseUrl: string): void {
  assertDatabaseTls(databaseUrl);
  let username: string;
  try {
    username = decodeURIComponent(new URL(databaseUrl).username);
  } catch {
    throw new Error("The database URL must connect as dd_app.");
  }
  if (username !== "dd_app") throw new Error("The database URL must connect as dd_app.");
}

async function diagnose(runId: string): Promise<void> {
  ensureRuntimeEnv();
  const credentials = fromInstanceMetadata();
  const ssm = new SSMClient({ region: REGION, credentials });
  let databaseUrl = "";
  let anthropicKey = "";
  try {
    const secrets = await readWorkerSecrets(async (name) => {
      const out = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
      const value = out.Parameter?.Value;
      if (value === undefined || value === "") throw new Error("A worker parameter is missing.");
      return value;
    });
    databaseUrl = secrets.databaseUrl;
    anthropicKey = secrets.anthropicKey;
    requireAppDatabase(databaseUrl);
  } catch (error) {
    console.log(formatFailure(error, [databaseUrl, anthropicKey]));
    process.exit(1);
  }
  process.env.ANTHROPIC_API_KEY = anthropicKey;
  const bucket = process.env.DD_BUCKET;
  if (bucket === undefined || bucket === "") {
    console.log("DD_BUCKET is not set.");
    process.exit(1);
  }
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  const s3 = new S3Client({ region: REGION, credentials });
  const hidden = [databaseUrl, anthropicKey];
  let code = 1;
  let acceptsReal = false;
  try {
    code = await diagnoseRun({
      runId,
      allow: syntheticAllowlist(),
      acceptsReal: async (customerId) => {
        acceptsReal = await acceptsRealDocuments(pool, customerId);
        return acceptsReal;
      },
      secrets: hidden,
      load: (id) => loadRunDocument(pool, id),
      stillLive: (customerId) => runCustomerLive(pool, customerId),
      download: documentReader(s3, bucket),
      process: (pdf, declaredHash, beforeRequest) =>
        processDocument({
          pdf,
          declaredHash,
          allow: syntheticAllowlist(),
          acceptsReal,
          limits: realPdfLimits(),
          inspect: inspectPdf,
          readPages: readPdfPages,
          extract: (file, pages) => readModelPages(file, pages, undefined, beforeRequest),
        }),
      write: (line) => console.log(line),
    });
  } catch (error) {
    console.log(formatFailure(error, hidden));
  } finally {
    await pool.end();
  }
  process.exit(code);
}

function ensureRuntimeEnv(): void {
  if (process.env.HOME === undefined || process.env.HOME === "") process.env.HOME = "/tmp";
  if (process.env.TMPDIR === undefined || process.env.TMPDIR === "") process.env.TMPDIR = "/tmp";
}

function errorToken(error: unknown): string {
  if (!(error instanceof Error) || !/^[A-Za-z0-9_.-]{1,64}$/.test(error.name)) return "Error";
  return error.name;
}
