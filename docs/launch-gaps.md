# Launch gaps: design vs. `main`

Compared on 2026-12-03 against `main` at `631162a` (includes #81 to #84; the approval freeze is lifted).

Design source: `design/tidemark/Tidemark - Every Screen (Nov 28).pdf` (screen index and tags) and `design/tidemark/screens/*.html` (details). Code: `apps/dd-web`, `apps/dd-portal`, `apps/dd-worker`, `apps/dd-cli`, `packages/*`.

This document changes no code.

## How to read this

**The 44 Launch screens.** The PDF index tags 39 entries Launch. One of them, "Audit report · All pages" (32), is six report pages (`renders/R0.jpg` to `R5.jpg`). Counting those pages one by one gives the 44. Each page has its own row below (32a to 32f).

**Status**

- **Built**: the code does what the screen does. Only the reskin to the Tidemark design is left.
- **Partly built**: some of it works. The row says what is missing.
- **Missing**: no code in this repository does it.

**Needs**: reskin only, new feature (UI on top of data and functions that exist), or backend and UI (needs new tables, views, database functions, worker or infrastructure work as well).

**Size**: S (under about 300 lines), M (about 300 to 800), L (more than 800, or new infrastructure). These are estimates.

**A note on the reskin.** The design kit (`packages/ui`) is merged, but no app page uses it yet. The only importer is the staff gallery at `apps/dd-web/src/app/(signed-in)/design/page.tsx`. Both apps still use their own `globals.css`, the staff header still says "D&D Recovery" (`apps/dd-web/src/shell.tsx`) and the portal header says "Tidemark Recovery" with Home and Invoices only (`apps/dd-portal/src/shell.tsx`). So every row, including Built ones, still needs the reskin. The reskin is grouped into its own PRs below rather than counted in every row.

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
| 10 | Invite email | `O01-invite-email.html` | Missing | Backend and UI: an invite email with a one-time link that expires in 7 days. Today `dd portal-user add` creates the Cognito user with `MessageAction: "SUPPRESS"`, so no email is sent; the person then signs in with an email code. There is no outbound email code in the repo apart from Cognito's own sign-in codes. | M | `apps/dd-cli/src/portal-user.ts`, `portal-user-cognito.ts`, `portal-user-db.ts` |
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
| 2 | "Send" records a send but delivers nothing to the carrier | Confirmed. Delivery is missing. | S to record delivery, L to write and deliver | **What exists:** `record_finding_send` and `FindingSubmission` record who sent which authorization and when (`disputeFromSendGate` in `finding-status.ts`). The finding page shows the reason, the math, citations and the invoice page. The worker's audit report is written to the customer, not the carrier; its next steps say "We send each dispute to Sample Line's dispute contact with the invoice pages attached." The dispute contact, dispute link and dispute timeframes are read from each invoice as required elements (`packages/dd-core/src/elements.ts`). **What does not exist:** a carrier-facing letter or package (the Dispute package screen 59 is tagged After attorney), any outbound email (no SES send or mail code outside Cognito sign-in codes), a stored carrier contact, and a record of how, where and when the dispute was delivered. |
| 3 | The Approve finding form doesn't show or let you pick day 0 or day 1 | Confirmed | S | `ApproveFindingForm` sends the convention as a hidden input, taken from the finding row the page opened (`finding-status-forms.tsx`). The form does not say which one. The only way to approve the day 0 version is to tick "Day 0 count" on the customer page before opening the finding (`findings-table.tsx`). The page shows the other count only when the amounts differ. |
| 4 | The reply form clears every field after an error | Confirmed by reading the code; not reproduced here | S | Every field in `finding-status-forms.tsx` is uncontrolled (`defaultValue`) and posted through a React 19 form action (`useActionState`, React `^19.3.1`). React resets an uncontrolled form after the action finishes, whatever it returns, so the error shows above emptied fields. The same pattern is in the approve, re-authorize and drop forms on that page. Seven other staff files use `useActionState` (`firm-form.tsx`, `settings-form.tsx`, `trip-forms.tsx`, `add-customer-form.tsx`, `real-documents-form.tsx`, `export-button.tsx`, `findings-table.tsx`) and should be checked for the same effect. |
| 5 | Amounts must be typed with two decimals; `350` is refused | Confirmed | S | `packages/dd-core/src/finding-status.ts` checks every amount against `^(?:0\|[1-9]\d*)\.\d{2}$` and refuses with "An amount is two decimal places." That covers the agreed amount, and it will cover ledger amounts once gap 1 has a form. Suggested fix: normalize at the form (`350` and `350.5` become `350.00` and `350.50`), keep the strict check in `dd-core`. |
| 6 | The accepted status doesn't show the agreed amount, the reply reference, or who recorded it | Confirmed | S | The data is stored: `FindingStatus.agreed_amount`, `agreed_currency`, `reply_ref` and `reply_submission_id`, and an `AuditEvent` row with the actor for the move to accepted. `readAuthorization` does not return them and `StatusPanel` shows only the status, the authorization and the sends. Needs a read and a few lines on the panel. The same applies to rejected (reply reference and who). |

## Proposed PRs

In order. Line counts are estimates of added and changed lines, tests included. "First customer" says whether a first paying customer truly needs it, with one line of reasoning.

| Order | PR | Covers | Est. lines | First customer? | Why |
|---|---|---|---|---|---|
| 1 | Finding status form fixes | Gaps 3, 4, 5, 6 | ~400 | Needed | Staff hit these every time they approve or record a reply; each one risks a wrong amount or convention in a dispute. |
| 2 | Record refunds and credits | Gap 1; Recovered on 47 and 56 | ~700 | Needed | Without it no finding reaches Realized, and the fee is 25% of what is recovered, so there is nothing to bill from. |
| 3 | Record how a dispute was delivered | Part of gap 2: on Send, record channel, recipient address and reference, shown on the finding page | ~300 (migration) | Needed | Staff will send by hand at first; the app should hold proof of what went where, for the carrier's reply and any FMC filing. |
| 4 | Portal reports page and download | 23 (page, customer-scoped PDF and CSV download, status) | ~600 | Needed | The audit report is the product the customer pays for; today only staff can download it. |
| 5 | Portal reskin | 11, 14, 15, 16, 19, 20 restyled with `packages/ui`, new header and nav (only built routes shown) | ~1,200 | Needed | It is the only part of the product the customer sees; the current look predates the brand. |
| 6 | Report PDF reskin and by-container page | 32a to 32f | ~1,000 | Can follow | The current PDF is correct and readable; this is presentation. |
| 7 | Staff reskin, part 1 | 46, 47, 48 (layout only), 49, 56, 57 with the new shell | ~1,400 | Can follow | Internal only; works today. |
| 8 | Staff reskin, part 2 | 52, 53 | ~1,200 | Can follow | Internal only; the review screen is large and should move on its own. |
| 9 | Review timer and average review time | 52, 53 (migration, timer start and stop, queue average) | ~500 | Can follow | Useful for pricing and staffing, not for the customer. |
| 10 | Portal money statuses | 16 (identified to realized, Needs your decision, by charge type), 20 (rule version, amount, PDF), 19 (biller, container, billed, statuses); new portal views | ~1,400 | Can follow, soon after | The customer will ask "how much have I got back", but the report and staff updates can answer that for a first customer. |
| 11 | Invite from the staff app | 10, 48 (invite button, SES email, one-time link, expiry) | ~800 plus Terraform | Can follow | The CLI plus email-code sign-in already gets a first customer in. |
| 12 | Manual entry | 54 (entry screen, a controlled database function to store typed values, queue link) | ~1,500 | Unsure | Needed only if the first customer's invoices include scans with no text layer; check their files first. |
| 13 | Container matching queue | 55 | ~700 | Can follow | Allocation is automatic; the queue only matters once some lines fail to match. |
| 14 | Contract terms screen | 50 (page per term, needs-second-look status, contract file) | ~1,200 | Can follow | Terms can already be entered in settings and are versioned. |
| 15 | Portal containers | 17, then 18 as its own PR | ~800 and ~1,400 | Can follow | Nice view of the same findings; not needed to recover money. |
| 16 | Customer upload | 21 | ~1,200 plus Terraform | Can follow | Staff can upload for a first customer. |
| 17 | Onboarding: LOA and invoice intake | 12, 13 (LOA e-sign, forwarding inbox, forwarder request), 31 launch subset | Two PRs, ~1,400 each, plus Terraform | Can follow (LOA blocked on legal) | A first customer can sign a PDF LOA by hand and send invoices by email to staff. |
| 18 | Reports: scorecard and cost report | 25, then 24 | ~800 and ~1,200 | Can follow | Retention features; they need months of data to say anything. |
| 19 | Check before pay | 22 | Two PRs, ~1,400 each | Can follow (blocked on pricing) | A separate product line with weekly email and PDF; pricing is still open. |
| 20 | Public site | 1 to 5, 8, 9 (new app) | ~1,400 | Can follow | A first customer reached directly doesn't need the site; the second one probably does. |
| 21 | Free sample audit | 6, 7, 51 | Two PRs, ~1,400 each | Can follow | A sales tool; it can be done by hand from staff upload. |
| 22 | Dispute letter and delivery | Rest of gap 2 (carrier-facing letter or package, sent from the app) | ~1,500 | Can follow (blocked on legal) | Staff can write and send by hand under PR 3 until the attorney signs off on the letter and the sending. |

PRs 1 to 4 are independent and could go in any order, but 2 should land before 3 because both touch the finding status panel. PR 5 should follow 4 so the new nav can link to Reports. PR 10 builds on the views from 4.

## Decisions needed before building

- **Delivering disputes to carriers (gap 2, PR 22).** Who the letter comes from, what it says, whether Tidemark sends it as the customer's agent under the LOA, from which address, and what it attaches. The design tags Dispute package (59) and Cases (58) After attorney. Until then, PR 3 lets staff record a manual send.
- **The letter of authorization (12).** The LOA text, what it covers, and whether a typed name and checkbox is a valid signature for it. This needs the attorney.
- **Fee invoicing (62, After attorney).** What proof counts for a fee (refund wire, credit note, prepayment reduction), when the fee is billed, and how a reversed refund is handled. A `FeeInvoice` table exists with no code. This also decides which ledger kinds PR 2 shows and what "proof reference" must hold.
- **Customer approval of disputes.** The Overview (16) asks the customer to approve, but Approve disputes (26) is After attorney. For launch, staff record the customer's instruction with a reference ("Instruction from: the customer" on the approve form). Decide whether that is enough, and what record of the customer's yes staff must keep.
- **Check before pay (22).** The PDF says its pricing is still open. "Dispute before paying" is also advice about whether to pay a bill, which is worth a legal read.
- **Free sample audit (6, 7, 51).** Terms for a prospect's files without an engagement or LOA, the 30-day deletion promise, and whether the result shows amounts.
- **D&D cost report (24).** Most of the drawn numbers come from Protect (Later). Decide what a launch version shows from audit data alone, or move it to Later.
- **Public site copy (1 to 9).** The Nov 28 legal review changed the copy. Confirm it is final, especially the rules page and the pricing page.
- **Forwarding inbox (13, 21).** The domain for customer addresses (`harbor@in.tidemark.example` in the design) and inbound email handling are a business and infrastructure choice.
