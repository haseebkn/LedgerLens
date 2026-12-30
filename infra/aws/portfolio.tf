# Budgets are delayed. For a strict sub-dollar ceiling, only use an AWS
# Free account plan that closes at expiry instead of billing overages.
locals {
  advisor_enabled = var.portfolio || var.hosted_advisor
  serving         = !var.portfolio || var.portfolio_open
}

data "external" "account_plan" {
  count   = var.portfolio ? 1 : 0
  program = ["node", "${path.module}/check-account.mjs"]
  query   = { account = data.aws_caller_identity.current.account_id }
}

resource "aws_budgets_budget" "portfolio" {
  count        = var.portfolio ? 1 : 0
  name         = "${var.project_name}-portfolio"
  budget_type  = "COST"
  limit_amount = "1.00"
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  # Watch the whole account so unrelated use of shared allowances also counts.
  cost_types {
    include_credit = false
    include_refund = false
  }

  dynamic "notification" {
    for_each = [25, 50, 90]
    content {
      comparison_operator        = "GREATER_THAN"
      notification_type          = "ACTUAL"
      threshold                  = notification.value
      threshold_type             = "PERCENTAGE"
      subscriber_email_addresses = [var.budget_email]
    }
  }

  lifecycle {
    precondition {
      condition     = data.external.account_plan[0].result.account == data.aws_caller_identity.current.account_id
      error_message = "The AWS CLI and Terraform must use the same eligible account."
    }
    precondition {
      condition     = can(regex("^[^ @]+@[^ @]+[.][^ @]+$", var.budget_email))
      error_message = "Supply TF_VAR_budget_email for the three monthly billing alerts."
    }
    precondition {
      condition     = var.aws_region == "us-east-1" && var.domain_name == "" && var.route53_zone_id == "" && var.demo_username != ""
      error_message = "Use the CloudFront hostname, a demo login and the us-east-1 region for this portfolio."
    }
  }
}
