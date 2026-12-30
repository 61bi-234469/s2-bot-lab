import { advanceBotMatch } from "./bot-match-controller.mjs";
import { GUI_MATCH_TERMINAL_RULE } from "./bot-match-options.mjs";
import { isHeldPieceBlocked, isHoldSpawnBlocked, isToppedOut } from "./match-terminal-rule.mjs";
import { appendMatchLocks } from "./replay/bot-match-recorder.mjs";
import { withStallPenaltyRows } from "./stall-penalty-topout.mjs";

/**
 * How a GUI match outside TTRM INPUT ends by its locks, for both hosts (scripts/cc2-gui-server.mjs and
 * src-js/gui-request-handlers.mjs). A `session` is the host's own: `match`, `recording`, `humanSide`, `forcedOutcome`, and
 * `toppedOut`, the sides that are out after their last lock.
 *
 * `penalty` holds the STALL PENALTY rows under the 1P side: `rows` when the HOLD of this turn was used, `rowsAfterLock` when
 * the next piece comes out. They are the browser's claim, as the placement is; every other side has none.
 */

/**
 * Commits one round of locks. The proposals without a move were handled before it, so what is left of the order of one round is:
 * a HOLD whose piece cannot spawn ends the match before any of these locks, else the locks stand and a side that locked is
 * out when its next piece cannot spawn. `heldOut` names the 1P side when it said so itself instead of placing the piece.
 */
export function commitMatchLocks(session, submissions, { advance = {}, penalty = null, heldOut = null } = {}) {
  const before = session.match;
  const out = submissions.filter(({ botId, result }) =>
    isOut(sideState(session, before, botId, penalty?.rows), (state) => isHeldPieceBlocked(state, result.transition.nextState)))
    .map(({ botId }) => botId);
  if (heldOut !== null) out.push(heldOut);
  if (out.length > 0) {
    session.forcedOutcome = lostBy("hold-top-out", before, out);
    return;
  }
  const after = advanceBotMatch(before, submissions, advance);
  // The live session owns its recording: a failed append leaves the match and the recording as they were.
  appendMatchLocks(session.recording, before, after, submissions);
  session.match = after;
  session.toppedOut = submissions.map(({ botId }) => botId).filter((botId) =>
    isOut(sideState(session, after, botId, penalty?.rowsAfterLock), (state) => isToppedOut(state, GUI_MATCH_TERMINAL_RULE)));
}

/**
 * The 1P side cannot play on: the piece its HOLD brings out cannot spawn (`usedHold`), or a STALL PENALTY row raised the board
 * until the piece of this turn could not. Throws when that is not so on the host's board.
 */
export function assertHumanTopOut(session, { rows = 0, usedHold = false } = {}) {
  const out = isOut(sideState(session, session.match, session.humanSide, rows),
    (state) => (usedHold ? isHoldSpawnBlocked(state) : isToppedOut(state, GUI_MATCH_TERMINAL_RULE)));
  if (!out) throw new Error("the player's piece can still spawn");
}

/** Ends the match as the loss `assertHumanTopOut` found. */
export function commitHumanTopOut(session, { rows = 0, usedHold = false } = {}) {
  assertHumanTopOut(session, { rows, usedHold });
  session.forcedOutcome = lostBy(usedHold ? "hold-top-out" : "top-out", session.match, [session.humanSide]);
}

/** The STALL PENALTY rows of a 1P request; a request without them has none. */
export function penaltyRowsOf(body) {
  const rows = body?.penaltyRows ?? 0;
  const rowsAfterLock = body?.penaltyRowsAfterLock ?? 0;
  for (const count of [rows, rowsAfterLock]) {
    if (!Number.isSafeInteger(count) || count < 0) throw new Error("stall penalty row count must be a non-negative integer");
  }
  return { rows, rowsAfterLock };
}

function sideState(session, match, botId, rows = 0) {
  const { state } = match.bots.find((bot) => bot.id === botId);
  return botId === session.humanSide ? withStallPenaltyRows(state, rows) : state;
}

// Settled cells above the 40-row board leave no position to ask about: that side is out.
function isOut(state, blocked) {
  return state === null || blocked(state);
}

function lostBy(reason, match, out) {
  const alive = match.bots.filter((bot) => !out.includes(bot.id));
  return Object.freeze({ complete: true, reason, winnerBotId: alive.length === 1 ? alive[0].id : null });
}
