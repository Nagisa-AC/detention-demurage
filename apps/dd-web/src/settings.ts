import { CustomerConfigError, customerConfigSchema, parseCustomerConfig, type CustomerConfig } from "dd-core";
import { Client } from "pg";
import { syncBillers } from "./billers";
import { contractWriteProblem, loadContractCatalog, recordContractChange, type OpenedContract, type TermChange } from "./contracts";
import { CARRIER_NAME_REQUIRED, NO_AUTHORIZATION, termDraftsFromCatalog, type TermDraft } from "./settings-draft";

export { NO_AUTHORIZATION };

export type SettingsProblem = { path: string; message: string };

export type SettingsVersion = {
  version: number;
  createdBy: string;
  createdAt: string;
  config: CustomerConfig | null;
};

export type CustomerSettings = {
  id: string;
  displayName: string;
  configId: string;
  /** "prospect" for a sample audit prospect, which is never listed with customers. */
  kind: "customer" | "prospect";
  /** True for a prospect and for a customer converted from one: no signed authorization may be on file yet. */
  fromSample: boolean;
  versions: SettingsVersion[];
};

export type SettingsWrite = { ok: true; version: number } | { ok: false; problems: SettingsProblem[] };

export type SettingsSql = {
  query: <T extends Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ) => Promise<{ rows: T[] }>;
};

const NOT_CONFIGURED: SettingsProblem = { path: "document", message: "the database is not configured" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Customers with their settings versions, newest version first. Empty when the database is not configured. */
/** The Customers list: real customers only. A sample audit prospect appears under Sample audits, never here. */
export function listedCustomers(settings: readonly CustomerSettings[]): CustomerSettings[] {
  return settings.filter((customer) => customer.kind === "customer");
}

export async function readCustomerSettings(): Promise<CustomerSettings[]> {
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === "") return [];
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const customers = await client.query<{
      id: string;
      display_name: string;
      config_id: string;
      kind: string;
      from_sample: boolean;
    }>(
      `SELECT c.id, c.display_name, c.config_id, c.kind,
              EXISTS (SELECT 1 FROM "SampleProspect" p WHERE p.customer_id = c.id) AS from_sample
       FROM "Customer" c ORDER BY c.display_name, c.id`,
    );
    const versions = await client.query<{
      customer_id: string;
      version: number;
      config: unknown;
      created_by: string;
      created_at: Date;
    }>(
      `SELECT customer_id, version, config, created_by, created_at
       FROM "CustomerConfigVersion"
       ORDER BY customer_id, version DESC`,
    );
    const byCustomer = new Map<string, SettingsVersion[]>();
    for (const row of versions.rows) {
      const parsed = customerConfigSchema.safeParse(row.config);
      const list = byCustomer.get(row.customer_id) ?? [];
      list.push({
        version: row.version,
        createdBy: row.created_by,
        createdAt: row.created_at.toISOString(),
        config: parsed.success ? parsed.data : null,
      });
      byCustomer.set(row.customer_id, list);
    }
    return customers.rows.map((customer) => ({
      id: customer.id,
      displayName: customer.display_name,
      configId: customer.config_id,
      kind: customer.kind === "customer" ? "customer" : "prospect",
      fromSample: customer.from_sample,
      versions: byCustomer.get(customer.id) ?? [],
    }));
  } finally {
    await client.end();
  }
}

/** Contract terms the settings form shows. Loaded from the latest live version of each contract. */
export async function readContractTermDrafts(customerId: string): Promise<TermDraft[]> {
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === "") return [];
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const catalog = await loadContractCatalog(
      { query: (text, values) => client.query(text, values === undefined ? undefined : [...values]) },
      customerId,
    );
    return termDraftsFromCatalog(catalog);
  } finally {
    await client.end();
  }
}

/** Invoices per carrier on the settings view. Null when the database is not configured. */
export async function readCarrierInvoiceCounts(customerId: string): Promise<Map<string, number> | null> {
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === "") return null;
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await carrierInvoiceCounts(
      { query: (text, values) => client.query(text, values === undefined ? undefined : [...values]) },
      customerId,
    );
  } finally {
    await client.end();
  }
}

/**
 * The number of this customer's invoices whose current approval names each carrier.
 * Only an invoice that is approved now counts, through invoice_is_approved() and current_approval().
 * A superseded or older approval is never read. Read-only.
 */
export async function carrierInvoiceCounts(sql: SettingsSql, customerId: string): Promise<Map<string, number>> {
  if (!UUID.test(customerId)) return new Map();
  const result = await sql.query<{ party_id: string; invoices: number }>(
    `SELECT approved.party_id, COUNT(*)::int AS invoices
     FROM (
       SELECT current_approval(i.customer_id, i.id)->>'party_id' AS party_id
       FROM "Invoice" i
       WHERE i.customer_id = $1::uuid
         AND invoice_is_approved(i.customer_id, i.id) IS TRUE
     ) approved
     WHERE approved.party_id IS NOT NULL AND approved.party_id <> ''
     GROUP BY approved.party_id`,
    [customerId],
  );
  return new Map(result.rows.map((row) => [row.party_id, Number(row.invoices)]));
}

/** The settings form's save. A carrier that is new in this save must have a name. */
export async function saveCustomerSettings(input: {
  customerId: string;
  yaml: string;
  actor: string;
  termChange?: TermChange | null;
  opened?: readonly OpenedContract[];
}): Promise<SettingsWrite> {
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === "") return { ok: false, problems: [NOT_CONFIGURED] };
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await insertSettingsVersion(
      {
        query: (text, values) => client.query(text, values === undefined ? undefined : [...values]),
      },
      { ...input, requireNewCarrierNames: true },
    );
  } finally {
    await client.end();
  }
}

/** Insert the next settings version and one settings_saved audit row. The payload is the version number only. */
export async function insertSettingsVersion(
  sql: SettingsSql,
  input: {
    customerId: string;
    yaml: string;
    actor: string;
    termChange?: TermChange | null;
    opened?: readonly OpenedContract[];
    /**
     * Refuse a carrier that is not listed in the latest stored version and has no name.
     * Carriers already listed may stay without a name, so older versions save unchanged.
     */
    requireNewCarrierNames?: boolean;
  },
): Promise<SettingsWrite> {
  if (!UUID.test(input.customerId)) {
    return { ok: false, problems: [{ path: "customer", message: "is not a customer" }] };
  }
  try {
    await sql.query("BEGIN");
    const locked = await sql.query<{ config_id: string }>(
      `SELECT config_id FROM "Customer" WHERE id = $1::uuid FOR UPDATE`,
      [input.customerId],
    );
    const configId = locked.rows[0]?.config_id;
    if (configId === undefined) {
      await sql.query("ROLLBACK");
      return { ok: false, problems: [{ path: "customer", message: "was not found" }] };
    }

    let config: CustomerConfig;
    try {
      config = parseCustomerConfig(input.yaml, "settings");
    } catch (error) {
      if (error instanceof CustomerConfigError) {
        await sql.query("ROLLBACK");
        return { ok: false, problems: [...error.problems] };
      }
      throw error;
    }
    if (config.id !== configId) {
      await sql.query("ROLLBACK");
      return { ok: false, problems: [{ path: "id", message: `must be ${configId}` }] };
    }
    const previous = await latestConfig(sql, input.customerId);
    if (realDocumentsLine(input.yaml) === undefined && previous !== null) {
      config = { ...config, accepts_real_documents: previous.accepts_real_documents };
    }
    if (input.requireNewCarrierNames === true) {
      const unnamed = unnamedNewCarriers(config, previous);
      if (unnamed.length > 0) {
        await sql.query("ROLLBACK");
        return { ok: false, problems: unnamed.map((id) => ({ path: `party_names.${id}`, message: CARRIER_NAME_REQUIRED })) };
      }
    }

    return await commitConfig(sql, input.customerId, config, input.actor, input.termChange ?? null, input.opened);
  } catch (error) {
    await sql.query("ROLLBACK");
    throw error;
  }
}

/** New settings version that only changes whether real PDFs are accepted. */
export async function setAcceptsRealDocuments(input: {
  customerId: string;
  accepts: boolean;
  actor: string;
}): Promise<SettingsWrite> {
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === "") return { ok: false, problems: [NOT_CONFIGURED] };
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await insertRealDocumentsFlag(
      { query: (text, values) => client.query(text, values === undefined ? undefined : [...values]) },
      input,
    );
  } finally {
    await client.end();
  }
}

export async function insertRealDocumentsFlag(
  sql: SettingsSql,
  input: { customerId: string; accepts: boolean; actor: string },
): Promise<SettingsWrite> {
  if (!UUID.test(input.customerId)) {
    return { ok: false, problems: [{ path: "customer", message: "is not a customer" }] };
  }
  try {
    await sql.query("BEGIN");
    const locked = await sql.query<{ config_id: string }>(
      `SELECT config_id FROM "Customer" WHERE id = $1::uuid FOR UPDATE`,
      [input.customerId],
    );
    if (locked.rows[0]?.config_id === undefined) {
      await sql.query("ROLLBACK");
      return { ok: false, problems: [{ path: "customer", message: "was not found" }] };
    }
    const current = await latestVersion(sql, input.customerId);
    if (current === null) {
      await sql.query("ROLLBACK");
      return { ok: false, problems: [{ path: "accepts_real_documents", message: "save settings first" }] };
    }
    if (current.config.accepts_real_documents === input.accepts) {
      await sql.query("COMMIT");
      return { ok: true, version: current.version };
    }
    return await commitConfig(
      sql,
      input.customerId,
      { ...current.config, accepts_real_documents: input.accepts },
      input.actor,
      null,
    );
  } catch (error) {
    await sql.query("ROLLBACK");
    throw error;
  }
}

async function commitConfig(
  sql: SettingsSql,
  customerId: string,
  config: CustomerConfig,
  actor: string,
  change: TermChange | null,
  opened?: readonly OpenedContract[],
): Promise<SettingsWrite> {
  if ((config.contract_terms?.length ?? 0) > 0 && config.store_contract_terms !== true) {
    await sql.query("ROLLBACK");
    return { ok: false, problems: [{ path: "store_contract_terms", message: "Contract terms are stored only with consent." }] };
  }
  await syncBillers(sql, customerId, config);
  let stored: CustomerConfig;
  try {
    const recorded = await recordContractChange(sql, customerId, config, actor, change, opened);
    if (recorded.problems.length > 0) {
      await sql.query("ROLLBACK");
      return { ok: false, problems: recorded.problems };
    }
    stored = recorded.config;
  } catch (error) {
    await sql.query("ROLLBACK");
    return { ok: false, problems: [contractWriteProblem(error)] };
  }
  const current = await sql.query<{ version: number }>(
    `SELECT COALESCE(MAX(version), 0)::int AS version
     FROM "CustomerConfigVersion"
     WHERE customer_id = $1::uuid`,
    [customerId],
  );
  const version = (current.rows[0]?.version ?? 0) + 1;
  await sql.query(
    `INSERT INTO "CustomerConfigVersion" (customer_id, version, config, created_by)
     VALUES ($1::uuid, $2::int, $3::jsonb, $4)`,
    [customerId, version, JSON.stringify(stored), actor],
  );
  await sql.query(
    `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
     VALUES ($1::uuid, $2, 'settings_saved', $3::jsonb)`,
    [customerId, actor, JSON.stringify({ version })],
  );
  await sql.query("COMMIT");
  return { ok: true, version };
}

/** Ids listed in `config` but not in `previous` that have no name. With no previous version, every id is new. */
export function unnamedNewCarriers(config: CustomerConfig, previous: CustomerConfig | null): string[] {
  const before = new Set(previous === null ? [] : listedIds(previous));
  return [...new Set(listedIds(config))].filter((id) => !before.has(id) && (config.party_names?.[id] ?? "") === "");
}

function listedIds(config: CustomerConfig): string[] {
  return [
    ...(config.authorization?.covers ?? []),
    ...config.billing_parties.pursue,
    ...config.billing_parties.do_not_pursue,
    ...(config.audit_parties ?? []),
  ];
}

async function latestConfig(sql: SettingsSql, customerId: string): Promise<CustomerConfig | null> {
  return (await latestVersion(sql, customerId))?.config ?? null;
}

async function latestVersion(
  sql: SettingsSql,
  customerId: string,
): Promise<{ version: number; config: CustomerConfig } | null> {
  const result = await sql.query<{ version: number; config: unknown }>(
    `SELECT version, config FROM "CustomerConfigVersion"
     WHERE customer_id = $1::uuid
     ORDER BY version DESC
     LIMIT 1`,
    [customerId],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  const parsed = customerConfigSchema.safeParse(row.config);
  if (!parsed.success) return null;
  return { version: row.version, config: parsed.data };
}

/** Undefined when the YAML leaves the switch alone. */
function realDocumentsLine(yaml: string): boolean | undefined {
  for (const line of yaml.split("\n")) {
    if (line.startsWith(" ") || line.startsWith("\t") || line.trim().startsWith("#")) continue;
    const match = /^accepts_real_documents\s*:\s*(true|false)(?:\s+#.*)?\s*$/.exec(line.trim());
    if (match?.[1] === "true") return true;
    if (match?.[1] === "false") return false;
  }
  return undefined;
}

/** "0.25" is 25%. The fee stays a decimal string; this is display only. */
export function feePercent(fee: string): string {
  if (/^1(?:\.0+)?$/.test(fee)) return "100%";
  const fraction = fee.split(".")[1] ?? "";
  const padded = `${fraction}00`;
  const head = padded.slice(0, 2);
  const tail = padded.slice(2).replace(/0+$/, "");
  const whole = head.replace(/^0+/, "") || "0";
  return tail === "" ? `${whole}%` : `${whole}.${tail}%`;
}


export function settingsFacts(config: CustomerConfig): { label: string; value: string }[] {
  const terms = config.contract_terms?.length ?? 0;
  const termLabel = terms === 1 ? "1 contract term" : `${terms} contract terms`;
  return [
    { label: "Fee", value: feePercent(config.fee_pct) },
    {
      label: "Authorization",
      value:
        config.authorization === null
          ? NO_AUTHORIZATION
          : `signed ${config.authorization.signed_on}, valid until ${config.authorization.valid_until}`,
    },
    { label: "Pursue", value: partyList(config.billing_parties.pursue) },
    ...((config.audit_parties?.length ?? 0) > 0 ? [{ label: "Check only", value: partyList(config.audit_parties ?? []) }] : []),
    { label: "Do not pursue", value: partyList(config.billing_parties.do_not_pursue) },
    { label: "Contract terms", value: termLabel },
    { label: "Lookback", value: config.lookback_from },
  ];
}

export function formatSavedAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const formatted = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
  return `${formatted} ET`;
}

function partyList(ids: readonly string[]): string {
  return ids.length === 0 ? "none" : ids.join(", ");
}
