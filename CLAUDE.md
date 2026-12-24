# Working on Tidemark

Tidemark (repo: detention-demurage) audits demurrage and detention invoices for U.S. importers and helps recover overcharges. A wrong number here ends up in a dispute with a carrier, so correctness beats speed.

## Hard rules

- **Never merge.** Only the owner merges. Push the branch, open the PR, report, and wait for review.
- **Never apply migrations or Terraform.** No `prisma migrate deploy`, no `terraform apply`, nothing against Neon or AWS. The owner applies them by hand. You may write migration files and Terraform code.
- **Never read, print, or commit secrets:** database URLs, API keys, `.env` files, AWS credentials. Don't ask for them.
- **Plan before code when asked.** Many tasks start with "Plan first, no code yet." Then write the plan only, and wait for approval.
- **Stay in scope.** If you find a defect outside the task, list it in the PR description. Don't fix it.
- **Never weaken a test to make it pass.** If a test was wrong, say so and explain the change in the PR description.

## How work is reviewed

Every PR gets two independent reviews (Claude and ChatGPT) before the owner merges. Reviewers read the diff and trace callers and consumers, so:

- In the PR description, say what changed, what didn't, every test whose behavior changed and why, and the exact rollout steps if there's a migration or worker change.
- Don't claim something works end to end unless a test shows it. Reviewers have caught "the review commands call the new functions" when they didn't.
- When a change adds a guarantee, check every reader of that data, not just the function you changed.

## Commands

Node 24 and pnpm 10.

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm evals
pnpm worker:bundle   # worker bundle check
```

Run lint, typecheck, and tests before pushing. If something can't run locally (for example the Terraform plan tests, or database tests that need CI's Postgres), say so in the report and let CI cover it.

## Layout

- `apps/dd-web`: the staff app (Next.js on Vercel). Prisma schema and migrations in `apps/dd-web/prisma`.
- `apps/dd-portal`: the customer portal (Next.js on Vercel).
- `apps/dd-worker`: the extraction and report worker (EC2, deployed by hand).
- `apps/dd-cli`: the command-line review tool.
- `packages/dd-core`: rules engine, review model, money policy.
- `packages/extract`: the model call that reads invoice pages.
- `packages/portal`: portal data access.
- `packages/ui`: the design kit.
- `design/tidemark`: the visual source of truth (Nov 28 designs). Read `design/tidemark/README.md` for tokens.
- `docs/`: plans, for example `docs/h2b-plan.md`.

## Rollout order (anything with a migration)

The owner rolls out in this order, so write migrations and code that survive it:

1. Stop the worker (if the worker changes).
2. Apply the migration.
3. Merge (Vercel deploys the web apps).
4. Deploy the worker.

Old code may run briefly against the new schema, and the reverse. Say in the PR what breaks in that window.

## Standing decisions

- **Money:** `money_policy: "money-v2"`. Each wrongly charged day counts once. No amount may exceed its printed line or the invoice's valid printed total. Uncertain amounts are `needs_info` and never counted. No valid printed total means no money. An amount that can't be proven holds the invoice; the database refuses its draft, package and send.
- **Review:** reviewed rows are written only through the controlled database functions (`store_extraction`, `record_element_state`, `apply_line_edits`). `dd_app` cannot write those tables directly.
- **Approval is frozen** until H2c. `approvalPaused()` is true in production. The test switch lives only in `dd-core/testing`. `approve_invoice` starts with a `RAISE`.
- **An invoice is approved** only when `approved_revision` equals `review_revision` and a `review-v1` approval event exists. Use `invoice_is_approved()`. Don't write your own check.
- **Freshness:** send, acceptance, report export, and publish use the latest finished rules run only, never an older one, and refuse if it's stale.
- **SQL:** at an approval or money boundary, use `IS NOT TRUE`, never `IF NOT`. NULL must fail closed.
- **Design kit:** every color comes from `packages/ui/src/tokens.ts`. Text pairs must clear 4.5:1 contrast. Control borders must clear 3:1.

## Style

- TypeScript strict. `decimal.js` for money, never floats.
- Keep changes as small as the task allows. No new abstractions without a reason in the PR.
- User-facing messages are short, plain sentences.
