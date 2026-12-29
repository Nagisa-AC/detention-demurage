# D1: dispute email drafts

Tidemark writes a factual dispute email draft for each carrier invoice with eligible findings. D1 only stores and
shows the draft to staff. Nothing is sent, approved or shown to customers in D1.

## The three PRs and their order

D1 ships as three stacked PRs. Review and merge them in this order. Each one is safe to deploy without the next.

1. **D1a: data layer and contacts.** One migration, `20261216120000_dispute_drafts` (the review fixes are folded
   into it), the eligibility, freshness and store functions, and the staff Dispute contacts page. Nothing calls the store function yet, so no draft exists
   after D1a. Depends on nothing.
2. **D1b: templates and generation.** The deterministic templates (one per rule version and branch), the
   generator that runs after a publish, the retry and the reconcile command. Depends on D1a's migration being
   applied. No migration of its own. See "D1b: generation" below.
3. **D1c: staff preview.** The read-only draft preview at desktop and 390px. Depends on D1b.

## Rollout for D1a

1. Apply migration `20261216120000_dispute_drafts`. It is the only migration in D1a. The owner applies it by
   hand. Its file was rewritten during review, so it must not have been applied anywhere before this step, in any
   earlier form. If it was, Prisma refuses it with a checksum error; stop and report that, do not force it.
2. Merge. Vercel deploys dd-web.

No worker change and no worker stop. The migration only adds objects, so the old app runs on the new schema
unchanged. The new app before the migration shows an error on the Dispute contacts page only.

Rollback: revert the merge. The tables can stay; nothing else reads them. Contacts recorded in the meantime are
kept.

## D1b: generation

**Where the code is.** The templates and the fact readers are in `packages/dd-core/src/disputes`
(`templates.ts`, `draft.ts`). The generator is `apps/dd-web/src/dispute-drafts.ts`. dd-core builds the text and
calls `counted()` for money; the generator reads the rows and hands the result to
`store_dispute_draft_version()`. Nothing else writes a draft.

**When a draft is written.** After the response of three staff actions (Next's `after()`), never inside their
transaction:

- Publish to customer: every invoice of the customer whose draft is missing, out of date or failed, one batch.
- A finding is validated, approved, sent, authorized again, set back or dropped: that finding's invoice.
- A dispute contact is saved or retired: as for publish.

A failed draft never undoes the action. The failure is recorded on the invoice (`DisputeDraftEvent`, outcome
`failed`) and shown on the customer's **Dispute drafts** page (`/customers/<id>/dispute-drafts`), where staff
can ask again. That page lists invoices whose draft is missing, out of date, waiting for checks or failed. It
only reads. Each invoice on it links to the draft's preview (D1c, below).

**One invoice at a time.** The basis and the reviewed rows are read in one read-only snapshot. The store
function re-derives the basis under its locks; if it moved, the invoice is read and built once more, and a
second miss is recorded as `inputs_changed`. An error on one invoice does not stop the others. One call works
on at most 25 invoices.

**Failure reasons.** `facts_unavailable` (a fact the email would state could not be confirmed from reviewed
data, so nothing was written), `unknown_rule_version`, `inputs_changed`, `store_refused` (the database refused
the draft; its message is the detail), `generation_error`. An automatic run that fails the same way on the same
inputs adds no second row; a staff retry always adds one.

**Reconcile: a deploy step.**

```sh
pnpm disputes reconcile --dry-run            # how many invoices need a draft written or updated
pnpm disputes reconcile                      # write them, in batches of 25
pnpm disputes reconcile --customer <config id>
```

It needs `DATABASE_URL` for dd_app, like `pnpm allocate`. Each invoice is tried once per run. A second run
with nothing changed writes nothing. Run it:

1. after the first D1b deploy, to write drafts for results that were already published, and
2. after every deploy that adds a template version, to rewrite the drafts the new app already shows as out of
   date.

It exits 1 and lists the invoices when any draft failed.

## Rollout for D1b

No migration and no worker change. Merge, let Vercel deploy dd-web, then run `pnpm disputes reconcile`.
D1a's migration `20261216120000_dispute_drafts` must already be applied; without it the Dispute drafts page
shows an error and the hooks fail quietly (the staff actions themselves are unaffected).

Rollback: revert the merge. Stored drafts stay as immutable history and nothing reads them.

**Template versions across deploys.** `DISPUTE_TEMPLATE_VERSIONS` in dd-core lists every version, oldest
first; the last is the one the build writes. A build never writes for an invoice whose latest draft has a
version outside its list (a newer build wrote it), and shows that draft as "Written by a newer version".

**The deploy race, and why there is no migration for it.** The check above runs when the generator reads, not
inside the store function. While old and new instances run side by side, an old instance that read before a new
instance stored can still write its older version on top of the newer one. This heals itself: the new app
shows that draft as out of date (`template_changed`) at once, never as current, and the next trigger for the
invoice or the next `pnpm disputes reconcile` writes the newer version again. Reconcile after a template deploy
is therefore part of the rollout, not optional.

## Who the email is from

Tidemark writes as the importer's authorized representative, never as the importer. After the greeting, every
draft carries one fixed line:

> Tidemark writes on behalf of {{customer}}, the billed party for this invoice, who has authorized us to handle
> this review. The authorization is attached.

`{{customer}}` is the customer's name on the customer record (`Customer.display_name`; the record has no
separate legal-name field today). If it is blank the draft fails with `facts_unavailable` and nothing is
written. The element phrase for `billed_party_basis` says "the billed party", which that line has just
defined, so the phrase table holds no customer data.

**The authorization is required, not recorded as present.** The wording says an authorization exists and is
attached. D1 checks neither, so each draft stores only a marker in its facts:
`facts.authorization = { required_before_submission: true, document: null }`. Nothing represents a missing
document as an attachment: `DisputeDraftAttachment` holds an invoice's own stored document only (roles
`invoice` and `related_invoice`), and the store function refuses an `authorization` entry (a test shows the
refusal). There is no schema change for this in D1.

### What D3 must verify before any draft becomes sendable

The fixed wording asserts each of these. Internal drafts may be generated before they exist; no draft can
become sendable until all of them are met.

1. **A valid signed standing authorization exists for this customer**: stored, scoped, and not revoked. This
   is separate from approval of the individual dispute, which never stands in for it.
2. **The invoice is actually billed to this customer.** The email calls the customer "the billed party for
   this invoice".
3. **The authorization document is actually attached** whenever the wording says it is.
4. **The customer's legal name is verified.** Today the name comes from `Customer.display_name`, which is not
   a verified legal name.
5. **Template downgrade protection at the database level.** Today it is checked by the generator only (see
   "The deploy race" above).

Legal name and authorization storage come with onboarding.

**Example: one R3 finding, day 1 counting.**

```text
Subject: Invoice EXL-1: request for review

Hello,

Tidemark writes on behalf of Harbor Home Goods, the billed party for this invoice, who has authorized us to handle this review. The authorization is attached.

We are writing about invoice EXL-1 dated April 20, 2026, for demurrage, container TGHU8123456. The invoice total is USD 1,800.00.

We reviewed the invoice and ask you to look at the following item.

1. Free time under the contract terms
Service contract SC-2291, section 4.2, provides 7 free days of demurrage. The invoice charges demurrage for container TGHU8123456 for 12 days, March 3 through March 14, 2026, for USD 1,800.00. Counting March 3, 2026, the container availability date, as the first day of free time, 5 of those days are chargeable under the contract terms, for USD 750.00. Please review this difference.

We request a review and adjustment of USD 1,050.00 on this invoice. Please send a corrected invoice or a credit note, or let us know if you need more information.

Thank you,
```

## Rules the database enforces

- A version is immutable. Its findings, evidence and attachments are written in the same transaction, and nothing
  can be added later.
- `dispute_draft_basis` is the one eligibility and freshness rule. It names the exact rules run and finding ids, so
  every published run needs a new version, and an old version never becomes current again.
- The store function refuses a draft whose findings differ from the current basis. It copies each finding's
  original amount from the finding row, so the caller cannot set one. It does not compute the two aggregate
  amounts (original total, requested amount): the caller sends them and the function checks them (next section).
- A requested amount is set only for R3, R4 and R5 findings, in one currency, under the invoice's valid printed
  total. R1 and R2 keep their original amounts and ask for a review, with no requested dollar amount.
- A contact with a limited scope is a candidate, never the recipient. A missing contact never blocks the body.
- Contacts are kept for ocean carriers and NVOCCs only. The writing function refuses any other biller.

## Money: who computes and who checks

SQL does not compute the draft's aggregate amounts and holds no copy of money-v1. D1b computes the original total
and the requested amount with dd-core `counted()`, the same code the checks and the portal use. The store function
then checks the result against limits:

- never above the run's own figure for the invoice;
- never above the valid printed total;
- the requested amount never above the sum of the invoice's R3, R4 and R5 findings. With R1 at 1,000.00 and R3 at
  100.00 on one invoice, a requested amount of 900.00 is refused and 100.00 is accepted.

The printed total is read only from `ElementValue.value`, the canonical amount the review layer stores
(`parseMoney(text).toFixed(2)`; every review write is checked by `element_value_clean`). The printed text, such as
"$1,175.00" or "USD 1,175", is never parsed in SQL. The database does not itself guarantee that an approved
invoice's present total has a canonical value (the extraction store accepts what the worker sends), so a total
without one counts as no valid printed total, and no amount is established.

When no dollars are requested for R3, R4 or R5 findings, the draft is still stored, with the requested amount
empty and one of these reasons. Asking for no dollars is always inside money-v1, so it is never refused for being
too low; only the reason is checked against what the database can see.

| Reason | Meaning | Database check |
| --- | --- | --- |
| `printed_total_not_valid` | The invoice has no valid printed total. | Required when there is none, refused when there is one. |
| `calculated_amount_zero` | `counted()` came to 0.00: findings of 0.00, or lines with no valid printed amount. | Needs the run's figure for the invoice. |
| `calculated_amount_unknown` | The amount could not be calculated. | Printed total must be valid. |

The database cannot tell zero from unknown when the findings carry dollars, because it does not run `counted()`.
D1b chooses between them from the `counted()` result and must test that choice.

## What D1b must keep

D1b's tests for these are in `apps/dd-web/src/db/dispute-generation.test.ts` (the real checks, then the
generator, then the store function) and `packages/dd-core/src/disputes/draft.test.ts`.

- Real `counted()` output run through the store function in tests, including overlapping findings, the mixed R1
  and R3 case, and the zero and unknown cases above.
- Template downgrade prevention: an app with an older template version never writes over, or shows as current, a
  draft from a newer one.
- A regeneration that fails after a template change stays visible to staff as failed. It is never shown as the
  old draft being current.
- `{{name}}` placeholders only, and one template-version constant.

## Contact on the invoice

`dispute_contact_resolution` reports what the reviewed invoice gives, as `invoice_contact`:

| Value | Meaning | Recipient |
| --- | --- | --- |
| `none` | No reviewed dispute contact on the invoice. | One all-invoices directory contact, if there is exactly one. |
| `phone_only` | Reviewed text that is only a telephone number. | Same as `none`. |
| `instructions` | Reviewed text with no address that is more than a telephone number, such as "Submit through the carrier portal only", a postal address or a name. | None. The text is kept as `invoice_instructions`. |
| `one_email` | Exactly one whole address. | That address. A differing directory contact becomes a note. |
| `ambiguous` | More than one address. | None. |
| `unsupported` | Something that looks like an address but is not a whole one. | None. |

For `instructions`, `ambiguous` and `unsupported` nothing is selected, not even a directory contact. The invoice
text and the directory rows stay as candidates with `needs_confirmation`, for a person to confirm in a later step.
The instructions are not interpreted: there is no reading of what they mean, only "a phone number and nothing
else" or "anything else". So a directory email can never silently override "portal only" on the invoice. The cost
is that a harmless line such as a department name also waits for confirmation.

An address is only ever read as a whole token; nothing is cut out of a longer or malformed string. An apostrophe
is part of an address (`o'brien@line.com` is read whole) and is never a place to cut.

## Contacts by charge type and office (E7)

Migration `20261217130000_dispute_contact_routing`. A directory contact can be limited to one charge type
(`charge_type`: demurrage, detention or both) and to one office or desk (`office`, free text; null means any
office). Rows from before E7 are both / any office. The invoice's own contact still comes first, exactly as in
the table above; the directory decides only for `none` and `phone_only`.

Among the carrier's current all-invoices contacts:

- **Charge type.** The invoice's charge types are the `charge` of its active charge lines (`retired = false`,
  this customer only). They are known only when there is at least one such line and every one has a reviewed
  charge field (`line_field_ready`). A `both` contact always fits. A demurrage or detention contact fits only when
  the types are known and are exactly that one type.
- **Office.** No reviewed invoice data names a carrier office or desk (`port_of_discharge` is a port), so a
  contact with an office is never matched. When its charge type fits, it stays open.
- **Most specific wins.** Of the fitting contacts with no office, a charge-specific one beats a `both` one.
  The winners are used only when they share one destination and no open contact has a different destination.
  Open means: an office contact whose charge type fits, or a charge-specific contact on an invoice with both
  charge types or with no known types.
- **Otherwise nothing is picked.** `needs_confirmation` is true, the candidates stay listed, and
  `routing.reason` says why: `tie`, `office_unresolved`, `charge_types_mixed`, `charge_types_unknown`. With
  `no_match` no contact on file fits and none could.

So a carrier with separate demurrage and detention addresses gets the right one on a single-type invoice, and a
person's choice on an invoice with both, even if a general address is also on file. A general address is used
on a mixed invoice only when it is the only destination that could apply.

The `routing` object, the candidates' `charge_type` and `office` keys and the `routing_*` notes are written only
when a current contact of the carrier carries a limit. Without one the contact JSON is byte-for-byte D1a's, so
the basis hash of every existing draft is unchanged (a test compares against D1a's own function). Changing or
retiring a limited contact changes the contact JSON, so the draft goes out of date with `contact_changed` and
is written again by the contact hook, as before.

**Where staff act on an open recipient.** Nowhere yet. Choosing a recipient belongs to D3, with sending. Until
then staff can only change the directory so that one contact fits.

**How staff see it.** `recipientState()` in `apps/dd-web/src/contact-routing.ts` reads the stored contact JSON
and never changes it, so no basis hash moves. A current draft whose stored contact has no recipient is one of:

- **Recipient to confirm**: the invoice names several addresses, an unreadable one or instructions with no
  address (this reason is shown first, whatever the directory holds); or routing is open (`tie`,
  `office_unresolved`, `charge_types_mixed`, `charge_types_unknown`); or unlimited contacts disagree (the
  `conflicting` note, which carries no `needs_confirmation` flag in the JSON); or the only contact on file is
  for some invoices.
- **Missing recipient**: no contact on file (`no_contact`), or none that fits the charges (`no_match`).

Both are listed on the Dispute drafts page with the reason and the contacts on file, and only for drafts that
are current. An out-of-date, failed or withdrawn draft is listed as that, never as a recipient to confirm. A
current draft with no recipient reads "Email ready", not "Draft ready", in the list and on the preview.

**Rollout.** Apply the migration, then merge. No worker change. The old app on the new schema works: its
11-argument `record_carrier_dispute_contact` stays and carries a replaced row's limits over. The new app before
the migration shows an error on the Dispute contacts page and its contact form fails; drafts are unaffected.
Rollback: revert the merge. The columns can stay; contacts given limits in the meantime keep them and still
resolve by them, since the function stays too.

## Template freshness

`dispute_draft_status(customer, invoice, template_version)` takes the template version the calling app writes
with. D1b keeps it as one constant beside the templates. A stored version is current only when both its basis and
its template match. When a corrected template is deployed, every older draft reads as stale (`template_changed`)
from the first request served by the new app, before anything is regenerated. There is no form of the function
without the template version.

A template fix therefore always needs a new template version string. D1b must test that changing any template
text without changing the version fails a test.

## Draft text

Brackets, braces and angle brackets are allowed in a subject and body, because reviewed identifiers and later
customer wording can hold them. Unresolved placeholders are refused: `{{`, `}}`, `${`, `<%`, `%>` and
`[object `. D1b's templates must use `{{name}}` and no other placeholder form, so a leftover is always caught.
A subject holds no line feed and no carriage return.

## Known limitation

Run freshness is customer-wide. Any approval or review change for a customer makes every draft for that customer
stale until the next published run, even when the change was on an unrelated invoice. D3 has to handle this before
customers see drafts.

## D1c: staff preview

**Where it is.** `/customers/<id>/dispute-drafts/<invoice id>`, titled "Dispute email". Every finding page
links to it ("Dispute email", beside "Open invoice"), and so does every invoice on the Dispute drafts page,
which now also lists ready drafts. Staff only: it sits under the signed-in staff app like the other customer
pages. The portal has no route to it.

**It only reads, from one snapshot.** The page runs SELECTs and nothing else
(`apps/dd-web/src/dispute-draft-preview.ts`), all inside one `REPEATABLE READ READ ONLY` transaction, so the
status, the version, its findings and the left-out findings describe the same moment even when a contact or a
finding changes while the page loads, and the database itself refuses a write from this path. Opening
or refreshing it never writes a draft or an event. It has no form and no button. Staff cannot edit, approve or
send from it. To write a draft again, staff use the Dispute drafts page.

**What is stored and what is live.** The email, recipient, findings, amounts, evidence, attachments and
deadline are the stored version's own rows, exactly as written, not the invoice or contact as they are now.
Only the status is live: it is `dispute_draft_status()` with the template in use, through the same
`draftStates` and `draftRow` the Dispute drafts list uses. A draft whose inputs moved shows as out of date at
once, with the last written version kept below it and marked not current.

**What it shows.** Status; version and when it was written; subject and the whole email; submission method,
recipient, where the contact came from and any uncertainty (several addresses, instructions only, contacts on
file that disagree or have a limited scope); each finding with its own amount; the requested adjustment and
the original calculated total, kept apart and never added up from the findings; evidence under each finding;
suggested attachments, with the authorization shown as required and not stored; the deadline as the invoice
states it, or unknown or conflicting; findings the latest checks leave out and why (these are from the latest
checks, not necessarily the draft shown); and the history: every version with why it
was written and what replaced it, withdrawals and failed attempts.

**Evidence is a reference.** Evidence lines identify the records used when the draft was written. Linked
records and the invoice identifiers shown beside them may reflect later changes; the page says so.

**Not in D1c.** Earlier versions are listed with their reasons; only the latest version's full text is shown.

## Rollout for D1c

No migration and no worker change. Merge only. It needs D1a's migration, like D1b.
