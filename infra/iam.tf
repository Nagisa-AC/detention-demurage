locals {
  database_url_parameter  = "/dd/worker/database-url"
  anthropic_key_parameter = "/dd/worker/anthropic-api-key"
  bucket_arn              = "arn:aws:s3:::${var.bucket_name}"
  # The SES domain identity is verified by hand. Terraform only names it, from the sender's domain.
  sample_audit_ses_identity_arn = "arn:aws:ses:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:identity/${element(split("@", var.sample_audit_from), 1)}"
  # The sender address can also be a verified email address identity (audits@ is one, for Cognito). SES
  # authorizes a send against the email address identity when both exist, so the policy names both.
  sample_audit_ses_address_arn = "arn:aws:ses:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:identity/${var.sample_audit_from}"
  dispute_ses_identity_arn     = "arn:aws:ses:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:identity/${element(split("@", var.dispute_from), 1)}"
  # SES authorizes against the email address identity when the address is verified on its own as well as through
  # its domain (audits@ is, for Cognito), so the statement names both.
  dispute_ses_address_arn = "arn:aws:ses:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:identity/${var.dispute_from}"
}

# Presign PutObject, HeadObject the incoming copy source, and CopyObject onto documents/ and evidence/.
# GetObject on documents/ and evidence/ lets staff stream a stored file. No other read.
# No s3:DeleteObject. A rejected upload expires by lifecycle.
data "aws_iam_policy_document" "web" {
  statement {
    sid     = "PutIncomingAndDocuments"
    effect  = "Allow"
    actions = ["s3:PutObject"]

    resources = [
      "${local.bucket_arn}/incoming/*",
      "${local.bucket_arn}/documents/*",
      "${local.bucket_arn}/evidence/*",
    ]
  }

  statement {
    sid       = "ReadIncomingForCopy"
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["${local.bucket_arn}/incoming/*"]
  }

  statement {
    sid       = "ReadStoredDocuments"
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["${local.bucket_arn}/documents/*"]
  }

  statement {
    sid       = "ReadStoredEvidence"
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["${local.bucket_arn}/evidence/*"]
  }

  # Sample audit files (E3): staff view a prospect's PDF during review, only at the exact kept version stored
  # on its Document row. GetObjectVersion alone: a read that names no version is not allowed here. A converted
  # customer's document reads its staged copy under samples/converting/ the same way until the worker moves it.
  statement {
    sid       = "ReadKeptSampleVersions"
    effect    = "Allow"
    actions   = ["s3:GetObjectVersion"]
    resources = ["${local.bucket_arn}/samples/kept/*", "${local.bucket_arn}/samples/converting/*"]
  }

  # D3a-1: staff store the signed authorization (authorizations/<customer>/<sha256>.pdf) and carriers'
  # confirmations of representation (disputes/representation/<sha256>.<ext>), copied from incoming/ with
  # If-None-Match, and read them back by the version id each row pins. No DeleteObject.
  statement {
    sid     = "DisputeRepresentationFiles"
    effect  = "Allow"
    actions = ["s3:PutObject", "s3:GetObject", "s3:GetObjectVersion"]

    resources = [
      "${local.bucket_arn}/authorizations/*",
      "${local.bucket_arn}/disputes/representation/*",
    ]
  }

  # D3a-2: the frozen copies a customer approves (disputes/packages/<customer>/<package>/), copied from
  # documents/ and authorizations/ with If-None-Match, and read back by the version id each attachment row pins.
  statement {
    sid       = "DisputePackageFiles"
    effect    = "Allow"
    actions   = ["s3:PutObject", "s3:GetObject", "s3:GetObjectVersion"]
    resources = ["${local.bucket_arn}/disputes/packages/*"]
  }

  # D3a-3: the exact MIME sent to a carrier (disputes/sent/<attempt>.eml), written once with If-None-Match before
  # the send starts and read back by its version id. No DeleteObject.
  statement {
    sid       = "DisputeSentFiles"
    effect    = "Allow"
    actions   = ["s3:PutObject", "s3:GetObject", "s3:GetObjectVersion"]
    resources = ["${local.bucket_arn}/disputes/sent/*"]
  }

  # D3a-4a: saved carrier emails (disputes/correspondence/<customer>/<sha256>.eml), copied from incoming/ with
  # If-None-Match and downloaded by the version id each row pins. No DeleteObject.
  statement {
    sid       = "DisputeCorrespondenceFiles"
    effect    = "Allow"
    actions   = ["s3:PutObject", "s3:GetObject", "s3:GetObjectVersion"]
    resources = ["${local.bucket_arn}/disputes/correspondence/*"]
  }

  # D3a-2 and D3a-4a: customer notices (approval requested, dispute updates), with a portal link and no dispute content. Only through the
  # domain identity verified by hand in SES, and only as the one configured sender. D3a-3's carrier emails use
  # the same statement; they are sent with Content.Raw, so ses:SendRawEmail is allowed too.
  statement {
    sid       = "SendDisputeEmail"
    effect    = "Allow"
    actions   = ["ses:SendEmail", "ses:SendRawEmail"]
    resources = [local.dispute_ses_identity_arn, local.dispute_ses_address_arn]

    condition {
      test     = "StringEquals"
      variable = "ses:FromAddress"
      values   = [var.dispute_from]
    }
  }

  # The worker writes reports. The web app only streams a stored file. No DeleteObject.
  statement {
    sid       = "ReadReports"
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["${local.bucket_arn}/reports/*"]
  }

  # Sample audit reports (E3b): staff download a prospect's report. Read only.
  statement {
    sid       = "ReadSampleReports"
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["${local.bucket_arn}/samples/reports/*"]
  }
}

# No login profile, so this user cannot open the console.
# No access key here: create it with the CLI in README.md so the secret stays out of state.
resource "aws_iam_user" "dd_web" {
  name = "dd-web"
}

# A customer managed policy, not an inline one: a user's inline policies share a 2,048-character total, which
# dd-web's statements passed with D3a-3. A managed policy may be 6,144 characters. Same statements as before.
resource "aws_iam_policy" "dd_web" {
  name   = "dd-web-documents"
  policy = data.aws_iam_policy_document.web.json
}

resource "aws_iam_user_policy_attachment" "dd_web" {
  user       = aws_iam_user.dd_web.name
  policy_arn = aws_iam_policy.dd_web.arn
}

# The customer portal streams published reports, takes customer uploads, and takes public sample audits.
# Which report a customer may read is decided by the portal_report view, not by this policy.
# uploads/: the presigned POST needs PutObject. Confirm needs GetObject for HeadObject and a 5-byte range read.
# Nothing under documents/: the worker downloads the upload, checks it again, and stores those bytes there.
data "aws_iam_policy_document" "portal" {
  statement {
    sid       = "ReadReports"
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["${local.bucket_arn}/reports/*"]
  }

  # The private sample report link (E3b) streams one prospect report. Which one is decided by
  # portal_sample_report_open, not by this policy. Read only.
  statement {
    sid       = "ReadSampleReports"
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["${local.bucket_arn}/samples/reports/*"]
  }

  statement {
    sid       = "PutAndCheckUploads"
    effect    = "Allow"
    actions   = ["s3:PutObject", "s3:GetObject"]
    resources = ["${local.bucket_arn}/uploads/*"]
  }

  # Public sample audit (E2). The browser posts to samples/incoming/. Finalize checks one version there
  # (HeadObject, a 5-byte range read of that version) and copies that exact version to samples/kept/.
  # PutObject on samples/incoming/ is the presigned POST. PutObject on samples/kept/ is the copy's
  # destination, and only when the copy's source is under samples/incoming/ in this bucket: the portal
  # cannot copy a customer upload, a report or a document into samples/kept/. GetObjectVersion is the read
  # of a named version, which the check and the copy source both need. The portal never reads samples/kept/: no
  # public route can download a submitted file.
  statement {
    sid       = "PutIncomingSamples"
    effect    = "Allow"
    actions   = ["s3:PutObject"]
    resources = ["${local.bucket_arn}/samples/incoming/*"]
  }

  statement {
    sid       = "KeepCheckedSamples"
    effect    = "Allow"
    actions   = ["s3:PutObject"]
    resources = ["${local.bucket_arn}/samples/kept/*"]

    # The header is "<bucket>/<key>?versionId=<id>". The pattern ends in * for the version id.
    condition {
      test     = "StringLike"
      variable = "s3:x-amz-copy-source"
      values   = ["${var.bucket_name}/samples/incoming/*"]
    }
  }

  # With s3:ListBucket, S3 answers 404 for a key that is not there. Without it the answer is 403, the same
  # as a policy or credential problem, and finalize could not tell "the file never arrived" from "we cannot
  # read the bucket". Limited to listing under samples/incoming/.
  statement {
    sid       = "TellMissingIncomingSamples"
    effect    = "Allow"
    actions   = ["s3:ListBucket"]
    resources = [local.bucket_arn]

    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["samples/incoming/*"]
    }
  }

  statement {
    sid       = "CheckIncomingSamples"
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:GetObjectVersion"]
    resources = ["${local.bucket_arn}/samples/incoming/*"]
  }

  # D3a-2: an approver previews the exact attachment copies of a dispute package before approving. The key
  # cannot tell customers apart: portal_dispute_attachment decides which copy a signed-in approver may read,
  # and the route reads only the version id that row pins. Nothing under documents/ or authorizations/.
  statement {
    sid       = "ReadDisputePackageCopies"
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:GetObjectVersion"]
    resources = ["${local.bucket_arn}/disputes/packages/*"]
  }

  # Sample audit emails: the staff notification and, once switched on, the confirmation to the submitter.
  # Only through the sender's domain identity (verified by hand in SES) or its email address identity, and
  # only as the one configured sender.
  statement {
    sid       = "SendSampleAuditEmail"
    effect    = "Allow"
    actions   = ["ses:SendEmail"]
    resources = [local.sample_audit_ses_identity_arn, local.sample_audit_ses_address_arn]

    condition {
      test     = "StringEquals"
      variable = "ses:FromAddress"
      values   = [var.sample_audit_from]
    }
  }
}

# No login profile and no access key here, the same as dd-web. Create the key with the CLI in README.md.
resource "aws_iam_user" "dd_portal" {
  name = "dd-portal"
}

resource "aws_iam_user_policy" "dd_portal" {
  name   = "dd-portal-reports"
  user   = aws_iam_user.dd_portal.name
  policy = data.aws_iam_policy_document.portal.json
}

data "aws_iam_policy_document" "worker_trust" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "worker" {
  name               = "dd-worker"
  assume_role_policy = data.aws_iam_policy_document.worker_trust.json
}

data "aws_iam_policy_document" "worker" {
  statement {
    sid       = "ReadStoredDocuments"
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["${local.bucket_arn}/documents/*"]
  }

  # Sample audit files (E3): the worker reads each file at its exact kept version. GetObjectVersion alone: a read
  # that names no version is not allowed here. Staged conversion copies (E3b-1b) are read the same way.
  statement {
    sid       = "ReadKeptSampleVersions"
    effect    = "Allow"
    actions   = ["s3:GetObjectVersion"]
    resources = ["${local.bucket_arn}/samples/kept/*", "${local.bucket_arn}/samples/converting/*"]
  }

  # Sample conversion (E3b-1b): the worker stages a prospect's files under samples/converting/<submission>/
  # (PutObject with If-None-Match and AES256), and reads a key back (GetObject) when one is already there. It moves
  # them to documents/ and reports/ only after the conversion commits, with the permissions those already have.
  statement {
    sid       = "StageSampleConversions"
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${local.bucket_arn}/samples/converting/*"]
  }

  # Sample data purge: at day 30 the worker lists every version under samples/kept/<submission>/ and, for a
  # prospect, samples/reports/<prospect>/ (E3b-1a) and samples/converting/<submission>/ (E3b-1b), deletes each
  # one permanently, and lists again to prove the prefix is empty, before the database rows go. After a conversion
  # the worker empties that customer's samples/converting/<submission>/ the same way. Only these three: never
  # documents/ or reports/, where customer files live.
  statement {
    sid       = "ListKeptSampleVersions"
    effect    = "Allow"
    actions   = ["s3:ListBucketVersions"]
    resources = [local.bucket_arn]

    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["samples/kept/*", "samples/reports/*", "samples/converting/*"]
    }
  }

  statement {
    sid       = "DeleteKeptSampleVersions"
    effect    = "Allow"
    actions   = ["s3:DeleteObjectVersion"]
    resources = [
      "${local.bucket_arn}/samples/kept/*",
      "${local.bucket_arn}/samples/reports/*",
      "${local.bucket_arn}/samples/converting/*",
    ]
  }

  # Portal uploads: the worker downloads the upload (GetObject), checks it again, and writes the exact
  # bytes it checked to documents/<customer>/<sha256>.pdf with PutObject (AES256). There is no CopyObject:
  # the upload key can be overwritten until its POST expires, so a copy could store bytes nobody checked.
  statement {
    sid       = "ReadPortalUploads"
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["${local.bucket_arn}/uploads/*"]
  }

  statement {
    sid       = "StoreCheckedUploadsInDocuments"
    effect    = "Allow"
    actions   = ["s3:PutObject"]
    resources = ["${local.bucket_arn}/documents/*"]
  }

  statement {
    sid       = "ReadDeployArtifacts"
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["${local.bucket_arn}/deploy/*"]
  }

  # The worker writes the PDF and CSV and can read them back. No DeleteObject.
  statement {
    sid     = "ReadAndWriteReports"
    effect  = "Allow"
    actions = ["s3:GetObject", "s3:PutObject"]

    resources = ["${local.bucket_arn}/reports/*"]
  }

  # Sample audit reports (E3b): a prospect's PDF and CSV go under samples/reports/ (AES256, deleted by lifecycle).
  statement {
    sid     = "ReadAndWriteSampleReports"
    effect  = "Allow"
    actions = ["s3:GetObject", "s3:PutObject"]

    resources = ["${local.bucket_arn}/samples/reports/*"]
  }

  statement {
    sid     = "ReadWorkerParameters"
    effect  = "Allow"
    actions = ["ssm:GetParameter"]

    resources = [
      "arn:aws:ssm:us-east-2:*:parameter${local.database_url_parameter}",
      "arn:aws:ssm:us-east-2:*:parameter${local.anthropic_key_parameter}",
    ]
  }

  statement {
    sid       = "DecryptParameters"
    effect    = "Allow"
    actions   = ["kms:Decrypt"]
    resources = ["*"]

    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["ssm.us-east-2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role_policy" "worker" {
  name   = "dd-worker-documents"
  role   = aws_iam_role.worker.id
  policy = data.aws_iam_policy_document.worker.json
}

resource "aws_iam_role_policy_attachment" "worker_ssm" {
  role       = aws_iam_role.worker.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "worker" {
  name = "dd-worker"
  role = aws_iam_role.worker.name
}
