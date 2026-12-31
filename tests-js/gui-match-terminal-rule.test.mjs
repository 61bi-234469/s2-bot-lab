// How a GUI match outside TTRM INPUT ends since Sold Slear 1.7: spawn-blockout-clutch/2 for everyone
// (src-js/match-terminal-rule.mjs, src-js/gui-match-locks.mjs).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { createGame, toS2GuiState } from "../cc2-gui/game.mjs";
import { dropped, lockSubmission, pieceCells, spawnPlacement } from "../cc2-gui/human-play.mjs";
import { GUI_MATCH_TERMINAL_RULE, matchOutcome, savedTerminalRule } from "../src-js/bot-match-options.mjs";
import { createBotMatch } from "../src-js/bot-match-controller.mjs";
import { cc2MoveToCanonicalPlacement } from "../src-js/cc2-s2-adapter.mjs";
import { createCc2WasmSession } from "../src-js/cc2-wasm-engine.mjs";
import { commitHumanTopOut, commitMatchLocks } from "../src-js/gui-match-locks.mjs";
import { createGuiRequestHandlers } from "../src-js/gui-request-handlers.mjs";
import { guiStateToCanonical } from "../src-js/gui-state.mjs";
import { INPUT_BOT_PROFILES } from "../src-js/input-bot-contract.mjs";
import * as terminalRule from "../src-js/match-terminal-rule.mjs";
import { createMatchRecording, finishMatchRecording } from "../src-js/replay/bot-match-recorder.mjs";
import { RULESET_IDS, resolvePlacementRules } from "../src-js/ruleset-profiles.mjs";
import { fullStateKey } from "../src-js/state-keys.mjs";
import { applyTransition } from "../src-js/transition.mjs";
import { placementGeometry } from "../src-js/triangle/placement-geometry.mjs";
import { emptyF14Decision, fakeF14Decision } from "./helpers/fake-f14-decision.mjs";
import { humanTurn, playHuman } from "./helpers/human-match-player.mjs";

const geometry = placementGeometry(resolvePlacementRules(RULESET_IDS.s2Observed));
const base = guiStateToCanonical(toS2GuiState(createGame(42)));
const F14 = new Set(["cc2-s2-champion", ...Object.keys(INPUT_BOT_PROFILES).filter((id) => id.startsWith("cc2-s2-champion-") && id !== "cc2-s2-champion-legacy")]);

// ---- the one function ----

test("both hosts end a game by the same functions", () => {
  assert.equal(GUI_MATCH_TERMINAL_RULE, "spawn-blockout-clutch/2");
  for (const host of ["../scripts/cc2-gui-server.mjs", "../src-js/gui-request-handlers.mjs"]) {
    const source = readFileSync(new URL(host, import.meta.url), "utf8");
    // Every lock of a host goes through commitMatchLocks: neither advances a match itself.
    assert.deepEqual(source.match(/advanceBotMatch\(|appendMatchLocks\(|\.slice\(20\)/g), null, host);
    assert.ok(source.match(/commitMatchLocks\(/g).length >= 2, host);
  }
});

// ---- one round of locks ----

/** A cell that lets a T, J, Z and I out and blocks L, S and O. */
const RIGHT_OF_SPAWN = [[5, 22]];
const cellsOf = (filled) => {
  const cells = Array(400).fill("_");
  for (const [x, y] of filled) cells[y * 10 + x] = "G";
  return cells.join("");
};
function sideOf({ filled = [], current = "T", hold = "L", known = ["J", "I", "Z", "O", "S", "T"], clutch = false, packets = [] } = {}) {
  const state = structuredClone(base);
  state.board.cells = cellsOf(filled);
  Object.assign(state.pieces, { current, hold, known });
  state.movement.lastWasClear = clutch;
  state.garbage.packets = packets;
  state.time.logicalFrame = 60; // rows that arrived at frame 0 are due
  return state;
}
function sessionOf(left, right, humanSide = null) {
  const match = createBotMatch({ bots: [{ id: "left", gameId: 1, state: sideOf(left) }, { id: "right", gameId: 2, state: sideOf(right) }],
    mode: "simultaneous" });
  return { match, recording: createMatchRecording({ match, meta: { users: [{ id: "left", username: "L" }, { id: "right", username: "R" }] } }),
    humanSide, forcedOutcome: null, toppedOut: [] };
}
const EMPTY = Array.from({ length: 40 }, () => Array(10).fill(null));
/** The lock of one side: its piece, or the one its HOLD brings out, on the floor in the left columns. */
function lockOf(session, botId, usedHold) {
  const { state } = session.match.bots.find((bot) => bot.id === botId);
  const piece = usedHold ? state.pieces.hold ?? state.pieces.known[0] : state.pieces.current;
  const lying = dropped(geometry, EMPTY, spawnPlacement(geometry, EMPTY, piece, usedHold));
  const placement = lockSubmission({ ...lying, x: lying.x - Math.min(...pieceCells(geometry, lying).map(([x]) => x)) });
  const transition = applyTransition(state, { kind: "placement", placement });
  assert.equal(transition.legality.legal, true, JSON.stringify(transition.legality));
  return { botId, positionFingerprint: fullStateKey(state), result: { transition }, move: placement };
}
const outcomeOf = (session) => session.forcedOutcome ?? matchOutcome(session.match.bots.map(({ id }) => ({ id, toppedOut: session.toppedOut.includes(id) })), 1, null);
const locks = (round) => Object.fromEntries(round.players.map((player) => [player.id, player.locks.length]));
const commit = (session, held, options) => commitMatchLocks(session, ["left", "right"].map((id) => lockOf(session, id, held.includes(id))), options);

test("a HOLD whose piece cannot come out ends the match before that round's locks", () => {
  for (const [label, sides, held, winner] of [
    ["the left side", [{ filled: RIGHT_OF_SPAWN }, {}], ["left", "right"], "right"],
    ["the right side", [{}, { filled: RIGHT_OF_SPAWN }], ["right"], "left"],
    ["both", [{ filled: RIGHT_OF_SPAWN }, { filled: RIGHT_OF_SPAWN }], ["left", "right"], null],
    ["an empty HOLD: the next piece comes out", [{ filled: RIGHT_OF_SPAWN, hold: null, known: ["S", "T", "J", "I", "Z", "O"] }, {}], ["left"], "right"],
  ]) {
    const session = sessionOf(...sides), before = session.match;
    commit(session, held);
    assert.deepEqual(outcomeOf(session), { complete: true, reason: "hold-top-out", winnerBotId: winner }, label);
    // Neither side's lock of that round is final: none is in the match, its counts or the save.
    assert.equal(session.match, before, label);
    const round = finishMatchRecording(session.recording, { outcome: outcomeOf(session), match: session.match });
    assert.deepEqual(locks(round), { left: 0, right: 0 }, label);
    assert.equal(round.result.winnerId, winner, label);
    for (const player of round.players) {
      assert.equal(player.terminal.alive, player.id === winner, `${label} ${player.id}`);
      assert.equal(round.result.reasons[player.id], player.id === winner ? "winner" : "hold-top-out", label);
    }
  }
});

test("the same boards play on without that HOLD, with a piece that fits, or right after a clear", () => {
  for (const [label, left, held] of [
    ["no HOLD", { filled: RIGHT_OF_SPAWN }, []],
    ["a held piece that fits", { filled: RIGHT_OF_SPAWN, hold: "Z" }, ["left"]],
    ["an empty HOLD and a next piece that fits", { filled: RIGHT_OF_SPAWN, hold: null }, ["left"]],
    ["clutch", { filled: RIGHT_OF_SPAWN, clutch: true }, ["left"]],
  ]) {
    const session = sessionOf(left, {});
    commit(session, held);
    assert.equal(outcomeOf(session).complete, false, label);
    assert.deepEqual(locks(finishMatchRecording(session.recording, { outcome: outcomeOf(session), match: session.match })), { left: 1, right: 1 }, label);
  }
});

test("the next piece of a side that locked decides it: one side, both, incoming rows, and clutch after a clear", () => {
  // The J of the queue has its spawn cells (3,21) (4,21) (5,21) (3,22).
  const blocked = { filled: [[4, 21]] };
  const end = (left, right, options) => { const session = sessionOf(left, right); commit(session, [], options); return outcomeOf(session); };
  assert.deepEqual(end(blocked, {}), { complete: true, reason: "top-out", winnerBotId: "right" });
  assert.deepEqual(end({}, blocked), { complete: true, reason: "top-out", winnerBotId: "left" });
  assert.deepEqual(end(blocked, blocked), { complete: true, reason: "top-out", winnerBotId: null });
  // Cells above row 20 that leave the spawn free end nothing.
  assert.equal(end({ filled: Array.from({ length: 26 }, (_, y) => [9, y]) }, {}, {}).complete, false);
  // Rows that arrive with the lock count: the cell of row 19 rises to 21.
  const packets = [{ packetId: 9, sourceGameId: 2, amount: 2, holeSize: 1, arrivalFrame: 0, confirmed: true, order: 0 }];
  assert.equal(end({ filled: [[4, 19]] }, {}).complete, false);
  assert.deepEqual(end({ filled: [[4, 19]], packets }, {}), { complete: true, reason: "top-out", winnerBotId: "right" });
  // The lock clears row 0 and leaves the cell of row 22 in row 21: the next piece rises over it.
  const clearing = { filled: [[4, 22], ...[3, 4, 5, 6, 7, 8, 9].map((x) => [x, 0])] };
  assert.equal(end(clearing, {}).complete, false);
  assert.deepEqual(end({ filled: clearing.filled.slice(0, -1).map(([x, y]) => (y === 22 ? [x, 21] : [x, y])) }, {}).winnerBotId, "right", "the same without a clear");
});

test("the STALL PENALTY rows of the 1P side count for its HOLD and its next piece, and for no other side", () => {
  const end = (humanSide, held, options, left = { filled: [[5, 20]] }) => { const session = sessionOf(left, {}, humanSide); commit(session, held, options); return outcomeOf(session); };
  assert.equal(end("left", ["left"], {}).complete, false);
  assert.equal(end("left", ["left"], { penalty: { rows: 2, rowsAfterLock: 0 } }).reason, "hold-top-out");
  assert.equal(end("left", [], { penalty: { rows: 2, rowsAfterLock: 0 } }).complete, false);
  assert.deepEqual(end("left", [], { penalty: { rows: 0, rowsAfterLock: 1 } }), { complete: true, reason: "top-out", winnerBotId: "right" });
  assert.equal(end(null, ["left"], { penalty: { rows: 2, rowsAfterLock: 1 } }).complete, false);
  // No room for the rows on the 40 of the board is a loss as well.
  assert.equal(end("left", [], { penalty: { rows: 0, rowsAfterLock: 1 } }, { filled: [[0, 39]] }).reason, "top-out");
});

test("the 1P side can end its own match only when its piece really has no spawn", () => {
  const lose = (left, claim) => { const session = sessionOf(left, {}, "left"); commitHumanTopOut(session, claim); return session.forcedOutcome; };
  assert.deepEqual(lose({ filled: RIGHT_OF_SPAWN }, { usedHold: true }), { complete: true, reason: "hold-top-out", winnerBotId: "right" });
  assert.deepEqual(lose({ filled: [[4, 20]] }, { rows: 1 }), { complete: true, reason: "top-out", winnerBotId: "right" });
  for (const [left, claim] of [[{ filled: RIGHT_OF_SPAWN }, {}], [{ filled: RIGHT_OF_SPAWN, clutch: true }, { usedHold: true }], [{ filled: [[4, 20]] }, { rows: 0 }]]) {
    assert.throws(() => lose(left, claim), /can still spawn/);
  }
});

// ---- whole matches on the browser's host (the local server's are in gui-turn-match-native.test.mjs) ----

const rowsOf = (board) => board.map((row) => row.map((cell) => cell ?? null));
const topOf = (board, xs) => Math.max(-1, ...xs.flatMap((x) => board.flatMap((row, y) => (row[x] === null ? [] : [y]))));
/** Where a dropped piece lies, as the engines name it. */
function moveOf(piece, x, lowest) {
  const wanted = pieceCells(geometry, { ...spawnPlacement(geometry, EMPTY, piece) });
  const dx = x - Math.min(...wanted.map(([column]) => column)), dy = lowest - Math.min(...wanted.map(([, row]) => row));
  const target = wanted.map(([column, row]) => `${column + dx},${row + dy}`).sort().join(" ");
  for (let y = 0; y < 40; y += 1) for (let column = 0; column < 10; column += 1) {
    const location = { type: piece, orientation: "north", x: column, y };
    if (pieceCells(geometry, cc2MoveToCanonicalPlacement({ queue: [piece] }, { location, spin: "none" })).map((cell) => cell.join(",")).sort().join(" ") === target) return location;
  }
  throw new Error(`no move for ${piece}`);
}
/**
 * The move of a bot that stacks the spawn columns up to row 20 exactly and puts what does not fit on the sides, and then either
 * blocks the spawn (`finish`) or returns null.
 */
function towerMove({ board, queue: [piece] }, finish) {
  const rows = rowsOf(board), middle = [3, 4, 5, 6];
  const drop = (from) => dropped(geometry, rows, from), spawned = spawnPlacement(geometry, rows, piece);
  const lie = (placement) => { const cells = pieceCells(geometry, placement); return { x: Math.min(...cells.map(([x]) => x)), low: Math.min(...cells.map(([, y]) => y)), high: Math.max(...cells.map(([, y]) => y)) }; };
  const inMiddle = lie(drop(spawned));
  if (topOf(rows, middle) >= 20) return finish ? moveOf(piece, inMiddle.x, inMiddle.low) : null;
  if (inMiddle.high <= 20) return moveOf(piece, inMiddle.x, inMiddle.low);
  const beside = [-3, 3, 4].map((dx) => ({ ...spawned, x: spawned.x + dx })).filter((from) => pieceCells(geometry, from).every(([x]) => x >= 0 && x < 10 && !middle.includes(x)))
    .map((from) => lie(drop(from))).sort((a, b) => a.high - b.high)[0];
  return beside ? moveOf(piece, beside.x, beside.low) : moveOf(piece, inMiddle.x, inMiddle.low);
}
/** The engines of the browser's host: towers first, then `last(asked)` where the tower has reached row 20 (absent: it blocks the spawn). */
function towerEngines(last = null) {
  const empty = () => Object.assign(new Error("CC2 returned no suggested move"), { suggestionReceived: true,
    moveInfo: { selections: 512, nodes: 0, candidate_values: [], extra: "fixed selection budget complete" } });
  return { empty, asked: [], async propose(payload) {
    const move = towerMove(payload.state, last === null);
    if (move === null) return last(payload, "propose", empty);
    return { suggestion: { moves: [{ location: move, spin: "none" }] } };
  }, async decideF14(payload) {
    const move = towerMove(payload.request.start, last === null);
    return move === null ? last(payload, "decideF14") : fakeF14Decision(payload, move);
  }, async closeSessions() {} };
}
function host(engines) {
  const handlers = createGuiRequestHandlers({ cc2: engines, now: () => 0, wait: async () => {} });
  const handle = (path, body) => handlers.handle({ method: body === undefined ? "GET" : "POST", path, body: body ?? null });
  return { handle, async call(path, body) { const { status, body: answer } = await handle(path, body); assert.equal(status, 200, JSON.stringify(answer)); return answer; } };
}
async function playBots({ call }, body, limit = 60) {
  const start = await call("/api/match/start", { right: "s2-simple", seed: 42, ...body });
  let view = start, above = 0;
  for (let step = 0; step < limit && !view.outcome.complete; step += 1) {
    view = await call("/api/match/step", {});
    const [{ board }] = view.bots;
    if (!view.outcome.complete && topOf(rowsOf(board), [3, 4, 5, 6]) >= 20) above += 1;
  }
  return { start, view, above, round: await call("/api/match/round") };
}
const PACED = { leftParameters: { ppsEnabled: true, pps: 20 } };

test("every bot's match goes on above row 20 and ends when its piece cannot come out; the save names the rule", async () => {
  for (const left of Object.keys(INPUT_BOT_PROFILES)) {
    const { start, view, above, round } = await playBots(host(towerEngines()), { left, ...PACED });
    assert.equal(start.replayMeta.match.terminalRule, GUI_MATCH_TERMINAL_RULE, left);
    assert.ok(above >= 1, `${left}: the old rule would have ended this match`);
    assert.deepEqual(view.outcome, { complete: true, reason: "top-out", winnerBotId: "right" }, left);
    assert.equal(view.bots[0].toppedOut, true, left);
    assert.deepEqual([round.result.winnerId, round.result.reasons.left], ["right", "top-out"], left);
  }
});

test("the kind of match does not change the rule, and no request can", async () => {
  for (const body of [{ left: "cc2-s2-champion", fairComparison: true }, { left: "cc2-s2-champion", maxTurns: 5 }, { left: "human" }, { left: "human", turnMatch: { enabled: true, order: "simultaneous" } },
    { left: "human", handicap: { enabled: true, rows: 3 } }, { left: "s2-simple", terminalRule: "visible-row-20/1" }]) {
    const { replayMeta } = await host(towerEngines()).call("/api/match/start", { right: "cc2-s2-champion", seed: 42, ...body });
    assert.equal(savedTerminalRule(replayMeta.match), GUI_MATCH_TERMINAL_RULE, JSON.stringify(body));
  }
});

// ---- a bot without a move ----

test("a bot without a move above row 20 loses that match, with the evidence, and the next one starts", async () => {
  const noMove = towerEngines((payload, op, empty) => { if (op === "propose") throw empty(); return emptyF14Decision(payload); });
  const browser = host(noMove);
  for (const left of Object.keys(INPUT_BOT_PROFILES)) {
    const { view, above, round } = await playBots(browser, { left, ...PACED });
    assert.ok(above >= 1, left);
    const { proposalResult, ...outcome } = view.outcome;
    assert.deepEqual(outcome, { complete: true, reason: "no-suggested-move", winnerBotId: "right" }, left);
    assert.equal(proposalResult.diagnostics.noMoveBasis, F14.has(left) ? "f14-empty-candidates-after-lock" : "verified-gui-empty-suggestion", left);
    assert.deepEqual([round.result.winnerId, round.result.reasons.left, round.result.proposalResult.status], ["right", "no-suggested-move", "terminal"], left);
  }
});

test("a move-1 answer without a move, a broken answer and a timeout stay failures", async () => {
  const first = (failure) => ({ async propose() { return failure("propose"); }, async decideF14(payload) { return failure("decideF14", payload); }, async closeSessions() {} });
  const { empty } = towerEngines();
  for (const left of ["cc2-raw", "cc2-chouhy", "cc2-s2-champion-pps-band-auto", "cc2-s2-champion"]) {
    for (const [label, last, atFirst] of [
      ["no move at move 1", (op, payload) => { if (op === "propose") throw empty(); return emptyF14Decision(payload); }, true],
      ["another error of the core", (op, payload) => { if (op === "propose") throw new Error("CC2 exited with code 1"); return { ...emptyF14Decision(payload), reason: "selection-failed" }; }, false],
      ["an answer to another request", (op, payload) => { if (op === "propose") throw Object.assign(empty(), { moveInfo: null }); return { ...emptyF14Decision(payload), requestId: "other" }; }, false],
      ["a timeout", () => { throw new Error("CC2 did not send a suggestion within 10000 ms"); }, false],
    ]) {
      const { call, handle } = host(atFirst ? first(last) : towerEngines((payload, op) => last(op, payload)));
      let view = await call("/api/match/start", { left, right: "s2-simple", seed: 42, ...PACED }), answer = { status: 200, body: view };
      for (let step = 0; step < 60 && answer.status === 200 && !answer.body.outcome.complete; step += 1) answer = await handle("/api/match/step", {});
      const outcome = answer.body.outcome;
      assert.ok(answer.status !== 200 || (outcome.reason === "proposal-failure" && outcome.winnerBotId === null), `${left} ${label}: ${answer.status} ${JSON.stringify(outcome)}`);
    }
  }
});

test("an empty answer of the F14 core is the loss at every QUEUE DEPTH; a broken one stays a failure", async () => {
  for (const left of F14) for (const queueDepth of [14, 15, 28]) {
    const start = { left, leftParameters: { ...PACED.leftParameters, queueDepth } }, label = `${left} ${queueDepth}`;
    const asked = [], browser = host(towerEngines((payload) => { asked.push(payload.request.start.queue.length); return emptyF14Decision(payload); }));
    const { view } = await playBots(browser, start);
    assert.deepEqual(asked, [queueDepth], label);
    assert.deepEqual([view.outcome.reason, view.outcome.winnerBotId], ["no-suggested-move", "right"], label);
    assert.equal((await browser.call("/api/match/start", { ...start, right: "s2-simple", seed: 43 })).outcome.complete, false, label);
    // The gated profiles share one check of the answer; profile B has its own.
    if (left !== "cc2-s2-champion" && left !== "cc2-s2-champion-profile-b") continue;
    for (const broken of [{ requestId: "other" }, { positionId: "other" }, { generation: 0 }, { profileId: "other" }, { type: "other" }, { search: { queueLength: queueDepth } }]) {
      const { call, handle } = host(towerEngines((payload) => ({ ...emptyF14Decision(payload), ...broken })));
      let answer = { status: 200, body: await call("/api/match/start", { right: "s2-simple", seed: 42, ...start }) };
      for (let step = 0; step < 60 && answer.status === 200 && !answer.body.outcome.complete; step += 1) answer = await handle("/api/match/step", {});
      const { outcome } = answer.body;
      assert.ok(answer.status !== 200 || (outcome.reason === "proposal-failure" && outcome.winnerBotId === null), `${label} ${JSON.stringify(broken)}: ${answer.status} ${JSON.stringify(outcome)}`);
    }
  }
});

const wasm = (crate) => new URL(`../bot/${crate}/target/wasm32-unknown-unknown/release/${crate.replaceAll("-", "_")}.wasm`, import.meta.url);
const ENGINES = { "cc2-raw": wasm("cold-clear-2-upstream"), "cc2-chouhy": wasm("cold-clear-2-chouhy"), "cc2-s2-champion-pps-band-auto": wasm("cold-clear-2-s2"), "cc2-s2-champion": wasm("cold-clear-2-s2") };
test("the real engines: CC2, chouhy and Sold Slear 1.6 have no move over a filled row 20 and lose, Sold Slear 1.7 plays on", {
  skip: Object.values(ENGINES).some((file) => !existsSync(file)) && "product WASM not built", timeout: 120_000,
}, async () => {
  const former = "cc2-s2-champion-pps-band-auto";
  for (const [left, file, queueDepth = 14] of [...Object.entries(ENGINES), [former, ENGINES[former], 15], [former, ENGINES[former], 28]]) {
    const session = await createCc2WasmSession({ wasmBytes: readFileSync(file), selectionLimit: "256", searchSeed: "5994928009864282113" });
    let answers = 0;
    const engines = towerEngines((payload, op) => {
      answers += 1;
      return op === "propose" ? session.suggest({ state: payload.state }) : session.decideF14({ request: payload.request, profile: payload.profile });
    });
    try {
      const { view, above } = await playBots(host(engines), { left, leftParameters: { ...PACED.leftParameters, selectionLimit: 256, queueDepth } }, 24);
      assert.ok(answers >= 1 && above >= 1, left);
      if (left === "cc2-s2-champion") assert.ok(answers >= 3 && view.bots[0].stats.turns > above, `${left}: ${answers} ${JSON.stringify(view.outcome)}`);
      else assert.deepEqual([view.outcome.reason, view.outcome.winnerBotId, answers], ["no-suggested-move", "right", 1], `${left} ${queueDepth}`);
    } finally { await session.close(); }
  }
});

// ---- the 1P side ----

const TOWER = { I: { x: 6, turns: 1 }, O: { x: 6 }, T: { x: 6, turns: 1 }, L: { x: 6, turns: 1 }, J: { x: 6, turns: 1 }, S: { x: 6, turns: 1 }, Z: { x: 6, turns: 1 } };
const MIDDLE = Object.fromEntries(Object.entries(TOWER).map(([piece, at]) => [piece, { ...at, x: 4 }]));

test("a person plays on above row 20 for as long as the page can bring the piece out, and loses when it cannot", async () => {
  for (const seed of [2, 5, 6]) {
    const { call } = host(towerEngines());
    const { view, aboveRow20 } = await playHuman(call, await call("/api/match/start", { left: "human", right: "s2-simple", seed }), (piece) => MIDDLE[piece]);
    assert.deepEqual(view.outcome, { complete: true, reason: "top-out", winnerBotId: "right" });
    if (seed === 5) assert.ok(aboveRow20 >= 1);
  }
});

test("a HOLD of a piece that cannot come out loses, alone and in a simultaneous turn; the page's claim is checked", async () => {
  for (const turnMatch of [undefined, { enabled: true, order: "human-first" }, { enabled: true, order: "simultaneous" }]) {
    const { call, handle } = host(towerEngines());
    const start = await call("/api/match/start", { left: "human", right: "s2-simple", seed: 10, ...(turnMatch && { turnMatch }) });
    assert.equal((await handle("/api/match/human-topout", { usedHold: true })).status, 422);
    const turns = turnMatch?.order === "human-first"
      ? async (path, body) => { const view = await call(path, body); return view.outcome.complete ? view : call("/api/match/step", {}); } : call;
    const { view, before } = await playHuman(turns, start, (piece) => TOWER[piece], { claimBlockedHold: true });
    assert.deepEqual(view.outcome, { complete: true, reason: "hold-top-out", winnerBotId: "right" });
    assert.notEqual(humanTurn(before).active, null, "the piece of the turn itself could still come out");
    // Neither half of that turn is played.
    assert.deepEqual(view.bots.map(({ stats }) => stats.turns), before.bots.map(({ stats }) => stats.turns));
    assert.equal(view.bots[0].lines, before.bots[0].lines);
  }
});

test("a save without a rule name is read as the old rule", () => {
  assert.equal(savedTerminalRule({ seed: 1 }), "visible-row-20/1");
  assert.equal(savedTerminalRule(undefined), "visible-row-20/1");
  assert.equal(savedTerminalRule({ terminalRule: GUI_MATCH_TERMINAL_RULE }), GUI_MATCH_TERMINAL_RULE);
});
