// The opt-in per-move budget keys budget_gap_t4 /
// budget_gap_t1 are admitted together with 0 < t4 < t1, and a move response then meets its budget at the
// per-move limit it reports in search.budgetGap.
import assert from "node:assert/strict";
import test from "node:test";

import { createF14LeafConversionGatedProfile, f14SelectionBudgetMet } from "../src-js/s2-f14-compat-browser.mjs";

const T4 = "2.2204132080078125";
const T1 = "3.2486114501953125";
const profile = (weightOverrides) => createF14LeafConversionGatedProfile({ scale: "0.1164", maxHeight: "8", selections: 2048,
  weightOverrides });

test("budget_gap keys are admitted only together with 0 < t4 < t1", () => {
  assert.equal(profile({ budget_gap_t4: T4, budget_gap_t1: T1, tree_reuse_floor: "256" }).weightOverrides.budget_gap_t4, T4);
  for (const overrides of [{ budget_gap_t4: T4 }, { budget_gap_t1: T1 }, { budget_gap_t4: T1, budget_gap_t1: T4 },
    { budget_gap_t4: "1", budget_gap_t1: "1" }, { budget_gap_t4: "0", budget_gap_t1: "1" }, { budget_gap_t4: "-1", budget_gap_t1: "1" }]) {
    assert.throws(() => profile(overrides), /budget_gap_t4 and budget_gap_t1|not a canonical|must be/, JSON.stringify(overrides));
  }
});

test("a budget-gap response meets its budget at the reported per-move limit", () => {
  const keyed = { execution: profile({ budget_gap_t4: T4, budget_gap_t1: T1, tree_reuse_floor: "256" }) };
  const plain = { execution: profile({ tree_reuse_floor: "256" }) };
  const response = (actual, budgetGap) => ({ search: { requestedSelections: 2048, actualSelections: actual,
    ...(budgetGap === undefined ? {} : { budgetGap }) } });
  for (const [tier, limit] of [[4096, 4096], [2048, 2048], [1024, 1024], [1024, 1792]]) {
    assert.equal(f14SelectionBudgetMet(keyed, response(limit, { tier, limit })), true, `${tier} ${limit}`);
  }
  assert.equal(f14SelectionBudgetMet(keyed, response(2048)), false, "the keys require search.budgetGap");
  assert.equal(f14SelectionBudgetMet(keyed, response(2048, { tier: 4096, limit: 4096 })), false, "actual must equal the limit");
  assert.equal(f14SelectionBudgetMet(keyed, response(8192, { tier: 4096, limit: 8192 })), false, "the limit stays within 2B");
  assert.equal(f14SelectionBudgetMet(keyed, response(3000, { tier: 3000, limit: 3000 })), false, "tiers are B / 2, B, 2B");
  assert.equal(f14SelectionBudgetMet(plain, response(2048)), true);
  assert.equal(f14SelectionBudgetMet(plain, response(1024, { tier: 1024, limit: 1024 })), false, "without the keys the budget is fixed");
});
