// The positions on which the experimental network bot of SINGLE ANALYSIS is checked for what it may know:
// pairs that differ only in what no screen shows, pairs that differ in what one shows, and screens that may not be used.
// Shared by the check of the static GUI's path (tests-js/nn-static-analysis.test.mjs) and that of the local GUI's own process.
import { createGame, toS2GuiState } from "../cc2-gui/game.mjs";
import { engineLocks } from "../src-js/engine-locks.mjs";
import { guiStateToCanonical } from "../src-js/gui-state.mjs";
import { PIECE } from "../src-js/replay/pieces.mjs";
import { replayOpponentScreen } from "../src-js/replay/replay-opponent-screen.mjs";
import { resolvePlacementRules } from "../src-js/ruleset-profiles.mjs";
import { applyTransition } from "../src-js/transition.mjs";

// --- positions of the analysed side, as the page holds them -------------------------------------------------------------
const row = (holes, cell = "L") => Array.from({ length: 10 }, (_, x) => (holes.includes(x) ? "_" : cell)).join("");
const BOARDS = {
  empty: [],
  stack: [row([9]), row([9]), row([9]), row([0, 9]), row([0, 1, 2, 9]), row([0, 1, 2, 3, 4, 5, 9])],
  dug: [row([3], "G"), row([3], "G"), row([6], "G"), row([6, 7]), row([0, 6, 7, 8]), row([0, 1, 7, 8, 9]), row([0, 1, 2, 3, 8, 9])],
  high: [...Array.from({ length: 20 }, (_, y) => row([(y * 3) % 10], "G")), row([2, 3, 4, 5, 6, 7]), row([3, 4, 5, 6])],
};
const rowsOf = (cells) => Array.from({ length: 40 }, (_, y) => Array.from(cells.slice(y * 10, (y + 1) * 10), (c) => (c === "_" ? null : c)));
const packet = (amount, order, more = {}) => ({ packetId: order + 1, sourceGameId: 2, amount, holeSize: 1, arrivalFrame: 0, confirmed: true, order, ...more });
/** `pieces` locks played, decided in frame 200 and analysed at the lock of frame 300. */
function position({ seed, board = "empty", pieces = 0, b2b = 0, combo = 0, packets = [], generator = {}, cleared = false }) {
  const gui = toS2GuiState(createGame(seed));
  Object.assign(gui, { board: rowsOf(BOARDS[board].join("").padEnd(400, "_")), combo });
  gui.s2.b2b = b2b;
  gui.s2.movement.lastWasClear = cleared;
  Object.assign(gui.s2.time, { piecesPlaced: pieces, logicalFrame: 300 });
  gui.s2.garbage.packets = packets;
  Object.assign(gui.s2.garbage.generatorState, generator);
  return gui;
}

// --- the opponent, as a replay records it --------------------------------------------------------------------------------
const field = (filled = []) => { const cells = Array(230).fill(PIECE.EMPTY); for (const [x, y, p] of filled) cells[y * 10 + x] = p; return cells; };
const QUEUE = [PIECE.T, PIECE.I, PIECE.L, PIECE.J, PIECE.S, PIECE.Z, PIECE.O, PIECE.T];
const triangle = (amounts, more = {}) => ({ seed: 7, lastTankTime: 0, lastColumn: 3, sent: 0, hasChangedColumn: false, lastReceivedCount: 0,
  queue: amounts.map((amount, i) => ({ frame: 10 + i, amount, size: 1, cid: i + 1, gameid: 2, confirmed: true })), ...more });
const SELF = { id: "a", locks: [{ frame: 100 }, { frame: 200 }, { frame: 300 }], terminal: { frame: 400 } };
function opponent(change) {
  const lock = (frame, filled, clear, hold, at) => ({ frame, fieldAfter: field(filled), sourceHeight: 3, clippedRowCount: 0, hold,
    current: QUEUE[at], next: [...QUEUE.slice(at + 1), ...QUEUE].slice(0, 7), clear });
  const tall = [[0, 0, PIECE.T], [1, 0, PIECE.GRAY], [2, 0, PIECE.GRAY], [3, 1, PIECE.S], [4, 2, PIECE.Z], [9, 22, PIECE.I]];
  const o = { id: "b", initial: { frame: 0, field: field(), hold: null, current: QUEUE[0], next: QUEUE.slice(1, 8) },
    locks: [lock(50, [[0, 0, PIECE.T]], { lines: 0, b2b: -1, ren: -1 }, null, 1), lock(150, tall, { lines: 1, b2b: 2, ren: 1 }, PIECE.O, 2), lock(250, [[5, 5, PIECE.Z]], { lines: 0, b2b: 2, ren: -1 }, PIECE.O, 3)],
    visual: { garbage: [{ frame: 0, snapshot: triangle([]) }, { frame: 120, snapshot: triangle([3, 2]) }, { frame: 220, snapshot: triangle([9]) }] },
    terminal: { frame: 400, field: field(), sourceHeight: 0, clippedRowCount: 0 }, stats: { apm: 60 } };
  change?.(o);
  return o;
}
const seen = (change) => replayOpponentScreen(SELF, opponent(change), 3);
/** What the page makes of an observation of the replay: the projection calls the screen `screen`, a question `opponentScreen`. */
const asked = ({ screen, decisionFrame }) => ({ opponentScreen: screen, decisionFrame });

// --- the cases -------------------------------------------------------------------------------------------------------------
const KEYS = ["gui", "opponentScreen", "decisionFrame"];
/** One case as the hosts are asked it. A key they do not read is refused: under its own name an observation would be dropped
 *  without a word, and the case would check nothing. */
export function caseOf(input) {
  const unknown = Object.keys(input).filter((key) => !KEYS.includes(key));
  if (unknown.length > 0) throw new Error(`a case carries ${unknown.join(", ")}, which no host reads`);
  const { gui, opponentScreen = null, decisionFrame = null } = input;
  return { gui, state: guiStateToCanonical(gui), opponentScreen, decisionFrame };
}
export const cases = new Map();
const add = (name, input) => { cases.set(name, caseOf(input)); };

const own = { seed: 11, board: "dug", pieces: 24, b2b: 3, combo: 1, packets: [packet(3, 0), packet(2, 1)] };
const watched = (change) => ({ gui: position(own), ...asked(seen(change)) });
add("base", watched());
// The opponent differs only in what its screen does not show.
const HIDDEN_OPPONENT = {
  "rows above the screen": (o) => { Object.assign(o.locks[1], { sourceHeight: 31, clippedRowCount: 8 }); },
  "NEXT past five": (o) => { o.locks[1].next = [...o.locks[1].next.slice(0, 5), PIECE.I, PIECE.I, PIECE.O]; },
  "packet split, times and hole sizes": (o) => { o.visual.garbage[1].snapshot = triangle([1, 1, 3]); o.visual.garbage[1].snapshot.queue.forEach((p, i) => { p.frame = 99 - i; p.size = 2; }); },
  "garbage RNG and hole state (TETR.IO form)": (o) => { o.visual.garbage[1].snapshot = triangle([3, 2], { seed: 987654, lastColumn: 8, hasChangedColumn: true, lastReceivedCount: 5 }); },
  "garbage RNG and hole state (lab form)": (o) => { o.visual.garbage[1].snapshot = { packets: [packet(5, 0, { holeSize: 3, arrivalFrame: 77 })], generatorState: { rngState: 424242, lastHoleColumn: 1, holeChanged: true } }; },
  "later locks, garbage and HOLD": (o) => { o.locks[2] = { ...o.locks[2], frame: 201, fieldAfter: field([[3, 3, PIECE.S]]), hold: PIECE.I, clear: { lines: 4, b2b: 9, ren: 9 } }; o.visual.garbage[2] = { frame: 201, snapshot: triangle([1]) }; },
  "statistics and the way it ended": (o) => { o.stats = { apm: 240, pps: 3 }; o.terminal = { ...o.terminal, frame: 9999, reason: "topout" }; },
};
for (const [name, change] of Object.entries(HIDDEN_OPPONENT)) add(`opponent: ${name}`, watched(change));
// What the screen does show: the comparison has to see it.
add("opponent: one more block on screen", watched((o) => { o.locks[1].fieldAfter[45] = PIECE.L; }));
add("opponent: one more pending row", watched((o) => { o.visual.garbage[1].snapshot = triangle([3, 3]); }));

// Own pending garbage differs only in packets, holes and RNG; the amounts are the same.
add("own: one packet", { ...watched(), gui: position({ ...own, packets: [packet(5, 0)] }) });
add("own: other holes and RNG", { ...watched(), gui: position({ ...own, packets: [packet(3, 0, { packetId: 9, holeSize: 4, sourceGameId: 7 }), packet(2, 1, { packetId: 4 })],
  generator: { rngState: 2024, lastHoleColumn: 6, holeChanged: true, receivedCountSinceReset: 3, sentForOpener: 2 } }) });
// The amount differs.
add("own: one more row", { ...watched(), gui: position({ ...own, packets: [packet(3, 0), packet(3, 1)] }) });
// The same garbage risen with other hole columns, by the Simulator's own transition.
function risen(rngState) {
  // On an empty board the first lock clears nothing, so the waiting rows rise.
  const gui = position({ ...own, board: "empty", packets: [packet(4, 0)], generator: { rngState } }), before = guiStateToCanonical(gui);
  const placement = [...engineLocks(before, before.pieces.current, false, resolvePlacementRules(before.rulesetId)).values()][0];
  const { legality, nextState: after } = applyTransition(before, { kind: "placement", placement }, before.rulesetId);
  if (legality?.legal !== true) throw new Error("the garbage transition was refused");
  return { ...gui, board: rowsOf(after.board.cells), queue: [after.pieces.current, ...after.pieces.known], hold: after.pieces.hold, combo: after.chain.combo,
    s2: { ...gui.s2, b2b: after.chain.b2b, garbage: after.garbage, time: { ...after.time, logicalFrame: 300 } } };
}
add("own: risen, holes one way", { ...watched(), gui: risen(123456789) });
add("own: risen, holes another way", { ...watched(), gui: risen(99999) });
{
  const [a, b] = ["one way", "another way"].map((way) => cases.get(`own: risen, holes ${way}`).state.board.cells);
  if (a === b || !a.includes("G")) throw new Error("the two risen boards do not differ in their holes");
}

// A blocked piece rises only after a clear, so whether the last lock was one goes along: the player's own, and on both screens.
add("own: the last lock cleared lines", { ...watched(), gui: position({ ...own, cleared: true }) });

// Without an observation, and with one that may not be used.
/** What the projection makes of a replay without an opponent, and of one whose opponent had ended when the turn was decided. */
export const ABSENT = { "one-player replay": replayOpponentScreen(SELF, undefined, 3), "opponent ended": seen((o) => { o.terminal.frame = 200; }) };
add("no replay", { gui: position(own) });
for (const [name, observation] of Object.entries(ABSENT)) add(name, { gui: position(own), ...asked(observation) });
const good = seen();
if (good.decisionFrame !== 200 || good.screen.frame !== 200 || position(own).s2.time.logicalFrame !== 300) throw new Error("the real frames are not decision < position");
add("screen of a later frame", { gui: position(own), opponentScreen: { ...good.screen, frame: 250 }, decisionFrame: 200 });
add("screen with the frame of the analysed lock", { gui: position(own), opponentScreen: { ...good.screen, frame: 300 }, decisionFrame: 300 });
add("screen with a key too many", { gui: position(own), opponentScreen: { ...good.screen, garbageHoles: [3, 3] }, decisionFrame: 200 });
// Other positions, so that the cases above are not the only thing a host is asked.
add("start", { gui: position({ seed: 3 }) });
add("stack, watched", { ...watched(), gui: position({ seed: 5, board: "stack", pieces: 60, b2b: 0, combo: 0 }) });
add("above the visible field, watched", { ...watched(), gui: position({ seed: 31, board: "high", pieces: 70 }) });

/** Pairs that have to be the same question with the same decision, and pairs that have to be different questions. */
export const SAME = [...Object.keys(HIDDEN_OPPONENT).map((n) => ["base", `opponent: ${n}`]), ["base", "own: one packet"], ["base", "own: other holes and RNG"],
  ...["one-player replay", "opponent ended", "screen of a later frame", "screen with the frame of the analysed lock", "screen with a key too many"].map((n) => ["no replay", n])];
export const DIFFERENT = [["base", "opponent: one more block on screen"], ["base", "opponent: one more pending row"], ["base", "own: one more row"], ["base", "own: the last lock cleared lines"], ["own: risen, holes one way", "own: risen, holes another way"], ["base", "no replay"]];

/** Changes of a position as the page holds it that no host may turn into a question: other things in place of a cell or a piece,
 *  many of which the canonical form would coerce into a board, a queue or an empty HOLD; and counts that are not numbers. */
export const MALFORMED_PIECES = {
  "hidden state inside HOLD": (s) => { s.hold = { piece: "T", garbageHoles: [3, 3, 7] }; }, "a list as HOLD": (s) => { s.hold = ["T"]; }, "two pieces in HOLD": (s) => { s.hold = "TI"; },
  "an empty text as HOLD": (s) => { s.hold = ""; }, "no HOLD": (s) => { delete s.hold; },
  "several pieces in one NEXT entry": (s) => { s.queue[3] = "TIO"; }, "an object in NEXT": (s) => { s.queue[2] = { piece: "T" }; }, "an empty NEXT entry": (s) => { s.queue[14] = ""; }, "garbage as a piece": (s) => { s.queue[1] = "G"; },
  "a list around a NEXT piece": (s) => { s.queue[1] = ["T"]; }, "a list around the current piece": (s) => { s.queue[0] = ["T"]; }, "an object past the NEXT that is sent": (s) => { s.queue.push({ seed: 7 }); },
  "a cell of no board": (s) => { s.board[4][4] = "X"; }, "two cells in one": (s) => { s.board[4][4] = "GG"; }, "an object as a cell": (s) => { s.board[39][9] = { hole: 3 }; },
  "a list around a cell": (s) => { s.board[0][0] = ["G"]; }, "two cells in one beside an empty one": (s) => { s.board[4][4] = "GG"; s.board[4][5] = ""; }, "an empty list as a cell beside two in one": (s) => { s.board[4][4] = "GG"; s.board[4][5] = []; },
  "a number as a cell": (s) => { s.board[4][4] = 0; }, "39 rows": (s) => { s.board.pop(); }, "11 cells in one row and 9 in the next": (s) => { s.board[5].push(s.board[6].pop()); },
};
export const MALFORMED_COUNTS = {
  "combo as text": (s) => { s.combo = "1"; }, "a list as combo": (s) => { s.combo = [1]; }, "B2B as text": (s) => { s.s2.b2b = "3"; }, "an object as B2B": (s) => { s.s2.b2b = { count: 3 }; },
  "pieces placed as text": (s) => { s.s2.time.piecesPlaced = "24"; }, "a list as the frame": (s) => { s.s2.time.logicalFrame = [300]; }, "rows of garbage as text": (s) => { s.s2.garbage.packets[0].amount = "3"; },
  "whether the last lock cleared as text": (s) => { s.s2.movement.lastWasClear = "false"; }, "nothing of the last lock": (s) => { delete s.s2.movement.lastWasClear; },
};

/** The parts of a question to the network that are not those of its form (src-js/nn-analysis-request.mjs), written down here apart
 *  from the code that builds it: what may go to a search, and nothing else. An empty list is a good one. */
export function formFaults(request, arm) {
  const faults = [], must = (ok, what) => { if (!ok) faults.push(what); }, keysOf = (o) => Object.keys(o ?? {}).sort().join();
  const o = request?.opponent;
  must(keysOf(request) === (o ? "arm,before,opponent,opponentB2b,pieces,sent" : "arm,before,opponentB2b,pieces,sent"), "request keys");
  must(keysOf(request?.before) === "b2b,cells,combo,dueThisLockRows,hold,holdAvailable,lastWasClear,pendingRows,queue" && typeof request.before.lastWasClear === "boolean", "own keys");
  must(Array.isArray(request?.sent) && request.sent.length === 8 && request.sent.every((n) => n === 0) && request.arm === arm, "arm and sends");
  if (o) {
    must(keysOf(o) === "b2b,board,combo,current,frame,hold,id,next,pendingRows" && keysOf(o.current) === "cells,piece" && o.current.cells.length === 0, "observation keys");
    must(o.frame === request.pieces * 60 && request.opponentB2b === o.b2b, "observation clock");
  } else must(request?.opponentB2b === 0, "no observation");
  return faults;
}
