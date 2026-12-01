# H2b plan: storage, review revision, and controlled approval

Plan only. No schema change and no application code in this pull request. Implementation waits for approval of this document.

Read from current `main` at `c89a0b6` (H2a, merged). The approval freeze stays on through both implementation pulls below. Staff fragment UI, verification actions, conflict picking, acknowledgements, and the charge-type editor stay in H2c. Re-read matching stays in H4. Report and portal invoice identity stay in H3. Tenant keys stay in H5.

Migrations are written in the implementation pulls and applied by hand. Nothing here is applied. Nothing is merged until you say so.

## Split

One pull that does all of this is past the 2,000-line mark once tests are included. Two pulls, in this order. Each one leaves approval frozen and the stored invoice readable.

1. **Storage and revision.** Model (b) for charge lines and elements, who reads current rows, revision ranges, the rules-run record of those revisions, the stale-run refusal, and the customer page. About 1,600 to 2,000 lines with tests. The H2a `review_v1_guard` trigger stays, so a `review-v1` approval still cannot be inserted.
2. **Approval, grants, and verification.** The approval function, the column grants, verification columns and their backfill, allocation staleness, and the finding-status note. About 1,400 to 1,800 lines with tests. This pull replaces `review_v1_guard`. The function still refuses every approval with the pause sentence.

A third split is unnecessary. Pull 1 does not grant new write power over approval. Pull 2 does not lift the freeze.

Proposed migrations, applied by hand after each pull is merged, and named so they sort after `20261201160000_extract_v1`:

- `20261202120000_review_storage`
- `20261202130000_review_approval`

## What main does today

`ChargeLine` is one mutable row. `line_id` is `ln_N`, minted in memory by `nextLineId` from the lines still in the session. A retired id that has left that list can be minted again. There is no origin table, no version table, and no delete guard.

`ElementValue` is the same shape: one mutable row per element, no origin, no version.

Review decisions are audit rows. `carryDecisions` and `replayedElements` rebuild the review screen, the rules input, and allocation from those rows on top of the extracted values. `buildRunInvoice` throws "A line edit is not on the saved invoice" when a decision's outcome is `edited`, `joined`, `split`, or `dismissed`. `recordDecision` appends an audit row and does not update `ElementValue`.

`Invoice` has no `review_revision` and no `approved_revision`. `Customer.eligibility_revision` already exists. The trigger `eligibility_revision_on_audit` increments it when an audit row is `review_decision` with `outcome = approved`, or when the action is `invoice_reissue`, `invoice_unpaid`, or `settings_saved`. A contract-version insert increments it separately. Send and acceptance already compare the latest rules run's stored `eligibility_revision` with the customer's current value and refuse with "Run the checks again first". Report export and publish do not make that comparison. Export checks that the run's invoice ids match the invoices `decisionApproves` currently accepts, and that `money_policy` is `money-v1`.

`decisionApproves` is true only for `outcome = approved` and `review_policy = review-v1`. The customer page counts approved invoices with that rule, so a pre-H2a approval counts as waiting. The disputable total is still taken from the latest finished rules run and shown as current. That is why Walkthrough Test Co can show 1,900.00 USD disputable and 0 approved invoices.

`approvalPaused()` is a TypeScript literal, true, not read from the environment. `setApprovalPausedForTests` is exported only from `dd-core/testing`. `review_v1_guard` rejects any audit insert whose payload has `review_policy = review-v1`. `invoice_is_approved` is true only for that same marker. `dd_app` has table-wide `UPDATE` on `Invoice`.

A rules run stores its summary on `ProcessingRun.page_records`, including `eligibility_revision`, `invoice_ids`, and `total_disputable`. It does not store each invoice's review revision, because that column does not exist.

H2a grounding storage, which section 8 depends on:

- `ElementValue.grounded` is a real per-element result: true, false, or null.
- `ChargeLine.grounded` is one flag for the whole line.
- `ProcessingRun.page_records` for an extract run is a page-status array. Each page has `ungrounded`, the names of values the model returned that the page text does not contain. A name that is absent from that list is not recorded as grounded. The list is not a complete per-field map, and it does not survive as the source of truth for a line field.

## 1. Charge-line storage, model (b)

`ChargeLine` stays the current reviewed row. `id` and `line_id` stay with that row for its life. A new column `retired boolean not null default false` marks a row a split or join replaced. Current readers add `retired = false`. Retired rows stay in the table.

`ChargeLineOrigin` is insert-only, one row per charge line, written in the same transaction as the line's first insert. It copies the extracted values, the source page of each field (`container_page`, `from_page`, `to_page`, `days_page`, `rate_page`, `amount_page`), and the fragment occurrence ids that produced the line. A line born from a split or join stores the occurrence ids of the fragments or the predecessor line ids it came from, and still has an origin row: the values at the moment it was created. A `BEFORE UPDATE OR DELETE` trigger on the origin rejects every change.

`ChargeLineVersion` holds every earlier state of the current row. A `BEFORE UPDATE` trigger inserts the old row. The version records the revision range in section 3. Versions are insert-only.

A `BEFORE DELETE` trigger on `ChargeLine` rejects every delete. A `BEFORE UPDATE` trigger rejects any change to `id` or `line_id`.

Splits and joins, when H2c calls them, retire the old row and insert new rows with new ids. Minting is `ln_` plus one more than the highest numeric suffix on any `ChargeLine` for that invoice, including retired rows. The in-memory `nextLineId`, which looks only at the lines still in the session, is not used on the database path. The unique key `(invoice_id, line_id)` remains, so a reused id fails even if the mint is wrong. The test retires `ln_1` and asserts the next minted ids are not `ln_1`.

`ElementValue` gets the same three tables: current row, `ElementValueOrigin`, `ElementValueVersion`. The origin holds the extracted state, text, value, page, and region. The same delete ban and the same ban on changing `id` apply. Element identity is `(invoice_id, element_key)`; `element_key` is immutable the way `line_id` is.

Extraction writes the current row and the origin together, with `since_revision = 0` and no version row. `ChargeLine.grounded` and `ElementValue.grounded` are copied into the origin and then left alone. Section 8 says the grounded flags are never rewritten; a trigger rejects updates to those two columns.

## 2. Who reads the current rows

These readers select current, non-retired rows and do not call `carryDecisions` or `replayedElements`:

- the review screen and its reload
- approval
- `buildRunInvoice`
- allocation
- the report reader in `apps/dd-worker/src/report/load.ts`
- evidence export, which today does not replay line edits; it keeps reading the current rows and gains the `retired = false` filter

`recordDecision` updates the element row once and appends one audit decision in the same transaction. It locks the customer, then the invoice, first. A second decision on the same element updates that row again and appends another audit row. It does not fold the new decision into the old ones to reconstruct the value.

`buildRunInvoice` reads the saved element and line columns. The throw "A line edit is not on the saved invoice" goes away, because a line edit is the saved row.

`carryDecisions` stays in `dd-core` for the CLI and for its existing unit tests. The database path does not call it.

The CLI applies a decision file once, and only when every current row for that invoice still has `since_revision = 0` and the version tables have no row for it. The apply writes the rows and appends the decisions. A second apply, or an apply after any review revision, refuses. The CLI does not replay the file on later rules runs.

Party choice on an approval payload stays an audit fact. Readers that need the chosen party keep reading that audit row. They do not replay element or line decisions from it.

## 3. Versions and the rules run

Each version row stores `effective_from` and `effective_to` as a half-open range of review revisions: the state was current for revisions `effective_from <= revision < effective_to`. The current row stores `since_revision`, the revision at which it became current, and has no end.

On an update that counts, the trigger closes a version at the transaction's new revision and sets the current row's `since_revision` to that same number. A revision maps to one state.

A rules run stores, inside its existing `page_records` summary, `invoice_revisions`: an array of `{ invoice_id, review_revision }` for every invoice it read, taken in the same transaction as the invoice locks. It already stores `eligibility_revision`.

A new report refuses when any stored `review_revision` differs from that invoice's current `review_revision`, or when the run's `eligibility_revision` differs from the customer's. The refusal sentence is the one export already uses for a stale check set: "Checks have not run on every approved invoice. Run checks again." Send and acceptance already refuse a stale `eligibility_revision` with "Run the checks again first". That gate does not look at per-invoice review revisions, and report export does not look at `eligibility_revision` today. Pull 1 adds both comparisons to report export and publish, and adds the per-invoice comparison to send and acceptance next to the eligibility check they already have. One test shows the existing send refusal when only `eligibility_revision` has moved. A second shows a report refusal when an invoice's review revision moved. Reports already stored in `ReportExport` are not rewritten.

## 4. Review revision

`Invoice.review_revision bigint not null default 0`. The database increments it. Application code does not set the number.

It increments when review content changes:

- a charge line's container, charge, charged dates, days, rate, amount, currency, or any of those fields' source pages
- an element row's state, text, value, or page
- `Invoice.unresolved` (fragment state)
- a verification status column from section 8
- a conflict pick column from section 8

It does not increment for:

- `approved_revision`, `approved_by`, or `approved_at`
- `retired` changing from false to true, when this transaction has already incremented for the new rows of that split or join
- the extraction transaction that inserts the invoice, its elements, and its lines together (the invoice row's inserting transaction is the current one, and `review_revision` is still 0)
- bookkeeping: `created_at`, regions, `biller_id`, `grounded`, the per-field ground booleans from section 8, `since_revision`, and the origin and version tables' own inserts

One user action increments it once, including a split that retires one row and inserts two. The trigger uses a transaction-local flag so the second and later review-content writes in the same transaction do not bump again. The flag is not a setting anyone turns on to skip the bump from outside: a write that is the first review-content write in the transaction always bumps. Extraction is recognized by the inserting-transaction test above, not by a flag the application sets.

Tests: a split goes from 0 to 1, and an approval leaves the number unchanged. The approval test calls the function from pull 2; until that pull, pull 1's test shows that updating `approved_revision` as the table owner does not change `review_revision`.

Every review command and the approval function take the revision the screen read, lock the customer, then lock the invoice, and refuse when `review_revision` is no longer that number. The sentence is "This invoice changed. Reload it and try again."

## 5. Eligibility

A review-content change bumps `Customer.eligibility_revision` in the same transaction as the review revision, and only once, using the same transaction-local guard.

A new approval, a re-approval, or a cleared approval also bumps it. The existing `eligibility_revision_on_audit` trigger keeps that job for approvals. The approval function does not update `eligibility_revision` itself. A test reads the function body for the absence of that update, and a test inserts two `outcome = approved` audit rows as the migration owner and expects the counter to rise by one each time. Pull 2 extends the trigger's condition with `outcome = approval_cleared`, so a clear bumps once and an approved insert does not bump twice.

A correction that clears `approved_revision` in the same transaction as the value change bumps eligibility once, through the review-content bump. It does not also insert an `approved` audit row.

Lock order, everywhere, is the customer row, then the invoice row. That covers `recordDecision`, the split and join command H2c will call, `recordApproval`'s replacement, the approval function, send, acceptance, report export, and publish. Triggers that update `review_revision` or `eligibility_revision` run after the caller has taken those two locks, so the bump updates rows this transaction already holds. The order is stated in this plan, in a comment at the top of the review command module, and in a comment on `approve_invoice`.

Send, acceptance, report export, and publish refuse when the latest rules run's `eligibility_revision` or any stored invoice review revision does not match. Recording a payment, settlement, or reversal does not read either revision. `recordLedgerEntry` stays free of that check.

## 6. Controlled approval

One function, `approve_invoice(customer uuid, invoice uuid, actor text, acknowledged_pages integer[], expected_revision bigint)`. `dd_app` may execute it. It is `SECURITY DEFINER`, owned by the migration role, with `search_path` fixed to `pg_catalog, public`.

Its first statement is:

```sql
RAISE EXCEPTION 'Approval is paused while review checks are updated.';
```

That sentence is the same literal as `APPROVAL_PAUSED`. The function does not read a table, a parameter, a GUC, or the environment to decide this. The freeze is the statement in the migration. H2c's migration replaces the function and deletes that statement. Until then the checks below are in the function and are not reached.

After that statement, the function:

1. Locks the customer, then the invoice.
2. Refuses a stale `expected_revision`.
3. Requires `unresolved` to be an empty array. Null is refused. Fragments that were never stored stay refused.
4. Requires every required element and every line field on a non-retired line to have a verification status other than `ungrounded`, `needs_reground`, or null. Required elements are the ones the rules already treat as required for a finished invoice. Line fields are container, charge, charged from, charged to, days, rate, and amount.
5. Requires every element conflict to be picked. The pick column is in section 8. An empty conflict array passes. Null passes only when the column is null because there was no conflict.
6. Requires an acknowledgement row for this actor, this invoice, and this extraction id, for every page in `extraction_record.page_set.pages`. The acknowledgement table is created here so H2c can insert into it without a new migration. H2b does not add the staff control that writes it. With the freeze statement first, a missing acknowledgement is not reached.
7. Sets `approved_revision` to the invoice's current `review_revision`, and sets `approved_by` and `approved_at`.
8. Inserts the approval audit event with `review_policy = review-v1`.

`review_v1_guard` is dropped in this pull and replaced by a trigger that rejects a `review-v1` approval insert when `current_user` is `dd_app`. Inside `approve_invoice`, `current_user` is the function owner, so the function's own insert passes. A session variable is not used, because `dd_app` can set one. The check is who is running.

Grounding stays in TypeScript. The function reads the stored verification statuses, the conflict picks, the acknowledgement rows, and `unresolved`. It does not parse page text.

`recordApproval` calls this function and does not insert the audit row itself. While the freeze statement is present, both `approvalPaused()` and the function refuse with the pause sentence. TypeScript still returns before the call when `approvalPaused()` is true, so a paused test does not depend on the database. The database test calls the function anyway and expects the same sentence.

The shared check, without the freeze, lives in `invoice_review_ready(customer, invoice, actor)`, also security definer, and returns the first failing reason or null. `approve_invoice` calls it only after the freeze statement. Tests compare that function with a TypeScript predicate over the same stored rows. That is the agreement test for the checks. The agreement test for the entry points, while H2b is frozen, is that both refuse with the pause sentence and write nothing. H2c removes the freeze statement; the ready-function tests stay valid because they never depended on it.

A clear is `clear_invoice_approval`, same lock order, owner-only write of `approved_revision` back to null, plus an audit row `outcome = approval_cleared`. It is also behind the same freeze statement in this pull. H2c is what staff use to clear. The function exists so the grant and the eligibility rule have one writer.

## 7. Grants

`REVOKE UPDATE ON "Invoice" FROM dd_app`, then `GRANT UPDATE` on an explicit column list.

Granted to `dd_app`: `unresolved`, `element_conflicts`, `biller_id`, and the conflict-pick column from section 8.

Not granted: `approved_revision`, `approved_by`, `approved_at`, `review_revision`, `extraction_record`, and the identity and header columns (`id`, `customer_id`, `document_id`, `invoice_number`, `billing_party`, `billed_party`, `currency`, `invoice_date`, `due_date`, `page_count`, `created_at`). Extraction sets those on insert. `review_revision` moves only inside the security-definer bump. The three approval columns move only inside `approve_invoice` and `clear_invoice_approval`.

`allocate.ts` updates `biller_id` and keeps that grant. Tests that update `extraction_record` as `dd_app` move to the migration-owner connection.

Tests, connected as `dd_app`:

- `UPDATE "Invoice" SET approved_revision = 1` is rejected.
- `INSERT` of an audit row with `review_policy = review-v1` is rejected.
- `UPDATE` of `biller_id` and `unresolved` still succeeds.

## 8. Verification columns

Status values: `automatic`, `ungrounded`, `verified`, `corrected`, `confirmed_absent`, `needs_reground`. A check constraint allows only these.

On `ElementValue`, which is already one field:

- `verification_status`
- `field_version integer not null default 1`
- `status_field_version`
- `status_extraction_id`
- `status_text`
- `status_page`

On `ChargeLine`, the same set for each of container, charge, charged from, charged to, days, rate, and amount, plus one `status_extraction_id` for the line. Values stay on `ChargeLine`. This is wide on purpose: H2c compares the live value, page, field version, and extraction id with the status snapshot on the same row, and does not need another migration. A value change increments that field's `field_version`. Setting a status copies the current value, page, field version, and the invoice's extraction id into the status snapshot. H2c's rule, unchanged from the H2 plan, is that the status stays valid while those four still match. H2b stores them and does not implement the staff action that sets `verified`, `corrected`, or `confirmed_absent`.

H2a's stored data does not hold a per-field grounding result for line fields. `ChargeLine.grounded` is one flag. `page_records[].ungrounded` is a list of misses, and a field that is not on that list was not recorded as grounded. The migration therefore does not read the aggregate flag and does not treat silence in the miss list as success.

Backfill, and only this:

- An invoice whose `extraction_record` is null, or whose policy is not `extract-v1`: every element and every line field is `needs_reground`.
- An `extract-v1` element with `grounded = true`: `automatic`.
- An `extract-v1` element with `grounded = false`: `ungrounded`.
- An `extract-v1` element with `grounded` null: `needs_reground`.
- Every line field on every existing line, including a line whose aggregate `grounded` is true: `needs_reground`.

The original `grounded` values are not updated. The backfill writes the status snapshot from the current text and page so the row starts consistent, and `field_version` starts at 1.

From this pull on, a new extraction computes a boolean per line field in the worker, the same way `lineGrounded` already walks the fields, and stores those booleans in new insert-only columns (`container_grounded` and the same for the other six). The insert sets `automatic` or `ungrounded` from that boolean. Old rows leave those booleans null. Null is not a result, and the backfill does not read it. Re-reading an old invoice stays paused, so those invoices remain `needs_reground` until a later read is allowed.

A direct update of a line or element value sets that field's status to `needs_reground` when the same statement does not itself set a staff status (`verified`, `corrected`, or `confirmed_absent`). It clears `approved_revision`. It does not set `verified`.

Conflict picks, so H2c can write them without a migration: `ElementValue.conflict_pick text null`, constrained to `left`, `right`, or null. `Invoice.element_conflicts` stays the stored pair. A pick is review content and bumps the revision. Null means unpicked. The approval check fails while any element that appears in `element_conflicts` has a null pick.

Acknowledgements: table `PageAcknowledgement` (`customer_id`, `invoice_id`, `extraction_id`, `actor`, `page`, `acknowledged_at`), unique on those identities, insert-only for `dd_app`. Writing it does not bump `review_revision`. H2c inserts the rows. H2b only creates the table and reads it from the function.

## 9. Allocations after a correction

`ChargeAllocation` gains `stale boolean not null default false`. The row is not deleted and not moved. A change to container, charged from, charged to, or charge on a line sets `stale = true` on its allocation, if it has one. A change to days, rate, or amount does not, because section 10 covers those for findings and the trip link is still the same container and dates.

Current allocation and the rules input treat a stale allocation as absent: the line is unallocated until a later reassessment inserts a new allocation row for that same line. The old row remains with `stale = true`. Retired lines are excluded from current allocation and from the rules input. An allocation's `charge_line_id` is never updated to a new line. A ledger row's `charge_line_id` is never updated.

The reassessment command is H2c. H2b only marks the row and teaches the readers to skip it.

## 10. Decided finding statuses

`FindingStatus` gains `mismatch_note text null`. A change to amount, charged from, charged to, or rate on a line sets that note, on every status for the same invoice whose `line_key` contains that `line_id` as a whole token and whose `status` is not `identified`. The note text is "A line on this finding was corrected after it was disputed." The `status` column is not updated. The findings list shows the note on that row. Send and acceptance refuse while the note is set, with that sentence, before the money-policy check.

`identified` is unchanged and gets no note. `validated`, `approved`, `disputed`, `accepted`, `rejected`, `realized`, and `dropped` are past `identified` and get the note. `dropped` and `realized` have nothing to send; the note is still shown, and the ledger row stays on the old line.

Proposed transitions, for H2c to build. H2b does not add the staff action.

- The stored status stays where it is.
- Send and acceptance stay refused while `mismatch_note` is set, including after a newer rules run exists.
- Staff re-authorize with a new decision on a new current rules run. That decision names the run id and the amount on that run. It clears `mismatch_note` only when that run is the latest successful run, its stored review revisions match, and the finding's amount on that run is the amount they authorize.
- The new decision does not rewrite the old status row, does not copy an old agreed amount onto the new calculation, and does not move ledger rows.
- The existing status edges stay. The note is a gate in front of send and acceptance, not a new status.

The existing sentence `DECIDED_FINDING_MISMATCH` ("a decided finding no longer matches; review it") stays on its current path. This note is the line-correction case and uses the sentence in the request.

## 11. What the database guarantees

The database enforces these, and only these:

| Guarantee | Writes it covers |
| --- | --- |
| No delete of a charge line, element, origin, or version | every role, including the owner, via the delete trigger |
| `id` and `line_id` / `element_key` do not change | every update |
| Origin rows do not change | every update or delete |
| A version row is inserted with the old state and the revision range before a counted update | updates of current rows |
| `review_revision` increments by one per transaction that changes review content, and not for the exclusions in section 4 | those updates, including a direct `dd_app` update |
| `retired = true` inside a transaction that already incremented does not increment again | split and join |
| Extraction's inserting transaction leaves `review_revision` at 0 | the extract insert |
| `approved_revision`, `approved_by`, and `approved_at` are not updatable by `dd_app` | grants |
| A `review-v1` approval audit row is not insertable by `dd_app` | the replacement trigger |
| `approve_invoice` refuses with the pause sentence and writes nothing | every call, until H2c replaces the function |
| A line-value update that does not set a staff verification status stores `needs_reground` and clears `approved_revision` | direct updates and future commands |
| Container, charge, or date changes mark that line's allocation stale | those updates |
| Amount, date, or rate changes set `mismatch_note` on past-identified statuses that name the line | those updates |
| `grounded` is not updated | every update |

The database does not, by itself, prove that the TypeScript screen and the function agree. A test does that. It loads the same fixture into the status, pick, conflict, acknowledgement, and unresolved columns, runs the TypeScript predicate and `invoice_review_ready`, and expects the same reason on each case: empty unresolved, a required field `ungrounded`, a required field `needs_reground`, a required field null, an unpicked conflict, a missing page acknowledgement, and a ready invoice. Separately, with the freeze in force, `recordApproval` and `approve_invoice` both return the pause sentence and leave `approved_revision` null.

The database does not guarantee lock order. The commands and the function take the locks in the documented order, and the race test checks that. A raw update that skips the locks still hits the revision trigger; it is not the path the race test claims.

## 12. Usable state after H2b

Staff can still upload, open a finished read, see the manual list, and record a payment, settlement, or reversal.

Approval, send, acceptance, report export, and publish stay refused with "Approval is paused while review checks are updated." H2c is what removes that sentence from the function and turns the TypeScript pause off.

What else changes for staff:

- An element decision they already make is stored on the element row, and the screen shows that row on reload.
- The customer page and the customer list stop presenting a stale rules run as the current disputable total. A run is out of date when its `eligibility_revision` differs from the customer's, when its invoice ids are not the invoices that `decisionApproves` accepts now, or when any stored invoice review revision differs. The total is replaced with "Out of date" and the line "These checks are out of date. Run them again." The old `ProcessingRun` row is left as it was. Walkthrough Test Co is that case: a pre-H2a run still holds 1,900.00 USD, and zero invoices pass `decisionApproves`. After this, that page shows the out-of-date line and does not show 1,900.00 as the current total.
- Existing invoices gain `needs_reground` on line fields and on elements that have no boolean grounding result. Staff do not get a new verification control in this pull, so they cannot clear that status yet. That is H2c. Approval is frozen anyway.
- A refused re-read still shows its current note. Clearing that note after a later successful read is H4.

## 13. Tests

Besides the split, the approval non-increment, the ready-function agreement, and the pause agreement:

- A direct `ChargeLine` update as `dd_app` leaves `approved_revision` null and leaves the field's verification status something other than `verified`.
- A correction leaves the origin row byte-for-byte unchanged.
- The version row's `[effective_from, effective_to)` is the revision range the previous state was current for.
- A rules run's `invoice_revisions` equals each invoice's `review_revision` at read time.
- A review change on invoice A makes a rules run that also read invoice B fail the stale check.
- A second approval audit insert increments `eligibility_revision` by one more.
- `recordLedgerEntry` commits when the latest rules run's eligibility revision is already behind.
- Two connections run a review command against the same customer. Both lock the customer, then the invoice. The second waits, then commits, and neither deadlocks. The revision ends one higher than a single command, or at the single-command value if the second was rejected as stale. The test asserts which of those happened from the revision it passed in.
- As `dd_app`, the `approved_revision` update and the fabricated `review-v1` insert are refused.
- The migration's status backfill matches the table in section 8 on a fixture with one `extract-v1` element grounded true, one grounded false, one grounded null, one line with `grounded = true`, and one invoice with no extraction record.
- The customer-page reader, given a finished rules run whose summary total is 1900.00 USD and whose approvals lack `review-v1`, reports the run out of date and does not report 1900.00 as the current disputable total.

## 14. Out of scope

- H2c staff actions: fragment UI, setting verification, picking a conflict, recording acknowledgements, the charge-type editor, and the re-authorize action in section 10.
- H4: matching a re-read to the stored extraction, requeue of a stored read, and clearing the refused-re-read note.
- H3: report and portal invoice identity.
- H5: tenant keys.
- Applying migrations or Terraform, and merging.
