# AWS deployment configuration

Terraform defines a private S3 frontend behind CloudFront and an SSE-capable Lambda Function URL for the Hono API. Cognito authenticates users. Lambda reads the Anthropic key and optional demo password from SSM Parameter Store on cold start. The GitHub Actions workflow builds a SHA-tagged Lambda bundle and updates the live alias. There is no public hosted demo.

| Component | Current behavior |
|---|---|
| CloudFront and S3 | CloudFront serves the React frontend and routes API requests to Lambda. The web bucket is private. CloudFront forwards a verification header to the API origin. |
| Lambda and Cognito | Node.js 22 streams responses. The packaged synthetic DuckDB warehouse supports the personal-finance flow. The verifier uses the configured pool and client. |
| Advisor Postgres | Local Compose provisions Postgres with pgvector. The AWS configuration does not provision an advisor database or connect it to Lambda. Plan the secret injection, network access, migrations, runtime roles and Cognito subject mapping before an advisor launch. |
| Telemetry | JSON turn logs feed CloudWatch metrics for turn count, errors and estimated model cost. Configure `daily_agent_spend_alarm_usd`, `turn_error_rate_alarm_percent` and an optional `alarm_topic_arn`. Alarms notify operators. Usage counters are local to each Lambda instance. |
| Rollback | On a failed post-deploy smoke test, the workflow can restore the previous Lambda alias. The frontend requires an operator to restore its previous build and invalidate CloudFront. |

## Preparing the configuration

1. Identify the AWS account, region, state bucket and lock table. [Bootstrap configuration](bootstrap/main.tf)
2. Prepare local copies of [backend.hcl.example](backend.hcl.example) and [terraform.tfvars.example](terraform.tfvars.example). Review the plan, especially the GitHub OIDC trust configuration, cloud resources and service charges. Keep secret values out of Terraform variables and commits.
3. Run local static validation with `terraform fmt -check -recursive`, `terraform init -backend=false` and `terraform validate` from this directory. These are the checks performed by CI. Cloud resource provisioning and a deployed smoke test are separate operator actions.
4. Follow the [deployment checklist](../../docs/deploy-checklist.md) for identity, secrets, launch blockers, release inputs, the workflow gate and recovery. The [agent guide](../../agent/README.md#reliability-and-telemetry) covers optional OTLP configuration.

See the [workflow](../../.github/workflows/deploy.yml) for the commands that publish an approved revision and [Terraform outputs](outputs.tf) for the names used in the checklist.
