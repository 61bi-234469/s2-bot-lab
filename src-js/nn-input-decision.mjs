// From the answer of the network's search (src-js/nn-search-bridge.mjs) to the candidates that INPUT planning of a real-time
// match takes: moves in CC2's form, the search's own choice first, and how that first move is to be played.
import { canonicalPlacementToGuiMove } from "../cc2-gui/analysis-proposal.mjs";
import { SPINS, engineLocks } from "./engine-locks.mjs";
import { guiStateToCanonical } from "./gui-state.mjs";
import { resolvePlacementRules } from "./ruleset-profiles.mjs";
import { decodeIndex } from "./nn-analysis-request.mjs";
import { decisionStateToSyntheticGui } from "./s2-amount-only-decision-state.mjs";

/** The planner takes this many candidates (src-js/s2-input-public-resolver.mjs). */
const MOST_CANDIDATES = 16;
/** The indexes of the network's policy: HOLD, rotation, column, row, spin. */
const POLICY = 5760;
const index = (value) => Number.isSafeInteger(value) && value >= 0 && value < POLICY;
const malformed = (why) => new Error(`the network's search gave an answer of another form: ${why}`);

/**
 * Which of its three forms an answer of a match's worker (cc2-gui/nn-worker.mjs, `matching`) has: "cancelled", for a question that
 * was `takenBack` and for no other; "cannotHandle", with the reason; or "move", with its visits (none or one where the search
 * had nothing to choose), its time and whether the time ended it. `networkMoves` looks at the move itself. Anything else throws.
 */
export function networkAnswerForm(answer, takenBack) {
  if (answer === null || typeof answer !== "object" || Array.isArray(answer)) throw malformed("no answer object");
  const alone = Object.keys(answer).length === 1;
  if ("cancelled" in answer) {
    if (answer.cancelled !== true || !alone) throw malformed("cancelled");
    if (!takenBack) throw malformed("cancelled, and nobody took the question back");
    return "cancelled";
  }
  if ("cannotHandle" in answer) {
    if (typeof answer.cannotHandle !== "string" || answer.cannotHandle === "" || !alone) throw malformed("cannotHandle");
    return "cannotHandle";
  }
  if (!Number.isSafeInteger(answer.visits) || answer.visits < 0) throw malformed("visits");
  if (!Number.isFinite(answer.ms) || answer.ms < 0) throw malformed("ms");
  if (typeof answer.cut !== "boolean") throw malformed("cut");
  return "move";
}

/**
 * `{ moves, witness, skipped }`. `ranking` are the indexes of the root's moves in the order of their visits. The search's
 * choice (`move`) comes first and is not always the first of those: with one legal move, or when every move loses, it is
 * chosen without them. A move the engine cannot lock is left out and counted. HOLD or not, and another spin of the same pose,
 * are moves of their own to the search but one candidate to the planner: the earlier one stays. `witness` is the first
 * candidate as the search chose it, with its HOLD and its last turn; null when no candidate is left. `lastWasClear` is that of
 * the question (`matchRequest`): where a blocked piece spawns depends on it.
 */
export function networkMoves({ move, ranking }, decision, lastWasClear) {
  if (!index(move) || !Array.isArray(ranking) || !ranking.every(index)) throw malformed("the move and the order of the others");
  const state = { ...guiStateToCanonical(decisionStateToSyntheticGui(decision)), rulesetId: decision.rulesetId }, rules = resolvePlacementRules(state.rulesetId);
  state.movement.lastWasClear = lastWasClear;
  const locks = new Map(), seen = new Set(), moves = [];
  let witness = null, skipped = 0;
  for (const candidate of [move, ...ranking.filter((other) => other !== move)]) {
    if (moves.length === MOST_CANDIDATES) break;
    const { piece, usedHold, key } = decodeIndex(candidate, state), hand = `${piece}${usedHold}`;
    if (!locks.has(hand)) locks.set(hand, engineLocks(state, piece, usedHold, rules));
    const placement = locks.get(hand).get(key);
    if (placement === undefined) { skipped += 1; continue; }
    const next = canonicalPlacementToGuiMove(placement, SPINS[candidate % 3]), pose = JSON.stringify(next.location);
    if (seen.has(pose)) continue;
    seen.add(pose);
    moves.push(next);
    witness ??= placement;
  }
  return { moves, witness, skipped };
}
