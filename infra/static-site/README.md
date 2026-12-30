# LedgerLens static hosting

[Open the demo](https://diet428vkdg66.cloudfront.net/). This is the standalone synthetic portfolio. The AWS SDK created the resources directly. The live-query Terraform stack and the model-backed release workflow do not manage them. No deployment keys are stored in GitHub.

## Traffic and cost controls

- CloudFront serves the default HTTPS hostname and redirects HTTP for the site. A dedicated Origin Access Control signs requests to a private S3 bucket in us-east-1. Block Public Access is on. The policy grants this distribution reads of `index.html` and the [live frontend](../live/README.md) under `live/*`.
- The [default viewer request function](viewer-request.js) maps the root and `/index.html` to the saved object, strips query strings and range requests and rejects unknown paths. The default behavior accepts GET and HEAD. Separate behaviors handle `/live/*` and `/api/*`.
- The distribution and its dedicated WAF web ACL share a [CloudFront Free flat-rate plan](https://aws.amazon.com/cloudfront/pricing/). The ACL rate rule blocks bursts above 300 requests per IP over five minutes. Loading the saved demo never calls the live API.
- Keep the plan at FREE. This is separate from the AWS account plan. The [plan covers CloudFront and the associated WAF](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/flat-rate-pricing-plan.html) and includes S3 Standard storage credits. [S3 requests](https://aws.amazon.com/s3/pricing/) and unrelated account activity can still generate charges. The sub-dollar goal is an operating target. AWS Budgets reports can lag.
- If reported monthly costs approach $0.50, review the service breakdown and disable this distribution if necessary. Leave the Free subscription attached during investigation. Canceling it can expose the distribution and firewall to pay-as-you-go charges.

## Update and verify

1. Run `npm run test:portfolio` to verify the snapshot against fresh synthetic data. Run `npm run test:static` to build and test the offline file. See the [prerequisites](../../docs/portfolio-deployment.md#standalone-demo).
2. Find the distribution by its exact domain `diet428vkdg66.cloudfront.net`. Confirm its plan is FREE and ACTIVE, and identify the bucket from its only S3 origin. Retain the existing HTML privately for rollback.
3. Upload only `dist/portfolio/index.html` as `index.html`. Set Content-Type to `text/html; charset=utf-8` and Cache-Control to `public,max-age=300,s-maxage=31536000`. Keep the bucket private. Invalidate `/` and `/index.html` on this distribution and wait for completion. The browser cache can retain the previous page for five minutes.
4. Run `npm run test:static:hosted` from the same build. It compares the published bytes, tests both questions, checks citation dialogs and exercises the layout at four widths. A direct unauthenticated S3 request must return 403. The CloudFront root must return 200 over HTTPS and redirect from HTTP. Check an unknown static path for a 404.
5. If verification fails, restore the saved HTML with the same metadata, invalidate the two paths again and verify against the restored build.
