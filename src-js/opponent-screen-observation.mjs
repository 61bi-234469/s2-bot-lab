/**
 * The opponent's current state as a TETR.IO screen shows it: all a bot decision may read of the opponent.
 *
 * `projectOpponentScreenObservation` is the only way from the referee's view of a player to that observation. It
 * copies the field (empty / block / garbage per cell), the falling piece and its cells, HOLD, the first five NEXT,
 * the receive gauge as one row count, and the B2B and combo counts. The NEXT past five, packets and their readiness,
 * hole columns of rows that have not risen, RNG and statistics have no field here.
 *
 * The schema is what a host outside this lab could fill from a TETR.IO client or from the screen itself: a host
 * that cannot supply a field leaves it null, and `frame` says when the opponent was seen, which may be earlier
 * than the request (a network client sees the opponent late). This lab's referee observes at the request frame.
 */
export const OPPONENT_SCREEN_OBSERVATION_ID = 's2-opponent-screen-observation/1';
export const OPPONENT_SCREEN_NEXT = 5;
/** Rows a screen shows: the 20 of the field and the 3 above it that this lab's live view draws. */
export const OPPONENT_SCREEN_ROWS = 23;

const count = (value) => Math.max(0, value + 1);

/**
 * `player`: one entry of `refereeView().players` (src-js/replay/ttrm-simulator.mjs). `frame`: the frame it was read at.
 * `board` is rows from the floor up, one string of `_` (empty), `X` (block) or `G` (garbage) per row, without the
 * empty rows above the stack; `current.cells` are [x, row] in the same coordinates. Rows from OPPONENT_SCREEN_ROWS up
 * are off the screen: their cells, and the falling piece's cells there, are left out (a piece wholly above has no cells).
 */
export function projectOpponentScreenObservation(player, frame) {
  if (!Number.isSafeInteger(frame) || frame < 0) throw new Error('opponent observation needs its frame');
  const board = player.board.slice(0, OPPONENT_SCREEN_ROWS).map(row => row.map(cell => cell === null ? '_' : cell === 'G' ? 'G' : 'X').join(''));
  while (board.length > 0 && !/[XG]/.test(board.at(-1))) board.pop();
  return {
    id: OPPONENT_SCREEN_OBSERVATION_ID,
    frame,
    board,
    current: { piece: player.current, cells: player.activeCells.filter(([, y]) => y < OPPONENT_SCREEN_ROWS).map(([x, y]) => [x, y]).sort((a, b) => a[1] - b[1] || a[0] - b[0]) },
    hold: player.hold,
    next: player.next.slice(0, OPPONENT_SCREEN_NEXT),
    pendingRows: player.pendingRows,
    b2b: count(player.stats.b2b),
    combo: count(player.stats.combo),
  };
}
