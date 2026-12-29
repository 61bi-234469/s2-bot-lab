import assert from "node:assert/strict";
import test from "node:test";

import { createGame, toS2GuiState } from "../cc2-gui/game.mjs";
import { guiStateToCanonical } from "../src-js/cc2-s2-adapter.mjs";
import { createBotMatch, advanceBotMatch } from "../src-js/bot-match-controller.mjs";
import { analyzeSimpleS2FinalPlacements } from "../src-js/simple-s2-bot.mjs";
import { fullStateKey } from "../src-js/state-keys.mjs";
import {
  appendMatchLocks,
  buildMatchReplay,
  createMatchRecording,
  finishMatchRecording,
  recordMatchLocks,
} from "../src-js/replay/bot-match-recorder.mjs";
import { validateReplayIRDocument } from "../src-js/replay/replay-ir-validation.mjs";
import { applyHandicapToLegacyStart } from "../src-js/gui-1p-handicap-garbage.mjs";
import { garbageViewAt } from "../src-js/replay/replay-garbage.mjs";
import { PIECE } from "../src-js/replay/pieces.mjs";
import { statsAt, visualAtFrame } from "../src-js/replay/replay-timeline.mjs";

function setup({ pendingGarbage = false } = {}) {
  const state = guiStateToCanonical(toS2GuiState(createGame(123)));
  const leftState = structuredClone(state);
  if (pendingGarbage) {
    leftState.garbage.packets = [{
      packetId: 9,
      sourceGameId: 2,
      amount: 4,
      holeSize: 1,
      arrivalFrame: 0,
      confirmed: true,
      order: 0,
    }];
  }
  const match = createBotMatch({
    bots: [
      { id: "left", gameId: 1, state: leftState },
      { id: "right", gameId: 2, state: structuredClone(state) },
    ],
    mode: "paced",
    ppsByBotId: { left: 1, right: 1 },
  });
  const submission = (botId, botState) => {
    const best = analyzeSimpleS2FinalPlacements(botState, { topN: 1 }).moves[0];
    return {
      botId,
      result: {
        transition: best.transition,
        comparison: {
          positionFingerprint: fullStateKey(botState),
          witness: { placement: best.placement },
        },
      },
    };
  };
  const submissions = [
    submission("left", leftState),
    submission("right", state),
  ];
  const after = advanceBotMatch(match, submissions);
  let recording = createMatchRecording({
    match,
    meta: { users: [{ id: "left", username: "LEFT" }, { id: "right", username: "RIGHT" }] },
  });
  recording = recordMatchLocks(recording, match, after, submissions);
  return { match, after, recording };
}

function submissionsFor(match) {
  return match.bots.map((bot) => {
    const best = analyzeSimpleS2FinalPlacements(bot.state, { topN: 1 }).moves[0];
    return {
      botId: bot.id,
      result: {
        transition: best.transition,
        comparison: {
          positionFingerprint: fullStateKey(bot.state),
          witness: { placement: best.placement },
        },
      },
    };
  });
}

test("appendMatchLocks preserves immutable recorder results while mutating the owned recording", () => {
  const { after: before, recording } = setup();
  const submissions = submissionsFor(before);
  const after = advanceBotMatch(before, submissions);
  const original = structuredClone(recording);
  const expected = recordMatchLocks(recording, before, after, submissions);
  const owned = structuredClone(recording);

  assert.strictEqual(appendMatchLocks(owned, before, after, submissions), owned);
  assert.deepEqual(owned, expected);
  assert.deepEqual(recording, original, "immutable API input must remain unchanged");
});

test("appendMatchLocks stages every lock before committing a failure", () => {
  const { after: before, recording } = setup();
  const submissions = submissionsFor(before);
  const after = advanceBotMatch(before, submissions);
  const invalid = {
    ...submissions[1],
    result: { ...submissions[1].result, transition: null },
  };
  const snapshot = structuredClone(recording);

  assert.throws(
    () => appendMatchLocks(recording, before, after, [submissions[0], invalid]),
    /has no next state/,
  );
  assert.deepEqual(recording, snapshot);
});

test("a finished round stays fixed after its owned recorder receives another append", () => {
  const { after: before, recording } = setup();
  const round = finishMatchRecording(recording, {
    match: before,
    outcome: { complete: true, reason: "top-out", winnerBotId: "left" },
  });
  const snapshot = structuredClone(round);
  const submissions = submissionsFor(before);
  const after = advanceBotMatch(before, submissions);

  appendMatchLocks(recording, before, after, submissions);
  assert.deepEqual(round, snapshot);
});

test("bot match recorder produces a replayable in-progress round", () => {
  const { after, recording } = setup();
  const round = finishMatchRecording(recording, {
    match: after,
    outcome: { complete: false, reason: "in-progress", winnerBotId: null },
  });
  const document = buildMatchReplay([round], {
    users: [{ id: "left", username: "LEFT" }, { id: "right", username: "RIGHT" }],
  });

  validateReplayIRDocument(document);
  assert.equal(document.$schema, "s2-analysis-engine/schema/match-replay/1");
  assert.equal(round.status, "ok");
  assert.equal(round.result.winnerId, null);
  assert.deepEqual(Object.values(round.result.reasons), ["in-progress", "in-progress"]);
  for (const player of round.players) {
    assert.equal(player.locks.length, 1);
    assert.equal(player.verification.matched, false);
    assert.equal(player.verification.reason, "synthetic-bot-match");
    assert.equal(player.locks[0].cells.length, 4);
    assert.equal(player.locks[0].fieldBefore.length, 230);
    assert.equal(player.locks[0].fieldAfter.length, 230);
    assert.equal(visualAtFrame(player, player.locks[0].frame).field.length, 230);
    assert.equal(statsAt(player, 1).placed, 1);
    assert.equal(garbageViewAt(player, player.locks[0].frame).gauge, player.locks[0].garbageGauge);
  }
});

test("completed recorder rounds copy the outcome into terminal and result", () => {
  const { after, recording } = setup();
  const round = finishMatchRecording(recording, {
    match: after,
    outcome: { complete: true, reason: "top-out", winnerBotId: "left" },
  });
  assert.equal(round.result.winnerId, "left");
  assert.equal(round.players.find((player) => player.id === "left").terminal.reason, "winner");
  assert.equal(round.players.find((player) => player.id === "right").terminal.reason, "top-out");
});

test("completed recorder rounds retain proposal classification provenance", () => {
  const { after, recording } = setup();
  const proposalResult = {
    status: "terminal",
    placement: null,
    terminal: { code: "no-legal-move" },
    failure: null,
    diagnostics: { message: "CC2 returned no suggested move", botId: "right" },
    latencyMs: 5.5,
  };
  const round = finishMatchRecording(recording, {
    match: after,
    outcome: {
      complete: true,
      reason: "no-suggested-move",
      winnerBotId: "left",
      proposalResult,
    },
  });
  assert.deepEqual(round.result.proposalResult, proposalResult);
});

test("garbage timeline and lock gauge stay consistent for synthetic matches", () => {
  const { after, recording } = setup({ pendingGarbage: true });
  const round = finishMatchRecording(recording, {
    match: after,
    outcome: { complete: false, reason: "in-progress", winnerBotId: null },
  });
  const player = round.players.find((candidate) => candidate.id === "left");
  assert.deepEqual(player.garbageEvents.slice(0, 2).map((event) => event.kind), ["receive", "confirm"]);
  const frames = new Set([0, player.terminal.frame, ...player.garbageEvents.map((event) => event.frame)]);
  for (const frame of frames) {
    const expectedGauge = player.garbageEvents
      .filter((event) => event.frame <= frame)
      .reduce((sum, event) => sum + (event.kind === "receive" ? event.amount : event.kind === "confirm" ? 0 : -event.amount), 0);
    assert.equal(garbageViewAt(player, frame).gauge, expectedGauge);
  }
  assert.equal(garbageViewAt(player, player.locks[0].frame).gauge, player.locks[0].garbageGauge);
});

test("browser ReplayIR validation rejects a missing player structure", () => {
  const { after, recording } = setup();
  const round = finishMatchRecording(recording, {
    match: after,
    outcome: { complete: false, reason: "in-progress", winnerBotId: null },
  });
  const document = buildMatchReplay([round]);
  document.rounds[0].players[0].terminal = null;
  assert.throws(() => validateReplayIRDocument(document), /terminal/);
});

test("browser ReplayIR validation accepts gray cells only on fields", () => {
  const { after, recording } = setup();
  const round = finishMatchRecording(recording, {
    match: after,
    outcome: { complete: false, reason: "in-progress", winnerBotId: null },
  });
  const document = buildMatchReplay([round]);
  document.rounds[0].players[0].locks[0].fieldAfter[0] = PIECE.GRAY;
  assert.doesNotThrow(() => validateReplayIRDocument(document));

  document.rounds[0].players[0].locks[0].next[0] = PIECE.GRAY;
  assert.throws(() => validateReplayIRDocument(document), /next is invalid/);
});

test("browser ReplayIR validation reads the frames of the recorded changes", () => {
  const { after, recording } = setup();
  const round = finishMatchRecording(recording, {
    match: after,
    outcome: { complete: false, reason: "in-progress", winnerBotId: null },
  });
  const changed = (change) => {
    const document = structuredClone(buildMatchReplay([round]));
    change(document.rounds[0].players[1]);
    return () => validateReplayIRDocument(document);
  };
  for (const key of ["boards", "queues", "garbage"]) {
    for (const frame of [undefined, null, "0", -1, 0.5]) {
      assert.throws(changed((player) => { player.visual[key][0].frame = frame; }), new RegExp(`visual\\.${key}\\[0\\]\\.frame`, "u"));
    }
    assert.throws(changed((player) => { player.visual[key] = [{ ...player.visual[key][0], frame: 5 }, player.visual[key][0]]; }), /not monotone/u);
    assert.throws(changed((player) => { player.visual[key] = {}; }), /must be an array/u);
    // An older record without the list still opens.
    assert.doesNotThrow(changed((player) => { delete player.visual[key]; }));
  }
  assert.doesNotThrow(changed((player) => { delete player.visual; }));
});

test("a handicap round records its own terrain next to the board it describes", () => {
  const state = guiStateToCanonical(toS2GuiState(createGame(4242)));
  const { state: stackedState, record } = applyHandicapToLegacyStart(state, { seed: 4242 });
  const match = createBotMatch({
    bots: [
      { id: "left", gameId: 1, state: stackedState },
      { id: "right", gameId: 2, state: structuredClone(state) },
    ],
    mode: "paced",
    ppsByBotId: { left: 1, right: 1 },
  });
  const submissions = submissionsFor(match);
  const after = advanceBotMatch(match, submissions);
  let recording = createMatchRecording({
    match,
    handicap: record,
    meta: { users: [{ id: "left", username: "LEFT" }, { id: "right", username: "RIGHT" }] },
  });
  recording = recordMatchLocks(recording, match, after, submissions);
  const round = finishMatchRecording(recording, {
    match: after,
    outcome: { complete: false, reason: "in-progress", winnerBotId: null },
  });

  // A round record with a terrain still passes the browser's import validation.
  validateReplayIRDocument(buildMatchReplay([round], { users: [] }));
  assert.equal(round.handicap.id, "s2-gui-1p-handicap-garbage/1");
  assert.equal(round.handicap.seed, 4242);
  const left = round.players.find((player) => player.id === "left");
  const right = round.players.find((player) => player.id === "right");
  const heights = Array.from({ length: 10 }, (_, x) =>
    left.initial.field.filter((cell, index) => cell === PIECE.GRAY && index % 10 === x).length);
  assert.deepEqual(heights, [...round.handicap.columnHeights]);
  assert.equal(right.initial.field.filter((cell) => cell !== PIECE.EMPTY).length, 0);
  // The terrain is still on the board the timeline renders after the first lock.
  assert.equal(visualAtFrame(left, left.locks[0].frame).field
    .filter((cell) => cell === PIECE.GRAY).length, 28);
  // An ordinary round keeps `null`, so a handicap round is distinguishable.
  const plain = finishMatchRecording(createMatchRecording({ match, meta: {} }), {
    match, outcome: { complete: false, reason: "in-progress", winnerBotId: null },
  });
  assert.equal(plain.handicap, null);
  assert.throws(() => createMatchRecording({ match, meta: {}, handicap: "28" }),
    /handicap must be an object or null/);
});
