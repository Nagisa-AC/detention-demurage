import type { Client } from "pg";
import { isPortalCustomer, type PortalAccount } from "./customer";
import { buildContainerRecord, containerOf, type ContainerFactRow, type ContainerFindingRow, type ContainerLineRow, type ContainerRecord } from "./containers";
import type { OverviewInvoiceRow, OverviewMoney } from "./overview";
import { isInvoiceId, portalClient, type PortalInvoiceFinding } from "./query";
import { buildWorkspace, openMoneyOf, type InvoiceOpenMoney, type PortalWorkspace, type WorkspaceInvoice, type WorkspaceInvoiceRow } from "./workspace";

/**
 * The reads behind the portal's Overview, Invoices, invoice page and search. Each runs the portal's
 * existing database functions, unchanged, in one REPEATABLE READ, read-only transaction as dd_portal, so
 * the invoice list and the money beside it come from the same snapshot. Every call passes the verified
 * sub, and the database resolves the customer from it again. Only results leave this module.
 *
 * The SQL repeats the column lists in query.ts instead of sharing them: query.ts is being changed by
 * another pull request, so this file leaves it alone.
 */

const INVOICES = `SELECT i.invoice_id::text AS invoice_id, i.invoice_number, i.received_on::text AS received_on, i.currency, i.status,
  i.recovered, i.approved IS TRUE AS approved, i.invoice_date::text AS invoice_date, i.from_name, i.from_kind, i.container,
  i.billed::text AS billed, i.charged_from::text AS charged_from, i.charged_to::text AS charged_to, i.aside_reason`;
const OVERVIEW = `SELECT invoice_id::text AS invoice_id, currency, received_on::text AS received_on, status, stage, biller_kind,
  billed::text AS billed, review_revision, total_due, lines, findings FROM portal_overview($1)`;
const LINES = `SELECT invoice_id::text AS invoice_id, line_id, container, charge, charged_from::text AS charged_from,
  charged_to::text AS charged_to, amount::text AS amount, currency FROM portal_container_lines($1)`;

/** The Overview, the invoice list and search. `containers` also reads what the Containers list needs. */
export async function loadPortalWorkspace(account: PortalAccount, parts: { containers: boolean }): Promise<PortalWorkspace> {
  return inSnapshot(account, async (client, sub) => {
    const invoices = (
      await client.query<WorkspaceInvoiceRow>(
        `${INVOICES}, i.invoice_id IN (SELECT n.invoice_id FROM portal_invoices_needing_contract($1) n) AS needs_contract FROM portal_invoices($1) i`,
        [sub],
      )
    ).rows;
    const overview = (await client.query<OverviewInvoiceRow>(OVERVIEW, [sub])).rows;
    const realized = (await client.query<OverviewMoney>(`SELECT currency, recovered::text AS amount FROM portal_money_totals($1)`, [sub])).rows;
    const lines = (await client.query<ContainerLineRow>(LINES, [sub])).rows;
    const facts = parts.containers ? await readFacts(client, sub) : null;
    const findings = parts.containers ? await readFindings(client, sub) : null;
    return buildWorkspace({ invoices, overview, realized, lines, facts, findings });
  });
}

async function readFacts(client: Client, sub: string): Promise<ContainerFactRow[]> {
  return (await client.query<ContainerFactRow>(`SELECT invoice_id::text AS invoice_id, fact, value FROM portal_container_facts($1)`, [sub])).rows;
}

async function readFindings(client: Client, sub: string): Promise<ContainerFindingRow[]> {
  return (
    await client.query<ContainerFindingRow>(
      `SELECT invoice_id::text AS invoice_id, finding_status_id::text AS finding_status_id, title, rule, rule_version, reason,
              status, amount::text AS amount, amount_note, currency, recovered, line_ids, invoice_wide IS TRUE AS invoice_wide
       FROM portal_container_findings($1)`,
      [sub],
    )
  ).rows;
}

export type PortalContainerPage = { record: ContainerRecord; invoices: WorkspaceInvoice[] };

/**
 * One container's record and the invoice rows beside it, from the same snapshot, so a status or an amount
 * on the record can never disagree with the row for the same invoice. Null when the number does not parse
 * or is on none of this customer's approved invoices.
 */
export async function loadPortalContainerPage(account: PortalAccount, requested: string): Promise<PortalContainerPage | null> {
  const container = containerOf(requested);
  if (container === null || requested.length > 20) return null;
  return inSnapshot(account, async (client, sub) => {
    const invoices = (
      await client.query<WorkspaceInvoiceRow>(
        `${INVOICES}, i.invoice_id IN (SELECT n.invoice_id FROM portal_invoices_needing_contract($1) n) AS needs_contract FROM portal_invoices($1) i`,
        [sub],
      )
    ).rows;
    const overview = (await client.query<OverviewInvoiceRow>(OVERVIEW, [sub])).rows;
    const lines = (await client.query<ContainerLineRow>(LINES, [sub])).rows;
    const facts = await readFacts(client, sub);
    const findings = await readFindings(client, sub);
    const record = buildContainerRecord({ lines, facts, findings, invoices, overview }, container);
    if (record === null) return null;
    const ids = new Set(record.invoices.map((invoice) => invoice.id));
    const rows = buildWorkspace({ invoices, overview, realized: [], lines, facts: null, findings: null }).invoices;
    return { record, invoices: rows.filter((invoice) => ids.has(invoice.invoice_id)) };
  });
}

export type PortalInvoicePage = { invoice: WorkspaceInvoice; findings: PortalInvoiceFinding[]; money: InvoiceOpenMoney };

/** One invoice with its findings and its own open money. Null when the id is not one of this customer's invoices. */
export async function loadPortalInvoicePage(account: PortalAccount, invoiceId: string): Promise<PortalInvoicePage | null> {
  if (!isInvoiceId(invoiceId)) return null;
  return inSnapshot(account, async (client, sub) => {
    const found = await client.query<WorkspaceInvoiceRow>(
      `${INVOICES}, i.invoice_id IN (SELECT n.invoice_id FROM portal_invoices_needing_contract($1, $2::uuid) n) AS needs_contract
       FROM portal_invoices($1, $2::uuid) i`,
      [sub, invoiceId],
    );
    const row = found.rows.length === 1 ? found.rows[0] : undefined;
    if (row === undefined || row.invoice_id !== invoiceId.toLowerCase()) return null;
    const findings = (
      await client.query<PortalInvoiceFinding>(
        `SELECT title, rule, rule_version, reason, page, status, amount::text AS amount, amount_note, currency, recovered
         FROM portal_invoice_findings($1, $2::uuid)`,
        [sub, invoiceId],
      )
    ).rows;
    const overview = (await client.query<OverviewInvoiceRow>(OVERVIEW, [sub])).rows;
    const lines = (await client.query<ContainerLineRow>(LINES, [sub])).rows;
    // The container link needs every invoice's placement; the page itself shows this invoice only.
    const all = (await client.query<WorkspaceInvoiceRow>(`${INVOICES}, false AS needs_contract FROM portal_invoices($1) i`, [sub])).rows;
    const placed = buildWorkspace({ invoices: all, overview, realized: [], lines, facts: null, findings: null }).invoices.find(
      (item) => item.invoice_id === row.invoice_id,
    );
    const money = openMoneyOf(row, overview.find((item) => item.invoice_id === row.invoice_id));
    return { invoice: { ...row, may_not_owe: money.mayNotOwe, container_key: placed?.container_key ?? null }, findings, money };
  });
}

async function inSnapshot<T>(account: PortalAccount, run: (client: Client, sub: string) => Promise<T>): Promise<T> {
  const sub = account.sub;
  if (typeof sub !== "string" || sub.trim() === "" || sub.length > 256) throw new Error("The portal session has no sub.");
  if (!isPortalCustomer(account.customer)) throw new Error("The customer comes from the verified portal session.");
  const client = portalClient();
  await client.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SELECT set_config('app.customer_id', $1, true)", [account.customer.customerId]);
    const result = await run(client, sub);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}
