variable "region" {
  description = "Where everything but CloudFront lives."
  type        = string
  default     = "eu-west-1"
}

variable "domain" {
  description = "The organisation's domain. The apps are at connect., admin. and field. under it."
  type        = string

  validation {
    condition     = can(regex("^([a-z0-9-]+\\.)+[a-z]{2,}$", var.domain))
    error_message = "domain must be a name such as uplifta.example."
  }
}

variable "zone_id" {
  description = "The Route 53 zone of that domain."
  type        = string
}

variable "image" {
  description = "Our services' image, by digest: a tag could be moved to another one."
  type        = string

  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.image))
    error_message = "image must end with @sha256: and the digest."
  }
}

variable "service_public_keys" {
  description = "SERVICE_PUBLIC_KEYS: with these, services check each other's tokens. Not secret."
  type        = string
}

variable "rabbitmq_first_password" {
  description = "Amazon MQ wants one to begin with, and Terraform's state keeps it. Change it at once (README.md)."
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.rabbitmq_first_password) >= 24 && !can(regex("[,:=[:space:]]", var.rabbitmq_first_password))
    error_message = "rabbitmq_first_password needs 24 characters or more, and no comma, colon, equals sign or space."
  }
}

variable "help_number" {
  description = "The free hotline that beneficiaries are told (§9.2 KYB-7)."
  type        = string
}

variable "ussd_code" {
  description = "What beneficiaries dial."
  type        = string
}

variable "anchor_retention_days" {
  description = "How long nobody, the account's owner included, can delete an audit anchor."
  type        = number
  default     = 2555

  validation {
    condition     = var.anchor_retention_days >= 365
    error_message = "anchor_retention_days must be a year or more."
  }
}

variable "log_retention_days" {
  description = "CloudWatch keeps our logs for so long. They hold no personal data (§5.5)."
  type        = number
  default     = 90
}
