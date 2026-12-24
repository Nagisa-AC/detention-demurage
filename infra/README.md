# Apply

You apply this. CI plans it and does not apply it.

The account SCP denies `iam:*Provider*` on the free and paid plans of the new sign-up experience, so this configuration does not create an OIDC provider. The web app uses one IAM user, `dd-web`. Revisit Vercel OIDC at M4, when the account moves to advanced features.

`dd-web` has no console login. Its only policy allows `s3:PutObject` on `incoming/*` and `documents/*`, and `s3:GetObject` on `incoming/*`, `documents/*`, and `reports/*`. Terraform does not create the access key, so the secret stays out of state.

The bucket allows a browser `PUT` from `upload_origin` only. That origin is `https://detention-demurage.vercel.app`. The allowed headers are `content-length`, `content-type`, and `x-amz-checksum-sha256`. There is no wildcard.

After `terraform apply`, create the key:

```sh
aws iam create-access-key --user-name dd-web
```

On the Vercel project, set these variables. Mark each one Sensitive and Production-only:

- `AWS_ACCESS_KEY_ID`
- `AWS_SECRET_ACCESS_KEY`
- `DD_BUCKET` (the `bucket_name` output)
- `DATABASE_URL`
- `PORTAL_URL`: the portal's address, `https://…`, not secret. Staff sample report links point to `PORTAL_URL/sample-report`. Without it the Sample report panel says a link cannot be made.

Rotate the key every 90 days. A user can hold two keys, so create the new one, swap it in Vercel, then delete the old one:

```sh
aws iam create-access-key --user-name dd-web
aws iam delete-access-key --user-name dd-web --access-key-id AKIA_OLD
```

The worker still reads `/dd/worker/database-url` and `/dd/worker/anthropic-api-key` from Parameter Store. Create those SecureStrings yourself. The database URL must set `sslmode=require`, `verify-ca`, or `verify-full`.

## Worker program

The worker is one `t4g.micro` (1 GB). The running total is about $32 a month. `pnpm worker:bundle` writes `dist/dd-worker.tar` and `dist/dd-worker.sha256`. The tarball is `main.mjs`, `pdf.worker.mjs`, and the report fonts. The unit runs `/usr/bin/node-24`, which is the `nodejs24` package, and `MemoryMax` is 768M. User data writes that unit and reloads systemd before it installs Node, and it retries the install three times. Applying a user-data change replaces the instance, because `user_data_replace_on_change` is set. After apply, the instance id is `terraform output -raw worker_instance_id`.

The worker role can `s3:GetObject` on `deploy/*`, `documents/*`, `reports/*`, and `uploads/*`, and `s3:PutObject` on `reports/*` and `documents/*`. The `uploads/*` read and the `documents/*` write are for portal uploads: the worker downloads each one, checks it again, and writes the bytes it checked to `documents/<customer>/<sha256>.pdf` with `PutObject` (never `CopyObject`, since the upload key can change until its POST expires). There is no `s3:DeleteObject`. Upload and install from a clean tree:

```sh
scripts/deploy-worker.sh
```

That reads the sha from `dist/`, uploads `deploy/<sha>.tar`, and sends `scripts/worker-install.sh` through SSM. An account admin can overwrite that object. The install checks the sha256 and leaves the running program in place when the bytes differ.

```sh
scripts/worker-logs.sh
scripts/worker-logs.sh 50
scripts/rollback-worker.sh
scripts/requeue-run.sh <run-id>
scripts/diagnose-run.sh <run-id>
```

Logs are `journalctl -u dd-worker`. Each line carries the processing-run id. A failure line is `run <id> failed <stage> <name> <code>`. The lines do not include a customer name, a config id, a storage key, page text, or an error message. Rollback restores `/opt/dd-worker-previous`. Requeue clears `finished_at`, `attempts`, the lease, and `page_records` for that one run. It connects as `dd_app` with the worker's database URL and does not print the URL. Diagnose processes that one document once, in a transient unit with the same sandbox and memory cap as `dd-worker`, and prints the error to the command output. It refuses a hash that is not one of the eight synthetic documents. These scripts read the bucket and the instance id from terraform outputs and stop when AWS credentials are missing.

Requeue refuses a re-read run. Queue a new re-read instead with `pnpm dd reread --customer <id>` (or `--all`, which asks to confirm). Start with `pnpm dd reread --dry-run`, which lists the invoices whose stored read is incomplete, the model-call estimate, and changes nothing. The command reads `DATABASE_URL` and connects as `dd_app`, the same role as the worker. Re-reads go through the normal worker queue, which alternates them with uploads and reports when both are waiting. A re-read whose final attempt crashed is marked failed the next time the worker claims work. The re-read and set-aside changes (PRs 99 and 100) ship together: don't run `pnpm dd reread` (other than `--dry-run`) until both are deployed, including the worker built from the set-aside change. Don't queue re-reads until the worker that ships with them is deployed: an older worker can't link a replacement, so the database refuses its finish, and the re-read is marked failed once the new worker runs.

Set aside and the report's Not audited section (H4b) change the report job. Keep the worker stopped from the moment the H4b migration is applied until the new worker is deployed. If the deploy fails, do not restart the old worker against H4b data: with the new dd-web live, a set-aside invoice no longer blocks an export, and the old worker would issue that report with the invoice silently left out (no Not audited section, no scope check). Fix and finish the deploy instead. For the same reason, rolling back to the old report worker after any invoice is set aside is not harmless. Roll back dd-web together with the worker (the old gate counts a set-aside invoice as unapproved, so exports stay blocked), or undo every set-aside decision first (`SELECT invoice_id FROM "InvoiceSetAside" WHERE undone_at IS NULL` lists them). The database guards stay in force either way. Report runs queued before the new dd-web is live have no scope and are refused once with "Export again".

Rolling back H4b: keep the worker stopped. Rolling back only dd-web does not stop report jobs that are already queued, and a pre-H4b worker would claim them. Before any pre-H4b worker can restart, list the queued report jobs with `SELECT id, customer_id, started_at, attempts, leased_at FROM "ProcessingRun" WHERE kind = 'report' AND finished_at IS NULL ORDER BY started_at`, then either drain them by running the new (H4b) worker until that list is empty, or cancel each one the way the worker fails a report: `UPDATE "ProcessingRun" SET finished_at = now(), lease_token = NULL, leased_at = NULL, page_records = COALESCE(page_records, '{}'::jsonb) || '{"failed": true, "reason": "The report could not be built."}' WHERE id = '<id>' AND kind = 'report' AND finished_at IS NULL` (staff then export again). Prefer fixing forward over a rollback.

If an older `terraform.tfvars` still has `aws_account_id`, `vercel_team_slug`, `vercel_project_name`, or `vercel_oidc_thumbprint`, delete those lines. They are no longer variables.

## Customer portal

The customer pool is `dd-portal` in us-east-2, separate from the staff pool. Only an admin can create users. Sign-in is a passkey, with an email one-time code as the other first factor. The AWS provider expresses both, so there is no console step for them. Cognito also requires `PASSWORD` in the factor list. A user can't sign in with a password unless one is set through forgot-password, which needs access to their email, the same bar as the email code. The app client has no secret. Set `portal_host` in `terraform.tfvars` to the portal hostname before you plan. Passkeys are bound to that host.

Email codes use Amazon SES. `portal_email_from` is the sender address (bare; the pool sends as `Tidemark <portal_email_from>`), and the pool's email configuration is `DEVELOPER` with that identity. Cognito is allowed `ses:SendEmail` and `ses:SendRawEmail` on that identity only, and only when the source is this user pool.

SES starts in the sandbox. Verify the sender address first, and verify every test recipient before a code can arrive. Each verification is one click in an email from Amazon. Request production access, and move the sender to a domain identity, before real customers use the portal.

Run these as the migration owner, then plan. `create-portal-role.sql` has already been run. `create-portal-lookup-role.sql` adds `dd_portal_lookup`. CI plans and does not apply.

```sh
psql "$DATABASE_URL" -f apps/dd-web/prisma/create-portal-lookup-role.sql
pnpm --filter dd-web exec prisma migrate deploy
terraform -chdir=infra plan
```

### Report downloads

The portal streams a customer's published report through its own server route. It never sends an S3 link to the browser. It reads S3 as the IAM user `dd-portal`, whose policy is `s3:GetObject` on `reports/*`, and `s3:PutObject` and `s3:GetObject` on `uploads/*` for customer uploads. No delete, no list, and nothing under `documents/`.

Customer uploads go from the browser straight to S3 with a presigned POST that fixes the key (`uploads/<customer id>/<uuid>.pdf`), the type, a 5 byte to 25 MB size range, AES256, and a five-minute expiry. The bucket's CORS allows POST from `portal_upload_origins` only. The portal then checks the object with HeadObject and a five-byte range read and queues it. `uploads/` expires after seven days. Which report a customer may download is decided by the `portal_report` view; the storage key comes only from that view's row.

After `terraform apply`, create the key:

```sh
aws iam create-access-key --user-name dd-portal
```

On the portal's Vercel project only (not the staff app's), set these. Mark each one Sensitive and Production-only:

- `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (the `dd-portal` key)
- `PORTAL_REPORT_BUCKET` (the `bucket_name` output). Uploads use the same bucket. It must be set at build time too: the build adds the bucket's origin to the page's `connect-src`.

Optional, and not secret: `DISPUTE_FROM`, the dispute mailbox (the same address as `DISPUTE_FROM` on the staff app and the `dispute_from` variable, with no display name). The portal shows it to customers when an update on a dispute asks them for something. Without it the page tells them to email their Tidemark contact. The portal never sends from it.

Until these are set, the download links answer "not found" and the Reports page still lists reports. Rotate the key every 90 days the same way as `dd-web`.

### Public sample audit

`/sample-audit` on the portal takes 1 to 10 invoice PDFs from someone with no account. `dd-portal` gets `s3:PutObject` on `samples/incoming/*`, `s3:PutObject` on `samples/kept/*` only for a copy whose source is under `samples/incoming/` in this bucket, `s3:GetObject` and `s3:GetObjectVersion` on `samples/incoming/*`, `s3:ListBucket` limited to the prefix `samples/incoming/`, and `ses:SendEmail` as `sample_audit_from` only. It cannot read `samples/kept/`.

`s3:ListBucket` is there so S3 answers 404 for a file that never arrived. Finalize rejects a file as "did not arrive" only on a 404. A 403 is treated as a problem on our side: nothing is recorded and the sender is asked to try again. After applying, send one test submission with a file left out and confirm it is reported as "did not arrive". If it comes back as "try again" instead, S3 is still answering 403 for missing keys and the `s3:prefix` condition on the list grant needs to be loosened.

The browser posts each file to `samples/incoming/<submission>/<file>.pdf` with a presigned POST (exact key, PDF type, AES256, five minutes, capped at the file's declared size). A presigned POST can be used again until it expires, so finalize checks one S3 version, copies that exact version to `samples/kept/<submission>/<file>/<attempt>.pdf`, and stores the copy's key and version id in `SampleFile.storage_key` and `SampleFile.kept_version`. Read a sample file by that key and version id, never the latest object.

Kept copies are write-once. Every copy attempt gets its own key and is sent with `If-None-Match: *`, and the bucket policy refuses any write to `samples/kept/` that is not a server-side copy or does not carry `If-None-Match`. So a slow copy from a request that lost its place can never add a version on top of the recorded one, and the 1-day noncurrent expiry never touches a recorded copy. A copy that lost is left at its own key, which no row names, and expires with the prefix.

Lifecycle: `samples/incoming/` is deleted after 1 day. `samples/kept/` is deleted after 30 days; with versioning the data goes one day after that, and S3 runs lifecycle rules in a daily pass, so a file is gone roughly a month after it was sent. The page says "about 30 days" and promises no exact time. E3 moves a converted prospect's files out of `samples/` so they are kept. `samples/reports/` (a prospect's sample report) is deleted after 14 days, noncurrent versions a day later; a report link stops opening at day 29 or 13 days after the report was built, whichever is sooner, so the file always outlives the link.

Before applying, verify the sender's domain in SES (us-east-2) by hand and set `sample_audit_from`. Terraform does not create the SES identity. While SES is in the sandbox, only verified recipients get mail, so verify the notify address too.

On the portal's Vercel project, set:

- `SAMPLE_AUDIT_INTAKE`: `on` to take submissions. Anything else and the page says the form is not available. Leave it off until staff can process a submission (E3, or a tested manual procedure).
- `SAMPLE_AUDIT_IP_SALT` (Sensitive): a random secret of 32 characters or more, for example `openssl rand -hex 32`. Client addresses are stored only as an HMAC with it. Without it every submission is refused.
- `SAMPLE_AUDIT_NOTIFY`: the staff address that hears about each received submission.
- `SAMPLE_AUDIT_FROM`: the same address as `sample_audit_from`, with no display name. Emails go out as `Tidemark <SAMPLE_AUDIT_FROM>`. The page also shows it as the address to email when the form is off or has had too many requests.
- `SITE_URL`: the marketing site, `https://…`. The logo links to it and the privacy policy link beside the checkbox is `SITE_URL/privacy`. A production deployment refuses submissions without it.
- `BOOK_CALL_URL`: the booking link, `https://…`, the same value dd-site uses. Shown with the address when the form is off or has had too many requests.
- `SAMPLE_AUDIT_CONFIRM_EMAILS`: `on` to email the submitter a confirmation. Leave it unset until SES has production access.
- `SAMPLE_AUDIT_DAILY_LIMIT`: the most submissions accepted in any 24 hours, 1 to 1000. Defaults to 30.

A production deployment also refuses submissions while the confidentiality statement in `apps/dd-portal/src/sample-text.ts` is still the placeholder (`final: false`).

If a notification email fails, the submission is still received. Find those with `pnpm dd samples` and send one again with `pnpm dd samples notify <id>` (needs `DATABASE_URL`, `SAMPLE_AUDIT_NOTIFY`, `SAMPLE_AUDIT_FROM`, and your own AWS credentials with `ses:SendEmail`). A retry can occasionally send a duplicate: if SES accepted the first email but its answer never came back, that try is recorded as failed, and the retry sends the same notification again. A duplicate notification is harmless; a missing one is not, so the retry is allowed.

The files are untrusted. Nothing in the portal reads more than their first five bytes. Open them only through the extraction worker.

Set the `dd_portal` password in Neon after the role exists. Do not put it in the repo. The portal app reads `PORTAL_DATABASE_URL`, `PORTAL_COGNITO_USER_POOL_ID`, and `PORTAL_COGNITO_CLIENT_ID`. `PORTAL_COGNITO_REGION` defaults to us-east-2. The pool id and client id are the `portal_user_pool_id` and `portal_client_id` outputs.
