import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ELEMENT_KEYS, parseContainer } from "dd-core";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { allocateCustomer } from "./allocate";
import { readContainers, type ContainerRow } from "./containers-data";
import { appDatabaseUrl, testDatabaseUrl } from "./db/guard";
import { seedApproval } from "./db/test-approval";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./db/test-role";
import { readTripPage, recordEvent, type RecordEventInput } from "./events";
import { runReviewCommand } from "./review-actions";
import type { ReviewSql } from "./review-data";
import { linkLine, readResolvePage, undoLink, type LinkInput } from "./trip-links";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ADA = { name: "Ada", sub: "sub-ada" };
const BEA = { name: "Bea", sub: "sub-bea" };
const STALE = "This line changed since you opened it. Reload and try again.";
const KEY = "SLLU0000027";
const OTHER_KEY = "MSKU1234565";

type Line = { line_id?: string; container?: string; from: string; to: string };
type World = { customerId: string; sub: string };

describe("staff matching: link charge lines to trips by hand", () => {
  let ownerUrl = "";
  let owner: Client;
  let app: Client;
  let seq = 0;

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    base.pathname = "/dd_trip_links_test";
    ownerUrl = base.toString();
    const admin = new URL(ownerUrl);
    admin.pathname = "/postgres";
    const root = new Client({ connectionString: admin.toString() });
    await root.connect();
    await root.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'dd_trip_links_test' AND pid <> pg_backend_pid()`);
    await root.query(`DROP DATABASE IF EXISTS dd_trip_links_test`);
    await root.query(`CREATE DATABASE dd_trip_links_test`);
    await root.end();
    const setup = new Client({ connectionString: ownerUrl });
    await setup.connect();
    await queryIgnoringDuplicateRole(setup, "CREATE ROLE dd_app LOGIN PASSWORD 'dd_app_test'");
    await setup.end();
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: webRoot,
      env: { ...process.env, DATABASE_URL: ownerUrl },
      stdio: "inherit",
    });
    owner = new Client({ connectionString: ownerUrl });
    await owner.connect();
    await allowDdAppLogin(owner);
    app = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    await app.connect();
  }, 180_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
  });

  // -------------------------------------------------------------------------

  it("reads container numbers in SQL exactly as dd-core does", async () => {
    const samples = [KEY, OTHER_KEY, "sllu 000002-7", "SLLU0000028", "ABCD1234567", "SLLA0000027", "SLLU000002", "", "  msku-123456 5 "];
    for (const sample of samples) {
      const row = await app.query<{ key: string | null }>(`SELECT container_number_key($1) AS key`, [sample]);
      const parsed = parseContainer(sample);
      expect(row.rows[0]?.key ?? null).toBe(typeof parsed === "string" ? parsed : null);
    }
  });

  it("shows why a line is queued, as a current assessment, next to the candidate trips", async () => {
    const { world, queued } = await ambiguous("explain");
    const rows = await containerRows(world);
    expect(rows).toEqual(
      expect.arrayContaining([expect.objectContaining({ status: "needs_look", container: KEY, resolveHref: expect.stringContaining("/containers/resolve") })]),
    );
    const page = required(await readResolvePage(sqlOf(app), world.customerId, KEY));
    const line = required(page.lines.find((item) => item.id === queued.lineId));
    expect(line.open).toBeNull();
    expect(line.candidates).toHaveLength(2);
    expect(line.overlapping).toHaveLength(2);
    expect(line.assessment?.join(" ")).toMatch(/no B\/L\. Its charge dates overlap 2 trips \(Trip 1, no B\/L, from Jan 1, 2026, Trip 2, no B\/L, from Mar 1, 2026\)/);
    expect(line).toMatchObject({ page: 1, from: "2026-01-08", to: "2026-03-05", containerValid: true });
  });

  it("links a queued line to one trip, with who, when, why, the assessment then, and an audit event, and every reader follows", async () => {
    const { world, queued, trips } = await ambiguous("link");
    const before = await money(world);
    expect(await link(world, queued, { kind: "trip", tripId: trips[0] })).toEqual({ ok: true });

    const decision = await openDecision(queued.lineId);
    expect(decision).toMatchObject({ kind: "trip", trip_id: trips[0], decided_by_sub: ADA.sub, decided_by_name: ADA.name, reason: "Same booking as the January invoice." });
    expect(decision.assessment).toMatchObject({ version: 1, assessed: true, outcome: "queued" });
    expect(JSON.stringify(decision.assessment)).toContain("overlap 2 trips");
    const allocation = await owner.query(`SELECT match, stale, confirmed_by FROM "ChargeAllocation" WHERE id = $1`, [decision.allocation_id]);
    expect(allocation.rows[0]).toEqual({ match: "confirmed", stale: false, confirmed_by: "Ada" });
    const event = await owner.query(`SELECT actor, payload FROM "AuditEvent" WHERE id = $1`, [decision.decided_event_id]);
    expect(event.rows[0]).toMatchObject({ actor: "Ada", payload: expect.objectContaining({ kind: "trip", reason: "Same booking as the January invoice.", reviewer_sub: ADA.sub }) });

    // The queue row is gone; the trip shows a line linked by hand; the trip page links back to Resolve.
    const rows = await containerRows(world);
    expect(rows.some((row) => row.status === "needs_look")).toBe(false);
    expect(rows.find((row) => row.tripId === trips[0])).toMatchObject({ byHand: 1, invoices: 2 });
    const tripPage = required(await readTripPage(sqlOf(app), world.customerId, required(trips[0])));
    expect(tripPage.lines.find((item) => item.id === queued.lineId)).toMatchObject({ match: "confirmed", resolveHref: expect.stringContaining(KEY) });

    // The allocator leaves it alone, twice.
    await allocateCustomer(sqlOf(app), world.customerId);
    await allocateCustomer(sqlOf(app), world.customerId);
    expect(await allocationsOf(queued.lineId)).toEqual([{ match: "confirmed", stale: false }]);
    expect(await money(world)).toEqual(before);
  });

  it("keeps a line on its own customer's trips, in the function and in the database", async () => {
    const { world, queued } = await ambiguous("isolation");
    const other = await ambiguous("isolation-other");
    const foreignTrip = required(other.trips[0]);
    expect(await link(world, queued, { kind: "trip", tripId: foreignTrip })).toEqual({ ok: false, message: "That trip was not found." });
    // The other customer's line, named with this customer, is not found either.
    await expect(
      app.query(`SELECT link_charge_line($1, $2, $3, $4, NULL, 'no_trip', NULL, 'reason', '{}'::jsonb, 'sub', 'Ada')`, [
        world.customerId,
        other.queued.lineId,
        other.queued.invoiceRevision,
        other.queued.lineRevision,
      ]),
    ).rejects.toThrow("That line was not found.");
    // The composite keys refuse a decision that mixes customers, even for the owner.
    await expect(
      owner.query(
        `INSERT INTO "ChargeLineLink" (customer_id, charge_line_id, invoice_id, kind, container_key, line_revision, invoice_revision,
           reason, assessment, decided_by_sub, decided_by_name, decided_event_id)
         SELECT $1, $2, $3, 'no_trip', 'X', 0, 0, 'r', '{}'::jsonb, 's', 'n', (SELECT id FROM "AuditEvent" LIMIT 1)`,
        [world.customerId, other.queued.lineId, other.queued.invoiceId],
      ),
    ).rejects.toThrow(/foreign key/);
    expect(await countLinks(world.customerId)).toBe(0);
  });

  it("links only to a trip with the same valid container number, and allows no trip for an invalid number", async () => {
    const { world, queued } = await ambiguous("container");
    const otherTrip = await tripFor(world, OTHER_KEY, "2026-05-01");
    expect(await link(world, queued, { kind: "trip", tripId: otherTrip })).toEqual({ ok: false, message: "That trip is for another container." });

    const bad = await approvedInvoice(world, { bl: null, lines: [{ container: "SLLU0000028", from: "2026-07-01", to: "2026-07-02" }] });
    const badLine = await lineOf(bad);
    // A trip keyed by the same printed characters exists (the checks made one), but a link needs a valid number.
    await allocateCustomer(sqlOf(app), world.customerId);
    const badTrip = await owner.query<{ trip_id: string }>(`SELECT trip_id FROM "ChargeAllocation" WHERE charge_line_id = $1`, [badLine.lineId]);
    const rawTrip = required(badTrip.rows[0]?.trip_id);
    const second = await approvedInvoice(world, { bl: null, lines: [{ container: "SLLU0000028", from: "2026-07-01", to: "2026-07-03" }] });
    void second;
    const fresh = await lineOf(bad);
    expect(fresh).toBeDefined();
    const page = required(await readResolvePage(sqlOf(app), world.customerId, "SLLU0000028"));
    expect(page.lines.every((line) => !line.containerValid)).toBe(true);
    // The auto-linked line is not offered for staff matching at all.
    expect(page.lines.some((line) => line.id === badLine.lineId)).toBe(false);
    const queuedBad = page.lines[0];
    if (queuedBad !== undefined) {
      const asLine = { lineId: queuedBad.id, invoiceId: queuedBad.invoiceId, invoiceRevision: queuedBad.invoiceRevision, lineRevision: queuedBad.lineRevision };
      expect(await link(world, asLine, { kind: "trip", tripId: rawTrip })).toEqual({
        ok: false,
        message: "This line's container number is not valid. Correct it in review before linking it to a trip.",
      });
      expect(await link(world, asLine, { kind: "no_trip", tripId: null })).toEqual({ ok: true });
    }
  });

  it("refuses a stale form: an old line or invoice revision, or a decision that is no longer the open one", async () => {
    const { world, queued, trips } = await ambiguous("stale");
    expect(await link(world, { ...queued, lineRevision: String(Number(queued.lineRevision) + 1) }, { kind: "no_trip", tripId: null })).toEqual({
      ok: false,
      message: STALE,
    });
    expect(await link(world, { ...queued, invoiceRevision: "99" }, { kind: "no_trip", tripId: null })).toEqual({ ok: false, message: STALE });
    expect(await link(world, queued, { kind: "trip", tripId: trips[0] })).toEqual({ ok: true });
    // The page that showed no decision can't add a second one.
    expect(await link(world, queued, { kind: "no_trip", tripId: null })).toEqual({ ok: false, message: STALE });
    // Nor can it name a decision that isn't open.
    expect(await link(world, queued, { kind: "no_trip", tripId: null, openLinkId: randomUUID() })).toEqual({ ok: false, message: STALE });
    expect(await countLinks(world.customerId)).toBe(1);
  });

  it("lets one of two people who act at once win, and refuses the other as stale", async () => {
    const { world, queued, trips } = await ambiguous("race");
    const clients = await Promise.all([0, 1, 2].map(async () => connectApp()));
    const results = await Promise.all(
      clients.map((client, index) =>
        linkLine(
          sqlOf(client),
          { ...linkInput(world, queued), kind: "trip", tripId: required(trips[index % 2]), reason: `Person ${index}` },
          index === 0 ? ADA : BEA,
        ),
      ),
    );
    await Promise.all(clients.map((client) => client.end()));
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual([
      { ok: false, message: STALE },
      { ok: false, message: STALE },
    ]);
    expect(await countLinks(world.customerId)).toBe(1);
    expect((await allocationsOf(queued.lineId)).filter((row) => !row.stale)).toHaveLength(1);
  });

  it("moves a decision all or nothing: the old one ends as replaced and the new one starts, or neither", async () => {
    const { world, queued, trips } = await ambiguous("move");
    await link(world, queued, { kind: "trip", tripId: trips[0] });
    const first = await openDecision(queued.lineId);

    // A failure after the old decision was ended rolls the whole move back.
    await owner.query(`CREATE FUNCTION zz_fail_link() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Injected failure.'; END; $$`);
    await owner.query(`CREATE TRIGGER zz_fail_link BEFORE INSERT ON "ChargeLineLink" FOR EACH ROW EXECUTE FUNCTION zz_fail_link()`);
    const events = await eventCount(world.customerId);
    try {
      expect(await link(world, queued, { kind: "trip", tripId: trips[1], openLinkId: first.id })).toEqual({ ok: false, message: "Injected failure." });
    } finally {
      await owner.query(`DROP TRIGGER zz_fail_link ON "ChargeLineLink"`);
      await owner.query(`DROP FUNCTION zz_fail_link()`);
    }
    expect(await openDecision(queued.lineId)).toMatchObject({ id: first.id, ended_at: null });
    expect(await allocationsOf(queued.lineId)).toEqual([{ match: "confirmed", stale: false }]);
    expect(await eventCount(world.customerId)).toBe(events);

    // A refused move changes nothing either.
    expect(await link(world, queued, { kind: "trip", tripId: trips[0], openLinkId: first.id })).toEqual({
      ok: false,
      message: "This line is already linked to that trip.",
    });

    // The move itself.
    expect(await link(world, queued, { kind: "trip", tripId: trips[1], openLinkId: first.id, reason: "Wrong trip; the B/L on page 2 says March." })).toEqual({ ok: true });
    const second = await openDecision(queued.lineId);
    expect(second).toMatchObject({ trip_id: trips[1], supersedes_id: first.id });
    const ended = await linkRow(first.id);
    expect(ended).toMatchObject({ ended_kind: "moved", ended_by_name: "Ada", ended_reason: "Wrong trip; the B/L on page 2 says March." });
    expect(await allocationsOf(queued.lineId)).toEqual([
      { match: "confirmed", stale: true },
      { match: "confirmed", stale: false },
    ]);
    // Moved to no trip: the trip link ends and no allocation is left in effect.
    expect(await link(world, queued, { kind: "no_trip", tripId: null, openLinkId: second.id })).toEqual({ ok: true });
    expect((await allocationsOf(queued.lineId)).every((row) => row.stale)).toBe(true);
    expect(await countLinks(world.customerId)).toBe(3);
  });

  it("undoes both kinds of decision, keeps every row, and puts the line back in the queue for the checks", async () => {
    const { world, queued, trips } = await ambiguous("undo");
    await link(world, queued, { kind: "trip", tripId: trips[0] });
    const trip = await openDecision(queued.lineId);
    expect(await undo(world, queued, trip.id, "")).toEqual({ ok: false, message: "Enter a reason for undoing this decision." });
    expect(await undo(world, queued, trip.id, "Linked the wrong line.")).toEqual({ ok: true });
    expect(await linkRow(trip.id)).toMatchObject({ ended_kind: "undone", ended_by_sub: ADA.sub, ended_reason: "Linked the wrong line." });
    expect(await allocationsOf(queued.lineId)).toEqual([{ match: "confirmed", stale: true }]);
    expect((await containerRows(world)).some((row) => row.status === "needs_look")).toBe(true);
    // Undoing again is a stale form.
    expect(await undo(world, queued, trip.id, "Again")).toEqual({ ok: false, message: STALE });

    await link(world, queued, { kind: "no_trip", tripId: null });
    const none = await openDecision(queued.lineId);
    expect((await containerRows(world)).find((row) => row.status === "no_trip")).toBeDefined();
    expect(await undo(world, queued, none.id, "It does belong to a trip.")).toEqual({ ok: true });
    expect(await linkRow(none.id)).toMatchObject({ ended_kind: "undone" });
    // Back in the queue, and eligible for the checks again: they run and still can't pick, so it stays queued.
    await allocateCustomer(sqlOf(app), world.customerId);
    const rows = await containerRows(world);
    expect(rows.some((row) => row.status === "needs_look")).toBe(true);
    expect(rows.some((row) => row.status === "no_trip")).toBe(false);
    const actions = await owner.query<{ action: string }>(
      `SELECT action FROM "AuditEvent" WHERE customer_id = $1 AND action LIKE 'charge_line_link%' ORDER BY at, id`,
      [world.customerId],
    );
    expect(actions.rows.map((row) => row.action)).toEqual(["charge_line_link", "charge_line_link_undone", "charge_line_link", "charge_line_link_undone"]);
    // The page lists both in History, newest first.
    const page = required(await readResolvePage(sqlOf(app), world.customerId, KEY));
    expect(page.history.map((item) => item.text)).toEqual(["Belongs to no trip", expect.stringMatching(/^Linked to Trip 1/)]);
    expect(page.history.every((item) => !item.live)).toBe(true);
  });

  it("after undo the checks may link the line on their own again", async () => {
    const world = await customer("undo-relink");
    const first = await approvedInvoice(world, { bl: null, lines: [{ from: "2026-01-01", to: "2026-01-10" }] });
    await allocateCustomer(sqlOf(app), world.customerId);
    const later = await lineOf(await approvedInvoice(world, { bl: null, lines: [{ from: "2026-01-05", to: "2026-01-06" }] }));
    void first;
    // Decided no trip before the checks ran: they leave it alone.
    expect(await link(world, later, { kind: "no_trip", tripId: null })).toEqual({ ok: true });
    await allocateCustomer(sqlOf(app), world.customerId);
    expect(await allocationsOf(later.lineId)).toEqual([]);
    // An older allocator that doesn't know about decisions is refused by the database.
    const trip = await owner.query<{ id: string }>(`SELECT id FROM "ContainerTrip" WHERE customer_id = $1`, [world.customerId]);
    await expect(
      app.query(`INSERT INTO "ChargeAllocation" (customer_id, charge_line_id, trip_id, "match") VALUES ($1, $2, $3, 'suggested')`, [
        world.customerId,
        later.lineId,
        trip.rows[0]?.id,
      ]),
    ).rejects.toThrow("This line was matched by hand. The checks leave it alone.");
    const decision = await openDecision(later.lineId);
    expect(await undo(world, later, decision.id, "Customer sent the gate-out.")).toEqual({ ok: true });
    await allocateCustomer(sqlOf(app), world.customerId);
    expect(await allocationsOf(later.lineId)).toEqual([{ match: "suggested", stale: false }]);
  });

  it("keeps no trip across allocator runs, and lists it separately once a trip with that number exists, without changing it", async () => {
    const world = await customer("no-trip");
    const lone = await lineOf(await approvedInvoice(world, { bl: null, lines: [{ container: OTHER_KEY, from: "2026-04-01", to: "2026-04-03" }] }));
    expect(await link(world, lone, { kind: "no_trip", tripId: null })).toEqual({ ok: true });
    for (let run = 0; run < 3; run += 1) await allocateCustomer(sqlOf(app), world.customerId);
    expect(await allocationsOf(lone.lineId)).toEqual([]);
    let rows = await containerRows(world);
    expect(rows).toEqual([expect.objectContaining({ status: "no_trip", container: OTHER_KEY, tripNowExists: false })]);

    // Another invoice for the same container gets a trip from the checks.
    await approvedInvoice(world, { bl: "MAEU77", lines: [{ container: OTHER_KEY, from: "2026-09-01", to: "2026-09-02" }] });
    await allocateCustomer(sqlOf(app), world.customerId);
    rows = await containerRows(world);
    expect(rows.find((row) => row.status === "no_trip")).toMatchObject({ tripNowExists: true });
    const page = required(await readResolvePage(sqlOf(app), world.customerId, OTHER_KEY));
    expect(page.lines.find((line) => line.id === lone.lineId)?.open).toMatchObject({ kind: "no_trip", tripNowExists: true });
    expect(await allocationsOf(lone.lineId)).toEqual([]);
    expect((await openDecision(lone.lineId)).ended_at).toBeNull();
  });

  it("ends a decision when its line is corrected, and a fresh one can follow; the old one never comes back", async () => {
    const { world, queued, trips } = await ambiguous("correct");
    await link(world, queued, { kind: "trip", tripId: trips[0] });
    const decision = await openDecision(queued.lineId);
    const before = await money(world);

    const corrected = await runReviewCommand(sqlOf(app), {
      invoiceId: queued.invoiceId,
      reviewer: ADA,
      expectedRevision: Number(await invoiceRevision(queued.invoiceId)),
      command: { kind: "line_correct", lineId: "ln_1", field: "charged_to", value: "2026-03-06", page: 1 },
    });
    expect(corrected).toEqual({ ok: true });
    expect(await linkRow(decision.id)).toMatchObject({ ended_kind: "expired", ended_reason: "line_edited", ended_by_sub: null });
    expect(await allocationsOf(queued.lineId)).toEqual([{ match: "confirmed", stale: true }]);
    const expiry = await owner.query(`SELECT actor, action FROM "AuditEvent" WHERE id = (SELECT ended_event_id FROM "ChargeLineLink" WHERE id = $1)`, [decision.id]);
    expect(expiry.rows[0]).toEqual({ actor: "Tidemark", action: "charge_line_link_expired" });
    // The invoice is no longer approved: not in the queue until it is approved again.
    expect((await containerRows(world)).some((row) => row.status === "needs_look" && row.invoices === 1)).toBe(false);

    await reapprove(world, queued.invoiceId);
    const fresh = await lineOf(queued.invoiceId);
    const page = required(await readResolvePage(sqlOf(app), world.customerId, KEY));
    const line = required(page.lines.find((item) => item.id === queued.lineId));
    expect(line.expired).toEqual({ linkId: decision.id, note: expect.stringMatching(/^Earlier decision expired: line was edited on [A-Z][a-z]{2} \d{1,2}, \d{4}\.$/) });
    expect(page.history.find((item) => item.id === decision.id)?.ended).toMatch(/^Expired .*: line was edited\.$/);
    expect((await containerRows(world)).find((row) => row.status === "needs_look")).toMatchObject({ expired: 1 });

    // The expired decision does not block a new one, and stays ended.
    expect(await link(world, fresh, { kind: "trip", tripId: trips[1] })).toEqual({ ok: true });
    expect(await linkRow(decision.id)).toMatchObject({ ended_kind: "expired" });
    expect(await countLinks(world.customerId)).toBe(2);
    // The correction changed money only through review, not through matching: the totals after match a fresh read.
    expect((await money(world)).lines).not.toEqual(before.lines);
  });

  it("ends a decision on a B/L change, a removed line or a set-aside, and never reactivates it", async () => {
    const world = await customer("lapse");
    const bl = await approvedInvoice(world, { bl: null, lines: [{ from: "2026-01-01", to: "2026-01-02" }, { line_id: "ln_2", from: "2026-02-01", to: "2026-02-02" }] });
    const [first, second] = await linesOf(bl);
    expect(await link(world, required(first), { kind: "no_trip", tripId: null })).toEqual({ ok: true });

    // B/L change on the invoice.
    const blChange = await runReviewCommand(sqlOf(app), {
      invoiceId: bl,
      reviewer: ADA,
      expectedRevision: Number(await invoiceRevision(bl)),
      command: { kind: "element", key: "bl_number", action: "mark_present", text: "MAEU55", page: 1 },
    });
    expect(blChange).toEqual({ ok: true });
    expect(await openOrNull(required(first).lineId)).toBeNull();
    expect(await lastEnded(required(first).lineId)).toMatchObject({ ended_kind: "expired", ended_reason: "invoice_edited" });

    // A removed line.
    await reapprove(world, bl);
    const again = await lineOf(bl, "ln_2");
    void second;
    expect(await link(world, again, { kind: "no_trip", tripId: null })).toEqual({ ok: true });
    const removed = await runReviewCommand(sqlOf(app), {
      invoiceId: bl,
      reviewer: ADA,
      expectedRevision: Number(await invoiceRevision(bl)),
      command: { kind: "remove_line", lineId: "ln_2", basis: "not_a_charge", basisRef: null, note: "A heading printed as a line." },
    });
    expect(removed).toEqual({ ok: true });
    expect(await lastEnded(again.lineId)).toMatchObject({ ended_kind: "expired", ended_reason: "line_removed" });
    // History names the line as it was numbered when decided, and says what it is now.
    const removedPage = required(await readResolvePage(sqlOf(app), world.customerId, KEY));
    const removedItem = required(removedPage.history.find((entry) => entry.lineThen?.endsWith(" · line 2, page 1") === true));
    expect(removedItem.lineNow).toMatch(/ · a removed line, page 1$/);

    // A set-aside (written as the owner, bypassing its own checks) and its undo: the decision stays ended.
    const aside = await lineOf(await approvedInvoice(world, { bl: null, lines: [{ from: "2026-05-01", to: "2026-05-02" }] }));
    expect(await link(world, aside, { kind: "no_trip", tripId: null })).toEqual({ ok: true });
    const asideEvent = await owner.query<{ id: string }>(`INSERT INTO "AuditEvent" (customer_id, actor, action, payload) VALUES ($1, 'Ada', 'test', '{}') RETURNING id`, [world.customerId]);
    const asideRow = await owner.query<{ id: string }>(
      `INSERT INTO "InvoiceSetAside" (customer_id, invoice_id, reason, set_by_sub, set_by_name, set_event_id)
       VALUES ($1, $2, 'Test', 's', 'Ada', $3) RETURNING id`,
      [world.customerId, aside.invoiceId, asideEvent.rows[0]?.id],
    );
    expect(await lastEnded(aside.lineId)).toMatchObject({ ended_kind: "expired", ended_reason: "invoice_set_aside" });
    await owner.query(
      `UPDATE "InvoiceSetAside" SET undone_at = now(), undone_by_sub = 's', undone_by_name = 'Ada', undone_event_id = $2 WHERE id = $1`,
      [asideRow.rows[0]?.id, asideEvent.rows[0]?.id],
    );
    expect(await openOrNull(aside.lineId)).toBeNull();
    expect((await containerRows(world)).some((row) => row.status === "no_trip")).toBe(false);
  });

  it("ends a trip link when its invoice is replaced, clears the link everywhere, and never brings it back", async () => {
    const { world, queued, trips } = await ambiguous("replaced");
    const before = await money(world);
    expect(await link(world, queued, { kind: "trip", tripId: trips[0] })).toEqual({ ok: true });
    const decision = await openDecision(queued.lineId);

    // Store a replacement the way complete_reread leaves it. Only the re-read guards are bypassed; the
    // deferred expiry triggers on "Invoice" and "InvoiceReread" stay on and fire at commit.
    const guards: [string, string][] = [
      ['"Invoice"', "invoice_origin_on_insert"],
      ['"Invoice"', "manual_entry_invoice_guard"],
      ['"ProcessingRun"', "manual_entry_run_guard"],
      ['"ProcessingRun"', "reread_run_guard"],
      ['"InvoiceReread"', "reread_settled_check"],
    ];
    await owner.query("BEGIN");
    for (const [table, trigger] of guards) await owner.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
    const documentId = required((await owner.query<{ document_id: string }>(`SELECT document_id FROM "Invoice" WHERE id = $1`, [queued.invoiceId])).rows[0]).document_id;
    const copy = await owner.query<{ id: string }>(
      `INSERT INTO "Invoice" (customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count, header_origin, fragments_origin)
       VALUES ($1, $2, 'SYN-REPLACED', 'x', 'y', 'USD', 1, '{}'::jsonb, '[]'::jsonb) RETURNING id`,
      [world.customerId, documentId],
    );
    const run = await owner.query<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, document_id, kind, finished_at) VALUES ($1, $2, 'extract', now()) RETURNING id`,
      [world.customerId, documentId],
    );
    await owner.query(
      `INSERT INTO "InvoiceReread" (customer_id, invoice_id, document_id, run_id, queued_by, outcome, replacement_invoice_id, finished_at)
       VALUES ($1, $2, $3, $4, 'test', 'replaced', $5, now())`,
      [world.customerId, queued.invoiceId, documentId, required(run.rows[0]).id, required(copy.rows[0]).id],
    );
    await owner.query("COMMIT");
    // Turned back on after commit: a table with pending trigger events cannot be altered inside the transaction.
    for (const [table, trigger] of guards) await owner.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
    expect((await owner.query(`SELECT invoice_replaced($1) AS r`, [queued.invoiceId])).rows[0]).toEqual({ r: true });

    // The decision expired with the replacement as its reason, and its confirmed allocation is stale.
    expect(await openOrNull(queued.lineId)).toBeNull();
    expect(await linkRow(decision.id)).toMatchObject({ ended_kind: "expired", ended_reason: "invoice_replaced", ended_by_name: null });
    expect(await allocationsOf(queued.lineId)).toEqual([{ match: "confirmed", stale: true }]);
    const expiredEvent = await owner.query(`SELECT action FROM "AuditEvent" WHERE id = (SELECT ended_event_id FROM "ChargeLineLink" WHERE id = $1)`, [decision.id]);
    expect(expiredEvent.rows[0]).toEqual({ action: "charge_line_link_expired" });

    // Every reader drops the link: no allocation in effect, the trip no longer counts the line, the trip page leaves it out.
    const live = await owner.query(`SELECT count(*)::int AS n FROM "LiveChargeAllocation" WHERE charge_line_id = $1`, [queued.lineId]);
    expect(live.rows[0]).toEqual({ n: 0 });
    expect((await containerRows(world)).find((row) => row.tripId === trips[0])).toMatchObject({ byHand: 0 });
    const tripPage = required(await readTripPage(sqlOf(app), world.customerId, required(trips[0])));
    expect(tripPage.lines.some((item) => item.id === queued.lineId)).toBe(false);

    // The allocator leaves the replaced invoice alone, and the decision never comes back.
    await allocateCustomer(sqlOf(app), world.customerId);
    expect(await openOrNull(queued.lineId)).toBeNull();
    expect(await allocationsOf(queued.lineId)).toEqual([{ match: "confirmed", stale: true }]);
    // No money moved on the original's lines.
    expect((await money(world)).lines).toEqual(before.lines);
  });

  it("accepts an invoice page as trip-event evidence only while a link to that trip is in effect, and keeps past events", async () => {
    const { world, queued, trips } = await ambiguous("event-source");
    const [first, second] = [required(trips[0]), required(trips[1])];
    const documentId = await documentOf(queued.invoiceId);
    // Only the queued invoice is on this document, so the check depends on its line alone.
    const fromPage = (tripId: string): RecordEventInput => ({
      customerId: world.customerId,
      tripId,
      eventType: "available",
      occurredOn: "2026-01-09",
      occurredTime: null,
      sourceKind: "invoice_page",
      documentId,
      page: 1,
      evidenceId: null,
      linkEvidence: false,
      valueType: "extracted",
      note: "",
      supersedesId: null,
      actor: "Ada",
    });
    const NOT_ON_TRIP = { ok: false, message: "That invoice has no charges on this trip." };
    expect(await recordEvent(sqlOf(app), fromPage(first))).toEqual(NOT_ON_TRIP);

    // Linked by hand to the first trip: accepted there, not on the second.
    expect(await link(world, queued, { kind: "trip", tripId: first })).toEqual({ ok: true });
    const kept = await recordEvent(sqlOf(app), fromPage(first));
    expect(kept).toMatchObject({ ok: true });
    expect(await recordEvent(sqlOf(app), fromPage(second))).toEqual(NOT_ON_TRIP);

    // Moved to the second trip: no longer evidence for the first.
    const linked = await openDecision(queued.lineId);
    const moved = await lineOf(queued.invoiceId, await lineKey(queued.lineId));
    expect(await link(world, moved, { kind: "trip", tripId: second, openLinkId: linked.id, reason: "Wrong trip." })).toEqual({ ok: true });
    expect(await recordEvent(sqlOf(app), fromPage(first))).toEqual(NOT_ON_TRIP);
    expect(await recordEvent(sqlOf(app), fromPage(second))).toMatchObject({ ok: true });

    // Undone: no longer evidence for either trip.
    const onSecond = await openDecision(queued.lineId);
    expect(await undo(world, queued, onSecond.id, "Not sure yet.")).toEqual({ ok: true });
    expect(await recordEvent(sqlOf(app), fromPage(second))).toEqual(NOT_ON_TRIP);

    // Expired (the invoice's B/L changed): no longer evidence.
    const again = await lineOf(queued.invoiceId, await lineKey(queued.lineId));
    expect(await link(world, again, { kind: "trip", tripId: first })).toEqual({ ok: true });
    expect(await recordEvent(sqlOf(app), fromPage(first))).toMatchObject({ ok: true });
    const edited = await runReviewCommand(sqlOf(app), {
      invoiceId: queued.invoiceId,
      reviewer: ADA,
      expectedRevision: Number(await invoiceRevision(queued.invoiceId)),
      command: { kind: "element", key: "bl_number", action: "mark_present", text: "MAEU91", page: 1 },
    });
    expect(edited).toEqual({ ok: true });
    expect(await lastEnded(queued.lineId)).toMatchObject({ ended_kind: "expired", ended_reason: "invoice_edited" });
    expect(await recordEvent(sqlOf(app), fromPage(first))).toEqual(NOT_ON_TRIP);

    // Events recorded while the link was in effect stay on the trip, unchanged.
    const page = required(await readTripPage(sqlOf(app), world.customerId, first));
    expect(page.live.map((event) => event.id)).toContain(kept.ok ? kept.eventId : "");
    const stored = await owner.query(`SELECT count(*)::int AS n FROM "ContainerEvent" WHERE customer_id = $1 AND source_kind = 'invoice_page'`, [world.customerId]);
    expect(stored.rows[0]).toEqual({ n: 3 });
  });

  it("checks an event's invoice page after a move or undo in progress commits, under the customer lock", async () => {
    const { world, queued, trips } = await ambiguous("event-race");
    const first = required(trips[0]);
    const documentId = await documentOf(queued.invoiceId);
    expect(await link(world, queued, { kind: "trip", tripId: first })).toEqual({ ok: true });
    const decision = await openDecision(queued.lineId);
    const fresh = await lineOf(queued.invoiceId, await lineKey(queued.lineId));

    // One connection undoes the link and holds its transaction open.
    const undoer = await connectApp();
    const recorder = await connectApp();
    try {
      await undoer.query("BEGIN");
      await undoer.query(`SELECT undo_charge_line_link($1::uuid, $2::uuid, $3::bigint, $4::bigint, 'Not this trip.', $5, $6)`, [
        world.customerId,
        decision.id,
        fresh.invoiceRevision,
        fresh.lineRevision,
        ADA.sub,
        ADA.name,
      ]);
      // The event waits for the customer lock instead of reading the link that is being undone.
      let settled = false;
      const pending = recordEvent(sqlOf(recorder), {
        customerId: world.customerId,
        tripId: first,
        eventType: "available",
        occurredOn: "2026-01-09",
        occurredTime: null,
        sourceKind: "invoice_page",
        documentId,
        page: 1,
        evidenceId: null,
        linkEvidence: false,
        valueType: "extracted",
        note: "",
        supersedesId: null,
        actor: "Ada",
      }).finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(settled).toBe(false);
      await undoer.query("COMMIT");
      expect(await pending).toEqual({ ok: false, message: "That invoice has no charges on this trip." });
    } finally {
      await undoer.end();
      await recorder.end();
    }
  });

  it("keeps History's labels as they were when decided, after trips are renumbered", async () => {
    const { world, queued, trips } = await ambiguous("history-labels");
    const second = required(trips[1]);
    expect(await link(world, queued, { kind: "trip", tripId: second })).toEqual({ ok: true });
    const decision = await openDecision(queued.lineId);
    expect(decision.assessment).toMatchObject({ decided: { trip: "Trip 2, no B/L, from Mar 1, 2026", line: expect.stringMatching(/ · line 1, page 1$/) } });

    // The linked line now starts that trip (Jan 8), and an earlier charge starts a new trip that numbers
    // first: today the same trip reads "Trip 3, from Jan 8".
    await approvedInvoice(world, { bl: null, lines: [{ from: "2025-11-01", to: "2025-11-05" }] });
    await allocateCustomer(sqlOf(app), world.customerId);
    const page = required(await readResolvePage(sqlOf(app), world.customerId, KEY));
    const candidate = required(page.lines.find((line) => line.id === queued.lineId)).candidates.find((trip) => trip.id === second);
    expect(candidate?.label).toBe("Trip 3, no B/L, from Jan 8, 2026");
    const item = required(page.history.find((entry) => entry.id === decision.id));
    expect(item.text).toBe("Linked to Trip 2, no B/L, from Mar 1, 2026");
    expect(item.lineThen).toBe(item.lineNow);
  });

  it("uses one rule for what is in effect: readers drop a lapsed decision at once, and the next sweep ends it", async () => {
    const { world, queued, trips } = await ambiguous("rule");
    await link(world, queued, { kind: "trip", tripId: trips[0] });
    const decision = await openDecision(queued.lineId);
    // Change the line with every trigger off, so nothing stamps the decision: only the rule can see it lapsed.
    await owner.query("BEGIN");
    await owner.query("SET LOCAL session_replication_role = replica");
    await owner.query(`UPDATE "ChargeLine" SET since_revision = since_revision + 1 WHERE id = $1`, [queued.lineId]);
    await owner.query("COMMIT");
    expect(await openDecision(queued.lineId)).toMatchObject({ id: decision.id, ended_at: null });
    const live = await app.query(`SELECT 1 FROM "ChargeLineLinkLive" WHERE id = $1`, [decision.id]);
    expect(live.rows).toEqual([]);
    const allocation = await app.query(`SELECT 1 FROM "LiveChargeAllocation" WHERE id = $1`, [decision.allocation_id]);
    expect(allocation.rows).toEqual([]);
    const tripPage = required(await readTripPage(sqlOf(app), world.customerId, required(trips[0])));
    expect(tripPage.lines.some((line) => line.id === queued.lineId)).toBe(false);
    // The allocator sweeps first, so the old link can't block it or come back.
    await allocateCustomer(sqlOf(app), world.customerId);
    expect(await linkRow(decision.id)).toMatchObject({ ended_kind: "expired", ended_reason: "line_edited" });
    expect((await allocationsOf(queued.lineId))[0]).toEqual({ match: "confirmed", stale: true });
  });

  it("refuses direct writes as dd_app and keeps past decisions and allocations as they were, even for the owner", async () => {
    const { world, queued, trips } = await ambiguous("direct");
    await expectDenied(
      app.query(
        `INSERT INTO "ChargeLineLink" (customer_id, charge_line_id, invoice_id, kind, container_key, line_revision, invoice_revision,
           reason, assessment, decided_by_sub, decided_by_name, decided_event_id)
         VALUES ($1, $2, $3, 'no_trip', 'X', 0, 0, 'r', '{}'::jsonb, 's', 'n', $4)`,
        [world.customerId, queued.lineId, queued.invoiceId, randomUUID()],
      ),
    );
    // Nor through the views, which Postgres would otherwise let through as simple views.
    await expectDenied(app.query(`DELETE FROM "ChargeLineLinkLive"`));
    await expectDenied(app.query(`UPDATE "LiveChargeAllocation" SET stale = true WHERE customer_id = $1`, [world.customerId]));
    // A confirmed link written straight into the allocation table.
    await expect(
      app.query(
        `INSERT INTO "ChargeAllocation" (customer_id, charge_line_id, trip_id, "match", confirmed_by, confirmed_at) VALUES ($1, $2, $3, 'confirmed', 'Ada', now())`,
        [world.customerId, queued.lineId, trips[0]],
      ),
    ).rejects.toThrow("A confirmed link is written only by staff matching.");
    await expect(
      app.query(`INSERT INTO "ChargeAllocation" (customer_id, charge_line_id, trip_id, "match", stale) VALUES ($1, $2, $3, 'suggested', true)`, [
        world.customerId,
        queued.lineId,
        trips[0],
      ]),
    ).rejects.toThrow("A confirmed link is written only by staff matching.");

    await link(world, queued, { kind: "trip", tripId: trips[0] });
    const decision = await openDecision(queued.lineId);
    await expectDenied(app.query(`UPDATE "ChargeLineLink" SET reason = 'changed' WHERE id = $1`, [decision.id]));
    await expectDenied(app.query(`DELETE FROM "ChargeLineLink" WHERE id = $1`, [decision.id]));
    await expectDenied(app.query(`UPDATE "ChargeAllocation" SET stale = true WHERE id = $1`, [decision.allocation_id]));
    await expectDenied(app.query(`UPDATE "ChargeAllocation" SET trip_id = $2 WHERE id = $1`, [decision.allocation_id, trips[1]]));
    // dd_app may run expiry, which ends only what no longer holds.
    const swept = await app.query<{ n: number }>(`SELECT expire_charge_line_links($1, NULL) AS n`, [world.customerId]);
    expect(swept.rows[0]?.n).toBe(0);

    await expect(owner.query(`UPDATE "ChargeLineLink" SET reason = 'changed' WHERE id = $1`, [decision.id])).rejects.toThrow("A matching decision is kept.");
    await expect(owner.query(`DELETE FROM "ChargeLineLink" WHERE id = $1`, [decision.id])).rejects.toThrow("A matching decision is kept.");
    await undo(world, queued, decision.id, "Testing undo.");
    // An ended decision and a stale allocation can't be brought back.
    await expect(
      owner.query(`UPDATE "ChargeLineLink" SET ended_at = NULL, ended_kind = NULL, ended_by_sub = NULL, ended_by_name = NULL, ended_reason = NULL, ended_event_id = NULL WHERE id = $1`, [decision.id]),
    ).rejects.toThrow("A matching decision is kept.");
    await expect(owner.query(`UPDATE "ChargeAllocation" SET stale = false WHERE id = $1`, [decision.allocation_id])).rejects.toThrow("A charge allocation is immutable.");
    // Refused by the delete guard, or first by the decision's foreign key.
    await expect(app.query(`DELETE FROM "ChargeAllocation" WHERE id = $1`, [decision.allocation_id])).rejects.toThrow();
    expect(await allocationsOf(queued.lineId)).toEqual([{ match: "confirmed", stale: true }]);
  });

  it("changes no money, finding, rules freshness or portal total when lines are linked, moved and unlinked", async () => {
    const { world, queued, trips } = await ambiguous("money");
    const runId = await insertFindingOn(world, queued);
    const before = await money(world);
    expect(before.portal.length).toBeGreaterThan(0);
    await link(world, queued, { kind: "trip", tripId: trips[0] });
    expect(await money(world)).toEqual(before);
    await link(world, queued, { kind: "trip", tripId: trips[1], openLinkId: (await openDecision(queued.lineId)).id });
    expect(await money(world)).toEqual(before);
    await undo(world, queued, (await openDecision(queued.lineId)).id, "Testing totals.");
    expect(await money(world)).toEqual(before);
    await link(world, queued, { kind: "no_trip", tripId: null });
    expect(await money(world)).toEqual(before);
    const fresh = await owner.query<{ fresh: boolean }>(`SELECT rules_run_is_fresh($1, $2) AS fresh`, [world.customerId, runId]);
    expect(fresh.rows[0]?.fresh).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  type LineRef = { lineId: string; invoiceId: string; invoiceRevision: string; lineRevision: string };

  /** Two no-B/L trips for KEY (January and March), and a third invoice whose line overlaps both: queued. */
  async function ambiguous(name: string): Promise<{ world: World; queued: LineRef; trips: string[] }> {
    const world = await customer(name);
    await approvedInvoice(world, { bl: null, lines: [{ from: "2026-01-01", to: "2026-01-10" }] });
    await approvedInvoice(world, { bl: null, lines: [{ from: "2026-03-01", to: "2026-03-10" }] });
    await allocateCustomer(sqlOf(app), world.customerId);
    const invoiceId = await approvedInvoice(world, { bl: null, lines: [{ from: "2026-01-08", to: "2026-03-05" }] });
    await allocateCustomer(sqlOf(app), world.customerId);
    const queued = await lineOf(invoiceId);
    expect(await allocationsOf(queued.lineId)).toEqual([]);
    // January's trip first, as the page numbers them.
    const trips = await owner.query<{ id: string }>(
      `SELECT t.id FROM "ContainerTrip" t
       JOIN "ChargeAllocation" a ON a.trip_id = t.id JOIN "ChargeLine" l ON l.id = a.charge_line_id
       WHERE t.customer_id = $1 GROUP BY t.id ORDER BY min(l.charged_from)`,
      [world.customerId],
    );
    return { world, queued, trips: trips.rows.map((row) => row.id) };
  }

  async function customer(name: string): Promise<World> {
    seq += 1;
    const row = await owner.query<{ id: string }>(`INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`, [
      `links_${seq}`,
      `Links ${name}`,
    ]);
    const customerId = required(row.rows[0]?.id);
    const sub = `sub-links-${seq}`;
    await owner.query(`INSERT INTO "PortalUser" (customer_id, cognito_sub, email) VALUES ($1, $2, $3)`, [customerId, sub, `${sub}@example.com`]);
    return { customerId, sub };
  }

  async function approvedInvoice(world: World, spec: { bl: string | null; lines: Line[] }): Promise<string> {
    const hash = (randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "")).slice(0, 64);
    const document = await owner.query<{ id: string }>(`INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 32) RETURNING id`, [
      world.customerId,
      hash,
    ]);
    const extraction = randomUUID();
    const elements = ELEMENT_KEYS.map((key) => {
      if (key === "earliest_return_date") return { key, state: "not_applicable", page: null, grounded: null };
      if (key === "bl_number" && spec.bl === null) return { key, state: "suggested_absent", page: null, grounded: null };
      if (key === "bl_number") return { key, state: "present", text: spec.bl, value: spec.bl, page: 1, grounded: true };
      return { key, state: "present", text: "seen", value: "seen", page: 1, grounded: true };
    });
    const stored = await app.query<{ id: string }>(`SELECT store_extraction($1::jsonb) AS id`, [
      JSON.stringify({
        customer_id: world.customerId,
        document_id: document.rows[0]?.id,
        invoice_number: `SYN-${extraction.slice(-4)}`,
        billing_party: "Sample",
        billed_party: "Buyer",
        currency: "USD",
        invoice_date: "2026-02-25",
        due_date: null,
        page_count: 1,
        unresolved: [],
        extraction_record: {
          extraction_policy: "extract-v1",
          extraction_id: extraction,
          page_set: { complete: true, pages: [1], pdf_page_count: 1, missing: [], duplicate: [], out_of_range: [] },
        },
        element_conflicts: [],
        header_fields: {
          invoice_number: { page: 1, grounded: true },
          billing_party: { page: 1, grounded: true },
          billed_party: { page: 1, grounded: true },
          currency: { page: 1, grounded: true },
        },
        elements,
        lines: spec.lines.map((line, index) => ({
          line_id: line.line_id ?? `ln_${index + 1}`,
          container: line.container ?? KEY,
          charge: "demurrage",
          charged_from: line.from,
          charged_to: line.to,
          days: 2,
          rate: "10.00",
          amount: "20.00",
          currency: "USD",
          grounded: true,
          container_page: 1,
          charge_page: 1,
          from_page: 1,
          to_page: 1,
          days_page: 1,
          rate_page: 1,
          amount_page: 1,
          field_grounded: { container: true, charge: true, charged_from: true, charged_to: true, days: true, rate: true, amount: true },
          occurrence_ids: null,
          predecessor_line_ids: null,
        })),
      }),
    ]);
    const invoiceId = required(stored.rows[0]?.id);
    await app.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, 1)`, [world.customerId, invoiceId, ADA.sub]);
    await reapprove(world, invoiceId);
    return invoiceId;
  }

  /** Approves the invoice at its current revision (test seeding, as the other DB tests do). */
  async function reapprove(world: World, invoiceId: string): Promise<void> {
    const hash = await owner.query<{ sha256: string }>(`SELECT d.sha256 FROM "Invoice" i JOIN "Document" d ON d.id = i.document_id WHERE i.id = $1`, [invoiceId]);
    await seedApproval(owner, world.customerId, {
      document_hash: hash.rows[0]?.sha256,
      invoice_id: invoiceId,
      outcome: "approved",
      review_policy: "review-v1",
      party_id: "sample_line",
      decided_by: "Ada",
    });
    const approved = await owner.query<{ ok: boolean }>(`SELECT invoice_is_approved($1, $2) AS ok`, [world.customerId, invoiceId]);
    expect(approved.rows[0]?.ok).toBe(true);
  }

  async function tripFor(world: World, container: string, from: string): Promise<string> {
    const invoiceId = await approvedInvoice(world, { bl: `BL-${container}`, lines: [{ container, from, to: from }] });
    await allocateCustomer(sqlOf(app), world.customerId);
    const row = await owner.query<{ trip_id: string }>(
      `SELECT a.trip_id FROM "ChargeAllocation" a JOIN "ChargeLine" l ON l.id = a.charge_line_id WHERE l.invoice_id = $1`,
      [invoiceId],
    );
    return required(row.rows[0]?.trip_id);
  }

  async function lineOf(invoiceId: string, lineId = "ln_1"): Promise<LineRef> {
    const row = await owner.query<{ id: string; line_revision: string; invoice_revision: string }>(
      `SELECT l.id, l.since_revision::text AS line_revision, i.review_revision::text AS invoice_revision
       FROM "ChargeLine" l JOIN "Invoice" i ON i.id = l.invoice_id WHERE l.invoice_id = $1 AND l.line_id = $2`,
      [invoiceId, lineId],
    );
    const found = required(row.rows[0]);
    return { lineId: found.id, invoiceId, invoiceRevision: found.invoice_revision, lineRevision: found.line_revision };
  }

  async function linesOf(invoiceId: string): Promise<LineRef[]> {
    const rows = await owner.query<{ line_id: string }>(`SELECT line_id FROM "ChargeLine" WHERE invoice_id = $1 ORDER BY line_id`, [invoiceId]);
    return Promise.all(rows.rows.map((row) => lineOf(invoiceId, row.line_id)));
  }

  function linkInput(world: World, line: LineRef): LinkInput {
    return {
      customerId: world.customerId,
      lineId: line.lineId,
      invoiceRevision: line.invoiceRevision,
      lineRevision: line.lineRevision,
      openLinkId: null,
      kind: "no_trip",
      tripId: null,
      reason: "Same booking as the January invoice.",
    };
  }

  async function link(
    world: World,
    line: LineRef,
    choice: { kind: "trip" | "no_trip"; tripId: string | null | undefined; openLinkId?: string; reason?: string },
  ) {
    return linkLine(
      sqlOf(app),
      {
        ...linkInput(world, line),
        kind: choice.kind,
        tripId: choice.tripId ?? null,
        openLinkId: choice.openLinkId ?? null,
        ...(choice.reason === undefined ? {} : { reason: choice.reason }),
      },
      ADA,
    );
  }

  async function undo(world: World, line: LineRef, linkId: string, reason: string) {
    const fresh = await lineOf(line.invoiceId, await lineKey(line.lineId));
    return undoLink(sqlOf(app), { customerId: world.customerId, linkId, invoiceRevision: fresh.invoiceRevision, lineRevision: fresh.lineRevision, reason }, ADA);
  }

  async function documentOf(invoiceId: string): Promise<string> {
    const row = await owner.query<{ document_id: string }>(`SELECT document_id FROM "Invoice" WHERE id = $1`, [invoiceId]);
    return required(row.rows[0]).document_id;
  }

  async function lineKey(chargeLineId: string): Promise<string> {
    const row = await owner.query<{ line_id: string }>(`SELECT line_id FROM "ChargeLine" WHERE id = $1`, [chargeLineId]);
    return required(row.rows[0]?.line_id);
  }

  type LinkRowT = {
    id: string;
    kind: string;
    trip_id: string | null;
    allocation_id: string | null;
    reason: string;
    assessment: unknown;
    decided_by_sub: string;
    decided_by_name: string;
    decided_event_id: string;
    supersedes_id: string | null;
    ended_at: Date | null;
    ended_kind: string | null;
  };

  async function openDecision(chargeLineId: string): Promise<LinkRowT> {
    return required(await openOrNull(chargeLineId));
  }

  async function openOrNull(chargeLineId: string): Promise<LinkRowT | null> {
    const row = await owner.query<LinkRowT>(`SELECT * FROM "ChargeLineLink" WHERE charge_line_id = $1 AND ended_at IS NULL`, [chargeLineId]);
    return row.rows[0] ?? null;
  }

  async function lastEnded(chargeLineId: string): Promise<Record<string, unknown>> {
    const row = await owner.query(`SELECT * FROM "ChargeLineLink" WHERE charge_line_id = $1 AND ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT 1`, [chargeLineId]);
    return required(row.rows[0]);
  }

  async function linkRow(id: string): Promise<Record<string, unknown>> {
    const row = await owner.query(`SELECT * FROM "ChargeLineLink" WHERE id = $1`, [id]);
    return required(row.rows[0]);
  }

  async function countLinks(customerId: string): Promise<number> {
    const row = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "ChargeLineLink" WHERE customer_id = $1`, [customerId]);
    return row.rows[0]?.n ?? 0;
  }

  async function eventCount(customerId: string): Promise<number> {
    const row = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "AuditEvent" WHERE customer_id = $1`, [customerId]);
    return row.rows[0]?.n ?? 0;
  }

  async function allocationsOf(chargeLineId: string): Promise<{ match: string; stale: boolean }[]> {
    const rows = await owner.query<{ match: string; stale: boolean }>(
      `SELECT match, stale FROM "ChargeAllocation" WHERE charge_line_id = $1 ORDER BY created_at, stale DESC, id`,
      [chargeLineId],
    );
    return rows.rows;
  }

  async function invoiceRevision(invoiceId: string): Promise<string> {
    const row = await owner.query<{ r: string }>(`SELECT review_revision::text AS r FROM "Invoice" WHERE id = $1`, [invoiceId]);
    return required(row.rows[0]?.r);
  }

  async function containerRows(world: World): Promise<ContainerRow[]> {
    return (await readContainers(sqlOf(app))).filter((row) => row.customerId === world.customerId);
  }

  /** A published, fresh rules run with one validated finding on the queued line. */
  async function insertFindingOn(world: World, line: LineRef): Promise<string> {
    const approved = await owner.query<{ id: string; review_revision: string }>(
      `SELECT id, review_revision::text AS review_revision FROM "Invoice" WHERE customer_id = $1 AND invoice_is_approved(customer_id, id) ORDER BY id`,
      [world.customerId],
    );
    const eligibility = await owner.query<{ v: string }>(`SELECT eligibility_revision::text AS v FROM "Customer" WHERE id = $1`, [world.customerId]);
    const run = await owner.query<{ id: string }>(
      `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records) VALUES ($1, 'rules', clock_timestamp(), $2::jsonb) RETURNING id`,
      [
        world.customerId,
        JSON.stringify({
          failed: false,
          money_policy: "money-v1",
          review_policy: "review-v1",
          eligibility_revision: eligibility.rows[0]?.v,
          inputs_loaded_at: new Date().toISOString(),
          invoice_ids: approved.rows.map((row) => row.id),
          invoice_revisions: Object.fromEntries(approved.rows.map((row) => [row.id, row.review_revision])),
        }),
      ],
    );
    const runId = required(run.rows[0]?.id);
    const status = await owner.query<{ id: string }>(
      `INSERT INTO "FindingStatus" (customer_id, invoice_id, rule, ground, part, line_key, status)
       VALUES ($1, $2, 'R3', 'billing_error', 'lines', 'ln_1', 'validated') RETURNING id`,
      [world.customerId, line.invoiceId],
    );
    await owner.query(
      `INSERT INTO "Finding" (customer_id, invoice_id, processing_run_id, rule, rule_version, ground, citations, line_ids, expected, actual,
         disputable_amount, currency, evidence, explain, convention, finding_status_id, time_limit, defense_only, party_kind)
       VALUES ($1, $2, $3, 'R3', 1, 'billing_error', '["46 CFR 541.7"]'::jsonb, '["ln_1"]'::jsonb, 'free', 'billed', 20.00, 'USD', '[]'::jsonb,
         'day0', 'day0', $4, 'open', false, 'ocean_carrier')`,
      [world.customerId, line.invoiceId, runId, status.rows[0]?.id],
    );
    await owner.query(`INSERT INTO "PublishedRun" (customer_id, processing_run_id, published_by) VALUES ($1, $2, 'Ada')`, [world.customerId, runId]).catch(() => undefined);
    return runId;
  }

  /** Everything money-shaped a staff or portal reader computes for this customer. */
  async function money(world: World): Promise<{ lines: unknown[]; findings: unknown[]; statuses: unknown[]; runs: unknown[]; invoices: unknown[]; portal: unknown[] }> {
    const q = async (text: string, values: unknown[]) => (await owner.query(text, values)).rows;
    return {
      lines: await q(`SELECT id, container, charged_from, charged_to, amount, currency, retired FROM "ChargeLine" WHERE customer_id = $1 ORDER BY id`, [world.customerId]),
      findings: await q(`SELECT id, disputable_amount, line_ids FROM "Finding" WHERE customer_id = $1 ORDER BY id`, [world.customerId]),
      statuses: await q(`SELECT id, status FROM "FindingStatus" WHERE customer_id = $1 ORDER BY id`, [world.customerId]),
      runs: await q(`SELECT id, rules_run_is_fresh(customer_id, id) AS fresh FROM "ProcessingRun" WHERE customer_id = $1 ORDER BY id`, [world.customerId]),
      invoices: await q(
        `SELECT id, review_revision, approved_revision, invoice_is_approved(customer_id, id) AS approved FROM "Invoice" WHERE customer_id = $1 ORDER BY id`,
        [world.customerId],
      ),
      portal: await portalRows(world),
    };
  }

  /** The portal's own container, overview and money functions, read in a portal transaction for this customer. */
  async function portalRows(world: World): Promise<unknown[]> {
    await owner.query("BEGIN");
    try {
      await owner.query("SELECT set_config('app.customer_id', $1, true)", [world.customerId]);
      const rows: unknown[] = [];
      for (const text of [
        `SELECT * FROM portal_container_lines($1) ORDER BY 1, 2, 3`,
        `SELECT * FROM portal_container_facts($1) ORDER BY 1, 2`,
        `SELECT * FROM portal_container_findings($1) ORDER BY 1, 2`,
        `SELECT * FROM portal_overview($1) ORDER BY 1`,
        `SELECT * FROM portal_money_totals($1)`,
      ]) {
        rows.push(...(await owner.query(text, [world.sub])).rows);
      }
      rows.push(...(await owner.query(`SELECT * FROM portal_finding_view($1) ORDER BY 1, 2`, [world.customerId])).rows);
      return rows;
    } finally {
      await owner.query("COMMIT");
    }
  }

  async function connectApp(): Promise<Client> {
    const client = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    await client.connect();
    return client;
  }
});

function sqlOf(client: Client): ReviewSql {
  return {
    async query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      const result = await client.query(text, values === undefined ? undefined : [...values]);
      return { rows: result.rows as T[] };
    },
  };
}

function required<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new Error("missing row");
  return value;
}

async function expectDenied(pending: Promise<unknown>): Promise<void> {
  try {
    await pending;
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : "";
    expect(["42501", "P0001"]).toContain(code);
    return;
  }
  throw new Error("the write was allowed");
}
