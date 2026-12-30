import { checkAccount } from "../../infra/aws/check-account.mjs";

function requireSetting(condition, message) {
  if (!condition) throw new Error(`Release blocked. ${message}`);
}

// AWS Budgets reports costs asynchronously. Keep the account-plan check as
// well as the earlier operator stop threshold in the portfolio runbook.
function checkBudget(aws, account, project) {
  const target = ["--account-id", account, "--budget-name", project + "-portfolio"];
  const { Budget: b } = aws("budgets", "describe-budget", ...target);
  const spend = b?.CalculatedSpend?.ActualSpend;
  requireSetting(b?.BudgetType === "COST" && b.TimeUnit === "MONTHLY" &&
    b.BudgetLimit?.Unit === "USD" && Number(b.BudgetLimit.Amount) === 1 &&
    b.CostTypes?.IncludeCredit === false && b.CostTypes.IncludeRefund === false &&
    !Object.keys(b.CostFilters ?? {}).length && !b.FilterExpression && !b.BillingViewArn,
    "Expected the account-wide monthly $1 budget before credits and refunds.");
  requireSetting(spend?.Unit === "USD" && /^\d+(\.\d+)?$/.test(spend.Amount) && Number(spend.Amount) < 0.50,
    "AWS has not reported spend below the $0.50 stop threshold.");
  const { Notifications } = aws("budgets", "describe-notifications-for-budget", ...target);
  for (const percent of [25, 50, 90]) {
    requireSetting(Notifications?.some(n => n.NotificationType === "ACTUAL" &&
      n.ComparisonOperator === "GREATER_THAN" && (n.ThresholdType ?? "PERCENTAGE") === "PERCENTAGE" &&
      n.Threshold === percent), `Missing the ${percent}% actual-cost notification.`);
  }
}

export function preflight(aws, env) {
  const { DEPLOY_PROFILE: profile, LAMBDA_FUNCTION_NAME: fn, APP_URL: url } = env;
  requireSetting(["portfolio", "personal"].includes(profile) && /^https:\/\/[a-z0-9.-]+$/.test(url) &&
    /^[a-zA-Z0-9_-]+-agent$/.test(fn) && /^[A-Z0-9]+$/.test(env.CLOUDFRONT_DISTRIBUTION_ID ?? "") &&
    [env.WEB_BUCKET, env.ARTIFACTS_BUCKET].every(b => b && /^[a-z0-9.-]+$/.test(b)) &&
    env.WEB_BUCKET !== env.ARTIFACTS_BUCKET, "Invalid target settings.");
  const config = aws("lambda", "get-function-configuration", "--function-name", fn,
    "--query", "{revision:RevisionId,portfolio:Environment.Variables.PORTFOLIO_DEMO,advisor:Environment.Variables.HOSTED_ADVISOR,auth:Environment.Variables.AUTH_MODE,memory:MemorySize,timeout:Timeout,vpc:VpcConfig.VpcId}");
  requireSetting(config.revision, "Missing Lambda configuration revision.");
  if (profile === "personal") {
    requireSetting(["false", null].includes(config.portfolio), "Expected a personal deployment.");
    return config.revision;
  }

  const account = aws("sts", "get-caller-identity", "--query", "Account");
  const project = fn.replace(/-agent$/, "");
  checkAccount(aws("freetier", "get-account-plan-state"), account);
  requireSetting(env.AWS_REGION === "us-east-1" && env.WEB_BUCKET === `${project}-web-${account}` &&
    env.ARTIFACTS_BUCKET === `${project}-artifacts-${account}`, "Bucket or region differs from the portfolio stack.");
  requireSetting(config.portfolio === "true" && config.advisor === "true" && config.auth === "cognito" &&
    !config.vpc && config.memory > 0 && config.memory <= 512 && config.timeout > 0 && config.timeout <= 30,
    "Unexpected portfolio runtime, network or resource limits.");
  requireSetting(aws("lambda", "get-function-concurrency", "--function-name", fn).ReservedConcurrentExecutions === 1,
    "Portfolio traffic is disabled or the Lambda concurrency limit has changed.");
  const distribution = aws("cloudfront", "get-distribution", "--id", env.CLOUDFRONT_DISTRIBUTION_ID,
    "--query", "Distribution.{domain:DomainName,enabled:DistributionConfig.Enabled,status:Status}");
  requireSetting(distribution.enabled && distribution.status === "Deployed" && url === "https://" + distribution.domain,
    "The CloudFront distribution is not ready at the configured address.");
  checkBudget(aws, account, project);
  const name = project + "-agent-turn-error-rate";
  const { MetricAlarms } = aws("cloudwatch", "describe-alarms", "--alarm-names", name, "--alarm-types", "MetricAlarm");
  requireSetting(MetricAlarms?.some(alarm => alarm.AlarmName === name && alarm.ActionsEnabled &&
    ["OK", "INSUFFICIENT_DATA"].includes(alarm.StateValue) &&
    ["Turns", "TurnErrors"].every(metric => alarm.Metrics?.some(m =>
      m.MetricStat?.Metric?.Namespace === project + "/Agent" && m.MetricStat.Metric.MetricName === metric))),
    "The agent error alarm is missing, disabled, misconfigured or in alarm.");
  return config.revision;
}
