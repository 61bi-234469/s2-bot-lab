// CRISIS PACE: the setting, where it applies, the crisis board, and that the bank never lets a side run ahead of its
// nominal PPS schedule.
import assert from "node:assert/strict";
import test from "node:test";
import { botParameterCapability, defaultBotParameters, fairComparisonBotParameters, normalizeBotParameters } from "../src-js/bot-parameters.mjs";
import { PRODUCT_CRISIS_PACE, crisisPaceApplies, crisisPaceBank, crisisPaceDueFrame, isCrisisPaceBoard, lowPpsBoostedParameters,
  ppsBandAutoParameters } from "../src-js/gui-input-match.mjs";

const TYPE = "cc2-s2-champion";
const side = (input = {}) => normalizeBotParameters(TYPE, { ppsEnabled: true, pps: 1, crisisPaceEnabled: true, ...input });

test("CRISIS PACE is a default-off TTRM INPUT opt-in of the current champion and Sold Slear 1.6 alone", () => {
  assert.equal(Object.hasOwn(defaultBotParameters(TYPE), "crisisPaceEnabled"), false);
  assert.equal(Object.hasOwn(normalizeBotParameters(TYPE, { crisisPaceEnabled: false }), "crisisPaceEnabled"), false);
  assert.equal(normalizeBotParameters(TYPE, { crisisPaceEnabled: true }).crisisPaceEnabled, true);
  assert.equal(Object.hasOwn(fairComparisonBotParameters(TYPE, { crisisPaceEnabled: true }), "crisisPaceEnabled"), false);
  assert.ok(botParameterCapability(TYPE).parameters.some((p) => p.key === "crisisPaceEnabled" && p.group === "input-opt-in"));
  for (const other of ["cc2-raw", "cc2-chouhy", "cc2-s2-champion-spsa-v11", "cc2-s2-champion-clear-speculation"]) {
    assert.throws(() => normalizeBotParameters(other, { crisisPaceEnabled: true }), /unsupported .* parameter crisisPaceEnabled/);
  }
});

test("it applies with PPS ON at PPS LIMIT 3 or below outside a turn match, alongside the other settings", () => {
  assert.equal(PRODUCT_CRISIS_PACE.maxPps, 3);
  for (const pps of [0.1, 1, 3]) assert.equal(crisisPaceApplies(side({ pps })), true);
  assert.equal(crisisPaceApplies(side({ pps: 3.1 })), false);
  assert.equal(crisisPaceApplies(side({ ppsEnabled: false })), false);
  assert.equal(crisisPaceApplies(side(), { turnMatch: true }), false);
  assert.equal(crisisPaceApplies(normalizeBotParameters(TYPE, { ppsEnabled: true, pps: 1 })), false);
  for (const extra of [{ freshIncomingEnabled: true }, { rgCbEnabled: true }, { multithreadEnabled: true }]) {
    assert.equal(crisisPaceApplies(side(extra)), true);
  }
  // The automatic adjustments keep the setting: PPS BAND AUTO and LOW PPS BOOST change only what they own.
  assert.equal(ppsBandAutoParameters(TYPE, side({ ppsBandAutoEnabled: true })).parameters.crisisPaceEnabled, true);
  assert.equal(lowPpsBoostedParameters(side({ pps: 3, lowPpsBoostEnabled: true })).crisisPaceEnabled, true);
});

const decision = (heights, pendingRows = 0) => {
  const width = 10, height = 40;
  const cells = Array.from({ length: width * height }, (_, index) => index % width < heights.length && Math.floor(index / width) < heights[index % width] ? "G" : "_").join("");
  return { board: { width, height, visibleHeight: 20, cells }, incoming: { pendingRows, dueThisLockRows: 0 } };
};

test("a crisis board is a stack of 14 rows, or a stack whose height plus up to 8 incoming rows reaches 16", () => {
  assert.equal(isCrisisPaceBoard(decision([13])), false);
  assert.equal(isCrisisPaceBoard(decision([2, 14])), true);
  assert.equal(isCrisisPaceBoard(decision([8], 7)), false);
  assert.equal(isCrisisPaceBoard(decision([8], 8)), true);
  // Incoming rows count up to 8 only.
  assert.equal(isCrisisPaceBoard(decision([7], 20)), false);
  assert.equal(isCrisisPaceBoard(decision([], 0)), false);
});

test("calm boards bank a tenth of an interval until one interval is banked; crisis boards spend it down to a quarter-interval gap", () => {
  const interval = 60;
  assert.equal(crisisPaceDueFrame({ nominalFrame: 120, interval, bank: 0, crisis: false }), 126);
  assert.equal(crisisPaceDueFrame({ nominalFrame: 120, interval, bank: 57, crisis: false }), 123);
  assert.equal(crisisPaceDueFrame({ nominalFrame: 120, interval, bank: 60, crisis: false }), 120);
  assert.equal(crisisPaceDueFrame({ nominalFrame: 120, interval, bank: 0, crisis: true }), 120);
  assert.equal(crisisPaceDueFrame({ nominalFrame: 120, interval, bank: 30, crisis: true }), 90);
  // At most three quarters of an interval early: the previous lock was at 60.
  assert.equal(crisisPaceDueFrame({ nominalFrame: 120, interval, bank: 60, crisis: true }), 75);
  // PPS LIMIT 3 (20 frames): 2 frames banked a lock, at most 15 frames early.
  assert.equal(crisisPaceDueFrame({ nominalFrame: 40, interval: 20, bank: 0, crisis: false }), 42);
  assert.equal(crisisPaceDueFrame({ nominalFrame: 40, interval: 20, bank: 20, crisis: true }), 25);
  assert.equal(crisisPaceBank({ bank: 0, interval, lockFrame: 126, nominalFrame: 120 }), 6);
  assert.equal(crisisPaceBank({ bank: 58, interval, lockFrame: 126, nominalFrame: 120 }), 60);
  assert.equal(crisisPaceBank({ bank: 30, interval, lockFrame: 90, nominalFrame: 120 }), 0);
  assert.equal(crisisPaceBank({ bank: 10, interval, lockFrame: 90, nominalFrame: 120 }), 0);
});

test("whatever the boards, locks never run ahead of the nominal schedule from the round's start", () => {
  // A side that locks exactly where crisis pace aims, with a pseudo-random crisis pattern and occasional slow searches.
  for (const pps of [0.5, 1, 2, 3]) {
    const interval = 60 / pps;
    let state = 12345, deadline = interval, bank = 0, count = 0, lock = 0;
    const random = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let piece = 0; piece < 2000; piece++) {
      const nominal = Math.ceil(deadline - 1e-9);
      const aimed = crisisPaceDueFrame({ nominalFrame: nominal, interval, bank, crisis: random() < 0.3 });
      const next = Math.max(lock + 1, aimed + (random() < 0.05 ? Math.floor(random() * 20) : 0));
      assert.ok(next - lock >= Math.floor(interval * PRODUCT_CRISIS_PACE.minGapFraction), `gap at ${pps} PPS`);
      lock = next;
      bank = crisisPaceBank({ bank, interval, lockFrame: lock, nominalFrame: nominal });
      deadline = (lock !== nominal ? lock : deadline) + interval;
      count++;
      // The n-th lock is no earlier than n intervals after the round's start.
      assert.ok(lock >= Math.floor(count * interval), `lock ${count} at ${lock}, ${pps} PPS`);
    }
  }
});
