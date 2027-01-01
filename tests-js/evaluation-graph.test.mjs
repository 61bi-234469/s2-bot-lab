// The evaluation graph of the detail metrics: what a point is, which decisions leave one, and how the page lays the points out.
// The same points on both hosts: gui-turn-match-native.test.mjs. The network bot in a real round: nn-input-match.test.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import { formatEvaluation, formatSeconds, graphGroups, mergePoints, moveEvaluationCursor, pointAt, renderEvaluationGraph, renderIdleEvaluationGraph, scoreAxis, segments, timeTicks } from "../cc2-gui/evaluation-graph.mjs";
import { canonicalPlacementToGuiMove } from "../cc2-gui/analysis-proposal.mjs";
import { createGame, toS2GuiState } from "../cc2-gui/game.mjs";
import { buildMatchReport, createRoundRecord } from "../cc2-gui/match-report.mjs";
import { emptyPreferences, sanitizePreferences } from "../cc2-gui/preferences.mjs";
import { F14_CORE_BOT_TYPES, f14CoreBaseProfile } from "../src-js/champion-parameters.mjs";
import { createGuiRequestHandlers } from "../src-js/gui-request-handlers.mjs";
import { guiStateToCanonical } from "../src-js/gui-state.mjs";
import { createInputExecutionRound } from "../src-js/input-execution-round.mjs";
import { SPSA_V11_SCALE_TYPES, VIEW_POINTS, askWithRootValues, createMatchEvaluations, evaluationKind, searchScore, winRate } from "../src-js/match-evaluation.mjs";
import { winRateOf } from "../src-js/nn-search-bridge.mjs";
import { buildExecutedInputTtrm } from "../src-js/replay/bot-match-ttrm-export.mjs";
import { parseTtrm } from "../src-js/replay/ttrm-parser.mjs";
import { buildReplayIR } from "../src-js/replay/ttrm-simulator.mjs";
import { listS2AmountOnlyPublicReachablePlacements } from "../src-js/s2-amount-only-public-candidates.mjs";
import { analyzeSimpleS2FinalPlacements } from "../src-js/simple-s2-bot.mjs";
import { fakeF14Decision } from "./helpers/fake-f14-decision.mjs";
import { playHuman } from "./helpers/human-match-player.mjs";

const CHAMPION = "cc2-s2-champion", FORMER = "cc2-s2-champion-spsa-v7", AUTO_OFF = { ppsBandAutoEnabled: false };
const values = (...list) => ({ schema: "cc2-s2-root-child-values/1", draws: list.length, children: list.map((value, i) => ({ identity: String(i), value, draws: 1 })) });

test("the win rate is the mean value of the visits, and the score the highest value of a root move", () => {
  assert.equal(winRateOf([[7, 3, 2.4], [9, 1, 0]]), 2.4 / 4);
  assert.equal(winRateOf([[7, 0, 0], [9, 0, 0]]), null);
  assert.equal(winRateOf([]), null);
  for (const [value, kept] of [[0, 0], [1, 1], [0.25, 0.25], [1.01, null], [-0.1, null], [NaN, null], [undefined, null], ["0.5", null]]) assert.equal(winRate(value), kept);
  assert.equal(searchScore(values(-120.5, -118, -1000)), -118);
  for (const none of [null, undefined, {}, values(), values(NaN), { ...values(1), schema: "other/1" }]) assert.equal(searchScore(none), null);
});

test("only bots with an evaluation have a kind, and one score scale means the same weights", () => {
  assert.deepEqual(evaluationKind("nn-screen-o"), { unit: "win-rate", scale: "win-rate" });
  for (const type of ["cc2-raw", "cc2-chouhy", "cc2-s2-f14", "cc2-s2-champion-legacy", "s2-simple", "human"]) assert.equal(evaluationKind(type), null);
  const weights = (type) => JSON.stringify(f14CoreBaseProfile(type).weightOverrides ?? null), same = weights(CHAMPION);
  for (const type of F14_CORE_BOT_TYPES) {
    assert.equal(evaluationKind(type).unit, "score");
    assert.equal(evaluationKind(type).scale, SPSA_V11_SCALE_TYPES.includes(type) ? "spsa-v11" : type);
    assert.equal(weights(type) === same, SPSA_V11_SCALE_TYPES.includes(type), type);
  }
});

test("the core is asked again only where it refuses the flag, and then no more", async () => {
  const request = { requestId: "a" }, asked = [], memory = { refused: false };
  const old = async (sent) => { asked.push(sent); return sent.diagnostics ? { status: "error", reason: "invalid-input" } : { status: "move" }; };
  assert.deepEqual(await askWithRootValues(old, request, memory), { response: { status: "move" }, rootChildValues: null });
  await askWithRootValues(old, request, memory);
  assert.deepEqual(asked, [{ ...request, diagnostics: { rootChildValues: true } }, request, request]);
  // An answer without a move and a failure are the caller's, and are asked once.
  for (const answer of [{ status: "error", reason: "empty-candidates" }, { status: "root-no-move" }]) {
    let count = 0;
    assert.deepEqual(await askWithRootValues(async () => { count += 1; return answer; }, request, { refused: false }), { response: answer, rootChildValues: null });
    assert.equal(count, 1);
  }
  await assert.rejects(askWithRootValues(async () => { throw new Error("core stopped"); }, request, { refused: false }), /core stopped/);
  // A request that is refused either way does not blame the flag.
  const still = { refused: false };
  assert.equal((await askWithRootValues(async () => ({ status: "error", reason: "invalid-input" }), request, still)).response.status, "error");
  assert.equal(still.refused, false);
  const report = values(-3), { response, rootChildValues } = await askWithRootValues(async () => ({ status: "move", diagnostics: { other: 1, rootChildValues: report } }), request, { refused: false });
  assert.deepEqual([response, rootChildValues], [{ status: "move", diagnostics: { other: 1 } }, report]);
});

test("a round keeps one point a turn and a view the last of them, and says why there are none", () => {
  const round = createMatchEvaluations({ types: { left: CHAMPION, right: "human" }, graph: true });
  for (let turn = 1; turn <= 12; turn += 1) round.put("left", { turn, frame: turn * 60, value: -turn });
  round.put("left", { turn: 12, frame: 725, value: -50 });
  round.put("left", { turn: 11, frame: 999, value: 0 });
  round.put("left", { turn: 13, frame: 780, value: null });
  round.put("left", undefined);
  round.put("right", { turn: 1, frame: 0, value: 1 });
  const { points, ...rest } = round.view("left");
  assert.deepEqual(rest, { unit: "score", scale: "spsa-v11", missing: null });
  assert.equal(points.length, VIEW_POINTS);
  assert.deepEqual(points.slice(-2), [[11, 660, -11], [12, 725, -50]]);
  assert.equal(round.view("right"), null);
  round.asking("left").refused = true;
  assert.equal(round.view("left").missing, "refused");
  const without = createMatchEvaluations({ types: { left: CHAMPION, right: "nn-screen-o" } });
  assert.equal(without.asking("left"), null);
  assert.deepEqual([without.view("left").missing, without.view("left", { asked: true }).missing, without.view("right").missing], ["not-asked", null, null]);
});

/** A core whose search values the position at -100 less the turn, where it is asked for it. */
function core({ knows = true, value = (turn) => -100 - turn } = {}) {
  const asked = [];
  return { asked, async decideF14(payload) {
    const { request } = payload, flagged = request.diagnostics !== undefined;
    asked.push(request);
    if (flagged && !knows) return { type: "f14_decision", status: "error", reason: "invalid-input", requestId: request.requestId };
    const decision = fakeF14Decision(payload);
    return flagged ? { ...decision, diagnostics: { ...decision.diagnostics, rootChildValues: values(value(request.selector.time.piecesPlaced + 1), -900) } } : decision;
  }, async closeSessions() {} };
}
async function firstMove(fake, start) {
  const api = createGuiRequestHandlers({ cc2: fake, rgSpikePool: null, now: () => 0, wait: async () => {} });
  const call = async (method, path, body) => { const result = await api.handle({ method, path, body }); assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body; };
  await call("POST", "/api/match/start", { left: FORMER, right: "s2-simple", seed: 42, maxTurns: 1, ...start });
  let view;
  do { view = await call("POST", "/api/match/step", {}); } while (fake.asked.length === 0);
  return { view, call };
}

test("a fixed-search match asks a core for the graph only when it was started with it, and plays the same move", async () => {
  const plain = core(), without = await firstMove(plain, {}), graphed = core(), withGraph = await firstMove(graphed, { evaluationGraph: true });
  assert.ok(plain.asked.every(({ diagnostics }) => diagnostics === undefined));
  assert.deepEqual(without.view.bots[0].evaluation, { unit: "score", scale: FORMER, points: [], missing: "not-asked" });
  assert.deepEqual(graphed.asked.map(({ diagnostics, ...request }) => [diagnostics, request]), plain.asked.map((request) => [{ rootChildValues: true }, request]));
  assert.deepEqual(withGraph.view.bots[0].move, without.view.bots[0].move);
  assert.deepEqual(withGraph.view.bots[0].evaluation, { unit: "score", scale: FORMER, points: [[1, 0, -101]], missing: null });
  assert.equal(withGraph.view.bots[1].evaluation, null);
  // Neither the request of the page nor a value is in what is saved.
  let { view } = withGraph;
  while (view.outcome.complete !== true) view = await withGraph.call("POST", "/api/match/step", {});
  assert.doesNotMatch(JSON.stringify(await withGraph.call("GET", "/api/match/round")), /evaluation|-101/iu);
  assert.doesNotMatch(JSON.stringify([view.config, view.replayMeta]), /evaluation/iu);
  const names = { left: "a", right: "b" }, config = { left: FORMER, right: "s2-simple", firstTo: 1 };
  const report = buildMatchReport({ date: new Date(0), build: null, config, names, labels: names, score: { left: 1, right: 0, draws: 0 }, records: [createRoundRecord(view, { config, seed: 42, definitions: {} })] });
  assert.doesNotMatch(report, /evaluation|-101/iu);
});

test("a core that does not know the flag, and one whose value is no number, play on without a line", async () => {
  const old = core({ knows: false }), { view } = await firstMove(old, { evaluationGraph: true });
  assert.deepEqual(old.asked.map(({ diagnostics }) => diagnostics !== undefined), [true, false]);
  assert.deepEqual([view.bots[0].evaluation.points, view.bots[0].evaluation.missing, view.bots[0].stats.turns], [[], "refused", 1]);
  const broken = await firstMove(core({ value: () => NaN }), { evaluationGraph: true });
  assert.deepEqual([broken.view.bots[0].evaluation.points, broken.view.bots[0].stats.turns], [[], 1]);
});

test("where a person locks during the search the point stays that of the position that was searched", async () => {
  const fake = core(), { decideF14 } = fake, seed = 42;
  let release, begun;
  const gate = new Promise((resolve) => { release = resolve; }), started = new Promise((resolve) => { begun = resolve; });
  fake.decideF14 = async (payload) => { begun(); await gate; return decideF14(payload); };
  const api = createGuiRequestHandlers({ cc2: fake, now: () => 0, wait: async () => {} }), post = (path, body) => api.handle({ method: "POST", path: `/api/match/${path}`, body });
  await post("start", { left: "human", right: CHAMPION, seed, evaluationGraph: true });
  const step = post("step", { lockFrame: 0 });
  await started;
  const { placement } = analyzeSimpleS2FinalPlacements(guiStateToCanonical(toS2GuiState(createGame(seed))), { topN: 1 }).moves[0];
  const human = await post("human-lock", { lockFrame: 1001, placement });
  assert.equal(human.status, 200, JSON.stringify(human.body));
  assert.deepEqual(human.body.bots[1].evaluation.points, [], "not before the move is locked");
  release();
  const { status, body } = await step;
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.bots[1].evaluation.points, [[1, 0, -101]]);
});

test("a move that is thrown away because the match ended during its search leaves no point", async () => {
  const fake = core(), { decideF14 } = fake;
  let release, begun;
  const gate = new Promise((resolve) => { release = resolve; }), started = new Promise((resolve) => { begun = resolve; });
  fake.decideF14 = async (payload) => { begun(); await gate; return decideF14(payload); };
  const api = createGuiRequestHandlers({ cc2: fake, now: () => 0, wait: async () => {} }), post = (path, body) => api.handle({ method: "POST", path: `/api/match/${path}`, body });
  await post("start", { left: "human", right: CHAMPION, seed: 42, evaluationGraph: true });
  const step = post("step", { lockFrame: 0 });
  await started;
  const lost = await post("human-topout", { penaltyRows: 22 });
  assert.deepEqual([lost.status, lost.body.outcome?.complete], [200, true], JSON.stringify(lost.body));
  release();
  const late = await step;
  assert.deepEqual([late.status, late.body.error], [409, "match-complete"]);
  assert.deepEqual(lost.body.bots[1].evaluation.points, []);
});

test("a simultaneous turn that the person's blocked HOLD ends has no point of the bot's half", async () => {
  // The core plays its lowest move, so the bot lives while the person stacks a tower.
  const searched = [], cc2 = { async closeSessions() {}, async decideF14({ request }) {
    const turn = request.selector.time.piecesPlaced + 1;
    const lowest = listS2AmountOnlyPublicReachablePlacements(request.selector).filter(({ usedHold, rotation }) => !usedHold && rotation === "spawn").sort((a, b) => a.y - b.y || a.x - b.x)[0];
    const decision = fakeF14Decision({ request }, canonicalPlacementToGuiMove(lowest).location);
    searched.push(turn);
    return request.diagnostics === undefined ? decision : { ...decision, diagnostics: { ...decision.diagnostics, rootChildValues: values(-100 - turn) } };
  } };
  const api = createGuiRequestHandlers({ cc2, now: () => 0, wait: async () => {} }), points = new Map();
  const call = async (path, body) => {
    const { status, body: view } = await api.handle({ method: "POST", path, body });
    assert.equal(status, 200, JSON.stringify(view));
    for (const point of view.bots[1].evaluation.points) points.set(point[0], point[2]);
    return view;
  };
  const opened = await call("/api/match/start", { left: "human", right: CHAMPION, rightParameters: AUTO_OFF, seed: 10, maxTurns: null, evaluationGraph: true, turnMatch: { enabled: true, order: "simultaneous" } });
  const { view } = await playHuman(call, opened, (piece) => (piece === "O" ? { x: 6 } : { x: 6, turns: 1 }), { claimBlockedHold: true });
  assert.equal(view.outcome.reason, "hold-top-out");
  const { turns } = view.bots[1].stats;
  assert.ok(turns >= 5);
  assert.equal(searched.at(-1), turns + 1, "the bot had searched the turn that was not played");
  assert.deepEqual([...points], Array.from({ length: turns }, (_, i) => [i + 1, -101 - i]));
});

test("the page joins the points of the views, and a turn that is missing breaks the line", () => {
  let history = [];
  for (const points of [[[1, 0, 1]], [[1, 0, 1], [2, 60, 2]], [[2, 61, 3], [4, 180, 5]], []]) history = mergePoints(history, points);
  assert.deepEqual(history, [[1, 0, 1], [2, 61, 3], [4, 180, 5]]);
  assert.deepEqual(segments(history).map((run) => run.map(([turn]) => turn)), [[1, 2], [4]]);
  assert.deepEqual(segments([]), []);
  assert.deepEqual([pointAt(history, 60), pointAt(history, 61), pointAt(history, 999), pointAt(history, -5), pointAt([], 5)].map((point) => point?.[0] ?? null), [1, 2, 4, null, null]);
});

test("one plot for values of one scale, two for the others, and none without a bot that has them", () => {
  const rate = { unit: "win-rate", scale: "win-rate" }, v11 = { unit: "score", scale: "spsa-v11" }, v7 = { unit: "score", scale: FORMER };
  for (const [left, right, groups] of [[v11, v11, [["left", "right"]]], [rate, rate, [["left", "right"]]], [rate, v11, [["left"], ["right"]]], [v7, v11, [["left"], ["right"]]],
    [null, rate, [["right"]]], [v11, null, [["left"]]], [null, null, []]]) assert.deepEqual(graphGroups({ left, right }), groups);
});

test("a move that loses at once does not flatten the rest of the score's axis", () => {
  assert.deepEqual(scoreAxis([-118, -121, -115]), [-150, -90]);
  assert.deepEqual(scoreAxis([-118, -102, -149, -94, -1000]), [-150, -90]);
  assert.deepEqual(scoreAxis([-118, -110, -193]), [-200, -110]);
  for (const list of [[], [-118], [0], [-1000], [-118, -118.4, -60]]) {
    const [low, high] = scoreAxis(list);
    assert.ok(high - low >= 60 && low % 10 === 0 && high % 10 === 0, `${list}: ${low} to ${high}`);
    if (list.length > 0) assert.ok(low <= list[0] && list[0] <= high);
  }
});

test("times and values as they are read", () => {
  assert.deepEqual(timeTicks(16, 5), [0, 5, 10, 15]);
  assert.deepEqual(timeTicks(1, 3), [0, 1]);
  assert.equal(timeTicks(250, 12).at(-1), 240);
  assert.deepEqual([[59.94, 1], [59.96, 1], [7199 / 60, 1], [65, 0], [3.25, 1]].map((each) => formatSeconds(...each)), ["59.9秒", "1:00.0", "2:00.0", "1:05", "3.3秒"]);
  assert.deepEqual([formatEvaluation("win-rate", 0.6214), formatEvaluation("win-rate", 0.6214, 1), formatEvaluation("score", -118.26), formatEvaluation("score", -118.26, 1)], ["62%", "62.1%", "−118", "−118.3"]);
});

test("the figures stay what a page without a saved choice shows, and the choice is kept", () => {
  const html = readFileSync(new URL("../cc2-gui/index.html", import.meta.url), "utf8");
  assert.match(html, /id="match-metrics-figures-button" type="button" aria-pressed="true"/u);
  assert.match(html, /<input id="match-metrics-graph" type="checkbox" hidden>/u);
  assert.match(html, /id="match-evaluation-graph" hidden>/u);
  assert.match(html, /<input id="replay-metrics-graph" type="checkbox" hidden>/u);
  assert.match(html, /id="replay-evaluation-graph" hidden>/u);
  for (const id of ["match-metrics-graph", "replay-metrics-graph"]) {
    assert.equal(id in emptyPreferences().toggles, false);
    assert.equal(sanitizePreferences({ toggles: { [id]: true } }, () => ({})).toggles[id], true);
  }
});

const source = (file) => readFileSync(new URL(`../cc2-gui/${file}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const shipped = (text, name) => text.match(new RegExp(`^(?:async |export )?function ${name}\\([\\s\\S]*?^}`, "m"))[0].replace(/^export /u, "");

test("REPLAY gets the evaluations of the rounds it opens, and a round that is left out takes its own away", async () => {
  const rounds = [["a", 4], [null, 0], ["b", 4], ["c", 4]].map(([text, size]) => (text === null ? {} : { executedTtrm: { text: text.repeat(size) } })), of = ["A", "-", "B", "C"];
  const open = async ({ format, limit = 1000, roundEvaluations = of }) => {
    const calls = [], app = vm.createContext({ matchRoundFinalization: null, matchSeries: { rounds, roundEvaluations, config: { seed: 1 } }, File: class {}, structuredClone,
      MATCH_REPLAY_IMPORT_LIMIT: limit, MATCH_REPLAY_SCHEMA: "s", selectedExportFormat: () => format, matchPlayerNames: () => null, showReplayTab() {}, setMatchExportMessage() {},
      aggregateInputTtrm: (records) => records.map(({ text }) => text).join(""), openReplayFile: (_, options) => calls.push(options), openReplayDocument: (document, _, options) => calls.push({ ...options, rounds: document.rounds.length }) });
    for (const name of ["openMatchReplay", "latestInputReplayWithinLimit", "matchReplayDocument"]) vm.runInContext(shipped(source("app.mjs"), name), app);
    await app.openMatchReplay();
    return JSON.parse(JSON.stringify(calls));
  };
  assert.deepEqual(await open({ format: "ttrm" }), [{ evaluations: ["A", "B", "C"] }]);
  assert.deepEqual(await open({ format: "ttrm", limit: 10 }), [{ evaluations: ["B", "C"] }]);
  assert.deepEqual(await open({ format: "json" }), [{ evaluations: of, rounds: 4 }]);
});

test("both kinds of a played match name their players in REPLAY by the side they were on", async () => {
  const { call } = await firstMove(core(), {});
  assert.deepEqual((await call("GET", "/api/match/round")).players.map(({ id }) => id), ["left", "right"]);
  const round = createInputExecutionRound({ seed: 42 }), drop = (frame) => ["keydown", "keyup"].map((type) => ({ frame, type, data: { key: "hardDrop", subframe: 0 } }));
  while (round.status === "active" && round.frame < 400) round.tick({ left: drop(round.frame), right: round.frame % 3 === 0 ? drop(round.frame) : [] });
  const [replayed] = buildReplayIR(parseTtrm(buildExecutedInputTtrm(round).text)).rounds;
  assert.deepEqual(replayed.players.map(({ id }) => id), ["left", "right"]);
});

/* As much of a page as the graph uses. */
function page() {
  class Node {
    constructor(name) { Object.assign(this, { name, children: [], attributes: {}, style: {}, dataset: {}, listeners: {}, captured: null, text: "" }); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute(key, value) { this.attributes[key] = value; }
    addEventListener(type, run) { this.listeners[type] = run; }
    getBoundingClientRect() { return { left: 0 }; }
    setPointerCapture(id) { this.captured = id; }
    hasPointerCapture(id) { return this.captured === id; }
    set textContent(text) { this.text = text; }
    get textContent() { return this.text + this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join(""); }
    all(match) { return this.children.flatMap((child) => (typeof child === "string" ? [] : [...(match(child) ? [child] : []), ...child.all(match)])); }
    of(name) { return this.all((node) => node.attributes.class === name || node.className === name); }
  }
  globalThis.document = { createElement: (name) => new Node(name), createElementNS: (_, name) => new Node(name) };
  return new Node("div");
}
const side = (more) => ({ name: "bot", unit: "score", scale: "a", missing: null, points: [], ...more });
const shownValues = (container) => container.of("evaluation-value").filter(({ attributes }) => attributes.visibility === "visible").map(({ textContent }) => textContent);

test("in a replay the values are those of its place, which moves without drawing the lines again, and a press goes there", (t) => {
  t.after(() => { delete globalThis.document; });
  const container = page(), sought = [], points = { left: [[1, 0, -110], [2, 60, -120], [3, 120, -130]], right: [[1, 30, -140], [3, 90, -100]] };
  const draw = (more) => renderEvaluationGraph(container, { sides: { left: side({ points: points.left }), right: side({ points: points.right }) }, width: 1108, round: 1, replay: { end: 200, frame: 0, seek: (frame) => sought.push(frame) }, ...more });
  draw();
  const lines = container.of("evaluation-line"), [place] = container.of("evaluation-place");
  assert.deepEqual(shownValues(container), ["L −110"], "the right side has not decided yet");
  moveEvaluationCursor(container, 75);
  assert.deepEqual(shownValues(container), ["L −120", "R −140"]);
  assert.equal(place.attributes.x1, String(42 + 75 / 200 * 1000));
  moveEvaluationCursor(container, 1e6);
  assert.deepEqual([shownValues(container), place.attributes.x1], [["L −130", "R −100"], "1042"]);
  moveEvaluationCursor(container, 10);
  assert.deepEqual(shownValues(container), ["L −110"]);
  assert.ok(container.of("evaluation-line").every((line, i) => line === lines[i]));
  const [plot] = container.of("evaluation-plot"), press = (type, clientX, more = {}) => plot.listeners[type]({ clientX, pointerId: 1, button: 0, pointerType: "mouse", ...more });
  press("pointermove", 542);
  assert.deepEqual(sought, [], "pointing alone goes nowhere");
  press("pointerdown", 542, { button: 2 });
  press("pointerdown", 542);
  press("pointermove", 292);
  press("pointermove", -50);
  press("pointermove", 5000);
  assert.deepEqual(sought, [100, 50, 0, 200]);
  // A finger: a scroll of the page goes nowhere, a tap and a drag along the graph do.
  sought.length = 0;
  const touch = (type, clientX) => press(type, clientX, { pointerType: "touch" });
  for (const [type, x] of [["pointerdown", 542], ["pointermove", 545], ["pointercancel", 0]]) touch(type, x);
  assert.deepEqual(sought, []);
  for (const [type, x] of [["pointerdown", 542], ["pointermove", 545], ["pointerup", 542]]) touch(type, x);
  assert.deepEqual(sought, [100]);
  for (const [type, x] of [["pointerdown", 542], ["pointermove", 642], ["pointermove", 542], ["pointerup", 542]]) touch(type, x);
  assert.deepEqual(sought, [100, 120, 100]);
  touch("pointerleave", 0);
  assert.equal(container.of("evaluation-readout")[0].hidden, true);
});

test("a match shows the last values and goes nowhere, and a side that is not recorded does not wait for a move", (t) => {
  t.after(() => { delete globalThis.document; });
  const container = page(), draw = (left, right) => renderEvaluationGraph(container, { sides: { left: side(left), right: side(right) }, width: 1122, round: 1 });
  draw({ points: [[1, 0, -110], [2, 60, -120]] }, { scale: "b", missing: "not-asked" });
  assert.deepEqual([shownValues(container), container.of("evaluation-place").length], [["L −120"], 0]);
  const [waiting, none] = [/最初の手を待っています/u, /評価の記録がありません/u];
  assert.match(container.textContent, none);
  assert.doesNotMatch(container.textContent, waiting);
  container.of("evaluation-plot")[0].listeners.pointerdown({ clientX: 100, pointerId: 1, button: 0, pointerType: "mouse" });
  draw({}, { unit: null });
  assert.match(container.textContent, waiting);
  renderIdleEvaluationGraph(container, "x");
  moveEvaluationCursor(container, 5);
  assert.equal(container.textContent, "x");
});

test("the graph of a replay follows the player through a swap, and a file has none", () => {
  const drawn = [], known = [{ left: { unit: "score", scale: "a", missing: null, points: [[1, 0, -1]] }, right: null }], players = [{ id: "left" }, { id: "right" }];
  const view = (more) => {
    const app = vm.createContext({ elements: { "replay-evaluation-graph": {} }, evaluationWidth: 500, ir: {}, evaluations: known, roundIndex: 0, selfId: "left", importId: 1, cursorFrame: 7, seekTo() {}, endFrame: () => 90, playable: () => true,
      selfPlayer: () => players.find(({ id }) => id === app.selfId), opponentPlayer: () => players.find(({ id }) => id !== app.selfId), playerName: ({ id }) => `bot of ${id}`, matchMedia: () => ({ matches: false }),
      renderEvaluationGraph: (_, model) => drawn.push(model), renderIdleEvaluationGraph: (_, text) => drawn.push(text), ...more });
    vm.runInContext(shipped(source("replay-view.mjs"), "renderEvaluation"), app);
    app.renderEvaluation();
    return JSON.parse(JSON.stringify(drawn.pop() ?? null));
  };
  const before = view({}), after = view({ selfId: "right" });
  assert.deepEqual([before.sides.left.name, before.sides.left.points, before.sides.right.unit], ["bot of left", [[1, 0, -1]], null]);
  assert.deepEqual([after.sides.right, after.sides.left.unit], [before.sides.left, null]);
  assert.notEqual(before.round, after.round);
  assert.deepEqual([before.replay.end, before.replay.frame], [90, 7]);
  assert.match(view({ ir: null }), /直前の対戦を開くと/u);
  assert.match(view({ evaluations: null }), /このリプレイには評価の記録がありません/u);
  assert.match(view({ roundIndex: 3 }), /このリプレイには評価の記録がありません/u);
  assert.match(view({ playable: () => false }), /再生できません/u);
  assert.equal(view({ evaluationWidth: 0 }), null);
});
