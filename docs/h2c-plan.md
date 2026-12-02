# H2c: Staff review actions and lifting the approval freeze

Plan only. No code in this pull.

H2a and H2b are merged and deployed. The database can store and enforce a proper review, but staff have no screens to do it, so approval is still frozen in two places: `approvalPaused()` in `packages/dd-core/src/rules/moneyPolicy.ts`, and the first-line `RAISE` in `approve_invoice` (`20261202140000_review_approval`). H2c builds the staff actions and then lifts the freeze.

This plan was written after reading `docs/h2b-plan.md` (including its "Notes for H2c"), the review screens under `apps/dd-web/src/app/(signed-in)/review/`, `review-data.ts`, `review-ready.ts`, `finding-status.ts`, the session code, and the functions in `20261202120000_review_storage` and `20261202140000_review_approval`.

Out of scope: re-reading old invoices (H4), report and portal invoice identity (H3), tenant keys (H5), the date convention, and any reskin.

## 1. What the code does today

These are the facts the plan builds on. Each one is something H2c has to change or work around.

1. **The session has no Cognito `sub`.** `Session` is `{ name }`. `encodeSession` stores `name`, `exp`, and `mfa`. `sessionFromClaims` and `verifyIdToken` in `cognito.ts` return only a display name. Every review write passes `session.name` as the actor.
2. **"Viewed" pages are tracked in the browser, not stored.** `PdfPane` calls `onViewed` whenever a page finishes drawing, and the toolbar shows "N of M viewed". `approveInvoice(invoiceId, acknowledgedPages)` takes that list from the client. Nothing calls `acknowledge_invoice_page`.
3. **`acknowledge_invoice_page` is not idempotent.** A second call for the same page raises a unique violation on `(extraction_id, reviewer_sub, page)`.
4. **There is no "verify" write.** `record_element_state` keeps `verification_status` unchanged for a present value (`ELSE verification_status`) and leaves the snapshot alone. A "Text is right" with no change writes only an audit row. A correction bumps `field_version` but keeps the old status, so a corrected field still says `automatic` or `ungrounded` and its snapshot no longer matches. That fails closed, but no screen action can make the field ready.
5. **Nothing writes header verification after extraction.** `Invoice.header_verification` is set by `store_extraction` and the backfill only. No function corrects the invoice number, billing party, billed party, or currency. The backfill gave every pre-existing header field a null page, and `header_field_ready` needs a page.
6. **`apply_line_edits` cannot verify, cannot change a page, and cannot resolve fragments.** Updates accept values only, not `*_page`. It never touches `Invoice.unresolved`. Inserted lines get `field_verification(NULL, …)`, which is `needs_reground`, so a line created by a join could never be approved. Its audit row uses the literal actor `'review'`.
7. **Conflict picks have no reason and no actor.** `ElementConflictPick` stores key, page, value, and time. The review screen does not show `element_conflicts` at all.
8. **The approve command never reaches `approve_invoice`.** `recordApproval` in `review-data.ts` builds an old-style decision and calls `insertDecision`. The `review_v1_guard` trigger would refuse that insert for `review-v1`. `approve_invoice(p_customer, p_invoice, p_reviewer)` takes no expected revision.
9. **The approval event carries the carrier.** `recordApproval` stamps `party_id` and `settings_version`. `findings-data.ts`, `billing-party.ts` (`shownPartyId`), and the worker's `report/load.ts` read `party_id` from the approval event. `approve_invoice` writes neither. `savedDecisionSchema` is a strict object, so any new payload key that is not added to it makes readers silently skip the approval event.
10. **Readiness is a boolean.** `invoice_review_ready` returns true or false, and `invoiceReviewReady` in `review-ready.ts` mirrors it. Neither says why. The decision bar's `openCount` comes from the old replay (`presentReview`), not from the stored verification state.
11. **Authorization has no actor and no staff action.** `FindingAuthorization` has `created_at` but no actor. Nothing in TypeScript calls `set_finding_authorization`, so send and acceptance would refuse every finding even after the lift. `mismatch_note` is set by `apply_line_edits` and never cleared.
12. **A finding status in `approved` has no staff exit.** `STAFF_EDGES.approved` is empty. If a later run no longer produces that finding, staff cannot drop it.
13. **The money paths check `approvalPaused()` in TypeScript.** `review-data.ts`, `finding-status.ts` (acceptance and send), `report/export.ts`, `publish.ts`, and the worker's `report/run.ts`.
14. **"CarrierNo settings yet".** In `decision-bar.tsx`, the label text `Carrier` is followed directly by `<span>No settings yet.</span>` with no space, and the sentence has no link to the settings page.

## 2. Reviewer identity

The reviewer is the Cognito `sub` from the signed session cookie. It is never read from a form, a header, or a URL.

- `sessionFromClaims` and `verifyIdToken` return `{ name, sub }`. `sub` must be a non-empty string of at most 200 characters, or sign-in fails.
- `encodeSession` stores `sub`. `openSession` returns `{ name, sub: string | null }`. An old cookie without `sub` still opens, so staff can read.
- A new `requireReviewer()` in `session.ts` returns `{ name, sub }`, or refuses with `Sign in again to review invoices.` Every review write and every money action that records an actor calls it: acknowledge, verify, correct, pick, join, dismiss, add line, approve, authorize.
- Stored identity: `reviewer_sub` on acknowledgements, `approved_by` on the invoice, and a new `reviewer_sub` key in the approval event. The display name stays in `decided_by` and the audit `actor`, so screens read as they do today.

## 3. "Reviewed this page"

- The PDF pane gets one explicit button under the page: **Mark page N reviewed**. It calls a server action that reads the session `sub` and calls `acknowledge_invoice_page(customer, invoice, sub, page)`. The extraction id is read inside the function from `Invoice.extraction_record`, not sent by the client.
- Page navigation, drawing, scrolling, and search record nothing. `onViewed` and the "viewed" count are removed.
- The toolbar shows `Reviewed N of M pages`, counting only the current reviewer's rows for the current extraction. Under it, one line: `Marking a page reviewed is your statement that you checked it. It is not proof that it was read.`
- A reviewed page shows `Reviewed by you` in place of the button. There is no un-review: the table is insert-only and the plan does not add a delete.
- `acknowledge_invoice_page` becomes idempotent: `ON CONFLICT (extraction_id, reviewer_sub, page) DO NOTHING`. It still does not bump `review_revision` or `eligibility_revision`.
- Acknowledgements are scoped to the extraction, not the revision. Verifying, correcting, picking, joining, and dismissing do not ask for pages again. A new extraction (H4) starts at zero.
- Another reviewer's acknowledgements do not count for you. `invoice_review_ready` already filters by `reviewer_sub`. The pane shows only yours.
- Final approval attests the exact revision: the approval event stores `review_revision`, `extraction_id`, and the acknowledged pages (section 9).

## 4. Verify or correct each field

### Fields covered

- 20 elements (`ElementValue`).
- 4 header fields: invoice number, billing party, billed party, currency (`Invoice.header_verification`).
- 7 line fields on each live line: container, charge type, charged from, charged to, days, rate, amount (`ChargeLine.field_verification`).

### Status shown on screen

Every field shows its stored status, not the old replay pill:

| Stored status | Label | Tone |
| --- | --- | --- |
| `automatic` | Found on page N | settled |
| `verified` | Verified on page N | settled |
| `corrected` | Corrected, page N | settled |
| `confirmed_absent` | Confirmed missing | settled |
| `not_applicable` | Export only | export |
| `ungrounded` | Check against the page | flag |
| `needs_reground` | Read before the new checks | flag |
| any status whose snapshot no longer matches | Changed since it was checked | flag |

The last row is computed from the same snapshot comparison the readiness check uses.

### Actions

- **Verify**: the value is right on this page. Stores status `verified` and a snapshot of the current value, page, field version, and extraction. If the field has no page, the form asks for one; adding a page is a page change, so the field version goes up first and the snapshot is taken after.
- **Correct**: a new value and a page, both required. Updates the value and page, bumps that field's version once, sets status `corrected`, and stores the snapshot of the new value.
- `automatic` fields can also be verified or corrected. Correcting one never sets `automatic` (H2b section 10).
- `needs_reground` fields offer no action. The field and the invoice show: `This invoice was read before the new checks. It has to be read again before it can be approved.` There is no button. Re-reading is H4.
- An `unreadable` element offers Correct only (value plus page), which makes it `present` and `corrected`. Printed text on an unreadable element is never verified.
- `suggested_absent` keeps the existing pair: Confirm missing, or It's on the page (which is a correction with a page).

### Validity

A verification stays valid while its own field's value, page, extraction id, and field version are unchanged. That is exactly `field_snapshot_matches`. Changing one field bumps only that field's version, so other fields' verifications stay valid. Every review write bumps `review_revision`, so any edit clears a current approval (`approved_revision` no longer equals `review_revision`) without touching other fields' verifications.

### Database changes (H2c-1 migration)

The standing rule is that review rows are written only through `store_extraction`, `record_element_state`, and `apply_line_edits`. H2c keeps that rule and extends two of them rather than adding a fourth writer.

- **`record_element_state`** gains trailing parameters with defaults: `p_verification text DEFAULT NULL` (`'verify'` or `'correct'`), `p_reviewer_sub text DEFAULT NULL`, `p_reason text DEFAULT NULL`. Adding parameters needs `DROP FUNCTION` and `CREATE FUNCTION` in one migration, with grants restored. With the new parameters null, the body behaves exactly as today, so the old web code keeps working during rollout.
  - `verify`: refuses unless the state is `present`, the page is in the page set, and the status is not `needs_reground`. Sets `verified` and the snapshot. A verify of an already-valid `verified` field with no change is a no-op and does not bump.
  - `correct`: requires a value and a page in the page set. Sets `corrected` and the snapshot.
  - A verification-only change bumps `review_revision` and `eligibility_revision` once and writes one version row (H2b section 9 and the part 2 corrections).
  - Correcting a `needs_reground` element is refused with the reground sentence. Its value cannot be checked against a grounding result the database never stored.
- **`apply_line_edits`** gains new keys in its JSON argument. Old callers send none of them and get today's behaviour.
  - `actor` and `reviewer_sub` at the top level, required whenever any new key below is present. They replace the literal `'review'` in the audit row when present.
  - `updates[].<field>_page`: a page change bumps that field's version, the same as a value change. `bump_changed_fields` gets the page comparison.
  - `verify[]`: `{ invoice_id, line_id, field }`. Sets `verified` and the snapshot for that field.
  - `updates[].verification`: `'correct'` marks every field that changed in this update as `corrected` with a fresh snapshot.
  - `header[]`: `{ invoice_id, field, action: 'verify' | 'correct', value?, page }` for the four header fields. This lives in `apply_line_edits` because a currency correction has to change every live line's currency in the same operation (a line currency must equal the invoice currency, so neither can change alone). A currency correction updates `Invoice.currency` and every live line's `currency` together, writes their versions, and does not touch the seven line-field verifications, since `currency` is not one of them.
  - Fragment and add-line keys are in sections 6 and 7.
  - A `header` correction of invoice number, billing party, or billed party does not change identity elsewhere. Report and portal identity are H3.

## 5. Element conflicts

`Invoice.element_conflicts` holds non-identity conflicts: one element read with different text on different pages. Identity conflicts never become invoices; the worker refuses them and the manual list says `Split the PDF. Each invoice is its own file.` That message stays.

- The element row shows `Pages disagree` (flag tone) until a pick exists.
- Selecting it lists every candidate: page number and the text exactly as stored, each with **Show page** (moves the PDF pane) and a radio button. No radio is selected by default.
- A required **Reason** field. **Use this value** stays disabled until a candidate and a reason are chosen.
- The action calls `record_element_state` with `p_pick = { page, value }` and the same text and page as the saved value. The database already refuses a pick whose saved text and page are not that candidate, and refuses a second pick.
- The pick also verifies the element: status `verified`, snapshot of the picked text and page. The reviewer has just compared the candidates on their pages.
- The H2c-1 migration adds `ElementConflictPick.reason text` and `picked_by text` (the `sub`), with `CHECK (reason IS NOT NULL AND btrim(reason) <> '' AND picked_by IS NOT NULL) NOT VALID`, so any row written before the migration is kept and every new row must have both. Production has no pick rows today, because nothing in TypeScript passes `p_pick`.
- If the picked value turns out to be wrong, staff use Correct. That is a correction with its own verification record. The pick and the original conflict stay.

## 6. Line pieces (fragments)

`Invoice.unresolved` is the array of fragments from `stitch`. Each has `kind` (`open_head` or `orphan_tail`), `page`, `occurrence_id`, an optional `suggested_with`, and the text fields it carried.

### Screen

A **Line pieces** section on the review screen, under Charge lines, shown when `unresolved` is not empty:

- One row per piece: page, kind (`Start of a line` or `End of a line`), and every field it carries (container, charge type, dates, days, rate, amount).
- **Show page** moves the PDF pane.
- A piece with `suggested_with` shows `Looks like it continues on page N` and **Join with page N piece**. That posts both occurrence ids.
- **Join manually**: choose a start piece and an end piece from the unresolved list. Only an `open_head` with a container and no amount can start; only an `orphan_tail` with an amount and no container can end. The same checks as `ReviewSession.join` in `dd-core`.
- A joined line that would lack a required value (charge type, dates, days, or rate) asks for it with a page before saving. Those become `corrected` fields.
- **Dismiss** (section 6.2).
- A piece with no `occurrence_id` (an invoice read before occurrence ids existed) shows the reground sentence and offers no action, because it cannot be named exactly.

### Join

- `apply_line_edits` gets `fragments[]`: `{ invoice_id, action: 'join', head: <occurrence_id>, tail: <occurrence_id>, fill?: {...} }`.
- Inside the function: both occurrence ids must be in the invoice's current `unresolved` array, distinct, and the right kinds. Otherwise `That line piece is not on this revision. Reload it and try again.` Together with the expected `review_revision`, this rejects any command whose fragment is not in the current revision.
- The function inserts the new line (next `ln_N`), sets `occurrence_ids` to `[head, tail]`, writes the origin row, removes both pieces from `unresolved`, and bumps once.
- The new line's fields start as `ungrounded`, not `needs_reground`. The text came from an extract-v1 read, but the per-fragment grounding was not stored. `ungrounded` means staff verify each field against its page, which they can do. `needs_reground` would be a dead end.

### Dismiss

A dismissal must mean the piece is established as not an outstanding charge. It is not a way to clear something inconvenient. The screen makes that explicit:

- **Dismiss** opens a short form with this sentence at the top: `Dismiss only if this piece is not a charge the customer owes. It will be left out of every check and every claim.`
- A required choice of why, with no default:
  - `It is not a charge` (a heading, subtotal, note, or carried-forward balance)
  - `It is already counted in line …` (a select of live line ids; required with this choice)
  - `It is printed twice` (a select of the other piece or line; required)
- A required note of at least 10 characters.
- A piece that carries an amount shows that amount in the form and in a **Dismissed pieces** list that stays on the review screen after the dismissal, with page, amount, reason, and who dismissed it.
- On the finding page, an R4 total finding on an invoice with a dismissed amount-bearing piece lists that piece, so whoever validates the claim sees it.
- `apply_line_edits` `fragments[]`: `{ invoice_id, action: 'dismiss', occurrence: <id>, basis, basis_ref?, note }`. The function checks the occurrence is in the current `unresolved`, the basis is one of the three, `basis_ref` names a live line or another piece when required, and the note is present. It removes the piece from `unresolved`, appends `{ occurrence_id, kind, page, fields, basis, basis_ref, note, reviewer_sub, at }` to a new append-only column `Invoice.dismissed_fragments jsonb NOT NULL DEFAULT '[]'`, and bumps once. A trigger refuses any change that removes or rewrites an entry of `dismissed_fragments`.
- Dismissal is not undoable on screen. If it was wrong, staff use Add a missed line (section 7) with the piece's values and page.

## 7. Charge type and line edits

- Every charge line row shows its charge type: `Demurrage` or `Detention`, with the field's status beside it. Today the line row does not show it at all.
- Each line row expands to its seven fields, each with its value, page, status, and Verify or Correct. Charge type is corrected with a two-option select plus a page.
- A charge-type, container, or date change already marks the current allocation stale (H2b section 8). Unchanged.
- A line's currency must equal the invoice's. The database already refuses otherwise. The line form has no currency control; the invoice currency is changed through the header (section 4).
- **Add a missed line**: a form with all seven fields, each with a page. It calls `apply_line_edits` `insert[]` with `verification: 'correct'`, so every field is stored `corrected` with a snapshot. This is the clearing action for an invoice with no live lines and for a wrongly dismissed piece.
- **Remove this line**: for a line the model read that is not a charge on the invoice. Without it, a line that is not on the page could never be verified, and the invoice would be stuck. It uses the existing `retire[]` in `apply_line_edits`, with the same rules as dismissing a piece: a sentence that removing means the line is not a charge the customer owes, a required basis (`It is not a charge`, `It is printed twice` with the other line named), and a required note. The retired line stays stored and is listed under **Removed lines** on the review screen with its amount, reason, and who removed it. `apply_line_edits` gets `retire[].basis`, `basis_ref`, and `note`, required whenever `reviewer_sub` is present, and records them in its audit row.

## 8. Readiness reasons

The approve button must say exactly why it is disabled, from the same checks the database uses.

- New SQL function `invoice_review_blockers(p_invoice uuid, p_reviewer text) RETURNS jsonb`, `STABLE SECURITY DEFINER`, granted to `dd_app`. It runs every check `invoice_review_ready` runs today, in the same order, and collects a blocker instead of returning early. Each blocker is `{ kind, target, pages? }`.
- `invoice_review_ready` becomes `SELECT COALESCE(jsonb_array_length(invoice_review_blockers(p_invoice, p_reviewer)) = 0, false)`. A null result is a refusal.
- `review-ready.ts` gets `reviewBlockers(input)`, returning the same list. `invoiceReviewReady` becomes `reviewBlockers(input).length === 0`.
- The existing agreement test in `review-approval.test.ts` ("agrees with invoice_review_ready, including page, value, coverage, and missing rows") is extended to compare the full blocker list, kind by kind and target by target, on every fixture.
- The review page reads blockers from the SQL function, so the screen cannot drift from the database. The TypeScript version stays as the tested mirror.
- The decision bar replaces `N elements need a decision` with a grouped list, each item a link that selects the field or moves the PDF pane:
  - `Mark pages reviewed: 3, 7, 12`
  - `Check against the page: Invoice number, Rate on line ln_2`
  - `Changed since it was checked: Total due`
  - `Pick which page is right: Free time days`
  - `Join or dismiss line pieces: 2`
  - `Confirm missing or mark present: Dispute contact`
  - `Enter the value: Rates (unreadable)`
  - `This invoice has no charge lines.`
  - the reground sentence, alone, when any blocker is `needs_reground`

Blocker kinds: `invoice_not_extract_v1`, `page_set_incomplete`, `page_not_acknowledged`, `header_field`, `element_missing_row`, `element_field`, `line_field`, `line_currency`, `no_live_lines`, `fragment_unresolved`, `conflict_unpicked`. Each `*_field` blocker carries the stored status, so the screen can tell `ungrounded`, `needs_reground`, and a stale snapshot apart.

## 9. Approval

### Command

- `approve_invoice` gets a new signature: `(p_customer uuid, p_invoice uuid, p_reviewer_sub text, p_reviewer_name text, p_expected bigint, p_party_id text, p_settings_version integer)`. The 3-argument version is dropped in the same migration, so the `review_v1_guard` lookup of the function's owner still finds exactly one function.
- Order inside: the pause `RAISE` (until H2c-3), names present, lock customer, lock invoice, `review_revision IS DISTINCT FROM p_expected` refuses with `This invoice changed. Reload it and try again.`, `invoice_review_ready(p_invoice, p_reviewer_sub) IS NOT TRUE` refuses with `This invoice is not ready for approval.`, party present and a `Biller` row for this customer has that `party_id`, then write.
- No live charge lines is already a readiness failure (`no_live_lines`).
- The write sets `approved_revision`, `approved_by` (the `sub`), and `approved_at`, and inserts the `review-v1` event with: `document_hash`, `element_key: 'charge_lines'`, `outcome: 'approved'`, `decided_by` (name), `decided_at`, `review_policy`, `invoice_id`, `party_id`, `settings_version`, and new keys `reviewer_sub`, `review_revision`, `extraction_id`, `acknowledged_pages`. Those four keys are added to `savedDecisionSchema` as optional, so readers keep parsing the event.
- The server action:
  1. `requireReviewer()`.
  2. Reads `reviewRevision` from the form. The page renders it into the form at load time, so an older tab carries an older number.
  3. Opens a transaction, locks the customer (the H2b lock order), reads the settings and chosen billing party with the existing checks and sentences (`This customer has no settings.`, `Choose a billing party before approving.`, `That billing party is not in the current settings.`).
  4. Calls `approve_invoice` with the session `sub` and name, the form's expected revision, and the party.
  5. Commits, then runs allocation and the rules run as today.
- `recordApproval` stops calling `approvalDecision` and `insertDecision`. The old path is deleted.
- The TypeScript `approvalPaused()` check stays first in the action until H2c-3.

### Readers that must keep working

`invoice_is_approved` is unchanged. These readers already use it and are rechecked by test: rules run invoice set, freshness, allocation, findings data, invoice list, report export, reissue, review queue. The readers of `party_id` (`findings-data.ts`, `billing-party.ts`, worker `report/load.ts`) get the party from the new event. `screen-data.ts` shows `approvedAt` from the latest `review-v1` event only when `invoice_is_approved` is true; unchanged.

### After approval

- The review screen shows `Approved at revision N by <name>.`
- Corrections stay possible. Any review write shows `Saving this clears the approval.` above the save button on an approved invoice. After the save, `invoice_is_approved` is false, the invoice is back in the queue, the next rules run leaves it out, and any run that included it is stale for send, acceptance, export, and publish.

## 10. Re-authorizing findings

Terms: the finding **status** is the `FindingStatus.status` column (`identified`, `validated`, `approved`, `disputed`, …). The **authorization** is the stored claim (`authorized_*` columns plus a `FindingAuthorization` history row). They are separate.

### Storage (H2c-2 migration)

- `FindingAuthorization` gains `authorized_by text` (the `sub`) and `authorized_by_name text`, with `CHECK (authorized_by IS NOT NULL AND authorized_by_name IS NOT NULL) NOT VALID`. `created_at` is already the server timestamp. Production has no rows, because nothing calls `set_finding_authorization`.
- `FindingStatus` gains `authorized_by` and `authorized_at`, protected from direct writes like the other `authorized_*` columns.
- `FindingStatus` gains `sent_authorization_id uuid` referencing `FindingAuthorization`, set by send. It records which authorization the carrier actually received.
- `set_finding_authorization` gets `p_reviewer_sub` and `p_reviewer_name` (drop and recreate; no current caller). It keeps every existing check: fresh latest run, finding on that run for that status, amount and claim taken from the stored finding. It also refuses a status in `identified`, `validated`, `accepted`, `realized`, or `dropped`, and clears `mismatch_note`.

### Derived authorization state

Computed on every read against the latest finished rules run, never stored:

| State | When | Shown |
| --- | --- | --- |
| None | No `authorized_*` values | nothing extra |
| Current | The latest run is fresh, and its finding for this status and convention has the same amount, currency, convention, and claim | `Authorized <amount> by <name>, <date>` |
| Changed | Authorized, and the latest fresh run's finding differs in amount, currency, or claim | `Changed since it was authorized`, old amount, new amount, and the mismatch note if set (otherwise `The checks changed this finding.`) |
| Not found | Authorized, and the latest fresh run has no finding for this status and convention | `The latest checks no longer find this.` |
| Waiting | The latest run is stale or failed | `These checks are out of date. Run them again.` |

A new calculation never inherits an old authorization. An authorization covers one exact claim. A later run whose finding has the same amount, currency, convention, and claim is the same calculation, and the existing comparison in `assertAuthorized` accepts it. Anything different is a new calculation and starts as Changed. There is no path that copies an old authorization onto a new finding.

### Status transitions

| From | Action | To | Authorization |
| --- | --- | --- | --- |
| `validated` | Approve dispute (customer or staff instruction) | `approved` | Written in the same transaction from the latest fresh run. Refuses with `Run the checks again first` if stale. |
| `approved`, Changed | Re-authorize | `approved` | New history row, `mismatch_note` cleared |
| `approved`, Not found | Drop (new edge `approved → dropped`) | `dropped` | unchanged |
| `approved`, Current | Send | `disputed` | `sent_authorization_id` set |
| `disputed`, Changed | Re-authorize | `disputed` | New row. The carrier was sent the old claim, so acceptance caps the agreed amount at the lower of the sent and the current authorized amounts. |
| `disputed`, Current | Accept / Reject | `accepted` / `rejected` | unchanged |
| `rejected`, Changed | Re-authorize | `rejected` | New row. A re-send sends the new claim. |
| `accepted`, Changed or Not found | Drop (existing edge) | `dropped` | unchanged |
| any | A new rules run | unchanged | Never copied, never rewritten |

Send and acceptance keep refusing anything but Current. The comparison in `assertAuthorized` stays the security check. The mismatch note stays a display aid.

### Screens

- Customer findings table: a `Changed` pill (flag tone) next to the status for Changed and Not found.
- Finding page: the old and new amounts, the note, and **Re-authorize <new amount>** (or **Drop** for Not found). The button posts the status id and the run id the page rendered from. `set_finding_authorization` refuses if that run is no longer the latest fresh one.

## 11. Lifting the freeze (H2c-3)

### Changes

- Migration `…_lift_approval_pause`: `CREATE OR REPLACE FUNCTION approve_invoice(<new signature>)` with the same body minus the first `RAISE`. Nothing else.
- `moneyPolicy.ts`: `let approvalIsPaused = false`. `approvalPaused()` stays, and so does `setApprovalPausedForTests` in `dd-core/testing`. The tests that need the frozen path set it to true.
- `approvalPause.test.ts`: "starts paused in production" becomes "starts unpaused in production" and checks for `let approvalIsPaused = false`. The no-environment-variable and no-setter-outside-tests checks stay. This test's behaviour changes on purpose and is listed in the PR.
- The `approvalPaused()` checks stay in the money paths as a kill switch that tests can flip.

### Order safety

Both deploy orders are safe because a money action needs a current `review-v1` approval, and only `approve_invoice` can write one (`review_v1_guard` checks the function owner).

- **Migration first, old code running.** The database will approve, but the old code checks `approvalPaused()`, which is still true, before calling `approve_invoice`. Send, acceptance, export, and publish also refuse on `approvalPaused()`. The worker's report job refuses with the pause reason. Nothing changes until the code deploys.
- **Code first, old migration.** The code no longer pauses, so the approve action calls `approve_invoice`, which still raises `Approval is paused while review checks are updated.` The screen shows that sentence. Send, acceptance, export, and publish now run their checks, but there are no current `review-v1` approvals, so the approved set is empty and every one of them refuses through the existing freshness and money-policy checks.
- **Worker lag.** Until the worker is redeployed, report jobs refuse with the pause reason. Export from the web app queues them, and they fail closed. The owner's rollout redeploys the worker last.

### After the lift

Send, acceptance, report export, and publish work again, behind the existing checks: latest finished run only, `money-v1`, `review-v1`, matching eligibility revision, matching approved set, matching per-invoice review revisions, and (for send and acceptance) a Current authorization.

### No money on anything but a current review-v1 approval

Checked by test, one per path: send, acceptance, report export (web and worker), publish, allocation, rules run invoice set. Each refuses for:

- an invoice approved by an old event with no `review_policy`;
- an invoice with a `review-v1` event but `approved_revision` behind `review_revision`;
- an invoice with `approved_revision` set but no `review-v1` event;
- an invoice whose only `review-v1` event names another invoice's id.

## 12. Every blocking state and its clearing action

| State | Message staff see | Clearing action | Screen |
| --- | --- | --- | --- |
| Session has no `sub` | Sign in again to review invoices. | Sign in again (link) | Any review action |
| Page not reviewed by you | Mark pages reviewed: 3, 7 | Mark page N reviewed | Review, PDF pane |
| Field `ungrounded` | Check against the page: … | Verify or Correct | Review, field panel |
| Field changed since checked | Changed since it was checked: … | Verify or Correct | Review, field panel |
| Element `suggested_absent` | Confirm missing or mark present: … | Confirm missing / It's on the page | Review, decision bar |
| Element `unreadable` | Enter the value: … | Correct (value and page) | Review, decision bar |
| Field with no page | Add the page this was read from. | Verify with a page | Review, field panel |
| Conflict not picked | Pick which page is right: … | Use this value (with reason) | Review, element row |
| Unresolved line pieces | Join or dismiss line pieces: N | Join, Join manually, Dismiss | Review, Line pieces |
| No live charge lines | This invoice has no charge lines. | Add a missed line, or Join pieces | Review, Charge lines |
| No settings | No settings yet. Add them in customer settings. | Link to customer settings | Review, decision bar |
| No billing party chosen | Choose a billing party before approving. | Carrier select | Review, decision bar |
| Billing party not in settings | That billing party is not in the current settings. | Carrier select, or link to customer settings | Review, decision bar |
| Line not on the invoice | Check against the page: … (the line's fields) | Remove this line (with reason) | Review, Charge lines |
| Stale form | This invoice changed. Reload it and try again. | Reload | Review |
| Approval cleared by a correction | This invoice changed after it was approved. Approve it again. | Approve invoice | Review |
| Rules run out of date | These checks are out of date. Run them again. | Run checks | Customer page |
| Authorization Changed | Changed since it was authorized | Re-authorize | Finding page |
| Authorization Not found | The latest checks no longer find this. | Drop | Finding page |
| Approval paused (until H2c-3) | Approval is paused while review checks are updated. | None until H2c-3 ships | Review |
| `needs_reground` field or invoice | This invoice was read before the new checks. It has to be read again before it can be approved. | None (H4) | Review |
| Piece with no occurrence id | Same reground sentence | None (H4) | Review, Line pieces |
| Identity conflict | Split the PDF. Each invoice is its own file. | None (split the PDF) | Review queue, manual list |

`page_set_incomplete` and `invoice_not_extract_v1` show the reground sentence. A line currency mismatch cannot be stored, so it has no screen state.

## 13. Styling

Use the staff app's current classes (`panel`, `row`, `st`, `st warn`, `bar`, `btn`, `fld`) in `apps/dd-web/src/app/globals.css`. Do not use the new kit. B2 restyles everything afterwards.

Fix "CarrierNo settings yet": put a space between the label and the sentence, and make the sentence `No settings yet. Add them in customer settings.` with the last three words linking to `/customers/<id>/settings`. This is in H2c-1.

## 14. Tests

Database tests run against CI's Postgres. They cannot run in a cloud session without it, so each PR's report will say which ran locally.

### H2c-1

- Several `ungrounded` fields (two elements, one header field, two line fields) verified one at a time. After each, the blocker list shrinks by exactly that field, other verifications stay valid, and the TypeScript and SQL blocker lists match.
- A 20-page invoice: acknowledge all 20 pages once, then three confirmed absences, two element corrections, a line correction, a conflict pick, a join, and a dismissal. No page is acknowledged again, and the blocker list ends empty while the button still shows the pause sentence.
- Another reviewer's acknowledgements do not count: reviewer A marks all pages; reviewer B's blocker list still names every page.
- Navigating pages in the PDF pane writes no `PageAcknowledgement` row (component test with the action mocked and asserted not called).
- `acknowledge_invoice_page` twice for the same page succeeds and stores one row.
- A verification stays valid after an edit to a different field, and becomes stale after a page-only change to its own field.
- A currency correction updates the invoice and every live line in one operation, with one bump.
- Conflict pick: with no candidate chosen the action is refused; a pick without a reason is refused; a pick whose saved text or page differs is refused by the database.
- Join with `suggested_with`, join manually, and dismiss each go through `apply_line_edits`; a command naming an occurrence id that is not in the current `unresolved` is refused; a stale expected revision is refused.
- A dismissal without a basis or note is refused, and the dismissed piece stays listed.
- A joined line's fields start `ungrounded` and can be verified to ready.
- Add a missed line clears `no_live_lines`. Remove this line without a basis or note is refused, and the removed line stays listed.
- The old 10-argument `record_element_state` call still works after the migration (rollout window).
- A session without `sub` can load the review page and is refused on every write.
- "CarrierNo settings yet" renders with the space and the link.
- Each new H2c-1 blocking state cleared by its action (one test per row in section 12 that H2c-1 adds).

### H2c-2

- An approval through the real server action reaches `approve_invoice` and comes back with the pause sentence from the database (TypeScript pause switched off with the test seam, SQL `RAISE` still in place).
- An old form is refused: load at revision N, make a correction (revision N+1), submit the old form's approve; refused with the reload sentence.
- `approve_invoice` with no live lines, with another reviewer's acknowledgements only, and with a missing party, each refused.
- The approval event parses with `savedDecisionSchema`, and findings data, billing party, and the worker report loader read its `party_id`.
- A re-authorization after a cross-invoice change: authorize a finding on invoice B, correct invoice A so the next run changes B's finding, see Changed with old and new amounts, re-authorize on the new run, and see send accept the new claim. The history keeps both rows with actor and timestamp.
- Re-authorize refuses a run that is no longer the latest fresh run.
- A disputed finding re-authorized at a higher amount caps acceptance at the sent amount.
- `approved → dropped` for Not found.
- Each new H2c-2 blocking state cleared by its action.

### H2c-3

- An approval through the real server action into `approve_invoice` succeeds, writes `approved_revision`, `approved_by` as the `sub`, and the event with revision, extraction id, and pages.
- A correction after approval clears it for the rules run invoice set, for freshness (send, acceptance, export, publish refuse), and for the review queue and invoice list.
- Money actions work only after a `review-v1` approval and a fresh run: send, acceptance, export, and publish each refuse before approval, refuse after approval with a stale run, and succeed after a fresh run.
- The four "not a current review-v1 approval" cases in section 11, for every money path.
- Both rollout orders: run the H2c-3 code against the H2c-2 schema and confirm approve shows the pause sentence and money actions refuse; run the H2c-2 code against the H2c-3 schema and confirm nothing approves.

### Kept

Every H1, H2a, and H2b money regression test stays as it is, including `money.test.ts`, `money.property.test.ts`, `review-storage.test.ts`, `review-revoke.test.ts`, `review-approval.test.ts`, `rules-run.test.ts`, `report.test.ts`, and the publish and send tests. Tests that change behaviour on purpose are listed in each PR: `approvalPause.test.ts` (H2c-3), the TS/SQL agreement test (extended to blocker lists, H2c-1), and "pauses every approval" in `review-approval.test.ts`, which moves to the new signature in H2c-2 and is replaced by the approval success test in H2c-3.

## 15. Split

The whole change is likely over 2,500 lines with tests. Three pulls, so the lift is small and reviewed on its own:

| Pull | Contents | Estimate |
| --- | --- | --- |
| **H2c-1** | Session `sub`, page acknowledgements, field verification and correction for elements, headers, and lines, conflict picks, line pieces, add a missed line, charge type on screen, blocker list in SQL and TypeScript, the Carrier fix. Freeze on. | ~1,600 to 1,900 |
| **H2c-2** | The approve command into the new `approve_invoice` (still raising), authorization actor and history, re-authorize, Changed and Not found states, `approved → dropped`, sent authorization, acceptance cap. Freeze on. | ~900 to 1,100 |
| **H2c-3** | Remove the `RAISE`, set `approvalPaused()` false, and the end-to-end money tests. | ~300 to 500 |

The request's example had two pulls. Moving the approve command into its own frozen pull follows the H2b note that the real approve command should call `approve_invoice` before the freeze lifts, and lets the owner confirm in production that the button reaches the database and gets the pause sentence back before anything can approve.

Every intermediate deploy stays frozen and safe:

- After H2c-1, staff can do the whole review except approve. Every blocking state H2c-1 adds has its clearing action in the same pull. The approve button stays disabled with the pause sentence.
- After H2c-2, the approve button posts to the real function and shows the pause sentence. Re-authorize exists but has nothing to act on until approvals exist.
- After H2c-3, approval and money actions work behind their checks.

## 16. Rollout

The owner applies migrations by hand. Nothing here is merged by an agent. Test with fresh synthetic uploads: pre-H2a invoices are `needs_reground` until H4.

### H2c-1

- Migration `…_review_actions`: `record_element_state` dropped and recreated with defaulted trailing parameters; `apply_line_edits` replaced (same signature); `acknowledge_invoice_page` replaced (same signature, idempotent); `invoice_review_blockers` created; `invoice_review_ready` replaced to use it; `ElementConflictPick.reason` and `picked_by`; `Invoice.dismissed_fragments` and its trigger; grants restored to `dd_app` and revoked from `PUBLIC`.
- Worker: no change. Run `pnpm worker:bundle` to confirm.
- Order: apply the migration, merge. No worker stop needed.
- Window: old web code against the new schema works, because the old calls resolve to the same behaviour. New web code against the old schema fails closed: writes return `The decision could not be saved.`, and the review page catches the missing `invoice_review_blockers` and shows `Approval checks are not available yet.`
- Staff must sign in again to get a `sub` in their cookie before they can write.
- Check afterwards: upload a synthetic invoice with an ungrounded field, a conflict, and a split line. Mark every page reviewed, verify, pick, join, and dismiss. Confirm the blocker list ends empty while approval stays paused, `review_revision` went up once per action, and no acknowledgement bumped it.

### H2c-2

- Migration `…_approve_command`: `approve_invoice` 3-argument version dropped, new signature created with the `RAISE` still first; `set_finding_authorization` dropped and recreated with actor parameters; `FindingAuthorization.authorized_by`, `authorized_by_name`; `FindingStatus.authorized_by`, `authorized_at`, `sent_authorization_id`; grants.
- Worker: the bundle changes, because `savedDecisionSchema` gains optional keys. Order: stop the worker, apply the migration, merge, deploy the worker.
- Window: old web code calls the old `approve_invoice` only after its own pause check, which is still true, so it never calls. No `review-v1` events can exist, so an old worker that cannot parse the new keys has nothing to misread.
- Check afterwards: on a fully reviewed synthetic invoice, the approve button is enabled only when the blocker list is empty, and pressing it shows `Approval is paused while review checks are updated.` In production the TypeScript pause answers first, so the database call is shown by the H2c-2 test, not by this check. Confirm no `approved_revision` is set, and that a finding page shows no Re-authorize button while nothing is approved.

### H2c-3

- Migration `…_lift_approval_pause`: `approve_invoice` replaced without the `RAISE`.
- Worker: the bundle changes (`approvalPaused()` false). Order: stop the worker, apply the migration, merge, deploy the worker.
- Window: see section 11. Both orders are safe.
- Check afterwards: approve a fresh synthetic invoice, run checks, authorize a finding, send it, export a report, and publish. Then correct one field on the approved invoice and confirm the invoice leaves the approved set, the customer page says the checks are out of date, and send, export, and publish refuse until it is approved again and checks are re-run.

## 17. Decisions for the owner

1. **Three pulls instead of two** (section 15).
2. **Header and element verification go through `apply_line_edits` and `record_element_state`**, not a fourth function, to keep the standing rule in CLAUDE.md. The alternative is a `record_field_verification` function, which would need that rule updated.
3. **Same claim, same authorization.** A later run with an identical amount, currency, convention, and claim keeps the authorization Current (today's `assertAuthorized` behaviour). The alternative is forcing re-authorization after every run, which would ask staff to re-authorize every finding whenever any invoice for the customer is edited.
4. **Acceptance cap after a disputed re-authorization** is the lower of the sent and current amounts.
5. **Approving a finding status writes its authorization** in the same transaction, so there is no separate first "Authorize" step.
6. **Add a missed line and Remove this line** are included. Neither was asked for by name, but without them an invoice with no live lines, or with a line the model invented, would be a dead end.
7. **Acknowledgements cannot be withdrawn** on screen.

## 18. Found while planning, outside H2c

Listed, not fixed here.

- `readFindingMismatches` in `finding-status.ts` reads the latest successful rules run, not the latest finished run. It is a display, but it can disagree with the freshness rule that send and acceptance use.
- `findings-data.ts`, `screen-data.ts`, and the worker's `report/load.ts` match approval events by `document_hash` and ignore `invoice_id`. Two invoices from one document would share a party. `invoice_is_approved` does check `invoice_id`.
- The `apply_line_edits` audit row (`{ invoice_id, outcome: 'edited' }`) does not parse as a `savedDecisionSchema` decision, so line edits never appear in decision history readers. H2c-1 adds an actor but keeps the shape; a readable history entry would be its own change.
