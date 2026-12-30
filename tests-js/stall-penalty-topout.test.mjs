import assert from "node:assert/strict";
import test from "node:test";
import { createGame, toS2GuiState } from "../cc2-gui/game.mjs";
import { projectStallPenaltyRows } from "../cc2-gui/human-play.mjs";
import { guiStateToCanonical } from "../src-js/gui-state.mjs";
import { withStallPenaltyRows } from "../src-js/stall-penalty-topout.mjs";

const stateOf = (board) => guiStateToCanonical({ ...toS2GuiState(createGame(42)), board });
const occupied = ({ board: { width, cells } }) => [...cells].flatMap((cell, index) => (cell === "_" ? [] : [[index % width, Math.floor(index / width)]]));

test("the penalty rows raise the board of the state, cell for cell as the page draws them, and touch nothing else", () => {
  const board = Array.from({ length: 40 }, () => Array(10).fill(null));
  board[0][4] = board[19][9] = "T";
  const state = stateOf(board);
  assert.equal(withStallPenaltyRows(state, 0), state);
  for (const rows of [1, 3, 20]) {
    const raised = withStallPenaltyRows(state, rows);
    assert.deepEqual({ ...raised, board: state.board }, state);
    const drawn = projectStallPenaltyRows(board, rows);
    assert.deepEqual(occupied(raised), drawn.flatMap((row, y) => row.flatMap((cell, x) => (cell === null ? [] : [[x, y]]))));
  }
  // Rows 0 to 19 are filled up to row 19: 20 more fit on the 40 rows, 21 do not.
  assert.equal(withStallPenaltyRows(state, 21), null);
  assert.equal(projectStallPenaltyRows(board, 21), null);
  assert.equal(withStallPenaltyRows(stateOf(Array.from({ length: 40 }, () => Array(10).fill(null))), 40), null);
});
