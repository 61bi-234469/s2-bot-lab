import assert from "node:assert/strict";
import test from "node:test";

import { createGame, toS2GuiState } from "../cc2-gui/game.mjs";
import { championCandidateRowsForDeck, describeCandidate } from "../cc2-gui/analysis-candidates.mjs";
import { analysisCandidateCount, decideWithRootChildValues } from "../src-js/champion-analysis-candidates.mjs";
import { cc2MoveToCanonicalPlacement } from "../src-js/cc2-s2-adapter.mjs";
import { canonicalize } from "../src-js/cs1-core.mjs";
import { createGuiRequestHandlers } from "../src-js/gui-request-handlers.mjs";

const T = (orientation, x, y) => ({ location: { type: "T", orientation, x, y }, spin: "none" });
// CC2 rank order of the fake core; the root values put rank 1 above rank 2.
const RANKED = [T("north", 4, 0), T("north", 1, 0), T("east", 0, 1)];
const VALUES = [-10, -11.5, -11];

function fakeDecision({ request }, { admitsRootValues = true } = {}) {
  if (request.diagnostics !== undefined && !admitsRootValues) {
    return { type: "f14_decision", status: "error", reason: "invalid-diagnostics", requestId: request.requestId };
  }
  const identities = RANKED.map((move) => canonicalize(move));
  const decision = {
    type: "f14_decision", schemaVersion: 1, requestId: request.requestId,
    positionId: request.positionId, generation: request.generation,
    profileId: request.execution.profileId, status: "move", reason: "selection-budget",
    execution: structuredClone(request.execution),
    boundaryAudit: { externalStrategicReselectCalls: 0, legacyF14RescueCalls: 0, legacyF14SelectionCalls: 0 },
    search: { requestedSelections: request.execution.budget.selections, actualSelections: request.execution.budget.selections, nodes: 900 },
    selectedMove: RANKED[0], selectedIdentity: identities[0],
    selectedPlacement: cc2MoveToCanonicalPlacement({ queue: ["T"] }, RANKED[0]),
    diagnostics: { finalOrderPolicyId: "cc2-rank-order/1", postStageConversionComputeCalls: 0,
      postStageConversionAddCalls: 0, postStageRerankCalls: 0 },
    ranking: { identities, returnedIdentities: identities, selectedCc2Rank: 0, rescueApplied: false,
      candidates: RANKED.map((_, cc2Rank) => ({ cc2Rank, s2Score: -cc2Rank, selectionScore: -25 * cc2Rank,
        solvency: 18 - cc2Rank, solvent: true, conversionBranch: "other", conversionUnits: 0 })) },
  };
  if (request.diagnostics?.rootChildValues === true) {
    const children = RANKED.map((move, rank) => ({ identity: identities[rank], value: VALUES[rank], draws: [60, 10, 30][rank] }))
      .sort((left, right) => right.value - left.value);
    decision.diagnostics.rootChildValues = { schema: "cc2-s2-root-child-values/1", draws: 100, children };
  }
  return decision;
}

async function suggest(handlers, body) {
  const result = await handlers.handle({ method: "POST", path: "/api/suggest", body });
  return result;
}

const state = () => toS2GuiState(createGame());

test("the analysis position starts with T, so the fake core's moves are legal there", () => {
  assert.equal(createGame().queue[0], "T");
});

test("THINK asks the core exactly as before: no display flag and no list", async () => {
  const requests = [];
  const handlers = createGuiRequestHandlers({ cc2: { async decideF14(payload) { requests.push(payload.request); return fakeDecision(payload); } } });
  const result = await suggest(handlers, { engine: "cc2-s2-champion", state: state() });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].diagnostics, undefined);
  assert.equal(result.body.candidateRows, undefined);
});

test("a candidate request lists root moves by CC2 value with the AI's own numbers", async () => {
  const requests = [];
  const handlers = createGuiRequestHandlers({ cc2: {
    async decideF14(payload) { requests.push(payload.request); return fakeDecision(payload); },
    async closeSessions() {},
  } });
  const result = await suggest(handlers, { engine: "cc2-s2-champion", state: state(), candidates: 3 });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(requests.map((request) => request.diagnostics), [{ rootChildValues: true }]);
  const { candidateRows: rows, rootChildValues, nativeDecision, verification } = result.body;

  // The flag's output is reported beside the decision, never inside it.
  assert.equal(nativeDecision.diagnostics.rootChildValues, undefined);
  assert.deepEqual(rootChildValues, { children: 3, draws: 100 });
  assert.deepEqual(rows.map((row) => row.cc2Rank), [0, 2, 1]);
  assert.deepEqual(rows.map((row) => row.value), [-10, -11, -11.5]);
  assert.deepEqual(rows.map((row) => row.drawShare), [0.6, 0.3, 0.1]);
  assert.deepEqual(rows.map((row) => row.solvency), [18, 16, 17]);

  // The selected row is the verified decision itself; the others are verified
  // on their own against the same position.
  assert.equal(rows[0].selected, true);
  const { move: _selectedMove, ...decisionVerification } = verification;
  assert.deepEqual(rows[0].verification, decisionVerification);
  for (const row of rows.slice(1)) {
    assert.equal(row.selected, false);
    assert.equal(row.verification.transition.legality.legal, true);
    assert.equal(row.verification.comparison.positionFingerprint, verification.comparison.positionFingerprint);
    assert.equal(row.reason, null);
  }
});

test("a core that refuses the display flag is asked again without it", async () => {
  const requests = [];
  let closed = 0;
  const handlers = createGuiRequestHandlers({ cc2: {
    async decideF14(payload) { requests.push(payload.request); return fakeDecision(payload, { admitsRootValues: false }); },
    async closeSessions() { closed += 1; },
  } });
  const result = await suggest(handlers, { engine: "cc2-s2-champion", state: state(), candidates: 2 });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(requests.map((request) => request.diagnostics), [{ rootChildValues: true }, undefined]);
  // One close before the analysis and one before the retry: each decision gets a new session.
  assert.equal(closed, 2);
  assert.equal(result.body.rootChildValues, null);
  assert.deepEqual(result.body.candidateRows.map((row) => [row.cc2Rank, row.value]), [[0, null], [1, null]]);
});

test("the list width is bounded on the host as well", async () => {
  const handlers = createGuiRequestHandlers({ cc2: { decideF14: async (payload) => fakeDecision(payload), async closeSessions() {} } });
  const result = await suggest(handlers, { engine: "cc2-s2-champion", state: state(), candidates: 17 });
  assert.equal(result.status, 422);
  assert.equal(analysisCandidateCount(undefined), null);
  assert.throws(() => analysisCandidateCount(0));
});

test("decideWithRootChildValues drops a malformed value table instead of showing it", async () => {
  const decided = await decideWithRootChildValues(async () => ({ status: "move", diagnostics: { rootChildValues: { schema: "other" }, x: 1 } }), {});
  assert.equal(decided.rootChildValues, null);
  assert.deepEqual(decided.response.diagnostics, { x: 1 });
});

test("a deck row names the AI's choice, its value gap, search share and the move actually played", async () => {
  const handlers = createGuiRequestHandlers({ cc2: { decideF14: async (payload) => fakeDecision(payload), async closeSessions() {} } });
  const { body } = await suggest(handlers, { engine: "cc2-s2-champion", state: state(), candidates: 3 });
  const rows = championCandidateRowsForDeck(body.candidateRows);
  const best = describeCandidate(rows[0], "T");
  const second = describeCandidate({ ...rows[1], actual: true }, "T");

  assert.deepEqual(best.badges, ["AI の選択"]);
  assert.equal(best.aiScore, "CC2 -10.00");
  assert.match(best.aiDetail, /最高評価 · CC2 順位 #1/);
  assert.equal(best.searchShare, 0.6);
  assert.deepEqual(second.badges, ["実戦の手"]);
  assert.match(second.aiDetail, /差 -1\.00 · CC2 順位 #3/);
  assert.match(second.outcome, /ATK$/);
});
