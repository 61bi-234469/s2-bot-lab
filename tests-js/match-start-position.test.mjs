import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import test from "node:test";

import { createGame, extendSeededQueue, extendTriangleSeededQueue, toS2GuiState } from "../cc2-gui/game.mjs";
import { createBotMatch, botMatchNextStep, botMatchToGuiState, extendBotMatchQueue } from "../src-js/bot-match-controller.mjs";
import { commitMatchLocks } from "../src-js/gui-match-locks.mjs";
import { createGuiRequestHandlers } from "../src-js/gui-request-handlers.mjs";
import { guiStateToCanonical } from "../src-js/gui-state.mjs";
import { createInputExecutionRound } from "../src-js/input-execution-round.mjs";
import { canonicalStartPositions, engineStartPosition, extendStartQueue, normalizeStartPositions, startCounters, startPositionRecord, startQueue } from "../src-js/match-start-position.mjs";
import { buildExecutedInputTtrm } from "../src-js/replay/bot-match-ttrm-export.mjs";
import { buildMatchReplay, createMatchRecording, finishMatchRecording } from "../src-js/replay/bot-match-recorder.mjs";
import { replayAnalysisPosition, replayStartPosition, replayTurnAt } from "../src-js/replay/replay-analysis-position.mjs";
import { validateReplayIRDocument } from "../src-js/replay/replay-ir-validation.mjs";
import { statsAt } from "../src-js/replay/replay-timeline.mjs";
import { analyzeSimpleS2FinalPlacements } from "../src-js/simple-s2-bot.mjs";
import { fullStateKey } from "../src-js/state-keys.mjs";
import { applyTransition } from "../src-js/transition.mjs";

const BOTS = { left: "human", right: "cc2-raw" };
/** Rows drawn top row first, as the 400 cells of a position. */
const board = (...rows) => [...rows].reverse().join("").padEnd(400, "_");
const SEQUENCE = extendTriangleSeededQueue([], 777, 210).queue;
/** A position in the middle of a round whose bag is that of seed 777: `drawn` pieces have come out before the current one. */
function position({ drawn = 20, ...rest } = {}) {
  const shown = 7 * Math.ceil((drawn + 14) / 7) - drawn;
  return { turn: 20, board: board("GGGG_GGGGG", "GG_GGGGGGG"), current: SEQUENCE[drawn], hold: "T", next: SEQUENCE.slice(drawn + 1, drawn + shown), combo: 2, b2b: 3, lastWasClear: true,
    piecesPlaced: drawn - 1, drawnBefore: drawn, sent: 9, garbage: [{ amount: 3, holeSize: 1 }, { amount: 2, holeSize: 1 }], hole: { column: 4, changed: false }, bag: { seed: 777 }, ...rest };
}
const host = () => createGuiRequestHandlers({ cc2: { propose: () => new Promise(() => {}), closeSessions: async () => {} } });
const start = async (handlers, path, body) => {
  const { status, body: view } = await handlers.handle({ method: "POST", path, body: { ...BOTS, seed: 42, maxTurns: null, ...body } });
  return { status, view };
};
const PATHS = ["/api/input-match/start", "/api/match/start"];
const rowsText = (rows) => rows.flatMap((row) => row.map((cell) => cell ?? "_")).join("").padEnd(400, "_");
/** What a view shows of a side's start. */
const opening = (bot) => ({ board: rowsText(bot.board), current: bot.current, hold: bot.hold, next: bot.next.slice(0, 5), combo: bot.combo, b2b: bot.b2b, rows: bot.garbage.packets.map(({ amount }) => amount), pieces: bot.stats.turns });

test("a position that is not one opens no match, on either way of playing", async () => {
  const wrong = { "an unknown side": { middle: position() }, "no board": { left: position({ board: "GG" }) }, "another cell": { left: position({ board: board("X_________") }) },
    "a full row": { left: position({ board: board("GGGGGGGGGG") }) }, "a blocked spawn": { left: position({ board: board(...Array(23).fill("GGGGG_GGGG")) }) },
    "another piece": { left: position({ current: "X" }) }, "no NEXT": { left: position({ next: [] }) }, "too long a NEXT": { left: position({ next: Array(21).fill("T") }) },
    "a negative chain": { left: position({ b2b: -1 }) }, "half a row": { left: position({ garbage: [{ amount: 1.5, holeSize: 1 }] }) }, "too many rows": { left: position({ garbage: [{ amount: 401, holeSize: 1 }] }) },
    "a hole off the board": { left: position({ hole: { column: 10, changed: false } }) }, "a wrong bag": { left: position({ bag: { seed: -1 } }) }, "a list": [position()] };
  const handlers = host();
  for (const [what, startPositions] of Object.entries(wrong)) {
    assert.throws(() => normalizeStartPositions(startPositions, { types: BOTS }), /start position/u, what);
    for (const path of PATHS) assert.notEqual((await start(handlers, path, { startPositions })).status, 200, `${path}: ${what}`);
  }
  // The one bot that reads the whole state, also where it is the host's default because no name was sent.
  for (const types of [{ left: "s2-simple", right: "cc2-raw" }, { left: "human", right: undefined }]) {
    assert.equal((await start(handlers, "/api/match/start", { ...types, startPositions: { left: position() } })).status, 400);
  }
  for (const nothing of [undefined, null, {}, { left: null, right: null }]) assert.equal(normalizeStartPositions(nothing, { types: BOTS }), null);
});

test("left, right or both start from the position, and the other side as always", async () => {
  const handlers = host(), other = position({ drawn: 30, board: board("_JJJ______"), hold: null, combo: 0, b2b: 0, garbage: [] });
  const seen = ({ board: cells, current, hold, next, combo, b2b, garbage }) => ({ board: cells, current, hold, next: next.slice(0, 5), combo, b2b, rows: garbage.map(({ amount }) => amount), pieces: 0 });
  for (const path of PATHS) {
    const ordinary = (await start(handlers, path, {})).view;
    assert.deepEqual(ordinary.startPosition.enabled, false);
    for (const startPositions of [{ left: position() }, { left: null, right: position() }, { left: position(), right: other }]) {
      const { status, view } = await start(handlers, path, { startPositions });
      assert.equal(status, 200, view.error);
      for (const [index, side] of ["left", "right"].entries()) {
        assert.deepEqual(opening(view.bots[index]), startPositions[side] ? seen(startPositions[side]) : opening(ordinary.bots[index]), `${path} ${side}`);
      }
      assert.deepEqual([view.turnNumber, view.clock.logicalFrame, view.startPosition.left, view.startPosition.right],
        [0, 0, startPositions.left ? { turn: 20 } : null, startPositions.right ? { turn: 20 } : null]);
    }
    // The next round of a series and a restart send the same position with another seed.
    const [first, second] = [(await start(handlers, path, { seed: 1, startPositions: { left: position() } })).view, (await start(handlers, path, { seed: 2, startPositions: { left: position() } })).view];
    assert.deepEqual(opening(first.bots[0]), opening(second.bots[0]));
    assert.notDeepEqual(first.bots[1].next, second.bots[1].next);
    // The 1P side has the position in place of its initial garbage; the setting works where the position is the other side's.
    const handicap = { enabled: true };
    assert.equal((await start(handlers, path, { handicap, startPositions: { left: position() } })).view.handicap.enabled, false);
    assert.equal((await start(handlers, path, { handicap, startPositions: { right: position() } })).view.handicap.enabled, true);
  }
});

test("rows sent before the start decide the opener's double cancel, in both ways of playing", () => {
  // Four rows but for the last column, an I piece, six rows on the gauge, in the first 14 pieces: having sent more than is coming, a quad cancels
  // its 4 rows; having sent less, it cancels all 6 (the S2 rule: twice as much while the gauge is not below what was sent). The row on top stays,
  // so that no perfect clear adds to the 4, and no cleared row is garbage, which would add 1.
  const opener = (sent) => position({ drawn: 5, board: board("JJ________", ...Array(4).fill("JJJJJJJJJ_")), current: "I", next: [..."TOTOTOTOT"], bag: null, hold: null, combo: 0, b2b: 0, sent, garbage: [{ amount: 6, holeSize: 1 }] });
  const initial = guiStateToCanonical(toS2GuiState(createGame(5)));
  const left = (sent) => {
    const { left: state } = canonicalStartPositions({ left: opener(sent), right: null }, { initial, seed: 1, bagSeed: 1 }).states;
    const { placement } = analyzeSimpleS2FinalPlacements(state, { topN: 64 }).moves.find(({ transition }) => transition.lockResult.lines === 4);
    const drop = applyTransition(state, { kind: "placement", placement }, state.rulesetId);
    const round = createInputExecutionRound({ seed: 1, startPositionById: { left: engineStartPosition(opener(sent), { seed: 1 }) } });
    const keys = ["rotateCW", ...Array(6).fill("moveRight"), "hardDrop"].flatMap((key) => ["keydown", "keyup"].map((type) => ({ frame: 0, type, data: { key, subframe: 0 } })));
    round.tick({ left: keys });
    assert.equal(round.refereeLastLock("left").clear.lines, 4);
    return [drop.nextState.garbage.packets.reduce((sum, { amount }) => sum + amount, 0), round.refereeView().players[0].pendingRows];
  };
  assert.deepEqual(left(7), [2, 2]);
  assert.deepEqual(left(0), [0, 0]);
});

test("NEXT goes on with the bag of the round, and otherwise by the 7-bag rule in an order of the match's seed", () => {
  for (const model of ["triangle", "legacy"]) for (let drawn = 0; drawn < 15; drawn += 1) {
    const own = startQueue(position({ drawn }), { seed: 5, model });
    assert.equal(own.model, "triangle");
    assert.deepEqual(extendStartQueue(own.queue, own, 90).queue.slice(0, 90), SEQUENCE.slice(drawn, drawn + 90));
    // Without the bag, and also with fewer pieces than reach its end: what is known stays, and every bag from there on is whole.
    for (const shown of [19, 13, 6, 3, 1]) {
      const start = position({ drawn, bag: null }), known = [start.current, ...start.next].slice(0, shown + 1);
      const filled = startQueue({ ...start, next: known.slice(1) }, { seed: 5, model }), long = extendStartQueue(filled.queue, filled, 70).queue;
      assert.deepEqual(long.slice(0, known.length), known);
      assert.ok((drawn + filled.queue.length) % 7 === 0 && filled.queue.length >= 14);
      for (let from = (7 - drawn % 7) % 7; from + 7 <= 70; from += 7) assert.equal(new Set(long.slice(from, from + 7)).size, 7, `${model} ${drawn} ${shown} ${from}`);
      assert.notDeepEqual(long, extendStartQueue(...Object.values((({ queue, ...generator }) => ({ queue, generator }))(startQueue({ ...start, next: known.slice(1) }, { seed: 6, model }))), 70).queue);
    }
  }
  // A bag that does not deal the recorded pieces is not theirs.
  assert.equal(startQueue(position({ bag: { seed: 778 } }), { seed: 5, model: "legacy" }).model, "legacy");
});

test("a bot is asked about the position, and about nothing behind it", async () => {
  const asked = [], handlers = createGuiRequestHandlers({ cc2: { propose: (request) => { asked.push(request); return new Promise(() => {}); }, closeSessions: async () => {} } });
  const right = position({ bag: { seed: 1234567 }, next: undefined, sent: 765432 });
  const dealt = extendTriangleSeededQueue([], 1234567, 35).queue;
  Object.assign(right, { current: dealt[20], next: dealt.slice(21, 35) });
  const { status, view } = await start(handlers, PATHS[0], { startPositions: { right } });
  assert.equal(status, 200, view.error);
  await handlers.handle({ method: "POST", path: "/api/input-match/step", body: { sessionId: view.sessionId, frame: 1 } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(asked.length, 1);
  const { state } = asked[0];
  assert.deepEqual([rowsText(state.board), state.queue.join(""), state.hold, state.combo, state.back_to_back], [right.board, dealt.slice(20, 34).join(""), "T", 2, true]);
  assert.doesNotMatch(JSON.stringify(asked[0]), /1234567|765432|lastHoleColumn|rngState/u);
});

test("a real-time round from a position is played and scored, and offered as no file, also by the writer itself", async () => {
  // An empty board: nothing but the pieces and the chain tells that it is no ordinary start.
  const handlers = host(), empty = position({ board: board(), garbage: [] });
  const { view } = await start(handlers, PATHS[0], { startPositions: { left: empty } }), { sessionId } = view;
  let state = view;
  for (let frame = 0; frame < 4000 && state.status === "active"; frame += 1) {
    const drop = frame % 4 === 0 ? ["keydown", "keyup"].map((type) => ({ frame, type, data: { key: "hardDrop", subframe: 0 } })) : [];
    state = (await handlers.handle({ method: "POST", path: "/api/input-match/step", body: { sessionId, frame: frame + 1, inputs: drop } })).body;
  }
  assert.equal(state.status, "complete", state.error);
  const read = (what) => handlers.handle({ method: "GET", path: `/api/input-match/${what}?sessionId=${sessionId}` });
  assert.deepEqual([(await read("round")).body.replayDisabled, (await read("round")).body.players], ["start-position", []]);
  assert.match((await read("ttrm")).body.error, /replay position/u);

  const round = createInputExecutionRound({ seed: 3, startPositionById: { left: engineStartPosition(empty, { seed: 3 }) } });
  while (round.status === "active") round.tick({ left: round.frame % 4 ? [] : ["keydown", "keyup"].map((type) => ({ frame: round.frame, type, data: { key: "hardDrop", subframe: 0 } })) });
  assert.throws(() => buildExecutedInputTtrm(round), /started from a replay position/u);
});

/** A fixed-search match between two simple players through the product's controller, lock commit, refill and recorder: its saved document. */
function savedMatch(startPositions, { seed = 42, rounds = 24 } = {}) {
  const scenario = createGame(seed), initial = guiStateToCanonical(toS2GuiState(scenario)), { states, queues, nextPacketId } = canonicalStartPositions(startPositions, { initial, seed, bagSeed: scenario.bagSeed });
  const match = createBotMatch({ mode: "paced", ppsByBotId: { left: 1, right: 1 }, nextPacketId, bots: [{ id: "left", gameId: 1, state: states.left }, { id: "right", gameId: 2, state: states.right }] });
  const session = { match, humanSide: null, toppedOut: [], recording: createMatchRecording({ match, meta: { users: [] }, startPosition: startPositions === null ? null : startPositionRecord(startPositions), startCounters: startCounters(startPositions) }) };
  for (let played = 0; played < rounds && !session.forcedOutcome && session.toppedOut.length === 0; played += 1) {
    for (const { id } of session.match.bots) {
      const { queue } = botMatchToGuiState(session.match, id), longer = extendStartQueue(queue, queues[id], 28);
      queues[id].bagSeed = longer.bagSeed;
      if (longer.queue.length > queue.length) session.match = extendBotMatchQueue(session.match, id, longer.queue);
    }
    commitMatchLocks(session, botMatchNextStep(session.match).botIds.map((botId) => {
      const { state } = session.match.bots.find(({ id }) => id === botId), [best] = analyzeSimpleS2FinalPlacements(state, { topN: 1 }).moves;
      return { botId, move: null, result: { transition: best.transition, comparison: { positionFingerprint: fullStateKey(state), witness: { placement: best.placement } } } };
    }));
  }
  const done = finishMatchRecording(session.recording, { match: session.match, outcome: { complete: true, winnerBotId: "left", reason: "top-out" } });
  return validateReplayIRDocument(JSON.parse(JSON.stringify(buildMatchReplay([done], { users: [] }))));
}

test("a saved fixed-search match is a start again at any turn, whether it began from a position or not", async () => {
  const handlers = host();
  for (const [begun, startPositions] of [["ordinary", null], ["a position with HOLD in use", { left: position(), right: null }], ["a position without HOLD", { left: position({ hold: null, drawn: 19, turn: 20, piecesPlaced: 19 }), right: null }]]) {
    const [round] = savedMatch(startPositions).rounds, [player] = round.players, from = startPositions?.left;
    assert.equal(Object.hasOwn(round, "startPosition"), from !== undefined, begun);
    assert.equal(Object.hasOwn(player.initial, "start"), from !== undefined, begun);
    assert.ok(player.locks.length >= 10);
    // The first point shows the chain it began with, to the viewer and to an analysis.
    assert.deepEqual(statsAt(player, 0, 0).chain, { b2b: from?.b2b ?? 0, combo: from?.combo ?? 0 });
    const first = replayAnalysisPosition(player, 1).position;
    assert.deepEqual([first.b2b, first.combo, first.lastWasClear, first.piecesPlaced], from === undefined ? [0, 0, false, 0] : [3, 2, true, from.piecesPlaced]);
    for (const turn of [1, 2, 6, player.locks.length, player.locks.length + 1]) {
      const frame = turn === 1 ? 0 : player.locks[turn - 2].frame, { status, position: again } = replayStartPosition(player, { turn, frame }), at = `${begun}, turn ${turn}`;
      assert.equal(status, "ready", at);
      assert.equal(replayTurnAt(player, frame), turn, at);
      const point = player.locks[turn - 2] ?? player.initial, [NAMES] = ["_ILOZTJSG"];
      assert.deepEqual([again.current, ...again.next], [point.current, ...point.next].slice(0, again.next.length + 1).map((code) => NAMES[code]), at);
      assert.equal(again.piecesPlaced, (from?.piecesPlaced ?? 0) + turn - 1, at);
      // NEXT ends with a bag of the round that is replayed: counted from the pieces that came out, HOLD once and not twice.
      assert.ok(again.next.length >= 13 && again.next.length <= 19 && (again.drawnBefore + again.next.length + 1) % 7 === 0, at);
      assert.equal(again.drawnBefore, (from === undefined ? 0 : from.drawnBefore) + turn - 1 + (point.hold === null ? 0 : 1) - (from !== undefined && from.hold !== null ? 1 : 0), at);
      for (const path of PATHS) {
        const { status: code, view } = await start(handlers, path, { startPositions: { left: again } });
        assert.equal(code, 200, `${at} ${path} ${view.error}`);
        assert.deepEqual(view.bots[0].next.slice(0, 5), again.next.slice(0, 5), at);
      }
      // After what was kept, a generator of the new match deals whole bags.
      const queue = startQueue(again, { seed: 9, model: "legacy" }), kept = [again.current, ...again.next];
      assert.deepEqual(extendStartQueue(queue.queue, queue, 60).queue.slice(0, 60), extendSeededQueue(kept, 9, 60).queue.slice(0, 60), at);
    }
  }
});

test("an old record without the queue on the gauge starts with the rows that its events leave", () => {
  const [round] = savedMatch({ left: position(), right: null }).rounds, [player] = round.players;
  delete player.visual;
  assert.deepEqual(replayStartPosition(player, { turn: 1, frame: 0 }).position.garbage.map(({ amount }) => amount), [3, 2]);
});

test("the local server opens the same start", async () => {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  const server = spawn(process.execPath, ["scripts/cc2-gui-server.mjs", `--port=${port}`], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }), exited = once(server, "exit");
  try {
    let output = "";
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(output)), 30_000), read = (chunk) => { output += chunk; if (output.includes("CC2 GUI:")) { clearTimeout(timer); resolve(); } };
      server.stdout.on("data", read);
      server.stderr.on("data", read);
    });
    const body = { ...BOTS, seed: 42, maxTurns: null, startPositions: { left: position(), right: position({ drawn: 33, bag: null }) } }, handlers = host();
    for (const path of PATHS) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), local = await response.json();
      const { view } = await start(handlers, path, { startPositions: body.startPositions });
      assert.equal(response.status, 200, local.error);
      for (const index of [0, 1]) assert.deepEqual(opening(local.bots[index]), opening(view.bots[index]), path);
      assert.deepEqual(local.startPosition, view.startPosition);
    }
    const refused = await fetch(`http://127.0.0.1:${port}/api/match/start`, { method: "POST", body: JSON.stringify({ left: "human", seed: 1, startPositions: { left: position() } }) });
    assert.equal(refused.status, 400);
  } finally {
    server.kill();
    await exited;
  }
});
