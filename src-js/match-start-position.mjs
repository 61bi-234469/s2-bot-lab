import { boardFromCells, extendSeededQueue, extendTriangleSeededQueue, fillSevenBag, normalizeTriangleSeed, spawnFits } from "../cc2-gui/game.mjs";

/**
 * A match that starts from a position of a replay: what the page may ask for, and the same position in the two forms the
 * matches start from, the Engine of an INPUT round and the canonical state of a fixed-search match. Both hosts use it.
 *
 * The page takes the position from the replay (`replayStartPosition`, src-js/replay/replay-analysis-position.mjs). Nothing of it
 * reaches a bot but what the match then shows everybody: the seed of the bag and the state of the holes stay with the referee.
 */

export const MATCH_START_POSITION_ID = "match-start-position/1";

const SIDES = Object.freeze(["left", "right"]);
const PIECES = "IOTLJSZ";
const COUNT_LIMIT = 1_000_000, DRAWN_LIMIT = 100_000, PACKET_LIMIT = 100, ROW_LIMIT = 400, NEXT_LIMIT = 20;
/** The Engine holds whole bags, 14 pieces or more before it takes one (INPUT_EXECUTION_PROFILE.queueMinimum). */
const QUEUE_MINIMUM = 14;

/**
 * `{ left, right }` with a checked position or null for each side, or null for an ordinary start, which has no such key in its
 * request. Throws for anything else: a wrong position must not open a round.
 */
export function normalizeStartPositions(input, { types }) {
  if (input === undefined || input === null) return null;
  if (typeof input !== "object" || Array.isArray(input) || Object.keys(input).some((key) => !SIDES.includes(key))) throw new Error("start positions must name left and right");
  const positions = Object.fromEntries(SIDES.map((side) => [side, input[side] === undefined || input[side] === null ? null : checkedPosition(input[side], side)]));
  if (positions.left === null && positions.right === null) return null;
  // It is handed the whole canonical state, the next holes included, and a position brings rows on the gauge from the first move on.
  if (SIDES.some((side) => types[side] === "s2-simple")) throw new Error("s2-simple cannot play from a start position");
  return Object.freeze(positions);
}

function checkedPosition(input, side) {
  const fail = (what) => { throw new Error(`the start position of ${side} has ${what}`); };
  const count = (value, limit, what) => (Number.isSafeInteger(value) && value >= 0 && value <= limit ? value : fail(what));
  const piece = (value, what) => (typeof value === "string" && value.length === 1 && PIECES.includes(value) ? value : fail(what));
  const { board, hold, next, garbage, hole, bag } = typeof input === "object" && input !== null ? input : fail("no data");
  if (typeof board !== "string" || !/^[_GIOTLJSZ]{400}$/.test(board)) fail("an invalid board");
  const rows = boardFromCells(board);
  if (rows.some((row) => !row.includes(null))) fail("a full row");
  const current = piece(input.current, "an invalid current piece");
  if (!spawnFits(rows, current)) fail("no room for its piece to come out");
  if (!Array.isArray(next) || next.length < 1 || next.length > NEXT_LIMIT) fail("an invalid NEXT");
  if (!Array.isArray(garbage) || garbage.length > PACKET_LIMIT) fail("invalid incoming rows");
  const packets = garbage.map((packet) => ({ amount: count(packet?.amount, ROW_LIMIT, "invalid incoming rows"), holeSize: count(packet?.holeSize, 10, "invalid incoming rows") }));
  if (packets.some(({ amount, holeSize }) => amount < 1 || holeSize < 1) || packets.reduce((sum, { amount }) => sum + amount, 0) > ROW_LIMIT) fail("invalid incoming rows");
  if (!Number.isSafeInteger(hole?.column) || hole.column < -1 || hole.column > 9 || typeof hole.changed !== "boolean") fail("an invalid hole");
  if (typeof input.lastWasClear !== "boolean") fail("no word on its last lock");
  return Object.freeze({
    turn: count(input.turn, COUNT_LIMIT, "an invalid turn"),
    board,
    current,
    hold: hold === null ? null : piece(hold, "an invalid HOLD"),
    next: Object.freeze(next.map((value) => piece(value, "an invalid NEXT"))),
    combo: count(input.combo, COUNT_LIMIT, "an invalid combo"),
    b2b: count(input.b2b, COUNT_LIMIT, "an invalid B2B"),
    lastWasClear: input.lastWasClear,
    piecesPlaced: count(input.piecesPlaced, COUNT_LIMIT, "an invalid piece count"),
    drawnBefore: count(input.drawnBefore, DRAWN_LIMIT, "an invalid piece count"),
    sent: count(input.sent, COUNT_LIMIT, "invalid sent rows"),
    garbage: Object.freeze(packets),
    hole: Object.freeze({ column: hole.column, changed: hole.changed }),
    bag: bag === null || bag === undefined ? null : Object.freeze({ seed: count(bag.seed, 0xffff_ffff, "an invalid bag seed") }),
  });
}

/**
 * The pieces a side starts with, the current one first, and how they go on: `{ queue, model, bagSeed }`, where `model` is the
 * generator ("triangle" or "legacy") that `extendStartQueue` continues from `bagSeed`. The queue ends with a whole bag.
 *
 * Where the bag of the replay deals the recorded pieces it goes on dealing, as the round did. Otherwise the recorded pieces
 * stand, the rest of their last bag follows in an order of the match's own `seed`, and then that generator.
 */
export function startQueue(position, { seed, model }) {
  const known = [position.current, ...position.next], { drawnBefore } = position;
  if (position.bag !== null) {
    const dealt = extendTriangleSeededQueue([], normalizeTriangleSeed(position.bag.seed), 7 * Math.ceil((drawnBefore + QUEUE_MINIMUM) / 7));
    const queue = dealt.queue.slice(drawnBefore);
    if (known.every((piece, index) => queue[index] === piece)) return { queue, model: "triangle", bagSeed: dealt.bagSeed };
  }
  const filled = fillSevenBag(known, { seed: model === "triangle" ? normalizeTriangleSeed(seed) : seed, minimumLength: QUEUE_MINIMUM,
    offset: (7 - drawnBefore % 7) % 7, extend: EXTEND[model] });
  return { ...filled, model };
}

const EXTEND = Object.freeze({ triangle: extendTriangleSeededQueue, legacy: extendSeededQueue });

/** A queue of a side, made longer by the generator its start named. */
export const extendStartQueue = (queue, { model, bagSeed }, minimumLength) => EXTEND[model](queue, bagSeed, minimumLength);

/** The position as the referee of an INPUT round puts it into its Engine (`startPosition` of `createInputReplaySession`). */
export function engineStartPosition(position, { seed }) {
  const { queue, bagSeed } = startQueue(position, { seed, model: "triangle" });
  const { board, hold, combo, b2b, piecesPlaced, lastWasClear, sent, hole, garbage } = position;
  return { board, queue, bagSeed, hold, combo, b2b, piecesPlaced, lastWasClear, sent, hole, garbage };
}

/**
 * The start of a fixed-search match: the canonical state of each side, the generator each queue goes on with, and the first
 * free packet id. `initial` is the ordinary start, which a side without a position keeps.
 */
export function canonicalStartPositions(positions, { initial, seed, bagSeed }) {
  const states = {}, queues = {};
  let packetId = 1;
  for (const [index, side] of SIDES.entries()) {
    const position = positions?.[side] ?? null, state = structuredClone(initial);
    states[side] = state;
    queues[side] = { model: "legacy", bagSeed };
    if (position === null) continue;
    const { queue, ...generator } = startQueue(position, { seed, model: "legacy" });
    queues[side] = generator;
    state.board.cells = position.board;
    Object.assign(state.pieces, { current: queue[0], hold: position.hold, known: queue.slice(1) });
    Object.assign(state.chain, { combo: position.combo, b2b: position.b2b });
    state.time.piecesPlaced = position.piecesPlaced;
    state.movement.lastWasClear = position.lastWasClear;
    Object.assign(state.garbage.generatorState, { lastHoleColumn: position.hole.column, holeChanged: position.hole.changed, sentForOpener: position.sent });
    // Every row on the gauge counts as arriving at the start, whenever it came in the replay: the clock starts at 0.
    state.garbage.packets = position.garbage.map(({ amount, holeSize }, order) =>
      ({ packetId: packetId++, sourceGameId: 2 - index, amount, holeSize, arrivalFrame: 0, confirmed: true, order }));
  }
  return { states, queues, nextPacketId: packetId };
}

/** What a round says of its start: which turn of the replay each side came from, and nothing of whose replay it was. */
export function startPositionRecord(positions) {
  return { id: MATCH_START_POSITION_ID, enabled: positions !== null,
    ...(positions === null ? {} : Object.fromEntries(SIDES.map((side) => [side, positions[side] === null ? null : { turn: positions[side].turn }]))) };
}

/** What a saved fixed-search round keeps of each side's start beside its board and pieces, so that it can be a start again. */
export function startCounters(positions) {
  return Object.fromEntries(SIDES.filter((side) => positions?.[side] != null).map((side) => {
    const { combo, b2b, lastWasClear, piecesPlaced, drawnBefore } = positions[side];
    return [side, { combo, b2b, lastWasClear, piecesPlaced, drawnBefore }];
  }));
}

/** The pieces a side had placed before the match, which its counts on the screen leave out. */
export const placedBefore = (positions, side) => positions?.[side]?.piecesPlaced ?? 0;
