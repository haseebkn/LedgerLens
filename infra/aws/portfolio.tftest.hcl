mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_cloudfront_cache_policy" {
    defaults = { id = "11111111-1111-1111-1111-111111111111" }
  }
  mock_data "aws_cloudfront_origin_request_policy" {
    defaults = { id = "22222222-2222-2222-2222-222222222222" }
  }
}
mock_provider "aws" {
  alias = "us_east_1"
}
mock_provider "archive" {}
mock_provider "random" {}
mock_provider "external" {
  mock_data "external" {
    defaults = { result = { account = "123456789012" } }
  }
}

variables {
  budget_email = "operator@example.test"
}

run "portfolio_starts_closed" {
  command = plan
  assert {
    condition = (
      !aws_cloudfront_distribution.main.enabled &&
      length(aws_lambda_permission.function_url) == 0 &&
      length(aws_lambda_permission.function_url_invoke) == 0 &&
      aws_lambda_function.agent.reserved_concurrent_executions == 0
    )
    error_message = "Portfolio must start with no traffic."
  }
  assert {
    condition = (
      tonumber(aws_budgets_budget.portfolio[0].limit_amount) == 1 &&
      aws_budgets_budget.portfolio[0].time_unit == "MONTHLY" &&
      !aws_budgets_budget.portfolio[0].cost_types[0].include_credit &&
      toset([for n in aws_budgets_budget.portfolio[0].notification : n.threshold]) == toset([25, 50, 90])
    )
    error_message = "Require account alerts before the monthly dollar threshold."
  }
}

run "limited_traffic" {
  command = plan
  variables {
    portfolio_open = true
    turns_per_hour = 500
    github_repo    = "example/LedgerLens"
  }
  assert {
    condition = (
      length(aws_iam_role_policy.github_deploy) == 1 &&
      length(aws_cloudwatch_metric_alarm.daily_agent_spend) == 0 &&
      aws_cloudwatch_metric_alarm.agent_error_rate.alarm_name == "${var.project_name}-agent-turn-error-rate" &&
      aws_budgets_budget.portfolio[0].name == "${var.project_name}-portfolio" &&
      aws_lambda_function.agent.function_name == "${var.project_name}-agent" &&
      aws_s3_bucket.web.bucket == "${var.project_name}-web-123456789012" &&
      aws_s3_bucket.artifacts.bucket == "${var.project_name}-artifacts-123456789012"
    )
    error_message = "The deploy preflight must resolve the stack's alert and bucket names."
  }
  assert {
    condition = (
      aws_cloudfront_distribution.main.enabled &&
      aws_lambda_function.agent.reserved_concurrent_executions == 1 &&
      aws_lambda_function.agent.memory_size <= 512 && aws_lambda_function.agent.timeout <= 30 &&
      length(aws_lambda_function.agent.vpc_config) == 0 &&
      aws_lambda_function.agent.environment[0].variables["PORTFOLIO_DEMO"] == "true" &&
      aws_lambda_function.agent.environment[0].variables["HOSTED_ADVISOR"] == "true" &&
      aws_lambda_function.agent.environment[0].variables["TURNS_PER_HOUR"] == "20" &&
      toset(local.agent_parameters) == toset(["demo-password", "database-url"])
    )
    error_message = "Guided portfolio requires a bounded Lambda outside the VPC with no model secrets."
  }
}

run "reject_missing_alert_address" {
  command = plan
  variables {
    budget_email = ""
  }
  expect_failures = [aws_budgets_budget.portfolio]
}

run "private_advisor_keeps_its_settings" {
  command = plan
  variables {
    portfolio      = false
    hosted_advisor = true
  }
  assert {
    condition = (
      length(aws_budgets_budget.portfolio) == 0 && length(data.external.account_plan) == 0 &&
      toset(local.agent_parameters) == toset(["anthropic-api-key", "demo-password", "database-url", "db-app-role", "db-ro-role"]) &&
      aws_lambda_function.agent.environment[0].variables["PORTFOLIO_DEMO"] == "false"
    )
    error_message = "Keep the existing private stack separate from the public demo."
  }
}
