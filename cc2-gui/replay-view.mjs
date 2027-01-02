/**
 * `.ttrm` replay playback.
 *
 * The browser has no Triangle Engine, so a file is uploaded once and the server
 * answers with ReplayIR. Everything after that is derived here from the same
 * pure timeline and garbage modules Node uses, which is why scrubbing costs no
 * round trip: the cursor is a frame, and every panel is a function of it.
 *
 * The controls follow the `fumen-mobile-fork` replay screen: one timeline over
 * the shared frame axis with a tank/cancel marker band per side, play/pause,
 * turn stepping that lands just before the placement settles, and x0.25-x4.
 */

import { boardFromCells, clearLabel, spawnFits } from "./game.mjs";
import {
  MATCH_FIELD_ROWS,
  outerEdges,
  renderChainCounter,
  renderDetailMetrics,
  renderFieldRateStats,
  renderGarbageGauge,
  renderMatchField,
  RATE_LEFT_WITH_PIECES,
  RATE_RIGHT,
  renderMini,
  renderNextList,
  shownB2b,
  shownCombo,
} from "./field-render.mjs";
import { initSceneDialog } from "./scene-dialog.mjs";
import { moveEvaluationCursor, renderEvaluationGraph, renderIdleEvaluationGraph } from "./evaluation-graph.mjs";
import { calculatePlayerMetrics } from "./player-metrics.mjs";
import { replayAnalysisPosition, replayAnalysisTurn, replayStartPosition, replayTurnAt } from "/shared/replay-analysis-position.mjs";
import { replayOpponentScreen } from "/shared/replay-opponent-screen.mjs";
import { FIELD_HEIGHT, FIELD_WIDTH, pieceName } from "/shared/pieces.mjs";
import { GUI_MATCH_TERMINAL_RULE, savedTerminalRule } from "/shared/bot-match-options.mjs";
import { validateReplayIRDocument } from "/shared/replay-ir-validation.mjs";
import { garbageViewAt, killerGarbageOf } from "/shared/replay-garbage.mjs";
import {
  clampPointIndex,
  formatFrameTime,
  indexAtFrame,
  lastPointIndex,
  preLockPointAt,
  statsAt,
  stopFrameAt,
  visualAtFrame,
} from "/shared/replay-timeline.mjs";

// Match ReplayIR deliberately retains board snapshots for each lock and can
// exceed a real .ttrm substantially. Keep the client-side safety cap, while
// allowing a full bot-match JSON such as a 20+ MB long round to be reopened.
const MAX_REPLAY_BYTES = 32 * 1024 * 1024;
/* The active piece and its gravity are shown at 60fps-equivalent resolution.
   The interval only decides how often the cursor is read; how far it moves
   comes from real elapsed time. */
const REPLAY_CLOCK_INTERVAL_MS = 16;
const MAX_TICK_MS = 250;
const elements = {};

let ir = null;
/* What the bots thought of each round, by round and player id, of a match this page has just played: no file has it. */
let evaluations = null;
let evaluationWidth = 0;
let fileName = "";
let roundIndex = 0;
let selfId = null;
/* The cursor is a fractional frame while playing, so a slow speed still moves
   between two whole frames instead of stalling. Everything that reads it floors
   it to the frame whose state is being displayed. */
let cursorFrame = 0;
let selfIndex = 0;
/* Set by turn stepping only. While it holds, the left side is shown at the
   moment just before its placement settles rather than at a settled point. */
let turnStop = false;
let playing = false;
let speed = 1;
let clockTimer = null;
let lastTickMs = 0;
let active = false;
/* Increments per import attempt: a reply for a file the user has already
   replaced must not overwrite the newer one. */
let importId = 0;
const lastRenderedIndex = { left: null, right: null };
let analyzeHandler = null;
let sceneDialog = null;
/* A match that goes on keeps its start: another scene is for the next one. */
let matchGoesOn = false;
let shortBotName = (name) => name;
/* The turn SINGLE ANALYSIS was last given, with the document, round and player
   it belongs to: its previous / next and its way back only make sense there. */
let analyzed = null;
/* Whether a turn can be analysed, per player: the button shows it on every
   playback tick, and building the position each time would be waste. */
const turnChecks = new WeakMap();
/* The same for a match from the scene on screen. */
const startChecks = new WeakMap();
const EMPTY_FILE_NAME = "リプレイが開かれていません";
const EMPTY_SUMMARY = "TETR.IO の .ttrm と、このサイトで保存した .ttrm / .json を再生できます";
/* Why a turn cannot be handed to SINGLE ANALYSIS, by refusal reason. */
const ANALYSIS_REFUSALS = Object.freeze({
  "no-such-turn": "この先に手がありません",
  "same-frame-lock": "前の手と同時で局面の記録なし",
  "no-current-piece": "ミノの記録がありません",
  "no-next-piece": "NEXT の記録がありません",
  "invalid-piece": "ミノの記録を読めません",
  "board-not-recorded": "盤面の記録がありません",
  "board-clipped": "盤面の記録が途中で切れています",
  "invalid-board": "盤面の記録を読めません",
  "invalid-garbage": "ガベージの記録を読めません",
});
const SPAWN_BLOCKED = "出現位置が埋まっています";

/* `この局面を使う` takes the scene on screen to another tab. `onAnalyze` receives
   the position a player faced before their turn, for SINGLE ANALYSIS to open;
   `onStartMatch` receives `{ left, right }`, a position or null for each side,
   for a match to start from. `onOpenRecent` opens the match that was just
   played, which the empty tab offers. */
export function initReplayView({ onAnalyze = null, onStartMatch = null, onOpenRecent = null, shortName = (name) => name } = {}) {
  analyzeHandler = onAnalyze;
  sceneDialog = initSceneDialog({ onAnalyze: analyzeSide, onStartMatch });
  shortBotName = shortName;
  for (const node of document.querySelectorAll("[id^='replay-']")) elements[node.id] = node;
  elements["replay-file"].addEventListener("change", async (event) => {
    const file = event.target.files?.[0] ?? null;
    if (file === null) return;
    await importFile(file);
    // The button that opened the picker may be hidden now, and Space on it would
    // reopen the picker instead of playing.
    if (active && playable()) elements["replay-play"].focus({ preventScroll: true });
  });
  for (const id of ["replay-pick", "replay-open"]) {
    elements[id].addEventListener("click", () => {
      // The same file can be picked again, so the last choice is dropped first.
      elements["replay-file"].value = "";
      elements["replay-file"].click();
    });
  }
  elements["replay-recent-open"].addEventListener("click", () => onOpenRecent?.());
  elements["replay-clear"].addEventListener("click", clearReplay);
  elements["replay-round"].addEventListener("change", () => {
    selectRound(Number(elements["replay-round"].value));
  });
  // With two players this exchanges the sides; a larger room goes round, so every
  // player can still be put on the left.
  elements["replay-swap"].addEventListener("click", () => {
    const players = currentRound()?.players ?? [];
    const next = players[(players.findIndex((player) => player.id === selfId) + 1) % players.length];
    if (next !== undefined) selectSelf(next.id);
  });
  elements["replay-seek"].addEventListener("input", () => {
    seekTo(Number(elements["replay-seek"].value));
  });
  // The marker bands are part of the seek bar: a press jumps there and a drag
  // follows the pointer, also when it leaves the bands.
  const bands = elements["replay-bands"];
  bands.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !playable()) return;
    bands.setPointerCapture(event.pointerId);
    seekTo(bandFrameAt(event.clientX));
  });
  bands.addEventListener("pointermove", (event) => {
    if (bands.hasPointerCapture(event.pointerId)) seekTo(bandFrameAt(event.clientX));
  });
  for (const [id, graph] of [["replay-metrics-figures-button", false], ["replay-metrics-graph-button", true]]) {
    elements[id].addEventListener("click", (event) => {
      if (event.detail > 0) elements[id].blur();
      const toggle = elements["replay-metrics-graph"];
      toggle.checked = graph;
      elements["replay-metrics-panel"].open = true;
      renderDetailForm();
      // The page saves it, as every choice.
      toggle.dispatchEvent(new Event("change"));
    });
  }
  // Also when the panel opens or the graph is chosen: it has no width before.
  new ResizeObserver(([{ contentRect }]) => {
    evaluationWidth = Math.floor(contentRect.width);
    renderEvaluation();
  }).observe(elements["replay-evaluation-graph"]);
  renderDetailForm();
  elements["replay-play"].addEventListener("click", togglePlayback);
  elements["replay-first"].addEventListener("click", () => stepToPoint(0));
  elements["replay-last"].addEventListener("click", () => {
    const player = selfPlayer();
    if (player !== undefined) stepToPoint(lastPointIndex(player));
  });
  elements["replay-use"].addEventListener("click", useScene);
  elements["replay-prev"].addEventListener("click", () => stepTurn(-1));
  elements["replay-next"].addEventListener("click", () => stepTurn(1));
  elements["replay-speed"].addEventListener("change", () => {
    speed = Number(elements["replay-speed"].value) || 1;
  });
  speed = Number(elements["replay-speed"].value) || 1;
  window.addEventListener("keydown", handleKeyDown);
  renderFileState();
  renderControls();
}

/** The match the empty tab offers to open, or null when there is none. */
export function setRecentMatch(title) {
  elements["replay-recent"].hidden = title === null;
  elements["replay-recent-title"].textContent = title ?? "";
}

/** Whether the match on the match tab is still being played. */
export function setMatchGoesOn(next) {
  if (matchGoesOn === next) return;
  matchGoesOn = next;
  renderControls();
}

/** Called by the mode tabs: playback never runs while the panel is off screen. */
export function setReplayActive(next) {
  active = next;
  if (!active) pausePlayback();
}

// A focused mode tab keeps its own keys: Space selects it and the arrows move
// between tabs, which ▶ REPLAY relies on after it hands focus to the tab. The
// seek bar, SPEED and the ROUND list are the exception among the fields: they keep
// focus after a mouse use, so Space and ← → stay with playback and ↑ ↓ still
// changes them.
function handleKeyDown(event) {
  if (!active || event.ctrlKey || event.metaKey || event.altKey) return;
  if (document.querySelector("dialog[open]") !== null) return;
  if (event.target instanceof Element &&
      event.target.closest("#replay-seek, #replay-speed, #replay-round") === null &&
      event.target.closest("input, select, textarea, [contenteditable='true'], [role='tab']") !== null) {
    return;
  }
  // Reached by the keyboard, 詳細指標 and グラフ are pressed with Space like any button. A press with the mouse leaves no focus there.
  if (event.code === "Space" && event.target instanceof Element && event.target.closest(".metrics-scope") !== null) return;
  if (event.code === "Space") {
    event.preventDefault();
    togglePlayback();
  } else if (event.code === "ArrowLeft") {
    event.preventDefault();
    stepTurn(-1);
  } else if (event.code === "ArrowRight") {
    event.preventDefault();
    stepTurn(1);
  }
}

/* A finished match's `.ttrm` is imported like a picked file, opening on the
   latest round that verified; a dropped file opens like a picked one.
   `evaluations` are those of the rounds of a match this page has played. */
export function openReplayFile(file, { latestRound = true, evaluations: known = null } = {}) {
  elements["replay-file"].value = "";
  return importFile(file, { latestRound, known });
}

async function importFile(file, { latestRound = false, known = null } = {}) {
  const id = (importId += 1);
  pausePlayback();
  if (file.size > MAX_REPLAY_BYTES) {
    return fail(id, "size", `ファイルが大きすぎます（${Math.ceil(file.size / (1024 * 1024))}MB / 上限 32MB）`);
  }
  setStatus("PARSING", `${file.name} を読み込み中…`);
  let text;
  try {
    text = await file.text();
  } catch (error) {
    return fail(id, "read", error instanceof Error ? error.message : String(error));
  }
  if (id !== importId) return undefined;

  // Bot-match exports are ReplayIR already. Inspect the content, rather than
  // the extension, so renamed files still take the direct safe path.
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // `.ttrm` is also JSON in the normal case; let the existing server parser
    // produce its established JSON-stage error for malformed input.
  }
  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) &&
      Object.prototype.hasOwnProperty.call(parsed, "$schema")) {
    try {
      validateReplayIRDocument(parsed);
    } catch (error) {
      return fail(id, "schema", error instanceof Error ? error.message : String(error));
    }
    return adopt(parsed, file.name, { latestRound, known });
  }

  let response;
  let body;
  try {
    response = await fetch("/api/replay/import", {
      method: "POST",
      headers: { "content-type": "text/plain; charset=utf-8" },
      body: text,
    });
    body = await response.json();
  } catch (error) {
    return fail(id, "server", error instanceof Error ? error.message : String(error));
  }
  if (id !== importId) return undefined;
  if (!response.ok) return fail(id, body.stage ?? "server", body.message ?? "import failed");
  return adopt(body.ir, file.name, { latestRound, known });
}

/* A finished match hands its ReplayIR over directly, so the viewer opens it
   without a file round trip, on the latest round that verified. */
export function openReplayDocument(doc, name, { evaluations: known = null } = {}) {
  const id = (importId += 1);
  pausePlayback();
  elements["replay-file"].value = "";
  try {
    validateReplayIRDocument(doc);
  } catch (error) {
    return fail(id, "schema", error instanceof Error ? error.message : String(error));
  }
  return adopt(doc, name, { latestRound: true, known });
}

function fail(id, stage, message) {
  if (id !== importId) return undefined;
  ir = null;
  evaluations = null;
  renderFileState();
  setStatus("FAILED", `開けませんでした（${stage}）: ${message}`);
  renderRoundView();
  renderControls();
  return undefined;
}

function adopt(imported, name, { latestRound, known }) {
  ir = imported;
  evaluations = known;
  fileName = name;
  // A round the engine could not reproduce is still listed, but the first one
  // that verified is what the viewer opens on (the latest, for a match handoff).
  const playable = latestRound
    ? ir.rounds.findLastIndex((round) => round.status === "ok")
    : ir.rounds.findIndex((round) => round.status === "ok");
  roundIndex = playable < 0 ? 0 : playable;
  selfId = defaultSelfId();
  cursorFrame = 0;
  selfIndex = 0;
  turnStop = false;
  setStatus("READY", "");
  renderFileState();
  renderRoundView();
  render();
}

function defaultSelfId() {
  const round = currentRound();
  const users = ir?.meta.users ?? [];
  const inRound = users.find((user) => round?.players.some((player) => player.id === user.id));
  return inRound?.id ?? round?.players[0]?.id ?? users[0]?.id ?? null;
}

function clearReplay() {
  importId += 1;
  pausePlayback();
  ir = null;
  evaluations = null;
  fileName = "";
  elements["replay-file"].value = "";
  renderFileState();
  renderRoundView();
  setStatus("IDLE", "");
  renderControls();
  // The button that was just pressed is hidden now.
  elements["replay-pick"].focus({ preventScroll: true });
}

/* With no file the tab shows only the way to open one: the boards of the last
   file must not stand there as if it were still open. */
function renderFileState() {
  const open = ir !== null;
  // A file can arrive while the dialog shows the scene of the one before it.
  sceneDialog.close();
  // A position analysed from a file that is gone has no neighbours to go to.
  if (analyzed !== null && analyzed.document !== ir) analyzed = null;
  elements["replay-empty"].hidden = open;
  elements["replay-viewer"].hidden = !open;
  elements["replay-open"].hidden = !open;
  elements["replay-clear"].hidden = !open;
  elements["replay-file-name"].textContent = open ? fileName : EMPTY_FILE_NAME;
  elements["replay-file-name"].title = open ? fileName : "";
  if (open) return;
  elements["replay-summary"].textContent = EMPTY_SUMMARY;
  clearSides();
}

/* Empties both boards and every readout that follows the cursor, for a closed
   file, a failed import and a round that cannot be played. */
function clearSides() {
  const board = Array.from({ length: MATCH_FIELD_ROWS }, () => Array(FIELD_WIDTH).fill(null));
  const metrics = calculatePlayerMetrics({ pieces: 0, attack: 0, garbageCleared: 0, elapsedFrames: 0 });
  for (const side of ["left", "right"]) {
    elements[`replay-${side}-stats`].textContent = "";
    elements[`replay-${side}-score`].textContent = "";
    elements[`replay-${side}-clear`].textContent = "";
    renderMatchField(elements[`replay-${side}-field`], board, [], null, { rows: MATCH_FIELD_ROWS });
    renderMini(elements[`replay-${side}-hold`], null);
    renderNextList(elements[`replay-${side}-next`], []);
    renderGarbageGauge(elements[`replay-${side}-gauge`], [], `${side} player`);
    renderChainCounter(elements[`replay-${side}-b2b`], "B2B", shownB2b(0), false);
    renderChainCounter(elements[`replay-${side}-ren`], "COMBO", shownCombo(0), false);
    renderFieldRateStats(elements[`replay-${side}-rate-left`], { ...metrics, pieces: 0 }, RATE_LEFT_WITH_PIECES);
    renderFieldRateStats(elements[`replay-${side}-rate-right`], metrics, RATE_RIGHT);
    renderDetailMetrics(elements[`replay-${side}-metrics`], metrics);
  }
  elements["replay-seek"].value = "0";
  elements["replay-playhead"].style.left = "0%";
  elements["replay-time-current"].textContent = formatFrameTime(0);
  elements["replay-time-total"].textContent = formatFrameTime(0);
  elements["replay-turn"].textContent = "—";
  elements["replay-turn-total"].textContent = "LEFT の手番";
}

function currentRound() {
  return ir?.rounds[roundIndex];
}

function selfPlayer() {
  return currentRound()?.players.find((player) => player.id === selfId);
}

function opponentPlayer() {
  return currentRound()?.players.find((player) => player.id !== selfId);
}

// The shared frame axis covers both sides: a player who topped out early still
// has an opponent whose replay keeps running.
function endFrame() {
  const round = currentRound();
  if (round === undefined) return 0;
  return Math.max(round.endFrame, ...round.players.map((player) => player.terminal.frame));
}

function playable() {
  return currentRound()?.status === "ok" && selfPlayer() !== undefined;
}

function selectRound(next) {
  if (ir === undefined || ir === null || !Number.isInteger(next) || ir.rounds[next] === undefined) return;
  pausePlayback();
  roundIndex = next;
  // A round that failed to import may list no players; the sides stay as they
  // were, since the other rounds' results are labelled from them.
  const { players } = currentRound();
  if (players.length > 0 && !players.some((player) => player.id === selfId)) selfId = defaultSelfId();
  cursorFrame = 0;
  selfIndex = 0;
  turnStop = false;
  renderRoundView();
  render();
}

function selectSelf(playerId) {
  const round = currentRound();
  if (round === undefined || !round.players.some((player) => player.id === playerId)) return;
  selfId = playerId;
  // The frame is the shared axis, so swapping sides keeps the moment in view.
  turnStop = false;
  selfIndex = selfPlayer() === undefined ? 0 : indexAtFrame(selfPlayer(), cursorFrame);
  renderRoundView();
  render();
}

/* Everything that depends on the round and the sides but not on the cursor. The
   detail grids are redrawn too: both players may have placed the same number of
   pieces, and the index alone would then keep the other player's values. */
function renderRoundView() {
  lastRenderedIndex.left = null;
  lastRenderedIndex.right = null;
  renderRounds();
  renderSideHeading("left", selfPlayer());
  renderSideHeading("right", opponentPlayer());
  renderMarkers();
  renderEvaluation();
}

function renderRounds() {
  const list = elements["replay-round"];
  const rounds = ir?.rounds ?? [];
  if (list.options.length !== rounds.length) {
    list.replaceChildren(...rounds.map((_, index) => new Option("", String(index))));
  }
  rounds.forEach((entry, index) => {
    const option = list.options[index];
    option.textContent = `${index + 1} / ${rounds.length} ${roundResultText(entry)}`.trimEnd();
    option.title = entry.status === "ok" ? "" : entry.failure?.stage ?? "failed";
  });
  list.value = String(roundIndex);
}

function roundResultText(entry) {
  if (entry.status !== "ok") return "再生不可";
  const { winnerId } = entry.result;
  if (!entry.players.some((player) => player.id === winnerId)) return "";
  if (winnerId === selfId) return "LEFT WIN";
  // In a larger room the winner may be on neither side.
  return winnerId === entry.players.find((player) => player.id !== selfId).id ? "RIGHT WIN" : "";
}

function setStatus(state, text) {
  elements["replay-status"].dataset.state = state;
  elements["replay-status"].textContent = text;
}

function renderControls() {
  const ready = playable();
  const player = selfPlayer();
  elements["replay-seek"].disabled = !ready;
  elements["replay-play"].disabled = !ready;
  elements["replay-first"].disabled = !ready || selfIndex <= 0;
  elements["replay-prev"].disabled = !ready || selfIndex <= 0;
  elements["replay-next"].disabled = !ready || player === undefined || selfIndex >= lastPointIndex(player);
  elements["replay-last"].disabled = elements["replay-next"].disabled;
  elements["replay-swap"].disabled = opponentPlayer() === undefined;
  elements["replay-clear"].disabled = ir === null;
  renderUseButton(ready);
  setText(elements["replay-play-label"], playing ? "■ 一時停止" : "▶ 再生");
  elements["replay-play"].setAttribute("aria-pressed", String(playing));
}

// Playback runs the controls on every tick, so an unchanged text is left alone.
function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

/* The turn the readout counts, which the left player is in: the one the cursor
   stands before. */
function analysisTurn() {
  return Math.max(1, replayAnalysisTurn({ selfIndex, turnStop }));
}

function analysisCheck(player, turn) {
  let checks = turnChecks.get(player);
  if (checks === undefined) turnChecks.set(player, checks = new Map());
  let check = checks.get(turn);
  if (check === undefined) {
    try {
      const { status, reason } = replayAnalysisPosition(player, turn);
      check = { status, reason: ANALYSIS_REFUSALS[reason] ?? "この手は解析できません" };
    } catch {
      check = { status: "unsupported", reason: "この手の記録を読めません" };
    }
    checks.set(turn, check);
  }
  return check;
}

/* この局面を使う names what the scene can be used for, or why it cannot. */
function renderUseButton(ready) {
  const turns = ready ? [selfPlayer(), opponentPlayer()].filter((player) => player !== undefined).map((player) => [player, sceneTurn(player)]) : [];
  const uses = [["解析", turns.some(([player, turn]) => analysisCheck(player, turn).status === "ready")],
    ["対戦", !matchGoesOn && turns.some(([player, turn]) => startRefusal(player, turn) === "")]].filter(([, usable]) => usable).map(([name]) => name);
  elements["replay-use"].disabled = uses.length === 0;
  setText(elements["replay-use-detail"], uses.length > 0 ? uses.join("・") : ready ? analysisCheck(...turns[0]).reason : "解析・対戦");
}

/* The turn a player is in on screen. LEFT: the one of the readout, and after the last lock the one that was never played (the end of
   a round is a point of its own, one further). RIGHT: its own at the same frame. */
function sceneTurn(player) {
  return player === selfPlayer() ? Math.min(analysisTurn(), player.locks.length + 1) : replayTurnAt(player, Math.floor(cursorFrame));
}

/* Why no match can start from a player's turn, or "". Kept by turn, as the board and the pieces are what can rule a start out:
   playback asks on every tick. */
function startRefusal(player, turn) {
  let checks = startChecks.get(player);
  if (checks === undefined) startChecks.set(player, checks = new Map());
  if (!checks.has(turn)) checks.set(turn, startOf(player, turn).refusal);
  return checks.get(turn);
}

/* What a player's turn gives a match, with the gauge of the frame on screen, or why it gives nothing. */
function startOf(player, turn) {
  let refusal = "この手の記録を読めません";
  try {
    const { status, reason, position } = replayStartPosition(player, { turn, frame: Math.floor(cursorFrame) });
    if (status !== "ready") refusal = ANALYSIS_REFUSALS[reason] ?? refusal;
    else if (!spawnFits(boardFromCells(position.board), position.current)) return { board: position.board, position: null, refusal: SPAWN_BLOCKED };
    else return { board: position.board, position, refusal: "" };
  } catch {
    // As for an analysis: a record that cannot be read gives no position.
  }
  return { board: null, position: null, refusal };
}

function useScene() {
  if (!playable()) return;
  pausePlayback();
  const side = (player) => {
    if (player === undefined) return { turn: null, board: null, position: null, refusal: { analysis: "プレイヤーがいません", match: "プレイヤーがいません" } };
    const turn = sceneTurn(player), check = analysisCheck(player, turn), { refusal, ...start } = startOf(player, turn);
    return { turn, ...start, refusal: { analysis: check.status === "ready" ? "" : check.reason, match: refusal } };
  };
  sceneDialog.show({ left: side(selfPlayer()), right: side(opponentPlayer()), matchGoesOn });
}

function togglePlayback() {
  if (playing) return pausePlayback();
  if (!playable()) return undefined;
  // Pressing play at the very end restarts from the beginning.
  if (cursorFrame >= endFrame()) setCursor(0);
  playing = true;
  turnStop = false;
  lastTickMs = performance.now();
  clockTimer = setInterval(tick, REPLAY_CLOCK_INTERVAL_MS);
  renderControls();
  return undefined;
}

function pausePlayback() {
  if (clockTimer !== null) clearInterval(clockTimer);
  clockTimer = null;
  if (!playing) return;
  playing = false;
  renderControls();
}

/* Real elapsed time drives the cursor rather than the number of callbacks, so a
   late tick costs no replay time. One tick is capped at a quarter second: a
   background tab is throttled to whole seconds, and without the cap returning
   to the page would jump the replay forward by however long it was away. */
function tick() {
  if (!playing || !playable()) return pausePlayback();
  const now = performance.now();
  const elapsedMs = Math.min(MAX_TICK_MS, Math.max(0, now - lastTickMs));
  lastTickMs = now;
  const next = cursorFrame + elapsedMs / 1000 * 60 * speed;
  const end = endFrame();
  if (next >= end) {
    setCursor(end);
    return pausePlayback();
  }
  return setCursor(next);
}

function setCursor(frame) {
  const clamped = Math.min(endFrame(), Math.max(0, frame));
  cursorFrame = clamped;
  const player = selfPlayer();
  if (player !== undefined && !turnStop) selfIndex = indexAtFrame(player, clamped);
  render();
}

function seekTo(frame) {
  if (!playable() || !Number.isFinite(frame)) return;
  turnStop = false;
  setCursor(Math.round(frame));
}

function bandFrameAt(clientX) {
  const { left, width } = elements["replay-bands"].getBoundingClientRect();
  return Math.min(1, Math.max(0, (clientX - left) / width)) * endFrame();
}

function analyzeSide(side) {
  const player = side === "left" ? selfPlayer() : opponentPlayer();
  analyzePlayer(player, sceneTurn(player));
}

/* Opens the position a player faced before a turn in SINGLE ANALYSIS. */
function analyzePlayer(player, turn) {
  if (analysisCheck(player, turn).status !== "ready") return;
  const result = replayAnalysisPosition(player, turn);
  analyzed = { document: ir, round: roundIndex, playerId: player.id, turn };
  analyzeHandler({
    position: result.position,
    opponent: opponentScreenOf(player, turn),
    document: ir,
    source: { fileName, playerName: playerName(player), round: roundIndex + 1, generated: ir.meta.origin === "s2-bot-lab-generated",
      optionWarnings: player.optionWarnings?.length ?? 0 },
  });
}

/* The other player's screen when `turn` was decided, for an analysis
   bot that reads it. A replay it cannot be read from is analysed without one,
   and so is a room of more than two: no one of the others is the opponent. */
function opponentScreenOf(player, turn) {
  const { players } = currentRound();
  const opponent = players.length === 2 && players[0].id !== players[1].id ? players.find(({ id }) => id !== player.id) : undefined;
  try {
    return replayOpponentScreen(player, opponent, turn);
  } catch {
    return null;
  }
}

/** The turns before and after the analysed one: `{ turn, ready, reason }` or
    null at either end, and null for both once that replay is closed. */
export function analyzedNeighbours() {
  if (analyzed === null || ir !== analyzed.document) return null;
  const player = ir.rounds[analyzed.round].players.find((entry) => entry.id === analyzed.playerId);
  const neighbour = (turn) => {
    if (turn < 1 || turn > player.locks.length) return null;
    const check = analysisCheck(player, turn);
    return { turn, ready: check.status === "ready", reason: check.status === "ready" ? "" : check.reason };
  };
  return { previous: neighbour(analyzed.turn - 1), next: neighbour(analyzed.turn + 1) };
}

/** Moves the replay to another turn of the analysed player and analyses it. */
export function analyzeTurn(turn) {
  const player = showAnalyzedTurn(turn);
  if (player !== null) analyzePlayer(player, turn);
}

/** Puts the replay back on the analysed turn, wherever it was moved since. */
export function returnToAnalyzedTurn() {
  showAnalyzedTurn(analyzed?.turn);
}

/* Moves the replay to a turn of the analysed player, who stays on the side they are on, and gives the player; null once that
   replay is closed. */
function showAnalyzedTurn(turn) {
  if (analyzed === null || ir !== analyzed.document) return null;
  if (roundIndex !== analyzed.round) selectRound(analyzed.round);
  const player = currentRound().players.find(({ id }) => id === analyzed.playerId);
  // In a larger room the player can be on neither side by now.
  if (player !== selfPlayer() && player !== opponentPlayer()) selectSelf(player.id);
  if (sceneTurn(player) === turn) return player;
  if (player === selfPlayer()) stepToPoint(turn);
  // The right player is shown by the frame alone: the last one before the placement settles.
  else seekTo(player.locks[turn - 1].frame - 1);
  return player;
}

/* Turn stepping is always based on the left player; the right one is followed
   by swapping sides. The index that was explicitly stepped to is kept rather
   than recomputed, so two locks sharing one frame cannot skip a turn. */
function stepTurn(step) {
  const player = selfPlayer();
  if (!playable() || player === undefined || step === 0) return;
  const target = selfIndex + (step > 0 ? 1 : -1);
  if (target < 0 || lastPointIndex(player) < target) return;
  stepToPoint(target);
}

function stepToPoint(index) {
  const player = selfPlayer();
  if (!playable() || player === undefined) return;
  pausePlayback();
  const target = clampPointIndex(player, index);
  selfIndex = target;
  turnStop = true;
  cursorFrame = Math.min(endFrame(), Math.max(0, stopFrameAt(player, target)));
  render();
}

function render() {
  const round = currentRound();
  renderControls();
  if (round === undefined) return;
  if (round.status !== "ok") {
    elements["replay-summary"].textContent =
      `ラウンド${roundIndex + 1}は再生できません · ${round.failure?.stage ?? "failed"} · ${round.failure?.message ?? ""}`;
    clearSides();
    return;
  }
  const self = selfPlayer();
  const opponent = opponentPlayer();
  if (self === undefined) return;

  const end = endFrame();
  const frame = cursorFrame;
  elements["replay-seek"].max = String(Math.max(1, end));
  elements["replay-seek"].value = String(Math.round(frame));
  elements["replay-playhead"].style.left = `${frame / Math.max(1, end) * 100}%`;
  elements["replay-time-current"].textContent = formatFrameTime(frame);
  elements["replay-time-total"].textContent = formatFrameTime(end);
  // A replay cursor is on the shared frame axis, but turn stepping and its
  // count belong to the left player. Say so here so a placement on the other
  // field is not mistaken for the displayed turn number.
  setText(elements["replay-turn"], `${Math.min(analysisTurn(), self.locks.length)}手目`);
  setText(elements["replay-turn-total"], `LEFT · 全${self.locks.length}手`);
  elements["replay-summary"].textContent = summaryText(round, self);

  // Only the stepped side is shown just before its placement settles: the
  // opponent has its own turn numbering and is followed on the frame axis.
  const preLock = turnStop ? preLockPointAt(self, selfIndex) : undefined;
  renderSide("left", self, preLock?.visual, preLock?.confirmedIndex, frame);
  if (opponent !== undefined) renderSide("right", opponent, undefined, undefined, frame);
  moveEvaluationCursor(elements["replay-evaluation-graph"], frame);
}

/* 詳細指標 / グラフ, as in a match. */
function renderDetailForm() {
  const graph = elements["replay-metrics-graph"].checked;
  elements["replay-metrics-figures-button"].setAttribute("aria-pressed", String(!graph));
  elements["replay-metrics-graph-button"].setAttribute("aria-pressed", String(graph));
  elements["replay-metrics-figures"].hidden = graph;
  elements["replay-evaluation-graph"].hidden = !graph;
}

/* The lines of the whole round, on the axis of the seek bar. Only its place moves with the cursor (`render`). The rounds of a played match
   name their players by the side they were on, which is how their evaluations are kept: a swap takes them along. */
function renderEvaluation() {
  const container = elements["replay-evaluation-graph"];
  if (evaluationWidth === 0) return;
  if (ir === null) {
    renderIdleEvaluationGraph(container, "「リプレイで見る」で直前の対戦を開くと、bot の評価の線が出ます。");
    return;
  }
  const known = evaluations?.[roundIndex] ?? null;
  if (known === null || !playable()) {
    renderIdleEvaluationGraph(container, known === null ? "このリプレイには評価の記録がありません（「リプレイで見る」で開いた直前の対戦だけ表示できます）。" : "このラウンドは再生できません。");
    return;
  }
  const sides = Object.fromEntries([["left", selfPlayer()], ["right", opponentPlayer()]].map(([side, player]) =>
    [side, { name: player === undefined ? "—" : playerName(player), unit: null, scale: null, missing: null, points: [], ...known[player?.id] }]));
  renderEvaluationGraph(container, { sides, width: evaluationWidth, round: `${importId} ${roundIndex} ${selfId}`, narrow: matchMedia("(max-width: 720px)").matches,
    replay: { end: endFrame(), frame: cursorFrame, seek: seekTo } });
}

/* What the file is and how far it was checked. The file name is above it and
   each side's result is over its own board. */
function summaryText(round, self) {
  const { origin } = ir.meta;
  const parts = [origin === "s2-bot-lab-generated" ? "このサイトの対戦記録（実際の入力）"
    : origin === "s2-bot-match/1" ? "このサイトの対戦記録（固定探索）"
      : `TETR.IO の記録 · ${ir.meta.gamemode || "game"}`];
  parts.push(`${ir.rounds.length}ラウンド`);
  if (origin === "s2-bot-match/1") {
    if (savedTerminalRule(ir.meta.match) === GUI_MATCH_TERMINAL_RULE) parts.push("ミノが出現できないと負けの規則");
    parts.push("時刻は計算値・入力の記録なし・強さの根拠には使えません");
  }
  if (self.verification?.scope === "pieces-lines-sent") parts.push("照合したのは手数・ライン・送った火力だけ");
  if (!round.players.some((player) => player.id === round.result.winnerId)) parts.push("勝者の記録なし");
  if (self.optionWarnings.length > 0) parts.push(`再現できない設定 ${self.optionWarnings.length}件`);
  return parts.join(" · ");
}

/* The player's own colour comes from the file's order, not the side, so it
   crosses over with the name on a swap. */
function renderSideHeading(side, player) {
  const round = currentRound();
  const name = elements[`replay-${side}-name`];
  const result = elements[`replay-${side}-result`];
  name.textContent = player === undefined ? "—" : playerName(player);
  name.title = player?.username ?? "";
  name.dataset.player = String(ir?.meta.users.findIndex((user) => user.id === player?.id) ?? -1);
  const known = player !== undefined && round.status === "ok";
  const [verdict, ...cause] = (known ? sideResultText(round, player) : "").split(" · ");
  result.textContent = verdict;
  elements[`replay-${side}-cause`].textContent = cause.join(" · ");
  elements[`replay-${side}-metrics-name`].textContent = `${side.toUpperCase()} ${player === undefined ? "" : playerName(player)}`;
  result.dataset.result = !known || verdict === "" ? ""
    : player.id === round.result.winnerId ? "win" : round.result.winnerId === null ? "none" : "lose";
}

/* A fixed-search record names its bots "LEFT · <the whole label>". The side is
   beside the name already, so the board shows the bot's short name. */
function playerName(player) {
  return ir.meta.origin === "s2-bot-match/1"
    ? shortBotName(player.username.replace(/^(?:LEFT|RIGHT) · /, "")) : player.username;
}

function sideResultText(round, player) {
  if (player.id === round.result.winnerId) return "WIN";
  // A round stopped at its turn limit killed nobody, whatever arrived last.
  const killer = player.terminal.reason === "max-turns" ? undefined : killerGarbageOf(player);
  // `.ttrm` writes the reason as `topout`, a synthetic record as `top-out`.
  return player.terminal.reason.toUpperCase().replaceAll("-", " ").replace("TOPOUT", "TOP OUT")
    + (killer === undefined ? "" : ` · 決め手 ${killer.amount}段のガベージ（穴は${killer.column + 1}列目）`);
}

function renderSide(side, player, visualOverride, confirmedIndex, frame) {
  const visual = visualOverride ?? visualAtFrame(player, frame);
  const index = confirmedIndex ?? indexAtFrame(player, frame);
  const stats = statsAt(player, index, Math.floor(frame));
  const garbage = garbageViewAt(player, Math.floor(frame));
  const lines = player.locks.slice(0, stats.placed).reduce((total, lock) => total + lock.clear.lines, 0);

  elements[`replay-${side}-stats`].textContent =
    `${stats.attack} ATK · ${lines} LINES · ${stats.garbageCleared} DS · ☢ ${garbage.gauge} · ☢↓ ${stats.tanked}`;
  renderMatchField(
    elements[`replay-${side}-field`],
    boardFromField(visual.field),
    settledPlacement(player, index, visual.field),
    activeOverlay(visual.active),
    { rows: MATCH_FIELD_ROWS },
  );
  renderMini(elements[`replay-${side}-hold`], pieceName(visual.hold));
  renderNextList(elements[`replay-${side}-next`], visual.next.slice(0, 5).map(pieceName));
  renderGarbageGauge(
    elements[`replay-${side}-gauge`],
    gaugePacketsAt(visual.garbage, garbage, player, Math.floor(frame)),
    `${side} player`,
  );
  const clear = stats.lastClear, { b2b, combo } = stats.chain;
  renderChainCounter(elements[`replay-${side}-b2b`], "B2B", shownB2b(b2b), b2b > 0);
  renderChainCounter(elements[`replay-${side}-ren`], "COMBO", shownCombo(combo), combo > 1);
  elements[`replay-${side}-clear`].textContent = clear === null
    ? ""
    : clearLabel(clear.spin, clear.lines, clear.perfectClear);

  // The rates are computed by the same module the live match uses, from the
  // cursor frame rather than the last settled lock, so time keeps passing while
  // a piece is still falling.
  const metrics = calculatePlayerMetrics({
    pieces: stats.placed,
    attack: stats.attack,
    garbageCleared: stats.garbageCleared,
    elapsedFrames: Math.floor(frame),
  });
  renderFieldRateStats(elements[`replay-${side}-rate-left`], { ...metrics, pieces: stats.placed }, RATE_LEFT_WITH_PIECES);
  renderFieldRateStats(elements[`replay-${side}-rate-right`], metrics, RATE_RIGHT);
  elements[`replay-${side}-score`].textContent = `PCS ${stats.placed} / ${player.locks.length}`;
  // The 17-row detail grid only changes when a placement settles, so it is not
  // rebuilt on every animation frame.
  if (lastRenderedIndex[side] !== index || visualOverride !== undefined) {
    renderDetailMetrics(elements[`replay-${side}-metrics`], metrics);
    lastRenderedIndex[side] = index;
  }
}

// Input replays retain the Engine garbage snapshot, including each packet's
// current eligibility frame. Use it when available so a confirmed packet that
// has not aged through the S2 garbage speed remains transparent. A serialized
// non-finite frame is an unconfirmed packet and stays transparent; older data
// without a queue uses the renderer's amount-only compatibility path.
function gaugePacketsAt(snapshotPoint, garbage, player, frame) {
  const queue = snapshotPoint?.snapshot?.queue;
  const speed = player.resolvedOptions?.garbagespeed;
  if (
    !Array.isArray(queue) ||
    !Number.isFinite(speed) ||
    speed < 0
  ) {
    return garbage.pending.map((parcel) => ({ amount: parcel.remaining }));
  }
  return queue.map((packet) => ({
    amount: packet.amount,
    ready: Number.isFinite(packet.frame) && packet.frame <= frame - speed,
  }));
}

/** ReplayIR keeps a flat 10x23 field with y=0 at the bottom; the board shows all of it, as the match board does. */
function boardFromField(field) {
  const rows = [];
  for (let y = 0; y < MATCH_FIELD_ROWS; y += 1) {
    const row = [];
    for (let x = 0; x < FIELD_WIDTH; x += 1) {
      const cell = field[y * FIELD_WIDTH + x];
      row.push(cell ? pieceName(cell) : null);
    }
    rows.push(row);
  }
  return rows;
}

function activeOverlay(activePiece) {
  if (activePiece === undefined) return null;
  const piece = pieceName(activePiece.piece);
  const keys = new Set(activePiece.cells.map(([x, y]) => `${x}:${y}`));
  const overlay = new Map();
  for (const [x, y] of activePiece.cells) {
    overlay.set(`${x}:${y}`, { piece, ghost: false, edges: outerEdges(keys, x, y) });
  }
  return overlay;
}

/* The latest placement is highlighted only while its four cells are still
   exactly where they were placed. A clear, a tank or a later placement moves or
   consumes them, and highlighting whatever now sits there would name the wrong
   piece. */
function settledPlacement(player, index, field) {
  const lock = player.locks[index - 1];
  if (lock?.cells === undefined) return [];
  const intact = lock.cells.every(([x, y]) =>
    x >= 0 && x < FIELD_WIDTH && y >= 0 && y < FIELD_HEIGHT &&
    field[y * FIELD_WIDTH + x] === lock.piece);
  return intact ? lock.cells : [];
}

/* Tank and cancel marks over the shared frame axis, one band per side.
   Receives are deliberately not drawn: an attack that was never resolved is not
   something that happened to the board. */
function renderMarkers() {
  const end = endFrame();
  for (const [side, player] of [["left", selfPlayer()], ["right", opponentPlayer()]]) {
    const canvas = elements[`replay-${side}-markers`];
    const context = canvas.getContext("2d");
    context.clearRect(0, 0, canvas.width, canvas.height);
    if (player === undefined || end <= 0) continue;
    for (const event of player.garbageEvents) {
      if (event.kind !== "tank" && event.kind !== "cancel") continue;
      context.fillStyle = event.kind === "tank" ? "#e0525f" : "#3fbf7f";
      const x = Math.min(canvas.width - 2, Math.max(0, Math.round(event.frame / end * canvas.width)));
      context.fillRect(x, 0, 2, canvas.height);
    }
  }
}
