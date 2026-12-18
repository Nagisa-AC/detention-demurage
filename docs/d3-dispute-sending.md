# D3: sending disputes to carriers (plan, revision 2)

Status: plan only. No code, migrations or Terraform in this PR. Nothing here is applied or deployed.

Revision 1 is not in the repository (no branch, PR or file mentions it), so this revision is written from the
design review in the project thread and checked against `main` at f3d15ce. Where it says "revision 1" it
means the direction that review kept: three phases, direct SES sending, explicit customer approval in the
portal, and manual operations wherever they are enough.

Scale: one person runs Tidemark and there are no customers yet. Every guarantee below is kept, but it is built
from database functions, one or two small tables per idea, and things staff do by hand. Nothing new runs in
the background.

## Contents

1. What the repository says today
2. The review findings: agreed, disagreed, refined
3. D3a design
4. D3b and D3c outlines
5. What is reused or extended
6. Migrations, Terraform and IAM
7. PR split, dependencies and rollout
8. Tests for each PR
9. Open decisions
10. Checklist before the first live carrier submission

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

## 2. The review findings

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
a staff deadline decision (3.6). A confirmed missed deadline blocks sending in D3a with no override. Whether a
late dispute is ever sent is an open decision (section 9).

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

- `credit_issued` counts as realized immediately, which breaks "a future credit counts only once it is
  documented as applied". D3c has to change what counts (4.2). There is no production ledger data yet, so the
  change is cheap now and expensive later. Until D3c, staff should record a credit only once it is applied,
  and the staff form hint will say so (a wording change in D3a-4, no schema change).
- The ledger caps each finding at its own `agreed_amount`, but two findings that cover the same dollars can
  both record them. D3c adds the overlap cap (4.2).

`reverse_ledger_entry` already records reversals, so "support reversals from the start" is already met for the
ledger. D3c adds fee reversals.

### Phases and deferred items: agree

No change to the three phases or the deferred list. The PR split changes slightly (section 7): legal name and
the authorization move first because the template and basis change depends on them, and the closing of
`disputeFromSendGate` lands in D3a-3, as suggested.

---

## 3. D3a design

### 3.1 States of one dispute

One `DisputeCommunication` (D1a, purpose `initial_dispute`) per invoice. D3a derives its sending state from
the rows below. No mutable status column is the source of truth.

```text
draft ─► package prepared ─► customer approved ─► sending ─► submitted ─► (replies, bounces, follow-up)
              │                    │                 │  └──► failed (may try again, same approval)
              │                    │                 └─────► outcome_unknown (locked until staff settle it)
              ▼                    ▼
           lapsed              withdrawn  (both final for that package)
```

Holds sit across this: an authorization hold (3.10) blocks any email to the carrier while it lasts.

### 3.2 Legal name, authorization and approvers (D3a-1)

Three append-only tables, written only by `SECURITY DEFINER` functions. `dd_app` gets SELECT only, as for the
D1a tables.

- **`CustomerLegalName`**: `legal_name`, `aliases text[]` (other names the customer is billed as, for example
  "ACME INC" for "Acme, Inc."), `source` (what staff checked, for example the state registry entry), verified
  by sub and name, `verified_at`, `supersedes_id`. The newest row is current. Writer:
  `record_customer_legal_name`.
- **`CustomerAuthorization`**: the signed standing authorization. `document_key` and `document_sha256` (a PDF
  under `authorizations/<customer>/`), `signed_on`, `valid_from`, `valid_until`, `covers text[]` (carrier
  party ids), `signer_name`, `signer_title`, `legal_name_id` (the name it was signed under), recorded by staff,
  `supersedes_id`. Revocation is a separate row in **`CustomerAuthorizationRevocation`** (`authorization_id`,
  `revoked_on`, `reason`, recorded by). Writers: `record_customer_authorization`,
  `revoke_customer_authorization`. The file is uploaded by staff through the existing presigned PUT pattern,
  and the server action hashes the stored object and passes the hash in; the function saves it with the row.
- **`DisputeApprover`**: which portal users may approve disputes for the customer, named in the authorization.
  `portal_user_id`, `authorization_id`, added and removed by staff (`add_dispute_approver`,
  `remove_dispute_approver`, removal is a new row). A portal user who is not an active approver can see a
  package but not approve it.

`customer_authorization_state(customer, on date)` returns `current`, `none`, `not_yet_valid`, `expired`,
`revoked` or `superseded`, plus the current row. Dates use New York days, as `record_finding_send` does.

**Template and basis.** `dispute-email-v2` has the same wording as v1, but `{{customer}}` is the verified legal
name. If no legal name is on file the draft is still written (D1 allows internal drafts before onboarding is
done), with the display name and `facts.legal_name = null`, and no package can be made from it. The basis gains
`representation: { legal_name_id, authorization_id }`, so a new legal name or authorization regenerates drafts.
This changes every basis hash once. Nothing has been sent, so that only means one round of regeneration
after deploy (`pnpm disputes reconcile`, already a documented step). v1 drafts stay in history, read as stale
(`template_changed`), and are never packaged, because the package only accepts the newest template (3.6).

### 3.3 The package and the customer's approval (D3a-2)

**`DisputePackage`** (immutable, one row plus child rows, written only by `prepare_dispute_package`, which
staff run from the Dispute email preview):

- `communication_id`, `draft_version_id`, `template_version`
- the findings: `finding_status_id` and `authorization_id` for each (from the draft version)
- `subject`, `body` (copied from the draft version, not regenerated)
- `channel` (`email` only in D3a), `recipient_email`, `recipient_selection_id` (3.4) or null when `set`,
  and the `CarrierDisputeContact` id it came from (or `invoice` when the invoice's own contact)
- `requested_amount`, `requested_currency`, `amount_state` (from the draft version; `needs_info` refuses)
- **`DisputePackageAttachment`** rows: `document_id` or `authorization_id`, `role`, `sha256`, `filename`,
  `bytes`. Exactly one `authorization` row, always.
- `legal_name_id` and the legal name text, `billed_party_text` (the invoice's reviewed `billed_party` header)
- `deadline_decision` (3.6)
- `material` (jsonb) and `material_sha256`

**The material projection.** `dispute_version_material(version_id)` is a STABLE function that reads a stored
draft version's own immutable rows and returns everything a customer would care about: subject, body,
recipient and channel, finding ids with their authorization ids and amounts, requested amount and currency,
attachment document ids with hashes, the invoice's `approved_event_id`, the legal name id and the
authorization id. It leaves out the run id, `eligibility_revision`, the version id and timestamps. It reads
stored rows only, so existing drafts are not changed. The package's `material` is that projection plus the
package's own choices (recipient selection, authorization attachment, deadline decision).

**Approval.** **`DisputePackageApproval`**: `package_id`, `material_sha256` the customer saw (the portal posts
it back, and the function refuses a mismatch), `portal_user_id`, `cognito_sub`, the email at that moment,
`approved_at`. **`DisputePackageWithdrawal`**: `package_id`, who (portal user or staff recording a customer's
instruction with a reference), `withdrawn_at`, `reason`, `after_send_started boolean`.

**`dispute_package_state(package_id)`** is the one reader. It returns:

- `awaiting_approval`, `approved`, `withdrawn`, `lapsed` (with reasons), `sending`, `submitted`, `failed`,
  `outcome_unknown`, or `on_hold` (authorization hold).
- `waiting_for_checks` when the package is approved but the latest run is stale or unpublished, or the current
  draft was not yet rewritten from it. This is a pause, not a lapse, and the approval stands.

**Material change, approval lapse (finding 7 and finding 2).** At send time, and whenever the portal or staff
read a package, the current draft for the invoice (fresh run, current template) is compared with the package:

- same `material_sha256`: still valid. A new run that only changed the run id and eligibility revision
  writes a new draft version with the same material, so the approval carries over.
- different: the package is `lapsed`. The first reader to see it writes a `DisputePackageLapse` row (reasons
  from the comparison: `findings_changed`, `authorization_changed`, `amount_changed`, `text_changed`,
  `recipient_changed`, `attachment_changed`, `legal_name_changed`, `invoice_reapproved`). A lapse row is final:
  `dispute_package_state` checks it first, so even if the inputs later match again, that package never becomes
  sendable. A new package and a new approval are needed.
- Contact retirement and replacement: `retire_carrier_dispute_contact` and `record_carrier_dispute_contact`
  write the lapse rows for every unsent package whose recipient came from that contact, in the same
  transaction (finding 4: the selection and the approval both go).

What happens to pending customer approvals when an unrelated review makes the run stale: the portal shows
"Waiting for our checks to finish", the Approve button stays available (approving a package records the
customer's consent to that exact content), and Send is refused until the next published run. If that run's
draft has the same material, nothing else happens. If not, the package lapses and the customer is asked again.

**Finding approval before customer approval.** `prepare_dispute_package` refuses unless every finding in the
draft version is `approved` with a `current` authorization. `validated` findings still appear in drafts for
staff, as now, but a draft holding one cannot be packaged ("Approve every finding in this email first").

### 3.4 Recipient selection (D3a-2)

`dispute_recipient_state(contact jsonb)` is the SQL twin of `recipientState()`, with the same three meanings.

- `set`: the package uses the resolved recipient. No selection row.
- `confirm`: staff choose in **`DisputeRecipientSelection`** (`communication_id`, `draft_version_id`,
  `contact_id` or `invoice_address`, `reason` text, staff sub and name). `select_dispute_recipient` refuses
  unless the choice is one of the draft's own stored candidates, the contact is current (not retired or
  superseded), and its charge type fits the invoice's reviewed lines (the E7 rule: `both`, or the single known
  type). A typed reason never overrides a charge-type mismatch. If the invoice itself names addresses, the
  choice must be one of those addresses; the general directory does not outrank the invoice.
- `missing`: no package. Staff add and verify a contact (the existing contacts page); the draft is rewritten by
  the contact hook, and the new draft resolves to `set` or `confirm`.

A selection belongs to one draft version's material. A new material version needs a new selection. Retiring or
replacing the selected contact lapses the selection and any package that used it (3.3).

### 3.5 Portal approval and withdrawal (D3a-2)

dd-portal, a new page per package: "Dispute ready for your approval". It shows the exact subject, body,
recipient, requested amount, the list of attachments (name, pages, size), and the legal name the email uses.
Buttons: Approve (active approvers only), and Withdraw (any approver, before or after sending). Approving needs
a checkbox: "I approve Tidemark sending this email to {{carrier}} on our behalf." The portal posts the
`material_sha256` it rendered. Portal functions (`portal_dispute_packages`, `portal_approve_dispute_package`,
`portal_withdraw_dispute_approval`) are `SECURITY DEFINER` and scoped to the signed-in user's customer, like
the other portal functions.

**Lock.** Approval, withdrawal and `begin_dispute_send` all lock the `DisputeCommunication` row `FOR UPDATE`,
after the customer row, in the order customer, invoice, communication, finding statuses. Withdrawal therefore
either happens before `begin_dispute_send` commits (the send is refused) or after it (recorded with
`after_send_started = true`).

**After sending.** A withdrawal blocks every later email to the carrier on this communication (D3b follow-ups
included), keeps all history, and still lets staff record carrier replies and bounces. Whether Tidemark tells
the carrier that the dispute is withdrawn is an open decision; until it is decided, staff do it by hand if the
customer asks.

**Staff recording a customer's instruction.** Staff can record a withdrawal the customer gave by phone or
email, with a reference. Staff cannot record an approval for the customer. Approval comes only from an active
approver signed in to the portal.

### 3.6 The pre-send gate (D3a-3)

`dispute_send_gate(package_id)` runs inside `begin_dispute_send`, under the locks in 3.5, and returns the first
failure as a short message. Each line says what it reuses.

| Check | Reuses |
| --- | --- |
| Customer may dispute | `customer_may_dispute()` (E3a, PR 122) |
| Authorization current on today's New York date, not revoked or superseded, covers the carrier party, and agrees with `config.authorization.covers` | new `customer_authorization_state()` |
| Package's authorization attachment is that authorization, and the stored file's hash still matches | new; hash re-read is the app's job before `begin_dispute_send`, passed in and compared |
| Carrier in the latest settings' `billing_parties.pursue`, not `do_not_pursue`, kind `ocean_carrier` or `nvocc` | `record_finding_send`'s settings check; `dispute_draft_basis`'s kind check |
| Legal name current and equal to the package's; invoice's reviewed `billed_party` matches the legal name or an alias after normalization (case, spaces, punctuation) | new; no free-text override |
| The carrier has accepted Tidemark as representative for this channel | new `CarrierRepresentation` row (below) |
| Invoice approved, not replaced, not set aside, no re-read open | `invoice_is_approved()`, `invoice_replaced()`, `invoice_set_aside_id()`, `invoice_reread_open()` |
| Latest finished rules run is fresh, published and money-v1; the current draft is built from it with the newest template and the same material as the package | `dispute_draft_basis()`, `dispute_draft_status()`, `rules_run_is_fresh()`, `portal_run_published()` |
| No template downgrade: the package's template is the newest one any draft version of this customer was written with | new, closes D1 gate item 5 |
| Every finding in the package is `approved`, authorization `current` and equal to the package's authorization id, not sent before; plus every per-finding send rule | `record_finding_send`'s checks, moved into `finding_send_checks()` (3.8) |
| Recipient current: `set` contact unchanged, or the selection valid and its contact current; channel `email` | `dispute_recipient_state()`, contact rows |
| Attachments intact: each invoice document's stored `sha256` equals the package's | `Document.sha256` |
| Deadline decision present and not `missed` | new (below) |
| An active approver's approval exists, with no withdrawal and no lapse | new |
| No authorization hold on the customer | new (3.10) |
| No other attempt on this communication that is `sending`, `outcome_unknown` or `submitted` | new, plus the unique index in 3.7 |

**Carrier representation.** **`CarrierRepresentation`**: `customer_id`, `biller_id` (carrier), `channel`
(`email` or `carrier_portal`), `accepted_on`, `evidence` (a reference to the carrier's reply, for example the
message id or a stored file key), recorded by staff, append-only with retirement. This is the carrier's
acceptance of Tidemark as the customer's representative, and it is a launch blocker per carrier.

**Deadline decision.** Recorded with the package by staff (`deadline_decision` jsonb, part of the material):

- `kind`: `printed_open` (the invoice prints a window and it is still open, staff enter the last day),
  `no_deadline_found` (staff checked the invoice and the carrier's published terms and found none, with the
  source checked), `conflicting_resolved` (staff note which source they followed and why), or `missed`.
- `last_day` (date or null), `source`, `note`, staff sub and name.
- The gate refuses `missed`, and refuses `printed_open` when today (New York) is after `last_day`. Unknown and
  conflicting deadlines need this decision, which is the "manual decision" the review asks for. Carrier
  deadlines are not stored anywhere else in D3a.
- The customer sees the decision on the approval page ("Carrier's dispute window: open until Jan 30" or
  "No published window found").

### 3.7 Sending, duplicates and uncertain outcomes (D3a-3)

**`DisputeSendAttempt`**: `id` (generated by the app before step 1, so the Message-ID is known in advance),
`package_id`, `communication_id`, `mime_key`, `mime_sha256`, `ses_message_id`, `state`, `started_by` (staff
sub and name), `started_at`, `finished_at`, `error_code`, `error_text`. A partial unique index on
`communication_id` where `state IN ('sending', 'outcome_unknown', 'submitted')` makes a second live attempt
impossible, whatever the app does. State changes only through the functions below, and only along
`sending → submitted | failed | outcome_unknown` and `outcome_unknown → submitted | not_sent`. A trigger
refuses any other change; there is no UPDATE grant.

Staff press Send on the package page. The server action:

1. **Build the email.** `buildDisputeMime(package, attemptId)` in dd-core, a pure function: From the dispute
   sender, To the package recipient, BCC the audits@ mailbox, Reply-To audits@, Message-ID
   `<attemptId@tidemark domain>`, subject and body from the package, attachments from S3 by key, each checked
   against the package's SHA-256 (any mismatch stops here). Write the bytes to
   `disputes/sent/<attemptId>.eml`. This is harmless if nothing is ever sent.
2. **Gate, freeze, lock, commit.** `begin_dispute_send(attempt_id, package_id, mime_key, mime_sha256, staff)`
   takes the locks, runs the full gate (3.6), inserts the attempt as `sending`, and commits. From here the
   communication is locked for everyone.
3. **Call SES once.** `SESv2Client` with `maxAttempts: 1` (no SDK retries) and a request timeout of about 10
   seconds, `SendEmail` with `Content.Raw` set to the stored bytes. The server action's own time limit is set
   well above that.
4. **Record.** `record_dispute_send_result(attempt_id, outcome, ses_message_id, error)`:
   - accepted → `submitted`, and in the same transaction the per-finding history (3.8);
   - an SES error that means not accepted (section 2, P0-1) → `failed`;
   - anything else → `outcome_unknown`.

   Recording is idempotent (the same attempt and the same message id give the same result), so the action
   retries it a few times. It never calls SES again.

**A crash after step 2.** The attempt stays `sending`. `dispute_package_state` shows any `sending` attempt
older than 5 minutes as `outcome_unknown`, and the staff page says "We don't know if this email was sent".
Nothing resends it automatically: the unique index blocks a new attempt, and no code path retries SES.

**How staff settle an uncertain outcome.** On the package page, for an `outcome_unknown` (or stale `sending`)
attempt:

1. Search the audits@ mailbox for the Message-ID shown on the page. The BCC copy only exists if SES accepted
   the email.
2. If it is there: "Confirm it was sent" (`settle_dispute_send(attempt, 'submitted', evidence)`), with the
   SES message id from the copy's headers where present, and the mailbox reference as evidence. This writes the
   same per-finding history as step 4.
3. If it is not there after one hour: "Confirm it was not sent" (`settle_dispute_send(attempt, 'not_sent',
   reason)`). Only then may staff start a new attempt, and the new attempt runs the full gate again with the
   same approval (still valid unless something lapsed).
4. If the carrier replies to a message nobody recorded, that reply is evidence of sending; the same "Confirm
   it was sent" applies.

**A send SES accepted, then the database write fails.** The attempt stays `sending`, so it is locked and shows
as uncertain. The SES message id is logged by the server action with the attempt id (neither is secret), and
the BCC copy carries both. Staff settle it as "sent" with that evidence, as above. Nothing is lost and nothing
is sent twice.

**Customer withdrawal during this.** See 3.5. If the withdrawal arrives while an attempt is `sending` or
`outcome_unknown`, it is recorded with `after_send_started = true`; settling as `not_sent` then leaves the
package withdrawn, so no new attempt is possible.

### 3.8 How this fits the existing send path

- **`record_finding_send`** stays as an internal function. Its checks move into
  `finding_send_checks(customer, status, convention)` (same rules, same messages), which the gate calls for
  each finding. Its writes move into `write_finding_send(...)`, called by `record_dispute_send_result` and
  `settle_dispute_send` with `submitted`. One `Submission` row per attempt; each finding gets a
  `FindingSubmission` (authorization id from the package, not re-read), status `disputed`, and a
  `FindingDelivery` row (`channel email`, `recipient`, `sent_on` New York date, `reference` = the SES message id
  or the BCC evidence). The portal's money statuses and `record_finding_reply` keep working unchanged.
- **`finding_status_guard`** recognizes the new writer the same way it recognizes `record_finding_send`'s
  owner. It also refuses any status change of a finding that is in a package with an attempt in `sending` or
  `outcome_unknown` (approve, drop, reauthorize all refused: "A dispute email for this finding is being sent").
- **`record_finding_send_delivery` and `disputeFromSendGate`** are closed in D3a-3: `REVOKE EXECUTE` from
  `dd_app`, the "Mark sent" action and its form removed, and `disputeFromSendGate` deleted. After D3a-3 the only
  way to put a finding in `disputed` is a D3 send. A test asserts that `dd_app` cannot execute either function.
  Recording a submission made through a carrier's own portal comes back in D3b, through its own gated function.
- **`record_finding_delivery`** (correcting a delivery record) stays. It edits nothing and adds a row on an
  existing send.

### 3.9 Manual recording of replies and delivery failures (D3a-4)

**`DisputeCorrespondence`** (append-only): `communication_id`, `attempt_id` (the send it answers, nullable for
an unsolicited carrier email), `kind` (`carrier_reply`, `bounce`, `delivery_delay`, `documents_requested`,
`auto_reply`, `other`), `received_at`, `from_address`, `subject`, `summary`, `evidence_key` and
`evidence_sha256` (the original `.eml` that staff save from the audits@ mailbox and upload), recorded by staff.
**`DisputeNextAction`** (append-only, newest is current): `follow_up_on` date, `action` text, set by staff.

- A `bounce` marks the attempt's recipient as bounced. The package's recipient then counts as not current, so
  no follow-up to that address is possible. Staff fix the contact (which lapses the package) and the customer
  approves again.
- A `carrier_reply` that accepts or rejects is still recorded through the existing `record_finding_reply` per
  finding (so amounts stay capped by `acceptance_cap`), with the correspondence id as the `reply_ref`.
- Recording is allowed after a withdrawal and during a hold.
- The staff customer page lists communications whose follow-up date has passed. No reminder emails in D3a.

### 3.10 Authorization hold (D3a-3, read in D3a-4)

There is no background job. The gate computes `customer_authorization_state()` on the send day, and every staff
and portal read of a dispute does the same. When the state is `expired`, `revoked` or `superseded` with a
narrower `covers`, every communication of that customer with a submitted or approved package shows "On hold:
the authorization expired" (or was revoked), and no email to the carrier is possible: the D3a gate refuses,
and D3b follow-ups use the same gate. Recording replies and evidence still works. The hold lifts when a new
current authorization covers the carrier; approved but unsent packages have lapsed by then (the authorization
id is part of the material), so the customer approves again.

---

## 4. D3b and D3c outlines

These stay outlines. Each gets its own plan before code.

### 4.1 D3b: correspondence

- Follow-up reminders (staff list from `DisputeNextAction`) and follow-up emails, each a new package with its
  own customer approval, through the same gate and send path. `DisputeCommunication.purpose` gains
  `follow_up` and `re_dispute` with `parent_communication_id`.
- Requests for more documents: the customer uploads in the portal (existing upload path), staff attach to a
  follow-up package.
- Manual carrier portal submissions: a gated function that records the confirmation number, screenshot file
  (hashed) and time, using the same package and approval. This is where `carrier_portal` channels become
  sendable.
- Correspondence history in staff and portal.
- Re-dispute after a rejection: a new package and fresh approval; `record_finding_send`'s "send again from
  `rejected`" rule is kept.

### 4.2 D3c: recovery

Accepted and realized recovery stay separate, using the existing ledger and `finding_realized_net`:

- `accepted` with `agreed_amount` is accepted recovery. It never counts as realized, and an acceptance email is
  recorded as correspondence plus `record_finding_reply`, not as a ledger entry.
- Credits: a new non-counting kind `credit_promised`, and `credit_issued` renamed in the UI to "Credit applied"
  and required to name where it was applied (invoice or statement reference). Only applied credits count.
  Because `finding_realized_net` already counts `credit_issued`, the change is in wording and proof, not in
  the sum, as long as no promised credit was recorded as `credit_issued` before D3c (true today: no customers).
- Corrected invoice: a new kind `invoice_corrected` whose amount must equal the approved original's total less
  the approved replacement's total (from `InvoiceReissue`), capped by the agreed amount.
- Overlap: `record_ledger_entry` refuses an entry that would make the sum over findings sharing a charge line
  exceed that line's printed amount, using the same overlap facts as the portal Overview (P01).
- Partial acceptance keeps `disputable − agreed` as the unresolved balance, shown in staff and portal.
- Reversals reduce net realized recovery (already) and the fee. Fees stay invoiced by hand: D3c records a fee
  calculation per realized entry (`fee_pct` from the settings in force) and a fee reversal row per ledger
  reversal. `FeeInvoice` stays unused until fee invoicing is automated (deferred).
- Customer-facing recovery totals in the portal read net realized only.

---

## 5. What is reused or extended

| Existing | How D3 uses it |
| --- | --- |
| `DisputeCommunication`, `DisputeDraftVersion` and children (D1a) | Read only. Packages copy from them; nothing changes in old rows. |
| `dispute_draft_basis`, `dispute_draft_status` | Extended: basis adds `representation`; status called by the gate. |
| `store_dispute_draft_version` | Unchanged signature; v2 template facts include `legal_name`. |
| `dispute_contact_resolution` (E7) | Unchanged. `dispute_recipient_state` reads its JSON. |
| `recipientState()` | Unchanged; SQL twin tested against it. |
| `record_carrier_dispute_contact`, `retire_carrier_dispute_contact` | Extended: lapse packages that used the contact. |
| `record_finding_send` | Split into `finding_send_checks` and `write_finding_send`; no longer called directly. |
| `record_finding_send_delivery`, `disputeFromSendGate` | Closed (revoked and removed) in D3a-3. |
| `record_finding_delivery`, `record_finding_reply`, `acceptance_cap` | Unchanged; used for replies. |
| `finding_status_guard` | Extended: the new writer; refuse changes during a live attempt. |
| `invoice_is_approved`, `invoice_replaced`, `invoice_set_aside_id`, `invoice_reread_open`, `rules_run_is_fresh`, `portal_run_published` | Called by the gate. |
| `customer_may_dispute` (E3a) | Called by the gate. |
| `LedgerEntry`, `record_ledger_entry`, `reverse_ledger_entry`, `finding_realized_net` | D3c extends kinds and caps. |
| `Submission`, `FindingSubmission`, `FindingDelivery` | One `Submission` per attempt; per-finding rows as today. |
| `packages/portal/src/sample-mail.ts` | Pattern only (SES v2 client, address check). The dispute sender lives in dd-web. |
| `PortalUser` | Approvers reference it. |

---

## 6. Migrations, Terraform and IAM

**Migrations** (each written by its PR, applied by the owner):

- D3a-1 `…_dispute_representation`: `CustomerLegalName`, `CustomerAuthorization`,
  `CustomerAuthorizationRevocation`, `DisputeApprover`, `CarrierRepresentation`, their writers,
  `customer_authorization_state`; `dispute_draft_basis` replaced in place to add `representation`.
- D3a-2 `…_dispute_packages`: `DisputePackage`, `DisputePackageAttachment`, `DisputeRecipientSelection`,
  `DisputePackageApproval`, `DisputePackageWithdrawal`, `DisputePackageLapse`, `dispute_version_material`,
  `dispute_recipient_state`, `prepare_dispute_package`, `select_dispute_recipient`, `dispute_package_state`,
  the portal functions; contact writers replaced to write lapses.
- D3a-3 `…_dispute_sending`: `DisputeSendAttempt` and its unique index, `dispute_send_gate`,
  `begin_dispute_send`, `record_dispute_send_result`, `settle_dispute_send`, `finding_send_checks`,
  `write_finding_send`, `finding_status_guard` replaced, `REVOKE EXECUTE` on `record_finding_send_delivery`.
- D3a-4 `…_dispute_correspondence`: `DisputeCorrespondence`, `DisputeNextAction`, writers.

New tables with foreign keys to `Invoice` or `FindingStatus` go into the fixture TRUNCATE lists and the
boundary and design-gallery allowlists, as in D1a.

**Terraform and IAM** (D3a-1 and D3a-3, applied by the owner):

- New variable `dispute_from` (the audits@ address), validated like `sample_audit_from`. If it is the same
  address, the variable can default to it; the domain identity is the one already verified by hand.
- dd-web user policy:
  - `ses:SendEmail` on that domain identity, with the condition `ses:FromAddress = var.dispute_from`. (The SES
    v2 `SendEmail` action covers raw content; the launch test sends through the mailbox simulator to prove
    the policy before any real send.)
  - `s3:PutObject` and `s3:GetObject` on `authorizations/*` (D3a-1) and `disputes/*` (`.eml` sends and
    correspondence evidence, D3a-3 and D3a-4). No DeleteObject.
- Bucket lifecycle: none for these prefixes. They are evidence and are kept with the customer's retention.
- No new IAM for dd-portal in D3a: the portal shows the attachment list but does not stream attachments
  (open decision 4).
- No worker change in any D3a PR.

**Manual AWS setup (not Terraform):** SES production access in us-east-2; SPF, DKIM and DMARC on the domain;
email feedback forwarding left on, so bounces and complaints reach audits@; audits@ is a real mailbox that staff
read.

---

## 7. PR split, dependencies and rollout

The review's split is kept, with one reason-based move: the basis and template change belongs in D3a-1 with the
legal name, because it is what makes the legal name and authorization reach the drafts.

| PR | Contents | Depends on | Rollout |
| --- | --- | --- | --- |
| D3a-1 | Legal name, authorization storage and upload, approvers, carrier representation records, staff pages for them, basis `representation`, template `dispute-email-v2` | E3a merged (`customer_may_dispute`) | `terraform apply` (S3 prefix), apply migration, merge, `pnpm disputes reconcile` |
| D3a-2 | Recipient selection, packages, material projection, lapses, portal approval and withdrawal pages | D3a-1 | Apply migration, merge |
| D3a-3 | Gate, SES send path, attempts, settle uncertain, per-finding history through the new writer, closing `disputeFromSendGate` and `record_finding_send_delivery`, authorization hold | D3a-2 | `terraform apply` (SES, `disputes/*`), apply migration, merge |
| D3a-4 | Correspondence and next-action recording, bounce handling, follow-up list, ledger form hint | D3a-3 | Apply migration, merge |

No PR changes the worker, so step 1 (stop the worker) and step 4 (deploy it) are not needed. Old and new code
in the rollout window:

- D3a-1: old app on the new schema still writes v1 drafts, whose basis lacks `representation`, so they read as
  stale under the new app until reconcile; nothing can send yet. New app before the migration: the
  authorization pages fail; drafts still generate.
- D3a-2: old app ignores the new tables. Contact writes from the old app use the replaced functions, so lapses
  are still written.
- D3a-3: from the migration on, the old app's "Mark sent" fails (revoked), which is the intent. Nothing else in
  the old app sends. The new app before the migration cannot send (functions missing) and says so.
- D3a-4: additive.

Sizes, roughly: D3a-1 ~2,000 lines, D3a-2 ~2,800, D3a-3 ~2,500, D3a-4 ~1,200 (about half tests in each).
Never merged by Claude; each waits for both reviews.

---

## 8. Tests for each PR

All database tests run against Postgres in CI (local runs as in the project's local DB test notes).

**D3a-1**

- Legal name and authorization rows are append-only for `dd_app` (UPDATE and DELETE refused), and only the
  writers insert.
- `customer_authorization_state` for each state, on boundary dates in New York time, including revocation the
  same day and a superseding authorization with narrower `covers`.
- Recording an authorization refuses a hash that does not match the stored object.
- v2 template: body uses the legal name; no legal name gives the display name and `facts.legal_name = null`;
  every banned-phrase and placeholder test runs on v2; v1 drafts read `template_changed`.
- Basis: a new legal name or authorization changes the basis hash; existing D1/E7 draft rows are byte-identical
  after the migration (history untouched).
- Approver add and remove; a portal user of another customer cannot be added.

**D3a-2**

- `dispute_version_material` gives the same hash for two versions that differ only by run id and eligibility
  revision, and a different hash for each material field (one test per field in the review's list).
- An unrelated invoice's review makes the package `waiting_for_checks`, not `lapsed`; after a published run
  with the same material it is `approved` again; with different material it is `lapsed`, and stays lapsed when
  the inputs later match again.
- `prepare_dispute_package` refuses a draft with a `validated` finding, a stale draft, no authorization, no
  legal name, `needs_info` amount, a `missing` recipient, a `carrier_portal` channel, a `confirm` recipient
  without a selection.
- Recipient selection refuses a non-candidate, a retired contact, a charge-type mismatch with any reason text,
  and a directory contact when the invoice names its own address.
- `dispute_recipient_state` equals `recipientState()` on every E7 fixture.
- Retiring or replacing a selected contact lapses the selection and the package in the same transaction.
- Portal: approval by a non-approver, by another customer's user, or with a stale `material_sha256` is refused;
  withdrawal before approval, after approval, and recorded by staff with a reference; staff cannot record an
  approval.

**D3a-3**

- Gate: one test per row of the table in 3.6, each with only that condition failing.
- Two concurrent `begin_dispute_send` calls: exactly one succeeds (two connections, real locks).
- Withdrawal racing `begin_dispute_send`: either the send is refused or the withdrawal is marked
  `after_send_started`, never both missing.
- SES client is built with `maxAttempts: 1`; a fake client that fails once is called exactly once.
- Outcome mapping: accepted → `submitted`; each listed rejection → `failed`; timeout, network error, 5xx,
  throttling → `outcome_unknown`; crash after `begin_dispute_send` (no result call) → shown as uncertain after
  5 minutes; no new attempt possible until settled.
- Result recording is idempotent; settling `submitted` writes `Submission`, `FindingSubmission`,
  `FindingDelivery` and `disputed` once; settling `not_sent` allows exactly one new attempt.
- `finding_status_guard` refuses approve, drop and reauthorize during a live attempt.
- `dd_app` cannot execute `record_finding_send_delivery` or `record_finding_send`; the "Mark sent" action is
  gone (a test on the actions module).
- MIME: deterministic for a package and attempt id; BCC and Reply-To set; attachment hash mismatch stops before
  any database write; the package's "The authorization is attached" email always has an `authorization`
  attachment.
- Portal money statuses show "Disputed" after a D3 send (existing portal tests with a D3 fixture).
- Authorization expiry and revocation put the communication on hold and refuse the send; recording a reply
  still works.

**D3a-4**

- Correspondence rows are append-only; evidence hash checked.
- A bounce makes the package's recipient not current.
- Accept and reject through `record_finding_reply` with the correspondence reference, capped as today.
- Recording works after withdrawal and during a hold.
- Overdue follow-up list shows only communications with a past `follow_up_on`.

---

## 9. Open decisions

1. **Customer notification emails by stage.** Proposal: email the customer's approvers when a package is ready
   for approval, when it is sent, and when a carrier reply is recorded. Not on lapse, hold or bounce in D3a
   (staff contact them). Each email is a short notice with a portal link, no dispute content.
2. **Carrier authorization emails.** Each carrier must accept Tidemark as the customer's representative before
   the first send to it (`CarrierRepresentation`). Who sends the request (staff by hand from audits@ is the
   proposal), and what we do when a carrier ignores it.
3. **Late disputes.** A confirmed missed deadline blocks sending in D3a. Should a late dispute ever be sent (for
   example under the FMC rule's own timing), and with what approval?
4. **Attachments in the portal.** D3a lists attachment names and sizes. Letting approvers open them needs a
   portal read of `documents/*` and `authorizations/*`, gated by a database function like `portal_report`.
5. **Telling the carrier about a withdrawal after sending.** Staff by hand for now, or a D3b template.
6. **Sender address.** Reuse the audits@ address and its domain identity for disputes, or a separate address
   (for example disputes@). One address keeps replies and bounces in one inbox.
7. **Approval expiry.** Should an approved, unsent package lapse after a fixed time (for example 30 days) even
   if nothing material changed?
8. **Who presses Send.** D3a has staff press Send after approval. "Send unless stopped" stays deferred.

---

## 10. Checklist before the first live carrier submission

Code and database (owner applies and merges):

- [ ] E3a (PR 122) merged, migration applied
- [ ] D3a-1 to D3a-4 merged after both reviews, migrations applied in order, `pnpm disputes reconcile` run
- [ ] Terraform applied: `dispute_from`, dd-web SES and S3 prefixes

AWS and mail (by hand):

- [ ] SES production access in us-east-2 (out of the sandbox)
- [ ] SPF, DKIM and DMARC pass for the sending domain (check a received message's headers)
- [ ] Email feedback forwarding on; a send to `bounce@simulator.amazonses.com` produces a bounce notice in the
      audits@ inbox
- [ ] A send to `success@simulator.amazonses.com` succeeds with dd-web's production key (proves the IAM policy)
- [ ] The BCC copy of a test send arrives in audits@ with the expected Message-ID
- [ ] audits@ is a mailbox someone reads every working day

Customer (per customer):

- [ ] Verified legal name and aliases recorded, with source
- [ ] Signed standing authorization stored (PDF, hash), scope covers the carrier, dates current
- [ ] Settings `authorization.covers` agrees with the stored authorization
- [ ] At least one named approver with portal access
- [ ] Carrier in `billing_parties.pursue`

Carrier (per carrier):

- [ ] Carrier has accepted Tidemark as the customer's representative, recorded with evidence
- [ ] Verified dispute contact on file for the charge type, or the invoice names its own
- [ ] Submission channel is email (portal-only carriers wait for D3b)

First dispute:

- [ ] Every finding approved and current; draft current on the newest template
- [ ] Deadline decision recorded and not missed
- [ ] Package prepared; customer approved it in the portal
- [ ] Dry run on a staging copy: full path to the SES mailbox simulator, then "Confirm it was sent" and
      "Confirm it was not sent" each exercised once
- [ ] Owner reads the exact email and attachments on the package page before pressing Send
