import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lookupPortalCustomer, resolvePortalCustomer, type PortalAccount } from "portal";
import { loadAccount } from "../../../dd-portal/src/account";
import { AccountView } from "../../../dd-portal/src/account-view";
import { testDatabaseUrl } from "./guard";
import { queryIgnoringDuplicateRole } from "./test-role";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** The portal Account page reads through dd_portal and portal_profile only, on a migrated database. */
describe("portal Account page database", () => {
  let owner: Client;

  beforeAll(async () => {
    const url = new URL(testDatabaseUrl());
    url.pathname = "/dd_portal_account_test";
    const ownerUrl = url.toString();
    await ensureDatabase(ownerUrl);
    await ensureRoles(ownerUrl);
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], { cwd: webRoot, env: { ...process.env, DATABASE_URL: ownerUrl }, stdio: "inherit" });
    owner = new Client({ connectionString: ownerUrl });
    await owner.connect();
    await owner.query("ALTER ROLE dd_portal WITH LOGIN PASSWORD 'dd_portal_test'");
    await owner.query(`TRUNCATE TABLE "PortalUser", "AuditEvent", "Customer" CASCADE`);
    url.username = "dd_portal";
    url.password = "dd_portal_test";
    process.env.PORTAL_DATABASE_URL = url.toString();
  }, 120_000);

  afterAll(async () => {
    await owner?.end();
  });

  async function customer(configId: string, name: string, sub: string, email: string): Promise<PortalAccount> {
    const row = await owner.query<{ id: string }>(`INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`, [configId, name]);
    await owner.query(`INSERT INTO "PortalUser" (customer_id, cognito_sub, email) VALUES ($1, $2, $3)`, [row.rows[0]?.id, sub, email]);
    const account = await resolvePortalCustomer("token", { verify: async () => ({ sub, email }), lookup: (value) => lookupPortalCustomer(value) });
    if (account === null) throw new Error("The portal user did not resolve.");
    return account;
  }

  it("shows each customer its own company and email, and never the other's", async () => {
    const a = await customer("acct_a", "Harbor Home Goods", "sub-acct-a", "dana@harbor.example");
    const b = await customer("acct_b", "Bayside Imports", "sub-acct-b", "lee@bayside.example");
    expect(await loadAccount(a)).toEqual({ email: "dana@harbor.example", company: "Harbor Home Goods" });
    expect(await loadAccount(b)).toEqual({ email: "lee@bayside.example", company: "Bayside Imports" });
    const html = renderToStaticMarkup(AccountView({ model: await loadAccount(a), theme: "light", signOutAction: "/sign-out" }));
    expect(html).toContain("Harbor Home Goods");
    expect(html).not.toContain("Bayside Imports");
    expect(html).not.toContain("lee@bayside.example");
  });
});

async function ensureRoles(url: string): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await queryIgnoringDuplicateRole(client, `CREATE ROLE dd_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    await queryIgnoringDuplicateRole(client, `CREATE ROLE dd_portal LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    await queryIgnoringDuplicateRole(client, `CREATE ROLE dd_portal_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    await queryIgnoringDuplicateRole(client, `CREATE ROLE dd_portal_lookup NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    await client.query(`GRANT dd_portal_reader TO CURRENT_USER`);
    await client.query(`GRANT dd_portal_lookup TO CURRENT_USER`);
  } finally {
    await client.end();
  }
}

async function ensureDatabase(url: string): Promise<void> {
  const admin = new URL(url);
  const name = admin.pathname.slice(1);
  admin.pathname = "/postgres";
  const client = new Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    const existing = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (existing.rowCount === 0) await client.query(`CREATE DATABASE ${name}`);
  } finally {
    await client.end();
  }
}
