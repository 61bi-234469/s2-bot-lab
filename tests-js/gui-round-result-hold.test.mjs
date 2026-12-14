import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// The shipped end-of-game path runs with a controlled clock and timers, so what
// is checked is the pause a person actually gets between two 1P games.
const source = readFileSync(new URL('../cc2-gui/app.mjs', import.meta.url), 'utf8');

function extract(context, ...names) {
  for (const name of names) {
    const declaration = new RegExp(
      `^(?:const ${name} = .*?;|(?:async )?function ${name}\\(([\\s\\S]*?)^})$`, 'm');
    const match = source.match(declaration);
    assert.ok(match, `${name} not found in app.mjs`);
    vm.runInContext(match[0], context);
  }
}

function harness({ seriesOver = false } = {}) {
  const context = vm.createContext({
    matchRunning: true,
    matchRoundFinalization: null,
    matchGeneration: 1,
    matchAutoplay: true,
    matchClock: {},
    human: null,
    humanControls: {},
    mode: 'match',
    startCountdown: null,
    roundResultHold: null,
    countdownHeldActions: new Set(),
    matchSeries: { rounds: [], completed: 0, totalTurns: 0, leftWins: 0, rightWins: 0, draws: 0 },
    elements: {
      'match-status': { textContent: '' },
      'match-countdown': { textContent: '', hidden: true },
    },
    now: 0,
    performance: { now: () => context.now },
    timers: [],
    setTimeout(callback, delayMs) {
      const timer = { callback, delayMs, cleared: false };
      context.timers.push(timer);
      return timer;
    },
    clearTimeout(timer) { if (timer) timer.cleared = true; },
    starts: 0,
    beginSeriesGame: async () => { context.starts += 1; },
    handleMatchError: (error) => { throw error; },
    setMatchClockRunning: () => ({}),
    cancelHumanMatchBotStep() {},
    cancelStallLock() {},
    inputModeActive: () => false,
    cancelInputPump() {},
    clearInputEvents() {},
    stopHumanPlay() {},
    pieceRepeat: { endAll() {} },
    finalizeCurrentRound: async () => ({ status: 'ok' }),
    renderMatchSummary() {},
    renderMatchRunButton() {},
    renderMatchSaveButton() {},
    matchSeriesWinner: () => (seriesOver ? 'left' : null),
    setMatchSettingsDisabled() {},
    actionForCode: (_controls, code) => code,
    isKeyboardEditingTarget: () => false,
    selectedHumanSide: () => 'left',
    requestHumanMatchRestart: () => {},
    humanInputEnabled: () => false,
    startHumanAction: () => {},
  });
  extract(context, 'ROUND_RESULT_HOLD_MS', 'ROUND_RESULT_SKIP_GUARD_MS', 'renderStartCountdown',
    'holdRoundResult', 'endRoundResultHold', 'cancelRoundResultHold', 'roundResultLabel',
    'matchCountingDown', 'handleHumanKeyDown', 'pauseMatchAutoplay', 'finishSeriesGame');
  return context;
}

const finishedView = (winnerBotId, humanSide = 'left') =>
  ({ humanSide, turnNumber: 40, outcome: { complete: true, winnerBotId, reason: 'top-out' } });

async function finish(app, view) {
  await app.finishSeriesGame(view);
  await app.matchRoundFinalization;
}

const key = (code, repeat = false) =>
  ({ code, repeat, ctrlKey: false, metaKey: false, altKey: false, target: null, preventDefault() {} });

test('a finished 1P game shows its result before the next game opens', async () => {
  const app = harness();
  await finish(app, finishedView('right'));
  assert.equal(app.elements['match-countdown'].textContent, 'LOSE');
  assert.equal(app.elements['match-countdown'].hidden, false);
  assert.equal(app.starts, 0, 'the next game waits for the hold');
  const [hold] = app.timers;
  assert.ok(hold.delayMs >= 1000 && hold.delayMs <= 2000, `a short hold, ${hold.delayMs}ms`);
  hold.callback();
  await null;
  assert.equal(app.starts, 1);
  assert.equal(app.elements['match-countdown'].hidden, true);
});

test('a game key skips the hold, but not one pressed right at the end or auto-repeated', async () => {
  const app = harness();
  await finish(app, finishedView('left'));
  assert.equal(app.elements['match-countdown'].textContent, 'WIN');
  app.handleHumanKeyDown(key('HardDrop'));
  assert.equal(app.starts, 0, 'a key inside the guard does not skip');
  app.now = 400;
  app.handleHumanKeyDown(key('HardDrop', true));
  assert.equal(app.starts, 0, 'an auto-repeat of a held key does not skip');
  app.handleHumanKeyDown(key('MoveLeft'));
  assert.equal(app.starts, 1);
  assert.equal(app.timers[0].cleared, true);
  app.timers[0].callback();
  assert.equal(app.starts, 1, 'the skipped hold does not open a second game');
});

test('PAUSE during the hold keeps the next game closed', async () => {
  const app = harness();
  await finish(app, finishedView(null));
  assert.equal(app.elements['match-countdown'].textContent, 'DRAW');
  app.pauseMatchAutoplay();
  assert.equal(app.elements['match-countdown'].hidden, true);
  app.timers[0].callback();
  assert.equal(app.starts, 0);
});

test('the deciding game shows its result without opening another game', async () => {
  const app = harness({ seriesOver: true });
  await finish(app, finishedView('left'));
  assert.equal(app.elements['match-countdown'].textContent, 'WIN');
  app.timers[0].callback();
  assert.equal(app.starts, 0);
  assert.equal(app.elements['match-countdown'].hidden, true);
});

test('a match with nobody on it goes straight on to its next game', async () => {
  const app = harness();
  await finish(app, finishedView('left', null));
  assert.equal(app.elements['match-countdown'].hidden, true);
  assert.equal(app.timers[0].delayMs, 0);
  app.timers[0].callback();
  assert.equal(app.starts, 1);
});
