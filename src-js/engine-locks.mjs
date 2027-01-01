// Every lock the match engine allows from where it spawns the piece, by breadth-first search with the engine's own spawn, collision
// and kick functions. The S2 spin of a lock is the JS Simulator's, for each last input that can end in the pose.
import { Tetromino, legal, performKick } from "@haelp/teto/engine";
import { canonicalBoardToTriangle, evaluatePlacement } from "./triangle/placement-adapter.mjs";

export const SPINS = ["none", "mini", "normal"];
const NAMES = ["spawn", "right", "reverse", "left"];
const BOX = { I: 4, O: 2 };
const FALL = 0.04; // the engine's spawn height is 20 + 2.04

export const cellKey = (cells) => cells.map(([x, y]) => y * 10 + x).sort((a, b) => a - b).join(".");

/**
 * Map `cells|spin` -> placement (with rotation evidence) for one piece, empty when it cannot spawn. Throws if the Simulator refuses
 * a lock. The piece starts in the engine's spawn pose; right after a lock that cleared lines (`movement.lastWasClear`) a blocked
 * one rises until it fits. `from`: [x, y] of that first pose, for a caller that has it from the engine itself.
 */
export function engineLocks(state, piece, usedHold, rules, count = { evaluated: 0 }, from = null) {
  const board = canonicalBoardToTriangle(state.board).state;
  const spawn = new Tetromino({ symbol: piece.toLowerCase(), initialRotation: 0, boardHeight: 20, boardWidth: 10 });
  const at = (r, x, y) => spawn.states[r].map(([bx, by]) => [bx + x, y - by]);
  const poses = new Map(); // r,x,y -> last inputs
  const queue = [];
  const reach = (r, x, y, evidence) => {
    const key = `${r},${x},${y}`;
    let inputs = poses.get(key);
    if (!inputs) { poses.set(key, inputs = new Map()); queue.push([r, x, y]); }
    inputs.set(evidence === null ? "move" : `${evidence.kickId}:${evidence.kickIndex}`, evidence);
  };
  let [sx, sy] = from ?? [spawn.location[0], Math.floor(spawn.location[1])];
  if (from === null && state.movement?.lastWasClear === true) while (sy < state.board.height && !legal(at(0, sx, sy), board)) sy += 1;
  if (!legal(at(0, sx, sy), board)) return new Map();
  reach(0, sx, sy, null);
  for (let i = 0; i < queue.length; i += 1) {
    const [r, x, y] = queue[i];
    for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1]]) if (legal(at(r, x + dx, y + dy), board)) reach(r, x + dx, y + dy, null);
    for (const turn of [1, 3, 2]) {
      const to = (r + turn) % 4;
      const kick = performKick("SRS+", spawn.symbol, [x, y + FALL], [0, 0], false, spawn.states[to], r, to, board);
      if (kick === true) reach(to, x, y, { lastInputWasRotation: true, kickIndex: 0, kickId: "00", kickOffset: [0, 0] });
      else if (kick) reach(to, kick.newLocation[0], Math.floor(kick.newLocation[1]),
        { lastInputWasRotation: true, kickIndex: kick.index, kickId: kick.id, kickOffset: kick.kick.map((v) => v + 0) });
    }
  }
  const locks = new Map();
  const probe = { ...state, pieces: { ...state.pieces, known: state.pieces.known.slice(0, 2) } };
  for (const [key, inputs] of poses) {
    const [r, x, y] = key.split(",").map(Number);
    if (legal(at(r, x, y - 1), board)) continue;
    const cells = cellKey(at(r, x, y));
    for (const evidence of inputs.values()) {
      const placement = { piece, rotation: NAMES[r], x, y: y - (BOX[piece] ?? 3) + 1, usedHold,
        rotationEvidence: evidence ?? { lastInputWasRotation: false, kickIndex: null, kickId: null, kickOffset: null } };
      const result = evaluatePlacement(probe, placement, rules);
      count.evaluated += 1;
      if (!result.legality.legal) throw new Error(`the Simulator refuses an engine lock: ${JSON.stringify(placement)} ${result.legality.reason}`);
      const id = `${cells}|${result.lockResult.spin}`;
      if (!locks.has(id)) locks.set(id, placement);
    }
  }
  return locks;
}
