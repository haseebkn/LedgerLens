// Read-only preflight shared by Terraform's external data source and CI.
// Never print account credentials, the complete billing response or CLI errors.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

class Blocked extends Error {}

export function checkAccount(state, account, now = Date.now()) {
  if (!/^\d{12}$/.test(account) || state?.accountId !== account ||
      state.accountPlanType !== "FREE" || state.accountPlanStatus !== "ACTIVE" ||
      !(Date.parse(state.accountPlanExpirationDate) > now) ||
      state.accountPlanRemainingCredits?.unit !== "USD" ||
      !Number.isFinite(state.accountPlanRemainingCredits.amount) ||
      state.accountPlanRemainingCredits.amount <= 0) {
    throw new Blocked("Portfolio requires an active, unexpired AWS Free account plan with credits in the target account.");
  }
  return { account };
}

// Only check new capacity before bootstrap. An existing stack may already
// own the last reservable slot and must remain able to close traffic.
export function checkSetup(aws, expectedAccount, now = Date.now()) {
  const account = aws("sts", "get-caller-identity").Account;
  if (expectedAccount !== undefined && expectedAccount !== account) {
    throw new Blocked("Terraform and the AWS CLI must use the same account.");
  }
  const result = checkAccount(aws("freetier", "get-account-plan-state"), account, now);
  const limits = aws("lambda", "get-account-settings")?.AccountLimit;
  const available = limits?.UnreservedConcurrentExecutions;
  const total = limits?.ConcurrentExecutions;
  if (!Number.isSafeInteger(available) || !Number.isSafeInteger(total) || available > total || available < 101) {
    throw new Blocked("Portfolio setup needs at least 101 unreserved Lambda slots in us-east-1 to reserve one and leave 100 available.");
  }
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const aws = (...args) => JSON.parse(execFileSync("aws", [
    ...args, "--region", "us-east-1", "--output", "json", "--no-cli-pager",
  ], { encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "pipe"] }));
  try {
    const standalone = process.argv.includes("--check");
    const input = standalone ? {} : JSON.parse(readFileSync(0, "utf8"));
    if (!standalone && !/^\d{12}$/.test(input.account)) throw new Blocked("Missing Terraform account identity.");
    const result = standalone || process.argv.includes("--bootstrap")
      ? checkSetup(aws, input.account)
      : checkAccount(aws("freetier", "get-account-plan-state"), input.account);
    console.log(standalone ? "AWS Free account plan and Lambda reservation capacity verified." : JSON.stringify(result));
  } catch (error) {
    console.error("Deployment blocked.", error instanceof Blocked ? error.message :
      "Cannot verify AWS settings. Check CLI access to the target account, Free Tier and Lambda.");
    process.exitCode = 1;
  }
}
