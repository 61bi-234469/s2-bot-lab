import { canonicalize } from "../../scripts/cs1.mjs";
import { cc2MoveToCanonicalPlacement } from "../../src-js/cc2-s2-adapter.mjs";

/** What the core answers when it picks `location`, by default the first piece of the queue on the floor of an empty board. With the
 * PER-MOVE BUDGET keys it reports a move of the middle tier. */
export function fakeF14Decision({ request }, location = null) {
  const piece = location?.type ?? request.start.queue[0];
  const selectedMove = { location: location ?? {
    type: piece, orientation: "north", x: 4, y: piece === "I" ? 2 : 0,
  }, spin: "none" };
  const selectedPlacement = cc2MoveToCanonicalPlacement({ queue: [piece] }, selectedMove);
  const selectedIdentity = canonicalize(selectedMove);
  const gated = request.execution.profileId === "f14-leaf-conversion-gated-b/1";
  return {
    type: "f14_decision", schemaVersion: 1, requestId: request.requestId,
    positionId: request.positionId, generation: request.generation,
    profileId: request.execution.profileId, status: "move", reason: "selection-budget",
    execution: structuredClone(request.execution),
    boundaryAudit: { externalStrategicReselectCalls: 0, legacyF14RescueCalls: 0, legacyF14SelectionCalls: 0 },
    search: { requestedSelections: request.execution.budget.selections, actualSelections: request.execution.budget.selections,
      ...(request.execution.weightOverrides?.budget_gap_t4 === undefined ? {} : { budgetGap: { tier: request.execution.budget.selections, limit: request.execution.budget.selections } }),
      ...(request.start.queue.length > 14 ? { queueLength: request.start.queue.length } : {}) },
    selectedMove, selectedIdentity, selectedPlacement,
    ...(gated ? { diagnostics: { finalOrderPolicyId: "cc2-rank-order/1", postStageConversionComputeCalls: 0,
      postStageConversionAddCalls: 0, postStageRerankCalls: 0 } } : {}),
    ranking: { identities: [selectedIdentity], returnedIdentities: [selectedIdentity], selectedCc2Rank: 0, rescueApplied: false,
      candidates: [{ cc2Rank: 0, s2Score: 0, selectionScore: 0, solvency: 0, solvent: true,
        ...(gated ? { conversionBranch: "other", conversionUnits: 0 } : {}) }] },
  };
}

/** What the core answers when its search has no placement for the position: no budget and no queue length under `search`. */
export function emptyF14Decision(asked) {
  const { ranking: _ranking, execution: _execution, selectedIdentity: _identity, ...answer } = fakeF14Decision(asked);
  return { ...answer, status: "error", reason: "empty-candidates", selectedMove: null, selectedPlacement: null, search: {} };
}
