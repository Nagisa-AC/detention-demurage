import { S3Client } from "@aws-sdk/client-s3";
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
