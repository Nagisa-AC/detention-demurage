# D1: dispute email drafts

Tidemark writes a factual dispute email draft for each carrier invoice with eligible findings. D1 only stores and
shows the draft to staff. Nothing is sent, approved or shown to customers in D1.

## The three PRs and their order

D1 ships as three stacked PRs. Review and merge them in this order. Each one is safe to deploy without the next.

1. **D1a: data layer and contacts.** Migrations `20261216120000_dispute_drafts` and
   `20261216130000_dispute_drafts_round1` (review fixes), the eligibility, freshness and store functions, and the
   staff Dispute contacts page. Nothing calls the store function yet, so no draft exists
   after D1a. Depends on nothing.
2. **D1b: templates and generation.** The deterministic templates (one per rule version and branch), the
   generator that runs after a publish, the retry and the reconcile command. Depends on D1a's migration being
   applied. No migration of its own is planned.
3. **D1c: staff preview.** The read-only draft preview at desktop and 390px. Depends on D1b.

## Rollout for D1a

1. Apply migration `20261216120000_dispute_drafts`, then `20261216130000_dispute_drafts_round1`. The owner
   applies them by hand.
2. Merge. Vercel deploys dd-web.

No worker change and no worker stop. The migration only adds objects, so the old app runs on the new schema
unchanged. The new app before the migration shows an error on the Dispute contacts page only.

Rollback: revert the merge. The tables can stay; nothing else reads them. Contacts recorded in the meantime are
kept.

## Rules the database enforces

- A version is immutable. Its findings, evidence and attachments are written in the same transaction, and nothing
  can be added later.
- `dispute_draft_basis` is the one eligibility and freshness rule. It names the exact rules run and finding ids, so
  every published run needs a new version, and an old version never becomes current again.
- The store function refuses a draft whose findings differ from the current basis, and derives every amount itself.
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

D1b must add tests that run real `counted()` output through the store function, including overlapping findings
and the mixed R1 and R3 case.

## Contact on the invoice

`dispute_contact_resolution` reports what the reviewed invoice gives, as `invoice_contact`:

| Value | Meaning | Recipient |
| --- | --- | --- |
| `none` | No reviewed dispute contact on the invoice. | One all-invoices directory contact, if there is exactly one. |
| `no_email` | Reviewed text with no address in it, such as a phone number. | Same as `none`. |
| `one_email` | Exactly one whole address. | That address. A differing directory contact becomes a note. |
| `ambiguous` | More than one address. | None. |
| `unsupported` | Something that looks like an address but is not a whole one. | None. |

For `ambiguous` and `unsupported` nothing is selected, not even a directory contact. The invoice addresses and the
directory rows stay as candidates with `needs_confirmation`, for a person to confirm in a later step. An address is
only ever read as a whole token; nothing is cut out of a longer or malformed string.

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
