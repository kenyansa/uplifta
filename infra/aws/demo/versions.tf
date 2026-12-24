# Uplifta's cheap AWS profile (§14.2, D12): nothing here bills by the hour
# except the one instance, and that only while it runs. See README.md.

terraform {
  required_version = "~> 1.17"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.75"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.8"
    }
  }
}

provider "aws" {
  region = var.region

  default_tags {
    tags = {
      Project = "uplifta"
      Profile = "demo"
    }
  }
}
