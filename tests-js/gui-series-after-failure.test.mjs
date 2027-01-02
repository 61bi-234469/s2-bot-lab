import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../cc2-gui/app.mjs", import.meta.url), "utf8");

const SHIPPED = ["finishSeriesGame", "handleMatchError", "toggleMatchRun", "beginSeriesGame", "startSeriesGame",
  "openSeriesGame", "prepareSeriesGame", "seriesGamePreparing", "matchSeriesActive", "matchSeriesWinner",
  "inputModeActive", "renderMatchRunButton", "matchStripView", "selectedExportFormat", "renderMatchSaveButton",
  "setMatchExportButton", "unsavedMatchRounds", "saveMatchReplay", "openMatchReplay", "matchReplayDocument"];

/* A series playing its round `completed + 1`, with the shipped functions
   that end it and the ones a person can press afterwards. */
function series({ ttrmCompatible = false, completed = 1 } = {}) {
  const calls = { started: 0, requests: [], opened: [], saved: [] };
  const nodes = new Map();
  const elements = new Proxy({}, { get: (_, id) => {
    if (!nodes.has(id)) nodes.set(id, { dataset: {}, attributes: {}, setAttribute(name, value) { this.attributes[name] = value; } });
    return nodes.get(id);
  } });
  const rounds = Array.from({ length: completed }, (_, index) => ({ index, turns: 9,
    ...(ttrmCompatible ? { executedTtrm: { text: "{}" } } : {}) }));
  const nothing = () => {};
  const context = vm.createContext({
    calls, elements, performance, structuredClone, Blob, setTimeout,
    URL: { createObjectURL: (blob) => { calls.saved.push(blob); return "blob:"; }, revokeObjectURL: nothing },
    document: { createElement: () => ({ click: nothing }) },
    fetch: async (path) => { calls.requests.push(path); return context.answer(path); },
    answer: () => ({ ok: false, json: async () => ({ error: "worker stopped" }) }),
    matchSeries: { config: { left: "a", right: "b", seed: 40, firstTo: 3, maxTurns: 100, ttrmCompatible,
      stallLock: { enabled: false } }, completed, leftWins: completed, rightWins: 0, draws: 0, totalTurns: 9 * completed,
    rounds, roundEvaluations: [], replayMeta: { match: { seed: 40 } }, currentSeed: 40 + completed, savedRounds: 0 },
    matchGeneration: 1, matchRunning: true, matchAutoplay: true, matchStarting: false, matchStopped: false,
    matchRoundFinalization: null, preparedSeriesGame: null, matchSaveInFlight: false, matchClock: {}, human: null,
    inputMatchState: ttrmCompatible ? { sessionId: "s" } : null, lastMatchView: { turnNumber: 5 }, lastStartedMatchSeed: null,
    INPUT_MATCH_ENDPOINT: "/api/input-match", MATCH_REPLAY_SCHEMA: "schema", humanControls: {},
    setMatchClockRunning: (clock) => clock, startMatch: () => { calls.started += 1; }, sound: { play: nothing },
    openReplayDocument: (replay) => calls.opened.push(replay),
    ttrmSaveBlockedReason: () => "", replayOpenBlockedReason: () => "", inputReplayBlockingRule: () => "",
    selectedHumanSide: () => null, matchCountingDown: () => false, inputModeSelected: () => false,
    ...Object.fromEntries(["cancelHumanMatchBotStep", "cancelStartCountdown", "cancelInputPump", "clearInputEvents",
      "stopHumanPlay", "setMatchSettingsDisabled", "renderTurnIndicator", "renderMatchStrip", "setMatchGoesOn", "cancelRoundResultHold",
      "setMatchExportMessage", "showReplayTab", "renderMatchStatus", "renderMatchDetailScope"].map((name) => [name, nothing])),
  });
  for (const name of SHIPPED) {
    vm.runInContext(source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, "m"))[0], context, { filename: name });
  }
  return context;
}

// The local server ends the round with this answer; the static page answers HTTP 422, which stepMatch throws.
const FAILURES = {
  "the local server's proposal-failure": (app) => app.finishSeriesGame({ turnNumber: 5, outcome: { complete: true,
    winnerBotId: null, reason: "proposal-failure", proposalResult: { status: "failure", failure: { code: "timeout" } } } }),
  "the static page's error": (app) => app.handleMatchError(new Error("worker stopped")),
  "a next round that cannot start": async (app) => {
    app.matchRunning = false;
    await app.beginSeriesGame().catch(app.handleMatchError);
  },
  "a next round that cannot be opened behind the result": async (app) => {
    app.matchRunning = false;
    app.prepareSeriesGame();
    await app.preparedSeriesGame.promise.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 0));
  },
};

for (const [name, fail] of Object.entries(FAILURES)) {
  test(`after ${name}, the run button starts a new match and the finished rounds stay`, async () => {
    const app = series({ completed: 2 });
    await fail(app);
    assert.equal(app.elements["match-run"].textContent, "▶ 新しい対戦");
    assert.equal(app.elements["match-run"].disabled, false);

    // The score and the finished rounds, without the failed one.
    assert.deepEqual([app.matchSeries.completed, app.matchSeries.leftWins, app.matchSeries.rightWins,
      app.matchSeries.draws, app.matchSeries.rounds.length], [2, 2, 0, 0, 2]);
    assert.equal(app.matchStripView().title, "2ラウンドまで終了");
    assert.equal(app.unsavedMatchRounds(), 2);

    // Both ways to them still work, and ask the host for nothing.
    const requests = app.calls.requests.length;
    for (const id of ["match-save-replay", "match-open-replay"]) {
      assert.deepEqual([app.elements[id].hidden, app.elements[id].disabled, app.elements[id].attributes["aria-disabled"]],
        [false, false, "false"], id);
    }
    await app.openMatchReplay();
    assert.equal(app.calls.opened[0].rounds.length, 2);
    assert.equal(await app.saveMatchReplay(), true);
    assert.equal(JSON.parse(await app.calls.saved[0].text()).rounds.length, 2);
    assert.equal(app.unsavedMatchRounds(), 0);
    assert.equal(app.calls.requests.length, requests);

    app.toggleMatchRun();
    assert.equal(app.calls.started, 1, "a new match starts");
    assert.equal(app.calls.requests.length, requests, "the failed round is not opened again");
  });

  test(`after ${name} in the first round, there is nothing to resume, save or open`, async () => {
    const app = series({ completed: 0 });
    await fail(app);
    assert.match(app.elements["match-run"].textContent, /^▶ (対戦を開始|新しい対戦)$/);
    assert.equal(app.elements["match-save-replay"].hidden, true);
    assert.equal(app.elements["match-open-replay"].hidden, true);
    app.toggleMatchRun();
    assert.equal(app.calls.started, 1);
  });
}

test("a failed TTRM INPUT round keeps the finished rounds and closes its session, as before", () => {
  const app = series({ ttrmCompatible: true });
  app.handleMatchError(new Error("RG failed"));
  assert.equal(app.matchSeries.failed, true);
  assert.equal(app.matchSeries.rounds.length, 1);
  assert.equal(app.elements["match-run"].textContent, "▶ 新しい対戦");
  assert.equal(app.elements["match-save-replay"].hidden, false);
  assert.deepEqual(app.calls.requests, ["/api/input-match/close"]);
  const first = series({ ttrmCompatible: true, completed: 0 });
  first.handleMatchError(new Error("RG failed"));
  assert.equal(first.matchSeries, null);
});

test("without 先取（FT） a draw ends the match; with it another round follows", async () => {
  const draw = { turnNumber: 1, humanSide: null, metricElapsedMs: 1000, bots: [], outcome: { complete: true, winnerBotId: null, reason: "max-turns" } };
  const play = async (config) => {
    const app = series({ completed: 0 });
    Object.assign(app, { finalizeCurrentRound: async () => ({ status: "ok" }), roundRecord: () => ({}), playRoundResultSound() {}, renderMatchSummary() {}, roundResultLabel: () => null,
      sideName: (side) => side, matchEvaluations: {}, unlocked: 0, setMatchSettingsDisabled: (disabled) => { app.unlocked += disabled ? 0 : 1; }, matchPlayerNames: () => ({}) });
    vm.runInContext(source.match(/^function matchResultView\([\s\S]*?^}/m)[0], app);
    Object.assign(app.matchSeries.config, config);
    app.matchSeries.roundRecords = [];
    app.finishSeriesGame(draw);
    await app.matchRoundFinalization;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return app;
  };
  const single = await play({ firstTo: 1, singleRound: true });
  assert.deepEqual([single.matchSeries.draws, single.calls.requests.length, single.unlocked > 0], [1, 0, true], "no second round is asked for, and the settings are free");
  assert.deepEqual([single.matchSeriesActive(), single.elements["match-run"].textContent, single.matchStripView().title], [false, "▶ 新しい対戦", "引き分け"]);
  single.toggleMatchRun();
  assert.equal(single.calls.started, 1, "the next start is a fresh match");

  const firstTo = await play({ firstTo: 2, singleRound: false });
  assert.deepEqual([firstTo.matchSeries.draws, firstTo.calls.requests], [1, ["/api/match/start"]]);
});
