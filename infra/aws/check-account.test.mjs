import test from "node:test";
import assert from "node:assert/strict";
import { checkAccount, checkSetup } from "./check-account.mjs";

const account = "123456789012";
const now = Date.parse("2026-12-01T00:00:00Z");
const active = {
  accountId: account, accountPlanType: "FREE", accountPlanStatus: "ACTIVE",
  accountPlanExpirationDate: "2027-01-01T00:00:00Z",
  accountPlanRemainingCredits: { amount: 1, unit: "USD" },
};
test("accepts an active matching Free account without disclosing the balance", () => {
  assert.deepEqual(checkAccount(active, account, now), { account });
});

function setupApi(unreserved, total = 101, plan = active) {
  return (service, action) => {
    switch (service + " " + action) {
      case "sts get-caller-identity": return { Account: account };
      case "freetier get-account-plan-state": return plan;
      case "lambda get-account-settings":
        return { AccountLimit: { ConcurrentExecutions: total, UnreservedConcurrentExecutions: unreserved } };
      default: throw new Error("Unexpected AWS operation");
    }
  };
}
test("checks one new reservation before bootstrap without returning account limits", () => {
  assert.deepEqual(checkSetup(setupApi(101), account, now), { account });
  for (const free of [10, 100, 102, undefined, 101.5, "101"]) {
    assert.throws(() => checkSetup(setupApi(free), account, now), /101 unreserved/);
  }
  assert.throws(() => checkSetup(setupApi(10, 10), undefined, now), /101 unreserved/);
});
test("capacity cannot override an account mismatch or exhausted credits", () => {
  assert.throws(() => checkSetup(setupApi(101), "111111111111", now), /same account/);
  const exhausted = { ...active, accountPlanRemainingCredits: { amount: 0, unit: "USD" } };
  assert.throws(() => checkSetup(setupApi(101, 101, exhausted), account, now), /credits/);
});
test("rejects paid, unknown, exhausted, expired and mismatched accounts", () => {
  for (const patch of [
    { accountPlanType: "PAID" }, { accountPlanType: undefined }, { accountPlanStatus: "EXPIRED" },
    { accountPlanExpirationDate: new Date(now).toISOString() }, { accountPlanExpirationDate: null },
    { accountPlanRemainingCredits: { amount: 0, unit: "USD" } }, { accountPlanRemainingCredits: null },
    { accountPlanRemainingCredits: { amount: "invalid", unit: "USD" } },
    { accountId: "111111111111" },
  ]) assert.throws(() => checkAccount({ ...active, ...patch }, account, now));
});
