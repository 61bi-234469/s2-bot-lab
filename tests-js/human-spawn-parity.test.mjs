// The 1P page decides without the engine whether its piece can come out (cc2-gui/human-play.mjs spawnPlacement), because the
// engine is no browser module of the local GUI. The host decides the match with the engine (src-js/match-terminal-rule.mjs).
// This holds the two together: the same verdict, and the same row for a piece that comes out.
import assert from "node:assert/strict";
import test from "node:test";
import { PIECES, createGame, toS2GuiState } from "../cc2-gui/game.mjs";
import { pieceCells, projectStallPenaltyRows, spawnPlacement } from "../cc2-gui/human-play.mjs";
import { GUI_MATCH_TERMINAL_RULE } from "../src-js/bot-match-options.mjs";
import { guiStateToCanonical } from "../src-js/gui-state.mjs";
import { isHoldSpawnBlocked, isToppedOut } from "../src-js/match-terminal-rule.mjs";
import { RULESET_IDS, resolvePlacementRules } from "../src-js/ruleset-profiles.mjs";
import { withStallPenaltyRows } from "../src-js/stall-penalty-topout.mjs";
import { createEngineFrameSpawnContinuation } from "../src-js/triangle/engine-frame-move-generation.mjs";
import { placementGeometry } from "../src-js/triangle/placement-geometry.mjs";

const rules = resolvePlacementRules(RULESET_IDS.s2Observed), geometry = placementGeometry(rules);
const base = guiStateToCanonical(toS2GuiState(createGame(42)));
const empty = () => Array.from({ length: 40 }, () => Array(10).fill(null));
const canonical = (board, piece, clutch) => ({ ...base,
  board: { ...base.board, cells: board.flat().map((cell) => cell ?? "_").join("") },
  movement: { ...base.movement, lastWasClear: clutch }, pieces: { ...base.pieces, current: piece } });
const lowest = (placement) => Math.min(...pieceCells(geometry, placement).map(([, y]) => y));
const engineY = (state) => createEngineFrameSpawnContinuation(state, rules).snapshot.falling.location[1];

function agrees(board, label) {
  const seen = { out: 0, risen: 0 };
  for (const piece of PIECES) for (const clutch of [false, true]) {
    const state = canonical(board, piece, clutch), placement = spawnPlacement(geometry, board, piece, false, clutch);
    assert.equal(placement === null, isToppedOut(state, GUI_MATCH_TERMINAL_RULE), `${label} ${piece} clutch=${clutch}`);
    if (placement === null) { seen.out += 1; continue; }
    const rise = lowest(placement) - 21;
    assert.equal(rise, engineY(state) - engineY(canonical(empty(), piece, false)), `${label} ${piece} clutch=${clutch} row`);
    if (rise > 0) seen.risen += 1;
    // A HOLD brings the piece out in the same way.
    for (const [hold, known] of [[piece, ["O"]], [null, [piece]]]) {
      assert.equal(isHoldSpawnBlocked({ ...state, pieces: { ...state.pieces, current: "S", hold, known } }), false, `${label} HOLD ${piece}`);
    }
  }
  return seen;
}

test("one cell anywhere around the spawn gives the page and the engine the same answer", () => {
  let out = 0;
  for (let y = 19; y < 25; y += 1) for (let x = 0; x < 10; x += 1) {
    const board = empty();
    board[y][x] = "G";
    out += agrees(board, `cell ${x},${y}`).out;
  }
  assert.ok(out > 0);
});

test("full rows up to any height, with and without a hole at the spawn", () => {
  for (let rows = 0; rows <= 40; rows += 1) {
    const board = empty().map((row, y) => row.map(() => (y < rows ? "G" : null)));
    agrees(board, `${rows} rows`);
    agrees(board.map((row) => row.map((cell, x) => (x >= 3 && x <= 6 ? null : cell))), `${rows} rows with a well`);
  }
});

test("random boards above row 20, after a clear and not", () => {
  let seed = 20261230;
  const random = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 2 ** 32; };
  const seen = { out: 0, risen: 0 };
  for (let run = 0; run < 400; run += 1) {
    const top = 20 + Math.floor(random() * 21), density = 0.1 + random() * 0.6;
    const board = empty().map((row, y) => row.map(() => (y < 18 || (y < top && random() < density) ? "G" : null)));
    const found = agrees(board, `run ${run}`);
    seen.out += found.out; seen.risen += found.risen;
  }
  assert.ok(seen.out > 100 && seen.risen > 100, JSON.stringify(seen));
});

test("a STALL PENALTY row takes the spawn away on the page and on the host at the same count", () => {
  const board = empty();
  for (let y = 0; y < 15; y += 1) board[y][3 + (y % 4)] = "T";
  for (const piece of PIECES) {
    const outs = [];
    for (let rows = 0; rows <= 27; rows += 1) {
      const raised = projectStallPenaltyRows(board, rows), state = withStallPenaltyRows(canonical(board, piece, false), rows);
      assert.equal(raised === null, state === null, `${rows} rows`);
      const out = raised === null || spawnPlacement(geometry, raised, piece) === null;
      assert.equal(out, state === null || isToppedOut(state, GUI_MATCH_TERMINAL_RULE), `${piece} ${rows} rows`);
      outs.push(out);
    }
    // Below row 21 nothing is lost, and the board runs out of its 40 rows only long after the spawn is gone.
    assert.ok(outs.indexOf(true) >= 7 && outs.at(-1), `${piece} ${outs.indexOf(true)}`);
  }
});
