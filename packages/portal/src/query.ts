import { Client } from "pg";
import { isPortalCustomer, resolvePortalCustomer, type PortalAccount, type PortalCustomer } from "./customer";
import {
  buildContainerList,
  buildContainerRecord,
  type ContainerFactRow,
  type ContainerFindingRow,
  type ContainerInputs,
  type ContainerInvoiceRow,
  type ContainerLineRow,
  type ContainerList,
  type ContainerRecord,
} from "./containers";
import {
  isMaterialSha,
  isPackageId,
  parsePackageDetail,
  parsePackageList,
  type DisputeAttachmentCopy,
  type PortalDisputes,
} from "./disputes";
import { buildOverview, type OverviewInvoiceRow, type OverviewMoney, type PortalOverview } from "./overview";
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

/** An amount as the database wrote it: a two-decimal string, never a float. */
export type PortalMoney = { currency: string; amount: string };

/** One invoice from portal_invoices. Values read from the invoice are null until it is approved. */
export type PortalInvoiceSummary = {
  invoice_id: string;
  invoice_number: string;
  received_on: string;
  currency: string;
  status: string;
  recovered: PortalMoney[];
  approved: boolean;
  invoice_date: string | null;
  from_name: string | null;
  from_kind: string | null;
  container: string | null;
  billed: string | null;
  charged_from: string | null;
  charged_to: string | null;
  /** The reason staff recorded while the invoice is set aside (status Not audited). Null otherwise. */
  aside_reason: string | null;
  /**
   * True only when the status is Checked and the invoice would be No issues found but for R3 notes saying no
   * contract covers its free time (portal_invoices_needing_contract). The status itself never changes.
   */
  needs_contract: boolean;
};

/** One finding from portal_invoice_findings. amount is null when amount_note says why. */
export type PortalInvoiceFinding = {
  title: string;
  rule: string;
  rule_version: number;
  reason: string;
  page: number | null;
  status: string;
  amount: string | null;
  amount_note: "being_reviewed" | "to_be_confirmed" | null;
  currency: string | null;
  recovered: PortalMoney[];
};

export type PortalTotals = { currency: string; recovered: string };

/** Money statuses for the signed-in account. Every call passes the verified sub, and the database checks it again. */
export type PortalMoneyReads = {
  invoices(): Promise<PortalInvoiceSummary[]>;
  /** Null when the id is not one of this customer's invoices. */
  invoice(invoiceId: string): Promise<PortalInvoiceSummary | null>;
  findings(invoiceId: string): Promise<PortalInvoiceFinding[]>;
  totals(): Promise<PortalTotals[]>;
};

const INVOICE_COLUMNS = `invoice_id::text AS invoice_id, invoice_number, received_on::text AS received_on, currency, status,
  recovered, approved IS TRUE AS approved, invoice_date::text AS invoice_date, from_name, from_kind, container,
  billed::text AS billed, charged_from::text AS charged_from, charged_to::text AS charged_to, aside_reason`;

const NEEDS_CONTRACT = `i.invoice_id IN (SELECT n.invoice_id FROM portal_invoices_needing_contract($1) n) AS needs_contract`;
const NEEDS_CONTRACT_ONE = `i.invoice_id IN (SELECT n.invoice_id FROM portal_invoices_needing_contract($1, $2::uuid) n) AS needs_contract`;

const INVOICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for a string shaped like an invoice id. Anything else is never sent to the database. */
export function isInvoiceId(value: string): boolean {
  return INVOICE_ID.test(value);
}

export async function withPortalMoney<T>(account: PortalAccount, run: (reads: PortalMoneyReads) => Promise<T>): Promise<T> {
  const sub = account.sub;
  if (typeof sub !== "string" || sub.trim() === "" || sub.length > 256) throw new Error("The portal session has no sub.");
  return inPortalTransaction(account.customer, async (client) => {
    const reads: PortalMoneyReads = {
      invoices: async () =>
        (await client.query<PortalInvoiceSummary>(`SELECT ${INVOICE_COLUMNS}, ${NEEDS_CONTRACT} FROM portal_invoices($1) i`, [sub])).rows,
      invoice: async (invoiceId) => {
        if (!isInvoiceId(invoiceId)) return null;
        const result = await client.query<PortalInvoiceSummary>(`SELECT ${INVOICE_COLUMNS}, ${NEEDS_CONTRACT_ONE} FROM portal_invoices($1, $2::uuid) i`, [
          sub,
          invoiceId,
        ]);
        return result.rows.length === 1 ? (result.rows[0] ?? null) : null;
      },
      findings: async (invoiceId) => {
        if (!isInvoiceId(invoiceId)) return [];
        return (
          await client.query<PortalInvoiceFinding>(
            `SELECT title, rule, rule_version, reason, page, status, amount::text AS amount, amount_note, currency, recovered
             FROM portal_invoice_findings($1, $2::uuid)`,
            [sub, invoiceId],
          )
        ).rows;
      },
      totals: async () =>
        (
          await client.query<PortalTotals>(
            `SELECT currency, recovered::text AS recovered FROM portal_money_totals($1)`,
            [sub],
          )
        ).rows,
    };
    return run(reads);
  });
}

const OVERVIEW_COLUMNS = `invoice_id::text AS invoice_id, currency, received_on::text AS received_on, status, stage, biller_kind,
  billed::text AS billed, review_revision, total_due, lines, findings`;

/**
 * The Overview for the signed-in account. Every input is read in one REPEATABLE READ, read-only
 * transaction, so a review edit that commits meanwhile cannot mix revisions. The calculation runs here,
 * on the server; only its totals leave this function.
 */
export async function loadPortalOverview(account: PortalAccount): Promise<PortalOverview> {
  const sub = account.sub;
  if (typeof sub !== "string" || sub.trim() === "" || sub.length > 256) throw new Error("The portal session has no sub.");
  return inPortalTransaction(
    account.customer,
    async (client) => {
      const rows = (
        await client.query<OverviewInvoiceRow>(
          `SELECT ${OVERVIEW_COLUMNS} FROM portal_overview($1)`,
          [sub],
        )
      ).rows;
      const realized = (
        await client.query<OverviewMoney>(`SELECT currency, recovered::text AS amount FROM portal_money_totals($1)`, [sub])
      ).rows;
      return buildOverview(rows, realized);
    },
    "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
  );
}

/**
 * Containers for the signed-in account: P03's list, or P04's one container (null when it is not on any
 * of this customer's approved invoices). Every input is read in one REPEATABLE READ, read-only
 * transaction, as for the Overview. The calculation runs here; only its results leave this module.
 */
export async function loadPortalContainers(account: PortalAccount): Promise<ContainerList> {
  return buildContainerList(await readContainerInputs(account));
}

export async function loadPortalContainer(account: PortalAccount, container: string): Promise<ContainerRecord | null> {
  if (container.length > 20) return null;
  return buildContainerRecord(await readContainerInputs(account), container);
}

async function readContainerInputs(account: PortalAccount): Promise<ContainerInputs> {
  const sub = account.sub;
  if (typeof sub !== "string" || sub.trim() === "" || sub.length > 256) throw new Error("The portal session has no sub.");
  return inPortalTransaction(
    account.customer,
    async (client) => ({
      lines: (
        await client.query<ContainerLineRow>(
          `SELECT invoice_id::text AS invoice_id, line_id, container, charge, charged_from::text AS charged_from,
                  charged_to::text AS charged_to, amount::text AS amount, currency
           FROM portal_container_lines($1)`,
          [sub],
        )
      ).rows,
      facts: (
        await client.query<ContainerFactRow>(`SELECT invoice_id::text AS invoice_id, fact, value FROM portal_container_facts($1)`, [sub])
      ).rows,
      findings: (
        await client.query<ContainerFindingRow>(
          `SELECT invoice_id::text AS invoice_id, finding_status_id::text AS finding_status_id, title, rule, rule_version, reason,
                  status, amount::text AS amount, amount_note, currency, recovered, line_ids, invoice_wide IS TRUE AS invoice_wide
           FROM portal_container_findings($1)`,
          [sub],
        )
      ).rows,
      invoices: (
        await client.query<ContainerInvoiceRow>(
          `SELECT invoice_id::text AS invoice_id, invoice_number, status, approved IS TRUE AS approved, from_name FROM portal_invoices($1)`,
          [sub],
        )
      ).rows,
      overview: (await client.query<OverviewInvoiceRow>(`SELECT ${OVERVIEW_COLUMNS} FROM portal_overview($1)`, [sub])).rows,
    }),
    "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
  );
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

/**
 * Dispute packages for the signed-in account (D3a-2). Same dd_portal connection and customer setting as the
 * other portal paths; every call passes the verified sub, and the database resolves the customer and checks
 * that the user is an active approver at that moment. Reads run in a read-only snapshot.
 */
export async function withPortalDisputes<T>(
  account: PortalAccount,
  run: (disputes: PortalDisputes) => Promise<T>,
  mode: "read" | "write" = "read",
): Promise<T> {
  const sub = account.sub;
  if (typeof sub !== "string" || sub.trim() === "" || sub.length > 256) throw new Error("The portal session has no sub.");
  const ids = (packageId: string, sha?: string): void => {
    if (!isPackageId(packageId)) throw new PortalDisputeRefused("That dispute was not found.");
    if (sha !== undefined && !isMaterialSha(sha)) throw new PortalDisputeRefused("This email changed since you opened it. Reload the page.");
  };
  return inPortalTransaction(
    account.customer,
    async (client) => {
      const disputes: PortalDisputes = {
        list: async () => {
          const result = await client.query<{ v: unknown }>(`SELECT portal_dispute_packages($1) AS v`, [sub]);
          return parsePackageList(result.rows[0]?.v);
        },
        get: async (packageId) => {
          if (!isPackageId(packageId)) return null;
          const result = await client.query<{ v: unknown }>(`SELECT portal_dispute_package($1, $2::uuid) AS v`, [sub, packageId]);
          return parsePackageDetail(result.rows[0]?.v);
        },
        attachment: async (packageId, attachmentId) => {
          if (!isPackageId(packageId) || !isPackageId(attachmentId)) return null;
          const result = await client.query<{ copy_key: string; copy_version_id: string; copy_sha256: string; bytes: number; filename: string }>(
            `SELECT copy_key, copy_version_id, copy_sha256, bytes, filename FROM portal_dispute_attachment($1, $2::uuid, $3::uuid)`,
            [sub, packageId, attachmentId],
          );
          const row = result.rows.length === 1 ? result.rows[0] : undefined;
          if (row === undefined) return null;
          const copy: DisputeAttachmentCopy = { key: row.copy_key, versionId: row.copy_version_id, sha256: row.copy_sha256, bytes: row.bytes, filename: row.filename };
          return copy;
        },
        approve: async (packageId, sha, confirmed, lateAcknowledged) => {
          ids(packageId, sha);
          await action(client, `SELECT portal_approve_dispute_package($1, $2::uuid, $3, $4, $5)`, [sub, packageId, sha, confirmed, lateAcknowledged]);
        },
        requestChanges: async (packageId, sha, note) => {
          ids(packageId, sha);
          await action(client, `SELECT portal_request_dispute_changes($1, $2::uuid, $3, $4)`, [sub, packageId, sha, note]);
        },
        decline: async (packageId, sha, reason) => {
          ids(packageId, sha);
          await action(client, `SELECT portal_decline_dispute_package($1, $2::uuid, $3, $4)`, [sub, packageId, sha, reason]);
        },
        withdraw: async (packageId, sha) => {
          ids(packageId, sha);
          await action(client, `SELECT portal_withdraw_dispute_approval($1, $2::uuid, $3)`, [sub, packageId, sha]);
        },
      };
      return run(disputes);
    },
    mode === "read" ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN",
  );
}

/** A refusal the customer may read: the database's own short sentence (P0001) or "not found" (42501). */
export class PortalDisputeRefused extends Error {}

async function action(client: Client, text: string, values: unknown[]): Promise<void> {
  try {
    await client.query(text, values);
  } catch (error) {
    const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
    if (code === "42501") throw new PortalDisputeRefused("That dispute was not found.");
    if (code === "P0001" && error instanceof Error && error.message.length <= 300) throw new PortalDisputeRefused(error.message);
    throw error;
  }
}

async function inPortalTransaction<T>(
  customer: PortalCustomer,
  run: (client: Client) => Promise<T>,
  begin: "BEGIN" | "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" = "BEGIN",
): Promise<T> {
  if (!isPortalCustomer(customer)) throw new Error("The customer comes from the verified portal session.");
  const client = portalClient();
  await client.connect();
  try {
    await client.query(begin);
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

export function portalClient(): Client {
  const url = process.env.PORTAL_DATABASE_URL;
  if (url === undefined || url === "") throw new Error("PORTAL_DATABASE_URL is not set.");
  return new Client({ connectionString: url });
}
