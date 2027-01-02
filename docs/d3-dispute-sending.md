# D3: sending disputes to carriers (plan, revision 3)

Status: plan only. No code, migrations or Terraform in this PR. Nothing here is applied or deployed. Revision 3
is the final design round. D3a-1 starts only after the owner approves this revision.

Amended 2026-12-21 by the owner's recovery and fee rules (section 0a). The amendments change D3a-4 and the
D3c outline only; D3a-1 to D3a-3 are unaffected.

Revision 1 is not in the repository (no branch, PR or file mentions it). Revision 2 was written from the design
review in the project thread and checked against `main` at f3d15ce. Revision 3 applies the owner's final review
(section 0) to the same architecture and the same four-PR split.

Scale: one person runs Tidemark and there are no customers yet. Every guarantee below is kept, but it is built
from database functions, one or two small tables per idea, and things staff do by hand. Nothing new runs in
the background.

## Contents

0. Revision 3: what changed, and where I disagree
0a. Amendments of 2026-12-21: recovery, fees, and work after authorization ends
0b. D3a-4 as built: the two-PR split and the owner's decisions of 2026-12-21
0c. Amendment of 2027-01-01: late requests
1. What the repository says today
2. Revision 2 review findings
3. D3a design
4. D3b and D3c outlines
5. What is reused or extended
6. Migrations, Terraform and IAM
7. PR split, dependencies and rollout
8. Tests for each PR
9. Decisions
10. Checklist before the first live carrier submission

---

## 0. Revision 3: what changed, and where I disagree

Each point was checked against the code. Nothing here adds a feature or a service beyond what the point needs.

**1. Correlation and uncertain sends** (3.7). A footer reference `Tidemark ref: TM-xxxxxxxx`, from the root
package id, is part of the approved material. Each attempt stores its id, the SES `MessageId` from the response,
and the `Message-ID` header staff observe on the BCC copy. Tidemark no longer sets or trusts its own
Message-ID. SES message tags carry the attempt id and the reference, unused in D3a. Staff search audits@
(All Mail and Spam) for the reference. The one-hour "not sent" rule is gone: a missing BCC copy proves nothing,
so an uncertain attempt can never be settled as not sent. After 24 hours, one manual resend is possible, with a
risk acknowledgment, a customer-approved revised email ("Resent: …", same reference), and the initial-send
checks with the explicit attempt exception (3.6, 3.7). A
second partial unique index allows exactly that one exception (3.7). An uncertain attempt near its filing
deadline is escalated on the staff home page.

**2. Approval lapses** (3.3). No write on read anywhere. Every function that makes a material change writes the
lapse in its own transaction: draft regeneration with different material, a draft withdrawn as no longer
eligible, finding status changes, reauthorization, recipient retirement or replacement, authorization and legal
name changes. Time-based expiry (30 days, authorization end, filing cutoff) is computed from dates and needs no
write, because time never goes back. The material is built from `FindingStatus` ids and `FindingAuthorization`
ids, never `Finding` ids or run ids, so identical material survives unrelated rules runs.

**3. Customer portal** (3.5). Approve, Request changes, Decline and Withdraw. Approvers preview the exact
attachments. To keep the portal key away from `documents/`, the package stores frozen copies of its attachments
under `disputes/packages/`, and the portal reads only that prefix, by version id, after a customer-scoped
database function names the file.

**4. Carrier representation** (3.2). Per customer, biller and channel, as now. Evidence is a separate stored
file that may be general (one carrier reply backing several customers' records) or specific to one customer.
Each record states the carrier's requirement; a general confirmation never satisfies a customer-specific
requirement. Sends to a carrier are held until its record exists. A shared carrier identity is a later item.

**5. Corrections.**

- Amount states are `established` and `not_established` (section 1). Review-only disputes with no dollar
  demand are allowed. Revision 2 wrongly said `needs_info`.
- The deadline is enforced for `conflicting_resolved` as well as `printed_open`, with valid dates and a stored
  cutoff instant in a stated time zone (3.6).
- Reauthorization is guarded explicitly: `set_finding_authorization` refuses during a live or uncertain attempt
  and lapses packages otherwise (3.8). The status trigger cannot see it (section 1).
- S3 version ids are pinned next to hashes for authorization documents, package attachment copies, the sent
  MIME, carrier representation evidence and correspondence evidence.
- The gate is split: `dispute_initial_send_checks` (refuses findings sent before) and
  `dispute_followup_checks` (for D3b follow-ups, does not). A resend uses the initial-send checks with the
  explicit attempt exception (3.6).
- D3c records each recovery once and allocates it across findings (4.2).
- Every dispute write goes through a `SECURITY DEFINER` function that also writes an `AuditEvent` (3.11).

**6. Decisions recorded** in section 9.

**Where I disagree or narrow the ask** (real points, each small):

- *"Record a lapse in the same transaction as any material change."* Some changes are only material once the
  draft is rewritten. An element edit on the invoice can change the body text, but nobody knows whether it
  does until the generator runs. In that gap the package is not lapsed, but it cannot be sent either: the gate
  requires the current draft to be built from the latest run with the package's exact material. The lapse is
  written by the regeneration transaction (from the after() hook or `pnpm disputes reconcile`), never by a page
  read. Nothing escapes: the only way to send is through the gate, and the gate never accepts mismatched or
  unregenerated material.
- *"The resend keeps the same reference."* Agreed, which means the reference belongs to the root package, not
  to "the package id" of the resend. The resend package stores `root_package_id` and copies its reference.
- *Pinning version ids for invoice attachments.* `Document` has no version id, and adding one to every document
  is outside D3. The package's frozen copy under `disputes/packages/` is what gets pinned, with its own version
  id and the source document's hash.
- *Cutoff time zone.* No reviewed data gives a carrier's time zone. When the carrier does not state one, the
  cutoff is the start of the last day in New York time (04:00 or 05:00 UTC). That is before the end of that day
  in every time zone up to UTC+14, so it is safe wherever the carrier is, at the cost of blocking sends on the
  last day itself.

**Corrections at approval (owner, 2026-12-18).** Revision 3 was approved with these changes, folded into the
sections below:

- D3a-1: `CarrierRepresentationEvidence` has a nullable `customer_id`, required for `customer_specific`
  evidence and null for `general` evidence, with ownership enforced in the database (3.2). A signed
  authorization belongs to one verified legal identity; a legal name change makes it `legal_name_changed`, so a
  new authorization is needed before another send (3.2). v1 drafts read `inputs_changed` after D3a-1, not
  `template_changed`, because the basis hash changes too (section 8).
- D3a-3: both attempts of one initial send belong to one logical submission; finding transitions and money
  records are written once, whichever attempt is confirmed first, and replies and recovery attach to the
  logical submission (3.7). Deadline, authorization and approval expiry use `clock_timestamp()` taken after the
  locks (3.6). Section 0's resend wording now matches 3.6.

---

## 0a. Amendments of 2026-12-21: recovery, fees, and work after authorization ends

The owner set five rules after approval. They are folded into P1-9, 3.9, 3.10, 4.2, sections 7 to 9 and
the D3a-4 tests. In short:

1. **Credits count when issued, not when applied.** A credit counts as recovered once staff have verified
   that the carrier issued it and that it is final, unconditional and usable. Whether and when the customer
   applies it does not matter. A promised, proposed or conditional credit is correspondence, not money. The
   D3a-4 ledger hint that told staff to wait for application is removed (P1-9, 3.9, 4.2).
2. **Fee: 25% of documented net recovery.** A credit followed by a rebill of the same charge counts only the
   net. A written waiver of an unpaid charge counts. A reversal reverses its share of the fee. D3c adds a
   waiver ledger kind (4.2).
3. **Recording outlives the authorization.** For a dispute submitted while the authorization was valid, staff
   can still record carrier replies and recoveries after the authorization expires or is revoked. The
   authorization gates sending only. D3a-4 adds a regression test (3.9, section 8).
4. **An accepted dispute stays visible until it is paid or resolved.** It stays on the staff lists until its
   full agreed amount is recovered or staff record how the rest was resolved. A partial acceptance can get a
   later decision on its open part (3.9).
5. **Fees have no cutoff after termination.** Recoveries from disputes submitted during the engagement carry
   the fee whenever they arrive, including after the authorization or the engagement ends (4.2, section 9).

## 0b. D3a-4 as built: the two-PR split and the owner's decisions of 2026-12-21

D3a-4 ships as two PRs. **D3a-4a** (this section): correspondence, bounces, follow-ups, customer updates and
their notices, and the staff Disputes page. **D3a-4b**: recovery resolution and open-part decisions (rule 4 of
0a). The owner's decisions and corrections, as built in 4a:

- **Bounced disputes are not resent.** A dispute whose send bounced cannot be sent again in D3a (the never-sent
  rule and the one-resend rule stand). An unresolved bounce surfaces by itself in Follow-ups due on the Disputes
  page, with the dispute's deadline, until staff record how the dispute was handled. No flow suggests a resend.
- **A bounce is two facts**, each recorded once: *address verified* (staff checked the address receives mail)
  lifts the block on the address for new packages and the send gate; *dispute handled* takes the bounce off
  Follow-ups due. A later reply from the carrier never lifts the block. An address is verified only on its latest
  bounce for that customer: the page offers it there only, and the database refuses an older one ("a newer
  bounce was recorded, reload").
- **An invoice whose printed address bounced is not a dead end.** Only while every address the invoice gives is
  blocked by a bounce for this customer, staff may choose a current, verified email contact on file for that
  carrier, with a reason. The contact must fit the invoice's charges and must not be blocked itself. While
  another printed address works, only the invoice's own addresses are offered. The rule is one function in SQL
  (`dispute_recipient_options`) with a TypeScript twin (`recipientOptions`) that takes the blocked addresses; the
  selection, the preparation, the insert guard and the send gate all enforce it. The chosen recipient is part of
  the material the customer approves. A choice made because of a bounce is used only while the block stands: if
  the printed address is verified first, the next package goes there again. A prepared package keeps its
  recipient. Choosing another recipient ends an open package whose address bounced, so the customer approves
  again. Preparing again does the same: when the chosen contact bounces after the printed address was verified, no
  choice is needed, so staff prepare to the printed address, which ends the blocked package (`recipient_changed`),
  approved or not, and asks for a fresh approval. An open package whose address works still blocks a new one. The
  dispute that bounced is still never sent again.
- **A withdrawal is about the whole dispute once any send of it started.** `after_send_started` was decided from the
  withdrawn package's own sends, so withdrawing an approved, unsent resend did not stop a later one. It now looks at
  every send of the communication that SES did not refuse (`dispute_any_send_started`), for the portal and for staff.
  `dispute_withdrawn(communication)` is the one check: the send gate, the resend acknowledgment, the resend
  preparation and the insert of any package refuse after it, and the withdrawal ends the dispute's other open packages
  (`dispute_withdrawn`). It also reads withdrawals recorded before this rule by comparing times. Confirming an
  uncertain send from audits@ stays possible. The portal says what this package's own email came to (`send_state`)
  and, apart from it, what the dispute's other emails came to (`other_send_state`), so a package that was never sent
  never says it was.
- **`/disputes` is a staff page** with four lists over every customer: Follow-ups due (open follow-ups due by
  today, and unhandled bounces), Uncertain sends (every attempt whose effective state is uncertain, a stale
  `sending` included), Notices not sent (approval notices that failed, and every person a
  customer update is for who was not told, until a try succeeds or staff resolve it), and Authorizations ending soon (within 30 days, or ended while
  the customer has open disputes).
  The headline counts the first three lists and names the authorization reminders separately.
- **Sent disputes** (follow-up to 4a, migration `20270102180000_sent_disputes`) sits below those four lists, so staff
  can find a dispute when the carrier answers. It is not a work list and the headline does not count it. One row per
  dispute (communication) with any send that SES did not refuse, handled, withdrawn and answered ones included. A
  resend copies the first email's reference and recipient (3.7), so a dispute has one of each and a resend adds no row.
  - Status, first match wins: Withdrawn, Bounced (until staff mark the dispute handled), then the send: Sent, Being
    sent, Uncertain. A dispute confirmed from the reference alone is Sent, although both attempts stay uncertain.
  - The latest email that came back shows with its kind and day. Bounces, delivery delays and automatic replies are
    marked "Not an answer from the carrier."
  - One search box covers the reference (with or without `Tidemark ref:`), invoice number, customer, carrier and
    recipient, as plain text, in the database (`staff_sent_disputes`). At most 50 rows show, newest first, with the
    full count. The text travels in a server action's body, never in a URL or a log.
  - The same list, for one customer, is on that customer's Dispute drafts page once a dispute was sent.
  - Disputes recorded with the old "Mark sent" before D3a-3 have no send attempt, so they are not listed. The
    customer's findings table still shows them.
- **Who an update is for is recorded with it.** `DisputeNoticeRecipient` rows are written in the transaction that
  records the update, one per active approver, so an interruption loses nobody. Each email is claimed first
  (`DisputeNoticeClaim`): the claim checks, under the customer's lock, that the person is still an active
  approver and that no send succeeded, was resolved, or is running. The result is saved against the claim. A
  claim with no result can be retried after 5 minutes; in that rare case the person may get the notice twice. SES is
  called once per notice, with no SDK retries. Only a definite refusal is recorded as failed. A timeout, a lost
  connection, a 5xx, throttling or an answer without a message id leaves the claim without a result, by the same rule
  as a carrier email (3.7), so it shows as being sent for 5 minutes and then warns that a retry may be a second copy. A
  retry names one person and emails nobody else. Someone who stopped being an approver is not emailed and stays
  listed until staff resolve it.
- **Notices after the authorization ends.** With no active approver, one recipient row for nobody is recorded;
  staff tell the customer another way and resolve it by hand. Inactive approvers are never notified. While
  nobody an update was for could be told, staff may add an approver who is active now, on purpose.
- **Approval notices are claimed too** (`DisputeApprovalNoticeClaim`), first tries and retries.
  `claim_dispute_approval_notice` checks right before the email, under the customer's lock, that the package still
  waits for approval, that the person is an active approver, and that no try succeeded, was resolved by hand or is
  running. A page opened earlier, or two retries at once, cannot send a second email. An approval notice whose try has
  no result can be retried after 5 minutes or resolved by hand.
- **One saved email is one record per dispute.** A partial unique index on the dispute and the file's SHA-256
  holds it. The same details again return the record on file and send nothing. Different details are refused with
  the record on file, unless staff confirm a second record, which names the first (`duplicate_of`). The same
  email may be recorded on several disputes. When the confirmation's answer is lost the form says the result is
  unknown.
- **Customer updates lead somewhere.** The existing portal package page shows each update written for the
  customer: the update, the requested action, how to send it (by email to the configured audits address, quoting
  the reference) and its due date. Internal notes, the sender, the subject and the
  saved email stay with staff. Correspondence history and customer uploads in the portal are D3b.
- **Telling the customer is a choice, and then a preview** (follow-up to 4a, migration
  `20270105120000_dispute_update_changes`). Staff notes on a bounce once went to a customer, because nothing showed
  what would be sent. Now:
  - The customer's fields sit behind an unticked box, "Also tell the customer", for every kind of email. The server
    and `record_dispute_correspondence` refuse customer fields that arrive without it.
  - "Review update" shows the portal's words (`updateView`, the same function the portal page renders from), the
    notice email (`disputeUpdateNotice`, the same function delivery uses) and each address, or that there is no active
    approver. The preview carries a signed token over all of it, the staff member and the version. A confirmation
    without a token that still fits saves nothing and gets the new preview back. The database compares the approvers'
    ids and addresses once more, under the customer's lock, in the transaction that saves. A preview that arrives after
    staff changed the wording, the box or the email choice is dropped, and the confirmation sends exactly what was
    previewed.
  - Every check runs before the saved email is copied (`record_dispute_correspondence` with `p_check`). If the approvers
    change during the copy or the save, nothing is recorded and the copy stays without a record. Its key is the file's
    hash, so confirming the new preview uses the same copy.
  - **An update can be corrected, withdrawn and written anew** on the email it belongs to, without recording the email
    again (a second bounce record would block the address again). `DisputeUpdateChange` keeps every version, append-only;
    version 0 is what was recorded with the email. `change_dispute_update` takes the version staff saw, so one of two
    changes at once is told to reload. Corrections and withdrawals need a reason, for staff only. No change touches the
    email record, the bounce, the address or the dispute.
  - The portal gets the latest version only: "Corrected" with its date, or "Tidemark withdrew this update on" its date
    and none of its words. A new update after a withdrawal has its own date and no label. A withdrawal cannot recall an
    email that was delivered, and the form says so.
  - **Notices belong to a version** (`DisputeNoticeRecipient.change_id`, null for version 0), and so do their claims,
    results and resolutions. A notice for older words is closed and never sent; one whose try had no result reads "may
    have been delivered". A try being sent now blocks the change until it has a result or 5 minutes pass, also when an
    earlier try succeeded. A late result is saved for its own version and reopens nothing. `reached` says whether an email
    about the notice went out or may have, counting every try, whatever the latest one's status is.
  - Wording and reasons stay out of audit payloads and logs, and `dd_portal` cannot read earlier versions.
  - From, Subject and the arrival day (New York, from the newest `Received` header, else `Date`) are read from the
    chosen `.eml` in the browser as plain text. They never replace what staff typed. A value that cannot be read, or
    more than one From address, is left empty. A report whose own status part says delivery failed brings a hint to
    choose "Bounce".
- **One dispute.** Correspondence, attempt and submission must belong to the same communication (composite
  keys and a guard trigger), not merely the same customer.
- **Evidence** is the saved email (`.eml`) under `disputes/correspondence/<customer>/<sha256>.eml`, pinned by
  version id. The row's `evidence_type` and the key's extension leave room for PDF and image evidence (carrier
  portal replies, D3b).
- **Follow-ups are dispute-level** in 4a (one open follow-up per dispute). Finding-level follow-ups, where they
  are needed, come with 4b's awaiting-recovery list.
- **Recording after the authorization ends** is tested for expiry and for revocation with a customer converted
  from a sample audit: replies, customer updates, the accepted reply on the finding, money, and follow-ups are
  recorded; a new send, and the resend of a separate otherwise eligible uncertain send, are refused; a delivery
  record on the finding is refused (D3a-3's gate).
- Every new customer-owned table is in `sample_purge_empty_tables()`. `record_dispute_notice` keeps
  its signature for the old app until the merge; the new app records approval notices against their claim.

**4b requirement, found in review:** when a finding's claim changed after its email was sent, `acceptance_cap()`
refuses the carrier's accepted reply and says to send the finding again, which a sent dispute cannot do. 4b
must let staff record that reply. The financial safeguards stay: the agreed amount never exceeds what that send
was authorized for, or the lower amount authorized since; the currency stays the send's; and overlapping charges
are not counted twice. 4a changes nothing here.

**4b requirement, from money-v2 (both directions):** the requested amount of an email can be less or more than its
findings added up, because each wrongly charged day counts once. So a recovery is limited by the email's requested
amount, not only by each finding's own amount:

- Findings of 500.00 and 500.00 in an email that asked for 800.00 must not let 1,000.00 be agreed or recorded.
- Findings that add up to 1,300.00 in an email that asked for 1,400.00 must not stop the full 1,400.00 from being
  recorded.

Today the caps are per finding (`acceptance_cap()`, `agreed_amount`), so neither limit exists yet.

4b (not started) follows the owner's two corrections: Awaiting recovery lists findings with an unpaid agreed
amount or an undecided open portion, and a recovery resolution never hides a later increase of the agreed
amount; more than one open-part decision per finding is allowed while part stays undecided, previous and new
agreed amounts are kept, the original reply stays as recorded, and a remaining balance is never closed silently
(tests: accept part, accept more, reject the rest).

## 0c. Amendment of 2027-01-01: late requests

The owner reversed decision 3 (section 9). A dispute whose window has passed can be sent, but only as a **late
request**: staff record it as late, the customer approves it as late, and the email says the time frame has passed.
The rules are in 3.3, 3.5, 3.6 and 3.12. A late request is a first package (`kind = 'initial'`), not a resend.

Limits found while building it: the portal's invoice pages, Overview and the audit reports do not say that a dispute
was sent late.

**Review round 1 (2027-01-02).**

- A changed deadline ends the approval. Every package keeps the time frame the invoice printed and the invoice date it
  was prepared with (`deadline_facts`). When either changes, the package reads as lapsed (`deadline_changed`), the gate
  refuses it, and storing the draft again writes the lapse, even when the email's words are the same. This holds for
  normal packages too. A package from before the migration has nothing saved and is never ended because of it (3.3, 3.6).
- A last day is never dropped. "No deadline found" with a last day is refused by the form, the server and the database.
  When an earlier package of the invoice recorded a last day, "No deadline found" needs staff's reason why that day was
  wrong (`no_deadline_reason`, staff only).
- "Printed on the invoice, still open" needs a printed time frame on file. An open deadline from the carrier's terms or
  the carrier itself has its own kind, `carrier_open`, with its source and details.
- After an uncertain normal send, a resend is refused once the deadline has passed ("The cutoff for resending this email has
  passed. You can still confirm the first send."). The first send can still be confirmed. The app asks the database
  (`check_dispute_resend`) before it copies any file, and `prepare_dispute_resend_package` runs the same checks
  (`dispute_resend_checks`) again under its locks.
- The deadline decision is one function (`dispute_deadline_decision`). The app runs it through `check_dispute_deadline`
  before it copies any file, and `prepare_dispute_package` runs it again under its locks.
- The findings table and the finding page say "Legal time limit open" (passed, not checked, unknown), so the legal
  limit is not read as the carrier's dispute window.

---

## 1. What the repository says today

These facts drive the design. Each was read on `main` (f3d15ce).

**Drafts.**

- `packages/dd-core/src/disputes/templates.ts` (template `dispute-email-v1`) says: "Tidemark writes on behalf
  of {{customer}}, the billed party for this invoice, who has authorized us to handle this review. The
  authorization is attached."
- `packages/dd-core/src/disputes/draft.ts:230` stores
  `facts.authorization = { required_before_submission: true, document: null }`.
- `{{customer}}` is `Customer.display_name` (`apps/dd-web/src/dispute-drafts.ts:426`). No legal name exists.
- `DisputeDraftAttachment` only holds an invoice's own document (roles `invoice`, `related_invoice`), and
  `store_dispute_draft_version` refuses an `authorization` row.
- `dispute-drafts.ts:168` generates drafts for findings in `validated` or `approved`. `dispute_draft_basis`
  (`20261216120000_dispute_drafts`) includes `validated` findings with no authorization, and `approved` ones
  only when `authorization_state = 'current'`.
- The basis holds the exact rules run id and the customer's `eligibility_revision`. Every published run gives a
  new draft version, and `rules_run_is_fresh` is customer-wide: an approval or review change on any invoice of
  the customer makes every draft stale until the next published run (the "Known limitation" in
  `docs/d1-dispute-drafts.md`).
- A draft's `amount_state` is `established` (a positive `requested_amount` no larger than a complete
  `original_total`) or `not_established` (no amount, with a reason such as `whole_invoice_only` or
  `printed_total_not_valid`). There is no `needs_info` state on a draft. R1 and R2 never request dollars.
- `dispute_deadline()` returns the invoice's printed `dispute_timeframes` text (`printed`), `conflicting` or
  `unknown`. It is text, not a date. `Finding.file_by` exists for terminal findings only.

**Recipients (E7).** `recipientState()` in `apps/dd-web/src/contact-routing.ts` turns the stored contact JSON
into `set`, `confirm` or `missing`. It is TypeScript only. `set` includes the `carrier_portal` channel, which
SES cannot send to. An invoice's own printed dispute contact is checked first.

**The existing send path.**

- `record_finding_send` (`20261205120000_send_rules`) runs per finding: status `approved`, `rejected` or
  `disputed`; authorization `current`; not already sent with this authorization; invoice approved through
  `invoice_is_approved()`; finding in the latest finished run under the approved convention; not defense-only;
  time limit `open`; terminal `file_by` not passed; invoice not replaced; carrier not do-not-pursue and in
  `billing_parties.pursue`. It writes `FindingSubmission` and moves the finding to `disputed`.
- Since `20261209120000_delivery_record`, `dd_app` can no longer call `record_finding_send`. It calls
  `record_finding_send_delivery`, which checks delivery fields, calls `record_finding_send`, then writes a
  `FindingDelivery` row (channel, recipient, date, reference).
- `disputeFromSendGate` (`apps/dd-web/src/finding-status.ts:176`) is the only caller, from
  `finding-status-actions.ts:81`: staff mark one finding "sent" by hand. It does not look at drafts,
  recipients, customer approval, legal name or the authorization document.
- `finding_status_guard` lets the owner of `record_finding_send` make any status change. Other moves are
  limited to the listed transitions.
- `record_finding_reply` records `accepted` or `rejected` against a named `FindingSubmission`, with
  `acceptance_cap`.

- Reauthorizing a finding (`reauthorizeFinding`, `finding-status.ts:152`) calls `set_finding_authorization`,
  which writes a new `FindingAuthorization` and does not change `FindingStatus.status`. The
  `finding_status_guard` trigger fires only on a status change, so it cannot see a reauthorization.

**Carriers.** `Biller` is per customer (`@@unique([customerId, partyId])`), and `party_id` is free text from that
customer's settings. Two customers billed by the same carrier have two unrelated `Biller` rows. There is no
shared carrier identity.

**Files.** `Document` stores `storage_key` and `sha256` but no S3 version id. The bucket is versioned
(`infra/bucket.tf`). The portal reads S3 only under `reports/`, `uploads/` and `samples/incoming/`.

**Authorization and eligibility.**

- `config.authorization` (`packages/dd-core/src/config.ts:98`) is a staff-typed `document` string,
  `signed_on`, `valid_until` and `covers`. No file is stored, nothing records revocation, and nothing checks
  `valid_until` at send time.
- `customer_may_dispute()` is in E3a (PR 122, open), not on `main`. D3a depends on it.

**Money.**

- `LedgerEntry` kinds that count: `refund_confirmed`, `credit_issued`, `prepayment_reduction_confirmed`, less
  `reversed`. `finding_realized_net()` sums them per finding. `record_ledger_entry` caps the total at the
  finding's `agreed_amount`. `reverse_ledger_entry` already exists.
- `credit_issued` counts as realized the moment it is recorded.
- Nothing stops two findings that cover the same dollars from each recording a refund for them. The portal
  Overview (P01) is overlap-safe for identified amounts, but the ledger is not.
- `FeeInvoice` exists from the first migration, but no code writes it. `fee_pct` is in settings.

**Mail.** dd-portal already sends with `@aws-sdk/client-sesv2` (`packages/portal/src/sample-mail.ts`), as one
configured address through a domain identity verified by hand (`infra/iam.tf`, `sample_audit_from`). dd-web
has no SES permission.

---

## 2. Revision 2 review findings

Kept for the record. Where revision 3 (section 0) changed a point, section 0 and sections 3 to 10 win.

### Already verified (the three facts at the top of the review)

Agreed. All three hold on f3d15ce (section 1). Two consequences the review did not spell out:

- `record_finding_send_delivery` is not only a bypass of the new gate, it is also a second way to put a finding
  in `disputed`, and the portal money statuses (PR 101/106) read `FindingSubmission`. D3 has to keep those rows
  coming, or the portal stops showing "Disputed".
- `recipientState()` lives only in TypeScript. The gate needs the same answer inside the database, so D3a adds
  a SQL twin and a test that both agree on every fixture.

### P0-1 Duplicate submissions: agree, with two refinements

Agreed: the attempt is written and locked before SES is called, SES is called once, and a crash leaves the
dispute locked until a person looks. The design is in 3.7.

Refinements:

1. Steps 1 to 4 run in one database transaction (`begin_dispute_send`). The outgoing package is already
   immutable by then, because the customer approved it (3.3). What step 2 adds is the exact email bytes
   (MIME) and the attempt row. Splitting the gate from the lock would open the window the review is closing.
2. Not every SES error is "unknown". An error response SES returned before accepting (for example
   `MessageRejected`, `MailFromDomainNotVerified`, `AccountSuspended`, `SendingPaused`, a validation error, or
   an access-denied error) means the message was not accepted, so the attempt is `failed`. Timeouts, dropped
   connections, 5xx responses and anything else are `outcome_unknown`. Throttling is also treated as
   `outcome_unknown`, because one rule is easier to trust than a list of exceptions.

### P0-2 Approval covers the whole package: agree

The approval is tied to one immutable package and its SHA-256 (3.3). Every item in the review's list is in the
package. A material change makes the approval lapse, and a lapsed approval never comes back.

**The "authorization is attached" contradiction.** Resolved at the package, not in the draft:

- The draft keeps `facts.authorization = { required_before_submission: true, document: null }`. That is still
  true of a draft: it says the send step must attach the authorization. Existing drafts and their history are
  unchanged, and the wording stays exactly as the owner decided in PR 116.
- A package cannot be created without the customer's current signed authorization document attached, with
  its SHA-256 (role `authorization`, in the package's own attachment table). The gate checks the stored
  file's hash again before sending. So every email that says "The authorization is attached" has it attached.

### P0-3 Withdrawal in D3a: agree, with one limit stated plainly

Agreed that withdrawal is in D3a, stops any send that has not started, stops all later emails after a send, and
keeps the history and incoming evidence.

The limit: once SES has the message, nothing can call it back. "Stop a send already in progress" can only
mean the last instant before the SES call. Withdrawal and the send take the same lock (3.5). Whichever commits
first wins. If the withdrawal wins, the send is refused and the attempt never starts. If the send wins, the
SES call is already on its way, and the withdrawal is recorded as "after sending began". The portal then tells
the customer exactly that. The window is one SES call, which D3a limits to a few seconds (3.7).

### P0-4 Missing versus ambiguous recipients: agree

The rules are in 3.4. One addition: a `set` recipient whose channel is `carrier_portal` cannot be sent by SES.
In D3a it is refused with "This carrier takes disputes through its portal". Manual portal submission is D3b.

### P0-5 Deadlines and authorization expiry: agree, with how the decision is recorded

There is no stored carrier deadline. `dispute_deadline()` gives printed text at best. So each package carries
a staff deadline decision (3.6). A confirmed missed deadline blocked sending in D3a with no override. Since
2027-01-01 it can be sent as a late request (0c, section 9).

### P1-6 The complete gate: agree, with one disagreement on authorization

The gate is in 3.6, with which existing check each line reuses. Disagreement: the current `config.authorization`
block cannot count as a "signed authorization". It is a typed string and two dates, with no file and no
revocation. D3a-1 adds a stored, hashed authorization document with scope, dates and revocation. The config
block stays for the rules (`billingPartyListed` in `config.ts:245` reads `authorization.covers`) and must
agree with the stored record's scope, which the gate checks.

### P1-7 Draft freshness: agree

The mechanism is in 3.3 (material hash). Customer-wide staleness pauses a package; it does not cancel the
approval. Material change cancels it. Freshness is not weakened: the send still requires the latest finished
run to be fresh and published, and the current draft to be built from it.

### P1-8 Reply and bounce recording in D3a: agree

Design in 3.9. Two additions: every dispute email is BCC'd to the audits@ mailbox, which is how staff settle
an uncertain send (3.7); and the launch checklist includes a real bounce test through the SES mailbox simulator.

### P1-9 Recovery and fee accounting: agree, and the repository has two conflicts with it

- `credit_issued` counts as realized the moment it is recorded. Under the owner's rule of 2026-12-21 (0a) that
  is the right moment, provided the credit has been verified as issued, final, unconditional and usable: a
  credit counts when issued, not when applied. No D3a schema or wording change is needed. D3c adds the proof
  the verification rests on (4.2). A promised or conditional credit is still not recorded in the ledger.
- The ledger caps each finding at its own `agreed_amount`, but two findings that cover the same dollars can
  both record them. D3c adds the overlap cap (4.2).

`reverse_ledger_entry` already records reversals, so "support reversals from the start" is already met for the
ledger. D3c adds fee reversals, rebills and waivers (4.2).

### Phases and deferred items: agree

No change to the three phases or the deferred list. The PR split changes slightly (section 7): legal name and
the authorization move first because the template and basis change depends on them, and the closing of
`disputeFromSendGate` lands in D3a-3, as suggested.

---
## 3. D3a design

### 3.1 States of one dispute

One `DisputeCommunication` (D1a, purpose `initial_dispute`) per invoice. Package and attempt states are derived
from append-only rows. No mutable status column is the source of truth.

```text
draft ─► package prepared ─► customer approved ─► sending ─► submitted ─► (replies, bounces, follow-up)
              │      │             │                 │  └──► failed (may try again, same approval)
              │      │             │                 └─────► outcome_unknown ─► (after 24 h) one resend
              │      │             │                                └──► submitted (staff found evidence)
              ▼      ▼             ▼
           lapsed  changes requested / declined   withdrawn   expired   (all final for that package)
```

An authorization hold (3.10) blocks any email to the carrier while it lasts.

### 3.2 Legal name, authorization, approvers and carrier representation (D3a-1)

Append-only tables, written only by `SECURITY DEFINER` functions that also write an `AuditEvent` (3.11).
`dd_app` and `dd_portal` get SELECT on none of them directly unless stated; reads go through functions.

- **`CustomerLegalName`**: `legal_name`, `aliases text[]` (other names the customer is billed as), `source`
  (what staff checked), verified by sub and name, `verified_at`, `supersedes_id`. The newest row is current.
  Writer: `record_customer_legal_name`, which also lapses every open package of the customer (3.3).
- **`CustomerAuthorization`**: the signed standing authorization. `document_key`, `document_version_id`,
  `document_sha256` (a PDF under `authorizations/<customer>/`), `signed_on`, `valid_from`, `valid_until`,
  `covers text[]` (party ids), `signer_name`, `signer_title`, `legal_name_id`, recorded by staff,
  `supersedes_id`. Revocation is a row in **`CustomerAuthorizationRevocation`**. Writers:
  `record_customer_authorization`, `revoke_customer_authorization`; both lapse open packages. Staff upload
  through a presigned PUT; the server action reads back the object version, hashes it, and passes key, version
  id and hash to the function.
- **`DisputeApprover`**: portal users named in the authorization who may act on packages. Added and removed by
  staff (`add_dispute_approver`, `remove_dispute_approver`; removal is a new row).
- **`CarrierRepresentationEvidence`**: one stored file (`key`, `version_id`, `sha256`, under
  `disputes/representation/`), `scope` (`general` or `customer_specific`), `customer_id` (nullable),
  `carrier_label` (free text, for staff), `received_on`, recorded by staff. A check constraint requires
  `customer_id` for `customer_specific` evidence and forbids it for `general` evidence, which stays reusable
  across customers. The `CarrierRepresentation` writer refuses `customer_specific` evidence whose `customer_id`
  is not the record's customer, and a trigger on `CarrierRepresentation` makes the same rule hold for any
  row. Staff only; the portal never reads it.
- **`CarrierRepresentation`**: per `customer_id`, `biller_id` and `channel` (`email` or `carrier_portal`):
  `requirement` (`general_confirmation` or `customer_registration`, what the carrier says it needs),
  `evidence_id`, `accepted_on`, recorded by staff, append-only with retirement. The writer refuses a
  `general`-scope evidence row when `requirement = customer_registration`, and refuses `customer_specific`
  evidence recorded for another customer. Because `Biller` and `party_id` are per customer (section 1), the
  requirement is stated per record; keeping it consistent across customers is a staff check until a shared
  carrier identity exists (a later item, not D3a).

`customer_authorization_state(customer, at timestamptz)` returns `current`, `none`, `not_yet_valid`, `expired`,
`revoked`, `superseded` or `legal_name_changed`, plus the current row. Dates are New York days.

**The authorization belongs to one verified legal identity.** `record_customer_authorization` requires a
current legal name and stores its id. When a later `CustomerLegalName` row becomes current, the authorization
signed under the old one reads `legal_name_changed`: it is not deleted or revoked, but nothing may be sent under
it until staff record a new authorization signed under the current name. Recording the new legal name lapses
open packages in the same transaction (3.3).

**Template and basis.** `dispute-email-v2` has the v1 wording, `{{customer}}` is the verified legal name, and
it adds two strings used only by packages: the footer `Tidemark ref: {{reference}}` and the subject prefix
`Resent: `. If no legal name is on file the draft is still written, with the display name and
`facts.legal_name = null`, and no package can be made from it. The basis gains
`representation: { legal_name_id, authorization_id }`. This changes every basis hash once; nothing has been
sent, so that means one regeneration after deploy (`pnpm disputes reconcile`). v1 drafts stay in history as
stale (`inputs_changed`, because the basis hash changes as well as the template) and are never packaged.

**Signature (`dispute-email-v3`, added 2026-12-21).** The draft text is the v2 text. A package's body adds a
signature after the draft's "Thank you," and before the footer: signer, firm and reply-to from the newest firm
profile, then `On behalf of` the verified legal name. The values are frozen in the package's choices and are part of
its material (`dispute-material-v2`), so a later firm profile change never touches a prepared email. Packages made
before keep `dispute-material-v1` and their hashes. `prepare_dispute_package` refuses a placeholder address in the
firm profile, a reply-to that is not `DISPUTE_FROM`, and an invoice billed to a name that is not the legal name or
an alias (the gate's rule, 3.6, which stays). The Dispute email page shows these before Prepare.

**Printed free time (`dispute-email-v4`, added 2026-12-24).** Adds an item for free-time findings that rest on the
free time the invoice prints (`Finding.free_time_basis = 'printed'`), and one sentence that explains a requested
amount that is not the listed findings added up, or that joins printed free time and an overlap. Every other email reads as it did in v3. The new version ends every
open v3 package (`template_changed`), customer by customer as v4 drafts are stored; sent packages do not change, and a
v3 send whose outcome is unknown can't be resent. The draft builder, "Mark validated", approval, re-authorization and
the staff pages use one check, `printedFindingProblem`:

- Two or more conflicts in the printed dates: refused everywhere. The finding stays Identified and is left out.
- The reviewed invoice no longer gives the finding, or the checks are out of date: refused until the checks run again.

A finding that gains a second conflict after it was validated or approved is set back to Identified from its page
(`set_finding_back_to_identified`): only by a person, with a reason, only if it was never sent, and only while the
latest fresh checks find two or more conflicts. Its authorizations, drafts and packages stay as history, and an open
package that holds it lapses (`finding_changed`).

### 3.3 The package, its material and lapses (D3a-2)

**`DisputePackage`** (immutable, written only by `prepare_dispute_package`, run by staff from the Dispute email
preview):

- `communication_id`, `draft_version_id`, `template_version`, `kind` (`initial` or `resend`),
  `root_package_id` (itself for an initial package), `reference` (`TM-` and the first 10 characters of the root
  package id in Crockford base32; unique among root packages; a resend copies its root's)
- findings: `finding_status_id` and `authorization_id` for each, from the draft version
- `subject` (the draft's, with `Resent: ` for a resend) and `body` (the draft's, plus the footer)
- `channel` (`email` in D3a), `recipient_email`, `recipient_selection_id` (3.4) or null when `set`, and where it
  came from (`CarrierDisputeContact` id or the invoice's own contact)
- `requested_amount`, `requested_currency`, `amount_state` (`established` or `not_established`) and
  `amount_reason`, copied from the draft version. `not_established` is a review-only dispute: the portal says
  "No dollar amount is requested. We ask the carrier to review the charges."
- **`DisputePackageAttachment`**: `role` (`invoice`, `related_invoice`, `authorization`), `source_document_id`
  or `authorization_id`, `source_sha256`, and the frozen copy: `copy_key` (under
  `disputes/packages/<customer>/<package>/`), `copy_version_id`, `copy_sha256`, `filename`, `bytes`. Exactly
  one `authorization` row, always. The server action copies each file, hashes the copy, and the function
  refuses unless `copy_sha256 = source_sha256`.
- `legal_name_id` and its text, `billed_party_text` (the invoice's reviewed `billed_party` header)
- `deadline_decision` (3.6)
- `material` and `material_sha256`

**The material.** `dispute_package_material(package)` and `dispute_version_material(version, choices)` build
the same JSON: subject, body (with the footer), channel and recipient, each finding as
`(finding_status_id, authorization_id, claim from DisputeDraftFinding.claim, original_amount)` sorted by
`finding_status_id`, the requested amount, state and reason, attachment `(role, source_sha256)` pairs, the
legal name id, the authorization id, and the deadline decision. It never includes `Finding` ids, the run id,
`eligibility_revision`, version ids, evidence row ids or timestamps. `FindingStatus` ids are stable across runs
(`linkFinding` upserts by identity), and a `FindingAuthorization` id changes only on reauthorization, so a new
run that finds the same claims gives identical material.

**Late requests.** Only a late request's material has the policy `dispute-material-v3`, and its body holds the late
paragraph after the opening and before "We reviewed the invoice …":

- Printed on the invoice: "Your time frame for disputing this invoice has passed. Based on the time frame printed on the
  invoice, the last day was March 5, 2025. We ask you to review the charges anyway."
- Any other source: "Your time frame for disputing this invoice has passed. The last day was March 5, 2025. We ask you to
  review the charges anyway."

The paragraph has its own version, `late-request-v1` (`LATE_REQUEST_TEXT` in dd-core, `dispute_late_text()` in the
database, compared by a test). It is never in a draft, so `dispute-email-v4` is unchanged and no draft or open package
goes out of date. The material's deadline decision holds the last day, its source, and when the window closed. Three
things are staff only and are in no material, audit event, portal reader or email: the source's details, why the request
is worth sending, and how staff checked an invoice with no date.

**Approval and other customer actions.** Each is an append-only row naming the package and the
`material_sha256` the portal rendered (refused on mismatch), the portal user, the Cognito sub and the email at
that moment: **`DisputePackageApproval`**, **`DisputePackageChangeRequest`** (with the customer's note),
**`DisputePackageDecline`** (optional reason), **`DisputePackageWithdrawal`** (also writable by staff recording
a customer's instruction with a reference; `after_send_started`). Request changes and Decline are final for
that package; staff may prepare a new one. A decline is shown to staff, and preparing a new package after it
needs a staff note.

**Lapses are written by the change, never by a read.** **`DisputePackageLapse`** (`package_id`, `reason`,
`detail`, written in the transaction of the change). A helper `lapse_open_packages(customer, invoice or null,
reason, detail)` lapses every package of that scope that is not yet lapsed, sent, withdrawn, declined or
changes-requested. It is called by:

| Change | Function | Reason |
| --- | --- | --- |
| Draft regenerated with different material | `store_dispute_draft_version` (replaced in D3a-2) | `material_changed` |
| Draft no longer eligible | `record_dispute_draft_event` with outcome `withdrawn` (replaced) | `draft_withdrawn` |
| Finding status changes (drop, approve again, any move) | `finding_status_guard` (replaced) | `finding_changed` |
| Finding reauthorized | `set_finding_authorization` (replaced) | `authorization_changed` |
| Recipient contact retired or replaced | `retire_carrier_dispute_contact`, `record_carrier_dispute_contact` (both overloads) | `recipient_changed` |
| Recipient selection replaced | `select_dispute_recipient` | `recipient_changed` |
| Authorization recorded, superseded or revoked | `record_customer_authorization`, `revoke_customer_authorization` | `authorization_changed` |
| Legal name changed | `record_customer_legal_name` | `legal_name_changed` |
| Approver removed (their approval) | `remove_dispute_approver` | `approver_removed` |
| A draft of the customer stored with a newer template | trigger on `DisputeDraftEvent` | `template_changed` |
| The printed time frame or the invoice date is no longer the one the package was prepared with | `dispute_package_state` at once; the row by the trigger on `DisputeDraftEvent` when the draft is stored again | `deadline_changed` |

`store_dispute_draft_version` compares the new version's material with each open package of the
communication; equal material writes no lapse, so the approval carries across unrelated runs.

**Time-based expiry needs no write.** `dispute_package_state` returns `expired` when now is past
`expires_at`, the earliest of approval + 30 days, the end of the authorization's `valid_until` (New York), and
the deadline cutoff (3.6). Time only moves forward, so an expired package can never come back.

**`dispute_package_state(package)`** is the one reader, `STABLE`, and writes nothing. It returns, in order of
precedence: `submitted`, `outcome_unknown`, `sending`, `withdrawn`, `declined`, `changes_requested`, `lapsed`,
`expired`, `on_hold`, `approved` or `awaiting_approval`, plus `waiting_for_checks` when approved but the latest
run is stale, unpublished, or the current draft is not yet rewritten from it. The staff preview keeps its
`REPEATABLE READ READ ONLY` transaction and calls only this reader.

**Finding approval first.** `prepare_dispute_package` refuses unless every finding in the draft version is
`approved` with a `current` authorization.

### 3.4 Recipient selection (D3a-2)

Unchanged from revision 2. `dispute_recipient_state(contact jsonb)` is the SQL twin of `recipientState()`:
`set` uses the resolved recipient; `confirm` needs a `DisputeRecipientSelection` (one of the draft's stored
candidates, current, charge type fits, invoice's own addresses outrank the directory, typed reason never
overrides a mismatch); `missing` blocks until a contact is verified and added. A `set` recipient on
`carrier_portal` is refused in D3a. After every address the invoice gives has bounced, a contact on file may be
chosen for a `set` recipient too (0b). Retiring or replacing the contact lapses the selection's packages (3.3).

### 3.5 Customer portal (D3a-2)

A page per package, "Dispute ready for your approval", for active approvers. It shows the exact subject, body
(with the reference), recipient, requested amount or "No dollar amount is requested", the deadline decision,
the legal name used, and each attachment with a **Preview** link. Four actions:

- **Approve**, with the checkbox "I approve Tidemark sending this email to {{carrier}} on our behalf." A late request
  says it is late in the list and the title, warns above the email that the window has passed and the carrier may refuse,
  and has a second checkbox, "I understand that the carrier's dispute window has passed and the carrier may refuse this
  request." `portal_approve_dispute_package` refuses a late request without it, so an older portal page cannot approve
  one, and the approval stores it (`late_acknowledged`).
- **Request changes**, with a required note.
- **Decline**, with an optional reason.
- **Withdraw**, after approval, before or after sending.

**Attachment preview.** `GET /disputes/<package>/files/<attachment>` in dd-portal. The route calls
`portal_dispute_attachment(sub, package, attachment)`, which returns `copy_key`, `copy_version_id`,
`copy_sha256` and `bytes` only when the signed-in user is a current approver of the package's customer, else
nothing (the route answers 404 either way, so it never says whether a package exists). The route then
`GetObject`s that exact version, refuses a size mismatch, and streams it inline with `Content-Type:
application/pdf`, `Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff`. It hashes the
bytes as it streams and logs a mismatch for staff (it cannot un-send bytes already streamed, so the hash check
that matters is at package creation and before sending).

**Customer-scoped functions** (all `SECURITY DEFINER`, taking the Cognito sub and resolving the customer from
`PortalUser`, never from a parameter): `portal_dispute_packages`, `portal_dispute_package`,
`portal_dispute_attachment`, `portal_approve_dispute_package`, `portal_request_dispute_changes`,
`portal_decline_dispute_package`, `portal_withdraw_dispute_approval`.

**Lock.** Every customer action and `begin_dispute_send` lock the `DisputeCommunication` row after the customer
row (order: customer, invoice, communication, finding statuses). Withdrawal therefore lands before
`begin_dispute_send` commits (the send is refused) or after it (recorded with `after_send_started = true`).
Once SES has the message it cannot be recalled.

**After sending.** A withdrawal blocks every later email to the carrier on this communication, keeps the
history, and still lets staff record replies and bounces. A withdrawal notice to the carrier is sent by hand
(section 9).

### 3.6 The pre-send gate (D3a-3)

Two check functions, both run inside `begin_dispute_send` under the locks in 3.5:

- **`dispute_common_checks(package)`**: everything that holds for any email to the carrier.
- **`dispute_initial_send_checks(package)`**: common checks plus the per-finding first-send rules, including
  "never sent before".
- **`dispute_followup_checks(package)`**: common checks without the first-send rules. D3b follow-ups use it.
  A D3a resend uses the initial checks, because an uncertain attempt never wrote `FindingSubmission`, so its
  findings are still unsent; the only difference is the attempt rule (3.7).

| Check | Common | Initial only | Reuses |
| --- | --- | --- | --- |
| Customer may dispute | ✓ | | `customer_may_dispute()` (E3a, PR 122) |
| Authorization current now, not revoked or superseded, covers the carrier party, agrees with `config.authorization.covers`, and is the package's | ✓ | | `customer_authorization_state()` |
| Carrier in `billing_parties.pursue`, not `do_not_pursue`, kind `ocean_carrier` or `nvocc` | ✓ | | `record_finding_send`'s settings check; `dispute_draft_basis`'s kind check |
| Legal name current and the package's; reviewed `billed_party` equals the legal name or an alias after normalization | ✓ | | new; no free-text override |
| `CarrierRepresentation` current for customer, biller and channel; evidence scope fits the requirement | ✓ | | new |
| Recipient current, channel `email`, recipient not bounced (3.9) | ✓ | | `dispute_recipient_state()`, contact rows |
| Attachment copies: version ids and hashes recorded; the app re-reads each pinned version before step 2 and passes the hashes, which must match | ✓ | | new |
| Deadline decision present: a normal dispute before its cutoff, or a late request after the window closed and approved with the late box | ✓ | | new (below) |
| Package approved by an active approver; not lapsed, expired, withdrawn, declined or changes-requested | ✓ | | `dispute_package_state()` |
| No authorization hold | ✓ | | 3.10 |
| No template downgrade: the package's template is the newest any draft version of this customer used | ✓ | | new, closes D1 gate item 5 |
| Invoice approved, not replaced, not set aside, no re-read open | | ✓ | `invoice_is_approved()`, `invoice_replaced()`, `invoice_set_aside_id()`, `invoice_reread_open()` |
| Latest run fresh, published, under the money policy in use (money-v2); current draft built from it with the newest template and the package's material | | ✓ | `dispute_draft_basis()`, `dispute_draft_status()`, `rules_run_is_fresh()`, `portal_run_published()`, `dispute_version_material()` |
| Every finding `approved`, authorization `current` and equal to the package's, never sent, plus every per-finding send rule | | ✓ | `record_finding_send`'s checks, moved into `finding_send_checks()` (3.8) |
| Attempt rule: no live attempt, or the resend conditions | ✓ | | 3.7 |

**Deadline decision.** Staff record it with the package (part of the material):

- `kind`: `printed_open` (only when a printed time frame is on file), `carrier_open` (an open deadline from the
  carrier's tariff or terms, or that the carrier told us, with its source and details), `conflicting_resolved` (staff
  name the source they followed and why), `no_deadline_found` (with the sources checked), or `late_request`.
- For `printed_open`, `carrier_open` and `conflicting_resolved`: `last_day` (a valid date, not before the invoice date, not more
  than two years ahead), `time_zone` (an IANA zone the carrier states, or null), and the derived `cutoff_at`:
  end of `last_day` in the stated zone, or, when no zone is stated, the start of `last_day` in New York
  (section 0). The function computes `cutoff_at`; staff never type it.
- The gate refuses `printed_open`, `carrier_open` or `conflicting_resolved` once the check time is at or after `cutoff_at`. There is no
  override, and the package never becomes late by itself: staff prepare a late request and the customer approves again.
- `no_deadline_found` has no cutoff; the package still expires after 30 days. When the invoice prints a time frame,
  staff tick that it gives no last day, so a passed deadline is not recorded as none. A last day sent with it is
  refused. When an earlier package of the invoice recorded a last day, staff say why that day was wrong.
- The decision rests on two facts, saved with the package: the printed time frame and the invoice date. The gate refuses
  a package, normal or late, once either differs from what was saved. A package with nothing saved is not compared.
- After an uncertain send of a normal dispute, no resend is offered, acknowledged, prepared or sent once the cutoff has
  passed. Confirming the first send is not affected.
- `late_request`: the missed `last_day`, its source (`invoice`, `carrier_terms`, `carrier_told_us` or `other`) with
  details, why it is worth sending, and `deadline_closed_at`, when the window had certainly closed: the end of the last
  day in the stated zone, or noon UTC the day after when no zone is stated. Nothing late is prepared or sent before it.
  Between the normal cutoff and that moment neither can be sent unless staff enter the carrier's zone.
  `deadline_cutoff_at` stays empty: the missed deadline is stored apart from the approval's expiry, which is 30 days or
  the end of the authorization.
- A late request is refused when its last day is less than 30 days after the invoice date, for ocean carrier, NVOCC and
  marine terminal invoices dated May 28, 2024 or later (46 CFR 541.3 and 541.8): that date is more likely wrong than
  missed. When the invoice has no date, staff tick "This invoice has no date, so I checked another way that the dispute
  window has passed" and say how. The gate reads both rules again.
- An uncertain send of a normal dispute is not followed by a late request: the one-send rule (3.7) is unchanged.

**Which clock.** `now()` is the start of the transaction, and `begin_dispute_send` can wait on locks. So every
time-based check in the gate (deadline cutoff, authorization dates, package expiry and approval age) uses one
`clock_timestamp()` value read after all locks are held. A send that started before a cutoff and waited past it
is refused.

### 3.7 Sending, correlation and uncertain outcomes (D3a-3)

**`DisputeSendAttempt`**: `id`, `package_id`, `communication_id`, `resend_of_attempt_id`, `mime_key`,
`mime_version_id`, `mime_sha256`, `ses_message_id` (from the SendEmail response), `observed_message_id`
(the `Message-ID` header staff copy from the BCC copy, when they can see it), `state`, `started_by`,
`started_at`, `finished_at`, `error_code`, `error_text`. State moves only through the functions below, along
`sending → submitted | failed | outcome_unknown` and `outcome_unknown → submitted`. A trigger refuses any other
change; `dd_app` has no UPDATE.

**Indexes that stop duplicates:**

```sql
-- One ordinary live attempt per dispute, ever.
CREATE UNIQUE INDEX ON "DisputeSendAttempt"(communication_id)
  WHERE state IN ('sending', 'outcome_unknown', 'submitted') AND resend_of_attempt_id IS NULL;
-- At most one resend per uncertain attempt.
CREATE UNIQUE INDEX ON "DisputeSendAttempt"(resend_of_attempt_id)
  WHERE resend_of_attempt_id IS NOT NULL;
```

An ordinary attempt (no `resend_of_attempt_id`) can never sit beside another live one. A resend escapes the
first index only by naming an earlier attempt, and `begin_dispute_send` accepts that only when, under the
communication lock: the named attempt is this communication's, is `outcome_unknown` (or `sending` and older
than 5 minutes, which it first records as `outcome_unknown`), started at least 24 hours ago, and has no resend;
the package is `kind = resend` with that attempt's package as `root_package_id`; a
`DisputeResendAcknowledgment` row exists for that attempt (staff sub and name, and the fixed text "This email
may already have reached the carrier. Sending again may create a duplicate dispute."); the customer approved
the resend package; and the full gate passes. The second index makes a second resend of the same attempt
impossible. A resend of the resend is refused too, because the function only accepts, as the attempt to resend,
one whose own `resend_of_attempt_id` is null. So at most two emails can ever leave for one dispute's initial
send, and the second only by the path above. The attempt history keeps both rows: the original stays
`outcome_unknown` (or becomes `submitted` if staff later find it), and the resend points at it.

**Sending.** Staff press Send on the package page. The server action:

1. **Build the email.** `buildDisputeMime(package)` in dd-core, a pure function: From
   `audits@tidemarkaudit.com`, To the package recipient, Bcc audits@, Reply-To audits@, subject and body from the
   package (the body ends with `Tidemark ref: TM-…`), attachments from the pinned copies, each re-read by
   version id and checked against `copy_sha256`. No `Message-ID` is set by Tidemark. Write the bytes to
   `disputes/sent/<attemptId>.eml` and keep the returned version id.
2. **Gate, freeze, lock, commit.** `begin_dispute_send(attempt_id, package_id, resend_of, mime_key,
   mime_version_id, mime_sha256, attachment hashes, staff)` takes the locks, runs the gate, inserts the attempt
   as `sending`, writes an `AuditEvent`, and commits.
3. **Call SES once.** `SESv2Client` with `maxAttempts: 1` and a request timeout of about 10 seconds;
   `SendEmail` with `Content.Raw`, `FromEmailAddress` set, and `EmailTags`
   `tidemark_attempt=<attempt id>` and `tidemark_ref=<reference>` (for a future event pipeline; nothing in D3a
   reads them).
4. **Record.** `record_dispute_send_result(attempt_id, outcome, ses_message_id, error)`: accepted →
   `submitted` with the per-finding history (3.8); a definitive SES rejection → `failed`; anything else →
   `outcome_unknown`. Idempotent; retried a few times; never calls SES again.

**Correlation in D3a is the footer reference.** The `ses_message_id` is stored when the response arrives. SES
writes its own `Message-ID` header, so Tidemark never assumes one; staff copy the real header from the BCC copy
into `observed_message_id` when they record evidence.

**One logical submission.** An initial send and its resend are one logical submission. The `Submission` row
(existing table) is created by `begin_dispute_send` for the first attempt, and the resend attempt reuses it
(`DisputeSendAttempt.submission_id`, the same for both, checked by the function). The first attempt of a
submission to become `submitted`, by response or by staff confirmation, writes the finding history
(`FindingSubmission`, `disputed`, `FindingDelivery`) once. A later confirmation of the other attempt records
only that attempt's state and evidence: `write_finding_send` refuses when the submission already has
`FindingSubmission` rows, so no finding moves twice and no money row is created twice. Replies
(`record_finding_reply`) and recovery attach to the `FindingSubmission` rows of the logical submission, so a
successful resend allows them even while the original stays `outcome_unknown`.

**Which attempt reached the carrier.** The shared `TM-` reference cannot say. Staff confirm a specific attempt
only with evidence tied to it: the observed `Message-ID` matches that attempt's SES message id, or the subject
does or does not start with `Resent: `. Evidence that shows only the reference confirms the logical submission
(a reply is recorded against it) but leaves both attempts' states as they are.

**A crash after step 2, or a database failure after SES accepted.** The attempt stays `sending` and is read
as `outcome_unknown` after 5 minutes. The server action logs the attempt id and any SES message id (neither is
secret). Nothing resends.

**How staff settle an uncertain outcome.** The package page shows the reference and these steps:

1. Search the audits@ mailbox for `TM-…`, in All Mail and Spam.
2. If the BCC copy or any carrier email with the reference is there: **Confirm it was sent**
   (`settle_dispute_send(attempt, evidence)`): records `submitted`, the observed `Message-ID`, the evidence
   (an uploaded `.eml`, key, version id, hash), and the per-finding history.
3. If nothing is found, the attempt stays `outcome_unknown`. A missing copy proves nothing, so there is no
   "not sent" button.
4. After 24 hours, staff may start a resend: record the acknowledgment, prepare a resend package (same
   reference, `Resent: ` subject), and the customer approves it in the portal. Then Send runs the full gate
   and the second index.
5. If the BCC copy turns up later, staff confirm the original as sent; if a resend also went, both are
   recorded and staff tell the carrier by hand that the second is a duplicate.

**Escalation.** The staff home page lists every `outcome_unknown` attempt, first those whose package deadline
cutoff is within 5 New York business days, marked "Deadline close". No email or background job.

### 3.8 How this fits the existing send path (D3a-3)

- **`record_finding_send`** keeps its rules, split into `finding_send_checks(...)` (called by
  `dispute_initial_send_checks`) and `write_finding_send(...)` (called when an attempt becomes `submitted`).
  One `Submission` per submitted attempt; each finding gets `FindingSubmission` (the package's authorization
  id), status `disputed`, and `FindingDelivery` (`channel email`, recipient, New York date, `reference` = the
  `TM-` reference and SES message id). Portal money statuses and `record_finding_reply` keep working.
- **`finding_status_guard`** recognizes the new writer, refuses any status change of a finding in a package
  with an attempt in `sending` or `outcome_unknown`, and otherwise calls `lapse_open_packages` when a finding in
  an open package changes status.
- **`set_finding_authorization`** (reauthorization) gets the same two rules explicitly, because it changes no
  status and the trigger never fires (section 1): refuse during a live or uncertain attempt; otherwise lapse the
  open packages holding that finding. `approve_finding` writes an authorization too and is covered the same way.
- **`record_finding_send_delivery` and `disputeFromSendGate`** are closed: `REVOKE EXECUTE` from `dd_app`, the
  "Mark sent" action removed, `disputeFromSendGate` deleted. `record_finding_delivery` (corrections) stays.

### 3.9 Manual recording of replies and delivery failures (D3a-4)

**`DisputeCorrespondence`** (append-only): `communication_id`, `attempt_id` (nullable), `kind`
(`carrier_reply`, `bounce`, `delivery_delay`, `documents_requested`, `auto_reply`, `other`), `received_at`,
`from_address`, `subject`, `summary`, `evidence_key`, `evidence_version_id`, `evidence_sha256` (the `.eml` staff
save from audits@ and upload, under `disputes/correspondence/`), `substantive` (staff mark whether the reply
needs the customer's attention), recorded by staff. **`DisputeNextAction`**: `follow_up_on`, `action`.

- A `bounce` marks the attempt's recipient as bounced; the common checks then refuse further email to that
  address until staff fix the contact (which lapses packages) and the customer approves again. For an address
  printed on the invoice there is no contact to fix; section 0b says what staff choose instead.
- Acceptances and rejections still go through `record_finding_reply` per finding, with the correspondence id
  as `reply_ref`.
- Recording works after withdrawal and during a hold. The staff home page lists overdue follow-ups.

**Recording after the authorization ends (owner, 2026-12-21).** The authorization gates sending only. For a
finding with a `FindingSubmission` written through the gate (so sent while the authorization was valid), staff
can record correspondence, replies (`record_finding_reply` and the open-part decision below) and recoveries
(`record_ledger_entry`, later `record_dispute_recovery`) when `customer_authorization_state()` is `expired`,
`revoked`, `superseded` or `legal_name_changed`. Concretely:

- No D3a-4 writer calls `customer_may_dispute()` or `customer_authorization_state()`, and no D3a-4 table carries
  the `dispute_needs_authorization` trigger. That trigger today fires on inserts into `FindingAuthorization`,
  `FindingSubmission`, `FindingDelivery`, `DisputeCommunication` and `DisputeDraftVersion`
  (`20261218120000_sample_processing`). Correspondence is written to `DisputeCorrespondence`, never to a new
  `DisputeCommunication`, so the trigger does not block it. If any D3a-4 write path does need one of those five
  tables, D3a-4 narrows the trigger for that path instead of asking for a new authorization.
- A finding never submitted still cannot get a reply or a recovery (`record_finding_reply` requires
  `disputed`, `record_ledger_entry` requires `accepted` or `realized`), so this opens nothing new to send.
- Customer notices for these records still go to the active approvers (3.12). If none is active, the notice is
  recorded as `failed` and shows on the staff home page as today.

**Accepted disputes stay visible until paid or resolved (owner, 2026-12-21).** Today the first ledger entry
moves a finding from `accepted` to `realized`, whatever its amount, so a list keyed on status would drop a
partly paid dispute. D3a-4 keys the lists on money instead:

- **Awaiting recovery:** a finding in `accepted` or `realized` whose `finding_realized_net()` is below its
  `agreed_amount` and that has no recovery resolution. It shows on the staff home page and the customer page,
  with the agreed amount, the amount recovered and the remainder. Staff can set a follow-up date on it like any
  other next action.
- **Recovery resolution:** `record_recovery_resolution(status, outcome, reason, evidence?)`, append-only
  `FindingRecoveryResolution`, with `outcome` `carrier_refused_payment`, `customer_dropped` or `other` and a
  required reason. It closes the remainder for the lists. It is not money: it changes no ledger total and
  no fee. A later ledger entry for the same finding is still allowed (the carrier pays after all), and the
  resolution stays on record.
- **Open part of a partial acceptance:** when the agreed amount is below the disputable amount from
  `acceptance_cap()`, the difference is the open part. Today `record_finding_reply` can run only once
  (`disputed` to `accepted`), so there is no way to record what happens to the rest. D3a-4 adds
  `record_open_part_decision(status, finding_submission, outcome, amount, reply_ref)`, append-only
  `FindingOpenPartDecision`, with `outcome` `accepted` (the carrier agrees to more), `rejected` or
  `not_pursued`. An `accepted` decision raises `FindingStatus.agreed_amount` in the same transaction, capped by
  the current `acceptance_cap()` amount, so every existing reader (the ledger cap, portal money statuses, the
  Overview) sees the new amount with no change. It works in `accepted` and `realized` and writes an
  `AuditEvent`. A finding with an undecided open part shows "Open part undecided" in the same staff list.
  Disputing the open part again by email is a D3b follow-up; D3a-4 records only the decision.

### 3.10 Authorization hold (D3a-3)

No background job. `customer_authorization_state()` is computed at each read and in the gate. When it is
`expired`, `revoked`, or `superseded` with narrower `covers`, every communication of the customer with an open
or submitted package shows "On hold", and the common checks refuse any email to the carrier. Recording replies
and evidence still works. Approved, unsent packages are expired (past `valid_until`) or lapsed (revocation and
supersession write lapses), so the customer approves again once a new authorization is on file. The hold never
blocks recording replies or recoveries for disputes already submitted (3.9), and the fee on those recoveries
still applies (4.2).

### 3.11 Every dispute write is an audited function

Every D3 table is append-only and written only by `SECURITY DEFINER` functions. Each writer inserts an
`AuditEvent` (`actor`, `action`, payload with the ids it wrote) in the same transaction. `dd_app` and
`dd_portal` have no INSERT, UPDATE or DELETE on any D3 table; a test lists the tables and checks the grants.
Draft writes keep their existing log (`DisputeDraftEvent`) and gain the lapse writes above.

### 3.12 Customer notices

Short emails to the customer's active approvers from audits@, through the same SES identity, with a portal
link and no dispute content: approval requested (D3a-2, when a package is prepared), dispute submitted
(D3a-3), substantive carrier response and action required (D3a-4, when staff record one), recovery confirmed
(D3c). Each notice is a row in **`DisputeCustomerNotice`** (`kind`, the row it is about, `state` `sent` or
`failed`, SES message id) written by `record_dispute_notice`; failures show on the staff home page with a
Send again button. A customer notice may be retried, unlike a carrier email.

Two more kinds tell approvers that an update they may have read changed: `update_corrected` and `update_withdrawn`
(0b). Staff choose whether to send them. Like the others they carry a link and none of the words.

The approval request for a late request (0c) has its own words: subject "A late dispute request is ready for your
approval", and it says that the carrier's dispute window has passed, so the carrier may refuse it.

**Not built: "dispute submitted".** It was planned for D3a-3 and was missed. Checked on 2026-12-24:
`DisputeCustomerNotice.kind` has no value for it (it allows the approval request and the update notices), and
nothing tells the customer that their approved email went out; they see it only when they open the portal. It
is a separate change to close before launch (section 10), not part of D3a-4.

---

## 4. D3b and D3c outlines

Outlines only; each gets its own plan before code.

### 4.1 D3b: correspondence

- Follow-up emails as new packages (`DisputeCommunication.purpose` `follow_up`, `re_dispute`), each with its own
  approval, sent through `dispute_followup_checks` and the same attempt rules.
- Requests for more documents: the customer uploads in the portal; staff attach to a follow-up package.
- Manual carrier portal submissions: a gated function recording confirmation number, screenshot (key, version
  id, hash) and time.
- Correspondence history in staff and portal; re-dispute after a rejection with fresh approval.

### 4.2 D3c: recovery

- Accepted (`agreed_amount` via `record_finding_reply`) and realized stay separate; an acceptance email never
  creates a ledger entry.
- **One recovery, allocated.** **`DisputeRecovery`** records each documented recovery once: `kind` (`refund`,
  `credit_issued`, `prepayment_reduction`, `invoice_corrected`, `waiver`), `amount`, `currency`, proof (key,
  version id, hash), `communication_id`. `record_dispute_recovery(recovery, allocations[])` writes the allocations as
  `LedgerEntry` rows (gaining `recovery_id`) in one transaction. The sum of allocations can never exceed the
  recovery's amount, each finding stays capped at its `agreed_amount`, and the charge-line overlap cap stays as
  a second check. Two findings covering the same dollars therefore share one recovery instead of each counting
  it.
- **Credits count when issued, not when applied** (owner, 2026-12-21). A `credit_issued` recovery needs proof
  that the carrier issued the credit and that it is final (not provisional or pending the carrier's approval),
  unconditional (nothing the customer must still do or pay for it to stand) and usable (the customer can use it
  now against carrier invoices or have it paid out). Staff confirm all three on the form, and the confirmation
  is stored with the recovery, like the representation evidence check (3.2). Whether or when the customer
  applies the credit does not matter. A promised, proposed or conditional credit is correspondence, not money.
- **Rebill.** When the carrier rebills a charge it credited, staff record a `rebill` against that recovery
  (amount, proof). It subtracts from the recovery's net and is allocated to the same findings in proportion,
  so a credit followed by a rebill counts only the net. A rebill can never exceed what is left of its recovery.
- **Waiver** (new ledger kind, owner 2026-12-21). A written waiver of an unpaid charge counts as recovered:
  the carrier states in writing that it will not collect a charge the customer has not paid. The `waiver`
  recovery needs the written waiver as proof and writes `LedgerEntry` rows of the new kind `waiver_confirmed`,
  which `finding_realized_net()` counts with `refund_confirmed`, `credit_issued` and
  `prepayment_reduction_confirmed`. A waiver of a charge already paid is not a waiver; it is a refund or credit
  to be documented as such.
- `invoice_corrected` must equal the approved original total less the approved replacement total
  (`InvoiceReissue`), capped by the agreed amounts.
- Partial acceptance keeps the unresolved balance visible; D3a-4 builds the lists and the open-part decision
  (3.9), and D3c keeps them.
- **Fee: 25% of documented net recovery** (owner, 2026-12-21). Net recovery is the sum of a finding's counting
  ledger entries (refunds, issued credits, prepayment reductions, corrected invoices, written waivers) less
  rebills and reversals. The fee is that net times the customer's `fee_pct`, which is `"0.25"` for the
  standard 25% (`decimal.js`; one fee row per recovery allocation; rounding is settled in the D3c plan). No fee is
  charged on an acceptance, a promised credit, a recovery resolution or an open part.
- **Reversals reverse the fee.** `reverse_ledger_entry` already exists. D3c adds a recovery-level reversal
  that reverses its allocations together, and writes a fee reversal row for the reversed share in the same
  transaction. A rebill does the same for its share. Fee rows are append-only like the ledger. Fees stay
  invoiced by hand.
- **No cutoff after termination** (owner, 2026-12-21). The fee applies to every recovery from a dispute
  submitted during the engagement, whenever the recovery arrives, including after the authorization expires or
  is revoked and after the engagement ends. Fee rows are keyed to the `FindingSubmission`, not to the current
  authorization state, and no fee function reads `customer_authorization_state()`. The customer agreement must
  say the same; its wording is outside this plan.

---

## 5. What is reused or extended

| Existing | How D3 uses it |
| --- | --- |
| `DisputeCommunication`, `DisputeDraftVersion` and children (D1a) | Read only. Packages copy from them; old rows never change. |
| `dispute_draft_basis`, `dispute_draft_status` | Basis adds `representation`; status called by the gate. |
| `store_dispute_draft_version`, `record_dispute_draft_event` | Replaced in place to write lapses. Signatures unchanged. |
| `dispute_contact_resolution`, `recipientState()` (E7) | Unchanged; `dispute_recipient_state` is the SQL twin. |
| `record_carrier_dispute_contact` (both overloads), `retire_carrier_dispute_contact` | Replaced to write lapses. |
| `record_finding_send` | Split into `finding_send_checks` and `write_finding_send`. |
| `record_finding_send_delivery`, `disputeFromSendGate` | Revoked and removed in D3a-3. |
| `finding_status_guard`, `set_finding_authorization`, `approve_finding` | Refuse during a live attempt; lapse packages. |
| `record_finding_delivery`, `record_finding_reply`, `acceptance_cap` | Unchanged; used for replies. |
| `invoice_is_approved`, `invoice_replaced`, `invoice_set_aside_id`, `invoice_reread_open`, `rules_run_is_fresh`, `portal_run_published`, `customer_may_dispute` | Called by the gate. |
| `Submission`, `FindingSubmission`, `FindingDelivery` | Written for each submitted attempt. |
| `LedgerEntry`, `record_ledger_entry`, `reverse_ledger_entry`, `finding_realized_net` | D3c adds `recovery_id` and allocation. |
| `packages/portal/src/report-store.ts` | Pattern for the attachment preview route (GetObject, stream). |
| `packages/portal/src/sample-mail.ts` | Pattern for SES v2 sending and address checks. |
| `PortalUser`, `AuditEvent` | Approvers reference `PortalUser`; every writer logs to `AuditEvent`. |

---

## 6. Migrations, Terraform and IAM

**Migrations** (written by each PR, applied by the owner):

- D3a-1 `…_dispute_representation`: legal name, authorization and revocation, approvers, carrier
  representation and its evidence, their writers, `customer_authorization_state`, `dispute_draft_basis`
  replaced to add `representation`.
- D3a-2 `…_dispute_packages`: packages and attachments, recipient selection, the four customer-action tables,
  lapses, customer notices, `dispute_version_material`, `dispute_package_material`, `dispute_recipient_state`,
  `prepare_dispute_package`, `dispute_package_state`, `lapse_open_packages`, the portal functions;
  `store_dispute_draft_version`, `record_dispute_draft_event`, contact writers, `finding_status_guard`,
  `set_finding_authorization`, `approve_finding` replaced to write lapses.
- D3a-3 `…_dispute_sending`: attempts with both unique indexes, resend acknowledgments, the three check
  functions, `begin_dispute_send`, `record_dispute_send_result`, `settle_dispute_send`, `finding_send_checks`,
  `write_finding_send`; `finding_status_guard`, `set_finding_authorization` and `approve_finding` replaced again
  to refuse during a live attempt; `REVOKE EXECUTE` on `record_finding_send_delivery`.
- D3a-4 `…_dispute_correspondence`: correspondence, next actions, bounce marking, recovery resolutions,
  open-part decisions, writers.

- Follow-up to D3a-4a, `…_sent_disputes`: the read-only function `staff_sent_disputes`, granted to `dd_app` only.
- Follow-up to D3a-4a, `…_dispute_update_changes`: `DisputeUpdateChange`, `DisputeNoticeRecipient.change_id`,
  `change_dispute_update`, `staff_dispute_update_basis`; the update and notice functions of 4a replaced to work per
  version. Existing rows are not rewritten. No Terraform. It works applied before or after
  `20270103120000_money_v2`. `DISPUTE_FROM` must be the same on the staff and portal projects: the preview shows the
  staff app's address, and the portal page shows its own.
- Late requests (0c), `20270107120000_late_dispute_requests`: late columns on `DisputePackage` with their checks,
  `DisputePackageApproval.late_acknowledged`, a fifth argument on `portal_approve_dispute_package`, and the prepare,
  resend, send gate and reader functions replaced. Existing rows and hashes are unchanged, and no draft or package
  lapses. No Terraform, worker deploy or reconcile. Run `docs/queries/open-dispute-packages.sql` and
  `docs/queries/late-requests-no-deadline.sql` first.

New tables with foreign keys to `Invoice` or `FindingStatus` join the fixture TRUNCATE lists and the boundary
and design-gallery allowlists, as in D1a.

**Terraform** (owner applies):

- New variable `dispute_from = "audits@tidemarkaudit.com"`, validated like `sample_audit_from`, on the domain
  identity already verified by hand.
- **dd-web** user policy, new statements:
  - D3a-1: `s3:PutObject`, `s3:GetObject`, `s3:GetObjectVersion` on `authorizations/*` and
    `disputes/representation/*`.
  - D3a-2: the same three on `disputes/packages/*` (copies are made with `CopyObject` from `documents/*`,
    which dd-web can already read); `ses:SendEmail` on the domain identity with `ses:FromAddress =
    var.dispute_from` (customer notices).
  - D3a-3: the same three on `disputes/sent/*`. The SES statement from D3a-2 covers carrier sends too. SES v2
    `SendEmail` covers raw content; the launch test proves the policy with the mailbox simulator.
  - D3a-4: the same three on `disputes/correspondence/*`.
  - No `s3:DeleteObject` anywhere.
- **dd-portal** user policy, D3a-2: `s3:GetObject` and `s3:GetObjectVersion` on `disputes/packages/*` only.
  Nothing under `documents/`, `authorizations/` or any other `disputes/` prefix. The IAM key cannot tell
  customers apart, so per-customer access is enforced by `portal_dispute_attachment` and tested (section 8).
- No lifecycle rules for these prefixes; they are evidence, kept with the customer's retention. Versioning is
  already on for the bucket.

**Manual AWS setup:** SES production access in us-east-2; SPF, DKIM and DMARC; email feedback forwarding on so
bounces reach audits@; audits@ is a real mailbox read every working day.

No worker change in any D3a PR.

---

## 7. PR split, dependencies and rollout

| PR | Contents | Depends on | Rollout (owner) |
| --- | --- | --- | --- |
| D3a-1 | Legal name, authorization (upload, revocation), approvers, carrier representation and evidence, staff pages, basis `representation`, template `dispute-email-v2` | E3a (PR 122) merged | `terraform apply`, apply migration, merge, `pnpm disputes reconcile --dry-run`, then `pnpm disputes reconcile` |
| D3a-2 | Packages with frozen attachment copies, material and lapses, recipient selection, portal pages with four actions and attachment preview, customer notices | D3a-1 | `terraform apply`, apply migration, merge |
| D3a-3 | Gate (three check functions), SES sending, attempts and resend exception, settling, send history through the new writer, closing `disputeFromSendGate`, hold | D3a-2 | `terraform apply`, apply migration, merge |
| D3a-4 | Correspondence and next actions, bounce marking, follow-up and escalation lists, recording after the authorization ends, awaiting-recovery list, recovery resolution and open-part decision | D3a-3 | `terraform apply`, apply migration, merge |

No worker change, so rollout steps 1 and 4 (stop and deploy the worker) do not apply. The rollout window:

- D3a-1: the old app writes v1 drafts whose basis lacks `representation`, which the new app reads as stale until
  reconcile; nothing can send yet. The new app before the migration: authorization pages fail; drafts still
  generate.
- D3a-2: the old app's draft and contact writes go through the replaced functions, so lapses are written even
  from old code. The old portal has no package pages. The new portal before Terraform: previews fail with an
  error; approval still works.
- D3a-3: from the migration on, the old app's "Mark sent" fails (revoked), which is the intent. The new app
  before the migration cannot send and says so.
- D3a-4: additive. Old code ignores the new tables and functions; existing ledger and reply writers keep
  working. The customer update follow-up: from the migration to the merge the old app still records emails, and a
  customer update it sends is refused, because it has no preview. An open-part decision raises `agreed_amount` in place, which old readers already read.

Sizes, roughly: D3a-1 ~2,300 lines, D3a-2 ~3,300, D3a-3 ~2,900, D3a-4 ~1,800, about half of each in tests.
Never merged by Claude; each waits for both reviews.

---

## 8. Tests for each PR

Database tests run against Postgres in CI (local runs as in the project's notes).

**D3a-1**

- Every new table is append-only; only its writer inserts, and each writer writes an `AuditEvent`.
- `customer_authorization_state` at each state, on New York boundary dates, revocation the same day, narrower
  superseding `covers`.
- Authorization and evidence rows keep key, version id and hash; a hash or version mismatch is refused.
- Carrier representation: `general` evidence refused when the requirement is `customer_registration`;
  `customer_specific` evidence for customer A refused on customer B's record; one `general` evidence row backs
  records for two customers.
- v2 template: legal name in the body; display name and `facts.legal_name = null` without one; banned-phrase and
  placeholder tests on v2 including the footer and `Resent: `; v1 drafts read `inputs_changed` (basis and template both changed;
  `dispute_draft_status` checks the basis first), and a draft whose only difference is the template still
  reads `template_changed`.
- Basis changes with a new legal name or authorization; existing D1/E7 draft rows are byte-identical after the
  migration.

**D3a-2**

- Material: two draft versions from different runs with the same claims give the same `material_sha256`; each
  material field changes it (one test per field); `Finding` ids, run ids and evidence ids are absent.
- An unrelated invoice's review: package `waiting_for_checks`, then `approved` again after a published run with
  identical material, with no lapse row.
- Lapse written in the same transaction for every row of the 3.3 table, including a change nobody reads (the
  test never calls a reader before checking `DisputePackageLapse`); a lapsed package stays lapsed when inputs
  later match.
- The staff preview and `dispute_package_state` write nothing (run inside `READ ONLY`).
- Expiry at 30 days, at authorization end and at the deadline cutoff, with no write.
- `prepare_dispute_package`: refuses a `validated` finding, a stale draft, no authorization, no legal name, a
  `missing` recipient, `carrier_portal`, a `confirm` recipient without selection, an attachment copy whose hash
  differs; accepts `not_established` (review-only) and `established`.
- Recipient selection rules from revision 2.
- Portal: each of the four actions refused for a non-approver, another customer's user, or a stale
  `material_sha256`; Request changes and Decline are final; staff can record a withdrawal but not an approval.
- **Cross-customer files:** customer B's approver gets nothing from `portal_dispute_attachment` for customer A's
  package or attachment ids, including guessed ids; the route answers 404 for both "not yours" and "does not
  exist"; the route requests the pinned version id, never the latest; a removed approver loses access.
- Customer notices: one per event, failures recorded and resendable.

**D3a-3**

- Gate: one test per table row in 3.6, each with only that condition failing; follow-up checks do not refuse an
  already-sent finding, initial checks do.
- Deadline: `printed_open` and `conflicting_resolved` refused at and after `cutoff_at`; stated zone versus the
  New York start-of-day default; invalid or out-of-range dates refused.
- Late requests: each missing fact refused by the form, the function and the table; the closing time in winter and
  summer and in zones east and west; day 29 and day 30 on both sides of May 28, 2024; the missing invoice date; the same
  words in dd-core and the database; approval refused without the late box, the old four-argument call included; a
  normal approval that crosses its cutoff sends nothing and a late request needs a new one; every other gate check still
  refuses; staff reasons absent from the portal, the email and the audit log.
- Late requests, review round 1: a corrected time frame or invoice date ends a late and a normal package, approved or
  not, and the same draft stored again sends nothing, while a package with no facts saved is left alone; "No deadline
  found" with a last day, and after an earlier recorded day without a reason; `printed_open` with no printed time frame
  and `carrier_open` with its source; no resend after the cutoff, with the confirmation still working; no file copied
  when the database refuses the deadline; the deadline fields emptied when staff switch type.
- Two concurrent `begin_dispute_send`: exactly one succeeds. Withdrawal racing the send: one of the two
  outcomes, never neither.
- Resend: refused before 24 hours, without acknowledgment, without the customer's approval of the resend
  package, with a non-resend package, for an attempt already resent, for a resend of a resend, and when the
  gate fails; accepted once when all hold; the original stays `outcome_unknown`; the reference is shared and
  the subject starts with `Resent: `.
- No path settles an attempt as not sent; `settle_dispute_send` records the observed Message-ID and evidence.
- Logical submission: a resend succeeds while the original stays `outcome_unknown`, and replies and recovery
  can be recorded; a late confirmation of the original writes no second `FindingSubmission`, status change,
  `FindingDelivery` or ledger row; evidence showing only the reference is refused as confirmation of either
  attempt and accepted for the submission; the resend and original share one `Submission`.
- Clock: a `begin_dispute_send` that waits on a lock held across a deadline cutoff, an authorization end and a
  30-day approval expiry is refused once the lock is released (two connections, the cutoff a second ahead).
- SES client built with `maxAttempts: 1`; a fake failing once is called once; `EmailTags` carry the attempt id
  and reference; no `Message-ID` header in the built MIME.
- Outcome mapping (accepted, each definitive rejection, timeout, network error, 5xx, throttling); crash after
  `begin_dispute_send` read as uncertain after 5 minutes.
- Status changes, `set_finding_authorization` and `approve_finding` refused during `sending` and
  `outcome_unknown`.
- `dd_app` cannot execute `record_finding_send_delivery` or `record_finding_send`; the "Mark sent" action is gone.
- After a submitted attempt, portal money statuses show "Disputed" and `record_finding_reply` works.
- Hold refuses sends and still allows recording.

**D3a-4**

- Correspondence append-only, evidence key, version id and hash checked.
- A bounce makes the common checks refuse further email to that address.
- Replies through `record_finding_reply` with the correspondence reference, capped as today.
- Recording after withdrawal and during a hold; overdue follow-up and "Deadline close" lists.
- Regression (owner, 2026-12-21): for a finding submitted through the gate while the authorization was
  current, then with the authorization (a) expired and (b) revoked, staff can record a `carrier_reply`
  correspondence row, `record_finding_reply`, an open-part decision and a `record_ledger_entry` recovery, each
  as `dd_app`; and the gate still refuses any new send for that customer. A finding never submitted still
  cannot get a reply or a recovery.
- A partly paid accepted finding (`realized`, net below `agreed_amount`) stays on the awaiting-recovery list;
  it leaves when the net reaches the agreed amount or a recovery resolution is recorded, and a resolution
  changes no ledger total.
- Open-part decision: `accepted` raises `agreed_amount` and is refused above `acceptance_cap()`; `rejected`
  and `not_pursued` leave it unchanged; each writes one row and one `AuditEvent`; the ledger cap uses the
  raised amount.

---

## 9. Decisions

**Decided by the owner (revision 3):**

1. Customer emails on: approval requested, dispute submitted, substantive carrier response, action required,
   recovery confirmed (3.12).
2. Carrier authorization requests are sent by hand from audits@.
3. Late disputes are sent only as late requests: recorded as late, approved as late by the customer, and worded as late.
   A normal dispute is never sent after its cutoff. (Decided 2027-01-01. Until then: "Late disputes are blocked. No
   override.")
4. A withdrawal notice to the carrier after sending is sent by hand, when the customer asks and Tidemark is
   still authorized.
5. The sender is `audits@tidemarkaudit.com`.
6. An approved, unsent package lapses after 30 days, or earlier when the authorization or the filing deadline
   expires.
7. Staff press Send. Automatic sending ("send unless stopped") stays deferred.
8. Approvers preview the exact attachments in D3a.
9. One manual resend after 24 hours of uncertainty, with the conditions in 3.7.

**Decided by the owner (2026-12-21, section 0a):**

10. A credit counts as recovered once verified as issued, final, unconditional and usable, not when applied.
11. The fee is 25% of documented net recovery. A credit followed by a rebill counts only the net; a written
    waiver of an unpaid charge counts; a reversal reverses its share of the fee.
12. Staff can record carrier replies and recoveries after the authorization expires or is revoked, for
    disputes sent while it was valid (D3a-4).
13. An accepted dispute stays visible until its full agreed amount is recovered or resolved, and the open
    part of a partial acceptance can get a later decision (D3a-4).
14. Fees apply to recoveries from disputes submitted during the engagement, with no time cutoff after
    termination.

**Later items, not D3a:** a shared carrier identity across customers; the SES event pipeline (the message
tags are ready for it); automatic inbox reading; separate staff roles; automated fee invoicing.

No open decisions remain for D3a.

---

## 10. Checklist before the first live carrier submission

Code and database (owner applies and merges):

- [ ] E3a (PR 122) merged, migration applied
- [ ] D3a-1 to D3a-4 merged after both reviews; Terraform and migrations applied in order; `pnpm disputes
      reconcile` run after D3a-1
- [ ] dd-web and dd-portal policies match section 6
- [ ] The "dispute submitted" customer notice is built (3.12: missing today)
- [ ] `DISPUTE_FROM` is set on the portal's Vercel project too, the same address as on dd-web, so a requested
      action says where to send it

AWS and mail (by hand):

- [ ] SES production access in us-east-2
- [ ] SPF, DKIM and DMARC pass for tidemarkaudit.com (check a received message's headers)
- [ ] Feedback forwarding on: a send to `bounce@simulator.amazonses.com` produces a bounce in audits@
- [ ] A send to `success@simulator.amazonses.com` with dd-web's production key succeeds (proves the policy)
- [ ] The BCC copy of a test send arrives in audits@, and searching for its `TM-` reference finds it, including
      when moved to Spam
- [ ] audits@ is read every working day

Customer (per customer):

- [ ] Verified legal name and aliases, with source
- [ ] Signed authorization stored (key, version id, hash), covers the carrier, dates current
- [ ] Settings `authorization.covers` agrees with it
- [ ] At least one approver with portal access, who has opened a test attachment preview
- [ ] Carrier in `billing_parties.pursue`

Carrier (per customer and carrier):

- [ ] Authorization request sent by hand from audits@; the carrier's acceptance stored as evidence (general or
      customer-specific, as the carrier requires) and the `CarrierRepresentation` record made
- [ ] Verified dispute contact for the charge type, or the invoice names its own
- [ ] Channel is email (portal-only carriers wait for D3b)

First dispute:

- [ ] Every finding approved and current; draft current on `dispute-email-v4`
- [ ] Deadline decision recorded, cutoff not near
- [ ] Before the first late request: the last day and its source checked against the document itself, and the late
      request read on the package page and in the portal before it is sent
- [ ] Package prepared; approver previewed the attachments and approved
- [ ] Dry run on a staging copy to the SES mailbox simulator, including one forced `outcome_unknown` settled by
      finding the reference in audits@
- [ ] The owner reads the exact email and attachments on the package page before pressing Send
