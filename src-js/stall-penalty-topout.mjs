/**
 * The position the 1P side plays on under `rows` STALL PENALTY rows: its canonical board raised by that many filled rows, or
 * null once settled cells leave the 40-row board. The rows belong to the referee of the 1P side and never enter the match.
 */
export function withStallPenaltyRows(state, rows) {
  if (!Number.isSafeInteger(rows) || rows < 0) throw new Error("stall penalty row count must be a non-negative integer");
  if (rows === 0) return state;
  const { width, height, cells } = state.board;
  const kept = Math.max(0, height - rows) * width;
  if (rows >= height || /[^_]/u.test(cells.slice(kept))) return null;
  return { ...state, board: { ...state.board, cells: "G".repeat(rows * width) + cells.slice(0, kept) } };
}
