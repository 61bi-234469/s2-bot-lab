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
import { garbageAtFrame } from "./replay-timeline.mjs";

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
  const previous = player.locks[lockIndex - 1];
  if (previous !== undefined && previous.frame >= lock.frame) {
    refuse("same-frame-lock", "two placements share one frame, so the position between them is not recorded");
  }
  const point = previous ?? player.initial;
  const current = piece(point.current, "current piece");
  if (current === null) refuse("no-current-piece", "no piece was in play at this turn");
  const hold = piece(point.hold, "HOLD piece");
  const next = (point.next ?? []).map((value) => piece(value, "NEXT piece"));
  if (next.length < 1 || next.includes(null)) refuse("no-next-piece", "the NEXT queue is not recorded for this turn");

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
    board: boardBefore(lock, lockIndex === 0 ? player.initial : null),
    current,
    hold,
    next,
    combo: chainValue(previous?.clear?.ren),
    b2b: chainValue(previous?.clear?.b2b),
    lastWasClear: (previous?.clear?.lines ?? 0) > 0,
    lastClear: previous?.clear ?? null,
    garbage,
    piecesPlaced: lockIndex,
    // How many pieces the 7-bag sequence had dealt before `current`: one per
    // lock, plus the one a first HOLD takes out of the queue.
    drawnBefore: lockIndex + (hold === null ? 0 : 1),
    bag: bagOf(player.resolvedOptions),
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

function piece(value, label) {
  if (value === null || value === undefined) return null;
  if (!isMinoPiece(value)) refuse("invalid-piece", `${label} is not a tetromino`);
  return pieceName(value);
}

/* The 40-row board before the lock, bottom row first, as the analysis game
   keeps it. A lock carries its full pre-lock field; a hand-written or older IR
   with only the 23-row window is accepted while nothing sits above it. */
function boardBefore(lock, initial) {
  const full = lock.fullFieldBefore;
  if (Array.isArray(full) && full.length === FIELD_WIDTH * FULL_HEIGHT) return rows(full, FULL_HEIGHT);
  const window = lock.fieldBefore ?? initial?.field;
  if (!Array.isArray(window) || window.length !== FIELD_WIDTH * FIELD_HEIGHT) {
    refuse("board-not-recorded", "the board before this placement is not recorded");
  }
  if ((lock.clippedRowCount ?? 0) !== 0 || (lock.sourceHeight ?? 0) > FIELD_HEIGHT) {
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
