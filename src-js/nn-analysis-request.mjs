// What a decision of the network's search may know of a position, and the engine placement of the move it answers with. One
// implementation for every host of the experimental network bot: the local GUI's extension and the page of the static GUI, for
// SINGLE ANALYSIS (`request`) and for a real-time match of the static GUI (`matchRequest`).
// Pure functions without Node modules: this runs in the browser.
import { cc2PieceLocationOrigin } from "./cc2-s2-adapter.mjs";
import { SPINS, cellKey, engineLocks } from "./engine-locks.mjs";
import { guiStateToCanonical } from "./gui-state.mjs";
import { resolvePlacementRules } from "./ruleset-profiles.mjs";
import { projectS2AmountOnlyIncomingSnapshot } from "./s2-amount-only-incoming-snapshot.mjs";
import { createPlacedTetromino } from "./triangle/placement-adapter.mjs";

/** The bot on every host that offers it, and its name where it is for SINGLE ANALYSIS alone (its name in matches, with the same version, is in src-js/bot-parameters.mjs). */
export const BOT_ID = "nn-screen-o", BOT_LABEL = "Nold Nlear 1.3.1（実験・局面分析のみ）";
/** The letter of its network that sees the opponent's screen, in every message that names it. The id above is only a name: its letter is that of the first network. */
export const SCREEN_NETWORK = "R";
/** An analysed position: the engine plays 500 locks at most, and the search's multiplier table ends shortly after. */
export const MAX_PIECES = 499;
/** What a match tells the search as its number of locks (`matchClock`). */
export const MATCH_CLOCK = Object.freeze({ flatFrames: 10_800, flatPieces: 180, most: 480 });
const OBSERVATION = "s2-opponent-screen-observation/1", PIECES = "IOTLJSZ", FRAMES_PER_LOCK = 60;
const RUST_ROTATIONS = [["north", "spawn"], ["west", "left"], ["south", "reverse"], ["east", "right"]];

const count = (value) => Number.isSafeInteger(value) && value >= 0 && value < 2 ** 32;
const piece = (value) => typeof value === "string" && value.length === 1 && PIECES.includes(value);
/** The 10 x 40 cells of a canonical state (schema/canonical-state.schema.json), and one cell as the page holds it. */
const cells = (value) => typeof value === "string" && /^[IJLOSTZG_]{400}$/u.test(value);
const cell = (value) => value === null || (typeof value === "string" && /^[IJLOSTZG]$/u.test(value));
const MALFORMED = "この局面の HOLD・NEXT・盤面が正しい形ではありません";
/** What an analysis says of a side without a move: neither piece can spawn, or every lock lies above the rows of the network's policy. */
export const NO_MOVE = "この局面には、網が扱える置き方がありません";
const keys = (value, wanted) => value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join() === [...wanted].sort().join();

/**
 * The canonical state of the position a page asks about, for a host to call in place of `guiStateToCanonical`. Each cell and
 * piece is checked before that joins the cells into one string: there a list around a cell, or two cells in one beside an
 * empty one, can no longer be told from a board.
 */
export function questionState(guiState) {
  const { board, queue, hold } = guiState ?? {};
  if (!Array.isArray(board) || board.length !== 40 || ![...board].every((row) => Array.isArray(row) && row.length === 10 && [...row].every(cell))
    || !Array.isArray(queue) || ![...queue].every(piece) || !(hold === null || piece(hold))) throw new Error(MALFORMED);
  return guiStateToCanonical(guiState);
}

/** Why an object is not an observation of the opponent's screen, or null when it is one: its own form with nothing added. */
function formRefusal(screen) {
  if (screen === null || screen === undefined) return "no screen";
  if (!keys(screen, ["id", "frame", "board", "current", "hold", "next", "pendingRows", "b2b", "combo"]) || screen.id !== OBSERVATION) return "not the observation's form";
  if (!keys(screen.current, ["piece", "cells"]) || !piece(screen.current.piece) || !Array.isArray(screen.current.cells)) return "current piece";
  if (!Array.isArray(screen.board) || screen.board.length > 23 || !screen.board.every((row) => typeof row === "string" && /^[_XG]{10}$/u.test(row))) return "board";
  if (screen.hold !== null && !piece(screen.hold)) return "hold";
  if (!Array.isArray(screen.next) || screen.next.length !== 5 || !screen.next.every(piece)) return "next";
  if (!count(screen.pendingRows) || !count(screen.b2b) || !count(screen.combo)) return "counts";
  return null;
}

/**
 * Why a handed-over screen may not be used, or null when it may. It has to be the observation's own form with nothing
 * added, and it has to be the screen of the frame the turn was decided in: `decisionFrame`, which lies before the
 * position's own frame (the frame of the analysed lock). The page builds both with src-js/replay/replay-opponent-screen.mjs;
 * this check keeps a stale or mismatched pair out and cannot prove more than that.
 */
export function screenRefusal(screen, decisionFrame, positionFrame) {
  const form = formRefusal(screen);
  if (form !== null) return form;
  if (!Number.isSafeInteger(decisionFrame) || decisionFrame < 0 || screen.frame !== decisionFrame) return "not the decision frame's screen";
  if (!Number.isSafeInteger(positionFrame) || decisionFrame >= positionFrame) return "not before the position";
  return null;
}

/** The same for a piece of a match asked about in `requestFrame`: the referee shows both in one frame, and a screen of a later
 *  one may not be read. */
export function matchScreenRefusal(screen, requestFrame) {
  return formRefusal(screen) ?? (count(screen.frame) && screen.frame <= requestFrame ? null : "later than the request");
}

/** An opponent for a position that has none: an empty field, no attack and no chain, with the pieces of the asking player,
 * whom a real game deals the same sequence. It is an assumption, so the answer has to say so. */
function assumedOpponent(current, next) {
  return { board: [], current: { piece: current }, hold: null, next: next.slice(0, 5), pendingRows: 0, b2b: 0, combo: 0 };
}

/** The one place that writes a request, field by field: `own` is the asking player, `s` the opponent's screen or null. */
function line({ arm, pieces, sent, own, s }) {
  return {
    arm, pieces, opponentB2b: s === null ? 0 : s.b2b, sent,
    before: { cells: own.cells.replace(/_+$/u, ""), queue: [own.current, ...own.next].join(""), hold: own.hold,
      holdAvailable: true, b2b: own.b2b, combo: own.combo, pendingRows: own.pendingRows, dueThisLockRows: own.dueThisLockRows, lastWasClear: own.lastWasClear },
    ...(s !== null && { opponent: { id: OBSERVATION, frame: pieces * FRAMES_PER_LOCK, board: [...s.board], current: { piece: s.current.piece, cells: [] },
      hold: s.hold, next: [...s.next], pendingRows: s.pendingRows, b2b: s.b2b, combo: s.combo } }),
  };
}

/**
 * The request line of one position for the search `arm` names, without its id: `{ request, network, refusal }`. `network`
 * is SCREEN_NETWORK when the screen goes along and "A" when it does not; `refusal` then says why. Own incoming garbage goes as two row counts,
 * the own last lock as whether it cleared lines (a blocked piece rises then), the opponent as the observation with its frame set to the lock clock that the search expects (pieces * 60), after the
 * real frames were compared above. With `assumeOpponent` a position without a screen gets the assumed one above, so that
 * network answers it too: `assumed` is then true. A screen that was handed over and refused is never replaced.
 */
export function request({ state, opponentScreen = null, decisionFrame = null, arm, assumeOpponent = false }) {
  const pieces = state.time.piecesPlaced;
  if (!Number.isSafeInteger(pieces) || pieces < 0 || pieces > MAX_PIECES) throw new Error(`この bot が扱えるのは ${MAX_PIECES + 1} 手目までの局面です`);
  if (state.pieces.holdAvailable !== true) throw new Error("この bot は HOLD が使える局面だけを扱います");
  if (!piece(state.pieces.current)) throw new Error("この局面には操作中のミノがありません");
  // Copied into the request below, so nothing but the pieces and cells themselves may stand there.
  const { hold } = state.pieces, { lastWasClear } = state.movement, next = state.pieces.known.slice(0, 14);
  if (!(hold === null || piece(hold)) || !next.every(piece) || !cells(state.board.cells) || typeof lastWasClear !== "boolean") throw new Error(MALFORMED);
  const incoming = projectS2AmountOnlyIncomingSnapshot(state);
  const assumed = assumeOpponent && (opponentScreen === null || opponentScreen === undefined) && next.length >= 5;
  const refusal = assumed ? null : screenRefusal(opponentScreen, decisionFrame, state.time.logicalFrame);
  const s = assumed ? assumedOpponent(state.pieces.current, next) : opponentScreen;
  return { network: refusal === null ? SCREEN_NETWORK : "A", refusal, assumed, request: line({ arm, pieces, sent: Array(8).fill(0),
    own: { cells: state.board.cells, current: state.pieces.current, next, hold, b2b: state.chain.b2b, combo: state.chain.combo, lastWasClear, ...incoming },
    s: refusal === null ? s : null }) };
}

/**
 * The number of locks a match tells the search, whose clock is that number times 60 frames: the one with which it works out the
 * garbage multiplier the referee has. Up to 180 seconds both have 1.0; later it is the whole seconds of the round, whose
 * multiplier is within a second's rise (0.008) of the referee's; from 8 minutes on it stays that of 8 minutes, so that the
 * search never comes near the end of its table. With TIME PROGRESSION off nothing rises.
 */
export function matchClock({ frame, pieces, timeProgression }) {
  if (!count(frame) || !count(pieces) || typeof timeProgression !== "boolean") throw new Error("a match clock needs its frame, its locks and its time rule");
  if (!timeProgression || frame <= MATCH_CLOCK.flatFrames) return Math.min(pieces, MATCH_CLOCK.flatPieces);
  return Math.min(Math.floor(frame / FRAMES_PER_LOCK), MATCH_CLOCK.most);
}

/**
 * The request line of the piece a player of a match has to place: `{ request, assumed, refusal }`, with the fields of an
 * analysed position and no other. `decision` is the player's own amount-only decision state (its incoming rows as the lock
 * will meet them), `lastWasClear` whether its last lock cleared lines, `opponentScreen` the referee's observation of the opponent
 * in the same frame, `sent` the rows that the player's last eight locks sent after cancelling, newest first. A screen that is missing or may not be read is replaced by
 * the assumed opponent of an analysis: `refusal` then says why. `nextPieces` is how many of the player's own NEXT go along, at least
 * the five of an assumed opponent and at most the 14 the network has places for; that of the opponent is always its screen's five.
 */
export function matchRequest({ decision, lastWasClear, opponentScreen = null, sent, timeProgression, arm, nextPieces = 14 }) {
  const { board, pieces: { current, hold, known, holdAvailable }, chain, lockTime, incoming } = decision;
  if (holdAvailable !== true) throw new Error("この bot は HOLD が使える局面だけを扱います");
  const next = known.slice(0, nextPieces);
  if (!piece(current) || !(hold === null || piece(hold)) || !next.every(piece) || next.length < 5 || !cells(board.cells)
    || ![chain.b2b, chain.combo, incoming.pendingRows, incoming.dueThisLockRows].every(count) || typeof lastWasClear !== "boolean") throw new Error(MALFORMED);
  if (!Array.isArray(sent) || sent.length !== 8 || !sent.every(count)) throw new Error("a match request needs the rows of the last eight locks");
  const refusal = matchScreenRefusal(opponentScreen, lockTime.logicalFrame);
  return { refusal, assumed: refusal !== null, request: line({ arm, sent: [...sent],
    pieces: matchClock({ frame: lockTime.logicalFrame, pieces: lockTime.piecesPlaced, timeProgression }),
    own: { cells: board.cells, current, next, hold, b2b: chain.b2b, combo: chain.combo, pendingRows: incoming.pendingRows, dueThisLockRows: incoming.dueThisLockRows, lastWasClear },
    s: refusal === null ? opponentScreen : assumedOpponent(current, next) }) };
}

const poseCells = new Map();
/** Policy index -> { usedHold, key: `cells|spin` }, decoded here independently of the Rust code. */
export function decodeIndex(index, state) {
  const usedHold = index >= 2880, i = index % 2880;
  const [r, x, y, spin] = [Math.floor(i / 720), Math.floor(i / 72) % 10, Math.floor(i / 3) % 24, i % 3];
  const piece = usedHold ? state.pieces.hold ?? state.pieces.known[0] : state.pieces.current;
  const pose = `${piece}${r}`;
  if (!poseCells.has(pose)) {
    const [ox, oy] = cc2PieceLocationOrigin(piece, RUST_ROTATIONS[r][0]);
    poseCells.set(pose, createPlacedTetromino({ width: 10, height: 40 }, { piece, rotation: RUST_ROTATIONS[r][1], x: ox, y: oy }).absoluteBlocks);
  }
  const [ox, oy] = cc2PieceLocationOrigin(piece, RUST_ROTATIONS[r][0]);
  // The pose itself, without a last turn: how the match adapter plays a move that no input sequence reaches.
  const pose0 = { piece, rotation: RUST_ROTATIONS[r][1], x: x + ox, y: y + oy, usedHold,
    rotationEvidence: { lastInputWasRotation: false, kickIndex: null, kickId: null, kickOffset: null } };
  return { usedHold, piece, unreached: pose0, key: `${cellKey(poseCells.get(pose).map(([cx, cy]) => [cx + x, cy + y]))}|${SPINS[spin]}` };
}

/** The placement of the move a search answered with, with the rotation evidence the Simulator needs. A move the match engine
 *  cannot lock from its spawn is an error and never a placement. */
export function placementOf(index, state) {
  const move = decodeIndex(index, state);
  const placement = engineLocks(state, move.piece, move.usedHold, resolvePlacementRules(state.rulesetId)).get(move.key);
  if (!placement) throw new Error(`the network's move is not an engine lock: ${index}`);
  return placement;
}
