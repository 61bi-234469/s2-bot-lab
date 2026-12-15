// Rule RG on the INPUT route. INPUT sees only the
// amount-only decision, so RG's position is rebuilt from the champion request's selector (board, pieces with the
// visible NEXT, chain, lock time, pending and due rows): the same inputs the rule reads from a referee state in the
// native match runner. No Node imports.
//
// Results are kept per key so a speculative search's RG can serve the real decision: the key is the selector, the
// champion's selected identity and ranking, and the root child values RG reads. The lock frame is left out of the key
// while it is below RG_FRAME_INVARIANT_BELOW: until the garbage multiplier leaves its base (frame 10,800) the spike
// search and the lock rules give the same answer at any frame, and the deepest frame RG reaches is 780 past the
// decision (a 60-frame child, then 12 locks of 60). NEXT counts up to RG_KEY_KNOWN pieces. Any other change
// (incoming rows, those NEXT pieces, the core's answer) computes RG again.
import { canonicalize } from "../scripts/cs1.mjs";
import { guiStateToCanonical } from "./gui-state.mjs";
import { decisionStateToSyntheticGui } from "./s2-amount-only-decision-state.mjs";
import { projectS2AmountOnlyIncomingSnapshot } from "./s2-amount-only-incoming-snapshot.mjs";
import { RG_RULE, createRgRule, rgH1SpikeRows } from "./rg-spike-rerank.mjs";
import { applyTransition } from "./transition.mjs";

export const RG_FRAME_INVARIANT_BELOW = 9_900;
// RG reads at most 16 NEXT pieces: a child's lock takes one (two when HOLD was empty) and the spike search then sees
// 14 (known_cap). A longer NEXT that agrees on these gives the same answer.
export const RG_KEY_KNOWN = 16;
const DECISION_STATE_ID = "s2-amount-only-decision-state/1";

/** RG's position for a champion request: the selector's public state with the amount-only garbage queue. */
export function rgStateFromRequest(request) {
  const s = request?.selector;
  if (!s?.board || !s.pieces || !s.chain || !s.time || !s.incoming) throw new Error("RG needs a champion request selector");
  const decision = { id: DECISION_STATE_ID, rulesetId: s.rulesetId,
    board: { width: s.board.width, height: s.board.height, visibleHeight: s.board.visibleHeight, cells: s.board.cells },
    pieces: { current: s.pieces.current, hold: s.pieces.hold ?? null, known: [...s.pieces.known], holdAvailable: s.pieces.holdAvailable === true },
    chain: { combo: s.chain.combo, b2b: s.chain.b2b },
    lockTime: { logicalFrame: s.time.logicalFrame, piecesPlaced: s.time.piecesPlaced, frameSemantics: s.time.frameSemantics },
    incoming: { pendingRows: s.incoming.pendingRows, dueThisLockRows: s.incoming.dueThisLockRows } };
  const state = { ...guiStateToCanonical(decisionStateToSyntheticGui(decision)), rulesetId: s.rulesetId };
  // The packets of src-js/rg-spike-rerank.mjs amountOnlyGarbage: due rows land at this lock, the rest at the next.
  const frame = state.time.logicalFrame, packets = [];
  const packet = (amount, arrivalFrame) => packets.push({ packetId: packets.length + 1, sourceGameId: 9998, amount, holeSize: 1,
    arrivalFrame, confirmed: true, order: packets.length });
  const { pendingRows, dueThisLockRows } = decision.incoming;
  if (dueThisLockRows > 0) packet(dueThisLockRows, frame - 600);
  if (pendingRows > dueThisLockRows) packet(pendingRows - dueThisLockRows, frame + 40);
  state.garbage.packets = packets;
  Object.assign(state.garbage.generatorState, { rngState: RG_RULE.publicGarbage.holeSeed, lastHoleColumn: -1, holeChanged: false,
    sentForOpener: 0, receivedCountSinceReset: 0 });
  const seen = projectS2AmountOnlyIncomingSnapshot(state);
  if (seen.pendingRows !== pendingRows || seen.dueThisLockRows !== dueThisLockRows) throw new Error("RG position does not project its incoming rows");
  return state;
}

/**
 * A speculative request with the incoming rows guessed for it: the rows left after `placement` locks on the
 * current request's RG position (cancel, tank). The speculative search's own request carries none (it is predicted
 * from a position without packets). A guess is only a cache key: a wrong one costs a computation, never a move.
 */
export function rgGuessIncoming(nextRequest, currentRequest, placement) {
  if (!placement) return nextRequest;
  try {
    const state = rgStateFromRequest(currentRequest);
    const tr = applyTransition(state, { kind: "placement", placement }, state.rulesetId);
    if (tr.legality?.legal !== true || !tr.nextState) return nextRequest;
    const { pendingRows, dueThisLockRows } = projectS2AmountOnlyIncomingSnapshot(tr.nextState);
    return { ...nextRequest, selector: { ...nextRequest.selector, incoming: { pendingRows, dueThisLockRows } } };
  } catch {
    return nextRequest;
  }
}

/**
 * The cache key of one RG result (see the header). `h1Rows` (H1 only): the spike rows H1 set from the opponent's B2B,
 * so a different threat computes again; absent, the key is the key before H1.
 */
export function rgKey(request, response, rootChildValues, h1Rows = undefined) {
  const selector = structuredClone(request.selector);
  if (selector.time.logicalFrame < RG_FRAME_INVARIANT_BELOW) selector.time.logicalFrame = "below-multiplier-ramp";
  selector.pieces.known = selector.pieces.known.slice(0, RG_KEY_KNOWN);
  return canonicalize({ selector, selected: response.selectedIdentity ?? null, identities: response.ranking?.identities ?? [],
    children: rootChildValues?.children ?? null, ...(h1Rows === undefined ? {} : { h1Rows }) });
}

/**
 * H1's whole input from the opponent: its public B2B count, read from the opponent's public INPUT state
 * (`publicState(id)` of src-js/input-execution-round.mjs). Nothing else of the opponent passes.
 */
export function rgH1OpponentInput(opponentPublicState) {
  return { opponentB2b: opponentPublicState.decision.chain.b2b };
}

/** The wait modes of `createInputRg`. */
export function normalizeRgWait(wait = "block") {
  if (wait === "block" || wait === "ready") return wait;
  if (Number.isSafeInteger(wait) && wait > 0 && wait <= 1_000) return wait;
  throw new Error(`invalid RG wait ${JSON.stringify(wait)}: "block", "ready" or 1-1000 ms`);
}

/**
 * RG for one INPUT side over a spike search (src-js/spike-wasm-client.mjs), or a learned rule when `spike` is a learned-rule
 * client (`kind: "learned"`, provided by the caller): that client is the rule and rebuilds RG's position itself. `apply(request, response, rootChildValues)`
 * returns the rule's result (choice null = keep the core's move) and whether it came from the cache; `prepare` starts
 * the same computation for a speculative search without waiting. Failures reject (no fallback move). `onApply`
 * (checks only) sees every applied decision with its inputs and result. `onFailure` hears every failed computation,
 * a speculative one included; a move response without root child values throws.
 *
 * `wait`: "block" (default) waits for RG on every decision, as before. "ready" and a
 * number of ms are the non-blocking forms: a decision uses RG's result only when it is already computed ("ready") or
 * finishes within that many ms; otherwise it keeps the core's move (`ready: false`, reason "not-ready"). A decision
 * never starts a computation it would not wait for. The non-blocking forms bound the background work: one
 * computation runs at a time, at most `maxQueued` wait behind it (a newer prepare drops the oldest queued one), the
 * newest queued runs next, and a decision drops every queued computation for its piece or an earlier one. A result
 * that arrives after its decision only fills the cache; it never changes a move already made. "Not ready" and
 * "dropped" are not failures; a failed computation still fails as in "block". `settle()` drops the queue and waits
 * for every started computation (a round's checks call it before closing so no failure goes unseen).
 *
 * `h1` (default off): rule RG with H1 (src-js/rg-spike-rerank.mjs RG_H1_RULE). `prepare` and `apply` then
 * take a fourth argument `{ opponentB2b }`, the opponent's public B2B count after its last lock at or before the
 * request; below H1's bound a decision skips RG at once (reason "h1-skip", no computation, ready in the non-blocking
 * forms) and a prepare does nothing. Off, the fourth argument must be absent and everything is as before H1.
 */
export function createInputRg(spike, { capacity = 8, onApply = null, onPrepare = null, onFailure = null, wait = "block",
  maxQueued = 1, now = () => performance.now(), createRule = createRgRule, rule: ruleOptions = null, h1 = false, balanced = false } = {}) {
  const mode = normalizeRgWait(wait);
  if (typeof h1 !== "boolean") throw new Error("invalid RG h1");
  if (typeof balanced !== "boolean") throw new Error("invalid RG balanced");
  if (h1 && spike?.kind === "learned") throw new Error("H1 does not apply to a learned rule");
  if (balanced && spike?.kind === "learned") throw new Error("RG-CB does not apply to a learned rule");
  if (balanced && h1) throw new Error("RG-CB cannot be combined with H1");
  if (!Number.isSafeInteger(maxQueued) || maxQueued < 1 || maxQueued > 8) throw new Error("invalid RG maxQueued");
  // `rule` (checks only): `{ settings, margin }` for src-js/rg-spike-rerank.mjs createRgRule; null is rule RG as it is.
  if (ruleOptions !== null && spike?.kind === "learned") throw new Error("RG rule options do not apply to a learned rule");
  // `createRule` is replaced only by the scheduling tests.
  const rule = spike?.kind === "learned" ? spike : ruleOptions === null && !h1 && !balanced ? createRule(spike)
    : createRule(spike, { ...(ruleOptions === null ? {} : { settings: ruleOptions.settings, margin: ruleOptions.margin }), ...(h1 ? { h1 } : {}), ...(balanced ? { balanced } : {}) });
  // The threat of one call: undefined without H1 (the argument must then be absent), else H1's rows (null = skip).
  const threatOf = (threat) => {
    if (!h1) { if (threat !== undefined) throw new Error("RG without H1 takes no opponent state"); return undefined; }
    return { opponentB2b: threat?.opponentB2b, rows: rgH1SpikeRows(threat?.opponentB2b) };
  };
  const cache = new Map();
  const started = new Set();
  const queue = [];
  let running = null;
  const counters = { started: 0, dropped: 0, maxQueue: 0 };
  const remember = (key, entry) => {
    cache.set(key, entry);
    while (cache.size > capacity) {
      const [oldKey, old] = cache.entries().next().value;
      if (old.state === "queued") drop(old);
      else cache.delete(oldKey);
    }
  };
  function drop(entry) {
    const k = queue.indexOf(entry);
    if (k >= 0) queue.splice(k, 1);
    entry.state = "dropped"; entry.doneAt = now(); counters.dropped++;
    if (cache.get(entry.key) === entry) cache.delete(entry.key);
  }
  const run = (entry) => {
    entry.state = "running"; entry.startedAt = now(); counters.started++;
    const { request, response, rootChildValues, threat } = entry.input;
    const withChildren = { ...response, diagnostics: { ...(response.diagnostics ?? {}), rootChildValues } };
    const args = threat === undefined ? [] : [{ opponentB2b: threat.opponentB2b }];
    entry.promise = Promise.resolve().then(() => rule.ruleRG(rule.requestOnly === true ? null : rgStateFromRequest(request), request, withChildren, ...args))
      .then((result) => { entry.state = "done"; entry.doneAt = now(); entry.result = result; return result; },
        (error) => { entry.state = "failed"; entry.doneAt = now(); throw error; });
    // A failure is reported even when no decision ever waits for this key (a speculation that was not used).
    entry.promise.catch((error) => onFailure?.(error));
    started.add(entry.promise);
    entry.promise.then(() => started.delete(entry.promise), () => started.delete(entry.promise));
    return entry.promise;
  };
  const newEntry = (request, response, rootChildValues, origin, threat) => ({ key: rgKey(request, response, rootChildValues, threat?.rows), origin,
    input: { request, response, rootChildValues, threat }, piece: request.selector.time.piecesPlaced, state: "queued", queuedAt: now(), promise: null });
  // Block: the computation starts at once (the behaviour before the wait modes).
  const computeBlock = (request, response, rootChildValues, origin, threat) => {
    const entry = newEntry(request, response, rootChildValues, origin, threat);
    if (cache.has(entry.key)) return { entry: cache.get(entry.key), cached: true };
    run(entry);
    remember(entry.key, entry);
    return { entry, cached: false };
  };
  // Non-blocking: one running computation, a short queue, newest first.
  function pump() {
    if (running !== null || queue.length === 0) return;
    const entry = queue.pop();
    running = entry;
    run(entry).then(() => {}, () => {}).finally(() => { running = null; pump(); });
  }
  function enqueue(request, response, rootChildValues, origin, threat) {
    const entry = newEntry(request, response, rootChildValues, origin, threat);
    if (cache.has(entry.key)) return;
    queue.push(entry);
    while (queue.length > maxQueued) drop(queue[0]);
    counters.maxQueue = Math.max(counters.maxQueue, queue.length);
    remember(entry.key, entry);
    pump();
  }
  const statusOf = (entry) => (entry === undefined ? "missing" : entry.state);
  const pendingState = (entry) => entry !== undefined && (entry.state === "queued" || entry.state === "running");
  return Object.freeze({
    wait: mode,
    h1,
    balanced,
    counters: () => ({ ...counters, queued: queue.length, running: running !== null }),
    // A rule with `prelist` (a learned-rule client) fills its listing cache for a predicted
    // selector. Nothing waits for it; a failure is reported as any failed computation (the client then fails every
    // later request, so the round stops at its next decision).
    prelist(selector) {
      if (typeof rule.prelist !== "function") return;
      const p = Promise.resolve().then(() => rule.prelist(selector));
      p.catch((error) => onFailure?.(error));
      started.add(p);
      p.then(() => started.delete(p), () => started.delete(p));
    },
    prepare(request, response, rootChildValues, threatArg = undefined) {
      const threat = threatOf(threatArg);
      if (response?.status === "move" && rootChildValues && threat?.rows !== null) {
        onPrepare?.({ request, response, rootChildValues, ...(threat === undefined ? {} : { opponentB2b: threat.opponentB2b }) });
        if (mode === "block") computeBlock(request, response, rootChildValues, "prepare", threat);
        else enqueue(request, response, rootChildValues, "prepare", threat);
      }
    },
    async apply(request, response, rootChildValues, threatArg = undefined) {
      const threat = threatOf(threatArg);
      if (response?.status !== "move") return { applicable: false, reason: "no-move", choice: null, cached: false };
      if (!rootChildValues) throw new Error("RG: a move response without root child values");
      const h1Record = threat === undefined ? {} : { opponentB2b: threat.opponentB2b };
      if (threat?.rows === null) {
        // H1 skips RG: nothing to compute or wait for. This piece and earlier ones are decided, as below.
        for (const q of [...queue]) if (q.piece <= request.selector.time.piecesPlaced) drop(q);
        const decidedAt = now();
        const result = { applicable: false, reason: "h1-skip", choice: null, h1: { opponentB2b: threat.opponentB2b, rows: null }, cached: false,
          ...(mode === "block" ? { seen: "h1-skip" } : { ready: true, wait: { mode, seen: "h1-skip", final: "h1-skip", waitedMs: 0, decidedAt,
            origin: null, queuedAt: null, startedAt: null, doneAt: null, queue: queue.length } }) };
        onApply?.({ request, response, rootChildValues, ...h1Record, result, ...(mode === "block" ? {} : { later: () => ({ state: "h1-skip", startedAt: null, doneAt: null }) }) });
        return result;
      }
      if (mode === "block") {
        const { entry, cached } = computeBlock(request, response, rootChildValues, "apply", threat);
        // Where a cached computation was when the decision came (checks only): "done" or "running".
        const seen = cached ? entry.state : "new";
        const result = { ...(await entry.promise), cached, seen };
        onApply?.({ request, response, rootChildValues, ...h1Record, result });
        return result;
      }
      const decidedAt = now();
      const entry = cache.get(rgKey(request, response, rootChildValues, threat?.rows));
      const seen = statusOf(entry);
      if (mode !== "ready" && pendingState(entry)) {
        // A bounded wait: the decision's own key runs next if it is still queued.
        if (entry.state === "queued") { queue.splice(queue.indexOf(entry), 1); queue.push(entry); pump(); }
        const deadline = decidedAt + mode;
        while (pendingState(entry) && now() < deadline) {
          const left = Math.max(0, deadline - now());
          await Promise.race([(entry.promise ?? new Promise((r) => setTimeout(r, Math.min(left, 2)))).then(() => {}, () => {}),
            new Promise((r) => setTimeout(r, left))]);
        }
      }
      const usedAt = now();
      if (entry?.state === "failed") await entry.promise;
      // This piece and earlier ones are decided: their queued computations are stale.
      for (const q of [...queue]) if (q.piece <= request.selector.time.piecesPlaced) drop(q);
      const wait = { mode, seen, final: statusOf(entry), waitedMs: usedAt - decidedAt, decidedAt,
        origin: entry?.origin ?? null, queuedAt: entry?.queuedAt ?? null, startedAt: entry?.startedAt ?? null, doneAt: entry?.doneAt ?? null,
        queue: queue.length };
      const result = entry?.state === "done"
        ? { ...entry.result, cached: true, ready: true, wait }
        : { applicable: false, reason: "not-ready", choice: null, cached: false, ready: false, wait };
      // `later()` (checks only): where this decision's computation got to after the decision.
      onApply?.({ request, response, rootChildValues, ...h1Record, result,
        later: () => ({ state: statusOf(entry), startedAt: entry?.startedAt ?? null, doneAt: entry?.doneAt ?? null }) });
      return result;
    },
    async settle() {
      for (const q of [...queue]) drop(q);
      await Promise.all([...started]);
    },
  });
}

/** The core's move order with RG's choice first (the planner adopts the first reachable move). */
export function rgInputMoves(moves, choice) {
  if (choice === null) return moves;
  const want = canonicalize(JSON.parse(choice));
  const k = moves.findIndex((move) => canonicalize(move) === want);
  if (k < 0) return null;
  return [moves[k], ...moves.slice(0, k), ...moves.slice(k + 1)];
}
