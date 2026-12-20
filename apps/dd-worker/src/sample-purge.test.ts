import { describe, expect, it } from "vitest";
import { hourlyPurge, purgeDueSamples, purgePrefixAllowed, type PurgeObjects, type PurgeSql, type StoredVersion } from "./sample-purge.js";

const SUB = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const PREFIX = `samples/kept/${SUB}/`;

function database(
  targets: { target_submission: string; target_stage: string; target_prefixes: string[] }[],
  finish: (values: unknown[]) => string = () => "purged",
  attempts: () => number = () => 0,
) {
  const calls: { text: string; values: unknown[] }[] = [];
  const pool: PurgeSql = {
    async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      calls.push({ text, values: [...(values ?? [])] });
      if (text.includes("sample_purge_targets")) return { rows: targets as unknown as T[] };
      if (text.includes("sample_purge_report_attempts")) return { rows: [{ deleted: attempts() }] as unknown as T[] };
      return { rows: [{ result: finish([...(values ?? [])]) }] as unknown as T[] };
    },
  };
  return { pool, calls, finishes: () => calls.filter((call) => call.text.includes("sample_purge_finish")) };
}

function store(initial: StoredVersion[]): PurgeObjects & { items: StoredVersion[]; order: string[] } {
  const items = [...initial];
  const order: string[] = [];
  return {
    items,
    order,
    async listVersions(prefix) {
      order.push(`list ${prefix}`);
      return items.filter((item) => item.key.startsWith(prefix));
    },
    async deleteVersions(versions) {
      order.push(`delete ${versions.length}`);
      for (const version of versions) items.splice(items.findIndex((item) => item.key === version.key && item.versionId === version.versionId), 1);
    },
  };
}

describe("sample purge step", () => {
  it("deletes unmatched report attempts after the steps, every run, and a failure there stops nothing", async () => {
    const lines: string[] = [];
    const db = database([], undefined, () => 4);
    expect(await purgeDueSamples({ pool: db.pool, objects: store([]), log: (line) => lines.push(line) })).toEqual({ purged: 0, done: 0, failed: 0 });
    expect(db.calls.map((call) => call.text.includes("sample_purge_report_attempts"))).toEqual([false, true]);
    expect(lines).toEqual(["sample purge: 4 unmatched report attempts deleted"]);
    const failing = database([], undefined, () => {
      throw new Error("permission denied");
    });
    const said: string[] = [];
    expect(await purgeDueSamples({ pool: failing.pool, objects: store([]), log: (line) => said.push(line) })).toEqual({ purged: 0, done: 0, failed: 0 });
    expect(said).toEqual(["sample purge: unmatched report attempts failed, retried next run. permission denied"]);
  });

  it("deletes every stored version, proves the prefix is empty, then finishes in the database", async () => {
    const db = database([{ target_submission: SUB, target_stage: "day30", target_prefixes: [PREFIX] }]);
    const objects = store([
      { key: `${PREFIX}f/a.pdf`, versionId: "v1" },
      { key: `${PREFIX}f/a.pdf`, versionId: "v0" },
      { key: `${PREFIX}f/b.pdf`, versionId: "marker" },
      { key: `samples/kept/${OTHER}/f/c.pdf`, versionId: "v1" },
    ]);
    const lines: string[] = [];
    expect(await purgeDueSamples({ pool: db.pool, objects, log: (line) => lines.push(line) })).toEqual({ purged: 1, done: 0, failed: 0 });
    expect(objects.order).toEqual([`list ${PREFIX}`, "delete 3", `list ${PREFIX}`]);
    expect(objects.items).toEqual([{ key: `samples/kept/${OTHER}/f/c.pdf`, versionId: "v1" }]);
    expect(db.finishes().map((call) => call.values)).toEqual([[SUB, "day30", [PREFIX], 3]]);
    expect(lines).toEqual([`sample purge day30 ${SUB}: purged (3 stored versions deleted)`]);
  });

  it("never finishes in the database when S3 fails or leaves a version, and goes on with the next step", async () => {
    const db = database([
      { target_submission: SUB, target_stage: "day30", target_prefixes: [PREFIX] },
      { target_submission: OTHER, target_stage: "month12", target_prefixes: [] },
    ]);
    const failing: PurgeObjects = {
      listVersions: async () => [{ key: `${PREFIX}f/a.pdf`, versionId: "v1" }],
      deleteVersions: async () => {
        throw new Error("AccessDenied");
      },
    };
    const lines: string[] = [];
    expect(await purgeDueSamples({ pool: db.pool, objects: failing, log: (line) => lines.push(line) })).toEqual({ purged: 1, done: 0, failed: 1 });
    expect(db.finishes().map((call) => call.values[0])).toEqual([OTHER]);
    expect(lines[0]).toBe(`sample purge day30 ${SUB}: failed, retried next run. AccessDenied`);

    // S3 answered without error but a version is still listed.
    const stubborn: PurgeObjects = { listVersions: async () => [{ key: `${PREFIX}f/a.pdf`, versionId: "v1" }], deleteVersions: async () => undefined };
    const again = database([{ target_submission: SUB, target_stage: "day30", target_prefixes: [PREFIX] }]);
    expect(await purgeDueSamples({ pool: again.pool, objects: stubborn, log: () => undefined })).toEqual({ purged: 0, done: 0, failed: 1 });
    expect(again.finishes()).toEqual([]);
  });

  it("refuses any prefix but one sample's kept files, sample reports or conversion copies, and any listed key outside the prefix", async () => {
    for (const prefix of ["documents/", "reports/", `reports/${SUB}/`, `documents/${SUB}/`, "samples/", "samples/kept/", "samples/reports/", "samples/converting/", `samples/incoming/${SUB}/`, `samples/kept/${SUB}`, `samples/reports/${SUB}`, `samples/converting/${SUB}`, `samples/kept/${SUB}/../`, `samples/reports/${SUB}/../`, `samples/converting/${SUB}/../`, ""]) {
      expect(purgePrefixAllowed(prefix), prefix).toBe(false);
    }
    expect(purgePrefixAllowed(PREFIX)).toBe(true);
    expect(purgePrefixAllowed(`samples/reports/${SUB}/`)).toBe(true);
    // E3b-1b: a failed or cancelled conversion's staged copies.
    expect(purgePrefixAllowed(`samples/converting/${SUB}/`)).toBe(true);
    const objects = store([]);
    const db = database([{ target_submission: SUB, target_stage: "day30", target_prefixes: ["documents/"] }]);
    expect(await purgeDueSamples({ pool: db.pool, objects, log: () => undefined })).toEqual({ purged: 0, done: 0, failed: 1 });
    expect(objects.order).toEqual([]);
    expect(db.finishes()).toEqual([]);

    const leaking: PurgeObjects = { listVersions: async () => [{ key: "documents/c/x.pdf", versionId: "v1" }], deleteVersions: async () => undefined };
    const second = database([{ target_submission: SUB, target_stage: "day30", target_prefixes: [PREFIX] }]);
    expect(await purgeDueSamples({ pool: second.pool, objects: leaking, log: () => undefined })).toEqual({ purged: 0, done: 0, failed: 1 });
    expect(second.finishes()).toEqual([]);
  });

  it("counts a step the database already recorded as done", async () => {
    const db = database([{ target_submission: SUB, target_stage: "month12", target_prefixes: [] }], () => "done");
    expect(await purgeDueSamples({ pool: db.pool, objects: store([]), log: () => undefined })).toEqual({ purged: 0, done: 1, failed: 0 });
  });

  it("runs at most once an hour and never throws", async () => {
    let clock = 0;
    let runs = 0;
    const lines: string[] = [];
    const step = hourlyPurge(
      async () => {
        runs += 1;
        if (runs === 2) throw new Error("database down");
        return { purged: 0, done: 0, failed: 0 };
      },
      (line) => lines.push(line),
      () => clock,
    );
    await step();
    await step();
    expect(runs).toBe(1);
    clock = 60 * 60 * 1000 - 1;
    await step();
    expect(runs).toBe(1);
    clock = 60 * 60 * 1000;
    await step();
    expect(runs).toBe(2);
    expect(lines).toEqual(["sample purge: could not run. database down"]);
  });
});
