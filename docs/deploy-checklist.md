# Operator checklist for a hosted deployment

There is no public hosted LedgerLens demo. **For the sub-dollar portfolio, follow the [guided portfolio runbook](portfolio-deployment.md).** It needs neither a Claude key nor a personal-finance warehouse. The following checklist covers the separate private, model-backed configuration, which requires `portfolio = false` in both Terraform roots.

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

1. Before publishing, retain the complete previous `web/dist` and its commit SHA outside the live web bucket. The workflow stores SHA-tagged Lambda ZIPs. Its frontend upload uses `sync --delete` and has no automatic restore.
2. Run the release smoke test against the actual HTTPS URL. For an advisor deployment set `SMOKE_QUESTION` to a seeded advisor lookup. The current workflow defaults to a personal-finance spending question, so configure the advisor question in its smoke step before enabling that deployment. The smoke test exercises readiness, authentication, one live model turn and a citation. Account for that turn in the operator's budget.

   ```sh
   BASE_URL="$APP_URL" SMOKE_QUESTION="Which clients hold MSFT?" node scripts/smoke/smoke.mjs
   ```

3. On a failed deployment, check whether the workflow restored the Lambda `live` alias to its recorded previous version. To restore the frontend, point `PREVIOUS_DIST` to the retained previous build, upload its hashed assets first, then replace its entry page and invalidate CloudFront. Keep other hashed assets during recovery so cached pages continue loading. Repeat the deployed smoke test and check a cited source in the browser.

   ```sh
   aws s3 sync "$PREVIOUS_DIST/" "s3://$WEB_BUCKET/" --exclude index.html --cache-control "public,max-age=31536000,immutable"
   aws s3 cp "$PREVIOUS_DIST/index.html" "s3://$WEB_BUCKET/index.html" --cache-control no-cache
   aws cloudfront create-invalidation --distribution-id "$CLOUDFRONT_DISTRIBUTION_ID" --paths / /index.html
   ```
