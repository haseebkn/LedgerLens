# AWS deployment configuration

**The [public static site](../static-site/README.md) is separate from this stack.** For live queries, start with the [portfolio runbook](../../docs/portfolio-deployment.md). Both Terraform roots default to `portfolio = true`. This configuration requires an active AWS Free account plan. Its CloudFront and public Lambda access are disabled until an explicit opening. Use separate state for the portfolio. An existing private installation must explicitly select `portfolio = false` in both roots to retain its configuration.

Terraform defines a private S3 frontend behind CloudFront and a streaming Lambda Function URL for the Hono API. Cognito authenticates users. Lambda reads the database settings and demo password from SSM on cold start. Only private deployments can request the Anthropic key. The release workflow builds a SHA-tagged Lambda bundle and updates the live alias.

| Component | Current behavior |
|---|---|
| CloudFront and S3 | CloudFront serves the React frontend and routes API requests to Lambda. The web bucket is private. CloudFront forwards a verification header to the API origin. |
| Lambda and Cognito | Node.js 22 streams responses. The packaged synthetic DuckDB warehouse supports the personal-finance flow. The verifier uses the configured pool and client. |
| Advisor Postgres | Portfolio mode uses two SecureStrings and a dedicated login with direct grants. The [private advisor configuration](../../docs/deploy-checklist.md#hosted-advisor-configuration) uses five. Both require PostgreSQL, pgvector and migrations through 015. |
| Telemetry | JSON turn logs feed CloudWatch metrics for turn count and errors. Only the private agent reports model spend. Portfolio billing notifications come from AWS Budgets. Advisor instances share quota reservations in PostgreSQL. |
| Rollback | The workflow snapshots the entry page and Lambda version, checks the published files through CloudFront and restores both on failure. The [recovery procedure](../../docs/deploy-checklist.md#recovery-after-runner-loss) covers a lost runner. |

## Preparing the configuration

1. Identify the AWS account, region, state bucket and lock table. [Bootstrap configuration](bootstrap/main.tf)
2. Prepare local copies of [backend.hcl.example](backend.hcl.example) and [terraform.tfvars.example](terraform.tfvars.example). Review the plan, especially the GitHub OIDC trust configuration, cloud resources and service charges. Keep secret values out of Terraform variables and commits.
3. Run local static validation with `terraform fmt -check -recursive`, `terraform init -backend=false` and `terraform validate` from this directory. These are the checks performed by CI. Cloud resource provisioning and a deployed smoke test are separate operator actions.
4. Follow the [deployment checklist](../../docs/deploy-checklist.md) for identity, secrets, launch blockers, release inputs, the workflow gate and recovery. The [agent guide](../../agent/README.md#reliability-and-telemetry) covers optional OTLP configuration.

See the [workflow](../../.github/workflows/deploy.yml) for the commands that publish an approved revision and [Terraform outputs](outputs.tf) for the names used in the checklist.
