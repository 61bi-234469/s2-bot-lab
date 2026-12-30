import { inputDecisionFingerprint } from './input-decision-request.mjs';
import { inputBotProfile } from './input-bot-contract.mjs';
import { rankS2AmountOnlyPublicCandidates, projectS2AmountOnlyPublicCandidates, projectS2AmountOnlyPublicCandidatesWithPreferredWitness, projectS2AmountOnlyPublicLock } from './s2-amount-only-public-candidates.mjs';
import { QUALIFIED_STATIC_CC2_RESOLVER_POLICY } from './s2-amount-only-public-resolver.mjs';
import { planInputTarget, INPUT_TARGET_CONTROLLER } from './triangle/input-target-planner.mjs';
import { validateInputPublicMovement } from './triangle/input-public-movement.mjs';
import { canonicalize } from '../scripts/cs1.mjs';
import { sha256Hex } from './sha256.mjs';

/** Pure placement-selection boundary for the qualified INPUT route. */
export function orderQualifiedInputCandidates(request) {
  const options = { ...QUALIFIED_STATIC_CC2_RESOLVER_POLICY, allowCompleteReturnedPrefix: true };
  // Legacy F14 still uses its score and solvency rescue; already-decided
  // orders need only the same legal projections and spin witnesses.
  const profile = inputBotProfile(request.type);
  // `f14-core-order/1` moves arrive already in the F14 core's adoption order
  // (its selected move first), so they are kept in request order like CC2's.
  const coreOrder = profile.selector === 'f14-core-order/1';
  const nativeOrder = profile.selector === 'cc2-order/1' || profile.selector === 'nn-order/1' || coreOrder;
  const ranked = nativeOrder
    ? projectS2AmountOnlyPublicCandidates(request.decision, request.moves, options)
    : rankS2AmountOnlyPublicCandidates(request.decision, request.moves, options);
  const ordered = ranked.candidates;
  if (coreOrder && ordered[0]?.cc2Rank !== 0) throw new Error('F14 core selected move has no public projection');
  if (nativeOrder) return { ranked, first: ordered[0], candidates: ordered, nativeOrder };
  const control = ordered[0];
  const solvent = ranked.candidates.find(candidate => candidate.solvency.solvent);
  const first = !nativeOrder && control.solvency.solvency < 0 && solvent !== undefined ? solvent : control;
  if (!first) throw new Error('input resolver selected candidate is absent from ranked candidates');
  const remaining = ordered.filter(candidate => candidate !== first);
  // An unreachable rescue must not put the unsafe score leader back ahead of
  // the other solvent choices. Keep the qualified first choice and preserve
  // score order within each remaining group.
  const candidates = nativeOrder ? ordered : [first, ...remaining.filter(candidate => candidate.solvency.solvent),
    ...remaining.filter(candidate => !candidate.solvency.solvent)];
  return { ranked, first, candidates, nativeOrder };
}

/** Opt-in product resolver: retain the qualified selector's first choice,
 * then try its other ranked candidates within one shared input-search budget.
 */
export function resolveQualifiedInputSubmission(request, movement, options = {}) {
  return resolveInputSubmissionWithCandidates(request, movement, orderQualifiedInputCandidates(request), options);
}

/** Plans the F14 core's existing move order without running the legacy S2 selector. */
export function resolveCoreOrderedInputSubmission(request, movement, options = {}) {
  // `preferredWitness` is the core's own spin witness for its selected move
  // (`selectedPlacement`); it is planner input, not part of the fingerprinted
  // decision request. See projectS2AmountOnlyPublicCandidatesWithPreferredWitness.
  const { preferredWitness = null, witnessDecidesHold = false, ...planning } = options;
  const ranked = projectS2AmountOnlyPublicCandidatesWithPreferredWitness(request.decision, request.moves,
    { candidateLimit: Math.min(16, request.moves.length), allowCompleteReturnedPrefix: true, preferredWitness });
  const held = witnessDecidesHold ? heldFirstCandidate(ranked, preferredWitness, request.decision.incoming) : null;
  const candidates = held === null ? ranked.candidates : [held, ...ranked.candidates.slice(1)];
  return resolveInputSubmissionWithCandidates(request, movement,
    { ranked, first: candidates[0], candidates, nativeOrder: true }, planning);
}

/** A move names its piece and pose, not HOLD, and the projection takes HOLD as used only when the piece is not the
 * current one. When the piece HOLD would bring is the same one, both are possible: this is the first candidate as its
 * witness has it, with HOLD, or null when the projection stands. */
function heldFirstCandidate({ state, candidates }, witness, incoming) {
  const first = candidates[0];
  if (first?.cc2Rank !== 0 || witness?.usedHold !== true || first.placement.usedHold) return null;
  if (!['piece', 'rotation', 'x', 'y'].every(key => first.placement[key] === witness[key])) return null;
  const projection = projectS2AmountOnlyPublicLock(state, witness, incoming);
  return projection === null ? null : { ...first, placement: witness, projection };
}

function resolveInputSubmissionWithCandidates(request, movement, { ranked, first, candidates }, {
  maxNodes = 128, maxFrames = 60, maxTimeMs = 250, compactInputs = false, timeProgression = true,
  naturalGravity = true, reuse = null,
} = {}) {
  const decisionFingerprint = inputDecisionFingerprint(request);
  validateInputPublicMovement(movement);
  const movementFingerprint = `sha256:${sha256Hex(canonicalize(movement))}`;
  if (!Number.isSafeInteger(maxNodes) || maxNodes < 1 || maxNodes > 1024 ||
      !Number.isSafeInteger(maxFrames) || maxFrames < 1 || maxFrames > 120 ||
      !Number.isFinite(maxTimeMs) || maxTimeMs <= 0 || maxTimeMs > 1000) throw new Error('invalid input resolver budget');
  // maxTimeMs bounds path search after ranking, not the whole synchronous
  // resolver call. Individual Engine ticks cannot be preempted.
  const startedAt = performance.now();
  let nodes = 0;
  const attempts = [];
  // Set when the shared host-clock deadline, not the node pool, left
  // candidates untried. Diagnostic only: no caller decides on it, but a
  // virtual-time runner must see that host time shaped this answer
  // (and can ask such answers again).
  let untried = null;
  for (const [adoptionRank, candidate] of candidates.entries()) {
    const remainingTime = maxTimeMs - (performance.now() - startedAt);
    if (nodes >= maxNodes) break;
    if (remainingTime <= 0) {
      untried = { reason: 'time-budget', candidates: candidates.length - adoptionRank };
      break;
    }
    // Keep a real search for the preferred target, but leave each fallback
    // room for a direct route (initial pose, rotation, drop). A fixed 12-node
    // minimum used to exhaust the pool before later candidates were visited.
    // Small caller budgets still fail closed; a sole target gets all nodes.
    const remainingNodes = maxNodes - nodes;
    const candidateNodes = Math.min(remainingNodes, candidates.length === 1 ? remainingNodes :
      adoptionRank === 0 ? Math.max(1, Math.min(Math.floor(maxNodes * 3 / 4), maxNodes - 3 * (candidates.length - 1))) :
        Math.max(1, Math.floor(remainingNodes / (candidates.length - adoptionRank))));
    const candidateTime = Math.min(remainingTime, candidates.length > 1 && adoptionRank === 0 ? maxTimeMs * 3 / 4 : remainingTime);
    const plan = planInputTarget(request, movement, candidate, { maxNodes: candidateNodes, maxFrames, maxTimeMs: candidateTime,
      compactInputs, allowEquivalentSpinWitness: true, timeProgression, naturalGravity,
      reusePlan: adoptionRank === 0 && reuse?.targetIdentity === candidate.identity ? reuse.plan : null });
    nodes += plan.nodes;
    attempts.push({ cc2Rank: candidate.cc2Rank, adoptionRank, status: plan.status,
      reason: plan.reason ?? null, nodes: plan.nodes });
    const fallback = fallbackDiagnostic(first, attempts);
    if (plan.status === 'planned') {
      const placement = { ...structuredClone(candidate.placement), rotationEvidence: structuredClone(plan.lock.evidence) };
      // Every candidate's projection is projectS2AmountOnlyPublicLock(ranked.state, candidate.placement, incoming).
      // When the planned lock's evidence agrees with the candidate's on every field that projection reads, the
      // re-projection equals candidate.projection; only an equivalent spin witness needs the check.
      if (!sameProjectedEvidence(plan.lock.evidence, candidate.placement.rotationEvidence) &&
          canonicalize(projectS2AmountOnlyPublicLock(ranked.state, placement, request.decision.incoming)) !==
            canonicalize(candidate.projection)) {
        throw new Error('input rotation witness changed the selected public lock projection');
      }
      return {
        status: 'planned', decisionFingerprint, movementFingerprint, controller: INPUT_TARGET_CONTROLLER,
        placement, plan, targetIdentity: candidate.identity,
        selection: { originalCc2Rank: first.cc2Rank, selectedCc2Rank: candidate.cc2Rank,
          adoptionRank, reason: adoptionRank === 0 ? 'preferred-reachable' : 'preferred-path-not-found', fallback }, attempts,
        fallback,
      };
    }
  }
  return { status: 'not-found', decisionFingerprint, movementFingerprint, controller: INPUT_TARGET_CONTROLLER,
    attempts, nodes, fallback: fallbackDiagnostic(first, attempts), ...(untried === null ? {} : { untried }) };
}

/** The rotation evidence fields a public lock projection reads (its spin test: whether the last input was a
 * rotation, and the kick id and offset that mark a fin/TST kick). */
function sameProjectedEvidence(left, right) {
  const [leftX, leftY] = left.kickOffset ?? [];
  const [rightX, rightY] = right.kickOffset ?? [];
  return left.lastInputWasRotation === right.lastInputWasRotation && left.kickId === right.kickId &&
    leftX === rightX && leftY === rightY;
}

/** Keep diagnostics at the reviewed public boundary: a candidate's placement
 * exposes only whether the last input was a rotation and the public kick
 * witness needed to explain it. The Engine's kick index is intentionally not
 * carried into resolver or GUI diagnostics. */
function publicRotationWitness(placement) {
  const evidence = placement?.rotationEvidence ?? {};
  const kickId = typeof evidence.kickId === 'string' ? evidence.kickId : null;
  const kickOffset = Array.isArray(evidence.kickOffset) && evidence.kickOffset.length === 2 &&
    evidence.kickOffset.every(Number.isSafeInteger) ? [...evidence.kickOffset] : null;
  if (evidence.lastInputWasRotation !== true) {
    return { class: 'no-rotation', kickId: null, kickOffset: null };
  }
  if (kickId === '00' && kickOffset?.[0] === 0 && kickOffset?.[1] === 0) {
    return { class: 'no-kick', kickId, kickOffset };
  }
  return { class: 'kicked', kickId, kickOffset };
}

/** The first attempt is the qualified selector's preferred target. Preserve a
 * single compact explanation when later attempts are adopted or all attempts
 * fail; candidate placements themselves remain out of the fallback summary. */
function fallbackDiagnostic(preferred, attempts) {
  const attempt = attempts.find(entry => entry.adoptionRank === 0 && entry.cc2Rank === preferred.cc2Rank);
  if (!attempt || attempt.status === 'planned') return null;
  return {
    preferredCandidate: {
      cc2Rank: preferred.cc2Rank,
      piece: preferred.placement.piece,
      rotation: preferred.placement.rotation,
      spin: preferred.projection.spin,
      lines: preferred.projection.lines,
      rotationWitness: publicRotationWitness(preferred.placement),
    },
    reason: attempt.reason,
  };
}
