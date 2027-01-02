/**
 * A replay position handed to SINGLE ANALYSIS.
 *
 * "Turn n" is the position the selected player faced just before their n-th
 * lock: the board as it stood before that lock, the piece they were about to
 * play, HOLD, NEXT, the chain counters and the incoming garbage queue at that
 * moment. The real lock of that turn travels along so the analysis can say
 * whether the AI's candidates include what was actually played.
 *
 * The mapping follows `src-js/replay-lock-conformance.mjs` (chain counters one
 * above the engine's, the Triangle garbage queue field by field), but builds a
 * starting position rather than a one-lock conformance case: the real move's
 * rotation evidence is not needed, so a spin turn is not refused here.
 *
 * Pure functions only: this module is also served to the browser.
 */

import { FIELD_HEIGHT, FIELD_WIDTH, isMinoPiece, pieceName } from "./pieces.mjs";
import { garbageViewAt } from "./replay-garbage.mjs";
import { garbageAtFrame, settledLocksAt } from "./replay-timeline.mjs";

export const REPLAY_ANALYSIS_POSITION_ID = "replay-analysis-position/1";
const FULL_HEIGHT = 40;

/**
 * Returns `{ status: "ready", position }` or `{ status: "unsupported", reason, message }`.
 * `turn` is the 1-based lock number, as the replay's TURN counter shows it.
 */
export function replayAnalysisPosition(player, turn) {
  try {
    return { status: "ready", position: buildPosition(player, turn) };
  } catch (error) {
    if (!(error instanceof PositionRefusal)) throw error;
    return { status: "unsupported", reason: error.code, message: error.message };
  }
}

/**
 * The position a match can start from, for the player as the replay shows them at `frame`: the board and pieces that
 * `turn` began with, and the gauge of that frame, which a later attack of the same turn may still change. `turn` may be the
 * one after the last lock. Answers as `replayAnalysisPosition` does.
 *
 * The result is plain data for the start request (src-js/match-start-position.mjs reads it on the host): the board as 400
 * cells from the floor up ("_", "G" or a piece letter), the chain as canonical counters, `drawnBefore` as the pieces dealt
 * before `current`, and `bag` only where the recorded pieces come from the 7-bag of a seed.
 */
export function replayStartPosition(player, { turn, frame }) {
  try {
    const { board, previous, next, ...start } = turnStart(player, turn);
    // Whole bags, 14 pieces or more with the current one, as the Engine holds them: a fixed-search record keeps 80.
    const shown = 7 * Math.ceil((start.drawnBefore + 14) / 7) - start.drawnBefore - 1;
    return { status: "ready", position: { turn, board: board.map((row) => row.map((cell) => cell ?? "_").join("")).join(""), ...start, next: next.slice(0, shown), ...gaugeAt(player, frame) } };
  } catch (error) {
    if (!(error instanceof PositionRefusal)) throw error;
    return { status: "unsupported", reason: error.code, message: error.message };
  }
}

/** The turn a player is in at `frame`: the one after every lock that has settled by then. */
export function replayTurnAt(player, frame) {
  return settledLocksAt(player, frame) + 1;
}

/** The turn the analysis opens on for a replay cursor: the next lock to be played. */
export function replayAnalysisTurn({ selfIndex, turnStop }) {
  return turnStop ? selfIndex : selfIndex + 1;
}

class PositionRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function refuse(code, message) {
  throw new PositionRefusal(code, message);
}

function buildPosition(player, turn) {
  if (!player || !Array.isArray(player.locks)) refuse("no-player", "no replay player is selected");
  if (!Number.isSafeInteger(turn) || turn < 1 || turn > player.locks.length) {
    refuse("no-such-turn", "the replay has no placement for this turn");
  }
  const lockIndex = turn - 1;
  const lock = player.locks[lockIndex];
  const { previous, ...start } = turnStart(player, turn);
  const { current } = start;
  const notes = [];
  const garbageSnapshot = garbageAtFrame(player, Math.max(0, lock.frame - 1));
  let garbage;
  if (garbageSnapshot?.snapshot !== undefined) {
    garbage = canonicalGarbage(garbageSnapshot.snapshot);
  } else {
    garbage = emptyGarbage();
    notes.push("incoming-garbage-not-recorded");
  }
  const counted = player.locks.slice(0, lockIndex);
  return {
    id: REPLAY_ANALYSIS_POSITION_ID,
    playerId: player.id ?? null,
    username: player.username ?? null,
    turn,
    frame: lock.frame,
    ...start,
    lastClear: previous?.clear ?? null,
    garbage,
    totals: counted.reduce((sum, entry) => ({
      lines: sum.lines + (entry.clear?.lines ?? 0),
      attack: sum.attack + (entry.attack ?? 0),
      garbageCleared: sum.garbageCleared + (entry.garbageCleared ?? 0),
    }), { lines: 0, attack: 0, garbageCleared: 0 }),
    actual: {
      piece: piece(lock.piece, "placed piece"),
      cells: (lock.cells ?? []).map(([x, y]) => [x, y]),
      clear: lock.clear ?? null,
      attack: lock.attack ?? 0,
      fromHold: piece(lock.piece, "placed piece") !== current,
    },
    notes,
  };
}

/* What `turn` began with: the board, the pieces and the chain after the lock before it. The turn after the last lock is one too.
   A round that was itself started from a position (`initial.start`, bot-match-recorder.mjs) goes on from its counters. */
function turnStart(player, turn) {
  if (!player || !Array.isArray(player.locks)) refuse("no-player", "no replay player is selected");
  if (!Number.isSafeInteger(turn) || turn < 1 || turn > player.locks.length + 1) refuse("no-such-turn", "the replay has no such turn");
  const lock = player.locks[turn - 1], previous = player.locks[turn - 2];
  if (lock !== undefined && previous !== undefined && previous.frame >= lock.frame) {
    refuse("same-frame-lock", "two placements share one frame, so the position between them is not recorded");
  }
  const point = previous ?? player.initial, start = player.initial?.start ?? null;
  const current = piece(point.current, "current piece");
  if (current === null) refuse("no-current-piece", "no piece was in play at this turn");
  const hold = piece(point.hold, "HOLD piece");
  const next = (point.next ?? []).map((value) => piece(value, "NEXT piece"));
  if (next.length < 1 || next.includes(null)) refuse("no-next-piece", "the NEXT queue is not recorded for this turn");
  // One piece per lock, and the one that the first HOLD takes out of the queue. A HOLD that was full at the start took its before.
  const taken = (hold === null ? 0 : 1) - (start !== null && piece(player.initial.hold, "HOLD piece") !== null ? 1 : 0);
  return {
    previous,
    board: boardAtStart(lock, previous, player.initial),
    current,
    hold,
    next,
    combo: previous === undefined ? start?.combo ?? 0 : chainValue(previous.clear?.ren),
    b2b: previous === undefined ? start?.b2b ?? 0 : chainValue(previous.clear?.b2b),
    lastWasClear: previous === undefined ? start?.lastWasClear === true : (previous.clear?.lines ?? 0) > 0,
    piecesPlaced: (start?.piecesPlaced ?? 0) + turn - 1,
    drawnBefore: (start?.drawnBefore ?? 0) + turn - 1 + taken,
    bag: bagOf(player.resolvedOptions),
  };
}

/* The gauge as a replay shows it at `frame`: amounts and boundaries, and what decides the next hole and the opener's double cancel.
   A record without the queue (an old .json) has only its events, as the gauge on the screen has. */
function gaugeAt(player, frame) {
  const snapshot = garbageAtFrame(player, frame)?.snapshot;
  if (snapshot === undefined) {
    return { garbage: garbageViewAt(player, frame).pending.map(({ remaining }) => ({ amount: remaining, holeSize: 1 })), hole: { column: -1, changed: false }, sent: 0 };
  }
  const { packets, generatorState: generator } = canonicalGarbage(snapshot);
  return { garbage: packets.map(({ amount, holeSize }) => ({ amount, holeSize })), hole: { column: generator.lastHoleColumn, changed: generator.holeChanged }, sent: generator.sentForOpener };
}

function piece(value, label) {
  if (value === null || value === undefined) return null;
  if (!isMinoPiece(value)) refuse("invalid-piece", `${label} is not a tetromino`);
  return pieceName(value);
}

/* The 40-row board a turn began with, bottom row first, as the analysis game
   keeps it. A lock carries the full field before and after it; a hand-written or
   older IR with only the 23-row window is accepted while nothing sat above it
   then, which the lock before (or the start) says. */
function boardAtStart(lock, previous, initial) {
  const full = lock?.fullFieldBefore ?? previous?.fullFieldAfter;
  if (Array.isArray(full) && full.length === FIELD_WIDTH * FULL_HEIGHT) return rows(full, FULL_HEIGHT);
  const window = lock?.fieldBefore ?? previous?.fieldAfter ?? initial?.field;
  if (!Array.isArray(window) || window.length !== FIELD_WIDTH * FIELD_HEIGHT) {
    refuse("board-not-recorded", "the board before this placement is not recorded");
  }
  const { clippedRowCount = 0, sourceHeight = 0 } = previous ?? initial ?? {};
  if (clippedRowCount !== 0 || sourceHeight > FIELD_HEIGHT) {
    refuse("board-clipped", "the recorded board window does not hold the whole stack");
  }
  return rows([...window, ...Array(FIELD_WIDTH * (FULL_HEIGHT - FIELD_HEIGHT)).fill(0)], FULL_HEIGHT);
}

function rows(cells, height) {
  return Array.from({ length: height }, (_, y) => Array.from({ length: FIELD_WIDTH }, (_, x) => {
    const value = cells[y * FIELD_WIDTH + x];
    if (value === 0) return null;
    const name = pieceName(value);
    if (name === null) refuse("invalid-board", `unsupported ReplayIR cell ${value}`);
    return name;
  }));
}

function chainValue(raw) {
  return Number.isSafeInteger(raw) ? Math.max(0, raw + 1) : 0;
}

function bagOf(options) {
  if (options?.bagtype !== "7-bag" || !Number.isSafeInteger(options.seed)) return null;
  return { type: "7-bag", seed: options.seed };
}

/* The Triangle garbage queue as canonical state, the same field mapping as
   `triangleSnapshotToCanonical` (src-js/triangle/garbage-adapter.mjs), which
   cannot be served to the browser because it imports the Engine. */
function canonicalGarbage(snapshot) {
  if (snapshot !== null && typeof snapshot === "object" && Array.isArray(snapshot.packets)) {
    return recordedCanonicalGarbage(snapshot);
  }
  const ints = [snapshot.seed, snapshot.lastTankTime, snapshot.sent, snapshot.lastReceivedCount];
  if (!ints.every((value) => Number.isSafeInteger(value) && value >= 0) || !Array.isArray(snapshot.queue)
      || typeof snapshot.hasChangedColumn !== "boolean") {
    refuse("invalid-garbage", "the recorded garbage queue is malformed");
  }
  return {
    packets: snapshot.queue.map((packet, order) => {
      if (![packet.cid, packet.gameid, packet.amount, packet.size, packet.frame]
        .every((value) => Number.isSafeInteger(value) && value >= 0) || packet.amount <= 0 || packet.size <= 0
        || typeof packet.confirmed !== "boolean") {
        refuse("invalid-garbage", "a recorded garbage packet is malformed");
      }
      return {
        packetId: packet.cid,
        sourceGameId: packet.gameid,
        amount: packet.amount,
        holeSize: packet.size,
        arrivalFrame: packet.frame,
        confirmed: packet.confirmed,
        order,
      };
    }),
    generatorState: {
      rngState: snapshot.seed,
      lastTankFrame: snapshot.lastTankTime,
      lastHoleColumn: snapshot.lastColumn ?? -1,
      sentForOpener: snapshot.sent,
      holeChanged: snapshot.hasChangedColumn,
      receivedCountSinceReset: snapshot.lastReceivedCount,
    },
    capState: { consumedThisTick: 0 },
    fidelity: "exact",
  };
}

/* A legacy match record stores the canonical garbage state itself
   (`bot-match-recorder.mjs` clones `state.garbage`), so it is checked and
   copied field by field instead of being mapped from a Triangle queue. */
function recordedCanonicalGarbage(snapshot) {
  const count = (value) => Number.isSafeInteger(value) && value >= 0;
  const generator = snapshot.generatorState;
  if (!generator || !count(generator.rngState) || !count(generator.lastTankFrame)
      || !Number.isSafeInteger(generator.lastHoleColumn) || generator.lastHoleColumn < -1
      || generator.lastHoleColumn >= FIELD_WIDTH || !count(generator.sentForOpener)
      || typeof generator.holeChanged !== "boolean" || !count(generator.receivedCountSinceReset)) {
    refuse("invalid-garbage", "the recorded garbage queue is malformed");
  }
  return {
    packets: snapshot.packets.map((packet) => {
      if (packet === null || typeof packet !== "object"
          || ![packet.packetId, packet.sourceGameId, packet.amount, packet.holeSize, packet.arrivalFrame, packet.order]
            .every(count) || packet.amount === 0 || packet.holeSize === 0 || typeof packet.confirmed !== "boolean") {
        refuse("invalid-garbage", "a recorded garbage packet is malformed");
      }
      const { packetId, sourceGameId, amount, holeSize, arrivalFrame, confirmed, order } = packet;
      return { packetId, sourceGameId, amount, holeSize, arrivalFrame, confirmed, order };
    }),
    generatorState: {
      rngState: generator.rngState,
      lastTankFrame: generator.lastTankFrame,
      lastHoleColumn: generator.lastHoleColumn,
      sentForOpener: generator.sentForOpener,
      holeChanged: generator.holeChanged,
      receivedCountSinceReset: generator.receivedCountSinceReset,
    },
    capState: { consumedThisTick: 0 },
    fidelity: snapshot.fidelity === "exact" ? "exact" : "approximate",
  };
}

function emptyGarbage() {
  return {
    packets: [],
    generatorState: {
      rngState: 123456789,
      lastTankFrame: 0,
      lastHoleColumn: -1,
      sentForOpener: 0,
      holeChanged: false,
      receivedCountSinceReset: 0,
    },
    capState: { consumedThisTick: 0 },
    fidelity: "exact",
  };
}
