// The opponent's screen of a replay turn: what reaches it, what does not, and when there is none.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

import { createInputExecutionRound } from "../src-js/input-execution-round.mjs";
import { buildExecutedInputTtrm } from "../src-js/replay/bot-match-ttrm-export.mjs";
import { PIECE } from "../src-js/replay/pieces.mjs";
import { replayOpponentScreen } from "../src-js/replay/replay-opponent-screen.mjs";
import { parseTtrm } from "../src-js/replay/ttrm-parser.mjs";
import { buildReplayIR } from "../src-js/replay/ttrm-simulator.mjs";

const field = (filled = []) => {
  const cells = Array(230).fill(PIECE.EMPTY);
  for (const [x, y, piece] of filled) cells[y * 10 + x] = piece;
  return cells;
};
const QUEUE = [PIECE.T, PIECE.I, PIECE.L, PIECE.J, PIECE.S, PIECE.Z, PIECE.O, PIECE.T];
const garbage = (amounts, seed = 7) => ({ seed, lastTankTime: 0, lastColumn: 3, sent: 0, hasChangedColumn: false, lastReceivedCount: 0,
  queue: amounts.map((amount, i) => ({ frame: 10 + i, amount, size: 1, cid: i + 1, gameid: 2, confirmed: true })) });

/** The analysed player: locks at frames 100, 200 and 300, so turn 3 is decided in frame 200. */
const self = () => ({ id: "a", locks: [{ frame: 100 }, { frame: 200 }, { frame: 300 }], terminal: { frame: 400 } });

/** The opponent, hand-written like the IR of an older replay: locks at 50, 150 and 250, garbage snapshots at 0 and 120. */
function opponent() {
  const lock = (frame, filled, clear, hold, at) => ({ frame, fieldAfter: field(filled), sourceHeight: 2, clippedRowCount: 0, hold,
    current: QUEUE[at], next: [...QUEUE.slice(at + 1), ...QUEUE].slice(0, 7), clear });
  return {
    id: "b",
    initial: { frame: 0, field: field(), hold: null, current: QUEUE[0], next: QUEUE.slice(1, 8) },
    locks: [
      lock(50, [[0, 0, PIECE.T]], { lines: 0, b2b: -1, ren: -1 }, null, 1),
      lock(150, [[0, 0, PIECE.T], [1, 0, PIECE.GRAY], [9, 22, PIECE.I]], { lines: 1, b2b: 2, ren: 1 }, PIECE.O, 2),
      lock(250, [[5, 5, PIECE.Z]], { lines: 0, b2b: 2, ren: -1 }, PIECE.O, 3),
    ],
    visual: { garbage: [{ frame: 0, snapshot: garbage([]) }, { frame: 120, snapshot: garbage([3, 2]) }, { frame: 220, snapshot: garbage([9]) }] },
    terminal: { frame: 400, field: field(), sourceHeight: 0, clippedRowCount: 0 },
  };
}

const at = (change, turn = 3) => { const o = opponent(); change?.(o); return replayOpponentScreen(self(), o, turn); };

test("turn n is seen at the frame of the player's lock n - 1, through the lab's one projection", () => {
  assert.deepEqual(at(), { decisionFrame: 200, screen: { id: "s2-opponent-screen-observation/1", frame: 200,
    board: ["XG________", ...Array(21).fill("__________"), "_________X"], current: { piece: "L", cells: [] }, hold: "O",
    next: ["J", "S", "Z", "O", "T"], pendingRows: 5, b2b: 3, combo: 2 } });
  assert.deepEqual(at(null, 1), { decisionFrame: 0, screen: { id: "s2-opponent-screen-observation/1", frame: 0, board: [],
    current: { piece: "T", cells: [] }, hold: null, next: ["I", "L", "J", "S", "Z"], pendingRows: 0, b2b: 0, combo: 0 } });
  assert.equal(at(null, 2).decisionFrame, 100);
  assert.equal(at(null, 2).screen.b2b, 0);
});

test("what a screen does not show does not reach it, not even through whether there is one", () => {
  const seen = at();
  // Later than the decision frame: a lock, garbage, a HOLD.
  assert.deepEqual(at((o) => { o.locks[2] = { ...o.locks[2], fieldAfter: field([[3, 3, PIECE.S]]), hold: PIECE.I, clear: { lines: 4, b2b: 9, ren: 9 } }; }), seen);
  assert.deepEqual(at((o) => { o.visual.garbage[2] = { frame: 201, snapshot: garbage([1]) }; o.locks.push({ ...o.locks[2], frame: 260 }); }), seen);
  // Strictly between the player's previous lock and the analysed one.
  assert.deepEqual(at((o) => { o.locks[2].frame = 299; o.visual.garbage[2].frame = 299; }), seen);
  // Rows above the screen, as the timeline reports them.
  assert.deepEqual(at((o) => { Object.assign(o.locks[1], { sourceHeight: 31, clippedRowCount: 8 }); }), seen);
  // NEXT past five.
  assert.deepEqual(at((o) => { o.locks[1].next = [...o.locks[1].next.slice(0, 5), PIECE.I, PIECE.I, 99]; }), seen);
  assert.deepEqual(at((o) => { o.locks[1].next = [...o.locks[1].next.slice(0, 5), null, { piece: 1 }]; }), seen);
  // The same rows in other packets, with other times, hole sizes and hole RNG.
  assert.deepEqual(at((o) => { o.visual.garbage[1].snapshot = { ...garbage([1, 1, 3], 12345), lastColumn: 8, hasChangedColumn: true }; }), seen);
  assert.deepEqual(at((o) => { o.visual.garbage[1].snapshot = { packets: [{ packetId: 4, sourceGameId: 2, amount: 5, holeSize: 2, arrivalFrame: 77, confirmed: false, order: 0 }],
    generatorState: { rngState: 999 } }; }), seen);
  // How the opponent's game ended, and when, as long as it is later.
  assert.deepEqual(at((o) => { o.terminal = { ...o.terminal, frame: 201, reason: "topout" }; }), seen);
});

test("each part a screen shows reaches it", () => {
  const seen = at().screen, changed = (change) => at(change).screen;
  assert.equal(changed((o) => { o.locks[1].fieldAfter[40] = PIECE.S; }).board[4], "X_________");
  assert.equal(changed((o) => { o.locks[1].fieldAfter[229] = PIECE.EMPTY; }).board.length, 1);
  assert.equal(changed((o) => { o.locks[1].hold = null; }).hold, null);
  assert.equal(changed((o) => { o.locks[1].current = PIECE.I; }).current.piece, "I");
  for (let i = 0; i < 5; i += 1) assert.notDeepEqual(changed((o) => { o.locks[1].next[i] = o.locks[1].next[i] === PIECE.I ? PIECE.T : PIECE.I; }).next, seen.next);
  assert.equal(changed((o) => { o.visual.garbage[1].snapshot = garbage([3, 3]); }).pendingRows, 6);
  assert.equal(changed((o) => { o.locks[1].clear.b2b = 0; }).b2b, 1);
  assert.equal(changed((o) => { o.locks[1].clear.ren = -1; }).combo, 0);
  // A change in the decision frame itself is seen: the replay keeps the final state of a frame.
  assert.equal(changed((o) => { o.locks[2].frame = 200; }).board[5], "_____X____");
  assert.equal(changed((o) => { o.visual.garbage[2].frame = 200; }).pendingRows, 9);
});

test("there is no screen without an opponent, after its end, or where the replay did not record a part", () => {
  assert.deepEqual(replayOpponentScreen(self(), undefined, 3), { decisionFrame: 200, screen: null });
  const none = (change) => assert.deepEqual(at(change), { decisionFrame: 200, screen: null });
  none((o) => { o.terminal.frame = 200; });
  none((o) => { o.terminal.frame = 150; });
  none((o) => { o.locks[1].current = null; });
  none((o) => { o.locks[1].next = o.locks[1].next.slice(0, 4); });
  none((o) => { o.locks[1].next[2] = PIECE.GRAY; });
  none((o) => { o.locks[1].hold = PIECE.GRAY; });
  // A record without the HOLD key is not an empty HOLD, and a cell code the record does not have is not garbage.
  none((o) => { delete o.locks[1].hold; });
  none((o) => { o.locks[1].hold = undefined; });
  none((o) => { o.locks[1].fieldAfter[7] = 9; });
  none((o) => { o.locks[1].fieldAfter[7] = null; });
  none((o) => { o.locks[1].fieldAfter[7] = 2.5; });
  // A code that only compares like a piece is none, wherever a screen reads one.
  for (const code of ["1", [1], true, "", [0], "8"]) {
    none((o) => { o.locks[1].fieldAfter[7] = code; });
    none((o) => { o.locks[1].current = code; });
    none((o) => { o.locks[1].hold = code; });
    none((o) => { o.locks[1].next[4] = code; });
  }
  none((o) => { o.visual = {}; });
  none((o) => { o.visual.garbage[1].snapshot = { nothing: true }; });
  none((o) => { delete o.locks[1].clear.b2b; });
  none((o) => { o.locks[1].fieldAfter = o.locks[1].fieldAfter.slice(0, 200); });
  assert.throws(() => replayOpponentScreen(self(), opponent(), 4), /no placement/u);
  assert.throws(() => replayOpponentScreen(self(), opponent(), 0), /no placement/u);
});

test("a part recorded later than the decision frame, or without a frame, gives no screen", () => {
  const none = (change, turn, decisionFrame) => assert.deepEqual(at(change, turn), { decisionFrame, screen: null });
  // Nothing is recorded by frame 0 but the garbage, and the initial point says it is of frame 10.
  none((o) => { o.initial.frame = 10; }, 1, 0);
  none((o) => { o.initial.frame = 101; o.locks.splice(0, 1); }, 2, 100);
  const board = (frame) => ({ frame, field: field(), sourceHeight: 0, clippedRowCount: 0 }), queue = (frame) => ({ frame, hold: null, current: QUEUE[0], next: QUEUE.slice(1, 8) });
  // One of the two recorded in time does not make up for the other.
  none((o) => { o.initial.frame = 10; o.visual.boards = [board(0)]; }, 1, 0);
  none((o) => { o.initial.frame = 10; o.visual.queues = [queue(0)]; }, 1, 0);
  assert.deepEqual(at((o) => { o.initial.frame = 10; o.visual.boards = [board(0)]; o.visual.queues = [queue(0)]; }, 1), at(null, 1));
  // A round that began from a position (src-js/match-start-position.mjs) has a chain before its first lock; a file can also say null there.
  const chain = (start) => { const { b2b, combo } = at((o) => { o.initial.start = start; }, 1).screen; return [b2b, combo]; };
  assert.deepEqual([chain({ b2b: 3, combo: 2 }), chain(null), chain(undefined)], [[3, 2], [0, 0], [0, 0]]);
  // Later change points beside an initial point in time are not read, as before.
  assert.deepEqual(at((o) => { o.visual.boards = [board(10)]; o.visual.queues = [queue(10)]; }, 1), at(null, 1));
  for (const frame of [undefined, null, "0", Number.NaN, 0.5]) {
    none((o) => { o.visual.boards = [board(frame)]; }, 3, 200);
    none((o) => { o.visual.queues = [queue(frame)]; }, 3, 200);
    none((o) => { o.visual.garbage = [{ frame, snapshot: garbage([1]) }]; }, 3, 200);
  }
});

test("on a played round it is the referee's own projection at that frame, apart from the falling piece's cells", () => {
  const round = createInputExecutionRound({ seed: 42 }), live = new Map();
  const key = (type, name, subframe) => ({ frame: round.frame, type, data: { key: name, subframe } });
  const press = (name, subframe) => [key("keydown", name, subframe), key("keyup", name, subframe + 0.05)];
  while (round.status === "active" && round.frame < 2000) {
    const frame = round.frame, inputs = {};
    if (frame % 7 === 3) inputs.left = press("hardDrop", 0);
    if (frame % 5 === 2) inputs.right = [...(frame % 3 === 0 ? press("hold", 0) : []), ...press(frame % 2 ? "moveLeft" : "moveRight", 0.3), ...press("hardDrop", 0.5)];
    round.tick(inputs);
    if (round.status === "active") live.set(frame, round.opponentScreenObservation("left"));
  }
  assert.equal(round.status, "complete");
  const [left, right] = buildReplayIR(parseTtrm(buildExecutedInputTtrm(round).text)).rounds[0].players;
  assert.ok(left.locks.length >= 10 && right.locks.some((lock) => lock.hold !== null));
  for (let turn = 1; turn <= left.locks.length; turn += 1) {
    const { decisionFrame, screen } = replayOpponentScreen(left, right, turn), seen = live.get(decisionFrame);
    // The live observation is stamped with the frame after the tick it was read in.
    assert.deepEqual({ ...screen, frame: seen.frame }, { ...seen, current: { piece: seen.current.piece, cells: [] } }, `turn ${turn}`);
  }
});

test("no module of the replay tree writes the observation itself", () => {
  const dir = new URL("../src-js/replay/", import.meta.url);
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".mjs"))) {
    assert.doesNotMatch(readFileSync(new URL(file, dir), "utf8"), /s2-opponent-screen-observation/u, file);
  }
});
