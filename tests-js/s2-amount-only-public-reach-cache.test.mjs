import assert from "node:assert/strict";
import test from "node:test";

import S2_OBSERVED_MANIFEST from "../rulesets/tetrio-s2-v19-beta-1-5-0-observed.json" with { type: "json" };
import { listS2AmountOnlyPublicReachablePlacements } from "../src-js/s2-amount-only-public-candidates.mjs";

const state = (cells, current, hold, holdAvailable = true) => ({
  rulesetId: S2_OBSERVED_MANIFEST.id,
  board: { width: 10, height: 40, visibleHeight: 20, cells: cells.padEnd(400, "_") },
  pieces: { current, hold, holdAvailable, known: ["I", "O", "S", "Z", "L", "J"] },
});

test("a repeated reach listing returns an equal copy that the first caller's edits cannot reach", () => {
  // A T-slot so the listing holds kicked rotations with kick offsets.
  const s = state(`${"GGG_GGGGGG"}${"GG___GGGGG"}${"G_________"}`, "T", null);
  const first = listS2AmountOnlyPublicReachablePlacements(s);
  const snapshot = JSON.stringify(first);
  assert.ok(first.some((p) => p.rotationEvidence.lastInputWasRotation && p.rotationEvidence.kickIndex > 0));
  for (const p of first) { p.x += 100; if (p.rotationEvidence.kickOffset) p.rotationEvidence.kickOffset[0] = 99; }
  const second = listS2AmountOnlyPublicReachablePlacements(s);
  assert.equal(JSON.stringify(second), snapshot);
  second[0].y = -50;
  assert.equal(JSON.stringify(listS2AmountOnlyPublicReachablePlacements(s)), snapshot);
});

test("listings differ when any input the search reads differs", () => {
  const cells = "GGGG__GGGG";
  const base = JSON.stringify(listS2AmountOnlyPublicReachablePlacements(state(cells, "T", null)));
  assert.notEqual(JSON.stringify(listS2AmountOnlyPublicReachablePlacements(state(cells, "T", "O"))), base);
  assert.notEqual(JSON.stringify(listS2AmountOnlyPublicReachablePlacements(state(cells, "T", null, false))), base);
  assert.notEqual(JSON.stringify(listS2AmountOnlyPublicReachablePlacements(state(cells, "S", null))), base);
  assert.notEqual(JSON.stringify(listS2AmountOnlyPublicReachablePlacements(state(`_${cells.slice(1)}`, "T", null))), base);
});
