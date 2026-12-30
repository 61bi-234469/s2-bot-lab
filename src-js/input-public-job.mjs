import { forecastInputBoundary, forecastInputBoundaryBeforeNaturalLock } from './triangle/input-target-planner.mjs';
import { isExperimentalInputBotType, isInputBotType, inputBotProfile } from './input-bot-contract.mjs';
import { resolveCoreOrderedInputSubmission, resolveQualifiedInputSubmission } from './s2-input-public-resolver.mjs';

/** Worker entry accepts only the amount-only policy request and public movement. */
export function resolveInputJob({ request, movement, startFrame, minStartFrame = null, timeProgression = true,
  naturalGravity = true, reuse = null, preferredWitness = null }) {
  let future;
  if (minStartFrame === null) {
    try { future = { ...forecastInputBoundary(request, movement, startFrame, { timeProgression, naturalGravity }), clamped: false }; }
    catch (error) {
      if (error.message === 'input forecast crosses a natural lock') return { status: 'stale', reason: 'natural-lock' };
      throw error;
    }
  } else {
    future = forecastInputBoundaryBeforeNaturalLock(request, movement, startFrame,
      { minFrame: minStartFrame, timeProgression, naturalGravity });
    if (future === null) return { status: 'stale', reason: 'natural-lock' };
  }
  // Gated-core bots: the F14 core decides, INPUT follows its order. The experimental network bot's search is followed in
  // the same way, and its witness also says whether its first move uses HOLD.
  const selector = isInputBotType(request.type) || isExperimentalInputBotType(request.type) ? inputBotProfile(request.type).selector : null;
  const networkOrdered = selector === 'nn-order/1';
  const coreOrdered = selector === 'f14-core-order/1' || networkOrdered;
  const resolve = coreOrdered
    ? resolveCoreOrderedInputSubmission
    : resolveQualifiedInputSubmission;
  // The champion core reports its selected move's spin witness; the planner
  // reuses it instead of repeating the public reach search (planner input,
  // outside the fingerprinted request).
  const options = { compactInputs: true, timeProgression, naturalGravity, reuse,
    ...(coreOrdered ? { preferredWitness } : {}), ...(networkOrdered ? { witnessDecidesHold: true } : {}) };
  let result = resolve(future.request, future.movement, options);
  // If waiting until the last safe frame before natural lock dropped the piece
  // past an obstacle or ran out of lock delay for a multi-frame route, retry at
  // the earliest safe frame and keep the better adoption outcome.
  if (future.clamped && future.movement.frame > minStartFrame &&
      (result.status !== 'planned' || result.selection.adoptionRank > 0)) {
    const earlyFuture = forecastInputBoundary(request, movement, minStartFrame, { timeProgression, naturalGravity });
    const earlyResult = resolve(earlyFuture.request, earlyFuture.movement, { ...options, reuse: null });
    if (earlyResult.status === 'planned' &&
        (result.status !== 'planned' || earlyResult.selection.adoptionRank < result.selection.adoptionRank)) {
      future = earlyFuture;
      result = earlyResult;
    }
  }
  return { ...result, boundary: { decision: future.request.decision, movement: future.movement } };
}
