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
    playRoundResultSound() {},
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
    preparedSeriesGame: null,
    prepares: 0,
    prepareSeriesGame: () => { context.prepares += 1; },
    countdownHeldActions: new Set(),
    matchEvaluations: { left: null, right: null },
    matchSeries: { rounds: [], roundRecords: [], roundEvaluations: [], completed: 0, totalTurns: 0, leftWins: 0, rightWins: 0, draws: 0, config: { firstTo: 3 } },
    elements: {
      'match-status': { textContent: '' },
      'match-countdown': { textContent: '', hidden: true, dataset: {} },
      'match-round-result': { hidden: true, dataset: {}, style: {},
        parentElement: { querySelector: (selector) => (selector === '.match-player header' ? { offsetHeight: 24 } : null) } },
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
    roundRecord: () => ({}),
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
  extract(context, 'ROUND_RESULT_HOLD_MS', 'ROUND_RESULT_TICK_MS', 'ROUND_RESULT_PREPARE_MS', 'renderStartCountdown',
    'ftProgressMode', 'renderFtProgress', 'renderRoundResult',
    'holdRoundResult', 'scheduleRoundResultTick', 'endRoundResultHold', 'cancelRoundResultHold',
    'sideName', 'roundResultLabel', 'matchCountingDown', 'handleHumanKeyDown', 'pauseMatchAutoplay', 'finishSeriesGame');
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
  assert.equal(app.elements['match-round-result'].style.height, '24px', 'the band covers exactly the field headers');
  assert.equal(app.elements['match-round-result-score'].textContent, '1P 0 - 1 BOT · FT3');
  assert.equal(app.elements['match-round-result-next-text'].textContent, 'NEXT ROUND IN 4s');
  assert.equal(app.elements['match-round-result-bar'].style.width, '100.0%');
  assert.equal(app.elements['match-round-result-bar-wrap'].hidden, false);
  assert.equal(app.starts, 0, 'the next game waits for the hold');
  const [hold, tick] = app.timers;
  assert.equal(hold.delayMs, 4000);
  assert.equal(tick.delayMs, 100);
  app.now = 3100;
  tick.callback();
  assert.equal(app.elements['match-round-result-next-text'].textContent, 'NEXT ROUND IN 1s');
  assert.equal(app.elements['match-round-result-bar'].style.width, '22.5%');
  hold.callback();
  await null;
  assert.equal(app.starts, 1);
  assert.equal(app.elements['match-round-result'].hidden, true);
});

test('halfway through the hold the next game is opened behind the result', async () => {
  const app = harness();
  await finish(app, finishedView('right'));
  const [hold, , prepare] = app.timers;
  assert.equal(prepare.delayMs, 2000);
  assert.equal(app.prepares, 0);
  app.now = 2000;
  prepare.callback();
  assert.equal(app.prepares, 1);
  assert.equal(app.starts, 0, 'opening the next game does not start it');
  assert.equal(app.elements['match-round-result'].hidden, false, 'the result stays up');
  app.preparedSeriesGame = { generation: ++app.matchGeneration, settled: true };
  hold.callback();
  await null;
  assert.equal(app.starts, 1, 'the opened game owns the generation the hold started it under');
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
  assert.equal(app.timers[2].cleared, true, 'the halfway opening is cancelled with the hold');
  app.timers[0].callback();
  assert.equal(app.starts, 0);
  assert.equal(app.prepares, 0);
});

test('the deciding game shows its result without opening another game', async () => {
  const app = harness({ seriesOver: true });
  await finish(app, finishedView('left'));
  assert.equal(app.elements['match-round-result-label'].textContent, 'WIN');
  assert.equal(app.elements['match-round-result-note'].textContent, 'SERIES COMPLETE');
  assert.equal(app.elements['match-round-result-note'].hidden, false);
  assert.equal(app.elements['match-round-result-next-text'].textContent, 'SERIES FINISHED');
  assert.equal(app.elements['match-round-result-bar-wrap'].hidden, true);
  assert.equal(app.timers.length, 1, 'no countdown tick and no next game to open');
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

test('the settlement band ships hidden, sits on the headers, stays flat, and never takes input', () => {
  assert.match(markup, /<div class="match-round-result" id="match-round-result"[^>]* hidden>/);
  const rule = styles.match(/\.match-round-result \{[^}]*\}/);
  assert.ok(rule, '.match-round-result is not styled');
  assert.match(rule[0], /pointer-events: none;/);
  assert.match(rule[0], /left: 0; right: 0; top: 0;/);
  assert.doesNotMatch(rule[0], /shadow|gradient|blur|animation/);
});

function launchHarness() {
  const context = vm.createContext({
    matchRoundFinalization: null,
    matchSeries: { completed: 1 },
    matchGeneration: 1,
    preparedSeriesGame: null,
    roundResultHold: null,
    opens: 0,
    launched: [],
    async openSeriesGame() {
      context.opens += 1;
      return { generation: ++context.matchGeneration, open: context.opens };
    },
    async launchSeriesGame(game) { context.launched.push(game); },
    matchSeriesWinner: () => null,
    cancelRoundResultHold() {},
    renderMatchRunButton() {},
    handleMatchError: (error) => { throw error; },
  });
  extract(context, 'startSeriesGame', 'prepareSeriesGame', 'seriesGamePreparing');
  return context;
}

test('the game opened behind the hold is the one launched, never a second session', async () => {
  const app = launchHarness();
  app.prepareSeriesGame();
  assert.equal(app.opens, 1);
  assert.equal(app.seriesGamePreparing(), true, 'the run button waits for the open');
  await app.preparedSeriesGame.promise;
  assert.equal(app.seriesGamePreparing(), false);
  await app.startSeriesGame();
  assert.equal(app.opens, 1);
  assert.deepEqual(app.launched.map((game) => game.open), [1]);
  assert.equal(app.preparedSeriesGame, null);
});

test('a game opened before a RESET is not launched', async () => {
  const app = launchHarness();
  app.prepareSeriesGame();
  await app.preparedSeriesGame.promise;
  app.matchGeneration += 1;
  await app.startSeriesGame();
  assert.equal(app.opens, 2);
  assert.deepEqual(app.launched.map((game) => game.open), [2]);
});
