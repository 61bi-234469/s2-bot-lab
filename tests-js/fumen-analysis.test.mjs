import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import { VISIBLE_ROWS } from "../cc2-gui/human-play.mjs";
import { PIECES, applyS2Transition, createGame, createGameFromFumenPosition, extendSeededQueue, fillSevenBag, fumenPosition, toCc2State, toS2GuiState } from "../cc2-gui/game.mjs";
import { decodeFumen } from "../src-js/fumen-decode.mjs";
import { guiStateToCanonical } from "../src-js/gui-state.mjs";
import { analyzeSimpleS2FinalPlacements } from "../src-js/simple-s2-bot.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const source = read("../cc2-gui/app.mjs"), page = read("../cc2-gui/index.html");
const { cases } = JSON.parse(read("../fixtures/gui/fumen-pages-v1.json"));
const dataOf = (name) => cases.find((entry) => entry.name === name).data;
const QUIZ = dataOf("a quiz carried over pages");

/** A page as the decoder gives it, from rows drawn top row first. */
function drawn(rows, { piece = null, quiz = null, b2b = 0, combo = 0 } = {}) {
  const board = Array.from({ length: 23 }, () => Array(10).fill(null));
  for (const [y, row] of [...rows].reverse().entries()) board[y] = [...row].map((cell) => (cell === "_" ? null : cell));
  return { board, piece, quiz, b2b, combo };
}

/** Whether the pieces are a 7-bag sequence from some place in a bag on. */
const sevenBag = (pieces) => [0, 1, 2, 3, 4, 5, 6].some((start) => {
  for (let from = start - 7; from < pieces.length; from += 7) {
    const part = pieces.slice(Math.max(0, from), Math.max(0, from + 7));
    if (new Set(part).size !== part.length) return false;
  }
  return true;
});

test("known pieces go on by the 7-bag rule and end with a whole bag", () => {
  const dealt = extendSeededQueue([], 77, 70).queue;
  for (let start = 0; start < 14; start += 1) for (let length = 0; length <= 20; length += 1) {
    const known = dealt.slice(start, start + length), { queue, bagSeed } = fillSevenBag(known);
    assert.deepEqual(queue.slice(0, length), known);
    assert.ok(queue.length >= 28 && sevenBag(queue), known.join(""));
    // The page refills from `bagSeed` while the game is played: no bag is broken there either.
    assert.ok(sevenBag(extendSeededQueue(queue, bagSeed, 60).queue), known.join(""));
  }
  assert.deepEqual([...fillSevenBag([..."TIO"]).queue.slice(3, 7)].sort(), [..."JLSZ"]);
  // Pieces that no bag order explains are kept as they are written.
  assert.equal(fillSevenBag([..."TTT"]).queue.slice(0, 3).join(""), "TTT");
  // A fumen that names no piece opens with the pieces of the normal scene.
  assert.deepEqual(fillSevenBag([]).queue.slice(0, 28), createGame().queue.slice(0, 28));
});

test("a page becomes the position before its own piece, with full rows cleared", () => {
  const { status, position } = fumenPosition(drawn(["T_________", "GGGGGGGGGG", "GGGG_GGGGG"], { piece: "L" }));
  assert.equal(status, "ready");
  assert.equal(position.board.length, 40);
  assert.deepEqual(position.board.slice(0, 3).map((row) => row.map((cell) => cell ?? "_").join("")), ["GGGG_GGGGG", "T_________", "__________"]);
  assert.deepEqual([position.queue[0], position.hold, position.known], ["L", null, 1]);
  const quiz = { hold: "O", current: "S", next: ["Z", "J"] };
  const third = fumenPosition(drawn([], { piece: "O", quiz, b2b: 4, combo: 2 })).position;
  assert.deepEqual([third.queue.slice(0, 3).join(""), third.hold, third.known, third.b2b, third.combo], ["SZJ", "O", 3, 4, 2],
    "the quiz says what was in play; the page's piece came out of HOLD");
});

test("what the viewer writes takes the place of the page's pieces", () => {
  const own = drawn([], { quiz: { hold: "O", current: "S", next: ["Z"] } });
  const typed = (pieces) => fumenPosition(own, { current: "", hold: "", next: "", ...pieces });
  assert.equal(typed({ current: "ｔ", next: "i, o　s" }).position.queue.slice(0, 4).join(""), "TIOS");
  assert.equal(typed({ current: "t" }).position.hold, null, "a HOLD that was deleted is empty");
  assert.equal(typed({ next: "jl" }).position.queue.slice(0, 2).join(""), "JL", "without a current piece the first of NEXT is in play");
  for (const wrong of [{ next: "TXO" }, { current: "1" }, { hold: "TT" }]) assert.deepEqual(typed(wrong), { status: "unsupported", reason: "invalid-piece" });
});

test("a page whose piece cannot come out is refused, a stack beside it is not", () => {
  const tall = (row) => drawn(Array.from({ length: 23 }, () => row), { piece: "T" });
  assert.deepEqual(fumenPosition(tall("GGGGG_GGGG")), { status: "unsupported", reason: "spawn-blocked" });
  const beside = fumenPosition(tall("GG_______G"));
  assert.equal(beside.status, "ready");
  // Blocks above row 20 end the normal scene only; here the next piece decides, as after a replay position.
  const game = createGameFromFumenPosition(beside.position);
  const state = guiStateToCanonical(toS2GuiState(game)), [move] = analyzeSimpleS2FinalPlacements(state, { topN: 1 }).moves;
  applyS2Transition(game, { location: { type: move.placement.piece } }, { transition: move.transition });
  assert.equal(game.pieces, 1);
  assert.equal(game.toppedOut, false);
});

test("the game asks about the position that the page shows", () => {
  const pages = decodeFumen(QUIZ), { position } = fumenPosition(pages[1]), game = createGameFromFumenPosition(position);
  const asked = toCc2State(game);
  assert.deepEqual([asked.queue.slice(0, 6).join(""), asked.hold, asked.queue.length], ["IOSZJL", null, 14]);
  assert.deepEqual(asked.board.slice(0, 23), pages[1].board);
  const chained = createGameFromFumenPosition(fumenPosition(decodeFumen(dataOf("chain counters before the quiz of every page"))[0]).position);
  assert.deepEqual([chained.s2.b2b, chained.combo, chained.s2.movement.lastWasClear, toCc2State(chained).back_to_back], [2, 1, true, true]);
  // RESET builds the game again from the same position.
  game.board[0][0] = "T";
  game.queue.shift();
  assert.deepEqual(toS2GuiState(createGameFromFumenPosition(position)), toS2GuiState(createGameFromFumenPosition(fumenPosition(pages[1]).position)));
});

// --- the page -----------------------------------------------------------------------------------------------------------------------
const functionOf = (name) => source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, "m"))[0];
const control = (extra = {}) => ({ textContent: "", title: "", hidden: false, disabled: false, dataset: {}, focus() {}, ...extra });

/** The page's own functions around the position it analyses, over stand-in controls. */
function analysisPage({ bot = "cc2-raw", bots = ["cc2-raw", "cc2-s2-champion", "nn"] } = {}) {
  const calls = { saved: 0, analysed: 0, emptied: 0 };
  const elements = Object.fromEntries(["analysis-strip", "analysis-origin", "analysis-replay-back", "analysis-origin-prev", "analysis-origin-next",
    "analysis-origin-title", "analysis-origin-detail", "reset-detail", "advance-button"].map((id) => [id, control()]));
  elements["analysis-bot"] = { value: bot, options: bots.map((value) => ({ value })) };
  const app = vm.createContext({ elements, createGame, createGameFromFumenPosition, createGameFromReplayPosition: (position) => ({ pieces: position.piecesPlaced }),
    clearLabel: () => "", analyzedNeighbours: () => null, analysisOnlyBot: (id) => id === "nn", stopAutoplay() {}, renderAnalysisEngineIdentity() {}, selectMode() {},
    savePreferences() { calls.saved += 1; }, emptyCandidateList() { calls.emptied += 1; }, positionChanged() { calls.analysed += 1; app.renderAnalysisOrigin(); } });
  vm.runInContext(`let game = createGame(), gameMetricElapsedMs = 0, analysisHistory = [], analysisOrigin = null, replayAnalysisBot = null, normalAnalysisBot = null,
    ordinaryAnalysisBot = ${JSON.stringify(bot)}; const REPLAY_ANALYSIS_BOT = "cc2-s2-champion";
    globalThis.peek = () => ({ game, normalAnalysisBot, replayAnalysisBot });
    ${["reset", "openReplayPositionInAnalysis", "takeFumenPage", "closeAnalysisOrigin", "selectAnalysisBot", "leaveAnalysisOnlyBot",
    "analysisOriginIsOnBoard", "renderAnalysisOrigin", "markActualCandidate"].map(functionOf).join("\n")}
    globalThis.chooseBot = () => { ${source.match(/elements\["analysis-bot"\]\.addEventListener\("change", \(\) => \{([\s\S]*?)\n\}\);/)[1]} };`, app);
  const choose = (value) => { elements["analysis-bot"].value = value; app.chooseBot(); };
  const pages = decodeFumen(QUIZ), take = (index, typed) => app.takeFumenPage({ page: index + 1, pages: pages.length, position: fumenPosition(pages[index], typed).position });
  return { app, elements, calls, choose, take, bot: () => elements["analysis-bot"].value };
}

const replayPosition = { position: { piecesPlaced: 9, turn: 10, frame: 600, garbage: { packets: [] }, notes: [],
  actual: { piece: "T", cells: [[0, 0]], clear: null, attack: 0, fromHold: false } }, source: { playerName: "p", round: 1, optionWarnings: 0 } };

test("a page that was taken is on the strip in words alone, and RESET comes back to it", () => {
  const { app, elements, calls, take } = analysisPage();
  app.renderAnalysisOrigin();
  const shown = () => [elements["analysis-origin-title"].textContent, elements["analysis-origin-detail"].textContent, elements["reset-detail"].textContent];
  assert.deepEqual(shown(), ["通常の局面 · 1手目の直前", "", "1手目の直前"]);
  take(2);
  assert.deepEqual(shown(), ["テト譜 · 3 / 5ページ", "NEXT 3個のあとは 7-bag", "3ページ"]);
  assert.equal(calls.analysed, 1, "the new position is asked about");
  // The steps, the way back and the colour are those of a replay position.
  assert.deepEqual([elements["analysis-origin"].hidden, elements["analysis-replay-back"].hidden, elements["analysis-strip"].dataset.origin], [true, true, "scenario"]);
  take(0, { current: "L", hold: "I", next: "" });
  app.peek().game.queue.shift();
  app.reset();
  assert.deepEqual([app.peek().game.queue[0], app.peek().game.hold, shown()[1]], ["L", "I", "NEXT は 7-bag"]);
  app.openReplayPositionInAnalysis(replayPosition);
  assert.deepEqual([elements["analysis-origin"].hidden, elements["analysis-replay-back"].hidden, elements["analysis-strip"].dataset.origin], [false, false, "replay"]);
});

test("a fumen has no real move and no opponent", () => {
  const { app, calls, take } = analysisPage(), rows = [{ move: { location: { type: "T", orientation: "north", x: 1, y: 0 } } }];
  take(0);
  assert.equal(app.analysisOriginIsOnBoard(), false);
  assert.equal(app.markActualCandidate(rows), rows);
  // The other two that speak of the round that was played ask the same question first.
  assert.match(functionOf("requestAnalysisOnlyRow"), /const seen = analysisOriginIsOnBoard\(\) \?/u);
  assert.match(source, /if \(analysisOriginIsOnBoard\(\) && [^\n]*実戦の手は上位/u);
  app.openReplayPositionInAnalysis(replayPosition);
  assert.equal(app.analysisOriginIsOnBoard(), true);
  // The cards on screen stay dimmed until the next list comes; those of a replay position may be marked 実戦の手.
  assert.equal(calls.emptied, 0);
  take(0);
  take(1);
  assert.equal(calls.emptied, 1);
});

test("taking a fumen leaves the bot alone, before, after and between replay positions", () => {
  const first = analysisPage();
  first.choose("nn");
  first.take(0);
  assert.equal(first.bot(), "nn");
  first.app.openReplayPositionInAnalysis(replayPosition);
  assert.deepEqual([first.bot(), first.app.peek().normalAnalysisBot], ["cc2-s2-champion", "cc2-raw"]);

  const second = analysisPage();
  second.app.openReplayPositionInAnalysis(replayPosition);
  second.take(0);
  assert.equal(second.bot(), "cc2-s2-champion", "the bot of the replay stays selected");
  second.app.openReplayPositionInAnalysis(replayPosition);
  second.app.closeAnalysisOrigin();
  assert.deepEqual([second.bot(), second.app.peek().normalAnalysisBot], ["cc2-raw", null], "the normal scene still has its own bot");

  // Chosen on the fumen: the choice for the normal scene, stored as such, and not the one for replays.
  second.app.openReplayPositionInAnalysis(replayPosition);
  second.take(0);
  second.choose("cc2-raw");
  assert.deepEqual([second.calls.saved, second.app.peek().normalAnalysisBot, second.app.peek().replayAnalysisBot], [1, null, null]);
});

// --- the dialog ---------------------------------------------------------------------------------------------------------------------
/** The shipped dialog over stand-in elements that take listeners, as the page's own ids name them. */
function fumenDialog() {
  const nodes = {}, taken = [], painted = [];
  const node = (id) => (nodes[id] ??= { id, value: "", textContent: "", hidden: false, disabled: false, listeners: {},
    addEventListener(type, listener) { this.listeners[type] = listener; }, fire(type, event = {}) { this.listeners[type]?.(event); }, click() { this.clicked = true; this.fire("click"); },
    showModal() { this.open = true; }, select() {} });
  const code = read("../cc2-gui/fumen-dialog.mjs").replace(/^import .*$/gmu, "").replace(/^export /gmu, "");
  const context = vm.createContext({ document: { getElementById: node }, decodeFumen, fumenPosition, VISIBLE_ROWS,
    renderMatchField: (_, board) => painted.push(board), onTake: (result) => taken.push(result) });
  vm.runInContext(`${code}; globalThis.show = initFumenDialog({ onTake });`, context);
  const at = (name) => node(`fumen-${name}`);
  const write = (name, value) => { at(name).value = value; at(name).fire("input"); };
  // The form is sent by one of its buttons, or not at all (Escape).
  const press = (name) => at("form").fire("submit", { submitter: at(name) });
  return { at, write, press, taken, painted, show: context.show, ids: () => Object.keys(nodes) };
}

test("the dialog reads what is pasted at once and hands over the page that is shown", () => {
  const { at, write, press, taken, painted, show, ids } = fumenDialog();
  assert.match(page, /<button class="primary" id="fumen-take" value="take" disabled>/u);
  for (const id of ids()) assert.match(page, new RegExp(` id="${id}"`), `${id} is in the page`);
  show();
  write("text", QUIZ);
  assert.deepEqual([at("body").hidden, at("page").textContent, at("current").value, at("hold").value, at("next").value, at("take").disabled, at("error").textContent],
    [false, "1 / 5", "T", "", "IOSZJL", false, ""]);
  at("following").click();
  at("following").click();
  assert.deepEqual([at("page").textContent, at("current").value, at("hold").value, at("next").value], ["3 / 5", "S", "I", "ZJL"]);
  assert.deepEqual(painted.at(-1).slice(0, 23), decodeFumen(QUIZ)[2].board);
  press("take");
  assert.deepEqual([taken.length, taken[0].page, taken[0].pages, taken[0].position], [1, 3, 5, fumenPosition(decodeFumen(QUIZ)[2]).position]);
  // Shown again, it is as it was left, for the next page; closed by another button it hands over nothing.
  show();
  assert.equal(at("page").textContent, "3 / 5");
  press("the button that closes it");
  assert.equal(taken.length, 1);
});

test("the dialog takes nothing it cannot read, and says why in one line", () => {
  const { at, write, show } = fumenDialog();
  show();
  for (const [text, line] of [["hello", "テト譜として読めません"], ["https://tinyurl.com/abc", "短縮 URL は開けません。元の URL を貼ってください"], ["", ""]]) {
    write("text", QUIZ);
    write("text", text);
    assert.deepEqual([at("error").textContent, at("body").hidden, at("take").disabled], [line, true, true], text);
  }
  write("text", dataOf("a stack up to the top"));
  assert.deepEqual([at("error").textContent, at("body").hidden, at("take").disabled], ["ミノの出現位置が埋まっています", false, true]);
});

test("typed pieces belong to the page they were typed on, and Enter takes it", () => {
  const { at, write, press, taken, show } = fumenDialog();
  show();
  write("text", QUIZ);
  write("next", "TX");
  assert.deepEqual([at("error").textContent, at("take").disabled], ["ミノは I O T L J S Z で入力します", true]);
  const enter = () => { let kept = true; at("next").fire("keydown", { key: "Enter", preventDefault() { kept = false; } }); return kept; };
  assert.equal(enter(), false, "the form's first button is the one that closes the dialog");
  assert.equal(at("take").clicked, undefined);
  write("next", "JL");
  enter();
  assert.equal(at("take").clicked, true);
  press("take");
  assert.deepEqual([taken[0].position.queue.slice(0, 3).join(""), taken[0].position.known], ["TJL", 3]);
  at("following").click();
  at("previous").click();
  assert.equal(at("next").value, "IOSZJL");
  press("take");
  assert.equal(taken[1].position.known, 7);
});
