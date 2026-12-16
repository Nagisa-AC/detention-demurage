import { CopyObjectCommand, GetObjectCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import { s3SampleStore, sampleIncomingKey, sampleKeptKey } from "./sample-store";

const SUB = "11111111-1111-4111-8111-111111111111";
const FILE = "33333333-3333-4333-8333-333333333333";
const TRY = "55555555-5555-4555-8555-555555555555";
const real = () => new S3Client({ region: "us-east-2", credentials: { accessKeyId: "AKIDTEST", secretAccessKey: "secret" } });
const s3Error = (name: string, status: number, code?: string) =>
  Object.assign(new Error(name), { name, ...(code === undefined ? {} : { Code: code }), $metadata: { httpStatusCode: status } });

/** A client that answers each command from a script and records what it was sent. */
function fake(answers: { head?: () => unknown; get?: () => unknown; copy?: () => unknown }) {
  const sent: { name: string; input: Record<string, unknown> }[] = [];
  const client = {
    send: async (command: { input: Record<string, unknown> }) => {
      const name = command instanceof HeadObjectCommand ? "head" : command instanceof GetObjectCommand ? "get" : command instanceof CopyObjectCommand ? "copy" : "other";
      sent.push({ name, input: command.input });
      const answer = (answers as Record<string, (() => unknown) | undefined>)[name]?.();
      if (answer instanceof Error) throw answer;
      return answer;
    },
  } as unknown as S3Client;
  return { client, sent };
}

describe("sample audit keys", () => {
  it("builds keys only from two server ids, so nothing escapes samples/<submission>/", () => {
    expect(sampleIncomingKey(SUB, FILE)).toBe(`samples/incoming/${SUB}/${FILE}.pdf`);
    expect(sampleKeptKey(SUB, FILE, TRY)).toBe(`samples/kept/${SUB}/${FILE}/${TRY}.pdf`);
    for (const bad of ["", "..", "x", `${TRY}/..`, `${TRY}.pdf`]) expect(() => sampleKeptKey(SUB, FILE, bad), bad).toThrow();
    for (const bad of ["", "..", "../../documents/x", `${FILE}/../${FILE}`, `${FILE}.pdf`, "incoming", `${FILE}%2f..`, FILE.toUpperCase() + "x"]) {
      expect(() => sampleIncomingKey(SUB, bad), bad).toThrow();
      expect(() => sampleIncomingKey(bad, FILE), bad).toThrow();
      expect(() => sampleKeptKey(SUB, bad, TRY), bad).toThrow();
      expect(() => sampleKeptKey(bad, FILE, TRY), bad).toThrow();
    }
  });

  it("signs and reads only incoming keys, and copies only into kept keys", async () => {
    const store = s3SampleStore(real(), "dd-recovery-test");
    const object = { size: 10, versionId: "v1", etag: '"e"' };
    for (const key of [
      `samples/kept/${SUB}/${FILE}.pdf`,
      `samples/${SUB}/${FILE}.pdf`,
      `uploads/${SUB}/${FILE}.pdf`,
      `documents/${SUB}/${FILE}.pdf`,
      `samples/incoming/${SUB}/../${FILE}.pdf`,
      `samples/incoming/${SUB}/${FILE}.pdf/x`,
    ]) {
      await expect(store.sign(key, 100), key).rejects.toThrow();
      await expect(store.head(key), key).rejects.toThrow();
      await expect(store.firstBytes(key, "v1"), key).rejects.toThrow();
      await expect(store.keep(key, object, sampleKeptKey(SUB, FILE, TRY)), key).rejects.toThrow();
    }
    for (const to of [sampleIncomingKey(SUB, FILE), `documents/${SUB}/${FILE}.pdf`, `uploads/${SUB}/${FILE}.pdf`, `samples/kept/${SUB}/../x.pdf`, `samples/kept/${SUB}/${FILE}.pdf`]) {
      await expect(store.keep(sampleIncomingKey(SUB, FILE), object, to), to).rejects.toThrow(/samples\/kept/);
    }
  });
});

describe("the signed sample POST", () => {
  it("fixes the exact key, the PDF type, AES256, five minutes, and the file's own declared size", async () => {
    const store = s3SampleStore(real(), "dd-recovery-test");
    const before = Date.now();
    const post = await store.sign(sampleIncomingKey(SUB, FILE), 4321);
    expect(post.url).toBe("https://dd-recovery-test.s3.us-east-2.amazonaws.com/");
    const policy = JSON.parse(Buffer.from(post.fields.Policy ?? "", "base64").toString("utf8")) as { expiration: string; conditions: unknown[] };
    const expires = Date.parse(policy.expiration) - before;
    expect(expires).toBeGreaterThan(290_000);
    expect(expires).toBeLessThanOrEqual(301_000);
    expect(policy.conditions).toContainEqual({ key: `samples/incoming/${SUB}/${FILE}.pdf` });
    expect(policy.conditions).toContainEqual(["content-length-range", 5, 4321]);
    expect(policy.conditions).toContainEqual(["eq", "$Content-Type", "application/pdf"]);
    expect(policy.conditions).toContainEqual(["eq", "$x-amz-server-side-encryption", "AES256"]);
    expect(JSON.stringify(policy.conditions)).not.toContain("starts-with");
    await expect(store.sign(sampleIncomingKey(SUB, FILE), 4)).rejects.toThrow();
  });
});

describe("checking and keeping one version", () => {
  const key = sampleIncomingKey(SUB, FILE);

  it("reads and copies the version it saw, never the latest", async () => {
    const { client, sent } = fake({
      head: () => ({ ContentLength: 64, VersionId: "ver-1", ETag: '"abc"' }),
      get: () => ({ Body: { transformToByteArray: async () => new TextEncoder().encode("%PDF-1.7") } }),
      copy: () => ({ VersionId: "kept-9" }),
    });
    const store = s3SampleStore(client, "dd-recovery-test");
    const object = await store.head(key);
    expect(object).toEqual({ size: 64, versionId: "ver-1", etag: '"abc"' });
    if (object === null) throw new Error("missing");
    expect(new TextDecoder().decode((await store.firstBytes(key, object.versionId)) ?? new Uint8Array())).toBe("%PDF-");
    expect(await store.keep(key, object, sampleKeptKey(SUB, FILE, TRY))).toEqual({ versionId: "kept-9" });
    expect(sent[1]).toMatchObject({ name: "get", input: { Key: key, VersionId: "ver-1", Range: "bytes=0-4" } });
    expect(sent[2]).toMatchObject({
      name: "copy",
      input: {
        Key: `samples/kept/${SUB}/${FILE}/${TRY}.pdf`,
        CopySource: `dd-recovery-test/${key}?versionId=ver-1`,
        CopySourceIfMatch: '"abc"',
        IfNoneMatch: "*",
        ServerSideEncryption: "AES256",
      },
    });
  });

  it("fails closed when the bucket gives no version id", async () => {
    const unversioned = s3SampleStore(fake({ head: () => ({ ContentLength: 64, ETag: '"abc"' }) }).client, "dd-recovery-test");
    await expect(unversioned.head(key)).rejects.toThrow(/versioned/);
    const copy = s3SampleStore(fake({ copy: () => ({}) }).client, "dd-recovery-test");
    await expect(copy.keep(key, { size: 1, versionId: "v", etag: '"e"' }, sampleKeptKey(SUB, FILE, TRY))).rejects.toThrow(/versioned/);
  });

  it("calls a key missing only when S3 says so, and throws for everything else", async () => {
    const missing404 = s3SampleStore(fake({ head: () => s3Error("NotFound", 404) }).client, "b");
    expect(await missing404.head(key)).toBeNull();
    // A 403 never means missing: a policy or credential problem looks the same. It throws, and no second
    // request is made to guess. (Round 1: this test used to accept HEAD 403 + GET AccessDenied as missing.)
    const denied = fake({ head: () => s3Error("Forbidden", 403), get: () => s3Error("AccessDenied", 403, "AccessDenied") });
    await expect(s3SampleStore(denied.client, "b").head(key)).rejects.toThrow();
    expect(denied.sent.map((call) => call.name)).toEqual(["head"]);
    const deniedRead = s3SampleStore(fake({ get: () => s3Error("AccessDenied", 403, "AccessDenied") }).client, "b");
    await expect(deniedRead.firstBytes(key, "v1")).rejects.toThrow();
    // The kept key already holds an object: S3 refuses the copy with 412. That is an error, never a success.
    const taken = s3SampleStore(fake({ copy: () => s3Error("PreconditionFailed", 412, "PreconditionFailed") }).client, "b");
    await expect(taken.keep(key, { size: 1, versionId: "v", etag: '"e"' }, sampleKeptKey(SUB, FILE, TRY))).rejects.toThrow();
    for (const error of [s3Error("InternalError", 500), s3Error("SlowDown", 503), s3Error("ExpiredToken", 400, "ExpiredToken"), new Error("socket hang up")]) {
      await expect(s3SampleStore(fake({ head: () => error }).client, "b").head(key), error.message).rejects.toThrow();
      await expect(s3SampleStore(fake({ get: () => error }).client, "b").firstBytes(key, "v1"), error.message).rejects.toThrow();
      await expect(s3SampleStore(fake({ copy: () => error }).client, "b").keep(key, { size: 1, versionId: "v", etag: '"e"' }, sampleKeptKey(SUB, FILE, TRY))).rejects.toThrow();
    }
    const gone = s3SampleStore(fake({ get: () => s3Error("NoSuchVersion", 404, "NoSuchVersion") }).client, "b");
    expect(await gone.firstBytes(key, "v1")).toBeNull();
  });
});
