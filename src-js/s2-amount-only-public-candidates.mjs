import { Board, Mino, Tetromino, kickData, legal } from "@haelp/teto/engine";
import {noteStrategicCall} from './s2-strategic-audit.mjs';

import { canonicalize } from "../scripts/cs1.mjs";
import { resolveDynamicValue } from "./dynamic-values.mjs";
import { FEATURE_SCHEMA_ID, FEATURE_SCHEMA_VERSION, scoreEvaluationFeatures } from "./evaluation.mjs";
import { resolveS2AmountOnlyPublicRules } from "./s2-amount-only-public-rules.mjs";
import { advanceS2AmountOnlySearchState } from "./s2-amount-only-search-advance.mjs";
import { assessS2AmountOnlySolvency } from "./s2-amount-only-post-tank-solvency.mjs";
import { classifyS2ConversionQualifiedRenFinisher } from "./s2-conversion-qualified-ren-finisher-classification.mjs";
import { createTuningModel } from "./cc2-s2-tuning-model.mjs";
import { advanceChain, calculateSurge } from "./triangle/chain-adapter.mjs";

export const S2_AMOUNT_ONLY_PUBLIC_CANDIDATES_ID = "s2-amount-only-public-candidates/1";
export const S2_AMOUNT_ONLY_PUBLIC_SPIN_POLICY = "amount-only-public-s2-kickset-witness/1";

const ROTATIONS = Object.freeze({ spawn: 0, right: 1, reverse: 2, left: 3 });
const ORIENTATIONS = Object.freeze({ north: "spawn", east: "right", south: "reverse", west: "left" });
const ROTATION_NAMES = Object.freeze(["spawn", "right", "reverse", "left"]);
const CELL_TO_MINO = Object.freeze({
  I: Mino.I, J: Mino.J, L: Mino.L, O: Mino.O, S: Mino.S, T: Mino.T, Z: Mino.Z, G: Mino.GARBAGE,
});
const MINO_TO_CELL = Object.freeze(
  Object.fromEntries(Object.entries(CELL_TO_MINO).map(([cell, mino]) => [mino, cell])),
);
const ORIGINS = Object.freeze({
  I: Object.freeze({ north: [-1, -2], east: [-2, -2], south: [-2, -1], west: [-1, -1] }),
  O: Object.freeze({ north: [0, 0], east: [0, -1], south: [-1, -1], west: [-1, 0] }),
  JLSTZ: Object.freeze({ north: [-1, -1], east: [-1, -1], south: [-1, -1], west: [-1, -1] }),
});
const HARD_DROP = Object.freeze({ lastInputWasRotation: false, kickIndex: null, kickId: null, kickOffset: null });

/**
 * Builds and ranks the live selector's candidates from the public-input
 * decision state. This module deliberately has no generic GUI conversion,
 * full-state evaluator, garbage adapter, or transition dependency.
 */
export function selectS2AmountOnlyPublicCandidate(decision, moves, options = {}) {
  noteStrategicCall('legacyF14SelectionCalls');
  noteStrategicCall('legacyF14RescueCalls');
  const ranked = rankS2AmountOnlyPublicCandidates(decision, moves, options);
  const control = ranked.candidates[0];
  const solvent = ranked.candidates.find((candidate) => candidate.solvency.solvent);
  const selected = control.solvency.solvency < 0 && solvent !== undefined ? solvent : control;
  return Object.freeze({
    placement: structuredClone(selected.placement),
    score: selected.s2Score,
    selectedCc2Rank: selected.cc2Rank,
    candidates: ranked.candidates.map((candidate) => Object.freeze({
      cc2Rank: candidate.cc2Rank,
      selectionScore: candidate.selectionScore,
      solvency: candidate.solvency.solvency,
    })),
  });
}

export function rankS2AmountOnlyPublicCandidates(decision, moves, {
  candidateLimit = 16,
  rankPenalty = 25,
  adjustmentScale = 28,
  weightProfileId = "sparse-s2",
  weights = {},
  allowCompleteReturnedPrefix = false,
} = {}) {
  assertOptions({ candidateLimit, rankPenalty, adjustmentScale, allowCompleteReturnedPrefix });
  const { state, candidates: projected } = projectS2AmountOnlyPublicCandidates(decision, moves,
    { candidateLimit, allowCompleteReturnedPrefix });
  const model = createTuningModel(weightProfileId, weights);
  const candidates = projected.map(candidate => {
    const { cc2Rank, placement, projection } = candidate;
    const conversion = evaluatePublicConversion(state, placement, projection, decision.incoming);
    const features = publicFeatures(projection);
    const s2Score = scoreEvaluationFeatures(features, model);
    const solvency = assessS2AmountOnlySolvency(projection);
    return { ...candidate, conversion, features, s2Score, solvency,
      selectionScore: s2Score + adjustmentScale * conversion.units - cc2Rank * rankPenalty };
  });
  candidates.sort((left, right) => right.selectionScore - left.selectionScore || left.cc2Rank - right.cc2Rank ||
    left.identity.localeCompare(right.identity, "en"));
  return Object.freeze({ state, candidates: Object.freeze(candidates) });
}

/** Legal projections in supplied order, without evaluating an already-decided
 * bot's policy again. INPUT shares this boundary with the legacy selector. */
export function projectS2AmountOnlyPublicCandidates(decision, moves, {
  candidateLimit = 16, allowCompleteReturnedPrefix = false,
} = {}) {
  assertOptions({ candidateLimit, rankPenalty: 25, adjustmentScale: 28, allowCompleteReturnedPrefix });
  const state = publicStateFromDecision(decision);
  if (!Array.isArray(moves) || moves.length === 0 || (!allowCompleteReturnedPrefix && moves.length < candidateLimit)) {
    throw new Error("amount-only public selector requires a complete CC2 candidate prefix");
  }
  const prefix = moves.slice(0, allowCompleteReturnedPrefix ? Math.min(candidateLimit, moves.length) : candidateLimit);
  const identities = prefix.map(canonicalize);
  if (new Set(identities).size !== identities.length) {
    throw new Error("amount-only public selector prefix contains duplicate identities");
  }
  const witnesses = createPublicSpinWitnesses(state);
  const requested = cc2MoveToPublicPlacement(state, prefix[0]);
  return nativeOrderCandidates(state, decision.incoming, prefix, identities,
    witnesses.get(finalPoseKey(requested)) ?? requested, () => witnesses);
}

/**
 * The native-order candidate list. The first move takes `preferredPlacement` and is projected now; a later move is
 * kept when its requested pose is legal, and its witness placement and projection are built only when read
 * (fallback planning). A spin witness has the requested final pose, and the lock projection is null exactly when
 * that pose is not a legal resting lock (`publicPoseLegal`), so the list, its order and every value read are those
 * of projecting each move in turn.
 */
function nativeOrderCandidates(state, incoming, prefix, identities, preferredPlacement, witnessesFor) {
  let occupancy = null;
  const candidates = [];
  for (const [cc2Rank, move] of prefix.entries()) {
    if (cc2Rank === 0) {
      const projection = projectS2AmountOnlyPublicLock(state, preferredPlacement, incoming);
      if (projection === null) continue;
      candidates.push({ cc2Rank, identity: identities[cc2Rank], move, placement: preferredPlacement, projection });
      continue;
    }
    const requested = cc2MoveToPublicPlacement(state, move);
    if (!publicPoseLegal(state, requested, occupancy ??= occupancyFromCells(state.board))) continue;
    let resolved = null;
    const resolve = () => {
      if (resolved === null) {
        const placement = witnessesFor().get(finalPoseKey(requested)) ?? requested;
        resolved = { placement, projection: projectS2AmountOnlyPublicLock(state, placement, incoming) };
      }
      return resolved;
    };
    candidates.push({
      cc2Rank,
      identity: identities[cc2Rank],
      move,
      get placement() { return resolve().placement; },
      get projection() { return resolve().projection; },
    });
  }
  if (candidates.length === 0) throw new Error("amount-only public selector has no legal candidate");
  return Object.freeze({ state, candidates: Object.freeze(candidates) });
}

/** Whether lockPublicPlacement would lock `placement` (it returns null exactly when this is false): the piece is
 * the one this placement plays, HOLD is open when used, and the pose fits and rests on the stack or floor. The
 * occupancy table answers as the engine's legal() on boardFromCells (see PIECE_BLOCKS). */
function publicPoseLegal(state, placement, occupancy) {
  const available = placement.usedHold ? (state.pieces.hold ?? state.pieces.known[0] ?? null) : state.pieces.current;
  if (placement.piece !== available || (placement.usedHold && !state.pieces.holdAvailable) || !(placement.rotation in ROTATIONS)) return false;
  const shape = pieceShape(placement);
  return legalShapeAt(occupancy, shape, placement.x, placement.y) && !legalShapeAt(occupancy, shape, placement.x, placement.y - 1);
}

/**
 * Core-order projection that reuses the F14 core's spin witness. The core's
 * `selectedPlacement` comes from the same public reach search as
 * `createPublicSpinWitnesses`; when it names the preferred candidate's final
 * pose, that candidate takes it and the JS reach search runs only when a later
 * candidate's placement or projection is read (fallback planning). Candidate
 * legality does not depend on rotation evidence, so the candidate list is the
 * same as `projectS2AmountOnlyPublicCandidates` returns; a witness that does not
 * name the preferred pose falls back to that eager projection.
 */
export function projectS2AmountOnlyPublicCandidatesWithPreferredWitness(decision, moves, {
  candidateLimit = 16, allowCompleteReturnedPrefix = false, preferredWitness = null,
} = {}) {
  const eager = () => projectS2AmountOnlyPublicCandidates(decision, moves, { candidateLimit, allowCompleteReturnedPrefix });
  const witness = normalizePreferredWitness(preferredWitness);
  if (witness === null) return eager();
  assertOptions({ candidateLimit, rankPenalty: 25, adjustmentScale: 28, allowCompleteReturnedPrefix });
  const state = publicStateFromDecision(decision);
  if (!Array.isArray(moves) || moves.length === 0 || (!allowCompleteReturnedPrefix && moves.length < candidateLimit)) {
    throw new Error("amount-only public selector requires a complete CC2 candidate prefix");
  }
  const prefix = moves.slice(0, allowCompleteReturnedPrefix ? Math.min(candidateLimit, moves.length) : candidateLimit);
  const preferredRequested = cc2MoveToPublicPlacement(state, prefix[0]);
  if (finalPoseKey(witness) !== finalPoseKey(preferredRequested)) return eager();
  const identities = prefix.map(canonicalize);
  if (new Set(identities).size !== identities.length) {
    throw new Error("amount-only public selector prefix contains duplicate identities");
  }
  let witnesses = null;
  return nativeOrderCandidates(state, decision.incoming, prefix, identities, witness,
    () => (witnesses ??= createPublicSpinWitnesses(state)));
}

/** Rebuilds a core-reported placement in the exact shape the JS reach search
 * produces (key order included), or returns null when it is not one. */
function normalizePreferredWitness(placement) {
  if (placement === null || typeof placement !== "object") return null;
  const { piece, rotation, x, y, usedHold, rotationEvidence: evidence } = placement;
  if (typeof piece !== "string" || typeof rotation !== "string" || !Number.isSafeInteger(x) || !Number.isSafeInteger(y) ||
      typeof usedHold !== "boolean" || evidence === null || typeof evidence !== "object" ||
      typeof evidence.lastInputWasRotation !== "boolean") return null;
  if (evidence.lastInputWasRotation !== true) return { piece, rotation, x, y, usedHold, rotationEvidence: HARD_DROP };
  const { kickIndex, kickId, kickOffset } = evidence;
  if (!Number.isSafeInteger(kickIndex) || typeof kickId !== "string" || !Array.isArray(kickOffset) ||
      kickOffset.length !== 2 || !kickOffset.every(Number.isSafeInteger)) return null;
  return { piece, rotation, x, y, usedHold,
    rotationEvidence: { lastInputWasRotation: true, kickIndex, kickId, kickOffset: [kickOffset[0], kickOffset[1]] } };
}

export function projectS2AmountOnlyPublicLock(state, placement, incoming) {
  const rules = resolveS2AmountOnlyPublicRules(state.rulesetId);
  const locked = lockPublicPlacement(state, placement, rules);
  if (locked === null) return null;
  const advance = advanceS2AmountOnlySearchState(incoming, {
    lines: locked.lines,
    spin: locked.spin,
    perfectClear: locked.perfectClear,
    comboAfter: locked.chain.comboAfter,
    b2bAfter: locked.chain.b2bAfter,
    b2bBefore: state.chain.b2b,
  });
  const surge = calculateSurge(
    locked.chain.brokenB2bCount,
    rules.b2bCharging,
    resolveDynamicValue(rules.garbageMultiplier, state.time),
  );
  const lockBoard = Object.freeze({ ...state.board, cells: locked.cells, fidelity: "exact" });
  const occupiedHeightAfterLock = occupiedHeight(lockBoard);
  const visibleMarginAfterLock = lockBoard.visibleHeight - occupiedHeightAfterLock;
  return Object.freeze({
    id: "s2-amount-only-public-lock-projection/1",
    legal: true,
    lines: locked.lines,
    spin: locked.spin,
    comboAfter: locked.chain.comboAfter,
    b2bAfter: locked.chain.b2bAfter,
    cancelledRows: advance.cancelledRows,
    tankRows: advance.tankRows,
    remainingRows: advance.remainingRows,
    outgoingBeforeCancel: advance.outgoingBeforeCancel,
    outgoingAfterCancel: advance.outgoingAfterCancel,
    surgeSent: surge.amount,
    visibleHeight: lockBoard.visibleHeight,
    occupiedHeightAfterLock,
    visibleMarginAfterLock,
    amountToppedOut: occupiedHeightAfterLock + advance.tankRows > lockBoard.visibleHeight,
    lockBoard,
    piecesAfterLock: Object.freeze({ ...locked.pieces, fidelity: "exact" }),
  });
}

function publicStateFromDecision(decision) {
  if (decision?.id !== "s2-amount-only-decision-state/1") throw new Error("invalid amount-only public decision state");
  const { board, pieces, chain, lockTime } = decision;
  if (!Number.isSafeInteger(board?.width) || !Number.isSafeInteger(board?.height) ||
      board.width !== 10 || board.height !== 40 || board.visibleHeight !== 20 ||
      typeof board.cells !== "string" || board.cells.length !== board.width * board.height || !/^[IJLOSTZG_]+$/.test(board.cells)) {
    throw new Error("amount-only public decision has invalid board");
  }
  if (!Array.isArray(pieces?.known) || !Number.isInteger(chain?.combo) || !Number.isInteger(chain?.b2b) ||
      !Number.isInteger(lockTime?.logicalFrame) || !Number.isInteger(lockTime?.piecesPlaced)) {
    throw new Error("amount-only public decision has invalid public state");
  }
  return Object.freeze({
    rulesetId: decision.rulesetId,
    board: Object.freeze({ ...board, fidelity: "exact" }),
    pieces: Object.freeze({ ...pieces, known: Object.freeze([...pieces.known]), fidelity: "exact" }),
    chain: Object.freeze({ ...chain, fidelity: "exact" }),
    time: Object.freeze({ ...lockTime, fidelity: "exact" }),
  });
}

function cc2MoveToPublicPlacement(state, move) {
  const { type: piece, orientation, x, y } = move?.location ?? {};
  const rotation = ORIENTATIONS[orientation];
  const family = piece === "I" || piece === "O" ? piece : ["J", "L", "S", "T", "Z"].includes(piece) ? "JLSTZ" : null;
  const origin = family === null ? undefined : ORIGINS[family][orientation];
  if (rotation === undefined || origin === undefined || !Number.isSafeInteger(x) || !Number.isSafeInteger(y)) {
    throw new Error("unsupported CC2 public placement");
  }
  return {
    piece, rotation, x: x + origin[0], y: y + origin[1],
    usedHold: piece !== state.pieces.current,
    rotationEvidence: HARD_DROP,
  };
}

function lockPublicPlacement(state, placement, rules) {
  const available = placement.usedHold ? (state.pieces.hold ?? state.pieces.known[0] ?? null) : state.pieces.current;
  if (placement.piece !== available || (placement.usedHold && !state.pieces.holdAvailable) || !(placement.rotation in ROTATIONS)) return null;
  const board = boardFromCells(state.board);
  const piece = placedTetromino(state.board, placement);
  const blocks = piece.absoluteBlocks;
  if (!legal(blocks, board.state) || legal(blocks.map(([x, y]) => [x, y - 1]), board.state)) return null;
  const spin = detectPublicSpin(piece, board, placement, rules);
  board.add(...blocks.map(([x, y]) => [{ mino: piece.symbol, connections: 0 }, x, y]));
  const cleared = board.clearLines();
  const perfectClear = board.perfectClear;
  const chain = advanceChain({ combo: state.chain.combo, b2b: state.chain.b2b }, {
    lines: cleared.lines, spin, piece: placement.piece, perfectClear, garbageCleared: cleared.garbageCleared,
  }, { perfectClearB2bBonus: rules.perfectClearB2bBonus });
  return { lines: cleared.lines, spin, perfectClear, chain, cells: cellsFromBoard(board), pieces: advancePieces(state.pieces, placement.usedHold) };
}

function createPublicSpinWitnesses(state) {
  const rules = resolveS2AmountOnlyPublicRules(state.rulesetId);
  const witnesses = new Map();
  for (const candidate of generatePublicReachablePlacements(state, rules)) {
    if (!candidate.rotationEvidence.lastInputWasRotation) continue;
    const locked = lockPublicPlacement(state, candidate, rules);
    if (locked === null || locked.spin === "none") continue;
    const key = finalPoseKey(candidate);
    const old = witnesses.get(key);
    if (old === undefined || spinRank(locked.spin) > spinRank(old.spin)) witnesses.set(key, { ...candidate, spin: locked.spin });
  }
  return new Map([...witnesses].map(([key, candidate]) => [key, withoutSpin(candidate)]));
}

/**
 * The reach listing depends only on the board cells and size, the current piece, the hold source when hold is
 * available, and the rules' kick table and 180 setting. Repeated listings of the same inputs (the public compat
 * witness check and the RG rule list the same selector in one decision) return copies of one search.
 */
const REACH_CACHE_LIMIT = 32;
const reachCache = new Map();

export function listS2AmountOnlyPublicReachablePlacements(state, rules = resolveS2AmountOnlyPublicRules(state.rulesetId)) {
  const key = reachCacheKey(state, rules);
  if (key !== null) {
    const cached = reachCache.get(key);
    if (cached !== undefined) {
      reachCache.delete(key);
      reachCache.set(key, cached);
      return cached.map(copyReachPlacement);
    }
  }
  const listing = [...generatePublicReachablePlacements(state, rules)];
  if (key !== null) {
    reachCache.set(key, listing.map(copyReachPlacement));
    if (reachCache.size > REACH_CACHE_LIMIT) reachCache.delete(reachCache.keys().next().value);
  }
  return listing;
}

function reachCacheKey(state, rules) {
  const board = state?.board, pieces = state?.pieces;
  if (typeof board?.cells !== "string" || !Number.isSafeInteger(board.width) || !Number.isSafeInteger(board.height)
      || typeof rules?.kickTable !== "string" || !(pieces?.current in PIECE_BLOCKS)) return null;
  const holdPiece = pieces.holdAvailable ? pieces.hold ?? pieces.known?.[0] ?? null : null;
  if (holdPiece !== null && !(holdPiece in PIECE_BLOCKS)) return null;
  return `${rules.kickTable}|${rules.allow180 === false ? 0 : 1}|${board.width}|${board.height}|${pieces.current}|`
    + `${pieces.holdAvailable ? 1 : 0}|${holdPiece ?? "-"}|${board.cells}`;
}

function copyReachPlacement(placement) {
  const evidence = placement.rotationEvidence;
  return { ...placement, rotationEvidence: evidence === HARD_DROP ? HARD_DROP
    : { ...evidence, kickOffset: evidence.kickOffset === null ? null : [...evidence.kickOffset] } };
}

function* generatePublicReachablePlacements(state, rules) {
  const board = occupancyFromCells(state.board);
  const kickTable = kickData[rules.kickTable];
  if (kickTable === undefined) throw new Error(`unknown public kick table ${rules.kickTable}`);
  const sources = [{ usedHold: false, piece: state.pieces.current }];
  if (state.pieces.holdAvailable) sources.push({ usedHold: true, piece: state.pieces.hold ?? state.pieces.known[0] ?? null });
  for (const source of sources) {
    if (source.piece === null) continue;
    if (!(source.piece in PIECE_BLOCKS)) throw new Error(`unknown public piece ${source.piece}`);
    const queue = [];
    const seen = new Set();
    for (const rotation of ROTATION_NAMES) for (let x = -4; x < state.board.width + 4; x += 1) {
      const seed = { piece: source.piece, rotation, x, y: 0, usedHold: source.usedHold, rotationEvidence: HARD_DROP };
      const topY = highestInBoundsY(board, seed);
      if (topY !== null && legalAt(board, seed, topY)) enqueue(queue, seen, { ...seed, y: topY });
    }
    // Moves are tested on coordinates first and a pose object is built only when it is legal; every built pose has
    // the same fields, key order and values as the former spread-then-test version.
    const amounts = rules.allow180 === false ? [1, -1] : [1, -1, 2];
    const kicks = kickTable[`${source.piece.toLowerCase()}_kicks`] ?? kickTable.kicks;
    for (let index = 0; index < queue.length; index += 1) {
      const current = queue[index];
      const shape = pieceShape(current);
      if (!legalShapeAt(board, shape, current.x, current.y - 1)) yield current;
      for (const dx of [-1, 1]) {
        if (legalShapeAt(board, shape, current.x + dx, current.y)) enqueueShift(queue, seen, current, current.x + dx, current.y);
      }
      if (legalShapeAt(board, shape, current.x, current.y - 1)) enqueueShift(queue, seen, current, current.x, current.y - 1);
      for (const amount of amounts) {
        const rotated = rotatePublicWithKicks(board, current, amount, kicks);
        if (rotated !== null) enqueue(queue, seen, rotated);
      }
    }
  }
}

const KICK_IDS = Object.freeze([0, 1, 2, 3].map((from) => Object.freeze([0, 1, 2, 3].map((to) => `${from}${to}`))));

function rotatePublicWithKicks(board, current, amount, kicks) {
  const from = ROTATIONS[current.rotation];
  const to = ((from + amount) % 4 + 4) % 4;
  const rotation = ROTATION_NAMES[to];
  const shape = pieceShape({ piece: current.piece, rotation });
  if (legalShapeAt(board, shape, current.x, current.y)) {
    return { piece: current.piece, rotation, x: current.x, y: current.y, usedHold: current.usedHold,
      rotationEvidence: { lastInputWasRotation: true, kickIndex: 0, kickId: "00", kickOffset: [0, 0] } };
  }
  const kickId = KICK_IDS[from][to];
  const tests = kicks?.[kickId];
  if (!Array.isArray(tests)) return null;
  for (let index = 0; index < tests.length; index += 1) {
    const [dx, dy] = tests[index];
    if (legalShapeAt(board, shape, current.x + dx, current.y - dy)) {
      return { piece: current.piece, rotation, x: current.x + dx, y: current.y - dy, usedHold: current.usedHold,
        rotationEvidence: { lastInputWasRotation: true, kickIndex: index, kickId, kickOffset: [dx, -dy] } };
    }
  }
  return null;
}

function evaluatePublicConversion(state, placement, projection, incoming) {
  const noRen = projectS2AmountOnlyPublicLock({ ...state, chain: { ...state.chain, combo: 0 } }, placement, incoming);
  const withheld = projectS2AmountOnlyPublicLock({ ...state, chain: { ...state.chain, b2b: 0 } }, placement, incoming);
  const renCombatGain = realisedCombat(projection) - realisedCombat(noRen);
  const releaseValue = realisedCombat(projection) - realisedCombat(withheld);
  const setupClear = (projection.spin === "mini" && projection.lines >= 1) || (projection.spin === "normal" && projection.lines === 1);
  const setupWitnessed = setupClear && publicNextTsdWitness(projection, state.rulesetId, state.time);
  return Object.freeze(classifyS2ConversionQualifiedRenFinisher({
    comboBefore: state.chain.combo, comboAfter: projection.comboAfter,
    b2bBefore: state.chain.b2b, b2bAfter: projection.b2bAfter,
    lines: projection.lines, spin: projection.spin, cancelled: projection.cancelledRows,
    renCombatGain, setupWitnessed, surgeSent: projection.surgeSent, releaseValue,
  }));
}

function publicNextTsdWitness(projection, rulesetId, time) {
  const state = { rulesetId, board: projection.lockBoard, pieces: projection.piecesAfterLock,
    chain: { combo: projection.comboAfter, b2b: projection.b2bAfter }, time };
  if (!(state.pieces.current === "T" || (state.pieces.holdAvailable && state.pieces.hold === "T"))) return false;
  let scanned = 0;
  const rules = resolveS2AmountOnlyPublicRules(rulesetId);
  // The first 64 T placements decide; the lazy generator stops there (same answer as scanning the rest and skipping them).
  for (const placement of generatePublicReachablePlacements(state, rules)) {
    if (placement.piece !== "T") continue;
    if (++scanned > 64) break;
    const locked = lockPublicPlacement(state, placement, rules);
    if (locked?.spin === "normal" && locked.lines === 2) return true;
  }
  return false;
}

function publicFeatures(projection) {
  const heights = [];
  let holes = 0;
  for (let x = 0; x < projection.lockBoard.width; x += 1) {
    let highest = -1;
    for (let y = projection.lockBoard.height - 1; y >= 0; y -= 1) if (projection.lockBoard.cells[y * 10 + x] !== "_") { highest = y; break; }
    heights.push(highest + 1);
    for (let y = 0; y < highest; y += 1) if (projection.lockBoard.cells[y * 10 + x] === "_") holes += 1;
  }
  const bumpiness = heights.slice(1).reduce((sum, height, index) => sum + Math.abs(height - heights[index]), 0);
  return Object.freeze({
    $schema: FEATURE_SCHEMA_ID, schemaVersion: FEATURE_SCHEMA_VERSION,
    aggregateHeight: heights.reduce((sum, value) => sum + value, 0), maxHeight: Math.max(...heights), holes, bumpiness,
    toppedOut: projection.amountToppedOut ? 1 : 0, remainingIncoming: 0, deferredIncoming: projection.remainingRows,
    dueIncoming: 0, incomingNextLock: 0, confirmedIncoming: 0, tankedIncoming: projection.tankRows,
    visibleTopOutMargin: projection.visibleMarginAfterLock - projection.tankRows,
    outgoingBeforeCancel: projection.outgoingBeforeCancel, outgoingAfterCancel: projection.outgoingAfterCancel,
    cancelled: projection.cancelledRows, combo: projection.comboAfter, b2b: projection.b2bAfter,
    chargingLevel: projection.b2bAfter, surgeSent: projection.surgeSent,
  });
}

function boardFromCells(canonical) {
  const board = new Board({ width: canonical.width, height: canonical.height, buffer: 0 });
  for (let i = 0; i < canonical.cells.length; i += 1) if (canonical.cells[i] !== "_") {
    board.add([{ mino: CELL_TO_MINO[canonical.cells[i]], connections: 0 }, i % canonical.width, Math.floor(i / canonical.width)]);
  }
  return board;
}
function cellsFromBoard(board) { return board.state.flatMap((row) => row.map((tile) => tile === null ? "_" : MINO_TO_CELL[tile.mino])).join(""); }
function placedTetromino(board, placement) {
  const piece = new Tetromino({ symbol: CELL_TO_MINO[placement.piece], initialRotation: ROTATIONS[placement.rotation], boardHeight: board.height, boardWidth: board.width });
  piece.x = placement.x; piece.y = placement.y + (placement.piece === "I" ? 3 : placement.piece === "O" ? 1 : 2); return piece;
}
// The reach search's collision test, as a table: for each piece and rotation, the cell offsets from (x, y) that
// placedTetromino(...).absoluteBlocks gives (block [bx, by] lands at [x + bx, y + yOffset - by]), read once from the
// engine's own Tetromino. `occupancyFromCells` is the occupancy boardFromCells builds (buffer 0), so legalAt and
// highestInBoundsY answer exactly as the Tetromino/legal() versions they replace.
const PIECE_BLOCKS = (() => {
  const table = Object.create(null);
  for (const piece of ["I", "J", "L", "O", "S", "T", "Z"]) {
    const yOffset = piece === "I" ? 3 : piece === "O" ? 1 : 2;
    table[piece] = Object.freeze(Object.fromEntries(ROTATION_NAMES.map((rotation) => {
      const blocks = new Tetromino({ symbol: CELL_TO_MINO[piece], initialRotation: ROTATIONS[rotation], boardHeight: 40, boardWidth: 10 }).blocks;
      const offsets = Int8Array.from(blocks.flatMap(([bx, by]) => [bx, yOffset - by]));
      const ys = blocks.map(([, by]) => yOffset - by);
      return [rotation, Object.freeze({ offsets, high: Math.max(...ys), low: Math.min(...ys) })];
    })));
  }
  return Object.freeze(table);
})();
function occupancyFromCells(canonical) {
  const width = canonical.width, fullHeight = canonical.height, cells = canonical.cells;
  const occupied = new Uint8Array(width * fullHeight);
  const n = Math.min(cells.length, occupied.length);
  for (let i = 0; i < n; i += 1) if (cells[i] !== "_") occupied[i] = 1;
  return { width, fullHeight, occupied };
}
function pieceShape(placement) {
  const shape = PIECE_BLOCKS[placement.piece]?.[placement.rotation];
  if (shape === undefined) throw new Error(`unknown public piece pose ${placement.piece} ${placement.rotation}`);
  return shape;
}
function legalShapeAt(board, { offsets }, px, py) {
  const { width, fullHeight, occupied } = board;
  for (let i = 0; i < offsets.length; i += 2) {
    const x = px + offsets[i], by = py + offsets[i + 1];
    if (x < 0 || by < 0 || x >= width || by >= fullHeight || occupied[by * width + x] !== 0) return false;
  }
  return true;
}
function legalAt(board, placement, y) { return legalShapeAt(board, pieceShape(placement), placement.x, y); }
function highestInBoundsY(board, placement) {
  const { high, low } = pieceShape(placement);
  const top = board.fullHeight - 1 - high; return top + low < 0 ? null : top;
}
// A hard-drop move of `current` to (x, y): the key enqueue() would give that pose, and the pose itself only when unseen.
function enqueueShift(queue, seen, current, x, y) {
  const id = Number.isInteger(x) && x >= -3 && x <= 9 && Number.isInteger(y) && y >= -3 && y <= 39
    ? (((y + 4) * 16 + x + 4) * 4 + ROTATIONS[current.rotation]) * 4
    : `${x}:${y}:${current.rotation}:0:0`;
  if (!seen.has(id)) {
    seen.add(id);
    queue.push({ piece: current.piece, rotation: current.rotation, x, y, usedHold: current.usedHold, rotationEvidence: HARD_DROP });
  }
}
function enqueue(queue, seen, placement) {
  const evidence = placement.rotationEvidence;
  // Legal poses on the canonical 10x40 board have x in [-3, 9].
  // Pack exactly the former five key fields; traversal and witness order stay
  // unchanged. Keep a string fallback for callers outside that geometry.
  const id = Number.isInteger(placement.x) && placement.x >= -3 && placement.x <= 9 &&
      Number.isInteger(placement.y) && placement.y >= -3 && placement.y <= 39
    ? (((placement.y + 4) * 16 + placement.x + 4) * 4 + ROTATIONS[placement.rotation]) * 4 +
      (evidence.lastInputWasRotation ? 2 : 0) + (isFinOrTst(evidence) ? 1 : 0)
    : `${placement.x}:${placement.y}:${placement.rotation}:${evidence.lastInputWasRotation ? 1 : 0}:${isFinOrTst(evidence) ? 1 : 0}`;
  if (!seen.has(id)) { seen.add(id); queue.push(placement); }
}
function detectPublicSpin(piece, board, placement, rules) {
  if (!placement.rotationEvidence.lastInputWasRotation || rules.spinBonuses === "none") return "none";
  const all = [[-1, 0], [1, 0], [0, 1], [0, -1]].every(([dx, dy]) => !legal(piece.absoluteBlocks.map(([x, y]) => [x + dx, y + dy]), board.state));
  let tSpin = "none";
  if (piece.symbol === Mino.T) {
    const x = placement.x + 1; const y = placement.y + 1;
    const corners = [board.occupied(x - 1, y + 1), board.occupied(x + 1, y + 1), board.occupied(x - 1, y - 1), board.occupied(x + 1, y - 1)];
    if (corners.filter(Boolean).length >= 3) {
      const front = { spawn: [0, 1], right: [1, 3], reverse: [2, 3], left: [0, 2] }[placement.rotation];
      tSpin = front.every((index) => corners[index]) || isFinOrTst(placement.rotationEvidence) ? "normal" : "mini";
    }
  }
  if (rules.spinBonuses === "T-spins") return tSpin;
  if (rules.spinBonuses === "all-mini+") return spinRank(tSpin) >= 1 ? tSpin : all ? "mini" : "none";
  if (rules.spinBonuses === "all+") return spinRank(tSpin) >= 1 ? tSpin : all ? (piece.symbol === Mino.T ? "mini" : "normal") : "none";
  return tSpin;
}
function advancePieces(pieces, usedHold) {
  if (!usedHold) return { current: pieces.known[0] ?? null, hold: pieces.hold, known: pieces.known.slice(1), holdAvailable: true };
  if (pieces.hold !== null) return { current: pieces.known[0] ?? null, hold: pieces.current, known: pieces.known.slice(1), holdAvailable: true };
  return { current: pieces.known[1] ?? null, hold: pieces.current, known: pieces.known.slice(2), holdAvailable: true };
}
function finalPoseKey(placement) { return `${placement.piece}:${placement.rotation}:${placement.x}:${placement.y}:${placement.usedHold ? 1 : 0}`; }
function withoutSpin(candidate) { const { spin: _, ...placement } = candidate; return placement; }
function spinRank(spin) { return ({ none: 0, mini: 1, normal: 2 })[spin] ?? -1; }
function isFinOrTst(evidence) { const [x, y] = evidence.kickOffset ?? []; return ((evidence.kickId === "23" || evidence.kickId === "03") && x === 1 && y === -2) || ((evidence.kickId === "21" || evidence.kickId === "01") && x === -1 && y === -2); }
function occupiedHeight(board) { for (let y = board.height - 1; y >= 0; y -= 1) for (let x = 0; x < board.width; x += 1) if (board.cells[y * board.width + x] !== "_") return y + 1; return 0; }
function realisedCombat(projection) { return projection.outgoingAfterCancel + projection.cancelledRows; }
function assertOptions({ candidateLimit, rankPenalty, adjustmentScale, allowCompleteReturnedPrefix }) {
  if (!Number.isInteger(candidateLimit) || candidateLimit < 1 || candidateLimit > 64 || !Number.isFinite(rankPenalty) || rankPenalty < 0 || rankPenalty > 100 || !Number.isFinite(adjustmentScale) || adjustmentScale < 0 || adjustmentScale > 100 || typeof allowCompleteReturnedPrefix !== "boolean") throw new Error("amount-only public selector has invalid bounded settings");
}
