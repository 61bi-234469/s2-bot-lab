// PER-MOVE BUDGET (EXPERIMENTAL), the GUI opt-in: the setting (src-js/bot-parameters.mjs PER_MOVE_BUDGET_PARAMETER), the
// champion profile it builds (src-js/champion-parameters.mjs createChampionProfile), the INPUT automatic adjustments it
// switches off, and, when the product core WASM is built, one keyed decision.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { PER_MOVE_BUDGET_PARAMETER, botParameterCapability, defaultBotParameters, fairComparisonBotParameters,
  normalizeBotParameters } from "../src-js/bot-parameters.mjs";
import { BUDGET_GAP_CHAMPION_KEYS } from "../src-js/champion-identity.mjs";
import { createChampionProfile } from "../src-js/champion-parameters.mjs";
import { lowPpsBoostedParameters, ppsBandAutoParameters } from "../src-js/gui-input-match.mjs";

const TYPE = "cc2-s2-champion";
const side = (input = {}) => normalizeBotParameters(TYPE, { ppsEnabled: true, pps: 1, ...input });
const sorted = (object) => Object.fromEntries(Object.keys(object).sort().map((key) => [key, object[key]]));
const CORE_WASM = new URL("../bot/cold-clear-2-s2/target/wasm32-unknown-unknown/release/cold_clear_2_s2.wasm", import.meta.url);

test("PER-MOVE BUDGET is a default-off search opt-in of the current champion and Sold Slear 1.6 alone; FAIR turns it off", () => {
  assert.equal(PER_MOVE_BUDGET_PARAMETER.defaultValue, false);
  assert.equal(Object.hasOwn(defaultBotParameters(TYPE), "perMoveBudgetEnabled"), false);
  assert.equal(Object.hasOwn(side({ perMoveBudgetEnabled: false }), "perMoveBudgetEnabled"), false);
  assert.equal(side({ perMoveBudgetEnabled: true }).perMoveBudgetEnabled, true);
  assert.equal(Object.hasOwn(fairComparisonBotParameters(TYPE, { perMoveBudgetEnabled: true }), "perMoveBudgetEnabled"), false);
  assert.ok(botParameterCapability(TYPE).parameters.some((p) => p.key === "perMoveBudgetEnabled" && p.group === "search-opt-in"));
  for (const other of ["cc2-raw", "cc2-chouhy", "cc2-s2-champion-spsa-v11", "cc2-s2-champion-clear-speculation"]) {
    assert.throws(() => normalizeBotParameters(other, { perMoveBudgetEnabled: true }), /unsupported .* parameter perMoveBudgetEnabled/);
  }
});

test("PER-MOVE BUDGET needs a selection budget the core admits: no THINK TIME, SELECTION LIMIT 2 or more", () => {
  assert.throws(() => side({ perMoveBudgetEnabled: true, thinkTimeEnabled: true }), /PER-MOVE BUDGET .* THINK TIME/);
  assert.throws(() => side({ perMoveBudgetEnabled: true, selectionLimit: 1 }), /SELECTION LIMIT 2 or more/);
  assert.equal(side({ perMoveBudgetEnabled: true, selectionLimit: 2 }).selectionLimit, 2);
});

test("PER-MOVE BUDGET adds exactly the per-move budget keys; OFF keeps the champion profile byte for byte", () => {
  const plain = side();
  assert.deepEqual(createChampionProfile(side({ perMoveBudgetEnabled: false })), createChampionProfile(plain));
  const off = createChampionProfile(plain);
  const on = createChampionProfile(side({ perMoveBudgetEnabled: true }));
  assert.deepEqual(on.budget, off.budget);
  assert.deepEqual(on.weightOverrides, sorted({ ...off.weightOverrides, ...BUDGET_GAP_CHAMPION_KEYS }));
  assert.deepEqual(Object.keys(on.weightOverrides), Object.keys(on.weightOverrides).slice().sort());
});

test("LOW PPS BOOST and PPS BAND AUTO leave a side with PER-MOVE BUDGET as it is", () => {
  const boosted = lowPpsBoostedParameters(side({ lowPpsBoostEnabled: true, perMoveBudgetEnabled: true, selectionLimit: 2048 }));
  assert.equal(boosted.selectionLimit, 2048);
  assert.equal(boosted.perMoveBudgetEnabled, true);
  const banded = ppsBandAutoParameters(TYPE, side({ ppsBandAutoEnabled: true, perMoveBudgetEnabled: true }));
  assert.equal(banded.band, "none");
  assert.equal(Object.hasOwn(banded.parameters, "rgCbEnabled"), false);
  assert.equal(banded.parameters.perMoveBudgetEnabled, true);
});

test("the product core WASM decides a keyed champion request within its per-move limit", { skip: !existsSync(CORE_WASM) && "core WASM not built" }, async () => {
  const { createCc2WasmSession } = await import("../src-js/cc2-wasm-engine.mjs");
  const { createChampionRequest } = await import("../src-js/champion-parameters.mjs");
  const { f14SelectionBudgetMet } = await import("../src-js/s2-f14-compat-browser.mjs");
  const { createGame, toS2GuiState } = await import("../cc2-gui/game.mjs");
  const { guiStateToCanonical } = await import("../src-js/gui-state.mjs");
  const parameters = side({ selectionLimit: 256, perMoveBudgetEnabled: true });
  const state = guiStateToCanonical(toS2GuiState(createGame(11)));
  const request = createChampionRequest(state, parameters, { requestId: "per-move-budget-1" });
  const session = await createCc2WasmSession({ wasmBytes: readFileSync(CORE_WASM) });
  try {
    const response = await session.decideF14({ request, profile: request.execution });
    assert.equal(response.status, "move", JSON.stringify(response));
    assert.ok([128, 256, 512].includes(response.search.budgetGap?.tier), JSON.stringify(response.search));
    assert.ok(f14SelectionBudgetMet(request, response), JSON.stringify(response.search));
  } finally {
    await session.close();
  }
});
