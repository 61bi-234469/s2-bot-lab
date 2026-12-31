import { dropped, lockSubmission, pieceCells, rotated, shifted, spawnPlacement } from "../../cc2-gui/human-play.mjs";
import { placementGeometry } from "../../src-js/triangle/placement-geometry.mjs";
import { RULESET_IDS, resolvePlacementRules } from "../../src-js/ruleset-profiles.mjs";

const geometry = placementGeometry(resolvePlacementRules(RULESET_IDS.s2Observed));

/** What the 1P page knows of its position from a match view: the same functions and inputs as `spawnHumanPiece` and `humanHold`. */
export function humanTurn(view) {
  const player = view.bots.find((bot) => bot.id === view.humanSide);
  const spawn = (piece, usedHold) => spawnPlacement(geometry, player.board, piece, usedHold, player.lastWasClear);
  return { player, active: spawn(player.current, false), held: spawn(player.hold ?? player.next[0], true) };
}

/** Moves the piece to the column `x` in the given rotation, drops it, and gives the body of the lock; null when it cannot get there. */
export function dropAt(view, active, { x, turns = 0 }) {
  const { board } = view.bots.find((bot) => bot.id === view.humanSide);
  let placement = active;
  for (let turn = 0; turn < turns; turn += 1) placement = placement && rotated(geometry, board, placement, 1);
  const left = (value) => Math.min(...pieceCells(geometry, value).map(([column]) => column));
  while (placement && left(placement) !== x) placement = shifted(geometry, board, placement, Math.sign(x - left(placement)), 0);
  return placement && { placement: lockSubmission(dropped(geometry, board, placement)) };
}

/**
 * Plays the 1P side through `call(path, body)` until the match ends, dropping each piece where `where(piece, view)` says.
 * After every lock the page's own reading must be the host's: it plays on exactly while its next piece can come out.
 * Returns the last view and how often the board was above row 20 while the match went on.
 */
export async function playHuman(call, view, where, { claimBlockedHold = false, limit = 200 } = {}) {
  let aboveRow20 = 0;
  for (let lock = 0; lock < limit; lock += 1) {
    const { player, active, held } = humanTurn(view);
    if ((active === null) !== view.outcome.complete) throw new Error(`the page ${active ? "can" : "cannot"} play, the host says ${JSON.stringify(view.outcome)}`);
    if (active === null) return { view, aboveRow20, locks: lock };
    if (player.board.slice(20).some((row) => row.some((cell) => cell !== null))) aboveRow20 += 1;
    if (held === null && claimBlockedHold) return { view: await call("/api/match/human-topout", { usedHold: true }), aboveRow20, locks: lock, before: view };
    const body = dropAt(view, active, where(player.current, view));
    if (body === null) throw new Error(`${player.current} cannot reach its column at lock ${lock}`);
    view = await call("/api/match/human-lock", { ...body, lockFrame: 60 * (lock + 1) });
  }
  throw new Error(`no end in ${limit} locks`);
}
