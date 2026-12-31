/**
 * Search states for Raw CC2 and the chouhy fork, from low boards to boards above their entry row, with holes and overhangs. The
 * answers of the builds from before REAL SPAWN are stored for them (fixtures/diagnostics/upstream-original-entry.json), so a change
 * here needs those builds again: bot/cold-clear-2-upstream and bot/cold-clear-2-chouhy.
 */
export function upstreamSpawnPositions(count, seed = 0x2f6e2b1) {
  let state = seed >>> 0;
  const random = (n) => {
    state ^= state << 13; state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5; state >>>= 0;
    return state % n;
  };
  const bag = () => {
    const pieces = [..."IOTLJSZ"];
    for (let i = pieces.length - 1; i > 0; i -= 1) {
      const j = random(i + 1);
      [pieces[i], pieces[j]] = [pieces[j], pieces[i]];
    }
    return pieces;
  };
  return Array.from({ length: count }, (_, index) => {
    // A quarter of the boards is low, the rest reaches rows 14 to 25.
    const base = index % 4 === 0 ? random(8) : 13 + random(8), spread = 1 + random(5);
    const well = random(10);
    const board = Array.from({ length: 40 }, () => Array(10).fill(null));
    for (let x = 0; x < 10; x += 1) {
      const height = x === well ? random(base + 1) : base + random(spread);
      for (let y = 0; y < height; y += 1) board[y][x] = "G";
      for (let hole = random(4); hole > 0 && height > 0; hole -= 1) board[random(height)][x] = null;
    }
    // No line is complete before the piece locks.
    for (const row of board) if (row.every((cell) => cell !== null)) row[random(10)] = null;
    // Fourteen known pieces: a search that runs past the queue draws the piece with `usize` arithmetic, which differs in WASM.
    const queue = [...bag(), ...bag()];
    return {
      board, queue, hold: index % 3 === 0 ? null : [..."IOTLJSZ"][random(7)],
      combo: random(4), back_to_back: random(2) === 1, randomizer: { type: "seven_bag", bag_state: [] },
    };
  });
}

/** The ranked moves of one session for each state, `null` where it finds none. The fields are put in one order: the native build and
 * the WASM build write them in different ones. */
export async function upstreamAnswers(session, states) {
  const answers = [];
  for (const state of states) {
    try {
      const { suggestion } = await session.suggest({ state: { ...state, input_candidates: true } });
      answers.push(suggestion.moves.map(({ location: { type, orientation, x, y }, spin }) => [type, orientation, x, y, spin]));
    } catch (error) {
      if (error.message !== "CC2 returned no suggested move") throw error;
      answers.push(null);
    }
  }
  return answers;
}
