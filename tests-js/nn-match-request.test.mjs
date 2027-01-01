// What the experimental network bot is asked in a real-time match (src-js/nn-analysis-request.mjs, `matchRequest`): the fields of
// an analysed position and no other, an opponent of the same frame or the assumed one, and the clock that gives the search the
// referee's garbage multiplier. The bytes of an analysed position have a test of their own.
import assert from "node:assert/strict";
import test from "node:test";
import { Engine } from "@haelp/teto/engine";
import { cases, formFaults } from "../scripts/nn-analysis-cases.mjs";
import * as shared from "../src-js/nn-analysis-request.mjs";
import { EXPERIMENTAL_BOT_PARAMETER_DEFINITIONS, defaultBotParameters, fairComparisonBotParameters, normalizeBotParameters } from "../src-js/bot-parameters.mjs";
import { BOT_DEFAULTS_REVISION, EXPERIMENTAL_DEFAULTS_REVISION, sanitizePreferences } from "../cc2-gui/preferences.mjs";
import { ARM, armOf } from "../src-js/nn-search-bridge.mjs";
import { buildEngineConfig, inputExecutionOptions } from "../src-js/replay/engine-config.mjs";
import { createS2AmountOnlyDecisionState } from "../src-js/s2-amount-only-decision-state.mjs";

const { MATCH_CLOCK, matchClock, matchRequest, matchScreenRefusal } = shared;
const SENT = [4, 0, 1, 0, 0, 2, 0, 0];
const { state } = cases.values().next().value;
const decision = createS2AmountOnlyDecisionState(state), FRAME = decision.lockTime.logicalFrame;
const SCREEN = { id: "s2-opponent-screen-observation/1", frame: FRAME, board: ["XG________", "_________X"], current: { piece: "L", cells: [[4, 20]] }, hold: "S",
  next: ["J", "S", "Z", "O", "T"], pendingRows: 5, b2b: 3, combo: 2 };
const ask = (change = {}) => matchRequest({ decision, lastWasClear: false, opponentScreen: SCREEN, sent: SENT, timeProgression: true, arm: ARM, ...change });
const changed = (value, edit) => { const copy = structuredClone(value); edit(copy); return copy; };

test("a match request has the fields of an analysed position, with the values of the frame it is asked in", () => {
  const { request, assumed, refusal } = ask();
  assert.deepEqual([assumed, refusal], [false, null]);
  assert.deepEqual(request, { arm: ARM, pieces: decision.lockTime.piecesPlaced, opponentB2b: 3, sent: SENT,
    before: { cells: decision.board.cells.replace(/_+$/u, ""), queue: [decision.pieces.current, ...decision.pieces.known.slice(0, 14)].join(""), hold: decision.pieces.hold, holdAvailable: true,
      b2b: decision.chain.b2b, combo: decision.chain.combo, pendingRows: decision.incoming.pendingRows, dueThisLockRows: decision.incoming.dueThisLockRows, lastWasClear: false },
    // The clock of the search and no cells of the falling piece, as in an analysis.
    opponent: { ...SCREEN, frame: decision.lockTime.piecesPlaced * 60, current: { piece: "L", cells: [] } } });
  assert.deepEqual(formFaults({ ...request, sent: Array(8).fill(0) }, ARM), []);
  // A search of another number of visits is named in the request.
  assert.equal(ask({ arm: armOf(200) }).request.arm, "s:0.7:200:8_spawn");
});

test("each thing the network reads changes the request, and nothing else is read", () => {
  const known = JSON.stringify(ask().request), other = (piece) => (piece === "I" ? "O" : "I");
  const own = {
    "own field": (d) => { d.board.cells = `${d.board.cells.slice(0, 95)}G${d.board.cells.slice(96)}`; }, "current piece": (d) => { d.pieces.current = other(d.pieces.current); },
    HOLD: (d) => { d.pieces.hold = other(d.pieces.hold); }, "the 14th NEXT": (d) => { d.pieces.known[13] = other(d.pieces.known[13]); }, B2B: (d) => { d.chain.b2b += 1; }, combo: (d) => { d.chain.combo += 1; },
    "pending rows": (d) => { d.incoming.pendingRows += 1; }, "due rows": (d) => { d.incoming.dueThisLockRows += 1; }, locks: (d) => { d.lockTime.piecesPlaced += 1; },
  };
  assert.ok(decision.pieces.known.length >= 14);
  for (const [name, edit] of Object.entries(own)) assert.notEqual(JSON.stringify(ask({ decision: changed(decision, edit) }).request), known, name);
  const screen = {
    field: (s) => { s.board[1] = "_X_______X"; }, "a cell's kind": (s) => { s.board[0] = "GG________"; }, "falling piece": (s) => { s.current.piece = "I"; }, HOLD: (s) => { s.hold = null; },
    "the fifth NEXT": (s) => { s.next[4] = "I"; }, "pending rows": (s) => { s.pendingRows = 0; }, B2B: (s) => { s.b2b = 0; }, combo: (s) => { s.combo = 0; },
  };
  for (const [name, edit] of Object.entries(screen)) assert.notEqual(JSON.stringify(ask({ opponentScreen: changed(SCREEN, edit) }).request), known, `opponent: ${name}`);
  assert.notEqual(JSON.stringify(ask({ sent: [0, ...SENT.slice(1)] }).request), known);
  assert.notEqual(JSON.stringify(ask({ lastWasClear: true }).request), known);

  // Whatever else a decision carries, and where the opponent's piece is on its way down, stay out.
  const unread = changed(decision, (d) => { d.garbage = { holes: [3] }; d.incoming.packets = [{ hole: 3, frame: 9 }]; d.pieces.queueModel = { seed: 7 }; d.pieces.known.splice(14, Infinity, "I", "I"); d.movement = { frame: 1 }; });
  assert.equal(JSON.stringify(ask({ decision: unread }).request), known);
  assert.equal(JSON.stringify(ask({ opponentScreen: changed(SCREEN, (s) => { s.current.cells = [[0, 0]]; }) }).request), known);
});

test("NEXT is the number of the player's own pieces in the request, 14 without it, and never one of the opponent's", () => {
  const other = (piece) => (piece === "I" ? "O" : "I"), { current, known } = decision.pieces, text = (change) => JSON.stringify(ask(change).request);
  // An assumed opponent is made from these pieces, so it may not read past them either.
  for (const opponentScreen of [SCREEN, null]) {
    for (const nextPieces of [5, 9, 14]) {
      const asked = { opponentScreen, nextPieces }, { request } = ask(asked), at = (i) => ({ ...asked, decision: changed(decision, (d) => { d.pieces.known[i] = other(d.pieces.known[i] ?? "T"); }) });
      assert.equal(request.before.queue, [current, ...known.slice(0, nextPieces)].join(""));
      assert.deepEqual(request.opponent.next, opponentScreen?.next ?? known.slice(0, 5));
      assert.notEqual(text(at(nextPieces - 1)), text(asked), `NEXT ${nextPieces}: its last piece`);
      assert.equal(text(at(nextPieces)), text(asked), `NEXT ${nextPieces}: the piece after it`);
      // Nothing but the queue follows the setting.
      assert.equal(JSON.stringify(request).replace(request.before.queue, ""), text({ opponentScreen }).replace([current, ...known.slice(0, 14)].join(""), ""));
    }
    assert.equal(text({ opponentScreen }), text({ opponentScreen, nextPieces: 14 }));
    assert.equal(text({ opponentScreen, nextPieces: undefined }), text({ opponentScreen }));
  }
});

test("the setting NEXT is from 5 to 14, is left out at 14, and is read back from saved settings", () => {
  const bot = shared.BOT_ID, read = (parameters) => normalizeBotParameters(bot, parameters);
  const { label, minimum, maximum, defaultValue, omitDefault, description } = EXPERIMENTAL_BOT_PARAMETER_DEFINITIONS[bot].parameters.find(({ key }) => key === "nextPieces");
  assert.deepEqual([label, minimum, maximum, defaultValue, omitDefault], ["NEXT", 5, 14, 14, true]);
  assert.match(description, /操作中のミノと HOLD は数えません.+14 より短くしたときの強さは未確認/u);
  const before = { ppsEnabled: true, pps: 1, visits: 2000, thinkTimeEnabled: true, thinkMs: 500 };
  for (const same of [defaultBotParameters(bot), read({}), read({ nextPieces: 14 })]) assert.equal(JSON.stringify(same), JSON.stringify(before));
  assert.deepEqual(read({ nextPieces: 5 }), { ...before, nextPieces: 5 });
  for (const nextPieces of [4, 15, 5.5, "7"]) assert.throws(() => read({ nextPieces }), /nextPieces must be an integer from 5 to 14/u);
  // The other bots have QUEUE DEPTH, which counts the current piece.
  assert.throws(() => read({ queueDepth: 14 }), /unsupported/u);
  assert.throws(() => normalizeBotParameters("cc2-s2-champion", { nextPieces: 5 }), /unsupported/u);
  // FAIR COMPARISON puts it back to its default and keeps the rest.
  assert.deepEqual(fairComparisonBotParameters(bot, { nextPieces: 5, visits: 800 }), { ...before, visits: 800 });
  const botParameters = { left: { [bot]: read({ nextPieces: 5, pps: 2 }) }, right: { [bot]: read({}) } };
  const saved = JSON.parse(JSON.stringify({ botDefaultsRevision: BOT_DEFAULTS_REVISION, experimentalDefaultsRevision: EXPERIMENTAL_DEFAULTS_REVISION, botParameters }));
  assert.deepEqual(sanitizePreferences(saved, normalizeBotParameters).botParameters, { left: { [bot]: { ...before, pps: 2, nextPieces: 5 } }, right: { [bot]: before } });
});

test("a screen that is later, missing or malformed is replaced by the assumed opponent of an analysis, and never fails", () => {
  assert.equal(matchScreenRefusal(SCREEN, FRAME), null);
  assert.equal(matchScreenRefusal({ ...SCREEN, frame: FRAME - 1 }, FRAME), null);
  const refused = {
    "a frame after the request": { ...SCREEN, frame: FRAME + 1 }, "no screen": null, undefined, "one field more": { ...SCREEN, seed: 7 },
    "six NEXT": { ...SCREEN, next: [...SCREEN.next, "I"] }, "24 rows": { ...SCREEN, board: Array(24).fill("X_________") },
    ...Object.fromEntries(["id", "frame", "board", "current", "next", "pendingRows", "b2b", "combo"].map((key) => [`${key} is null`, { ...SCREEN, [key]: null }])),
  };
  const analysed = shared.request({ state, arm: ARM, assumeOpponent: true });
  assert.equal(analysed.assumed, true);
  const { frame, ...opponent } = analysed.request.opponent;
  for (const [name, opponentScreen] of Object.entries(refused)) {
    const { request, assumed, refusal } = ask({ opponentScreen });
    assert.equal(assumed, true, name);
    assert.equal(typeof refusal, "string", name);
    // The same assumed opponent, but for the clock.
    assert.deepEqual(request.opponent, { ...opponent, frame: request.pieces * 60 }, name);
    assert.deepEqual(formFaults({ ...request, sent: Array(8).fill(0) }, ARM), [], name);
  }
  assert.equal(frame, analysed.request.pieces * 60);
  // An empty HOLD is a value of its own and no missing one.
  const { request, assumed } = ask({ opponentScreen: { ...SCREEN, hold: null } });
  assert.deepEqual([assumed, request.opponent.hold], [false, null]);
});

test("a decision without HOLD, or of another form, is an error and never a guess", () => {
  assert.throws(() => ask({ decision: changed(decision, (d) => { d.pieces.holdAvailable = false; }) }), /HOLD/u);
  for (const edit of [(d) => { d.pieces.current = null; }, (d) => { d.pieces.hold = ""; }, (d) => { d.pieces.known = ["T", "I"]; }, (d) => { d.board.cells = d.board.cells.slice(1); }, (d) => { d.incoming.pendingRows = null; }]) {
    assert.throws(() => ask({ decision: changed(decision, edit) }), /正しい形ではありません/u);
  }
  for (const lastWasClear of [undefined, null, "false", 0]) assert.throws(() => ask({ lastWasClear }), /正しい形ではありません/u);
  for (const sent of [null, [], SENT.slice(1), [...SENT.slice(1), null], [...SENT.slice(1), 1.5]]) assert.throws(() => ask({ sent }), /last eight locks/u);
});

test("the clock gives the search the referee's garbage multiplier, for as long as a match may last", () => {
  // The referee's own engine: its multiplier rises with every frame.
  const multipliers = (timeProgression) => {
    const { dynamic: { garbageMultiplier } } = new Engine(buildEngineConfig(inputExecutionOptions({ seed: 1, timeProgression }), [2])), values = [garbageMultiplier.get()];
    for (let frame = 1; frame <= 40_000; frame += 1) values.push(garbageMultiplier.tick());
    return values;
  };
  const referee = multipliers(true), still = multipliers(false), most = MATCH_CLOCK.most * 60;
  const searched = (pieces) => referee[pieces * 60];
  assert.ok(referee[10_800] === 1 && referee[10_801] > 1 && referee[most] > 3.3, "the referee's own rule");
  for (const [frame, pieces, clock] of [[0, 0, 0], [600, 10, 10], [600, 60, 60], [10_800, 179, 179], [10_800, 180, 180], [10_800, 600, 180], [10_801, 90, 180], [10_860, 90, 181], [12_000, 600, 200],
    [28_799, 400, 479], [28_800, 400, 480], [40_000, 600, 480], [40_000, 1, 480]]) {
    assert.equal(matchClock({ frame, pieces, timeProgression: true }), clock, `frame ${frame}, ${pieces} locks`);
    const wanted = referee[Math.min(frame, most)];
    assert.ok(Math.abs(searched(clock) - wanted) < 0.008, `frame ${frame}, ${pieces} locks: ${searched(clock)} for ${wanted}`);
  }
  for (let frame = 0; frame <= most; frame += 7) for (const pieces of [0, Math.floor(frame / 60), 600]) {
    assert.ok(Math.abs(searched(matchClock({ frame, pieces, timeProgression: true })) - referee[frame]) < 0.008, `frame ${frame}, ${pieces} locks`);
  }
  // TIME PROGRESSION off: 1.0 in both, however long the match is.
  for (const [frame, pieces, clock] of [[600, 10, 10], [10_801, 600, 180], [40_000, 600, 180]]) {
    assert.equal(matchClock({ frame, pieces, timeProgression: false }), clock);
    assert.equal(searched(clock), still[frame]);
  }
  for (const wrong of [{ frame: -1, pieces: 0, timeProgression: true }, { frame: 0, pieces: 1.5, timeProgression: true }, { frame: 0, pieces: 0 }]) assert.throws(() => matchClock(wrong));
  // The 601st piece of a match is asked about like any other; an analysis ends at 500.
  const late = changed(decision, (d) => { d.lockTime.logicalFrame = 40_000; d.lockTime.piecesPlaced = 600; });
  assert.deepEqual([ask({ decision: late }).request.pieces, ask({ decision: late }).request.opponent.frame], [480, 28_800]);
  assert.throws(() => shared.request({ state: changed(state, (s) => { s.time.piecesPlaced = 600; }), arm: ARM }), /500 手目/u);
});
