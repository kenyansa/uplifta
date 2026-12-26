variable "region" {
  description = "Where everything but CloudFront lives."
  type        = string
  default     = "eu-west-1"
}

variable "alert_email" {
  description = "Who AWS writes to when the month's cost passes $5 and $10."
  type        = string

  validation {
    condition     = can(regex("^[^@[:space:]]+@[^@[:space:]]+\\.[^@[:space:]]+$", var.alert_email))
    error_message = "alert_email must be one email address."
  }
}

variable "instance_type" {
  description = "Needs 8 GB of memory and an x86 processor. A bigger one only for the batch of 100,000."
  type        = string
  default     = "m7i-flex.large"
}

variable "disk_gb" {
  description = "The disk is paid for also while the instance is stopped."
  type        = number
  default     = 30

  validation {
    condition     = var.disk_gb >= 20 && var.disk_gb <= 100
    error_message = "disk_gb must be from 20 to 100."
  }
}

variable "max_hours" {
  description = "The instance is stopped once it has run for this long."
  type        = number
  default     = 4

  validation {
    condition     = var.max_hours >= 1 && var.max_hours <= 4 && floor(var.max_hours) == var.max_hours
    error_message = "max_hours must be 1, 2, 3 or 4 (§14.2)."
  }
}

variable "anchor_retention_days" {
  description = "How long nobody, the account's owner included, can delete an audit anchor. The bucket cannot be destroyed before."
  type        = number
  default     = 30

  validation {
    condition     = var.anchor_retention_days >= 1 && var.anchor_retention_days <= 365
    error_message = "anchor_retention_days must be from 1 to 365."
  }
}

variable "recording_url" {
  description = "The demo's recording, linked from the page shown while the demo is asleep. Empty: no link."
  type        = string
  default     = ""

  validation {
    condition     = var.recording_url == "" || can(regex("^https://[^\"<>[:space:]]+$", var.recording_url))
    error_message = "recording_url must start with https://."
  }
}

variable "github_repository" {
  description = "Whose main branch may deploy, as GitHub names it in its tokens: owner@id/name@id. See: gh api repos/OWNER/NAME/actions/oidc/customization/sub"
  type        = string
  default     = "kenyansa@41355609/uplifta@1496728425"

  validation {
    condition     = can(regex("^[\\w.-]+@[0-9]+/[\\w.-]+@[0-9]+$", var.github_repository))
    error_message = "github_repository must be owner@id/name@id, without a wildcard."
  }
}
