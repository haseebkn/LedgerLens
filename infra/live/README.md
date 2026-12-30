# Live guided portfolio

[Open LedgerLens](https://diet428vkdg66.cloudfront.net/live/) and choose **Try the demo**. Both questions read a synthetic book in Neon Free using a shared Cognito identity. The [saved demo](https://diet428vkdg66.cloudfront.net/) stays usable when the live API is closed.

## Deployment boundaries

This installation shares the [static site's](../static-site/README.md) CloudFront Free distribution and private bucket. It was provisioned directly via AWS APIs in us-east-1. The separate Terraform roots and GitHub workflow describe a different deployment with a dedicated account. Leave that workflow disabled for this installation.

- The root keeps its original viewer function. The [live viewer function](viewer-request.js) allows the React files under `/live/`, the named API endpoints and short POST bodies. The bucket policy permits reads of `index.html` and `live/*` through the distribution. Only static responses are cached.
- The `/api/*` origin is the IAM-only streaming Function URL on `ledgerlens-live:live`. CloudFront signs it through an origin access control. Both Lambda permissions are scoped to this distribution, and the app checks the custom origin header. The browser supplies a payload digest on POST and sends Cognito credentials in a separate header because CloudFront uses Authorization for the signature. Never log those headers.
- Lambda runs with 512 MiB, an 18-second timeout, three-day logs and a role limited to log writes and reading two SSM SecureStrings under `/ledgerlens-live/`. Only the restricted database URL and demo password go into SSM. Keep the database owner credential outside the application. The [database instructions](../../docs/portfolio-deployment.md) cover migrations through 015, login grants, two synthetic identities and read-only verification.
- Cognito Lite has admin-only creation and recovery. The second identity is for operator testing. The public API rejects arbitrary questions and private operations. Each identity has a shared limit of 20 turns per hour. No model credentials or AI calls are used.

## Budget and shutdown

Keep the CloudFront Free subscription and Neon Free plan. The project budget filters on the active cost allocation tag `Project=LedgerLens`. Its monthly USD 1 limit has actual spend notifications at 25%, 50% and 90%. This filter excludes unrelated projects. Check for untagged charges and delayed billing data. A budget is not a hard spending cap.

The usage alarm sums Lambda duration in milliseconds plus 100 per invocation over six hours. At 180,000 it invokes [the shutdown function](stop.py), which can only remove the alias's `EdgeUrl` permission. The 100 ms weight limits high request counts even for fast failures. A steady load at that threshold for 31 days would use at most 11,160 GB-seconds of execution time before startup overhead. Bursts can exceed the threshold before the alarm acts. The outage alarm watches the distribution's 5xx error rate. It does not detect a deliberate 403 shutdown. Both alarms target the `ledgerlens-live-alerts` SNS topic.

At USD 0.25 investigate usage. At USD 0.50 close live traffic immediately with an authenticated operator session.

```sh
aws lambda remove-permission --region us-east-1 --function-name ledgerlens-live --qualifier live --statement-id EdgeUrl
```

Verify the API returns 403 and the root remains accessible. Review storage, logs and other residual charges. Reopen only after resolving the cause, checking the usage alarm is OK and reviewing current spending. Restore the `lambda:InvokeFunctionUrl` permission with principal `cloudfront.amazonaws.com`, auth type `AWS_IAM` and the exact distribution source ARN. Keep the separate `EdgeInvoke` permission conditional on invocation via the URL.

## Release and recovery

1. Build the agent with `npm run build -w agent`. Stage Linux x64 production dependencies from the lockfile and use `scripts/package-lambda.mjs --profile portfolio` with that dependency directory. Never upload local secrets, a personal warehouse or private evaluation files.
2. Set `VITE_PORTFOLIO_OAC=true` for `npm run build -w web -- --base=/live/`. Run `node --test infra/live/viewer-request.test.mjs`. Preserve the existing alias version, revision ID and S3 entry bytes. Publish an immutable Lambda version and upload hashed assets and favicon under `live/` before switching the alias with its revision ID.
3. Publish `web/dist/index.html` as `live/index.html` with HTML content type and `public,max-age=60,s-maxage=3600`. Invalidate `/live/` and `/live/index.html` and wait for propagation. Keep prior hashed files for rollback.
4. Run `node scripts/smoke/smoke.mjs` with `BASE_URL=https://diet428vkdg66.cloudfront.net`, `EXPECT_PORTFOLIO=true`, `PORTFOLIO_OAC=true` and a private short-lived `PORTFOLIO_SECOND_TOKEN`. Require the explicit isolation message. Clear the token. Run `node scripts/test-live-portfolio.mjs` and `npm run test:static:hosted`. Set `PORTFOLIO_BROWSER=chrome` for an installed Chrome.
5. On failure restore the prior alias and HTML, invalidate both paths again and verify the entry bytes and API readiness. For first-release recovery, use the saved root HTML as the backup at `live/index.html`. Leave the root unchanged. Avoid scheduled database probes so Neon can suspend.
