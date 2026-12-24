/**
 * The candidate list of an F14-core (champion family) analysis.
 *
 * The core already ranks every root move it searched. With the display-only
 * request flag `diagnostics.rootChildValues` it also reports, per root child,
 * the value CC2's own search backed up to it and how many of the search's draws
 * went to it; that flag leaves every other response field unchanged (Rust
 * transport tests). This module turns that response into rows a viewer can
 * read: the AI's own score and search share, the core's ranking facts for the
 * returned prefix, and what the S2 Simulator does with each placement.
 *
 * Nothing here decides a move. The selected row is the core's decision as
 * `resolveChampionDecision` verified it; every other row is an alternative the
 * viewer may look at, verified on its own against the same position.
 */

import { cc2MoveToCanonicalPlacement } from "./cc2-s2-adapter.mjs";
import { listS2AmountOnlyPublicReachablePlacements } from "./s2-amount-only-public-candidates.mjs";
import { applyTransition } from "./transition.mjs";
import { fullStateKey } from "./state-keys.mjs";
import { EVALUATION_SCORE_SEMANTICS, evaluatorModelIdentity, extractEvaluationFeatures, scoreEvaluationFeatures } from "./evaluation.mjs";

export const ROOT_CHILD_VALUES_SCHEMA = "cc2-s2-root-child-values/1";
export const CHAMPION_CANDIDATE_LIMIT = 16;

/**
 * Runs one analysis decision with the display flag and hands back the response
 * as it would have been without it, plus the root values on their own.
 *
 * A host whose core does not admit the flag (an older native binary) answers
 * with an error rather than a move; the decision is then asked again without
 * it, so the list degrades to the core's ranking instead of failing the request.
 */
export async function decideWithRootChildValues(decide, request) {
  const asked = await decide({ ...request, diagnostics: { rootChildValues: true } });
  if (asked?.status !== "move") return { response: await decide(request), rootChildValues: null };
  const { rootChildValues = null, ...diagnostics } = asked.diagnostics ?? {};
  return {
    response: { ...asked, diagnostics },
    rootChildValues: validRootChildValues(rootChildValues) ? rootChildValues : null,
  };
}

/**
 * Rows for the viewer, highest CC2 value first when the root values are known,
 * otherwise in the core's own CC2 rank order.
 *
 * `state` is the canonical position, `request` / `response` the decision that
 * `resolveChampionDecision` accepted for it and `resolved` that function's result.
 */
export function championCandidateRows({ state, request, response, resolved, rootChildValues = null, limit = CHAMPION_CANDIDATE_LIMIT }) {
  const ranking = response.ranking ?? {};
  const returned = Array.isArray(ranking.returnedIdentities) ? ranking.returnedIdentities : ranking.identities ?? [];
  const factsByRank = new Map((ranking.candidates ?? []).map((candidate) => [candidate.cc2Rank, candidate]));
  const rankByIdentity = new Map(returned.map((identity, rank) => [identity, rank]));
  const children = validRootChildValues(rootChildValues) ? rootChildValues.children : null;
  const totalDraws = children === null ? 0 : rootChildValues.draws;

  const ordered = children !== null
    ? children.map((child) => ({ identity: child.identity, value: child.value, draws: child.draws }))
    : returned.map((identity) => ({ identity, value: null, draws: null }));
  const width = Math.max(1, Math.min(Number.isSafeInteger(limit) ? limit : CHAMPION_CANDIDATE_LIMIT, ordered.length));
  const verifier = createCandidateVerifier(state, request);

  return ordered.slice(0, width).map((entry, order) => {
    const cc2Rank = rankByIdentity.get(entry.identity) ?? null;
    const facts = cc2Rank === null ? null : factsByRank.get(cc2Rank) ?? null;
    const selected = entry.identity === response.selectedIdentity;
    const move = parseIdentity(entry.identity);
    const row = {
      order: order + 1,
      identity: entry.identity,
      move,
      cc2Rank,
      value: entry.value,
      draws: entry.draws,
      drawShare: entry.draws === null || totalDraws <= 0 ? null : entry.draws / totalDraws,
      s2Score: facts?.s2Score ?? null,
      solvency: facts?.solvency ?? null,
      solvent: facts?.solvent ?? null,
      conversionBranch: facts?.conversionBranch ?? null,
      selected,
      rescue: selected && ranking.rescueApplied === true,
      verification: null,
      reason: null,
    };
    if (selected) {
      // The decision itself keeps the verification the resolver produced, so
      // the selected row is exactly what THINK would play.
      row.move = { ...move, ...response.selectedMove };
      row.verification = resolved.verification;
      return row;
    }
    if (move === null) return { ...row, reason: "unreadable root identity" };
    try {
      row.verification = verifier(move);
    } catch (error) {
      row.reason = error instanceof Error ? error.message : String(error);
    }
    return row;
  });
}

/**
 * The list width an analysis request asks for: `null` when the request is a
 * plain THINK (no list), otherwise 1..CHAMPION_CANDIDATE_LIMIT.
 */
export function analysisCandidateCount(value) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 1 || value > CHAMPION_CANDIDATE_LIMIT) {
    throw new Error(`candidates must be an integer from 1 to ${CHAMPION_CANDIDATE_LIMIT}`);
  }
  return value;
}

/** The fields an analysis reply adds for its candidate list (both hosts). */
export function championAnalysisCandidates(state, decision, limit) {
  return {
    candidateRows: championCandidateRows({ state, request: decision.request, response: decision.response,
      resolved: decision.resolved, rootChildValues: decision.rootChildValues, limit }),
    rootChildValues: rootChildValuesSummary(decision.rootChildValues),
  };
}

/** How many root children and draws the list was built from, for its heading. */
export function rootChildValuesSummary(rootChildValues) {
  if (!validRootChildValues(rootChildValues)) return null;
  return { children: rootChildValues.children.length, draws: rootChildValues.draws };
}

function validRootChildValues(value) {
  return value?.schema === ROOT_CHILD_VALUES_SCHEMA
    && Number.isSafeInteger(value.draws) && value.draws >= 0
    && Array.isArray(value.children)
    && value.children.every((child) => typeof child?.identity === "string"
      && Number.isFinite(child.value) && Number.isSafeInteger(child.draws) && child.draws >= 0);
}

function parseIdentity(identity) {
  try {
    const move = JSON.parse(identity);
    return typeof move?.location?.type === "string" ? move : null;
  } catch {
    return null;
  }
}

/* An alternative is played the way the core's own decision would be: its final
   pose is looked up among the public reachable placements of the position the
   core was shown, which is where the rotation evidence of a spin comes from.
   A CC2 spin label is only a preference between witnesses of the same pose;
   the S2 Simulator still decides what the lock is. */
function createCandidateVerifier(state, request) {
  const applicationState = state.pieces.holdAvailable === undefined
    ? { ...state, pieces: { ...state.pieces, holdAvailable: request.selector.pieces.holdAvailable } }
    : state;
  const positionFingerprint = fullStateKey(state);
  let reachable = null;
  const pose = (placement) => [placement.piece, placement.rotation, placement.x, placement.y, placement.usedHold].join(":");
  return (move) => {
    reachable ??= listS2AmountOnlyPublicReachablePlacements(request.selector);
    const requested = cc2MoveToCanonicalPlacement({ queue: [state.pieces.current] }, move);
    const witnesses = reachable.filter((candidate) => pose(candidate) === pose(requested));
    if (witnesses.length === 0) throw new Error("not reachable in the public placement list");
    const wantsRotation = move.spin !== undefined && move.spin !== "none";
    const placement = witnesses.find((candidate) => candidate.rotationEvidence.lastInputWasRotation === wantsRotation)
      ?? witnesses[0];
    const transition = applyTransition(applicationState, { kind: "placement", placement }, state.rulesetId);
    if (transition.legality?.legal !== true || transition.nextState === null) {
      throw new Error(`S2 refused the placement: ${transition.legality?.reason ?? "illegal"}`);
    }
    const features = extractEvaluationFeatures(transition);
    const comparison = { source: request.execution.profileId, status: "degraded",
      reasons: ["movement-model-unavailable", "alternative-root-candidate"], positionFingerprint,
      rulesetId: state.rulesetId, witness: { kind: "public-reachable-root-candidate", placement },
      evaluator: evaluatorModelIdentity(), scoreSemantics: EVALUATION_SCORE_SEMANTICS,
      features, score: scoreEvaluationFeatures(features) };
    return { status: "degraded", reasons: comparison.reasons, transition, comparison, move };
  };
}
