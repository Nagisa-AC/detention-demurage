import {
  ContractPlanError,
  planAmendment,
  planCorrection,
  sameTerms,
  termsFromWindow,
  type ContractCatalog,
  type ContractSourceKind,
  type ContractTermView,
  type ContractVersionView,
  type CustomerConfig,
} from "dd-core";
import type { SettingsProblem, SettingsSql } from "./settings";

export const IMPORT_NOTE = "carried over from settings; not re-checked against the contract document.";
export const SAVE_NOTE = "saved from settings.";
export const STALE_TERMS = "These terms changed since you opened the page; reload";

export type TermChange = "amendment" | "correction";

export type OpenedContract = { partyId: string; reference: string; versionId: string };

export type ContractImport = { versions: number; skippedParties: string[]; drifted: boolean };

type VersionRow = {
  id: string;
  contract_id: string;
  party_id: string;
  reference: string;
  source_kind: string;
  version_number: number;
  effective_from: string;
  effective_to: string | null;
  superseded_by: string | null;
};

type TermRow = {
  version_id: string;
  term_type: string;
  charge: string;
  free_days: number | null;
  day_basis: string | null;
  counts_weekends_holidays: boolean | null;
  from_day: number | null;
  to_day: number | null;
  per_day: string | null;
  currency: string | null;
  status: string;
  source_section: string;
  source_page: number | null;
};

type Window = NonNullable<CustomerConfig["contract_terms"]>[number];

/** Every stored version, including superseded ones. R3 ignores the superseded rows. */
export async function loadContractCatalog(sql: SettingsSql, customerId: string): Promise<ContractCatalog> {
  const versions = await sql.query<VersionRow>(
    `SELECT v.id, v.contract_id, b.party_id, c.reference, c.source_kind, v.version_number,
            v.effective_from::text AS effective_from, v.effective_to::text AS effective_to, v.superseded_by
     FROM "ContractVersion" v
     JOIN "Contract" c ON c.id = v.contract_id AND c.customer_id = v.customer_id
     JOIN "Biller" b ON b.id = c.biller_id AND b.customer_id = c.customer_id
     WHERE v.customer_id = $1::uuid
     ORDER BY v.version_number`,
    [customerId],
  );
  if (versions.rows.length === 0) return [];
  const terms = await sql.query<TermRow>(
    `SELECT version_id, term_type, charge, free_days, day_basis, counts_weekends_holidays,
            from_day, to_day, per_day::text AS per_day, currency, status, source_section, source_page
     FROM "ContractTerm"
     WHERE customer_id = $1::uuid`,
    [customerId],
  );
  const byVersion = new Map<string, ContractTermView[]>();
  for (const row of terms.rows) {
    const view = termView(row);
    if (view === null) continue;
    const list = byVersion.get(row.version_id) ?? [];
    list.push(view);
    byVersion.set(row.version_id, list);
  }
  return versions.rows.map((row) => versionView(row, byVersion.get(row.id) ?? []));
}

/**
 * Record a settings save as a new contract version when the terms changed.
 * A correction keeps the stored dates and returns the config rewritten to those dates.
 */
export async function recordContractChange(
  sql: SettingsSql,
  customerId: string,
  config: CustomerConfig,
  actor: string,
  change: TermChange | null,
  opened?: readonly OpenedContract[],
): Promise<{ config: CustomerConfig; problems: SettingsProblem[] }> {
  const terms = config.contract_terms ?? [];
  if (terms.length === 0) return { config, problems: [] };
  if (config.store_contract_terms !== true) {
    return { config, problems: [{ path: "store_contract_terms", message: "Contract terms are stored only with consent." }] };
  }
  const groups = groupWindows(terms);
  const rewritten = terms.map((term) => ({ ...term }));
  for (const windows of groups.values()) {
    if (windows.length !== 1) {
      return {
        config,
        problems: [{ path: "contract_terms", message: "one save records one window for a contract" }],
      };
    }
    const window = windows[0];
    if (window === undefined) continue;
    const listed = opened?.find((item) => item.partyId === window.billing_party && item.reference === window.service_contract);
    const openedVersionId = opened === undefined ? undefined : (listed?.versionId ?? "");
    const saved = await saveWindow(sql, customerId, window, actor, change, openedVersionId);
    if (saved.problem !== undefined) return { config, problems: [saved.problem] };
    if (saved.dates !== undefined) {
      const index = terms.indexOf(window);
      const target = rewritten[index];
      if (target !== undefined) {
        target.valid_from = saved.dates.from;
        if (saved.dates.to === null) delete target.valid_to;
        else target.valid_to = saved.dates.to;
      }
    }
  }
  return { config: { ...config, contract_terms: rewritten }, problems: [] };
}

/**
 * Copy settings into versions. A window already carried over is left alone, so a second
 * run adds nothing and a run that stopped halfway continues. confirmedBy is the person
 * who saved the settings version these terms came from.
 */
export async function importCustomerContracts(
  sql: SettingsSql,
  customerId: string,
  config: CustomerConfig,
  confirmedBy: string,
): Promise<ContractImport> {
  if (config.store_contract_terms !== true || (config.contract_terms ?? []).length === 0) {
    return { versions: 0, skippedParties: [], drifted: false };
  }
  const skippedParties: string[] = [];
  let versions = 0;
  for (const windows of groupWindows(config.contract_terms ?? []).values()) {
    const ordered = [...windows].sort((left, right) => left.valid_from.localeCompare(right.valid_from));
    const first = ordered[0];
    if (first === undefined) continue;
    const billerId = await billerIdFor(sql, customerId, first.billing_party);
    if (billerId === null) {
      if (!skippedParties.includes(first.billing_party)) skippedParties.push(first.billing_party);
      continue;
    }
    const contractId = await ensureContract(sql, customerId, first);
    for (const window of ordered) {
      const present = await sql.query<{ id: string }>(
        `SELECT id FROM "ContractVersion"
         WHERE customer_id = $1::uuid AND contract_id = $2::uuid AND note = $3 AND effective_from = $4::date
         LIMIT 1`,
        [customerId, contractId, IMPORT_NOTE, window.valid_from],
      );
      if (present.rows.length > 0) continue;
      const next = await nextNumber(sql, customerId, contractId);
      await insertVersion(sql, customerId, contractId, next, window, confirmedBy, IMPORT_NOTE);
      versions += 1;
    }
  }
  return { versions, skippedParties, drifted: await importedTermsDiffer(sql, customerId, config) };
}

function groupWindows(terms: Window[]): Map<string, Window[]> {
  const groups = new Map<string, Window[]>();
  for (const term of terms) {
    const key = `${term.billing_party}\u0000${term.service_contract}`;
    const list = groups.get(key) ?? [];
    list.push(term);
    groups.set(key, list);
  }
  return groups;
}

async function saveWindow(
  sql: SettingsSql,
  customerId: string,
  window: Window,
  actor: string,
  change: TermChange | null,
  openedVersionId: string | undefined,
): Promise<{ problem?: SettingsProblem; dates?: { from: string; to: string | null } }> {
  let contractId = await contractIdFor(sql, customerId, window);
  if (contractId === null) {
    if (openedVersionId !== undefined && openedVersionId !== "") {
      return { problem: { path: "contract_terms", message: STALE_TERMS } };
    }
    contractId = await ensureContract(sql, customerId, window);
  }
  // Contract is append-only, so the app role cannot SELECT it FOR UPDATE.
  // The live version rows are the ones an amendment or correction changes, and that role can lock them.
  await sql.query(
    `SELECT id FROM "ContractVersion"
     WHERE customer_id = $1::uuid AND contract_id = $2::uuid AND superseded_by IS NULL
     ORDER BY version_number
     FOR UPDATE`,
    [customerId, contractId],
  );
  const current = await liveVersion(sql, customerId, contractId);
  const expected = openedVersionId === undefined ? (current?.id ?? "") : openedVersionId;
  if ((current?.id ?? "") !== expected) return { problem: { path: "contract_terms", message: STALE_TERMS } };
  if (current === null) {
    await insertVersion(sql, customerId, contractId, 1, window, actor, SAVE_NOTE);
    return {};
  }
  const same = sameTerms(current.terms, termsFromWindow(window));
  const sameDates = current.effectiveFrom === window.valid_from && (current.effectiveTo ?? "") === (window.valid_to ?? "");
  if (same && sameDates) return {};
  if (change === null) {
    return { problem: { path: "contract_terms", message: "Choose whether the terms changed on a date or this fixes a mistake." } };
  }
  if (change === "correction") {
    planCorrection({ supersededBy: current.supersededBy });
    const next = await nextNumber(sql, customerId, contractId);
    const corrected: Window = { ...window, valid_from: current.effectiveFrom };
    if (current.effectiveTo === null) delete corrected.valid_to;
    else corrected.valid_to = current.effectiveTo;
    const versionId = await insertVersion(sql, customerId, contractId, next, corrected, actor, SAVE_NOTE);
    await sql.query(
      `UPDATE "ContractVersion" SET superseded_by = $3::uuid
       WHERE customer_id = $1::uuid AND id = $2::uuid`,
      [customerId, current.id, versionId],
    );
    return { dates: { from: current.effectiveFrom, to: current.effectiveTo } };
  }
  const plan = planAmendment(
    { effectiveFrom: current.effectiveFrom, effectiveTo: current.effectiveTo, supersededBy: current.supersededBy },
    window.valid_from,
  );
  await sql.query(
    `UPDATE "ContractVersion" SET effective_to = $3::date
     WHERE customer_id = $1::uuid AND id = $2::uuid`,
    [customerId, current.id, plan.closeTo],
  );
  const next = await nextNumber(sql, customerId, contractId);
  await insertVersion(sql, customerId, contractId, next, window, actor, SAVE_NOTE);
  return {};
}

async function ensureContract(sql: SettingsSql, customerId: string, window: Window): Promise<string> {
  const found = await contractIdFor(sql, customerId, window);
  if (found !== null) return found;
  const billerId = await billerIdFor(sql, customerId, window.billing_party);
  if (billerId === null) throw new ContractPlanError("the biller is not set up");
  const inserted = await sql.query<{ id: string }>(
    `INSERT INTO "Contract" (customer_id, biller_id, reference, source_kind)
     VALUES ($1::uuid, $2::uuid, $3, $4)
     RETURNING id`,
    [customerId, billerId, window.service_contract, window.source_kind ?? "service_contract"],
  );
  const id = inserted.rows[0]?.id;
  if (id === undefined) throw new ContractPlanError("Contract terms could not be saved.");
  return id;
}

async function contractIdFor(sql: SettingsSql, customerId: string, window: Window): Promise<string | null> {
  const billerId = await billerIdFor(sql, customerId, window.billing_party);
  if (billerId === null) return null;
  const found = await sql.query<{ id: string }>(
    `SELECT id FROM "Contract"
     WHERE customer_id = $1::uuid AND biller_id = $2::uuid AND reference = $3`,
    [customerId, billerId, window.service_contract],
  );
  return found.rows[0]?.id ?? null;
}

async function importedTermsDiffer(sql: SettingsSql, customerId: string, config: CustomerConfig): Promise<boolean> {
  for (const windows of groupWindows(config.contract_terms ?? []).values()) {
    const window = [...windows].sort((left, right) => left.valid_from.localeCompare(right.valid_from)).at(-1);
    if (window === undefined) continue;
    const contractId = await contractIdFor(sql, customerId, window);
    if (contractId === null) continue;
    const imported = await sql.query<{ id: string }>(
      `SELECT id FROM "ContractVersion"
       WHERE customer_id = $1::uuid AND contract_id = $2::uuid AND note = $3
       ORDER BY version_number DESC
       LIMIT 1`,
      [customerId, contractId, IMPORT_NOTE],
    );
    const importedId = imported.rows[0]?.id;
    if (importedId === undefined) continue;
    const stored = await liveVersion(sql, customerId, contractId);
    if (stored === null || stored.id !== importedId) {
      const row = await sql.query<VersionRow>(
        `SELECT v.id, v.contract_id, b.party_id, c.reference, c.source_kind, v.version_number,
                v.effective_from::text AS effective_from, v.effective_to::text AS effective_to, v.superseded_by
         FROM "ContractVersion" v
         JOIN "Contract" c ON c.id = v.contract_id
         JOIN "Biller" b ON b.id = c.biller_id
         WHERE v.customer_id = $1::uuid AND v.id = $2::uuid`,
        [customerId, importedId],
      );
      const version = row.rows[0];
      if (version === undefined) continue;
      const terms = await termsFor(sql, customerId, importedId);
      if (!sameWindow(versionView(version, terms), window)) return true;
      continue;
    }
    if (!sameWindow(stored, window)) return true;
  }
  return false;
}

function sameWindow(version: ContractVersionView, window: Window): boolean {
  const sameDates = version.effectiveFrom === window.valid_from && (version.effectiveTo ?? "") === (window.valid_to ?? "");
  return sameDates && sameTerms(version.terms, termsFromWindow(window));
}

async function termsFor(sql: SettingsSql, customerId: string, versionId: string): Promise<ContractTermView[]> {
  const terms = await sql.query<TermRow>(
    `SELECT version_id, term_type, charge, free_days, day_basis, counts_weekends_holidays,
            from_day, to_day, per_day::text AS per_day, currency, status, source_section, source_page
     FROM "ContractTerm"
     WHERE customer_id = $1::uuid AND version_id = $2::uuid`,
    [customerId, versionId],
  );
  return terms.rows.flatMap((term) => {
    const view = termView(term);
    return view === null ? [] : [view];
  });
}

async function billerIdFor(sql: SettingsSql, customerId: string, partyId: string): Promise<string | null> {
  const found = await sql.query<{ id: string }>(
    `SELECT id FROM "Biller" WHERE customer_id = $1::uuid AND party_id = $2`,
    [customerId, partyId],
  );
  return found.rows[0]?.id ?? null;
}

async function liveVersion(sql: SettingsSql, customerId: string, contractId: string): Promise<ContractVersionView | null> {
  const versions = await sql.query<VersionRow>(
    `SELECT v.id, v.contract_id, b.party_id, c.reference, c.source_kind, v.version_number,
            v.effective_from::text AS effective_from, v.effective_to::text AS effective_to, v.superseded_by
     FROM "ContractVersion" v
     JOIN "Contract" c ON c.id = v.contract_id
     JOIN "Biller" b ON b.id = c.biller_id
     WHERE v.customer_id = $1::uuid AND v.contract_id = $2::uuid AND v.superseded_by IS NULL
     ORDER BY v.version_number DESC
     LIMIT 1`,
    [customerId, contractId],
  );
  const row = versions.rows[0];
  if (row === undefined) return null;
  const terms = await sql.query<TermRow>(
    `SELECT version_id, term_type, charge, free_days, day_basis, counts_weekends_holidays,
            from_day, to_day, per_day::text AS per_day, currency, status, source_section, source_page
     FROM "ContractTerm"
     WHERE customer_id = $1::uuid AND version_id = $2::uuid`,
    [customerId, row.id],
  );
  return versionView(row, terms.rows.flatMap((term) => {
    const view = termView(term);
    return view === null ? [] : [view];
  }));
}

async function nextNumber(sql: SettingsSql, customerId: string, contractId: string): Promise<number> {
  const result = await sql.query<{ version: number }>(
    `SELECT COALESCE(MAX(version_number), 0)::int AS version
     FROM "ContractVersion"
     WHERE customer_id = $1::uuid AND contract_id = $2::uuid`,
    [customerId, contractId],
  );
  return (result.rows[0]?.version ?? 0) + 1;
}

async function insertVersion(
  sql: SettingsSql,
  customerId: string,
  contractId: string,
  versionNumber: number,
  window: Window,
  actor: string,
  note: string,
): Promise<string> {
  const inserted = await sql.query<{ id: string }>(
    `INSERT INTO "ContractVersion"
       (customer_id, contract_id, version_number, effective_from, effective_to, note, created_by)
     VALUES ($1::uuid, $2::uuid, $3::int, $4::date, $5::date, $6, $7)
     RETURNING id`,
    [customerId, contractId, versionNumber, window.valid_from, window.valid_to ?? null, note, actor],
  );
  const versionId = inserted.rows[0]?.id;
  if (versionId === undefined) throw new ContractPlanError("Contract terms could not be saved.");
  for (const term of termsFromWindow(window)) {
    await insertTerm(sql, customerId, versionId, term, actor);
  }
  return versionId;
}

async function insertTerm(
  sql: SettingsSql,
  customerId: string,
  versionId: string,
  term: ContractTermView,
  actor: string,
): Promise<void> {
  if (term.kind === "free_time") {
    await sql.query(
      `INSERT INTO "ContractTerm"
         (customer_id, version_id, term_type, charge, free_days, day_basis, counts_weekends_holidays,
          source_section, source_page, status, confirmed_by, confirmed_at)
       VALUES ($1::uuid, $2::uuid, 'free_time', $3, $4::int, $5, $6, $7, $8::int, $9, $10, CURRENT_TIMESTAMP)`,
      [
        customerId,
        versionId,
        term.charge,
        term.freeDays,
        term.dayBasis,
        term.countsWeekendsHolidays,
        term.sourceSection,
        term.sourcePage,
        term.status,
        actor,
      ],
    );
    return;
  }
  await sql.query(
    `INSERT INTO "ContractTerm"
       (customer_id, version_id, term_type, charge, from_day, to_day, per_day, currency,
        source_section, source_page, status, confirmed_by, confirmed_at)
     VALUES ($1::uuid, $2::uuid, 'rate', $3, $4::int, $5::int, $6::numeric, $7, $8, $9::int, $10, $11, CURRENT_TIMESTAMP)`,
    [
      customerId,
      versionId,
      term.charge,
      term.fromDay,
      term.toDay,
      term.perDay,
      term.currency,
      term.sourceSection,
      term.sourcePage,
      term.status,
      actor,
    ],
  );
}

function versionView(row: VersionRow, terms: ContractTermView[]): ContractVersionView {
  return {
    id: row.id,
    contractId: row.contract_id,
    partyId: row.party_id,
    reference: row.reference,
    sourceKind: sourceKind(row.source_kind),
    version: row.version_number,
    effectiveFrom: row.effective_from.slice(0, 10),
    effectiveTo: row.effective_to === null ? null : row.effective_to.slice(0, 10),
    supersededBy: row.superseded_by,
    terms,
  };
}

function termView(row: TermRow): ContractTermView | null {
  if (row.status !== "confirmed" && row.status !== "needs_second_look") return null;
  if (row.term_type === "free_time") {
    if (row.free_days === null || (row.day_basis !== "calendar" && row.day_basis !== "business") || row.counts_weekends_holidays === null) {
      return null;
    }
    if (row.charge !== "demurrage" && row.charge !== "detention") return null;
    return {
      kind: "free_time",
      charge: row.charge,
      freeDays: row.free_days,
      dayBasis: row.day_basis,
      countsWeekendsHolidays: row.counts_weekends_holidays,
      status: row.status,
      sourceSection: row.source_section,
      sourcePage: row.source_page,
    };
  }
  if (row.term_type !== "rate" || row.from_day === null || row.per_day === null || row.currency === null) return null;
  if (row.charge !== "demurrage" && row.charge !== "detention") return null;
  return {
    kind: "rate",
    charge: row.charge,
    fromDay: row.from_day,
    toDay: row.to_day,
    perDay: row.per_day,
    currency: row.currency,
    status: row.status,
    sourceSection: row.source_section,
    sourcePage: row.source_page,
  };
}

function sourceKind(value: string): ContractSourceKind {
  if (value === "carrier_tariff" || value === "nvocc_terms" || value === "terminal_schedule") return value;
  return "service_contract";
}

/** A database refusal, with no term values in the message. */
export function contractWriteProblem(error: unknown): SettingsProblem {
  const code = errorCode(error);
  if (code === "23P01") return { path: "contract_terms", message: "Contract versions overlap." };
  if (error instanceof ContractPlanError) return { path: "contract_terms", message: error.message };
  const message = error instanceof Error ? error.message : "";
  if (message === "A saved contract version cannot be edited."
    || message === "A superseded version cannot be superseded twice."
    || message === "A contract version end date cannot be extended."
    || message === "A contract version end date cannot move before it starts."
    || message === "A saved contract term cannot be edited."
    || message === "A saved contract cannot be edited."
    || message === "A contract term can only be added when its version is created.") {
    return { path: "contract_terms", message };
  }
  return { path: "contract_terms", message: "Contract terms could not be saved." };
}

function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") return error.code;
  return "";
}
