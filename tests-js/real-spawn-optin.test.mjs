// REAL SPAWN, the setting that makes the champion Sold Slear 1.7: the setting (src-js/bot-parameters.mjs REAL_SPAWN_PARAMETER), where
// its two keys go (every request of the side; in a FAIR COMPARISON whatever the setting), that OFF is Sold Slear 1.6, and, when the
// product WASM is built, decisions on boards above row 20.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { createGame, toS2GuiState } from "../cc2-gui/game.mjs";
import { formatInputExecutionTooltip } from "../cc2-gui/field-render.mjs";
import { sanitizePreferences } from "../cc2-gui/preferences.mjs";
import { BOT_PARAMETER_DEFINITIONS, REAL_SPAWN_PARAMETER, botParameterCapability, defaultBotParameters, fairComparisonBotParameters,
  normalizeBotParameters } from "../src-js/bot-parameters.mjs";
import { createCc2WasmSession } from "../src-js/cc2-wasm-engine.mjs";
import { BUDGET_GAP_CHAMPION_KEYS, SPAWN_RULE_CHAMPION_KEYS } from "../src-js/champion-identity.mjs";
import { createChampionProfile, createChampionRequest, isF14CoreType, resolveChampionDecision } from "../src-js/champion-parameters.mjs";
import { canonicalize } from "../src-js/cs1-core.mjs";
import { createGuiInputMatchHandlers, lowPpsBoostedParameters, ppsBandAutoParameters } from "../src-js/gui-input-match.mjs";
import { createGuiRequestHandlers } from "../src-js/gui-request-handlers.mjs";
import { guiStateToCanonical } from "../src-js/gui-state.mjs";
import { createChampionInputRequest } from "../src-js/input-champion-decision.mjs";
import { createNativeInputRuntime } from "../src-js/native-input-runtime.mjs";
import { createS2AmountOnlyDecisionState } from "../src-js/s2-amount-only-decision-state.mjs";
import { createSpikeWasmClient } from "../src-js/spike-wasm-client.mjs";
import { STILL, answering } from "./helpers/answering-runtime.mjs";

const TYPE = "cc2-s2-champion";
const FORMER = "cc2-s2-champion-pps-band-auto"; // Sold Slear 1.6
const ON = { realSpawnEnabled: true }, OFF = { realSpawnEnabled: false };
const side = (input = {}) => normalizeBotParameters(TYPE, input);
const keysOf = ({ execution }) => ({ real_spawn_entry: execution.weightOverrides.real_spawn_entry, root_spawn_blockout: execution.weightOverrides.root_spawn_blockout });
const KEYED = { real_spawn_entry: "1", root_spawn_blockout: "2" }, KEYLESS = { real_spawn_entry: undefined, root_spawn_blockout: undefined };
const target = (path) => new URL(`../bot/${path}`, import.meta.url);
const CORE_WASM = target("cold-clear-2-s2/target/wasm32-unknown-unknown/release/cold_clear_2_s2.wasm");
const SPIKE_WASM = target("cc2-spike-wasm/target/wasm32-unknown-unknown/release/cc2_spike_wasm.wasm");
const needs = (...files) => ({ skip: files.some((file) => !existsSync(file)) && "product WASM not built", timeout: 300_000 });
/** A profile without the two keys, with them: the keys in the order a profile writes them. */
function withSpawnKeys(profile) {
  const weights = { ...profile.weightOverrides, ...SPAWN_RULE_CHAMPION_KEYS };
  return { ...profile, weightOverrides: Object.fromEntries(Object.keys(weights).sort().map((key) => [key, weights[key]])) };
}

test("REAL SPAWN is a default-on setting of the current champion, always present in its parameters; FAIR always plays with it ON", () => {
  assert.equal(REAL_SPAWN_PARAMETER.defaultValue, true);
  assert.equal(defaultBotParameters(TYPE).realSpawnEnabled, true);
  for (const value of [true, false]) assert.equal(side({ realSpawnEnabled: value }).realSpawnEnabled, value);
  // Under FAIR a saved OFF does not count, and all the rest is as for Sold Slear 1.6.
  for (const input of [{}, ON, OFF]) assert.deepEqual(fairComparisonBotParameters(TYPE, input), { ...fairComparisonBotParameters(FORMER), ...ON });
  const group = botParameterCapability(TYPE).parameters.find(({ key }) => key === "realSpawnEnabled")?.group;
  // The settings dialog draws this group on its own, not inside the collapsed OPT-INS block of the settings that are off.
  assert.match(readFileSync(new URL("../cc2-gui/app.mjs", import.meta.url), "utf8"), new RegExp(`\\b${group}: Object\\.freeze\\(\\{ label: "SEARCH" \\}\\)`));
  // Raw CC2 and the chouhy fork have a default-off setting of the same name (tests-js/upstream-real-spawn.test.mjs).
  for (const other of Object.keys(BOT_PARAMETER_DEFINITIONS).filter((type) => ![TYPE, "cc2-raw", "cc2-chouhy"].includes(type))) {
    assert.throws(() => normalizeBotParameters(other, ON), /unsupported .* parameter realSpawnEnabled/, other);
  }
});

test("Sold Slear 1.6 has every setting of the champion but REAL SPAWN, with the same defaults", () => {
  // What the page says of PPS BAND AUTO differs, and the marks it goes by: only the champion's works in untimed matches (since Sold Slear 1.7.1).
  const settings = (type) => botParameterCapability(type).parameters.map(({ description, inputOnly, yieldsTo, ...parameter }) =>
    ({ ...parameter, ...(parameter.key === "ppsBandAutoEnabled" ? {} : { description, inputOnly, yieldsTo }) }));
  assert.deepEqual(settings(FORMER), settings(TYPE).filter(({ key }) => key !== "realSpawnEnabled"));
  assert.deepEqual({ ...defaultBotParameters(FORMER), ...ON }, defaultBotParameters(TYPE));
});

test("a stored document from before REAL SPAWN was the default reads as ON, and a stored OFF stays OFF", () => {
  const read = (values) => sanitizePreferences({ botParameters: { left: { [TYPE]: values } } }, normalizeBotParameters).botParameters.left[TYPE];
  const { realSpawnEnabled: _default, ...before } = defaultBotParameters(TYPE);
  assert.deepEqual(read(before), defaultBotParameters(TYPE));
  assert.equal(read({ ...before, ...OFF }).realSpawnEnabled, false);
});

test("ON adds exactly the two spawn keys to the profile of every form; OFF is the profile of Sold Slear 1.6", () => {
  assert.deepEqual(SPAWN_RULE_CHAMPION_KEYS, KEYED);
  for (const form of FORMS.map(([input]) => input)) {
    const off = createChampionProfile(side({ ...form, ...OFF })), on = createChampionProfile(side(form));
    assert.deepEqual(createChampionProfile(side({ ...form, ...ON })), on);
    assert.deepEqual(createChampionProfile(normalizeBotParameters(FORMER, form), FORMER), off);
    assert.equal(JSON.stringify(on), JSON.stringify(withSpawnKeys(off)), JSON.stringify(form));
  }
});

test("the INPUT adjustments keep it: every band, the parameters without the band, and LOW PPS BOOST", () => {
  for (const [pps, band] of [[1, "rg-cb-fresh"], [3, "rg-cb"], [20, "none"]]) {
    const on = ppsBandAutoParameters(TYPE, side({ pps })), off = ppsBandAutoParameters(TYPE, side({ pps, ...OFF }));
    assert.equal(on.band, band);
    assert.deepEqual(on.parameters, { ...off.parameters, ...ON });
  }
  assert.deepEqual(lowPpsBoostedParameters(side({ pps: 3, lowPpsBoostEnabled: true })), { ...lowPpsBoostedParameters(side({ pps: 3, lowPpsBoostEnabled: true, ...OFF })), ...ON });
});

test("the statistics tooltip names REAL SPAWN while it is ON", () => {
  assert.match(formatInputExecutionTooltip({ plannedLocks: 1, realSpawn: true }), /REAL SPAWN: 実際の出現位置から探索/);
  assert.doesNotMatch(formatInputExecutionTooltip({ plannedLocks: 1 }), /REAL SPAWN/);
});

// ---- the requests of both hosts' shared handlers ----

/** The spike pool that RG-CB needs to start; no search is asked of it. */
const rgSpikePool = async () => ({ request: () => new Promise(() => {}), close: async () => {} });
/** The requests of the static host: two analyses (plain, with the candidate list), a match and a FAIR COMPARISON match. */
async function staticRequests(parameters, type = TYPE) {
  const requests = [], views = [];
  const handlers = createGuiRequestHandlers({ cc2: { decideF14: async ({ request }) => { requests.push(request); throw new Error("captured"); }, closeSessions: async () => {} }, rgSpikePool });
  const ask = (path, body) => handlers.handle({ method: "POST", path, body });
  const state = toS2GuiState(createGame(42));
  await ask("/api/suggest", { engine: type, state, parameters });
  await ask("/api/suggest", { engine: type, state, parameters, candidates: 5 });
  for (const extra of [{}, { fairComparison: true }]) {
    views.push((await ask("/api/match/start", { left: type, right: "s2-simple", seed: 42, leftParameters: parameters, ...extra })).body);
    await ask("/api/match/step", {});
  }
  return { requests, views };
}

/** The first request of a TTRM INPUT round. */
async function firstInputRequest(parameters, extra = {}, type = TYPE) {
  const requests = [];
  const handlers = createGuiInputMatchHandlers({ runtime: { closeSessions: async () => {}, decideF14: ({ request }) => { requests.push(request); return new Promise(() => {}); } },
    championRgSpikeFactory: async () => ({ request: () => new Promise(() => {}), close: async () => {} }) });
  const start = await handlers.handle({ method: "POST", path: "/api/input-match/start", body: { left: "human", right: type, seed: 42, maxTurns: null, rightParameters: parameters, ...extra } });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  for (let frame = 1; frame < 400 && requests.length === 0; frame += 1) {
    await handlers.handle({ method: "POST", path: "/api/input-match/step", body: { sessionId: start.body.sessionId, frame } });
    await new Promise((done) => setImmediate(done));
  }
  return { request: requests[0], execution: start.body.bots[1].inputExecution };
}

const keyed = (request) => ({ ...request, execution: withSpawnKeys(request.execution) });
const digest = (value) => createHash("sha256").update(canonicalize(value)).digest("hex").slice(0, 16);
/** Whether PPS BAND AUTO chooses its form for the champion in an untimed match (Sold Slear 1.7.2): none of the settings that stop it. */
const untimedRgCb = (form) => form.ppsBandAutoEnabled !== false && !["multithreadEnabled", "rgCbEnabled", "lowPpsBoostEnabled"].some((key) => form[key] === true);
/** The request of a side in that form: it asks for the root child values as well, and has the PER-MOVE BUDGET keys where they are admitted. */
const untimedForm = (request) => ({ ...request, diagnostics: { rootChildValues: true }, execution: request.execution.budget.mode === "time" ? request.execution
  : { ...request.execution, weightOverrides: { ...request.execution.weightOverrides, ...BUDGET_GAP_CHAMPION_KEYS } } });
const TURN_MATCH = { turnMatch: { enabled: true, order: "simultaneous" } };
/** Each form of the settings with the digests its requests had before REAL SPAWN existed: the four static
 * requests, the first INPUT request, and the first one of an INPUT turn match. */
const FORMS = [
  [{}, "9f8d2eec5ec923c2", "230a2ded01f3b2e1", "571bf0511d15c03a"],
  [{ ppsBandAutoEnabled: false }, "9f8d2eec5ec923c2", "571bf0511d15c03a", "571bf0511d15c03a"],
  [{ pps: 3 }, "9f8d2eec5ec923c2", "230a2ded01f3b2e1", "571bf0511d15c03a"],
  [{ ppsEnabled: false }, "9f8d2eec5ec923c2", "571bf0511d15c03a", "571bf0511d15c03a"],
  [{ multithreadEnabled: true }, "1b2b16e94df173fa", "a2d7aa6bc985e4f4", "a2d7aa6bc985e4f4"],
  [{ perMoveBudgetEnabled: true }, "4a6eec0f89683d6a", "7eb3bcbb27cfe6d3", "7eb3bcbb27cfe6d3"],
  [{ rgCbEnabled: true }, "9f8d2eec5ec923c2", "230a2ded01f3b2e1", "230a2ded01f3b2e1"],
  [{ thinkTimeEnabled: true }, "c36dd0bd8569a75e", "f3402bd93f7ed284", "d5ea378f85792750"],
  [{ selectionLimit: 128 }, "b366b08cb2b161b6", "1541b7978a93bc7d", "da38c03c28988d67"],
  [{ pps: 3, lowPpsBoostEnabled: true }, "9f8d2eec5ec923c2", "59bdc2b17977f3b5", "571bf0511d15c03a"],
];

test("Sold Slear 1.6 and the champion with it OFF send the requests of the build before it, in analysis, matches and TTRM INPUT; under FAIR the champion adds the keys", async () => {
  for (const [form, hosted, input, turns] of FORMS) {
    const rounds = [], former = (await staticRequests(form, FORMER)).requests;
    // Since 2026-12-31 RG-CB works in this match as well: its request, the third, also asks for the root child values, as in TTRM INPUT.
    const asked = former.map(({ diagnostics, ...request }) => request);
    assert.deepEqual(former.map(({ diagnostics }) => diagnostics?.rootChildValues === true), [false, true, form.rgCbEnabled === true, false], JSON.stringify(form));
    assert.equal(digest(former.map((request, i) => (i === 2 ? asked[2] : request))), hosted, JSON.stringify(form));
    for (const [type, parameters] of [[FORMER, form], [TYPE, { ...form, ...OFF }]]) {
      const label = `${type} ${JSON.stringify(parameters)}`, { requests } = await staticRequests(parameters, type);
      assert.equal(requests.length, 4, label);
      const auto = type === TYPE && untimedRgCb(form);
      assert.deepEqual(requests, type === TYPE ? [...former.slice(0, 2), auto ? untimedForm(former[2]) : former[2], keyed(former[3])] : former, label);
      const round = await firstInputRequest(parameters, {}, type), turn = await firstInputRequest(parameters, TURN_MATCH, type);
      assert.equal(digest([round.request]), input, label);
      assert.equal(Object.hasOwn(round.execution, "realSpawn"), false);
      if (auto) {
        const plain = await firstInputRequest({ ...parameters, ppsBandAutoEnabled: false }, TURN_MATCH, type);
        assert.equal(digest([plain.request]), turns, label);
        assert.deepEqual(turn.request, untimedForm(plain.request), label);
      } else assert.equal(digest([turn.request]), turns, label);
      if (untimedRgCb(form)) assert.equal(turn.execution.ppsBandAuto, auto ? "rg-cb-untimed" : "none", label);
      rounds.push([round.execution, ...(untimedRgCb(form) ? [] : [turn.execution])]);
    }
    // The round treats the two alike as well: the same band, the same speculation and due count.
    assert.deepEqual(rounds[0], rounds[1], JSON.stringify(form));
  }
});

// The settings of the two sides of the self-play that compared REAL SPAWN ON with OFF.
test("by default the champion is the ON side of that self-play, and Sold Slear 1.6 its OFF side", async () => {
  for (const pps of [1, 3]) {
    const params = { ppsEnabled: true, pps, selectionEnabled: true, selectionLimit: 2048, thinkTimeEnabled: false, thinkMs: 250, queueDepth: 14,
      ppsBandAutoEnabled: true };
    assert.deepEqual(side({ pps }), side({ ...params, ...ON }));
    assert.deepEqual(await firstInputRequest({ pps }), await firstInputRequest({ ...params, ...ON }));
    assert.deepEqual(await firstInputRequest({ pps }, {}, FORMER), await firstInputRequest({ ...params, ...OFF }));
  }
});

/** The bot's first request in a turn match outside TTRM INPUT. */
async function firstHostedTurnRequest(parameters) {
  const requests = [];
  const handlers = createGuiRequestHandlers({ cc2: { decideF14: async ({ request }) => { requests.push(request); throw new Error("captured"); }, closeSessions: async () => {} }, rgSpikePool });
  const start = await handlers.handle({ method: "POST", path: "/api/match/start", body: { left: "human", right: TYPE, seed: 42, rightParameters: parameters, turnMatch: { enabled: true, order: "bot-first" } } });
  assert.equal(start.body.turnMatch.enabled, true, JSON.stringify(start.body));
  await handlers.handle({ method: "POST", path: "/api/match/step", body: {} });
  assert.equal(requests.length, 1);
  return requests[0];
}

test("ON adds the keys to an analysis and to every match, turn matches included; a FAIR COMPARISON has them with it OFF too", async () => {
  for (const [form] of FORMS) {
    const label = JSON.stringify(form), without = { ...form, ...OFF }, off = await staticRequests(without), on = await staticRequests(form);
    assert.deepEqual(on.requests.slice(0, 3), off.requests.slice(0, 3).map(keyed), label);
    assert.deepEqual(on.requests.slice(3), off.requests.slice(3), label);
    assert.deepEqual(keysOf(on.requests[3]), KEYED, label);
    // Every decision of the match reads these parameters, the one that is asked again after a late human lock included.
    assert.deepEqual([on, off].map(({ views }) => views.map((view) => view.botParameters.left.realSpawnEnabled)), [[true, true], [false, true]], label);
    const plain = await firstInputRequest(without), round = await firstInputRequest(form);
    assert.deepEqual(round.request, keyed(plain.request), label);
    assert.equal(round.execution.realSpawn, true);
    const turns = await firstInputRequest(form, TURN_MATCH);
    assert.deepEqual(turns.request, keyed((await firstInputRequest(without, TURN_MATCH)).request), label);
    assert.equal(turns.execution.realSpawn, true);
    assert.deepEqual(await firstHostedTurnRequest(form), keyed(await firstHostedTurnRequest(without)), label);
  }
});

test("no other bot of the F14 core has the keys, in a FAIR COMPARISON or elsewhere", async () => {
  const others = Object.keys(BOT_PARAMETER_DEFINITIONS).filter((type) => isF14CoreType(type) && type !== TYPE);
  assert.ok(others.includes(FORMER));
  for (const type of others) {
    const { requests } = await staticRequests({}, type);
    assert.equal(requests.length, 4, type);
    assert.doesNotMatch(JSON.stringify(requests), /real_spawn_entry|root_spawn_blockout/, type);
  }
});

// ---- TTRM INPUT rounds on the product WASM ----

/** Plays a short round of two champions and records every core request with its side. */
async function playInput({ left = {}, right = {}, turns, spike = null, extra = {}, initialGarbageById = null }) {
  const wasmBytes = readFileSync(CORE_WASM), asked = [], decided = [];
  // A frame passes only when the bots have answered, so a busy computer does not let a piece lock before the answer.
  const { runtime, idle } = answering(createNativeInputRuntime({ engineFor: () => assert.fail("the champion never starts a CC2 process"), f14SessionFor: () => createCc2WasmSession({ wasmBytes }) }));
  const recorded = (op) => (payload) => { asked.push({ op, id: payload.sessionKey.split("/")[1], request: payload.request, queuePrefix: payload.inputSpeculation === true }); return runtime[op](payload); };
  const handlers = createGuiInputMatchHandlers({ now: STILL, runtime: { ...runtime, decideF14: recorded("decideF14"), speculateF14: recorded("speculateF14"), rerankF14: recorded("rerankF14") },
    championRgSpikeFactory: spike, initialGarbageById,
    championDecisionAudit: (id, { response, source }) => decided.push({ id, source, status: response.status, reason: response.reason, queuePrefix: Object.hasOwn(response.search ?? {}, "searchedQueueLength") }) });
  const call = async (path, body) => {
    const { status, body: answer } = await handlers.handle({ method: "POST", path: `/api/input-match/${path}`, body });
    assert.equal(status, 200, JSON.stringify(answer));
    return answer;
  };
  try {
    let view = await call("start", { left: TYPE, right: TYPE, seed: 42, maxTurns: null, leftParameters: left, rightParameters: right, ...extra });
    const { sessionId } = view;
    for (let frame = 1; frame < 4_000 && !view.outcome.complete && view.bots.some(({ id, stats }) => stats.turns < (turns[id] ?? 0)); frame += 1) {
      view = await call("step", { sessionId, frame });
      await idle();
    }
    await call("close", { sessionId });
    return { view, asked, decided, bots: Object.fromEntries(view.bots.map((bot) => [bot.id, bot])) };
  } finally {
    await runtime.closeSessions();
    await handlers.dispose();
  }
}

const spikeClient = async () => createSpikeWasmClient({ wasm: readFileSync(SPIKE_WASM) });
for (const [title, form, band, spike] of [
  ["the 1 PPS band", { pps: 1 }, "rg-cb-fresh", spikeClient],
  ["the 3 PPS band", { pps: 3 }, "rg-cb", spikeClient],
  ["a band whose search cannot start", { pps: 3 }, "unavailable", async () => { throw new Error("no workers"); }],
  ["a band whose search fails in the round", { pps: 3 }, "fallback", async () => ({ request: async () => { throw new Error("spike down"); }, close: async () => {} })],
  ["PER-MOVE BUDGET", { ppsEnabled: false, perMoveBudgetEnabled: true }, "none", null],
  ["MULTITHREAD", { ppsEnabled: false, multithreadEnabled: true }, "none", null],
  ["THINK TIME", { ppsEnabled: false, selectionEnabled: false, thinkTimeEnabled: true, thinkMs: 10 }, "none", null],
]) {
  test(`TTRM INPUT with ${title}: every request of the ON side has the keys, none of the OFF side`, needs(CORE_WASM, SPIKE_WASM), async () => {
    const parameters = { selectionLimit: 256, ...form };
    const { asked, bots } = await playInput({ left: { ...parameters, ...ON }, right: { ...parameters, ...OFF }, turns: { left: 6, right: 6 }, spike });
    for (const { op, id, request } of asked) assert.deepEqual(keysOf(request), id === "left" ? KEYED : KEYLESS, `${id} ${op}`);
    // A THINK TIME search is never started early, so that side has fresh decisions only.
    const ops = new Set(asked.filter(({ id }) => id === "left").map(({ op }) => op));
    assert.deepEqual([...ops].sort(), form.thinkTimeEnabled ? ["decideF14"] : ["decideF14", "rerankF14", "speculateF14"]);
    assert.ok(bots.left.stats.turns >= 6 && bots.left.inputExecution.plannedLocks >= 5, JSON.stringify(bots.left.inputExecution));
    assert.equal(bots.left.inputExecution.ppsBandAuto, band);
    assert.equal(bots.left.inputExecution.realSpawn, true);
    assert.equal(Object.hasOwn(bots.right.inputExecution, "realSpawn"), false);
  });
}

test("TTRM INPUT: a clear speculation and a queue-prefix search each serve a rerank of the ON side, with the keys", needs(CORE_WASM), async () => {
  // A slow side that clears lines while the rows of a fast one arrive: its next piece is searched ahead past those rows.
  const well = (rows, open) => Array.from({ length: rows * 10 }, (_, cell) => [cell % 10, Math.floor(cell / 10)]).filter(([x]) => x !== open);
  const { asked, decided, bots } = await playInput({ left: { pps: 3, ppsBandAutoEnabled: false, selectionLimit: 256, ...ON }, right: { ppsEnabled: false, selectionLimit: 256, ...OFF },
    turns: { left: 10 }, initialGarbageById: { left: well(8, 0), right: well(16, 9) } });
  const own = asked.filter(({ id }) => id === "left"), { championClearSpeculations, championClearSpeculationHits } = bots.left.inputExecution;
  for (const { op, request } of own) assert.deepEqual(keysOf(request), KEYED, op);
  assert.ok(championClearSpeculations > 0 && championClearSpeculationHits > 0, JSON.stringify(bots.left.inputExecution));
  assert.ok(own.some(({ op, queuePrefix }) => op === "speculateF14" && queuePrefix));
  assert.ok(decided.some(({ id, source, queuePrefix }) => id === "left" && source === "speculation" && queuePrefix));
});

/** A stack of these column heights with one open cell in every full row. */
function stack(heights) {
  const width = (y) => heights.filter((height) => height > y).length;
  return heights.flatMap((height, x) => Array.from({ length: height }, (_, y) => [x, y])).filter(([x, y]) => width(y) < 10 || x !== (y % 2 === 0 ? 9 : 0));
}
// The middle columns fill row 20 (the 21st row), where a search without the keys brings its piece in; the real spawn cells above are open.
const ABOVE_ROW_20 = [9, 10, 9, 21, 21, 21, 21, 10, 9, 10];

test("TTRM INPUT above row 20: the ON side's move becomes an input sequence and locks, the OFF side has no move", needs(CORE_WASM), async () => {
  const parameters = { ppsEnabled: false, selectionLimit: 256 }, cells = stack(ABOVE_ROW_20);
  // A side without a move sinks and tops out within half a second, which would end the other side's match: each setting plays its own.
  const play = (extra) => playInput({ left: { ...parameters, ...extra }, right: { ...parameters, ...extra }, turns: { left: 3 }, initialGarbageById: { left: cells, right: cells } });
  const { asked, decided, bots } = await play(ON), off = await play(OFF);
  const rowsOf = (request) => request.selector.board.cells.length / 10;
  for (const requests of [asked, off.asked]) assert.ok(requests.length > 0 && rowsOf(requests[0].request) > 20);
  assert.ok(decided.some(({ id, status }) => id === "left" && status === "move"));
  assert.ok(decided.filter(({ id }) => id === "left").every(({ status }) => status === "move"), JSON.stringify(decided));
  assert.ok(bots.left.stats.turns >= 3);
  assert.ok(bots.left.inputExecution.plannedLocks >= 3, JSON.stringify(bots.left.inputExecution));
  assert.equal(bots.left.inputExecution.naturalLocks, 0);
  assert.equal(bots.left.inputExecution.noInputResponses, 0);
  assert.ok(off.decided.length > 0 && off.decided.every(({ reason }) => reason === "empty-candidates"), JSON.stringify(off.decided));
  assert.ok(off.bots.right.inputExecution.noInputResponses >= 1);
  assert.equal(off.bots.right.inputExecution.plannedLocks, 0);
});

test("a TTRM INPUT turn match above row 20: the bot's turn is a planned move with REAL SPAWN and a drop without it", needs(CORE_WASM), async () => {
  const turn = async (extra) => {
    const { asked, decided, bots } = await playInput({ right: { ppsEnabled: false, selectionLimit: 256, ...extra }, turns: { right: 1 }, initialGarbageById: { right: stack(ABOVE_ROW_20) },
      extra: { left: "human", turnMatch: { enabled: true, order: "bot-first" } } });
    assert.ok(asked.length > 0 && asked.every(({ id }) => id === "right"));
    return { asked, decided, ...bots.right.inputExecution };
  };
  const on = await turn(ON), off = await turn(OFF);
  for (const { request } of on.asked) assert.deepEqual(keysOf(request), KEYED);
  for (const { request } of off.asked) assert.deepEqual(keysOf(request), KEYLESS);
  assert.deepEqual([on.realSpawn, on.decided[0].status, on.plannedLocks, on.noInputResponses], [true, "move", 1, 0]);
  assert.deepEqual([off.realSpawn, off.decided[0].reason, off.plannedLocks], [undefined, "empty-candidates", 0]);
  assert.ok(off.noInputResponses >= 1);
});

// ---- analysis decisions on the product WASM ----

/** The GUI state of a stack, with the pieces and the incoming rows of `packets`. */
function stackState(seed, heights, packets = []) {
  const gui = toS2GuiState(createGame(seed));
  for (const [x, y] of stack(heights)) gui.board[y][x] = "G";
  gui.s2.garbage.packets = packets;
  return gui;
}

test("a keyed decision passes every response check, rescues included, on boards below and above row 20", needs(CORE_WASM), async (t) => {
  const session = await createCc2WasmSession({ wasmBytes: readFileSync(CORE_WASM) });
  const parameters = side({ selectionLimit: 256, ...ON }), met = { moves: 0, above: 0, rescues: 0, noMove: 0 };
  try {
    for (let seed = 1; seed <= 24; seed += 1) for (const middle of [12, 19, 21]) for (const edge of [6, 12, 17]) {
      const packets = Array.from({ length: seed % 4 }, (_, order) => ({ packetId: order + 1, sourceGameId: 2, amount: 4, holeSize: 1, arrivalFrame: 0, confirmed: true, order }));
      const gui = stackState(seed, Array.from({ length: 10 }, (_, x) => (x >= 3 && x <= 6 ? middle : edge + ((x * seed) % 3))), packets);
      const state = guiStateToCanonical(gui), request = createChampionRequest(state, parameters, { requestId: `real-spawn-${seed}-${middle}-${edge}` });
      const response = await session.decideF14({ request, profile: request.execution });
      if (response.status !== "move") { met.noMove += 1; continue; }
      assert.deepEqual(keysOf(response), KEYED);
      const { transition } = resolveChampionDecision({ state, gui, request, response, parameters });
      assert.equal(transition.legality.legal, true);
      met.moves += 1; met.above += Number(middle > 20); met.rescues += Number(response.ranking.rescueApplied);
      // The check rebuilds the request from the parameters, so a side read without the setting refuses this response.
      assert.throws(() => resolveChampionDecision({ state, gui, request, response, parameters: { ...parameters, ...OFF } }), /does not match its position and parameters/);
    }
  } finally { await session.close(); }
  t.diagnostic(JSON.stringify(met));
  assert.ok(met.moves >= 150 && met.above >= 50 && met.rescues >= 5, JSON.stringify(met));
});

test("hidden twins give the ON side the same request and the same decision, in analysis and in TTRM INPUT", needs(CORE_WASM), async () => {
  const twin = (hole, rngState) => {
    const gui = stackState(7, [11, 12, 11, 17, 18, 18, 17, 12, 11, 12], [
      { packetId: 1, sourceGameId: 2, amount: 3, holeSize: hole, arrivalFrame: 0, confirmed: true, order: 0 },
      { packetId: 2, sourceGameId: 2, amount: 2, holeSize: 1, arrivalFrame: 600, confirmed: true, order: 1 }]);
    gui.s2.garbage.generatorState = { ...gui.s2.garbage.generatorState, rngState, lastHoleColumn: rngState % 10 };
    return gui;
  };
  const wasmBytes = readFileSync(CORE_WASM), twins = [twin(1, 11), twin(2, 77)];
  const analyses = [], inputs = [];
  for (const gui of twins) {
    const session = await createCc2WasmSession({ wasmBytes });
    const handlers = createGuiRequestHandlers({ cc2: { closeSessions: async () => {}, decideF14: async ({ request, profile }) => {
      const response = await session.decideF14({ request, profile });
      analyses.push({ request, selected: response.selectedIdentity, ranking: response.ranking });
      return response;
    } } });
    try {
      const { status, body } = await handlers.handle({ method: "POST", path: "/api/suggest", body: { engine: TYPE, state: gui, parameters: ON } });
      assert.equal(status, 200, JSON.stringify(body));
      const decision = createS2AmountOnlyDecisionState(guiStateToCanonical(gui)), profile = createChampionProfile(side(ON));
      const request = createChampionInputRequest(decision, { requestId: "twin", profile });
      const { selectedIdentity, ranking } = await session.decideF14({ request, profile });
      inputs.push({ request, selected: selectedIdentity, ranking });
    } finally { await session.close(); }
  }
  assert.notDeepEqual(twins[0].s2.garbage, twins[1].s2.garbage);
  assert.ok(analyses[0].request.selector.incoming.pendingRows > 0);
  assert.deepEqual(keysOf(analyses[0].request), KEYED);
  assert.deepEqual(analyses[1], analyses[0]);
  assert.deepEqual(keysOf(inputs[0].request), KEYED);
  assert.deepEqual(inputs[1], inputs[0]);
});
