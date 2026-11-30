import type { Client } from "pg";

/** Two test files can create dd_app at once on a fresh cluster. The loser is fine. */
export async function queryIgnoringDuplicateRole(client: Client, sql: string): Promise<void> {
  try {
    await client.query(sql);
  } catch (error) {
    if (roleCode(error) === "42710" || roleCode(error) === "23505") return;
    throw error;
  }
}

/** ALTER ROLE on the shared dd_app row fails with XX000 when another test changes it at the same time. */
export async function allowDdAppLogin(client: Client): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await client.query("ALTER ROLE dd_app WITH LOGIN PASSWORD 'dd_app_test'");
      return;
    } catch (error) {
      if (roleCode(error) !== "XX000" || attempt === 7) throw error;
    }
  }
}

function roleCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "";
}
