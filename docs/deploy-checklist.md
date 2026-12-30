# Operator checklist for a hosted deployment

The [public static demo](https://diet428vkdg66.cloudfront.net/) has its own [hosting guide](../infra/static-site/README.md). For the closed, live-query portfolio, follow the [guided portfolio runbook](portfolio-deployment.md). The following checklist covers the separate private, model-backed configuration, which requires `portfolio = false` in both Terraform roots.

## Account, identity and data

- Select the AWS account and region, arrange Terraform state and locking, and review the planned resources and their costs. The deploy workflow uses GitHub OIDC. Supply the deploy role ARN as the GitHub Actions secret `AWS_ROLE_ARN`. Limit its trust to this repository and its deployment branch. [OIDC configuration](../infra/aws/oidc.tf)
- Supply a hosted Postgres URL with TLS, pgvector, and connectivity from Lambda. Use a separate migration identity. In a dedicated synthetic database, generate the book with `make seed-advisor` and run `npm run db:seed --workspace agent` from the repository root with the migration `DATABASE_URL`. The seed command applies the versioned migrations before loading records. Keep runtime credentials under separate access control. Configure `DB_APP_ROLE` and `DB_RO_ROLE` with RLS enforced and the read-only role limited to the advisor views.
- Identify the Cognito user pool, app client and test user. Terraform outputs `cognito_user_pool_id` and `cognito_client_id`. Confirm that the deployed verifier uses these IDs and that each login's Cognito subject maps to its intended `advisors.auth_subject`, including the synthetic demo identity. Check isolation with two different advisor identities.
- Supply the Anthropic API key and the synthetic demo user’s password as SecureStrings beneath `terraform output -raw ssm_prefix`, named `anthropic-api-key` and `demo-password`. Set a provider-side spend limit. Terraform configures the CloudFront origin verification secret. Protect the Terraform state as sensitive.

## Hosted advisor configuration

Keep `hosted_advisor = false` until the dedicated PostgreSQL database is reachable from Lambda, has pgvector and has migrations through `015_shared_usage.sql`. The database is managed separately from this Terraform stack. Apply migrations with the migration identity. The runtime login needs inherited access to `ledgerlens_app` and permission to switch to `ledgerlens_ro` for warehouse queries. Check both roles against the synthetic data before rollout.

For the configured demo user, create the following five SSM SecureStrings under the stack's `ssm_prefix`. Store each value outside Terraform, GitHub variables and the Lambda bundle.

| Suffix | Runtime setting | Required value |
|---|---|---|
| `anthropic-api-key` | `ANTHROPIC_API_KEY` | Key for the budgeted workspace |
| `demo-password` | `DEMO_PASSWORD` | Cognito demo password when `DEMO_USERNAME` is configured |
| `database-url` | `DATABASE_URL` | Postgres connection URL for the runtime login with `sslmode=verify-full` |
| `db-app-role` | `DB_APP_ROLE` | `ledgerlens_app` |
| `db-ro-role` | `DB_RO_ROLE` | `ledgerlens_ro` |

Setting `hosted_advisor = true` enables access to the three database parameters for the Lambda execution role. On cold start the app fetches them together, requires Cognito and validates the database settings. Publish a new Lambda version after changing the parameters. Verify `/api/auth/config` reports `advisorMode: true` and `/api/ready` reports ready before testing authenticated requests. [Lambda settings](../infra/aws/lambda.tf) · [SSM loader](../agent/src/lib/ssm.ts)

## Shared usage checks

All advisor instances using the same database share a rolling hourly limit per advisor and daily token limits per advisor and across the deployment. A chat or document extraction reserves `TASK_BUDGET_TOKENS` (default 64,000) against both daily limits before model work. Set each daily limit high enough for a full reservation. A duplicate chat rejected before execution releases its reservation. A replayed upload skips extraction. A failed admission check returns HTTP 503 and an exhausted allowance returns HTTP 429.

Usage is charged to the UTC day the work started. Completed work replaces the reservation with reported input, output and cache usage. Interrupted work retains at least the reservation. A lost worker or failed settlement leaves the reservation charged until the daily reset. The working budget is checked between model calls, so a single call can exceed the reservation. Keep the provider spending limit in place. Personal mode uses in-memory limits. [Shared limiter](../agent/src/db/usage-limiter.ts) · [Migration](../agent/src/db/migrations/015_shared_usage.sql)

Before enabling any public advisor deployment, exercise concurrent chat and upload limits across two running instances, reconnect after replacing one instance, and verify the live Cognito mappings, alarms and rollback. Complete fresh validation with unseen questions. [Phase 8 results](phase8-results.md)

## Release inputs and trigger

Set repository variables `APP_URL`, `WEB_BUCKET`, `ARTIFACTS_BUCKET`, `LAMBDA_FUNCTION_NAME` and `CLOUDFRONT_DISTRIBUTION_ID` from the matching Terraform outputs. Set `AWS_REGION` if different from the workflow default of `us-east-1`. Verify the reviewed SHA, green CI, the current live Lambda alias version and a restorable frontend build.

The deploy job requires `DEPLOY_ENABLED=true` and an explicit `DEPLOY_PROFILE`. The original `personal` profile accepts successful CI on `main` or a manual dispatch. The `portfolio` profile accepts only a manual dispatch from `main`. Keep the gate disabled until provisioning, rollback, budget and smoke-test preparations are complete. [Workflow](../.github/workflows/deploy.yml)

## Verify and roll back

1. Confirm green CI for the reviewed commit and apply the reviewed deployment-role changes before using the [workflow](../.github/workflows/deploy.yml). The [preflight](../scripts/release/preflight.mjs) checks the target Lambda configuration before writes. For portfolio deployments it also checks the account, budget, alarms, CloudFront distribution and concurrency. Run `node scripts/release/deploy.mjs check` with the release inputs exported to perform just these reads.
2. Each release ID consists of the commit SHA, GitHub run ID and attempt, separated by hyphens. Static assets go under `releases/<release-id>/` in the web bucket. The [release script](../scripts/release/deploy.mjs) saves the previous entry page and Lambda version in the private artifacts bucket before switching either. It uses the recorded Lambda revision and S3 ETag to detect conflicting changes, waits for CloudFront invalidation, then compares the live entry page and assets with the build.
3. The smoke test verifies readiness, sign-in and a streamed answer with a citation. Portfolio mode runs a predefined query with zero model iterations. A private personal deployment makes a billable model request. Include this in the operator's model budget.
4. On failure the workflow attempts to restore the previous Lambda alias and entry page and invalidate CloudFront again. The first release restores the bootstrap alias and removes only the failed entry page. Check both the rollback log and the live site. A failed release still fails the workflow after successful recovery.

### Recovery after runner loss

If the runner stopped after activation, inspect the private `releases/<release-id>/rollback.json` snapshot and confirm that no newer deployment is in progress. Restore from the same repository revision with the matching AWS identity, region and original deployment inputs. Export `COMMIT_SHA` and `RELEASE_ID` for the failed deployment and set `RUNNER_TEMP` to an empty private working directory. Run `node scripts/release/deploy.mjs recover`. This command changes the live deployment. It checks the snapshot's target, restores the recorded release pair and verifies the result. It refuses to overwrite an unrelated Lambda version or page. Investigate any partial recovery before retrying.

Keep previous release assets and Lambda versions available while an old browser cache or retained snapshot may still refer to them. Private snapshots and Lambda ZIPs expire after 30 days. Public asset prefixes are retained. Portfolio releases pause for a storage review before the web bucket would exceed 64 MiB. If a snapshot is unavailable, recover the recorded good build from the original commit and confirm the correct asset prefix before restoring the entry page.
