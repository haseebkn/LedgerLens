# Operator checklist for a hosted deployment

There is no public hosted LedgerLens demo. The checked-in workflow packages the personal-finance DuckDB warehouse. The local advisor Compose configuration supplies Postgres separately. Complete the advisor prerequisites below before enabling an advisor deployment.

## Account, identity and data

- Select the AWS account and region, arrange Terraform state and locking, and review the planned resources and their costs. The deploy workflow uses GitHub OIDC. Supply the deploy role ARN as the GitHub Actions secret `AWS_ROLE_ARN`. Limit its trust to this repository and its deployment branch. [OIDC configuration](../infra/aws/oidc.tf)
- Supply a hosted Postgres URL with TLS, pgvector, and connectivity from Lambda. Use a separate migration identity. In a dedicated synthetic database, generate the book with `make seed-advisor` and run `npm run db:seed --workspace agent` from the repository root with the migration `DATABASE_URL`. The seed command applies the versioned migrations before loading records. Keep runtime credentials under separate access control. Configure `DB_APP_ROLE` and `DB_RO_ROLE` with RLS enforced and the read-only role limited to the advisor views.
- Identify the Cognito user pool, app client and test user. Terraform outputs `cognito_user_pool_id` and `cognito_client_id`. Confirm that the deployed verifier uses these IDs and that each login's Cognito subject maps to its intended `advisors.auth_subject`, including the synthetic demo identity. Check isolation with two different advisor identities.
- Supply the Anthropic API key and the synthetic demo user’s password as SecureStrings beneath `terraform output -raw ssm_prefix`, named `anthropic-api-key` and `demo-password`. Set a provider-side spend limit. Terraform configures the CloudFront origin verification secret. Protect the Terraform state as sensitive.
- **Advisor launch blockers.** Provide a secret-backed path for `DATABASE_URL` and both role settings in Lambda. The current SSM loader reads only the Anthropic key and demo password. Provisioning a database or adding a third SSM parameter alone does not connect it. The current usage limiter is per-instance and resets on restart. Add shared enforcement before opening a public, model-billed demo. [Lambda settings](../infra/aws/lambda.tf) · [SSM loader](../agent/src/lib/ssm.ts) · [Usage limiter](../agent/src/lib/usage-limits.ts)

## Release inputs and trigger

Set repository variables `APP_URL`, `WEB_BUCKET`, `ARTIFACTS_BUCKET`, `LAMBDA_FUNCTION_NAME` and `CLOUDFRONT_DISTRIBUTION_ID` from the matching Terraform outputs. Set `AWS_REGION` if different from the workflow default of `us-east-1`. Verify the reviewed SHA, green CI, the current live Lambda alias version and a restorable frontend build.

The deploy job is skipped unless the repository variable `DEPLOY_ENABLED` is exactly `true`. Once enabled, a successful CI completion on `main` starts the job automatically. The operator may also select **Deploy to AWS → Run workflow**. Manual dispatch still requires the same variable. Keep the gate disabled until provisioning, rollback, budget and smoke-test preparations are complete. [Workflow](../.github/workflows/deploy.yml)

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
