import { Client } from "pg";
import { isPortalCustomer, resolvePortalCustomer, type PortalAccount, type PortalCustomer } from "./customer";
import { verifyPortalIdToken } from "./verify";

export type PortalInvoice = {
  invoice_number: string;
  invoice_date: string | null;
  currency: string;
  status: string;
  disputable: string | null;
};

export type PortalFinding = {
  invoice_number: string;
  title: string;
  plain_text: string;
  currency: string;
};

export type PortalReport = {
  report_number: string;
  issued_on: string;
  total_amount: string;
  currency: string;
  storage_key: string;
  csv_key: string;
};

export type PortalProfile = { display_name: string };

export type PortalUploadRow = {
  upload_id: string;
  file_name: string;
  received_at: string;
  status: string;
  reason: string | null;
  /** True while the upload is queued and no worker holds it: the customer may still remove it. */
  removable: boolean;
};

/** removed: the upload is removed (now, or already). started: a worker has claimed or finished it. */
export type PortalUploadRemoval = "removed" | "started";

/** The upload reasons the portal records. The same codes staff intake writes on upload_rejected. */
export type PortalUploadRefusal = "missing" | "too_large" | "malformed" | "not_synthetic";

/**
 * Upload reads and writes for the signed-in customer. Every call passes the verified sub, and the
 * database resolves the customer from it again with portal_customer_id. dd_portal cannot write a table.
 */
export type PortalUploads = {
  /** False unless the customer's latest settings turned real documents on. */
  accepts(): Promise<boolean>;
  confirm(input: { uploadId: string; byteSize: number; fileName: string }): Promise<void>;
  reject(reason: PortalUploadRefusal): Promise<void>;
  /** Through portal_remove_upload. Another customer's upload, or an unknown id, throws (SQLSTATE 42501). */
  remove(uploadId: string): Promise<PortalUploadRemoval>;
  list(): Promise<PortalUploadRow[]>;
};

export type PortalViews = {
  invoices(): Promise<PortalInvoice[]>;
  findings(): Promise<PortalFinding[]>;
  reports(): Promise<PortalReport[]>;
  /** One report by its number, from the same view as reports(). Null when the customer can't see it. */
  report(reportNumber: string): Promise<PortalReport | null>;
  profile(): Promise<PortalProfile | null>;
};

/**
 * The only application path that connects as dd_portal.
 * The customer id is the one resolved from the Cognito sub. It is set for this transaction only.
 */
export async function withPortalQuery<T>(customer: PortalCustomer, run: (views: PortalViews) => Promise<T>): Promise<T> {
  return inPortalTransaction(customer, async (client) => {
    const views: PortalViews = {
      invoices: async () =>
        (
          await client.query<PortalInvoice>(
            `SELECT invoice_number, invoice_date::text AS invoice_date, currency, status,
                    disputable::text AS disputable
             FROM portal_invoice ORDER BY invoice_number`,
          )
        ).rows,
      findings: async () =>
        (
          await client.query<PortalFinding>(
            `SELECT invoice_number, title, plain_text, currency
             FROM portal_finding ORDER BY invoice_number, plain_text`,
          )
        ).rows,
      reports: async () =>
        (
          await client.query<PortalReport>(
            `SELECT report_number, issued_on::text AS issued_on, total_amount::text AS total_amount,
                    currency, storage_key, csv_key
             FROM portal_report ORDER BY report_number`,
          )
        ).rows,
      report: async (reportNumber) => {
        const result = await client.query<PortalReport>(
          `SELECT report_number, issued_on::text AS issued_on, total_amount::text AS total_amount,
                  currency, storage_key, csv_key
           FROM portal_report WHERE report_number = $1`,
          [reportNumber],
        );
        return result.rows.length === 1 ? (result.rows[0] ?? null) : null;
      },
      profile: async () => {
        const result = await client.query<PortalProfile>(`SELECT display_name FROM portal_profile`);
        return result.rows[0] ?? null;
      },
    };
    return run(views);
  });
}

/** Uploads for the signed-in account. Same dd_portal connection and customer setting as withPortalQuery. */
export async function withPortalUploads<T>(account: PortalAccount, run: (uploads: PortalUploads) => Promise<T>): Promise<T> {
  const sub = account.sub;
  if (typeof sub !== "string" || sub.trim() === "" || sub.length > 256) throw new Error("The portal session has no sub.");
  return inPortalTransaction(account.customer, async (client) => {
    const uploads: PortalUploads = {
      accepts: async () => {
        const result = await client.query<{ accepts: boolean | null }>(`SELECT portal_accepts_uploads($1) AS accepts`, [sub]);
        return result.rows[0]?.accepts === true;
      },
      confirm: async (input) => {
        await client.query(`SELECT portal_confirm_upload($1, $2::uuid, $3::integer, $4)`, [
          sub,
          input.uploadId,
          input.byteSize,
          input.fileName,
        ]);
      },
      reject: async (reason) => {
        await client.query(`SELECT portal_reject_upload($1, $2)`, [sub, reason]);
      },
      remove: async (uploadId) => {
        const result = await client.query<{ outcome: string | null }>(`SELECT portal_remove_upload($1, $2::uuid) AS outcome`, [sub, uploadId]);
        const outcome = result.rows[0]?.outcome;
        if (outcome === "removed" || outcome === "started") return outcome;
        throw new Error("The remove returned no outcome.");
      },
      list: async () =>
        (
          await client.query<PortalUploadRow>(
            `SELECT upload_id::text AS upload_id, file_name, received_at::text AS received_at, status, reason,
                    removable IS TRUE AS removable
             FROM portal_upload ORDER BY received_at DESC, upload_id DESC`,
          )
        ).rows,
    };
    return run(uploads);
  });
}

async function inPortalTransaction<T>(customer: PortalCustomer, run: (client: Client) => Promise<T>): Promise<T> {
  if (!isPortalCustomer(customer)) throw new Error("The customer comes from the verified portal session.");
  const client = portalClient();
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.customer_id', $1, true)", [customer.customerId]);
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

/** Sub to customer id. A database error refuses sign-in. Nothing about the customer is logged. */
export async function lookupPortalCustomer(sub: string): Promise<string | null> {
  if (sub.trim() === "" || sub.length > 256) return null;
  let client: Client | null = null;
  try {
    client = portalClient();
    await client.connect();
    const result = await client.query<{ portal_customer_id: string | null }>(
      `SELECT portal_customer_id($1)::text AS portal_customer_id`,
      [sub],
    );
    const customerId = result.rows[0]?.portal_customer_id ?? null;
    if (customerId === null || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(customerId)) {
      return null;
    }
    return customerId;
  } catch {
    return null;
  } finally {
    await client?.end().catch(() => undefined);
  }
}

/** Production entry. The token is the portal ID token from the session cookie. */
export async function resolvePortalRequest(token: string | null): Promise<PortalAccount | null> {
  return resolvePortalCustomer(token, {
    verify: verifyPortalIdToken,
    lookup: lookupPortalCustomer,
  });
}

function portalClient(): Client {
  const url = process.env.PORTAL_DATABASE_URL;
  if (url === undefined || url === "") throw new Error("PORTAL_DATABASE_URL is not set.");
  return new Client({ connectionString: url });
}
