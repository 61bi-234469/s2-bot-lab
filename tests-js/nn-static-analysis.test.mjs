// The experimental network bot of the static GUI: what reaches its worker through the page's own /api/suggest,
// and that it is for SINGLE ANALYSIS alone. The worker here is the real message loop, bridge and search WASM on made-up answers of
// the network; every message to it is recorded.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";

import { createGame, createGameFromReplayPosition, toS2GuiState } from "../cc2-gui/game.mjs";
import { LOAD_LIMIT_MS, NN_ANALYSIS_STATUS_EVENT, createNnClient } from "../cc2-gui/nn-analysis.mjs";
import { BACKENDS, answering, backendsOf } from "../cc2-gui/nn-worker.mjs";
import { createStaticNnAnalysis, installStaticTransport } from "../cc2-gui/static-host.mjs";
import { ABSENT, DIFFERENT, MALFORMED_COUNTS, MALFORMED_PIECES, SAME, caseOf, cases, formFaults } from "../scripts/nn-analysis-cases.mjs";
import { createGuiRequestHandlers } from "../src-js/gui-request-handlers.mjs";
import { INPUT_BOT_PROFILES } from "../src-js/input-bot-contract.mjs";
import { createInputExecutionRound } from "../src-js/input-execution-round.mjs";
import { BOT_ID, BOT_LABEL, SCREEN_NETWORK, request } from "../src-js/nn-analysis-request.mjs";
import { ARM, openSearch } from "../src-js/nn-search-bridge.mjs";
import { buildExecutedInputTtrm } from "../src-js/replay/bot-match-ttrm-export.mjs";
import { replayAnalysisPosition } from "../src-js/replay/replay-analysis-position.mjs";
import { replayOpponentScreen } from "../src-js/replay/replay-opponent-screen.mjs";
import { parseTtrm } from "../src-js/replay/ttrm-parser.mjs";
import { buildReplayIR } from "../src-js/replay/ttrm-simulator.mjs";

const WASM = "bot/s2-nn-search-wasm/target/wasm32-unknown-unknown/release/s2_nn_search_wasm.wasm";
const skip = !existsSync(WASM) && "search WASM not built: cargo build --release --target wasm32-unknown-unknown --manifest-path bot/s2-nn-search-wasm/Cargo.toml";
const ASSETS = { version: "0123456789ab", bytes: { WebGPU: 43_100_000, WASM: 39_900_000 } };

// --- the page, down to what the transport needs of one -----------------------------------------------------------------------
const messages = [], results = [], workers = [], said = [];
globalThis.addEventListener ??= () => {};
globalThis.dispatchEvent = (event) => { if (event.type === NN_ANALYSIS_STATUS_EVENT) said.push(event.detail.text); return true; };
class RecordingWorker extends EventTarget {
  constructor(url) {
    super();
    workers.push(String(url));
    this.answer = answering({ post: (data) => { this.dispatchEvent(Object.assign(new Event("message"), { data: structuredClone(data) })); },
      load: async (loading) => {
        loading("WebGPU");
        const { search, standIn } = await openSearch(readFileSync(WASM));
        return { backend: "WebGPU", network: async (rows, count) => standIn(rows, count),
          search: async (request, network) => { const { ms: _, ...result } = await search(request, network); results.push(result); return result; } };
      } });
  }
  postMessage(message) { messages.push(structuredClone(message)); void this.answer(structuredClone(message)); }
  terminate() {}
}
Object.assign(globalThis, { Worker: RecordingWorker, __CC2_NN_ASSETS__: ASSETS });
/** `fetch` of a page with this transport: the path the GUI's own calls take. */
function pageWith(install) {
  const window = globalThis.window = { fetch: async (input) => { throw new Error(`left the page: ${input}`); }, addEventListener() {}, location: { href: "https://host.test/preview/" } };
  install();
  return async (path, body) => {
    const response = await window.fetch(path, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
}
const api = pageWith(installStaticTransport);

// --- what the bot may know --------------------------------------------------------------------------------------------
/** The cases with a screen that is not the position's, by name: the bot has to refuse them. Those without one get an assumed opponent. */
const REFUSED = ["screen of a later frame", "screen with the frame of the analysed lock", "screen with a key too many"];

/** Everything wrong with what a transport sends and answers in the cases: an empty list is a good one. */
async function conformanceFaults(call) {
  const faults = [], must = (ok, what) => { if (!ok) faults.push(what); }, got = new Map();
  const ask = async ({ gui, opponentScreen, decisionFrame }) => {
    const [sentBefore, answeredBefore] = [messages.length, results.length];
    const response = await call("/api/suggest", { engine: BOT_ID, state: gui, ...(opponentScreen !== null && { opponentScreen, decisionFrame }) });
    return { response: JSON.stringify(response), status: response.status, sent: messages.slice(sentBefore), result: JSON.stringify(results.slice(answeredBefore)) };
  };
  for (const [name, input] of cases) got.set(name, await ask(input));
  const question = (name) => JSON.stringify(got.get(name).sent.map(({ id: _, ...rest }) => rest));
  for (const [name, { status, sent }] of got) {
    if (REFUSED.includes(name)) { must(sent.length === 0 && status === 422, `${name}: not refused without a message`); continue; }
    must(status === 200 && sent.length === 1, `${name}: ${status} with ${sent.length} messages`);
    for (const message of sent) {
      must(Object.keys(message).sort().join() === "id,request" && Number.isSafeInteger(message.id), `${name}: message keys`);
      must(message.request?.opponent !== undefined, `${name}: no screen in the request`);
      for (const fault of formFaults(message.request, "s:0.7:500:8")) faults.push(`${name}: ${fault}`);
    }
  }
  // A refused screen sends nothing, which is checked above; a missing one is asked with the assumed opponent.
  for (const [a, b] of SAME.filter((pair) => !pair.some((name) => REFUSED.includes(name)))) {
    must(question(a) === question(b), `messages differ: ${a} / ${b}`);
    // The move, the visits and every candidate at the root, with its visits and value.
    must(got.get(a).result === got.get(b).result, `decision differs: ${a} / ${b}`);
  }
  for (const [a, b] of DIFFERENT) must(question(a) !== question(b), `messages do not differ: ${a} / ${b}`);
  // Asked again in the other order, every case is answered as before: no answer is kept and none depends on an earlier one.
  for (const [name, input] of [...cases].reverse()) {
    const again = await ask(input);
    must(again.response === got.get(name).response && again.result === got.get(name).result, `not repeatable: ${name}`);
  }
  return faults;
}

test("the worker is sent the public request alone, equal for positions that differ in hidden things only, and nothing for a refused one", { skip }, async () => {
  assert.equal(ARM, "s:0.7:500:8");
  assert.deepEqual([cases.size, SAME.length, DIFFERENT.length], [23, 14, 5]);
  assert.deepEqual(await conformanceFaults(api), []);
  // Two passes of 20 answered cases, by one worker, started by the first question and loaded once.
  assert.equal(messages.length, 40);
  assert.equal(results.length, 40);
  assert.ok(results.every((result) => result.visits === 500 && result.ranking.length > 1), "each decision is a whole search with its candidates");
  assert.deepEqual(workers.map((url) => url.slice(url.lastIndexOf("/cc2-gui/"))), ["/cc2-gui/nn/nn-worker.bundle.js?v=0123456789ab"]);
  assert.deepEqual(said, ["ダウンロード中 約 43 MB（WebGPU）", null]);
});

test("the check above fails for a page that adds the position to the message", { skip }, async () => {
  // The same page with the leak written into its own code, so that the check is known to look where a leak would be.
  const leaks = new Map([
    ["src-js/gui-request-handlers.mjs", [["nnAnalysis.ask(request)", "nnAnalysis.ask(request, body.state)"]]],
    ["cc2-gui/nn-analysis.mjs", [["ask(request) {", "ask(request, state) {"], ["worker.postMessage({ id, request });", "worker.postMessage({ id, request, state });"]]],
  ]);
  const done = new Set();
  const { outputFiles: [{ text }] } = await build({ entryPoints: ["cc2-gui/static-host.mjs"], bundle: true, write: false, platform: "node", format: "esm", logLevel: "silent",
    banner: { js: 'import { createRequire as leakyRequire } from "node:module"; const require = leakyRequire(process.cwd() + "/");' },
    plugins: [{ name: "leak", setup(api) {
      // As the site build has it: cs1.mjs itself is a command.
      api.onResolve({ filter: /scripts\/cs1\.mjs$/ }, () => ({ path: resolve("src-js/cs1-core.mjs") }));
      for (const [path, edits] of leaks) {
      const file = resolve(path);
      api.onLoad({ filter: /\.mjs$/ }, ({ path: loaded }) => {
        if (loaded !== file) return undefined;
        let contents = readFileSync(file, "utf8");
        for (const [from, to] of edits) { assert.equal(contents.split(from).length, 2, `${path}: ${from}`); contents = contents.replace(from, () => to); }
        done.add(path);
        return { contents, loader: "js" };
      });
    } } }] });
  assert.equal(done.size, leaks.size);
  const leaky = await import(`data:text/javascript;base64,${Buffer.from(text.replaceAll("import.meta.url", JSON.stringify(import.meta.url))).toString("base64")}`);
  const faults = await conformanceFaults(pageWith(leaky.installStaticTransport));
  assert.equal(faults.filter((fault) => fault.endsWith(": message keys")).length, 20);
  assert.ok(faults.some((fault) => fault.startsWith("messages differ: base / own: other holes and RNG")), "the hidden part of the position is seen to go along");
});

test("a position with anything but pieces and cells in HOLD, NEXT or the board is an error and no message", { skip }, async () => {
  const { gui, opponentScreen, decisionFrame } = cases.get("base"), before = messages.length;
  const ask = (change) => { const state = structuredClone(gui); change(state); return api("/api/suggest", { engine: BOT_ID, state, opponentScreen, decisionFrame }); };
  for (const [name, change] of Object.entries(MALFORMED_PIECES)) {
    const { status, body } = await ask(change);
    assert.deepEqual([status, body.error, messages.length], [422, "この局面の HOLD・NEXT・盤面が正しい形ではありません", before], name);
  }
  for (const [name, change] of Object.entries(MALFORMED_COUNTS)) assert.deepEqual([(await ask(change)).status, messages.length], [422, before], name);
  assert.equal(messages.length, before);
  // The same position as it is, and with an empty HOLD, is asked.
  assert.equal((await ask(() => {})).status, 200);
  assert.equal((await ask((s) => { s.hold = null; })).status, 200);
  assert.equal(messages.length, before + 2);
});

test("the cases carry what the replay gives under the name the hosts read", () => {
  // The two replays without a screen once handed it over as `screen`, which no host reads: even a usable screen is lost that way,
  // so those cases checked nothing.
  const { state, opponentScreen, decisionFrame } = cases.get("base");
  assert.deepEqual([request({ state, opponentScreen, decisionFrame, arm: ARM }).network, request({ state, screen: opponentScreen, decisionFrame, arm: ARM }).network], ["Q", "A"]);
  for (const [name, observation] of Object.entries(ABSENT)) {
    assert.deepEqual(observation, { decisionFrame: 200, screen: null }, name);
    assert.deepEqual([cases.get(name).opponentScreen, cases.get(name).decisionFrame], [null, 200], name);
    assert.throws(() => caseOf({ gui: cases.get(name).gui, ...observation }), /screen, which no host reads/u, name);
  }
});

// --- the page's own way from a replay to the message --------------------------------------------------------------------
const app = readFileSync("cc2-gui/app.mjs", "utf8"), replayView = readFileSync("cc2-gui/replay-view.mjs", "utf8");
const fn = (source, name) => source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^\\}`, "mu"))[0];

test("a position opened from a replay is asked with the opponent's screen of the frame of the lock before", { skip }, async () => {
  const round = createInputExecutionRound({ seed: 42 }), live = new Map();
  const press = (name, subframe) => ["keydown", "keyup"].map((type, i) => ({ frame: round.frame, type, data: { key: name, subframe: subframe + i * 0.05 } }));
  while (round.status === "active" && round.frame < 2000) {
    const frame = round.frame, inputs = {};
    if (frame % 7 === 3) inputs.left = press("hardDrop", 0);
    if (frame % 5 === 2) inputs.right = [...press(frame % 2 ? "moveLeft" : "moveRight", 0.3), ...press("hardDrop", 0.5)];
    round.tick(inputs);
    if (round.status === "active") live.set(frame, round.opponentScreenObservation("left"));
  }
  const ir = buildReplayIR(parseTtrm(buildExecutedInputTtrm(round).text)), [left] = ir.rounds[0].players;
  assert.ok(left.locks.length >= 10);

  // The functions of the two page modules between the button and the request, on this replay.
  const asked = [], context = vm.createContext({ ir, selfId: left.id, asked, replayAnalysisPosition, replayOpponentScreen, createGameFromReplayPosition, toS2GuiState,
    ANALYSIS_REFUSALS: {}, fileName: "test", elements: { "analysis-bot": { value: BOT_ID, options: [{ value: BOT_ID }] } },
    fetch: async (path, init) => { const body = JSON.parse(init.body), answer = await api(path, body); asked.push({ body, answer }); return { ok: answer.status === 200, status: answer.status, json: async () => answer.body }; } });
  vm.runInContext(`let turn = 1, analyzed = null, analysisOrigin = null, game = null, replayAnalysisBot = null, normalAnalysisBot = null, ordinaryAnalysisBot = null;
const roundIndex = 0, REPLAY_ANALYSIS_BOT = "cc2-raw", turnChecks = new WeakMap(), analysisOnlyBot = () => true;
const currentRound = () => ir.rounds[0], playable = () => true, pausePlayback = () => {}, analysisTurn = () => turn, playerName = () => "test";
const selectAnalysisBot = () => {}, leaveAnalysisOnlyBot = () => {}, selectMode = () => {}, reset = () => { game = createGameFromReplayPosition(analysisOrigin.position); };
const analyzeHandler = (position) => openReplayPositionInAnalysis(position);
${["selfPlayer", "opponentPlayer", "analysisCheck", "analyzeCurrentTurn", "opponentScreenOf"].map((name) => fn(replayView, name)).join("\n")}
${["openReplayPositionInAnalysis", "analysisOriginIsOnBoard", "requestAnalysisOnlyRow", "refusalOf"].map((name) => fn(app, name)).join("\n")}`, context);
  const open = (turn) => vm.runInContext(`turn = ${turn}; analyzeCurrentTurn();`, context), analyse = () => vm.runInContext(`requestAnalysisOnlyRow(${JSON.stringify(BOT_ID)}, toS2GuiState(game))`, context);
  for (let turn = 1; turn <= left.locks.length; turn += 1) {
    const before = messages.length;
    open(turn);
    const row = await analyse(), { body } = asked.at(-1), decided = turn === 1 ? 0 : left.locks[turn - 2].frame;
    assert.deepEqual([body.decisionFrame, body.opponentScreen.frame, body.state.s2.time.logicalFrame], [decided, decided, left.locks[turn - 1].frame], `turn ${turn}`);
    // The worker gets that screen as the referee showed it in that frame, with the lock clock in place of the frame and no cells of the falling piece.
    const { opponent } = messages[before].request, shown = live.get(decided);
    assert.equal(messages.length, before + 1);
    assert.deepEqual(opponent, { ...JSON.parse(JSON.stringify(shown)), frame: (turn - 1) * 60, current: { piece: shown.current.piece, cells: [] } }, `turn ${turn}`);
    // 1 visit where every move loses at once: the search then stops at the network's first choice.
    assert.match(row.note, /^網 Q（相手の画面あり）· (?:500|1) 訪問 · WebGPU$/u, `turn ${turn}`);
    assert.equal(row.rows.length, 1);
  }
  // Without a screen the network gets the assumed opponent, and nothing of the replay's other players.
  // Of three players none is the opponent, and what is recorded for a later frame than the first turn's was not on the screen.
  const [, right] = ir.rounds[0].players, whole = ir.rounds[0].players, askedBefore = messages.length;
  const assumes = async () => {
    const row = await analyse(), { before, pieces, opponent } = messages.at(-1).request;
    assert.match(row.note, /^網 Q（相手は空の盤面と仮定）· \d+ 訪問 · WebGPU$/u);
    assert.equal("opponentScreen" in asked.at(-1).body, false);
    assert.deepEqual(opponent, { id: "s2-opponent-screen-observation/1", frame: pieces * 60, board: [], current: { piece: before.queue[0], cells: [] },
      hold: null, next: [...before.queue.slice(1, 6)], pendingRows: 0, b2b: 0, combo: 0 });
  };
  const alone = async (players, turn) => { ir.rounds[0].players = players; open(turn); await assumes(); };
  await alone([left, right, { ...right, id: "third" }], 3);
  await alone([left, { ...right, id: "third" }, right], 3);
  await alone([left], 3);
  const { boards: _, queues: __, ...rest } = right.visual;
  await alone([left, { ...right, initial: { ...right.initial, frame: 10 }, visual: rest }], 1);
  assert.equal(messages.length, askedBefore + 4);
  // The frame alone is what keeps the screen of that one out.
  ir.rounds[0].players = [left, { ...right, visual: rest }];
  open(1);
  await analyse();
  ir.rounds[0].players = whole;
  open(3);
  await analyse();
  assert.equal(messages.length, askedBefore + 6);
  // A position the viewer has moved on from has no screen either.
  vm.runInContext("game.pieces += 1;", context);
  await assumes();
});

// --- one more entry in one list, and nowhere else ---------------------------------------------------------------------------
const listOf = async (options) => (await createGuiRequestHandlers(options).handle({ method: "GET", path: "/api/bots" })).body;

test("with its parts the bot is the last of the list and for analysis only; without them the list is as it was", async () => {
  const cc2 = { decideF14: async () => { throw new Error("must not run"); } }, nnAnalysis = createStaticNnAnalysis({ assets: ASSETS });
  const without = await listOf({ cc2 }), listed = await listOf({ cc2, nnAnalysis });
  assert.equal(createStaticNnAnalysis({ assets: null }), null);
  assert.equal(JSON.stringify(without).includes(BOT_ID), false);
  assert.deepEqual(listed, { ...without, bots: [...without.bots, { id: BOT_ID, label: BOT_LABEL, description: listed.bots.at(-1).description, summary: listed.bots.at(-1).summary,
    analysisOnly: true, experimental: true, available: true, reason: null, parameters: [] }] });
  // The size is said where the bot is chosen.
  assert.match(listed.bots.at(-1).summary, /^初回に約 40〜43 MB をダウンロード · 500 訪問 · 強さは未確認$/u);
  assert.equal(BOT_ID in INPUT_BOT_PROFILES, false);
  assert.doesNotMatch(readFileSync("cc2-gui/index.html", "utf8"), new RegExp(BOT_ID, "u"));
});

test("a match on either side, INPUT and /api/apply-s2 refuse the bot, and it answers in the shape of the local server", { skip }, async () => {
  const before = messages.length, base = cases.get("base");
  for (const sides of [{ left: BOT_ID, right: "cc2-raw" }, { left: "cc2-raw", right: BOT_ID }]) {
    const match = await api("/api/match/start", sides);
    assert.notEqual(match.status, 200);
    assert.match(JSON.stringify(match.body), new RegExp(`unsupported static bot ${BOT_ID}`, "u"));
    const input = await api("/api/input-match/start", { ...sides, seed: 42, maxTurns: null });
    assert.notEqual(input.status, 200);
    assert.match(JSON.stringify(input.body), /requires a registered input bot/u);
  }
  const { body } = await api("/api/suggest", { engine: BOT_ID, state: base.gui, opponentScreen: base.opponentScreen, decisionFrame: base.decisionFrame });
  assert.equal(messages.length, before + 1);
  assert.deepEqual(Object.keys(body), ["engine", "info", "suggestion", "verification"]);
  assert.deepEqual([body.engine, body.verification.comparison.engineId, body.verification.transition.legality.legal], [{ botType: BOT_ID, engineId: BOT_ID }, BOT_ID, true]);
  assert.deepEqual(body.suggestion.moves, [body.verification.move]);
  const applied = await api("/api/apply-s2", { engine: BOT_ID, state: base.gui, move: body.suggestion.moves[0] });
  assert.notEqual(applied.status, 200);
  assert.equal(applied.body.transition ?? null, null);
});

/** The page's bot list, preferences and analysis pick, on a bot list from the handlers. */
async function pageList(capabilities, { chosen }) {
  const element = (tag) => ({ tag, dataset: {}, children: [], append(...added) { this.children.push(...added); } });
  const select = (ids) => {
    const list = ids.map((value) => ({ value, dataset: {}, disabled: false }));
    return { groups: [], value: chosen, get options() { return [...list, ...this.groups.flatMap((group) => group.children)]; }, get selectedOptions() { return this.options.filter((o) => o.value === this.value); },
      querySelector: () => null, append(group) { this.groups.push(group); } };
  };
  const ids = ["cc2-raw", "cc2-s2-champion"], saved = [], listeners = {}, elements = { "analysis-bot": select(ids), "left-bot": select(ids), "right-bot": select(["human", ...ids]),
    "think-ms": {}, "match-bot-note": {}, "candidate-status": {} };
  elements["left-bot"].value = elements["right-bot"].value = "cc2-raw";
  const context = vm.createContext({ elements, document: { createElement: element }, window: { addEventListener: (type, listener) => { listeners[type] = listener; } }, NN_ANALYSIS_STATUS_EVENT, MULTITHREAD_UNAVAILABLE_EVENT: "other",
    fetch: async () => ({ ok: true, json: async () => structuredClone(capabilities) }), localStorage: { setItem: (_, text) => saved.push(JSON.parse(text)) } });
  vm.runInContext(`let b2bCharging = false, botCapabilities = new Map(), ordinaryAnalysisBot = null, normalAnalysisBot = null, analyzing = false, mode = "analysis", botParameters = {}, humanControls = {};
const BOT_PARAMETER_DEFINITIONS = {}, BOT_SIDES = [], CONTROL_PREFERENCE_IDS = ["analysis-bot"], TOGGLE_PREFERENCE_IDS = [], BOT_DEFAULTS_REVISION = 1, PREFERENCES_STORAGE_KEY = "k";
const syncInputBotOptions = () => {}, renderAnalysisEngineIdentity = () => {}, turnOffUnavailableMultithread = () => {}, shortBotLabel = (label) => label;
const analysisOnlyBot = (id) => botCapabilities.get(id)?.analysisOnly === true;
${["loadBotCapabilities", "renderAnalysisOnlyOptions", "savePreferences", "setCandidateStatus"].map((name) => fn(app, name)).join("\n")}`, context);
  await vm.runInContext("loadBotCapabilities()", context);
  return { elements, listeners, run: (code) => vm.runInContext(code, context), stored: () => { vm.runInContext("savePreferences()", context); return saved.at(-1).controls["analysis-bot"]; } };
}

test("the page lists the bot in a group of its own for analysis, and neither stores it nor falls back to it", async () => {
  const capabilities = (await api("/api/bots")).body;
  // cc2-raw cannot run here: the page has to move to another bot, and the network bot is not one it takes.
  capabilities.bots = capabilities.bots.map((bot) => ({ ...bot, available: bot.id !== "cc2-raw" }));
  let page = await pageList(capabilities, { chosen: "cc2-raw" });
  assert.equal(page.elements["analysis-bot"].value, "cc2-s2-champion");
  assert.deepEqual(page.elements["analysis-bot"].groups.map((group) => [group.label, group.children.map((option) => [option.value, option.textContent, option.disabled])]), [["実験", [[BOT_ID, BOT_LABEL, false]]]]);
  for (const side of ["left-bot", "right-bot"]) assert.deepEqual([page.elements[side].groups, page.elements[side].options.some((option) => option.value === BOT_ID)], [[], false]);
  // Nothing else can run: the network bot is still not selected.
  page = await pageList({ ...capabilities, bots: capabilities.bots.map((bot) => ({ ...bot, available: bot.id === BOT_ID })) }, { chosen: "cc2-raw" });
  assert.notEqual(page.elements["analysis-bot"].value, BOT_ID);
  // Chosen by hand it is not what is stored.
  page = await pageList((await api("/api/bots")).body, { chosen: "cc2-raw" });
  page.elements["analysis-bot"].value = BOT_ID;
  assert.equal(page.stored(), "cc2-raw");
  // The download is said on the line above the candidates, while this bot is being asked and at no other time.
  const say = (text) => { page.listeners[NN_ANALYSIS_STATUS_EVENT]({ detail: { text } }); return page.elements["candidate-status"].textContent; };
  assert.equal(say("ダウンロード中"), undefined);
  page.run("analyzing = true");
  assert.deepEqual([say("ダウンロード中"), say(null)], ["ダウンロード中", "—"]);
  page.elements["analysis-bot"].value = "cc2-raw";
  assert.equal(say("ダウンロード中"), "—");
  // The local server's group keeps its own name.
  page = await pageList({ ...capabilities, runtime: { mode: "local" } }, { chosen: "cc2-s2-champion" });
  assert.equal(page.elements["analysis-bot"].groups[0].label, "実験（この host だけ）");
});

// --- the worker and the page's side of it ------------------------------------------------------------------------------------------------
test("WebGPU is tried only where the browser has all it needs, and the WASM way is always there", async () => {
  const gpu = { requestAdapter: async () => ({}) }, Suspending = class {}, promising = () => {};
  assert.deepEqual(await backendsOf({ gpu, Suspending, promising }), ["WebGPU", "WASM"]);
  for (const missing of [{ Suspending, promising }, { gpu, promising }, { gpu, Suspending }, { gpu: { requestAdapter: async () => null }, Suspending, promising },
    { gpu: { requestAdapter: async () => { throw new Error("lost"); } }, Suspending, promising }]) assert.deepEqual(await backendsOf(missing), ["WASM"]);
  assert.deepEqual(Object.keys(BACKENDS), Object.keys(ASSETS.bytes));
});

test("parts that do not finish loading are given up with the reason, and only then", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = [], texts = [];
  class Silent extends EventTarget {
    constructor() { super(); started.push(this); }
    postMessage() {}
    terminate() { this.ended = true; }
    say(data) { this.dispatchEvent(Object.assign(new Event("message"), { data })); }
  }
  const { ask } = createNnClient({ assets: ASSETS, network: SCREEN_NETWORK, WorkerType: Silent, notify: (text) => texts.push(text) });
  const first = ask({ a: 1 });
  started[0].say({ loading: "WebGPU" });
  t.mock.timers.tick(LOAD_LIMIT_MS - 2);
  // Going on to the other backend does not start the time again.
  started[0].say({ loading: "WASM" });
  t.mock.timers.tick(1);
  assert.deepEqual([started[0].ended, texts.at(-1)], [undefined, "ダウンロード中 約 40 MB（WASM）"]);
  t.mock.timers.tick(1);
  await assert.rejects(first, /網 Q の読み込みが 5 分で終わらなかったので、やめました/u);
  assert.deepEqual([started[0].ended, texts.at(-1)], [true, null]);
  // The next question starts again. Once the parts are there, a long search is not cut off.
  const second = ask({ a: 2 });
  assert.equal(started.length, 2);
  started[1].say({ ready: true });
  t.mock.timers.tick(LOAD_LIMIT_MS * 2);
  started[1].say({ id: 2, answer: { move: 7 } });
  assert.deepEqual([await second, started[1].ended], [{ move: 7 }, undefined]);
});

test("a worker that fails says why and is not used again; questions are answered one after another", async () => {
  const started = [], texts = [];
  class Failing extends EventTarget {
    constructor() { super(); started.push(this); }
    postMessage(message) { this.message = message; }
    terminate() { this.ended = true; }
    say(data) { this.dispatchEvent(Object.assign(new Event("message"), { data })); }
  }
  const { ask } = createNnClient({ assets: ASSETS, network: SCREEN_NETWORK, WorkerType: Failing, notify: (text) => texts.push(text) });
  assert.equal(started.length, 0);
  const first = ask({ a: 1 }), second = ask({ a: 2 });
  started[0].say({ loading: "WASM" });
  started[0].say({ id: 1, error: "net.onnx: HTTP 404" });
  await assert.rejects(first, /網 Q の計算が止まりました: net\.onnx: HTTP 404/u);
  await assert.rejects(second, /HTTP 404/u);
  assert.deepEqual([started[0].ended, texts], [true, ["ダウンロード中 約 40 MB（WASM）", null]]);
  const third = ask({ a: 3 });
  assert.equal(started.length, 2);
  assert.deepEqual(started[1].message, { id: 3, request: { a: 3 } });
  started[1].dispatchEvent(Object.assign(new Event("error"), { message: "" }));
  await assert.rejects(third, /読み込めませんでした/u);

  const posted = [], order = [];
  let loads = 0;
  const answer = answering({ post: (message) => posted.push(message), load: async () => { loads += 1; return { backend: "WASM", network: null,
    search: async ({ n }) => { order.push(`${n} in`); await new Promise((done) => setTimeout(done, 5)); order.push(`${n} out`); return { move: n, visits: 500, evaluations: 480, ranking: [[n, 500, 1]], calls: 60 }; } }; } });
  await Promise.all([answer({ id: 1, request: { n: 7 } }), answer({ id: 2, request: { n: 8 } })]);
  assert.deepEqual([loads, order], [1, ["7 in", "7 out", "8 in", "8 out"]]);
  assert.deepEqual(posted, [{ ready: true }, { id: 1, answer: { move: 7, visits: 500, evaluations: 480, backend: "WASM" } }, { id: 2, answer: { move: 8, visits: 500, evaluations: 480, backend: "WASM" } }]);
});
