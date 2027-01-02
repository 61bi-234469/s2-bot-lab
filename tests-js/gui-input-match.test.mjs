import test from 'node:test';
import assert from 'node:assert/strict';
import { createGuiInputMatchHandlers } from '../src-js/gui-input-match.mjs';
import { createInputExecutionRound } from '../src-js/input-execution-round.mjs';
import { forecastInputBoundary, forecastInputBoundaryBeforeNaturalLock } from '../src-js/triangle/input-target-planner.mjs';
import { INPUT_DECISION_REQUEST_ID } from '../src-js/input-decision-request.mjs';
import { resolveInputJob } from '../src-js/input-public-job.mjs';
import { resolveQualifiedInputSubmission } from '../src-js/s2-input-public-resolver.mjs';
import { canonicalPlacementToGuiMove } from '../cc2-gui/analysis-proposal.mjs';
import { canonicalize } from '../scripts/cs1.mjs';
import { buildExecutedInputTtrm } from '../src-js/replay/bot-match-ttrm-export.mjs';
import { Engine, Tetromino } from '@haelp/teto/engine';
import { guiStateToCc2NativeStart } from '../src-js/cc2-s2-native-start.mjs';
import { decisionStateToSyntheticGui } from '../src-js/s2-amount-only-decision-state.mjs';
import { handicapColumnHeights } from '../src-js/gui-1p-handicap-garbage.mjs';
import { listS2AmountOnlyPublicReachablePlacements } from '../src-js/s2-amount-only-public-candidates.mjs';
import { defaultBotParameters } from '../src-js/bot-parameters.mjs';
import { parseTtrm } from '../src-js/replay/ttrm-parser.mjs';
import { buildReplayIR } from '../src-js/replay/ttrm-simulator.mjs';

// The round answer carries the verified `.ttrm` and its ReplayIR header; the browser's REPLAY import of that text
// must still succeed, so the tests import it here the way the REPLAY tab does.
const importedRound = saved => {
  const round = buildReplayIR(parseTtrm(saved.body.executedTtrm.text)).rounds[0];
  assert.equal(round.status, 'ok');
  for (const key of ['index', 'startFrame', 'endFrame', 'result']) assert.deepEqual(saved.body[key], round[key], key);
  return round;
};

const tap = (frame, key) => ['keydown', 'keyup'].map(type => ({ frame, type, data: { key, subframe: 0 } }));
const config = { left: 'human', right: 'cc2-s2-f14', seed: 42, maxTurns: null };
const flush = () => new Promise(resolve => setImmediate(resolve));
const searchedEmpty = () => Object.assign(new Error('CC2 returned no suggested move'), {
  suggestionReceived: true, moveInfo: { selections: 512, nodes: 0, candidate_values: [], extra: 'searched root' },
});

test('only raw/chouhy input connections request a native candidate prefix', async () => {
  for (const type of ['cc2-raw', 'cc2-chouhy', 'cc2-s2-f14']) {
    let state;
    const handlers = createGuiInputMatchHandlers({ runtime: {
      propose: async request => { state = request.state; return new Promise(() => {}); }, closeSessions: async () => {},
    } });
    const start = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: { ...config, right: type } });
    await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: start.body.sessionId, frame: 1 } });
    assert.equal(state.input_candidates, ['cc2-raw', 'cc2-chouhy'].includes(type) ? true : undefined);
  }
});

function fakeCoreDecision(request, selectedCc2Rank) {
  // Distinct identities (a symmetric piece can reach one cell set by two placements).
  const seen = new Set();
  const placements = listS2AmountOnlyPublicReachablePlacements(request.selector)
    .filter(placement => !placement.usedHold && placement.rotation === 'spawn')
    .filter(placement => !seen.has(canonicalize(canonicalPlacementToGuiMove(placement)))
      && seen.add(canonicalize(canonicalPlacementToGuiMove(placement))))
    .slice(0, 4);
  const identities = placements.map(placement => canonicalize(canonicalPlacementToGuiMove(placement)));
  const rescueApplied = selectedCc2Rank !== 0;
  return { status: 'move', reason: 'selection-budget', profileId: request.execution.profileId,
    diagnostics: { finalOrderPolicyId: 'cc2-rank-order/1', postStageRerankCalls: 1,
      postStageConversionComputeCalls: placements.length, postStageConversionAddCalls: placements.length },
    selectedIdentity: identities[selectedCc2Rank],
    selectedMove: JSON.parse(identities[selectedCc2Rank]), selectedPlacement: placements[selectedCc2Rank],
    // cc2-rank-order/1: the core's order is CC2 order; a rescue selects the
    // first solvent rank after an insolvent rank 0.
    ranking: { returnedIdentities: identities, identities: [...identities],
      selectedCc2Rank, rescueApplied,
      candidates: identities.map((_, cc2Rank) => {
        const solvent = !rescueApplied || cc2Rank >= selectedCc2Rank;
        return { cc2Rank, solvent, solvency: solvent ? 1 : -1, selectionScore: -cc2Rank };
      }) } };
}

test('champion INPUT asks the gated F14 core and locks its selected move', async () => {
  let proposals = 0;
  let decided;
  let core;
  let resolved;
  const handlers = createGuiInputMatchHandlers({ runtime: {
    propose: () => { proposals++; return new Promise(() => {}); },
    decideF14: async payload => { decided = payload; core = fakeCoreDecision(payload.request, 3); return core; },
    resolveInput: async payload => (resolved = resolveInputJob(payload)),
    closeSessions: async () => {},
  } });
  const start = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: { ...config, right: 'cc2-s2-champion' } });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  for (let frame = 1; frame <= 4 && resolved === undefined; frame++) {
    await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: start.body.sessionId, frame } });
    for (let i = 0; i < 5; i++) await flush();
  }
  assert.equal(proposals, 0, 'the champion never asks a CC2 proposal process');
  assert.equal(decided.profile.profileId, 'f14-leaf-conversion-gated-b/1');
  assert.equal(decided.request.execution.profileId, decided.profile.profileId);
  assert.equal(resolved.status, 'planned', JSON.stringify(resolved));
  assert.equal(resolved.selection.adoptionRank, 0);
  const pose = placement => [placement.piece, placement.rotation, placement.x, placement.y, placement.usedHold];
  assert.deepEqual(pose(resolved.placement), pose(core.selectedPlacement));
});

test('champion INPUT always builds a gated F14 request from default parameters', async () => {
  let decided;
  let resolved;
  const handlers = createGuiInputMatchHandlers({ runtime: {
    propose: () => assert.fail('the champion never asks a CC2 proposal process'),
    decideF14: async payload => { decided = payload; return fakeCoreDecision(payload.request, 0); },
    resolveInput: async payload => (resolved = resolveInputJob(payload)),
    closeSessions: async () => {},
  } });
  const parameters = defaultBotParameters('cc2-s2-champion');
  const start = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    ...config, right: 'cc2-s2-champion', rightParameters: parameters,
  } });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  for (let frame = 1; frame <= 4 && resolved === undefined; frame++) {
    await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: start.body.sessionId, frame } });
    for (let i = 0; i < 5; i++) await flush();
  }
  assert.equal(decided.profile.profileId, 'f14-leaf-conversion-gated-b/1');
  assert.equal(decided.request.execution.profileId, decided.profile.profileId);
  assert.equal(resolved.status, 'planned', JSON.stringify(resolved));
});

for (const [label, option, publicBag] of [['by default', undefined, true], ['when off for that side', id => id !== 'right', false],
  ['when on for that side', id => id === 'right', true]])
test(`champion INPUT below QUEUE 14 sends ${publicBag ? 'the public 7-bag rest' : 'an empty bag state'} ${label}`, async () => {
  let decided;
  const handlers = createGuiInputMatchHandlers({ ...(option === undefined ? {} : { championPublicBagState: option }), runtime: {
    propose: () => assert.fail('the champion never asks a CC2 proposal process'),
    decideF14: async payload => { decided ??= payload; return fakeCoreDecision(payload.request, 0); },
    resolveInput: async payload => resolveInputJob(payload),
    closeSessions: async () => {},
  } });
  const start = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    ...config, right: 'cc2-s2-champion', rightParameters: { ...defaultBotParameters('cc2-s2-champion'), queueDepth: 6 },
  } });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  for (let frame = 1; frame <= 4 && decided === undefined; frame++) {
    await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: start.body.sessionId, frame } });
    for (let i = 0; i < 5; i++) await flush();
  }
  const { queue, randomizer } = decided.request.start;
  assert.equal(queue.length, 6);
  // The first spawn opens a bag, so its rest is the bag minus the six searched pieces.
  const rest = publicBag ? ['I', 'O', 'T', 'S', 'Z', 'J', 'L'].filter(piece => !queue.includes(piece)) : [];
  assert.deepEqual(randomizer, { type: 'seven_bag', bag_state: rest });
});

for (const rerankMismatch of [false, true])
for (const sameTarget of [false, true])
test(`champion INPUT ${rerankMismatch ? 'falls back on rerank mismatch' : 'reranks incoming-only changes'}; same target ${sameTarget}`, async t => {
  const tick = Engine.prototype.tick;
  let receiver;
  t.mock.method(Engine.prototype, 'tick', function(events) {
    if (events.some(event => event.type === 'ige' && event.data.type === 'target' && event.data.data.targets[0] === 1)) receiver = this;
    const extra = [];
    if (this === receiver && this.frame === 0) extra.push({ frame: 0, type: 'ige', data: {
      type: 'interaction', data: { type: 'garbage', amt: 4, size: 1, iid: 1, gameid: 1, ackiid: 0 },
    } }, { frame: 0, type: 'ige', data: {
      type: 'interaction', data: { type: 'garbage', amt: 2, size: 1, iid: 2, gameid: 1, ackiid: 0 },
    } });
    if (this === receiver && this.frame === 1) extra.push({ frame: 1, type: 'ige', data: {
      type: 'interaction_confirm', data: { type: 'garbage', iid: 1, gameid: 1, frame: 0 },
    } });
    return tick.call(this, [...events, ...extra]);
  });
  const decisions = [];
  const reranks = [];
  const resolutions = [];
  const sources = [];
  const handlers = createGuiInputMatchHandlers({ now: () => 0, championDecisionAudit: (id, { source }) => sources.push(source), runtime: {
    propose: () => assert.fail('the champion never asks a CC2 proposal process'),
    decideF14: async payload => {
      const result = fakeCoreDecision(payload.request, decisions.length === 0 ? 0 : 1);
      decisions.push({ payload, result });
      return result;
    },
    rerankF14: async payload => {
      reranks.push(payload);
      if (rerankMismatch) throw new Error('rerank-mismatch');
      return fakeCoreDecision(payload.request, sameTarget ? 0 : 2);
    },
    resolveInput: async payload => {
      resolutions.push(structuredClone(payload));
      // A plan adopted across an incoming change keeps its decision, so the
      // rerank is reached by missing every boundary until the garbage matures:
      // the replan then finds only incoming rows changed since the search.
      if (payload.request.decision.incoming.dueThisLockRows === 0) return { status: 'stale' };
      return resolveInputJob(payload);
    },
    closeSessions: async () => {},
  } });
  const { body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    left: 'human', right: 'cc2-s2-champion', seed: 42, maxTurns: null,
  } });
  let view = started;
  const planned = () => resolutions.some(payload => payload.request.decision.incoming.dueThisLockRows > 0);
  for (let frame = 1; frame <= 400 && !planned(); frame++) {
    const result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: started.sessionId, frame } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    view = result.body;
    await flush();
  }
  const diagnosticStep = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: {
    sessionId: started.sessionId, frame: view.clock.logicalFrame + 1,
  } });
  assert.equal(diagnosticStep.status, 200, JSON.stringify(diagnosticStep.body));
  view = diagnosticStep.body;
  assert.equal(decisions.length, rerankMismatch ? 2 : 1);
  assert.equal(reranks.length, 1);
  // An accepted rerank answers the piece; only a refused one falls back to a fresh search.
  assert.deepEqual(sources, rerankMismatch ? ['fresh', 'fresh'] : ['fresh', 'rerank']);
  assert.ok(reranks[0].request.selector.incoming.dueThisLockRows > 0);
  const expected = rerankMismatch ? decisions[1].result : fakeCoreDecision(reranks[0].request, sameTarget ? 0 : 2);
  const lastPlan = resolveInputJob(resolutions.at(-1));
  assert.equal(lastPlan.status, 'planned', JSON.stringify(lastPlan));
  assert.equal(lastPlan.selection.adoptionRank, 0);
  const pose = placement => [placement.piece, placement.rotation, placement.x, placement.y, placement.usedHold];
  assert.deepEqual(pose(lastPlan.placement), pose(expected.selectedPlacement));
  assert.equal(view.bots[1].inputExecution.championReranks, rerankMismatch ? 0 : 1);
  assert.equal(view.bots[1].inputExecution.championSpeculationHits, 0,
    'this incoming-only re-finalization is not a next-piece speculation hit');
  // Every earlier boundary was missed, so no route was cached to reuse.
  assert.equal(view.bots[1].inputExecution.inputPlanReuses, 0);
  await handlers.handle({ method: 'POST', path: '/api/input-match/close', body: { sessionId: started.sessionId } });
});

// PPS BAND AUTO's untimed form searches with the PER-MOVE BUDGET keys. When its RG-CB fails the side goes on without them, and the core
// refuses to rerank the search it made with them: the piece is then searched again and the round goes on.
test('a turn match whose PPS BAND AUTO form fails searches again, without its keys, when the incoming rows of that piece change', async t => {
  const tick = Engine.prototype.tick;
  let receiver;
  t.mock.method(Engine.prototype, 'tick', function(events) {
    if (events.some(event => event.type === 'ige' && event.data.type === 'target' && event.data.data.targets[0] === 1)) receiver = this;
    const extra = this === receiver && this.frame === 0 ? [
      { frame: 0, type: 'ige', data: { type: 'interaction', data: { type: 'garbage', amt: 4, size: 1, iid: 1, gameid: 1, ackiid: 0 } } },
      { frame: 0, type: 'ige', data: { type: 'interaction_confirm', data: { type: 'garbage', iid: 1, gameid: 1, frame: 0 } } }] : [];
    return tick.call(this, [...events, ...extra]);
  });
  const searched = [], reranked = [], ahead = [];
  const budgeted = ({ execution }) => execution.weightOverrides.budget_gap_t4 !== undefined;
  const handlers = createGuiInputMatchHandlers({ now: () => 0, championRgSpikeFactory: async () => ({ request: () => assert.fail('no root child values, no spike search'), close: async () => {} }), runtime: {
    propose: () => assert.fail('the champion never asks a CC2 proposal process'),
    // An answer without root child values is a failure of RG-CB.
    decideF14: async ({ request }) => { searched.push(request); return fakeCoreDecision(request, 0); },
    rerankF14: async ({ request }) => {
      reranked.push(request);
      return JSON.stringify(request.execution) === JSON.stringify(searched.at(-1).execution) ? fakeCoreDecision(request, 0)
        : { status: 'unsupported', reason: 'unsupported-version-model-or-profile', profileId: request.execution.profileId };
    },
    speculateF14: async ({ request }) => { ahead.push(request); return fakeCoreDecision(request, 0); },
    // No plan is found before the rows are due, so the piece waits for them.
    resolveInput: async payload => payload.request.decision.incoming.dueThisLockRows === 0 ? { status: 'stale' } : resolveInputJob(payload),
    closeSessions: async () => {},
  } });
  const { status, body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    left: 'human', right: 'cc2-s2-champion', seed: 42, maxTurns: null, turnMatch: { enabled: true, order: 'bot-first' } } });
  assert.equal(status, 200, JSON.stringify(started));
  assert.equal(started.bots[1].inputExecution.ppsBandAuto, 'rg-cb-untimed');
  let view = started;
  for (let frame = 1; frame <= 400 && view.bots[1].stats.turns === 0; frame++) {
    const result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: started.sessionId, frame } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    view = result.body;
    await flush();
  }
  assert.equal(view.bots[1].stats.turns, 1);
  assert.equal(view.bots[1].inputExecution.ppsBandAuto, 'fallback');
  const first = searched.filter(({ selector }) => selector.time.piecesPlaced === 0);
  assert.deepEqual(first.map(budgeted), [true, false]);
  assert.ok(first[1].selector.incoming.dueThisLockRows > 0);
  assert.equal(reranked.some(({ selector }) => selector.time.piecesPlaced === 0), false);
  // The search of the next piece that the failed move had prepared has the keys the side gave up: it is not started.
  assert.equal(ahead.some(budgeted), false);
});

test('champion INPUT answers a speculation hit from the rerank without a fresh search', async () => {
  const fresh = [];
  const reranks = [];
  const audits = [];
  const handlers = createGuiInputMatchHandlers({ now: () => 0, championDecisionAudit: (id, { request, source }) => audits.push({ request, source }), runtime: {
    propose: () => assert.fail('the champion never asks a CC2 proposal process'),
    decideF14: async payload => { fresh.push(payload.request.requestId); return fakeCoreDecision(payload.request, 0); },
    speculateF14: async payload => fakeCoreDecision(payload.request, 0),
    rerankF14: async payload => { reranks.push(payload.request.requestId); return fakeCoreDecision(payload.request, 0); },
    resolveInput: async payload => resolveInputJob(payload),
    closeSessions: async () => {},
  } });
  const { body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    left: 'human', right: 'cc2-s2-champion', seed: 42, maxTurns: null,
  } });
  let view = started;
  for (let frame = 1; frame <= 2000 && view.bots[1].inputExecution.championSpeculationHits < 3; frame++) {
    const result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: started.sessionId, frame } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    view = result.body;
    for (let i = 0; i < 3; i++) await flush();
  }
  const execution = view.bots[1].inputExecution;
  assert.ok(execution.championSpeculationHits >= 3, JSON.stringify(execution));
  // Each core call answers exactly one decision: a fresh search only for a
  // fresh decision, never on top of an accepted speculation rerank.
  const count = source => audits.filter(audit => audit.source === source).length;
  assert.deepEqual(fresh, audits.filter(audit => audit.source === 'fresh').map(audit => audit.request.requestId));
  assert.equal(count('speculation'), execution.championSpeculationHits);
  assert.equal(count('rerank'), execution.championReranks);
  assert.equal(reranks.length, count('speculation') + count('rerank'));
  await handlers.handle({ method: 'POST', path: '/api/input-match/close', body: { sessionId: started.sessionId } });
});

// A start from a position of a replay (src-js/match-start-position.mjs): 30 pieces of another round came before it, and rows are on the gauge.
const startPosition = { turn: 31, board: 'GGGG_GGGGG'.padEnd(400, '_'), current: 'T', hold: 'I', next: [...'SZOLJIOTSZLJ'], combo: 1, b2b: 2, lastWasClear: true, piecesPlaced: 30, drawnBefore: 31,
  sent: 20, garbage: [{ amount: 2, holeSize: 1 }], hole: { column: 4, changed: false }, bag: null };

test('a champion round from a start position plays its speculations, and shows its own turns from 1', async () => {
  const fresh = [], audits = [], turns = new Set();
  const answer = request => { const decision = fakeCoreDecision(request, 0); return request.diagnostics === undefined ? decision : { ...decision, diagnostics: { ...decision.diagnostics, rootChildValues: {
    schema: 'cc2-s2-root-child-values/1', draws: 1, children: [{ identity: decision.selectedIdentity, value: 1, draws: 1 }] } } }; };
  const handlers = createGuiInputMatchHandlers({ now: () => 0, championDecisionAudit: (id, { source, request }) => audits.push([source, request.selector.time.piecesPlaced]), runtime: {
    propose: () => assert.fail('the champion never asks a CC2 proposal process'),
    decideF14: async ({ request }) => { fresh.push(request); return answer(request); }, speculateF14: async ({ request }) => answer(request), rerankF14: async ({ request }) => fakeCoreDecision(request, 0),
    resolveInput: async payload => resolveInputJob(payload), closeSessions: async () => {},
  } });
  const { status, body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: { left: 'human', right: 'cc2-s2-champion', seed: 42, maxTurns: null, evaluationGraph: true, startPositions: { left: startPosition, right: startPosition } } });
  assert.equal(status, 200, JSON.stringify(started));
  let view = started;
  for (let frame = 1; frame <= 2000 && view.bots[1].inputExecution.championSpeculationHits < 3; frame++) {
    // The player uses the HOLD they came with once.
    const result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: started.sessionId, frame, inputs: frame === 5 ? tap(4, 'hold') : [] } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    view = result.body;
    for (let i = 0; i < 3; i++) await flush();
    for (const [turn] of view.bots[1].evaluation.points) turns.add(turn);
  }
  assert.ok(view.bots[1].inputExecution.championSpeculationHits >= 3, JSON.stringify(view.bots[1].inputExecution));
  assert.deepEqual([view.bots[0].current, view.bots[0].hold], ['I', 'T']);
  // The bot is asked with the count of the whole round, which its own state has to agree with; the page is shown this match's.
  assert.equal(fresh[0].selector.time.piecesPlaced, 30);
  assert.deepEqual([...new Set(audits.map(([, pieces]) => pieces))].slice(0, 3), [30, 31, 32]);
  assert.ok(view.bots[1].stats.turns >= 3 && view.bots[1].stats.turns < 30 && Math.min(...turns) === 1 && Math.max(...turns) < 30, JSON.stringify([...turns]));
  await handlers.handle({ method: 'POST', path: '/api/input-match/close', body: { sessionId: started.sessionId } });
});

test('STALL penalty lines go under a start position, and the round is played on to its end', async () => {
  const handlers = createGuiInputMatchHandlers({ runtime: { propose: () => new Promise(() => {}), closeSessions: async () => {}, resolveInput: resolveInputJob } });
  const { body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: { ...config, stallLock: { enabled: true, pps: 2, penalty: 'penalty-line' }, startPositions: { left: startPosition } } });
  let view = started, most = 0;
  for (let frame = 0; frame < 4000 && !view.outcome.complete; frame++) {
    const result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: started.sessionId, frame: frame + 1, inputs: frame % 40 === 39 ? tap(frame, 'hardDrop') : [] } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    view = result.body;
    if (view.stallPenalty.rows > most) {
      if (most === 0) assert.deepEqual(view.bots[0].board.slice(0, 2).map(row => row.map(cell => cell ?? '_').join('')), ['PPPPPPPPPP', 'GGGG_GGGGG']);
      most = view.stallPenalty.rows;
    }
  }
  assert.deepEqual([view.outcome.complete, view.outcome.winnerBotId], [true, 'right']);
  assert.ok(most >= 2 && view.bots[0].stats.turns >= 3);
  assert.ok((await handlers.handle({ method: 'GET', path: '/api/input-match/round' })).body.replayDisabled, 'either rule keeps the round out of REPLAY');
});

// The evaluation graph. Every search values its position by the turn, and by whether it ran ahead; a rerank reports no values.
test('a champion round started with the evaluation graph asks every search for its values and keeps those of the search that served each piece', async () => {
  const play = async (extra, { knows = true } = {}) => {
    const requests = [], served = new Map(), points = new Map();
    const searched = (request, ahead) => {
      if (!knows && request.diagnostics !== undefined) return { status: 'error', reason: 'invalid-input' };
      const decision = fakeCoreDecision(request, 0);
      return request.diagnostics === undefined ? decision : { ...decision, diagnostics: { ...decision.diagnostics, rootChildValues: {
        schema: 'cc2-s2-root-child-values/1', draws: 1, children: [{ identity: decision.selectedIdentity, value: -(request.selector.time.piecesPlaced + 1) - (ahead ? 0.5 : 0), draws: 1 }] } } };
    };
    const handlers = createGuiInputMatchHandlers({ now: () => 0, runtime: {
      propose: () => assert.fail('the champion never asks a CC2 proposal process'),
      decideF14: async ({ request }) => { requests.push(['fresh', request]); return searched(request, false); },
      speculateF14: async ({ request }) => { requests.push(['ahead', request]); return searched(request, true); },
      rerankF14: async ({ request }) => { requests.push(['rerank', request]); return fakeCoreDecision(request, 0); },
      resolveInput: async payload => resolveInputJob(payload),
      closeSessions: async () => {},
    }, championDecisionAudit: (id, { request, source }) => {
      // A rerank of the same piece keeps the values of the search before it.
      if (source !== 'rerank') served.set(request.selector.time.piecesPlaced + 1, source === 'speculation');
    } });
    const { status, body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
      left: 'human', right: 'cc2-s2-champion', rightParameters: { ppsBandAutoEnabled: false }, seed: 42, maxTurns: null, ...extra } });
    assert.equal(status, 200, JSON.stringify(started));
    let view = started;
    for (let frame = 1; frame <= 2000 && view.bots[1].inputExecution.championSpeculationHits < 3; frame++) {
      const result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: started.sessionId, frame } });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      view = result.body;
      for (let i = 0; i < 3; i++) await flush();
      for (const point of view.bots[1].evaluation.points) points.set(point[0], point);
    }
    await handlers.handle({ method: 'POST', path: '/api/input-match/close', body: { sessionId: started.sessionId } });
    return { requests, served, points, view };
  };
  const plain = await play({}), graphed = await play({ evaluationGraph: true });
  assert.ok(plain.requests.length > 0 && plain.requests.every(([, request]) => !Object.hasOwn(request, 'diagnostics')));
  assert.deepEqual([plain.points.size, plain.view.bots[1].evaluation.missing], [0, 'not-asked']);
  // The same searches in the same order, each with the flag and nothing else new.
  assert.deepEqual(graphed.requests.map(([kind, { diagnostics, ...request }]) => [kind, diagnostics, request]),
    plain.requests.map(([kind, request]) => [kind, { rootChildValues: true }, request]));
  assert.ok(['fresh', 'ahead', 'rerank'].every(kind => graphed.requests.some(([asked]) => asked === kind)));
  assert.ok([...graphed.served.values()].filter(Boolean).length >= 2 && graphed.points.size >= 3);
  for (const [turn, , value] of graphed.points.values()) assert.equal(value, -turn - (graphed.served.get(turn) ? 0.5 : 0));
  assert.deepEqual([...graphed.points.keys()], Array.from({ length: graphed.points.size }, (_, index) => index + 1));
  assert.ok(graphed.served.size - graphed.points.size <= 1, 'every accepted decision but one of the last frame has a point');
  // A core that does not know the flag refuses it once, and plays the same round without a line.
  const old = await play({ evaluationGraph: true }, { knows: false }), [[kind, { diagnostics, ...first }], ...rest] = old.requests;
  assert.deepEqual([kind, diagnostics, first], ['fresh', { rootChildValues: true }, plain.requests[0][1]]);
  assert.deepEqual(rest, plain.requests);
  assert.deepEqual([old.points.size, old.view.bots[1].evaluation.missing], [0, 'refused']);
});

test('champion INPUT treats a core with no legal placement as no controller input', async () => {
  for (const empty of [
    { status: 'root-no-move', reason: 'no-legal-placement' },
    { status: 'error', reason: 'empty-candidates' },
  ].map(response => ({ ...response, profileId: 'f14-leaf-conversion-gated-b/1',
    diagnostics: { finalOrderPolicyId: 'cc2-rank-order/1' } }))) {
    const handlers = createGuiInputMatchHandlers({ runtime: {
      propose: () => assert.fail('the champion never asks a CC2 proposal process'),
      decideF14: async () => empty,
      resolveInput: () => assert.fail('an empty decision must not fabricate a target'),
      closeSessions: async () => {},
    } });
    const start = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: { ...config, right: 'cc2-s2-champion' } });
    let view;
    for (let frame = 1; frame <= 3; frame++) {
      const stepped = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: start.body.sessionId, frame } });
      assert.equal(stepped.status, 200, JSON.stringify(stepped.body));
      view = stepped.body;
      for (let i = 0; i < 5; i++) await flush();
    }
    assert.equal(view.bots[1].inputExecution.noInputResponses, 1, empty.status);
  }
});

test('searched empty waits for Engine locks and terminal, exports, then starts another round', async () => {
  let calls = 0;
  const handlers = createGuiInputMatchHandlers({ runtime: {
    propose: async ({ engine }) => {
      calls++;
      const error = searchedEmpty();
      if (engine === 'cc2-chouhy') delete error.moveInfo.candidate_values;
      throw error;
    },
    resolveInput: () => assert.fail('empty response must not fabricate a target'), closeSessions: async () => {},
  } });
  const start = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: { ...config, left: 'cc2-chouhy', firstTo: 3 } });
  let view = start.body;
  for (let frame = 1; frame <= 30001 && !view.outcome.complete; frame += 120) {
    const result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: start.body.sessionId, frame } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    view = result.body;
    await flush();
    if (frame === 121) assert.equal(calls, 2, 'same public position reuses no-input result');
  }
  assert.equal(view.outcome.complete, true, 'only natural Engine top-out ends the round');
  assert.ok(view.bots.every(bot => bot.inputExecution.naturalLocks > 0 && bot.inputExecution.plannedLocks === 0));
  assert.ok(calls > 2, 'a natural lock permits a new proposal');
  const saved = await handlers.handle({ method: 'GET', path: '/api/input-match/round' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.status, 'ok');
  assert.ok(importedRound(saved).players.every(player => player.verification.matched));
  const next = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: { ...config, seed: 43, firstTo: 3 } });
  assert.equal(next.status, 200);
  assert.notEqual(next.body.sessionId, start.body.sessionId);
  assert.equal(next.body.outcome.complete, false);
});

test('stale searched empty is discarded after natural lock', async () => {
  let rejectFirst;
  let calls = 0;
  const handlers = createGuiInputMatchHandlers({ runtime: {
    propose: () => { calls++; return new Promise((_, reject) => { if (calls === 1) rejectFirst = reject; }); },
    resolveInput: () => assert.fail('stale empty must not resolve'), closeSessions: async () => {},
  } });
  const start = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: config });
  const step = frame => handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: start.body.sessionId, frame } });
  await step(1);
  let result;
  let frame = 1;
  do { frame += 120; result = await step(frame); } while (result.body.bots[1].stats.turns === 0 && frame < 1500);
  assert.ok(result.body.bots[1].stats.turns > 0);
  rejectFirst(searchedEmpty());
  await flush();
  result = await step(frame + 1);
  assert.equal(result.status, 200);
  assert.equal(calls, 2);
  assert.equal(result.body.bots[1].inputExecution.noInputResponses, 0);
});

test('missing, inactive or malformed empty evidence remains a failed unsaveable round', async () => {
  for (const error of [new Error('CC2 returned no suggested move'),
    Object.assign(searchedEmpty(), { moveInfo: { selections: 0, nodes: 0, candidate_values: [], extra: 'no active bot' } }),
    Object.assign(searchedEmpty(), { moveInfo: { selections: 512, nodes: 0, candidate_values: ['bad'], extra: 'searched' } })]) {
    const handlers = createGuiInputMatchHandlers({ runtime: {
      propose: async () => { throw error; }, closeSessions: async () => {},
    } });
    const start = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: config });
    const step = frame => handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: start.body.sessionId, frame } });
    await step(1); await flush();
    assert.equal((await step(2)).status, 409);
    assert.equal((await handlers.handle({ method: 'GET', path: '/api/input-match/ttrm' })).status, 409);
  }
});
const move = canonicalPlacementToGuiMove({ piece: 'Z', rotation: 'spawn', x: 3, y: 0, usedHold: false,
  rotationEvidence: { lastInputWasRotation: false, kickIndex: null, kickId: null, kickOffset: null } });

test('human Engine handling keeps IRS HOLD, finite soft drop, DAS and subframes through production export', async () => {
  const handlers = createGuiInputMatchHandlers({ runtime: {
    propose: () => new Promise(() => {}), closeSessions: async () => {}, resolveInput: resolveInputJob,
  } });
  const { body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    ...config, humanControls: { handling: { sdf: 5, dasFrames: 10, arrFrames: 1, dcdFrames: 2, irs: 'hold' } },
  } });
  const step = (frame, inputs = []) => handlers.handle({ method: 'POST', path: '/api/input-match/step', body: {
    sessionId: started.sessionId, frame, inputs,
  } });
  const key = (frame, key, type, subframe = 0.5) => ({ frame, type, data: { key, subframe } });
  const first = await step(1, [key(0, 'softDrop', 'keydown'), key(0, 'moveLeft', 'keydown'), key(0, 'rotateCW', 'keydown')]);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const player = first.body.bots[0];
  assert.ok(Math.min(...player.activeCells.map(([, y]) => y)) > 15, 'finite SDF must not slam to floor');
  const initialX = Math.min(...player.activeCells.map(([x]) => x));
  const waiting = await step(5);
  assert.equal(Math.min(...waiting.body.bots[0].activeCells.map(([x]) => x)), initialX, 'wait for DAS');
  const repeated = await step(14);
  assert.ok(Math.min(...repeated.body.bots[0].activeCells.map(([x]) => x)) < initialX, 'held key repeats in Engine');
  const stopped = await step(15, [key(14, 'moveLeft', 'keyup'), key(14, 'softDrop', 'keyup')]);
  assert.equal(stopped.status, 200);
  let view = stopped.body;
  while (!view.outcome.complete && view.clock.logicalFrame < 60) {
    const frame = view.clock.logicalFrame;
    const result = await step(frame + 1, [key(frame, 'hardDrop', 'keydown', 0.25), key(frame, 'hardDrop', 'keyup', 0.75)]);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    view = result.body;
  }
  assert.equal(view.outcome.complete, true);
  const saved = await handlers.handle({ method: 'GET', path: '/api/input-match/round' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const players = JSON.parse(saved.body.executedTtrm.text).replay.rounds[0];
  assert.equal(players[0].replay.options.handling.sdf, 5);
  assert.equal(players[0].replay.options.handling.das, 10);
  assert.equal(players[0].replay.options.handling.dcd, 2);
  assert.equal(players[0].replay.options.handling.may20g, false);
  assert.equal(players[0].replay.options.handling.irs, 'hold');
  assert.equal(players[1].replay.options.handling.irs, 'off', 'bot retains its own input handling');
  assert.equal(players[1].replay.options.handling.das, 0, 'bot keeps fixed handling');
  const imported = importedRound(saved);
  assert.equal(imported.players[0].locks[1].rotation, 1, 'held rotation really applied and survived production self-replay');
  assert.ok(imported.players[0].locks.some(lock => lock.subframe === 0.25));
});

test('live GUI IRS HOLD rotates the next ARE-zero piece while OFF and TAP do not', async () => {
  for (const action of ['rotateCW', 'rotateCCW', 'rotate180']) {
    const views = {};
    for (const irs of ['off', 'tap', 'hold']) {
      const handlers = createGuiInputMatchHandlers({ runtime: {
        propose: () => new Promise(() => {}), closeSessions: async () => {},
      } });
      const start = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
        ...config, humanControls: { handling: { irs } },
      } });
      assert.equal(start.status, 200);
      const step = (frame, inputs) => handlers.handle({ method: 'POST', path: '/api/input-match/step', body: {
        sessionId: start.body.sessionId, frame, inputs,
      } });
      const pressed = await step(1, [{ frame: 0, type: 'keydown', data: { key: action, subframe: 0.25 } }]);
      assert.equal(pressed.status, 200);
      const spawned = await step(2, tap(1, 'hardDrop'));
      assert.equal(spawned.status, 200, JSON.stringify(spawned.body));
      assert.equal(spawned.body.bots[0].stats.turns, 1);
      views[irs] = spawned.body.bots[0].activeCells;
    }
    assert.deepEqual(views.tap, views.off, 'TAP has no sleep buffer in the S2 live route');
    assert.notDeepEqual(views.hold, views.off, `${action}: HOLD must visibly rotate the newly spawned piece`);
  }
});

function spawnMove(state) {
  const symbol = state.queue[0];
  const piece = new Tetromino({ symbol: symbol.toLowerCase(), initialRotation: 0, boardHeight: 20, boardWidth: 10 });
  piece.x = 3;
  piece.y = 10;
  piece.y -= Math.min(...piece.absoluteBlocks.map(([, y]) => y));
  while (piece.absoluteBlocks.some(([x, y]) => state.board[y]?.[x] != null)) piece.y++;
  return canonicalPlacementToGuiMove({ piece: symbol, rotation: 'spawn', x: 3,
    y: piece.y - (symbol === 'I' ? 3 : symbol === 'O' ? 1 : 2), usedHold: false,
    rotationEvidence: { lastInputWasRotation: false, kickIndex: null, kickId: null, kickOffset: null } });
}

test('input GUI honors PPS limits, unlimited pace and slow forecast windows', async () => {
  for (const [pps, ppsEnabled, expected] of [[1, true, 60], [4, true, 15], [20, true, 3], [1, false, 3], [.1, true, 600]]) {
    const handlers = createGuiInputMatchHandlers({ now: () => 0, runtime: {
      propose: async ({ state }) => ({ moves: [spawnMove(state)] }),
      resolveInput: async payload => resolveInputJob(payload), closeSessions: async () => {},
    } });
    const start = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
      ...config, rightParameters: { pps, ppsEnabled },
    } });
    assert.equal(start.body.pacing.declaredPpsByBotId.right, ppsEnabled ? pps : null);
    const locks = [];
    for (let frame = 1; frame <= expected * 2 + 12 && locks.length < 2; frame++) {
      const result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: {
        sessionId: start.body.sessionId, frame,
      } });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      if (result.body.bots[1].stats.turns > locks.length) locks.push(result.body.bots[1].lastLock.frame);
      await flush();
    }
    assert.equal(locks.length, 2, JSON.stringify({ pps, ppsEnabled, locks }));
    assert.equal(locks[0], expected);
    const interval = locks[1] - locks[0];
    assert.ok(interval >= (ppsEnabled ? Math.ceil(60 / pps) : 1));
    assert.ok(interval <= expected + 2, JSON.stringify({ pps, interval }));
    await handlers.handle({ method: 'POST', path: '/api/input-match/close', body: { sessionId: start.body.sessionId } });
  }
});

test('input GUI preserves native B2B payload, bounds THINK TIME and accumulates fractional PPS', async () => {
  let proposal;
  const handlers = createGuiInputMatchHandlers({ now: () => 0, runtime: {
    propose: async payload => { proposal = payload; return { moves: [spawnMove(payload.state)] }; },
    resolveInput: async payload => {
      assert.deepEqual(proposal.state, guiStateToCc2NativeStart(decisionStateToSyntheticGui(payload.request.decision), { queueLimit: 15 }));
      assert.equal(proposal.thinkMs, 99);
      return resolveInputJob(payload);
    }, closeSessions: async () => {},
  } });
  const rejected = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: { ...config, rightParameters: { queueDepth: 28 } } });
  assert.match(rejected.body.error, /QUEUE DEPTH 2-20 \(current \+ 1 to 19 NEXT\)/);
  const { body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    ...config, rightParameters: { pps: 7, queueDepth: 15, thinkTimeEnabled: true, thinkMs: 1000 },
  } });
  const locks = [];
  for (let frame = 1; frame <= 61; frame++) {
    const result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: started.sessionId, frame } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    if (result.body.bots[1].stats.turns > locks.length) locks.push(result.body.bots[1].lastLock.frame);
    await flush();
  }
  assert.deepEqual(locks, [9,18,26,35,43,52,60]);
  await handlers.handle({ method: 'POST', path: '/api/input-match/close', body: { sessionId: started.sessionId } });
});

test('live handler adopts a forecast plan only at its exact boundary; late result does not teleport a lock', async () => {
  for (const delayed of [false, true]) {
    let finish;
    const leads = [];
    let proposalCount = 0;
    const handlers = createGuiInputMatchHandlers({ now: () => 0, runtime: {
      propose: async ({ state }) => { proposalCount++; return { suggestion: { moves: [spawnMove(state)] } }; },
      resolveInput: async payload => {
        leads.push(payload.startFrame - payload.movement.frame);
        const result = resolveInputJob(payload);
        assert.equal(result.status, 'planned', JSON.stringify(result));
        if (delayed) await new Promise(resolve => { finish = resolve; });
        return result;
      }, closeSessions: async () => {},
    } });
    const start = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: config });
    const step = frame => handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: start.body.sessionId, frame } });
    await step(1);
    await flush();
    if (delayed) { await step(80); finish(); await flush(); }
    const result = await step(90);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.bots[1].stats.turns, delayed ? 0 : 1);
    assert.equal(result.body.bots[1].inputExecution.plannedLocks, delayed ? 0 : 1);
    assert.equal(result.body.bots[1].inputExecution.naturalLocks, 0);
    if (delayed) {
      assert.ok(leads[1] >= 80, `late response must account for observed logical progress: ${leads}`);
      assert.equal(proposalCount, 1);
      assert.equal(result.body.bots[1].inputExecution.lateResponses, 1);
      assert.equal(result.body.bots[1].inputExecution.replans, 1);
      assert.equal(result.body.bots[1].inputExecution.resolutionOutcomes.preferred, 1);
    }
    await handlers.handle({ method: 'POST', path: '/api/input-match/close', body: { sessionId: start.body.sessionId } });
  }
});

test('live handler caps retry forecasts at 120 frames after delayed resolution', async t => {
  for (const [logicalDelay, wallDelayMs] of [[119, 0], [120, 0], [240, 0], [80, 2000]]) {
    await t.test(`logical delay ${logicalDelay}, wall delay ${wallDelayMs} ms`, async () => {
      let clock = 0;
      let finish;
      const calls = [];
      const handlers = createGuiInputMatchHandlers({ now: () => clock, runtime: {
        propose: async ({ state }) => ({ moves: [spawnMove(state)] }),
        resolveInput: async payload => {
          calls.push({ frame: payload.movement.frame, startFrame: payload.startFrame });
          assert.equal(payload.request.decision.lockTime.logicalFrame, payload.movement.frame);
          const result = resolveInputJob(payload);
          assert.equal(result.status, 'planned', JSON.stringify(result));
          if (calls.length === 1) await new Promise(resolve => { finish = resolve; });
          return result;
        }, closeSessions: async () => {},
      } });
      const start = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
        ...config, right: 'cc2-raw', timeProgression: false,
      } });
      assert.equal(start.status, 200, JSON.stringify(start.body));
      const step = async frame => {
        const result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: {
          sessionId: start.body.sessionId, frame,
        } });
        assert.equal(result.status, 200, JSON.stringify(result.body));
        return result.body;
      };
      try {
        await step(1);
        await flush();
        // Multiple valid steps can pass while the worker's first result is pending.
        for (let advanced = 0; advanced < logicalDelay;) {
          advanced = Math.min(logicalDelay, advanced + 120);
          await step(1 + advanced);
        }
        clock = wallDelayMs;
        finish();
        await flush();
        const retry = await step(logicalDelay + 2);
        await flush();
        assert.equal(retry.bots[1].stats.turns, 0, 'the late plan must not execute retroactively');
        assert.equal(retry.bots[1].inputExecution.lateResponses, 1);
        assert.equal(calls.length, 2, 'retry the same piece once');
        assert.equal(calls[1].frame, logicalDelay + 2, 'forecast uses the current movement boundary');
        assert.equal(calls[1].startFrame - calls[1].frame, 120);
        const before = await step(calls[1].startFrame);
        assert.equal(before.bots[1].stats.turns, 0, 'wait until the planned boundary');
        const after = await step(calls[1].startFrame + 1);
        assert.equal(after.bots[1].stats.turns, 1);
        assert.equal(after.bots[1].lastLock.frame, calls[1].startFrame);
        assert.equal(after.bots[1].inputExecution.plannedLocks, 1);
      } finally {
        await handlers.handle({ method: 'POST', path: '/api/input-match/close', body: { sessionId: start.body.sessionId } });
      }
    });
  }
});

test('natural-lock forecasts wait without retry storms and allow observed top-out and export', async () => {
  let resolutions = 0;
  let proposals = 0;
  let staleAt = null;
  let clock = 0;
  const handlers = createGuiInputMatchHandlers({ now: () => clock, runtime: {
    propose: async ({ state }) => { proposals++; return { moves: [spawnMove(state)] }; },
    resolveInput: async payload => {
      resolutions++;
      // Simulate slow input planning (leadFrames = 90) so once the stack reaches
      // high rows, even the earliest safe start crosses the natural lock while
      // more than 31 frames remain before merge.
      clock += 1500;
      const result = resolveInputJob(payload);
      if (result.status === 'stale' && staleAt === null) staleAt = payload.movement.frame;
      return result;
    },
    closeSessions: async () => {},
  } });
  const { body: start } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    ...config, rightParameters: { pps: 1 },
  } });
  let atWait;
  let waited = 0;
  let completed = false;
  for (let frame = 1; frame < 6000; frame++) {
    const result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: start.sessionId, frame } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    await flush();
    const bot = result.body.bots[1];
    if (staleAt !== null && !atWait) atWait = { resolutions, proposals, turns: bot.stats.turns };
    else if (atWait && bot.stats.turns === atWait.turns) {
      waited++;
      assert.equal(resolutions, atWait.resolutions, 'gravity alone must not retry a natural-lock forecast');
    } else if (atWait && result.body.outcome.complete) {
      assert.ok(bot.inputExecution.naturalLocks > 0);
      completed = true;
      break;
    }
  }
  assert.ok(waited > 31, 'exercise more frames than the old retry limit');
  assert.ok(completed, 'only observed natural top-out completes the round');
  const saved = await handlers.handle({ method: 'GET', path: '/api/input-match/round' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.status, 'ok');
  await handlers.handle({ method: 'POST', path: '/api/input-match/close', body: { sessionId: start.sessionId } });
});

test('1 PPS clamps startFrame before natural lock across consecutive ceiling pieces and exports .ttrm', async () => {
  const dropAt = (state, x) => {
    const symbol = state.queue[0];
    const piece = new Tetromino({ symbol: symbol.toLowerCase(), initialRotation: 0, boardHeight: 20, boardWidth: 10 });
    piece.x = x;
    piece.y = 10;
    piece.y -= Math.min(...piece.absoluteBlocks.map(([, y]) => y));
    while (piece.absoluteBlocks.some(([cx, cy]) => state.board[cy]?.[cx] != null)) piece.y++;
    return canonicalPlacementToGuiMove({ piece: symbol, rotation: 'spawn', x,
      y: piece.y - (symbol === 'I' ? 3 : symbol === 'O' ? 1 : 2), usedHold: false,
      rotationEvidence: { lastInputWasRotation: false, kickIndex: null, kickId: null, kickOffset: null } });
  };
  const centerHeight = board => {
    for (let y = board.length - 1; y >= 0; y--) {
      for (let x = 3; x <= 6; x++) if (board[y][x] != null) return y + 1;
    }
    return 0;
  };
  const clamped = [];
  let sideToggle = 0;
  const handlers = createGuiInputMatchHandlers({ now: () => 0, runtime: {
    propose: async ({ state }) => {
      const h = centerHeight(state.board);
      // Stack center to >= 20, then alternate open side columns (0 and 7) so
      // every piece at centerH >= 20 has a clean legal landing.
      if (h < 20) return { moves: [dropAt(state, 3)] };
      const targetX = (sideToggle++ % 2) === 0 ? 0 : 7;
      return { moves: [dropAt(state, targetX)] };
    },
    resolveInput: async payload => {
      const result = resolveInputJob(payload);
      if (result.status === 'planned' && result.plan.startedAtFrame < payload.startFrame) {
        clamped.push({ requested: payload.startFrame, actual: result.plan.startedAtFrame, min: payload.minStartFrame });
      }
      return result;
    },
    closeSessions: async () => {},
  } });
  const { body: start } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    ...config, rightParameters: { pps: 1 },
  } });
  let lastView = start;
  let frame = 0;
  while (clamped.length < 5 && frame < 2000 && !lastView.outcome.complete) {
    frame++;
    const step = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: start.sessionId, frame } });
    assert.equal(step.status, 200, JSON.stringify(step.body));
    lastView = step.body;
    await flush();
  }
  assert.ok(clamped.length >= 5, `expected >= 5 consecutive ceiling clamps, got ${JSON.stringify(clamped)}`);
  assert.equal(lastView.outcome.complete, false, 'ceiling pieces must not top out via natural lock');
  const bot = lastView.bots[1];
  assert.equal(bot.inputExecution.naturalLocks, 0);
  assert.equal(bot.inputExecution.plannedLocks, bot.stats.turns);
  assert.ok(clamped.every(c => c.actual >= c.min && c.actual < c.requested));
  // Complete the round cleanly via human hard drops and verify .ttrm export.
  while (!lastView.outcome.complete && frame < 2100) {
    const inputs = tap(frame, 'hardDrop');
    frame++;
    const step = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: start.sessionId, frame, inputs } });
    assert.equal(step.status, 200, JSON.stringify(step.body));
    lastView = step.body;
    await flush();
  }
  assert.equal(lastView.outcome.complete, true);
  assert.equal(lastView.bots[1].inputExecution.naturalLocks, 0);
  const saved = await handlers.handle({ method: 'GET', path: '/api/input-match/round' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.status, 'ok');
  assert.equal(importedRound(saved).players[1].verification.matched, true);
  await handlers.handle({ method: 'POST', path: '/api/input-match/close', body: { sessionId: start.sessionId } });
});

test('slow PPS waits on a low board but schedules before natural lock once stack reaches ceiling height', async () => {
  const dropAt = (state, x) => {
    const symbol = state.queue[0];
    const piece = new Tetromino({ symbol: symbol.toLowerCase(), initialRotation: 0, boardHeight: 20, boardWidth: 10 });
    piece.x = x;
    piece.y = 10;
    piece.y -= Math.min(...piece.absoluteBlocks.map(([, y]) => y));
    while (piece.absoluteBlocks.some(([cx, cy]) => state.board[cy]?.[cx] != null)) piece.y++;
    return canonicalPlacementToGuiMove({ piece: symbol, rotation: 'spawn', x,
      y: piece.y - (symbol === 'I' ? 3 : symbol === 'O' ? 1 : 2), usedHold: false,
      rotationEvidence: { lastInputWasRotation: false, kickIndex: null, kickId: null, kickOffset: null } });
  };
  const centerHeight = board => {
    for (let y = board.length - 1; y >= 0; y--) {
      for (let x = 3; x <= 6; x++) if (board[y][x] != null) return y + 1;
    }
    return 0;
  };
  let ceilingTurns = 0;
  const lockFrames = [];
  const handlers = createGuiInputMatchHandlers({ now: () => 0, runtime: {
    propose: async ({ state }) => {
      const h = centerHeight(state.board);
      if (h >= 20) ceilingTurns++;
      return { moves: [dropAt(state, h >= 20 ? 0 : 3)] };
    },
    resolveInput: async payload => resolveInputJob(payload),
    closeSessions: async () => {},
  } });
  const { body: start } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    ...config, rightParameters: { pps: 0.1 },
  } });
  let view = start;
  for (let frame = 1; frame <= 8000 && ceilingTurns < 3; frame++) {
    const step = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: start.sessionId, frame } });
    assert.equal(step.status, 200, JSON.stringify(step.body));
    view = step.body;
    if (view.bots[1].stats.turns > lockFrames.length) lockFrames.push(view.bots[1].lastLock.frame);
    await flush();
  }
  assert.equal(lockFrames[0], 600, 'low board at 0.1 PPS must still wait until frame 600');
  assert.ok(ceilingTurns >= 3, `expected >= 3 planned ceiling turns at 0.1 PPS, got ${ceilingTurns}`);
  assert.equal(view.bots[1].inputExecution.naturalLocks, 0);
  assert.equal(view.bots[1].inputExecution.plannedLocks, view.bots[1].stats.turns);
  await handlers.handle({ method: 'POST', path: '/api/input-match/close', body: { sessionId: start.sessionId } });
});

test('resolveInputJob falls back to minStartFrame when waiting until lastSafeFrame drops a piece below a wall', () => {
  const round = createInputExecutionRound({ seed: 42, timeProgression: true, naturalGravity: true });
  // Build a wall on col 2 (height 20) and center stack (cols 3..6, height 18)
  // while col 0..1 stays open, then advance past gmargin so gravity drops the
  // spawned piece below row 20 before idle natural lock.
  const base = round.publicState('left');
  const cells = Array.from({ length: 400 }, () => '_');
  for (let y = 0; y < 20; y++) cells[y * 10 + 2] = 'G';
  for (let y = 0; y < 18; y++) for (let x = 3; x <= 6; x++) cells[y * 10 + x] = 'G';
  const frame = 9000;
  const decision = {
    ...structuredClone(base.decision),
    board: { ...base.decision.board, cells: cells.join('') },
    lockTime: { ...base.decision.lockTime, logicalFrame: frame },
  };
  const movement = { ...structuredClone(base.movement), frame };
  // Target col 0 (left of the height-20 wall on col 2) requires crossing above
  // row 20 before gravity drops the piece into the center valley.
  const symbol = decision.pieces.current;
  const leftTarget = canonicalPlacementToGuiMove({
    piece: symbol, rotation: 'spawn', x: 0, y: 0, usedHold: false,
    rotationEvidence: { lastInputWasRotation: false, kickIndex: null, kickId: null, kickOffset: null },
  });
  const centerFallback = canonicalPlacementToGuiMove({
    piece: symbol, rotation: 'spawn', x: 4, y: 18, usedHold: false,
    rotationEvidence: { lastInputWasRotation: false, kickIndex: null, kickId: null, kickOffset: null },
  });
  const request = {
    id: INPUT_DECISION_REQUEST_ID, sessionKey: 'wall-test', type: 'cc2-raw',
    engine: { botType: 'cc2-raw', engineId: 'cc2-raw' }, decision, moves: [leftTarget, centerFallback],
  };
  const minStartFrame = frame + 1;
  const clampedOnly = forecastInputBoundaryBeforeNaturalLock(request, movement, frame + 60, { minFrame: minStartFrame });
  assert.equal(clampedOnly.clamped, true);
  assert.ok(clampedOnly.movement.frame > minStartFrame);
  // At lastSafeFrame alone, the piece has fallen below col 2's height-20 wall so
  // leftTarget cannot be reached (falls back to centerFallback, adoptionRank 1).
  const atLastSafe = resolveInputJob({ request, movement, startFrame: clampedOnly.movement.frame });
  assert.equal(atLastSafe.status, 'planned');
  assert.equal(atLastSafe.selection.adoptionRank, 1);
  // With minStartFrame, resolveInputJob retries at minStartFrame and reaches
  // the preferred leftTarget (adoptionRank 0).
  const recovered = resolveInputJob({ request, movement, startFrame: frame + 60, minStartFrame });
  assert.equal(recovered.status, 'planned');
  assert.equal(recovered.selection.adoptionRank, 0);
  assert.equal(recovered.plan.startedAtFrame, minStartFrame);
});

test('natural-lock wait expires on a new piece, including a response arriving after the lock', async () => {
  for (const delayed of [false, true]) {
    let releaseProposal;
    let releaseResolution;
    let proposals = 0;
    const handlers = createGuiInputMatchHandlers({ now: () => 0, runtime: {
      propose: async ({ state }) => {
        proposals++;
        if (proposals === 1) await new Promise(resolve => { releaseProposal = resolve; });
        return { moves: [spawnMove(state)] };
      },
      resolveInput: async payload => {
        const result = resolveInputJob(payload);
        if (proposals === 1) {
          assert.deepEqual(result, { status: 'stale', reason: 'natural-lock' });
          if (delayed) await new Promise(resolve => { releaseResolution = resolve; });
        }
        return result;
      },
      closeSessions: async () => {},
    } });
    const { body: start } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: config });
    const step = async frame => {
      const result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: start.sessionId, frame } });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      return result.body;
    };
    await step(1);
    for (let frame = 121; frame < 1032; frame += 120) await step(frame);
    await step(1032);
    releaseProposal();
    await flush();
    const locked = await step(1034);
    assert.equal(locked.bots[1].inputExecution.naturalLocks, 1);
    if (delayed) { releaseResolution(); await flush(); }
    await step(1035);
    await flush();
    assert.equal(proposals, 2, 'old forecast must not suppress the next piece');
    await handlers.handle({ method: 'POST', path: '/api/input-match/close', body: { sessionId: start.sessionId } });
  }
});

test('GUI input diagnostics retain only the last consumed fallback summary', async () => {
  const fallback = {
    preferredCandidate: {
      cc2Rank: 0,
      piece: 'T',
      rotation: 'reverse',
      spin: 'normal',
      lines: 2,
      rotationWitness: { class: 'kicked', kickId: '12', kickOffset: [1, -1] },
    },
    reason: 'search-exhausted',
  };
  const handlers = createGuiInputMatchHandlers({ runtime: {
    propose: async ({ state }) => ({ moves: [spawnMove(state)] }),
    resolveInput: async payload => {
      const result = resolveInputJob(payload);
      assert.equal(result.status, 'planned', JSON.stringify(result));
      return {
        ...result,
        selection: { ...result.selection, adoptionRank: 1, fallback },
      };
    },
    closeSessions: async () => {},
  } });
  const { body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: config });
  assert.equal(started.bots[1].inputExecution.lastFallback, null);
  await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: {
    sessionId: started.sessionId, frame: 1,
  } });
  await flush();
  const result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: {
    sessionId: started.sessionId, frame: 90,
  } });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.bots[1].inputExecution.fallbackLocks, 1);
  assert.equal(result.body.bots[1].inputExecution.resolutionOutcomes.fallback, 1);
  assert.deepEqual(result.body.bots[1].inputExecution.fallbackReasons, { 'search-exhausted': 1 });
  assert.deepEqual(result.body.bots[1].inputExecution.lastFallback, { ...fallback,
    pieceIndex: 0, frame: result.body.bots[1].lastLock.frame });
  await handlers.handle({ method: 'POST', path: '/api/input-match/close', body: { sessionId: started.sessionId } });
});

for (const firstNotFound of [false, true])
test(firstNotFound ? 'incoming maturity discards a stale not-found and replans with cached native proposals'
  : 'incoming maturity keeps a finished plan executable instead of replanning it', async t => {
  const tick = Engine.prototype.tick;
  let receiver;
  t.mock.method(Engine.prototype, 'tick', function(events) {
    if (events.some(event => event.type === 'ige' && event.data.type === 'target' && event.data.data.targets[0] === 1)) receiver = this;
    const extra = [];
    if (this === receiver && this.frame === 0) extra.push({ frame: 0, type: 'ige', data: {
      type: 'interaction', data: { type: 'garbage', amt: 4, size: 1, iid: 1, gameid: 1, ackiid: 0 },
    } }, { frame: 0, type: 'ige', data: {
      type: 'interaction', data: { type: 'garbage', amt: 2, size: 1, iid: 2, gameid: 1, ackiid: 0 },
    } });
    if (this === receiver && this.frame === 1) extra.push({ frame: 1, type: 'ige', data: {
      type: 'interaction_confirm', data: { type: 'garbage', iid: 1, gameid: 1, frame: 0 },
    } });
    return tick.call(this, [...events, ...extra]);
  });
  const proposals = [];
  let rerankCalls = 0;
  const resolutions = [];
  const handlers = createGuiInputMatchHandlers({ now: () => 0, runtime: {
    propose: async payload => { proposals.push(payload); return { moves: [spawnMove(payload.state)] }; },
    rerankF14: async () => { rerankCalls++; throw new Error('unexpected non-champion rerank'); },
    resolveInput: async payload => {
      resolutions.push({ payload: structuredClone(payload), proposalCount: proposals.length });
      const result = resolveInputJob(payload);
      return firstNotFound && resolutions.length === 1 ? { status: 'not-found', boundary: result.boundary, attempts: [] } : result;
    }, closeSessions: async () => {},
  } });
  const { body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    ...config, rightParameters: { pps: 1, thinkTimeEnabled: true, thinkMs: 250 },
  } });
  let result;
  for (let frame = 1; frame <= 70; frame++) {
    result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: started.sessionId, frame } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    if (frame === 1) {
      assert.deepEqual(result.body.bots[1].garbage, { pending: 6, packets: [{ amount: 4, ready: false }, { amount: 2, ready: false }] });
    }
    await flush();
    if (result.body.bots[1].stats.turns > 0) break;
  }
  // The next piece may already be resolving on its own fresh proposal.
  assert.equal(resolutions.filter(resolution => resolution.proposalCount === 1).length, firstNotFound ? 2 : 1);
  assert.equal(resolutions[0].payload.request.decision.incoming.dueThisLockRows, 0);
  if (firstNotFound) {
    assert.equal(resolutions[1].payload.request.decision.incoming.dueThisLockRows, 4);
    assert.equal(resolutions[1].proposalCount, 1);
    assert.deepEqual(resolutions[0].payload.request.moves, resolutions[1].payload.request.moves);
  }
  assert.equal(rerankCalls, 0);
  assert.equal(proposals[0].thinkMs, 250);
  const stats = result.body.bots[1].inputExecution;
  // Only the negative forecast is discarded; the plan locks at its own
  // boundary although the 4-row packet matured on the way there.
  assert.equal(stats.publicStateMismatches, firstNotFound ? 1 : 0);
  assert.equal(stats.incomingStaleAdoptions, firstNotFound ? 0 : 1);
  assert.equal(stats.replans, firstNotFound ? 1 : 0);
  assert.equal(stats.inputPlanReuses, 0);
  assert.ok(stats.incomingChanges > 0);
  assert.equal(stats.incomingWaitSamples, 1);
  assert.ok(stats.incomingWaitFrames > 0);
  assert.equal(stats.plannedLocks, 1);
  assert.equal(stats.naturalLocks, 0);
  assert.equal(stats.resolutionOutcomes.preferred, 1);
  assert.equal(stats.resolutionOutcomes.notFound, firstNotFound ? 1 : 0);
  assert.equal(stats.pacedLocks, 1);
  assert.equal(stats.deadlineExceededLocks, firstNotFound ? 1 : 0);
  // The next piece has a different native input and must obtain fresh proposals.
  assert.equal(proposals.length, 2);
  await handlers.handle({ method: 'POST', path: '/api/input-match/close', body: { sessionId: started.sessionId } });
});

for (const mode of ['aligned', 'refused', 'late'])
test(mode === 'aligned' ? 'a paced plan with frames before its lock starts early enough to lock at the PPS deadline'
  : mode === 'refused' ? 'a paced plan keeps its deadline start when the earlier start does not lock the same way'
    : 'a paced plan stays ready while its earlier start is planned, and a reply after it was adopted changes nothing', async () => {
  const alignable = mode === 'aligned';
  // The planner's first plan for each piece is made 2 frames longer (the same
  // inputs, held back 2 frames), standing in for a soft drop. A plan given
  // back as `reuse` replays those inputs from the earlier boundary. In 'late'
  // that reply is held until the first plan has started.
  const resolutions = [];
  const held = [];
  const handlers = createGuiInputMatchHandlers({ now: () => 0, runtime: {
    propose: async payload => ({ moves: [spawnMove(payload.state)] }),
    resolveInput: async payload => {
      resolutions.push({ startFrame: payload.startFrame, reuse: payload.reuse !== null });
      const result = resolveInputJob(payload);
      if (payload.reuse !== null && mode === 'late') return new Promise(resolve => held.push(() => resolve(result)));
      if (payload.reuse !== null) return alignable ? result : { status: 'not-found', boundary: result.boundary, attempts: [] };
      if (result.status !== 'planned') return result;
      const shift = event => ({ ...event, frame: event.frame + 2 });
      return { ...result, plan: { ...result.plan, lockedAtFrame: result.plan.lockedAtFrame + 2,
        lock: { ...result.plan.lock, frame: result.plan.lock.frame + 2 }, events: result.plan.events.map(shift) } };
    }, closeSessions: async () => {},
  } });
  const { body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    ...config, rightParameters: { pps: 1 },
  } });
  let result;
  for (let frame = 1; frame <= 200; frame++) {
    result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: started.sessionId, frame } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    // Released one frame after each first plan's start (frames 60 and 122).
    if (frame === 61 || frame === 123) held.splice(0).forEach(release => release());
    await flush();
    if (result.body.bots[1].stats.turns >= 2) break;
  }
  // Only the third piece's request can still be held here.
  assert.ok(held.length <= 1);
  held.splice(0).forEach(release => release());
  await flush();
  const stats = result.body.bots[1].inputExecution;
  assert.equal(result.body.bots[1].stats.turns, 2);
  // PPS LIMIT 1: deadlines at frames 60 and 120 while every lock is on time.
  assert.deepEqual(resolutions.slice(0, 2), [{ startFrame: 60, reuse: false }, { startFrame: 58, reuse: true }]);
  assert.equal(stats.paceAlignAttempts, 2);
  assert.equal(stats.paceAlignedStarts, alignable ? 2 : 0);
  assert.equal(stats.pacedLocks, 2);
  assert.equal(stats.deadlineExceededLocks, alignable ? 0 : 2);
  assert.equal(result.body.bots[1].lastLock.frame, alignable ? 120 : 124);
  assert.equal(stats.plannedLocks, 2);
  assert.equal(stats.lateResponses, 0);
  await handlers.handle({ method: 'POST', path: '/api/input-match/close', body: { sessionId: started.sessionId } });
});

test('path budget waits retain natural play, suppress retries, replan after locks and export top-out', async () => {
  const closed = [];
  const handlers = createGuiInputMatchHandlers({ now: () => 0, runtime: {
    propose: async ({ state }) => ({ moves: [spawnMove(state)] }),
    resolveInput: async ({ request, movement, startFrame }) => {
      let future;
      try { future = forecastInputBoundary(request, movement, startFrame); }
      catch (error) {
        if (error.message === 'input forecast crosses a natural lock') return { status: 'stale' };
        throw error;
      }
      const result = resolveQualifiedInputSubmission(future.request, future.movement, { maxNodes: 1, maxTimeMs: 1000 });
      assert.equal(result.status, 'not-found');
      return { ...result, boundary: { decision: future.request.decision, movement: future.movement } };
    },
    closeSessions: async args => closed.push(args),
  } });
  const { body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    ...config, rightParameters: { pps: 1 },
  } });
  const step = frame => handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: started.sessionId, frame } });
  await step(1);
  await flush();
  assert.equal((await step(60)).status, 200, 'negative forecast must wait for its target frame');
  let result = await step(61);
  assert.equal(result.status, 200);
  assert.equal(result.body.bots[1].inputExecution.pathBudgetWaits, 1);
  assert.equal(result.body.bots[1].inputExecution.lastPathBudgetWait.attempts[0].reason, 'node-budget');
  const outcomes = result.body.bots[1].inputExecution.resolutionOutcomes.notFound;
  result = await step(121);
  await flush();
  assert.equal(result.body.bots[1].inputExecution.resolutionOutcomes.notFound, outcomes);
  assert.equal(closed.length, 1, 'budget wait must not close either bot');
  for (let frame = 241; frame <= 30001 && !result.body.outcome.complete; frame += 120) {
    result = await step(frame);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    await flush();
  }
  assert.equal(result.body.outcome.complete, true);
  assert.ok(result.body.bots[1].inputExecution.naturalLocks > 0);
  assert.ok(result.body.bots[1].inputExecution.pathBudgetWaits > 1);
  assert.equal(result.body.bots[1].inputExecution.plannedLocks, 0);
  const saved = await handlers.handle({ method: 'GET', path: '/api/input-match/round' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.status, 'ok');
});

test('a non-budget not-found stops at its checked boundary with side and reason, and cannot export', async () => {
  const closed = [];
  const handlers = createGuiInputMatchHandlers({ now: () => 0, runtime: {
    propose: async ({ state }) => ({ moves: [spawnMove(state)] }),
    resolveInput: async ({ request, movement, startFrame }) => {
      const future = forecastInputBoundary(request, movement, startFrame);
      const result = resolveQualifiedInputSubmission(future.request, future.movement, { maxNodes: 1, maxTimeMs: 1000 });
      assert.equal(result.status, 'not-found');
      return { ...result, attempts: [{ status: 'not-found', reason: 'search-exhausted' }], boundary: { decision: future.request.decision, movement: future.movement } };
    },
    closeSessions: async args => closed.push(args),
  } });
  const { body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    ...config, rightParameters: { pps: 1 },
  } });
  const step = frame => handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: started.sessionId, frame } });
  await step(1);
  await flush();
  assert.equal((await step(60)).status, 200, 'negative forecast must wait for its target frame');
  const failed = await step(61);
  assert.equal(failed.status, 409);
  assert.match(failed.body.error, /RIGHT cc2-s2-f14.*frame 60.*search-exhausted/);
  assert.equal(closed.length, 2, 'start cleanup plus failed session cleanup');
  assert.deepEqual(await step(61), failed, 'failure remains terminal');
  assert.equal((await handlers.handle({ method: 'GET', path: '/api/input-match/ttrm' })).status, 409);
});

test('simultaneous observed top-out exports a draw without inventing a winner', () => {
  const round = createInputExecutionRound({ seed: 42 });
  while (round.status === 'active' && round.frame < 40) round.tick({ left: tap(round.frame, 'hardDrop'), right: tap(round.frame, 'hardDrop') });
  const output = JSON.parse(buildExecutedInputTtrm(round).text);
  assert.ok(output.replay.rounds[0].every(player => player.alive === false && player.replay.results.gameoverreason === 'topout'));
  assert.ok(output.replay.leaderboard.every(player => player.wins === 0));
});

test('future public boundary predicts live idle movement exactly and stops before natural merge', () => {
  const round = createInputExecutionRound({ seed: 42 });
  const { decision, movement } = round.publicState('left');
  const request = { id: 's2-amount-only-decision-request/1', type: 'cc2-s2-f14', sessionKey: 'test',
    engine: { botType: 'cc2-s2-f14', engineId: 'test' }, decision, moves: [move] };
  const future = forecastInputBoundary(request, movement, 60);
  assert.throws(() => forecastInputBoundary(request, { ...movement, frame: 1e15 }, 1e15), /forecast frame/);
  while (round.frame < 60) round.tick();
  assert.equal(canonicalize({ decision: future.request.decision, movement: future.movement }), canonicalize(round.publicState('left')));
  round.tick({ left: [tap(60, 'softDrop')[0]] });
  const grounded = round.publicState('left');
  assert.throws(() => forecastInputBoundary({ ...request, decision: grounded.decision }, grounded.movement, 120), /natural lock/);
});

test('pending CC2 does not block human input or ticks; reset rejects an old session mutation', async () => {
  let release;
  const closed = [];
  const handlers = createGuiInputMatchHandlers({ runtime: {
    propose: () => new Promise(resolve => { release = resolve; }), resolveInput: resolveInputJob,
    closeSessions: async args => closed.push(args),
  } });
  const start = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: config });
  assert.equal(start.status, 200);
  const sessionId = start.body.sessionId;
  const step = async (frame, inputs = []) => handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId, frame, inputs } });
  assert.equal((await step(1)).status, 200);
  const locked = await step(2, tap(1, 'hardDrop'));
  assert.equal(locked.body.bots[0].stats.turns, 1);
  assert.equal((await step(60)).body.clock.logicalFrame, 60);
  let idle;
  for (let frame = 180; frame <= 1500; frame += 120) {
    idle = await step(frame);
    assert.equal(idle.status, 200);
    if (idle.body.bots[1].stats.turns > 0) break;
  }
  assert.ok(idle.body.bots[1].inputExecution.naturalLocks > 0);
  assert.equal(idle.body.bots[1].inputExecution.plannedLocks, 0);
  assert.equal((await handlers.handle({ method: 'GET', path: '/api/input-match/ttrm' })).status, 409);
  const next = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: config });
  release({ suggestion: { moves: [move] } });
  await flush();
  assert.equal((await step(61)).status, 409);
  assert.notEqual(next.body.sessionId, sessionId);
  assert.ok(closed.some(call => call.sessionKeys.includes(`${sessionId}/right`)));
});

test('actual consumed P1 inputs export through GUI writer and replay import, incomplete and stale input fail', async () => {
  const handlers = createGuiInputMatchHandlers({ runtime: {
    propose: () => new Promise(() => {}), closeSessions: async () => {}, resolveInput: resolveInputJob,
  } });
  const { body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: config });
  let view = started;
  for (let frame = 0; frame < 40 && !view.outcome.complete; frame++) {
    const response = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: {
      sessionId: started.sessionId, frame: frame + 1, inputs: tap(frame, 'hardDrop'),
    } });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    view = response.body;
  }
  assert.equal(view.outcome.complete, true);
  const saved = await handlers.handle({ method: 'GET', path: '/api/input-match/round' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.status, 'ok');
  assert.ok(saved.body.executedTtrm.text.includes('keydown'));
  const imported = importedRound(saved);
  assert.equal(imported.players[0].verification.matched, true);
  assert.equal(imported.players[0].locks.length, view.bots[0].stats.turns);
});

// The 1P rules (STALL PENALTY, handicap, turn match) judge You (1P) only; a
// bot-only round with them left ON must still start, with all three off.
test('a bot-only input round starts with the 1P rules left on and applies none of them', async () => {
  const handlers = createGuiInputMatchHandlers({ runtime: {
    propose: () => new Promise(() => {}), closeSessions: async () => {}, resolveInput: resolveInputJob,
  } });
  for (const penalty of ['penalty-line', 'forced-lock']) {
    const started = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
      ...config, left: 'cc2-raw', right: 'cc2-chouhy',
      stallLock: { enabled: true, pps: 2, penalty },
      handicap: { enabled: true }, turnMatch: { enabled: true, order: 'simultaneous' },
    } });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.equal(started.body.humanSide, null);
    assert.notEqual(started.body.stallPenalty?.enabled, true);
    const stepped = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: {
      sessionId: started.body.sessionId, frame: 90, inputs: [],
    } });
    assert.equal(stepped.status, 200, JSON.stringify(stepped.body));
    assert.equal(stepped.body.stallPenalty?.rows ?? 0, 0);
    assert.ok(stepped.body.bots.every((bot) => bot.board.every((row) => row.every((cell) => cell === null))));
  }
});

test('input STALL penalty lines survive locks and one line is forgiven after five ordinary locks', async () => {
  const handlers = createGuiInputMatchHandlers({ runtime: {
    propose: () => new Promise(() => {}), closeSessions: async () => {}, resolveInput: resolveInputJob,
  } });
  const { body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    ...config, stallLock: { enabled: true, pps: 2, penalty: 'penalty-line' },
  } });
  const beforeDeadline = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: {
    sessionId: started.sessionId, frame: 29, inputs: [],
  } });
  assert.equal(beforeDeadline.status, 200, JSON.stringify(beforeDeadline.body));
  assert.equal(beforeDeadline.body.stallPenalty.rows, 0);
  const penalty = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: {
    sessionId: started.sessionId, frame: 30, inputs: [],
  } });
  assert.equal(penalty.status, 200, JSON.stringify(penalty.body));
  assert.equal(penalty.body.stallPenalty.rows, 1);
  assert.equal(penalty.body.stallPenalty.dueFrame, 60);
  assert.equal(penalty.body.bots[0].board[0].join(''), 'PPPPPPPPPP');
  let view = penalty.body;
  for (let frame = 30; frame < 35; frame++) {
    const stepped = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: {
      sessionId: started.sessionId, frame: frame + 1, inputs: tap(frame, 'hardDrop'),
    } });
    assert.equal(stepped.status, 200, JSON.stringify(stepped.body));
    view = stepped.body;
  }
  assert.equal(view.bots[0].stats.turns, 5);
  assert.equal(view.stallPenalty.rows, 0);
  assert.ok(view.bots[0].board[0].some(cell => cell === null));
});

for (const [rows, survives] of [[5, true], [6, false]]) {
  test(`input STALL forgiveness precedes blockout: ${rows} penalty rows ${survives ? 'survive' : 'still top out'}`, async () => {
    const handlers = createGuiInputMatchHandlers({ runtime: {
      propose: () => new Promise(() => {}), closeSessions: async () => {},
    } });
    const { body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
      ...config, seed: 1, stallLock: { enabled: true, pps: 20, penalty: 'penalty-line' },
    } });
    const step = (frame, inputs = []) => handlers.handle({ method: 'POST', path: '/api/input-match/step',
      body: { sessionId: started.sessionId, frame, inputs } });
    const raised = await step(rows * 3);
    assert.equal(raised.status, 200);
    assert.equal(raised.body.stallPenalty.rows, rows);
    let result;
    for (let lock = 0; lock < 10; lock++) {
      const frame = rows * 3 + lock;
      result = await step(frame + 1, tap(frame, 'hardDrop'));
      assert.equal(result.status, 200, JSON.stringify(result.body));
      if (lock < 9) assert.equal(result.body.outcome.complete, false);
    }
    const view = result.body;
    assert.equal(view.bots[0].stats.turns, 10);
    assert.equal(view.stallPenalty.rows, rows - 2);
    assert.equal(view.bots[0].board.filter(row => row.every(cell => cell === 'P')).length, rows - 2);
    assert.equal(view.outcome.complete, !survives);
    assert.equal(view.bots[0].toppedOut, !survives);
    assert.equal(view.status, survives ? 'active' : 'complete');
    assert.equal(view.bots[0].stats.attack, 0, 'forgiveness is not a line clear or attack');
    if (survives) {
      const continued = await step(rows * 3 + 11);
      assert.equal(continued.status, 200);
      assert.equal(continued.body.status, 'active');
    } else {
      assert.equal(view.outcome.winnerBotId, 'right');
      assert.equal(view.outcome.reason, 'top-out');
      const saved = await handlers.handle({ method: 'GET', path: '/api/input-match/round' });
      assert.equal(saved.status, 200);
      assert.equal(saved.body.result.winnerId, 'right');
    }
    const ttrm = await handlers.handle({ method: 'GET', path: '/api/input-match/ttrm' });
    assert.equal(ttrm.status, 409, 'external STALL changes remain ineligible for input-only replay');
  });
}

test('input STALL counts every lock when five hard drops share one tick', async () => {
  const handlers = createGuiInputMatchHandlers({ runtime: {
    propose: () => new Promise(() => {}), closeSessions: async () => {},
  } });
  const { body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    ...config, stallLock: { enabled: true, pps: 2, penalty: 'penalty-line' },
  } });
  const step = (frame, inputs = []) => handlers.handle({ method: 'POST', path: '/api/input-match/step',
    body: { sessionId: started.sessionId, frame, inputs } });
  await step(30);
  const inputs = Array.from({ length: 5 }, (_, index) => tap(30, 'hardDrop').map(event =>
    ({ ...event, data: { ...event.data, subframe: index / 5 } }))).flat();
  const result = await step(31, inputs);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.bots[0].stats.turns, 5);
  assert.equal(result.body.stallPenalty.rows, 0);
});

test('input forced-lock penalty returns the current piece to spawn and locks it', async () => {
  const handlers = createGuiInputMatchHandlers({ runtime: {
    propose: () => new Promise(() => {}), closeSessions: async () => {}, resolveInput: resolveInputJob,
  } });
  const { body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    ...config, stallLock: { enabled: true, pps: 2, penalty: 'forced-lock' },
  } });
  const penalty = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: {
    sessionId: started.sessionId, frame: 30, inputs: [],
  } });
  assert.equal(penalty.status, 200, JSON.stringify(penalty.body));
  const stepped = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: {
    sessionId: started.sessionId, frame: 31, inputs: [],
  } });
  assert.equal(stepped.status, 200, JSON.stringify(stepped.body));
  assert.equal(stepped.body.bots[0].stats.turns, 1);
  assert.equal(stepped.body.bots[0].lastLock.rotation, 0);
  assert.equal(stepped.body.bots[0].lastLock.x,
    started.bots[0].current === 'O' ? 4 : 3);
});

test('input STALL top-out keeps the penalty board for scoring but refuses .ttrm export', async () => {
  const closed = [];
  const handlers = createGuiInputMatchHandlers({ runtime: {
    propose: () => new Promise(() => {}), closeSessions: async args => closed.push(args), resolveInput: resolveInputJob,
  } });
  const { body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    ...config, stallLock: { enabled: true, pps: 20, penalty: 'penalty-line' },
  } });
  let result = { body: started };
  for (let target = 4; target <= 80 && !result.body.outcome.complete; target += 4) {
    result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: {
      sessionId: started.sessionId, frame: target, inputs: [],
    } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
  }
  assert.equal(result.body.outcome.complete, true);
  assert.equal(result.body.outcome.winnerBotId, 'right');
  assert.equal(result.body.stallPenalty.rows, 20);
  assert.equal(result.body.bots[0].toppedOut, true,
    'Engine confirms top-out when the raised active piece exhausts the full board buffer');
  assert.equal(result.body.bots[0].board.slice(0, 20).every(row => row.join('') === 'PPPPPPPPPP'), true);
  const round = await handlers.handle({ method: 'GET', path: '/api/input-match/round' });
  assert.equal(round.status, 200, JSON.stringify(round.body));
  assert.equal(round.body.replayDisabled, 'stall-penalty');
  const ttrm = await handlers.handle({ method: 'GET', path: '/api/input-match/ttrm' });
  assert.equal(ttrm.status, 409);
  assert.match(ttrm.body.error, /STALL PENALTY.*\.ttrm/);
  assert.ok(closed.length >= 2);
});

/* The 1P handicap in the natural-gravity path. The load-bearing claim is that
   the terrain does not weaken the referee: the canonical lock conformance
   comparison stays enabled, so every hard drop on top of the stack is still
   checked against the S2 Simulator's own transition. A complete row would break
   exactly that, which is why the generator refuses to produce one. */
test('input 1P handicap stacks only the human board and keeps lock conformance', async () => {
  const handlers = createGuiInputMatchHandlers({ runtime: {
    propose: () => new Promise(() => {}), closeSessions: async () => {}, resolveInput: resolveInputJob,
  } });
  const seed = 4242;
  const started = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    ...config, seed, handicap: { enabled: true },
  } });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const [left, right] = started.body.bots;
  const stacked = board => board.flat().filter(cell => cell === 'G').length;
  assert.equal(stacked(left.board), 28);
  assert.equal(right.board.flat().filter(cell => cell !== null).length, 0);
  assert.equal(left.board.filter(row => row.every(cell => cell !== null)).length, 0);
  assert.equal(started.body.handicap.id, 's2-gui-1p-handicap-garbage/1');
  assert.equal(started.body.handicap.seed, seed);
  assert.deepEqual([...started.body.handicap.columnHeights], [...handicapColumnHeights(seed)]);
  const heights = board => Array.from({ length: 10 }, (_, x) =>
    board.reduce((total, row) => total + (row[x] === 'G' ? 1 : 0), 0));
  assert.deepEqual(heights(left.board), [...handicapColumnHeights(seed)]);
  // Row 0 of a referee board is the floor: the terrain rests on it, and stays
  // inside the declared height cap rather than floating in the spawn area.
  assert.ok(left.board[0].includes('G'), 'the stack starts on the floor');
  assert.ok(left.board.slice(6).every(row => row.every(cell => cell === null)),
    'the stack stays within the declared height cap');

  // Real hard drops onto the terrain. A conformance failure would surface as a
  // session failure rather than as a quiet difference.
  let result = { body: started.body };
  for (let frame = 1; frame <= 24 && !result.body.outcome.complete; frame += 2) {
    result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: {
      sessionId: started.body.sessionId, frame, inputs: frame % 4 === 1 ? tap(frame - 1, 'hardDrop') : [],
    } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
  }
  assert.ok(result.body.bots[0].stats.turns >= 3, 'the human side kept locking on the terrain');
  assert.equal(stacked(result.body.bots[0].board) > 0, true, 'the terrain is still the board being played');
  assert.equal(result.body.handicap.replayDisabled, true);
});

test('input rounds without the handicap keep an empty board and the .ttrm export', async () => {
  const handlers = createGuiInputMatchHandlers({ runtime: {
    propose: () => new Promise(() => {}), closeSessions: async () => {}, resolveInput: resolveInputJob,
  } });
  const off = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    ...config, handicap: { enabled: false },
  } });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal(off.body.bots.every(bot => bot.board.flat().every(cell => cell === null)), true);
  assert.equal(off.body.handicap.enabled, false);
  assert.equal(off.body.handicap.replayDisabled, false);
  // No 1P side is nothing to handicap, and must not block the round.
  const botsOnly = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    ...config, left: 'cc2-s2-f14', handicap: { enabled: true },
  } });
  assert.equal(botsOnly.status, 200, JSON.stringify(botsOnly.body));
  assert.equal(botsOnly.body.handicap.enabled, false);
  assert.equal(botsOnly.body.bots.every(bot => bot.board.flat().every(cell => cell === null)), true);
  for (const handicap of [{ enabled: 'yes' }, [], 28]) {
    const rejected = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
      ...config, handicap,
    } });
    assert.equal(rejected.status, 409, JSON.stringify(rejected.body));
  }
});

test('a completed handicap round stays scorable but is refused as .ttrm', async () => {
  const handlers = createGuiInputMatchHandlers({ runtime: {
    propose: () => new Promise(() => {}), closeSessions: async () => {}, resolveInput: resolveInputJob,
  } });
  const started = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    ...config, seed: 77, handicap: { enabled: true },
  } });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  let result = { body: started.body };
  for (let frame = 1; frame <= 30001 && !result.body.outcome.complete; frame += 120) {
    result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: {
      sessionId: started.body.sessionId, frame, inputs: [],
    } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
  }
  assert.equal(result.body.outcome.complete, true, 'the round still ends on an observed top-out');
  const round = await handlers.handle({ method: 'GET', path: '/api/input-match/round' });
  assert.equal(round.status, 200, JSON.stringify(round.body));
  assert.equal(round.body.replayDisabled, 'handicap-garbage');
  assert.equal(round.body.handicap.seed, 77);
  assert.equal(round.body.result.winnerId, 'right');
  const ttrm = await handlers.handle({ method: 'GET', path: '/api/input-match/ttrm' });
  assert.equal(ttrm.status, 409);
  assert.match(ttrm.body.error, /handicap.*\.ttrm/);
});

// Clear speculation came with Sold Slear 1.5: the current champion and the former-champion bots of 1.5 and 1.6 have it;
// Sold Slear 1.4 and the other bots keep the speculation they had. The runner option limits it to one side, and only
// those three bots have it there too.
for (const [label, left, right, side, expected] of [
  ['the current champion, not Sold Slear 1.4', 'cc2-s2-champion', 'cc2-s2-champion-spsa-v11', null, [true, false]],
  ['Sold Slear 1.5 as a former champion', 'cc2-s2-champion-spsa-v11', 'cc2-s2-champion-clear-speculation', null, [false, true]],
  ['Sold Slear 1.6 as a former champion', 'cc2-s2-champion-spsa-v11', 'cc2-s2-champion-pps-band-auto', null, [false, true]],
  ['both current-champion sides', 'cc2-s2-champion', 'cc2-s2-champion', null, [true, true]],
  ['the runner side only', 'cc2-s2-champion', 'cc2-s2-champion', 'right', [false, true]],
  ['no former champion even on the runner side', 'cc2-s2-champion', 'cc2-s2-champion-spsa-v11', 'right', [false, false]],
]) test(`clear speculation sides: ${label}`, async () => {
  const handlers = createGuiInputMatchHandlers({ now: () => 0, championClearSpeculationSide: side, runtime: {
    propose: () => assert.fail('the champion never asks a CC2 proposal process'),
    decideF14: async payload => fakeCoreDecision(payload.request, 0),
    rerankF14: async payload => fakeCoreDecision(payload.request, 1),
    resolveInput: async payload => resolveInputJob(payload),
    closeSessions: async () => {},
  } });
  const { body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: { left, right, seed: 42, maxTurns: null } });
  const result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: started.sessionId, frame: 1 } });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.bots.map(bot => bot.inputExecution.championClearSpeculations === 0), expected);
  assert.deepEqual(result.body.bots.map(bot => bot.inputExecution.championClearSpeculationHits === 0), expected);
});

test('clear speculation runner side must be left, right or null', () => {
  for (const side of ['both', 'Left', 1]) assert.throws(() => createGuiInputMatchHandlers({ runtime: {}, championClearSpeculationSide: side }), /invalid championClearSpeculationSide/);
});

// Fresh-incoming diagnostic opt-in: off keeps
// a planned move across the 4-row packet's maturity and a later 2-row packet; on drops that plan while enough frames
// remain and decides the piece again on the current rows, at most maxPerPiece times; a lead longer than the wait
// never drops it.
// `freshIncomingSides` limits the option
// to the listed sides; a side outside the list behaves as off.
// Product setting FRESH INCOMING: the side's
// `freshIncomingEnabled` gives the same re-decisions as the runner option with leadFrames 8 and maxPerPiece 8.
for (const [label, option, freshIncomingSides = null, bySetting = false, rightType = 'cc2-s2-champion', lockTimeDueSides = null] of [['off', null],
  ['off for a former champion', null, null, false, 'cc2-s2-champion-spsa-v10'],
  ['off for Sold Slear 1.4, the former champion that keeps the lock-time due', null, null, false, 'cc2-s2-champion-spsa-v11'],
  ['off for Sold Slear 1.5, the former champion that keeps the lock-time due and the clear speculation', null, null, false, 'cc2-s2-champion-clear-speculation'],
  ['off for Sold Slear 1.6, the former champion that has every setting but REAL SPAWN', null, null, false, 'cc2-s2-champion-pps-band-auto'],
  ['off with the lock-time due limited to the left side', null, null, false, 'cc2-s2-champion', ['left']], ['on', { leadFrames: 8, maxPerPiece: 8 }],
  ['on by the product setting', { leadFrames: 8, maxPerPiece: 8 }, null, true],
  ['on with a lead longer than the wait', { leadFrames: 1000, maxPerPiece: 8 }], ['on capped at one re-decision', { leadFrames: 8, maxPerPiece: 1 }],
  ['on for the right side only', { leadFrames: 8, maxPerPiece: 8 }, ['right']], ['on for the left side only', { leadFrames: 8, maxPerPiece: 8 }, ['left']]])
test(`fresh incoming ${label}: champion plan across an incoming maturity`, async t => {
  // What the right-side champion gets.
  const freshIncoming = freshIncomingSides !== null && !freshIncomingSides.includes('right') ? null : option;
  const tick = Engine.prototype.tick;
  let receiver;
  t.mock.method(Engine.prototype, 'tick', function(events) {
    if (events.some(event => event.type === 'ige' && event.data.type === 'target' && event.data.data.targets[0] === 1)) receiver = this;
    const extra = [];
    if (this === receiver && this.frame === 0) extra.push({ frame: 0, type: 'ige', data: {
      type: 'interaction', data: { type: 'garbage', amt: 4, size: 1, iid: 1, gameid: 1, ackiid: 0 },
    } });
    if (this === receiver && this.frame === 0) extra.push({ frame: 0, type: 'ige', data: {
      type: 'interaction_confirm', data: { type: 'garbage', iid: 1, gameid: 1, frame: 0 },
    } });
    if (this === receiver && this.frame === 30) extra.push({ frame: 30, type: 'ige', data: {
      type: 'interaction', data: { type: 'garbage', amt: 2, size: 1, iid: 2, gameid: 1, ackiid: 0 },
    } });
    return tick.call(this, [...events, ...extra]);
  });
  const decisions = [];
  const reranks = [];
  const resolutions = [];
  const handlers = createGuiInputMatchHandlers({ now: () => 0, freshIncoming: bySetting ? null : option, freshIncomingSides, lockTimeDueSides, runtime: {
    propose: () => assert.fail('the champion never asks a CC2 proposal process'),
    decideF14: async payload => { decisions.push(structuredClone(payload)); return fakeCoreDecision(payload.request, 0); },
    rerankF14: async payload => { reranks.push(payload); return fakeCoreDecision(payload.request, 1); },
    resolveInput: async payload => { resolutions.push(structuredClone(payload)); return resolveInputJob(payload); },
    closeSessions: async () => {},
  } });
  const { body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    // PPS BAND AUTO (the default of Sold Slear 1.6 and the current champion) is off: this is about the side without it.
    left: 'human', right: rightType, seed: 42, maxTurns: null, rightParameters: { pps: 1, ...(['cc2-s2-champion', 'cc2-s2-champion-pps-band-auto'].includes(rightType) ? { ppsBandAutoEnabled: false } : {}), ...(bySetting ? { freshIncomingEnabled: true } : {}) },
  } });
  let view;
  for (let frame = 1; frame <= 90; frame++) {
    const result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: started.sessionId, frame } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    view = result.body;
    for (let i = 0; i < 3; i++) await flush();
    if (view.bots[1].stats.turns > 0) break;
  }
  const stats = view.bots[1].inputExecution;
  assert.equal(stats.plannedLocks, 1);
  assert.equal(stats.ppsBandAuto, undefined);
  const first = resolutions.filter(payload => payload.request.decision.lockTime.piecesPlaced === 0);
  assert.equal(first[0].request.decision.incoming.dueThisLockRows, 0);
  // The first decision is made at frame 1, while the 4 rows of frame 0 still serve their garbage delay. Off, the
  // current champion's request counts them as due at the lock of the PPS deadline (frame 60); the plan's public
  // boundary keeps the amounts of its frame. On, and for a former champion, it decides on the amounts of its frame.
  assert.equal(decisions[0].request.selector.time.piecesPlaced, 0);
  const lockTimeDue = freshIncoming === null && ['cc2-s2-champion', 'cc2-s2-champion-pps-band-auto', 'cc2-s2-champion-clear-speculation', 'cc2-s2-champion-spsa-v11'].includes(rightType) && (lockTimeDueSides?.includes('right') ?? true);
  assert.equal(stats.lockTimeDueDecisions, lockTimeDue ? 1 : undefined);
  assert.equal(stats.championClearSpeculations, ['cc2-s2-champion', 'cc2-s2-champion-pps-band-auto', 'cc2-s2-champion-clear-speculation'].includes(rightType) ? 0 : undefined);
  assert.deepEqual(decisions[0].request.selector.incoming, lockTimeDue
    ? { pendingRows: 4, dueThisLockRows: 4 } : { pendingRows: 4, dueThisLockRows: 0 });
  if (freshIncoming?.leadFrames === 8 && freshIncoming.maxPerPiece === 8) {
    assert.equal(stats.incomingRedecisions, 2);
    assert.equal(stats.incomingStaleAdoptions, 0);
    assert.equal(stats.incomingStaleDueAdoptions, 0);
    assert.ok(reranks.some(payload => payload.request.selector.incoming.dueThisLockRows === 4));
    assert.deepEqual(first.at(-1).request.decision.incoming, { pendingRows: 6, dueThisLockRows: 4 });
  } else if (freshIncoming?.maxPerPiece === 1) {
    assert.equal(stats.incomingRedecisions, 1);
    assert.equal(stats.incomingStaleAdoptions, 1);
    assert.equal(stats.incomingStaleDueAdoptions, 0);
    assert.deepEqual(first.at(-1).request.decision.incoming, { pendingRows: 4, dueThisLockRows: 4 });
  } else {
    assert.equal(stats.incomingStaleAdoptions, 1);
    assert.equal(reranks.length, 0);
    if (freshIncoming === null) assert.equal(Object.hasOwn(stats, 'incomingRedecisions'), false);
    else { assert.equal(stats.incomingRedecisions, 0); assert.equal(stats.incomingStaleDueAdoptions, 1); }
  }
  await handlers.handle({ method: 'POST', path: '/api/input-match/close', body: { sessionId: started.sessionId } });
});

test('fresh incoming rejects a malformed option', () => {
  for (const freshIncoming of [{}, { leadFrames: 0, maxPerPiece: 1 }, { leadFrames: 8, maxPerPiece: 1.5 }]) {
    assert.throws(() => createGuiInputMatchHandlers({ runtime: {}, freshIncoming }), /invalid freshIncoming/);
  }
  const freshIncoming = { leadFrames: 8, maxPerPiece: 8 };
  for (const freshIncomingSides of [[], ['left', 'left'], ['middle'], 'left']) {
    assert.throws(() => createGuiInputMatchHandlers({ runtime: {}, freshIncoming, freshIncomingSides }), /invalid freshIncomingSides/);
  }
  assert.throws(() => createGuiInputMatchHandlers({ runtime: {}, freshIncomingSides: ['left'] }), /invalid freshIncomingSides/);
});

// CRISIS PACE (`crisisPaceEnabled`): at PPS LIMIT 1 a calm board banks 6 frames a lock (one tenth of the interval)
// until one interval is banked, and a crisis board spends the bank to lock early, never closer than a quarter interval
// to the previous lock. Here the right champion receives `rows` garbage rows at frame 0; they rise at its first lock.
for (const [label, crisisPaceEnabled, rows] of [['off', false, 0], ['on, calm', true, 0], ['on, crisis after rising rows', true, 14]])
test(`crisis pace ${label}: the frames the champion locks at`, async t => {
  const tick = Engine.prototype.tick;
  let receiver;
  t.mock.method(Engine.prototype, 'tick', function(events) {
    if (events.some(event => event.type === 'ige' && event.data.type === 'target' && event.data.data.targets[0] === 1)) receiver = this;
    const extra = rows > 0 && this === receiver && this.frame === 0 ? [
      { frame: 0, type: 'ige', data: { type: 'interaction', data: { type: 'garbage', amt: rows, size: 1, iid: 1, gameid: 1, ackiid: 0 } } },
      { frame: 0, type: 'ige', data: { type: 'interaction_confirm', data: { type: 'garbage', iid: 1, gameid: 1, frame: 0 } } },
    ] : [];
    return tick.call(this, [...events, ...extra]);
  });
  const handlers = createGuiInputMatchHandlers({ now: () => 0, runtime: {
    propose: () => assert.fail('the champion never asks a CC2 proposal process'),
    decideF14: async payload => fakeCoreDecision(payload.request, 0),
    resolveInput: async payload => resolveInputJob(payload),
    closeSessions: async () => {},
  } });
  const { body: started } = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: {
    left: 'human', right: 'cc2-s2-champion', seed: 42, maxTurns: null,
    rightParameters: { pps: 1, ...(crisisPaceEnabled ? { crisisPaceEnabled } : {}) },
  } });
  const locks = [];
  let view;
  for (let frame = 1; frame <= 260 && locks.length < 3; frame++) {
    const result = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId: started.sessionId, frame } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    view = result.body;
    for (let i = 0; i < 3; i++) await flush();
    if (view.bots[1].stats.turns > locks.length) locks.push(view.bots[1].lastLock.frame);
  }
  const stats = view.bots[1].inputExecution;
  // Off: every PPS deadline. Calm: 6 frames banked at each lock. Crisis: the 14 rows rise at the first lock, so the
  // second piece spends the 6 banked frames and the third, with an empty bank, keeps its deadline.
  assert.deepEqual(locks, !crisisPaceEnabled ? [60, 120, 180] : rows === 0 ? [66, 132, 198] : [66, 120, 180]);
  assert.deepEqual(stats.crisisPace, !crisisPaceEnabled ? undefined : rows === 0
    ? { earlyLocks: 0, earlyFrames: 0, savedFrames: 18 } : { earlyLocks: 1, earlyFrames: 6, savedFrames: 6 });
  // A lock at the frame crisis pace aimed at is not late.
  assert.equal(stats.deadlineExceededLocks, 0);
  assert.equal(stats.pacedLocks, 3);
  // Nor is it early, where that frame lies before the nominal deadline.
  assert.equal(stats.earlyLocks, 0);
  await handlers.handle({ method: 'POST', path: '/api/input-match/close', body: { sessionId: started.sessionId } });
});

// NO GRAVITY (`naturalGravity: false` in the start body): no piece of either side falls or locks by itself.
const noGravity = { naturalGravity: false };
/** One frame a step, each worker answer taken before the next; `inputs(frame)` are the player's keys. */
async function playFrames(handlers, body, frames, { inputs = () => [], until = () => false } = {}) {
  const start = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: { ...config, ...body } });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  let view = start.body;
  const locks = [];
  for (let frame = 0; frame < frames && !view.outcome.complete && !until(view); frame++) {
    const step = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: {
      sessionId: start.body.sessionId, frame: frame + 1, inputs: inputs(frame) } });
    assert.equal(step.status, 200, JSON.stringify(step.body));
    view = step.body;
    if (view.bots[1].stats.turns > locks.length) locks.push(view.bots[1].lastLock.frame);
    for (let i = 0; i < 3; i++) await flush();
  }
  return { view, locks, sessionId: start.body.sessionId };
}

test('NO GRAVITY reaches the round: a piece left alone stays, and the record exists only while it applies', async () => {
  const handlers = createGuiInputMatchHandlers({ now: () => 0, runtime: {
    propose: async () => new Promise(() => {}), resolveInput: () => assert.fail('no proposal is pending'), closeSessions: async () => {} } });
  const still = await playFrames(handlers, noGravity, 1500);
  assert.equal(still.view.config.naturalGravity, false);
  assert.deepEqual(still.view.bots.map(bot => bot.stats.turns), [0, 0]);
  assert.deepEqual(still.view.turnMatch.enabled, false);
  assert.equal(still.view.pacing.authority, 'realtime-input');
  const falling = await playFrames(handlers, {}, 1500);
  assert.equal(Object.hasOwn(falling.view.config, 'naturalGravity'), false);
  assert.ok(falling.view.bots.every(bot => bot.stats.turns >= 1), 'the default round still locks by itself');
  // Sending the default, and a turn match (without gravity anyway), leave the record as it is without the setting.
  for (const [extra, same] of [[{ naturalGravity: true }, {}], [{ ...noGravity, turnMatch: { enabled: true, order: 'bot-first' } }, { turnMatch: { enabled: true, order: 'bot-first' } }]]) {
    assert.deepEqual((await playFrames(handlers, extra, 0)).view.config, (await playFrames(handlers, same, 0)).view.config);
  }
  const invalid = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: { ...config, naturalGravity: 'off' } });
  for (const value of [null, 0]) {
    const refused = await handlers.handle({ method: 'POST', path: '/api/input-match/start', body: { ...config, naturalGravity: value } });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /NO GRAVITY/);
  }
  assert.equal(invalid.status, 409);
  assert.match(invalid.body.error, /NO GRAVITY/);
});

// Columns 3-6 are so high that a piece comes out on the stack; the bot of `leftSidePlayer` places at the open left side.
const spawnStack = height => Array.from({ length: height * 4 }, (_, index) => [3 + index % 4, Math.floor(index / 4)]);
const leftSidePlayer = cells => createGuiInputMatchHandlers({ now: () => 0, initialGarbageById: { right: cells }, runtime: {
    propose: async ({ state }) => {
      const symbol = state.queue[0];
      const piece = new Tetromino({ symbol: symbol.toLowerCase(), initialRotation: 0, boardHeight: 20, boardWidth: 10 });
      piece.x = 0;
      piece.y = 10;
      piece.y -= Math.min(...piece.absoluteBlocks.map(([, y]) => y));
      while (piece.absoluteBlocks.some(([x, y]) => state.board[y]?.[x] != null)) piece.y++;
      return { moves: [canonicalPlacementToGuiMove({ piece: symbol, rotation: 'spawn', x: 0,
        y: piece.y - (symbol === 'I' ? 3 : symbol === 'O' ? 1 : 2), usedHold: false,
        rotationEvidence: { lastInputWasRotation: false, kickIndex: null, kickId: null, kickOffset: null } })] };
    },
    resolveInput: async payload => resolveInputJob(payload), closeSessions: async () => {} } });

test('NO GRAVITY: a paced bot locks on its deadlines on a stack where gravity locks it earlier', async () => {
  const play = body => playFrames(leftSidePlayer(spawnStack(19)),
  // 0.2 PPS: 300 frames a piece, more than the 120 that one forecast reaches.
  { ...body, rightParameters: { pps: 0.2 } }, 700, { until: view => view.bots[1].stats.turns >= 2 });
  const still = await play(noGravity);
  assert.deepEqual(still.locks, [300, 600]);
  const stats = still.view.bots[1].inputExecution;
  assert.deepEqual([stats.plannedLocks, stats.naturalLocks, stats.pacedLocks, stats.deadlineExceededLocks], [2, 0, 2, 0]);
  const falling = await play({});
  assert.ok(falling.locks[0] < 300, `gravity locks the same piece early, at frame ${falling.locks[0]}`);
});

test('a lock before the PPS deadline is counted, whether keys or gravity made it, and one at the deadline or without a pace is not', async () => {
  const play = async (handlers, rightParameters, turns) => {
    const { locks, view } = await playFrames(handlers, { rightParameters }, 400, { until: ({ bots }) => bots[1].stats.turns >= turns });
    const { plannedLocks, naturalLocks, pacedLocks, deadlineExceededLocks, earlyLocks } = view.bots[1].inputExecution;
    return { locks, counted: { plannedLocks, naturalLocks, pacedLocks, deadlineExceededLocks, earlyLocks } };
  };
  const high = await play(leftSidePlayer(spawnStack(20)), { pps: 1 }, 1);
  assert.ok(high.locks[0] < 60, `frame ${high.locks[0]}`);
  assert.deepEqual(high.counted, { plannedLocks: 1, naturalLocks: 0, pacedLocks: 1, deadlineExceededLocks: 0, earlyLocks: 1 });
  const ordinary = await play(leftSidePlayer([]), { pps: 1 }, 3);
  assert.deepEqual(ordinary.locks, [60, 120, 180]);
  assert.deepEqual(ordinary.counted, { plannedLocks: 3, naturalLocks: 0, pacedLocks: 3, deadlineExceededLocks: 0, earlyLocks: 0 });
  const unpaced = await play(leftSidePlayer(spawnStack(20)), { ppsEnabled: false }, 1);
  assert.deepEqual(unpaced.counted, { plannedLocks: 1, naturalLocks: 0, pacedLocks: 0, deadlineExceededLocks: 0, earlyLocks: 0 });
  // Without an answer gravity locks the piece.
  const idle = await play(createGuiInputMatchHandlers({ now: () => 0, initialGarbageById: { right: spawnStack(20) }, runtime: {
    propose: () => new Promise(() => {}), resolveInput: () => assert.fail('no proposal'), closeSessions: async () => {} } }), { pps: 1 }, 1);
  assert.deepEqual(idle.counted, { plannedLocks: 0, naturalLocks: 1, pacedLocks: 1, deadlineExceededLocks: 0, earlyLocks: 1 });
});

// What leaves a bot without input: CC2's searched empty answer, a path search that ran out of its budget, and the F14
// core's empty answer, here decided on the rows that are due only by the deadline.
const noInput = {
  'a searched empty answer': { runtime: { propose: async () => { throw searchedEmpty(); }, resolveInput: () => assert.fail('nothing to resolve') } },
  'a path budget that ran out': { runtime: { propose: async ({ state }) => ({ moves: [spawnMove(state)] }),
    resolveInput: async payload => ({ status: 'not-found', boundary: resolveInputJob(payload).boundary, attempts: [{ status: 'not-found', reason: 'node-budget' }] }) } },
  'an empty answer of the champion': { right: 'cc2-s2-champion', runtime: { propose: () => assert.fail('the champion never asks a CC2 proposal process'),
    resolveInput: () => assert.fail('nothing to resolve'),
    decideF14: async () => ({ status: 'error', reason: 'empty-candidates', profileId: 'f14-leaf-conversion-gated-b/1',
      diagnostics: { finalOrderPolicyId: 'cc2-rank-order/1' } }) } },
};
for (const [label, { right = config.right, runtime }] of Object.entries(noInput))
test(`NO GRAVITY: after ${label} the piece is hard-dropped at its deadline, and the side tops out and exports`, async t => {
  const tick = Engine.prototype.tick;
  let receiver;
  t.mock.method(Engine.prototype, 'tick', function(events) {
    if (events.some(event => event.type === 'ige' && event.data.type === 'target' && event.data.data.targets[0] === 1)) receiver = this;
    // Rows that arrive during the first piece and are due before its deadline.
    return tick.call(this, right === 'cc2-s2-champion' && this === receiver && this.frame === 5 ? [...events,
      { frame: 5, type: 'ige', data: { type: 'interaction', data: { type: 'garbage', amt: 2, size: 1, iid: 1, gameid: 1, ackiid: 0 } } },
      { frame: 5, type: 'ige', data: { type: 'interaction_confirm', data: { type: 'garbage', iid: 1, gameid: 1, frame: 5 } } }] : events);
  });
  for (const [parameters, interval] of [[{ pps: 1 }, 60], [{ pps: 7 }, 60 / 7], [{ ppsEnabled: false }, null]]) {
    const handlers = createGuiInputMatchHandlers({ now: () => 0, runtime: { ...runtime, closeSessions: async () => {} } });
    const played = await playFrames(handlers, { ...noGravity, right,
      rightParameters: { ...(right === 'cc2-s2-champion' ? { ppsBandAutoEnabled: false } : {}), ...parameters } }, 2000);
    const { view, locks } = played;
    assert.equal(view.outcome.complete, true, 'a side with nowhere to go ends the round');
    assert.equal(view.outcome.winnerBotId, 'left');
    assert.equal(view.bots[1].inputExecution.plannedLocks, 0);
    if (interval === null) {
      locks.forEach((frame, index) => assert.ok(frame - (locks[index - 1] ?? 0) <= 5, `without a pace the drop does not wait: ${locks}`));
    } else assert.deepEqual(locks, locks.map((_, index) => Math.ceil((index + 1) * interval - 1e-9)));
    // The injected rows are no part of the consumed log, so only the other rounds can be written.
    if (right === 'cc2-s2-champion') continue;
    const saved = await handlers.handle({ method: 'GET', path: '/api/input-match/round' });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    for (const { replay: { options } } of parseTtrm(saved.body.executedTtrm.text).replay.rounds[0]) assert.deepEqual([options.g, options.gincrease], [0, 0]);
    assert.ok(importedRound(saved).players.every(player => player.verification.matched));
  }
});

test('NO GRAVITY: rows that arrive after an empty answer do not hold the piece past its deadline', async t => {
  const tick = Engine.prototype.tick;
  let receiver;
  t.mock.method(Engine.prototype, 'tick', function(events) {
    if (events.some(event => event.type === 'ige' && event.data.type === 'target' && event.data.data.targets[0] === 1)) receiver = this;
    return tick.call(this, this === receiver && this.frame === 50 ? [...events,
      { frame: 50, type: 'ige', data: { type: 'interaction', data: { type: 'garbage', amt: 2, size: 1, iid: 1, gameid: 1, ackiid: 0 } } },
      { frame: 50, type: 'ige', data: { type: 'interaction_confirm', data: { type: 'garbage', iid: 1, gameid: 1, frame: 50 } } }] : events);
  });
  const { right, runtime } = noInput['an empty answer of the champion'];
  const handlers = createGuiInputMatchHandlers({ now: () => 0, runtime: { ...runtime, closeSessions: async () => {} } });
  const { sessionId } = await playFrames(handlers, { ...noGravity, right, rightParameters: { ppsBandAutoEnabled: false, pps: 1 } }, 1);
  // One step from before the rows to after the deadline, as on a busy computer: no answer on the new rows can come first.
  const { body: view } = await handlers.handle({ method: 'POST', path: '/api/input-match/step', body: { sessionId, frame: 61 } });
  assert.equal(view.bots[1].inputExecution.incomingChanges, 1);
  assert.equal(view.bots[1].lastLock?.frame, 60);
});

test('NO GRAVITY: a player round with soft drops is saved with its gravity and opens in REPLAY', async () => {
  const handlers = createGuiInputMatchHandlers({ now: () => 0, runtime: {
    propose: async ({ state }) => ({ moves: [spawnMove(state)] }),
    resolveInput: async payload => resolveInputJob(payload), closeSessions: async () => {} } });
  const { view } = await playFrames(handlers, { ...noGravity, timeProgression: true, rightParameters: { pps: 1 } }, 2000,
    { inputs: frame => frame % 20 === 0 ? tap(frame, 'softDrop') : frame % 20 === 10 ? tap(frame, 'hardDrop') : [] });
  assert.equal(view.outcome.winnerBotId, 'right');
  const saved = await handlers.handle({ method: 'GET', path: '/api/input-match/round' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  for (const { replay: { options } } of parseTtrm(saved.body.executedTtrm.text).replay.rounds[0]) {
    assert.deepEqual([options.g, options.gincrease], [0, 0]);
    assert.ok(options.garbageincrease > 0, 'TIME PROGRESSION keeps the rise of damage');
  }
  const round = importedRound(saved);
  assert.equal(round.players[0].locks.length, view.bots[0].stats.turns);
  assert.ok(round.players.every(player => player.verification.matched));
});
