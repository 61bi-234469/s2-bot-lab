// The static host's match while a Sold Slear searches: the person's lock can send garbage to the bot before the bot's own lock is
// committed, and that garbage must stay. The local server's half is in gui-turn-match-native.test.mjs.
import assert from "node:assert/strict";
import test from "node:test";

import { canonicalPlacementToGuiMove } from "../cc2-gui/analysis-proposal.mjs";
import { createGame, toS2GuiState } from "../cc2-gui/game.mjs";
import { createGuiRequestHandlers } from "../src-js/gui-request-handlers.mjs";
import { guiStateToCanonical } from "../src-js/gui-state.mjs";
import { analyzeSimpleS2FinalPlacements } from "../src-js/simple-s2-bot.mjs";
import { fakeF14Decision } from "./helpers/fake-f14-decision.mjs";

const SEED = 7;

/** The placements without HOLD of a side in `view`, best first; both sides have the same pieces. */
function moves(view, side) {
  const { board, current, next, combo } = view.bots[side];
  const state = guiStateToCanonical({ ...toS2GuiState(createGame(SEED)), board, queue: [current, ...next], hold: null, combo });
  return analyzeSimpleS2FinalPlacements(state, { topN: 64 }).moves.filter(({ placement }) => !placement.usedHold);
}
const attack = (list) => list.find(({ transition }) => transition.cancelResult.outgoingAfterCancel > 0);
const quiet = (list) => list.find(({ transition }) => transition.lockResult.lines === 0);

/**
 * Both sides stack the same way until each has an attack. Then the person attacks, and with `later` locks once more half a
 * second after, while the bot plays `botMove`: `when` is "before the search", "during the search", or "after the search", when
 * the bot's move is already resolved on the position before the attack and waits for the commit.
 */
async function play(botMove, { when, later = false }) {
  let chosen, searching = null, waiting = null;
  const handlers = createGuiRequestHandlers({ now: () => 0,
    cc2: { async closeSessions() {}, async decideF14(payload) {
      const move = canonicalPlacementToGuiMove(chosen);
      if (searching !== null) { searching.reached.resolve(); await searching.open.promise; }
      return fakeF14Decision(payload, move.location);
    } },
    wait: () => { waiting?.reached.resolve(); return waiting?.open.promise ?? Promise.resolve(); } });
  const call = async (method, path, body) => {
    const { status, body: answer } = await handlers.handle({ method, path, body });
    assert.equal(status, 200, JSON.stringify(answer).slice(0, 300));
    return answer;
  };
  let view = await call("POST", "/api/match/start", { left: "human", right: "cc2-s2-champion", rightParameters: { ppsEnabled: true, pps: 1 }, seed: SEED, maxTurns: null, firstTo: 1 });
  const lock = (placement, lockFrame) => call("POST", "/api/match/human-lock", { placement, lockFrame });
  const step = () => call("POST", "/api/match/step", { lockFrame: view.clock.logicalFrame });
  for (let turn = 0; attack(moves(view, 0)) === undefined; turn++) {
    assert.ok(turn < 60, "an attack comes up");
    const { placement } = moves(view, 0)[0];
    await lock(placement, view.clock.logicalFrame + 10);
    chosen = placement;
    view = await step();
    assert.deepEqual(view.bots[0].board, view.bots[1].board);
  }
  const turns = view.bots[1].stats.turns, frame = view.clock.logicalFrame;
  chosen = (botMove === "attack" ? attack(moves(view, 1)) : quiet(moves(view, 1))).placement;
  const sending = attack(moves(view, 0));
  const following = quiet(analyzeSimpleS2FinalPlacements(sending.transition.nextState, { topN: 64 }).moves.filter(({ placement }) => !placement.usedHold));
  // Both locks enter the match's queue at once.
  const personLocks = async () => (await Promise.all([lock(sending.placement, frame + 10), ...(later ? [lock(following.placement, frame + 40)] : [])])).at(-1);
  const barrier = { reached: Promise.withResolvers(), open: Promise.withResolvers() };
  let atCommit, last;
  if (when === "before the search") {
    atCommit = await personLocks();
    last = await step();
  } else if (when === "during the search") {
    searching = barrier;
    const stepped = step();
    await barrier.reached.promise;
    atCommit = await personLocks();
    barrier.open.resolve();
    last = await stepped;
  } else {
    waiting = barrier;
    const stepped = step();
    await barrier.reached.promise;
    // The step takes its snapshot first and the person's lock comes next in the match's queue, before the step's commit.
    const locked = barrier.open.promise.then(personLocks);
    barrier.open.resolve();
    [atCommit, last] = await Promise.all([locked, stepped]);
  }
  assert.equal(atCommit.bots[1].stats.turns, turns, "the person's lock came before the bot's");
  assert.equal(last.bots[1].stats.turns, turns + 1);
  return { sent: atCommit.bots[1].garbage.pending, before: view.bots, last, round: await call("GET", "/api/match/round") };
}

const garbageRows = ({ board }) => board.filter((row) => row.filter((cell) => cell === "G").length === 9).length;
const kinds = (round, iid) => round.players[1].garbageEvents.filter((event) => event.iid === iid).map(({ kind }) => kind);

for (const [label, botMove, later, check] of [
  ["waits for the bot's next lock", "quiet", false, ({ sent, last, round }) => {
    assert.deepEqual([last.bots[1].garbage.pending, garbageRows(last.bots[1])], [sent, 0]);
    assert.deepEqual(kinds(round, last.bots[1].garbage.packets[0].packetId), ["receive", "confirm"]);
  }],
  ["is cancelled by the bot's own clear", "attack", false, ({ sent, before, last }) => {
    assert.deepEqual([last.bots[1].garbage.pending, garbageRows(last.bots[1])], [0, 0]);
    assert.equal(last.bots[1].stats.garbageCancelled - before[1].stats.garbageCancelled, sent);
    assert.equal(last.bots[0].garbage.pending, 0, "the bot's attack is spent on it");
  }],
  ["rises under the bot's lock when it is due", "quiet", true, ({ sent, last }) => {
    assert.deepEqual([last.bots[1].garbage.pending, garbageRows(last.bots[1])], [0, sent]);
  }],
]) {
  for (const when of ["during the search", "after the search"]) {
    test(`an attack that lands ${when} of the static host's champion ${label}`, async () => {
      const raced = await play(botMove, { when, later });
      assert.ok(raced.sent > 0);
      check(raced);
      // The bot decided on the current position here, so its transition is the Simulator's on that position.
      const reference = await play(botMove, { when: "before the search", later });
      check(reference);
      assert.deepEqual(raced.last.bots, reference.last.bots);
      const { players } = raced.round;
      assert.deepEqual(players, reference.round.players, "the saved locks, garbage events and boards");
    });
  }
}
