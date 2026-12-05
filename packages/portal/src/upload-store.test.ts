import { HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import { s3UploadStore, uploadKey } from "./upload-store";

const A = "11111111-1111-4111-8111-111111111111";
const UPLOAD = "33333333-3333-4333-8333-333333333333";

describe("the signed S3 POST", () => {
  it("fixes the exact key, the PDF type, the size range, AES256 and a five-minute expiry", async () => {
    const client = new S3Client({ region: "us-east-2", credentials: { accessKeyId: "AKIDTEST", secretAccessKey: "secret" } });
    const store = s3UploadStore(client, "dd-recovery-test");
    const key = uploadKey(A, UPLOAD);
    const before = Date.now();
    const post = await store.sign(key);
    expect(post.url).toBe("https://dd-recovery-test.s3.us-east-2.amazonaws.com/");
    expect(post.fields.key).toBe(`uploads/${A}/${UPLOAD}.pdf`);
    const policy = JSON.parse(Buffer.from(post.fields.Policy ?? "", "base64").toString("utf8")) as {
      expiration: string;
      conditions: unknown[];
    };
    const expires = Date.parse(policy.expiration) - before;
    expect(expires).toBeGreaterThan(290_000);
    expect(expires).toBeLessThanOrEqual(301_000);
    // An exact key: no starts-with, so the form cannot write any other key, inside or outside this prefix.
    expect(policy.conditions).toContainEqual({ key: `uploads/${A}/${UPLOAD}.pdf` });
    expect(policy.conditions).toContainEqual({ bucket: "dd-recovery-test" });
    expect(policy.conditions).toContainEqual(["content-length-range", 5, 25 * 1024 * 1024]);
    expect(policy.conditions).toContainEqual(["eq", "$Content-Type", "application/pdf"]);
    expect(policy.conditions).toContainEqual(["eq", "$x-amz-server-side-encryption", "AES256"]);
    expect(JSON.stringify(policy.conditions)).not.toContain("starts-with");
  });

  it("builds a key only from a customer id and a server upload id, and signs nothing else", async () => {
    expect(() => uploadKey(A, "../../documents/x")).toThrow();
    expect(() => uploadKey("../reports", UPLOAD)).toThrow();
    expect(() => uploadKey(A, "")).toThrow();
    const client = new S3Client({ region: "us-east-2", credentials: { accessKeyId: "AKIDTEST", secretAccessKey: "secret" } });
    const store = s3UploadStore(client, "dd-recovery-test");
    for (const key of [`documents/${A}/x.pdf`, `reports/${A}/${UPLOAD}.pdf`, `uploads/${A}/../${UPLOAD}.pdf`]) {
      await expect(store.sign(key), key).rejects.toThrow();
      await expect(store.head(key), key).rejects.toThrow();
      await expect(store.firstBytes(key), key).rejects.toThrow();
    }
  });
});

describe("checking an upload without s3:ListBucket", () => {
  const key = "uploads/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.pdf";
  const s3Error = (name: string, status: number, code?: string) =>
    Object.assign(new Error(name), { name, ...(code === undefined ? {} : { Code: code }), $metadata: { httpStatusCode: status } });
  const fakeClient = (answers: { head: () => unknown; get: () => unknown }) =>
    ({
      send: async (command: unknown) => {
        const answer = command instanceof HeadObjectCommand ? answers.head() : answers.get();
        if (answer instanceof Error) throw answer;
        return answer;
      },
    }) as unknown as S3Client;

  it("treats a 403 on a missing key as missing, so confirm refuses instead of failing", async () => {
    const store = s3UploadStore(
      fakeClient({ head: () => s3Error("403", 403), get: () => s3Error("AccessDenied", 403, "AccessDenied") }),
      "dd-recovery",
    );
    expect(await store.head(key)).toBeNull();
    expect(await store.firstBytes(key)).toBeNull();
  });

  it("treats NoSuchKey and a 404 as missing", async () => {
    const store = s3UploadStore(
      fakeClient({ head: () => s3Error("NotFound", 404), get: () => s3Error("NoSuchKey", 404, "NoSuchKey") }),
      "dd-recovery",
    );
    expect(await store.head(key)).toBeNull();
    expect(await store.firstBytes(key)).toBeNull();
  });

  it("throws real credential errors instead of calling the file missing", async () => {
    const store = s3UploadStore(
      fakeClient({ head: () => s3Error("403", 403), get: () => s3Error("InvalidAccessKeyId", 403, "InvalidAccessKeyId") }),
      "dd-recovery",
    );
    // The HEAD error has no code; the ranged read that tells them apart throws its own, more useful, error.
    await expect(store.head(key)).rejects.toThrow("InvalidAccessKeyId");
    await expect(store.firstBytes(key)).rejects.toThrow("InvalidAccessKeyId");
  });
});
