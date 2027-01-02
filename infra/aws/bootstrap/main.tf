# One-time setup of the remote state for infra/aws: an encrypted, versioned,
# private S3 bucket and a DynamoDB lock table. This small stack keeps its
# own (local) state; it holds no secrets.
#
#   Follow ../README.md to check the account and review the bootstrap plan.
#
# Then copy ../backend.hcl.example to ../backend.hcl with the outputs.

terraform {
  required_version = ">= 1.7"

  required_providers {
    external = {
      source  = "hashicorp/external"
      version = "~> 2.3"
    }
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.75"
    }
  }
}

provider "aws" {
  region = var.aws_region
}

variable "aws_region" {
  type    = string
  default = "us-east-1"
}

variable "portfolio" {
  description = "Check the account before creating portfolio state resources."
  type        = bool
  default     = true
}

variable "project_name" {
  type    = string
  default = "financial-context"
}

data "aws_caller_identity" "current" {}

data "external" "account_plan" {
  count   = var.portfolio ? 1 : 0
  program = ["node", "${path.module}/../check-account.mjs", "--bootstrap"]
  query   = { account = data.aws_caller_identity.current.account_id }
}

resource "aws_s3_bucket" "state" {
  depends_on = [data.external.account_plan]
  bucket     = "${var.project_name}-tfstate-${data.aws_caller_identity.current.account_id}"

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "state" {
  bucket = aws_s3_bucket.state.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "state" {
  bucket = aws_s3_bucket.state.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_public_access_block" "state" {
  bucket                  = aws_s3_bucket.state.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_dynamodb_table" "lock" {
  depends_on   = [data.external.account_plan]
  name         = "${var.project_name}-tflock"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "LockID"

  attribute {
    name = "LockID"
    type = "S"
  }
}

output "state_bucket" {
  value = aws_s3_bucket.state.bucket
}

output "lock_table" {
  value = aws_dynamodb_table.lock.name
}
