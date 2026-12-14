import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// The shipped end-of-game path runs with controlled timers, so what
// is checked is the pause a person actually gets between two 1P games.
const source = readFileSync(new URL('../cc2-gui/app.mjs', import.meta.url), 'utf8');
const markup = readFileSync(new URL('../cc2-gui/index.html', import.meta.url), 'utf8');
const styles = readFileSync(new URL('../cc2-gui/styles.css', import.meta.url), 'utf8');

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
    matchSeries: { rounds: [], completed: 0, totalTurns: 0, leftWins: 0, rightWins: 0, draws: 0, config: { firstTo: 3 } },
    elements: {
      'match-status': { textContent: '' },
      'match-countdown': { textContent: '', hidden: true, dataset: {} },
      'match-round-result': { hidden: true, dataset: {} },
      'match-round-result-label': { textContent: '' },
      'match-round-result-score': { textContent: '' },
      'match-round-result-progress': {},
      'match-round-result-note': { textContent: '', hidden: true },
      'match-round-result-next-text': { textContent: '' },
      'match-round-result-bar-wrap': { hidden: false },
      'match-round-result-bar': { style: { width: '' } },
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
  extract(context, 'ROUND_RESULT_HOLD_MS', 'ROUND_RESULT_TICK_MS', 'renderStartCountdown',
    'ftProgressMode', 'renderFtProgress', 'renderRoundResult',
    'holdRoundResult', 'scheduleRoundResultTick', 'endRoundResultHold', 'cancelRoundResultHold',
    'roundResultLabel', 'matchCountingDown', 'handleHumanKeyDown', 'pauseMatchAutoplay', 'finishSeriesGame');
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
  assert.equal(app.elements['match-round-result-label'].textContent, 'LOSE');
  assert.equal(app.elements['match-round-result'].dataset.result, 'lose');
  assert.equal(app.elements['match-round-result'].hidden, false);
  assert.equal(app.elements['match-round-result-score'].textContent, '1P 0 - 1 BOT · FT3');
  assert.equal(app.elements['match-round-result-next-text'].textContent, 'NEXT ROUND IN 3s');
  assert.equal(app.elements['match-round-result-bar'].style.width, '100.0%');
  assert.equal(app.elements['match-round-result-bar-wrap'].hidden, false);
  assert.equal(app.starts, 0, 'the next game waits for the hold');
  const [hold, tick] = app.timers;
  assert.equal(hold.delayMs, 3000);
  assert.equal(tick.delayMs, 100);
  app.now = 2100;
  tick.callback();
  assert.equal(app.elements['match-round-result-next-text'].textContent, 'NEXT ROUND IN 1s');
  assert.equal(app.elements['match-round-result-bar'].style.width, '30.0%');
  hold.callback();
  await null;
  assert.equal(app.starts, 1);
  assert.equal(app.elements['match-round-result'].hidden, true);
});

test('game keys pressed during the hold do not shorten it', async () => {
  const app = harness();
  await finish(app, finishedView('left'));
  assert.equal(app.elements['match-round-result-label'].textContent, 'WIN');
  assert.equal(app.elements['match-round-result'].dataset.result, 'win');
  for (const code of ['HardDrop', 'MoveLeft', 'RotateCW']) {
    app.now += 1000;
    app.handleHumanKeyDown(key(code));
  }
  assert.equal(app.starts, 0, 'the next game still waits for the hold');
  assert.equal(app.elements['match-round-result-label'].textContent, 'WIN');
  assert.equal(app.timers[0].cleared, false);
  app.timers[0].callback();
  await null;
  assert.equal(app.starts, 1);
});

test('PAUSE during the hold keeps the next game closed', async () => {
  const app = harness();
  await finish(app, finishedView(null));
  assert.equal(app.elements['match-round-result-label'].textContent, 'DRAW');
  assert.equal(app.elements['match-round-result'].dataset.result, 'draw');
  app.pauseMatchAutoplay();
  assert.equal(app.elements['match-round-result'].hidden, true);
  app.timers[0].callback();
  assert.equal(app.starts, 0);
});

test('the deciding game shows its result without opening another game', async () => {
  const app = harness({ seriesOver: true });
  await finish(app, finishedView('left'));
  assert.equal(app.elements['match-round-result-label'].textContent, 'WIN');
  assert.equal(app.elements['match-round-result-note'].textContent, 'SERIES COMPLETE');
  assert.equal(app.elements['match-round-result-note'].hidden, false);
  assert.equal(app.elements['match-round-result-next-text'].textContent, 'SERIES FINISHED');
  assert.equal(app.elements['match-round-result-bar-wrap'].hidden, true);
  app.timers[0].callback();
  assert.equal(app.starts, 0);
  assert.equal(app.elements['match-round-result'].hidden, true);
});

test('a match with nobody on it goes straight on to its next game', async () => {
  const app = harness();
  await finish(app, finishedView('left', null));
  assert.equal(app.elements['match-round-result'].hidden, true);
  assert.equal(app.timers[0].delayMs, 0);
  app.timers[0].callback();
  assert.equal(app.starts, 1);
});

test('FT progress switches mode cleanly by target length and flags match point', async () => {
  const app = harness();
  assert.equal(app.ftProgressMode(1), 'pips');
  assert.equal(app.ftProgressMode(5), 'pips');
  assert.equal(app.ftProgressMode(6), 'compact');
  assert.equal(app.ftProgressMode(10), 'compact');
  assert.equal(app.ftProgressMode(11), 'bar');
  assert.equal(app.ftProgressMode(100), 'bar');

  app.matchSeries.leftWins = 1;
  await finish(app, finishedView('left'));
  assert.equal(app.elements['match-round-result-score'].textContent, '1P 2 - 0 BOT · FT3');
  assert.equal(app.elements['match-round-result-note'].textContent, 'MATCH POINT');
  assert.equal(app.elements['match-round-result-note'].hidden, false);
});

test('the settlement card ships hidden, stays flat, and never takes input', () => {
  assert.match(markup, /<div class="match-round-result" id="match-round-result"[^>]* hidden>/);
  const rule = styles.match(/\.match-round-result \{[^}]*\}/);
  assert.ok(rule, '.match-round-result is not styled');
  assert.match(rule[0], /pointer-events: none;/);
  assert.doesNotMatch(rule[0], /shadow|gradient|blur|animation/);
});
