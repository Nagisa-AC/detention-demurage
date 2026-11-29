import { afterEach, describe, expect, it } from "vitest";
import { logAllocateFailure, setLog } from "./log";

const INVOICE = "1dd5e894-bac7-4ade-8d11-e60da1290c83";
const CUSTOMER = "2dd5e894-bac7-4ade-8d11-e60da1290c84";

describe("allocate failure log", () => {
  const lines: string[] = [];

  afterEach(() => {
    lines.length = 0;
    setLog((line) => {
      lines.push(line);
    });
  });

  it("records the ids and the error class, and leaves the message out", () => {
    setLog((line) => {
      lines.push(line);
    });
    class DatabaseError extends Error {
      constructor() {
        super("Invoice MAEU1 could not be matched: free time text");
        this.name = "DatabaseError";
      }
    }
    logAllocateFailure(INVOICE, CUSTOMER, new DatabaseError());
    expect(lines).toEqual([`allocate invoice ${INVOICE} customer ${CUSTOMER} error DatabaseError`]);
    expect(lines[0]).not.toContain("MAEU");
    expect(lines[0]).not.toContain("free time");
  });

  it("uses unknown when an id is not a uuid", () => {
    setLog((line) => {
      lines.push(line);
    });
    logAllocateFailure("not-an-id\nsecret", null, "nope");
    expect(lines).toEqual(["allocate invoice unknown customer unknown error Error"]);
    expect(lines[0]).not.toContain("secret");
  });
});
