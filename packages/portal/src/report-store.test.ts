import type { S3Client } from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import { s3ReportStore } from "./report-store";

function fakeClient(send: (command: { input: { Bucket: string; Key: string } }) => Promise<unknown>): { client: S3Client; keys: string[] } {
  const keys: string[] = [];
  const client = {
    send: async (command: { input: { Bucket: string; Key: string } }) => {
      keys.push(command.input.Key);
      return send(command);
    },
  } as unknown as S3Client;
  return { client, keys };
}

describe("portal report store", () => {
  it("hands back the S3 body as a stream and never reads it into a byte array", async () => {
    const size = 6 * 1024 * 1024;
    const stream = new Blob([new Uint8Array(size).fill(7)]).stream();
    let buffered = 0;
    const { client, keys } = fakeClient(async () => ({
      Body: {
        transformToWebStream: () => stream,
        transformToByteArray: async () => {
          buffered += 1;
          throw new Error("buffered");
        },
        transformToString: async () => {
          buffered += 1;
          throw new Error("buffered");
        },
      },
    }));
    const body = await s3ReportStore(client, "bucket").get("reports/c/e.pdf");
    expect(body).toBe(stream);
    expect(keys).toEqual(["reports/c/e.pdf"]);
    let total = 0;
    const reader = body!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
    }
    expect(total).toBe(size);
    expect(buffered).toBe(0);
  });

  it("returns null for a missing object, and never asks S3 for a key outside reports/", async () => {
    const missing = Object.assign(new Error("missing"), { name: "NoSuchKey" });
    const { client, keys } = fakeClient(async () => {
      throw missing;
    });
    const store = s3ReportStore(client, "bucket");
    expect(await store.get("reports/c/e.csv")).toBeNull();
    expect(await store.get("documents/c/e.pdf")).toBeNull();
    expect(keys).toEqual(["reports/c/e.csv"]);
  });

  it("passes other S3 errors on", async () => {
    const { client } = fakeClient(async () => {
      throw Object.assign(new Error("denied"), { name: "AccessDenied" });
    });
    await expect(s3ReportStore(client, "bucket").get("reports/c/e.pdf")).rejects.toThrow("denied");
  });
});
