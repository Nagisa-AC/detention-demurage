variable "upload_origin" {
  type        = string
  description = "The one browser origin allowed to PUT a PDF. No wildcard."
  default     = "https://detention-demurage.vercel.app"

  validation {
    condition     = can(regex("^https://[a-z0-9.-]+$", var.upload_origin)) && !strcontains(var.upload_origin, "*")
    error_message = "upload_origin must be one https origin and must not contain a wildcard."
  }
}

variable "portal_upload_origins" {
  type        = list(string)
  description = "Customer portal origins allowed to POST an upload to the bucket. https, no path, no wildcard."

  validation {
    condition = length(var.portal_upload_origins) > 0 && alltrue([
      for origin in var.portal_upload_origins : can(regex("^https://[a-z0-9.-]+$", origin)) && !strcontains(origin, "*")
    ])
    error_message = "portal_upload_origins must be one or more https origins with no path and no wildcard."
  }
}

variable "bucket_name" {
  type        = string
  description = "Private document bucket in us-east-2. The name is global."

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$", var.bucket_name))
    error_message = "bucket_name must be a DNS-style S3 name."
  }
}

variable "vpc_id" {
  type        = string
  description = "VPC for the worker security group. Use the default VPC if you have no other."
}

variable "subnet_id" {
  type        = string
  description = "Public subnet for the worker. The instance is given a public IPv4 address."
}

variable "ami_id" {
  type        = string
  description = "Amazon Linux 2023 arm64 AMI in us-east-2. Look up the current id at apply; do not bake an image."
}

variable "portal_email_from" {
  type        = string
  description = "Verified SES address Cognito uses to send portal email codes. No display name: the pool adds Tidemark as the name."

  validation {
    condition     = can(regex("^[^@[:space:]]+@[^@[:space:]]+\\.[^@[:space:]]+$", var.portal_email_from))
    error_message = "portal_email_from must be one email address."
  }
}

variable "portal_host" {
  type        = string
  description = "Hostname of the future customer portal. Passkeys are bound to this host. No scheme, no path, no wildcard."

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$", var.portal_host))
    error_message = "portal_host must be a lowercase hostname, with no scheme and no wildcard."
  }
}

variable "sample_audit_from" {
  type        = string
  description = "The one address sample audit emails are sent from, such as audits@example.com. Its domain must be a verified SES domain identity in us-east-2 (verified by hand, not by Terraform). dd-portal may send only as this address. No display name."

  validation {
    condition     = can(regex("^[^@[:space:]]+@[a-z0-9.-]+\\.[a-z]{2,}$", var.sample_audit_from))
    error_message = "sample_audit_from must be one email address with a lowercase domain."
  }
}

variable "dispute_from" {
  type        = string
  description = "The one address dd-web sends dispute emails from (D3a-2: customer notices only; D3a-3 adds carrier emails), such as audits@example.com. Its domain must be a verified SES domain identity in us-east-2 (verified by hand, not by Terraform). No display name."

  validation {
    condition     = can(regex("^[^@[:space:]]+@[a-z0-9.-]+\\.[a-z]{2,}$", var.dispute_from))
    error_message = "dispute_from must be one email address with a lowercase domain."
  }
}
