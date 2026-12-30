# Guided portfolio deployment

The [live guided app](https://diet428vkdg66.cloudfront.net/live/) and [saved demo](https://diet428vkdg66.cloudfront.net/) share CloudFront. Use the [live operator guide](../infra/live/README.md) for this installation and the [static hosting guide](../infra/static-site/README.md) for the saved root. The dedicated-account Terraform profile described below remains closed. [Phase 8](phase8-results.md) still blocks public release of the free-form agent.

## Standalone demo

Run `npm run build:portfolio` at the repository root with Node.js 22. Open `dist/portfolio/index.html` directly in a browser. This is the only file needed for sharing or static hosting. The build reads a checked-in synthetic snapshot, template, script and stylesheet. It does not load environment credentials, contact a server or publish anything. CI saves the tested HTML as the `ledgerlens-static-demo` artifact.

1. Open Priya’s review and select **View source** to reconcile account cash and security values with total assets.
2. Switch to the MSFT question and sort by value or search for a household. The citation shows all matching rows. Selecting Priya returns to the review.
3. With workspace dependencies and Playwright Chromium installed, run `npm run test:static`. For an existing Chrome installation set `PORTFOLIO_BROWSER=chrome`. These tests open the generated file with browser networking disabled.

To verify data provenance, run `npm run test:portfolio` with the PostgreSQL prerequisites below. The rehearsal generates a fresh book, runs both guided turns with the restricted login, opens their citations and compares the public fields to `web/portfolio/snapshot.json`. For intentional changes run `npm run refresh:portfolio`, review the snapshot diff and run both tests again. Only the synthetic names, financial aggregates, valuation date, account types, custodians, questions and computed result IDs belong in the public snapshot.

## Live AWS profile

The following infrastructure and release instructions apply to the separate Terraform profile. The shared distribution uses project-scoped budgeting and its own release procedure.

The shared login runs the MSFT lookup and Priya Nair review against PostgreSQL. It has no live model, free-form text entry, uploads, shared history or write actions on client records. Keep `portfolio_open=false` and `DEPLOY_ENABLED` disabled when using the standalone demo.

## Cost boundary for the live-query profile

Keep monthly AWS charges **below US$1**. The [AWS Free account plan](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans.html) prevents charges until the earlier of credit exhaustion and six months. The account then closes. A paid account with free usage allowances can still generate charges. Do not upgrade this deployment automatically. Keep the synthetic seed and configuration available offline.

- Both Terraform roots and the manual portfolio release check `freetier:GetAccountPlanState` with AWS CLI v2 in us-east-1. Missing access, a mismatched identity, an expired plan, paid billing or exhausted credits block deployment. Account changes after the check are outside Terraform's control.
- AWS Budgets watches account-wide monthly costs before credits and refunds at $0.25, $0.50 and $0.90. [Notifications can lag usage](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-managing-costs.html). Investigate the first alert and close traffic at $0.50. At $0.90 check for retained storage or other account activity even if the site is closed.
- The portfolio uses the built-in CloudFront hostname, S3, Cognito, standard SSM SecureStrings with the AWS managed key and three-day Lambda logs. Release archives expire after 30 days. No RDS, NAT gateway, paid domain or dedicated public IP. At the configured maximum, 1,000 turns lasting 30 seconds each consume 15,000 GB-seconds before auxiliary requests. [Lambda pricing](https://aws.amazon.com/lambda/pricing/)
- The [Neon Free plan](https://neon.com/pricing) has separate storage, compute and transfer allowances. Keep scale-to-zero enabled, avoid periodic readiness probes, and leave paid upgrades off. The 20-turn hourly limit is shared by all visitors using the same synthetic identity. It does not meter every HTTP request.

## Rehearse locally

1. Install the workspace dependencies, Python and PostgreSQL 16 with pgvector. Set `PG_BIN` to the directory containing `pg_ctl`. Run `npm run test:portfolio`. A disposable database exercises migrations, seeding, direct permission denials and detection of unsafe grants, policies and identity mappings. The Cognito verifier checks locally signed tokens for two synthetic advisors. Each sees a separate household list and receives HTTP 404 for the other advisor’s citations. The test checks Priya’s asset total against the cited review and requires HTTP 403 when the second advisor requests it. Wrong-client and unmapped tokens must be rejected. Token issuance and CloudFront are simulated.
2. In `infra/aws`, use Terraform 1.7.5 or later and Node 22. Run `terraform init -backend=false` in a clean working copy, then `terraform validate`, `terraform test` and `node --test check-account.test.mjs`. The tests mock providers and do not provision resources.
3. At the repository root run `node --test scripts/release/deploy.test.mjs`. These tests simulate AWS writes, lost responses, stale content, first-deploy failure, runner loss and retry. CI also exercises the release paths using the production Vite output.

## Prepare a closed environment

1. Check the target identity and run `node infra/aws/check-account.mjs --check` before creating state. The check and bootstrap require an active Free account with credits and `lambda:GetAccountSettings` in us-east-1. A new installation needs 101 unreserved slots so the single Lambda reservation leaves [100 available](https://docs.aws.amazon.com/lambda/latest/dg/configuration-concurrency.html). Confirm service eligibility and shared allowances separately. Stop if any checks fail. Leave the repository deployment gate off.
2. Use a new bootstrap state with `portfolio=true` and `project_name="ledgerlens-portfolio"` in `infra/aws/bootstrap`. Review the plan before creating the encrypted state bucket and lock table. For the main root, copy the example backend and variable files to ignored local files. Use the bootstrap outputs and a separate state key. Verify GitHub OIDC trust, supply `TF_VAR_budget_email` privately, and leave `portfolio_open=false`. Reinitialize with `terraform init -reconfigure -backend-config=backend.hcl`. Review the complete plan before applying. No custom domain is needed.
3. Create a dedicated Neon Free project with PostgreSQL 16 or newer and pgvector. Use a direct endpoint in the same region. Generate the synthetic book with `make seed-advisor`. Run `npm run db:seed --workspace agent` with a separate migration login in `DATABASE_URL`, no external embedding credentials and no runtime role overrides. Check that migrations through 015 and both restricted roles were created.
4. Create the admin-managed Cognito demo account with a permanent password. Use its `sub`, not its username, as the psql variable `demo_subject`. In an authenticated migration-owner psql session from the repository root run `\set demo_subject '...uuid...'`, then `\i infra/aws/portfolio-login.sql`. Use `\password ledgerlens_portfolio` to set an independent strong login password privately. Do not create the runtime role in the Neon console, where it may receive [administrative privileges](https://neon.com/docs/manage/roles). Reseeding resets subject mappings.
5. Store two standard SecureStrings beneath `terraform output -raw ssm_prefix`. Use `demo-password` and `database-url`, the direct `ledgerlens_portfolio` connection URL with `sslmode=verify-full`. Keep credentials out of Terraform, Git, logs and frontend settings. The portfolio has no permission to fetch an Anthropic key or private role settings. Leave `DB_APP_ROLE` and `DB_RO_ROLE` unset. The login reads the synthetic data needed for the two questions and can write only computed citations, usage, request keys and turn traces. If an earlier rehearsal granted the private roles, recreate the disposable synthetic database with the current login script before opening traffic.

## Check the database before opening traffic

In a private operator environment, supply the runtime `DATABASE_URL` and the lowercase Cognito `sub` as `DEMO_SUBJECT`. Supply `SECOND_SUBJECT` only if the second user was mapped during setup. Run `npm run check:portfolio-db` and clear the variables afterward. The check connects directly to Neon with the runtime login and reads both books in separate read-only transactions. It verifies the expected mappings, visible MSFT holdings, ownership of Priya’s household and isolation of households and positions. It does not authenticate with Cognito or contact AWS. Keep traffic closed on failure.

The guided `/api/ready` endpoint checks the login, private access restrictions, forced row-level security, synthetic directory, pgvector and shared quota record. The operator command includes these checks. A successful result still requires hosted verification from Lambda.

## Check the hosted identities

For a two-advisor test, create a second administrator-managed Cognito user. In step 4 also set `\set second_subject '...uuid...'` before running the login script. This binds the second subject to Marcus. Keep this identity private. After publishing the guided configuration to a controlled test environment, use the trusted HTTPS CloudFront URL as `BASE_URL` and set `EXPECT_PORTFOLIO=true`. Provide the second user's short-lived access token through the private environment variable `PORTFOLIO_SECOND_TOKEN` only for `node scripts/smoke/smoke.mjs`. Clear the token immediately afterward. Require the explicit two-advisor success message. The ordinary release smoke test uses only the shared login.

## Release and stop

Configure the [release inputs](deploy-checklist.md#release-inputs-and-trigger) with `DEPLOY_PROFILE=portfolio`. Review a plan with `portfolio_open=true` to enable CloudFront and a single Lambda execution slot for controlled verification. Run `node scripts/release/deploy.mjs check` with those inputs exported. This read-only command requires an active Free plan, reported monthly spend below $0.50, all three budget notifications and the expected CloudWatch error alarm. An idle alarm may have insufficient data. Check notification delivery separately. An unavailable cost report blocks a new release. This check does not continually monitor the account.

Use `DEPLOY_ENABLED=true` only for an approved manual dispatch from a green `main` revision. The release repeats the preflight, verifies the static files through CloudFront, then checks an unauthenticated 401, demo sign-in, zero model iterations and both computed citations. Each successful smoke run uses two turns from the shared hourly allowance. Return the workflow gate to disabled after release. Verify the two identities, notifications and rollback in the hosted environment before sharing the link.

To stop traffic, disable releases and apply `portfolio_open=false`. This disables CloudFront, removes public Lambda permissions and sets reserved concurrency to zero. Confirm the live configuration and monitor residual storage. For emergency containment, set the Lambda concurrency to zero immediately while the distribution update propagates. The [rollback procedure](deploy-checklist.md#verify-and-roll-back) covers both the frontend and the Lambda alias.
