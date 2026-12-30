locals {
  metric_namespace = "${var.project_name}/Agent"
  alarm_actions    = var.alarm_topic_arn == "" ? [] : [var.alarm_topic_arn]

  turn_metrics = merge({
    Turns      = { filter = "{ $.msg = \"Agent turn finished\" }", value = "1" }
    TurnErrors = { filter = "{ ($.msg = \"Agent turn finished\") && ($.turn_error = 1) }", value = "1" }
    }, var.portfolio ? {} : {
    ChatCostUsd = { filter = "{ ($.msg = \"Agent turn finished\") && ($.cost_usd >= 0) }", value = "$.cost_usd" }
  })
}

resource "aws_cloudwatch_log_metric_filter" "turn" {
  for_each       = local.turn_metrics
  name           = "${var.project_name}-${each.key}"
  log_group_name = aws_cloudwatch_log_group.agent.name
  pattern        = each.value.filter

  metric_transformation {
    name          = each.key
    namespace     = local.metric_namespace
    value         = each.value.value
    default_value = 0
  }
}

resource "aws_cloudwatch_metric_alarm" "agent_error_rate" {
  alarm_name          = "${var.project_name}-agent-turn-error-rate"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 2
  datapoints_to_alarm = 2
  threshold           = var.turn_error_rate_alarm_percent
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  alarm_description   = "Chat turn failure rate over two five-minute windows with at least 10 turns each."

  metric_query {
    id          = "rate"
    expression  = "IF(turns >= 10, 100 * FILL(errors, 0) / turns, 0)"
    label       = "Turn error rate (%)"
    return_data = true
  }

  metric_query {
    id = "turns"
    metric {
      metric_name = "Turns"
      namespace   = local.metric_namespace
      period      = 300
      stat        = "Sum"
    }
  }

  metric_query {
    id = "errors"
    metric {
      metric_name = "TurnErrors"
      namespace   = local.metric_namespace
      period      = 300
      stat        = "Sum"
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "daily_agent_spend" {
  count               = var.portfolio ? 0 : 1
  alarm_name          = "${var.project_name}-daily-agent-chat-spend"
  namespace           = local.metric_namespace
  metric_name         = "ChatCostUsd"
  period              = 86400
  statistic           = "Sum"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  threshold           = var.daily_agent_spend_alarm_usd
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  alarm_description   = "Estimated daily Anthropic chat token usage in USD."
}
