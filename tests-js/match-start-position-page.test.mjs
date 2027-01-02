// この局面を使う on the page: the shipped functions of the replay viewer, the dialog and the match tab over stand-in elements.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import { MATCH_FIELD_ROWS, VISIBLE_ROWS } from "../cc2-gui/field-render.mjs";
import { boardFromCells, placementCells, spawnFits } from "../cc2-gui/game.mjs";
import { buildMatchReport, startPositionText } from "../cc2-gui/match-report.mjs";
import { replayAnalysisPosition, replayAnalysisTurn, replayStartPosition, replayTurnAt } from "../src-js/replay/replay-analysis-position.mjs";
import { stopFrameAt } from "../src-js/replay/replay-timeline.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const app = read("../cc2-gui/app.mjs"), viewer = read("../cc2-gui/replay-view.mjs"), page = read("../cc2-gui/index.html");
/** Takes the named functions of a module into a context, as they ship. */
function shipped(source, names, context) {
  const made = vm.createContext(context);
  for (const name of names) vm.runInContext(source.match(new RegExp(`^(?:export )?((?:async )?function ${name}\\([\\s\\S]*?^})`, "m"))[1], made, { filename: name });
  return made;
}
const elementsOf = (make = () => ({})) => { const nodes = {}; return new Proxy(nodes, { get: (_, id) => (nodes[id] ??= { id, textContent: "", hidden: false, disabled: false, replaceChildren() {}, ...make(id) }) }); };
const nothing = () => {};
const plain = (value) => JSON.parse(JSON.stringify(value));
const cells = (...rows) => [...rows].reverse().join("").padEnd(400, "_");
const position = (turn, extra = {}) => ({ turn, board: cells("GGGG_GGGGG"), current: "T", hold: "I", next: [..."SZOLJI"], combo: 2, b2b: 3, garbage: [{ amount: 2, holeSize: 1 }], ...extra });

// --- the viewer -----------------------------------------------------------------------------------------------------------------------
/** A player of a fixed-search record whose `locks` settle one a second; `field` is the 23 rows that stand all along. */
const player = (id, locks, field = Array(230).fill(0)) => {
  const point = { current: 6, hold: null, next: Array(20).fill(1), field };
  return { id, initial: point, resolvedOptions: {}, garbageEvents: [], terminal: { frame: 700, reason: "winner" }, locks: Array.from({ length: locks }, (_, index) => ({ frame: 60 * (index + 1), ...point, fieldBefore: field, fieldAfter: field, clear: { b2b: -1, ren: -1, lines: 0 } })) };
};
const BLOCKED = Array.from({ length: 230 }, (_, index) => (index % 10 === 9 ? 0 : 8));
function viewerWith(left, right, { frame, selfIndex, turnStop = false }) {
  const scenes = [], analysed = [];
  const context = shipped(viewer, ["analysisTurn", "sceneTurn", "renderUseButton", "startRefusal", "startOf", "useScene", "analysisCheck", "analyzeSide", "analyzePlayer", "analyzedNeighbours", "analyzeTurn", "returnToAnalyzedTurn", "showAnalyzedTurn", "setText"], {
    elements: elementsOf(), turnChecks: new WeakMap(), startChecks: new WeakMap(), matchGoesOn: false, cursorFrame: frame, selfIndex, turnStop, selfPlayer: () => context.left, opponentPlayer: () => context.right, left, right,
    playable: () => true, pausePlayback() {}, sceneDialog: { show: (scene) => scenes.push(scene) }, analyzeHandler: ({ position }) => analysed.push(position.turn), analyzed: null, ir: { meta: {}, rounds: [{ players: [left, right] }] }, roundIndex: 0, fileName: "",
    currentRound: () => context.ir.rounds[0], playerName: () => "", opponentScreenOf: () => null, stopFrameAt,
    stepToPoint: (turn) => { context.selfIndex = turn; context.turnStop = true; context.cursorFrame = stopFrameAt(context.left, turn); },
    seekTo: (to) => { context.cursorFrame = to; context.turnStop = false; context.selfIndex = context.left.locks.filter((lock) => lock.frame <= to).length; },
    ANALYSIS_REFUSALS: { "no-such-turn": "この先に手がありません" }, SPAWN_BLOCKED: viewer.match(/^const SPAWN_BLOCKED = "(.+)";$/mu)[1],
    replayAnalysisPosition, replayAnalysisTurn, replayStartPosition, replayTurnAt, spawnFits, boardFromCells });
  const button = () => { context.renderUseButton(true); return [context.elements["replay-use-detail"].textContent, context.elements["replay-use"].disabled]; };
  const scene = () => { context.useScene(); return scenes.at(-1); };
  return { context, scenes, analysed, button, scene };
}

test("the button names what the scene is good for, and the dialog gets each side in its own turn", () => {
  // Turn stepping stands one frame before the lock of turn 5; the right player has placed 2 by then.
  const stepped = viewerWith(player("a", 9), { ...player("b", 9), locks: player("b", 9).locks.map((lock, index) => ({ ...lock, frame: 120 * (index + 1) })) }, { frame: 299.5, selfIndex: 5, turnStop: true });
  assert.deepEqual(stepped.button(), ["解析・対戦", false]);
  const { left, right, matchGoesOn } = stepped.scene();
  assert.deepEqual([left.turn, left.position.turn, left.board, right.turn, matchGoesOn], [5, 5, left.position.board, 3, false]);
  assert.deepEqual(plain([left.refusal, right.refusal]), [{ analysis: "", match: "" }, { analysis: "", match: "" }]);
  // Mid-air it is the turn after the last settled lock.
  assert.equal(viewerWith(player("a", 9), player("b", 9), { frame: 310, selfIndex: 5 }).scene().left.turn, 6);
});

test("the end of a round is a start for who is still alive there, and a turn to analyse for nobody", () => {
  // The round's end is a point of its own after the last lock.
  for (const turnStop of [false, true]) {
    const { button, scene } = viewerWith(player("a", 9), player("b", 9, BLOCKED), { frame: 700, selfIndex: 10, turnStop });
    assert.deepEqual(button(), ["対戦", false]);
    const { left, right } = scene();
    assert.deepEqual([left.turn, right.turn, right.position, right.board.length], [10, 10, null, 400]);
    assert.deepEqual(plain([left.refusal, right.refusal]), [{ analysis: "この先に手がありません", match: "" }, { analysis: "この先に手がありません", match: "出現位置が埋まっています" }]);
  }
  assert.deepEqual(viewerWith(player("a", 9, BLOCKED), player("b", 9, BLOCKED), { frame: 700, selfIndex: 10 }).button(), ["この先に手がありません", true]);
  const alone = viewerWith(player("a", 9), undefined, { frame: 310, selfIndex: 5 });
  assert.deepEqual([alone.button(), alone.scene().right.refusal.match], [["解析・対戦", false], "プレイヤーがいません"]);
});

test("while a match goes on the scene can still be analysed", () => {
  const { context, button, scene } = viewerWith(player("a", 9), player("b", 9), { frame: 310, selfIndex: 5 });
  context.matchGoesOn = true;
  assert.deepEqual([button(), scene().matchGoesOn], [["解析", false], true]);
  assert.match(app, /const active = matchSeriesActive\(\);[\s\S]{0,700}setMatchGoesOn\(active\);/u, "the run button's state is the one the viewer is told");
});

test("the right player is analysed on their own turns, and both stay on their side", () => {
  const right = { ...player("b", 9), locks: player("b", 9).locks.map((lock, index) => ({ ...lock, frame: 100 * (index + 1) })), terminal: { frame: 1000 } };
  const { context, analysed } = viewerWith(player("a", 9), right, { frame: 310, selfIndex: 5 });
  context.analyzeSide("right");
  assert.deepEqual([analysed, context.cursorFrame], [[4], 310]);
  assert.deepEqual(plain(context.analyzedNeighbours()), { previous: { turn: 3, ready: true, reason: "" }, next: { turn: 5, ready: true, reason: "" } });
  context.analyzeTurn(5);
  assert.deepEqual([analysed, replayTurnAt(right, context.cursorFrame), context.left.id], [[4, 5], 5, "a"]);
  // Moved since, the replay goes back to that turn; still in it, it stays where it is.
  context.seekTo(50);
  context.returnToAnalyzedTurn();
  assert.equal(replayTurnAt(right, context.cursorFrame), 5);
  context.seekTo(420);
  context.returnToAnalyzedTurn();
  assert.equal(context.cursorFrame, 420);
  // After a swap they are on the left, and are followed there.
  Object.assign(context, { left: right, right: context.left });
  context.analyzeTurn(6);
  assert.deepEqual([analysed.at(-1), context.selfIndex, context.turnStop], [6, 6, true]);
});

// --- the dialog ----------------------------------------------------------------------------------------------------------------------
function sceneDialog() {
  const nodes = {}, done = [], painted = {};
  const node = (id) => (nodes[id] ??= { id, textContent: "", checked: false, disabled: false, listeners: {}, addEventListener(type, listener) { this.listeners[type] = listener; },
    fire(type, event = {}) { this.listeners[type]?.(event); }, showModal() { this.open = true; }, close() { this.open = false; done.push("closed"); }, click() { press("take"); } });
  const code = read("../cc2-gui/scene-dialog.mjs").replace(/^import .*$/gmu, "").replace(/^export /gmu, "");
  const context = vm.createContext({ document: { getElementById: node }, VISIBLE_ROWS, boardFromCells, renderMatchField: (container, board) => { painted[container.id] = board; },
    onAnalyze: (side) => done.push(["analyse", side]), onStartMatch: (positions) => done.push(["match", plain(positions)]) });
  vm.runInContext(`${code}; Object.assign(globalThis, initSceneDialog({ onAnalyze, onStartMatch }));`, context);
  const at = (name) => node(`scene-${name}`);
  const press = (name) => at("form").fire("submit", { submitter: at(name), preventDefault() {} });
  const filled = (side) => painted[`scene-${side}-preview`].flat().filter((cell) => cell !== null).length;
  const sides = (read) => [read(at("left"), "left"), read(at("right"), "right")];
  return { at, press, done, filled, sides, choose: (name) => at(name).fire("change"), show: context.show, close: context.close, ids: () => Object.keys(nodes) };
}
const side = (turn, refusal = {}) => ({ turn, board: position(turn).board, position: refusal.match ? null : position(turn), refusal: { analysis: "", match: "", ...refusal } });

test("the dialog asks what the scene is for, and then for one board or for both", () => {
  const { at, press, done, filled, sides, choose, show, ids } = sceneDialog();
  assert.match(page, /<button class="primary" id="scene-take" value="take" autofocus disabled><\/button>/u);
  const order = ["scene-analysis", "scene-match", "scene-left", "scene-right", "scene-take"].map((id) => page.indexOf(` id="${id}"`));
  assert.deepEqual([...order].sort((a, b) => a - b), order, "the use, the boards, the button");
  const scene = { left: side(24), right: side(31), matchGoesOn: false };
  show(scene);
  for (const id of ids()) assert.match(page, new RegExp(` id="${id}"`), `${id} is in the page`);
  const shown = () => [at("analysis").checked, at("lead").textContent, at("take").textContent, sides((input) => input.type)[0], sides((input) => input.checked), sides((_, name) => filled(name)), at("take").disabled];
  assert.deepEqual(shown(), [true, "解析する盤面", "解析する", "radio", [true, false], [9, 9], false]);
  assert.deepEqual([at("left-turn").textContent, at("right-turn").textContent], ["24手目", "31手目"]);
  choose("right");
  assert.deepEqual(shown().slice(4), [[false, true], [9, 9], false]);
  press("take");
  assert.deepEqual(done.splice(0), ["closed", ["analyse", "right"]], "closed first: the page behind an open dialog cannot take the focus");
  // A match takes both unless one is taken out, which then shows the empty board it will have.
  show(scene);
  choose("match");
  assert.deepEqual(shown(), [false, "移す盤面", "対戦に反映", "checkbox", [true, true], [9, 9], false]);
  choose("right");
  assert.deepEqual(shown().slice(4), [[true, false], [9, 0], false]);
  choose("left");
  assert.equal(at("take").disabled, true);
  press("take");
  assert.equal(done.length, 0);
  choose("left");
  // Going back and forth between the uses forgets neither choice.
  choose("analysis");
  choose("match");
  assert.deepEqual(shown()[4], [true, false]);
  press("another button");
  assert.equal(done.length, 0);
  press("take");
  assert.deepEqual(done.splice(0), ["closed", ["match", { left: position(24), right: null }]]);
  // It opens on the use it had last, with the sides as at first.
  show(scene);
  assert.deepEqual(shown(), [false, "移す盤面", "対戦に反映", "checkbox", [true, true], [9, 9], false]);
});

test("a use and a side that are not possible are off and say why", () => {
  const { at, sides, choose, show } = sceneDialog();
  const over = "この先に手がありません", blocked = "出現位置が埋まっています";
  // The end of a round: nothing to analyse, so it opens on the match, with the side that is alive.
  show({ left: side(10, { analysis: over }), right: side(8, { analysis: over, match: blocked }), matchGoesOn: false });
  assert.deepEqual([at("analysis").disabled, at("analysis-about").textContent, at("match").checked, sides((input) => [input.checked, input.disabled]), at("right-reason").textContent, at("take").disabled],
    [true, over, true, [[true, false], [false, true]], blocked, false]);
  // During a match it is the other way round, whatever was chosen last.
  show({ left: side(10), right: side(8, { match: blocked }), matchGoesOn: true });
  assert.deepEqual([at("match").disabled, at("match-about").textContent, at("analysis").checked, at("analysis-about").textContent, sides((input) => input.disabled), at("right-reason").textContent],
    [true, "対戦の途中", true, "候補手を見る", [false, false], ""]);
  // The side that can be analysed is the one that is chosen.
  show({ left: side(10, { analysis: over }), right: side(8), matchGoesOn: false });
  choose("analysis");
  assert.deepEqual(sides((input) => input.checked), [false, true]);
});

test("a file that replaces the replay closes the dialog of the scene before it", () => {
  const { at, show, close } = sceneDialog();
  show({ left: side(24), right: side(31), matchGoesOn: false });
  close();
  assert.equal(at("dialog").open, false);
  // What a new file, a failed one and 閉じる have in common.
  const calls = [], context = shipped(viewer, ["renderFileState", "adopt", "fail", "clearReplay"], { elements: elementsOf(() => ({ focus() {} })), sceneDialog: { close: () => calls.push(context.ir) }, analyzed: null, importId: 1, ir: "before", EMPTY_FILE_NAME: "", EMPTY_SUMMARY: "",
    ...Object.fromEntries(["defaultSelfId", "setStatus", "renderRoundView", "render", "renderControls", "pausePlayback", "clearSides"].map((name) => [name, nothing])) });
  const next = { rounds: [{ status: "ok" }] };
  context.adopt(next, "b.ttrm", { latestRound: false, known: null });
  context.fail(1, "parse", "broken");
  context.clearReplay();
  assert.deepEqual(calls, [next, null, null]);
});

test("Enter on a choice takes the scene instead of closing the dialog", () => {
  const { at, done, show } = sceneDialog();
  show({ left: side(24), right: side(31), matchGoesOn: false });
  let prevented = 0;
  const enter = (target) => at("form").fire("keydown", { key: "Enter", target, preventDefault() { prevented += 1; } });
  enter({ type: "submit" });
  assert.deepEqual([prevented, done.length], [0, 0], "a button keeps its own Enter");
  enter({ type: "radio" });
  assert.deepEqual([prevented, done], [1, ["closed", ["analyse", "left"]]]);
});

// --- the match tab -------------------------------------------------------------------------------------------------------------------
function matchTab(more = {}) {
  const boards = {}, calls = { painted: [], notes: 0 };
  const elements = elementsOf(() => ({ focus() { calls.focus = this.id; } }));
  const context = shipped(app, ["takeReplayScene", "dropReplayScene", "renderMatchOrigin", "clearMatchArena", "renderIdleMatchFields", "inputReplayBlockingRule", "ttrmSaveBlockedReason", "replayOpenBlockedReason", "handicapSettings", "humanHandicapSummary"], {
    BOT_SIDES: ["left", "right"], MATCH_FIELD_ROWS, EMPTY_MATCH_METRICS: {}, elements, calls, matchStart: null, startOnBoards: true, lastMatchView: null, matchStartInFlight: null, matchSeries: null, active: false,
    matchSeriesActive: () => context.active, boardFromCells, placementCells, startPositionText, addOverlayPiece: (overlay, at, piece) => overlay.set("piece", [piece, at]),
    renderMatchField: (_, board, placed, overlay) => { boards[_.id] = { board, piece: overlay?.get("piece")?.[0] ?? null }; }, renderMini: (node, piece) => { node.shows = piece; }, renderNextList: (node, pieces) => { node.shows = pieces.join(""); },
    renderGarbageGauge: (node, packets) => { node.shows = packets.map(({ amount }) => amount); }, renderClearInfo: (prefix, b2b, combo) => { elements[`${prefix}-b2b`].shows = [b2b, combo]; },
    paintMatchView: (view) => { context.startOnBoards = false; calls.painted.push(view); }, renderExecutionScopeNotes: () => { calls.notes += 1; }, renderBotSettingsSummary: () => { calls.handicap = context.humanHandicapSummary(); }, selectMode: (mode) => { calls.mode = mode; },
    selectedExportFormat: () => "ttrm", inputModeActive: () => true, selectedHumanSide: () => "left", turnMatchSelected: () => false,
    ...Object.fromEntries(["cancelRoundResultHold", "renderMatchDetailScope", "renderTurnIndicator", "renderMatchStrip", "renderIdleMatchName", "renderInputExecutionTooltip", "renderMatchMetrics"].map((name) => [name, nothing])), ...more });
  return { context, elements, calls, boards };
}

test("the scene stands on the boards before the start, and 通常の開始にする brings back what was there", () => {
  const { context, elements, calls, boards } = matchTab();
  const scene = { left: position(24), right: null };
  elements["match-handicap-garbage"].checked = true;
  context.takeReplayScene(scene);
  // The summary of the 1P side says what the next match will do with the setting, which stays ON.
  assert.deepEqual([calls.handicap, elements["match-handicap-garbage"].checked], ["OFF", true]);
  assert.deepEqual([elements["match-origin"].hidden, elements["match-origin-detail"].textContent, calls.mode, calls.focus, calls.notes], [false, "LEFT 24手目 · RIGHT 空の盤面", "match", "match-run", 1]);
  assert.deepEqual([boards["match-left-field"].board, boards["match-left-field"].piece, elements["match-left-hold"].shows, elements["match-left-next"].shows, elements["match-left-gauge"].shows, elements["match-left-b2b"].shows],
    [boardFromCells(scene.left.board), "T", "I", "SZOLJ", [2], [3, 2]]);
  assert.deepEqual([boards["match-right-field"].board.flat().every((cell) => cell === null), boards["match-right-field"].piece, elements["match-right-b2b"].shows], [true, null, [0, 0]]);
  // A reset (対戦を破棄, やり直す) clears the boards to the scene again.
  context.startOnBoards = false;
  context.clearMatchArena();
  assert.deepEqual([context.startOnBoards, boards["match-left-field"].piece], [true, "T"]);
  context.dropReplayScene();
  assert.equal(calls.handicap, "ON");
  assert.deepEqual([context.matchStart, elements["match-origin"].hidden, boards["match-left-field"].piece, calls.painted.length], [null, true, null, 0]);
  // Over the boards of a finished match it gives those back, and leaves them alone where they are still shown.
  context.lastMatchView = { finished: true };
  context.takeReplayScene(scene);
  context.dropReplayScene();
  assert.deepEqual(plain(calls.painted), [{ finished: true }]);
  context.takeReplayScene(scene);
  context.startOnBoards = false;
  context.dropReplayScene();
  assert.equal(calls.painted.length, 1);
  context.active = true;
  context.takeReplayScene(scene);
  assert.equal(context.matchStart, null, "not during a match");
});

test("a real-time match from a scene says that it is kept in no file; a fixed search one is", () => {
  const { context, elements } = matchTab();
  Object.assign(elements["match-stall-lock"], { checked: false });
  Object.assign(elements["match-handicap-garbage"], { checked: true });
  assert.match(context.ttrmSaveBlockedReason(), /初期ガベージ/u);
  context.matchStart = { left: position(24), right: null };
  assert.equal(context.ttrmSaveBlockedReason(), "リプレイの局面から始めた実時間対戦は .ttrm に保存できません");
  assert.equal(context.replayOpenBlockedReason(), "リプレイの局面から始めた実時間対戦はリプレイで開けません");
  // The 1P side has the board of the scene in place of its initial garbage.
  assert.equal(context.handicapSettings().enabled, false);
  context.matchStart = { left: null, right: position(24) };
  assert.equal(context.handicapSettings().enabled, true);
  // A started series answers for itself, whatever is chosen for the next one.
  const config = { turnMatch: { enabled: false }, stallLock: { enabled: false }, handicap: { enabled: false } };
  context.matchSeries = { config };
  assert.equal(context.ttrmSaveBlockedReason(), "");
  context.matchSeries = { config: { ...config, startPositions: context.matchStart } };
  context.matchStart = null;
  assert.match(context.ttrmSaveBlockedReason(), /リプレイの局面/u);
  context.selectedExportFormat = () => "json";
  assert.equal(context.ttrmSaveBlockedReason(), "");
});

test("every round of the match is asked for from the same scene, and an ordinary one without the key", async () => {
  const requests = [], startPositions = { left: position(24), right: null };
  const open = (config) => shipped(app, ["openSeriesGame"], { matchGeneration: 0, elements: elementsOf(), structuredClone, performance, lastStartedMatchSeed: null, humanControls: {}, INPUT_MATCH_ENDPOINT: "/api/input-match", document: undefined,
    matchSeries: { completed: 0, config: { left: "a", right: "b", seed: 5, ...config }, replayMeta: null },
    fetch: async (path, { body }) => { requests.push({ path, ...JSON.parse(body) }); return { ok: true, json: async () => ({ humanSide: null, replayMeta: null, metricElapsedMs: 0 }) }; },
    createMatchClock: nothing, renderMatch: nothing, startHumanGame: nothing });
  for (const ttrmCompatible of [true, false]) {
    const tab = open({ ttrmCompatible, startPositions });
    await tab.openSeriesGame();
    tab.matchSeries.completed = 1;
    await tab.openSeriesGame();
    await open({ ttrmCompatible }).openSeriesGame();
  }
  assert.deepEqual(requests.map(({ seed, startPositions: sent }) => [seed, sent ?? null]), [[5, startPositions], [6, startPositions], [5, null], [5, startPositions], [6, startPositions], [5, null]]);
  assert.ok(!Object.hasOwn(requests[2], "startPositions") && !Object.hasOwn(requests[5], "startPositions"));
  // Only the page keeps the scene: no stored preference names it.
  assert.doesNotMatch(read("../cc2-gui/preferences.mjs"), /start-?position|match-origin|matchStart/iu);
});

test("the text report names the turns of the start, and nobody of the replay", () => {
  const report = (config) => buildMatchReport({ date: new Date(0), build: null, config: { left: "a", right: "b", firstTo: 1, ttrmCompatible: false, leftParameters: {}, rightParameters: {}, ...config },
    names: { left: "A", right: "B" }, labels: { left: "A", right: "B" }, score: { left: 0, right: 0, draws: 0 }, records: [] });
  const text = report({ startPositions: { left: position(24), right: null } });
  assert.deepEqual(text.split("\n").filter((line) => /開始局面|startPositions/u.test(line)), ["開始局面: LEFT 24手目 · RIGHT 空の盤面"]);
  assert.equal(text.replace("開始局面: LEFT 24手目 · RIGHT 空の盤面\n", ""), report({}));
});
