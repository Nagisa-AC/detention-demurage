# H2b: Storage, review revision, and controlled approval

Architecture and the two-pull split are approved. This revision settles the review-write path, the reset of synthetic decisions, the lock order, the freshness check, authorization storage, and allocations before part 1 is written. Items 7–11 are settled here and stay frozen until part 2. No code in this pull.

Production holds only synthetic test data. Resetting current rows to the stored extraction, and leaving old decisions in the audit log, is approved.

The approval freeze from H2a stays through both pulls. `approvalPaused()` remains a literal `true` in `packages/dd-core/src/rules/moneyPolicy.ts`. `setApprovalPausedForTests` stays exported only from `dd-core/testing`. The pause sentence stays `Approval is paused while review checks are updated.`

## 1. What is wrong today

`ElementValue` and `ChargeLine` store one current row. A reviewer decision is appended to `AuditEvent` and replayed by `carryDecisions` in `apps/dd-web/src/review-view.ts` and `buildRunInvoice` in `apps/dd-web/src/rules-input.ts`. `Invoice` has no `review_revision`. `lockInvoice` locks only the invoice. `conventionAmount` in `apps/dd-web/src/finding-status.ts` picks the latest finding for a status and convention by `finished_at` and does not check eligibility or that the finding is on the current successful run. `prepareChecks` reads inputs, then `writeSuccess` stores the run in a later transaction. `finishReport` reads its inputs, then stores the PDF in a later transaction. `ChargeAllocation` is unique on `charge_line_id`, so a retired line cannot receive a later allocation. The worker inserts `Invoice`, `ElementValue`, and `ChargeLine` directly in `apps/dd-worker/src/queue.ts`.

`confirmed_absent` is not a stored element state. The check on `ElementValue` allows `present`, `unreadable`, `suggested_absent`, and `not_applicable`. The rules recognize a confirmed absence only through the branded object from `packages/dd-core/src/review.ts` (`isConfirmedAbsent`). A plain `{ state: "confirmed_absent" }` is not a rule input.

## 2. Current row, origin, and versions

`ChargeLine` and `ElementValue` stay the current row. Two new tables are insert-only.

`ChargeLineOrigin` and `ElementValueOrigin` hold the extraction information held when the row was created. For a row created by `store_extraction`, that is the extraction just stored. For a row that already exists at migration, that is the extraction information held at migration time. The migration copies the current columns into the origin. It does not reconstruct an earlier model output, and it does not copy old corrections onto the current row.

`ChargeLineVersion` and `ElementValueVersion` hold the previous current row. A `BEFORE UPDATE` trigger on the current tables inserts that previous row. A `BEFORE DELETE` trigger rejects every delete. A `BEFORE UPDATE` trigger rejects a change to `id`, `line_id`, or `element_key`.

`ChargeLine.retired` is a boolean, default false. A retired row stays. `line_id` stays unique per invoice, including retired rows. The next `ln_N` is one past the highest suffix already stored for that invoice, including retired rows. The database path does not use `nextLineId` from `packages/dd-core/src/review.ts`.

Each version row stores `effective_from` and `effective_to`, both `review_revision` values, as a half-open range `[effective_from, effective_to)`. The current row stores `since_revision`. A check requires `effective_from < effective_to`. A unique constraint on `(row id, effective_to)` refuses a second version that closes the same revision. One operation that updates the same row more than once writes one version, for the row as it was at the start of the operation.

`review_revision` starts at 0 on every invoice. The extraction insert does not write a version and does not increment it. A version is written only when a review-content column changes. Bookkeeping does not write a version: `created_at`, regions, `biller_id`, the grounding booleans, `since_revision`, and inserts into the origin and version tables.

## 3. Controlled writes

Review writes go through `SECURITY DEFINER` functions only. `dd_app` loses direct `INSERT` and `UPDATE` on `ChargeLine`, `ElementValue`, both origin tables, both version tables, the verification columns (part 2), the conflict-pick storage (part 2), and the acknowledgement table (part 2). Direct `INSERT` and `UPDATE` on those tables as `dd_app` raise an insufficient-privilege error.

The extraction insert is the only other writer of those rows, and it goes through `store_extraction`. That function inserts the invoice, the current rows, and the origins. It does not insert versions, does not increment `review_revision`, and does not increment `eligibility_revision`.

Each review operation is one function:

- `record_element_state` writes one element's current state, including a confirmed absence.
- `apply_line_edits` applies the line edits for one customer. The edits may name more than one invoice.

Each function takes the expected `review_revision` of every invoice it will change. A mismatch raises `This invoice changed. Reload it and try again.` and writes nothing.

Inside the function, in this order:

1. Lock the customer, then the invoices, then the child rows, in the order in section 5.
2. Write each changed current row once, with its final values.
3. The version trigger writes one version for that row. A second update of the same row in the same operation is not issued. The unique constraint on `(row id, effective_to)` rejects a second version for that revision if one is attempted.
4. Increment `review_revision` by exactly one on each affected invoice.
5. Increment `Customer.eligibility_revision` by exactly one.

The increment statements are unconditional. There is no argument and no setting, including `set_config`, that chooses whether the revision was bumped. A caller cannot suppress the bump. The review-content bump happens only in the function body. `dd_app` is not the table owner and is not a member of the function owner, so it cannot create a trigger on these tables or replace the function. The revoke migration removes its direct writes. It does not change ownership.

A statement that fails inside the function rolls the transaction back. The test aborts after the function starts writing and checks that no version row and no revision bump remain.

`dd_app` keeps `UPDATE` on `Invoice.biller_id` only, by column grant. `Invoice.unresolved` is review content. `store_extraction` sets it. A later change waits for the controlled function that H2c calls, which follows the same bump rules. There is no direct grant in part 1. Every other invoice column, including `review_revision`, `extraction_record`, and the approval columns added in part 2, is not writable by `dd_app` on `INSERT` or `UPDATE`. New invoices are inserted only by `store_extraction`.

### Deploy order

Uploads keep working through every migration. The controlled extraction path exists and is in use before any migration revokes direct `INSERT`.

Part 1 ships `20261202120000_review_storage`. The revoke migration is a follow-up pull, opened only after this one is deployed and confirmed. It carries the permission tests. Creating each function revokes `EXECUTE` from `PUBLIC` and grants it to `dd_app`. The storage migration does not revoke direct `INSERT` or `UPDATE`.

The hand rollout for the storage migration is: stop the worker, close the staff app, apply `20261202120000_review_storage`, merge, deploy the new web application and the worker, then confirm and reopen staff access. Both deploys finish before staff access reopens. Confirmation is a newly read invoice with an origin row for every stored element and every charge line, and a staff correction that is still on the row after reload. The follow-up permission revoke has to be completed before the controlled-write guarantees are fully enforced.

## 4. Existing review decisions

The migration does not materialize old corrections and does not infer verification from old approvals. Current rows stay at the values already stored, which for this data are the extraction values. Every invoice needs a fresh review. `invoice_is_approved` stays false until a later `review-v1` approval, which the pause still refuses.

Every historical decision stays in `AuditEvent`. The migration does not update or delete those rows. After migration, an invoice that had a correction and a confirmed-absence decision shows the stored extraction on the current row, is not approved, and still has both decisions in the audit log.

A confirmed absence on the new path is a current row state. `record_element_state` sets `ElementValue.state` to `confirmed_absent`, with null text, null value, and null page. The state check and the page check gain that state. The reader that builds a rule input, when it sees that stored state, builds the branded object `isConfirmedAbsent` already recognizes, using the brand in `packages/dd-core/src/review.ts`. `forRules` and `classifyPrintedTotal` stay as they are, so R1's confirmed-absence behaviour stays as it is. `elementValueSchema` continues to reject a bare `{ state: "confirmed_absent" }`. Only the branded object enters the rules. The migration does not set this state from old audit rows.

`carryDecisions` stays in `dd-core` for the CLI and the unit tests. The database path does not call it. The CLI applies a decision file once, only onto a fresh extraction (`since_revision` 0 and no version rows). `buildRunInvoice` stops throwing `A line edit is not on the saved invoice.` and reads the current non-retired rows.

## 5. Lock order

One order, for every function and command that writes review content or acts on money:

1. `Customer` `FOR UPDATE`.
2. `Invoice` `FOR UPDATE`, in `id` order, for every invoice the operation names.
3. `FindingStatus` `FOR UPDATE`, in `id` order, only for invoices already locked, and only when the operation updates a status or its mismatch note.
4. `ChargeAllocation` `FOR UPDATE`, in `id` order, only for lines already covered by a locked invoice, and only when the operation marks an allocation stale.
5. Then the current line and element rows.

Review functions, send, acceptance, report export, publish, the mismatch-note write that part 2 adds to `apply_line_edits`, and allocation invalidation all take these locks in this order and skip a step they do not need. Send and acceptance lock the customer, then the invoices in the approved set, then the one `FindingStatus` they act on. Export and publish lock the customer, then the invoices in the approved set. They do not lock `FindingStatus`.

No trigger takes a parent lock. Direct writes are refused, so a trigger cannot run for `dd_app` after a child row is locked. The version trigger inserts a version row and does not lock the customer or the invoice. The functions already hold those locks before the update.

Tests: a review and a send on the same customer, a review and an acceptance on the same customer, and a direct write refused while a controlled function holds the customer lock. Each pair runs in both orders. Neither deadlocks, and the second either waits and then rechecks or fails the revision check.

## 6. One freshness check

Send, acceptance, report export, and publish all call one check. A run is fresh only when all of these hold:

- `money_policy` is `money-v1` and `review_policy` is `review-v1`.
- `eligibility_revision` on the run equals `Customer.eligibility_revision`.
- The run's invoice set equals the approved invoice set.
- Each stored per-invoice `review_revision` equals that invoice's current `review_revision`.
- When the action names a finding, that finding exists on this run.

The run used is the latest finished rules run for the customer (`finished_at`, then `id`). If that run failed, or if any of the metadata above is missing, the action refuses. It does not use an older successful run. The refusal sentences stay the ones already in use: `Run the checks again first` for send and acceptance, and `Checks have not run on every approved invoice. Run checks again.` for export and publish.

`conventionAmount` stops choosing the latest finding for a status by `finished_at`. Acceptance reads the finding from that same latest finished run. If the finding is not on it, acceptance refuses. It does not fall back to an older finding or an older run.

`prepareChecks` still reads the clock and the inputs before `writeSuccess`. The consistent snapshot is the re-check inside `writeSuccess`, not a repeatable-read wrapper around both steps. `writeSuccess` locks the customer first, re-reads `eligibility_revision`, the approved invoice set, and each invoice's `review_revision`, and inserts the successful run only when those match the prepared snapshot. The revisions stored on the run are those re-checked values. A concurrent correction takes the same customer lock, so it cannot commit between the re-check and the insert. If it committed before the lock, the re-check fails and no successful run is stored.

The report worker re-checks the same predicate inside the storage transaction, against the rules run and the invoice revisions it actually read, before it stores the PDF. If they changed, it refuses and does not insert `ReportExport`.

Recording a payment, a settlement, or a reversal does not run this check. Historical `ReportExport` rows and ledger rows stay as stored.

A rules run, export, or publish that is not fresh is shown as `Out of date` with `These checks are out of date. Run them again.` The old run row is not rewritten.

## 7. Authorization storage

A `FindingStatus` authorization is the exact claim, stored on the status row:

- `authorized_run_id`
- `authorized_finding_id`
- `authorized_convention`
- `authorized_amount` and `authorized_currency`
- `authorized_claim`, the finding's line ids, evidence, expected, and actual, plus the contract version and free-time values the run used

Part 1 adds the columns and `set_finding_authorization`, which writes them. H2c is the staff action that calls it. Until the columns are set, send and acceptance refuse, because a missing authorization does not match the current finding.

Send and acceptance compare these stored fields with the finding on the fresh run from section 6. A difference in amount, currency, or `authorized_claim` refuses the action. That includes a change caused by another invoice's correction, a contract or free-time change, or a retired line, even when the `FindingStatus` identity (customer, invoice, rule, ground, part, line key) is unchanged. The comparison is the security check. The mismatch note is not.

The test sets an authorization, changes another invoice so the next run produces a different amount for the same status identity, and shows send and acceptance refuse.

## 8. Allocations

The unique constraint on `ChargeAllocation.charge_line_id` and the unique constraint on `(charge_line_id, customer_id)` are replaced by one partial unique index: at most one row per `charge_line_id` with `stale = false`.

`ChargeAllocation.stale` is a boolean, default false. A historical row is immutable except the controlled change to `stale = true`, which only `apply_line_edits` performs. A container, charge-type, or date change marks the current allocation stale. A days, rate, or amount change does not. `charge_line_id` on the allocation and on `LedgerEntry` is not moved to a new line.

The Prisma relation becomes a list. The current allocation is the non-stale row. Readers of current trip spans and of matching skip retired lines.

Tests: an allocation marked stale, then a new non-stale allocation on the same line, succeeds. Two non-stale allocations on the same line are refused.

## 9. What increments the revision

| Change | `review_revision` | `eligibility_revision` |
| --- | --- | --- |
| Line or element value, including a confirmed absence | once per affected invoice | once per operation |
| Fragment state (`Invoice.unresolved`) | once | once |
| Verification status (part 2) | once | once |
| Conflict pick (part 2) | once | once |
| Approval, or clearing an approval | no | once, by the existing audit trigger |
| Retire, in an operation that already incremented for the new rows | no extra | no extra |
| `store_extraction` | no | no |
| Bookkeeping columns, origin inserts, version inserts | no | no |
| Page acknowledgement (part 2) | no | no |

`eligibility_revision_on_audit` keeps counting a `review_decision` whose outcome is `approved`, and it keeps counting reissue, unpaid, and settings. It does not count `approval_cleared`. The review function has already incremented eligibility for the content change, unconditionally, before it records the clear. A later clear that is not part of a content change is its own controlled function. That function increments eligibility itself and then records `approval_cleared`. Neither bump reads a caller-writable setting. `approve_invoice` does not increment eligibility. The existing trigger does, once, when it inserts the `approved` audit row.

## 10. Part 2, settled before it is written

Part 2 replaces `review_v1_guard` with `approve_invoice`. The function's first statement is an unconditional `RAISE` of the pause sentence. No table, setting, argument, or environment value can skip it. H2c replaces the function and deletes that statement. While it is frozen, the web entry points also refuse with the same sentence.

### Approval checks

`invoice_review_ready(invoice_id)` is `SECURITY DEFINER` and returns true only when every check below passes. `approve_invoice` calls it after the pause statement is removed. A TypeScript predicate of the same checks is tested against it.

Per field, the status is one of `automatic`, `verified`, `corrected`, or `confirmed_absent`, and the status snapshot matches the current field: the value or the normalized state, the source page, the field version, and the extraction id. A source-page change makes the verification stale even when the text is the same.

The function requires every required row to exist. A missing row fails the check. It does not pass by looking only at rows that happen to be present.

`confirmed_absent` and `not_applicable` are separate states from a verified present value. A present value needs a verification status. A confirmed absence is the stored state from section 4 and is acceptable only as that state. `not_applicable` is acceptable only where the element list already says the field does not apply.

Financially relevant header fields are covered, including currency and the identity fields (invoice number, billing party, billed party).

The invoice has a valid `extraction_id`, and `page_set` is complete and contains at least one page. Acknowledgement coverage is checked against that page set, so an empty or missing page set cannot pass.

`ChargeLineOrigin` gains `charge_page`, the charge-type source page. The current line gains `charge_page` in the same migration. Existing rows get a null page and therefore cannot verify that field until a later review.

### Grants and the trust boundary

Owner-only columns are protected on `INSERT` and on `UPDATE`. `dd_app` has no table-level `INSERT` or `UPDATE` on `Invoice`, `ChargeLine`, `ElementValue`, the origin tables, the version tables, or `FindingStatus`. Column grants, where a direct write remains, list only `Invoice.biller_id`. `approved_revision`, `approved_by`, `approved_at`, `review_revision`, and `extraction_record` are not in any `dd_app` insert or update grant.

The approval audit guard admits an insert only when `current_user` is the owner of `approve_invoice`. It does not merely reject the name `dd_app`. A second role that is not that owner is refused. Tests read `pg_proc.proowner` and the role memberships and assert the owner is not `dd_app`, `dd_app` is not a member of the owner, and the owner is not a member of `dd_app`.

`EXECUTE` on every definer function is revoked from `PUBLIC` and granted only to `dd_app`.

### Guarantees

The database guarantees that an approval is inserted only by `approve_invoice`, and only when `invoice_review_ready` returns true. It cannot prove that a person looked at the PDF. Every staff member connects as `dd_app`, and the reviewer id is a value the application sends.

### Conflict picks

A pick may name any candidate, not a left or right side. The pick stores the page and the value of the original conflicting sighting. `apply_line_edits` or `record_element_state` accepts the pick only when that page and value appear in the stored `element_conflicts` array. The original conflict array is never updated or deleted. A trigger rejects both. Three or more candidates are valid. The pick is one of them.

### Verification provenance

Automatic status is set only by `store_extraction`, from the original extracted value's grounding result. A later correction never sets `automatic`. Element fields use `ElementValue.grounded`: `true` sets `automatic`, `false` sets `ungrounded`, and null sets `needs_reground`. Every existing line field is `needs_reground`. The line-level `ChargeLine.grounded` flag is not a per-field result, and a field missing from `page_records[].ungrounded` is not treated as grounded. New extractions store a boolean per line field and set `automatic` or `ungrounded` from that boolean. Old rows leave those booleans null.

A bookkeeping-only change does not write a version and does not change a verification status.

### Mismatch note and acknowledgements

Part 2 adds `FindingStatus.mismatch_note` and replaces `apply_line_edits` with the same body plus one write: when a line it changes appears as a whole token in the status's `line_key` and the status is past `identified`, set the note to `A line on this finding was corrected after it was disputed.` The note is a display aid. Send and acceptance do not read it for the security decision in section 7. The status column is not rewritten.

`PageAcknowledgement` is created in part 2, empty. Columns: customer, invoice, extraction id, reviewer sub, page, and a server timestamp. Unique on extraction id, reviewer sub, and page. Part 2 does not add a staff control that writes it. Writing a row does not increment `review_revision`.

### Notes recorded while part 1 was in review

These stay in part 2. Part 1 does not implement them.

- `FindingStatus.authorized_run_id`, `authorized_finding_id`, `authorized_convention`, `authorized_amount`, `authorized_currency`, and `authorized_claim` are protected from direct `INSERT` and `UPDATE`.
- `set_finding_authorization` validates the fresh run and the finding, takes the amount and the claim from stored data rather than from caller values, and keeps each authorization decision in history.
- The origin tables gain the charge-type source page and the fragment and predecessor lineage for joined and split lines.
- The approval freeze stays until H2c.

### Corrections from the part 2 review

These replace the earlier sentences in this section where they differ.

Current approval is `approved_revision` not null, equal to `review_revision`, and a review-v1 approval event for that document. An event that names an `invoice_id` counts only for that invoice. A correction that advances `review_revision` clears the approval until `approve_invoice` runs again. Rules runs, freshness, the review screens, allocation, findings, the invoice list, and report export all read `invoice_is_approved`.

Approval checks fail closed. A helper result of null is a refusal. A partially filled verification object is a refusal. An invoice with no live charge line is a refusal.

A line currency that differs from the invoice currency is refused. Currency stays the verified header field. An unreadable element is never verified present because its printed text was grounded.

The page list has to be exactly the unique pages 1 through `page_count`, and `pdf_page_count` has to agree. A source page used by a verified field has to be in that set.

A conflict pick is accepted only when the saved text and page are the picked candidate's. Saving a different value is a correction with its own verification record. The original conflict evidence stays.

The element backfill sets `automatic` or `ungrounded` only when the current field still matches `ElementValueOrigin` on an extract-v1 invoice. A changed field starts as `needs_reground`. The original grounding is not rewritten.

`ElementValueVersion` stores the verification status, field version, and snapshot. A verification-only change writes a version and bumps `review_revision`. Lineage that was not recorded is null. An empty array is not used as a stand-in for unknown provenance.

### Notes for H2c

These are not implemented in part 2.

- Approval carries the expected review revision, and an older form cannot approve a newer review.
- Authorization history records the approving actor and a timestamp.
- The real approve command calls `approve_invoice` before the freeze lifts.
- Acknowledgements stay scoped to the extraction, with the final approval attesting the exact revision.
- Approval refuses an invoice with no live lines.

## 11. Tests

Part 1:

The permission tests move with the revoke migration into the follow-up pull. They are not part of this pull.

- Direct `UPDATE` and `INSERT` as `dd_app` on the review tables are refused after the revoke migration.
- An upload and an extraction succeed after the first migration and again after the revoke.
- One `apply_line_edits` call that touches two invoices increments both `review_revision` values and increments eligibility once.
- Two updates of one row in one operation write one version.
- A rolled-back operation leaves no version and no bump.
- No caller-supplied setting suppresses the bump.
- An invoice with an old correction and an old confirmed absence shows the extraction after migration, requires review, and still has both decisions in the audit log.
- A review and a send, a review and an acceptance, and a refused direct write against a controlled function, in both orders.
- Send, acceptance, report export, and publish each refuse when the latest rules run failed, and none of them reads an older successful run.
- Acceptance refuses when the finding is absent from that latest run.
- A queued report that goes stale before the worker commits storage is refused, and no `ReportExport` row is inserted.
- A correction that commits during a rules run leaves either a stored revision matching the inputs just read, or no successful run.
- A changed cross-invoice finding under the same `FindingStatus` identity is refused.
- A stale allocation followed by a current allocation on the same line succeeds. Two current allocations are refused.
- Every H1 and H2a money regression test.

Part 2, in addition:

- A page change or a value change invalidates verification when the snapshot no longer matches.
- A missing required row fails `invoice_review_ready`.
- Acknowledgement coverage fails when the extraction id is missing or the page set is empty or incomplete.
- A pick among three or more candidates matches a stored sighting, and a page or value that is not in the stored conflict is refused.
- `INSERT` and `UPDATE` of a protected column as `dd_app` are refused.
- The audit guard refuses a role that is not the function owner.
- Function owner and role memberships match section 10.

## 12. Pulls

Part 1 is items 1–6 of the review notes, as sections 2–8 here, plus the upload order and the no-fallback rule. It includes the storage migration, the worker switch, the freshness check, the authorization columns, and the allocation index. The revoke migration is the follow-up described in the deploy order. `review_v1_guard` stays, so a `review-v1` approval still cannot be inserted.

Part 2 is the approval function, the grants, the verification columns and backfill, the conflict-pick storage, the mismatch-note column, the replacement of `apply_line_edits` that sets that note, and the empty acknowledgement table. The function still refuses every approval with the pause sentence.

Both pulls stay frozen. H2c is the staff actions: fragment and verification UI, conflict picking, acknowledgements, the charge-type editor, and re-authorize. H4 is re-read matching. H3 and H5 are unchanged.

Migrations and Terraform are applied by hand. Nothing in these pulls is merged from the agent.
