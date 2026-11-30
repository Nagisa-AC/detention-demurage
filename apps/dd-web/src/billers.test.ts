import { describe, expect, it } from "vitest";
import { loadCustomerConfig, type CustomerConfig } from "dd-core";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { syncBillers } from "./billers";

const harborPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../fixtures/config/harbor_home.yaml");

describe("syncBillers", () => {
  it("preserves an existing biller row when the saved config has no kind", async () => {
    const config = structuredClone(loadCustomerConfig(harborPath));
    delete config.billing_party_kinds;
    const calls: string[] = [];
    const sql = {
      async query<T extends Record<string, unknown>>(text: string): Promise<{ rows: T[] }> {
        calls.push(text);
        if (text.includes('FROM "Biller"')) {
          return { rows: [{ id: "b1", party_id: "sample_line", kind: "ocean_carrier" } as unknown as T] };
        }
        return { rows: [] };
      },
    };
    await syncBillers(sql, "customer-1", config);
    expect(calls.some((text) => text.startsWith("UPDATE") || text.startsWith("INSERT"))).toBe(false);
  });

  it("writes a stored ocean carrier kind onto a new biller row", async () => {
    const config: CustomerConfig = {
      ...structuredClone(loadCustomerConfig(harborPath)),
      billing_party_kinds: { sample_line: "ocean_carrier" },
    };
    const writes: unknown[][] = [];
    const sql = {
      async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<{ rows: T[] }> {
        if (text.includes('FROM "Biller"')) return { rows: [] };
        if (text.startsWith("INSERT")) writes.push([...(values ?? [])]);
        return { rows: [] };
      },
    };
    await syncBillers(sql, "customer-1", config);
    expect(writes.some((values) => values[1] === "sample_line" && values[2] === "ocean_carrier")).toBe(true);
  });
});
