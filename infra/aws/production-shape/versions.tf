# The shape a real organisation would run (§14.2): written and checked, not applied.
# See README.md.

terraform {
  required_version = "~> 1.17"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.75"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.7"
    }
  }
}

provider "aws" {
  region = var.region

  default_tags {
    tags = {
      Project = "uplifta"
      Profile = "production-shape"
    }
  }
}
