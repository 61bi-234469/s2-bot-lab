/**
 * The opponent's screen at the moment a replay turn was decided, for an analysis bot that reads it.
 *
 * "Turn n" of a player is decided when the piece of that turn appears: in the frame of the player's lock n - 1, or
 * frame 0 for the first turn. This module picks that frame and reads the opponent's recorded state of it, which the
 * replay keeps as the final state of each frame. Nothing recorded after that frame is read.
 *
 * It does not write the observation itself: it hands what the replay recorded to `projectOpponentScreenObservation`,
 * the one projection of this lab, which cuts the rows above the screen and the NEXT past five and counts the chain.
 * What is decided here is the frame, and whether the replay recorded everything a screen shows. `sourceHeight` and
 * `clippedRowCount` of the timeline are not read, so blocks above the screen change nothing, not even whether an
 * observation exists.
 *
 * Pure functions only: this module is also served to the browser.
 */

import { OPPONENT_SCREEN_NEXT, OPPONENT_SCREEN_ROWS, projectOpponentScreenObservation } from "../opponent-screen-observation.mjs";
import { FIELD_WIDTH, PIECE, isMinoPiece, pieceName } from "./pieces.mjs";
import { boardAtFrame, garbageAtFrame, queueAtFrame } from "./replay-timeline.mjs";

/**
 * `self`: the analysed player of a ReplayIR round, `opponent`: the other one, or undefined in a one-player replay,
 * `turn`: the 1-based lock number of `self`. Returns `{ decisionFrame, screen }`; `screen` is null when there is no
 * opponent, when it had ended by then, or when the replay did not record a part of what a screen shows by that frame.
 */
export function replayOpponentScreen(self, opponent, turn) {
  if (!self || !Array.isArray(self.locks) || !Number.isSafeInteger(turn) || turn < 1 || turn > self.locks.length) {
    throw new Error("the replay has no placement for this turn");
  }
  const decisionFrame = turn === 1 ? 0 : self.locks[turn - 2].frame;
  if (!Number.isSafeInteger(decisionFrame) || decisionFrame < 0) throw new Error("the replay turn has no frame");
  if (opponent === undefined || opponent === null) return { decisionFrame, screen: null };
  return { decisionFrame, screen: screenAt(opponent, decisionFrame) };
}

function screenAt(opponent, frame) {
  // Only the frame of the ending is read, not its reason.
  if (!(opponent.terminal?.frame > frame)) return null;
  const view = boardAtFrame(opponent, frame), queue = queueAtFrame(opponent, frame), garbage = garbageAtFrame(opponent, frame);
  // The timeline answers with the initial point when nothing was recorded by then, whatever frame that point has, and an
  // imported record states its frames itself: a part of a later frame, or of no frame, is not what was on the screen.
  if (![view, queue, garbage].every((point) => Number.isSafeInteger(point?.frame) && point.frame <= frame)) return null;
  const current = minoName(queue.current);
  // An empty HOLD is recorded as null; a record without the key says nothing about it.
  const hold = queue.hold === null ? null : minoName(queue.hold);
  if (current === null || (hold === null && queue.hold !== null)) return null;
  if (!Array.isArray(queue.next) || queue.next.length < OPPONENT_SCREEN_NEXT) return null;
  // Only the five a screen shows are read: what comes after them cannot decide whether there is a screen.
  const next = queue.next.slice(0, OPPONENT_SCREEN_NEXT).map(minoName);
  if (next.includes(null)) return null;
  const board = rowsOf(view.field);
  const pendingRows = pendingRowsOf(garbage.snapshot);
  const stats = chainAt(opponent, frame);
  if (board === null || pendingRows === null || stats === null) return null;
  return projectOpponentScreenObservation({ board, current, activeCells: [], hold, next, pendingRows, stats }, frame);
}

function minoName(piece) {
  // An integer code only: "1" or [1] would pass a comparison and a lookup.
  return Number.isInteger(piece) && isMinoPiece(piece) ? pieceName(piece) : null;
}

/** The recorded window, floor first, in the referee's cell vocabulary: null, 'G', or a piece letter. */
function rowsOf(field) {
  if (!Array.isArray(field) || field.length !== FIELD_WIDTH * OPPONENT_SCREEN_ROWS) return null;
  // A code that is no cell of the record gives no screen: it is not read as garbage.
  if (!field.every((cell) => cell === PIECE.EMPTY || cell === PIECE.GRAY || minoName(cell) !== null)) return null;
  const rows = [];
  for (let y = 0; y < OPPONENT_SCREEN_ROWS; y += 1) {
    rows.push(field.slice(y * FIELD_WIDTH, (y + 1) * FIELD_WIDTH).map((cell) =>
      (cell === PIECE.EMPTY ? null : cell === PIECE.GRAY ? "G" : pieceName(cell))));
  }
  return rows;
}

/** The receive gauge as one number: the rows of every waiting packet, whichever form the replay stored them in. */
function pendingRowsOf(snapshot) {
  const packets = Array.isArray(snapshot?.packets) ? snapshot.packets : Array.isArray(snapshot?.queue) ? snapshot.queue : null;
  if (packets === null) return null;
  let total = 0;
  for (const packet of packets) {
    if (!Number.isSafeInteger(packet?.amount) || packet.amount < 0) return null;
    total += packet.amount;
  }
  return total;
}

/** B2B and combo as the engine counts them (-1: none), from the opponent's last lock at or before the frame, or from what a
 * round that was started from a position began with. */
function chainAt(opponent, frame) {
  let last;
  for (const lock of opponent.locks ?? []) {
    if (lock.frame > frame) break;
    last = lock;
  }
  const start = opponent.initial?.start ?? null;
  if (last === undefined && start === null) return { b2b: -1, combo: -1 };
  const b2b = last === undefined ? start.b2b - 1 : last.clear?.b2b, combo = last === undefined ? start.combo - 1 : last.clear?.ren;
  if (!Number.isSafeInteger(b2b) || b2b < -1 || !Number.isSafeInteger(combo) || combo < -1) return null;
  return { b2b, combo };
}
