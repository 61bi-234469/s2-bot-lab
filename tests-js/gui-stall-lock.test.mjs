import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createGame, toS2GuiState } from '../cc2-gui/game.mjs';
import { dropped, isPlaceable, pieceCells, projectStallPenaltyRows, rotated, shiftedToEnd, spawnPlacement } from '../cc2-gui/human-play.mjs';
import { commitHumanTopOut } from '../src-js/gui-match-locks.mjs';
import { guiStateToCanonical } from '../src-js/gui-state.mjs';
import { RULESET_IDS, resolvePlacementRules } from '../src-js/ruleset-profiles.mjs';
import { placementGeometry } from '../src-js/triangle/placement-geometry.mjs';

// The production stall penalty functions are executed with a controlled match
// clock and timer, so the rule under test is the shipped one rather than a copy
// of it.
const source = readFileSync(new URL('../cc2-gui/app.mjs', import.meta.url), 'utf8');
const markup = readFileSync(new URL('../cc2-gui/index.html', import.meta.url), 'utf8');
const FRAME_DURATION_MS = 1000 / 60;
const POLL_MS = 100;

function extract(context, ...names) {
  for (const name of names) {
    const match = source.match(new RegExp(`^(?:async )?function ${name}\\(([\\s\\S]*?)^}`, 'm'));
    assert.ok(match, `${name} not found in app.mjs`);
    vm.runInContext(match[0], context);
  }
}

/* One stall-penalty harness: a match clock whose reading and running state the
   test owns, a single pending timer, and a human turn on a board where every
   spawn succeeds. It defaults to the shipped penalty, so a test that depends on
   the forced lock has to name it. Nothing here reimplements the deadline
   policy. */
function harness({ pps = 2, enabled = true, penalty = 'penalty-line', inputMode = false } = {}) {
  const context = vm.createContext({
    playHumanSound() {},
    FRAME_DURATION_MS,
    STALL_LOCK_POLL_MS: POLL_MS,
    stallLockTimer: null,
    matchRunning: true,
    matchAutoplay: true,
    // The start countdown holds a turn the same way a pause does, so its own
    // state is real here rather than stubbed out.
    startCountdown: null,
    matchSeries: { config: { stallLock: { enabled, pps, penalty }, turnMatch: { enabled: false } } },
    lastMatchView: null,
    matchClock: { running: true },
    inputMatchState: inputMode ? {} : null,
    inputHumanActive: () => inputMode,
    placementGeometry: {},
    humanControls: {},
    humanHandling: () => ({ dcdFrames: 0 }),
    pieceRepeat: { activateDasCut() {}, cutDas() {}, endAll() { context.endAllCalls += 1; } },
    requestHumanRender() {},
    spawnPlacement: (_geometry, _board, piece, usedHold = false) => ({ piece, usedHold, spawned: true }),
    stallLockPlacement: (_geometry, _board, placement) => ({ ...placement, forced: true }),
    projectStallPenaltyRows,
    isPlaceable: () => true,
    handleMatchError(error) { context.errors.push(error.message); },
    performance: { now: () => 0 },
    // The clock is the only time source the deadline may read.
    readMatchClock: () => context.clockMs,
    submitHumanLock(placement) { context.submitted.push(placement); },
    submitHumanTopOut({ usedHold = false } = {}) { context.topOuts.push(usedHold); context.human.pending = true; },
    setTimeout(callback, delayMs) {
      context.timer = { callback, delayMs };
      return 1;
    },
    clearTimeout() { context.timer = null; },
    clockMs: 0,
    timer: null,
    submitted: [],
    topOuts: [],
    errors: [],
    endAllCalls: 0,
    human: {
      side: 'left',
      board: [],
      queue: ['T', 'I', 'O'],
      hold: null,
      active: null,
      holdUsed: false,
      pending: false,
      turnStartedAtMs: 0,
      refereeBoard: Array.from({ length: 40 }, () => Array(10).fill(null)),
      lastWasClear: false,
      stallPenaltyRows: 0,
      holdPenaltyRows: 0,
      nonPenaltyLocks: 0,
    },
  });
  extract(context, 'matchCountingDown', 'turnMatchActive', 'humanTurnDue', 'humanCanAct',
    'stallLockFrames', 'stallLockDueAtMs',
    'cancelStallLock', 'armStallLock', 'applyStallLock', 'spawnHumanPiece', 'humanHold',
    'penaltyAfterLock', 'adoptHumanView');
  return context;
}

test('a turn starts the stall penalty budget and HOLD does not extend it', () => {
  const app = harness({ pps: 1 });
  app.clockMs = 1_000;
  app.spawnHumanPiece();
  assert.equal(app.human.turnStartedAtMs, 1_000);
  assert.equal(app.stallLockDueAtMs(60), 1_000 + 60 * FRAME_DURATION_MS);

  // Half the budget later, HOLD replaces the piece. The deadline is unchanged:
  // the budget belongs to the turn, not to the piece on screen.
  app.clockMs = 1_000 + 30 * FRAME_DURATION_MS;
  app.humanHold();
  assert.equal(app.human.holdUsed, true);
  assert.equal(app.human.active.piece, 'I');
  assert.equal(app.human.turnStartedAtMs, 1_000);
  assert.equal(app.stallLockDueAtMs(60), 1_000 + 60 * FRAME_DURATION_MS);
});

test('the displayed defaults are the penalty line and 2 PPS', () => {
  assert.match(markup, /id="match-stall-lock-pps"[^>]*value="2"/);
  assert.doesNotMatch(markup, /match-stall-lock-frames/);
  assert.doesNotMatch(markup, /TTRM INPUT では使いません/);
  /* Two penalties share the group, so the select lands on whichever option is
     listed first. The shipped default is the penalty line, which keeps the
     piece with the player instead of taking the turn away. */
  const humanSettings = markup.slice(markup.indexOf('id="human-settings-fields"'), markup.indexOf('id="bot-settings-validation"'));
  assert.match(humanSettings, /対局ルール/);
  assert.match(humanSettings, /ストール判定/);
  assert.ok(humanSettings.indexOf('id="match-stall-lock"') > 0);
  const select = markup.slice(markup.indexOf('<select id="match-stall-lock-penalty"'));
  const body = select.slice(0, select.indexOf('</select>'));
  assert.deepEqual([...body.matchAll(/<option value="([a-z-]+)"/g)].map((match) => match[1]),
    ['penalty-line', 'forced-lock']);
  assert.doesNotMatch(body, /\sselected/, 'the first option is the default');
  const app = harness();
  app.spawnHumanPiece();
  assert.equal(app.stallLockFrames(), 30);
  assert.equal(app.timer.delayMs, 30 * FRAME_DURATION_MS);
});

test('the stall penalty deadline is spent on the match clock, not on wall time', () => {
  const app = harness({ pps: 1, penalty: 'forced-lock' });
  app.spawnHumanPiece();
  assert.equal(app.timer.delayMs, 60 * FRAME_DURATION_MS);

  // Woken with the clock only part way through the budget: re-arm, never lock.
  app.clockMs = 30 * FRAME_DURATION_MS;
  app.timer.callback();
  assert.deepEqual(app.submitted, []);
  assert.equal(app.timer.delayMs, 30 * FRAME_DURATION_MS);

  app.clockMs = 60 * FRAME_DURATION_MS;
  app.timer.callback();
  assert.equal(app.submitted.length, 1);
  assert.deepEqual(app.submitted[0], { piece: 'T', usedHold: false, spawned: true, forced: true });
  assert.equal(app.endAllCalls, 0, 'held inputs survive into the next spawned piece');
});

test('the line penalty rises without locking and rearms from the penalty time', () => {
  const app = harness({ penalty: 'penalty-line' });
  app.spawnHumanPiece();
  app.human.active.y = 20;
  app.clockMs = 30 * FRAME_DURATION_MS;
  app.timer.callback();
  assert.equal(app.human.stallPenaltyRows, 1);
  assert.deepEqual(app.human.board[0], Array(10).fill('P'));
  assert.equal(app.human.active.y, 21);
  assert.deepEqual(app.submitted, []);
  assert.equal(app.human.turnStartedAtMs, 30 * FRAME_DURATION_MS);
  assert.equal(app.timer.delayMs, 30 * FRAME_DURATION_MS);
});

test('a line penalty that leaves the piece of the turn no spawn reports the loss, and one that does not plays on', () => {
  const asked = [];
  const app = harness({ penalty: 'penalty-line' });
  const spawns = app.spawnPlacement;
  app.spawnPlacement = (geometry, board, piece, usedHold, clutch) => {
    asked.push({ rows: board.filter((row) => row[0] === 'P').length, piece, usedHold, clutch });
    return board[21]?.[4] ? null : spawns(geometry, board, piece, usedHold);
  };
  app.human.refereeBoard[19][4] = 'T';
  app.human.lastWasClear = true;
  app.spawnHumanPiece();
  // HOLD swaps the piece; the row is weighed on the piece the turn began with.
  app.humanHold();
  app.clockMs = 30 * FRAME_DURATION_MS;
  app.timer.callback();
  assert.equal(app.human.stallPenaltyRows, 1);
  assert.deepEqual(app.topOuts, [], 'row 20 is not a limit');
  app.clockMs = 60 * FRAME_DURATION_MS;
  app.timer.callback();
  assert.equal(app.human.stallPenaltyRows, 2);
  assert.deepEqual(app.topOuts, [false]);
  assert.equal(app.stallLockTimer, null);
  assert.deepEqual(app.errors, []);
  assert.deepEqual(asked, [
    { rows: 0, piece: 'T', usedHold: false, clutch: true }, { rows: 0, piece: 'I', usedHold: true, clutch: true },
    { rows: 1, piece: 'T', usedHold: false, clutch: true }, { rows: 2, piece: 'T', usedHold: false, clutch: true },
  ]);
});

/* The harness on the real piece geometry, its loss decided by the host's own functions: `penalties(before)` lets every
   deadline pass until the match ends, and checks after each one that the piece is still playable on the raised board. */
const geometry = placementGeometry(resolvePlacementRules(RULESET_IDS.s2Observed));
function realHarness({ filled = [], queue = ['T', 'I', 'O'], lastWasClear = false } = {}) {
  const app = harness({ penalty: 'penalty-line' });
  Object.assign(app, { placementGeometry: geometry, spawnPlacement, isPlaceable, rotated });
  extract(app, 'humanRotate');
  for (const [x, y] of filled) app.human.refereeBoard[y][x] = 'G';
  Object.assign(app.human, { queue, lastWasClear });
  const state = guiStateToCanonical(toS2GuiState(createGame(42)));
  state.board.cells = app.human.refereeBoard.flat().map((cell) => cell ?? '_').join('');
  Object.assign(state.pieces, { current: queue[0], known: queue.slice(1), hold: null });
  state.movement.lastWasClear = lastWasClear;
  const session = { match: { bots: [{ id: 'left', state }, { id: 'right', state }] }, humanSide: 'left', forcedOutcome: null };
  app.submitHumanTopOut = ({ usedHold = false } = {}) => {
    commitHumanTopOut(session, { rows: app.human.stallPenaltyRows, usedHold });
    app.human.pending = true;
  };
  app.spawnHumanPiece();
  return Object.assign(app, { session, penalties() {
    const seen = [];
    while (!app.human.pending) {
      app.clockMs += 30 * FRAME_DURATION_MS;
      app.timer.callback();
      assert.deepEqual(app.errors, []);
      const { active, board, stallPenaltyRows: rows } = app.human;
      if (app.human.pending) return { seen, rows, outcome: session.forcedOutcome };
      assert.throws(() => commitHumanTopOut(session, { rows }), /can still spawn/);
      assert.equal(isPlaceable(geometry, board, active), true, `row ${rows}`);
      assert.ok(pieceCells(geometry, dropped(geometry, board, active)).every(([, y]) => y >= rows), `row ${rows}`);
      seen.push(active);
    }
  } });
}
const loss = (reason) => ({ complete: true, reason, winnerBotId: 'right' });

test('line penalties against an untouched piece go on past the top of the board to the verdict of the host', () => {
  for (const [piece, last] of [['T', 22], ['O', 22], ['I', 22]]) {
    const { seen, rows, outcome } = realHarness({ queue: [piece, 'J', 'L'] }).penalties();
    assert.deepEqual([rows, outcome], [last, loss('top-out')], piece);
    // It rises with the board and then waits at the top of the 40 rows.
    const highest = seen.map((active) => Math.max(...pieceCells(geometry, active).map(([, y]) => y)));
    const first = highest[0] - 1;
    assert.deepEqual(highest, seen.map((_, index) => Math.min(first + index + 1, 39)), piece);
  }
});

test('a turned and moved piece keeps its turn and its column at the top of the board', () => {
  const app = realHarness({ queue: ['I', 'J', 'L'] });
  app.humanRotate(1);
  app.human.active = shiftedToEnd(geometry, app.human.board, app.human.active, 1);
  const { rotation, x } = app.human.active;
  const { seen, rows, outcome } = app.penalties();
  assert.equal(rotation, 'right');
  assert.ok(seen.every((active) => active.rotation === rotation && active.x === x));
  assert.deepEqual([rows, outcome], [22, loss('top-out')]);
});

test('a piece that the board reaches at the top comes out again', () => {
  // Over a tower at the left edge: at the 18th row neither the piece nor its board has a row to give.
  const app = realHarness({ filled: Array.from({ length: 21 }, (_, y) => [0, y]) });
  const spawned = app.human.active, moved = shiftedToEnd(geometry, app.human.board, spawned, -1);
  app.human.active = moved;
  const { seen, rows, outcome } = app.penalties();
  assert.deepEqual([seen[16].x, seen[16].y], [moved.x, moved.y + 17]);
  assert.deepEqual([seen[17].x, seen[17].y], [spawned.x, spawned.y]);
  assert.deepEqual([rows, outcome.reason], [20, 'top-out']);
});

test('the piece of a HOLD goes through the same, and the host weighs that HOLD when it has no place left', () => {
  const held = realHarness({ queue: ['O', 'T', 'L'] });
  held.humanHold();
  const plain = held.penalties();
  assert.ok(plain.seen.every(({ piece, usedHold }) => piece === 'T' && usedHold));
  assert.deepEqual([plain.rows, plain.outcome], [22, loss('top-out')]);

  // Column 6 is filled up to the spawn: the O of the turn comes out beside it, the held I does not once a row has risen.
  const beside = realHarness({ queue: ['O', 'I', 'L'], filled: Array.from({ length: 21 }, (_, y) => [6, y]) });
  beside.humanHold();
  assert.equal(beside.human.active.piece, 'I');
  const { rows, outcome } = beside.penalties();
  assert.deepEqual([rows, outcome], [19, loss('hold-top-out')]);
});

test('a piece that came out higher after a clear is weighed the same way', () => {
  // It may rise over the raised rows up to the top of the board; a settled cell pushed out above row 40 ends it too.
  for (const [filled, last] of [[[], 39], [[[4, 21]], 19]]) {
    const { rows, outcome } = realHarness({ lastWasClear: true, filled }).penalties();
    assert.deepEqual([rows, outcome], [last, loss('top-out')]);
  }
});

test('a line penalty without room on the 40 rows reports the loss too', () => {
  const app = harness({ penalty: 'penalty-line' });
  app.human.refereeBoard[39][0] = 'T';
  app.spawnHumanPiece();
  app.clockMs = 30 * FRAME_DURATION_MS;
  app.timer.callback();
  assert.deepEqual(app.topOuts, [false]);
});

test('a HOLD whose piece cannot come out is the loss and swaps nothing', () => {
  const app = harness();
  app.spawnHumanPiece();
  app.spawnPlacement = () => null;
  app.humanHold();
  assert.deepEqual(app.topOuts, [true]);
  assert.equal(app.human.holdUsed, false);
  assert.deepEqual([...app.human.queue], ['T', 'I', 'O']);
  assert.equal(app.human.hold, null);
});

test('a lock tells the host the penalty rows it was played with', async () => {
  const sent = [];
  const app = harness();
  Object.assign(app, { matchGeneration: 1, lockSubmission: (placement) => placement,
    unprojectStallPenaltyPlacement: (placement) => placement, currentHumanLockFrame: () => 7,
    fetch: async (path, { body }) => { sent.push([path, JSON.parse(body)]); return { ok: false, json: async () => ({ error: 'match-complete' }) }; } });
  extract(app, 'submitHumanLock', 'submitHumanTopOut');
  const rowsOf = async () => { const [, { penaltyRows, penaltyRowsAfterLock }] = sent.at(-1); return [penaltyRows, penaltyRowsAfterLock]; };
  app.spawnHumanPiece();
  app.human.stallPenaltyRows = 2;
  await app.submitHumanLock({ piece: 'T' });
  assert.deepEqual(await rowsOf(), [0, 2], 'no HOLD: nothing to weigh before the lock');
  // The HOLD is weighed with the rows of that moment, the next piece with those left after the lock.
  Object.assign(app.human, { pending: false, nonPenaltyLocks: 4 });
  app.humanHold();
  app.human.stallPenaltyRows = 3;
  await app.submitHumanLock({ piece: 'I' });
  assert.deepEqual(await rowsOf(), [2, 2], 'the fifth ordinary lock takes one row away');
  await app.submitHumanLock({ piece: 'I' }, { penaltyLock: true });
  assert.deepEqual(await rowsOf(), [2, 3], 'a forced lock does not');
  await app.submitHumanTopOut({ usedHold: true });
  assert.deepEqual(sent.at(-1), ['/api/match/human-topout', { penaltyRows: 3, usedHold: true }]);
});

test('five ordinary locks remove one penalty row without changing referee state', () => {
  const app = harness({ penalty: 'penalty-line' });
  app.human.stallPenaltyRows = 2;
  app.human.nonPenaltyLocks = 4;
  const refereeBoard = Array.from({ length: 40 }, () => Array(10).fill(null));
  refereeBoard[0][0] = 'J';
  app.adoptHumanView({
    bots: [{ id: 'left', board: refereeBoard, current: 'I', next: ['O'], hold: null }],
    outcome: { complete: true },
  });
  assert.equal(app.human.nonPenaltyLocks, 0);
  assert.equal(app.human.stallPenaltyRows, 1);
  assert.deepEqual(app.human.board[0], Array(10).fill('P'));
  assert.equal(app.human.board[1][0], 'J');
  assert.equal(app.submitted.length, 0);
});

test('a penalty top-out keeps the projected penalty rows on the terminal field', () => {
  const refereeBoard = Array.from({ length: 40 }, () => Array(10).fill(null));
  refereeBoard[19][4] = 'T';
  const projectedBoard = projectStallPenaltyRows(refereeBoard, 1);
  const rendered = [];
  const context = vm.createContext({
    MATCH_FIELD_ROWS: 23,
    human: { side: 'left', board: projectedBoard, stallPenaltyRows: 1 },
    cancelStallLock() {},
    pieceRepeat: { endAll() {} },
    elements: {
      'match-left-field': {},
      'match-left-hold': {},
      'match-left-next': {},
    },
    renderMatchField(_element, board, lastPlaced) { rendered.push({ board, lastPlaced }); },
    renderMini() {},
    renderNextList() {},
  });
  extract(context, 'stopHumanPlay');
  context.stopHumanPlay({ bots: [{
    id: 'left', board: refereeBoard, lastPlaced: [[4, 19]], hold: null, next: [],
  }] }, { preserveHumanBoard: true });

  assert.equal(context.human, null);
  assert.deepEqual(rendered[0].board[0], Array(10).fill('P'));
  assert.deepEqual(rendered[0].board[20][4], 'T');
  assert.equal(rendered[0].lastPlaced.length, 0);
  assert.ok(source.includes(
    'const preservePenaltyBoard = ["top-out", "hold-top-out"].includes(view.outcome.reason) &&',
  ));
  assert.match(source, /if \(preservePenaltyBoard\) flushMatchPaint\(\);\s+stopHumanPlay\(view, \{ preserveHumanBoard: preservePenaltyBoard \}\);/);
});

test('a stopped match clock polls instead of spending the stall penalty budget', () => {
  const app = harness({ frames: 60 });
  app.matchClock.running = false;
  app.spawnHumanPiece();
  assert.equal(app.timer.delayMs, POLL_MS);
  app.timer.callback();
  assert.deepEqual(app.submitted, []);
  assert.equal(app.timer.delayMs, POLL_MS);
});

test('the stall penalty arms nothing while it is off or the player cannot act', () => {
  const off = harness({ enabled: false });
  off.spawnHumanPiece();
  assert.equal(off.timer, null);
  assert.equal(off.stallLockFrames(), null);

  const pending = harness();
  pending.spawnHumanPiece();
  pending.human.pending = true;
  pending.clockMs = 60 * FRAME_DURATION_MS;
  pending.timer.callback();
  assert.deepEqual(pending.submitted, []);
  assert.equal(pending.stallLockTimer, null);
});

test('input STALL uses the Engine frame authority instead of a browser timer', () => {
  const app = harness({ inputMode: true });
  app.armStallLock();
  assert.equal(app.timer, null);
  assert.equal(app.stallLockTimer, null);
});
