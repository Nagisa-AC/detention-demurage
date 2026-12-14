# D1: dispute email drafts

Tidemark writes a factual dispute email draft for each carrier invoice with eligible findings. D1 only stores and
shows the draft to staff. Nothing is sent, approved or shown to customers in D1.

## The three PRs and their order

D1 ships as three stacked PRs. Review and merge them in this order. Each one is safe to deploy without the next.

1. **D1a: data layer and contacts.** Migration `20261216120000_dispute_drafts`, the eligibility, freshness and
   store functions, and the staff Dispute contacts page. Nothing calls the store function yet, so no draft exists
   after D1a. Depends on nothing.
2. **D1b: templates and generation.** The deterministic templates (one per rule version and branch), the
   generator that runs after a publish, the retry and the reconcile command. Depends on D1a's migration being
   applied. No migration of its own is planned.
3. **D1c: staff preview.** The read-only draft preview at desktop and 390px. Depends on D1b.

## Rollout for D1a

1. Apply migration `20261216120000_dispute_drafts`. The owner applies it by hand.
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

## Known limitation

Run freshness is customer-wide. Any approval or review change for a customer makes every draft for that customer
stale until the next published run, even when the change was on an unrelated invoice. D3 has to handle this before
customers see drafts.
