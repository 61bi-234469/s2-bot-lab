// The experimental network bot of the static GUI: what reaches its worker through the page's own /api/suggest, and that it is
// for SINGLE ANALYSIS and real-time matches alone, in a group of its own (its matches: nn-input-match.test.mjs). The worker here is
// the real message loop, bridge and search WASM on made-up answers of the network; every message to it is recorded.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import vm from "node:vm";
import { Worker as NodeWorker } from "node:worker_threads";
import { build } from "esbuild";

import { createGame, createGameFromReplayPosition, toS2GuiState } from "../cc2-gui/game.mjs";
import { formatInputExecutionTooltip } from "../cc2-gui/field-render.mjs";
import { LOAD_LIMIT_MS, NN_ANALYSIS_STATUS_EVENT, NN_MATCH_STATUS_EVENT, createNnClient } from "../cc2-gui/nn-analysis.mjs";
import { MATCH_WORKER } from "../cc2-gui/nn-match.mjs";
import { matchNotice, timeCutNotice } from "../cc2-gui/nn-notice.mjs";
import { BACKENDS, answering, backendsOf, matching } from "../cc2-gui/nn-worker.mjs";
import { createStaticCc2Runtime, createStaticNnAnalysis, createStaticNnMatchBot, installStaticTransport } from "../cc2-gui/static-host.mjs";
import { ABSENT, DIFFERENT, MALFORMED_COUNTS, MALFORMED_PIECES, SAME, caseOf, cases, formFaults } from "../scripts/nn-analysis-cases.mjs";
import { createGuiRequestHandlers } from "../src-js/gui-request-handlers.mjs";
import { EXPERIMENTAL_BOT_PARAMETER_DEFINITIONS } from "../src-js/bot-parameters.mjs";
import { INPUT_BOT_PROFILES, isInputBotType } from "../src-js/input-bot-contract.mjs";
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
const messages = [], results = [], workers = [], said = [], matched = [];
globalThis.addEventListener ??= () => {};
globalThis.dispatchEvent = (event) => { if (event.type === NN_ANALYSIS_STATUS_EVENT) said.push(event.detail.text); return true; };
class RecordingWorker extends EventTarget {
  constructor(url, { name } = {}) {
    super();
    // The worker of one side of a match is another one, under a name of its own.
    this.record = name === MATCH_WORKER ? matched : messages;
    if (name !== MATCH_WORKER) workers.push(String(url));
    this.answer = (name === MATCH_WORKER ? matching : answering)({ turn: async () => {}, post: (data) => { this.dispatchEvent(Object.assign(new Event("message"), { data: structuredClone(data) })); },
      load: async (loading) => {
        loading("WebGPU");
        const { search, standIn } = await openSearch(readFileSync(WASM));
        return { backend: "WebGPU", rows: 32, network: async (rows, count) => standIn(rows, count),
          search: async (request, network, live, rows) => { const { ms, ...result } = await search(request, network, live, rows); if (live) return { ...result, ms }; results.push(result); return result; } };
      } });
  }
  postMessage(message) { this.record.push(structuredClone(message)); void this.answer(structuredClone(message)); }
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
      for (const fault of formFaults(message.request, "s:0.7:2000:32_spawn")) faults.push(`${name}: ${fault}`);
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
  assert.equal(ARM, "s:0.7:2000:32_spawn");
  assert.deepEqual([cases.size, SAME.length, DIFFERENT.length], [25, 14, 6]);
  assert.deepEqual(await conformanceFaults(api), []);
  // Two passes of 22 answered cases, by one worker, started by the first question and loaded once.
  assert.equal(messages.length, 44);
  assert.equal(results.length, 44);
  assert.ok(results.every((result) => result.visits === 2000 && result.ranking.length > 1), "each decision is a whole search with its candidates");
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
  assert.equal(faults.filter((fault) => fault.endsWith(": message keys")).length, 22);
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
  assert.deepEqual([request({ state, opponentScreen, decisionFrame, arm: ARM }).network, request({ state, screen: opponentScreen, decisionFrame, arm: ARM }).network], ["R", "A"]);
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
${["selfPlayer", "opponentPlayer", "analysisCheck", "sceneTurn", "analyzeSide", "analyzePlayer", "opponentScreenOf"].map((name) => fn(replayView, name)).join("\n")}
${["openReplayPositionInAnalysis", "analysisOriginIsOnBoard", "requestAnalysisOnlyRow", "refusalOf"].map((name) => fn(app, name)).join("\n")}`, context);
  const open = (turn) => vm.runInContext(`turn = ${turn}; analyzeSide("left");`, context), analyse = () => vm.runInContext(`requestAnalysisOnlyRow(${JSON.stringify(BOT_ID)}, toS2GuiState(game))`, context);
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
    assert.match(row.note, /^網 R（相手の画面あり）· (?:2,000|1) 訪問 · WebGPU$/u, `turn ${turn}`);
    assert.equal(row.rows.length, 1);
  }
  // Without a screen the network gets the assumed opponent, and nothing of the replay's other players.
  // Of three players none is the opponent, and what is recorded for a later frame than the first turn's was not on the screen.
  const [, right] = ir.rounds[0].players, whole = ir.rounds[0].players, askedBefore = messages.length;
  const assumes = async () => {
    const row = await analyse(), { before, pieces, opponent } = messages.at(-1).request;
    assert.match(row.note, /^網 R（相手は空の盤面と仮定）· [\d,]+ 訪問 · WebGPU$/u);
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
  assert.match(listed.bots.at(-1).summary, /^初回に約 40〜43 MB ダウンロード · 最大 2,000 訪問 · 強さは未確認（対戦では、遅い端末ほど先読みが時間で打ち切られます）$/u);
  assert.equal(BOT_ID in INPUT_BOT_PROFILES, false);
  assert.doesNotMatch(readFileSync("cc2-gui/index.html", "utf8"), new RegExp(BOT_ID, "u"));
});

test("a match on either side, INPUT without the host's own bot and /api/apply-s2 refuse the bot, and it answers in the shape of the local server", { skip }, async () => {
  const before = messages.length, base = cases.get("base");
  const without = createGuiRequestHandlers({ cc2: {}, nnAnalysis: createStaticNnAnalysis({ assets: ASSETS }) });
  for (const sides of [{ left: BOT_ID, right: "cc2-raw" }, { left: "cc2-raw", right: BOT_ID }]) {
    const match = await api("/api/match/start", sides);
    assert.notEqual(match.status, 200);
    assert.match(JSON.stringify(match.body), new RegExp(`unsupported static bot ${BOT_ID}`, "u"));
    const input = await without.handle({ method: "POST", path: "/api/input-match/start", body: { ...sides, seed: 42, maxTurns: null } });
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

test("a build that carries the bot offers it for real-time matches, under another name and with its settings, and no other list changes", async () => {
  const listed = (await api("/api/bots")).body.bots, bot = listed.at(-1), { label, description, parameters } = EXPERIMENTAL_BOT_PARAMETER_DEFINITIONS[BOT_ID];
  const { groupNotes: _, ...shown } = bot;
  assert.deepEqual(shown, { id: BOT_ID, label, description, summary: bot.summary, analysisOnly: true, inputMatch: true, experimental: true, available: true, reason: null, parameters: structuredClone(parameters) });
  // One version under both names.
  assert.equal(label, "Nold Nlear 1.3.1（実験）");
  assert.equal(BOT_LABEL.split("（")[0], label.split("（")[0]);
  assert.deepEqual(parameters.map(({ key, defaultValue }) => [key, defaultValue]), [["ppsEnabled", true], ["pps", 1], ["visits", 2000], ["thinkTimeEnabled", true], ["thinkMs", 500], ["nextPieces", 14]]);
  assert.match(description, /強さは未確認/u);
  assert.equal(listed.filter(({ experimental, inputMatch }) => experimental || inputMatch).length, 1);
  assert.equal(createStaticNnMatchBot({ assets: null }), null);
  assert.equal(isInputBotType(BOT_ID), false);
});

/** The page's resolution worker (cc2-gui/cc2-worker.mjs, unbundled) in a thread; it loads nothing. */
const shim = `const { parentPort, workerData } = require("node:worker_threads"), queued = [];
globalThis.self = globalThis; self.postMessage = (message) => parentPort.postMessage(message); globalThis.fetch = async (url) => { throw new Error("fetched " + url); };
let ready = false; parentPort.on("message", (data) => ready ? self.onmessage({ data }) : queued.push(data));
import(workerData).then(() => { ready = true; for (const data of queued.splice(0)) self.onmessage({ data }); });`;
test("a match on the static host: the bot has its own worker for the network and the page's for the inputs, and no engine", { skip, timeout: 60_000 }, async () => {
  const started = [];
  class PagesWorker {
    constructor() {
      this.sent = [];
      started.push(this);
      this.worker = new NodeWorker(shim, { eval: true, workerData: new URL("../cc2-gui/cc2-worker.mjs", import.meta.url).href });
      this.worker.on("message", (data) => this.onmessage?.({ data }));
      this.worker.on("error", (error) => this.onerror?.({ message: error.message }));
    }
    postMessage(message) { this.sent.push(message); this.worker.postMessage(message); }
    terminate() { void this.worker.terminate(); }
  }
  const cc2 = createStaticCc2Runtime({ WorkerType: PagesWorker }), asked = matched.length, told = messages.length;
  const handlers = createGuiRequestHandlers({ cc2, nnAnalysis: createStaticNnAnalysis({ assets: ASSETS }), networkBot: createStaticNnMatchBot({ assets: ASSETS }) });
  const call = async (path, body) => { const result = await handlers.handle({ method: "POST", path: `/api/input-match/${path}`, body }); assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body; };
  try {
    let view = await call("start", { left: "human", right: BOT_ID, seed: 42, maxTurns: null, rightParameters: { ppsEnabled: false, visits: 50 } });
    assert.deepEqual(matched.slice(asked), [{ warm: true }]);
    const { sessionId } = view;
    for (let frame = 1; view.bots[1].inputExecution.plannedLocks === 0; frame += 1) {
      assert.ok(frame < 900, JSON.stringify(view.bots[1].inputExecution));
      view = await call("step", { sessionId, frame });
      await new Promise((resolve) => { setTimeout(resolve, 5); });
    }
    assert.ok(view.bots[1].inputExecution.resolutionOutcomes.preferred >= 1);
    assert.ok(matched.length > asked + 1 && messages.length === told, "a question to the match's worker, none to the analysis's");
    const kinds = started.flatMap(({ sent }) => sent.map(({ type, payload }) => (type === "init" ? `init ${payload.resolverOnly === true ? "for inputs alone" : payload.engine}` : type)));
    assert.deepEqual([...new Set(kinds)], ["init for inputs alone", "resolveInput"]);
    // The side's own line in the page's statistics.
    assert.match(formatInputExecutionTooltip(view.bots[1].inputExecution), /網（実験）: 方式 WebGPU \/ 先読み \d+回 \/ 訪問 平均 50 \/ 直近 50 \//u);
    assert.doesNotMatch(formatInputExecutionTooltip({ ...view.bots[1].inputExecution, network: undefined }), /網/u);
    await call("close", { sessionId });
  } finally {
    await cc2.closeSessions();
    for (const worker of started) worker.terminate();
  }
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
    "think-ms": {}, "match-bot-note": {}, "candidate-status": {}, "match-status": {}, "match-experiment-note": {}, "match-ttrm-compatible": { checked: true } };
  for (const id of ["left-bot", "right-bot"]) Object.assign(elements[id], { id, value: "cc2-raw" });
  const context = vm.createContext({ elements, document: { createElement: element }, window: { addEventListener: (type, listener) => { listeners[type] = listener; } }, NN_ANALYSIS_STATUS_EVENT, NN_MATCH_STATUS_EVENT, NETWORK_ASSETS: ASSETS, matchNotice, timeCutNotice, MULTITHREAD_UNAVAILABLE_EVENT: "other",
    fetch: async () => ({ ok: true, json: async () => structuredClone(capabilities) }), localStorage: { setItem: (_, text) => saved.push(JSON.parse(text)) } });
  vm.runInContext(`let b2bCharging = false, botCapabilities = new Map(), ordinaryAnalysisBot = null, normalAnalysisBot = null, analyzing = false, mode = "analysis", botParameters = {}, humanControls = {}, matchStarting = false, matchRunning = false, leftBotsNote = "", matchSeries = null;
const BOT_PARAMETER_DEFINITIONS = {}, BOT_SIDES = ["left", "right"], CONTROL_PREFERENCE_IDS = ["analysis-bot", "left-bot", "right-bot"], TOGGLE_PREFERENCE_IDS = [], BOT_DEFAULTS_REVISION = 1, EXPERIMENTAL_DEFAULTS_REVISION = 1, PREFERENCES_STORAGE_KEY = "k";
const INPUT_SUPPORTED_TYPES = new Set(["human", "cc2-raw", "cc2-s2-champion"]), ordinaryMatchBots = {};
const renderAnalysisEngineIdentity = () => {}, turnOffUnavailableMultithread = () => {}, shortBotLabel = (label) => label;
const renderBotSettingsSummary = () => {}, applyMultithreadIsolation = () => {}, renderMatchKeyLine = () => {}, renderMatchRunButton = () => {}, inputModeActive = () => false;
const analysisOnlyBot = (id) => botCapabilities.get(id)?.analysisOnly === true;
${["loadBotCapabilities", "renderAnalysisOnlyOptions", "savePreferences", "setCandidateStatus", "syncInputBotOptions", "inputBotAdmitted", "inputModeSelected", "leaveInputOnlyBots", "networkBotChosen", "renderExperimentNote", "matchSeriesWinner", "rememberOrdinaryMatchBot", "botLabelFor", "sideName"].map((name) => fn(app, name)).join("\n")}`, context);
  await vm.runInContext("loadBotCapabilities()", context);
  return { elements, listeners, run: (code) => vm.runInContext(code, context), stored: (id = "analysis-bot") => { vm.runInContext("savePreferences()", context); return saved.at(-1).controls[id]; } };
}

test("the page lists the bot in a group of its own for analysis, and neither stores it nor falls back to it", async () => {
  const capabilities = (await api("/api/bots")).body, { label } = capabilities.bots.at(-1);
  // cc2-raw cannot run here: the page has to move to another bot, and the network bot is not one it takes.
  capabilities.bots = capabilities.bots.map((bot) => ({ ...bot, available: bot.id !== "cc2-raw" }));
  let page = await pageList(capabilities, { chosen: "cc2-raw" });
  assert.equal(page.elements["analysis-bot"].value, "cc2-s2-champion");
  assert.deepEqual(page.elements["analysis-bot"].groups.map((group) => [group.label, group.children.map((option) => [option.value, option.textContent, option.disabled])]), [["実験", [[BOT_ID, label, false]]]]);
  // Nothing else can run: the network bot is still not selected.
  page = await pageList({ ...capabilities, bots: capabilities.bots.map((bot) => ({ ...bot, available: bot.id === BOT_ID })) }, { chosen: "cc2-raw" });
  for (const list of ["analysis-bot", "left-bot", "right-bot"]) assert.notEqual(page.elements[list].value, BOT_ID);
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

test("both sides of a match have the bot in the same group where the host plays it, and in no list where it does not", async () => {
  const capabilities = (await api("/api/bots")).body, bot = capabilities.bots.at(-1), others = capabilities.bots.slice(0, -1);
  const page = await pageList(capabilities, { chosen: "cc2-raw" }), sides = ["left-bot", "right-bot"].map((id) => page.elements[id]);
  for (const select of sides) assert.deepEqual(select.groups.map((group) => [group.label, group.children.map((option) => [option.value, option.textContent, option.disabled])]), [["実験", [[BOT_ID, bot.label, false]]]]);
  // A host that has it for analysis alone, as the local server's extension, and a build without its parts.
  const { inputMatch: _, ...analysis } = bot;
  for (const [bots, groups] of [[[...others, { ...analysis, label: BOT_LABEL }], 1], [others, 0]]) {
    const other = await pageList({ ...capabilities, bots }, { chosen: "cc2-raw" });
    assert.equal(other.elements["analysis-bot"].groups.length, groups);
    for (const id of ["left-bot", "right-bot"]) assert.deepEqual([other.elements[id].groups, other.elements[id].options.some((option) => option.value === BOT_ID)], [[], false]);
  }

  // Chosen by hand it is not stored: the side's last other bot is.
  page.run('for (const side of BOT_SIDES) rememberOrdinaryMatchBot(side)');
  sides[1].value = "cc2-s2-champion";
  page.run('rememberOrdinaryMatchBot("right")');
  for (const select of sides) select.value = BOT_ID;
  page.run('for (const side of BOT_SIDES) rememberOrdinaryMatchBot(side)');
  assert.deepEqual([page.stored("left-bot"), page.stored("right-bot")], ["cc2-raw", "cc2-s2-champion"]);

  // What a match downloads is said on its own line, while it starts and at no other time.
  const say = (text) => { page.listeners[NN_MATCH_STATUS_EVENT]({ detail: { text } }); return page.elements["match-status"].textContent; };
  assert.equal(say("ダウンロード中"), undefined);
  page.run("matchStarting = true");
  assert.deepEqual([say("ダウンロード中"), say(null)], ["ダウンロード中", "ダウンロード中"]);

  // Real time to real time: nothing happens, and what the bot downloads stays said. To the fixed search: both sides go back, with the reason, and the entry cannot be chosen.
  const note = page.elements["match-experiment-note"], option = (select) => select.options.find(({ value }) => value === BOT_ID);
  page.run("leaveInputOnlyBots(); syncInputBotOptions()");
  const notice = "Nold Nlear：初回に約 40〜43 MB をダウンロードします。遅い端末では先読みが時間で打ち切られ、調べる局面が減ります（強さへの影響は未確認）";
  assert.deepEqual([sides.map(({ value }) => value), note.hidden, note.textContent, option(sides[0]).disabled], [[BOT_ID, BOT_ID], false, notice, false]);
  page.elements["match-ttrm-compatible"].checked = false;
  page.run("leaveInputOnlyBots(); syncInputBotOptions()");
  assert.deepEqual([sides.map(({ value }) => value), note.hidden], [["cc2-raw", "cc2-s2-champion"], false]);
  assert.match(note.textContent, /LEFT を .+ に戻しました（Nold Nlear 1\.3\.1（実験） は実時間 \.ttrm の対戦だけで使えます）。RIGHT を /u);
  assert.doesNotMatch(note.textContent, /ダウンロード/u);
  for (const select of sides) {
    assert.equal(option(select).disabled, true);
    assert.equal(option(select).title, "固定探索 .json では使えません（実時間 .ttrm の対戦だけで使えます）");
    assert.deepEqual(select.options.filter(({ disabled }) => disabled).map(({ value }) => value), [BOT_ID]);
  }
  page.elements["match-ttrm-compatible"].checked = true;
  page.run("leaveInputOnlyBots(); syncInputBotOptions()");
  assert.deepEqual([note.hidden, option(sides[0]).disabled, option(sides[0]).title, sides[0].value], [true, false, "", "cc2-raw"]);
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
  await assert.rejects(first, /網 R の読み込みが 5 分で終わらなかったので、やめました/u);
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
  await assert.rejects(first, /網 R の計算が止まりました: net\.onnx: HTTP 404/u);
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
