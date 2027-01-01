// What a match shows of a bot's own judgement (グラフ beside 詳細指標): the win rate of the experimental network bot, and the score of
// the F14-core bots. Display only: nothing here reaches a bot, a saved round or the text report. No Node imports.
//
// A point is the evaluation of the position a move was decided in, not of the move. It is taken from the search that decided
// the move. A move without one leaves a gap.
import { ROOT_CHILD_VALUES_SCHEMA } from "./champion-analysis-candidates.mjs";
import { isF14CoreType } from "./champion-parameters.mjs";
import { isExperimentalInputBotType } from "./input-bot-contract.mjs";

/** Bots whose core has the weights of SPSA v11. A score means the same only under the same weights. */
export const SPSA_V11_SCALE_TYPES = Object.freeze(["cc2-s2-champion-spsa-v11", "cc2-s2-champion-clear-speculation", "cc2-s2-champion-pps-band-auto", "cc2-s2-champion"]);
/** The points a view carries. A view is made after every step, and a step adds at most one point a side. */
export const VIEW_POINTS = 8;

/** What the evaluation of a bot is: `{ unit, scale }`, null for a bot without one. Only values of one `scale` can be compared. */
export function evaluationKind(type) {
  if (isExperimentalInputBotType(type)) return { unit: "win-rate", scale: "win-rate" };
  if (isF14CoreType(type)) return { unit: "score", scale: SPSA_V11_SCALE_TYPES.includes(type) ? "spsa-v11" : type };
  return null;
}

/** `value` if it is a win rate (src-js/nn-search-bridge.mjs `winRateOf`), else null. */
export const winRate = (value) => (Number.isFinite(value) && value >= 0 && value <= 1 ? value : null);

/** The highest value of a root move in a `cc2-s2-root-child-values/1` report; null without one. */
export function searchScore(rootChildValues) {
  if (rootChildValues?.schema !== ROOT_CHILD_VALUES_SCHEMA || !Array.isArray(rootChildValues.children) || rootChildValues.children.length === 0) return null;
  const score = rootChildValues.children.reduce((best, { value }) => Math.max(best, value), -Infinity);
  return Number.isFinite(score) ? score : null;
}

/**
 * Asks a core for its decision and for the values of its root moves. `response` is the answer as it is without them. A core that does not
 * know the flag (an older native binary) refuses the request before it searches: it is asked again without it, and `memory.refused`
 * keeps the next requests from asking. Every other answer is the caller's.
 */
export async function askWithRootValues(ask, request, memory) {
  if (memory.refused) return { response: await ask(request), rootChildValues: null };
  const asked = await ask({ ...request, diagnostics: { rootChildValues: true } });
  if (asked?.status === "error" && asked.reason === "invalid-input") {
    const response = await ask(request);
    if (response?.status === "move") memory.refused = true;
    return { response, rootChildValues: null };
  }
  if (asked?.diagnostics === undefined) return { response: asked, rootChildValues: null };
  const { rootChildValues = null, ...diagnostics } = asked.diagnostics;
  return { response: { ...asked, diagnostics }, rootChildValues };
}

/**
 * The evaluations of one round. `graph`: the host was asked to keep them, as the page does in every match, so a core that is not asked
 * for its root values anyway (RG, RG-CB) is asked for this. Without it, as from a runner, such a side has no points and its requests
 * are unchanged, because the values take time to report, and where time counts that can change a move.
 */
export function createMatchEvaluations({ types, graph = false }) {
  const sides = Object.fromEntries(Object.entries(types).flatMap(([id, type]) => {
    const kind = evaluationKind(type);
    return kind === null ? [] : [[id, { kind, points: [], memory: { refused: false } }]];
  }));
  return Object.freeze({
    /** The memory for `askWithRootValues` of a side whose core is asked for the graph, else null. */
    asking: (id) => (graph && sides[id]?.kind.unit === "score" ? sides[id].memory : null),
    /** Adds the evaluation of an accepted decision, `{ turn, frame, value }`. The same turn again replaces its point. */
    put(id, point) {
      if (!(id in sides) || !Number.isFinite(point?.value)) return;
      const { points } = sides[id], last = points.at(-1);
      if (last !== undefined && point.turn < last[0]) return;
      if (last?.[0] === point.turn) points.pop();
      points.push([point.turn, point.frame, point.value]);
    },
    /** What a view says of a side. `asked`: its core is asked for the root values for another reason. `missing` is why no points come. */
    view(id, { asked = false } = {}) {
      if (!(id in sides)) return null;
      const { kind, points, memory } = sides[id];
      return { ...kind, points: points.slice(-VIEW_POINTS),
        missing: kind.unit !== "score" || asked ? null : memory.refused ? "refused" : graph ? null : "not-asked" };
    },
  });
}
