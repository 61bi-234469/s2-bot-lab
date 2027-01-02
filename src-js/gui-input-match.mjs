import { createInputExecutionRound, assertInputPlanLock, NETWORK_DELAY } from './input-execution-round.mjs';
import { lastSafeFrameBeforeNaturalLock } from './triangle/input-target-planner.mjs';
import { decisionStateToSyntheticGui } from './s2-amount-only-decision-state.mjs';
import { INPUT_QUEUE_DEPTH_MAXIMUM, INPUT_QUEUE_DEPTH_MINIMUM, isExperimentalInputBotType, isInputBotType } from './input-bot-contract.mjs';
import { INPUT_EXECUTION_PROFILE } from './replay/engine-config.mjs';
import { INPUT_DECISION_REQUEST_ID } from './input-decision-request.mjs';
import { normalizeBotParameters, upstreamSpawnStart } from './bot-parameters.mjs';
import { guiStateToCc2NativeStart } from './cc2-s2-native-start.mjs';
import { realtimeCc2ThinkMs } from './bot-match-options.mjs';
import { calculatePlayerMetrics } from '../cc2-gui/player-metrics.mjs';
import { buildExecutedInputTtrm } from './replay/bot-match-ttrm-export.mjs';
import { parseTtrm } from './replay/ttrm-parser.mjs';
import { replayRoundSummary } from './replay/ttrm-simulator.mjs';
import { canonicalize } from '../scripts/cs1.mjs';
import { humanEngineHandling } from '../cc2-gui/human-controls.mjs';
import { engineStartPosition, normalizeStartPositions, placedBefore, startPositionRecord } from './match-start-position.mjs';
import { HANDICAP_GARBAGE_ID, handicapColumnHeights, handicapGarbageCells,
  handicapRecord, normalizeHandicapGarbage } from './gui-1p-handicap-garbage.mjs';
import { normalizeTurnMatch } from './gui-turn-match.mjs';
import { championInputMoves, createChampionInputRequest, predictChampionNextRequest } from './input-champion-decision.mjs';
import { F14_CORE_BOT_TYPES, PROFILE_B_PROFILE_ID, assertChampionParameters, assertF14CoreResponse, championVisibleState, createChampionProfile, f14CoreBaseProfile } from './champion-parameters.mjs';
import { createRgPoolKeeper } from './rg-pool-keeper.mjs';
import { createInputRg, normalizeRgWait, rgGuessIncoming, rgH1OpponentInput, rgInputMoves } from './rg-input.mjs';
import { rgH1SpikeRows } from './rg-spike-rerank.mjs';
import { matchRequest } from './nn-analysis-request.mjs';
import { networkAnswerForm, networkMoves } from './nn-input-decision.mjs';
import { armOf } from './nn-search-bridge.mjs';
import { createMatchEvaluations, searchScore, winRate } from './match-evaluation.mjs';

const IDS = ['left', 'right'];
const KEYS = new Set(['moveLeft', 'moveRight', 'softDrop', 'hardDrop', 'rotateCW', 'rotateCCW', 'rotate180', 'hold']);
const equal = (a, b) => canonicalize(a) === canonicalize(b);
// The decision's incoming amounts: two integers, compared as `equal` would compare them.
const sameIncoming = (a, b) => a?.pendingRows === b?.pendingRows && a?.dueThisLockRows === b?.dueThisLockRows;
export function isChampionInputSpeculationHit(speculation, request) {
  if (!speculation?.start || !request?.start || !equal(speculation.execution, request.execution)) return false;
  const unseen = speculation.queuePrefix;
  if (!(Number.isSafeInteger(unseen) && unseen >= 1 && unseen <= 7)) {
    return unseen === 0 && equal(speculation.start, request.start);
  }
  // A queue-prefix search ran on the public queue up to a bag boundary; the
  // real queue adds exactly the first `unseen` pieces of the new bag.
  const retainedQueue = speculation.start?.queue;
  const requestedQueue = request.start?.queue;
  if (!Array.isArray(retainedQueue) || !Array.isArray(requestedQueue) ||
      requestedQueue.length !== retainedQueue.length + unseen ||
      retainedQueue.some((piece, index) => piece !== requestedQueue[index]) ||
      new Set(requestedQueue.slice(retainedQueue.length)).size !== unseen ||
      speculation.start.randomizer?.type !== 'seven_bag' ||
      !Array.isArray(speculation.start.randomizer.bag_state) ||
      speculation.start.randomizer.bag_state.length !== 0) return false;
  return equal({ ...speculation.start, queue: requestedQueue }, request.start);
}
const paceFrame = value => Math.ceil(value - 1e-9);
const pieceIdentity = state => ({ board: state.decision.board, pieces: state.decision.pieces,
  chain: state.decision.chain, piecesPlaced: state.decision.lockTime.piecesPlaced });
// The champion decides through the F14 core, whose amount-only selector reads
// incoming rows; a CC2 proposal never sees them.
const F14_CORE_TYPES = new Set(F14_CORE_BOT_TYPES);
// FRESH INCOMING, the product setting: the lead and the per-piece limit it was measured with.
export const PRODUCT_FRESH_INCOMING = Object.freeze({ leadFrames: 8, maxPerPiece: 8 });
// The product setting LOW PPS BOOST (`lowPpsBoostEnabled`, src-js/bot-parameters.mjs): a side paced at PPS LIMIT 3 or
// below has a smaller SELECTION LIMIT raised to 4,096. Measured at 1 and 3 PPS only, without
// MULTITHREAD, FRESH INCOMING, RG or PER-MOVE BUDGET, so any of those (or a turn match, which has no pace) leaves the side as it is.
export const PRODUCT_LOW_PPS_BOOST = Object.freeze({ maxPps: 3, selections: 4096 });
/** The parameters a side plays with: the setting key is dropped, and SELECTION LIMIT is raised when the boost applies. */
export function lowPpsBoostedParameters(parameters, { turnMatch = false } = {}) {
  if (parameters?.lowPpsBoostEnabled !== true) return parameters;
  const { lowPpsBoostEnabled: _setting, ...rest } = parameters;
  const applies = !turnMatch && rest.ppsEnabled === true && rest.pps <= PRODUCT_LOW_PPS_BOOST.maxPps &&
    rest.selectionEnabled === true && rest.selectionLimit < PRODUCT_LOW_PPS_BOOST.selections &&
    rest.multithreadEnabled !== true && rest.freshIncomingEnabled !== true && rest.rgEnabled !== true && rest.rgCbEnabled !== true &&
    rest.perMoveBudgetEnabled !== true;
  return Object.freeze(applies ? { ...rest, selectionLimit: PRODUCT_LOW_PPS_BOOST.selections } : rest);
}
// The product setting PPS BAND AUTO (`ppsBandAutoEnabled`, src-js/bot-parameters.mjs; on by default, which is what
// made the champion Sold Slear 1.6): a side whose round starts at PPS LIMIT 1 or below plays exactly as with
// RG-CB (EXPERIMENTAL) and FRESH INCOMING both ON, and above 1 up to 10 exactly as with RG-CB (EXPERIMENTAL) ON. Above
// 10, with PPS OFF, in a turn match, or with FRESH INCOMING, LOW PPS BOOST, MULTITHREAD, RG, RG-CB or PER-MOVE BUDGET
// on, it keeps its parameters and plays as Sold Slear 1.5.
// The current champion since Sold Slear 1.7.1: where the time of a move does not count it plays RG-CB as well, whatever its PPS LIMIT.
// That is a turn match, here and outside TTRM INPUT, and a match of two bots outside TTRM INPUT (src-js/match-rg-cb.mjs asks for both).
// Since Sold Slear 1.7.2 it searches there with the PER-MOVE BUDGET keys as well, except with THINK TIME or SELECTION LIMIT 1, which those
// keys do not admit; that setting ON on the side is then no reason to leave the form.
export const PRODUCT_PPS_BAND_AUTO = Object.freeze({ freshIncomingMaxPps: 1, rgCbMaxPps: 10 });
const UNTIMED_RG_CB_TYPES = new Set(['cc2-s2-champion']);
/** The parameters a side plays with under PPS BAND AUTO and the form it took ('rg-cb-fresh', 'rg-cb', 'rg-cb-untimed' or 'none'):
 * exactly the parameters of the same side with those product settings turned on as well ('rg-cb-untimed': RG-CB and PER-MOVE BUDGET; the band's own key stays,
 * and does nothing more once one of them is on). `untimed`: the time of a move does not count (a turn match, or two bots outside TTRM INPUT). */
export function ppsBandAutoParameters(type, parameters, { untimed = false } = {}) {
  if (parameters?.ppsBandAutoEnabled !== true) return { parameters, band: null };
  const alone = parameters.multithreadEnabled !== true && parameters.freshIncomingEnabled !== true &&
    parameters.lowPpsBoostEnabled !== true && parameters.rgEnabled !== true && parameters.rgCbEnabled !== true;
  if (untimed) {
    if (!alone || !UNTIMED_RG_CB_TYPES.has(type)) return { parameters, band: 'none' };
    const budget = parameters.thinkTimeEnabled !== true && parameters.selectionLimit >= 2;
    return { parameters: normalizeBotParameters(type, { ...parameters, rgCbEnabled: true, ...(budget ? { perMoveBudgetEnabled: true } : {}) }), band: 'rg-cb-untimed' };
  }
  const free = alone && parameters.perMoveBudgetEnabled !== true && parameters.ppsEnabled === true;
  if (free && parameters.pps <= PRODUCT_PPS_BAND_AUTO.freshIncomingMaxPps) {
    return { parameters: normalizeBotParameters(type, { ...parameters, rgCbEnabled: true, freshIncomingEnabled: true }), band: 'rg-cb-fresh' };
  }
  if (free && parameters.pps <= PRODUCT_PPS_BAND_AUTO.rgCbMaxPps) {
    return { parameters: normalizeBotParameters(type, { ...parameters, rgCbEnabled: true }), band: 'rg-cb' };
  }
  return { parameters, band: 'none' };
}
/** PER-MOVE BUDGET: counts one search in `tally` by the tier it reported against its selection budget; a rerank runs no search and has none. */
export function tallyPerMoveBudget(tally, request, response) {
  const tier = response?.search?.budgetGap?.tier;
  const base = request?.execution?.budget?.selections;
  if (!tally || !Number.isSafeInteger(tier) || !Number.isSafeInteger(base)) return;
  tally[tier < base ? 'half' : tier > base ? 'double' : 'same']++;
}
// The product setting CRISIS PACE (`crisisPaceEnabled`, src-js/bot-parameters.mjs): a side paced at PPS LIMIT 3 or below
// keeps a bank of frames. A lock after its nominal PPS deadline adds the lateness to the bank (at most `bankIntervals`
// intervals); on a calm board the side aims `saveFraction` of an interval late while the bank is short of full. On a
// crisis board (stack height `crisisHeight` or more, or height plus incoming rows capped at `incomingCap` reaching
// `lethalHeight`) it aims that many banked frames early, never closer than about `minGapFraction` of an interval
// (whole frames) to its previous lock, and the early frames leave the bank. Frames are spent only after they were
// banked, so CRISIS PACE's own targets never run ahead of the nominal schedule; the natural-gravity safeguard below
// may still schedule a lock earlier, as it does with CRISIS PACE off. The board and the
// incoming row count are the side's own public state.
export const PRODUCT_CRISIS_PACE = Object.freeze({ maxPps: 3, saveFraction: 0.1, bankIntervals: 1, minGapFraction: 0.25,
  crisisHeight: 14, lethalHeight: 16, incomingCap: 8 });
/** Whether CRISIS PACE changes this side's pace: ON, PPS ON at PPS LIMIT 3 or below, and not a turn match. */
export function crisisPaceApplies(parameters, { turnMatch = false } = {}) {
  return parameters?.crisisPaceEnabled === true && !turnMatch && parameters.ppsEnabled === true &&
    parameters.pps <= PRODUCT_CRISIS_PACE.maxPps;
}
function boardStackHeight(board) {
  for (let y = board.height - 1; y >= 0; y--) {
    for (let x = 0; x < board.width; x++) if (board.cells[y * board.width + x] !== '_') return y + 1;
  }
  return 0;
}
/** Whether a decision state is a crisis board for CRISIS PACE. */
export function isCrisisPaceBoard(decision) {
  const height = boardStackHeight(decision.board);
  const incoming = Math.min(PRODUCT_CRISIS_PACE.incomingCap, decision.incoming?.pendingRows ?? 0);
  return height >= PRODUCT_CRISIS_PACE.crisisHeight || height + incoming >= PRODUCT_CRISIS_PACE.lethalHeight;
}
/** The frame a CRISIS PACE side aims to lock at, from its nominal PPS deadline frame and its bank. */
export function crisisPaceDueFrame({ nominalFrame, interval, bank, crisis }) {
  const full = interval * PRODUCT_CRISIS_PACE.bankIntervals;
  if (crisis) return nominalFrame - Math.floor(Math.min(bank, interval * (1 - PRODUCT_CRISIS_PACE.minGapFraction)));
  if (bank >= full) return nominalFrame;
  return nominalFrame + Math.min(Math.max(1, Math.round(interval * PRODUCT_CRISIS_PACE.saveFraction)), Math.ceil(full - bank));
}
/** The bank after a lock at `lockFrame` whose nominal PPS deadline frame was `nominalFrame`. */
export function crisisPaceBank({ bank, interval, lockFrame, nominalFrame }) {
  return Math.min(interval * PRODUCT_CRISIS_PACE.bankIntervals, Math.max(0, bank + lockFrame - nominalFrame));
}
// The spike pools a round started for RG (EXPERIMENTAL); closing rejects their waiting requests.
async function closeRgPools(session) {
  const pools = session?.rgPools ?? [];
  if (session) session.rgPools = [];
  await Promise.allSettled(pools.map((pool) => pool.close()));
}
// The questions a round still has open at the experimental network bot: nobody waits for their answers any more.
function abandonAsks(session) {
  for (const asked of Object.values(session?.asks ?? {})) asked.abandon();
}
// A round that ended (complete or failed) releases its core sessions, its spike pools and its open questions.
const closeRound = (runtime, session) => {
  abandonAsks(session);
  return Promise.allSettled([runtime.closeSessions({ sessionKeys: session.keys }), closeRgPools(session)]);
};
// The CC2 bots that propose INPUT candidates (input_candidates); their sessions are keyed on it.
const INPUT_CANDIDATE_TYPES = new Set(['cc2-raw', 'cc2-chouhy']);
const nativeInputState = (decision, parameters, type) => ({
  ...guiStateToCc2NativeStart(decisionStateToSyntheticGui(decision), { queueLimit: parameters.queueDepth }),
  ...(INPUT_CANDIDATE_TYPES.has(type) ? { input_candidates: true } : {}),
  ...upstreamSpawnStart(type, parameters),
  ...(F14_CORE_TYPES.has(type) ? { incoming: structuredClone(decision.incoming) } : {}),
});
const nativeInputStateWithoutIncoming = state => {
  if (!state || typeof state !== 'object') return state;
  const { incoming: _incoming, ...native } = state;
  return native;
};
// Incoming row amounts change neither a piece's movement nor its lock cells,
// so a finished decision or plan stays executable when only they change. The
// next piece decides on the new amounts.
const withoutIncoming = state => ({ ...state, decision: { ...state.decision, incoming: null } });
// The current champion's decision without FRESH INCOMING is made once, when
// the piece is planned, but the piece is scheduled to lock at its pace
// deadline. Rows already received that serve their garbage delay by that
// deadline fall at it, so the decision counts them as due (row counts only,
// as before); the public state, the plan's boundary, the older former
// champions and every other bot are unchanged. Sold Slear 1.4 (the champion
// when this came, 2026-12-15), 1.5 and 1.6 keep it as former champions.
// FRESH INCOMING (the current champion and Sold Slear 1.6) decides again just before the input
// starts on the amounts of that frame.
// The experimental network bot counts them in the same way.
const LOCK_TIME_DUE_TYPES = new Set(['cc2-s2-champion', 'cc2-s2-champion-pps-band-auto', 'cc2-s2-champion-clear-speculation', 'cc2-s2-champion-spsa-v11', 'nn-screen-o']);
// Clear speculation came with Sold Slear 1.5; that bot and Sold Slear 1.6 keep it as former champions.
const CLEAR_SPECULATION_TYPES = new Set(['cc2-s2-champion', 'cc2-s2-champion-pps-band-auto', 'cc2-s2-champion-clear-speculation']);
function lockTimeDecision(session, id, initial, dueFrame) {
  if (session.fresh[id] || !LOCK_TIME_DUE_TYPES.has(session.types[id]) || !session.lockDue[id]) return initial.decision;
  const lockFrame = Math.min(dueFrame, initial.movement.frame + 120);
  if (!(lockFrame > session.round.frame)) return initial.decision;
  const incoming = session.round.publicIncoming(id, lockFrame);
  if (sameIncoming(incoming, initial.decision.incoming)) return initial.decision;
  const stats = session.diagnostics[id];
  stats.lockTimeDueDecisions = (stats.lockTimeDueDecisions ?? 0) + 1;
  return { ...initial.decision, incoming };
}
/** Frames between a decision and the first input it can still start: what the last planning of this side took, and one more after a miss. */
function inputLeadFrames(session, id) { return (session.leadFrames[id] ?? 2) + ((session.misses[id] ?? 0) > 0 ? 1 : 0); }
// What the network bot's search leaves before the natural lock, on top of the lead frames above (the planning): one frame for an
// answer that arrives between two steps, one for a search that ends a little after its time,
// and two for a route that needs frames before its lock. The least time is that of `realtimeCc2ThinkMs`.
const NATURAL_LOCK_MARGIN_FRAMES = 4, LEAST_SEARCH_MS = 10;
/** The time of a search for the piece of `initial`: `ms`, or less when the piece, left alone, locks before its answer could still be
 * played. The side's own board, piece and gravity decide it. The forecast reaches 120 frames: a later lock leaves `ms` as it is. */
function searchMsBeforeNaturalLock(session, id, { decision, movement }, ms) {
  const margin = inputLeadFrames(session, id) + NATURAL_LOCK_MARGIN_FRAMES;
  const horizon = movement.frame + Math.min(120, Math.ceil(ms * 60 / 1000) + margin);
  const safeFrame = lastSafeFrameBeforeNaturalLock(decision, movement, horizon,
    { timeProgression: session.round.timeProgression, naturalGravity: session.round.naturalGravity });
  return safeFrame === null ? ms : Math.max(LEAST_SEARCH_MS, Math.min(ms, Math.floor((safeFrame - movement.frame - margin) * 1000 / 60)));
}
/** Where the network bot was with a piece that gravity locked without an input (a key of `noKeyLocks` below). A question that is
 * open may be that of the piece before: its worker is not free for this one. A plan that waits for its first input is none of them. */
function noKeyLockStage(session, id) {
  return session.asks[id] ? 'searching' : session.ready[id] ? 'other' : session.networkStages[id]?.at ?? 'other';
}
const RERANK_FALLBACK_REASONS = new Set(['rerank-mismatch', 'rerank-unavailable', 'f14-rerank-unsupported']);
function isRerankFallback(value) {
  if (RERANK_FALLBACK_REASONS.has(value?.reason)) return true;
  const message = typeof value === 'string' ? value : value?.message;
  return typeof message === 'string' && /rerank[- ](?:mismatch|unavailable|unsupported)|rerank.*(?:unavailable|not available|not initialized)/i.test(message);
}
// STALL PENALTY judges You (1P) only. Like the 1P handicap and turn match, a
// round without You (1P) has nothing to judge, so a stored ON setting is off.
const normalizeStallPenalty = (value, humanSide) => {
  const enabled = value?.enabled === true;
  if (!enabled || humanSide !== 'left') return { enabled: false, pps: null, penalty: null };
  if (!Number.isFinite(value.pps) || value.pps < 0.1 || value.pps > 20) throw new Error('invalid STALL PENALTY PPS');
  if (!['penalty-line', 'forced-lock'].includes(value.penalty)) throw new Error('unsupported STALL PENALTY');
  return { enabled: true, pps: value.pps, penalty: value.penalty };
};

/**
 * The lock a turn match still owes each side.
 *
 * The frame clock never stops on this route, so a turn is a lock-ordering rule
 * rather than a stopped clock: one side leads a turn and the other follows it,
 * and neither may take its (n+1)-th piece before the turn rule admits it. The
 * leading side may lock while it is not ahead; the following side only once the
 * leader has taken that turn. A simultaneous turn has two leaders, so neither
 * can get more than one piece ahead of the other.
 *
 * Each side is therefore blocked only by its own lock and released only by the
 * opponent's, which is what keeps an in-flight bot plan from being invalidated
 * by the person locking underneath it.
 */
function turnAllowsLock(session, id) {
  if (!session.turnMatch.enabled) return true;
  const own = lockCount(session, id);
  const opponent = lockCount(session, id === 'left' ? 'right' : 'left');
  const human = session.types.left === 'human' ? 'left' : null;
  const leads = session.turnMatch.order === 'simultaneous' ||
    (session.turnMatch.order === 'human-first' ? id === human : id !== human);
  return leads ? own <= opponent : own < opponent;
}

function lockCount(session, id) {
  const last = session.lastLock[id];
  return last === undefined ? 0 : last + 1;
}

/** Shared local/Pages input owner. Only the synchronous step path mutates a
 * round; asynchronous jobs receive public copies and can publish plans for a
 * future, checked boundary. */
// `championQueuePrefixSpeculation` enables the queue-prefix speculation: when
// the public queue ends on a 7-bag boundary before a refill, the next piece is
// searched on the public queue alone, short of its real queue by the first
// 1..7 pieces of a new bag (one at QUEUE 14, more at deeper queues), so it can
// rarely change a decision. On by default. A function of the side id
// returning false turns it off for that side only (for a comparison of the
// two settings).
//
// `championEarlySpeculation` (default on) starts the next piece's search right
// after the decision. Off, or a function of the side id returning false, keeps
// the earlier order: search after the plan, only when the planner took the
// core's selection.
//
// `championPublicBagState` (default on) sends, below QUEUE DEPTH 14, the rest
// of the last searched piece's 7-bag worked out from the whole public queue,
// instead of an empty bag state that marks the cut queue's end as a bag
// boundary. QUEUE 14 and deeper are unchanged. Off, or a function of the side
// id returning false, keeps the empty bag state for that side.
//
// `championRgSpike` (default off; checks only) re-ranks a gated
// F14-core side's decisions with rule RG (src-js/rg-input.mjs): a function of
// the side id returning a spike search client (src-js/spike-wasm-client.mjs)
// turns RG on for that side, null keeps it off. Its requests then ask for the
// root child values, a speculative search's RG starts as soon as that search
// answers, and the decision reuses it when its key is unchanged. Not offered in
// the bot lists; RG failures fail the round (no fallback move).
// `championRgAudit(id, record)` (checks only) sees each RG decision.
// `championProfileOverrides(id)` (checks only, default off) adds weightOverrides keys to one side's F14-core profile.
// `championDecisionAudit(id, record)` (checks only, observation) sees each F14-core decision of a side: `{ request,
// response, source }` with source "fresh", "rerank" or "speculation". It must not change its arguments.
// `championRgSpikeFactory(id)` (async, returns a spike client with close()) serves the experimental GUI
// setting RG (EXPERIMENTAL) (`rgEnabled`, src-js/bot-parameters.mjs): a side with it ON gets a pool started at
// the round's start and closed when the round is replaced or closed. A host without one refuses the setting. A pool
// that can lease (src-js/spike-wasm-client.mjs createSpikeWorkerPool) outlives its round: the round holds a lease, and
// closing the round closes only the lease, so the next round with the setting ON on the same side (an FT game, a
// restart) takes the same workers back instead of starting new ones. A pool is kept only once every line its lease had
// sent has answered; an idle pool is closed after `rgPoolIdleMs` (and by `dispose()`), a failed one at once. The spike
// search keeps nothing between lines, so a reused pool answers as a new one.
// `championRgWait` (default "block"): "block" waits for RG on every decision as
// before; "ready" or a number of ms (or a function of the side id returning one) uses RG only when its result is
// already computed or arrives within that wait, else plays the core's move (src-js/rg-input.mjs createInputRg).
// `championLearnedRuleFactory(id)` (default off; checks only) turns a learned rule (a learned estimate of RG's spike
// height with RG's guard, provided by the caller) on for a side: async, returning a learned-rule
// worker client with close() (null keeps the side off), started at the round's start and closed with the round.
// It replaces RG on that side, so it cannot be combined with `championRgSpike` or RG (EXPERIMENTAL) there.
// `championRgRule(id)` (default off; checks only)
// gives a side's RG another spike search setting and margin: `{ settings: [{ width, horizon }], margin }`, null keeps
// rule RG as it is. It needs RG on that side and does not apply to a learned rule.
// `championRgH1(id)` (default off; checks only) turns H1 on for a side's RG (src-js/rg-input.mjs `h1`): the
// side's RG then reads the opponent's public B2B count, taken from the round when the decision's request is made
// (after the opponent's last lock at or before that frame) and when a speculative RG starts. Nothing else of the
// opponent is read, and a side without it is unchanged. It needs RG on that side and does not apply to a learned rule.
//
// `networkBot` (default null: the bot is refused) is the experimental network bot where the host has it:
// `{ type, open(id) }`. `open` answers, once that side's network is loaded and has been computed once, with
// `{ backend, ask(request, { visits, ms }) }`; the round starts after that. `ask` gives `{ answer, cancel(), abandon() }`
// (cc2-gui/nn-match.mjs): one question at a time a side, holding the request of src-js/nn-analysis-request.mjs and nothing else of
// the round. INPUT planning of such a side runs on a session that has no engine (`plannerOnly`).
export function createGuiInputMatchHandlers({ runtime, now = () => performance.now(), championQueuePrefixSpeculation = true,
  championEarlySpeculation = true, championPublicBagState = true, championRgSpike = null, championRgAudit = null, championRgWait = 'block',
  championRgSpikeFactory = null, championLearnedRuleFactory = null, championRgRule = null, championRgH1 = null, championDecisionAudit = null, championProfileOverrides = null, freshIncoming = null, freshIncomingSides = null, rightSeedXor = null,
  lockTimeDueSides = null, championClearSpeculationSide = null, championExternalDecision = null, networkBot = null, rgPoolIdleMs = 60_000, initialGarbageById = null }) {
  // Diagnostic opt-in (runner only):
  // an F14-core plan whose incoming rows changed is dropped and decided again while at least `leadFrames`
  // remain before its start, at most `maxPerPiece` times a piece. Adoption itself still ignores incoming,
  // so a piece always moves.
  if (freshIncoming !== null && !(Number.isSafeInteger(freshIncoming?.leadFrames) && freshIncoming.leadFrames >= 1 &&
    Number.isSafeInteger(freshIncoming?.maxPerPiece) && freshIncoming.maxPerPiece >= 1)) throw new Error('invalid freshIncoming');
  // Diagnostic opt-in (runner only): limits freshIncoming to the listed sides; null applies it to both.
  if (freshIncomingSides !== null && !(freshIncoming !== null && Array.isArray(freshIncomingSides) && freshIncomingSides.length >= 1 &&
    new Set(freshIncomingSides).size === freshIncomingSides.length && freshIncomingSides.every(id => id === 'left' || id === 'right'))) throw new Error('invalid freshIncomingSides');
  // Diagnostic opt-in (runner only): limits the lock-time due count (`lockTimeDecision`) to the listed sides, so a
  // side outside the list decides on the amounts of the current frame as before 2026-12-15; null is the product (both).
  if (lockTimeDueSides !== null && !(Array.isArray(lockTimeDueSides) && new Set(lockTimeDueSides).size === lockTimeDueSides.length &&
    lockTimeDueSides.every(id => id === 'left' || id === 'right'))) throw new Error('invalid lockTimeDueSides');
  // Clear speculation (the current champion, Sold Slear 1.6 and Sold Slear 1.5, which brought it): the next search also starts early
  // when garbage is due at this lock and the chosen placement clears lines, so no row rises. Diagnostic opt-in (runner
  // only): `championClearSpeculationSide` limits it to that side; null is the product (every such side).
  if (championClearSpeculationSide !== null && championClearSpeculationSide !== 'left' && championClearSpeculationSide !== 'right') throw new Error('invalid championClearSpeculationSide');
  // Diagnostic opt-in (runner only): the right side plays seed xor this value (distinct pieces); null keeps one seed for both.
  if (rightSeedXor !== null && !(Number.isSafeInteger(rightSeedXor) && rightSeedXor > 0 && rightSeedXor <= 0xffffffff)) throw new Error('invalid rightSeedXor');
  // Diagnostic opt-in (tests only): `initialGarbageById` starts a side on these garbage cells ({ left | right: [[x, y], ...] },
  // src-js/input-execution-round.mjs), so a high board needs no long game; null is the product.
  // The fresh-incoming option of one side: the runner opt-in above, else the product setting FRESH INCOMING
  // (`freshIncomingEnabled`, src-js/bot-parameters.mjs) with the measured values, else null (off).
  const freshFor = (parameters, id) => freshIncoming !== null && (freshIncomingSides === null || freshIncomingSides.includes(id)) ? freshIncoming
    : parameters[id]?.freshIncomingEnabled === true ? PRODUCT_FRESH_INCOMING : null;
  const queuePrefixSpeculation = (id) => typeof championQueuePrefixSpeculation === 'function'
    ? championQueuePrefixSpeculation(id) === true : championQueuePrefixSpeculation === true;
  const publicBagState = (id) => typeof championPublicBagState === 'function'
    ? championPublicBagState(id) === true : championPublicBagState === true;
  const earlySpeculation = (id) => typeof championEarlySpeculation === 'function'
    ? championEarlySpeculation(id) === true : championEarlySpeculation !== false;
  const rgSpike = (id) => (typeof championRgSpike === 'function' ? championRgSpike(id) ?? null : null);
  // Diagnostic opt-in (runner only): `championExternalDecision(id)` returns null or an async function that decides
  // that F14-core side instead of the core: given { decision, queueDepth, opponentB2b } (the amount-only decision
  // state at lock time and the opponent's public B2B count) it answers { moves } in CC2 move form,
  // the preferred move first; no moves is no controller input. Such a side never asks or speculates on the core; its
  // core session is still opened, since INPUT planning runs on that session's resolution worker.
  const externalDecision = (id) => (typeof championExternalDecision === 'function' ? championExternalDecision(id) ?? null : null);
  const rgRule = (id) => (typeof championRgRule === 'function' ? championRgRule(id) ?? null : null);
  const rgH1 = (id) => typeof championRgH1 === 'function' && championRgH1(id) === true;
  // H1's input for a side (undefined without H1): the opponent's public B2B count now.
  const opponentThreat = (session, id) => (session.rg[id]?.h1 !== true ? undefined
    : rgH1OpponentInput(session.round.opponentScreenObservation(id)));
  // `championProfileOverrides(id)` (checks only): extra weightOverrides keys of that side's F14-core profile, in the
  // profile's sorted key order. The speculation and the re-rank take the same profile object.
  const withProfileOverrides = (id, profile) => {
    const extra = typeof championProfileOverrides === 'function' ? championProfileOverrides(id) ?? null : null;
    if (extra === null) return profile;
    const merged = { ...(profile.weightOverrides ?? {}), ...extra };
    return Object.freeze({ ...profile, weightOverrides: Object.freeze(Object.fromEntries(Object.keys(merged).sort().map(key => [key, merged[key]]))) });
  };
  const rgWait = (id) => normalizeRgWait(typeof championRgWait === 'function' ? championRgWait(id) : championRgWait);
  // The core is asked for its root child values on a side with RG, and for the evaluation graph (match-evaluation.mjs).
  const asksRootValues = (session, id) => Boolean(session.rg[id]) || session.evaluations.asking(id)?.refused === false;
  const withRootValues = (session, id, request) => (asksRootValues(session, id) ? { ...request, diagnostics: { rootChildValues: true } } : request);
  let current = null;
  let generation = 0;
  const ok = body => ({ status: 200, body });
  // RG (EXPERIMENTAL) pools kept between rounds (see `championRgSpikeFactory` above): one per side, from that side's
  // factory call.
  const rgPoolKeeper = createRgPoolKeeper((id) => championRgSpikeFactory(id), { idleMs: rgPoolIdleMs });
  return {
    /** Closes the RG pools kept between rounds, and from then on keeps none (a page that goes away, a check that ends). */
    dispose: () => rgPoolKeeper.dispose(),
    async handle({ method, path, body = {} }) {
      try {
        const queryAt = path.indexOf('?');
        const requestedSession = queryAt < 0 ? null : new URLSearchParams(path.slice(queryAt + 1)).get('sessionId');
        if (queryAt >= 0) path = path.slice(0, queryAt);
        if (method === 'POST' && path === '/api/input-match/start') {
          const types = { left: body.left, right: body.right };
          if (body.fairComparison === true) throw new Error('.ttrm input mode uses a realtime clock; disable FAIR COMPARISON');
          if (types.right !== 'human' && networkBot === null && IDS.some(id => isExperimentalInputBotType(types[id]))) {
            throw new Error('.ttrm input mode requires a registered input bot; the experimental network bot plays matches only on a static GUI that carries its network');
          }
          if (types.right === 'human' || IDS.some(id => types[id] !== 'human' && !isInputBotType(types[id]) && !(networkBot !== null && types[id] === networkBot.type))) {
            throw new Error('.ttrm input mode requires a registered input bot (You is allowed on the left)');
          }
          if (!runtime) throw new Error('input CC2 runtime unavailable');
          const parameters = Object.fromEntries(IDS.map(id => [id, normalizeBotParameters(types[id], body[`${id}Parameters`])]));
          for (const id of IDS) if (F14_CORE_TYPES.has(types[id])) assertChampionParameters(parameters[id]);
          const humanSide = types.left === 'human' ? 'left' : null;
          const stallPenalty = normalizeStallPenalty(body.stallLock, humanSide);
          // A position of a replay to start from, for either side or both. Such a side has no initial garbage of its own.
          const startPositions = normalizeStartPositions(body.startPositions, { types });
          const handicap = normalizeHandicapGarbage(startPositions?.[humanSide] ? null : body.handicap, { humanSide });
          const turnMatch = normalizeTurnMatch(body.turnMatch, { humanSide });
          // A turn match has no pace for a minimum-pace budget to measure, so
          // the pair is refused rather than silently resolved one way.
          if (turnMatch.enabled && stallPenalty.enabled) throw new Error('a turn match has no pace for STALL PENALTY');
          // PPS BAND AUTO first: a side it turns to RG-CB keeps that key, so the spike pool below starts for it.
          // `unbanded` holds the parameters of such a side before the band: what it plays with when that pool cannot start.
          const ppsBand = {}, unbanded = {};
          for (const id of IDS) {
            if (parameters[id].ppsBandAutoEnabled !== true) continue;
            const played = ppsBandAutoParameters(types[id], parameters[id], { untimed: turnMatch.enabled });
            ppsBand[id] = played.band;
            if (played.parameters.rgCbEnabled === true && parameters[id].rgCbEnabled !== true) unbanded[id] = parameters[id];
            parameters[id] = played.parameters;
          }
          // LOW PPS BOOST: from here on a side's parameters are the ones it plays with.
          const lowPpsBoost = {};
          for (const id of IDS) {
            if (parameters[id].lowPpsBoostEnabled !== true) continue;
            const played = lowPpsBoostedParameters(parameters[id], { turnMatch: turnMatch.enabled });
            lowPpsBoost[id] = played.selectionLimit !== parameters[id].selectionLimit ? played.selectionLimit : 0;
            parameters[id] = played;
            // The parameters without the band get the same boost, so a side that falls back plays them as with the band off.
            if (id in unbanded) unbanded[id] = lowPpsBoostedParameters(unbanded[id], { turnMatch: turnMatch.enabled });
          }
          // Off keeps the observed S2 gravity and garbage multiplier at their
          // starting values for the whole round; it changes no other rule and
          // stays inside the exportable profile.
          const timeProgression = body.timeProgression ?? true;
          if (typeof timeProgression !== 'boolean') throw new Error('invalid TIME PROGRESSION setting');
          // NO GRAVITY sends `false`: no piece falls or locks by itself on either side. A turn match is played so anyway,
          // and its own record already says it.
          const requestedGravity = body.naturalGravity === undefined ? true : body.naturalGravity;
          if (typeof requestedGravity !== 'boolean') throw new Error('invalid NO GRAVITY setting');
          const naturalGravity = requestedGravity && !turnMatch.enabled;
          // NETWORK DELAY sends its frames: rows reach the other side that much later, both ways. Not in a turn match, where no time passes.
          const requestedDelay = body.networkDelay ?? null;
          if (requestedDelay !== null && !(Number.isSafeInteger(requestedDelay) && requestedDelay >= NETWORK_DELAY.minimum && requestedDelay <= NETWORK_DELAY.maximum)) throw new Error('invalid NETWORK DELAY setting');
          const networkDelay = turnMatch.enabled ? null : requestedDelay;
          if (IDS.some(id => types[id] !== 'human' && (parameters[id].queueDepth < INPUT_QUEUE_DEPTH_MINIMUM || parameters[id].queueDepth > INPUT_QUEUE_DEPTH_MAXIMUM))) throw new Error(`TTRM INPUT supports QUEUE DEPTH ${INPUT_QUEUE_DEPTH_MINIMUM}-${INPUT_QUEUE_DEPTH_MAXIMUM} (current + 1 to ${INPUT_EXECUTION_PROFILE.publicNextMaximum} NEXT)`);
          if (body.maxTurns != null && (!Number.isSafeInteger(body.maxTurns) || body.maxTurns < 1 || body.maxTurns > 10000)) throw new Error('invalid MAX TURNS');
          if (current) current.closed = true;
          const sessionId = `input-${++generation}`;
          const previous = current;
          current = null;
          abandonAsks(previous);
          await runtime.closeSessions({ sessionKeys: previous?.keys ?? [] });
          await closeRgPools(previous);
          if (sessionId !== `input-${generation}`) throw new Error('match-replaced');
          // The network bot's sides are loaded before the round opens: its pieces would fall for as long as that takes. One
          // after the other, so that the second finds the downloaded parts.
          const network = {};
          for (const id of IDS) {
            if (types[id] !== networkBot?.type) continue;
            network[id] = await networkBot.open(id);
            if (sessionId !== `input-${generation}`) throw new Error('match-replaced');
          }
          // The 1P handicap places its terrain before the round opens, so the
          // referee owns it and every later lock is compared against a board
          // that already has it. It is per-round: each game of an FT series and
          // each restart arrives here with its own seed.
          const handicapTerrain = handicap.enabled ? handicapColumnHeights(body.seed) : null;
          // Any RG failure, a speculative one included, fails the round (the step loop throws session.failure), except on
          // a side whose RG-CB PPS BAND AUTO chose: that side plays on without the band (bandFallback).
          const rgOwner = { session: null };
          const rgFailed = (id) => (error) => { const s = rgOwner.session;
            if (s && bandFallback(s, id, error)) return;
            if (s && !s.closed && !s.failure && s.round.status === 'active') {
              s.failure = `RG failed: ${error instanceof Error ? error.message : String(error)}`;
              // The round has failed: release its core sessions and spike pools now, not only on an explicit close.
              void closeRound(runtime, s);
            } };
          // The spike search of each RG side: the checks' `championRgSpike` client, or for the experimental
          // RG (EXPERIMENTAL) setting a worker pool this round owns, started now and closed with the round.
          const spikes = { left: null, right: null }, rgPools = [];
          try {
            for (const id of IDS) {
              if (types[id] === 'human') continue;
              const hook = rgSpike(id);
              if (typeof championLearnedRuleFactory === 'function') {
                let client;
                try { client = await championLearnedRuleFactory(id); }
                catch (error) { throw new Error(`the learned rule could not start: ${error instanceof Error ? error.message : String(error)}`); }
                if (client != null) {
                  rgPools.push(client);
                  if (hook !== null || parameters[id].rgEnabled === true || parameters[id].rgCbEnabled === true) throw new Error('a learned rule cannot be combined with RG on the same side');
                  spikes[id] = client;
                  continue;
                }
              }
              if (hook !== null) { spikes[id] = hook; continue; }
              if (parameters[id].rgEnabled !== true && parameters[id].rgCbEnabled !== true) continue;
              const rgLabel = parameters[id].rgCbEnabled === true ? 'RG-CB (EXPERIMENTAL)' : 'RG (EXPERIMENTAL)';
              if (!F14_CORE_TYPES.has(types[id]) || f14CoreBaseProfile(types[id]).profileId === PROFILE_B_PROFILE_ID) throw new Error(`RG needs a gated F14-core bot, not ${types[id]}`);
              // RG-CB that PPS BAND AUTO chose (not the side's own setting) is not worth a failed round: without a spike
              // pool the side plays this round without the band, as Sold Slear 1.5, and its statistics say so.
              const withoutBand = () => { parameters[id] = unbanded[id]; ppsBand[id] = 'unavailable'; };
              if (typeof championRgSpikeFactory !== 'function') {
                if (id in unbanded) { withoutBand(); continue; }
                throw new Error(`${rgLabel} is unavailable on this host`);
              }
              let pool;
              try { pool = await rgPoolKeeper.round(id); }
              catch (error) {
                if (id in unbanded) { withoutBand(); continue; }
                throw new Error(`${rgLabel} could not start: ${error instanceof Error ? error.message : String(error)}`);
              }
              rgPools.push(pool);
              spikes[id] = pool;
            }
            if (sessionId !== `input-${generation}`) throw new Error('match-replaced');
          const rg = Object.fromEntries(IDS.map(id => {
            const spike = spikes[id];
            if (spike === null) {
              if (rgRule(id) !== null) throw new Error('championRgRule needs RG on that side');
              if (rgH1(id)) throw new Error('championRgH1 needs RG on that side');
              return [id, null];
            }
            if (!F14_CORE_TYPES.has(types[id]) || f14CoreBaseProfile(types[id]).profileId === PROFILE_B_PROFILE_ID) throw new Error(`RG needs a gated F14-core bot, not ${types[id]}`);
            return [id, createInputRg(spike, { onApply: championRgAudit ? (record) => championRgAudit(id, { kind: 'apply', ...record }) : null,
              onPrepare: championRgAudit ? (record) => championRgAudit(id, { kind: 'prepare', ...record }) : null, onFailure: rgFailed(id),
              wait: rgWait(id), rule: rgRule(id), ...(rgH1(id) ? { h1: true } : {}), ...(parameters[id].rgCbEnabled === true ? { balanced: true } : {}) })];
          }));
          const fresh = Object.fromEntries(IDS.map(id => [id, freshFor(parameters, id)]));
          const clearSpeculation = Object.fromEntries(IDS.map(id => [id,
            CLEAR_SPECULATION_TYPES.has(types[id]) && (championClearSpeculationSide === null || championClearSpeculationSide === id)]));
          const crisisPace = Object.fromEntries(IDS.map(id => [id, types[id] !== 'human' && crisisPaceApplies(parameters[id], { turnMatch: turnMatch.enabled })]));
          current = { sessionId, keys: IDS.map(id => `${sessionId}/${id}`), types, parameters, turnMatch,
            // A band side's parameters without the band, and its spike pool, for a fallback in the middle of the round.
            unbanded: Object.fromEntries(Object.entries(unbanded).filter(([id]) => rg[id] !== null)),
            bandPools: Object.fromEntries(IDS.filter(id => id in unbanded && rg[id] !== null).map(id => [id, spikes[id]])),
            // A turn match removes natural gravity: the piece then waits where
            // the player leaves it and only a hard drop locks it, which is the
            // movement contract a turn needs on this 60 Hz route too. NO
            // GRAVITY asks for the same descent rule and keeps the pace.
            round: createInputExecutionRound({ seed: body.seed, ...(rightSeedXor === null ? {} : { seedById: { left: body.seed, right: (body.seed ^ rightSeedXor) >>> 0 } }), timeProgression, naturalGravity, networkDelay,
              stallPenaltyForgivenessId: stallPenalty.enabled && stallPenalty.penalty === 'penalty-line' ? 'left' : null,
              initialGarbageById: { ...initialGarbageById, ...(handicapTerrain === null ? {} : { [humanSide]: handicapGarbageCells(handicapTerrain) }) },
              startPositionById: startPositions === null ? {} : Object.fromEntries(IDS.filter(id => startPositions[id] !== null)
                .map(id => [id, engineStartPosition(startPositions[id], { seed: body.seed })])),
              handlingById: types.left === 'human' ? { left: humanEngineHandling(body.humanControls) } : {} }), closed: false, failure: null,
            startPosition: startPositionRecord(startPositions), placedBefore: Object.fromEntries(IDS.map(id => [id, placedBefore(startPositions, id)])),
            rg, rgPools, evaluations: createMatchEvaluations({ types, graph: body.evaluationGraph === true }), fresh, lockDue: Object.fromEntries(IDS.map(id => [id, lockTimeDueSides === null || lockTimeDueSides.includes(id)])),
            clearSpeculation, crisisPace, paceBank: {}, paceTarget: {}, h1Rows: {}, network, asks: {}, networkStages: {}, jobs: {}, ready: {}, plans: {}, proposals: {}, speculations: {}, f14Requests: 0, pathWaits: {}, naturalLockChecks: {}, lastLock: {}, lockCounts: {}, misses: {}, leadFrames: {}, paceDeadline: {}, saved: null, maxTurns: body.maxTurns ?? null,
            selections: {}, cachedPlans: {}, incomingObserved: {}, incomingWait: {}, freshRedecisions: {}, stallPenalty: { ...stallPenalty, rows: 0,
              forcedLockPending: false, dueFrame: stallPenalty.enabled ? 60 / stallPenalty.pps : null },
            diagnostics: Object.fromEntries(IDS.map(id => [id,
              { plannedLocks: 0, fallbackLocks: 0, naturalLocks: 0, lastFallback: null,
                publicStateMismatches: 0, lateResponses: 0, replans: 0, noInputResponses: 0, championReranks: 0, championSpeculations: 0, championSpeculationHits: 0,
                pathBudgetWaits: 0, lastPathBudgetWait: null,
                inputPlanReuses: 0, decisionMs: 0, planningMs: 0,
                incomingChanges: 0, incomingWaitSamples: 0, incomingWaitFrames: 0, incomingWaitMaxFrames: 0, incomingStaleAdoptions: 0,
                ...(fresh[id] ? { incomingStaleDueAdoptions: 0, incomingRedecisions: 0 } : {}),
                // Clear speculation (present only on its side): speculations past arrived rows, and those that served the next piece.
                ...(clearSpeculation[id] ? { championClearSpeculations: 0, championClearSpeculationHits: 0 } : {}),
                // LOW PPS BOOST (present only while ON): the selections it raised this side to, 0 when it does not apply.
                ...(id in lowPpsBoost ? { lowPpsBoostSelections: lowPpsBoost[id] } : {}),
                // PPS BAND AUTO (present only while ON): the form it took, 'rg-cb-fresh', 'rg-cb', 'rg-cb-untimed' or 'none', or
                // 'unavailable' when its RG-CB could not start and the side plays without the band, 'fallback' when its
                // RG-CB failed during the round and the side played on without the band from that move (ppsBandFallback).
                ...(id in ppsBand ? { ppsBandAuto: ppsBand[id] } : {}),
                // REAL SPAWN (present only while ON): every round of this route ends by the real spawn, a turn match included, so a side
                // keeps it whatever the settings above change.
                ...(parameters[id].realSpawnEnabled === true ? { realSpawn: true } : {}),
                // CRISIS PACE (present only where it applies): locks before the nominal PPS deadline, the frames they
                // were early by, and the frames banked by locking after it.
                ...(crisisPace[id] ? { crisisPace: { earlyLocks: 0, earlyFrames: 0, savedFrames: 0 } } : {}),
                // PER-MOVE BUDGET (present only while ON): the per-move limits the core's searches reported, as tiers of
                // SELECTION LIMIT (half, same, double); a rerank runs no search and is not counted.
                ...(parameters[id]?.perMoveBudgetEnabled === true ? { perMoveBudget: { half: 0, same: 0, double: 0 } } : {}),
                // The experimental network bot (present only on its side): how it computes, its answers and the visits in them,
                // the searches that the time ended, those given less time because a natural lock was near (`timeShortened`) and
                // those taken back, the requests with an assumed opponent, the pieces it
                // gave no input for (HOLD already used, a board its search has no place for, no candidate left, none
                // that the planner reached), and the moves of its answers that the engine cannot lock. `noKeyLocks`: the pieces
                // that gravity locked without an input, by where the bot was with them at that moment: waiting for the
                // search's answer, planning the route of an answer, a plan that came too late for its first input (the
                // planner's stale: natural-lock), an answer without a playable move, none that the planner reached, or none of these.
                ...(id in network ? { network: { backend: network[id].backend, moves: 0, visits: 0, lastVisits: null, timeCuts: 0, timeShortened: 0, searchMs: 0,
                  cancelled: 0, assumedScreens: 0, noInput: { hold: 0, unplayable: 0, candidates: 0, unreached: 0 }, skippedMoves: 0,
                  noKeyLocks: { searching: 0, planning: 0, lapsed: 0, noMove: 0, unreached: 0, other: 0 } } } : {}),
                resolutionOutcomes: { preferred: 0, fallback: 0, notFound: 0, stale: 0 },
                // Of the locks under a PPS LIMIT (`pacedLocks`), those after their deadline frame and those before it (`earlyLocks`:
                // gravity would have locked the piece, or did). An early lock is not paid back, so the side then runs ahead of its PPS LIMIT.
                fallbackReasons: {}, pacedLocks: 0, deadlineExceededLocks: 0, earlyLocks: 0, paceAlignAttempts: 0, paceAlignedStarts: 0,
                ...(rg[id] ? { rg: { decisions: 0, applicable: 0, changed: 0, cached: 0, unplaced: 0, ms: 0, cachedMs: 0, reasons: {},
                  ...(rg[id].balanced ? { mode: 'rg-cb', cbInvoked: 0, cbChanged: 0 } : {}),
                  ...(rg[id].wait === 'block' ? {} : { wait: rg[id].wait, ready: 0, notReady: 0, seen: {} }) } } : {}) }])),
            handicap: handicapTerrain === null
              ? { id: HANDICAP_GARBAGE_ID, enabled: false }
              : handicapRecord({ seed: body.seed, columnHeights: handicapTerrain, appliedTo: humanSide }),
            config: { seed: body.seed, firstTo: body.firstTo ?? 1, fairComparison: false, timeProgression,
              // Present only while NO GRAVITY applies.
              ...(requestedGravity || turnMatch.enabled ? {} : { naturalGravity: false }),
              // Present only while NETWORK DELAY applies.
              ...(networkDelay === null ? {} : { networkDelay }),
              maxTurns: body.maxTurns ?? null, stallLock: stallPenalty,
              turnMatch: { ...turnMatch },
              handicap: { id: HANDICAP_GARBAGE_ID, enabled: handicap.enabled },
              // Present only for a round that starts from a position.
              ...(startPositions === null ? {} : { startPosition: startPositionRecord(startPositions) }) } };
          rgOwner.session = current;
          // Each bot side's sessions start now, under the keys their first decision opens (decideF14 for an F14-core
          // bot, propose with this SELECTION LIMIT otherwise). The start does not wait for them, so it answers as before;
          // the first decision awaits the same entry, and starting the worker and loading its engine overlap whatever
          // comes before it (the 1P countdown, the first step). A failed start is met by the first decision as before.
          if (typeof runtime.prepareSessions === 'function') {
            void runtime.prepareSessions({ sessions: IDS.filter(id => types[id] !== 'human').map(id => {
              const sessionKey = current.keys[IDS.indexOf(id)];
              // `threaded`: the profile will ask for helper threads (MULTITHREAD ON), so the session uses the threaded WASM.
              if (id in network) return { sessionKey, type: types[id], plannerOnly: true };
              return F14_CORE_TYPES.has(types[id]) ? { sessionKey, type: types[id], f14: true, threaded: parameters[id].multithreadEnabled === true }
                : { sessionKey, type: types[id], f14: false, inputCandidates: INPUT_CANDIDATE_TYPES.has(types[id]),
                  selectionLimit: parameters[id].selectionEnabled ? parameters[id].selectionLimit : null };
            }) }).catch(() => {});
          }
          return ok(view(current));
          } catch (error) {
            // A start that fails after its pools started (a bad seed, a replaced round) closes them.
            if (current?.sessionId === sessionId) current = null;
            await closeRgPools({ rgPools });
            throw error;
          }
        }
        const session = current;
        if (!session) throw new Error('match-not-started');
        if (requestedSession !== null && requestedSession !== session.sessionId) throw new Error('match-replaced');
        if (method === 'POST' && body.sessionId !== session.sessionId) throw new Error('match-replaced');
        if (method === 'POST' && path === '/api/input-match/close') {
          session.closed = true;
          current = null;
          generation++;
          abandonAsks(session);
          await runtime.closeSessions({ sessionKeys: session.keys });
          await closeRgPools(session);
          return ok({ closed: true });
        }
        if (method === 'POST' && path === '/api/input-match/step') {
          if (session.failure) throw new Error(session.failure);
          if (session.round.status !== 'active') return ok(view(session));
          const target = body.frame;
          if (!Number.isSafeInteger(target) || target < session.round.frame || target > session.round.frame + 120 || target > 1000000) {
            throw new Error('input tick frame must advance by at most 120 frames');
          }
          const events = body.inputs ?? [];
          if (!Array.isArray(events) || events.length > 512 || (events.length && session.types.left !== 'human') ||
            events.some((event, index) => !Number.isSafeInteger(event.frame) || event.frame < session.round.frame || event.frame >= target ||
              (index > 0 && event.frame < events[index - 1].frame) || !['keydown', 'keyup'].includes(event.type) ||
              !KEYS.has(event.data?.key) || !Number.isFinite(event.data.subframe) || event.data.subframe < 0 || event.data.subframe >= 1 ||
              (index > 0 && event.frame === events[index - 1].frame && event.data.subframe < events[index - 1].data.subframe))) throw new Error('invalid or stale human input');
          let cursor = 0;
          while (session.round.frame < target && session.round.status === 'active') {
            const frame = session.round.frame;
            const inputs = {};
            for (const id of IDS) {
              if (session.types[id] === 'human') continue;
              const incoming = session.round.publicIncoming(id);
              const incomingChanged = session.incomingObserved[id] && !sameIncoming(incoming, session.incomingObserved[id]);
              if (incomingChanged) {
                session.diagnostics[id].incomingChanges++;
                session.incomingWait[id] ??= frame;
              }
              // H1: the threat the next piece's speculative RG was prepared under follows the opponent's B2B.
              let threatChanged = false;
              if (session.rg[id]?.h1 === true) {
                const rows = rgH1SpikeRows(opponentThreat(session, id).opponentB2b);
                // Once the piece's decision is requested its speculative RG keeps the request's count (`h1Threat`), so a
                // later opponent lock never reaches that decision, not even by evicting a queued computation.
                threatChanged = id in session.h1Rows && session.h1Rows[id] !== rows && !session.speculations[id]?.h1Threat;
                session.h1Rows[id] = rows;
              }
              if (incomingChanged || threatChanged) {
                // The next piece's speculative RG guessed its incoming rows from this piece's: guess again.
                const speculation = session.speculations[id];
                if (session.rg[id] && speculation?.resolved && speculation.rgBasis?.currentRequest) {
                  const current = speculation.rgBasis.currentRequest;
                  prepareSpeculativeRg(session, id, speculation, { ...current, selector: { ...current.selector, incoming: structuredClone(incoming) } });
                }
              }
              session.incomingObserved[id] = incoming;
              if (session.fresh[id]) dropStaleIncomingPlan(session, id, incoming, frame);
              adopt(session, id);
              const plan = session.plans[id];
              if (plan) inputs[id] = plan.events.filter(event => event.frame === frame);
              else if (dropSubstitutesGravity(session, id)) {
                inputs[id] = ['keydown', 'keyup'].map(type => ({ frame, type, data: { key: 'hardDrop', subframe: 0 } }));
              }
              if (session.incomingWait[id] !== undefined && inputs[id]?.some(event => event.type === 'keydown')) {
                const waited = frame - session.incomingWait[id];
                const stats = session.diagnostics[id];
                stats.incomingWaitSamples++;
                stats.incomingWaitFrames += waited;
                stats.incomingWaitMaxFrames = Math.max(stats.incomingWaitMaxFrames, waited);
                delete session.incomingWait[id];
              }
            }
            if (session.types.left === 'human') {
              inputs.left = [];
              while (cursor < events.length && events[cursor].frame === frame) inputs.left.push(events[cursor++]);
              // Out of turn, the hard drop is the one input a turn match has to
              // withhold: with gravity off it is the only thing that can lock a
              // piece. Both halves of the press are dropped so the Engine keeps
              // no half-held key, and the next in-turn press works normally.
              if (!turnAllowsLock(session, 'left')) {
                inputs.left = inputs.left.filter(event => event.data.key !== 'hardDrop');
              }
              if (session.stallPenalty.forcedLockPending) {
                // The referee owns the deadline. A release/press pair makes
                // the forced hard drop independent of the browser's held-key
                // state, while later same-frame user inputs remain available
                // to the newly spawned piece.
                inputs.left.unshift(
                  { frame, type: 'keyup', data: { key: 'hardDrop', subframe: 0 } },
                  { frame, type: 'keydown', data: { key: 'hardDrop', subframe: 0 } },
                );
              }
            }
            try {
              session.round.tick(inputs);
              for (const id of IDS) {
                // Only a new settled lock can change the last one: read (and copy) it only then.
                const locks = session.round.lockCount(id);
                if (locks === session.lockCounts[id]) continue;
                session.lockCounts[id] = locks;
                const lock = session.round.refereeLastLock(id);
                if (!lock || lock.pieceIndex === session.lastLock[id]) continue;
                session.lastLock[id] = lock.pieceIndex;
                const plan = session.plans[id];
                if (plan) assertInputPlanLock(plan.lock, lock);
                if (session.types[id] === 'human' && session.stallPenalty.enabled) {
                  if (session.stallPenalty.forcedLockPending) {
                    session.stallPenalty.forcedLockPending = false;
                  } else if (session.stallPenalty.penalty === 'penalty-line') {
                    session.stallPenalty.rows = session.round.refereeStallPenaltyRows(id);
                  }
                  session.stallPenalty.dueFrame = lock.frame + 60 / session.stallPenalty.pps;
                } else if (session.types[id] !== 'human') {
                  const parameters = session.parameters[id];
                  // A turn match has no pace: the opponent's lock is what
                  // releases the next one, so no PPS deadline is claimed.
                  const interval = paceInterval(session, id);
                  const due = session.paceDeadline[id] ?? interval;
                  session.paceDeadline[id] = (lock.frame !== paceFrame(due) ? lock.frame : due) + interval;
                  const stats = session.diagnostics[id];
                  // CRISIS PACE aims at its own frame, so a lock is late only after that frame, and early only before it.
                  const target = session.paceTarget[id] ?? paceFrame(due);
                  delete session.paceTarget[id];
                  if (session.crisisPace[id]) {
                    const bank = session.paceBank[id] ?? 0;
                    session.paceBank[id] = crisisPaceBank({ bank, interval, lockFrame: lock.frame, nominalFrame: paceFrame(due) });
                    if (lock.frame < paceFrame(due)) {
                      stats.crisisPace.earlyLocks++;
                      stats.crisisPace.earlyFrames += paceFrame(due) - lock.frame;
                    } else stats.crisisPace.savedFrames += session.paceBank[id] - bank;
                  }
                  if (parameters.ppsEnabled !== false && !session.turnMatch.enabled) {
                    stats.pacedLocks++;
                    if (lock.frame > target) stats.deadlineExceededLocks++;
                    else if (lock.frame < target) stats.earlyLocks++;
                  }
                  if (plan) {
                    stats.plannedLocks++;
                    const selection = session.selections[id];
                    if (selection?.adoptionRank > 0) {
                      stats.fallbackLocks++;
                      if (selection.fallback) stats.lastFallback = { ...structuredClone(selection.fallback),
                        pieceIndex: lock.pieceIndex, frame: lock.frame };
                    }
                  } else {
                    stats.naturalLocks++;
                    // Counted here and not when the answer comes: this lock may end the round. Without gravity it was a hard drop.
                    if (session.network[id] && session.round.naturalGravity) stats.network.noKeyLocks[noKeyLockStage(session, id)]++;
                  }
                }
                delete session.plans[id];
                delete session.selections[id];
                delete session.ready[id];
                delete session.proposals[id];
                delete session.cachedPlans[id];
                delete session.incomingWait[id];
                delete session.naturalLockChecks[id];
                delete session.networkStages[id];
                // The piece the network bot was still thinking about is gone.
                session.asks[id]?.cancel();
              }
              if (session.maxTurns !== null && Object.values(session.lastLock).some(index => index + 1 >= session.maxTurns) && session.round.status === 'active') {
                throw new Error('MAX TURNS reached before top-out; unfinished rounds cannot be exported as .ttrm');
              }
              applyDueStallPenalty(session);
            } catch (error) { session.failure = error.message; void closeRound(runtime, session); throw error; }
          }
          for (const id of IDS) schedule(session, id);
          if (session.round.status === 'complete') void closeRound(runtime, session);
          return ok(view(session));
        }
        if (method === 'GET' && ['/api/input-match/round', '/api/input-match/ttrm'].includes(path)) {
          if (session.failure || session.round.status !== 'complete') throw new Error('only a completed valid input round can be saved');
          // A round the consumed input log cannot reproduce: an externally
          // applied start position or penalty floor. It stays valid to play and
          // to score, and its receipt says why no `.ttrm` is offered.
          const replayDisabled = session.turnMatch.enabled ? 'turn-match'
            : session.stallPenalty.enabled ? 'stall-penalty'
            : session.handicap.enabled ? 'handicap-garbage'
            : session.startPosition.enabled ? 'start-position' : null;
          if (replayDisabled !== null) {
            if (path.endsWith('/ttrm')) {
              throw new Error(replayDisabled === 'turn-match'
                ? 'turn match rounds cannot be saved as .ttrm'
                : replayDisabled === 'stall-penalty'
                  ? 'STALL PENALTY rounds cannot be saved as .ttrm'
                  : replayDisabled === 'handicap-garbage' ? '1P handicap rounds cannot be saved as .ttrm'
                  : 'rounds started from a replay position cannot be saved as .ttrm');
            }
            const receipt = session.round.refereeView();
            return ok({ index: 0, startFrame: 0, endFrame: session.round.frame, status: 'ok',
              result: { winnerId: receipt.terminal?.winnerId ?? null,
                reasons: Object.fromEntries(IDS.map(id => [id, receipt.terminal?.winnerId === id
                  ? 'winner' : receipt.terminal?.reason ?? 'unknown'])) },
              players: [], handicap: session.handicap.enabled ? structuredClone(session.handicap) : null,
              replayDisabled });
          }
          if (!session.saved) {
            // A receipt: the verified `.ttrm` and its ReplayIR header. The writer has replayed the file through the
            // pinned Engine under the input profile and matched its locks, garbage, statistics and terminal state.
            // The general ReplayIR import (another queue configuration, aggregate check only) is not repeated here:
            // the browser keeps only `executedTtrm`, and the REPLAY tab imports that text when it opens it.
            const output = buildExecutedInputTtrm(session.round);
            session.saved = { round: { ...replayRoundSummary(parseTtrm(output.text).replay.rounds[0], 0),
              players: [], status: 'ok', executedTtrm: output }, output };
          }
          return ok(path.endsWith('/round') ? session.saved.round : session.saved.output);
        }
        return { status: 404, body: { error: 'not-found' } };
      } catch (error) { return { status: 409, body: { error: error.message } }; }
    },
  };

  // PPS BAND AUTO chose RG-CB for this side and it failed during the round: from now on the side plays with the
  // parameters it has with the band off (Sold Slear 1.5), its pool is closed, and its statistics record the move. A round
  // that fell back mixes two forms, so its statistics say `ppsBandAuto: 'fallback'` instead of the band's form. False when
  // the band did not choose the side's RG (RG or RG-CB turned on by itself): that failure still fails the round. False
  // too once the round is over: closing its pools rejects the searches still running, which is no failure of the band.
  function bandFallback(session, id, error) {
    if (!(id in (session.unbanded ?? {})) || !live(session)) return false;
    if (session.rg[id] === null) return true;
    session.rg[id] = null;
    session.parameters[id] = session.unbanded[id];
    session.fresh[id] = freshFor(session.parameters, id);
    const pool = session.bandPools[id];
    session.rgPools = session.rgPools.filter(p => p !== pool);
    void Promise.resolve().then(() => pool.close()).catch(() => {});
    const stats = session.diagnostics[id];
    stats.ppsBandAuto = 'fallback';
    stats.ppsBandFallback = { atTurn: session.round.lockCount(id), frame: session.round.frame,
      reason: error instanceof Error ? error.message : String(error) };
    return true;
  }
  function live(session) { return current === session && !session.closed && !session.failure && session.round.status === 'active'; }
  function applyDueStallPenalty(session) {
    const stall = session.stallPenalty;
    if (!stall.enabled || stall.forcedLockPending || session.round.status !== 'active' ||
        session.round.frame < paceFrame(stall.dueFrame)) return;
    const result = session.round.applyStallPenalty('left', stall.penalty);
    stall.rows = result.rows;
    stall.dueFrame = session.round.frame + 60 / stall.pps;
    if (stall.penalty === 'forced-lock' && session.round.status === 'active') stall.forcedLockPending = true;
  }
  /* Both no-input outcomes below wait for gravity to lock the piece where it
     stands. A turn match and NO GRAVITY switch gravity off, so that lock would
     never come and a bot with no placement left could never top out. The piece
     is hard-dropped instead, on the bot's own turn or, under NO GRAVITY, at the
     piece's PPS deadline (at once with PPS off): the same straight-down resting
     place a natural lock reaches, so a piece with nowhere to go below the
     ceiling ends the round exactly as it would with gravity on. */
  function dropSubstitutesGravity(session, id) {
    if (session.round.naturalGravity || !turnAllowsLock(session, id) ||
        session.jobs[id] || session.ready[id]) return false;
    const proposed = session.proposals[id];
    if (!session.pathWaits[id] && proposed?.status !== 'no-input') return false;
    const turn = session.turnMatch.enabled;
    if (!turn && session.round.frame < (session.paceTarget[id] ?? nominalDueFrame(session, id))) return false;
    const latest = session.round.publicState(id);
    const identity = pieceIdentity(latest);
    if (session.pathWaits[id] && equal(session.pathWaits[id], identity)) return true;
    // Under NO GRAVITY the same piece is enough: incoming rows alone make no placement possible, and waiting for an
    // answer on the present ones would hold the piece past its deadline for as long as rows keep arriving.
    return proposed?.status === 'no-input' && equal(proposed.identity, identity) &&
      (!turn || equal(proposed.state, nativeInputState(latest.decision, session.parameters[id], session.types[id])));
  }
  /** Frames between two locks at the side's PPS LIMIT; 0 without a pace (PPS off, or a turn match). */
  function paceInterval(session, id) {
    const parameters = session.parameters[id];
    return session.turnMatch.enabled || parameters.ppsEnabled === false ? 0 : 60 / parameters.pps;
  }
  /** The frame the side's PPS LIMIT lets its present piece lock at, before CRISIS PACE moves it. */
  function nominalDueFrame(session, id) {
    return paceFrame(session.paceDeadline[id] ?? paceInterval(session, id));
  }
  function dropStaleIncomingPlan(session, id, incoming, frame) {
    const ready = session.ready[id];
    if (!ready || ready.status !== 'planned' || !F14_CORE_TYPES.has(session.types[id]) ||
        sameIncoming(incoming, ready.boundary.decision.incoming) || ready.startFrame - frame < session.fresh[id].leadFrames) return;
    const piece = session.round.publicState(id).decision.lockTime.piecesPlaced;
    const count = session.freshRedecisions[id]?.piece === piece ? session.freshRedecisions[id].count : 0;
    if (count >= session.fresh[id].maxPerPiece) return;
    session.freshRedecisions[id] = { piece, count: count + 1 };
    session.diagnostics[id].incomingRedecisions++;
    delete session.ready[id];
  }
  function adopt(session, id) {
    const ready = session.ready[id];
    if (!ready) return;
    const frame = session.round.frame;
    if (frame < ready.startFrame) return;
    delete session.ready[id];
    const late = frame !== ready.startFrame;
    const current = session.round.publicState(id);
    // A negative forecast keeps the exact boundary: it is replanned, never
    // turned into a wait or a stop, after any public change.
    const matches = ready.status === 'planned'
      ? equal(withoutIncoming(current), withoutIncoming(ready.boundary))
      : equal(current, ready.boundary);
    if (late || !matches) {
      session.diagnostics[id][late ? 'lateResponses' : 'publicStateMismatches']++;
      session.misses[id] = (session.misses[id] ?? 0) + 1;
      return;
    }
    // Negative forecasts are just as state-dependent as executable plans.
    // Adopt a negative result only at the exact public boundary evaluated.
    if (ready.status === 'not-found') {
      const attempts = ready.attempts ?? [];
      const outOfBudget = attempts.length > 0 && attempts.every(attempt => attempt.status === 'not-found' &&
        ['node-budget', 'time-budget', 'frame-budget'].includes(attempt.reason));
      // The network bot's piece falls while it thinks, so a pose it chose may be out of reach by now: it waits whatever the reason.
      if (outOfBudget || session.network[id]) {
        session.pathWaits[id] = structuredClone(pieceIdentity(session.round.publicState(id)));
        const stats = session.diagnostics[id];
        if (outOfBudget) {
          stats.pathBudgetWaits++;
          stats.lastPathBudgetWait = { frame, attempts: structuredClone(attempts) };
        }
        if (session.network[id]) {
          stats.network.noInput.unreached++;
          session.networkStages[id].at = 'unreached';
        }
        session.misses[id] = 0;
        return;
      }
      const reasons = [...new Set((ready.attempts ?? []).map(attempt => attempt.reason ?? attempt.status))].join(', ') || 'no admitted target';
      session.failure = `CC2 input path not found; match stopped · ${id.toUpperCase()} ${session.types[id]} · frame ${frame} · ${reasons}`;
      void closeRound(runtime, session);
      throw new Error(session.failure);
    }
    if (!equal(current.decision.incoming, ready.boundary.decision.incoming)) {
      session.diagnostics[id].incomingStaleAdoptions++;
      if (session.fresh[id] && current.decision.incoming?.dueThisLockRows !== ready.boundary.decision.incoming?.dueThisLockRows) {
        session.diagnostics[id].incomingStaleDueAdoptions++;
      }
    }
    session.plans[id] = ready.plan;
    session.selections[id] = ready.selection;
    session.misses[id] = 0;
  }
  // Selection budgets only: a THINK TIME search started early would get more
  // time than the budget. Null when the next `start` cannot be known yet.
  function speculationRequest(session, id, decision, payload, decided, parameters) {
    if (typeof runtime.speculateF14 !== 'function' || payload.profile.budget.mode !== 'selection') return null;
    try {
      const next = predictChampionNextRequest(decision, payload.request, decided, {
        profile: payload.profile,
        queueDepth: parameters.queueDepth,
        queueRefillsByBag: INPUT_EXECUTION_PROFILE.id === 's2-input-execution/2',
        // The queue-prefix rerank came after profile-B and is not offered to it.
        queuePrefixSpeculation: queuePrefixSpeculation(id) && payload.profile.profileId !== PROFILE_B_PROFILE_ID,
        clearSpeculation: session.clearSpeculation[id] === true && payload.profile.profileId !== PROFILE_B_PROFILE_ID,
        publicBagState: publicBagState(id),
      });
      const marked = next && decision.incoming.dueThisLockRows > 0 ? { ...next, dueClear: true } : next;
      return marked && { ...marked, request: withRootValues(session, id, marked.request) };
    } catch {
      return null;
    }
  }
  // RG's choice first; a choice the moves do not hold (HOLD spent on a replan)
  // keeps the core's order and is counted.
  function rgOrdered(session, id, moves, rgResult) {
    if (rgResult?.choice == null) return moves;
    const ordered = rgInputMoves(moves, rgResult.choice);
    if (ordered === null) { session.diagnostics[id].rg.unplaced++; return moves; }
    session.diagnostics[id].rg.changed++;
    return ordered;
  }
  // Runs once this piece is planned on the core's selection, so its own rerank
  // basis is no longer needed. Failure only loses the head start.
  function prepareSpeculativeRg(session, id, speculation, currentRequest) {
    const response = speculation.resolved;
    speculation.rgBasis = { ...speculation.rgBasis, currentRequest };
    session.rg[id].prepare(rgGuessIncoming(speculation.request, currentRequest, speculation.rgBasis.placement),
      response, response.diagnostics?.rootChildValues ?? null, ...(session.rg[id].h1 ? [speculation.h1Threat ?? opponentThreat(session, id)] : []));
  }
  function speculate(session, id, sessionKey, type, proposed) {
    const { request, queuePrefix, dueClear = false } = proposed.next;
    proposed.next = null;
    // A side that PPS BAND AUTO gave up since this request was built may search with another profile now; the next piece then decides afresh.
    if (session.diagnostics[id].ppsBandFallback && !equal(request.execution, withProfileOverrides(id, createChampionProfile(session.parameters[id], type)))) return;
    const speculation = { start: request.start, execution: request.execution, queuePrefix, dueClear,
      ...(session.rg[id] && proposed.rgBasis ? { request, rgBasis: { placement: proposed.rgBasis.placement } } : {}) };
    session.speculations[id] = speculation;
    session.diagnostics[id].championSpeculations++;
    if (dueClear) session.diagnostics[id].championClearSpeculations++;
    // The learned rule's listing for the predicted next piece (only a
    // learned-rule client created with `prelist` has it). This piece's RG decision is already made.
    if (session.rg[id]) session.rg[id].prelist(request.selector);
    speculation.response = runtime.speculateF14({ sessionKey, type, engine: { botType: type, engineId: type }, request,
      profile: request.execution, inputSpeculation: queuePrefix >= 1 });
    speculation.response
      .then(response => {
        if (response?.status === 'move') tallyPerMoveBudget(session.diagnostics[id]?.perMoveBudget, request, response);
        if (response?.status !== 'move') { if (session.speculations[id] === speculation) delete session.speculations[id]; }
        // RG on the speculative answer, while this piece is still being moved, under the incoming rows this
        // piece's lock leaves; again whenever this piece's incoming rows change (step loop).
        else if (session.rg[id] && live(session) && proposed.rgBasis) {
          speculation.resolved = response;
          prepareSpeculativeRg(session, id, speculation, proposed.rgBasis.request);
        }
      },
        () => { if (session.speculations[id] === speculation) delete session.speculations[id]; });
  }
  // The experimental network bot's decision for the piece of `decision`: `{ status: 'no-input' }`, `{ moves, preferredWitness, winRate }`,
  // or null when the question was taken back. What it is asked is read here, before the first await: the opponent's screen is
  // that of the frame `decision` was made in. `initial` is the side's public state of that frame: whether its last lock cleared
  // lines, and how long the piece has before gravity locks it.
  async function networkDecision(session, id, decision, initial, interval) {
    const stats = session.diagnostics[id].network, parameters = session.parameters[id], { lastWasClear } = initial.movement;
    const none = (reason, evidence) => { stats.noInput[reason]++; return { status: 'no-input', evidence: { reason, ...evidence } }; };
    if (decision.pieces.holdAvailable !== true) return none('hold');
    const { request, assumed } = matchRequest({ decision, lastWasClear, opponentScreen: session.round.opponentScreenObservation(id),
      sent: session.round.recentSentRows(id), timeProgression: session.round.timeProgression, arm: armOf(parameters.visits), nextPieces: parameters.nextPieces });
    if (assumed) stats.assumedScreens++;
    const thinkMs = !parameters.thinkTimeEnabled ? null
      : interval === 0 ? parameters.thinkMs : realtimeCc2ThinkMs({ thinkMs: parameters.thinkMs, stepFrames: interval });
    const ms = thinkMs === null ? null : searchMsBeforeNaturalLock(session, id, initial, thinkMs);
    if (ms !== thinkMs) stats.timeShortened++;
    const asked = session.network[id].ask(request, { visits: parameters.visits, ms });
    // Whether this round took the question back: an answer that says so without that is none.
    let takenBack = false;
    const question = { cancel() { takenBack = true; asked.cancel(); }, abandon() { takenBack = true; asked.abandon(); } };
    session.asks[id] = question;
    let answer;
    try { answer = await asked.answer; }
    finally { if (session.asks[id] === question) delete session.asks[id]; }
    const form = networkAnswerForm(answer, takenBack);
    if (form === 'cancelled') { stats.cancelled++; return null; }
    if (form === 'cannotHandle') return none('unplayable', { board: answer.cannotHandle });
    const { moves, witness, skipped } = networkMoves(answer, decision, lastWasClear);
    stats.moves++;
    stats.visits += answer.visits;
    stats.lastVisits = answer.visits;
    stats.searchMs += answer.ms;
    stats.skippedMoves += skipped;
    if (answer.cut) stats.timeCuts++;
    return moves.length === 0 ? none('candidates')
      // A question that was taken back may still have been answered with a move: its evaluation is not shown.
      : { moves, preferredWitness: structuredClone(witness), winRate: takenBack ? null : winRate(answer.winRate) };
  }
  function schedule(session, id) {
    if (!live(session) || session.types[id] === 'human' || session.jobs[id] || session.plans[id] || session.ready[id]) return;
    // The bot is released by the opponent's lock, never by a timer, so a turn
    // it does not own is not planned for at all.
    if (!turnAllowsLock(session, id)) return;
    if ((session.misses[id] ?? 0) > 30) {
      session.failure = 'input planning repeatedly missed its live boundary';
      void closeRound(runtime, session);
      return;
    }
    const initial = session.round.publicState(id);
    // Gravity and wall-clock progress alone must not retry an exhausted search
    // or a forecast that already proved a natural lock precedes input.
    // A natural lock or changed board/piece/chain admits a fresh attempt.
    if (session.pathWaits[id]) {
      if (equal(session.pathWaits[id], pieceIdentity(initial))) return;
      delete session.pathWaits[id];
    }
    const type = session.types[id];
    const parameters = session.parameters[id];
    const interval = paceInterval(session, id);
    let dueFrame = session.turnMatch.enabled ? session.round.frame : nominalDueFrame(session, id);
    // CRISIS PACE moves the frame this piece aims to lock at, from the board and incoming rows it is decided on.
    if (session.crisisPace[id]) {
      dueFrame = crisisPaceDueFrame({ nominalFrame: dueFrame, interval, bank: session.paceBank[id] ?? 0,
        crisis: isCrisisPaceBoard(initial.decision) });
      session.paceTarget[id] = dueFrame;
    }
    // Forecast is bounded to 120 frames. Slow PPS limits wait without spending
    // worker time repeatedly forecasting the same distant deadline — unless
    // natural gravity will lock the piece within the forecast window, in which
    // case schedule now so the bot places it before gravity locks it idle.
    if (dueFrame > session.round.frame + 120) {
      if (!session.round.naturalGravity) return;
      const horizon = session.round.frame + 120;
      const pieceId = pieceIdentity(initial);
      const cachedCheck = session.naturalLockChecks[id];
      if (cachedCheck && equal(cachedCheck.identity, pieceId) && cachedCheck.safeFrame === null &&
          session.round.frame < cachedCheck.checkedUntil - 60) return;
      const safeFrame = lastSafeFrameBeforeNaturalLock(initial.decision, initial.movement, horizon,
        { timeProgression: session.round.timeProgression, naturalGravity: true });
      session.naturalLockChecks[id] = { identity: structuredClone(pieceId), checkedUntil: horizon, safeFrame };
      if (safeFrame === null) return;
      dueFrame = safeFrame;
    }
    const sessionKey = session.keys[IDS.indexOf(id)];
    const decision = lockTimeDecision(session, id, initial, dueFrame);
    const state = nativeInputState(decision, parameters, type);
    const identity = pieceIdentity(initial);
    // This piece's own record: a job that outlives its piece writes to one that nothing reads any more.
    const stage = session.network[id] ? session.networkStages[id] ??= { at: null } : null;
    // H1: the opponent's B2B at this request (read now, at the frame of `initial`, before any await).
    const threat = opponentThreat(session, id);
    // The speculation that may serve this request keeps this count from now on (see the step loop).
    const servedBy = session.speculations[id];
    if (threat !== undefined && servedBy?.request?.selector?.time?.piecesPlaced === initial.decision.lockTime.piecesPlaced) servedBy.h1Threat = threat;
    // The turn and the frame of the position that is decided now, for its evaluation.
    const at = { turn: initial.decision.lockTime.piecesPlaced + 1 - session.placedBefore[id], frame: session.round.frame };
    const work = (async () => {
      // Reuse only the current piece's proposals for exactly the same native
      // input. Incoming row counts remain in the key; when only they change,
      // the champion can reuse its completed search and rerank its result.
      let proposed = session.proposals[id];
      const canRerank = F14_CORE_TYPES.has(type) && proposed?.coreDecision === true &&
        equal(proposed.identity, identity) &&
        equal(nativeInputStateWithoutIncoming(proposed.state), nativeInputStateWithoutIncoming(state));
      if (proposed && equal(proposed.identity, identity) && equal(proposed.state, state)) {
        if (proposed.status === 'no-input') return;
        session.diagnostics[id].replans++;
      } else {
        delete session.proposals[id];
        const decisionStarted = now();
        const savedState = structuredClone(state);
        let response;
        const external = externalDecision(id);
        if (external !== null) {
          // The session INPUT planning resolves on (prepareSessions skips a key that is already open).
          await runtime.prepareSessions({ sessions: [{ sessionKey, type, f14: true }] });
          if (!live(session)) return;
          const answer = await external({ decision: structuredClone(decision), queueDepth: parameters.queueDepth,
            opponentB2b: session.round.publicB2b(IDS.find(other => other !== id)) });
          if (!Array.isArray(answer?.moves)) throw new Error('external INPUT decision returned no move list');
          proposed = answer.moves.length === 0 ? { identity, state: savedState, status: 'no-input', evidence: structuredClone(answer.evidence ?? null) }
            : { identity, state: savedState, moves: structuredClone(answer.moves) };
        } else if (session.network[id]) {
          const decided = await networkDecision(session, id, decision, initial, interval);
          if (decided === null) return;
          const { winRate: value = null, ...move } = decided;
          proposed = { identity, state: savedState, ...move, evaluation: { ...at, value } };
        } else if (F14_CORE_TYPES.has(type)) {
          // The same SELECTION / THINK TIME / QUEUE DEPTH the other CC2 bots
          // take here; THINK TIME is fitted to the pace like theirs.
          const profile = withProfileOverrides(id, createChampionProfile({ ...parameters, thinkMs: !parameters.thinkTimeEnabled ? parameters.thinkMs
            : session.turnMatch.enabled || parameters.ppsEnabled === false ? parameters.thinkMs
              : realtimeCc2ThinkMs({ thinkMs: parameters.thinkMs, stepFrames: interval }) }, type));
          const payload = { sessionKey, type, engine: { botType: type, engineId: type },
            request: withRootValues(session, id, createChampionInputRequest(championVisibleState(decision, parameters.queueDepth),
              { requestId: `f14-input-${++session.f14Requests}`, profile, queueDepth: parameters.queueDepth,
                ...(publicBagState(id) ? { bagState: 'public-below-14', publicQueue: [initial.decision.pieces.current,
                  ...initial.decision.pieces.known].filter(piece => piece != null) } : {}) })),
            profile };
          let decided;
          let usedRerank = false;
          // The search a rerank serves: its root child values are what RG reads (a rerank answer has none).
          const previousRoot = proposed?.rootChildValues ?? null;
          // A search already run for this piece while the previous one was
          // being moved serves it when `start` came true; the core checks
          // that and reranks from this request, exactly as a fresh decision.
          const speculated = session.speculations[id];
          const speculationHit = isChampionInputSpeculationHit(speculated, payload.request);
          // An incoming-only rerank of a piece served by a queue-prefix search
          // still finds that search in the core when nothing ran since (the next
          // piece's speculation may already have replaced `speculations`).
          const retainedPrefix = speculationHit ? speculated.queuePrefix : canRerank ? proposed.queuePrefix ?? 0 : 0;
          // The core refuses to rerank a search of another profile: a side that PPS BAND AUTO gave up searches without its PER-MOVE BUDGET.
          if (((canRerank && equal(proposed.execution, profile)) || speculationHit) && typeof runtime.rerankF14 === 'function') {
            try {
              const reranked = await runtime.rerankF14(payload);
              if (!isRerankFallback(reranked)) {
                decided = reranked;
                usedRerank = true;
              }
            } catch (error) {
              if (!isRerankFallback(error)) throw error;
            }
          }
          if (usedRerank) {
            session.diagnostics[id][speculationHit ? 'championSpeculationHits' : 'championReranks']++;
            if (speculationHit && speculated.dueClear) session.diagnostics[id].championClearSpeculationHits++;
          } else {
            // A fresh search replaces what the core retains.
            delete session.speculations[id];
            decided = await runtime.decideF14(payload);
            // An older core refuses the question of the graph before it searches: it is asked without it, from then on always (as in
            // askWithRootValues). A head start or a rerank follows a search, so this is the first request that can meet the refusal.
            if (decided?.status === 'error' && decided.reason === 'invalid-input' && payload.request.diagnostics !== undefined && !session.rg[id]) {
              if (!live(session)) return;
              const { diagnostics: _, ...request } = payload.request;
              payload.request = request;
              decided = await runtime.decideF14(payload);
              if (decided?.status === 'move') session.evaluations.asking(id).refused = true;
            }
            tallyPerMoveBudget(session.diagnostics[id]?.perMoveBudget, payload.request, decided);
          }
          // A prefix answer is accepted only from a rerank of a search known to
          // be a prefix search, and only when the core reports it as one.
          const inputQueuePrefixHit = usedRerank && retainedPrefix >= 1 &&
            Object.hasOwn(decided?.search ?? {}, 'searchedQueueLength');
          assertF14CoreResponse(payload.request, decided, { allowQueuePrefix: inputQueuePrefixHit ? retainedPrefix : 0 });
          championDecisionAudit?.(id, { request: payload.request, response: decided, source: !usedRerank ? 'fresh' : speculationHit ? 'speculation' : 'rerank' });
          let rgResult = null, rgNext = decided, rootChildValues = null;
          if (asksRootValues(session, id) && decided.status === 'move') {
            rootChildValues = !usedRerank ? decided.diagnostics?.rootChildValues ?? null
              : speculationHit ? (await speculated.response)?.diagnostics?.rootChildValues ?? null : previousRoot;
          }
          if (session.rg[id] && decided.status === 'move') {
            const rgStarted = now();
            try { rgResult = await session.rg[id].apply(payload.request, decided, rootChildValues, ...(threat === undefined ? [] : [threat])); }
            catch (error) {
              // PPS BAND AUTO's RG-CB failed: this move keeps the core's choice and the side plays on without the band.
              if (!bandFallback(session, id, error)) throw error;
              rgResult = { applicable: false, reason: 'band-fallback', choice: null, cached: false };
            }
            const d = session.diagnostics[id].rg;
            const rgMs = Math.max(0, now() - rgStarted);
            d.decisions++; d.ms += rgMs;
            if (rgResult.cached) { d.cached++; d.cachedMs += rgMs; }
            if (rgResult.seen) { d.blockSeen ??= {}; d.blockSeen[rgResult.seen] = (d.blockSeen[rgResult.seen] ?? 0) + 1; }
            if (rgResult.applicable) d.applicable++;
            if (rgResult.cbInvoked) d.cbInvoked++;
            if (rgResult.cbTriggered) d.cbChanged++;
            if (rgResult.reason) d.reasons[rgResult.reason] = (d.reasons[rgResult.reason] ?? 0) + 1;
            if (rgResult.wait) { d[rgResult.ready ? 'ready' : 'notReady']++; d.seen[rgResult.wait.seen] = (d.seen[rgResult.wait.seen] ?? 0) + 1; }
            if (rgResult.choice !== null) rgNext = { ...decided, selectedPlacement: rgResult.resolvedChoice.placement };
            if (!live(session)) return;
          }
          // No legal placement is no controller input, as for CC2. The core
          // reports it as root-no-move before search or empty-candidates after
          // it; the champion screen runner counts both as terminal.
          proposed = decided.status === 'root-no-move' || (decided.status === 'error' && decided.reason === 'empty-candidates')
            ? { identity, state: savedState, status: 'no-input', coreDecision: true, execution: profile,
              evidence: { status: decided.status, reason: decided.reason } }
            : { identity, state: savedState, coreDecision: true, execution: profile, moves: rgOrdered(session, id, championInputMoves(decided, {
                ...initial.decision.pieces,
                allowQueuePrefix: inputQueuePrefixHit ? retainedPrefix : 0,
              }), rgResult),
              queuePrefix: inputQueuePrefixHit ? retainedPrefix : 0,
              rootChildValues,
              evaluation: { ...at, value: searchScore(rootChildValues) },
              // What this piece's speculative RG guesses the next piece's incoming rows from.
              ...(session.rg[id] ? { rgBasis: { request: payload.request, placement: rgNext.selectedPlacement ?? null } } : {}),
              // The core's spin witness for its selected move (RG's resolved
              // placement when RG moved another child first); the planner
              // reuses it instead of repeating the public reach search.
              preferredWitness: structuredClone(rgNext.selectedPlacement ?? null),
              next: speculationRequest(session, id, decision, payload, rgNext, parameters) };
        } else try { response = await runtime.propose({ sessionKey, engine: type, state,
          selectionLimit: parameters.selectionEnabled ? parameters.selectionLimit : null,
          thinkMs: !parameters.thinkTimeEnabled ? null : session.turnMatch.enabled || parameters.ppsEnabled === false ? parameters.thinkMs :
            realtimeCc2ThinkMs({ thinkMs: parameters.thinkMs, stepFrames: interval }) });
        } catch (error) {
          const info = error.moveInfo;
          // A searched empty response is no controller input, never a verdict
          // about S2 legality or the winner. Missing/inactive evidence still fails.
          if (error.message !== 'CC2 returned no suggested move' || error.suggestionReceived !== true ||
              !Number.isSafeInteger(info?.selections) || info.selections <= 0 ||
              !Number.isSafeInteger(info.nodes) || info.nodes < 0 ||
              ((info.candidate_values !== undefined || !['cc2-raw', 'cc2-chouhy'].includes(type)) &&
                (!Array.isArray(info.candidate_values) || info.candidate_values.length !== 0)) ||
              typeof info.extra !== 'string' || info.extra.includes('no active bot')) throw error;
          proposed = { identity, state: savedState, status: 'no-input', evidence: structuredClone(info) };
        }
        if (response) proposed = { identity, state: savedState, moves: structuredClone(response.suggestion?.moves ?? response.moves) };
        session.diagnostics[id].decisionMs += Math.max(0, now() - decisionStarted);
      }
      // HOLD already used: nothing was asked, so that is no answer without a move.
      if (stage) stage.at = proposed.status !== 'no-input' ? 'planning' : proposed.evidence.reason === 'hold' ? null : 'noMove';
      // A search of the network may take longer than its idle planning session is kept.
      if (session.network[id] && live(session)) await runtime.prepareSessions?.({ sessions: [{ sessionKey, type, plannerOnly: true }] });
      if (!live(session)) return;
      const latest = session.round.publicState(id);
      if (!equal(identity, pieceIdentity(latest))) return;
      const latestState = nativeInputState(latest.decision, parameters, type);
      // A decision whose incoming rows changed while it ran is still planned:
      // under consecutive garbage, waiting for one on current rows can stall
      // the piece for as long as the rows keep changing.
      if (!equal(nativeInputStateWithoutIncoming(proposed.state), nativeInputStateWithoutIncoming(latestState))) return;
      session.proposals[id] = proposed;
      session.evaluations.put(id, proposed.evaluation);
      if (proposed.status === 'no-input') {
        session.diagnostics[id].noInputResponses++;
        return;
      }
      const request = { id: INPUT_DECISION_REQUEST_ID, sessionKey, type,
        engine: { botType: type, engineId: type }, decision: latest.decision,
        moves: structuredClone(proposed.moves) };
      // The one-frame headroom after a miss (late or mismatched result) applies
      // to this piece only. It is added here, not kept in leadFrames, so an
      // adopted plan does not pass it on to the next piece.
      const leadFrames = inputLeadFrames(session, id);
      // Clamp after adding retry headroom, against the forecast's own boundary.
      const minStartFrame = Math.min(latest.movement.frame + 120, session.round.frame + leadFrames);
      const startFrame = Math.min(latest.movement.frame + 120, Math.max(minStartFrame, dueFrame));
      // The next piece's search starts with this piece's plan: the planner
      // resolves on a worker of its own (local and Pages), so neither waits.
      // Only when the planner then adopts a lower-ranked move (rare) is this
      // search for a position that does not come; the next piece then decides
      // afresh.
      if (proposed.next && earlySpeculation(id)) speculate(session, id, sessionKey, type, proposed);
      const resolveStarted = now();
      const cached = session.cachedPlans[id];
      const clampedAllowed = session.round.naturalGravity && minStartFrame < startFrame;
      const resolved = await runtime.resolveInput({ request, movement: latest.movement, startFrame,
        ...(clampedAllowed ? { minStartFrame } : {}),
        reuse: cached && equal(cached.identity, identity) ? cached.reuse : null,
        preferredWitness: proposed.preferredWitness ?? null,
        timeProgression: session.round.timeProgression, naturalGravity: session.round.naturalGravity });
      if (!live(session)) return;
      const diagnostics = session.diagnostics[id];
      const planningMs = Math.max(0, now() - resolveStarted);
      diagnostics.planningMs += planningMs;
      if (resolved.plan?.reused) diagnostics.inputPlanReuses++;
      if (resolved.status === 'planned' && resolved.selection.adoptionRank === 0 &&
          typeof resolved.targetIdentity === 'string' && equal(identity, pieceIdentity(session.round.publicState(id)))) {
        session.cachedPlans[id] = { identity, reuse: { targetIdentity: resolved.targetIdentity, plan: resolved.plan } };
      }
      // Count completed resolution decisions, including plans discarded later.
      // Consumed locks use separate counters; one piece may be replanned.
      const outcome = resolved.status === 'planned' ? (resolved.selection.adoptionRank > 0 ? 'fallback' : 'preferred') :
        resolved.status === 'stale' ? 'stale' : 'notFound';
      diagnostics.resolutionOutcomes[outcome]++;
      if (outcome === 'fallback') {
        const reason = resolved.selection.fallback?.reason ?? 'unspecified';
        diagnostics.fallbackReasons[reason] = (diagnostics.fallbackReasons[reason] ?? 0) + 1;
      }
      // One frame suffices for a sub-frame job. Keep extra headroom after a
      // miss; exact-boundary adoption still rejects every late result.
      // A busy host may advance several logical frames in one step. Include
      // that observed progress, rather than repeatedly missing with a budget
      // derived only from wall time at an assumed 60 Hz.
      // A late result also counts as a miss below, so its headroom comes from
      // `misses` at the next resolve.
      session.leadFrames[id] = Math.min(120, Math.max(1, Math.ceil(planningMs * 60 / 1000),
        session.round.frame - latest.movement.frame));
      // Late order: after the plan, so the search never delays it (Pages
      // resolved in the same worker), and only on the core's selection.
      if (!earlySpeculation(id) && proposed.next && outcome === 'preferred') speculate(session, id, sessionKey, type, proposed);
      if (resolved.status === 'stale' && resolved.reason === 'natural-lock') {
        // This is expected idle play, not a missed deadline. Bind the wait to
        // the position forecast, never to a new piece reached during the job.
        if (stage) stage.at = 'lapsed';
        const forecastIdentity = pieceIdentity(latest);
        if (equal(forecastIdentity, pieceIdentity(session.round.publicState(id)))) {
          session.pathWaits[id] = structuredClone(forecastIdentity);
          session.misses[id] = 0;
        }
        return;
      }
      const plannedStart = resolved.boundary?.movement?.frame ?? startFrame;
      const validStart = clampedAllowed
        ? Number.isSafeInteger(plannedStart) && plannedStart >= minStartFrame && plannedStart <= startFrame
        : plannedStart === startFrame;
      if (resolved.status === 'stale' || (validStart && session.round.frame > plannedStart)) {
        if (validStart && session.round.frame > plannedStart) session.diagnostics[id].lateResponses++;
        session.misses[id] = (session.misses[id] ?? 0) + 1;
        return;
      }
      if (!['planned', 'not-found'].includes(resolved.status) || !resolved.boundary || !validStart ||
          (resolved.status === 'planned' && resolved.plan?.startedAtFrame !== plannedStart)) {
        throw new Error('invalid input resolution boundary');
      }
      const pending = { ...resolved, startFrame: plannedStart };
      session.ready[id] = pending;
      // PPS LIMIT bounds the lock, not the first input. A plan that needs
      // frames between its first input and its lock (a soft drop) starts that
      // many frames before the deadline when there is room, so it locks at the
      // deadline instead of after it and the next deadline does not slip. The
      // plan above stays ready meanwhile: the same move is planned again from
      // the earlier boundary, off this job, and replaces it only while it is
      // still the pending plan (not adopted, not dropped by FRESH INCOMING),
      // the earlier start is still ahead and it locks the same way, no earlier
      // than the deadline.
      const span = resolved.status === 'planned' ? resolved.plan.lockedAtFrame - resolved.plan.startedAtFrame : 0;
      const earlier = Math.max(dueFrame - span,
        session.round.frame + inputLeadFrames(session, id));
      if (interval > 0 && !session.turnMatch.enabled && plannedStart === startFrame && span > 0 && earlier < startFrame) {
        diagnostics.paceAlignAttempts++;
        const alignStarted = now();
        runtime.resolveInput({ request, movement: latest.movement, startFrame: earlier,
          reuse: { targetIdentity: resolved.targetIdentity, plan: resolved.plan },
          preferredWitness: proposed.preferredWitness ?? null,
          timeProgression: session.round.timeProgression, naturalGravity: session.round.naturalGravity }).then(aligned => {
          if (!live(session)) return;
          diagnostics.planningMs += Math.max(0, now() - alignStarted);
          const lockShape = lock => { const { frame: _frame, ...shape } = lock; return shape; };
          if (session.ready[id] === pending && session.round.frame <= earlier &&
              aligned.status === 'planned' && aligned.plan?.startedAtFrame === earlier &&
              aligned.plan.lockedAtFrame >= dueFrame && aligned.plan.lockedAtFrame < resolved.plan.lockedAtFrame &&
              aligned.targetIdentity === resolved.targetIdentity &&
              aligned.selection.adoptionRank === resolved.selection.adoptionRank &&
              equal(lockShape(aligned.plan.lock), lockShape(resolved.plan.lock))) {
            diagnostics.paceAlignedStarts++;
            session.ready[id] = { ...aligned, startFrame: earlier };
          }
        }).catch(error => { if (live(session)) {
          session.failure = error.message;
          void closeRound(runtime, session);
        } });
      }
    })().catch(error => { if (live(session)) {
      session.failure = error.message;
      void closeRound(runtime, session);
    } }).finally(() => {
      if (session.jobs[id] === work) delete session.jobs[id];
    });
    session.jobs[id] = work;
  }
  function view(session) {
    const receipt = session.round.refereeView();
    const frame = session.round.frame;
    const bots = receipt.players.map(player => {
      // The Engine's piece count goes on from a start position, for the opener's double cancel. What is shown is this round's.
      const stats = { turns: player.stats.pieces - session.placedBefore[player.id], attack: player.stats.garbage.attack,
        garbageCancelled: player.cancelledRows, garbageSent: player.stats.garbage.sent, garbageReceived: player.received,
        garbageCleared: player.stats.garbage.cleared };
      return { ...player, type: session.types[player.id], preLockPreview: null,
        inputExecution: structuredClone(session.diagnostics[player.id]),
        evaluation: session.evaluations.view(player.id, { asked: Boolean(session.rg[player.id]) }),
        // Consumed TTRM events against the per-player budget (MAX_TTRM_EVENTS_PER_PLAYER).
        executedEvents: typeof session.round.executedEventCount === 'function' ? session.round.executedEventCount(player.id) : null,
        stats, score: null, combo: Math.max(0, player.stats.combo + 1), b2b: Math.max(0, player.stats.b2b + 1),
        lastClear: player.lastLock?.clear ?? null, piecesPlaced: stats.turns,
        garbage: { pending: player.pendingRows, packets: player.pendingChunks },
        metrics: calculatePlayerMetrics({ pieces: stats.turns, attack: stats.attack, garbageCleared: stats.garbageCleared, elapsedFrames: frame }) };
    });
    return { executionProfile: INPUT_EXECUTION_PROFILE.id, sessionId: session.sessionId,
      status: session.round.status, humanSide: session.types.left === 'human' ? 'left' : null,
      turnNumber: Math.max(...bots.map(bot => bot.stats.turns)), bots, config: session.config,
      clock: { logicalFrame: frame }, metricElapsedMs: frame * 1000 / 60, nextStepFrames: 1,
      outcome: { complete: receipt.terminal !== null, winnerBotId: receipt.terminal?.winnerId ?? null, reason: receipt.terminal?.reason ?? null },
      stallPenalty: { rows: session.stallPenalty.rows, enabled: session.stallPenalty.enabled,
        dueFrame: session.stallPenalty.dueFrame,
        replayDisabled: session.stallPenalty.enabled },
      handicap: { ...structuredClone(session.handicap), replayDisabled: session.handicap.enabled },
      turnMatch: { ...session.turnMatch, replayDisabled: session.turnMatch.enabled },
      startPosition: { ...session.startPosition, replayDisabled: session.startPosition.enabled },
      // Which side may take the next lock. The browser reads it to hold the
      // player's own hard drop while the turn belongs to the opponent.
      dueBotIds: IDS.filter(id => turnAllowsLock(session, id)),
      replayMeta: { origin: 's2-bot-lab-generated', users: IDS.map(id => ({ id, username: session.types[id] })) },
      pacing: { authority: session.turnMatch.enabled ? 'turn-input' : 'realtime-input',
        declaredPpsByBotId: Object.fromEntries(IDS.map(id =>
          [id, session.turnMatch.enabled || session.types[id] === 'human' ||
            session.parameters[id].ppsEnabled === false ? null : session.parameters[id].pps])) } };
  }
}
