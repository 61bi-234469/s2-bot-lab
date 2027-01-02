import assert from "node:assert/strict";
import test from "node:test";

import { Tetromino } from "@haelp/teto/engine";
import { applyS2Transition, createGame, createGameFromReplayPosition, extendTriangleSeededQueue, PIECES, toS2GuiState } from "../cc2-gui/game.mjs";
import { PIECE } from "../src-js/replay/pieces.mjs";
import { replayAnalysisPosition, replayAnalysisTurn } from "../src-js/replay/replay-analysis-position.mjs";
import { guiStateToCanonical } from "../src-js/gui-state.mjs";
import { triangleSnapshotToCanonical } from "../src-js/triangle/garbage-adapter.mjs";

const SEED = 12345;
const CODE = Object.freeze({ I: PIECE.I, L: PIECE.L, O: PIECE.O, Z: PIECE.Z, T: PIECE.T, J: PIECE.J, S: PIECE.S });
const SEQUENCE = extendTriangleSeededQueue([], SEED, 42).queue;

const snapshot = (queue) => ({ seed: 99, lastTankTime: 120, lastColumn: 3, sent: 2, hasChangedColumn: true,
  lastReceivedCount: 1, queue });

/* Three locks dealt from the Triangle 7-bag of SEED: the first one is a HOLD
   (the current piece goes to HOLD and the next one is played), so from then on
   the dealt sequence runs one piece ahead of the lock count. */
function replayPlayer() {
  const full = (filled) => {
    const cells = Array(400).fill(PIECE.EMPTY);
    for (const [x, y, piece] of filled) cells[y * 10 + x] = piece;
    return cells;
  };
  const point = (dealt, hold) => ({ current: CODE[SEQUENCE[dealt]], next: SEQUENCE.slice(dealt + 1, dealt + 14).map((piece) => CODE[piece]),
    hold: hold === null ? null : CODE[hold] });
  const held = SEQUENCE[0];
  const lock = (index, frame, piece, clear, extra = {}) => ({
    pieceIndex: index, frame, piece: CODE[piece], rotation: 0, x: 0, y: 0,
    cells: [[index * 2, 0], [index * 2 + 1, 0], [index * 2, 1], [index * 2 + 1, 1]],
    fullFieldBefore: full(index === 2 ? [[0, 0, PIECE.GRAY], [1, 0, PIECE.GRAY]] : []),
    clear, attack: clear.lines, garbageCleared: 0,
    ...point(index + 2, held),
    ...extra,
  });
  return {
    id: "p1",
    username: "player",
    resolvedOptions: { seed: SEED, bagtype: "7-bag" },
    optionWarnings: [],
    initial: { frame: 0, field: Array(230).fill(PIECE.EMPTY), ...point(0, null) },
    locks: [
      lock(0, 30, SEQUENCE[1], { lines: 0, spin: "none", b2b: -1, ren: -1, perfectClear: false }),
      lock(1, 70, SEQUENCE[2], { lines: 2, spin: "normal", b2b: 0, ren: 0, perfectClear: false }),
      lock(2, 110, SEQUENCE[3], { lines: 0, spin: "none", b2b: 0, ren: -1, perfectClear: false }),
    ],
    visual: { garbage: [
      { frame: 0, snapshot: snapshot([]) },
      { frame: 90, snapshot: snapshot([{ frame: 90, amount: 3, size: 1, cid: 7, gameid: 2, confirmed: true }]) },
    ] },
    terminal: { frame: 200 },
  };
}

test("turn 1 is the round start: the first piece, an empty HOLD and no chain", () => {
  const { status, position } = replayAnalysisPosition(replayPlayer(), 1);
  assert.equal(status, "ready");
  assert.equal(position.current, SEQUENCE[0]);
  assert.deepEqual(position.next, SEQUENCE.slice(1, 14));
  assert.equal(position.hold, null);
  assert.deepEqual([position.combo, position.b2b, position.piecesPlaced, position.drawnBefore], [0, 0, 0, 0]);
  assert.equal(position.actual.fromHold, true, "the first lock played the piece after the one sent to HOLD");
});

test("a later turn takes the previous lock's queue, raises the engine chain counters by one and keeps the real move", () => {
  const player = replayPlayer();
  const { position } = replayAnalysisPosition(player, 3);
  assert.equal(position.current, SEQUENCE[3]);
  assert.equal(position.hold, SEQUENCE[0]);
  // The previous lock cleared with B2B 0 / REN 0 in engine terms.
  assert.deepEqual([position.combo, position.b2b, position.lastWasClear], [1, 1, true]);
  assert.equal(position.drawnBefore, 3, "two locks plus the piece the first HOLD took");
  assert.equal(position.frame, 110);
  assert.deepEqual(position.totals, { lines: 2, attack: 2, garbageCleared: 0 });
  assert.equal(position.board[0][0], "G");
  assert.equal(position.board.length, 40);
  assert.deepEqual(position.actual.cells, player.locks[2].cells);
});

test("the incoming garbage queue is the one just before the lock, mapped like the Triangle adapter", () => {
  const player = replayPlayer();
  const before = replayAnalysisPosition(player, 2).position;
  const after = replayAnalysisPosition(player, 3).position;
  assert.deepEqual(before.garbage.packets, []);
  assert.deepEqual(after.garbage, triangleSnapshotToCanonical(player.visual.garbage[1].snapshot,
    { capState: { consumedThisTick: 0 }, fidelity: "exact" }));
});

test("positions that are not recorded are refused rather than guessed", () => {
  const player = replayPlayer();
  assert.equal(replayAnalysisPosition(player, 0).reason, "no-such-turn");
  assert.equal(replayAnalysisPosition(player, 4).reason, "no-such-turn");
  player.locks[2].frame = player.locks[1].frame;
  assert.equal(replayAnalysisPosition(player, 3).reason, "same-frame-lock");
  // A lock's count is that of the board it left, so the one before it tells of the board this turn began with.
  const clipped = replayPlayer();
  delete clipped.locks[1].fullFieldBefore;
  clipped.locks[1].fieldBefore = Array(230).fill(PIECE.EMPTY);
  clipped.locks[0].clippedRowCount = 2;
  assert.equal(replayAnalysisPosition(clipped, 2).reason, "board-clipped");
  clipped.locks[0].clippedRowCount = 0;
  clipped.locks[1].clippedRowCount = 2;
  assert.equal(replayAnalysisPosition(clipped, 2).status, "ready");
});

test("the replay cursor opens the next placement, or the one turn stepping stopped before", () => {
  assert.equal(replayAnalysisTurn({ selfIndex: 4, turnStop: true }), 4);
  assert.equal(replayAnalysisTurn({ selfIndex: 4, turnStop: false }), 5);
});

test("the analysis game keeps dealing the round's own 7-bag when it reproduces the recorded queue", () => {
  const { position } = replayAnalysisPosition(replayPlayer(), 3);
  const game = createGameFromReplayPosition(position);
  assert.equal(game.queueSource, "replay-bag");
  assert.deepEqual(game.queue.slice(0, 30), SEQUENCE.slice(3, 33));
  assert.equal(game.s2.time.logicalFrame, 110);
  assert.equal(game.pieces, 2);
  // The Simulator accepts the position as it accepts any analysis position.
  const canonical = guiStateToCanonical(toS2GuiState(game));
  assert.equal(canonical.chain.b2b, 1);
  assert.equal(canonical.garbage.packets[0].amount, 3);
});

/* `game` after a lock that left `filled` on the board with `next` to play. */
function afterLock(game, { filled = [], next = "T", lines = 0 }) {
  const nextState = guiStateToCanonical(toS2GuiState(game));
  const cells = Array(400).fill("_");
  for (const [x, y] of filled) cells[y * 10 + x] = "G";
  nextState.board.cells = cells.join("");
  nextState.pieces.current = next;
  applyS2Transition(game, { location: { type: game.queue[0] } }, { transition: { legality: { legal: true }, nextState,
    lockResult: { lines, spin: "none", perfectClear: false, clearedRows: [] }, attackStages: { outgoingBeforeCancel: 0 },
    tankResult: { inserted: [] } } });
  return game.toppedOut;
}

test("a replay position is open however high its stack is, because the replay went on from it", () => {
  const player = replayPlayer();
  for (let y = 0; y < 24; y += 1) player.locks[2].fullFieldBefore[y * 10 + 4] = PIECE.GRAY;
  const game = createGameFromReplayPosition(replayAnalysisPosition(player, 3).position);
  assert.equal(game.board[23][4], "G");
  assert.equal(game.toppedOut, false);
});

test("a game from a replay position tops out where the Engine blocks the next spawn, and a line clear lifts the piece", () => {
  const open = () => createGameFromReplayPosition(replayAnalysisPosition(replayPlayer(), 3).position);
  assert.equal(afterLock(open(), { filled: [[0, 20], [9, 25]] }), false, "blocks above row 20 beside the spawn");
  for (const next of PIECES) {
    const spawn = new Tetromino({ boardHeight: 20, boardWidth: 10, initialRotation: 0, symbol: next.toLowerCase() })
      .absoluteBlocks.map(([x, y]) => `${x},${y}`);
    for (let y = 19; y < 25; y += 1) for (let x = 0; x < 10; x += 1) {
      assert.equal(afterLock(open(), { filled: [[x, y]], next }), spawn.includes(`${x},${y}`), `${next} with a block at ${x},${y}`);
    }
    assert.equal(afterLock(open(), { filled: spawn.map((cell) => cell.split(",").map(Number)), next, lines: 1 }), false, `${next} after a clear`);
  }
});

test("a game of the GUI's own scenario still ends with any block above row 20", () => {
  assert.equal(afterLock(createGame(), { filled: [[0, 19]] }), false);
  assert.equal(afterLock(createGame(), { filled: [[0, 20]] }), true);
});

test("a queue the seed does not reproduce keeps the recorded pieces and says the rest is generated", () => {
  const player = replayPlayer();
  player.resolvedOptions.seed = SEED + 1;
  const game = createGameFromReplayPosition(replayAnalysisPosition(player, 3).position);
  assert.equal(game.queueSource, "recorded-then-generated");
  assert.deepEqual(game.queue.slice(0, 14), SEQUENCE.slice(3, 17));
});

/* A fixed-search match record stores the canonical garbage state itself. */
test("a legacy record's canonical garbage opens, and a malformed one is refused", () => {
  const recorded = (packet = {}) => ({
    packets: [{ packetId: 2, sourceGameId: 2, amount: 4, holeSize: 1, arrivalFrame: 90, confirmed: true, order: 0, ...packet }],
    generatorState: { rngState: 123456789, lastTankFrame: 0, lastHoleColumn: -1, sentForOpener: 5,
      holeChanged: false, receivedCountSinceReset: 0 },
    capState: { consumedThisTick: 0 }, fidelity: "exact",
  });
  const open = (snapshotState) => {
    const player = replayPlayer();
    player.visual.garbage = [{ frame: 90, snapshot: snapshotState }];
    return replayAnalysisPosition(player, 3);
  };
  const { status, position } = open(recorded());
  assert.equal(status, "ready");
  assert.deepEqual(position.garbage.packets, recorded().packets);
  assert.equal(position.garbage.generatorState.sentForOpener, 5);
  assert.doesNotThrow(() => guiStateToCanonical(toS2GuiState(createGameFromReplayPosition(position))));
  for (const broken of [recorded({ amount: 0 }), recorded({ confirmed: "yes" }), { ...recorded(), generatorState: null }]) {
    const refused = open(broken);
    assert.deepEqual([refused.status, refused.reason], ["unsupported", "invalid-garbage"]);
  }
});
