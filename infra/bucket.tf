resource "aws_s3_bucket" "documents" {
  bucket = var.bucket_name
}

resource "aws_s3_bucket_public_access_block" "documents" {
  bucket                  = aws_s3_bucket.documents.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "documents" {
  bucket = aws_s3_bucket.documents.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "documents" {
  bucket = aws_s3_bucket.documents.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_versioning" "documents" {
  bucket = aws_s3_bucket.documents.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "documents" {
  bucket     = aws_s3_bucket.documents.id
  depends_on = [aws_s3_bucket_versioning.documents]

  rule {
    id     = "incoming-expire"
    status = "Enabled"

    filter {
      prefix = "incoming/"
    }

    expiration {
      days = 1
    }

    noncurrent_version_expiration {
      noncurrent_days = 1
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }

  # Portal uploads are copied onto documents/ by the worker. Nothing deletes the upload, so it expires.
  # Seven days leaves room for a stopped worker. A queued upload older than that is refused as missing.
  rule {
    id     = "uploads-expire"
    status = "Enabled"

    filter {
      prefix = "uploads/"
    }

    expiration {
      days = 7
    }

    noncurrent_version_expiration {
      noncurrent_days = 1
    }
  }

  # Public sample audit uploads, as the browser posted them. Finalize copies each checked file to
  # samples/kept/ within minutes, so nothing needs these after a day.
  rule {
    id     = "samples-incoming-expire"
    status = "Enabled"

    filter {
      prefix = "samples/incoming/"
    }

    expiration {
      days = 1
    }

    noncurrent_version_expiration {
      noncurrent_days = 1
    }
  }

  # The checked copies. Deleted 30 days after the copy was made. On this versioned bucket that adds a
  # delete marker, and the data itself goes one day later, so a file is gone about 31 days after it was
  # sent (S3 runs lifecycle once a day). A conversion (E3b-1b) copies a prospect's files to
  # samples/converting/ and then to documents/ before then, so a converted customer's files are kept.
  # samples/converting/ has no lifecycle rule: the day-30 purge or the conversion's own move deletes it.
  # The one-day noncurrent rule cannot remove a checked copy early: nothing is ever signed for this
  # prefix and the bucket policy refuses any write here that is not a server-side copy, so a kept key
  # has one version until it expires.
  # Sample audit reports (E3b). A private link opens one for at most 13 days after it was built, so the
  # files are deleted after 14. Overwrites leave noncurrent versions, which go a day later.
  rule {
    id     = "samples-reports-expire"
    status = "Enabled"

    filter {
      prefix = "samples/reports/"
    }

    expiration {
      days = 14
    }

    noncurrent_version_expiration {
      noncurrent_days = 1
    }
  }

  rule {
    id     = "samples-kept-expire"
    status = "Enabled"

    filter {
      prefix = "samples/kept/"
    }

    expiration {
      days = 30
    }

    noncurrent_version_expiration {
      noncurrent_days = 1
    }
  }
}

data "aws_iam_policy_document" "documents_tls" {
  statement {
    sid     = "DenyInsecureTransport"
    effect  = "Deny"
    actions = ["s3:*"]

    resources = [
      local.bucket_arn,
      "${local.bucket_arn}/*",
    ]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }

  # A portal upload or a sample audit file must ask for AES256. The presigned POST sends the field, and so
  # does the copy to samples/kept/. Anything without it is denied.
  statement {
    sid     = "DenyUploadWithoutAes256"
    effect  = "Deny"
    actions = ["s3:PutObject"]

    resources = [
      "${local.bucket_arn}/uploads/*",
      "${local.bucket_arn}/samples/*",
    ]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "StringNotEquals"
      variable = "s3:x-amz-server-side-encryption"
      values   = ["AES256"]
    }
  }

  # samples/kept/ holds the exact versions the sample audit check passed. Only a server-side copy may
  # write there: a plain PUT or a browser POST carries no x-amz-copy-source and is denied, whoever sends it.
  statement {
    sid     = "DenyKeptSamplePutWithoutCopySource"
    effect  = "Deny"
    actions = ["s3:PutObject"]

    resources = ["${local.bucket_arn}/samples/kept/*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "Null"
      variable = "s3:x-amz-copy-source"
      values   = ["true"]
    }
  }

  # Kept sample copies are write-once. The portal's CopyObject sends If-None-Match: *, so S3 refuses it
  # when the key already holds an object. A write without the header is denied here, whoever sends it,
  # so no copy can put a second version on top of the one a SampleFile row names.
  statement {
    sid     = "DenyKeptSamplePutWithoutIfNoneMatch"
    effect  = "Deny"
    actions = ["s3:PutObject"]

    resources = ["${local.bucket_arn}/samples/kept/*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "Null"
      variable = "s3:if-none-match"
      values   = ["true"]
    }
  }

  # CopyObject sends If-None-Match. A plain PUT onto evidence/ does not, and is denied.
  statement {
    sid     = "DenyEvidencePutWithoutIfNoneMatch"
    effect  = "Deny"
    actions = ["s3:PutObject"]

    resources = ["${local.bucket_arn}/evidence/*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "Null"
      variable = "s3:if-none-match"
      values   = ["true"]
    }
  }
}

# The browser PUT sends content-length, content-type, and x-amz-checksum-sha256.
# host is signed too, and the browser sets it. The other x-amz-* values are query parameters.
resource "aws_s3_bucket_cors_configuration" "documents" {
  bucket = aws_s3_bucket.documents.id

  cors_rule {
    allowed_origins = [var.upload_origin]
    allowed_methods = ["PUT"]
    allowed_headers = [
      "content-length",
      "content-type",
      "x-amz-checksum-sha256",
    ]
    max_age_seconds = 3000
  }

  # The customer portal posts a presigned form straight to S3. POST only, from the portal origins.
  # The policy inside the form fixes the key, the content type, the size range and the encryption.
  cors_rule {
    allowed_origins = var.portal_upload_origins
    allowed_methods = ["POST"]
    allowed_headers = []
    max_age_seconds = 3000
  }
}

resource "aws_s3_bucket_policy" "documents" {
  bucket = aws_s3_bucket.documents.id
  policy = data.aws_iam_policy_document.documents_tls.json

  depends_on = [aws_s3_bucket_public_access_block.documents]
}
