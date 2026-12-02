# H2c: Staff review actions and lifting the approval freeze

Plan only. No code in this pull.

H2a and H2b are merged and deployed. The database can store and enforce a proper review, but staff have no screens to do it, so approval is still frozen in two places: `approvalPaused()` in `packages/dd-core/src/rules/moneyPolicy.ts`, and the first-line `RAISE` in `approve_invoice` (`20261202140000_review_approval`). H2c builds the staff actions and then lifts the freeze.

This plan was written after reading `docs/h2b-plan.md` (including its "Notes for H2c"), the review screens under `apps/dd-web/src/app/(signed-in)/review/`, `review-data.ts`, `review-ready.ts`, `finding-status.ts`, `allocate.ts`, `billing-party.ts`, `findings-data.ts`, `screen-data.ts`, the worker's `report/load.ts`, the session code, and the functions in `20261202120000_review_storage` and `20261202140000_review_approval`.

Out of scope: re-reading old invoices (H4), report and portal invoice identity (H3), tenant keys (H5), the date convention, and any reskin.

## Revision 2

The architecture, the three-pull split, and the seven decisions in section 18 are approved. This revision adds:

- the exact current approval and its carrier, for every reader (section 10);
- approval and eligibility rules, including a refused duplicate approval (section 10);
- one shared claim comparison, the acceptance cap conditions, submission history, `sent_authorization_id` protection, atomic first authorization, customer-sourced approvals, and the `readFindingMismatches` fix (section 11);
- header field history and every consumer of a corrected value (section 5);
- currency correction invalidating amount and rate (section 5);
- dismissal and removal references, original fragments, and explicit join conflicts (section 7);
- staff-entered labels (section 8);
- verification details, including no dead end for a fresh invoice (section 4);
- rollout with the staff app closed, no compatibility path, and an unconditional freeze (section 17);
- the extra tests (section 15).

## 1. What the code does today

1. **The session has no Cognito `sub`.** `Session` is `{ name }`. `encodeSession` stores `name`, `exp`, and `mfa`. `sessionFromClaims` and `verifyIdToken` return only a display name. Every review write passes `session.name` as the actor.
2. **"Viewed" pages are tracked in the browser, not stored.** `PdfPane` calls `onViewed` whenever a page finishes drawing. `approveInvoice(invoiceId, acknowledgedPages)` takes that list from the client. Nothing calls `acknowledge_invoice_page`, and it is not idempotent (a second call for the same page raises a unique violation).
3. **There is no "verify" write.** `record_element_state(uuid, uuid, bigint, text, text, text, text, integer, text, text, jsonb)` (11 arguments, the last being the conflict pick) keeps `verification_status` for a present value and leaves the snapshot alone. A correction bumps `field_version` but keeps the old status.
4. **Nothing writes header fields after extraction**, and the backfill gave every pre-existing header field a null page.
5. **`apply_line_edits` cannot verify, change a page, or resolve fragments.** Inserted lines start `needs_reground`. Its audit row uses the literal actor `'review'`.
6. **On extract-v1 invoices, a field with a null grounding result is stored `needs_reground`** (`field_verification` and `element_stored_status` map null to `needs_reground`, and `unreadable` always to `needs_reground`). That would make a fresh invoice a dead end.
7. **Conflict picks have no reason and no actor**, and the review screen does not show `element_conflicts`.
8. **The approve command never reaches `approve_invoice`.** `recordApproval` builds an old-style decision and calls `insertDecision`. `approve_invoice` takes no expected revision and writes no carrier.
9. **Approval-event readers pick an arbitrary approval.** `shownPartyId()` takes the first `approved` decision. `findings-data.ts` and the worker's `report/load.ts` take the last one for the document hash and ignore `invoice_id`. `screen-data.ts` takes the last `review-v1` event's time. `allocate.ts` reads the party from events and fills `Invoice.biller_id` only when it is null. `invoice_is_approved` accepts any `review-v1` event for the document, including one with no `invoice_id`.
10. **`savedDecisionSchema` is a strict object.** A new payload key not added to it makes every reader silently skip the event.
11. **Readiness is a boolean.** Neither `invoice_review_ready` nor `invoiceReviewReady` says why.
12. **Authorization has no actor and no staff action.** Nothing calls `set_finding_authorization`. `FindingStatus.submission_id` is overwritten on each send. `STAFF_EDGES.approved` is empty. A customer-sourced finding approval stores no reference.
13. **`readFindingMismatches` reads the latest successful run**, skipping a failed latest run.
14. **Corrected element values have copies.** `Invoice.invoice_date` and `Invoice.due_date` are copied from the `invoice_date` and `invoice_due_date` elements at extraction. `Shipment.bl_number` and `port_of_discharge` are copied from the elements when allocation creates a shipment.
15. **The money paths check `approvalPaused()` in TypeScript**: `review-data.ts`, `finding-status.ts`, `report/export.ts`, `publish.ts`, and the worker's `report/run.ts`.
16. **The portal has no approve action.** Nothing in `apps/dd-portal` or `packages/portal` approves a finding or an invoice.
17. **"CarrierNo settings yet"** in `decision-bar.tsx`: the label `Carrier` runs into `<span>No settings yet.</span>` with no space and no link.

## 2. Reviewer identity

The reviewer is the Cognito `sub` from the signed session cookie, never from a form, header, or URL.

- `sessionFromClaims` and `verifyIdToken` return `{ name, sub }`. `sub` is a non-empty string of at most 200 characters, or sign-in fails.
- `encodeSession` stores `sub`. `openSession` returns `{ name, sub: string | null }`. An old cookie without `sub` still opens for reading.
- `requireReviewer()` in `session.ts` returns `{ name, sub }`, or refuses with `Sign in again to review invoices.` Every review write and every money action that records an actor calls it.
- Stored identity: `reviewer_sub` (and the display name) on every review record listed in this plan, `approved_by` (the `sub`) on the invoice, and `reviewer_sub` in the approval event. Display names stay in `decided_by` and the audit `actor`.

## 3. "Reviewed this page"

- The PDF pane has one explicit button: **Mark page N reviewed**. A server action reads the session `sub` and calls `acknowledge_invoice_page(customer, invoice, sub, page)`. The function reads the extraction id from `Invoice.extraction_record`; the client never sends it.
- Navigation, drawing, scrolling, and search record nothing. `onViewed` and the "viewed" count are removed.
- The toolbar shows `Reviewed N of M pages`, counting only the current reviewer's rows for the current extraction, with the line `Marking a page reviewed is your statement that you checked it. It is not proof that it was read.`
- `acknowledge_invoice_page` becomes idempotent (`ON CONFLICT DO NOTHING`) and refuses a page outside the current extraction's page set. It still bumps neither revision.
- Acknowledgements are scoped to the extraction. Other review actions never ask for pages again. Another reviewer's acknowledgements do not count. There is no un-review.
- Final approval attests the exact revision (section 10).

## 4. Verify or correct each field

### Fields covered

20 elements, 4 header fields (invoice number, billing party, billed party, currency), and 7 line fields on each live line (container, charge type, charged from, charged to, days, rate, amount).

### Status shown

| Stored status | Label | Tone |
| --- | --- | --- |
| `automatic` | Found on page N | settled |
| `verified` | Verified on page N | settled |
| `corrected` | Corrected, page N | settled |
| `confirmed_absent` | Confirmed missing | settled |
| `not_applicable` | Export only | export |
| `ungrounded` | Check against the page | flag |
| `needs_reground` | Read before the new checks | flag |
| snapshot no longer matches | Changed since it was checked | flag |

Staff-entered values also show `Entered by <name>, page N` (section 8).

### No dead end on a fresh invoice

- `needs_reground` is only for invoices whose `extraction_policy` is not `extract-v1` (pre-H2a). Those show `This invoice was read before the new checks. It has to be read again before it can be approved.` with no button (H4).
- On an `extract-v1` invoice, a field with no usable grounding result is `ungrounded`, so staff can verify or correct it against its page.
  - `field_verification`, `element_stored_status`, and the line and header branches of `store_extraction` map a null grounding result to `ungrounded` when the invoice is `extract-v1`. An `unreadable` element is `ungrounded` too (it can only be corrected, never verified).
  - The H2c-1 migration converts every existing `needs_reground` field on an `extract-v1` invoice to `ungrounded`, with a snapshot of the current value and field version. It does not touch the original grounding columns. Pre-H2a invoices are unchanged.

### Actions

- **Verify**: the value is right on this page. Takes no value. The normalized value cannot change. It stores `verified` and a snapshot of the current normalized value, page, field version, and extraction. A field without a page takes a page; that page change bumps the field version before the snapshot.
- **Correct**: a new value and a page, both required. The value is validated by field type in the database function, and the stored value is exactly the validated new value:
  - dates: a valid ISO date (`YYYY-MM-DD`);
  - days: a non-negative integer;
  - rate and amount: a non-negative decimal with at most 2 places, stored as `numeric(12,2)`;
  - currency: three uppercase letters;
  - charge type: `demurrage` or `detention`;
  - container: normalized in TypeScript with `dd-core/normalize/container`, then checked in SQL against `^[A-Z]{4}[0-9]{7}$`;
  - text fields: trimmed, 1 to 2,000 characters.
  It bumps that field's version once and stores `corrected` with a snapshot.
- Every source page, for verify, correct, pick, join, fill, and add, must be in the current extraction's `page_set.pages`. A page that is in `1..page_count` but not in the page set is refused.
- `suggested_absent` keeps Confirm missing, and It's on the page (a correction with a page).
- `automatic` fields can be verified or corrected. Nothing but `store_extraction` sets `automatic`.

### Validity

A verification stays valid while its own field's value, page, extraction id, and field version are unchanged (`field_snapshot_matches`). Changing one field bumps only that field's version, so other verifications stay valid. Every review write bumps `review_revision`, which clears a current approval.

### Database changes (H2c-1 migration)

Review rows are still written only through `store_extraction`, `record_element_state`, and `apply_line_edits` (decision 2).

- **`record_element_state`**: the 11-argument function is dropped. The new one is `(p_customer, p_invoice, p_expected, p_key, p_action, p_text, p_value, p_page, p_pick, p_reason, p_reviewer_sub, p_reviewer_name, p_at)`, all required except `p_pick`, `p_value`, `p_text`, and `p_reason` where the action does not use them. `p_action` is one of `verify`, `correct`, `confirm_absent`, `mark_present`, `pick`. There is no call shape that writes a value without setting a verification status, so the old path cannot be used to get around provenance.
  - When the element is `invoice_date` or `invoice_due_date`, the function also updates `Invoice.invoice_date` or `Invoice.due_date` in the same operation (null for a confirmed absence).
  - When the element is `bl_number` or `port_of_discharge`, it marks the invoice's current allocations stale (section 10, carrier and allocation).
- **`apply_line_edits`** keeps its `(uuid, jsonb)` signature, but `actor`, `reviewer_sub`, and `at` become required top-level keys, and every update must carry `verification: 'correct'`. A call without them is refused with `A review needs a name.` The old shape no longer works.
  - `updates[].<field>_page`: a page change bumps that field's version.
  - `verify[]`: `{ invoice_id, line_id, field, page? }`.
  - `header[]`: `{ invoice_id, field, action: 'verify' | 'correct', value?, page }` for the four header fields.
  - fragment keys (section 7), insert with `verification: 'correct'` (section 8), retire with a basis (section 8).
- **Currency correction** updates `Invoice.currency` and every live line's `currency` in one operation, and bumps every live line's `amount` and `rate` field versions, so their verifications become "Changed since it was checked" and must be re-verified.

## 5. Header field history and consumers

### History

- New column `Invoice.header_origin jsonb NOT NULL`, the four header values and pages as extracted. `store_extraction` writes it. The migration backfills it from the current columns and `header_verification` pages, which are still the extracted values because no header writer exists before H2c-1. A trigger refuses any change to it.
- New table `HeaderFieldEvent`, append-only: `customer_id`, `invoice_id`, `field`, `action` (`verify` or `correct`), `old_value`, `new_value`, `old_page`, `new_page`, `snapshot`, `reviewer_sub`, `reviewer_name`, `at` (server time), `review_revision` (the revision the write produced). `dd_app` has no direct `INSERT`, `UPDATE`, or `DELETE`. A trigger refuses update and delete. `apply_line_edits` inserts one row per header action. This is the whole history: no new versioning system.
- The review screen shows `Read as <original> on page N` under a corrected header field.

### Consumers of corrected values

Every reader below reads the current column or element row, so a correction reaches it on the next read. The copied columns are kept in step inside the same review function.

| Value | Consumers |
| --- | --- |
| `Invoice.invoice_number` | review queue and screen (`review-data.ts`), `screen-data.ts`, `findings-data.ts`, rules run (`rules-run.ts`, R5 duplicates), reissue candidates (`reissue.ts`), worker report loader, publish (copied into the published portal rows at publish time) |
| `Invoice.billing_party` (printed text) | review screen, `screen-data.ts`, `findings-data.ts` carrier label, rules run, worker report loader carrier label. A correction also requires the carrier to be chosen again (section 10). |
| `Invoice.billed_party` | review screen, rules run (billed-party basis), allocation |
| `Invoice.currency` | every line (kept equal), rules run, findings, report, publish |
| `Invoice.invoice_date` (copy of the `invoice_date` element) | `findings-data.ts` fallback, worker report loader, `reissue.ts` ordering, review header, publish. Updated by `record_element_state`. |
| `Invoice.due_date` (copy of `invoice_due_date`) | stored for the same readers. Updated by `record_element_state`. |
| `Shipment.bl_number`, `port_of_discharge` (copies made by allocation) | trip matching. Not rewritten; see section 10. |

Published portal rows, report PDFs, submissions, and ledger rows are historical copies and are never rewritten. A later publish or export uses the corrected values.

## 6. Element conflicts

Non-identity conflicts in `Invoice.element_conflicts`. Identity conflicts never become invoices and keep `Split the PDF. Each invoice is its own file.`

- The element row shows `Pages disagree` until a pick exists. Selecting it lists every candidate with page, exact stored text, **Show page**, and a radio. No default.
- A required reason. **Use this value** is disabled until a candidate and a reason are chosen.
- `record_element_state` with `p_action = 'pick'`: saves the candidate's text and page, sets `verified` with a snapshot, and inserts the pick. The database already refuses a different text or page and a second pick.
- H2c-1 adds `ElementConflictPick.reason`, `picked_by` (the `sub`), and `picked_by_name`, with `CHECK (...) NOT VALID` so new rows must have them. Production has no pick rows.
- A wrong pick is fixed with Correct. The pick and the conflict stay.

## 7. Line pieces (fragments)

### Originals

- New column `Invoice.fragments_origin jsonb NOT NULL`, the unresolved fragments as stitched, with their pages and occurrence ids. `store_extraction` writes it. The migration backfills it from `Invoice.unresolved`, which nothing has changed since extraction. A trigger refuses any change.
- `Invoice.unresolved` stays the current list. Every piece that leaves it is accounted for in exactly one place: a joined line's `occurrence_ids`, or an entry in `Invoice.fragment_decisions`.

### Screen

A **Line pieces** section, shown when `unresolved` is not empty: page, kind (`Start of a line` or `End of a line`), every carried field, **Show page**, **Join with page N piece** when `suggested_with` is set, **Join manually**, and **Dismiss**. A **Dismissed pieces** list and a **Removed lines** list stay visible below, with page, amount, basis, reference, note, and who did it.

### Join

- `apply_line_edits` `fragments[]`: `{ invoice_id, action: 'join', head, tail, choose?, fill? }`. Both occurrence ids must be in the current `unresolved`, distinct, and the right kinds (`open_head` with a container and no amount; `orphan_tail` with an amount and no container). Otherwise `That line piece is not on this revision. Reload it and try again.`
- **Conflicting values.** When head and tail both carry a field with different text, the join is refused unless `choose[field]` names `head` or `tail`, or `fill[field]` gives a value and a page. The screen shows both values with their pages and a radio with no default, plus Enter a value. Identical text on both sides is taken with the head's page.
- **Statuses.** Fields carried from a fragment start `ungrounded` with that fragment's page. Fields staff fill in are `corrected` with the page they give, and labelled staff-entered (section 8). A missing required field (charge type, dates, days, rate) must be filled.
- The new line gets the next `ln_N`, `occurrence_ids = [head, tail]`, an origin row, and one bump. Both pieces leave `unresolved`.

### Dismiss

The form opens with: `Dismiss only if this piece is not a charge the customer owes. It will be left out of every check and every claim.` It needs a basis with no default, and a note of at least 10 characters:

- `It is not a charge` (a heading, subtotal, note, or carried-forward balance);
- `It is already counted in line …` (a live line on this invoice);
- `It is printed twice` (another piece still in `unresolved`, or a live line).

Rules:

- The reference must be a different, valid, live target: a live line id on this invoice, or an occurrence id currently in `unresolved` that is not the piece being dismissed. A dismissed or joined piece, a retired line, the piece itself, or a target on another invoice is refused. Because a target must be live at the time, two pieces cannot be dismissed against each other: the second dismissal finds the first is no longer live. That rules out loops.
- `apply_line_edits` `fragments[]`: `{ invoice_id, action: 'dismiss', occurrence, basis, basis_ref?, note }`. It removes the piece from `unresolved`, appends `{ seq, occurrence_id, kind, page, fields, basis, basis_ref, note, reviewer_sub, reviewer_name, at, review_revision }` to `Invoice.fragment_decisions jsonb NOT NULL DEFAULT '[]'`, and bumps once. A trigger refuses any change that removes or rewrites an entry.
- **Invalidated reference.** If a later removal retires the referenced line, or the referenced piece is dismissed, approval is blocked with blocker kind `dismissal_reference_invalid`. A reference to a piece that was later joined follows that piece to the joined line and stays valid. Clearing actions, both appended as new entries in `fragment_decisions`:
  - **Restore this piece**: puts the original piece (from `fragments_origin`) back into `unresolved`;
  - **Point it at another line**: a new basis reference, with the same rules.
- **Never silently lost.** An amount-bearing piece is in `unresolved`, in a joined line, or in `fragment_decisions` with its amount shown in the Dismissed pieces list. An R4 total finding on an invoice with a dismissed amount-bearing piece lists that piece on the finding page.

## 8. Charge type, line edits, and staff-entered values

- Every line shows its charge type (`Demurrage` or `Detention`) with its status. Each line expands to its seven fields, each with Verify or Correct. Charge type is corrected with a two-option select plus a page.
- A line's currency always equals the invoice's (already enforced). The line form has no currency control.
- **Add a missed line**: all seven fields, each with a page. `apply_line_edits` `insert[]` with `verification: 'correct'`. Every field is `corrected` and staff-entered. This clears `no_live_lines`.
- **Remove this line**: `retire[]` with a basis (`It is not a charge`, or `It is printed twice` naming a different live line), a note, the reviewer, and the time, appended to `fragment_decisions` as a `remove_line` entry. Same reference rules as dismissal, so a removal referencing a line later removed raises `dismissal_reference_invalid`. The retired line is listed under **Removed lines**.

### Staff-entered labels

- Each field's verification object gains `source` (`extracted` or `staff`), `entered_by` (the `sub`), and `entered_by_name`. `source = 'staff'` is set for every field of an added line and every join `fill` value. A correction of an extracted value is `corrected` with `source = 'extracted'`, because the field still came from the read; its correction is in the version history.
- The review screen shows `Entered by <name>, page N` on those fields.
- The finding page shows `Includes a line entered by <name> from page N` for each line in the finding's `line_ids` that has any staff-entered field. Tested.

## 9. Readiness reasons

- New `invoice_review_blockers(p_invoice uuid, p_reviewer text) RETURNS jsonb`, `STABLE SECURITY DEFINER`, granted to `dd_app`. It keeps every check `invoice_review_ready` has today, in the same order, including the malformed-data checks (non-array `unresolved`, missing or malformed extraction record, page set not exact, non-object conflict entries, partial verification objects, non-string snapshots), and collects a blocker for each.
- `invoice_review_ready` becomes `COALESCE(jsonb_array_length(invoice_review_blockers(...)) = 0, false)`. Null is a refusal.
- `review-ready.ts` gets `reviewBlockers(input)`. The agreement test compares the full blocker list, kind and target, on every fixture.
- The review page reads blockers from SQL. The TypeScript version is the tested mirror.

Blocker kinds:

| Kind | Staff message |
| --- | --- |
| `invoice_not_extract_v1` | the reground sentence |
| `malformed_record` | This invoice's stored read is incomplete. It has to be read again before it can be approved. |
| `page_set_incomplete` | the reground sentence |
| `page_not_acknowledged` | Mark pages reviewed: 3, 7 |
| `element_missing_row` | The stored read is missing <element>. It has to be read again before it can be approved. |
| `header_field`, `element_field`, `line_field` | by status: Check against the page / Changed since it was checked / the reground sentence / Enter the value / Confirm missing or mark present |
| `line_currency` | A line's currency does not match the invoice. (Cannot be stored today; kept as a fail-closed check.) |
| `no_live_lines` | This invoice has no charge lines. |
| `fragment_unresolved` | Join or dismiss line pieces: N |
| `dismissal_reference_invalid` | A dismissed piece points at a line that is no longer on the invoice. |
| `conflict_unpicked` | Pick which page is right: <element> |
| `carrier_unconfirmed` | The printed billing party changed. Choose the carrier again. |

`carrier_unconfirmed` is computed from stored data: the latest `HeaderFieldEvent` correcting `billing_party` is newer than the latest `billing_party_set` event for the invoice.

## 10. Approval

### Command and checks

`approve_invoice(p_customer, p_invoice, p_reviewer_sub, p_reviewer_name, p_expected bigint, p_party_id text, p_settings_version integer)`. The 3-argument version is dropped, so `review_v1_guard` finds exactly one owner.

In order:

1. The pause `RAISE` (until H2c-3).
2. Names present.
3. Lock the customer, then the invoice. Lock order stays customer, invoice, finding status. `approve_invoice` locks no finding status.
4. `review_revision IS DISTINCT FROM p_expected` refuses: `This invoice changed. Reload it and try again.`
5. **Duplicate approval is refused**: if `invoice_is_approved` is true, `This invoice is already approved.` No event, no bump.
6. `invoice_review_ready(p_invoice, p_reviewer_sub) IS NOT TRUE` refuses: `This invoice is not ready for approval.`
7. **Carrier under the customer lock**: `p_settings_version` must equal the highest `CustomerConfigVersion.version` for the customer, and `p_party_id` must be in that version's `billing_parties.pursue` or `billing_parties.do_not_pursue` (the same test as `partyInConfig`), and a `Biller` row for this customer must have that `party_id`. Otherwise `That billing party is not in the current settings.`
8. Insert the approval event, then set `approved_revision`, `approved_by`, `approved_at`, `approved_event_id` (new owner-only column), and `biller_id` to that `Biller` row.

The approval event payload: `document_hash`, `element_key: 'charge_lines'`, `extracted_text: null`, `outcome: 'approved'`, `page: null`, `decided_by` (name), `decided_at`, `review_policy: 'review-v1'`, `invoice_id`, `party_id`, `settings_version`, and new keys `reviewer_sub`, `review_revision`, `extraction_id`, `acknowledged_pages`. Those four are added to `savedDecisionSchema` as optional keys.

### Eligibility

A successful approval bumps `Customer.eligibility_revision` exactly once, through the existing `eligibility_revision_on_audit` trigger on the inserted event. `approve_invoice` does not bump it itself. A refused approval (including a duplicate) inserts no event, so it does not bump.

### The exact current approval

- `invoice_is_approved(customer, invoice)` becomes: `approved_revision IS NOT NULL`, equal to `review_revision`, and `approved_event_id` names an `AuditEvent` for the same customer whose payload has `review_policy = 'review-v1'`, `outcome = 'approved'`, `invoice_id` equal to this invoice, `document_hash` equal to this invoice's document, `review_revision` equal to `approved_revision`, and `extraction_id` equal to the current extraction id. The branch that accepted an event without `invoice_id` is removed.
- New `current_approval(customer, invoice) RETURNS jsonb`: that event's payload when `invoice_is_approved` is true, otherwise null.
- Every reader of the approval event uses it, never the first, last, or any older event:
  - `shownPartyId()` in `billing-party.ts`;
  - `findings-data.ts` (party and approved flag);
  - `screen-data.ts` (`approvedAt`);
  - the worker's `report/load.ts` (party);
  - `allocate.ts` (party and approved set).
- When an invoice is not currently approved, readers show the latest `billing_party_set` choice as today, and nothing reads an old approval's party.

### Carrier and allocation

- **Biller assignment** follows the current approval. `approve_invoice` sets `Invoice.biller_id` from the approved carrier. `allocate.ts`'s `linkBillers` updates `biller_id` whenever the current approval's carrier differs from the stored one, not only when it is null.
- **Re-approval under another carrier** changes every reader to the new carrier, because they all read `current_approval`.
- **Billing party correction** (the printed header text) clears the approval through the revision bump and raises `carrier_unconfirmed` until staff choose the carrier again. It does not change allocations: allocation matches on container, BL, and dates, not carrier. The new carrier applies from the next approval. Findings that depend on the carrier change through the claim comparison (section 11).
- **BL or port correction** marks this invoice's current allocations stale in the same operation (lock order step 4). Shipments are not edited or deleted: a shipment created from the old BL keeps it, because other invoices may match it. After re-approval, allocation matches the corrected BL to an existing shipment or creates one.
- Historical allocations (stale rows), submissions, and ledger rows are never moved.

### Server action

1. `requireReviewer()`.
2. Reads `reviewRevision` from the form, rendered at page load, so an older tab carries an older number.
3. Reads `partyId` and `settingsVersion` from the form (the carrier select), and passes them to `approve_invoice`, which re-validates them under the customer lock. The TypeScript checks stay as early messages only.
4. Calls `approve_invoice` with the session `sub` and name.
5. Commits, then runs allocation and the rules run as today.

`recordApproval`'s old path (`approvalDecision`, `insertDecision`) is deleted. The TypeScript `approvalPaused()` check stays first until H2c-3.

### After approval

The screen shows `Approved at revision N by <name>.` Corrections stay possible, with `Saving this clears the approval.` above the save button.

## 11. Authorization, send, and acceptance

Terms: the finding **status** is `FindingStatus.status`. The **authorization** is the stored claim plus its history row.

### One claim comparison

- New SQL function `finding_claim(p_finding uuid) RETURNS jsonb` builds the claim from stored data: `convention`, `amount`, `currency`, `line_ids`, `evidence`, `expected`, `actual`, `contract_version_id`, `time_limit`, `file_by`, the `rule`, `ground`, and `part` of its status, and the carrier `party_id` of the invoice's current approval.
- New `authorization_state(p_customer, p_status, p_convention) RETURNS text`: `none`, `current`, `changed`, `not_found`, or `waiting`, against the latest finished rules run only. `waiting` when that run failed or is not fresh.
- `set_finding_authorization` stores `finding_claim` as `authorized_claim`. Send, acceptance, and the screen all call `authorization_state`. `assertAuthorized` in `finding-status.ts` is replaced by a call to it, so there is one comparison.

### Storage (H2c-2 migration)

- `FindingAuthorization` gains `authorized_by`, `authorized_by_name`, `approval_source`, and `approval_reference`, with a `NOT VALID` check requiring them on new rows. `created_at` is the server timestamp. Production has no rows.
- `FindingStatus` gains `authorized_by`, `authorized_at`, and `sent_authorization_id`, all owner-only (not in any `dd_app` grant).
- `FindingAuthorization` gets `UNIQUE (id, customer_id, finding_status_id)`. `FindingStatus.sent_authorization_id` has a composite foreign key `(sent_authorization_id, customer_id, id)` to it, so it can only name an authorization for the same customer and status.
- New table `FindingSubmission`, append-only: `customer_id`, `finding_status_id`, `submission_id`, `authorization_id`, `sent_by`, `sent_by_name`, `sent_at`. `dd_app` has no direct write. Each send inserts a row. `FindingStatus.submission_id` and `sent_authorization_id` point at the latest; earlier submissions and their authorizations stay.
- Send goes through a new definer function `record_finding_send(p_customer, p_status, p_submission, p_reviewer_sub, p_reviewer_name)`. It locks customer, invoice, status; requires `authorization_state = 'current'`; sets `status`, `submission_id`, and `sent_authorization_id` to the status's current authorization; and inserts the `FindingSubmission` row.

### Approving a finding writes its first authorization atomically

Moving a status to `approved` and writing its first authorization happen in one transaction: the status update, then `set_finding_authorization` from the latest fresh run. If the authorization fails (stale run, finding not on the run), the transaction rolls back and the status stays `validated`.

### Customer-sourced approvals

The authorization's actor is always the staff member who recorded the instruction (`authorized_by` is their `sub`). `approval_source` is `customer` or `staff`. `approval_reference` is required for both: for `customer`, where the instruction came from (for example the email or call reference); for `staff`, the existing instruction note. A customer is never recorded as a staff `sub`. The portal has no approve action today, so every approval is recorded by staff. `planApproval` changes from "a customer approval has no staff note" to "every approval has a reference"; that test's behaviour changes on purpose.

### Status transitions

| From | Action | To | Authorization |
| --- | --- | --- | --- |
| `validated` | Approve dispute | `approved` | First authorization in the same transaction; rolls back together |
| `approved`, changed | Re-authorize | `approved` | New history row, `mismatch_note` cleared |
| `approved`, not found | Drop (new edge) | `dropped` | unchanged |
| `approved`, current | Send | `disputed` | `FindingSubmission` row, `sent_authorization_id` set |
| `disputed`, changed | Re-authorize | `disputed` | New row; the sent one is kept |
| `disputed`, current and same basis as sent | Accept / Reject | `accepted` / `rejected` | unchanged |
| `disputed`, current but different basis | Send again (new edge `disputed → disputed`) | `disputed` | New `FindingSubmission`; previous kept |
| `rejected`, changed | Re-authorize | `rejected` | New row |
| `rejected`, current | Send again (existing edge) | `disputed` | New `FindingSubmission`; previous kept |
| `accepted`, changed or not found | Drop (existing edge) | `dropped` | unchanged |
| any | New rules run | unchanged | Never copied, never rewritten |

`set_finding_authorization` refuses `identified`, `validated` (except inside the approve transaction), `accepted`, `realized`, and `dropped`.

### Acceptance cap

The **basis** of an authorization is its claim without the amount-dependent fields (`amount`, `expected`, `actual`): convention, currency, carrier, line ids, evidence fields, contract version, time limit, file-by, rule, ground, and part.

- Acceptance requires `authorization_state = 'current'`.
- If the current authorization is the sent one, the cap is its amount (today's rule).
- If it was re-authorized after the send and the basis is the same, the cap is the lower of the sent and current amounts.
- If the currency, carrier, or any other part of the basis differs, acceptance is refused, even if the amount is lower: `This finding changed after it was sent. Send it again before recording the reply.` The clearing action is Send again.

### Display

`readFindingMismatches` and the finding page use the latest finished run, not the latest successful one, so a failed latest run shows **Waiting** (`These checks are out of date. Run them again.`) and never falls back to an older run.

| State | Shown |
| --- | --- |
| none | nothing extra |
| current | `Authorized <amount> by <name>, <date>` |
| changed | `Changed since it was authorized`, old and new amounts, and the mismatch note or `The checks changed this finding.` |
| not found | `The latest checks no longer find this.` |
| waiting | `These checks are out of date. Run them again.` |

A new calculation never inherits an old authorization. A later run whose claim is identical is the same calculation (decision 3). There is no path that copies an authorization onto a different claim.

## 12. Lifting the freeze (H2c-3)

- Migration `…_lift_approval_pause`: `CREATE OR REPLACE FUNCTION approve_invoice(<signature>)` with the same body minus the first `RAISE`. Nothing else.
- `moneyPolicy.ts`: `let approvalIsPaused = false`. `setApprovalPausedForTests` stays in `dd-core/testing`.
- `approvalPause.test.ts` "starts paused in production" becomes "starts unpaused in production". Listed in the PR.

### Order safety

Both orders are safe because a money action needs the exact current `review-v1` approval (section 10), and only `approve_invoice` can write one.

- **Migration first, old code running.** Old code checks `approvalPaused()`, still true, before calling `approve_invoice`, and every money path refuses on it. The worker refuses report jobs with the pause reason.
- **Code first, old migration.** The approve action calls `approve_invoice`, which still raises the pause sentence. Money paths run their checks, find no current approval, and refuse.
- **Worker lag.** Report jobs refuse with the pause reason until the worker is redeployed.

### After the lift

Send, acceptance, report export, and publish work again, behind the existing freshness and money-policy checks and (for send and acceptance) a current authorization.

### Nothing but the exact current approval

One test per money path (send, acceptance, report export web and worker, publish, allocation, rules run invoice set). Each refuses for an invoice with:

- an old approval event with no `review_policy`;
- a `review-v1` event whose `review_revision` is behind;
- `approved_revision` set but no event, or `approved_event_id` naming another invoice's event;
- a `review-v1` event with no `invoice_id`, or another invoice's id;
- an event from an earlier extraction.

### Deferred from the H2c-2 review (PR 81)

- **The send rules live in `record_finding_send`.** The function itself refuses a send that is outside the time limit, defense only, past its terminal deadline, on a superseded invoice, or on a do-not-pursue invoice. It compares the stored `time_limit` and `file_by` with the database's New York date (`(now() AT TIME ZONE 'America/New_York')::date`). The caller supplies no date. The TypeScript `assertSendable` checks can stay as early messages, but the database decides.
- **Acceptance names the submission it answers.** Recording a reply takes the submission id. The database checks that the customer, finding status, submission, and the authorization sent with that submission all match, caps the agreed amount against that submission's authorization, and keeps the submission link in the status history.

## 13. Every blocking state and its clearing action

| State | Message | Clearing action | Screen |
| --- | --- | --- | --- |
| Session has no `sub` | Sign in again to review invoices. | Sign in again | Any review action |
| Page not reviewed by you | Mark pages reviewed: 3, 7 | Mark page N reviewed | Review, PDF pane |
| Field `ungrounded` | Check against the page: … | Verify or Correct | Review, field panel |
| Field changed since checked (including amount and rate after a currency correction) | Changed since it was checked: … | Verify or Correct | Review, field panel |
| Element `suggested_absent` | Confirm missing or mark present: … | Confirm missing / It's on the page | Review |
| Element `unreadable` | Enter the value: … | Correct | Review |
| Field with no page | Add the page this was read from. | Verify with a page | Review |
| Conflict not picked | Pick which page is right: … | Use this value | Review, element row |
| Unresolved line pieces | Join or dismiss line pieces: N | Join, Join manually, Dismiss | Review, Line pieces |
| Join values disagree | Choose which value is right: … | Pick head, tail, or enter a value | Review, join form |
| Dismissal reference invalid | A dismissed piece points at a line that is no longer on the invoice. | Restore this piece / Point it at another line | Review, Dismissed pieces |
| No live charge lines | This invoice has no charge lines. | Add a missed line, or join pieces | Review, Charge lines |
| Line not on the invoice | Check against the page: … | Remove this line | Review, Charge lines |
| Carrier unconfirmed | The printed billing party changed. Choose the carrier again. | Carrier select | Review, decision bar |
| No settings | No settings yet. Add them in customer settings. | Link to settings | Review, decision bar |
| No billing party chosen | Choose a billing party before approving. | Carrier select | Review, decision bar |
| Billing party not in settings | That billing party is not in the current settings. | Carrier select, or link to settings | Review, decision bar |
| Stale form | This invoice changed. Reload it and try again. | Reload | Review |
| Already approved | This invoice is already approved. | None needed | Review |
| Approval cleared by a correction | This invoice changed after it was approved. Approve it again. | Approve invoice | Review |
| Rules run out of date or failed | These checks are out of date. Run them again. | Run checks | Customer page, finding page |
| Authorization changed | Changed since it was authorized | Re-authorize | Finding page |
| Authorization not found | The latest checks no longer find this. | Drop | Finding page |
| Changed after sending | This finding changed after it was sent. Send it again before recording the reply. | Send again | Finding page |
| Approval paused (until H2c-3) | Approval is paused while review checks are updated. | None until H2c-3 | Review |
| Pre-H2a invoice, field, or piece without an occurrence id | the reground sentence | None (H4) | Review |
| Malformed stored read or missing element row | This invoice's stored read is incomplete. It has to be read again before it can be approved. | None (H4); cannot arise from `store_extraction` | Review |
| Identity conflict | Split the PDF. Each invoice is its own file. | None (split the PDF) | Review queue |

## 14. Styling

Use the staff app's current classes in `apps/dd-web/src/app/globals.css`, not the new kit. B2 restyles everything afterwards.

Fix "CarrierNo settings yet": add the space, and make the sentence `No settings yet. Add them in customer settings.` with the last three words linking to `/customers/<id>/settings`. In H2c-1.

## 15. Tests

Database tests run against CI's Postgres. Each PR's report says which ran locally.

### H2c-1

- Several `ungrounded` fields (two elements, one header, two line fields) verified one at a time; after each, the blocker list shrinks by exactly that field and TypeScript and SQL agree.
- A 20-page invoice: acknowledge all 20 pages once, then three confirmed absences, two element corrections, a line correction, a conflict pick, a join, and a dismissal, with no page acknowledged again; the blocker list ends empty while approval stays paused.
- Another reviewer's acknowledgements do not count.
- Navigating pages writes no acknowledgement. A repeated acknowledgement stores one row. A page outside the page set is refused.
- A fresh `extract-v1` invoice with a null grounding result shows `ungrounded` and can be verified. A pre-H2a invoice shows the reground sentence.
- Verify cannot change the normalized value. A correction with an invalid date, days, money, currency, charge type, or container is refused, and a valid one stores exactly the validated value.
- A verification stays valid after an edit to a different field and goes stale after a page-only change to its own field.
- A currency correction updates the invoice and every live line in one operation, and every live line's `amount` and `rate` show "Changed since it was checked".
- Header correction keeps `header_origin` and appends a `HeaderFieldEvent` with old and new values, pages, snapshot, `sub`, time, and revision; `header_origin` cannot be updated.
- Correcting `invoice_date` and `invoice_due_date` updates `Invoice.invoice_date` and `due_date`.
- Correcting `bl_number` marks the invoice's current allocations stale and leaves the shipment and stale allocations unchanged.
- Conflict pick: no default, reason required, wrong text or page refused.
- Join with `suggested_with` and manually; a join with conflicting head and tail values is refused until a side is chosen or a value entered; carried fields are `ungrounded`, filled fields are `corrected` and staff-entered.
- A command naming an occurrence id not in the current `unresolved` is refused; a stale revision is refused.
- Dismissal refuses a self-reference, a loop (two pieces against each other), a retired line, and a piece on another invoice. A later removal of the referenced line raises `dismissal_reference_invalid`, cleared by Restore and by Point it at another line. `fragments_origin` keeps the original pieces and pages.
- Add a missed line clears `no_live_lines`; Remove this line needs a basis and note.
- The old 11-argument `record_element_state` no longer exists, and `apply_line_edits` without actor, `sub`, and `verification` is refused.
- Verification through a real `dd_app` connection: every function path sets status and snapshot with a bump; a direct write to any verification column, `header_origin`, `fragments_origin`, `fragment_decisions`, or `HeaderFieldEvent` is refused.
- A session without `sub` is refused on every write.
- "CarrierNo settings yet" renders with the space and the link.
- Each H2c-1 blocking state in section 13 cleared by its action.

### H2c-2

- An approval through the real server action reaches `approve_invoice` and comes back with the database's pause sentence (TypeScript pause off through the test seam; SQL `RAISE` in place).
- In an isolated test database only, the test replaces `approve_invoice` with the migration body minus the `RAISE` (the test strips exactly one statement and asserts that), then:
  - approves under carrier A, corrects, re-approves under carrier B, and confirms `shownPartyId`, `findings-data`, `screen-data`, the worker report loader, and allocation all show B, and `biller_id` is B;
  - approves twice at the same revision: the second is refused, with no extra event and no extra eligibility bump;
  - a successful approval bumps eligibility exactly once;
  - an old form is refused against a newer revision;
  - no live lines, another reviewer's acknowledgements only, a stale settings version, and a party not in settings are each refused;
  - the event parses with `savedDecisionSchema` and carries revision, extraction id, invoice id, `sub`, and pages.
  Production has no bypass argument, environment flag, or alternate function.
- A failed first authorization rolls back the `approved` status.
- A re-authorization after a cross-invoice change: Changed with old and new amounts, re-authorize on the new run, send accepts the new claim, history keeps both rows with actor and time.
- Acceptance refuses a changed currency, carrier, or claim basis even at a lower amount; with the same basis it caps at the lower amount.
- A re-send keeps the previous `FindingSubmission` and its authorization.
- `sent_authorization_id` cannot be written by `dd_app` and cannot name another status's authorization.
- A customer-sourced approval records the staff `sub`, `approval_source = 'customer'`, and its reference.
- A failed latest rules run shows Waiting on the finding page and in `readFindingMismatches`.
- Re-authorize refuses a run that is no longer the latest fresh run. `approved → dropped` for not found.
- A finding using a staff-entered line shows `Includes a line entered by <name> from page N`.
- Each H2c-2 blocking state cleared by its action.

### H2c-3

- An approval through the real server action into `approve_invoice` succeeds in production code, with no test seam.
- A correction after approval clears it for the rules run invoice set, for freshness (send, acceptance, export, publish refuse), and for the queue and invoice list.
- Money actions work only after a `review-v1` approval and a fresh run.
- The five "not the exact current approval" cases in section 12, for every money path.
- Both rollout orders, as in section 12.
- Direct `dd_app` calls to `record_finding_send` (no TypeScript in between) refuse each send rule: expired time limit, defense only, terminal deadline passed (by the database's New York date), superseded invoice, do not pursue.
- Acceptance: the reply names its submission; a submission from another status, customer, or an earlier authorization is refused; the cap is that submission's authorization; the history keeps the link.

### Kept

Every H1, H2a, and H2b money regression test stays. Tests whose behaviour changes on purpose are listed in each PR: the TS/SQL agreement test (extended to blocker lists, H2c-1); tests calling the 11-argument `record_element_state` or the old `apply_line_edits` shape (moved to the new signatures, H2c-1); `planApproval`'s customer-note test (H2c-2); "pauses every approval" in `review-approval.test.ts` (new signature in H2c-2, replaced in H2c-3); `approvalPause.test.ts` (H2c-3).

## 16. Split

| Pull | Contents | Estimate |
| --- | --- | --- |
| **H2c-1** | Session `sub`, acknowledgements, verification and correction for elements, headers, and lines, header history, fragment originals and decisions, conflict picks, joins, dismissals, add and remove lines, staff-entered labels on the review screen, the blocker list, the Carrier fix. Freeze on. | ~2,000 to 2,400 |
| **H2c-2** | Approve command into the new `approve_invoice` (still raising), the exact current approval and its readers, carrier and allocation rules, the claim comparison, authorization and submission history, re-authorize and send again, acceptance cap, customer-sourced approvals, `readFindingMismatches`, the finding-page staff-entered label. Freeze on. | ~1,300 to 1,600 |
| **H2c-3** | Remove the `RAISE`, set `approvalPaused()` false, end-to-end money tests. | ~300 to 500 |

Every intermediate deploy stays frozen and safe, and every blocking state a pull adds has its clearing action in the same pull.

## 17. Rollout

The owner applies migrations by hand. Nothing here is merged by an agent. Test with fresh synthetic uploads: pre-H2a invoices are `needs_reground` until H4.

For each H2c migration, the staff app is closed during the window and reopened only after the compatible web deploy. Old review commands are not expected to work in the window, and no compatibility path for them remains after H2c.

### H2c-1

- Migration `…_review_actions`: drops the 11-argument `record_element_state` and creates the new one; replaces `apply_line_edits` (required actor, `sub`, and verification); replaces `store_extraction` (null grounding on extract-v1 is `ungrounded`; writes `header_origin` and `fragments_origin`); replaces `acknowledge_invoice_page`; creates `invoice_review_blockers` and replaces `invoice_review_ready`; converts existing extract-v1 `needs_reground` fields to `ungrounded`; adds `header_origin`, `fragments_origin`, `fragment_decisions`, `HeaderFieldEvent`, and the pick columns, with their triggers and grants.
- Worker: no code change. `store_extraction` changes, so the worker is stopped during the migration and started after.
- Order: stop the worker, close the staff app, apply the migration, start the worker, merge, wait for the web deploy, reopen the staff app. Staff sign in again to get a `sub`.
- Window: an old web build calling the dropped function gets an error. The staff app is closed, so nobody sees it.
- Check: upload a synthetic invoice with an ungrounded field, a conflict, and a split line. Mark every page reviewed, verify, pick, join, dismiss, and correct the currency. Confirm the blocker list ends empty while approval stays paused, `review_revision` went up once per action, acknowledgements did not bump it, and amount and rate went stale after the currency correction.

### H2c-2

- Migration `…_approve_command`: `approve_invoice` 3-argument version dropped and the new one created with the `RAISE` first; `invoice_is_approved` replaced and `current_approval` created; `Invoice.approved_event_id`; `finding_claim`, `authorization_state`, `record_finding_send`; `set_finding_authorization` dropped and recreated; the authorization, status, and `FindingSubmission` columns and constraints; grants.
- Worker: the bundle changes (`savedDecisionSchema` and the report loader's use of `current_approval`). Order: stop the worker, close the staff app, apply the migration, merge, wait for the web deploy, deploy the worker, reopen the staff app.
- Window: no `review-v1` events can exist while frozen, so nothing can be misread.
- Check: on a fully reviewed synthetic invoice, the approve button is enabled only when the blocker list is empty and shows the pause sentence when pressed. No `approved_revision` is set. A finding page shows no Re-authorize button while nothing is approved.

### H2c-3

- Migration `…_lift_approval_pause`: `approve_invoice` replaced without the `RAISE`.
- Worker: the bundle changes. Order: stop the worker, close the staff app, apply the migration, merge, wait for the web deploy, deploy the worker, reopen the staff app.
- Check: approve a fresh synthetic invoice, run checks, approve and authorize a finding, send it, export a report, and publish. Correct one field on the approved invoice and confirm it leaves the approved set, the customer page says the checks are out of date, and send, export, and publish refuse until it is approved again and checks are re-run. Re-approve under a different carrier and confirm every screen shows it.

## 18. Approved decisions

1. Three pulls (section 16).
2. Header and element verification go through `apply_line_edits` and `record_element_state`, not a fourth writer.
3. Same claim, same authorization.
4. Acceptance cap after a disputed re-authorization is the lower amount, only on the same basis (section 11).
5. Approving a finding status writes its first authorization atomically.
6. Add a missed line and Remove this line are included.
7. Acknowledgements cannot be withdrawn.

Added in revision 2 and open for review: a duplicate approval is refused rather than a no-op; `disputed → disputed` (Send again) is a new send edge.

## 19. Found while planning, outside H2c

- `linkBillers` in `allocate.ts` uses `billingPartyListed` (which also accepts `authorization.covers`), while approval uses `partyInConfig` (which does not). H2c-2 makes allocation follow the approved carrier, so the difference no longer decides assignment, but the two helpers still disagree.
- The `apply_line_edits` audit row does not parse as a `savedDecisionSchema` decision. H2c-1 makes the audit complete (actor, `sub`, time, and the header and fragment records); a line-edit history screen can wait.
