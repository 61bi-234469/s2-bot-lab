import test from "node:test";
import assert from "node:assert/strict";
import { createInputExecutionRound } from "../src-js/input-execution-round.mjs";
import { OPPONENT_SCREEN_NEXT, OPPONENT_SCREEN_OBSERVATION_ID, OPPONENT_SCREEN_ROWS, projectOpponentScreenObservation } from "../src-js/opponent-screen-observation.mjs";

// Of the opponent a bot may read what the screen shows, through this one projection.

const hardDrop = (round) => ({ frame: round.frame, type: "keydown", data: { key: "hardDrop", subframe: 0 } });
const release = (round) => ({ frame: round.frame, type: "keyup", data: { key: "hardDrop", subframe: 0 } });

test("the round gives a side its opponent as the screen shows it, at the round's frame", () => {
  const round = createInputExecutionRound({ seed: 42, initialGarbageById: { right: [[0, 0], [1, 0], [3, 1]] } });
  for (let k = 0; k < 3; k++) { round.tick({ right: [hardDrop(round)] }); round.tick({ right: [release(round)] }); }
  for (let k = 0; k < 5; k++) round.tick();
  const seen = round.opponentScreenObservation("left");
  const right = round.refereeView().players[1];
  assert.deepEqual(Object.keys(seen), ["id", "frame", "board", "current", "hold", "next", "pendingRows", "b2b", "combo"]);
  assert.deepEqual(Object.keys(seen.current), ["piece", "cells"]);
  assert.deepEqual(seen, projectOpponentScreenObservation(right, round.frame));
  assert.equal(seen.id, OPPONENT_SCREEN_OBSERVATION_ID);
  assert.equal(seen.frame, round.frame);
  assert.equal(seen.b2b, round.publicB2b("right"));
  assert.equal(seen.combo, round.publicState("right").decision.chain.combo);
  assert.equal(seen.pendingRows, round.publicState("right").decision.incoming.pendingRows);
  // The field: the start garbage as G, the three locked pieces as X, and no empty row on top.
  assert.match(seen.board[0], /^GG/);
  assert.equal(seen.board[1][3], "G");
  assert.equal(seen.board.join("").split("X").length - 1, 12);
  assert.ok(seen.board.every((row) => /^[_XG]{10}$/.test(row)) && /[XG]/.test(seen.board.at(-1)));
  // The falling piece: four cells in the field's coordinates, on empty cells.
  assert.equal(seen.current.piece, right.current);
  assert.equal(seen.current.cells.length, 4);
  for (const [x, y] of seen.current.cells) assert.ok(x >= 0 && x < 10 && y >= 0 && (seen.board[y]?.[x] ?? "_") === "_", `${x},${y}`);
  assert.equal(seen.next.length, OPPONENT_SCREEN_NEXT);
  assert.deepEqual(seen.next, right.next.slice(0, 5));
  assert.ok(right.next.length > OPPONENT_SCREEN_NEXT, "the referee holds more NEXT than the screen shows");
  // The other side sees the left player, not itself.
  assert.deepEqual(round.opponentScreenObservation("right"), projectOpponentScreenObservation(round.refereeView().players[0], round.frame));
  assert.throws(() => round.opponentScreenObservation("nobody"), /active input round player required/);
  assert.throws(() => projectOpponentScreenObservation(right, undefined), /needs its frame/);
});

test("what the screen does not show never reaches the observation; each thing it shows does", () => {
  const round = createInputExecutionRound({ seed: 7, initialGarbageById: { right: [[4, 0]] } });
  round.tick({ right: [hardDrop(round)] });
  const player = round.refereeView().players[1];
  const bytes = (p, frame = 2) => JSON.stringify(projectOpponentScreenObservation(p, frame));
  const base = bytes(player);
  // Hidden twins: the same screen, everything else of the referee's view changed.
  const twin = structuredClone(player);
  twin.next = [...twin.next.slice(0, OPPONENT_SCREEN_NEXT), ...twin.next.slice(OPPONENT_SCREEN_NEXT).reverse(), "I", "O"];
  twin.pendingChunks = [{ amount: 3, ready: true }, { amount: 1, ready: false }];
  twin.received = 99; twin.cancelledRows = 17; twin.holdAvailable = !twin.holdAvailable; twin.lastPlaced = []; twin.lastLock = null;
  twin.toppedOut = !twin.toppedOut;
  twin.stats = Object.fromEntries(Object.entries(twin.stats).map(([key, value]) => [key, key === "b2b" || key === "combo" ? value : typeof value === "number" ? value + 7 : null]));
  // Rows above the screen: a block and a part of the falling piece there are not seen.
  twin.board = [...twin.board.map((row) => row.map((cell) => (cell === null || cell === "G" ? cell : "Z"))), Array(10).fill(null)];
  while (twin.board.length <= 30) twin.board.push(Array(10).fill(null));
  twin.board[OPPONENT_SCREEN_ROWS][2] = "G"; twin.board[30][0] = "T";
  twin.activeCells.push([5, OPPONENT_SCREEN_ROWS], [5, 31]);
  assert.notEqual(JSON.stringify(twin), JSON.stringify(player));
  assert.equal(bytes(twin), base);
  for (const hidden of ["seed", "rng", "hole", "packet", "chunk", "ready", "iid", "cid", "stats"]) assert.ok(!base.toLowerCase().includes(hidden), hidden);
  // Each screen part changes the observation.
  const edits = {
    board: (p) => { p.board[5][5] = "G"; }, cellKind: (p) => { p.board[0][4] = "T"; },
    current: (p) => { p.current = p.current === "I" ? "O" : "I"; }, cells: (p) => { p.activeCells[0][0] += 1; },
    hold: (p) => { p.hold = "S"; }, next: (p) => { p.next[OPPONENT_SCREEN_NEXT - 1] = p.next[OPPONENT_SCREEN_NEXT - 1] === "I" ? "O" : "I"; },
    pending: (p) => { p.pendingRows += 4; }, b2b: (p) => { p.stats.b2b += 1; }, combo: (p) => { p.stats.combo += 1; },
  };
  for (const [name, edit] of Object.entries(edits)) {
    const changed = structuredClone(player);
    edit(changed);
    assert.notEqual(bytes(changed), base, name);
  }
  assert.notEqual(bytes(player, 3), base);
  // A falling piece wholly above the screen has no cells; the top screen row is still seen.
  const above = structuredClone(player);
  above.activeCells = above.activeCells.map(([x], k) => [x, OPPONENT_SCREEN_ROWS + k]);
  assert.deepEqual(projectOpponentScreenObservation(above, 2).current.cells, []);
  const top = structuredClone(player);
  top.board[OPPONENT_SCREEN_ROWS - 1][9] = "G";
  assert.equal(projectOpponentScreenObservation(top, 2).board.length, OPPONENT_SCREEN_ROWS);
});
