// What a decision of the network's search may know of a position, and the engine placement of the move it answers with. One
// implementation for every host of the experimental analysis bot: the local GUI's extension and the page of the static GUI.
// Pure functions without Node modules: this runs in the browser.
import { cc2PieceLocationOrigin } from "./cc2-s2-adapter.mjs";
import { SPINS, cellKey, engineLocks } from "./engine-locks.mjs";
import { guiStateToCanonical } from "./gui-state.mjs";
import { resolvePlacementRules } from "./ruleset-profiles.mjs";
import { projectS2AmountOnlyIncomingSnapshot } from "./s2-amount-only-incoming-snapshot.mjs";
import { createPlacedTetromino } from "./triangle/placement-adapter.mjs";

/** The bot on every host that offers it: for SINGLE ANALYSIS only, never a bot of a match or of INPUT. */
export const BOT_ID = "nn-screen-o", BOT_LABEL = "Nold Nlear（実験・局面分析のみ）";
/** The letter of its network that sees the opponent's screen, in every message that names it. The id above is only a name: its letter is that of the first network. */
export const SCREEN_NETWORK = "Q";
/** The engine plays 500 locks at most, and the search's multiplier table ends shortly after. */
export const MAX_PIECES = 499;
const OBSERVATION = "s2-opponent-screen-observation/1", PIECES = "IOTLJSZ", FRAMES_PER_LOCK = 60;
const RUST_ROTATIONS = [["north", "spawn"], ["west", "left"], ["south", "reverse"], ["east", "right"]];

const count = (value) => Number.isSafeInteger(value) && value >= 0 && value < 2 ** 32;
const piece = (value) => typeof value === "string" && value.length === 1 && PIECES.includes(value);
/** The 10 x 40 cells of a canonical state (schema/canonical-state.schema.json), and one cell as the page holds it. */
const cells = (value) => typeof value === "string" && /^[IJLOSTZG_]{400}$/u.test(value);
const cell = (value) => value === null || (typeof value === "string" && /^[IJLOSTZG]$/u.test(value));
const MALFORMED = "この局面の HOLD・NEXT・盤面が正しい形ではありません";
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

/**
 * Why a handed-over screen may not be used, or null when it may. It has to be the observation's own form with nothing
 * added, and it has to be the screen of the frame the turn was decided in: `decisionFrame`, which lies before the
 * position's own frame (the frame of the analysed lock). The page builds both with src-js/replay/replay-opponent-screen.mjs;
 * this check keeps a stale or mismatched pair out and cannot prove more than that.
 */
export function screenRefusal(screen, decisionFrame, positionFrame) {
  if (screen === null || screen === undefined) return "no screen";
  if (!keys(screen, ["id", "frame", "board", "current", "hold", "next", "pendingRows", "b2b", "combo"]) || screen.id !== OBSERVATION) return "not the observation's form";
  if (!keys(screen.current, ["piece", "cells"]) || !piece(screen.current.piece) || !Array.isArray(screen.current.cells)) return "current piece";
  if (!Array.isArray(screen.board) || screen.board.length > 23 || !screen.board.every((row) => typeof row === "string" && /^[_XG]{10}$/u.test(row))) return "board";
  if (screen.hold !== null && !piece(screen.hold)) return "hold";
  if (!Array.isArray(screen.next) || screen.next.length !== 5 || !screen.next.every(piece)) return "next";
  if (!count(screen.pendingRows) || !count(screen.b2b) || !count(screen.combo)) return "counts";
  if (!Number.isSafeInteger(decisionFrame) || decisionFrame < 0 || screen.frame !== decisionFrame) return "not the decision frame's screen";
  if (!Number.isSafeInteger(positionFrame) || decisionFrame >= positionFrame) return "not before the position";
  return null;
}

/** An opponent for a position that has none: an empty field, no attack and no chain, with the pieces of the asking player,
 * whom a real game deals the same sequence. It is an assumption, so the answer has to say so. */
function assumedOpponent(current, next) {
  return { board: [], current: { piece: current }, hold: null, next: next.slice(0, 5), pendingRows: 0, b2b: 0, combo: 0 };
}

/**
 * The request line of one position for the search `arm` names, without its id: `{ request, network, refusal }`. `network`
 * is SCREEN_NETWORK when the screen goes along and "A" when it does not; `refusal` then says why. Own incoming garbage goes as two row counts, the
 * opponent as the observation with its frame set to the lock clock that the search expects (pieces * 60), after the
 * real frames were compared above. With `assumeOpponent` a position without a screen gets the assumed one above, so that
 * network answers it too: `assumed` is then true. A screen that was handed over and refused is never replaced.
 */
export function request({ state, opponentScreen = null, decisionFrame = null, arm, assumeOpponent = false }) {
  const pieces = state.time.piecesPlaced;
  if (!Number.isSafeInteger(pieces) || pieces < 0 || pieces > MAX_PIECES) throw new Error(`この bot が扱えるのは ${MAX_PIECES + 1} 手目までの局面です`);
  if (state.pieces.holdAvailable !== true) throw new Error("この bot は HOLD が使える局面だけを扱います");
  if (!piece(state.pieces.current)) throw new Error("この局面には操作中のミノがありません");
  // Copied into the request below, so nothing but the pieces and cells themselves may stand there.
  const { hold } = state.pieces, next = state.pieces.known.slice(0, 14);
  if (!(hold === null || piece(hold)) || !next.every(piece) || !cells(state.board.cells)) throw new Error(MALFORMED);
  const incoming = projectS2AmountOnlyIncomingSnapshot(state);
  const assumed = assumeOpponent && (opponentScreen === null || opponentScreen === undefined) && next.length >= 5;
  const refusal = assumed ? null : screenRefusal(opponentScreen, decisionFrame, state.time.logicalFrame);
  const s = assumed ? assumedOpponent(state.pieces.current, next) : opponentScreen;
  return { network: refusal === null ? SCREEN_NETWORK : "A", refusal, assumed, request: {
    arm, pieces, opponentB2b: refusal === null ? s.b2b : 0, sent: Array(8).fill(0),
    before: { cells: state.board.cells.replace(/_+$/u, ""), queue: [state.pieces.current, ...next].join(""), hold,
      holdAvailable: true, b2b: state.chain.b2b, combo: state.chain.combo, pendingRows: incoming.pendingRows, dueThisLockRows: incoming.dueThisLockRows },
    ...(refusal === null && { opponent: { id: OBSERVATION, frame: pieces * FRAMES_PER_LOCK, board: [...s.board], current: { piece: s.current.piece, cells: [] },
      hold: s.hold, next: [...s.next], pendingRows: s.pendingRows, b2b: s.b2b, combo: s.combo } }),
  } };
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
