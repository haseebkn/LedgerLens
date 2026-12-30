import test from "node:test";
import assert from "node:assert/strict";
import { checkAccount } from "./check-account.mjs";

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
test("rejects paid, unknown, exhausted, expired and mismatched accounts", () => {
  for (const patch of [
    { accountPlanType: "PAID" }, { accountPlanType: undefined }, { accountPlanStatus: "EXPIRED" },
    { accountPlanExpirationDate: new Date(now).toISOString() }, { accountPlanExpirationDate: null },
    { accountPlanRemainingCredits: { amount: 0, unit: "USD" } }, { accountPlanRemainingCredits: null },
    { accountPlanRemainingCredits: { amount: "invalid", unit: "USD" } },
    { accountId: "111111111111" },
  ]) assert.throws(() => checkAccount({ ...active, ...patch }, account, now));
});
