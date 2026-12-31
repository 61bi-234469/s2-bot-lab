// REAL SPAWN of Raw CC2 and the chouhy fork: a default-off setting that starts a piece where TETR.IO spawns it (`real_spawn_entry` of
// bot/cold-clear-2-upstream and bot/cold-clear-2-chouhy, whose own Rust tests compare the move lists). Here: the setting, the requests of
// every path, that OFF is still the original bot, and that a move found above row 20 is played.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { resolve } from "node:path";
import test from "node:test";
import { createGame, toS2GuiState } from "../cc2-gui/game.mjs";
import { sanitizePreferences } from "../cc2-gui/preferences.mjs";
import { BOT_PARAMETER_DEFINITIONS, botParameterCapability, defaultBotParameters, fairComparisonBotParameters, normalizeBotParameters,
  upstreamSpawnStart } from "../src-js/bot-parameters.mjs";
import { createCc2Session, requestCc2Suggestion } from "../src-js/cc2-bridge.mjs";
import { createCc2WasmSession } from "../src-js/cc2-wasm-engine.mjs";
import { createGuiInputMatchHandlers } from "../src-js/gui-input-match.mjs";
import { applyQualifiedCc2Suggestion, createGuiRequestHandlers } from "../src-js/gui-request-handlers.mjs";
import { guiStateToCanonical } from "../src-js/gui-state.mjs";
import { createNativeInputRuntime } from "../src-js/native-input-runtime.mjs";
import { upstreamAnswers, upstreamSpawnPositions } from "./helpers/upstream-spawn-positions.mjs";

const TYPES = ["cc2-raw", "cc2-chouhy"], ON = { realSpawnEnabled: true }, OFF = { realSpawnEnabled: false };
const CRATE = { "cc2-raw": "cold-clear-2-upstream", "cc2-chouhy": "cold-clear-2-chouhy" };
const wasmOf = (type) => new URL(`../bot/${CRATE[type]}/target/wasm32-unknown-unknown/release/${CRATE[type].replaceAll("-", "_")}.wasm`, import.meta.url);
// The parity job of the CI builds the executables in a target folder of its own.
const nativeOf = (type) => resolve(...(process.env.CC2_PARITY_TARGET_ROOT ? [process.env.CC2_PARITY_TARGET_ROOT, CRATE[type]] : ["bot", CRATE[type], "target"]),
  "release", `${CRATE[type]}${process.platform === "win32" ? ".exe" : ""}`);
const S2_WASM = new URL("../bot/cold-clear-2-s2/target/wasm32-unknown-unknown/release/cold_clear_2_s2.wasm", import.meta.url);
const needs = (...files) => ({ skip: files.some((file) => !existsSync(file)) && "release build not present", timeout: 120_000 });
const SEARCH = { selectionLimit: 128, searchSeed: "5994928009864282113" };
const original = JSON.parse(readFileSync(new URL("../fixtures/diagnostics/upstream-original-entry.json", import.meta.url), "utf8"));

test("REAL SPAWN is a default-off setting of the two upstream bots, left out of their parameters while off, and FAIR never has it", () => {
  for (const type of TYPES) {
    const parameter = botParameterCapability(type).parameters.find(({ key }) => key === "realSpawnEnabled");
    assert.deepEqual([parameter.defaultValue, parameter.omitDefault, parameter.group, parameter.label], [false, true, "search-opt-in", "REAL SPAWN"]);
    assert.equal(Object.hasOwn(defaultBotParameters(type), "realSpawnEnabled"), false);
    assert.deepEqual(normalizeBotParameters(type, OFF), defaultBotParameters(type));
    assert.deepEqual(normalizeBotParameters(type, ON), { ...defaultBotParameters(type), ...ON });
    for (const input of [{}, ON, OFF]) assert.deepEqual(fairComparisonBotParameters(type, input), fairComparisonBotParameters(type));
    assert.equal(Object.hasOwn(fairComparisonBotParameters(type, ON), "realSpawnEnabled"), false);
    const saved = (values) => sanitizePreferences({ botParameters: { left: { [type]: values } } }, normalizeBotParameters).botParameters.left[type];
    assert.deepEqual(saved(defaultBotParameters(type)), defaultBotParameters(type));
    assert.equal(saved({ ...defaultBotParameters(type), ...ON }).realSpawnEnabled, true);
    assert.deepEqual(upstreamSpawnStart(type, ON), { real_spawn_entry: true });
    for (const values of [OFF, {}, undefined]) assert.deepEqual(upstreamSpawnStart(type, values), {});
  }
  // The entry each description gives is the one the Rust tests check.
  const entry = (type) => botParameterCapability(type).parameters.find(({ key }) => key === "realSpawnEnabled").description;
  assert.match(entry("cc2-raw"), /ミノを 20 段目（ふさがっていれば 21 段目）から動かします。/);
  assert.match(entry("cc2-chouhy"), /ミノを 20 段目から動かします。/);
  for (const type of Object.keys(BOT_PARAMETER_DEFINITIONS).filter((other) => !TYPES.includes(other))) {
    assert.deepEqual(upstreamSpawnStart(type, ON), {}, type);
    if (type !== "cc2-s2-champion") assert.throws(() => normalizeBotParameters(type, ON), /unsupported .* parameter realSpawnEnabled/, type);
  }
});

// ---- the requests ----

/** The states the shared handlers of both hosts send: an analysis, a match, a FAIR COMPARISON match, and a turn match. */
async function hostedStates(type, parameters) {
  const states = [];
  const handlers = createGuiRequestHandlers({ cc2: { propose: async ({ state }) => { states.push(state); throw new Error("captured"); }, closeSessions: async () => {} } });
  const ask = async (path, body) => (await handlers.handle({ method: "POST", path, body })).body;
  await ask("/api/suggest", { engine: type, state: toS2GuiState(createGame(42)), parameters });
  for (const extra of [{ left: type, right: "s2-simple", leftParameters: parameters }, { left: type, right: "s2-simple", leftParameters: parameters, fairComparison: true },
    { left: "human", right: type, rightParameters: parameters, turnMatch: { enabled: true, order: "bot-first" } }]) {
    await ask("/api/match/start", { seed: 42, ...extra });
    await ask("/api/match/step", {});
  }
  return states;
}

/** The first request of a TTRM INPUT round, and what the round says about the side. */
async function inputState(type, parameters, extra = {}) {
  const states = [];
  const handlers = createGuiInputMatchHandlers({ runtime: { closeSessions: async () => {}, propose: ({ state }) => { states.push(state); return new Promise(() => {}); } } });
  const { status, body } = await handlers.handle({ method: "POST", path: "/api/input-match/start", body: { left: "human", right: type, seed: 42, maxTurns: null, rightParameters: parameters, ...extra } });
  assert.equal(status, 200, JSON.stringify(body));
  for (let frame = 1; frame < 400 && states.length === 0; frame += 1) {
    await handlers.handle({ method: "POST", path: "/api/input-match/step", body: { sessionId: body.sessionId, frame } });
    await new Promise((done) => setImmediate(done));
  }
  return { state: states[0], realSpawn: body.bots[1].inputExecution.realSpawn };
}

test("ON adds one field to the search state of an analysis, a match, a turn match and TTRM INPUT; OFF and FAIR send none", async () => {
  for (const type of TYPES) {
    const off = await hostedStates(type, OFF), on = await hostedStates(type, ON);
    assert.equal(off.length, 4, type);
    assert.deepEqual(await hostedStates(type, {}), off, type);
    for (const state of off) assert.equal(Object.hasOwn(state, "real_spawn_entry"), false);
    const added = off.map((state) => ({ ...state, real_spawn_entry: true }));
    assert.deepEqual(on, [added[0], added[1], off[2], added[3]], type);
    for (const extra of [{}, { turnMatch: { enabled: true, order: "bot-first" } }]) {
      const plain = await inputState(type, OFF, extra), real = await inputState(type, ON, extra);
      assert.deepEqual(await inputState(type, {}, extra), plain);
      assert.deepEqual([Object.hasOwn(plain.state, "real_spawn_entry"), plain.realSpawn], [false, undefined]);
      assert.deepEqual(real, { state: { ...plain.state, real_spawn_entry: true }, realSpawn: true });
    }
  }
});

// ---- a build that does not know the field ----

/** A CC2 process that answers the handshake with `features`, and every search with one move. */
function fakeProcess(features, sent) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 1, exitCode: null, signalCode: null });
  const say = (message) => child.stdout.write(`${JSON.stringify(message)}\n`);
  const end = () => { child.exitCode = 0; child.emit("exit", 0, null); child.emit("close", 0, null); return true; };
  child.kill = end;
  child.stdin.on("data", (chunk) => {
    for (const line of String(chunk).split("\n").filter(Boolean)) {
      const message = JSON.parse(line);
      sent.push(message);
      if (message.type === "rules") say({ type: "ready" });
      if (message.type === "suggest") say({ type: "suggestion", moves: [{ location: { type: "I", orientation: "north", x: 4, y: 0 }, spin: "none" }], move_info: {} });
      if (message.type === "quit") setImmediate(end);
    }
  });
  setImmediate(() => { child.emit("spawn"); say({ type: "info", name: "Cold Clear 2", version: "0", author: "", features }); });
  return child;
}

test("an executable that does not name the field is refused while the setting is on, and serves the original search", async () => {
  const [state] = upstreamSpawnPositions(1), on = { ...state, real_spawn_entry: true };
  for (const [features, known] of [[[], false], [["real_spawn_entry"], true]]) {
    const sent = [], options = { binary: "cold-clear-2", ...SEARCH, spawnProcess: () => fakeProcess(features, sent) };
    const session = await createCc2Session(options);
    assert.equal((await session.suggest({ state })).suggestion.moves.length, 1);
    if (known) await session.suggest({ state: on });
    else await assert.rejects(session.suggest({ state: on }), /does not know REAL SPAWN/);
    await session.close();
    const single = requestCc2Suggestion({ ...options, state: on, samplePeakMemory: async () => null });
    if (known) assert.equal((await single).suggestion.moves.length, 1); else await assert.rejects(single, /does not know REAL SPAWN/);
    assert.equal(sent.some((message) => message.real_spawn_entry === true), known);
  }
});

test("a WASM build that does not name the field is refused while the setting is on", needs(S2_WASM), async () => {
  // The S2 core has another field for it and ignores this one, as an older build of the two bots does.
  const session = await createCc2WasmSession({ wasmBytes: readFileSync(S2_WASM), ...SEARCH });
  const [state] = upstreamSpawnPositions(1);
  assert.ok((await session.suggest({ state })).suggestion.moves.length > 0);
  await assert.rejects(session.suggest({ state: { ...state, real_spawn_entry: true } }), /does not know REAL SPAWN/);
  await session.close();
});

// ---- the searches ----

/** Where TETR.IO spawns each piece. */
const SPAWN_CELLS = { I: [[3, 21], [4, 21], [5, 21], [6, 21]], O: [[4, 21], [5, 21], [4, 22], [5, 22]], T: [[3, 21], [4, 21], [5, 21], [4, 22]],
  L: [[3, 21], [4, 21], [5, 21], [5, 22]], J: [[3, 21], [4, 21], [5, 21], [3, 22]], S: [[3, 21], [4, 21], [4, 22], [5, 22]], Z: [[3, 22], [4, 22], [4, 21], [5, 21]] };

for (const type of TYPES) {
  test(`${type}: OFF answers as the build from before the setting, on low and high boards`, needs(wasmOf(type)), async () => {
    const wasm = await createCc2WasmSession({ wasmBytes: readFileSync(wasmOf(type)), ...SEARCH });
    const answers = await upstreamAnswers(wasm, upstreamSpawnPositions(original.positions));
    await wasm.close();
    assert.equal(original.selections, SEARCH.selectionLimit);
    assert.equal(answers.filter((moves) => moves === null).length, original.bots[type].withoutMove);
    assert.equal(createHash("sha256").update(JSON.stringify(answers)).digest("hex"), original.bots[type].answersSha256);
  });

  test(`${type}: ON finds moves above row 20 that both the native build and the resolver of the GUI accept`, needs(wasmOf(type), nativeOf(type)), async () => {
    const states = upstreamSpawnPositions(64).map((state) => ({ ...state, real_spawn_entry: true }));
    const wasm = await createCc2WasmSession({ wasmBytes: readFileSync(wasmOf(type)), ...SEARCH });
    const native = await createCc2Session({ binary: nativeOf(type), ...SEARCH });
    const [answers, nativeAnswers] = [await upstreamAnswers(wasm, states), await upstreamAnswers(native, states)];
    await Promise.all([wasm.close(), native.close()]);
    assert.deepEqual(nativeAnswers, answers);
    let above = 0;
    for (const [index, moves] of answers.entries()) {
      // Nothing to play exactly when the current piece and the one HOLD brings out both have a filled spawn cell.
      const { board, queue, hold } = states[index];
      const open = (piece) => SPAWN_CELLS[piece].every(([x, y]) => board[y][x] === null);
      assert.equal(moves !== null, open(queue[0]) || open(hold ?? queue[1]), `state ${index}`);
      if (moves === null) continue;
      const gui = { ...toS2GuiState(createGame(42)), board, queue, hold };
      const [piece, orientation, x, y, spin] = moves[0];
      const applied = applyQualifiedCc2Suggestion({ type, engine: { botType: type, engineId: type }, state: guiStateToCanonical(gui), moves: [{ location: { type: piece, orientation, x, y }, spin }] });
      assert.equal(applied.status, 200, `state ${index}: ${JSON.stringify(applied.body.reasons)}`);
      above += y >= 20 ? 1 : 0;
    }
    assert.ok(above >= 2, `${above} first moves with their origin above row 20`);
  });
}

// The middle columns fill row 20 (the 21st row), so neither original entry row is free; the real spawn cells above are.
const heights = [9, 10, 9, 21, 21, 21, 21, 10, 9, 10];
const STACK = heights.flatMap((height, x) => Array.from({ length: height }, (_, y) => [x, y])).filter(([x, y]) => heights.filter((height) => height > y).length < 10 || x !== (y % 2 === 0 ? 9 : 0));

/** The runtime with `idle()`, which waits until it has answered every call. */
function answering(runtime) {
  const open = new Set();
  const call = (method) => (...args) => {
    const answer = method.apply(runtime, args);
    if (typeof answer?.then === "function") {
      const settled = answer.then(() => {}, () => {}).then(() => open.delete(settled));
      open.add(settled);
    }
    return answer;
  };
  return { runtime: Object.fromEntries(Object.entries(runtime).map(([name, value]) => [name, typeof value === "function" ? call(value) : value])),
    idle: async () => {
      do {
        await Promise.all(open);
        await new Promise((done) => setImmediate(done));
      } while (open.size > 0);
    } };
}

for (const type of TYPES) {
  test(`${type} in TTRM INPUT above row 20: the ON side plays planned moves, the OFF side has none`, needs(nativeOf(type)), async () => {
    const play = async (extra) => {
      const parameters = { ppsEnabled: false, selectionLimit: 128, ...extra };
      // A frame passes only when the bot has answered, so a busy computer does not let the piece lock before the answer.
      const { runtime, idle } = answering(createNativeInputRuntime({ engineFor: () => ({ binary: nativeOf(type), protocolName: "Cold Clear 2" }) }));
      const handlers = createGuiInputMatchHandlers({ runtime, initialGarbageById: { left: STACK, right: STACK } });
      const call = async (path, body) => {
        const { status, body: answer } = await handlers.handle({ method: "POST", path: `/api/input-match/${path}`, body });
        assert.equal(status, 200, JSON.stringify(answer));
        return answer;
      };
      try {
        let view = await call("start", { left: type, right: type, seed: 42, maxTurns: null, leftParameters: parameters, rightParameters: parameters });
        const { sessionId } = view;
        for (let frame = 1; frame < 4_000 && !view.outcome.complete && view.bots[0].stats.turns < 3; frame += 1) {
          view = await call("step", { sessionId, frame });
          await idle();
        }
        await call("close", { sessionId });
        return view.bots[0];
      } finally {
        await runtime.closeSessions();
        await handlers.dispose();
      }
    };
    const on = await play(ON), off = await play(OFF);
    assert.ok(on.stats.turns >= 3 && on.inputExecution.plannedLocks >= 3, JSON.stringify(on.inputExecution));
    assert.equal(on.inputExecution.noInputResponses, 0);
    assert.equal(off.inputExecution.plannedLocks, 0, JSON.stringify(off.inputExecution));
  });
}
