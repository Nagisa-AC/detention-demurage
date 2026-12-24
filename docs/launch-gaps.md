# Launch gaps: design vs. `main`

Compared on 2026-12-03 against `main` at `631162a` (includes #81 to #84; the approval freeze is lifted).

Design source: `design/tidemark/Tidemark - Every Screen (Nov 28).pdf` (screen index and tags) and `design/tidemark/screens/*.html` (details). Code: `apps/dd-web`, `apps/dd-portal`, `apps/dd-worker`, `apps/dd-cli`, `packages/*`.

This document changes no code.

## Launch definition

First paying customer means customer-facing delivery: the portal with Reports, the portal and report PDF in the Tidemark design, and the review screen reskinned. Staff send disputes by hand and record it in the app.

Every "Needed" and "Can follow" below is judged against this definition.

## How to read this

**The 44 Launch screens.** The PDF index tags 39 entries Launch. One of them, "Audit report · All pages" (32), is six report pages (`renders/R0.jpg` to `R5.jpg`). Counting those pages one by one gives the 44. Each page has its own row below (32a to 32f).

**Status**

- **Built**: the code does what the screen does. Only the reskin to the Tidemark design is left.
- **Partly built**: some of it works. The row says what is missing.
- **Missing**: no code in this repository does it.

**Needs**: reskin only, new feature (UI on top of data and functions that exist), or backend and UI (needs new tables, views, database functions, worker or infrastructure work as well).

**Size**: S (under about 300 lines), M (about 300 to 800), L (more than 800, or new infrastructure). These are estimates.

**A note on the reskin.** No product screen uses the design kit (`packages/ui`) yet. The only consumer is the staff `/design` gallery (`apps/dd-web/src/app/(signed-in)/design/page.tsx`). Both apps still use their own `globals.css`, the staff header still says "D&D Recovery" (`apps/dd-web/src/shell.tsx`) and the portal header says "Tidemark Recovery" with Home and Invoices only (`apps/dd-portal/src/shell.tsx`). So every row, including Built ones, still needs the reskin. The reskin is grouped into its own PRs below rather than counted in every row.

**Summary**: 9 Built, 14 Partly built, 21 Missing.

## The 44 Launch screens

### Public site (1 to 9)

There is no public site app in this repository (`apps/` holds only `dd-web`, `dd-portal`, `dd-worker` and `dd-cli`), and no page anywhere has this content. If the site lives somewhere else, such as a site builder, these rows should be re-checked there.

| # | Screen | Design file | Status | Needs | Size | Code |
|---|---|---|---|---|---|---|
| 1 | Home | `S00-home.html` | Missing | New feature (new site app) | M | None |
| 2 | How it works | `S01-how-it-works.html` | Missing | New feature | S | None |
| 3 | What we audit | `S01-what-we-audit.html` | Missing | New feature | S | None |
| 4 | The rules | `S02-the-rules.html` | Missing | New feature. Copy should come from `dd-core` rule sets (`packages/dd-core/src/rules/ruleSet.ts`) so the dates and billers stay true. | S | None |
| 5 | Pricing | `S02-pricing.html` | Missing | New feature. The PDF says check-before-pay pricing is still open. | S | None |
| 6 | Free sample audit | `S03-sample-audit.html` | Missing | Backend and UI: a public upload with no account, storage, retention (the design says files are deleted after 30 days), and abuse limits. Today every upload needs a staff session (`apps/dd-web/src/app/api/uploads/route.ts`). | L | None |
| 7 | Sample audit result | `S04-sample-result.html` | Missing | Backend and UI: a result page or email for a prospect, built from a reviewed sample. | M | None |
| 8 | About | `S05-about.html` | Missing | New feature | S | None |
| 9 | Book a call | `S06-book-a-call.html` | Missing | New feature (a form or a scheduling link) | S | None |

### Onboarding (10 to 13)

| # | Screen | Design file | Status | Needs | Size | Code |
|---|---|---|---|---|---|---|
| 10 | Invite email | `O01-invite-email.html` | Missing | Backend and UI: an invite email with a one-time link that expires in 7 days. Today `dd portal-user add` creates the Cognito user with `MessageAction: "SUPPRESS"`, so no email is sent; the person then signs in with an email code. There is no application-managed outbound email. The only user-facing email is Cognito's managed sign-in code. | M | `apps/dd-cli/src/portal-user.ts`, `portal-user-cognito.ts`, `portal-user-db.ts` |
| 11 | Set up a passkey | `O02-set-up-passkey.html` | Built | Reskin only. The design calls it "Step 1 of 3"; that step count only means something once 12 and 13 exist. | S | `apps/dd-portal/src/app/passkey/` (page, start and finish routes) |
| 12 | Sign the letter of authorization | `O03-sign-authorization.html` | Missing | Backend and UI: LOA text, signer name and title, a signature, a stored signed copy, and writing the authorization into the customer's settings. Today staff type the authorization dates and covered carriers into customer settings by hand. | L | Authorization lives in `packages/dd-core/src/config.ts` (`authorization`), edited in `apps/dd-web/src/app/(signed-in)/customers/settings-form.tsx` |
| 13 | Send us your invoices | `O04-connect-invoices.html` | Missing | Backend and UI: a forwarding inbox per customer (inbound email to S3), customer upload (see 21), a "draft the request to your forwarder" email, and contract upload. None exists. | L | None |

### Customer portal (14 to 25, and 31)

The portal reads four views only: `portal_invoice`, `portal_finding`, `portal_report` and `portal_profile` (`packages/portal/src/query.ts`). Invoice status is one of Received, Being checked or Checked (`apps/dd-portal/src/model.ts`). The portal has three pages: Home, Invoices and Invoice detail.

| # | Screen | Design file | Status | Needs | Size | Code |
|---|---|---|---|---|---|---|
| 14 | Sign in | `portal-signin.html` | Built | Reskin only. Email code and passkey sign-in both work. | S | `apps/dd-portal/src/app/sign-in/` |
| 15 | Overview · first batch | `P02-first-batch.html` | Partly built | Home shows counts of invoices received and being checked. Missing: the five-step progress (received, reading, matching, report, disputes), "168 of 214 confirmed by a reviewer", and carrier, container and billed totals. Needs portal views for read and review progress, carriers and containers. | M | `apps/dd-portal/src/app/(app)/page.tsx`, `views.tsx` (`HomeView`) |
| 16 | Overview | `P01-overview.html` | Partly built | Home shows one "Disputable" total. Missing: the money statuses (identified, validated, approved, under dispute, realized), "Needs your decision", the by-charge-type table with "not audited yet" rows, and Download summary. The portal has no view of `FindingStatus` or `LedgerEntry`, so this needs new portal views. The "Approve" decision in the design leads to Approve disputes (26), which is After attorney. | L | Same as 15 |
| 17 | Containers | `P03-containers.html` | Missing | Backend and UI: a portal view over shipments and trips (`Shipment`, `ContainerTrip`, `ChargeAllocation` exist for staff), with carrier, terminal and trucker totals and "may not owe". | M | None in the portal. Staff side: `apps/dd-web/src/events.ts`, `events-view.tsx` |
| 18 | Container record | `P04-container-record.html` | Missing | Backend and UI: the trip timeline from events, every charge across billers, "what we have", findings with rule version and status. Staff have a trip page with events and evidence; the portal has nothing. Trucker lines need a "not audited yet" label. | L | None in the portal. Staff side: `apps/dd-web/src/app/(signed-in)/customers/[customerId]/trips/[tripId]/page.tsx` |
| 19 | Invoices | `P05-invoices.html` | Partly built | The list, search by invoice number and status filter work. Missing: biller, container, received date, billed amount, PDF link, the biller-type filter, and the design's statuses (Findings, To pay, Passed, Not audited yet, Being read). `portal_invoice` has none of these columns. | M | `apps/dd-portal/src/app/(app)/invoices/page.tsx`, `views.tsx` (`InvoiceListView`) |
| 20 | Invoice detail | `P06-invoice-detail.html` | Partly built | Shows the status timeline and each finding's title and plain text. Missing: the invoice PDF and Download PDF, the values read and confirmed, required items count, the rule version and rule set on each finding, the amount per finding, and Open container. Needs portal views and a customer-scoped PDF route. | M | `apps/dd-portal/src/app/(app)/invoices/[invoiceNumber]/page.tsx`, `views.tsx` (`InvoiceDetailView`) |
| 21 | Upload | `P12-upload.html` | Missing | Backend and UI: customer upload. Staff upload works (`/api/uploads`, `/api/uploads/confirm`, presigned S3), but it needs a staff session. A customer path needs its own auth, limits, customer scoping, and the document-type label. | L | Staff only: `apps/dd-web/src/app/api/uploads/`, `apps/dd-web/src/intake/` |
| 22 | Check before pay | `P07-check-before-pay.html` | Missing | Backend and UI: a weekly list of new bills with pay or dispute recommendations, "Send pay list to AP", a Monday email with a PDF, and "Mark paid". Staff can mark an approved invoice unpaid (`InvoiceUnpaid`), which is the only related piece. | L | Related: `apps/dd-web/src/unpaid.ts`, `apps/dd-web/src/app/(signed-in)/customers/unpaid-action.ts` |
| 23 | Reports | `P11-reports.html` | Partly built | The data function exists: `views.reports()` over `portal_report_rows()`, with the publish and money-v1 checks added in #84. No portal page calls it, and there is no customer download route for the PDF or CSV. Missing: the page, the download route, the status column, and the links to 24, 25 and "most common errors". | M | `packages/portal/src/query.ts` (`reports`); staff download is `apps/dd-web/src/app/api/reports/[customerId]/[exportId]/route.ts` |
| 24 | D&D cost report | `R05-cost-report.html` | Missing | Backend and UI. Most of the drawn figures ("charges avoided", "picked up before last free day", "$500 Watch") come from Protect, which is tagged Later. See the decisions section. | L | None |
| 25 | Carrier scorecard | `R06-scorecard.html` | Missing | Backend and UI. The carrier half (invoices, error rate, overcharged, disputes won) can come from findings and finding status. The terminal half (closures, appointment gaps) needs event data that only Protect collects. | M | None |
| 31 | Account | `P15-account.html` | Missing | Backend and UI. Most rows on the drawn page are Later features (people and roles, companies, accounting sync, plan and billing). A launch version would show the LOA, the forwarding address, passkeys and notification settings. | M | None |

### Audit report (32, six pages)

The worker renders this PDF: a react-pdf front (cover letter, summary, findings in detail), a scope page, and exhibit pages clipped from the stored invoice PDFs with outlines (`apps/dd-worker/src/report/`). Staff export it from the customer page. The report registers Inter and a mono font only (`apps/dd-worker/src/report/fonts.ts`), so Fraunces headings and the drawn numbers are part of its reskin.

| # | Page | Design file | Status | Needs | Size | Code |
|---|---|---|---|---|---|---|
| 32a | Cover letter (page 1) | `renders/R0.jpg` | Built | Reskin only (Fraunces, logo). | S | `apps/dd-worker/src/report/pdf.tsx` (`Front`, first page), `wording.ts` |
| 32b | Summary (page 2) | `renders/R1.jpg` | Partly built | The summary, totals and Next steps exist, but the table is "Findings by invoice". Missing: the "By container" table with free-time and charged day bars, and the free-time day-count note on this page (the code puts that note on the scope page). | M | `pdf.tsx` (`Front`, second page), `model.ts` |
| 32c | Findings in detail (page 3) | `renders/R2.jpg` | Partly built | Finding cards with billed, correct and in dispute exist. Missing: the day strip on each date-based card (free time, days billed twice). | M | `pdf.tsx` (`Front`, third page) |
| 32d | Findings in detail, continued (page 4) | `renders/R3.jpg` | Built | Reskin only. The drawn cards (math, required information missing) have no day strip. | S | Same as 32c |
| 32e | Exhibits (page 5) | `renders/R4.jpg` | Built | Reskin only. Exhibits are clipped from the stored invoice pages with the cited values outlined. | S | `apps/dd-worker/src/report/exhibits.ts`, `assemble.ts` |
| 32f | Exhibits, method and limitations (page 6) | `renders/R5.jpg` | Built | Reskin only. The code's scope page also lists every invoice checked, which the drawing does not show. | S | `pdf.tsx` (`Scope`), `exhibits.ts` |

### Internal tool (46 to 57)

| # | Screen | Design file | Status | Needs | Size | Code |
|---|---|---|---|---|---|---|
| 46 | Sign in | `I01.html` | Built | Reskin only. Password then authenticator code. | S | `apps/dd-web/src/app/sign-in/` |
| 47 | Customers | `I02.html` | Partly built | List, search, sort and the disputable, invoices and authorization columns work. The Recovered and Open cases tiles and the Recovered and Next deadline columns always show a dash. Recovered needs the ledger (gap 1). Open cases are After attorney. | S | `apps/dd-web/src/app/(signed-in)/customers/page.tsx`, `customers-view.tsx` |
| 48 | Add customer and invite | `I12.html` | Partly built | Adding a customer works, with the id check. There is no invite from the staff app; inviting a portal user is the CLI command `dd portal-user add`, and it sends no email (see 10). | M | `customers/add-customer-form.tsx`, `create-customer.ts`, `check-config-id.ts`; `apps/dd-cli/src/portal-user.ts` |
| 49 | Customer settings | `I04.html` | Built | Reskin only. Versions, version history, the form and the YAML editor all work. | S | `customers/[customerId]/settings/page.tsx`, `settings-view.tsx`, `settings-form.tsx`, `save-settings.ts` |
| 50 | Contract terms | `I18-contract-terms.html` | Partly built | Terms are entered inside the settings form and saved as versioned `ContractVersion` and `ContractTerm` rows (also importable with `pnpm contracts`). Missing: a screen of its own with the contract page beside the terms, a page number per term (the code always writes `source_page = null` and `source_section` is a settings path such as `rates.0`), a "needs second look" status (the code always writes `confirmed`), and amendments as named versions. Terms also need a stored contract file, which needs contract upload. | L | `apps/dd-web/src/contracts.ts`, `packages/dd-core/src/contracts.ts` (`termsFromWindow`), `settings-form.tsx`, `apps/dd-web/src/import-contracts-command.ts` |
| 51 | Sample audits | `I16-sample-audits.html` | Missing | Backend and UI, paired with 6 and 7. | M | None |
| 52 | Review queue | `I05.html` | Partly built | Waiting, needs manual entry and approved today all work. Missing: "average review time today", which needs the review timer (53). | S | `apps/dd-web/src/app/(signed-in)/review/page.tsx`, `queue-view.tsx` |
| 53 | Review an invoice | `I06.html` | Partly built | The full review works (elements, lines, pages viewed, carrier, approve). Missing: the review timer "3:42 on this invoice · logged". Nothing records review time today, so it needs storage. | M | `review/[invoiceId]/page.tsx`, `review-screen.tsx`, `review-forms.tsx`, `decision-bar.tsx`, `review/actions.ts` |
| 54 | Manual entry | `I08.html` | Missing | Backend and UI. The queue lists documents with no text layer (`manualEntries` in `apps/dd-web/src/review-view.ts`), but the row has no link and there is no entry screen. Stored invoices are written only by `store_extraction` from the worker, so typing in an invoice needs a controlled database path of its own. | L | Queue tab only: `review/queue-view.tsx` (`ManualTable`) |
| 55 | Container matching | `I15-staff-containers.html` | Partly built | Charge lines are allocated to trips automatically after approval and by `pnpm allocate`. Lines that can't be allocated are counted as "need the matching queue", but there is no queue screen and no way to link or resolve them by hand. The customer page lists trips. | M | `apps/dd-web/src/allocate.ts`, `allocate-command.ts`, `events-view.tsx` (`TripTable`) |
| 56 | Customer findings | `I03.html` | Partly built | Findings table, tabs, filters, sort, day 0 and day 1 counts, export, publish and rerun all work. The Recovered tile always shows a dash (needs gap 1). | S | `customers/[customerId]/page.tsx`, `findings-table.tsx`, `apps/dd-web/src/findings-data.ts` |
| 57 | Finding detail | `I07.html` | Built | Reskin only. The "Updated" note (which dates and billers the rule covers) is met by the rule set label, for example "20-item rules, invoice dated on or after May 28, 2024" (`packages/dd-core/src/rules/ruleSet.ts`). The status panel on this page has the production-test gaps 3, 4, 5 and 6 below. | S | `customers/[customerId]/findings/[findingId]/page.tsx`, `finding-status-forms.tsx`, `finding-status-actions.ts` |

## Gaps found in the production test

| # | Gap | Status | Size | What the code does today |
|---|---|---|---|---|
| 1 | No way to record a refund, credit or prepayment reduction, so a finding can't reach Realized | Partly built (backend only) | M | `recordLedgerEntry` in `apps/dd-web/src/finding-status.ts` writes a `LedgerEntry`, checks the kind, the proof reference, the currency and the agreed-amount cap, moves the finding to `realized` and writes the audit row. Reversals work. It is covered by `db/schema.test.ts` and `approve-command.test.ts`. No page, server action or CLI command calls it. Needs a form on the finding page (kind, amount, currency, proof reference), a list of entries with reversal, and the realized totals on the customer pages (47, 56). |
| 2 | "Send" records a send but delivers nothing to the carrier | Confirmed. Delivery is missing. | S to record delivery, L to write and deliver | **What exists:** `record_finding_send` and `FindingSubmission` record who sent which authorization and when (`disputeFromSendGate` in `finding-status.ts`). The finding page shows the reason, the math, citations and the invoice page. The worker's audit report is written to the customer, not the carrier; its next steps say "We send each dispute to Sample Line's dispute contact with the invoice pages attached." The dispute contact, dispute link and dispute timeframes are read from each invoice as required elements (`packages/dd-core/src/elements.ts`). **What does not exist:** a carrier-facing letter or package (the Dispute package screen 59 is tagged After attorney), any application-managed outbound email (the only user-facing email is Cognito's managed sign-in code), a stored carrier contact, and a record of how, where and when the dispute was delivered. |
| 3 | The Approve finding form doesn't show or let you pick day 0 or day 1 | Confirmed | S | `ApproveFindingForm` sends the convention as a hidden input, taken from the finding row the page opened (`finding-status-forms.tsx`). The form does not say which one. The only way to approve the day 0 version is to tick "Day 0 count" on the customer page before opening the finding (`findings-table.tsx`). The page shows the other count only when the amounts differ. |
| 4 | The reply form clears every field after an error | Confirmed by reading the code; not reproduced here | S | Every field in `finding-status-forms.tsx` is uncontrolled (`defaultValue`) and posted through a React 19 form action (`useActionState`, React `^19.3.1`). React resets an uncontrolled form after the action finishes, whatever it returns, so the error shows above emptied fields. The same pattern is in the approve, re-authorize and drop forms on that page. Seven other staff files use `useActionState` (`firm-form.tsx`, `settings-form.tsx`, `trip-forms.tsx`, `add-customer-form.tsx`, `real-documents-form.tsx`, `export-button.tsx`, `findings-table.tsx`) and should be checked for the same effect. |
| 5 | Amounts must be typed with two decimals; `350` is refused | Confirmed | S | `packages/dd-core/src/finding-status.ts` checks every amount against `^(?:0\|[1-9]\d*)\.\d{2}$` and refuses with "An amount is two decimal places." That covers the agreed amount, and it will cover ledger amounts once gap 1 has a form. Suggested fix: normalize at the form (`350` and `350.5` become `350.00` and `350.50`), keep the strict check in `dd-core`. |
| 6 | The accepted status doesn't show the agreed amount, the reply reference, or who recorded it | Confirmed | S | The data is stored: `FindingStatus.agreed_amount`, `agreed_currency`, `reply_ref` and `reply_submission_id`, and an `AuditEvent` row with the actor for the move to accepted. `readAuthorization` does not return them and `StatusPanel` shows only the status, the authorization and the sends. Needs a read and a few lines on the panel. The same applies to rejected (reply reference and who). |

## Proposed PRs

22 workstreams, 27 PRs where a workstream is split, plus the launch check (LC), which has no code and no PR. Line counts are estimates of added and changed lines, tests included. "First customer" uses the launch definition at the top of this document, with one line of reasoning each. The number in the first column names the workstream; the table is in build order.

| Order | # | Workstream | Covers | Est. lines | First customer? | Why |
|---|---|---|---|---|---|---|
| 1 | 1 | Finding status form fixes | Gaps 3, 4, 5, 6; checks the seven other `useActionState` files for the reset bug | ~400 | Needed | Staff hit these every time they approve or record a reply; each one risks a wrong amount or convention in a dispute. |
| 2 | 2 | Record refunds and credits | Gap 1; Recovered on 47 and 56 | ~700 | Needed | Without it no finding reaches Realized, and the fee is 25% of what is recovered, so there is nothing to bill from. |
| 3 | 3 | Record how a dispute was delivered | Part of gap 2: record channel, recipient and reference on a send, shown on the finding page | ~300 (migration) | Needed | Staff send by hand at launch; the app must hold proof of what went where, for the carrier's reply and any FMC filing. |
| 4 | 4 | Portal reports page and download | 23 (page, customer-scoped PDF and CSV download, status) | ~600 | Needed | The audit report is the product the customer pays for; today only staff can download it. |
| 5 | 5 | Portal reskin | 11, 14, 15, 16, 19, 20 restyled with `packages/ui`, new header and nav (only built routes shown) | ~1,200 | Needed | It is the only part of the product the customer sees, and launch means it is in the Tidemark design. |
| 6 | 6 | Report PDF reskin and by-container page | 32a to 32f | ~1,000 | Needed | The report PDF is what the customer receives and forwards, and launch means it is in the Tidemark design. |
| 7 | 8 | Staff reskin, part 2: the review screen | 52, 53 | ~1,200 | Needed | Launch includes the review screen reskinned; it is where every invoice is confirmed, and it should move on its own. |
| 8 | LC | Launch check (internal end-to-end audit) | Staff run test invoices through every screen, button, status and refusal before launch. The checklist is written separately. | No code | Needed | Launch should not wait on a customer to find what the production test found; every path gets exercised once by staff first. |
| 9 | 7 | Staff reskin, part 1 | 46, 47, 48 (layout only), 49, 56, 57 with the new shell | ~1,400 | Can follow | Internal only; works today. |
| 10 | 9 | Review timer and average review time | 52, 53 (migration, timer start and stop, queue average) | ~500 | Can follow | Useful for pricing and staffing, not for the customer. |
| 11 | 10 | Portal money statuses | 16 (identified to realized, Needs your decision, by charge type), 20 (rule version, amount, PDF), 19 (biller, container, billed, statuses); new portal views | ~1,400 | Can follow, soon after | The customer will ask "how much have I got back", but the report and staff updates can answer that for a first customer. |
| 12 | 11 | Invite from the staff app | 10, 48 (invite button, SES email, one-time link, expiry) | ~800 plus Terraform | Can follow | The CLI plus email-code sign-in already gets a first customer in. |
| 13 | 12 | Manual entry | 54 (entry screen, a controlled database function to store typed values, queue link) | ~1,500 | Unsure | Needed only if the first customer's invoices include scans with no text layer; check their files first. |
| 14 | 13 | Container matching queue | 55 | ~700 | Can follow | Allocation is automatic; the queue only matters once some lines fail to match. |
| 15 | 14 | Contract terms screen | 50 (page per term, needs-second-look status, contract file) | ~1,200 | Can follow | Terms can already be entered in settings and are versioned. |
| 16 | 15 | Portal containers | 17, then 18 as its own PR | ~800 and ~1,400 | Can follow | A nice view of the same findings; not needed to recover money. |
| 17 | 16 | Customer upload | 21 | ~1,200 plus Terraform | Can follow | Staff can upload for a first customer. |
| 18 | 17 | Onboarding: LOA and invoice intake | 12, 13 (LOA e-sign, forwarding inbox, forwarder request), 31 launch subset | Two PRs, ~1,400 each, plus Terraform | Can follow | A first customer can sign the LOA outside the app and send invoices to staff, once the LOA gate is cleared. |
| 19 | 18 | Reports: scorecard and cost report | 25, then 24 | ~800 and ~1,200 | Can follow | Retention features; they need months of data to say anything. |
| 20 | 19 | Check before pay | 22 | Two PRs, ~1,400 each | Can follow | A separate product line with a weekly email and PDF; its pricing is still open. |
| 21 | 20 | Public site | 1 to 5, 8, 9 (new app) | ~1,400 | Can follow | A first customer reached directly doesn't need the site; the second one probably does. |
| 22 | 21 | Free sample audit | 6, 7, 51 | Two PRs, ~1,400 each | Can follow | A sales tool for prospects that can be done by hand from staff upload; its automation is a build decision (see below). |
| 23 | 22 | Dispute letter and automated delivery | Rest of gap 2 (carrier-facing letter or package, sent from the app) | ~1,500 | Can follow | Staff send by hand and record it under workstream 3 until this is decided and built. |

Workstreams 1 to 4 are independent, but 2 should land before 3 because both touch the finding status panel. 5 should follow 4 so the new nav can link to Reports. 10 builds on the views from 4.

The split workstreams are 15, 17, 18, 19 and 21, two PRs each, which makes 27 PRs. The launch check (LC) runs after workstreams 1 to 6 and 8 are merged and deployed; its checklist is a separate document.

## Acceptance criteria for workstreams 1 to 4

These are what a reviewer should be able to check in each PR, each with a test unless it says otherwise.

### 1. Finding status form fixes

- The day 0 or day 1 choice is explicit: the approve form states the convention it will approve ("Day 0" or "Day 1") and its amount, and lets staff choose the other one when the latest run has a finding for it. Nothing is approved under a convention the form did not show. The chosen convention and the run id are both sent, and `approve_finding` stays the only writer.
- When only one convention has a finding, the form says so and offers only that one.
- A refused submit keeps every field in the approve, re-authorize, drop and reply forms as typed, and the error message shows. After a success the form may clear.
- The seven other files that use `useActionState` (`firm-form.tsx`, `settings-form.tsx`, `trip-forms.tsx`, `add-customer-form.tsx`, `real-documents-form.tsx`, `export-button.tsx`, `findings-table.tsx`) are checked for the same reset. Each one is fixed or listed in the PR as not affected, with the reason.
- `350` and `350.5` are normalized to `350.00` and `350.50` before the strict check, and `350.50` passes unchanged. Negative numbers, more than two decimals, thousands separators and blanks are refused with a plain message. The strict check in `dd-core` is unchanged, and the normalizer is one shared function with its own tests.
- Accepted and rejected states show the reply reference and who recorded the reply, and when. Accepted also shows the agreed amount and currency and which send it answers. All read from stored data: `FindingStatus` and the `AuditEvent` for the move.

### 2. Record refunds and credits

- The finding page has a form for a ledger entry with kind (refund confirmed, credit issued, prepayment reduction confirmed), amount, currency and proof reference. It calls `recordLedgerEntry`; no new write path.
- Shown only for an accepted or realized finding. The existing checks stay the authority, each with a test through the form:
  - A recovery can't exceed the authorized amount. The total of qualifying entries is capped at the agreed amount, which `record_finding_reply` already caps at the amount of the send, which carries the authorization.
  - A currency that differs from the agreement is refused.
  - A missing proof reference is refused.
  - A reversal can't exceed the realized amount of the entry it undoes, less earlier reversals of it.
  - Finding and customer scoping is enforced: the entry's finding must belong to the customer in the URL, and the composite `(id, customer_id)` keys refuse a finding or entry from another customer.
- The first qualifying entry moves the finding to Realized, with its audit row. A later entry up to the agreed amount is allowed.
- Every entry is listed with who recorded it, when, and its proof. A reversal names the entry it undoes and is shown beside it. Nothing is edited or deleted.
- The amount uses the same normalizer as workstream 1.
- Recovered on the customers list (47) and the customer page (56) is the sum of qualifying entries minus reversals per currency, for that customer only. It shows "0.00" when there are none, not a dash.

### 3. Record how a dispute was delivered

- The record is tied to the exact `FindingSubmission` it delivers, by id. Fields: channel (email, carrier portal, mail, other), recipient, the date sent, a reference (message id, ticket or tracking number), and an optional note. Who recorded it and when are written by the database.
- Earlier records can't be changed: `dd_app` has no UPDATE or DELETE on the table, with a test that tries both.
- Recording again doesn't overwrite history: a second record for the same send, or a correction that names the row it corrects, is a new row, and both stay listed.
- A submission from another customer is refused, enforced in the database by the composite `(id, customer_id)` key, not only in TypeScript. A submission id that does not exist is refused.
- Written through a controlled database function, like the other review writes. The migration survives the rollout order: old web code never reads the new table.
- The finding page shows each send with its delivery records, newest first. A send with no delivery record says "Not recorded as delivered."
- No email is sent. This records a manual send only.

### 4. Portal reports page and download

- The Reports page lists the customer's reports from `views.reports()` only.
- PDF and CSV go through the same customer-scoped check: one server route resolves the customer from the verified portal session, reads the report row through `withPortalQuery`, and streams the file. The storage key comes only from that row, never from the request.
- Customer A can't download customer B's report: a test signs in as A, asks for B's report number in both formats, and gets 404, the same as a missing one.
- No public or presigned S3 URL is sent to the browser. Responses carry `cache-control: private, no-store`, `nosniff` and an attachment filename, like the staff route `apps/dd-web/src/app/api/reports/[customerId]/[exportId]/route.ts`.
- Unpublished, failed, unfinished and old-policy reports (not money-v1 or money-v2) can't be listed or downloaded, in either format, each with a test. The download route checks again at request time through the same view, not a cached list.
- The portal's S3 access is read-only and limited to the report prefix. Any Terraform change is written for the owner to apply.
- Signed out returns 401 for the route and the sign-in page for the page.

## Decisions

### Launch gates (before real use)

- **The LOA's scope and wording.** What it covers (billers, charge types, dates), how long it lasts, and how it is revoked.
- **Tidemark's authority to dispute on the customer's behalf.** Whether Tidemark acts as the customer's agent with carriers under the LOA, and what it may say and accept for the customer.
- **The contingency-fee terms.** When the fee is earned (refund received, credit issued, prepayment reduced), when it is charged, what proof counts, and what happens when a refund is reversed. This also decides which ledger kinds workstream 2 shows and what a proof reference must hold. A `FeeInvoice` table exists with no code.
- **What counts as the customer's authorization for a dispute.** Today staff record "Instruction from: the customer" with a reference on the approve form. Decide whether that is enough and what record of the customer's yes staff must keep. Approve disputes (26) is After attorney.
- **A way to release a held amount** (required before the first real customer; the next PR after money-v2, migration `20270103120000_money_v2`). When an invoice's amount can't be proven, money-v2 holds the whole invoice: no draft, package or send, and the staff page shows the reason and the dispute deadline. Today nobody can release a hold, so a held invoice can't be disputed in the app at all while its deadline runs. Correcting the total or the lines and running the checks again ends a hold that came from a misreading. Rejecting the finding is not a way out for staff: the staff page can drop only an approved finding that the checks no longer find. The release must cover every hold reason: an overlap whose line amount is not its days at its rate (`overlap_amount`), two invoices with the same date for the same days (`overlap_same_date`), a printed total below the printed lines (`short_total`), and day records that are missing or do not add up (`day_records`).
- **Invoices that cite no rule miss the overlap check** (required before the first real customer; found during money-v2, not fixed). This is the first fix after the hold release, because it can miss recoveries. Two cases: an earlier invoice without a citation is left out of the overlap check, so a later invoice that bills the same days again gets no overlap finding and nothing says so; and a later invoice without a citation gets no free-time, arithmetic or overlap check at all, with no reason shown. `docs/queries/overlap-money-v2.sql` counts both and lists the ones with an open or sent email.
- **A printed credit line makes the whole read fail** (required before the first real customer if real invoices print them). A charge line can't have a negative amount, so an invoice whose credit is read as a charge line isn't stored, and staff see only "The read did not produce a usable invoice." Support credit lines, or at least tell staff what went wrong and what to do.
- **The portal shows the whole invoice as under dispute when the email asked for less.** When a sent dispute includes missing information (R1) or a late invoice (R2), Overview and Containers show the printed total under dispute, while the email asks only for the R3 to R5 amount. The portal should show what the email asked for.
- **Emails whose amount differs from the findings they list.** With free time and an overlap on one invoice, the requested amount can be less or more than the listed findings added up, and the email (dispute-email-v3) does not explain it. Until the wording that explains it is live (it ships with the printed free-time email, dispute-email-v4), do not send such an email. The draft page warns "Do not send this email yet." and nothing blocks the send.
- **Whether manual dispute sending is acceptable.** Launch assumes staff send disputes by hand and record it with workstream 3.

### Build decisions (can follow)

- **E-signature** for the LOA in the app (screen 12).
- **Automated carrier delivery**: a carrier-facing letter or package sent from the app (workstream 22; Dispute package 59 and Cases 58 are After attorney).
- **Check-before-pay pricing** (22). The PDF says it is still open. "Dispute before paying" is also advice on whether to pay a bill, which is worth a legal read when it is built.
- **Sample-audit automation** (6, 7, 51): terms for a prospect's files, the 30-day deletion promise, and whether the result shows amounts.
- **Sample-audit data purge** (follows E2 and E3a; migration `20261220120000_sample_purge`): the worker runs it hourly, and `pnpm dd samples purge` runs the same step by hand. Target: everything gone by day 33.
  - *Day 30* (from receipt): the worker deletes every object version under `samples/kept/<submission>/` and lists the prefix again to prove it is empty. Then one database transaction deletes a prospect that did not convert (all its rows, its `Customer` row last) and clears the staff decision's free-text note. A converted customer is never touched.
  - *12 months* (from when the upload began): a submission's `SampleSubmission`, `SampleFile` and `SampleDecision` rows are deleted. A converted customer keeps its customer records and a minimal link (`SampleProspect` to a `SampleSubmission` row with no name, email, company, IP hash or file names, and no decision).
  - Each step leaves one `SamplePurge` row: ids, a time and row counts. `sample_purge_deadline()` is the earliest step not yet done; the staff Sample audits page shows it, and says "Sample deletion is overdue" a day after it passes.
  - The worker may delete only object versions under `samples/kept/` (`s3:ListBucketVersions` with that prefix, `s3:DeleteObjectVersion`). It never gets a delete on `documents/*` or `reports/*`, where customer files live.
- **What E3b must do for the purge** (E3b-1a report files, E3b-1b conversion):
  - Every object E3b stores for a sample lives under a `samples/` prefix that names the submission, so the purge can empty it: supplemental uploads as new `SampleFile` rows under `samples/kept/<submission>/` (covered with no change), sample reports under `samples/reports/<prospect customer id>/` (done in E3b-1a), and conversion copies staged under `samples/converting/<submission>/` (done in E3b-1b: `sample_purge_prefixes()` lists it third for a prospect, `purgePrefixAllowed()` and the worker's list and delete permissions cover it, and the purge deletes the prospect's `SampleConversion` and `SampleConversionCopy` rows). `sample-purge.test.ts` lists them.
  - Done in E3b-1b: every conversion copy has its `SampleConversionCopy` row before its PUT, and the worker writes only under `samples/converting/` until the finish commits (Customer becomes kind `customer`, documents and reports point at the staged copies). Only after that commit does it copy each file to `documents/` or `reports/` and repoint that row, then delete the staged copies. A prospect therefore never has a file outside `samples/`, a failed or cancelled conversion leaves only staged copies the purge deletes, and the worker has no delete on `documents/` or `reports/`.
  - Conversion refuses to stage or finish once the prospect is not converting or it is past day 29 on the wall clock (requests close after day 26, claims after day 28), and `customer_kind_guard` still refuses any change of kind after day 30. Lock order: Customer row, then the submission, then the conversion. `sample_purge_targets()` lists a prospect only after taking its `Customer` row `FOR SHARE` and reading it as expired, so a conversion in flight is skipped and, once committed, never purged.
  - New tables with a `customer_id` (for example `ReportExportLocation`) go into `sample_purge_tables()` or `sample_purge_empty_tables()`; the classification test fails until they do. `ReportExport` moves from the must-be-empty list to the purged list once a prospect may have exports.
- **dd_app can delete some rows directly** (found during the purge, not fixed): dd_app holds DELETE on Biller, Case, CaseLine, ChargeLineVersion, ContainerTrip, Customer, Document, ElementValueVersion, FeeInvoice, Finding, FindingStatus, Invoice and Shipment, which have no trigger that refuses a delete, and on ProcessingRun, whose trigger refuses only runs of hand-entered files. Restrictive foreign keys stop most of these deletes in practice, but nothing else does. It also holds DELETE on ChargeAllocation, ChargeLine, ChargeLineOrigin, ElementValue and ElementValueOrigin, whose triggers refuse it. Decide whether to revoke DELETE from dd_app on these tables.
- **Sample-audit conversion blocker** (resolved in E3b-1b): a converted customer's check-only carriers could count as money in the portal. Now no rules run of a customer that came from a sample audit counts in the portal (`portal_run_counts_money`) unless its settings had an authorization and no check-only carriers and a signed authorization (D3a-1) was recorded before the run started. "On file" for those customers is `customer_authorization_state(customer, now) = current`.
- **Sample-audit activation checklist** (before `SAMPLE_AUDIT_INTAKE=on` and `features.sampleAudit.on`): E3a and E3b merged and rolled out; final confidentiality statement and privacy wording approved (done: the portal checkbox text `SAMPLE_STATEMENT` is final, version `final-2026-12-18`, and links to dd-site `/invoice-handling` and `/privacy`); SES sender verified; the sample data purge above merged and rolled out, and its worker step running; one end-to-end sample run on production by staff.
- **Dispute template for printed-free-time findings** (required follow-up to the R3 printed-free-time fallback, migration `20261230120000_free_time_basis`): with no contract terms for the dates, R3 checks the free time printed on the invoice and stores `Finding.free_time_basis = 'printed'` with no contract version. The dispute email's R3 template cites a contract term, so `buildDisputeDraft` refuses these findings ("this finding is based on the free time printed on the invoice, and there is no dispute email for that yet") and staff cannot draft or send a dispute for them. A template that cites the invoice's own printed free time (and, for the billed-rates method, the rate billed on each day inside it) must exist before these findings can be disputed through the app. Automatic loading of carrier tariffs is a separate, later item; a published tariff can already be entered by hand as a contract version (`carrier_tariff`).
- **Saved emails without a record** (from the customer update preview, migration `20270105120000_dispute_update_changes`): a carrier email is copied to `disputes/correspondence/<customer>/<sha256>.eml` before its record is saved. If the approvers change in that moment, or the save fails, the copy stays with no record that names it. Recording the same email again uses that copy. Nothing deletes unreferenced copies, and dd-web has no delete permission. Finding and removing them belongs with the evidence retention work.
- **Staff note in an audit payload** (separate privacy follow-up): `resolve_dispute_notice` writes the staff note on how the customer was told into the `AuditEvent` payload. The portal does not show it. Decide whether audit payloads may hold staff text; if not, keep the note only in `DisputeNoticeResolution`.
- **Forms that can put typed values in the URL**: these forms handle submit only in JavaScript, have no `method`, and their submit button works before the page's script is ready. A submit in that moment reloads the page with the named fields in the URL, where browser history and request logs keep them. Give each `method="post"` and keep its button disabled until it is ready, as the customer update forms do.
  - `apps/dd-web/src/app/(signed-in)/customers/representation-forms.tsx`, `AuthorizationUploadForm`: signer's name and title, dates, carriers covered, file name.
  - The same file, `EvidenceUploadForm`: carrier, scope, date, file name.
  - `apps/dd-web/src/app/(signed-in)/customers/evidence-form.tsx`, `EvidenceFileForm`: date, source, file name.
  - `apps/dd-web/src/app/(signed-in)/customers/upload-form.tsx`, `UploadForm`: customer id, invoice file name.
  - `apps/dd-portal/src/sample-form.tsx`, `SampleForm` (public): work email, name, company.
- **The cost report** (24): most of its drawn numbers come from Protect (Later). Decide what a version without Protect shows, or move it to Later.
- **The forwarding inbox** (13, 21): the domain for customer addresses (`harbor@in.tidemark.example` in the design) and inbound email handling.
