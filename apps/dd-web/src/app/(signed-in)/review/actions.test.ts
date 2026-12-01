import { describe, expect, it } from "vitest";
import { approveInvoice } from "./actions";

describe("approveInvoice", () => {
  it("refuses approval on the server while review checks are updated", async () => {
    const result = await approveInvoice("00000000-0000-4000-8000-000000000001", [1]);
    expect(result).toEqual({ message: "Approval is paused while review checks are updated." });
  });
});
