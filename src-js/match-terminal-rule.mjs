import { resolvePlacementRules } from "./ruleset-profiles.mjs";
import { inspectEngineFrameSpawn } from "./triangle/engine-frame-move-generation.mjs";

/**
 * When a side is out of a match, for both hosts of the GUI's matches outside TTRM INPUT (scripts/cc2-gui-server.mjs,
 * src-js/gui-request-handlers.mjs), which play by spawn-blockout-clutch/2:
 *   visible-row-20/1        a cell is left at row index 20 or higher;
 *   spawn-blockout-clutch/1 the pinned Triangle engine cannot spawn the side's next piece on its 40-row board. After a
 *                           lock that cleared lines the piece may rise until it fits (clutch). Height alone never ends a game.
 *   spawn-blockout-clutch/2 the same, and a side is also out when it chose a HOLD whose piece cannot spawn on the board of
 *                           before the round's locks (with clutch as above). Such a game ends before those locks.
 * The order of one round: a verified no-move, then a blocked HOLD, then the next piece of the sides that locked.
 */
export const NATIVE_TERMINAL_RULES = Object.freeze(["visible-row-20/1", "spawn-blockout-clutch/1", "spawn-blockout-clutch/2"]);
export const DEFAULT_NATIVE_TERMINAL_RULE = NATIVE_TERMINAL_RULES[0];

export function assertTerminalRule(terminalRule) {
  if (!NATIVE_TERMINAL_RULES.includes(terminalRule)) throw new Error(`unknown native terminal rule ${terminalRule}`);
  return terminalRule;
}

/** Whether a side is out after its lock and the garbage it took, before its queue is refilled. */
export function isToppedOut(state, terminalRule) {
  if (assertTerminalRule(terminalRule) !== "visible-row-20/1") return isSpawnBlocked(state);
  return state.board.cells.slice(20 * state.board.width).split("").some((cell) => cell !== "_");
}

/**
 * Whether the move from `state` to `nextState` used a HOLD whose piece cannot spawn. An exchange of two equal pieces looks like
 * no HOLD, and does not matter: that piece already spawned on this board.
 */
export function isHeldPieceBlocked(state, nextState) {
  if (nextState.pieces.hold === state.pieces.hold) return false;
  return isHoldSpawnBlocked(state);
}

/** Whether the piece a HOLD brings out on this board cannot spawn. */
export function isHoldSpawnBlocked(state) {
  const { pieces } = state;
  return isSpawnBlocked({ ...state, pieces: { ...pieces, current: pieces.hold ?? pieces.known[0] } });
}

function isSpawnBlocked(state) {
  return inspectEngineFrameSpawn(state, resolvePlacementRules(state.rulesetId)).status === "top-out";
}
