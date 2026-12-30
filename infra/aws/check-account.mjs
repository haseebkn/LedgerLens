// Read-only preflight shared by Terraform's external data source and CI.
// Never print account credentials, the complete billing response or CLI errors.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function checkAccount(state, account, now = Date.now()) {
  if (!/^\d{12}$/.test(account) || state?.accountId !== account ||
      state.accountPlanType !== "FREE" || state.accountPlanStatus !== "ACTIVE" ||
      !(Date.parse(state.accountPlanExpirationDate) > now) ||
      state.accountPlanRemainingCredits?.unit !== "USD" ||
      !Number.isFinite(state.accountPlanRemainingCredits.amount) ||
      state.accountPlanRemainingCredits.amount <= 0) {
    throw new Error("Portfolio requires an active, unexpired AWS Free account plan with credits in the target account.");
  }
  return { account };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const aws = (...args) => JSON.parse(execFileSync("aws", [
    ...args, "--region", "us-east-1", "--output", "json", "--no-cli-pager",
  ], { encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "pipe"] }));
  try {
    const account = process.argv.includes("--check")
      ? aws("sts", "get-caller-identity").Account
      : JSON.parse(readFileSync(0, "utf8")).account;
    const result = checkAccount(aws("freetier", "get-account-plan-state"), account);
    console.log(process.argv.includes("--check") ? "AWS Free account plan verified." : JSON.stringify(result));
  } catch {
    console.error("Cannot verify a matching active AWS Free account plan with credits. Check CLI access and billing status. Deployment blocked.");
    process.exitCode = 1;
  }
}
