import { INPUT_BOT_PROFILES, INPUT_QUEUE_DEPTH_MAXIMUM, INPUT_QUEUE_DEPTH_MINIMUM } from '/shared/input-bot-contract.mjs';
import {
  applyS2Transition,
  boardFromCells,
  clearLabel,
  createGame,
  createGameFromFumenPosition,
  createGameFromReplayPosition,
  placementCells,
  toCc2State,
  toS2GuiState,
} from "./game.mjs";
import {
  advanceMatchPlaybackDeadline,
  createMatchClock,
  readMatchClock,
  setMatchClockRunning,
  synchronizeMatchClock,
} from "./match-clock.mjs";
import { mergePoints, renderEvaluationGraph, renderIdleEvaluationGraph } from "./evaluation-graph.mjs";
import { calculatePlayerMetrics, formatGameClock, playerStats, sumPlayerStats } from "./player-metrics.mjs";
import { buildMatchReport, createRoundRecord, startPositionText } from "./match-report.mjs";
import { INPUT_ACTION_SOUND_CUES, createSoundPlayer, matchSoundCues } from "./sound-effects.mjs";
import {
  BOT_DEFAULTS_REVISION,
  EXPERIMENTAL_DEFAULTS_REVISION,
  CONTROL_PREFERENCE_IDS,
  GUI_MODES,
  PREFERENCES_STORAGE_KEY,
  TOGGLE_PREFERENCE_IDS,
  emptyPreferences,
  sanitizePreferences,
} from "./preferences.mjs";
import {
  BOT_PARAMETER_DEFINITIONS,
  EXPERIMENTAL_BOT_PARAMETER_DEFINITIONS,
  defaultBotParameters,
  fairComparisonBotParameters,
  normalizeBotParameters,
} from "/shared/bot-parameters.mjs";
import { canonicalPlacementToGuiMove, isNoMoveAnswer } from "./analysis-proposal.mjs";
import { MULTITHREAD_UNAVAILABLE_EVENT, multithreadIsolationState } from "./isolation.mjs";
import { NN_ANALYSIS_STATUS_EVENT, NN_MATCH_STATUS_EVENT } from "./nn-analysis.mjs";
import { NETWORK_ASSETS, downloadQuestion, isPhone, matchNotice, timeCutNotice } from "./nn-notice.mjs";
import {
  CANDIDATE_COUNT_LIMIT,
  championCandidateRowsForDeck,
  markCandidateSelection,
  moveIdentity,
  renderCandidateList,
} from "./analysis-candidates.mjs";
import {
  HUMAN_ACTIONS,
  HUMAN_HANDLING_FIELDS,
  SDF_INFINITE,
  SDF_MAX,
  SDF_MIN,
  actionForCode,
  defaultHumanControls,
  describeHumanControls,
  formatKeyCode,
  humanHandling,
  sanitizeHumanControls,
} from "./human-controls.mjs";
import {
  addOverlayPiece,
  inputPieceOverlay,
  renderChainCounter,
  MATCH_DETAIL_METRICS,
  renderDetailMetrics,
  renderFieldRateStats,
  renderGarbageGauge,
  formatInputExecutionTooltip,
  inputExecutionSource,
  MATCH_FIELD_ROWS,
  RATE_LEFT,
  RATE_LEFT_WITH_PIECES,
  RATE_RIGHT,
  renderMatchField,
  renderMini,
  renderNextList,
  shownB2b,
  shownCombo,
} from "./field-render.mjs";
import {
  analyzeTurn,
  analyzedNeighbours,
  initReplayView,
  setMatchGoesOn,
  openReplayDocument,
  openReplayFile,
  returnToAnalyzedTurn,
  setRecentMatch,
  setReplayActive,
} from "./replay-view.mjs";
import { initFumenDialog } from "./fumen-dialog.mjs";
import { MATCH_REPLAY_SCHEMA } from "/shared/replay-ir-validation.mjs";
import {
  FRAME_DURATION_MS,
  createPieceRepeat,
  dropped,
  lockSubmission,
  pieceCells,
  rotated,
  shifted,
  shiftedToEnd,
  spawnPlacement,
  stallLockPlacement,
  projectStallPenaltyRows,
  unprojectStallPenaltyPlacement,
  isPlaceable,
} from "./human-play.mjs";
import {
  INPUT_PUMP_INTERVAL_MS,
  earliestPendingInputFrame,
  nextIdlePumpDueAt,
  selectPumpReservation,
} from "./input-pump-schedule.mjs";

const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((node) => [node.id, node]));
const BOT_SIDES = Object.freeze(["left", "right"]);
/* Before a match the metrics read as a round that has not started, rather than
   being absent: the grid below each field keeps its height, so the arena does
   not jump when the first view arrives or after RESET. */
const NO_MATCH_COUNTS = Object.freeze({ attack: 0, cancelled: 0, sent: 0, received: 0 });
const EMPTY_MATCH_METRICS = calculatePlayerMetrics({ pieces: 0, attack: 0, garbageCleared: 0, elapsedFrames: 0 });
const INPUT_EXECUTION_PROFILE = "s2-input-execution/2";
const INPUT_MATCH_ENDPOINT = "/api/input-match";
// `renderAnalysisOnlyOptions` adds an experimental bot that the host reports for real-time matches.
const INPUT_SUPPORTED_TYPES = new Set(["human", ...Object.keys(INPUT_BOT_PROFILES)]);
/* The 1P stall penalty. Its identifiers and stored preference keys keep the
   original `stallLock` spelling so a saved setting still loads, while the UI
   names the group STALL PENALTY: a forced lock is only one of its two
   penalties.

   In the legacy path the poll interval is how often an armed penalty re-checks
   a stopped match clock. Input execution enforces its deadline in the Engine
   step loop instead. Neither paused clock produces budget frames. */
const STALL_LOCK_POLL_MS = 100;
const STALL_LOCK_PPS_BOUNDS = Object.freeze({ minimum: 0.1, maximum: 20 });
const NETWORK_DELAY_BOUNDS = Object.freeze({ minimum: 2, maximum: 60 });
const STALL_LOCK_PENALTIES = new Set(["forced-lock", "penalty-line"]);
// The 1P start countdown. Three labels hold the round back before GO, which is
// the first instant of play rather than a fourth wait, so a round a person is
// on opens just under a second after its board reaches the screen.
const START_COUNTDOWN_LABELS = Object.freeze(["3", "2", "1", "GO"]);
const START_COUNTDOWN_STEP_MS = 300;
// A finished 1P game keeps its final board and its WIN / LOSE / DRAW result on
// screen this long before the next game's countdown. No key shortens it, so a
// stray press right after the end cannot carry play into the next game.
const ROUND_RESULT_HOLD_MS = 4000;
const ROUND_RESULT_TICK_MS = 100;
// Halfway through the hold the next game is opened behind the result, so its
// fields, queues and HUD replace the finished game's before the countdown.
const ROUND_RESULT_PREPARE_MS = ROUND_RESULT_HOLD_MS / 2;
const INPUT_ACTION_KEYS = Object.freeze({
  MoveLeft: "moveLeft",
  MoveRight: "moveRight",
  SoftDrop: "softDrop",
  HardDrop: "hardDrop",
  RotateLeft: "rotateCCW",
  RotateRight: "rotateCW",
  Rotate180: "rotate180",
  Hold: "hold",
});
// Headings for the `group` ids the parameter schema declares. The schema says
// which group a parameter belongs to; what that group is called, the rule
// printed under it, and the order the groups are shown in (this object's key
// order) are presentation and stay here. Groups with `section` are drawn
// inside that collapsible section, so the many default-off opt-ins stay out of
// the way until one is wanted.
const BOT_PARAMETER_GROUPS = Object.freeze({
  pace: Object.freeze({
    label: "PACING",
    note: "PPSをOFFにすると、SELECTIONまたはTHINK TIMEの探索が終了した時点で配置します。",
  }),
  budget: Object.freeze({
    label: "SEARCH BUDGET",
    note: "SELECTION と THINK TIME は併用でき、先に到達した方で探索を終了します。",
  }),
  input: Object.freeze({ label: "INPUT" }),
  search: Object.freeze({ label: "SEARCH" }),
  auto: Object.freeze({ label: "AUTO" }),
  "search-opt-in": Object.freeze({ label: "SEARCH", section: "opt-ins" }),
  "input-opt-in": Object.freeze({ label: "TTRM INPUT", section: "opt-ins" }),
  experimental: Object.freeze({
    label: "EXPERIMENTAL",
    note: "実験的な設定です。強くなることは確かめていません。PPS が速いと期待した効果が得られないことがあります。",
    section: "opt-ins",
  }),
});
const BOT_PARAMETER_SECTIONS = Object.freeze({
  "opt-ins": Object.freeze({
    label: "OPT-INS",
    note: "個別に ON にする設定です。既定はすべて OFF です。",
  }),
});
/* The 1P dialog's three tabs and the panel each one shows. */
const HUMAN_SETTINGS_TABS = Object.freeze([
  Object.freeze({ name: "handling", panel: "human-handling-fields" }),
  Object.freeze({ name: "keys", panel: "human-key-fields" }),
  Object.freeze({ name: "rules", panel: "human-match-rules" }),
]);
const HUMAN_RULE_CONTROLS = Object.freeze(["match-turn-match", "match-turn-order", "match-handicap-garbage",
  "match-stall-lock", "match-stall-lock-penalty", "match-stall-lock-pps"]);
const SEARCH_BUDGET_VALIDATION_NOTE = "SELECTIONまたはTHINK TIMEを1つ以上ONにしてください。";
// B2B charging as resolved by the server from the ruleset the GUI runs under.
// Until /api/bots answers there is no rule to read, so no counter claims to be
// surge-ready; `false` is the ruleset's own value for charging being off.
let b2bCharging = false;
const botParameters = Object.fromEntries(BOT_SIDES.map((side) => [side, Object.fromEntries(
  Object.keys({ ...BOT_PARAMETER_DEFINITIONS, ...EXPERIMENTAL_BOT_PARAMETER_DEFINITIONS }).map((botType) => [botType, { ...defaultBotParameters(botType) }]),
)]));
let botCapabilities = new Map(Object.entries(BOT_PARAMETER_DEFINITIONS));
let settingsSide = null;
let game = createGame();
let pendingMove = null;
let pendingVerification = null;
let pendingThinkElapsedMs = 0;
let gameMetricElapsedMs = 0;
let autoplay = false;
// Invalidates an in-flight analysis whenever 進む, 戻す, RESET or a settings
// change replaces the position or the question it was asked about.
let analysisGeneration = 0;
/* A search for the position on screen is queued or in flight. */
let analyzing = false;
/* The position on screen has not been searched yet (it changed while the tab
   was hidden, or the page has just loaded). */
let analysisStale = true;
/* Searches run one at a time, in order. */
let analysisQueue = Promise.resolve();
/* The positions 進む left, newest last, so 戻す can restore each exactly. */
let analysisHistory = [];
/* The proposer's ranked root placements for the position currently on screen,
   in the order it returned them. A placement only means anything against the
   field it was proposed for, so these are dropped whenever that field, or the
   proposer being asked about it, changes. */
let candidateRows = [];
/* The same-position S2 reference the list was built with, kept so adopting a
   candidate can re-score the comparison row against it instead of leaving the
   previous proposal's numbers up. */
let candidateReference = null;
let candidateElapsedMs = 0;
/* The latest comparison request: an older reply never overwrites a newer one. */
let comparisonToken = 0;
/* The position SINGLE ANALYSIS was opened on, or null for the normal scenario:
   `kind` is "replay" or "fumen" (a page of a fumen). RESET returns to it. A
   replay position has a real move, which is only compared with the candidates
   while the board is still that position; a fumen has none. */
let analysisOrigin = null;
/* A replay position opens on the current champion, or on whatever bot was last
   chosen for one in this session. The normal scenario's own choice is kept
   apart: it is the one that is stored and the one that comes back. */
const REPLAY_ANALYSIS_BOT = "cc2-s2-champion";
let replayAnalysisBot = null;
let normalAnalysisBot = null;
/* A host may report bots for SINGLE ANALYSIS alone (`analysisOnly`): they are
   experiments of that host, listed in no match and with no parameters. One is
   in use only while the viewer has chosen it by hand: it is never stored,
   never remembered for a replay or for the way back from one, and never what
   the page selects by itself. `ordinaryAnalysisBot` is the last other choice.
   One that is reported with `inputMatch` as well is offered to both sides of a
   real-time match, and has parameters. The same holds for it there:
   `ordinaryMatchBots` are the last other choices of the two lists. */
let ordinaryAnalysisBot = elements["analysis-bot"].value;
const ordinaryMatchBots = {};
const analysisOnlyBot = (id) => botCapabilities.get(id)?.analysisOnly === true;
function rememberOrdinaryMatchBot(side) {
  const { id, value } = elements[`${side}-bot`];
  if (!analysisOnlyBot(value)) ordinaryMatchBots[id] = value;
}
/* Why a side left a bot that plays in real time only, until the next choice of a bot or a path. */
let leftBotsNote = "";
/* A phone has been asked about the network's download on this page, and the answer was yes. */
let networkDownloadAgreed = false;
let matchRunning = false;
let matchAutoplay = false;
/* Only true while a start request is in flight, which is the one moment the
   single run button has nothing to toggle yet. */
let matchStarting = false;
let matchStartInFlight = null;
let humanMatchRestartInFlight = null;
let lastStartedMatchSeed = null;
let matchSeries = null;
/* The evaluations of the round on the boards, by side: a view brings only the last of them. */
let matchEvaluations = { left: null, right: null };
/* What the graph was drawn from: it is drawn again when a point or the width is new, and not with every view. */
let matchEvaluationDrawn = null;
let matchEvaluationWidth = 0;
let matchRoundStatus = "";
let matchRoundFinalization = null;
let matchSaveInFlight = false;
/* The series stopped on an error; its message is on the status line. */
let matchStopped = false;
/* The 1P rules as they were when the settings dialog opened, so that CANCEL
   puts them back together with the handling and the keys. */
let humanRulesAtOpen = null;
let recentMatchTitle = null;
let matchClock = createMatchClock(performance.now());
/* Bumped by every start and every RESET, so a reply from a discarded session
   can be told apart from the one the arena currently shows. */
let matchGeneration = 0;
let lastRenderedMatchClock = "";
let lastRenderedMatchElapsedMs = 0;
let idleMatchClockPainted = null;
// The diagnostics each ATK title was built from ("" for none); undefined before the first paint.
const inputExecutionTooltipKeys = { left: undefined, right: undefined };
const matchNameTitles = { left: { label: "", execution: "" }, right: { label: "", execution: "" } };
let matchPlaybackDeadlineMs = 0;
let matchPlaybackElapsedMs = 0;
let matchComputeRatio = 1;
let matchComputeLimited = false;
const preferences = loadPreferences();
let mode = preferences.mode ?? "match";
let humanControls = preferences.humanControls ?? defaultHumanControls();
/* The block layout and kick table the server evaluates placements with. Fetched
   once, before the first match a human plays. */
let placementGeometry = null;
/* The live 1P piece. `null` whenever nobody is playing by hand, so every input
   path can be gated on one value. */
let human = null;
const pieceRepeat = createPieceRepeat();
let humanRenderRequested = false;
/* The opponent's next step in a match a human is playing: scheduled against the
   shared clock rather than chained off the previous reply, because the player's
   own locks advance that clock in between. */
let humanBotStepTimer = null;
/* The legacy path's pending stall penalty deadline for the turn the player is
   on. It is a timer over the match clock, so it re-arms rather than fires
   whenever it wakes before that clock has spent the configured frames. */
let stallLockTimer = null;
/* The start countdown a 1P round opens behind. It holds that round between its
   server session and its first running frame, then stays one more step to show
   GO while play is already under way. Null whenever neither is on screen. */
let startCountdown = null;
/* The result a finished 1P game shows before the next one opens, or null. Its
   `then` opens that next game; a hold that is cancelled never calls it. */
let roundResultHold = null;
// The next game opened during a result hold and not yet launched:
// { generation, promise, game, settled }.
let preparedSeriesGame = null;
/* Game actions held during the start countdown. Keyup removes an action, so
   only keys that are physically still down at GO become frame-zero input. */
const countdownHeldActions = new Set();
/* Identifies the server session whose step is in flight. A new round advances
   matchGeneration, so an old request can neither block nor clear the new
   round's first step. */
let matchStepGeneration = null;
let lastMatchView = null;
let matchPaintView = null;
let matchPaintRequested = false;
/* The input-profile session owns the real Engine clock. The page clock only
   decides how far the next nonblocking pump may advance it; queued events keep
   their original intended frame until the server accepts them. */
let inputMatchState = null;
let inputEventSequence = 0;
/* The scene of a replay that the next matches start from: `{ left, right }`, each a position or null, or null for the ordinary
   start. It stays until 通常の開始にする, and is not stored. `startOnBoards`: the boards show that start, and no match. */
let matchStart = null;
let startOnBoards = false;
/* SOUND (masthead preset list, blank by default): the development-candidate
   presets of cc2-gui/sound-effects.mjs. */
const sound = createSoundPlayer();

applyStoredPreferences();
renderMatchDetailScope();
renderMatchDetailForm();
syncSoundControls();
render();
initReplayView({ onAnalyze: openReplayPositionInAnalysis, onStartMatch: takeReplayScene, onOpenRecent: openMatchReplay, shortName: shortBotLabel });
for (const name of GUI_MODES) {
  elements[`mode-tab-${name}`].addEventListener("click", () => selectMode(name));
  elements[`mode-tab-${name}`].addEventListener("keydown", handleModeTabKeydown);
}
renderMode();
window.addEventListener("dragover", handleReplayFileDragOver);
window.addEventListener("drop", handleReplayFileDrop);
for (const id of [...CONTROL_PREFERENCE_IDS, ...TOGGLE_PREFERENCE_IDS]) {
  elements[id].addEventListener(elements[id] instanceof HTMLDetailsElement ? "toggle" : "change", savePreferences);
}
elements["analysis-bot"].addEventListener("change", () => {
  const chosen = elements["analysis-bot"].value;
  if (!analysisOnlyBot(chosen)) {
    ordinaryAnalysisBot = chosen;
    if (analysisOrigin?.kind === "replay") replayAnalysisBot = chosen;
    else if (normalAnalysisBot !== null) {
      // On a fumen that was opened after a replay position: from here on this is the choice for everything but replays.
      normalAnalysisBot = null;
      savePreferences();
    }
  }
  stopAutoplay();
  renderAnalysisEngineIdentity();
  positionChanged();
});
elements["help-button"].addEventListener("click", () => {
  // Show only the help for the open tab.
  for (const section of elements["help-dialog"].querySelectorAll("[data-help-mode]")) {
    section.hidden = section.dataset.helpMode !== mode;
  }
  elements["help-dialog"].showModal();
});
/* The width and the search time are part of the question, so changing either
   searches the position on screen again. */
elements["candidate-count"].addEventListener("change", () => {
  stopAutoplay();
  renderAnalysisSettingsSummary();
  positionChanged();
});
elements["think-ms"].addEventListener("change", () => {
  stopAutoplay();
  positionChanged();
});
elements["advance-button"].addEventListener("click", advance);
elements["undo-button"].addEventListener("click", undo);
elements["auto-button"].addEventListener("click", toggleAutoplay);
elements["reset-button"].addEventListener("click", reset);
elements["analysis-origin-clear"].addEventListener("click", closeAnalysisOrigin);
elements["fumen-open"].addEventListener("click", initFumenDialog({ onTake: takeFumenPage }));
elements["match-origin-clear"].addEventListener("click", dropReplayScene);
elements["analysis-origin-prev"].addEventListener("click", () => analyzeNeighbour("previous"));
elements["analysis-origin-next"].addEventListener("click", () => analyzeNeighbour("next"));
elements["analysis-replay-back"].addEventListener("click", () => {
  if (analyzedNeighbours() === null) {
    renderAnalysisOrigin();
    return;
  }
  returnToAnalyzedTurn();
  selectMode("replay");
  elements["replay-use"].focus({ preventScroll: true });
});
window.addEventListener("keydown", handleAnalysisKeyDown);
elements["match-run"].addEventListener("click", toggleMatchRun);
elements["match-step"].addEventListener("click", stepMatch);
elements["match-restart-game"].addEventListener("click", () => {
  if (matchGameRestartable()) requestHumanMatchRestart();
});
elements["match-reset"].addEventListener("click", requestMatchReset);
elements["match-save-replay"].addEventListener("click", () => {
  if (elements["match-save-replay"].getAttribute("aria-disabled") === "true") return;
  saveMatchExport();
});
elements["match-copy-report"].addEventListener("click", (event) => {
  if (elements["match-copy-report"].getAttribute("aria-disabled") === "true") return;
  // The score keeps no focus from the mouse: the next Space belongs to the player.
  if (event.detail > 0) elements["match-copy-report"].blur();
  copyMatchReport();
});
elements["match-open-replay"].addEventListener("click", () => {
  if (elements["match-open-replay"].getAttribute("aria-disabled") === "true") return;
  openMatchReplay();
});
elements["match-metrics-range-button"].addEventListener("click", () => selectMatchDetailScope(!elements["match-metrics-match"].checked));
for (const [id, graph] of [["match-metrics-figures-button", false], ["match-metrics-graph-button", true]]) {
  elements[id].addEventListener("click", () => {
    elements["match-metrics-graph"].checked = graph;
    // The two names stay on a folded panel and open it.
    elements["match-metrics-panel"].open = true;
    renderMatchDetailForm();
    savePreferences();
  });
}
// Also when the panel opens or the graph is chosen: it has no width before.
new ResizeObserver(([{ contentRect }]) => {
  matchEvaluationWidth = Math.floor(contentRect.width);
  renderMatchEvaluation();
}).observe(elements["match-evaluation-graph"]);
elements["match-unlimited-turns"].addEventListener("change", syncMaxTurnsControl);
elements["match-random-seed"].addEventListener("change", () => syncRandomSeedControl());
/* Every box of the sheet turns its own setting on. What is stored stays as it was before the boxes, in hidden inputs, because another
   page of this origin reads the same document: SEED and 手数上限 the other way round ("random", "none"), and 先取（FT） as its number,
   which is 1 while the box is off. */
for (const [shown, stored] of [["match-seed-fixed", "match-random-seed"], ["match-turns-limited", "match-unlimited-turns"]]) {
  elements[shown].addEventListener("change", () => {
    elements[stored].checked = !elements[shown].checked;
    elements[stored].dispatchEvent(new Event("change", { bubbles: true }));
    renderExecutionScopeNotes();
  });
}
for (const id of ["match-first-to", "match-first-to-count"]) {
  elements[id].addEventListener("change", () => {
    const shown = elements["match-first-to-count"], stored = elements["match-count"], count = Number(shown.value);
    // A number that is none of 2 to 100 gives way to the last one that was: 1 would be stored as "off".
    if (!Number.isInteger(count) || count < 2 || count > 100) shown.value = Number(stored.value) > 1 ? stored.value : "3";
    stored.value = elements["match-first-to"].checked ? shown.value : "1";
    elements["match-count"].dispatchEvent(new Event("change", { bubbles: true }));
    syncFirstToControl();
    renderExecutionScopeNotes();
  });
}
elements["match-stall-lock"].addEventListener("change", () => {
  syncStallLockControl();
  renderExecutionScopeNotes();
});
elements["match-handicap-garbage"].addEventListener("change", () => {
  renderExecutionScopeNotes();
  renderBotSettingsSummary("left");
  renderMatchSaveButton();
});
/* A turn match runs on either execution path, so the switch only has to keep
   the controls it does rule out — the pace budget and the `.ttrm` export — in
   step with itself. */
elements["match-turn-match"].addEventListener("change", () => {
  syncTurnMatchControl();
  syncStallLockControl();
  syncHumanMatchControls();
  renderBotSettingsSummary("left");
  renderMatchSaveButton();
  if (lastMatchView === null) renderIdleMatchFields();
  savePreferences();
});
/* The disclosure owns the path and pacing summary. The 1P rule controls live in
   the human dialog, whose picker summary needs the same immediate refresh. */
elements["match-settings"].addEventListener("input", () => renderExecutionScopeNotes());
elements["match-network-delay"].addEventListener("change", () => syncHumanMatchControls());
elements["human-match-rules"].addEventListener("input", syncHumanMatchRuleSummary);
elements["human-match-rules"].addEventListener("change", syncHumanMatchRuleSummary);
elements["match-fair-comparison"].addEventListener("change", syncFairComparisonControls);
/* The two execution paths are one stored switch, the hidden checkbox; the
   pull-down only shows and sets it. */
elements["match-path"].addEventListener("change", () => {
  const toggle = elements["match-ttrm-compatible"];
  const inputMode = elements["match-path"].value === "ttrm";
  if (toggle.checked === inputMode) return;
  toggle.checked = inputMode;
  toggle.dispatchEvent(new Event("change", { bubbles: true }));
});
/* MATCH SETTINGS opens over the boards, so a press anywhere else, moving the
   focus out of it, or Escape closes it. Escape stops here: it is also the
   default 1P restart key. The sheet itself can take the focus (tabindex): a
   press on a text in it would otherwise give it to the mode panel around it. */
for (const type of ["pointerdown", "focusin"]) document.addEventListener(type, closeMatchSettingsOutside);
window.addEventListener("keydown", closeMatchSettingsOnEscape, { capture: true });
elements["match-ttrm-compatible"].addEventListener("change", () => {
  leaveInputOnlyBots();
  renderMatchPath();
  clampInputQueueDepths();
  syncTurnMatchControl();
  syncStallLockControl();
  syncHumanMatchControls();
  syncFairComparisonControls();
  renderMatchSaveButton();
  if (lastMatchView === null) renderIdleMatchFields();
  // The generic toggle listener has already saved the checkbox. Save once more
  // so queue caps applied here are persisted in the same user action.
  savePreferences();
});
for (const side of BOT_SIDES) {
  elements[`${side}-bot`].addEventListener("change", () => {
    rememberOrdinaryMatchBot(side);
    leftBotsNote = "";
    renderExperimentNote();
    renderBotSettingsSummary(side);
    syncHumanMatchControls();
    syncFairComparisonControls();
    applyMultithreadIsolation(side);
    renderMatchKeyLine();
    renderMatchRunButton();
  });
  elements[`${side}-bot-settings`].addEventListener("click", () => openBotSettings(side));
}
elements["bot-settings-form"].addEventListener("submit", saveBotSettings);
elements["bot-settings-dialog"].addEventListener("close", restoreHumanRules);
for (const tab of HUMAN_SETTINGS_TABS) {
  elements[`human-tab-${tab.name}`].addEventListener("click", () => selectHumanSettingsTab(tab.name));
  elements[`human-tab-${tab.name}`].addEventListener("keydown", handleHumanSettingsTabKeydown);
}
elements["sound-preset"].addEventListener("change", async () => {
  syncSoundControls();
  const chosen = sound.preset;
  const ready = sound.unlock();
  // A focused list would keep the 1P keys out of the game (isKeyboardEditingTarget).
  elements["sound-preset"].blur();
  await ready;
  if (sound.preset === chosen) sound.play("confirm");
});
function syncSoundControls() {
  sound.setPreset(elements["sound-preset"].value);
  sound.setVolume(Number(elements["sound-volume"].value) / 100);
}

function playHumanSound(key) {
  sound.play(key, { side: selectedHumanSide() });
}
elements["sound-volume"].addEventListener("input", syncSoundControls);
elements["sound-volume"].addEventListener("change", () => {
  sound.play("select");
  elements["sound-volume"].blur();
});
/* A browser starts audio only from a user gesture; a page reloaded with SOUND ON
   resumes it on the first press. */
window.addEventListener("pointerdown", () => sound.unlock(), { capture: true });
window.addEventListener("keydown", () => sound.unlock(), { capture: true });
window.addEventListener("keydown", handleHumanKeyDown);
window.addEventListener("keyup", handleHumanKeyUp);
/* A key released while the page is in the background never reports its keyup,
   so every hold is dropped rather than repeating forever. Input taps are also
   discarded: a queued event must never be replayed after the user's focus or
   the local clock has moved on. */
window.addEventListener("blur", () => {
  pieceRepeat.endAll();
  countdownHeldActions.clear();
  clearInputEvents({ releaseHeld: true });
  requestInputPump(0);
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) flushMatchPaint();
});
syncMaxTurnsControl();
syncRandomSeedControl();
if (Number(elements["match-count"].value) > 1) {
  elements["match-first-to"].checked = true;
  elements["match-first-to-count"].value = elements["match-count"].value;
}
syncFirstToControl();
syncTurnMatchControl();
syncStallLockControl();
syncHumanMatchControls();
syncFairComparisonControls();
/* The export buttons ship disabled in the markup, so their reason has to be
   filled in once before the first match rather than only on the next render. */
renderMatchPath();
renderMatchKeyLine();
renderMatchSaveButton();
renderMatchRunButton();
renderIdleMatchFields();
for (const side of BOT_SIDES) renderBotSettingsSummary(side);
renderAnalysisEngineIdentity();
// The first search waits for the bot list, which may switch the analysis bot
// away from one this host cannot run.
loadBotCapabilities().then(() => {
  for (const side of BOT_SIDES) rememberOrdinaryMatchBot(side);
  if (analysisStale && !analyzing) scheduleAnalysis();
});
requestAnimationFrame(renderRealtimeMatchClock);
elements["think-ms"].addEventListener("input", () => {
  elements["think-value"].textContent = elements["think-ms"].value;
  renderAnalysisSettingsSummary();
});

/* Preferences are a convenience, never a requirement: a browser that refuses
   storage (private mode, quota) or a document written by another build simply
   leaves the page on its markup defaults. */
function loadPreferences() {
  try {
    const stored = localStorage.getItem(PREFERENCES_STORAGE_KEY);
    return stored === null
      ? emptyPreferences()
      : sanitizePreferences(JSON.parse(stored), normalizeBotParameters, sanitizeHumanControls);
  } catch {
    return emptyPreferences();
  }
}

function savePreferences() {
  try {
    localStorage.setItem(PREFERENCES_STORAGE_KEY, JSON.stringify({
      mode,
      controls: Object.fromEntries(CONTROL_PREFERENCE_IDS.map((id) =>
        [id, id !== "analysis-bot" ? (analysisOnlyBot(elements[id].value) ? ordinaryMatchBots[id] : elements[id].value)
          : normalAnalysisBot ?? (analysisOnlyBot(elements[id].value) ? ordinaryAnalysisBot : elements[id].value)])),
      // NO GRAVITY and NETWORK DELAY are stored only while ON, so a document without them reads as before.
      toggles: Object.fromEntries(TOGGLE_PREFERENCE_IDS.filter((id) => (id !== "match-no-gravity" && id !== "match-network-delay") || elements[id].checked).map((id) => [id, elements[id].open ?? elements[id].checked])),
      botParameters,
      humanControls,
      botDefaultsRevision: BOT_DEFAULTS_REVISION,
      experimentalDefaultsRevision: EXPERIMENTAL_DEFAULTS_REVISION,
    }));
  } catch {
    // Nothing to recover: the session keeps running with unsaved settings.
  }
}

function applyStoredPreferences() {
  for (const id of CONTROL_PREFERENCE_IDS) applyStoredControl(id, preferences.controls[id]);
  for (const id of TOGGLE_PREFERENCE_IDS) {
    if (id in preferences.toggles) {
      const property = elements[id] instanceof HTMLDetailsElement ? "open" : "checked";
      elements[id][property] = preferences.toggles[id];
    }
  }
  for (const side of BOT_SIDES) {
    for (const [botType, values] of Object.entries(preferences.botParameters[side])) {
      if (botType in botParameters[side]) botParameters[side][botType] = { ...values };
    }
  }
  if (clampInputQueueDepths()) savePreferences();
  elements["think-value"].textContent = elements["think-ms"].value;
}

/* Input execution exposes current + up to 19 NEXT pieces (the Triangle
   queue as it stands). Persist the cap for
   every admitted bot on both sides so switching bots while input mode remains
   enabled cannot restore an invalid queue depth. */
function clampInputQueueDepths() {
  if (!inputModeSelected()) return false;
  let changed = false;
  for (const side of BOT_SIDES) for (const botType of Object.keys(INPUT_BOT_PROFILES)) {
    const values = botParameters[side][botType];
    if (values?.queueDepth === undefined || (values.queueDepth >= INPUT_QUEUE_DEPTH_MINIMUM && values.queueDepth <= INPUT_QUEUE_DEPTH_MAXIMUM)) continue;
    botParameters[side][botType] = { ...values, queueDepth: Math.min(INPUT_QUEUE_DEPTH_MAXIMUM, Math.max(INPUT_QUEUE_DEPTH_MINIMUM, values.queueDepth)) };
    changed = true;
  }
  return changed;
}

/* A stored value only wins when this build still offers it, so a removed bot or
   a narrowed numeric range leaves the control on its markup default instead of
   blanking it or restoring a value the match API would reject. */
function applyStoredControl(id, value) {
  if (value === undefined) return;
  const element = elements[id];
  if (element.tagName === "SELECT") {
    if (![...element.options].some((option) => option.value === value)) return;
  } else {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < Number(element.min) || numeric > Number(element.max)) return;
  }
  element.value = value;
}

async function loadBotCapabilities() {
  let capabilities;
  try {
    const response = await fetch("/api/bots");
    capabilities = await response.json();
    if (!response.ok || !Array.isArray(capabilities.bots)) throw new Error("bot capability response is invalid");
  } catch (error) {
    capabilities = {
      bots: [{
        id: "bot-list",
        label: "Bot list",
        available: false,
        reason: error instanceof Error ? error.message : String(error),
      }],
    };
  }
  b2bCharging = capabilities.ruleset?.b2bCharging ?? false;
  if (capabilities.runtime?.mode === "static-wasm") {
    elements["think-ms"].disabled = false;
    elements["think-ms"].title = "ブラウザ版の探索時間は、端末やブラウザの状態によって結果が変わります";
  }
  const byId = new Map(capabilities.bots.map((bot) => {
    const fallback = BOT_PARAMETER_DEFINITIONS[bot.id];
    return [bot.id, {
      ...fallback,
      ...bot,
      parameters: bot.parameters ?? fallback?.parameters ?? [],
    }];
  }));
  botCapabilities = byId;
  if (!analysisOnlyBot(elements["analysis-bot"].value)) ordinaryAnalysisBot = elements["analysis-bot"].value;
  renderAnalysisOnlyOptions(capabilities.bots.filter((bot) => bot.analysisOnly === true), capabilities.runtime?.mode === "static-wasm" ? "実験" : "実験（この host だけ）");
  for (const selectId of ["analysis-bot", "left-bot", "right-bot"]) {
    const select = elements[selectId];
    for (const option of select.options) {
      const bot = byId.get(option.value);
      if (!bot) {
        option.disabled = true;
        option.dataset.unavailable = "true";
        option.dataset.reason = "この実行環境では利用できません";
        option.title = option.dataset.reason;
        continue;
      }
      /* Whether the build has the bot at all is kept on the option, because the
         execution path also greys options and the two reasons must not
         overwrite each other. */
      option.dataset.unavailable = String(bot.available === false);
      option.dataset.reason = bot.reason ?? "";
      /* INPUT can run a bot through a different executable than final
         placement, so a host may report its availability separately. */
      if (typeof bot.inputAvailable === "boolean") {
        option.dataset.inputUnavailable = String(!bot.inputAvailable);
        option.dataset.inputReason = bot.inputReason ?? "";
      }
      option.disabled = bot.available === false;
      option.textContent = bot.available === false && bot.inputAvailable !== true ? `${bot.label} · unavailable` : bot.label;
      if (selectId !== "analysis-bot" && bot.available !== false) option.label = shortBotLabel(bot.label);
      option.title = bot.reason ?? "";
    }
  }
  syncInputBotOptions();
  for (const selectId of ["analysis-bot", "left-bot", "right-bot"]) {
    const select = elements[selectId];
    if (select.selectedOptions[0]?.disabled) {
      // 1P leads the menu for discoverability, but a missing bot still falls back to a bot.
      const available = [...select.options].filter((option) => !option.disabled && !analysisOnlyBot(option.value));
      select.value = (available.find((option) => option.value !== "human") ?? available[0])?.value ?? "";
    }
  }
  if (!analysisOnlyBot(elements["analysis-bot"].value)) ordinaryAnalysisBot = elements["analysis-bot"].value;
  const unavailable = [...byId.values()].filter((bot) => bot.available === false && bot.inputAvailable !== true && bot.analysisOnly !== true);
  if (unavailable.length > 0) {
    elements["match-bot-note"].hidden = false;
    elements["match-bot-note"].textContent = `いま使えない bot: ${unavailable.map((bot) => `${bot.label}（${bot.reason}）`).join("、")}`;
  }
  renderAnalysisEngineIdentity();
  renderExperimentNote();
  for (const side of BOT_SIDES) renderBotSettingsSummary(side);
  // A saved MULTITHREAD bot on a page that is not isolated is turned OFF.
  for (const side of BOT_SIDES) applyMultithreadIsolation(side);
  window.addEventListener(MULTITHREAD_UNAVAILABLE_EVENT, turnOffUnavailableMultithread);
  // What an analysis-only bot downloads before its first answer is said where that answer will be described.
  window.addEventListener(NN_ANALYSIS_STATUS_EVENT, ({ detail }) => {
    if (analyzing && analysisOnlyBot(elements["analysis-bot"].value)) setCandidateStatus(detail.text ?? "—");
  });
  // A match waits for the same download before it starts.
  window.addEventListener(NN_MATCH_STATUS_EVENT, ({ detail }) => {
    if (matchStarting && detail.text !== null) elements["match-status"].textContent = detail.text;
  });
}

function openBotSettings(side) {
  if (inputHumanActive()) {
    clearInputEvents({ releaseHeld: true });
    requestInputPump(0);
  }
  const botType = elements[`${side}-bot`].value;
  const capability = botCapabilities.get(botType) ?? BOT_PARAMETER_DEFINITIONS[botType];
  const values = botParameters[side][botType];
  settingsSide = side;
  elements["bot-settings-side"].textContent = `${sideName(side)} 設定`;
  elements["bot-settings-title"].textContent = capability.label ?? botType;
  const fairNote = fairComparisonEnabled() && botType.startsWith("cc2-")
    ? "\nいまは公平比較が ON のため、対局中は SELECTION 512・1 PPS に揃えられます。ここでの設定は上書きされず、OFF に戻すと元に戻ります。"
    : "";
  elements["bot-settings-description"].textContent = botType === "human" ? capability.description ?? "" : fairNote.trim();
  setBotSettingsValidation("");
  // A dialog closed with Escape keeps the last answer, which must not read as SAVE.
  elements["bot-settings-dialog"].returnValue = "";
  elements["bot-settings-save-note"].textContent = botType === "human" ? "3つのタブをまとめて保存します" : "";
  if (botType === "human") {
    elements["bot-settings-fields"].hidden = true;
    elements["human-settings-fields"].hidden = false;
    elements["human-handling-fields"].replaceChildren(...humanHandlingRows());
    elements["human-key-fields"].replaceChildren(...humanKeyRows());
    humanRulesAtOpen = HUMAN_RULE_CONTROLS.map((id) =>
      ({ id, value: elements[id].value, checked: elements[id].checked }));
    selectHumanSettingsTab(HUMAN_SETTINGS_TABS[0].name);
    elements["bot-settings-dialog"].showModal();
    return;
  }
  elements["bot-settings-fields"].hidden = false;
  elements["human-settings-fields"].hidden = true;
  elements["bot-settings-fields"].replaceChildren(...botSettingsFields(capability, values));
  elements["bot-settings-fields"].scrollTop = 0;
  syncBotSettingsForm(capability);
  elements["bot-settings-dialog"].showModal();
}

function selectHumanSettingsTab(name) {
  for (const tab of HUMAN_SETTINGS_TABS) {
    const selected = tab.name === name;
    elements[`human-tab-${tab.name}`].setAttribute("aria-selected", String(selected));
    elements[`human-tab-${tab.name}`].tabIndex = selected ? 0 : -1;
    elements[tab.panel].hidden = !selected;
  }
}

function handleHumanSettingsTabKeydown(event) {
  const names = HUMAN_SETTINGS_TABS.map((tab) => tab.name);
  const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
  if (step === undefined) return;
  event.preventDefault();
  const at = names.findIndex((name) => elements[`human-tab-${name}`] === event.currentTarget);
  const next = names[(at + step + names.length) % names.length];
  selectHumanSettingsTab(next);
  elements[`human-tab-${next}`].focus();
}

/* The rule controls act on the page as they are changed, so its notes and the
   save button follow them while the dialog is open. Closing it any way but SAVE
   therefore puts the values back. During a match the controls are disabled and
   nothing can have changed. */
function restoreHumanRules() {
  const before = humanRulesAtOpen;
  humanRulesAtOpen = null;
  if (before === null || elements["bot-settings-dialog"].returnValue === "save") return;
  const changed = before.filter(({ id, value, checked }) =>
    elements[id].value !== value || elements[id].checked !== checked);
  if (changed.length === 0) return;
  for (const { id, value, checked } of changed) {
    elements[id].value = value;
    elements[id].checked = checked;
  }
  syncTurnMatchControl();
  syncStallLockControl();
  syncHumanMatchControls();
  syncHumanMatchRuleSummary();
  renderMatchSaveButton();
  if (lastMatchView === null) renderIdleMatchFields();
  savePreferences();
}

/* Whether a bot parameter or a 1P handling field works on the selected
   execution path (`inputOnly` in its definition). One that does not is left out
   of the dialog and of the summaries, and keeps its stored value. */
function settingShown(setting) {
  return setting.inputOnly !== true || inputModeSelected();
}

/* The labels of the settings in `keys` that are ON but not shown: they still
   travel with the match, so the setting they hold back has to say so. */
function hiddenSettingsOn(keys, capability, values) {
  return capability.parameters.filter((parameter) =>
    keys?.includes(parameter.key) === true && !settingShown(parameter) && values[parameter.key] === true)
    .map((parameter) => parameter.label);
}

/* What such settings do to a shown one, or null. */
function hiddenSettingLock(parameter, capability, values) {
  const excluded = hiddenSettingsOn(parameter.excludes, capability, values);
  const stopping = hiddenSettingsOn(parameter.yieldsTo, capability, values);
  if (excluded.length + stopping.length === 0) return null;
  const names = (excluded.length > 0 ? excluded : stopping).join("・");
  return {
    disabled: excluded.length > 0,
    text: `実時間 .ttrm 用の ${names} が ON の間は${excluded.length > 0 ? "、同時に ON にできません" : "働きません"}。OFF にするには、実行方式を実時間 .ttrm に変えてからこの設定を開きます。`,
  };
}

/* A flat list of rows hid the two relationships that decide what the dialog
   actually does: which toggle owns which limit, and which rows are live right
   now. Each toggle therefore becomes a card holding its own limit, and every
   reason a control is locked is written next to it instead of into a `title`
   tooltip that never shows on touch and barely registers against this palette. */
function botSettingsFields(capability, values) {
  const dependents = new Map();
  const shown = capability.parameters.filter(settingShown);
  for (const parameter of shown) {
    if (parameter.controlledBy === undefined) continue;
    dependents.set(parameter.controlledBy, [...dependents.get(parameter.controlledBy) ?? [], parameter]);
  }
  const nodes = [];
  if (capability.description) nodes.push(settingsDetails("Bot の説明", capability.description));
  const sections = new Map();
  for (const [groupId, parameters] of groupBotParameters(shown)) {
    const group = BOT_PARAMETER_GROUPS[groupId];
    const groupNodes = [];
    if (group !== undefined) groupNodes.push(botSettingsHeading(group.label));
    if (groupId === "budget") groupNodes.push(searchBudgetSummaryElement());
    for (const parameter of parameters) {
      const children = dependents.get(parameter.key) ?? [];
      groupNodes.push(children.length === 0
        ? botParameterRow(parameter, values, { lock: hiddenSettingLock(parameter, capability, values) })
        : botParameterCard(parameter, children, values));
    }
    const note = capability.groupNotes?.[groupId] ?? group?.note;
    if (note !== undefined) groupNodes.push(botSettingsNote(note));
    const sectionId = group?.section;
    if (sectionId === undefined || BOT_PARAMETER_SECTIONS[sectionId] === undefined) {
      nodes.push(...groupNodes);
      continue;
    }
    if (!sections.has(sectionId)) {
      const section = botSettingsSection(sectionId);
      sections.set(sectionId, section);
      nodes.push(section);
    }
    sections.get(sectionId).append(...groupNodes);
  }
  for (const section of sections.values()) syncBotSettingsSection(section);
  return nodes;
}

/* Groups come out in the order BOT_PARAMETER_GROUPS lists them, and a group
   it does not name after those, in the order the schema declares it; the
   parameters inside a group keep their declared order. A bot whose parameters
   carry no group at all collapses to one unlabelled group and renders exactly
   as it did before. */
function groupBotParameters(parameters) {
  const groups = new Map();
  for (const parameter of parameters) {
    if (parameter.controlledBy !== undefined) continue;
    groups.set(parameter.group, [...groups.get(parameter.group) ?? [], parameter]);
  }
  const order = Object.keys(BOT_PARAMETER_GROUPS);
  const rank = (groupId) => (order.includes(groupId) ? order.indexOf(groupId) : order.length);
  return new Map([...groups].sort(([a], [b]) => rank(a) - rank(b)));
}

/* A collapsible block of groups. Its summary counts the toggles that are ON,
   and it opens by itself when one is, so a setting in use is never hidden. */
function botSettingsSection(sectionId) {
  const definition = BOT_PARAMETER_SECTIONS[sectionId];
  const section = document.createElement("details");
  section.className = "bot-parameter-section";
  section.id = `bot-parameter-section-${sectionId}`;
  const summary = document.createElement("summary");
  const label = document.createElement("span");
  label.className = "deck-label";
  label.textContent = definition.label;
  const count = document.createElement("span");
  count.className = "bot-parameter-section-count";
  summary.append(label, count);
  section.append(summary);
  if (definition.note !== undefined) section.append(botSettingsNote(definition.note));
  return section;
}

function syncBotSettingsSection(section, { open = true } = {}) {
  const toggles = [...section.querySelectorAll('input[type="checkbox"]')];
  const on = toggles.filter((toggle) => toggle.checked).length;
  section.querySelector(".bot-parameter-section-count").textContent = on === 0 ? `${toggles.length} 件 · すべて OFF` : `${on} / ${toggles.length} ON`;
  if (open && on > 0) section.open = true;
}

function botParameterCard(parameter, dependents, values) {
  const card = document.createElement("div");
  card.className = "bot-parameter-card";
  card.id = `bot-parameter-card-${parameter.key}`;
  card.append(botParameterRow(parameter, values, { describe: false, state: false }));
  for (const dependent of dependents) card.append(botParameterRow(dependent, values, { nested: true }));
  // Both of the toggle's own footnotes sit under the pair rather than inside its
  // row: in the old layout the description pushed a limit further from its own
  // toggle than from the next unrelated setting, and a lock note put there would
  // do the same thing again.
  if (parameter.description) card.append(botParameterDescription(parameter));
  card.append(botParameterStateElement(parameter, values));
  return card;
}

function botParameterRow(parameter, values, { nested = false, describe = true, state = true, lock = null } = {}) {
  const row = document.createElement("div");
  row.className = "bot-parameter";
  row.dataset.control = parameter.type;
  if (nested) row.dataset.nested = "true";
  const label = document.createElement("label");
  const input = parameter.type === "enum" ? document.createElement("select") : document.createElement("input");
  const control = document.createElement("div");
  control.className = "bot-parameter-control";
  input.id = `bot-parameter-${parameter.key}`;
  input.name = parameter.key;
  label.htmlFor = input.id;
  // Inside a card the toggle above already says SELECTION or THINK TIME, so the
  // limit only has to say that it is the limit.
  label.textContent = nested ? parameter.shortLabel ?? parameter.label : parameter.label;
  if (parameter.type === "enum") {
    for (const option of parameter.options ?? []) {
      const choice = document.createElement("option");
      choice.value = option.value;
      choice.textContent = option.label;
      input.append(choice);
    }
    input.value = values[parameter.key] ?? parameter.defaultValue;
  } else if (parameter.type === "boolean") {
    input.type = "checkbox";
    input.checked = values[parameter.key];
  } else {
    input.type = "number";
    input.min = parameter.minimum;
    input.max = parameter.maximum;
    if (parameter.key === "queueDepth" && inputModeSelected()) {
      input.min = Math.max(INPUT_QUEUE_DEPTH_MINIMUM, parameter.minimum);
      input.max = Math.min(INPUT_QUEUE_DEPTH_MAXIMUM, parameter.maximum);
    }
    input.step = parameter.step;
    input.value = values[parameter.key] ?? parameter.defaultValue;
  }
  if (parameter.key === "pps" && ppsIsOverridden()) {
    input.value = effectivePps(values);
    input.disabled = true;
  }
  if (parameter.disabled === true || lock?.disabled === true) input.disabled = true;
  control.append(input);
  if (parameter.suffix) {
    const suffix = document.createElement("span");
    suffix.textContent = parameter.suffix;
    control.append(suffix);
  }
  row.append(label, control);
  if (describe && parameter.description) row.append(botParameterDescription(parameter));
  if (state) row.append(botParameterStateElement(parameter, values, lock));
  return row;
}

function botParameterStateElement(parameter, values, lock = null) {
  const state = document.createElement("small");
  state.className = "bot-parameter-state";
  state.id = `bot-parameter-state-${parameter.key}`;
  state.textContent = botParameterStateText(parameter, values) || (lock?.text ?? "");
  return state;
}

function botParameterStateText(parameter, values) {
  if (parameter.disabled === true) return parameter.disabledReason ?? "この実行環境では利用できません。";
  if (parameter.key === "pps" && ppsIsOverridden()) {
    return "公平比較が両方の bot を 1 PPS に固定しています。";
  }
  return "";
}

const parameterSummaries = {
  ppsBandAutoEnabled: "対局の種類と PPS LIMIT に合わせて探索方式を選びます。",
  multithreadEnabled: "4 スレッドで並列探索します。静的 Web 版では対応環境が必要です。",
  perMoveBudgetEnabled: "候補手の評価差に応じて、1手ごとの探索数を調整します。",
  realSpawnEnabled: "実際の出現位置からミノを動かして探索します。",
  rgEnabled: "大きなせり上がりを想定し、盤面を低く保てる手を選び直します。",
  rgCbEnabled: "受けに強い手（RG）と、反撃の火力を伸ばせる手（CB）に選び直します。",
  freshIncomingEnabled: "置き始める前にガベージの予告量が変わると、手を選び直します。",
  lowPpsBoostEnabled: "3 PPS 以下で探索数の上限を最低 4,096 に引き上げます。",
  crisisPaceEnabled: "3 PPS 以下で、危険な局面に備えて置くタイミングを調整します。",
};

function botParameterDescription(parameter) {
  const description = document.createElement("div");
  description.className = "bot-parameter-description";
  const brief = parameterSummaries[parameter.key];
  if (!brief) {
    description.textContent = parameter.description;
    return description;
  }
  description.textContent = `${brief} 既定 ${parameter.defaultValue ? "ON" : "OFF"}`;
  description.append(settingsDetails("詳細", parameter.description));
  return description;
}

function settingsDetails(label, text) {
  const details = document.createElement("details");
  details.className = "settings-details";
  const summary = document.createElement("summary");
  summary.textContent = label;
  details.append(summary, text);
  return details;
}

function botSettingsHeading(text) {
  const heading = document.createElement("p");
  heading.className = "deck-label";
  heading.textContent = text;
  return heading;
}

function botSettingsNote(text) {
  const note = document.createElement("p");
  note.className = "bot-parameter-note";
  note.textContent = text;
  return note;
}

function searchBudgetSummaryElement() {
  const summary = document.createElement("p");
  summary.className = "bot-parameter-summary";
  summary.id = "bot-search-budget-summary";
  return summary;
}

function setBotParameterState(key, text) {
  const state = document.getElementById(`bot-parameter-state-${key}`);
  if (state !== null) state.textContent = text;
}

function syncBotSettingsForm(capability) {
  const form = elements["bot-settings-form"];
  const selection = form.elements.namedItem("selectionEnabled");
  const thinkTime = form.elements.namedItem("thinkTimeEnabled");
  const sync = () => {
    for (const parameter of capability.parameters) {
      if (!parameter.controlledBy) continue;
      const input = form.elements.namedItem(parameter.key);
      const controller = form.elements.namedItem(parameter.controlledBy);
      if (!(input instanceof HTMLInputElement) || !(controller instanceof HTMLInputElement)) continue;
      const fairPpsOverride = parameter.key === "pps" && fairComparisonEnabled();
      input.disabled = parameter.disabled === true || !controller.checked || fairPpsOverride;
      if (fairPpsOverride) input.value = 1;
      setBotParameterState(parameter.key, controlledLimitStateText(parameter, fairPpsOverride));
    }
    if (selection instanceof HTMLInputElement && thinkTime instanceof HTMLInputElement) {
      const validation = selection.checked || thinkTime.checked ? "" : SEARCH_BUDGET_VALIDATION_NOTE;
      setBotSettingsValidation(validation);
      renderSearchBudgetSummary(form, selection, thinkTime);
    } else if (form.elements.namedItem("visits") !== null) renderSearchBudgetSummary(form, null, thinkTime);
  };
  for (const parameter of capability.parameters) {
    if (parameter.type !== "boolean") continue;
    form.elements.namedItem(parameter.key)?.addEventListener("change", sync);
  }
  // RG (EXPERIMENTAL) and RG-CB (EXPERIMENTAL) are mutually exclusive on the same side.
  const rgToggle = form.elements.namedItem("rgEnabled");
  const rgCbToggle = form.elements.namedItem("rgCbEnabled");
  if (rgToggle instanceof HTMLInputElement && rgCbToggle instanceof HTMLInputElement) {
    rgToggle.addEventListener("change", () => { if (rgToggle.checked) rgCbToggle.checked = false; });
    rgCbToggle.addEventListener("change", () => { if (rgCbToggle.checked) rgToggle.checked = false; });
  }
  // PER-MOVE BUDGET (EXPERIMENTAL) runs on a selection budget only: it and THINK TIME exclude each other, and turning
  // it on keeps SELECTION on so the search still has a limit.
  const perMoveBudget = form.elements.namedItem("perMoveBudgetEnabled");
  if (perMoveBudget instanceof HTMLInputElement && selection instanceof HTMLInputElement && thinkTime instanceof HTMLInputElement) {
    perMoveBudget.addEventListener("change", () => {
      if (!perMoveBudget.checked) return;
      thinkTime.checked = false;
      selection.checked = true;
      sync();
    });
    thinkTime.addEventListener("change", () => { if (thinkTime.checked) { perMoveBudget.checked = false; sync(); } });
  }
  // The section counts follow every toggle, including the ones an exclusion turned off.
  form.addEventListener("change", () => {
    for (const section of form.querySelectorAll(".bot-parameter-section")) syncBotSettingsSection(section, { open: false });
  });
  sync();
}

/* A limit whose own toggle is off says nothing: the greyed-out field is already
   the explanation, and a line that appears and disappears with every toggle
   moves the rest of the card under the pointer. Only a lock the card cannot
   show by itself is spelled out. */
function controlledLimitStateText(parameter, fairPpsOverride) {
  if (parameter.disabled === true) return parameter.disabledReason ?? "この実行環境では利用できません。";
  if (fairPpsOverride) return "公平比較が両方の bot を 1 PPS に固定しています。";
  return "";
}

function setBotSettingsValidation(message) {
  const output = elements["bot-settings-validation"];
  output.textContent = message;
  output.hidden = message === "";
  const save = elements["bot-settings-save"];
  save.classList.toggle("is-invalid", message !== "");
  save.setAttribute("aria-disabled", String(message !== ""));
}

function renderSearchBudgetSummary(form, selection, thinkTime) {
  const summary = document.getElementById("bot-search-budget-summary");
  if (summary === null) return;
  const limits = [];
  // The experimental network bot has VISITS, which are always on, in place of SELECTION.
  if (selection === null) limits.push(`${form.elements.namedItem("visits").value} visits`);
  else if (selection.checked) limits.push(`${form.elements.namedItem("selectionLimit").value} selections`);
  if (thinkTime.checked) limits.push(`${form.elements.namedItem("thinkMs").value} ms`);
  summary.textContent = limits.length > 1
    ? `有効 > ${limits.join(" / ")}（先に到達した方で打ち切り）`
    : `有効 > ${limits[0] ?? "なし"}`;
}

/* The 1P handling settings follow the `input` and `keys` tabs of the reference
   fork: one tab for the handling values, one with a rebindable row per action. */
function humanHandlingRows() {
  return HUMAN_HANDLING_FIELDS.filter(settingShown).map((field) => {
    const row = document.createElement("div");
    row.className = "bot-parameter";
    const label = document.createElement("label");
    const control = document.createElement("div");
    control.className = "bot-parameter-control";
    let input;
    if (field.type === "sdf") {
      input = document.createElement("select");
      for (const value of [...Array.from({ length: SDF_MAX - SDF_MIN + 1 }, (_, index) => String(SDF_MIN + index)), SDF_INFINITE]) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = value === SDF_INFINITE ? "∞" : value;
        input.append(option);
      }
      input.value = String(humanControls.handling[field.key]);
    } else if (field.type === "select") {
      input = document.createElement("select");
      for (const choice of field.choices) {
        const option = document.createElement("option");
        option.value = choice.value;
        option.textContent = choice.label;
        input.append(option);
      }
      input.value = humanControls.handling[field.key];
    } else if (field.type === "boolean") {
      input = document.createElement("input");
      input.type = "checkbox";
      input.checked = humanControls.handling[field.key] === true;
    } else {
      input = document.createElement("input");
      input.type = "number";
      input.min = field.minimum;
      input.max = field.maximum;
      input.step = field.step;
      input.value = humanControls.handling[field.key];
    }
    input.id = `human-handling-${field.key}`;
    input.name = `human-handling-${field.key}`;
    label.htmlFor = input.id;
    label.textContent = field.label;
    control.append(input);
    if (field.suffix) {
      const suffix = document.createElement("span");
      suffix.textContent = field.suffix;
      control.append(suffix);
    }
    row.append(label, control);
    if (field.description) {
      const description = document.createElement("small");
      description.className = "bot-parameter-description";
      description.textContent = field.description;
      row.append(description);
    }
    return row;
  });
}

/* A key row captures `KeyboardEvent.code`, so a binding follows the physical key
   rather than whatever the current keyboard layout prints on it. */
function humanKeyRows() {
  return HUMAN_ACTIONS.map((action) => {
    const row = document.createElement("div");
    row.className = "bot-parameter";
    const label = document.createElement("label");
    const control = document.createElement("div");
    control.className = "bot-parameter-control";
    const input = document.createElement("input");
    input.type = "text";
    input.readOnly = true;
    input.className = "key-binding";
    input.id = `human-key-${action.key}`;
    input.name = input.id;
    input.dataset.code = humanControls.keys[action.key];
    input.value = formatKeyCode(humanControls.keys[action.key]);
    input.addEventListener("keydown", captureKeyBinding);
    label.htmlFor = input.id;
    label.textContent = action.label;
    control.append(input);
    row.append(label, control);
    return row;
  });
}

/* A rebind consumes the key itself: the dialog's own Escape-to-close and the
   space that would activate the focused control must not fire while the field
   is waiting for the key it is about to be bound to. */
function captureKeyBinding(event) {
  event.preventDefault();
  event.stopPropagation();
  if (event.code === "") return;
  event.currentTarget.dataset.code = event.code;
  event.currentTarget.value = formatKeyCode(event.code);
}

/* The dialog's one form holds both the bot panel and the 1P tabs, so whole-form
   validation would let a hidden panel's field block a save. Only the panel being
   saved is checked; `reveal` brings a 1P tab forward first, because a message
   cannot be shown on a hidden field. */
function reportPanelValidity(panelId, reveal = null) {
  for (const control of elements[panelId].querySelectorAll("input, select")) {
    if (!control.checkValidity()) {
      reveal?.();
      control.reportValidity();
      return false;
    }
  }
  return true;
}

function saveHumanSettings() {
  const form = elements["bot-settings-form"];
  for (const { name, panel } of HUMAN_SETTINGS_TABS) {
    if (!reportPanelValidity(panel, () => selectHumanSettingsTab(name))) return false;
  }
  const handling = Object.fromEntries(HUMAN_HANDLING_FIELDS.map((field) => {
    if (!settingShown(field)) return [field.key, humanControls.handling[field.key]];
    const input = form.elements.namedItem(`human-handling-${field.key}`);
    if (field.type === "boolean") return [field.key, input.checked];
    if (field.type === "select") return [field.key, input.value];
    if (field.type === "sdf") {
      return [field.key, input.value === SDF_INFINITE ? SDF_INFINITE : Number(input.value)];
    }
    return [field.key, Number(input.value)];
  }));
  const keys = Object.fromEntries(HUMAN_ACTIONS.map((action) => [
    action.key,
    form.elements.namedItem(`human-key-${action.key}`).dataset.code,
  ]));
  humanControls = sanitizeHumanControls({ handling, keys });
  return true;
}

function saveBotSettings(event) {
  if (event.submitter?.value !== "save" || settingsSide === null) return;
  event.preventDefault();
  const side = settingsSide;
  const botType = elements[`${side}-bot`].value;
  if (botType === "human") {
    if (!saveHumanSettings()) return;
    renderBotSettingsSummary(side);
    renderMatchKeyLine();
    savePreferences();
    elements["bot-settings-dialog"].close("save");
    settingsSide = null;
    return;
  }
  const capability = botCapabilities.get(botType) ?? BOT_PARAMETER_DEFINITIONS[botType];
  const values = botParameters[side][botType];
  const form = elements["bot-settings-form"];
  if (!reportPanelValidity("bot-settings-fields")) return;
  const selection = form.elements.namedItem("selectionEnabled");
  const thinkTime = form.elements.namedItem("thinkTimeEnabled");
  if (selection instanceof HTMLInputElement && thinkTime instanceof HTMLInputElement
      && !selection.checked && !thinkTime.checked) {
    setBotSettingsValidation(SEARCH_BUDGET_VALIDATION_NOTE);
    return;
  }
  const candidate = Object.fromEntries(capability.parameters.map((parameter) => {
    // A setting of the other execution path is not in the form and keeps its value.
    if (!settingShown(parameter)) return [parameter.key, values[parameter.key]];
    const input = form.elements.namedItem(parameter.key);
    if (parameter.key === "pps" && ppsIsOverridden()) return [parameter.key, values[parameter.key]];
    return [parameter.key, parameter.type === "boolean" ? input.checked
      : parameter.type === "enum" ? input.value : Number(input.value)];
  }));
  try {
    botParameters[side][botType] = { ...normalizeBotParameters(botType, candidate) };
  } catch (error) {
    elements["bot-settings-description"].textContent = error instanceof Error ? error.message : String(error);
    return;
  }
  renderBotSettingsSummary(side);
  savePreferences();
  elements["bot-settings-dialog"].close("save");
  settingsSide = null;
  applyMultithreadIsolation(side);
}

/* MULTITHREAD on the static GUI needs a cross-origin isolated page (cc2-gui/isolation.mjs). When the side's bot has
   it ON on a static page that is not isolated, MULTITHREAD is turned OFF and the user is told. */
function applyMultithreadIsolation(side) {
  const botType = elements[`${side}-bot`].value;
  if (botParameters[side]?.[botType]?.multithreadEnabled !== true) return;
  if (multithreadIsolationState() !== "unsupported") return;
  botParameters[side][botType] = { ...normalizeBotParameters(botType, { ...botParameters[side][botType], multithreadEnabled: false }) };
  renderBotSettingsSummary(side);
  savePreferences();
  window.alert("このページはマルチスレッドを使える状態（cross-origin isolated）ではないため、MULTITHREAD を OFF にしました。");
}

/* The threaded WASM failed to load or start on an isolated page (cc2-gui/static-host.mjs): the round keeps running,
   batched on one thread, so MULTITHREAD is turned OFF for the next rounds and the user is told. A running match series
   plays its next games from its own copy of the settings, so that copy is turned OFF too. */
function turnOffUnavailableMultithread() {
  const sides = BOT_SIDES.filter((side) => botParameters[side]?.[elements[`${side}-bot`].value]?.multithreadEnabled === true);
  const config = matchSeries?.config ?? null;
  const seriesSides = config === null ? [] : BOT_SIDES.filter((side) => config[`${side}Parameters`]?.multithreadEnabled === true);
  if (sides.length === 0 && seriesSides.length === 0) return;
  for (const side of sides) {
    const botType = elements[`${side}-bot`].value;
    botParameters[side][botType] = { ...normalizeBotParameters(botType, { ...botParameters[side][botType], multithreadEnabled: false }) };
    renderBotSettingsSummary(side);
  }
  for (const side of seriesSides) {
    config[`${side}Parameters`] = { ...normalizeBotParameters(config[side], { ...config[`${side}Parameters`], multithreadEnabled: false }) };
  }
  savePreferences();
  window.alert("このブラウザではマルチスレッドの WASM を起動できなかったため、MULTITHREAD を OFF にしました。次の対局から OFF で動きます。");
}

function renderBotSettingsSummary(side) {
  const botType = elements[`${side}-bot`].value;
  // A finished match keeps its own names beside its result until the next one.
  if (lastMatchView === null) renderIdleMatchName(side);
  const summary = elements[`${side}-bot-settings-summary`];
  const capability = botCapabilities.get(botType) ?? BOT_PARAMETER_DEFINITIONS[botType];
  elements[`${side}-bot`].title = capability?.label ?? botType;
  const configuredValues = botParameters[side][botType];
  const values = fairComparisonEnabled()
    ? fairComparisonBotParameters(botType, configuredValues)
    : configuredValues;
  if (botType === "human") {
    const handlingSummary = describeHumanControls(humanControls, { irs: inputModeSelected() });
    const rules = [
      ["ターン勝負", humanTurnMatchSummary()],
      ["初期ガベージ", humanHandicapSummary()],
      ["ストール判定", humanStallSummary()],
    ];
    const describe = (items) => [handlingSummary, ...items.map(([name, value]) => `${name} ${value}`)].join(" · ");
    summary.textContent = describe(rules.filter(([, value]) => value !== "OFF" && value !== "—"));
    summary.title = describe(rules);
    return;
  }
  const visible = capability.parameters.filter(settingShown).filter((parameter) => {
    // A default-off opt-in is named only while it is ON: listing every one of
    // them as OFF buried the settings that do apply.
    if (parameter.omitDefault === true && parameter.type === "boolean") return values[parameter.key] === true;
    // Any other value that is left out at its default is named only when it is another one.
    if (parameter.omitDefault === true) return (values[parameter.key] ?? parameter.defaultValue) !== parameter.defaultValue;
    // A limit whose toggle is off does not bound anything, and listing it beside
    // that OFF was the same contradiction the dialog used to show.
    if (parameter.controlledBy === undefined) return true;
    return values[parameter.controlledBy] === true
      || (parameter.key === "pps" && fairComparisonEnabled());
  });
  // Keep the full parameter names on hover. The line beside each board
  // only needs one entry per active limit, even when both budgets apply.
  const compact = [];
  const full = [];
  for (const parameter of visible) {
    const { key, label, type } = parameter;
    if (key === "ppsEnabled" && ppsIsOverridden()) continue;
    const overriddenPps = key === "pps" && ppsIsOverridden();
    const value = overriddenPps ? effectivePps(values) : (values[key] ?? parameter.defaultValue);
    const source = overriddenPps ? "（公平比較）" : "";
    const state = value ? "ON" : "OFF";
    const shown = type === "boolean" ? state
      : type === "enum" ? parameter.options?.find((option) => option.value === value)?.label ?? value
        : `${value}${parameter.suffix ? ` ${parameter.suffix}` : ""}`;
    // A setting of the other path that is ON keeps PPS BAND AUTO from working on this one too.
    const stopping = value === true ? hiddenSettingsOn(parameter.yieldsTo, capability, values) : [];
    const detail = `${label} ${shown}${source}${stopping.length > 0 ? `（${stopping.join("・")} が ON のため停止）` : ""}`;
    full.push(detail);
    switch (key) {
      case "ppsEnabled": break;
      case "pps": compact.push(`${value.toFixed(2)} PPS${source}`); break;
      case "selectionEnabled":
      case "thinkTimeEnabled": break;
      case "selectionLimit": compact.push(`${value.toLocaleString("en-US")} SEL`); break;
      case "thinkMs": compact.push(`${value.toLocaleString("en-US")} ms`); break;
      case "visits": compact.push(`${value.toLocaleString("en-US")} VISITS`); break;
      case "queueDepth": compact.push(`Q${value}`); break;
      case "nextPieces": compact.push(`NEXT ${value}`); break;
      case "ppsBandAutoEnabled": if (!value) compact.push("AUTO OFF"); else if (stopping.length > 0) compact.push("AUTO 停止"); break;
      // The current champion has it ON by default; for Raw CC2 and chouhy it is an opt-in, listed here only while it is ON.
      case "realSpawnEnabled": if (parameter.omitDefault === true) compact.push(label); else if (!value) compact.push("REAL SPAWN OFF"); break;
      default: compact.push(parameter.omitDefault && type === "boolean" ? label : detail);
    }
  }
  summary.title = full.join(" · ");
  summary.textContent = compact.join(" · ");
}

function humanTurnMatchSummary() {
  if (!elements["match-turn-match"].checked) return "OFF";
  return ({ simultaneous: "同時", "human-first": "1P先行", "bot-first": "bot先行" })[elements["match-turn-order"].value];
}

function humanHandicapSummary() {
  return handicapSettings().enabled ? "ON" : "OFF";
}

function humanStallSummary() {
  if (elements["match-turn-match"].checked) return "—";
  if (!elements["match-stall-lock"].checked) return "OFF";
  const penalty = elements["match-stall-lock-penalty"].value === "penalty-line" ? "LINE" : "LOCK";
  return `${elements["match-stall-lock-pps"].value} PPS ${penalty}`;
}

function syncHumanMatchRuleSummary() {
  renderExecutionScopeNotes();
  renderBotSettingsSummary("left");
}

/* One search per position. The bot's decision and its ranked root list come
   back together; the deck holds the decision, and 進む plays whichever row is
   held. Searches run one after another (`analysisQueue`), so a new position
   never shares the host's analysis session with a reply still in flight, and a
   reply that arrives after the board or the bot changed describes a position
   that is no longer on screen, so it is dropped. Off the SINGLE ANALYSIS tab
   nothing is searched: the position is only marked stale and searched when the
   tab opens. */
function scheduleAnalysis() {
  analysisStale = true;
  if (mode !== "analysis" || game.toppedOut) {
    renderAnalysisControls();
    return;
  }
  const generation = analysisGeneration;
  analyzing = true;
  setCandidateStatus("計算中");
  renderAnalysisControls();
  analysisQueue = analysisQueue.then(() => (generation === analysisGeneration ? analyze(generation) : undefined));
}

async function analyze(generation) {
  analysisStale = false;
  const engine = elements["analysis-bot"].value;
  if (analysisOnlyBot(engine) && networkDownloadUnasked() && !await askNetworkDownload()) {
    // Not searched: 自動, 最初の局面へ or opening the tab again asks once more.
    analysisStale = true;
    analyzing = false;
    stopAutoplay();
    emptyCandidateList();
    elements["candidate-title"].textContent = "候補 0手";
    setCandidateStatus("ダウンロードしていないため、解析していません");
    elements["suggestion-detail"].textContent = "解析していません";
    setStatus("idle", "待機中");
    renderAnalysisControls();
    return;
  }
  const chosen = elements["analysis-bot"].selectedOptions[0];
  const count = candidateCount();
  // Every request receives a clone of this one position. Never read the
  // mutable live game again after the first request has started.
  const cc2Snapshot = toCc2State(game);
  const s2Snapshot = toS2GuiState(game);
  const board = game.board;
  const currentPiece = game.queue[0] ?? null;
  setStatus("thinking", "計算中");
  try {
    // Only where the page had to leave an analysis-only bot and no bot of this host can run.
    if (chosen?.disabled === true) throw new Error(chosen.dataset.reason || "この実行環境では利用できません");
    const startedAt = performance.now();
    const [reference, proposal] = await Promise.all([
      requestSimpleAnalysis(s2Snapshot, count),
      requestAnalysisRows(engine, cc2Snapshot, s2Snapshot, count),
    ]);
    if (generation !== analysisGeneration) return;
    const rows = markActualCandidate(proposal.rows);
    candidateElapsedMs = Math.max(1, performance.now() - startedAt);
    candidateReference = reference;
    candidateRows = rows;
    renderCandidateList(elements["candidate-list"], rows, {
      board,
      currentPiece,
      onSelect: selectCandidate,
      onCommit: commitCandidate,
    });
    delete elements["candidate-list"].dataset.stale;
    setCandidateStatus(candidateStatus(rows, count, proposal));
    const search = proposal.search;
    elements["nodes-value"].textContent = Number.isFinite(search?.nodes) ? compact(search.nodes) : "—";
    elements["nps-value"].textContent = Number.isFinite(search?.nps) ? compact(Math.round(search.nps)) : "—";
    analyzing = false;
    elements["candidate-title"].textContent = `候補 ${rows.length}手`;
    setStatus("ready", "計算済み");
    // The deck starts on the move the bot itself plays, which is what THINK
    // used to propose: 進む without touching the list is the bot's own game.
    holdCandidate(rows.findIndex((row) => row.ai?.selected === true && row.verification !== null));
    if (autoplay) {
      if (pendingMove === null) stopAutoplay();
      else setTimeout(() => { if (generation === analysisGeneration && autoplay) advance(); }, 180);
    }
  } catch (error) {
    if (generation !== analysisGeneration) return;
    stopAutoplay();
    analyzing = false;
    emptyCandidateList();
    const message = error instanceof Error ? error.message : String(error);
    // A search without REAL SPAWN brings the piece in around row 20 (from 1; Raw CC2 tries row 21 as well), TETR.IO at row 22, so on
    // a very high stack the bot can be without a move where the player still had one. The analysis plays every bot with REAL
    // SPAWN at its default: ON for the current champion alone.
    const noMove = isNoMoveAnswer(message);
    elements["suggestion-detail"].textContent = !noMove ? message
      : defaultBotParameters(engine).realSpawnEnabled === true
        ? "出現位置から動かして置ける手が見つかりません"
        : `この bot の探索はミノを 20 段目付近から出すため、いまのミノも HOLD で出すミノもそこに出せない局面では、置ける手が見つかりません。TTRM INPUT 以外の対戦では、20 段目より上まで積み上がってこうなると、その bot の負けです${
          BOT_PARAMETER_DEFINITIONS[engine]?.parameters.some(({ key }) => key === "realSpawnEnabled")
            ? "（対戦の設定で REAL SPAWN を ON にすると、実際の出現位置から探します）" : ""}`;
    if (noMove) elements["candidate-title"].textContent = "候補 0手";
    setCandidateStatus(noMove ? "この bot に置ける手はありません" : "計算できませんでした");
    setStatus("error", noMove ? "候補なし" : "エラー");
  } finally {
    if (generation === analysisGeneration) renderAnalysisControls();
  }
}

// What a proposer publishes is its own decision: the deterministic upstream
// ports answer with the single move they play, so the heading reports how many
// came back and this line how they are ordered and what they cost.
function candidateStatus(rows, count, { rootChildValues, search, note = null }) {
  const refused = rows.filter((row) => row.verification === null).length;
  const parts = [];
  if (note !== null) parts.push(note);
  if (rootChildValues !== null) parts.push("CC2 の評価順");
  else if (rows.some((row) => Number.isInteger(row.ai?.cc2Rank))) parts.push("CC2 の順位順");
  if (rows.length < count) parts.push(`この bot が返したのは ${rows.length}手`);
  if (refused > 0) parts.push(`検証できない手 ${refused}`);
  if (Number.isFinite(search?.nodes)) parts.push(`${compact(search.nodes)} nodes`);
  if (analysisOriginIsOnBoard() && !rows.some((row) => row.actual)) parts.push(`実戦の手は上位 ${rows.length}手の外`);
  return parts.join(" · ");
}

/* 進む commits the held row. The position it leaves is kept, so 戻す can put
   it back exactly as it was, clock included. */
function advance() {
  if (analyzing || pendingMove === null || pendingVerification === null || game.toppedOut) return;
  const before = { game: structuredClone(game), elapsedMs: gameMetricElapsedMs };
  try {
    applyS2Transition(game, pendingMove, pendingVerification);
  } catch (error) {
    game = before.game;
    stopAutoplay();
    elements["suggestion-detail"].textContent = error instanceof Error ? error.message : String(error);
    setStatus("error", "盤面が一致しません");
    return;
  }
  analysisHistory.push(before);
  gameMetricElapsedMs = before.elapsedMs + pendingThinkElapsedMs;
  positionChanged();
}

function undo() {
  const previous = analysisHistory.pop();
  if (previous === undefined) return;
  stopAutoplay();
  game = previous.game;
  gameMetricElapsedMs = previous.elapsedMs;
  positionChanged();
}

/* AUTO plays the bot's own choice on every move, whatever row the viewer was
   looking at: it is the bot's game, not a replay of the viewer's picks. */
function toggleAutoplay() {
  if (autoplay) {
    stopAutoplay();
    return;
  }
  if (game.toppedOut) return;
  autoplay = true;
  renderAutoButton();
  // A search in flight advances on its own when it answers.
  if (analyzing) return;
  if (candidateRows.length === 0) {
    scheduleAnalysis();
    return;
  }
  if (holdCandidate(candidateRows.findIndex((row) => row.ai?.selected === true && row.verification !== null))) advance();
  else stopAutoplay();
}

function renderAutoButton() {
  const button = elements["auto-button"];
  button.setAttribute("aria-pressed", String(autoplay));
  button.querySelector(".button-label").textContent = autoplay ? "■ 停止" : "▶▶ 自動";
}

/* SINGLE ANALYSIS takes the same keys as REPLAY: ← → move by one placement and
   Space runs or stops. A control reached with Tab keeps its own Space. */
function handleAnalysisKeyDown(event) {
  if (mode !== "analysis" || event.ctrlKey || event.metaKey || event.altKey) return;
  if (document.querySelector("dialog[open]") !== null) return;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest("input, select, textarea, [contenteditable='true'], [role='tab'], summary")) return;
  if (event.code === "ArrowLeft") {
    event.preventDefault();
    undo();
  } else if (event.code === "ArrowRight") {
    event.preventDefault();
    if (!autoplay) advance();
  } else if (event.code === "Space") {
    if (target?.closest("button")?.matches(":focus-visible")) return;
    event.preventDefault();
    if (!event.repeat) toggleAutoplay();
  }
}

/* Switching modes hides a panel, so whichever loop the leaving mode was running
   is paused first: nothing advances while it is off screen. Both modes keep
   their state, and the pause is the same one the AUTO buttons perform. */
function selectMode(next) {
  if (!GUI_MODES.includes(next) || next === mode) return;
  if (mode === "analysis") stopAutoplay();
  else if (mode === "match") pauseMatchAutoplay();
  mode = next;
  sound.play("select");
  renderMode();
  savePreferences();
  // The replay the position came from may have been closed or replaced meanwhile.
  if (mode === "analysis" && analysisOrigin !== null) renderAnalysisOrigin();
  // A position that changed while the tab was hidden is searched now.
  if (mode === "analysis" && analysisStale && !analyzing) scheduleAnalysis();
}

function renderMode() {
  for (const name of GUI_MODES) {
    const selected = name === mode;
    const tab = elements[`mode-tab-${name}`];
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
    elements[`mode-panel-${name}`].hidden = !selected;
  }
  // Replay playback owns its own clock, so it is told when it leaves the screen.
  setReplayActive(mode === "replay");
}

function handleModeTabKeydown(event) {
  const index = GUI_MODES.indexOf(mode);
  let next = null;
  if (event.key === "ArrowRight") next = GUI_MODES[(index + 1) % GUI_MODES.length];
  else if (event.key === "ArrowLeft") next = GUI_MODES[(index - 1 + GUI_MODES.length) % GUI_MODES.length];
  else if (event.key === "Home") next = GUI_MODES[0];
  else if (event.key === "End") next = GUI_MODES.at(-1);
  if (next === null) return;
  event.preventDefault();
  selectMode(next);
  elements[`mode-tab-${next}`].focus();
}

function stopAutoplay() {
  autoplay = false;
  renderAutoButton();
}

function reset() {
  stopAutoplay();
  analysisHistory = [];
  if (analysisOrigin?.kind === "fumen") {
    gameMetricElapsedMs = 0;
    game = createGameFromFumenPosition(analysisOrigin.position);
  } else if (analysisOrigin !== null) {
    game = createGameFromReplayPosition(analysisOrigin.position);
    gameMetricElapsedMs = analysisOrigin.position.frame * 1000 / 60;
  } else {
    gameMetricElapsedMs = 0;
    game = createGame();
  }
  positionChanged();
}

/* REPLAY's ANALYZE hands over the position its left player faced before the
   turn on screen. The board changes exactly as a RESET would change it, and the
   first one also puts the replay bot in place of the normal scenario's. */
function openReplayPositionInAnalysis({ position, source, opponent = null, document: replay = null }) {
  if (analysisOrigin?.kind !== "replay") {
    // Already set where a fumen was opened after another replay position.
    normalAnalysisBot ??= analysisOnlyBot(elements["analysis-bot"].value) ? ordinaryAnalysisBot : elements["analysis-bot"].value;
    selectAnalysisBot(replayAnalysisBot ?? REPLAY_ANALYSIS_BOT);
    leaveAnalysisOnlyBot();
  } else if (analysisOrigin.document !== replay && analysisOnlyBot(elements["analysis-bot"].value)) {
    // Another replay than the one an analysis-only bot was picked for: the pick does not carry over to it.
    selectAnalysisBot(replayAnalysisBot ?? REPLAY_ANALYSIS_BOT);
    leaveAnalysisOnlyBot();
  }
  // `opponent`: the other player's screen when this turn was decided, for a bot that reads it.
  // `document`: the replay the position is of, by identity.
  analysisOrigin = { kind: "replay", position, source, opponent, document: replay };
  reset();
  selectMode("analysis");
}

/* A page of a fumen takes the board as a RESET would. The bot stays the one that is selected. */
function takeFumenPage({ page, pages, position }) {
  // The cards of a replay position can be marked as the move really played; they do not stay until the new list is there.
  if (analysisOrigin?.kind === "replay") emptyCandidateList();
  analysisOrigin = { kind: "fumen", page, pages, position };
  reset();
}

function closeAnalysisOrigin() {
  analysisOrigin = null;
  if (normalAnalysisBot !== null) selectAnalysisBot(normalAnalysisBot);
  normalAnalysisBot = null;
  leaveAnalysisOnlyBot();
  reset();
  // The button that was just pressed is hidden now.
  elements["advance-button"].focus({ preventScroll: true });
}

// A bot this host cannot run is not selected; the current one then stays.
function selectAnalysisBot(botType) {
  const option = [...elements["analysis-bot"].options].find((entry) => entry.value === botType);
  if (option === undefined || option.disabled) return;
  elements["analysis-bot"].value = botType;
  if (!analysisOnlyBot(botType)) ordinaryAnalysisBot = botType;
  renderAnalysisEngineIdentity();
}

/* Where the page selects the analysis bot by itself and the bot it wanted
   cannot run, an analysis-only bot must not be what stays selected: the first
   ordinary bot this host can run takes its place, or with none the first
   ordinary one, which `analyze` then declines to ask. */
function leaveAnalysisOnlyBot() {
  if (!analysisOnlyBot(elements["analysis-bot"].value)) return;
  const ordinary = [...elements["analysis-bot"].options].filter((option) => !analysisOnlyBot(option.value));
  const next = ordinary.find((option) => !option.disabled) ?? ordinary[0];
  elements["analysis-bot"].value = next?.value ?? "";
  if (next !== undefined) ordinaryAnalysisBot = next.value;
  renderAnalysisEngineIdentity();
}

/* The host's analysis-only bots, in a group of their own at the end of the
   SINGLE ANALYSIS list. The match lists get the ones the host also plays in
   real-time matches (`inputMatch`), in the same group, and no others. */
function renderAnalysisOnlyOptions(bots, label) {
  for (const selectId of ["analysis-bot", "left-bot", "right-bot"]) {
    const select = elements[selectId], inMatch = selectId !== "analysis-bot";
    select.querySelector("optgroup[data-analysis-only]")?.remove();
    const offered = inMatch ? bots.filter((bot) => bot.inputMatch === true) : bots;
    if (offered.length === 0) continue;
    const group = document.createElement("optgroup");
    group.label = label;
    group.dataset.analysisOnly = "true";
    for (const bot of offered) {
      const option = document.createElement("option");
      option.value = bot.id;
      option.textContent = bot.label;
      if (inMatch) {
        option.dataset.inputOnly = "true";
        INPUT_SUPPORTED_TYPES.add(bot.id);
      }
      group.append(option);
    }
    select.append(group);
  }
}

/* Leaving the real-time path with a bot that plays nowhere else: the side goes
   back to its last other bot, and the reason stands where the path is chosen. */
function leaveInputOnlyBots() {
  const left = [];
  for (const side of inputModeSelected() ? [] : BOT_SIDES) {
    const select = elements[`${side}-bot`], bot = botCapabilities.get(select.value);
    if (bot?.inputMatch !== true) continue;
    select.value = ordinaryMatchBots[select.id];
    left.push(`${sideName(side)} を ${shortBotLabel(botLabelFor(select.value))} に戻しました（${bot.label} は実時間 .ttrm の対戦だけで使えます）`);
    renderBotSettingsSummary(side);
  }
  leftBotsNote = left.join("。");
  renderExperimentNote();
  if (left.length > 0) { renderMatchKeyLine(); renderMatchRunButton(); }
}

/* The network bot where it stands on a side: a bot this host plays in real-time matches beside its ordinary ones. */
function networkBotChosen() {
  return BOT_SIDES.some((side) => botCapabilities.get(elements[`${side}-bot`].value)?.inputMatch === true);
}

/* Under the bots and the path: why a side left such a bot, and while one is chosen what it downloads, and how much of its
   thinking the time ended in the match that is over. */
function renderExperimentNote() {
  const lines = [leftBotsNote];
  if (networkBotChosen() && NETWORK_ASSETS !== null) lines.push(matchNotice(NETWORK_ASSETS));
  if (networkBotChosen() && matchSeriesWinner() !== null) lines.push(timeCutNotice(matchSeries.roundRecords));
  const text = lines.filter((line) => line !== "").join("\n");
  elements["match-experiment-note"].hidden = text === "";
  elements["match-experiment-note"].textContent = text;
}

/* Whether the network's download has to be asked about first: on a phone, until the answer was yes once on this page or the
   question was turned off. */
function networkDownloadUnasked() {
  return NETWORK_ASSETS !== null && !networkDownloadAgreed && !elements["nn-download-skip"].checked && isPhone();
}

/* Resolves to whether to download. Only a yes turns the question off: after a no the next start would download unasked. */
function askNetworkDownload() {
  const dialog = elements["nn-download-dialog"], skip = elements["nn-download-skip-choice"];
  elements["nn-download-text"].textContent = downloadQuestion(NETWORK_ASSETS);
  skip.checked = false;
  // A dialog closed with Escape keeps the last answer.
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      const agreed = dialog.returnValue === "download";
      if (agreed) networkDownloadAgreed = true;
      if (agreed && skip.checked) {
        elements["nn-download-skip"].checked = true;
        savePreferences();
      }
      resolve(agreed);
    }, { once: true });
  });
}

function analyzeNeighbour(direction) {
  const neighbours = analyzedNeighbours();
  // A file still loading when this tab opened has replaced the replay since.
  if (neighbours === null) renderAnalysisOrigin();
  else if (neighbours[direction]?.ready === true) analyzeTurn(neighbours[direction].turn);
}

function analysisOriginIsOnBoard() {
  return analysisOrigin?.kind === "replay" && game.pieces === analysisOrigin.position.piecesPlaced;
}

/* The strip above the board: which position is being analysed, and for one from
   a replay the way to its neighbours and back. */
function renderAnalysisOrigin() {
  const open = analysisOrigin?.kind === "replay";
  elements["analysis-strip"].dataset.origin = open ? "replay" : "scenario";
  elements["analysis-origin"].hidden = !open;
  elements["analysis-replay-back"].hidden = !open;
  if (analysisOrigin?.kind === "fumen") {
    const { page, pages, position } = analysisOrigin;
    elements["analysis-origin-title"].textContent = `テト譜 · ${page} / ${pages}ページ${game.pieces > 0 ? `から ${game.pieces}手` : ""}`;
    const detail = position.known > 1 ? `NEXT ${position.known - 1}個のあとは 7-bag` : "NEXT は 7-bag";
    elements["analysis-origin-detail"].textContent = detail;
    elements["analysis-origin-detail"].title = detail;
    elements["reset-detail"].textContent = `${page}ページ`;
    return;
  }
  if (!open) {
    elements["analysis-origin-title"].textContent = `通常の局面 · ${game.pieces + 1}手目の直前`;
    elements["analysis-origin-detail"].textContent = "";
    elements["analysis-origin-detail"].title = "";
    elements["reset-detail"].textContent = "1手目の直前";
    return;
  }
  const { position, source } = analysisOrigin;
  const actual = position.actual;
  const clear = actual.clear === null ? "" : clearLabel(actual.clear.spin, actual.clear.lines, actual.clear.perfectClear);
  const moved = game.pieces - position.piecesPlaced;
  elements["analysis-origin-title"].textContent =
    `${source.playerName ?? "PLAYER"} · ラウンド${source.round} · ${position.turn}手目の直前${moved > 0 ? `から ${moved}手` : ""}`;
  const parts = [
    `実戦の手: ${actual.piece}${actual.fromHold ? " ← HOLD" : ""} · ${clear || "消去なし"} · ${actual.attack} ATK`,
    position.garbage.packets.length > 0
      ? `受信中 ${position.garbage.packets.reduce((sum, packet) => sum + packet.amount, 0)}段`
      : "受信中 0段",
  ];
  if (position.notes.includes("incoming-garbage-not-recorded")) parts.push("ガベージの記録なし");
  if (moved > 0) parts.push("相手の新しい攻撃は届きません");
  parts.push(game.queueSource === "replay-bag" ? "NEXT は試合と同じ 7-bag" : "記録より先の NEXT は自前で生成");
  if (source.optionWarnings > 0) parts.push(`再現できない設定 ${source.optionWarnings}件`);
  const detail = parts.join(" · ");
  elements["analysis-origin-detail"].textContent = detail;
  elements["analysis-origin-detail"].title = detail;
  elements["reset-detail"].textContent = `${position.turn}手目の直前`;
  const neighbours = analyzedNeighbours();
  for (const [id, neighbour, label] of [
    ["analysis-origin-prev", neighbours?.previous ?? null, (turn) => `◀ ${turn}手目`],
    ["analysis-origin-next", neighbours?.next ?? null, (turn) => `${turn}手目 ▶`],
  ]) {
    const button = elements[id];
    button.disabled = neighbour?.ready !== true;
    button.title = neighbour?.reason ?? "";
    button.textContent = neighbour !== null ? label(neighbour.turn)
      : id === "analysis-origin-prev" ? "◀ 前の手" : "次の手 ▶";
  }
  elements["analysis-replay-back"].disabled = neighbours === null;
  elements["analysis-replay-back"].title =
    neighbours === null ? "リプレイは閉じています" : `${position.turn}手目の再生位置へ`;
}

/* A candidate is the move actually played when it puts the same piece on the
   same four cells: both boards count rows from the bottom. */
function markActualCandidate(rows) {
  if (!analysisOriginIsOnBoard()) return rows;
  const { actual } = analysisOrigin.position;
  const key = (cells) => cells.map(([x, y]) => `${x}:${y}`).sort().join("|");
  const target = key(actual.cells);
  return rows.map((row) => ({
    ...row,
    actual: row.move.location.type === actual.piece && key(placementCells(row.move)) === target,
  }));
}

/* The board moved (進む, 戻す, RESET) or the question changed (bot, width,
   search time): every candidate and the held proposal were about the old one,
   so they are dropped and the position on screen is searched again. Board,
   queue, HOLD and the 戻す history are left as they are. */
function positionChanged() {
  analysisGeneration += 1;
  analyzing = false;
  pendingMove = null;
  pendingVerification = null;
  pendingThinkElapsedMs = 0;
  clearCandidates({ keepStale: !game.toppedOut });
  elements["suggestion-move"].textContent = "—";
  elements["suggestion-detail"].textContent = game.toppedOut ? "TOP OUT" : "候補を計算中";
  elements["suggestion-detail"].title = "";
  elements["nodes-value"].textContent = "—";
  elements["nps-value"].textContent = "—";
  resetComparison();
  if (game.toppedOut) {
    stopAutoplay();
    setStatus("error", "TOP OUT");
  } else {
    setStatus("idle", "待機中");
  }
  render();
  renderAnalysisOrigin();
  scheduleAnalysis();
}

function renderAnalysisEngineIdentity() {
  const botType = elements["analysis-bot"].value;
  if (analysisOnlyBot(botType)) {
    elements["think-ms"].disabled = true;
    elements["think-ms"].title = botCapabilities.get(botType).summary;
    renderAnalysisSettingsSummary();
    return;
  }
  const fixed = botCapabilities.get(botType)?.fixedDecision === true;
  elements["think-ms"].disabled = fixed;
  elements["think-ms"].title = fixed
    ? `この bot の解析は既定設定（${defaultBotParameters(botType).selectionLimit.toLocaleString("en-US")} selections）で判断します。対戦での設定は BOT vs BOT / 1P の「設定」で変えられます`
    : "";
  renderAnalysisSettingsSummary();
}

function renderAnalysisSettingsSummary() {
  const botType = elements["analysis-bot"].value;
  if (analysisOnlyBot(botType)) {
    elements["analysis-bot-summary"].textContent = botCapabilities.get(botType).summary;
    elements["analysis-settings-note"].textContent = "この bot では使いません";
    return;
  }
  const fixed = botCapabilities.get(botType)?.fixedDecision === true;
  elements["analysis-bot-summary"].textContent = fixed
    ? `既定設定で判断 · ${defaultBotParameters(botType).selectionLimit.toLocaleString("en-US")} selections`
    : `探索時間 ${elements["think-ms"].value} ms で判断`;
  elements["analysis-settings-note"].textContent = fixed
    ? "この bot では使いません"
    : "変えると計算し直します";
}

/* The transport always says what 進む would play, so the held row can be read
   off the button without looking for the highlighted card. */
function renderAnalysisControls() {
  const index = selectedCandidateIndex();
  elements["advance-button"].disabled = analyzing || pendingMove === null || game.toppedOut;
  elements["undo-button"].disabled = analysisHistory.length === 0;
  elements["auto-button"].disabled = game.toppedOut && !autoplay;
  elements["advance-detail"].textContent = game.toppedOut ? "TOP OUT"
    : analyzing ? "候補を計算中"
      : pendingMove === null ? (candidateRows.length > 0 ? "候補を選んでください" : "候補なし")
        : index >= 0 ? candidateName(index) : formatMove(pendingMove);
}

function candidateName(index) {
  const row = candidateRows[index];
  return row?.ai?.selected === true ? `→ #${index + 1} AI の選択` : `→ #${index + 1} ${formatMove(row.move)}`;
}

/* An F14-core bot answers with its own ranked list: its decision plus every
   root move it searched, with the value CC2 backed up to it and its share of
   the search (`src-js/champion-analysis-candidates.mjs`). The other proposers
   publish moves only: each is verified here, and the move the bot plays is
   verified the way THINK always verified it, then marked as its choice. */
async function requestAnalysisRows(engine, cc2State, s2State, count) {
  if (analysisOnlyBot(engine)) return requestAnalysisOnlyRow(engine, s2State);
  const fixed = botCapabilities.get(engine)?.fixedDecision === true;
  const response = await requestSuggestion(engine, cc2State, s2State, fixed ? { candidates: count } : {});
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
  if (fixed) {
    if (body.verification?.transition?.legality?.legal !== true) throw new Error("F14 native decision verification missing");
    const rows = Array.isArray(body.candidateRows)
      ? championCandidateRowsForDeck(body.candidateRows)
      : [{ move: body.suggestion.moves[0], verification: body.verification, ai: { selected: true } }];
    return { rows, rootChildValues: body.rootChildValues ?? null, search: body.nativeDecision?.search ?? null };
  }
  const moves = body.suggestion.moves;
  const [decision, ...rows] = await Promise.all([
    verifyDecision(engine, s2State, moves),
    ...moves.slice(0, count).map((move) => verifyCandidate(engine, s2State, move)),
  ]);
  const at = rows.findIndex((row) => row.verification !== null && moveIdentity(row.move) === moveIdentity(decision.move));
  const chosen = { ...decision, ai: { selected: true } };
  if (at >= 0) rows[at] = { ...rows[at], ...chosen };
  else rows.unshift(chosen);
  return { rows, rootChildValues: null, search: body.suggestion.move_info ?? null };
}

/* An analysis-only bot answers with the one move it plays, already verified by
   its host. It is sent the position, and on a replay position that has not
   been moved on from, the opponent's screen of that turn with its frame; the
   requests of every other bot stay as they are. */
async function requestAnalysisOnlyRow(engine, s2State) {
  const seen = analysisOriginIsOnBoard() ? analysisOrigin.opponent : null;
  const response = await fetch("/api/suggest", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ engine, state: s2State,
      ...(seen?.screen ? { opponentScreen: seen.screen, decisionFrame: seen.decisionFrame } : {}) }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? refusalOf(body) ?? `HTTP ${response.status}`);
  if (body.verification?.transition?.legality?.legal !== true) throw new Error("この bot の手を検証できませんでした");
  return { rows: [{ move: body.suggestion.moves[0], verification: body.verification, ai: { selected: true } }],
    rootChildValues: null, search: null, note: typeof body.info?.version === "string" ? body.info.version : null };
}

/* An S2 selector (cc2-s2-*) is handed the engine's whole list and answers with
   the placement it actually witnesses, which is the move it plays. */
async function verifyDecision(engine, state, moves) {
  const selector = engine.startsWith("cc2-s2");
  const response = await fetch("/api/apply-s2", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ engine, state, move: moves[0], moves: selector ? moves : undefined }),
  });
  const verification = await response.json();
  if (!response.ok || verification.transition?.legality?.legal !== true) {
    throw new Error(refusalOf(verification) ?? "S2 verification failed");
  }
  return { move: selector ? verification.move : moves[0], verification };
}

/* Each candidate is verified on its own, so a row reports what the Simulator
   says about that placement rather than about the one the engine went on to
   play. A witness the Simulator refuses is a fact about that one candidate: the
   row stays in the list carrying the refusal, and cannot be adopted. */
async function verifyCandidate(engine, state, move) {
  try {
    const response = await fetch("/api/apply-s2", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ engine, state, move }),
    });
    const verification = await response.json();
    if (!response.ok) {
      return { move, verification: null, reason: refusalOf(verification) ?? `HTTP ${response.status}` };
    }
    if (verification.transition?.legality?.legal !== true) {
      return { move, verification: null, reason: refusalOf(verification) ?? "no legal transition" };
    }
    // The S2 selectors answer with the move they witnessed, which is the one an
    // apply has to replay.
    return { move: verification.move ?? move, verification };
  } catch (error) {
    return { move, verification: null, reason: error instanceof Error ? error.message : String(error) };
  }
}

function refusalOf(body) {
  const reasons = Array.isArray(body?.reasons) && body.reasons.length > 0 ? body.reasons.join(", ") : null;
  return reasons ?? body?.error ?? body?.transition?.legality?.reason ?? null;
}

/* Holding a row is what the list does on a click: the field previews it and
   進む will play it. Nothing on the board changes until then. */
function holdCandidate(index) {
  const row = candidateRows[index];
  if (row === undefined || row.verification === null) return false;
  pendingMove = row.move;
  pendingVerification = row.verification;
  // The list cost one search for the whole set, so whichever candidate is
  // played carries that search's time into the game clock.
  pendingThinkElapsedMs = candidateElapsedMs;
  const lock = row.verification.transition.lockResult;
  const clear = clearLabel(lock.spin, lock.lines, lock.perfectClear) || "消去なし";
  const attack = row.verification.transition.attackStages.outgoingBeforeCancel;
  elements["suggestion-move"].textContent = formatMove(pendingMove);
  const aiValue = Number.isFinite(row.ai?.value) ? ` · CC2 ${row.ai.value.toFixed(2)}` : "";
  const detail = `#${index + 1}${row.ai?.selected === true ? " AI の選択" : ""}${aiValue} · ${clear} · ${attack} ATK`;
  elements["suggestion-detail"].textContent = detail;
  elements["suggestion-detail"].title = detail;
  renderField();
  renderPlacingStrip();
  renderCandidateSelection();
  renderAnalysisControls();
  void scoreAdoptedCandidate(row.verification, analysisGeneration);
  return true;
}

/* A click is the viewer taking over, so it also stops AUTO. */
function selectCandidate(index) {
  if (analyzing) return;
  stopAutoplay();
  holdCandidate(index);
}

/* A double click plays the row at once. */
function commitCandidate(index) {
  if (analyzing) return;
  stopAutoplay();
  if (holdCandidate(index)) advance();
}

/* The comparison row describes whichever placement the deck holds, so a held
   candidate is re-scored against the same-position S2 reference the list was
   built from. The previous numbers stay up until the new ones arrive, rather
   than blanking for a frame on every click, and only the reply for the row held
   last is drawn. */
async function scoreAdoptedCandidate(verification, generation) {
  if (candidateReference === null) return;
  const token = ++comparisonToken;
  try {
    const response = await fetch("/api/compare-simple", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseline: verification.comparison, challenger: candidateReference }),
    });
    const comparison = await response.json();
    if (generation !== analysisGeneration || token !== comparisonToken) return;
    if (!response.ok) throw new Error(comparison.error ?? "comparison refused");
    renderComparison(verification, comparison);
  } catch (error) {
    if (generation !== analysisGeneration || token !== comparisonToken) return;
    resetComparison();
    elements["s2-score"].textContent = error instanceof Error ? error.message : String(error);
  }
}

function selectedCandidateIndex() {
  return pendingMove === null ? -1 : candidateRows.findIndex((row) =>
    row.verification !== null && moveIdentity(row.move) === moveIdentity(pendingMove));
}

function renderCandidateSelection() {
  markCandidateSelection(elements["candidate-list"], selectedCandidateIndex());
}

/* The rows on screen stop meaning anything the moment the board moves, but
   emptying the list made it collapse and grow back on every move (a double
   click looked like the list closing and opening). The old cards stay, dimmed
   and unclickable, until the new list replaces them; only a position that will
   not be searched (TOP OUT) or a failed search empties it. */
function clearCandidates({ keepStale = true } = {}) {
  candidateRows = [];
  candidateReference = null;
  candidateElapsedMs = 0;
  const list = elements["candidate-list"];
  if (keepStale && list.childElementCount > 0) list.dataset.stale = "true";
  else emptyCandidateList();
  setCandidateStatus("—");
}

/* The status keeps to its one line in the heading so the list under it never
   moves; the whole text stays available as a tooltip. */
function setCandidateStatus(text) {
  elements["candidate-status"].textContent = text;
  elements["candidate-status"].title = text;
}

function emptyCandidateList() {
  elements["candidate-list"].replaceChildren();
  delete elements["candidate-list"].dataset.stale;
}

/* The control only offers widths this build supports, but a stored preference
   is still untrusted input, so the requested width is bounded here as well. */
function candidateCount() {
  const value = Number(elements["candidate-count"].value);
  return Number.isSafeInteger(value) && value >= 1 && value <= CANDIDATE_COUNT_LIMIT ? value : 5;
}

async function requestSimpleAnalysis(state, n) {
  const response = await fetch("/api/simple-s2", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ state, n }),
  });
  const analysis = await response.json();
  if (!response.ok || !Array.isArray(analysis.moves) || analysis.moves.length === 0) {
    throw new Error(analysis.error ?? "S2 simple placement analysis unavailable");
  }
  return analysis;
}

function requestSuggestion(engine, cc2State, s2State = null, { candidates = null } = {}) {
  return fetch("/api/suggest", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      engine,
      ...(candidates === null ? {} : { candidates }),
      parameters: {
        ...defaultBotParameters(engine),
        selectionEnabled: botCapabilities.get(engine)?.fixedDecision === true,
        thinkTimeEnabled: botCapabilities.get(engine)?.fixedDecision !== true,
        thinkMs: Number(elements["think-ms"].value),
      },
      thinkMs: Number(elements["think-ms"].value),
      state: botCapabilities.get(engine)?.fixedDecision ? s2State : cc2State,
    }),
  });
}

async function startMatch(options = {}) {
  if (matchStartInFlight !== null) return matchStartInFlight;
  // Asked before anything of the last match is dropped: a no leaves the page as it is.
  const operation = inputModeSelected() && networkBotChosen() && networkDownloadUnasked()
    ? askNetworkDownload().then((agreed) => (agreed ? performStartMatch(options) : undefined))
    : performStartMatch(options);
  matchStartInFlight = operation;
  try {
    return await operation;
  } finally {
    if (matchStartInFlight === operation) matchStartInFlight = null;
  }
}

async function performStartMatch({ excludedRandomSeed = null } = {}) {
  matchAutoplay = false;
  matchRunning = false;
  matchSeries = null;
  preparedSeriesGame = null;
  renderMatchSaveButton();
  matchGeneration += 1;
  cancelInputPump();
  clearInputEvents();
  inputMatchState = null;
  cancelHumanMatchBotStep();
  cancelStartCountdown();
  stopHumanPlay();
  matchClock = createMatchClock(performance.now());
  matchRoundStatus = "";
  matchStopped = false;
  setMatchExportMessage(null, "");
  // Its sheet lies over the boards.
  elements["match-settings-disclosure"].open = false;
  elements["match-step"].disabled = true;
  elements["match-reset"].disabled = false;
  elements["match-status"].textContent = "";
  try {
    matchSeries = createMatchSeries({ excludedRandomSeed });
    if (matchSeries.config.ttrmCompatible) assertInputMatchConfig(matchSeries.config);
    if (!matchSeries.config.ttrmCompatible && selectedHumanSide() !== null) {
      await ensurePlacementGeometry();
    }
    setMatchSettingsDisabled(true);
    renderMatchSummary();
    matchAutoplay = true;
    await beginSeriesGame();
  } catch (error) {
    elements["match-status"].textContent = `開始できませんでした: ${error instanceof Error ? error.message : String(error)}`;
    matchAutoplay = false;
    matchStopped = true;
    matchClock = setMatchClockRunning(matchClock, false, performance.now());
    matchSeries = null;
    renderMatchSummary();
    setMatchSettingsDisabled(false);
    renderMatchRunButton();
  }
}

/* The run button stays inert while a start request is in flight: pausing and
   resuming across it would otherwise open a second session for one game. */
async function beginSeriesGame() {
  if (matchRoundFinalization !== null) return;
  matchStarting = true;
  renderMatchRunButton();
  try {
    await startSeriesGame();
  } finally {
    matchStarting = false;
    renderMatchRunButton();
  }
}

function selectedHumanSide() {
  return BOT_SIDES.find((side) => elements[`${side}-bot`].value === "human") ?? null;
}

function inputModeSelected() {
  return elements["match-ttrm-compatible"]?.checked === true;
}

function inputModeActive() {
  return matchSeries?.config?.ttrmCompatible === true;
}

function inputHumanActive() {
  return inputModeActive() && lastMatchView?.humanSide === "left" &&
    inputMatchState !== null && inputMatchState.generation === matchGeneration;
}

/* TTRM INPUT admits only the bots that carry a reviewed input-selector
   binding, and the person can only hold the left side. */
function inputBotAdmitted(side, botType) {
  return INPUT_SUPPORTED_TYPES.has(botType) && !(side === "right" && botType === "human");
}

function assertInputMatchConfig(config) {
  if (!inputBotAdmitted("left", config.left) || !inputBotAdmitted("right", config.right)) {
    throw new Error("TTRM INPUT requires registered input bots (You is allowed on the left)");
  }
}

/* The placement geometry is the contract between what the player moves on
   screen and what the server will accept, so a match cannot start by hand until
   it has been fetched. */
async function ensurePlacementGeometry() {
  if (placementGeometry !== null) return placementGeometry;
  const response = await fetch("/api/placement-geometry");
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? "placement geometry unavailable");
  placementGeometry = body;
  return placementGeometry;
}

function startHumanGame(view) {
  /* The button that started the match keeps focus, and Space is both its
     activation key and the default hard drop. Handing focus back to the page
     lets the deck's own buttons stay keyboard-reachable between matches. */
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  const player = view.bots.find((bot) => bot.id === view.humanSide);
  human = {
    side: view.humanSide,
    board: player.board,
    queue: [player.current, ...player.next],
    hold: player.hold,
    active: null,
    holdUsed: false,
    pending: false,
    turnStartedAtMs: 0,
    refereeBoard: player.board,
    // Right after a clear a blocked piece rises until it fits (clutch).
    lastWasClear: player.lastWasClear,
    stallPenaltyRows: 0,
    // The penalty rows under the board when the HOLD of this turn was used.
    holdPenaltyRows: 0,
    nonPenaltyLocks: 0,
  };
  spawnHumanPiece();
}

/* Adopts the position the server confirmed after the player's own lock. Nothing
   else can move that board: incoming garbage is only tanked by the lock itself,
   so an opponent's step never invalidates the piece being moved. */
function adoptHumanView(view, { penaltyLock = false } = {}) {
  if (human === null) return;
  const player = view.bots.find((bot) => bot.id === human.side);
  const penalty = penaltyAfterLock(penaltyLock);
  human.nonPenaltyLocks = penalty.nonPenaltyLocks;
  human.stallPenaltyRows = penalty.rows;
  human.refereeBoard = player.board;
  // No room for the penalty rows is a loss, which the host has said in this same view.
  human.board = projectStallPenaltyRows(human.refereeBoard, human.stallPenaltyRows) ?? human.refereeBoard;
  human.lastWasClear = player.lastWasClear;
  human.queue = [player.current, ...player.next];
  human.hold = player.hold;
  human.pending = false;
  human.active = null;
  if (view.outcome.complete) {
    requestHumanRender();
    return;
  }
  spawnHumanPiece();
}

/* The penalty rows once a lock of this turn is played: every fifth lock that was not forced gives one row back. */
function penaltyAfterLock(penaltyLock) {
  const { nonPenaltyLocks, stallPenaltyRows: rows } = human;
  if (penaltyLock) return { nonPenaltyLocks, rows };
  const locks = (nonPenaltyLocks + 1) % 5;
  return { nonPenaltyLocks: locks, rows: locks === 0 && rows > 0 ? rows - 1 : rows };
}

function spawnHumanPiece() {
  const piece = human.queue[0] ?? null;
  human.holdUsed = false;
  human.holdPenaltyRows = 0;
  human.active = piece === null ? null : spawnPlacement(placementGeometry, human.board, piece, false, human.lastWasClear);
  /* The stall penalty budget belongs to the turn rather than to the piece on
     screen. Only a turn starting here restarts it, which is what keeps HOLD
     from buying more time: swapping the piece leaves this reading alone. */
  human.turnStartedAtMs = readMatchClock(matchClock, performance.now());
  if (human.active !== null) pieceRepeat.activateDasCut(humanHandling(humanControls).dcdFrames);
  requestHumanRender();
  armStallLock();
}

function humanCanAct() {
  return human !== null && human.active !== null && !human.pending && matchRunning &&
    matchAutoplay && !matchCountingDown() && humanTurnDue();
}

function humanMoveBy(dx) {
  if (!humanCanAct()) return;
  const moved = shifted(placementGeometry, human.board, human.active, dx, 0);
  if (moved === null) return;
  human.active = moved;
  playHumanSound("move");
  requestHumanRender();
}

function humanMoveToEnd(dx) {
  if (!humanCanAct()) return;
  const moved = shiftedToEnd(placementGeometry, human.board, human.active, dx);
  if (moved === human.active) return;
  human.active = moved;
  playHumanSound("move");
  requestHumanRender();
}

function humanSoftDropStep() {
  if (!humanCanAct()) return;
  const moved = shifted(placementGeometry, human.board, human.active, 0, -1);
  if (moved === null) return;
  human.active = moved;
  playHumanSound("soft");
  requestHumanRender();
}

function humanSoftDropToFloor() {
  if (!humanCanAct()) return;
  const landed = dropped(placementGeometry, human.board, human.active);
  if (landed === human.active) return;
  human.active = landed;
  playHumanSound("soft");
  requestHumanRender();
}

function humanRotate(amount) {
  if (!humanCanAct()) return;
  const turned = rotated(placementGeometry, human.board, human.active, amount);
  if (turned === null) return;
  human.active = turned;
  playHumanSound("rotate");
  pieceRepeat.cutDas(humanHandling(humanControls).dcdFrames);
  requestHumanRender();
}

/* One swap per piece, matching the canonical placement's single HOLD flag: a
   lock either came from the queue or from HOLD, and there is no way to express
   a second swap within the same placement. */
function humanHold() {
  if (!humanCanAct() || human.holdUsed) return;
  const current = human.queue[0];
  const incoming = human.hold ?? human.queue[1] ?? null;
  if (incoming === null) return;
  const placement = spawnPlacement(placementGeometry, human.board, incoming, true, human.lastWasClear);
  if (placement === null) {
    void submitHumanTopOut({ usedHold: true });
    return;
  }
  human.queue = human.hold === null
    ? human.queue.slice(1)
    : [incoming, ...human.queue.slice(1)];
  human.hold = current;
  human.active = placement;
  human.holdUsed = true;
  human.holdPenaltyRows = human.stallPenaltyRows;
  playHumanSound("hold");
  pieceRepeat.cutDas(humanHandling(humanControls).dcdFrames);
  requestHumanRender();
}

/* The player's lock frame is their own reading of the shared match clock. The
   server clamps it into the window that keeps that clock monotone, so this is a
   request rather than an assertion about when the lock happened. */
function currentHumanLockFrame() {
  return Math.max(0, Math.round(readMatchClock(matchClock, performance.now()) * 60 / 1000));
}

/* The stall penalty: the 1P side's frame budget for the turn it is on.
 *
 * The budget is a property of the series, read once at START, and it is spent in
 * match-clock frames. The timer below therefore treats its own wake-up as a
 * question rather than an answer: a paused match, or a browser that woke the
 * callback early, re-arms instead of taking the turn away. */
function stallLockFrames() {
  return matchSeries?.config.stallLock.enabled === true ? 60 / matchSeries.config.stallLock.pps : null;
}

function stallLockDueAtMs(frames) {
  return human?.turnStartedAtMs + frames * FRAME_DURATION_MS;
}

function cancelStallLock() {
  if (stallLockTimer === null) return;
  clearTimeout(stallLockTimer);
  stallLockTimer = null;
}

function armStallLock() {
  cancelStallLock();
  // Input execution advances through every authoritative Engine frame. Its
  // server-side step loop applies STALL PENALTY at that exact boundary; a
  // browser timer would add request latency and could repeatedly defer while
  // a step is in flight.
  if (inputHumanActive()) return;
  const frames = stallLockFrames();
  if (frames === null || !humanCanAct()) return;
  const remainingMs = stallLockDueAtMs(frames) - readMatchClock(matchClock, performance.now());
  stallLockTimer = setTimeout(applyStallLock,
    matchClock.running ? Math.max(0, remainingMs) : STALL_LOCK_POLL_MS);
}

function applyStallLock() {
  stallLockTimer = null;
  const frames = stallLockFrames();
  if (frames === null || !humanCanAct()) return;
  if (readMatchClock(matchClock, performance.now()) < stallLockDueAtMs(frames)) {
    armStallLock();
    return;
  }
  if (matchSeries.config.stallLock.penalty === "penalty-line") {
    const nextRows = human.stallPenaltyRows + 1;
    const board = projectStallPenaltyRows(human.refereeBoard, nextRows);
    human.stallPenaltyRows = nextRows;
    if (board !== null) human.board = board;
    // The host weighs the piece this turn began with on the raised board (src-js/gui-match-locks.mjs).
    const turnPiece = human.holdUsed ? human.hold : human.queue[0];
    if (board === null || spawnPlacement(placementGeometry, board, turnPiece, false, human.lastWasClear) === null) {
      void submitHumanTopOut();
      return;
    }
    // The piece rises with its board. At the top of the 40 rows it stays where the player has it and the board comes up to it;
    // once the board reaches it, it comes out again.
    const { active } = human;
    const fitting = (placement) => isPlaceable(placementGeometry, board, placement) ? placement : null;
    const kept = fitting({ ...active, y: active.y + 1 }) ?? fitting(active)
      ?? spawnPlacement(placementGeometry, board, active.piece, human.holdUsed, human.lastWasClear);
    if (kept === null) {
      // Only the piece of a HOLD gets here, for the piece of the turn has a spawn: the host weighs that HOLD.
      void submitHumanTopOut({ usedHold: true });
      return;
    }
    human.active = kept;
    human.turnStartedAtMs = readMatchClock(matchClock, performance.now());
    requestHumanRender();
    armStallLock();
    return;
  }
  const forced = stallLockPlacement(placementGeometry, human.board, human.active, human.lastWasClear);
  // No spawn placement left means the board is already topped out; the ordinary
  // spawn path owns that, so there is nothing for this deadline to lock.
  if (forced === null) return;
  // Keep held movement and soft-drop inputs alive across the forced lock, just
  // like an ordinary hard drop. Their callbacks are inert while the lock is
  // pending, then the next spawn applies the still-held inputs.
  void submitHumanLock(forced, { penaltyLock: true });
}

async function humanHardDrop() {
  if (inputHumanActive()) {
    // The referee withholds an out-of-turn hard drop anyway; not sending it
    // keeps the consumed input log free of presses that were never played.
    if (humanTurnDue()) enqueueInputTap("hardDrop");
    return;
  }
  if (!humanCanAct()) return;
  playHumanSound("drop");
  await submitHumanLock(dropped(placementGeometry, human.board, human.active));
}

async function submitHumanLock(landed, { penaltyLock = false } = {}) {
  cancelStallLock();
  human.active = landed;
  human.pending = true;
  requestHumanRender();
  const generation = matchGeneration;
  try {
    const response = await fetch("/api/match/human-lock", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        placement: lockSubmission(unprojectStallPenaltyPlacement(landed, human.stallPenaltyRows)),
        lockFrame: currentHumanLockFrame(),
        penaltyRows: human.holdPenaltyRows,
        penaltyRowsAfterLock: penaltyAfterLock(penaltyLock).rows,
      }),
    });
    const body = await response.json();
    // The opponent's step can top this board out first, in which case the game
    // is already over and this lock was never going to be played.
    if (!response.ok && body.error === "match-complete") return;
    if (!response.ok) throw new Error(body.error ?? "player lock rejected");
    if (generation !== matchGeneration) return;
    if (body.outcome.complete && !matchRunning) return;
    renderMatch(body);
    adoptHumanView(body, { penaltyLock });
    if (body.outcome.complete) finishSeriesGame(body);
    // A turn match has no standing opponent schedule: the turn this lock just
    // handed over is what asks the opponent to play.
    else if (turnMatchActive()) scheduleHumanMatchBotStep(body);
  } catch (error) {
    if (generation === matchGeneration) handleMatchError(error);
  }
}

/* Coalesces the repaints produced by one input task. A microtask keeps the
   update ahead of the next timer task, avoids nested-timer clamping during
   auto-shift, and still runs while animation frames are suspended in a hidden
   tab. */
function requestHumanRender() {
  if (humanRenderRequested || human === null) return;
  humanRenderRequested = true;
  queueMicrotask(() => {
    humanRenderRequested = false;
    if (human !== null) renderHumanField();
  });
}

function renderHumanField() {
  if (human === null) return;
  const overlay = new Map();
  if (human.active !== null) {
    const piece = human.active.piece;
    if (humanHandling(humanControls).ghost) {
      const landing = pieceCells(placementGeometry, dropped(placementGeometry, human.board, human.active));
      addOverlayPiece(overlay, landing, piece, true);
    }
    addOverlayPiece(overlay, pieceCells(placementGeometry, human.active), piece, false);
  }
  renderMatchField(elements[`match-${human.side}-field`], human.board, [], overlay, { rows: MATCH_FIELD_ROWS });
  renderMini(elements[`match-${human.side}-hold`], human.hold);
  renderNextList(elements[`match-${human.side}-next`], human.queue.slice(1, 6));
}

/* Hands the field back to the server view. Until the player stops, that side is
   drawn from the live piece state, so the last confirmed position has to be
   painted once by whoever ends the game. */
function stopHumanPlay(view = null, { preserveHumanBoard = false } = {}) {
  cancelStallLock();
  pieceRepeat.endAll();
  const side = human?.side ?? null;
  const terminalBoard = preserveHumanBoard ? human?.board ?? null : null;
  human = null;
  if (side === null || view === null) return;
  const player = view.bots.find((bot) => bot.id === side);
  if (player === undefined) return;
  // Penalty rows are deliberately absent from the referee board. Keep the
  // final projected board for a penalty top-out instead of repainting those
  // rows away as soon as the terminal server view arrives.
  renderMatchField(elements[`match-${side}-field`], terminalBoard ?? player.board,
    terminalBoard === null ? player.lastPlaced : [], null, { rows: MATCH_FIELD_ROWS });
  renderMini(elements[`match-${side}-hold`], player.hold);
  renderNextList(elements[`match-${side}-next`], player.next.slice(0, 5));
}

/* Keyboard input belongs to the player only while their own match is running.
   Settings fields remain editable, but a configured game key never falls
   through to the browser (for example, Space must not scroll the page). */
function humanInputEnabled() {
  if (matchCountingDown()) return false;
  if (inputHumanActive() && !matchAutoplay) return false;
  return (inputHumanActive() || human !== null) && mode === "match" && matchRunning &&
    !elements["bot-settings-dialog"].open && !elements["help-dialog"].open;
}

/* Targets that keep their own keys: editing fields always, and a focused button
   or summary while no 1P match is in progress, so Space still presses it. */
function isKeyboardEditingTarget(target) {
  return target instanceof Element &&
    (target.closest("input, select, textarea, [contenteditable='true']") !== null ||
      (target.closest("button, summary, a[href]") !== null && !matchAutoplay && !matchStarting));
}

function handleHumanKeyDown(event) {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const action = actionForCode(humanControls, event.code);
  if (action === null) return;
  // The keys belong to the game only where a person plays one: on another tab,
  // in a match between bots and under a dialog they stay with the page.
  if (mode !== "match" || selectedHumanSide() === null ||
      ["bot-settings-dialog", "help-dialog", "nn-download-dialog"].some((id) => elements[id]?.open)) return;
  // Key-binding capture and numeric/text settings keep their native input
  // behavior. Everywhere else, reserve configured keys for the game only.
  if (isKeyboardEditingTarget(event.target)) return;
  event.preventDefault();
  if (action === "Reset") {
    if (event.repeat) return;
    requestHumanMatchRestart();
    return;
  }
  if (matchCountingDown()) {
    if (!event.repeat) countdownHeldActions.add(action);
    return;
  }
  if (!humanInputEnabled()) return;
  if (event.repeat) return;
  startHumanAction(action);
}

/* The player cannot play on: a STALL PENALTY row left the piece of this turn no spawn, or (`usedHold`) the piece their HOLD
   brings out has none. The host checks it on its own board. */
async function submitHumanTopOut({ usedHold = false } = {}) {
  cancelStallLock();
  if (human === null) return;
  human.pending = true;
  requestHumanRender();
  const generation = matchGeneration;
  try {
    const response = await fetch("/api/match/human-topout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ penaltyRows: human.stallPenaltyRows, usedHold }),
    });
    const body = await response.json();
    if (!response.ok && body.error === "match-complete") return;
    if (!response.ok) throw new Error(body.error ?? "player top-out rejected");
    if (generation !== matchGeneration || !matchRunning) return;
    renderMatch(body);
    finishSeriesGame(body);
  } catch (error) {
    if (generation === matchGeneration) handleMatchError(error);
  }
}

function startHumanAction(action) {
  const handling = humanHandling(humanControls);
  if (inputHumanActive()) {
    if (Object.hasOwn(INPUT_ACTION_SOUND_CUES, action)) playHumanSound(INPUT_ACTION_SOUND_CUES[action]);
    handleInputAction(action);
    return;
  }
  switch (action) {
    case "MoveLeft":
    case "MoveRight": {
      const direction = action === "MoveLeft" ? -1 : 1;
      pieceRepeat.startShift(action, {
        move: () => humanMoveBy(direction),
        moveToEnd: () => humanMoveToEnd(direction),
        dasFrames: handling.dasFrames,
        arrFrames: handling.arrFrames,
        softDropPriority: handling.softDropPriority,
      });
      return;
    }
    case "SoftDrop":
      pieceRepeat.startSoftDrop(
        action,
        handling.sdf === Infinity ? humanSoftDropToFloor : humanSoftDropStep,
        handling.sdf,
      );
      return;
    case "HardDrop":
      humanHardDrop();
      return;
    case "RotateLeft":
      humanRotate(-1);
      return;
    case "RotateRight":
      humanRotate(1);
      return;
    case "Rotate180":
      humanRotate(2);
      return;
    case "Hold":
      humanHold();
      return;
    default:
  }
}

function handleHumanKeyUp(event) {
  if (!inputHumanActive() && human === null) return;
  const action = actionForCode(humanControls, event.code);
  if (matchCountingDown()) {
    if (action !== null) countdownHeldActions.delete(action);
    return;
  }
  if (inputHumanActive()) {
    // A game opened behind the result hold is not running yet; a release then
    // has no press in that game to end.
    if (matchRunning) handleInputAction(action, "keyup");
  } else if (action !== null) pieceRepeat.end(action);
}

function handleInputAction(action, type = "keydown") {
  const key = INPUT_ACTION_KEYS[action];
  if (key === undefined) return;
  const wallFrame = readMatchClock(matchClock, performance.now()) * 60 / 1000;
  const frame = currentInputEventFrame();
  const subframe = Math.floor(wallFrame) === frame ? wallFrame - frame : 0;
  enqueueInputEvent(frame, type, key, subframe);
  requestInputPump(0);
}

function createMatchSeries({ excludedRandomSeed = null } = {}) {
  const ttrmCompatible = inputModeSelected();
  const fairComparison = ttrmCompatible ? false : fairComparisonEnabled();
  const leftType = elements["left-bot"].value;
  const rightType = elements["right-bot"].value;
  const leftParameters = { ...(fairComparison
    ? fairComparisonBotParameters(leftType, botParameters.left[leftType])
    : botParameters.left[leftType]) };
  const rightParameters = { ...(fairComparison
    ? fairComparisonBotParameters(rightType, botParameters.right[rightType])
    : botParameters.right[rightType]) };
  return {
    config: {
      left: leftType,
      right: rightType,
      leftParameters,
      rightParameters,
      fairComparison,
      ttrmCompatible,
      seed: elements["match-random-seed"].checked
        ? randomUint32Except(excludedRandomSeed)
        : readBoundedInteger("match-seed", 0, 0xffff_ffff),
      maxTurns: elements["match-unlimited-turns"].checked
        ? null
        : readBoundedInteger("match-max-turns", 1, 10_000),
      firstTo: elements["match-first-to"].checked ? readBoundedInteger("match-first-to-count", 2, 100) : 1,
      // Without 先取（FT） the match is over after its one round, also after a draw.
      singleRound: !elements["match-first-to"].checked,
      preLockPreview: !ttrmCompatible && elements["match-pre-lock-preview"].checked,
      timeProgression: timeProgressionSetting(),
      ...(noGravitySetting() ? { naturalGravity: false } : {}),
      ...(networkDelayApplies() ? { networkDelay: readBoundedInteger("match-network-delay-frames", NETWORK_DELAY_BOUNDS.minimum, NETWORK_DELAY_BOUNDS.maximum) } : {}),
      stallLock: stallLockSettings(),
      handicap: handicapSettings(),
      turnMatch: turnMatchSettings(),
      ...(matchStart === null ? {} : { startPositions: matchStart }),
    },
    completed: 0,
    leftWins: 0,
    rightWins: 0,
    draws: 0,
    totalTurns: 0,
    rounds: [],
    // What the text report says about each of `rounds`, by the same index. Apart from them, because the saved .json holds them as they are.
    roundRecords: [],
    // The evaluations of each of `rounds` by side, for REPLAY: they are in no saved file and no report.
    roundEvaluations: [],
    // The boards show a round that is not in `roundRecords`.
    roundOpen: false,
    replayMeta: null,
    currentSeed: null,
  };
}

async function startSeriesGame() {
  if (matchRoundFinalization !== null || matchSeries === null || matchSeriesWinner() !== null) return;
  cancelRoundResultHold();
  const prepared = preparedSeriesGame;
  preparedSeriesGame = null;
  let game = null;
  if (prepared !== null && prepared.generation === matchGeneration) game = await prepared.promise;
  else game = await openSeriesGame();
  if (game === null) return;
  await launchSeriesGame(game);
}

/* Opens the next game halfway through a result hold. Its boards, queues and
   HUD are painted, but matchRunning stays false and the clock stays stopped, so
   keys, the opponent and the stall budget all still wait for the hold to end
   and the countdown to run. With no next game nothing is opened. */
function prepareSeriesGame() {
  if (preparedSeriesGame !== null || matchRoundFinalization !== null || matchSeries === null ||
      matchSeriesWinner() !== null) return;
  const prepared = { generation: null, promise: null, game: null, settled: false };
  preparedSeriesGame = prepared;
  const opening = openSeriesGame();
  prepared.generation = matchGeneration;
  renderMatchRunButton();
  prepared.promise = opening.then((game) => {
    prepared.game = game;
    return game;
  }).finally(() => {
    prepared.settled = true;
    if (preparedSeriesGame === prepared) renderMatchRunButton();
  });
  prepared.promise.catch((error) => {
    if (preparedSeriesGame !== prepared) return;
    preparedSeriesGame = null;
    if (prepared.generation === matchGeneration) handleMatchError(error);
  });
}

function seriesGamePreparing() {
  return preparedSeriesGame !== null && !preparedSeriesGame.settled;
}

/* Starts the game's server session and paints its first position. Play itself
   begins in launchSeriesGame(). Returns null when a RESET superseded it. */
async function openSeriesGame() {
  // Every server session owns a generation. A previous round's late `/step`
  // reply is ignored without delaying this start or sharing its in-flight gate.
  const generation = ++matchGeneration;
  const gameNumber = matchSeries.completed + 1;
  const config = matchSeries.config;
  const inputMode = config.ttrmCompatible === true;
  const seed = (config.seed + matchSeries.completed) >>> 0;
  matchSeries.currentSeed = seed;
  lastStartedMatchSeed = seed;
  elements["match-status"].textContent = `ラウンド${gameNumber}を準備中 · SEED ${seed}`;
  const response = await fetch(inputMode ? `${INPUT_MATCH_ENDPOINT}/start` : "/api/match/start", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      left: config.left,
      right: config.right,
      leftParameters: config.leftParameters,
      rightParameters: config.rightParameters,
      fairComparison: config.fairComparison,
      ...(inputMode ? { ttrmCompatible: true, humanControls: structuredClone(humanControls),
        timeProgression: config.timeProgression !== false,
        ...(config.naturalGravity === false ? { naturalGravity: false } : {}),
        ...(config.networkDelay === undefined ? {} : { networkDelay: config.networkDelay }),
        stallLock: structuredClone(config.stallLock ?? { enabled: false, pps: null, penalty: null }) } : {}),
      turnMatch: structuredClone(config.turnMatch ?? { enabled: false }),
      handicap: structuredClone(config.handicap ?? { enabled: false }),
      ...(config.startPositions === undefined ? {} : { startPositions: config.startPositions }),
      seed,
      maxTurns: config.maxTurns,
      firstTo: config.firstTo,
      // In every match, so the graph has the whole round whenever it is opened. Not in the config, which is saved with the match: this
      // is about the screen alone.
      evaluationGraph: true,
    }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? "match start failed");
  if (generation !== matchGeneration) {
    // A RESET while the round was starting: close what that start opened (its core sessions and RG pools).
    if (inputMode && typeof body.sessionId === "string") void fetch(`${INPUT_MATCH_ENDPOINT}/close`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: body.sessionId }),
    }).catch(() => {});
    return null;
  }
  if (matchSeries.replayMeta === null && body.replayMeta !== null && body.replayMeta !== undefined) {
    matchSeries.replayMeta = structuredClone(body.replayMeta);
  }
  matchClock = createMatchClock(performance.now());
  lastRenderedMatchClock = "";
  lastRenderedMatchElapsedMs = 0;
  matchPlaybackDeadlineMs = performance.now();
  matchPlaybackElapsedMs = body.metricElapsedMs;
  matchComputeRatio = 1;
  matchComputeLimited = false;
  if (inputMode) {
    inputMatchState = {
      sessionId: body.sessionId,
      generation,
      pending: [],
      heldKeys: new Set(),
      releaseOnResume: false,
      pumpTimer: null,
      pumpDueAt: null,
      pumpCatchUpStreak: 0,
      inFlight: false,
      inFlightTarget: null,
      pumpRequested: false,
    };
    inputEventSequence = 0;
    // As in startHumanGame(): a button that keeps focus would take the Space a
    // player is still pressing when the match ends.
    if (body.humanSide !== null && typeof document !== "undefined" &&
        document.activeElement instanceof HTMLElement) document.activeElement.blur();
  } else if (body.humanSide !== null) {
    startHumanGame(body);
  }
  elements["match-step"].disabled = true;
  matchEvaluations = { left: null, right: null };
  matchSeries.roundOpen = true;
  renderMatch(body);
  return { generation, body, inputMode };
}

async function launchSeriesGame({ generation, body, inputMode }) {
  if (generation !== matchGeneration) return;
  // An opened game may have waited out the rest of a result hold or a pause,
  // so its clock and playback deadline start from now, still stopped.
  matchClock = createMatchClock(performance.now());
  matchPlaybackDeadlineMs = performance.now();
  matchRunning = true;
  // A game opened behind the hold may have been painted while paused.
  renderMatchStatus();
  renderTurnIndicator();
  // A round a person is on opens behind a countdown, which is the one stretch of
  // a started round where nothing may advance yet.
  // The countdown exists so a real-time round starts on GO rather than on the
  // moment the server answered. A turn match has no clock to start, and its
  // first turn waits for whoever owns it.
  const opensWithCountdown = body.humanSide !== null && matchAutoplay && !turnMatchActive();
  elements["match-step"].disabled = matchAutoplay || (!inputMode && body.humanSide !== null);
  if (opensWithCountdown) {
    // The board is already painted and the clock is still stopped, so the round
    // simply waits here. A RESET taken during the countdown releases it and is
    // seen on the generation below rather than opening a match nobody is on.
    const countdown = runStartCountdown();
    renderMatchStatus();
    await countdown;
    if (generation !== matchGeneration || !matchRunning) return;
    renderMatchStatus();
  }
  matchClock = setMatchClockRunning(matchClock, matchAutoplay, performance.now());
  if (!matchAutoplay) return;
  applyCountdownInputs();
  if (inputMode) {
    requestInputPump(0);
    return;
  }
  // A match against a bot alone replays as fast as its playback deadline
  // allows. A match a human is playing runs on the shared clock instead, so the
  // opponent's first lock waits for the real time that lock frame stands for.
  if (human === null) setTimeout(stepMatch, 0);
  else {
    // The turn was spawned before the clock was started, and a countdown holds
    // it in the same state a pause does. Its stall penalty budget is armed here,
    // against the running clock, exactly as RESUME arms it.
    armStallLock();
    scheduleHumanMatchBotStep(body);
  }
}

/* A round a person is on opens behind a short countdown. The match clock is
   still stopped while it runs, so the opponent's first lock, the player's own
   turn and the stall penalty budget all begin at GO rather than at the moment the
   server answered the round request. */
function runStartCountdown() {
  cancelStartCountdown();
  countdownHeldActions.clear();
  return new Promise((resolve) => {
    startCountdown = { index: 0, timer: null, resolve };
    advanceStartCountdown();
  });
}

/* Every label holds for one step. GO is the first instant of play rather than a
   further wait: the round is released as it appears, and the label clears itself
   one step later without holding anything up. */
function advanceStartCountdown() {
  const countdown = startCountdown;
  if (countdown === null) return;
  const label = START_COUNTDOWN_LABELS[countdown.index] ?? null;
  renderStartCountdown(label);
  if (label !== null) sound.play(label === "GO" ? "go" : "count");
  if (label === null) {
    startCountdown = null;
    return;
  }
  countdown.index += 1;
  countdown.timer = setTimeout(advanceStartCountdown, START_COUNTDOWN_STEP_MS);
  if (countdown.index === START_COUNTDOWN_LABELS.length) releaseStartCountdown(countdown);
}

/* True only while the countdown is still holding a round back. The GO label is
   on screen with that round already running, so it gates nothing. */
function matchCountingDown() {
  return startCountdown !== null && startCountdown.resolve !== null;
}

function releaseStartCountdown(countdown) {
  const resolve = countdown.resolve;
  if (resolve === null) return;
  countdown.resolve = null;
  resolve();
}

/* RESET, a fresh START and a failed round each take the arena away from the
   countdown. The round it is holding is released rather than waited out, so its
   start unwinds against the newer generation immediately. */
function cancelStartCountdown() {
  const countdown = startCountdown;
  if (countdown === null) return;
  startCountdown = null;
  if (countdown.timer !== null) clearTimeout(countdown.timer);
  renderStartCountdown(null);
  releaseStartCountdown(countdown);
  countdownHeldActions.clear();
}

/* Apply the keys that are still held at GO only after the match clock starts.
   Legacy play starts its ordinary repeat handlers; TTRM INPUT records the same
   frame-zero keydowns for the Engine-owned piece. */
function applyCountdownInputs() {
  const actions = [...countdownHeldActions];
  countdownHeldActions.clear();
  for (const action of actions) startHumanAction(action);
}

/* Shows a finished 1P game's result over its final board. The next game opens
   when the hold runs out; RESET, PAUSE, a mode switch and a new start cancel it
   instead. `prepare`, when given, runs once halfway through the hold. */
function holdRoundResult(summaryOrLabel, then, prepare = null) {
  cancelRoundResultHold();
  const summary = typeof summaryOrLabel === "string"
    ? { label: summaryOrLabel, leftWins: 0, rightWins: 0, firstTo: 1, draws: 0, humanSide: "left", winnerSide: null, seriesOver: false }
    : summaryOrLabel;
  const hold = {
    timer: null,
    tickTimer: null,
    prepareTimer: null,
    then,
    summary,
    expiresAt: performance.now() + ROUND_RESULT_HOLD_MS,
  };
  roundResultHold = hold;
  renderRoundResult(summary, ROUND_RESULT_HOLD_MS);
  hold.timer = setTimeout(() => endRoundResultHold(hold), ROUND_RESULT_HOLD_MS);
  if (!summary.seriesOver) scheduleRoundResultTick(hold);
  if (prepare !== null) {
    hold.prepareTimer = setTimeout(() => {
      if (roundResultHold === hold) prepare();
    }, ROUND_RESULT_PREPARE_MS);
  }
}

function scheduleRoundResultTick(hold) {
  hold.tickTimer = setTimeout(() => {
    if (roundResultHold !== hold) return;
    const remainingMs = Math.max(0, hold.expiresAt - performance.now());
    renderRoundResult(hold.summary, remainingMs);
    if (remainingMs > 0) scheduleRoundResultTick(hold);
  }, ROUND_RESULT_TICK_MS);
}

function endRoundResultHold(hold) {
  if (roundResultHold !== hold) return;
  cancelRoundResultHold();
  hold.then?.();
}

function cancelRoundResultHold() {
  const hold = roundResultHold;
  if (hold === null) return;
  roundResultHold = null;
  clearTimeout(hold.timer);
  if (hold.tickTimer !== null) clearTimeout(hold.tickTimer);
  if (hold.prepareTimer !== null) clearTimeout(hold.prepareTimer);
  renderRoundResult(null);
}

function ftProgressMode(firstTo) {
  if (firstTo <= 5) return "pips";
  if (firstTo <= 10) return "compact";
  return "bar";
}

function buildFtProgressSide(side, wins, firstTo, { mode, tone, winnerSide, compact }) {
  const group = document.createElement("span");
  group.className = "ft-side";
  group.dataset.tone = tone;
  if (mode === "bar") {
    group.classList.add("ft-bar-group");
    const bar = document.createElement("span");
    bar.className = "ft-bar";
    const fill = document.createElement("span");
    fill.className = "ft-bar-fill";
    const pct = firstTo > 0 ? Math.min(100, Math.max(0, (wins / firstTo) * 100)) : 0;
    fill.style.width = `${pct.toFixed(1)}%`;
    bar.append(fill);
    group.append(bar);
    if (!compact) {
      const ratio = document.createElement("span");
      ratio.className = "ft-ratio";
      ratio.textContent = `${wins}/${firstTo}`;
      group.append(ratio);
    }
    return group;
  }
  for (let i = 0; i < firstTo; i += 1) {
    const pip = document.createElement("span");
    pip.className = "ft-pip";
    if (i < wins) {
      pip.dataset.filled = "true";
      if (winnerSide === side && i === wins - 1) pip.dataset.latest = "true";
    }
    group.append(pip);
  }
  return group;
}

function renderFtProgress(container, { leftWins, rightWins, firstTo, winnerSide = null, humanSide = null, compact = false }) {
  if (!container || typeof document === "undefined") return;
  const total = Math.max(1, Number(firstTo) || 1);
  const mode = ftProgressMode(total);
  container.dataset.mode = mode;
  if (compact) container.dataset.compact = "true";
  else delete container.dataset.compact;
  const leftTone = humanSide === "left" ? "human" : "left";
  const rightTone = humanSide === "left" ? "bot" : "right";
  const sep = document.createElement("span");
  sep.className = "ft-sep";
  sep.textContent = ":";
  container.replaceChildren(
    buildFtProgressSide("left", leftWins, total, { mode, tone: leftTone, winnerSide, compact }),
    sep,
    buildFtProgressSide("right", rightWins, total, { mode, tone: rightTone, winnerSide, compact }),
  );
}

function renderRoundResult(summary, remainingMs = 0) {
  const container = elements["match-round-result"];
  if (!container) return;
  if (summary === null) {
    container.hidden = true;
    if (container.dataset) delete container.dataset.result;
    return;
  }
  container.hidden = false;
  if (container.dataset) container.dataset.result = summary.label.toLowerCase();
  // The band covers exactly the field headers. Their height depends on the
  // viewport (they wrap to two lines on narrow screens), and every tick of the
  // hold re-reads it.
  const header = container.parentElement?.querySelector?.(".match-player header");
  if (header && container.style) container.style.height = `${header.offsetHeight}px`;
  if (elements["match-round-result-label"]) {
    elements["match-round-result-label"].textContent = summary.label;
  }
  if (elements["match-round-result-score"]) {
    const leftTag = summary.humanSide === "left" ? "1P" : "LEFT";
    const rightTag = summary.humanSide === "left" ? "BOT" : "RIGHT";
    const drawSuffix = summary.draws > 0 ? ` · 引き分け ${summary.draws}` : "";
    elements["match-round-result-score"].textContent = `${leftTag} ${summary.leftWins} - ${summary.rightWins} ${rightTag} · ${summary.singleRound ? "1戦のみ" : `FT${summary.firstTo}`}${drawSuffix}`;
  }
  renderFtProgress(elements["match-round-result-progress"], summary);
  const note = elements["match-round-result-note"];
  if (note) {
    const matchPoint = !summary.seriesOver && summary.firstTo > 1
      && (summary.leftWins === summary.firstTo - 1 || summary.rightWins === summary.firstTo - 1);
    if (summary.seriesOver) {
      note.textContent = "SERIES COMPLETE";
      note.hidden = false;
    } else if (matchPoint) {
      note.textContent = "MATCH POINT";
      note.hidden = false;
    } else {
      note.textContent = "";
      note.hidden = true;
    }
  }
  const nextText = elements["match-round-result-next-text"];
  const barWrap = elements["match-round-result-bar-wrap"];
  const barFill = elements["match-round-result-bar"];
  if (nextText) {
    if (summary.seriesOver) {
      nextText.textContent = "SERIES FINISHED";
    } else {
      const sec = Math.max(1, Math.ceil(remainingMs / 1000));
      nextText.textContent = `NEXT ROUND IN ${sec}s`;
    }
  }
  if (barWrap) barWrap.hidden = summary.seriesOver;
  if (barFill && !summary.seriesOver && barFill.style) {
    const pct = Math.max(0, Math.min(100, (remainingMs / ROUND_RESULT_HOLD_MS) * 100));
    barFill.style.width = `${pct.toFixed(1)}%`;
  }
}

/* The finished game's result from the person's side, or null in a match with
   nobody on it, which goes straight on to its next game. */
function roundResultLabel(view) {
  const side = view.humanSide ?? null;
  if (side === null) return null;
  if (view.outcome.winnerBotId === null) return "DRAW";
  return view.outcome.winnerBotId === side ? "WIN" : "LOSE";
}

function renderStartCountdown(label) {
  const element = elements["match-countdown"];
  element.textContent = label ?? "";
  element.hidden = label === null;
  if (element.dataset) {
    if (label === "GO") element.dataset.step = "go";
    else delete element.dataset.step;
  }
}

function scheduleHumanMatchBotStep(view) {
  cancelHumanMatchBotStep();
  if (human === null || !matchRunning || !matchAutoplay) return;
  /* A turn match steps the opponent only while the person is not the due side.
     Their own turn is advanced by their hard drop, never by a timer. */
  if (turnMatchActive()) {
    if (view.dueBotIds.includes(human.side)) return;
    humanBotStepTimer = setTimeout(stepMatch, 0);
    return;
  }
  if (!Number.isFinite(view.nextStepFrames)) return;
  // Start thinking immediately. The handler holds an early answer until its
  // scheduled frame and records a late answer at its actual completion frame.
  humanBotStepTimer = setTimeout(stepMatch, 0);
}

function cancelHumanMatchBotStep() {
  if (humanBotStepTimer === null) return;
  clearTimeout(humanBotStepTimer);
  humanBotStepTimer = null;
}

function cancelInputPump() {
  if (inputMatchState?.pumpTimer !== null && inputMatchState?.pumpTimer !== undefined) {
    clearTimeout(inputMatchState.pumpTimer);
    inputMatchState.pumpTimer = null;
  }
  if (inputMatchState !== null) {
    inputMatchState.pumpRequested = false;
    inputMatchState.pumpDueAt = null;
    inputMatchState.pumpCatchUpStreak = 0;
  }
}

function clearInputEvents({ releaseHeld = false } = {}) {
  if (inputMatchState === null) return;
  inputMatchState.pending = [];
  inputMatchState.releaseOnResume = releaseHeld;
  if (!releaseHeld) inputMatchState.heldKeys.clear();
}

function currentInputEventFrame() {
  const serverFrame = lastMatchView?.clock?.logicalFrame;
  if (!Number.isSafeInteger(serverFrame)) return 0;
  if (!matchAutoplay) return serverFrame;
  return Math.max(serverFrame, inputMatchState?.inFlightTarget ?? 0,
    Math.floor(readMatchClock(matchClock, performance.now()) * 60 / 1000));
}

function enqueueInputEvent(frame, type, key, subframe = 0) {
  if (!inputHumanActive() || !Number.isSafeInteger(frame) || frame < 0) return;
  inputMatchState.pending.push({
    sequence: ++inputEventSequence,
    frame,
    type,
    data: { key, subframe },
  });
  inputMatchState.pending.sort((left, right) => left.frame - right.frame || left.data.subframe - right.data.subframe || left.sequence - right.sequence);
}

function enqueueInputTap(key) {
  const frame = currentInputEventFrame();
  enqueueInputEvent(frame, "keydown", key);
  enqueueInputEvent(frame + 1, "keyup", key);
}

function inputTargetFrame(manual) {
  const current = lastMatchView?.clock?.logicalFrame;
  if (!Number.isSafeInteger(current)) return null;
  if (manual) return current + 1;
  const wallFrame = Math.floor(readMatchClock(matchClock, performance.now()) * 60 / 1000);
  const dueInput = inputMatchState?.pending.some(event => event.frame <= wallFrame) === true;
  const target = Math.min(current + 120, Math.max(current, wallFrame + (dueInput ? 1 : 0)));
  return target > current ? target : null;
}

function inputEventsBefore(target) {
  return (inputMatchState?.pending ?? []).filter((event) => event.frame < target);
}

function requestInputPump(delayMs = INPUT_PUMP_INTERVAL_MS) {
  if (!inputModeActive() || !matchRunning || !matchAutoplay || inputMatchState === null) return;
  if (inputMatchState.inFlight) {
    inputMatchState.pumpRequested = true;
    return;
  }
  const nowMs = performance.now();
  const dueAtMs = nowMs + Math.max(0, delayMs);
  const existingDueAtMs = Number.isFinite(inputMatchState.pumpDueAt) ? inputMatchState.pumpDueAt : null;
  const decision = selectPumpReservation({ nowMs, dueAtMs, existingDueAtMs });
  if (decision.action === "keep") return;
  if (inputMatchState.pumpTimer !== null) {
    clearTimeout(inputMatchState.pumpTimer);
    inputMatchState.pumpTimer = null;
  }
  inputMatchState.pumpDueAt = decision.dueAtMs;
  inputMatchState.pumpTimer = setTimeout(() => {
    inputMatchState.pumpTimer = null;
    inputMatchState.pumpDueAt = null;
    void stepInputMatch();
  }, Math.max(0, decision.dueAtMs - performance.now()));
}

function scheduleIdleInputPump() {
  if (!inputModeActive() || !matchRunning || !matchAutoplay || inputMatchState === null) return;
  if (inputMatchState.inFlight) {
    inputMatchState.pumpRequested = true;
    return;
  }
  const nowMs = performance.now();
  const elapsedMs = readMatchClock(matchClock, nowMs);
  const serverFrame = lastMatchView?.clock?.logicalFrame;
  if (!Number.isSafeInteger(serverFrame)) {
    requestInputPump(INPUT_PUMP_INTERVAL_MS);
    return;
  }
  const idle = nextIdlePumpDueAt({
    nowMs,
    elapsedMs,
    serverFrame,
    earliestPendingFrame: earliestPendingInputFrame(inputMatchState.pending),
    catchUpStreak: inputMatchState.pumpCatchUpStreak ?? 0,
  });
  inputMatchState.pumpCatchUpStreak = idle.catchUpStreak;
  requestInputPump(Math.max(0, idle.dueAtMs - nowMs));
}

async function stepInputMatch({ manual = false } = {}) {
  const state = inputMatchState;
  const generation = matchGeneration;
  if (!inputModeActive() || !matchRunning || state === null || state.generation !== generation) return;
  if (!matchAutoplay && !manual) return;
  if (state.inFlight) {
    state.pumpRequested = true;
    return;
  }
  const target = inputTargetFrame(manual);
  if (target === null) { scheduleIdleInputPump(); return; }
  queueInputReleases(state, lastMatchView.clock.logicalFrame);
  const sent = inputEventsBefore(target);
  const sentSequences = new Set(sent.map((event) => event.sequence));
  state.inFlight = true;
  state.inFlightTarget = target;
  state.pumpRequested = false;
  elements["match-step"].disabled = true;
  try {
    const response = await fetch(`${INPUT_MATCH_ENDPOINT}/step`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: state.sessionId,
        frame: target,
        inputs: sent.map(({ sequence: _sequence, ...event }) => event),
      }),
    });
    const body = await response.json();
    if (generation !== matchGeneration || inputMatchState !== state) return;
    if (!response.ok) throw new Error(body.error ?? "input match step failed");
    state.pending = state.pending.filter((event) => !sentSequences.has(event.sequence));
    recordAcceptedInputEvents(state, sent, body);
    renderMatch(body);
    if (manual) {
      matchClock = synchronizeMatchClock(matchClock, body.metricElapsedMs, performance.now());
      matchClock = setMatchClockRunning(matchClock, matchAutoplay, performance.now());
    }
    if (body.outcome?.complete) finishSeriesGame(body);
  } catch (error) {
    if (generation === matchGeneration && inputMatchState === state) handleMatchError(error);
  } finally {
    if (inputMatchState !== state) return;
    state.inFlight = false;
    state.inFlightTarget = null;
    if (generation !== matchGeneration) return;
    elements["match-step"].disabled = !matchRunning || matchAutoplay;
    state.pumpRequested = false;
    scheduleIdleInputPump();
  }
}

function recordAcceptedInputEvents(state, sent, body) {
  for (const event of sent) {
    if (event.type === "keydown") state.heldKeys.add(event.data.key);
    else state.heldKeys.delete(event.data.key);
  }
  queueInputReleases(state, body.clock?.logicalFrame);
}

function queueInputReleases(state, frame) {
  if (!state.releaseOnResume) return;
  if (!Number.isSafeInteger(frame)) return;
  state.releaseOnResume = false;
  for (const key of state.heldKeys) {
    enqueueInputEvent(frame, "keyup", key);
  }
}

async function stepMatch() {
  if (inputModeActive()) {
    return stepInputMatch({ manual: !matchAutoplay });
  }
  const generation = matchGeneration;
  if (!matchRunning || matchStepGeneration === generation) return;
  matchStepGeneration = generation;
  matchClock = setMatchClockRunning(matchClock, true, performance.now());
  elements["match-step"].disabled = true;
  // Once a bot-only match is known to be compute-limited, keep the measured
  // ratio visible while the next proposal is in flight. Otherwise the zero
  // delay retry replaces the warning with THINKING before it can be read.
  if (human === null && !matchComputeLimited) elements["match-status"].textContent = "思考中";
  const stepStartedAtMs = performance.now();
  const previousMetricElapsedMs = matchPlaybackElapsedMs;
  try {
    const nowMs = performance.now();
    const lockFrame = human === null || turnMatchActive()
      ? null
      : Math.floor(readMatchClock(matchClock, nowMs) * 60 / 1000);
    const response = await fetch("/api/match/step", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(lockFrame === null ? {} : { lockFrame }),
    });
    const body = await response.json();
    /* The player's own lock can finish the game while this step is on its way
       out. Whoever received that lock has already reported the result, so the
       step simply has nothing left to do. */
    if (!response.ok && body.error === "match-complete") return;
    if (!response.ok) throw new Error(body.error ?? "match step failed");
    /* RESET while this step was in flight: the reply belongs to a session the
       page no longer shows, so it must not repaint the cleared arena. */
    if (generation !== matchGeneration) return;
    if (body.outcome.complete && !matchRunning) return;
    if (human === null && Number.isFinite(body.metricElapsedMs)) {
      const wallMs = Math.max(0.001, performance.now() - stepStartedAtMs);
      const gameMs = Math.max(0, body.metricElapsedMs - previousMetricElapsedMs);
      matchComputeRatio = gameMs / wallMs;
      matchComputeLimited = gameMs + 16 < wallMs;
    } else {
      matchComputeRatio = 1;
      matchComputeLimited = false;
    }
    advanceCurrentMatchPlaybackDeadline(body);
    if (!await presentMatchCommit(body, generation)) return;
    if (body.outcome.complete) finishSeriesGame(body);
    else if (human !== null && matchAutoplay && matchRunning) scheduleHumanMatchBotStep(body);
  } catch (error) {
    if (generation === matchGeneration) handleMatchError(error);
  } finally {
    if (matchStepGeneration === generation) matchStepGeneration = null;
    if (generation === matchGeneration) {
      if (!matchAutoplay) matchClock = setMatchClockRunning(matchClock, false, performance.now());
      elements["match-step"].disabled = !matchRunning || matchAutoplay || human !== null;
      if (matchAutoplay && matchRunning && human === null) {
        setTimeout(stepMatch, currentMatchPlaybackDelay());
      }
    }
  }
}

async function finishSeriesGame(view) {
  // A player lock can finish the game while the opponent's scheduled proposal
  // is in flight. Both replies carry the same completed view, but only the
  // first one may count the game and begin or conclude the series.
  if (!matchRunning || matchRoundFinalization !== null) return;
  matchClock = setMatchClockRunning(matchClock, false, performance.now());
  matchRunning = false;
  cancelHumanMatchBotStep();
  if (inputModeActive()) {
    cancelInputPump();
    clearInputEvents();
  }
  const preservePenaltyBoard = ["top-out", "hold-top-out"].includes(view.outcome.reason) &&
    (human?.stallPenaltyRows ?? 0) > 0;
  // renderMatch() normally paints on the next animation frame. If the local
  // penalty board were painted first, that queued terminal view would run
  // afterwards with human === null and replace it with the referee board.
  // Consume the terminal paint while the human view still owns this side,
  // then make the projected penalty board the final field paint.
  if (preservePenaltyBoard) flushMatchPaint();
  stopHumanPlay(view, { preserveHumanBoard: preservePenaltyBoard });
  if (view.outcome.proposalResult?.status === "failure" ||
      view.outcome.reason === "proposal-failure") {
    matchAutoplay = false;
    matchStopped = true;
    // The round is not scored and must not be resumed: its seed would only play it again.
    if (matchSeries !== null) matchSeries.failed = true;
    setMatchSettingsDisabled(false);
    const code = view.outcome.proposalResult?.failure?.code ?? "proposal-failure";
    elements["match-status"].textContent = `bot が手を返せませんでした（${code}）`;
    renderMatchRunButton();
    renderMatchSaveButton();
    renderMatchDetailScope();
    return;
  }
  playRoundResultSound(view);
  if (matchSeries === null) return;
  const generation = matchGeneration;
  const record = roundRecord(view), evaluations = { ...matchEvaluations };
  elements["match-status"].textContent = "ラウンドの記録をまとめています";
  matchRoundFinalization = finalizeCurrentRound().then((round) => {
    if (round === null || generation !== matchGeneration || matchSeries === null) return;
    matchSeries.roundEvaluations[matchSeries.rounds.length] = evaluations;
    matchSeries.roundRecords[matchSeries.rounds.length] = record;
    matchSeries.roundOpen = false;
    matchSeries.rounds.push({ ...round, index: matchSeries.rounds.length });
    matchSeries.completed += 1;
    matchSeries.totalTurns += view.turnNumber;
    if (view.outcome.winnerBotId === "left") matchSeries.leftWins += 1;
    else if (view.outcome.winnerBotId === "right") matchSeries.rightWins += 1;
    else matchSeries.draws += 1;
    // The strip above the boards names this result until the next match starts.
    matchSeries.lastResult = { winnerBotId: view.outcome.winnerBotId, reason: view.outcome.reason,
      humanSide: view.humanSide ?? null, elapsedMs: view.metricElapsedMs };
    const result = view.outcome.winnerBotId === null ? "引き分け"
      : `${sideName(view.outcome.winnerBotId)} WIN`;
    elements["match-status"].textContent = `ラウンド${matchSeries.completed}は${result} · ${view.turnNumber}手`;
    renderMatchSummary();
    const resultLabel = roundResultLabel(view);
    const seriesOver = matchSeriesWinner() !== null;
    const resultSummary = resultLabel === null
      ? null
      : {
          label: resultLabel,
          leftWins: matchSeries.leftWins,
          rightWins: matchSeries.rightWins,
          firstTo: matchSeries.config?.firstTo ?? 1,
          singleRound: matchSeries.config?.singleRound === true,
          draws: matchSeries.draws,
          humanSide: view.humanSide ?? null,
          winnerSide: view.outcome.winnerBotId ?? null,
          seriesOver,
        };
    if (seriesOver) {
      matchAutoplay = false;
      setMatchSettingsDisabled(false);
      renderMatchRunButton();
      if (resultSummary !== null) holdRoundResult(resultSummary, null);
      return;
    }
    renderMatchRunButton();
    if (!matchAutoplay) return;
    // Once the next game has been opened behind the hold, the generation is its own.
    const openNextGame = () => {
      const current = generation === matchGeneration || preparedSeriesGame?.generation === matchGeneration;
      if (matchAutoplay && current) beginSeriesGame().catch(handleMatchError);
    };
    const prepareNextGame = () => {
      if (matchAutoplay && generation === matchGeneration) prepareSeriesGame();
    };
    if (resultSummary === null) setTimeout(openNextGame, 0);
    else holdRoundResult(resultSummary, openNextGame, prepareNextGame);
  }).catch((error) => {
    if (generation === matchGeneration) handleMatchError(error);
  }).finally(() => {
    if (generation === matchGeneration) {
      matchRoundFinalization = null;
      renderMatchRunButton();
      renderMatchSaveButton();
    }
  });
  renderMatchRunButton();
  renderMatchSaveButton();
}

/* A 1P game sounds its own result; a bot-only game sounds a win for either side. */
function playRoundResultSound(view) {
  const label = roundResultLabel(view);
  if (label !== null) sound.play(({ WIN: "win", LOSE: "lose", DRAW: "draw" })[label] ?? "draw");
  else sound.play(view.outcome.winnerBotId === null ? "draw" : "win");
}

/* The counts, the execution info and the settings of the round that has just ended: the next round replaces them on the page. */
function roundRecord(view) {
  return createRoundRecord(view, { config: matchSeries.config, seed: matchSeries.currentSeed,
    definitions: { ...BOT_PARAMETER_DEFINITIONS, ...EXPERIMENTAL_BOT_PARAMETER_DEFINITIONS } });
}

async function finalizeCurrentRound() {
  const input = inputModeActive();
  const sessionId = inputMatchState?.sessionId ?? lastMatchView?.sessionId ?? null;
  const path = input
    ? `${INPUT_MATCH_ENDPOINT}/round?sessionId=${encodeURIComponent(sessionId ?? "")}`
    : "/api/match/round";
  const response = await fetch(path);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? "match round export failed");
  return body;
}

function advanceCurrentMatchPlaybackDeadline(view) {
  const config = matchSeries?.config;
  if (config === undefined || !Number.isFinite(view.metricElapsedMs)) return;
  matchPlaybackDeadlineMs = advanceMatchPlaybackDeadline({
    deadlineMs: matchPlaybackDeadlineMs,
    previousElapsedMs: matchPlaybackElapsedMs,
    elapsedMs: view.metricElapsedMs,
  });
  matchPlaybackElapsedMs = view.metricElapsedMs;
}

function currentMatchPlaybackDelay() {
  return matchSeries === null
    ? 100
    : Math.max(0, matchPlaybackDeadlineMs - performance.now());
}

/* The server has already committed this lock. This is presentation only: it
   paints the verified pre-lock board for a slice of the existing cadence, then
   restores the committed view without delaying the next scheduled request. */
async function presentMatchCommit(view, generation) {
  const durationMs = preLockPreviewDuration(view);
  if (durationMs <= 0) {
    renderMatch(view);
    return true;
  }
  renderMatchPreLockPreview(view);
  await new Promise((resolve) => setTimeout(resolve, durationMs));
  if (generation !== matchGeneration) return false;
  renderMatch(view);
  return true;
}

function preLockPreviewDuration(view) {
  const config = matchSeries?.config;
  const previewed = view.bots.filter((bot) => bot.preLockPreview !== null);
  if (human !== null) return 0;
  if (config?.preLockPreview !== true || previewed.length === 0) return 0;
  const fastestPps = Math.max(...previewed.map((bot) => config[`${bot.id}Parameters`].pps));
  const cadenceMs = 1000 / fastestPps;
  const desiredMs = Math.round(Math.max(80, Math.min(300, cadenceMs * 0.22)));
  // Consume only time already reserved for the next visual lock, so preview ON
  // and OFF retain the same game clock and request cadence.
  return Math.min(desiredMs, currentMatchPlaybackDelay());
}

function renderMatchPreLockPreview(view) {
  for (const bot of view.bots) {
    const preview = bot.preLockPreview;
    if (preview === null) continue;
    const move = canonicalPlacementToGuiMove(preview.placement);
    const overlay = new Map();
    addOverlayPiece(overlay, placementCells(move), move.location.type, true);
    renderMatchField(elements[`match-${bot.id}-field`], preview.board, [], overlay, { rows: MATCH_FIELD_ROWS });
  }
}

/* The failed round ends the series. Its finished rounds stay, so they can still
   be saved and opened; a series without one is dropped. */
function handleMatchError(error) {
  const completedSeries = (matchSeries?.rounds?.length ?? 0) > 0 ? matchSeries : null;
  const failedInputSession = inputMatchState?.sessionId;
  matchClock = setMatchClockRunning(matchClock, false, performance.now());
  matchAutoplay = false;
  matchRunning = false;
  matchStarting = false;
  matchStopped = true;
  preparedSeriesGame = null;
  matchSeries = completedSeries;
  if (matchSeries) matchSeries.failed = true;
  cancelHumanMatchBotStep();
  cancelStartCountdown();
  cancelInputPump();
  clearInputEvents();
  inputMatchState = null;
  if (failedInputSession) void fetch(`${INPUT_MATCH_ENDPOINT}/close`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: failedInputSession }),
  }).catch(() => {});
  stopHumanPlay(lastMatchView);
  elements["match-step"].disabled = true;
  const message = error instanceof Error ? error.message : String(error);
  // An INPUT round that runs out of moves has no winner and no `.ttrm`, so it
  // ends the series here. That is the setting at work, not a fault.
  elements["match-status"].textContent = message.startsWith("MAX TURNS reached")
    ? "手数上限に達したので終了しました。このラウンドは決着なしで、記録には残りません"
    : message;
  setMatchSettingsDisabled(false);
  renderMatchRunButton();
  renderMatchSaveButton();
  renderMatchDetailScope();
}

/* The button's reset: it holds a running match and drops it with its rounds,
   without asking. A round that has just ended is still being put together, so
   that is waited for, and a match that was replaced meanwhile is left alone. */
async function requestMatchReset() {
  const generation = matchGeneration;
  pauseMatchAutoplay();
  renderMatchStatus();
  if (matchRoundFinalization !== null) {
    elements["match-status"].textContent = "ラウンドの記録がまとまるのを待っています";
    await matchRoundFinalization;
    if (generation !== matchGeneration) return;
  }
  sound.play("back");
  resetMatch();
}

/* Clears the arena and explicitly releases any retained bot runtime. In 1P,
   restartCurrentGame preserves the series so only its unfinished game is
   abandoned; RND may replace that game's seed before it is opened again. */
async function resetMatch({ restartCurrentGame = false, rerollRandomSeed = false } = {}) {
  if (matchRoundFinalization !== null) {
    elements["match-status"].textContent = "ラウンドの記録がまとまるのを待っています";
    try {
      await matchRoundFinalization;
    } catch {
      return;
    }
  }
  const preservedSeries = restartCurrentGame ? matchSeries : null;
  if (rerollRandomSeed && preservedSeries !== null && elements["match-random-seed"].checked) {
    const previousSeed = preservedSeries.currentSeed ??
      ((preservedSeries.config.seed + preservedSeries.completed) >>> 0);
    const nextSeed = randomUint32Except(previousSeed);
    preservedSeries.config.seed = (nextSeed - preservedSeries.completed) >>> 0;
    if (preservedSeries.replayMeta?.match !== undefined) {
      preservedSeries.replayMeta.match.seed = preservedSeries.config.seed;
    }
  }
  pauseMatchAutoplay();
  const inputSessionId = inputMatchState?.sessionId ?? lastMatchView?.sessionId ?? null;
  matchRunning = false;
  matchStarting = restartCurrentGame;
  matchStopped = false;
  preparedSeriesGame = null;
  matchSeries = preservedSeries;
  matchRoundStatus = "";
  renderMatchSaveButton();
  matchGeneration += 1;
  cancelHumanMatchBotStep();
  cancelStartCountdown();
  cancelInputPump();
  clearInputEvents();
  inputMatchState = null;
  stopHumanPlay();
  try {
    if (inputSessionId === null) {
      await fetch("/api/match/close", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
    } else {
      await fetch(`${INPUT_MATCH_ENDPOINT}/close`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: inputSessionId }),
      });
    }
  } catch {
    // RESET remains local even if an already-failed transport cannot close.
  }
  cancelMatchPaint();
  lastMatchView = null;
  matchClock = createMatchClock(performance.now());
  lastRenderedMatchClock = "";
  lastRenderedMatchElapsedMs = 0;
  matchPlaybackDeadlineMs = 0;
  matchPlaybackElapsedMs = 0;
  matchComputeRatio = 1;
  matchComputeLimited = false;
  paintMatchClock(performance.now());
  clearMatchArena();
  renderMatchEvaluation();
  renderMatchSummary();
  renderMatchSaveButton();
  setMatchExportMessage(null, "");
  elements["match-status"].textContent = restartCurrentGame ? "やり直しています" : "";
  elements["match-step"].disabled = true;
  elements["match-reset"].disabled = !restartCurrentGame;
  setMatchSettingsDisabled(restartCurrentGame);
  renderMatchRunButton();
  if (restartCurrentGame && matchSeries === preservedSeries && preservedSeries !== null) {
    matchAutoplay = true;
    matchStarting = false;
    await beginSeriesGame();
  }
}

/* The configured 1P Reset key always starts play. During an active series it
   abandons only the unfinished game and retains completed scores; after the
   series ends it opens a fresh series. A random-seed restart rerolls the
   current game, while a manual seed keeps its deterministic queue. */
function requestHumanMatchRestart() {
  // A previous Reset operation may itself be waiting on the replacement
  // match's countdown. Permit another deliberate Reset in that countdown to
  // supersede it; outside a countdown the in-flight guard still prevents
  // duplicate restart work.
  if (humanMatchRestartInFlight !== null && !matchCountingDown()) return;
  const operation = activateHumanMatchReset();
  humanMatchRestartInFlight = operation;
  operation.catch(handleMatchError).finally(() => {
    if (humanMatchRestartInFlight === operation) humanMatchRestartInFlight = null;
  });
}

/* The button plays the game on the boards over and nothing else. During a
   countdown, or once the game has ended, the key's rule opens a new series
   instead, which would drop the score and the rounds before it. */
function matchGameRestartable() {
  return matchRunning && matchSeriesActive() && !matchCountingDown();
}

async function activateHumanMatchReset() {
  if (matchCountingDown()) {
    // Tear down first: resetMatch synchronously invalidates the generation and
    // cancels the visible countdown before its close request is awaited. The
    // original start then unwinds, after which a genuinely fresh series can be
    // opened instead of replaying the same FT-series game.
    const interruptedStart = matchStartInFlight;
    const previousSeed = matchSeries?.currentSeed ?? lastStartedMatchSeed;
    const excludePreviousSeed = elements["match-random-seed"].checked;
    elements["match-status"].textContent = "やり直しています";
    await resetMatch();
    if (interruptedStart !== null) await interruptedStart;
    await startMatch({ excludedRandomSeed: excludePreviousSeed ? previousSeed : null });
    return;
  }
  if (matchStartInFlight !== null) await matchStartInFlight;
  if (matchRoundFinalization !== null) await matchRoundFinalization;
  if (!matchSeriesActive()) {
    const previousSeed = matchSeries?.currentSeed ?? lastStartedMatchSeed;
    await startMatch({
      excludedRandomSeed: elements["match-random-seed"].checked ? previousSeed : null,
    });
    return;
  }
  await resetMatch({ restartCurrentGame: true, rerollRandomSeed: true });
}

// Before a round starts, the header names the bot picked in the selector.
function renderIdleMatchName(side) {
  renderMatchName(side, elements[`${side}-bot`].value);
}

/* The header has one line for a side, so it carries the short name and the full
   one rides on the title. */
function renderMatchName(side, botType) {
  const label = botLabelFor(botType);
  const name = shortBotLabel(label);
  elements[`match-${side}-name`].textContent = name;
  renderMatchNameTitle(side, { label });
  elements[`match-${side}-metrics-name`].textContent = name;
}

/* The title of a name: the full one, and under it what the bot did in the round (`renderInputExecutionTooltip`). */
function renderMatchNameTitle(side, part) {
  const { label, execution } = Object.assign(matchNameTitles[side], part);
  const title = execution === "" ? label : `${label}\n\n${execution}`;
  const node = elements[`match-${side}-name`];
  if (node.title !== title) node.title = title;
}

/* "Sold Slear 1.7 — real spawn entry and spawn block-out root (current champion)" is Sold Slear 1.7.
   The CC2 lines share their first words, so those keep what tells them apart. */
function shortBotLabel(label) {
  const plain = label.replace(/ \((?:deterministic port|former champion|current champion)\)/, "");
  return plain.startsWith("CC2") ? plain : plain.split(" — ")[0];
}

function sideName(side) {
  return side === "left" ? "LEFT" : "RIGHT";
}

/* The names a match is shown and saved under. A bot playing itself is told
   apart by its side. */
function matchPlayerNames() {
  const [left, right] = BOT_SIDES.map((side) =>
    shortBotLabel(botLabelFor(matchSeries?.config?.[side] ?? elements[`${side}-bot`].value)));
  return left === right ? { left: `${left} (left)`, right: `${right} (right)` } : { left, right };
}

/* The boards of the last match give way to the scene, and its record stays until the next one starts. */
function takeReplayScene(positions) {
  if (matchSeriesActive() || matchStartInFlight !== null) return;
  matchStart = positions;
  cancelRoundResultHold();
  clearMatchArena();
  renderMatchDetailScope();
  renderMatchOrigin();
  selectMode("match");
  elements["match-run"].focus({ preventScroll: true });
}

function dropReplayScene() {
  matchStart = null;
  // What was on the boards before the scene: the last match, or nothing.
  if (startOnBoards && lastMatchView !== null) paintMatchView(lastMatchView);
  else if (startOnBoards) clearMatchArena();
  renderMatchOrigin();
  // The button that was just pressed is hidden now.
  elements["match-run"].focus({ preventScroll: true });
}

/* The strip above the boards, and what the start changes in the settings beside it. */
function renderMatchOrigin() {
  elements["match-origin"].hidden = matchStart === null;
  elements["match-origin-detail"].textContent = matchStart === null ? "" : startPositionText(matchStart);
  renderExecutionScopeNotes();
  renderBotSettingsSummary("left");
  renderTurnIndicator();
  renderMatchStrip();
}

function clearMatchArena() {
  for (const side of BOT_SIDES) {
    renderIdleMatchName(side);
    // Drop the last round's diagnostics tooltip and its cache key together, so the
    // next round's first diagnostics repaint the title even if they match the old ones.
    renderInputExecutionTooltip(side, null);
    elements[`match-${side}-score`].textContent = "";
    renderClearInfo(`match-${side}`, 0, 0, "");
    renderGarbageGauge(elements[`match-${side}-gauge`], [], `${side} bot`);
    for (const id of ["field", "hold", "next", "metrics", "rate-left", "rate-right"]) {
      elements[`match-${side}-${id}`].replaceChildren();
    }
  }
  renderIdleMatchFields();
}

function pauseMatchAutoplay() {
  cancelRoundResultHold();
  if (!matchAutoplay) return;
  matchAutoplay = false;
  cancelHumanMatchBotStep();
  cancelStallLock();
  if (inputModeActive()) {
    cancelInputPump();
    clearInputEvents({ releaseHeld: true });
  }
  pieceRepeat.endAll();
  matchClock = setMatchClockRunning(matchClock, false, performance.now());
  renderMatchRunButton();
}

/* A series is over once either side reaches the configured FT score, or after
   its one round without 先取（FT）: the run button then goes back to offering a fresh START MATCH rather than a resume. */
function matchSeriesActive() {
  return matchSeries !== null && !matchSeries.failed && matchSeriesWinner() === null;
}

/* One button covers the whole match lifecycle: start, pause, resume. An
   in-flight step is left to finish; it simply does not schedule a successor. */
function toggleMatchRun() {
  if (matchStarting || matchRoundFinalization !== null || seriesGamePreparing()) return;
  if (!matchSeriesActive()) {
    sound.play("confirm");
    startMatch();
    return;
  }
  if (matchAutoplay) {
    sound.play("pause");
    pauseMatchAutoplay();
    renderMatchStatus();
    return;
  }
  sound.play("confirm");
  matchAutoplay = true;
  matchStopped = false;
  // A player's Space must not stay on this button when the match ends.
  if (selectedHumanSide() !== null) elements["match-run"].blur();
  matchPlaybackDeadlineMs = performance.now();
  matchClock = setMatchClockRunning(matchClock, true, performance.now());
  renderMatchRunButton();
  if (!matchRunning) {
    beginSeriesGame().catch(handleMatchError);
    return;
  }
  if (inputModeActive()) {
    armStallLock();
    requestInputPump(0);
    return;
  }
  if (human === null) stepMatch();
  else {
    armStallLock();
    scheduleHumanMatchBotStep(lastMatchView);
  }
}

/* The round line survives a pause: a trailing step still lands after the press,
   and the strip beside it is what says the match is paused. */
function renderMatchStatus() {
  // PPS BAND AUTO fell back during the round: the side now plays as with the band off (tooltip has the move).
  const fallback = (lastMatchView?.bots ?? []).filter((bot) => bot.inputExecution?.ppsBandAuto === "fallback" || bot.rg?.auto === "fallback")
    .map((bot) => `${sideName(bot.id)}: RG-CB 失敗 → PPS BAND AUTO OFF の動きに切替`);
  const parts = [matchRoundStatus, ...fallback].filter((part) => part !== "");
  // A stopped match says why; a frame painted after the stop must not replace that.
  if (!matchStopped) elements["match-status"].textContent = parts.join(" · ");
  renderMatchStrip();
}

function renderMatchRunButton() {
  const button = elements["match-run"];
  const active = matchSeriesActive();
  const state = !active ? "start" : matchAutoplay ? "running" : "paused";
  button.dataset.state = state;
  button.textContent = { start: matchSeries === null ? "▶ 対戦を開始" : "▶ 新しい対戦",
    running: "一時停止", paused: "▶ 再開" }[state];
  button.setAttribute("aria-pressed", String(state === "running"));
  button.disabled = matchStarting || matchRoundFinalization !== null || seriesGamePreparing();
  setMatchGoesOn(active);
  renderTurnIndicator();
  renderMatchStrip();
}

/* The strip under the boards says what the match is doing, which round it is on
   and, once it is over, who won. It stays until the next match starts, also in
   a match between bots, whose boards show no result band. */
function renderMatchStrip() {
  const { state, label, title, detail = null } = matchStripView();
  elements["match-strip"].dataset.state = state;
  elements["match-strip"].hidden = state === "idle" && !matchStarting;
  setNodeText(elements["match-strip-state"], label);
  setNodeText(elements["match-strip-title"], title);
  if (detail !== null) setNodeText(elements["match-status"], detail);
  const unsaved = state === "running" || state === "starting" || state === "next" ? 0 : unsavedMatchRounds();
  elements["match-strip-unsaved"].hidden = unsaved === 0;
  setNodeText(elements["match-strip-unsaved"], unsaved === 0 ? "" : `未保存 ${unsaved}ラウンド`);
  // A step moves a paused match by hand; a 1P match on the legacy path has none.
  const canStep = state === "paused" && matchRunning && (inputModeActive() || human === null);
  elements["match-step"].hidden = !canStep;
  elements["match-step"].disabled = !canStep || matchStepGeneration === matchGeneration || inputMatchState?.inFlight === true;
  elements["match-restart-game"].hidden = selectedHumanSide() === null || !matchRunning;
  elements["match-restart-game"].disabled = !matchGameRestartable();
  offerRecentMatch();
}

function matchStripView() {
  const series = matchSeries;
  if (series !== null && matchSeriesWinner() !== null) return matchResultView(series);
  const round = series === null ? "" : series.config.singleRound === true ? "1戦のみ" : `ラウンド${series.completed + 1} · FT${series.config.firstTo}`;
  if (matchStopped) {
    return { state: "stopped", label: "停止",
      title: (series?.completed ?? 0) > 0 ? `${series.completed}ラウンドまで終了` : "" };
  }
  if (series === null) return { state: "idle", label: matchStarting ? "準備中" : "開始前", title: "" };
  if (matchStarting || matchCountingDown()) return { state: "starting", label: "準備中", title: round };
  if (!matchAutoplay) return { state: "paused", label: "一時停止", title: round };
  if (matchRunning) return { state: "running", label: "対戦中", title: round };
  return matchRoundFinalization !== null
    ? { state: "next", label: "記録中", title: round }
    : { state: "next", label: "次のラウンドへ", title: round };
}

function matchResultView(series) {
  const { winnerBotId, reason, humanSide, elapsedMs } = series.lastResult;
  const names = matchPlayerNames(), seconds = Number.isFinite(elapsedMs) ? `${(elapsedMs / 1000).toFixed(1)}秒` : null;
  if (winnerBotId === null) {
    return { state: "finished", label: "対戦終了", title: "引き分け",
      detail: [seconds, /top-?out/.test(reason ?? "") ? "両者のトップアウト" : reason === "max-turns" ? "手数上限" : null].filter((part) => part !== null).join(" · ") };
  }
  const [won, lost] = winnerBotId === "left" ? [series.leftWins, series.rightWins] : [series.rightWins, series.leftWins];
  const loser = winnerBotId === "left" ? "right" : "left";
  const how = /top-?out/.test(reason ?? "") ? "トップアウト" : reason === "no-suggested-move" ? "手なし" : null;
  const cause = how === null ? null
    : `${humanSide === null ? sideName(loser) : loser === humanSide ? "自分" : "相手"}の${how}`;
  return { state: "finished", label: "対戦終了", title: `${names[winnerBotId]} の勝ち ${won} – ${lost}`,
    detail: [`最後はラウンド${series.completed}`, seconds, cause]
      .filter((part) => part !== null).join(" · ") };
}

// The strip follows every painted frame, so an unchanged text is left alone.
function setNodeText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

/* The empty REPLAY tab offers the match that was just played, as long as it has
   a round the tab can open. */
function offerRecentMatch() {
  let title = null;
  if (matchSeries !== null && matchSeries.rounds.length > 0 && replayOpenBlockedReason() === "") {
    const names = matchPlayerNames();
    title = `${names.left} ${matchSeries.leftWins} – ${matchSeries.rightWins} ${names.right}`;
  }
  if (title === recentMatchTitle) return;
  recentMatchTitle = title;
  setRecentMatch(title);
}

function closeMatchSettingsOutside(event) {
  const disclosure = elements["match-settings-disclosure"];
  if (disclosure.open && !disclosure.contains(event.target)) disclosure.open = false;
}

/* The sheet can be open with the focus on the page, so this listens for the
   whole window. A dialog above it takes its own Escape first. */
function closeMatchSettingsOnEscape(event) {
  const disclosure = elements["match-settings-disclosure"];
  if (event.key !== "Escape" || mode !== "match" || !disclosure.open) return;
  if (document.querySelector("dialog[open]") !== null) return;
  event.preventDefault();
  event.stopPropagation();
  disclosure.open = false;
  disclosure.querySelector("summary").focus();
}

/* The completed rounds a save would still write. A match whose rules rule the
   file out has none. */
function unsavedMatchRounds() {
  if (matchSeries === null || ttrmSaveBlockedReason() !== "") return 0;
  const rounds = selectedExportFormat() === "ttrm"
    ? matchSeries.rounds.filter((round) => round.executedTtrm?.text)
    : matchSeries.rounds;
  return Math.max(0, rounds.length - (matchSeries.savedRounds ?? 0));
}

function renderMatchPath() {
  elements["match-path"].value = inputModeSelected() ? "ttrm" : "json";
}

/* Only a human player needs the key bindings under the boards. */
function renderMatchKeyLine() {
  const key = (action) => formatKeyCode(humanControls.keys[action]);
  elements["match-restart-key"].textContent = key("Reset");
  elements["match-key-line"].textContent = selectedHumanSide() === null
    ? ""
    : [`${key("MoveLeft")} ${key("MoveRight")} 移動`, `${key("SoftDrop")} ソフトドロップ`, `${key("HardDrop")} ハードドロップ`,
      `${key("RotateLeft")} 左回転`, `${key("RotateRight")} 右回転`, `${key("Rotate180")} 180度`,
      `${key("Hold")} ホールド`, `${key("Reset")} やり直す`].join("　");
}

/* The score takes the VS mark's place between the two fields, so which side is
   ahead reads from where the boards are. Before a series it stays a plain VS. */
function renderMatchSummary() {
  const started = matchSeries !== null;
  elements["match-score-vs"].hidden = started;
  elements["match-score-wins"].hidden = !started;
  elements["match-score-first-to"].hidden = !started;
  elements["match-score-draws"].hidden = !started || matchSeries.draws === 0;
  const progress = elements["match-score-progress"];
  if (progress) progress.hidden = !started;
  const board = elements["match-score-wins"]?.parentElement;
  if (board?.dataset) delete board.dataset.matchPoint;
  if (started) {
    const firstTo = matchSeries.config.firstTo;
    elements["match-score-wins"].textContent = `${matchSeries.leftWins} - ${matchSeries.rightWins}`;
    elements["match-score-first-to"].textContent = matchSeries.config.singleRound === true ? "1戦のみ" : `FT${firstTo}`;
    elements["match-score-draws"].textContent = `引き分け ${matchSeries.draws}`;
    if (progress) {
      renderFtProgress(progress, {
        leftWins: matchSeries.leftWins,
        rightWins: matchSeries.rightWins,
        firstTo,
        humanSide: matchSeries.config.humanSide ?? null,
        compact: true,
      });
    }
    const isMatchPoint = matchSeriesWinner() === null && firstTo > 1
      && (matchSeries.leftWins === firstTo - 1 || matchSeries.rightWins === firstTo - 1);
    if (isMatchPoint && board?.dataset) board.dataset.matchPoint = "true";
  }
  renderMatchSaveButton();
  // A new or dropped series has other rounds, or none.
  renderMatchDetailScope();
  renderExperimentNote();
}

/* The format is decided by the execution path the rounds were played on, not by
   the person saving them, so one button carries it. A started series answers for
   its own rounds even after the toggle moves again; before that the toggle is
   the only claim there is. */
function selectedExportFormat() {
  if (matchSeries !== null) return inputModeActive() ? "ttrm" : "json";
  return inputModeSelected() ? "ttrm" : "json";
}

// Resolves to true only once the file was handed to the browser.
function saveMatchExport() {
  return selectedExportFormat() === "ttrm" ? saveMatchTtrm() : saveMatchReplay();
}

/* The 1P rules that keep a TTRM INPUT round out of `.ttrm`, or "" when none
   does. Before a series starts the toggles are the only claim there is; a
   started series answers for the rounds it was actually started with. */
// The INPUT rule that keeps a round out of `.ttrm`, and with it out of the REPLAY tab.
function inputReplayBlockingRule() {
  if (selectedExportFormat() !== "ttrm") return "";
  const started = matchSeries !== null && inputModeActive();
  const playing = selectedHumanSide() !== null;
  const turn = started ? matchSeries.config.turnMatch?.enabled === true : turnMatchSelected() && playing;
  const stall = started ? matchSeries.config.stallLock.enabled === true
    : elements["match-stall-lock"].checked && playing;
  const handicap = started ? matchSeries.config.handicap?.enabled === true : handicapSettings().enabled;
  const start = started ? matchSeries.config.startPositions !== undefined : matchStart !== null;
  return start ? "start" : turn ? "turn" : stall ? "stall" : handicap ? "handicap" : "";
}

function ttrmSaveBlockedReason() {
  return {
    start: "リプレイの局面から始めた実時間対戦は .ttrm に保存できません",
    turn: "ターン勝負の実時間対戦は落下を止めて実行するため .ttrm に保存できません",
    stall: "ストール判定を使った実時間対戦は .ttrm に保存できません",
    handicap: "1Pハンデ（初期ガベージ）を使った実時間対戦は .ttrm に保存できません",
  }[inputReplayBlockingRule()] ?? "";
}

function replayOpenBlockedReason() {
  return {
    start: "リプレイの局面から始めた実時間対戦はリプレイで開けません",
    turn: "ターン勝負の実時間対戦はリプレイで開けません",
    stall: "ストール判定を使った実時間対戦はリプレイで開けません",
    handicap: "1Pハンデ（初期ガベージ）を使った実時間対戦はリプレイで開けません",
  }[inputReplayBlockingRule()] ?? "";
}

/* A rule that rules out `.ttrm` renames the button itself, so the reason reads
   without a hover; the full sentence stays on its title. Merely having nothing
   to save yet leaves the label alone and says nothing. */
function renderMatchSaveButton() {
  const button = elements["match-save-replay"];
  const format = selectedExportFormat();
  const blocked = ttrmSaveBlockedReason();
  const replayBlocked = replayOpenBlockedReason();
  elements["match-open-replay"].textContent = replayBlocked !== "" ? "リプレイ不可" : "リプレイで見る";
  setMatchExportButton(elements["match-open-replay"],
    replayBlocked !== "" ? replayBlocked
      : matchRoundFinalization !== null || (matchSeries?.rounds?.length ?? 0) === 0 ? null
      : "",
    "完了したラウンドを REPLAY タブで開きます");
  // The report needs no replay file, so no rule of the match keeps it back.
  setMatchExportButton(elements["match-copy-report"],
    (matchSeries?.roundRecords?.length ?? 0) === 0 ? null
      : matchRoundFinalization !== null ? "対局の記録をまとめています"
      : "",
    "押すと、終わったラウンドの結果・設定・bot の動作情報を文章でコピーします（開発者へのフィードバック用）");
  // The button is the score between the boards, which is there without a record too.
  elements["match-copy-report"].hidden = false;
  button.dataset.format = format;
  button.textContent = blocked !== "" ? ".ttrm 保存不可" : format === "ttrm" ? ".ttrm を保存" : ".json を保存";
  const busy = matchSaveInFlight ? "保存中です"
    : matchRoundFinalization !== null ? "対局の記録をまとめています"
    : "";
  if (format === "ttrm") {
    const ready = (matchSeries?.rounds ?? []).some((round) => round.executedTtrm?.text);
    setMatchExportButton(button,
      busy !== "" ? busy : blocked !== "" ? blocked : !ready ? null : "",
      "実際に消費した入力を検証済みの .ttrm として保存します");
    return;
  }
  const hasCurrent = matchRunning && (lastMatchView?.turnNumber ?? 0) > 0;
  const hasCompleted = (matchSeries?.rounds?.length ?? 0) > 0;
  setMatchExportButton(button,
    busy !== "" ? busy
      : !(hasCurrent || hasCompleted) ? null
      : "",
    "この対局の記録を .json ファイルで保存します");
}

/* No record yet hides the action. A rule or a pending write keeps its
   explanation visible via aria-disabled and the click handler honours it. */
function setMatchExportButton(button, blockedReason, enabledTitle) {
  const explained = blockedReason !== "" && blockedReason !== null;
  button.hidden = blockedReason === null;
  button.disabled = blockedReason === null;
  button.setAttribute("aria-disabled", String(explained));
  button.title = blockedReason === "" ? enabledTitle : blockedReason ?? "";
}

/* Export results report next to the export buttons, not in match-status: that
   line carries the round state and renderMatchStatus overwrites it on the next
   step, which would silently erase the record of a save. */
function setMatchExportMessage(state, text) {
  const message = elements["match-export-message"];
  message.textContent = text;
  message.title = text;
  message.hidden = text === "";
  if (state === null) delete message.dataset.state;
  else message.dataset.state = state;
}

async function saveMatchReplay() {
  if (matchSaveInFlight || matchSeries === null) return;
  matchSaveInFlight = true;
  setMatchExportMessage(null, ".json を保存しています…");
  renderMatchSaveButton();
  try {
    if (matchRoundFinalization !== null) await matchRoundFinalization;
    if (matchSeries === null) { setMatchExportMessage(null, ""); return; }
    const rounds = [...matchSeries.rounds];
    const completed = rounds.length;
    if (!inputModeActive() && matchRunning && (lastMatchView?.turnNumber ?? 0) > 0) {
      rounds.push({ ...(await finalizeCurrentRound()), index: rounds.length });
    }
    if (rounds.length === 0) { setMatchExportMessage(null, ""); return; }
    const replay = matchReplayDocument(rounds);
    const text = JSON.stringify(replay, null, 2);
    const seed = replay.meta.match?.seed ?? matchSeries.config.seed;
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
    const name = `s2-match-${seed}-${stamp}.json`;
    const blob = new Blob([text], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    matchSeries.savedRounds = completed;
    setMatchExportMessage("saved", `保存しました: ${name}（${rounds.length}ラウンド）`);
    return true;
  } catch (error) {
    // Only the save failed: the match and its completed rounds stay, so it can
    // be tried again. handleMatchError would end it.
    setMatchExportMessage("failed", `保存できませんでした: ${error.message}`);
  } finally {
    matchSaveInFlight = false;
    renderMatchSaveButton();
    renderMatchStrip();
  }
}

/* The finished rounds as one text. Where the browser does not let the page write to the clipboard, the text is saved as a file. */
async function copyMatchReport() {
  if (matchSeries === null || matchSeries.roundRecords.length === 0) return;
  const { config, roundRecords: records, leftWins, rightWins, draws } = matchSeries;
  const date = new Date();
  try {
    const text = buildMatchReport({ date, build: pageBuild(), config, names: matchPlayerNames(),
      labels: { left: botLabelFor(config.left), right: botLabelFor(config.right) },
      score: { left: leftWins, right: rightWins, draws }, records });
    try {
      await navigator.clipboard.writeText(text);
      setMatchExportMessage("saved", `対戦結果をコピーしました（${records.length}ラウンド）`);
    } catch {
      const stamp = date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
      const name = `s2-match-report-${config.seed}-${stamp}.txt`;
      const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      setMatchExportMessage("saved", `コピーできなかったので、ファイルに保存しました: ${name}（${records.length}ラウンド）`);
    }
  } catch (error) {
    setMatchExportMessage("failed", `テキストにできませんでした: ${error.message}`);
  }
}

/* The build as scripts/build-pages.mjs writes it into the hosted page; null on the local server. */
function pageBuild() {
  const content = document.querySelector('meta[name="s2-build"]')?.content;
  return content === undefined ? null : JSON.parse(content);
}

function matchReplayDocument(rounds) {
  const meta = {
    gamemode: "s2-bot-match",
    ...(structuredClone(matchSeries.replayMeta ?? {})),
    origin: "s2-bot-match/1",
    version: 1,
    parseMs: 0,
  };
  return { $schema: MATCH_REPLAY_SCHEMA, meta, rounds };
}

/* Opens the completed rounds in the REPLAY tab without a file, as the file
   SAVE would write, minus a round still in play. INPUT rounds go through the
   same `.ttrm` import a saved file does; the others are synthetic ReplayIR. */
async function openMatchReplay() {
  if (matchSeries === null) return;
  if (matchRoundFinalization !== null) await matchRoundFinalization;
  if (matchSeries === null || matchSeries.rounds.length === 0) return;
  const seed = matchSeries.replayMeta?.match?.seed ?? matchSeries.config.seed;
  const name = `s2-match-${seed}（直前の対戦）`;
  if (selectedExportFormat() === "ttrm") {
    // A round without a record and the rounds over the limit are left out, and their evaluations with them.
    const kept = matchSeries.rounds.flatMap((round, index) => (round.executedTtrm?.text
      ? [{ record: round.executedTtrm, evaluations: matchSeries.roundEvaluations[index] ?? null }] : []));
    const records = kept.map(({ record }) => record);
    if (records.length === 0) return;
    const replay = latestInputReplayWithinLimit(records, matchPlayerNames());
    if (replay === null) {
      setMatchExportMessage("failed", `リプレイで開けません: 1ラウンドの記録が読み込み上限 ${MATCH_REPLAY_IMPORT_LIMIT / (1024 * 1024)}MB を超えています`);
      return;
    }
    const scope = replay.rounds < records.length ? ` · 最後の${replay.rounds}ラウンド（全${records.length}）` : "";
    showReplayTab();
    openReplayFile(new File([replay.text], `${name}${scope}`), { evaluations: kept.slice(records.length - replay.rounds).map((round) => round.evaluations) });
    return;
  }
  const replay = structuredClone(matchReplayDocument([...matchSeries.rounds])), evaluations = [...matchSeries.roundEvaluations];
  showReplayTab();
  openReplayDocument(replay, name, { evaluations });
}

/* The `.ttrm` importer refuses text over MAX_TTRM_TEXT_LENGTH on both hosts
   (src-js/replay/ttrm-parser.mjs). A long series drops its oldest rounds until
   the rest fits, so the button still opens what it can. */
const MATCH_REPLAY_IMPORT_LIMIT = 8 * 1024 * 1024;

function latestInputReplayWithinLimit(records, names = null) {
  for (let first = 0; first < records.length; first += 1) {
    const text = JSON.stringify(aggregateInputTtrm(records.slice(first), names));
    if (text.length <= MATCH_REPLAY_IMPORT_LIMIT) return { text, rounds: records.length - first };
  }
  return null;
}

/* A replay file dropped anywhere on the page opens in the REPLAY tab, as the
   tab's own file picker would. Any other dropped file is refused, rather than
   letting the browser navigate away from the GUI to show it. */
const REPLAY_DROP_EXTENSION = /\.(ttrm|json)$/i;

function draggedFiles(event) {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

function handleReplayFileDragOver(event) {
  if (!draggedFiles(event)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "copy";
}

function handleReplayFileDrop(event) {
  if (!draggedFiles(event)) return;
  event.preventDefault();
  const file = Array.from(event.dataTransfer.files ?? []).find((entry) => REPLAY_DROP_EXTENSION.test(entry.name));
  if (file === undefined) return;
  showReplayTab();
  openReplayFile(file, { latestRound: false });
}

// Keyboard focus would otherwise stay on the button inside the now-hidden MATCH panel.
function showReplayTab() {
  selectMode("replay");
  elements["mode-tab-replay"].focus();
}

/* Before a start the boards are empty, or show what the match will start from. */
function renderIdleMatchFields() {
  startOnBoards = matchStart !== null;
  for (const side of BOT_SIDES) {
    const start = matchStart?.[side] ?? null;
    const overlay = new Map();
    if (start !== null) addOverlayPiece(overlay, placementCells({ location: { type: start.current, orientation: "north", x: 4, y: 21 } }), start.current, false);
    renderMatchField(elements[`match-${side}-field`], boardFromCells(start?.board ?? "_".repeat(400)), [], overlay, { rows: MATCH_FIELD_ROWS });
    renderMatchMetrics(side, EMPTY_MATCH_METRICS, 0);
    if (start === null) continue;
    renderMini(elements[`match-${side}-hold`], start.hold);
    renderNextList(elements[`match-${side}-next`], start.next.slice(0, 5));
    renderGarbageGauge(elements[`match-${side}-gauge`], start.garbage, `${side} bot`);
    renderClearInfo(`match-${side}`, start.b2b, start.combo, "");
  }
}

async function saveMatchTtrm() {
  if (matchSaveInFlight || matchSeries === null || !inputModeActive()) return;
  if (matchSeries.config.stallLock.enabled) return;
  matchSaveInFlight = true;
  setMatchExportMessage(null, ".ttrm を保存しています…");
  renderMatchSaveButton();
  try {
    if (matchRoundFinalization !== null) await matchRoundFinalization;
    if (matchSeries === null) return;
    const records = matchSeries.rounds
      .map((round) => round.executedTtrm)
      .filter((record) => record?.text);
    if (records.length === 0) throw new Error("終わったラウンドがまだありません");
    const file = aggregateInputTtrm(records, matchPlayerNames());
    const text = JSON.stringify(file, null, 2);
    const seed = matchSeries.replayMeta?.match?.seed ?? matchSeries.config.seed;
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
    const name = `s2-input-match-${seed}-${stamp}.ttrm`;
    const blob = new Blob([text], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    matchSeries.savedRounds = records.length;
    setMatchExportMessage("saved", `保存しました: ${name}（${records.length}ラウンド）`);
    return true;
  } catch (error) {
    // Only the save failed, as in saveMatchReplay: the match goes on.
    setMatchExportMessage("failed", `保存できませんでした: ${error.message}`);
  } finally {
    matchSaveInFlight = false;
    renderMatchSaveButton();
    renderMatchStrip();
  }
}

/* `names` are the players as the match shows them, by side. A round's own record
   carries the bot's id there, which says nothing to somebody opening the file. */
function aggregateInputTtrm(records, names = null) {
  const files = records.map((record) => JSON.parse(record.text));
  const first = files[0];
  const users = new Map();
  const rounds = [];
  const provenance = [];
  for (const [index, file] of files.entries()) {
    for (const user of file.users ?? []) if (!users.has(user.id)) users.set(user.id, structuredClone(user));
    rounds.push(...(file.replay?.rounds ?? []).map((round) => structuredClone(round)));
    provenance.push(structuredClone(records[index].provenance ?? null));
  }
  if (names !== null) {
    for (const player of [...users.values(), ...rounds.flat()]) {
      const name = names[player.id];
      if (name === undefined) continue;
      player.username = name;
      if (player.replay?.options !== undefined) player.replay.options.username = name;
    }
  }
  const firstProvenance = provenance.find((value) => value !== null) ?? {};
  // The native TETR.IO match viewer reads this before it opens any round.
  const leaderboard = [...users.values()].map(({ id, username }, naturalorder) => {
    const played = rounds.flatMap(round => round.filter(player => player.id === id));
    const lifetime = played.reduce((sum, player) => sum + player.lifetime, 0);
    const stats = Object.fromEntries(['apm', 'pps', 'vsscore'].map(key => [key,
      lifetime === 0 ? 0 : played.reduce((sum, player) => sum + player.stats[key] * player.lifetime, 0) / lifetime,
    ]));
    return { id, username, active: true, naturalorder,
      wins: played.filter(player => player.active && player.alive).length, stats };
  });
  return {
    version: first.version,
    gamemode: first.gamemode ?? "league",
    users: [...users.values()],
    replay: { leaderboard, rounds },
    meta: {
      origin: firstProvenance.origin ?? "s2-bot-lab-generated",
      executionProfile: firstProvenance.profile ?? INPUT_EXECUTION_PROFILE,
      verification: firstProvenance.verification ?? null,
      releaseEvidence: firstProvenance.releaseEvidence === true,
      provenance,
    },
  };
}

/* The side that has the wins it needs, "draw" after a draw in a match of one round, or null while more rounds can come. */
function matchSeriesWinner() {
  if (matchSeries === null) return null;
  const { firstTo, singleRound } = matchSeries.config;
  if (matchSeries.leftWins >= firstTo) return "left";
  if (matchSeries.rightWins >= firstTo) return "right";
  return singleRound === true && matchSeries.completed > 0 ? "draw" : null;
}

function setMatchSettingsDisabled(disabled) {
  for (const id of [
    "left-bot", "right-bot", "left-bot-settings", "right-bot-settings",
    "match-fair-comparison", "match-pre-lock-preview", "match-ttrm-compatible", "match-time-progression", "match-no-gravity", "match-network-delay", "match-seed", "match-max-turns", "match-unlimited-turns",
    "match-first-to", "match-first-to-count", "match-seed-fixed", "match-turns-limited",
    "match-stall-lock", "match-handicap-garbage", "match-turn-match", "match-turn-order",
    "match-path", "match-origin-clear",
  ]) elements[id].disabled = disabled;
  elements["match-max-turns"].disabled = disabled || elements["match-unlimited-turns"].checked;
  syncRandomSeedControl(disabled);
  syncFirstToControl(disabled);
  syncStallLockControl(disabled);
  syncTurnMatchControl(disabled);
  syncHumanMatchControls(disabled);
}

/* FAIR COMPARISON has no meaning once a person is playing one of the sides:
   it removes CPU contention between two timed searches by fixing both sides at
   1 PPS. Pin it off rather than silently ignoring it. */
function syncHumanMatchControls(matchSettingsDisabled = false) {
  const playing = selectedHumanSide() !== null;
  const inputMode = inputModeSelected() || (matchRunning && inputModeActive());
  if (playing || inputMode) {
    elements["match-fair-comparison"].checked = false;
  }
  elements["match-fair-comparison"].disabled = matchSettingsDisabled || playing || inputMode;
  elements["match-pre-lock-preview"].disabled = matchSettingsDisabled || inputMode;
  /* The escalating rules are applied by the input path's referee Engine; the
     legacy final-placement path runs neither natural gravity nor that Engine,
     so the switch has nothing to act on there and is not shown. */
  elements["match-time-progression"].disabled = matchSettingsDisabled || !inputMode;
  const turnMatch = elements["match-turn-match"].checked && playing;
  elements["match-no-gravity"].disabled = matchSettingsDisabled || !inputMode || turnMatch;
  elements["match-no-gravity"].title = turnMatch
    ? "ターン勝負はもともと落下を止めて進むため、この設定は適用されません"
    : "ミノは自分では落ちず、置くまで固定されません。BOTは PPS 制限の時刻に置きます。";
  elements["match-network-delay"].disabled = matchSettingsDisabled || !inputMode || turnMatch;
  elements["match-network-delay-frames"].disabled = elements["match-network-delay"].disabled || !elements["match-network-delay"].checked;
  elements["match-step"].title = inputMode
    ? "TTRM INPUT は固定の実入力プロファイルで1フレームずつ進みます"
    : playing
      ? "1P対戦では自分のハードドロップが手番を進めます"
      : "";
  syncInputBotOptions();
  syncTurnMatchControl(matchSettingsDisabled);
  renderExecutionScopeNotes();
}

/* A bot the selected execution path cannot run is greyed on the picker instead
   of staying selectable and being refused at START. The roster keeps its shape
   on both paths, so turning TTRM INPUT off brings the same names back, and a
   bot this build does not have at all stays unavailable either way. */
function syncInputBotOptions() {
  const inputMode = inputModeSelected() || (matchRunning && inputModeActive());
  for (const side of BOT_SIDES) {
    for (const option of elements[`${side}-bot`].options) {
      const inputRoute = inputMode && option.dataset.inputUnavailable !== undefined;
      const unavailable = (inputRoute ? option.dataset.inputUnavailable : option.dataset.unavailable) === "true";
      const inadmissible = inputMode && !inputBotAdmitted(side, option.value);
      const inputOnly = !inputMode && option.dataset.inputOnly === "true";
      option.disabled = unavailable || inadmissible || inputOnly;
      option.title = inadmissible && !unavailable
        ? "TTRM INPUT では使えません（実入力の対応Botではありません）"
        : inputOnly && !unavailable ? "固定探索 .json では使えません（実時間 .ttrm の対戦だけで使えます）"
        : (inputRoute ? option.dataset.inputReason : option.dataset.reason) ?? "";
    }
  }
}

/* Only the settings of the selected execution path are shown; the note under
   the pull-down states the path in words. A control that is off for another
   reason (a match is running, a person plays, a turn match) stays visible.

   The whole row ships closed behind one disclosure, so its bar also carries the
   values it is hiding: a folded row must not take its state with it, and the
   execution path is the one setting that decides what the export writes. The
   1P rule notes are rendered in the human settings dialog instead. */
function renderExecutionScopeNotes() {
  const inputMode = inputModeSelected() || (matchRunning && inputModeActive());
  const playing = selectedHumanSide() !== null;
  const turnMatch = elements["match-turn-match"].checked && playing;
  const on = (id) => elements[id].checked;
  // One line for each setting: what it does as it stands. The whole of it is the title of its row.
  const blocking = matchStart !== null ? "リプレイの局面" : turnMatch ? "ターン勝負" : on("match-stall-lock") && playing ? "ストール判定" : on("match-handicap-garbage") && playing ? "1P の初期ガベージ" : null;
  elements["match-execution-note"].textContent = !inputMode ? "1手ずつ固定の探索量で進み、.json に保存します"
    : blocking !== null ? `${blocking}を使うため、.ttrm に保存できません`
    : "実時間で進み、実際の入力を .ttrm に保存します";
  elements["match-realtime-settings"].hidden = !inputMode;
  elements["match-legacy-settings"].hidden = inputMode;
  elements["match-time-progression-note"].textContent = on("match-time-progression")
    ? "120秒から落下が、180秒から火力が上がり続けます"
    : "落下も火力も、開始時のまま変わりません";
  elements["match-no-gravity-note"].textContent = turnMatch ? "ターン勝負では使いません（もともと落ちません）"
    : on("match-no-gravity") ? "置くまで落ちず、固定されません（両側）"
    : "ミノは自然に落ち、接地すると固定されます";
  elements["match-network-delay-note"].textContent = turnMatch ? "ターン勝負では使いません（時間で進みません）"
    : on("match-network-delay") ? "この frame 数だけ遅れて届きます（両側）"
    : "攻撃はすぐ届きます（TETR.IO は 29 frame 前後）";
  elements["match-legacy-note"].textContent = playing ? "You (1P) の対戦では使いません" : "交互に計算し、両側を 1 PPS に固定します";
  elements["match-first-to-note"].textContent = on("match-first-to") ? "先にこの数勝つと終わります" : "1戦だけで終わります";
  elements["match-seed-note"].textContent = on("match-random-seed") ? "毎回ランダムに決めます" : "同じ SEED なら同じミノ順で始まります";
  elements["match-max-turns-note"].textContent = on("match-unlimited-turns") ? "決着がつくまで続けます"
    : inputMode ? "達すると決着なしで止まり、.ttrm に残りません"
    : "達したラウンドは引き分けになります";
  // The .ttrm loss the 1P rules cause is one line under the rules, so the notes
  // beside each rule only describe that rule.
  const blocksTtrm = matchStart !== null || elements["match-turn-match"].checked || elements["match-stall-lock"].checked ||
    elements["match-handicap-garbage"].checked;
  elements["match-ttrm-warning"].hidden = !inputMode;
  elements["match-ttrm-warning"].textContent = blocksTtrm
    ? "⚠ この組み合わせの対戦は .ttrm に保存できず、REPLAY でも開けません"
    : "いまのルールの対戦は .ttrm に保存できます";
  elements["match-ttrm-warning"].dataset.state = blocksTtrm ? "blocked" : "ok";
  elements["match-handicap-note"].textContent = (matchStart?.left ?? null) !== null ? "LEFT はリプレイの局面から始めるため、使いません。" :
    "1P側だけ28マスのランダムガベージ（空洞なし・完成ラインなし）から開始します。bot側は空の盤面です。地形はラウンドごとの SEED から決まります。";
  const penaltyLineNote = "指定した速さを下回ると、最下段へ消去不能ラインを1段追加します。通常接地5回ごとに1段除去し、攻撃・B2B・COMBOに影響しません。";
  const forcedLockNote = "指定した速さを下回る前に、スポーン位置へ強制接地します。HOLDしても手番の時間は延びません。";
  elements["match-stall-lock-note"].textContent =
    elements["match-stall-lock-penalty"].value === "penalty-line" ? penaltyLineNote : forcedLockNote;
  renderTurnMatchNote(inputMode);
  elements["match-settings-state"].textContent = matchSettingsStateText(inputMode);
  renderMatchSaveButton();
}

/* The turn match note states what the switch removes, so the rule is readable
   without starting a round: the real-time schedule, the STALL PENALTY budget
   that measured it, the natural gravity that TTRM INPUT's referee Engine
   otherwise runs, and on that path the `.ttrm` export the round then loses. */
function renderTurnMatchNote(inputMode) {
  const order = elements["match-turn-order"].value;
  const orderNote = order === "human-first"
    ? "1Pが先に1手置き、その盤面を見てBotが置きます。"
    : order === "bot-first"
      ? "Botが先に1手置き、その盤面を見て 1P が置きます。"
      : inputMode
        ? "互いに1手ずつ置き、手数の差が1を超えないように進みます（同じ瞬間に確定するわけではありません）。"
        : "同じターン開始局面から互いに1手ずつ選び、両方を同時に確定します。";
  /* A turn removes natural gravity on whichever path runs it, so each path
     states what that costs it rather than leaving one of them silent. */
  const routeNote = inputMode
    ? "実時間の対戦では落下を止めて実行します。"
    : "固定探索 .json はもともと落下がなく、通常どおり .json に保存できます。";
  elements["match-turn-note"].textContent = elements["match-turn-match"].checked
      ? `${orderNote}持ち時間はなく、ミノの重力落下もありません。ストール判定は使いません。${routeNote}`
      : "OFF のときは、互いが自分のペースで同時に進みます。";
}

/* The closed sheet shows the path and active rules, with export restrictions first. */
function matchSettingsStateText(inputMode) {
  const parts = [
    inputMode ? "実時間" : "固定探索",
    elements["match-first-to"].checked ? `FT${elements["match-first-to-count"].value}` : "1戦のみ",
    `SEED ${elements["match-random-seed"].checked ? "ランダム" : elements["match-seed"].value}`,
  ];
  if (!elements["match-unlimited-turns"].checked) parts.push(`手数上限 ${elements["match-max-turns"].value}`);
  if (inputMode) {
    if (ttrmSaveBlockedReason() !== "") parts.unshift(".ttrm 保存不可");
    if (elements["match-time-progression"].checked) parts.push("時間で加速 ON");
    if (noGravitySetting()) parts.push("重力なし ON");
    if (networkDelayApplies()) parts.push(`攻撃送信の遅延 ${elements["match-network-delay-frames"].value}F`);
  } else {
    if (elements["match-fair-comparison"].checked) parts.push("公平比較 ON");
    if (elements["match-pre-lock-preview"].checked) parts.push("置く前の表示 ON");
  }
  return parts.join(" · ");
}

function syncMaxTurnsControl() {
  const unlimited = elements["match-unlimited-turns"].checked;
  elements["match-turns-limited"].checked = !unlimited;
  elements["match-max-turns"].disabled = unlimited;
}

function syncFirstToControl(matchSettingsDisabled = false) {
  elements["match-first-to-count"].disabled = matchSettingsDisabled || !elements["match-first-to"].checked;
}

/* The pace field is meaningless while the switch above it is off, so it follows
   that switch the way MAX TURNS follows its own infinity toggle. */
function syncStallLockControl(matchSettingsDisabled = false) {
  const inert = matchSettingsDisabled || !elements["match-stall-lock"].checked || turnMatchSelected();
  elements["match-stall-lock-pps"].disabled = inert;
  elements["match-stall-lock-penalty"].disabled = inert;
  elements["match-stall-lock"].disabled = matchSettingsDisabled || turnMatchSelected();
}

/* The order field is meaningless while the switch above it is off. */
function syncTurnMatchControl(matchSettingsDisabled = false) {
  elements["match-turn-match"].disabled = matchSettingsDisabled;
  elements["match-turn-order"].disabled = matchSettingsDisabled || !elements["match-turn-match"].checked;
}

/* Read once, when a series starts: a pace changed mid-round would not be the
   threshold the pieces already on that board were played under. A turn match
   has no clock for a pace to be measured against, so the budget is not part of
   one rather than being measured against a clock that never runs. */
function stallLockSettings() {
  // Only You (1P) is judged: a bot-only round sends the rule off, as the
  // handicap and turn match settings do.
  const enabled = elements["match-stall-lock"].checked && !turnMatchSelected() && selectedHumanSide() !== null;
  const penalty = elements["match-stall-lock-penalty"].value;
  if (enabled && !STALL_LOCK_PENALTIES.has(penalty)) throw new Error("unsupported STALL PENALTY option");
  return {
    enabled,
    pps: enabled
      ? readBoundedNumber("match-stall-lock-pps", STALL_LOCK_PPS_BOUNDS.minimum, STALL_LOCK_PPS_BOUNDS.maximum)
      : null,
    penalty: enabled ? penalty : null,
  };
}

/* Read once, when a series starts, like the other match settings. Only the
   input path runs the referee Engine, so the legacy path reports the canonical
   rules rather than a switch it never applied. */
function timeProgressionSetting() {
  return !inputModeSelected() || elements["match-time-progression"].checked;
}

/* Whether the match is played with NO GRAVITY, read once when a series starts.
   The legacy path has no natural gravity, and a turn match switches it off by
   itself, so neither asks for it. */
function noGravitySetting() {
  return inputModeSelected() && elements["match-no-gravity"].checked && !turnMatchSettings().enabled;
}

/* Whether rows travel for a while (NETWORK DELAY). Only the input path has a clock for them, and a turn match lets none pass. */
function networkDelayApplies() {
  return inputModeSelected() && elements["match-network-delay"].checked && !turnMatchSettings().enabled;
}

/* Read once, when a series starts, like the other match settings. A person who
   is not playing has nothing to be handicapped, and one who starts from the
   scene of a replay has its board instead: the request is then not
   applicable rather than refused, and the server normalizes it the same way. */
function handicapSettings() {
  const side = selectedHumanSide();
  return { enabled: elements["match-handicap-garbage"].checked && side !== null && (matchStart?.[side] ?? null) === null };
}

/* Whether the settings row currently asks for a turn match. It is a 1P rule on
   both execution paths: the legacy route has no natural gravity to begin with,
   and TTRM INPUT switches the referee Engine's own gravity off for the round,
   which is what lets a piece wait for its turn there too. */
function turnMatchSelected() {
  return elements["match-turn-match"].checked;
}

/* Read once, when a series starts, like the other match settings. */
function turnMatchSettings() {
  return {
    enabled: turnMatchSelected() && selectedHumanSide() !== null,
    order: elements["match-turn-order"].value,
  };
}

/* Whether the round being played is a turn match. The started series answers,
   never the settings row, so changing the switch mid-series cannot change how
   the pieces already on the board were played. */
function turnMatchActive() {
  return matchSeries?.config?.turnMatch?.enabled === true;
}

/* A turn match hands the board back and forth: the piece on screen can only be
   dropped on the person's own turn. Every other round is theirs continuously. */
function humanTurnDue() {
  if (!turnMatchActive()) return true;
  // TTRM INPUT keeps the piece in the referee Engine and has no local player
  // record, so the side comes from the view on that path.
  const side = human?.side ?? lastMatchView?.humanSide ?? null;
  return side !== null && lastMatchView?.dueBotIds?.includes(side) === true;
}

/* The person's side of a turn match shows whose turn it is; out of turn their
   hard drop does nothing, and this is what tells them so. Nothing is shown
   outside a running turn match. */
function renderTurnIndicator() {
  const view = lastMatchView;
  const side = human?.side ?? view?.humanSide ?? null;
  const state = !turnMatchActive() || !matchRunning || view === null || side === null ||
    view.outcome?.complete === true
    ? null
    : humanTurnDue() ? "human" : "bot";
  for (const id of BOT_SIDES) {
    const own = state !== null && id === side;
    const label = elements[`match-${id}-turn`];
    label.hidden = !own;
    if (!own) {
      delete label.dataset.state;
      continue;
    }
    // Every INPUT frame repaints; rewriting an unchanged live region would
    // announce it again.
    const text = state === "human" ? "YOUR TURN" : matchAutoplay ? "BOT THINKING" : "BOT TURN";
    if (label.textContent !== text) label.textContent = text;
    label.dataset.state = state;
  }
  renderToppedOutFields(startOnBoards ? null : view);
}

/* A board that topped out is dimmed for as long as its round stays on screen,
   in every match. The legacy view flags each side by its last lock; an INPUT view, a
   blocked HOLD and a player's own claim name only the winner, so every other side is
   the one that topped out. */
function renderToppedOutFields(view) {
  const toppedOut = new Set();
  if (["top-out", "hold-top-out"].includes(view?.outcome?.reason)) {
    const flagged = view.bots.filter((bot) => bot.toppedOut === true);
    for (const bot of flagged.length > 0 ? flagged : view.bots.filter((bot) => bot.id !== view.outcome.winnerBotId)) {
      toppedOut.add(bot.id);
    }
  }
  for (const id of BOT_SIDES) {
    const field = elements[`match-${id}-field`];
    if (toppedOut.has(id)) field.dataset.toppedOut = "true";
    else delete field.dataset.toppedOut;
    const winner = view?.outcome?.complete === true ? view.outcome.winnerBotId ?? null : undefined;
    const result = elements[`match-${id}-result`];
    setNodeText(result, winner === undefined ? ""
      : winner === id ? "WIN" : winner === null ? "DRAW" : toppedOut.has(id) ? "TOP OUT"
        : view.outcome.reason === "no-suggested-move" ? "NO MOVE" : "");
    result.dataset.result = ({ WIN: "win", DRAW: "none", "TOP OUT": "lose", "NO MOVE": "lose" })[result.textContent] ?? "";
  }
}

function syncRandomSeedControl(matchSettingsDisabled = false) {
  const random = elements["match-random-seed"].checked;
  elements["match-seed-fixed"].checked = !random;
  elements["match-seed"].disabled = matchSettingsDisabled || random;
}

function fairComparisonEnabled() {
  return elements["match-fair-comparison"].checked;
}

function ppsIsOverridden() {
  return fairComparisonEnabled();
}

function effectivePps(parameters) {
  if (fairComparisonEnabled()) return 1;
  return parameters.pps;
}

function syncFairComparisonControls() {
  const ppsInput = elements["bot-settings-form"].elements.namedItem("pps");
  const ppsEnabled = elements["bot-settings-form"].elements.namedItem("ppsEnabled");
  if (ppsInput !== null) {
    ppsInput.disabled = ppsIsOverridden() || (ppsEnabled instanceof HTMLInputElement && !ppsEnabled.checked);
    if (fairComparisonEnabled()) ppsInput.value = 1;
  }
  for (const side of BOT_SIDES) renderBotSettingsSummary(side);
}

function botLabelFor(botType) {
  return botCapabilities.get(botType)?.label ?? botType;
}

function readBoundedInteger(id, minimum, maximum) {
  const value = Number(elements[id].value);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${id} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function readBoundedNumber(id, minimum, maximum) {
  const value = Number(elements[id].value);
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new Error(`${id} must be a number from ${minimum} to ${maximum}`);
  }
  return value;
}

function randomUint32() {
  const values = new Uint32Array(1);
  if (globalThis.crypto?.getRandomValues) return globalThis.crypto.getRandomValues(values)[0];
  return Math.floor(Math.random() * 0x1_0000_0000) >>> 0;
}

function randomUint32Except(excluded) {
  const value = randomUint32();
  return Number.isSafeInteger(excluded) && value === excluded ? (value + 1) >>> 0 : value;
}

/* The points of a view join those of its round before the paints are merged: a view that is never painted has its points too. */
function keepEvaluations(view) {
  for (const { id, evaluation = null } of view.bots) {
    matchEvaluations[id] = evaluation === null ? null
      : { ...evaluation, points: mergePoints(matchEvaluations[id]?.points ?? [], evaluation.points) };
  }
}

function acceptMatchView(view) {
  lastMatchView = view;
  keepEvaluations(view);
  /* A match a human is playing keeps one free-running clock from the moment it
     started: that clock is what their own lock frames are read from, so it must
     not be pulled back to the last confirmed lock or held at the opponent's
     next one. Bot-only matches stay on the step-by-step projection. */
  /* A turn match has no free-running clock either: its shared frame advances
     one turn at a time, so it reads like a bot-only round rather than like the
     real-time 1P round whose lock frames come from wall time. */
  if (!(inputModeActive() || (human !== null && !turnMatchActive())) && Number.isFinite(view.metricElapsedMs)) {
    const nextElapsedMs = Number.isFinite(view.nextStepFrames) && view.nextStepFrames > 0
      ? view.metricElapsedMs + view.nextStepFrames * 1000 / 60
      : view.metricElapsedMs;
    matchClock = synchronizeMatchClock(
      matchClock,
      view.metricElapsedMs,
      performance.now(),
      nextElapsedMs,
    );
  }
  matchRoundStatus = `${view.turnNumber}手 · ${view.clock.logicalFrame}f${matchComputeLimited ? ` · 計算が追いつかず ${matchComputeRatio.toFixed(2)}倍速` : ""}`;
}

function cancelMatchPaint() {
  matchPaintView = null;
  matchPaintRequested = false;
}

function flushMatchPaint() {
  const view = matchPaintView;
  if (view === null) return;
  matchPaintView = null;
  paintMatchView(view);
}

function requestMatchPaint(view) {
  matchPaintView = view;
  if (typeof requestAnimationFrame !== "function" || document.hidden) {
    flushMatchPaint();
    return;
  }
  if (matchPaintRequested) return;
  matchPaintRequested = true;
  const generation = matchGeneration;
  requestAnimationFrame(() => {
    matchPaintRequested = false;
    if (generation !== matchGeneration) return;
    flushMatchPaint();
  });
}

function renderMatch(view) {
  for (const cue of matchSoundCues(lastMatchView, view)) sound.play(cue.key, { side: cue.side });
  acceptMatchView(view);
  requestMatchPaint(view);
}

function paintMatchView(view) {
  startOnBoards = false;
  paintMatchClock(performance.now());
  renderMatchStatus();
  for (const bot of view.bots) {
    const side = bot.id;
    renderMatchName(side, bot.type);
    renderInputExecutionTooltip(side, inputExecutionSource(bot));
    const clear = bot.lastClear;
    renderClearInfo(`match-${side}`, bot.b2b, bot.combo, clear === null
      ? ""
      : clearLabel(clear.spin, clear.lines, clear.perfectClear));
    elements[`match-${side}-score`].textContent = Number.isFinite(bot.score)
      ? `SCORE ${bot.score.toFixed(2)}`
      : "";
    elements[`match-${side}-score`].title = inputModeActive() ? "実時間 .ttrm では配置の評価点を表示しません" : "配置の評価点";
    // Input-profile rounds expose the referee's settled board and active cells
    // for both sides. The human's local placement overlay belongs only to the
    // legacy final-placement route.
    if (inputModeActive()) {
      renderInputMatchSide(bot);
    } else if (human === null || human.side !== side) {
      renderMatchField(elements[`match-${side}-field`], bot.board, bot.lastPlaced, null, { rows: MATCH_FIELD_ROWS });
      renderMini(elements[`match-${side}-hold`], bot.hold);
      renderNextList(elements[`match-${side}-next`], bot.next.slice(0, 5));
    }
    renderGarbageGauge(elements[`match-${side}-gauge`], bot.garbage.packets, `${side} bot`);
    renderMatchMetrics(side, bot.metrics, bot.stats.turns);
  }
  renderMatchEvaluation();
  renderTurnIndicator();
  renderMatchSaveButton();
}

function renderInputMatchSide(bot) {
  const overlay = inputPieceOverlay(bot.board, bot.activeCells, bot.current,
    bot.type !== "human" || humanHandling(humanControls).ghost);
  renderMatchField(elements[`match-${bot.id}-field`], bot.board, bot.lastPlaced, overlay, { rows: MATCH_FIELD_ROWS });
  renderMini(elements[`match-${bot.id}-hold`], bot.hold);
  renderNextList(elements[`match-${bot.id}-next`], bot.next.slice(0, 5));
}

function renderRealtimeMatchClock(nowMs) {
  // A stopped clock reads the same until it is replaced, and every change to it
  // (start, stop, sync, reset) replaces the object: painting it again changes nothing.
  if (matchClock.running || matchClock !== idleMatchClockPainted) {
    paintMatchClock(nowMs);
    idleMatchClockPainted = matchClock.running ? null : matchClock;
  }
  requestAnimationFrame(renderRealtimeMatchClock);
}

/* The diagnostics in the tooltip of a side's name are a dozen formatted lines, and a
   view arrives for every painted frame (up to 120 a second) while its counters
   change only with a decision or a lock. The title is rebuilt only when the
   diagnostics differ from the ones it was built from, so it stays current. */
function renderInputExecutionTooltip(side, source) {
  const key = source === null ? "" : JSON.stringify(source);
  if (key === inputExecutionTooltipKeys[side]) return;
  inputExecutionTooltipKeys[side] = key;
  renderMatchNameTitle(side, { execution: source === null ? "" : formatInputExecutionTooltip(source) });
}

function paintMatchClock(nowMs) {
  const elapsedMs = Math.max(lastRenderedMatchElapsedMs, readMatchClock(matchClock, nowMs));
  lastRenderedMatchElapsedMs = elapsedMs;
  const text = formatGameClock(elapsedMs / 1000);
  if (text === lastRenderedMatchClock) return;
  lastRenderedMatchClock = text;
  elements["match-clock"].textContent = text;
}

// The placement count leads the field-edge column so the rate figures below it
// can be read against the number of pieces they were computed from.
function renderMatchMetrics(side, metrics, pieces) {
  renderFieldRateStats(elements[`match-${side}-rate-left`], { ...metrics, pieces }, RATE_LEFT_WITH_PIECES);
  renderFieldRateStats(elements[`match-${side}-rate-right`], metrics, RATE_RIGHT);
  renderMatchDetails(side, metrics);
}

/* The detail grid of a side: `metrics` and the counts of the round on the boards, or with マッチ chosen the figures of the match,
   which are those of the rounds' sums. */
function renderMatchDetails(side, metrics) {
  const match = elements["match-metrics-match"].checked;
  const rounds = match ? matchSideStats(side) : [];
  const total = match ? sumPlayerStats(rounds) : lastMatchView === null ? null : matchRoundStats(side);
  const { attack, cancelled, sent, received } = total ?? (match || lastMatchView === null ? NO_MATCH_COUNTS : {});
  renderDetailMetrics(elements[`match-${side}-metrics`], {
    ...(!match ? metrics : total === null ? EMPTY_MATCH_METRICS : calculatePlayerMetrics(total)), attack, cancelled, sent, received,
  }, MATCH_DETAIL_METRICS);
  const note = match ? `${rounds.length}ラウンド計` : "";
  setNodeText(elements[`match-${side}-metrics-rounds`], note);
  // On a desktop the grids have no name row, and the heading says it once.
  if (side === "left") setNodeText(elements["match-metrics-rounds"], note);
}

/* The counts of a side in the finished rounds and in the one being played. A round that failed is neither, and one whose view
   has no counts is left out. */
function matchSideStats(side) {
  if (matchSeries === null) return [];
  const rounds = matchSeries.roundRecords.map((record) => record.sides[side].stats);
  if (matchSeries.roundOpen && !matchSeries.failed && lastMatchView !== null) {
    rounds.push(matchRoundStats(side));
  }
  return rounds.filter((stats) => stats !== null);
}

function matchRoundStats(side) {
  return playerStats(lastMatchView.bots.find(({ id }) => id === side), lastMatchView.clock.logicalFrame);
}

function selectMatchDetailScope(match) {
  elements["match-metrics-match"].checked = match;
  renderMatchDetailScope();
  savePreferences();
}

/* ⇄ ラウンド or マッチ and both grids, from the views as they are. */
function renderMatchDetailScope() {
  const match = elements["match-metrics-match"].checked;
  const button = elements["match-metrics-range-button"];
  const [now, other] = match ? ["マッチ", "ラウンド"] : ["ラウンド", "マッチ"];
  setNodeText(button, `⇄ ${now}`);
  button.setAttribute("aria-label", `集計範囲: ${now}`);
  button.title = `${match ? "終わったラウンドと進行中のラウンドの合計です" : "いまのラウンドだけの値です"}。押すと「${other}」に切り替えます`;
  for (const side of BOT_SIDES) {
    renderMatchDetails(side, lastMatchView?.bots.find(({ id }) => id === side)?.metrics ?? EMPTY_MATCH_METRICS);
  }
}

/* 詳細指標 / グラフ. The graph is that of one round, so the range is away with the figures. */
function renderMatchDetailForm() {
  const graph = elements["match-metrics-graph"].checked;
  elements["match-metrics-figures-button"].setAttribute("aria-pressed", String(!graph));
  elements["match-metrics-graph-button"].setAttribute("aria-pressed", String(graph));
  elements["match-metrics-scope"].hidden = graph;
  elements["match-metrics-figures"].hidden = graph;
  elements["match-evaluation-graph"].hidden = !graph;
}

function renderMatchEvaluation() {
  const container = elements["match-evaluation-graph"], width = matchEvaluationWidth;
  if (width === 0) return;
  if (lastMatchView === null) {
    matchEvaluationDrawn = null;
    renderIdleEvaluationGraph(container);
    return;
  }
  const sides = Object.fromEntries(BOT_SIDES.map((side) => {
    const evaluation = matchEvaluations[side], { type } = lastMatchView.bots.find(({ id }) => id === side);
    return [side, { name: shortBotLabel(botLabelFor(type)), unit: null, scale: null, missing: null, points: [], ...evaluation }];
  }));
  const drawn = JSON.stringify([width, matchGeneration, BOT_SIDES.map((side) => { const { points, ...rest } = sides[side]; return [rest, points.length, points.at(-1)]; })]);
  if (drawn === matchEvaluationDrawn) return;
  matchEvaluationDrawn = drawn;
  renderEvaluationGraph(container, { sides, width, round: matchGeneration, narrow: matchMedia("(max-width: 720px)").matches });
}

function render() {
  renderField();
  renderPlacingStrip();
  renderGameMetrics();
  renderMini(elements["hold-piece"], game.hold);
  elements["next-pieces"].replaceChildren(...game.queue.slice(1, 6).map((piece) => {
    const item = document.createElement("div");
    item.className = "next-item";
    renderMini(item, piece);
    return item;
  }));
  elements["current-piece"].textContent = game.queue[0] ?? "—";
  elements["pieces-count"].textContent = game.pieces;
  elements["lines-count"].textContent = game.lines;
  renderClearInfo("hold", game.s2.b2b, game.combo, game.lastClear);
}

// B2B, COMBO and the latest clear name sit under the HOLD box, as in the
// `fumen-mobile-fork` replay screen. Both counters stay muted until the chain is
// live, so a running B2B or COMBO is what draws the eye.
function renderClearInfo(prefix, b2b, ren, clear) {
  const b2bNode = elements[`${prefix}-b2b`];
  renderChainCounter(b2bNode, "B2B", shownB2b(b2b), b2b > 0);
  b2bNode.dataset.surge = String(isSurgeReady(b2b));
  renderChainCounter(elements[`${prefix}-ren`], "COMBO", shownCombo(ren), ren > 1);
  elements[`${prefix}-clear`].textContent = clear;
}

// Breaking the chain now would release a Surge. calculateSurge() charges once
// the broken count is past the threshold, and the broken count is the canonical
// counter, so `b2b > at` is the engine's own `stats.b2b + 1 > charging.at`:
// with at = 4 the counter lights up at a shown B2B of 4.
function isSurgeReady(b2b) {
  return b2bCharging !== false && b2b > b2bCharging.at;
}

function renderGameMetrics() {
  const metrics = calculatePlayerMetrics({
    pieces: game.pieces,
    attack: game.attack,
    garbageCleared: game.garbageCleared,
    elapsedFrames: gameMetricElapsedMs * 60 / 1000,
  });
  elements["game-clock"].textContent = formatGameClock(metrics.seconds);
  renderFieldRateStats(elements["field-rate-left"], metrics, RATE_LEFT);
  renderFieldRateStats(elements["field-rate-right"], metrics, RATE_RIGHT);
}

function renderField() {
  const overlay = new Map();
  if (pendingMove !== null) {
    addOverlayPiece(
      overlay,
      placementCells(pendingMove),
      pendingMove.location.type,
      true,
    );
  }
  renderMatchField(elements.field, game.board, game.lastPlaced, overlay);
}

// Names the mino the field is currently highlighting. CC2 may propose the HOLD
// piece, in which case the highlighted mino is not the CURRENT one, so where it
// came from is spelled out rather than left to be inferred from the colour.
function renderPlacingStrip() {
  if (pendingMove !== null) {
    const piece = pendingMove.location.type;
    elements["placing-label"].textContent = "置くミノ";
    elements["placing-piece"].textContent = piece === game.queue[0] ? piece : `${piece} ← HOLD`;
    return;
  }
  if (game.lastPlaced.length > 0 && game.lastPlacedPiece !== null) {
    elements["placing-label"].textContent = "直前に置いたミノ";
    elements["placing-piece"].textContent = game.lastPlacedFromHold
      ? `${game.lastPlacedPiece} ← HOLD`
      : game.lastPlacedPiece;
    return;
  }
  elements["placing-label"].textContent = "置くミノ";
  elements["placing-piece"].textContent = "—";
}

function setStatus(state, text) {
  elements["engine-status"].dataset.state = state;
  elements["status-text"].textContent = text;
}

function formatMove(move) {
  const { type, orientation, x, y } = move.location;
  return `${type} · ${orientation.toUpperCase()} · (${x}, ${y})`;
}

function compact(value) {
  return Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 2 }).format(value);
}

function renderComparison(raw, comparison) {
  const best = comparison.challenger;
  const gap = comparison.scoreGap;
  elements["raw-score"].textContent = raw.comparison.score.toFixed(2);
  elements["raw-comparison-status"].textContent = verificationText(raw.status);
  elements["s2-best-move"].textContent = formatCanonicalPlacement(best.placement);
  elements["s2-score"].textContent = `${best.score.toFixed(2)} · ${verificationText(comparison.status)}`;
  elements["score-gap"].textContent = `${gap >= 0 ? "+" : ""}${gap.toFixed(2)}`;
}

/* The Simulator's own word for a transition it verified without modelling every
   rule ("degraded") reads as a fault to anybody who does not know it. */
function verificationText(status) {
  return ({ ok: "検証済み", degraded: "検証済み（一部は近似）" })[status] ?? status;
}

function resetComparison() {
  elements["raw-score"].textContent = "—";
  elements["raw-comparison-status"].textContent = "未評価";
  elements["s2-best-move"].textContent = "—";
  elements["s2-score"].textContent = "未評価";
  elements["score-gap"].textContent = "—";
}

function formatCanonicalPlacement(placement) {
  return `${placement.piece} · ${placement.rotation.toUpperCase()} · (${placement.x}, ${placement.y})`;
}
