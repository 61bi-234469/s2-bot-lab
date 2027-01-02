import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { mergePoints } from '../cc2-gui/evaluation-graph.mjs';
import { createInputExecutionRound, NETWORK_DELAY } from '../src-js/input-execution-round.mjs';
import { buildExecutedInputTtrm } from '../src-js/replay/bot-match-ttrm-export.mjs';
import { parseTtrm } from '../src-js/replay/ttrm-parser.mjs';
import { buildReplayIR } from '../src-js/replay/ttrm-simulator.mjs';
import {
  INPUT_PUMP_INTERVAL_MS,
  earliestPendingInputFrame,
  nextIdlePumpDueAt,
  selectPumpReservation,
} from '../cc2-gui/input-pump-schedule.mjs';

// Execute the production event/pump functions with a controlled browser clock
// and deferred fetch. No second implementation of their scheduling policy.
const source = readFileSync(new URL('../cc2-gui/app.mjs', import.meta.url), 'utf8');
test('enabling TTRM INPUT bounds all admitted bot queues on both sides to 2-20', () => {
  const types = ['cc2-raw', 'cc2-chouhy', 'cc2-s2-f14', 'cc2-s2-champion'];
  const app = vm.createContext({
    BOT_SIDES: ['left', 'right'], INPUT_BOT_PROFILES: Object.fromEntries(types.map(type => [type, {}])),
    INPUT_QUEUE_DEPTH_MINIMUM: 2, INPUT_QUEUE_DEPTH_MAXIMUM: 20,
    botParameters: Object.fromEntries(['left', 'right'].map(side => [side,
      Object.fromEntries(types.map((type, index) => [type, { queueDepth: [28, 1, 15, 21][index], marker: side }]))])),
    inputModeSelected: () => app.enabled,
  });
  vm.runInContext(source.match(/function clampInputQueueDepths\([\s\S]*?^}/m)[0], app);
  app.enabled = false;
  assert.equal(app.clampInputQueueDepths(), false);
  assert.equal(app.botParameters.left['cc2-raw'].queueDepth, 28);
  app.enabled = true;
  assert.equal(app.clampInputQueueDepths(), true);
  for (const side of app.BOT_SIDES) for (const [index, type] of types.entries()) {
    // Out-of-range depths move to the nearest INPUT bound; in-range ones stay.
    assert.equal(app.botParameters[side][type].queueDepth, [20, 2, 15, 20][index]);
    assert.equal(app.botParameters[side][type].marker, side);
  }
  assert.equal(app.clampInputQueueDepths(), false);
});
test('TTRM INPUT greys the bot names it cannot run without hiding an unavailable build', () => {
  const admitted = ['cc2-raw', 'cc2-chouhy', 'cc2-s2-f14', 'cc2-s2-champion'];
  const names = [...admitted, 'cc2-s2-gen017', 's2-simple', 'offline-bot', 'human'];
  const makeSelect = (values) => ({ options: values.map((value) => ({
    value, disabled: false, title: '', dataset: value === 'offline-bot'
      ? { unavailable: 'true', reason: 'external bot is not installed' } : {},
  })) });
  const elements = {
    'left-bot': makeSelect(names),
    'right-bot': makeSelect(names.filter((value) => value !== 'human')),
  };
  const app = vm.createContext({
    BOT_SIDES: ['left', 'right'], elements, matchRunning: false,
    INPUT_SUPPORTED_TYPES: new Set(['human', ...admitted]),
    inputModeSelected: () => app.enabled, inputModeActive: () => false,
  });
  for (const name of ['inputBotAdmitted', 'syncInputBotOptions']) {
    vm.runInContext(source.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, 'm'))[0], app);
  }
  const state = (selectId) => Object.fromEntries(
    elements[selectId].options.map((option) => [option.value, option.disabled]));

  app.enabled = true;
  app.syncInputBotOptions();
  assert.deepEqual(state('left-bot'), { 'cc2-raw': false, 'cc2-chouhy': false, 'cc2-s2-f14': false,
    'cc2-s2-champion': false, 'cc2-s2-gen017': true, 's2-simple': true, 'offline-bot': true, human: false });
  // The person can only hold the left side, so You is not admitted on the right.
  assert.equal(state('right-bot').human, undefined);
  assert.match(elements['left-bot'].options.find((option) => option.value === 's2-simple').title,
    /TTRM INPUT/);
  assert.equal(elements['left-bot'].options.find((option) => option.value === 'offline-bot').title,
    'external bot is not installed');

  app.enabled = false;
  app.syncInputBotOptions();
  assert.deepEqual(state('left-bot'), { 'cc2-raw': false, 'cc2-chouhy': false, 'cc2-s2-f14': false,
    'cc2-s2-champion': false, 'cc2-s2-gen017': false, 's2-simple': false, 'offline-bot': true, human: false });
  assert.equal(elements['left-bot'].options.find((option) => option.value === 's2-simple').title, '');
});
for (const reason of ['topout', 'no-suggested-move', 'hold-top-out']) test(`FT3 automatically schedules game two after a round that ended by ${reason}`, async () => {
  let scheduled;
  let starts = 0;
  const app = vm.createContext({ matchRunning: true, matchRoundFinalization: null, playRoundResultSound() {},
    human: null, matchGeneration: 1, matchClock: {}, performance: { now: () => 0 }, matchAutoplay: true,
    matchEvaluations: { left: 'of this round', right: null },
    matchSeries: { rounds: [], roundRecords: [], roundEvaluations: [], completed: 0, totalTurns: 0, leftWins: 0, rightWins: 0, draws: 0 },
    setMatchClockRunning: () => ({}), cancelHumanMatchBotStep() {}, inputModeActive: () => true,
    cancelInputPump() {}, clearInputEvents() {}, stopHumanPlay() {},
    elements: { 'match-status': {} }, roundRecord: () => ({}), finalizeCurrentRound: async () => ({ status: 'ok' }),
    renderMatchSummary() {}, renderMatchRunButton() {}, renderMatchSaveButton() {},
    matchSeriesWinner: () => null, setMatchSettingsDisabled() {},
    setTimeout: callback => { scheduled = callback; },
    beginSeriesGame: async () => { starts++; }, handleMatchError: error => { throw error; },
  });
  vm.runInContext(source.match(/async function finishSeriesGame\([\s\S]*?^}/m)[0], app);
  vm.runInContext(source.match(/function sideName\([\s\S]*?^}/m)[0], app);
  vm.runInContext(source.match(/function roundResultLabel\([\s\S]*?^}/m)[0], app);
  await app.finishSeriesGame({ turnNumber: 34, outcome: { complete: true, winnerBotId: 'left', reason } });
  // The next round empties the points of the boards, and those kept for REPLAY stay.
  app.matchEvaluations.left = null;
  await app.matchRoundFinalization;
  assert.deepEqual(JSON.parse(JSON.stringify(app.matchSeries.roundEvaluations)), [{ left: 'of this round', right: null }]);
  assert.equal(app.matchSeries.completed, 1);
  assert.equal(app.matchSeries.leftWins, 1);
  assert.match(app.elements['match-status'].textContent, /LEFT WIN/);
  assert.equal(app.matchRoundFinalization, null);
  scheduled();
  assert.equal(starts, 1);
});
test('arena reset restores the pre-match field including spawn rows', () => {
  const fields = {};
  const elements = new Proxy({}, { get: (_, id) => fields[id] ??= {
    classList: { toggle() {} }, replaceChildren() { this.rows = 0; },
  } });
  const app = vm.createContext({ BOT_SIDES: ['left', 'right'], elements,
    MATCH_FIELD_ROWS: 23, renderClearInfo() {}, renderGarbageGauge() {},
    botLabelFor: (type) => `label:${type} — long name (deterministic port)`,
    renderMatchField(field, board, placed, overlay, { rows }) { field.rows = rows; },
    EMPTY_MATCH_METRICS: { apm: 0 },
    renderMatchMetrics(side, metrics, pieces) { elements[`match-${side}-metrics`].shown = { metrics, pieces }; },
    inputExecutionTooltipKeys: { left: '{"plannedLocks":3}', right: undefined },
    formatInputExecutionTooltip: () => 'stale',
    matchNameTitles: { left: { label: 'x', execution: 'last round diagnostics' }, right: { label: '', execution: '' } },
  });
  for (const name of ['clearMatchArena', 'renderIdleMatchName', 'renderMatchName', 'renderMatchNameTitle', 'shortBotLabel', 'sideName', 'renderEmptyMatchFields', 'renderInputExecutionTooltip']) {
    vm.runInContext(source.match(new RegExp(`function ${name}\\([\\s\\S]*?^}`, 'm'))[0], app);
  }
  elements['left-bot'].value = 'cc2-raw';
  elements['match-left-name'].title = 'x\n\nlast round diagnostics';
  app.clearMatchArena();
  // The previous round's diagnostics leave the title of the name (below) with their cache key.
  assert.equal(app.inputExecutionTooltipKeys.left, '');
  // The idle header names the selected bot: the short name, with the full one on the title.
  assert.equal(elements['match-left-name'].textContent, 'label:cc2-raw');
  assert.equal(elements['match-left-name'].title, 'label:cc2-raw — long name (deterministic port)');
  assert.equal(elements['match-left-metrics-name'].textContent, 'label:cc2-raw');
  assert.equal(elements['match-left-field'].rows, 23);
  assert.equal(elements['match-right-field'].rows, 23);
  // The metrics grid is redrawn as an unstarted round, not left empty.
  for (const side of ['left', 'right']) {
    assert.deepEqual(elements[`match-${side}-metrics`].shown, { metrics: { apm: 0 }, pieces: 0 });
  }
});
function harness() {
  const context = vm.createContext({
    inputMatchState: { sessionId: 'test', generation: 1, pending: [], heldKeys: new Set(),
      releaseOnResume: false, inFlight: false, inFlightTarget: null, pumpTimer: null,
      pumpDueAt: null, pumpCatchUpStreak: 0, pumpRequested: false },
    inputEventSequence: 0, matchGeneration: 1, matchAutoplay: true, matchRunning: true,
    matchSeries: { config: { stallLock: { enabled: false, pps: null, penalty: null } } },
    FRAME_DURATION_MS: 1000 / 60,
    INPUT_ACTION_KEYS: {
      MoveLeft: 'moveLeft', SoftDrop: 'softDrop', RotateRight: 'rotateCW',
      Hold: 'hold', HardDrop: 'hardDrop',
    },
    INPUT_PUMP_INTERVAL_MS, selectPumpReservation, nextIdlePumpDueAt, earliestPendingInputFrame,
    humanControls: {}, actionForCode: (_controls, code) => code,
    lastMatchView: { clock: { logicalFrame: 0 } }, matchClock: {}, wallMs: 0,
    performance: { now: () => 0 }, readMatchClock: () => context.wallMs,
    synchronizeMatchClock: (_clock, elapsedMs) => ({ elapsedMs }),
    setMatchClockRunning: (clock, running) => ({ ...clock, running }),
    inputModeActive: () => true, inputHumanActive: () => true, mode: 'match', human: null,
    // No start countdown is open here: these are the rules of a round already
    // under way, so the production countdown state simply reports none.
    startCountdown: null,
    elements: { 'match-step': {}, 'bot-settings-dialog': { open: false }, 'help-dialog': { open: false } },
    setTimeout: () => 1, clearTimeout: () => {}, INPUT_MATCH_ENDPOINT: '/api/input-match',
    renderMatch: body => { context.lastMatchView = body; }, finishSeriesGame: () => {},
    armStallLock() {}, cancelStallLock() {}, cancelInputPump() {},
    handleMatchError: error => { throw error; },
    structuredClone,
  });
  const names = ['matchCountingDown', 'humanInputEnabled', 'handleHumanKeyUp', 'clearInputEvents', 'currentInputEventFrame', 'enqueueInputEvent', 'handleInputAction',
    'inputTargetFrame', 'inputEventsBefore', 'requestInputPump', 'scheduleIdleInputPump', 'stepInputMatch',
    'recordAcceptedInputEvents', 'queueInputReleases', 'aggregateInputTtrm'];
  for (const name of names) {
    const match = source.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?^}`, 'm'));
    assert.ok(match, name);
    vm.runInContext(match[0], context);
  }
  return context;
}

test('human keys retain held state and fractional input times without frontend repeats', () => {
  const app = harness();
  app.wallMs = 25;
  app.handleInputAction('SoftDrop');
  app.wallMs = 29;
  app.handleInputAction('MoveLeft');
  app.wallMs = 31;
  app.handleInputAction('SoftDrop', 'keyup');
  const events = app.inputMatchState.pending;
  assert.deepEqual(Array.from(events, event => event.type), ['keydown', 'keydown', 'keyup']);
  assert.deepEqual(Array.from(events, event => event.frame), [1, 1, 1]);
  assert.equal(events[0].data.subframe, 0.5);
  assert.ok(events[1].data.subframe > events[0].data.subframe);
  assert.ok(events[2].data.subframe > events[1].data.subframe);
  app.inputMatchState.inFlightTarget = 3;
  app.handleInputAction('MoveLeft', 'keyup');
  assert.equal(events.at(-1).frame, 3);
  assert.equal(events.at(-1).data.subframe, 0);
});

test('releasing a held key in the settings dialog still reaches the Engine', () => {
  const app = harness();
  app.elements['bot-settings-dialog'].open = true;
  assert.equal(app.humanInputEnabled(), false);
  app.handleHumanKeyUp({ code: 'MoveLeft' });
  assert.equal(app.inputMatchState.pending[0].type, 'keyup');
  assert.equal(app.inputMatchState.pending[0].data.key, 'moveLeft');
});

test('autoplay waits for wall time and does not consume a future soft-drop release', () => {
  const app = harness();
  assert.equal(app.inputTargetFrame(false), null);
  app.wallMs = 1000;
  app.lastMatchView.clock.logicalFrame = 60;
  app.inputMatchState.pending.push({ frame: 61 });
  assert.equal(app.inputTargetFrame(false), null);
  app.inputMatchState.pending.unshift({ frame: 60 });
  assert.equal(app.inputTargetFrame(false), 61);
  assert.equal(app.inputTargetFrame(true), 61);
});

function installTimers(app) {
  const timeouts = [];
  app.setTimeout = (fn, ms) => {
    const id = timeouts.length + 1;
    timeouts.push({ id, fn, ms });
    return id;
  };
  app.clearTimeout = (id) => {
    const index = timeouts.findIndex((entry) => entry.id === id);
    if (index >= 0) timeouts.splice(index, 1);
  };
  return timeouts;
}

test('requestInputPump(0) replaces an existing later reservation', () => {
  const app = harness();
  const timeouts = installTimers(app);
  app.requestInputPump(16);
  assert.deepEqual(timeouts.map((entry) => entry.ms), [16]);
  app.requestInputPump(0);
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0].ms, 0);
  assert.equal(app.inputMatchState.pumpDueAt, 0);
});

test('a later pump request does not push an earlier reservation back', () => {
  const app = harness();
  const timeouts = installTimers(app);
  app.requestInputPump(0);
  app.requestInputPump(16);
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0].ms, 0);
  assert.equal(app.inputMatchState.pumpDueAt, 0);
});

test('in-flight keys wait for the current step instead of overlapping pumps', () => {
  const app = harness();
  const timeouts = installTimers(app);
  app.inputMatchState.inFlight = true;
  app.requestInputPump(0);
  assert.equal(timeouts.length, 0);
  assert.equal(app.inputMatchState.pumpRequested, true);
});

test('idle step completion waits for the next match-clock frame', async () => {
  const app = harness();
  const timeouts = installTimers(app);
  app.wallMs = 20;
  app.fetch = async () => ({ ok: true, json: async () => ({ clock: { logicalFrame: 1 }, outcome: { complete: false } }) });
  await app.stepInputMatch();
  const expected = nextIdlePumpDueAt({ nowMs: 0, elapsedMs: 20, serverFrame: 1 }).dueAtMs;
  assert.equal(timeouts.length, 1);
  assert.ok(Math.abs(timeouts[0].ms - expected) < 1e-9);
  assert.notEqual(timeouts[0].ms, 16);
});

test('a key during an in-flight step schedules an immediate follow-up pump', async () => {
  const app = harness();
  const timeouts = installTimers(app);
  app.wallMs = 20;
  let release;
  app.fetch = () => new Promise((resolve) => { release = resolve; });
  const pending = app.stepInputMatch();
  app.handleInputAction('MoveLeft');
  assert.equal(app.inputMatchState.pumpRequested, true);
  assert.equal(timeouts.length, 0);
  release({ ok: true, json: async () => ({ clock: { logicalFrame: 1 }, outcome: { complete: false } }) });
  await pending;
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0].ms, 0);
});

test('idle pumps keep match-clock spacing when each step costs 8ms', async () => {
  const app = harness();
  let now = 0;
  const timeouts = [];
  app.performance = { now: () => now };
  app.readMatchClock = () => now;
  app.setTimeout = (fn, ms) => {
    const id = timeouts.length + 1;
    timeouts.push({ id, fn, due: now + Math.max(0, ms), ms });
    return id;
  };
  app.clearTimeout = (id) => {
    const index = timeouts.findIndex((entry) => entry.id === id);
    if (index >= 0) timeouts.splice(index, 1);
  };
  app.fetch = async (_url, init) => {
    now += 8;
    const body = JSON.parse(init.body);
    return {
      ok: true,
      json: async () => ({
        clock: { logicalFrame: body.frame },
        outcome: { complete: false },
      }),
    };
  };

  const starts = [];
  app.scheduleIdleInputPump();
  for (let step = 0; step < 5; step += 1) {
    assert.equal(timeouts.length, 1);
    const next = timeouts.pop();
    now = Math.max(now, next.due);
    starts.push(now);
    app.inputMatchState.pumpTimer = null;
    app.inputMatchState.pumpDueAt = null;
    await app.stepInputMatch();
  }
  const gaps = starts.slice(1).map((value, index) => value - starts[index]);
  for (const gap of gaps) {
    assert.ok(Math.abs(gap - INPUT_PUMP_INTERVAL_MS) < 1e-6, String(gap));
  }
  assert.ok(gaps.every((gap) => gap < 16 + 8));
});

function attachVirtualClock(app, { workMs = 8 } = {}) {
  const clock = { now: 0 };
  const timeouts = [];
  const waits = [];
  const sent = [];
  let nextId = 0;
  app.performance = { now: () => clock.now };
  app.readMatchClock = () => clock.now;
  app.setTimeout = (fn, ms) => {
    const id = ++nextId;
    timeouts.push({ id, fn, due: clock.now + Math.max(0, ms) });
    return id;
  };
  app.clearTimeout = (id) => {
    const index = timeouts.findIndex((entry) => entry.id === id);
    if (index >= 0) timeouts.splice(index, 1);
  };
  app.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const serverFrame = app.lastMatchView.clock.logicalFrame;
    for (const event of body.inputs ?? []) {
      assert.ok(event.frame >= serverFrame, 'stale input');
      assert.ok(event.frame < body.frame, 'input past target');
    }
    sent.push({
      at: clock.now,
      frame: body.frame,
      keys: (body.inputs ?? []).map((event) => `${event.type}:${event.data.key}`),
    });
    const doneAt = clock.now + workMs;
    await waitUntil(doneAt);
    return {
      ok: true,
      json: async () => ({ clock: { logicalFrame: body.frame }, outcome: { complete: false } }),
    };
  };

  function waitUntil(due) {
    if (due <= clock.now) return Promise.resolve();
    return new Promise((resolve) => { waits.push({ due, resolve }); });
  }

  async function flush() {
    await Promise.resolve();
    await Promise.resolve();
  }

  async function advanceTo(target) {
    for (;;) {
      const dueTimers = timeouts.filter((entry) => entry.due <= target);
      const dueWaits = waits.filter((entry) => entry.due <= target);
      if (dueTimers.length === 0 && dueWaits.length === 0) {
        clock.now = target;
        return;
      }
      const nextDue = Math.min(
        ...dueTimers.map((entry) => entry.due),
        ...dueWaits.map((entry) => entry.due),
      );
      clock.now = nextDue;
      for (const wait of waits.filter((entry) => entry.due === nextDue)) {
        waits.splice(waits.indexOf(wait), 1);
        wait.resolve();
      }
      await flush();
      for (const timer of timeouts.filter((entry) => entry.due === nextDue)) {
        timeouts.splice(timeouts.indexOf(timer), 1);
        timer.fn();
      }
      await flush();
    }
  }

  return { sent, advanceTo };
}

async function assertQueuedInputSendsOnFirstProcessableFrame(action, expectedKey) {
  const app = harness();
  const { sent, advanceTo } = attachVirtualClock(app);
  app.scheduleIdleInputPump();
  await advanceTo(5);
  app.handleInputAction('MoveLeft');
  await advanceTo(8);
  app.handleInputAction(action, action === 'MoveLeft' ? 'keyup' : 'keydown');
  await advanceTo(50);
  const follow = sent.find((request) => request.keys.includes(expectedKey));
  assert.ok(follow, `missing ${expectedKey} in ${JSON.stringify(sent)}`);
  assert.ok(Math.abs(follow.at - INPUT_PUMP_INTERVAL_MS) < 1e-6, String(follow.at));
  assert.equal(follow.frame, 2);
}

test('a rotation queued during in-flight is sent on its first processable frame', async () => {
  await assertQueuedInputSendsOnFirstProcessableFrame('RotateRight', 'keydown:rotateCW');
});

test('a keyup queued during in-flight is sent on its first processable frame', async () => {
  await assertQueuedInputSendsOnFirstProcessableFrame('MoveLeft', 'keyup:moveLeft');
});

test('HOLD and hard drop queued during in-flight are sent on their first processable frame', async () => {
  await assertQueuedInputSendsOnFirstProcessableFrame('Hold', 'keydown:hold');
  await assertQueuedInputSendsOnFirstProcessableFrame('HardDrop', 'keydown:hardDrop');
});

test('in-flight capture uses the reserved target and zero subframe when it is ahead of the wall frame', () => {
  const app = harness();
  app.wallMs = 100.2 * 1000 / 60;
  app.inputMatchState.inFlightTarget = 101;
  app.handleInputAction('MoveLeft');
  const event = app.inputMatchState.pending[0];
  assert.equal(event.frame, 101);
  assert.equal(event.data.subframe, 0);
});

test('key capture while a step is in flight reserves its exclusive frame boundary', async () => {
  const app = harness();
  let release;
  app.wallMs = 20;
  app.fetch = () => new Promise(resolve => { release = resolve; });
  const pending = app.stepInputMatch();
  assert.equal(app.inputMatchState.inFlightTarget, 1);
  const capture = app.currentInputEventFrame();
  app.enqueueInputEvent(capture, 'keydown', 'hardDrop');
  release({ ok: true, json: async () => ({ clock: { logicalFrame: 1 }, outcome: { complete: false } }) });
  await pending;
  assert.equal(app.inputMatchState.pending[0].frame, 1);
  assert.ok(app.inputMatchState.pending[0].frame >= app.lastMatchView.clock.logicalFrame);
});

test('pause during unacknowledged soft drop releases it after acknowledgement and rejects paused keys', () => {
  const app = harness();
  app.inputMatchState.inFlight = true;
  app.clearInputEvents({ releaseHeld: true });
  app.matchAutoplay = false;
  assert.equal(app.humanInputEnabled(), false);
  app.recordAcceptedInputEvents(app.inputMatchState, [{ type: 'keydown', data: { key: 'softDrop' } }], { clock: { logicalFrame: 10 } });
  const release = app.inputMatchState.pending[0];
  assert.equal(release.type, 'keyup');
  assert.equal(release.data.key, 'softDrop');
  assert.equal(release.frame, 10);
});

test('RESUME while manual STEP is pending keeps the clock running after response', async () => {
  const app = harness();
  app.matchAutoplay = false;
  let release;
  app.fetch = () => new Promise(resolve => { release = resolve; });
  const pending = app.stepInputMatch({ manual: true });
  app.matchAutoplay = true;
  release({ ok: true, json: async () => ({ metricElapsedMs: 1000 / 60, clock: { logicalFrame: 1 }, outcome: {} }) });
  await pending;
  assert.equal(app.matchClock.running, true);
});

function paintHarness() {
  const painted = [];
  const raf = [];
  const context = vm.createContext({
    sound: { play() { return false; } }, matchSoundCues: () => [],
    lastMatchView: null, matchPaintView: null, matchPaintRequested: false,
    matchGeneration: 1, matchComputeLimited: false, matchRoundStatus: "",
    human: null, matchClock: {}, mergePoints, matchEvaluations: { left: null, right: null },
    inputModeActive: () => true,
    performance: { now: () => 0 },
    synchronizeMatchClock: (_clock, elapsedMs) => ({ elapsedMs }),
    document: { hidden: false },
    requestAnimationFrame: (fn) => { raf.push(fn); return raf.length; },
    paintMatchView: (view) => { painted.push(view); },
  });
  for (const name of ['keepEvaluations', 'acceptMatchView', 'cancelMatchPaint', 'flushMatchPaint', 'requestMatchPaint', 'renderMatch']) {
    const match = source.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?^}`, 'm'));
    assert.ok(match, name);
    vm.runInContext(match[0], context);
  }
  context.painted = painted;
  context.raf = raf;
  return context;
}

test('renderMatch accepts the confirmed view before the paint callback', () => {
  const app = paintHarness();
  const bots = (...points) => [{ id: 'left' }, { id: 'right', evaluation: { unit: 'score', scale: 'a', missing: null, points } }];
  const first = { turnNumber: 1, clock: { logicalFrame: 4 }, metricElapsedMs: 80, bots: bots([1, 0, -5]) };
  const second = { turnNumber: 1, clock: { logicalFrame: 5 }, metricElapsedMs: 100, bots: bots([2, 4, -6]) };
  app.renderMatch(first);
  assert.equal(app.lastMatchView, first);
  assert.equal(app.painted.length, 0);
  assert.equal(app.raf.length, 1);
  app.renderMatch(second);
  assert.equal(app.lastMatchView, second);
  assert.equal(app.painted.length, 0);
  assert.equal(app.raf.length, 1);
  app.raf[0]();
  assert.deepEqual(app.painted, [second]);
  // The view that was never painted has left its point of the evaluation graph.
  assert.deepEqual(JSON.parse(JSON.stringify(app.matchEvaluations)), { left: null, right: { ...second.bots[1].evaluation, points: [[1, 0, -5], [2, 4, -6]] } });
});

test('a hidden document paints immediately and RESET drops a pending paint', () => {
  const app = paintHarness();
  app.document.hidden = true;
  const view = { turnNumber: 2, clock: { logicalFrame: 8 }, bots: [] };
  app.renderMatch(view);
  assert.equal(app.lastMatchView, view);
  assert.deepEqual(app.painted, [view]);
  app.document.hidden = false;
  app.painted.length = 0;
  app.renderMatch({ turnNumber: 2, clock: { logicalFrame: 9 }, bots: [] });
  app.cancelMatchPaint();
  app.matchGeneration += 1;
  if (app.raf[0]) app.raf[0]();
  assert.equal(app.painted.length, 0);
});

test('GUI FT export retains both completed input rounds and replays their original events', () => {
  const app = harness();
  const records = [42, 43].map(seed => {
    const round = createInputExecutionRound({ seed });
    while (round.status === 'active' && round.frame < 40) round.tick({ left: ['keydown', 'keyup'].map(type => ({
      frame: round.frame, type, data: { key: 'hardDrop', subframe: 0 },
    })) });
    return buildExecutedInputTtrm(round);
  });
  const file = JSON.parse(JSON.stringify(app.aggregateInputTtrm(records)));
  assert.equal(file.replay.rounds.length, 2);
  assert.deepEqual(file.replay.leaderboard.map(player => player.wins), [0, 2]);
  for (const player of file.replay.leaderboard) {
    const played = file.replay.rounds.flatMap(round => round.filter(p => p.id === player.id));
    const lifetime = played.reduce((sum, p) => sum + p.lifetime, 0);
    for (const key of ['apm', 'pps', 'vsscore']) assert.equal(player.stats[key],
      played.reduce((sum, p) => sum + p.stats[key] * p.lifetime, 0) / lifetime);
  }
  for (const [index, record] of records.entries()) assert.deepEqual(file.replay.rounds[index], JSON.parse(record.text).replay.rounds[0]);
  assert.equal(file.meta.releaseEvidence, false);
  assert.ok(buildReplayIR(parseTtrm(JSON.stringify(file))).rounds.every(round => round.status === 'ok'));

  // Saved with names, the file shows who played instead of the two sides.
  const named = JSON.parse(JSON.stringify(app.aggregateInputTtrm(records, { left: 'You (1P)', right: 'Raw CC2' })));
  assert.deepEqual(named.users.map(user => [user.id, user.username]), [['left', 'You (1P)'], ['right', 'Raw CC2']]);
  assert.deepEqual(named.replay.leaderboard.map(user => user.username), ['You (1P)', 'Raw CC2']);
  for (const player of named.replay.rounds.flat()) {
    assert.equal(player.username, player.id === 'left' ? 'You (1P)' : 'Raw CC2');
    assert.equal(player.replay.options.username, player.username);
  }
  assert.ok(buildReplayIR(parseTtrm(JSON.stringify(named))).rounds.every(round => round.status === 'ok'));
});

/* The 1P handicap's browser side, run as the shipped functions: its note and
   export behavior remain in the settings dialog while the closed bar stays
   focused on execution-path settings. */
function handicapDeck({ checked = true, human = true, inputMode = true, series = null, timeProgression = true, noGravity = false, networkDelay = false, turnMatch = false } = {}) {
  const checkbox = (value) => ({ checked: value, value: String(value) });
  const elements = {
    'match-handicap-garbage': checkbox(checked),
    'match-handicap-note': { textContent: '' },
    'match-stall-lock': checkbox(false),
    'match-stall-lock-penalty': { value: 'penalty-line' },
    'match-stall-lock-pps': { value: '2' },
    'match-stall-lock-note': { textContent: '' },
    'match-turn-match': checkbox(turnMatch),
    'match-turn-order': { value: 'simultaneous' },
    'match-turn-note': { textContent: '' },
    'match-realtime-settings': { hidden: null },
    'match-legacy-settings': { hidden: null },
    'match-legacy-note': { hidden: null },
    'match-execution-note': { textContent: '' },
    'match-time-progression': checkbox(timeProgression),
    'match-time-progression-note': { textContent: '' },
    'match-no-gravity': checkbox(noGravity),
    'match-no-gravity-note': { textContent: '' },
    'match-network-delay': checkbox(networkDelay),
    'match-network-delay-frames': { value: '29' },
    'match-network-delay-note': { textContent: '' },
    'match-settings-state': { textContent: '' },
    'match-fair-comparison': checkbox(false),
    'match-pre-lock-preview': checkbox(false),
    'match-random-seed': checkbox(true),
    'match-seed': { value: '1506' },
    'match-unlimited-turns': checkbox(true),
    'match-max-turns': { value: '500' },
    'match-count': { value: '1' },
    'match-ttrm-warning': { hidden: true, dataset: {} },
    'match-max-turns-note': { hidden: true, textContent: '' },
    'match-copy-report': { setAttribute() {} },
    'match-open-replay': { disabled: true, title: '', attributes: {},
      setAttribute(name, value) { this.attributes[name] = value; } },
    'match-save-replay': { dataset: {}, disabled: false, title: '', textContent: '', attributes: {},
      setAttribute(name, value) { this.attributes[name] = value; } },
  };
  const app = vm.createContext({
    elements, matchRunning: false, matchSaveInFlight: false, matchRoundFinalization: null,
    matchSeries: series, lastMatchView: null,
    selectedHumanSide: () => (human ? 'left' : null),
    inputModeSelected: () => inputMode,
    inputModeActive: () => (series === null ? inputMode : series.config.ttrmCompatible === true),
  });
  // Index slicing rather than a regular expression: the production function is
  // taken verbatim from its declaration to its closing brace.
  const declaration = (name) => {
    const at = source.indexOf(`function ${name}(`);
    assert.ok(at >= 0, `${name} not found in app.mjs`);
    return source.slice(at, source.indexOf("\n}\n", at) + 3);
  };
  for (const name of ['renderExecutionScopeNotes', 'renderTurnMatchNote', 'matchSettingsStateText',
    'handicapSettings', 'turnMatchSelected', 'turnMatchSettings',
    'timeProgressionSetting', 'noGravitySetting', 'networkDelayApplies', 'selectedExportFormat', 'inputReplayBlockingRule', 'ttrmSaveBlockedReason',
    'replayOpenBlockedReason', 'renderMatchSaveButton',
    'setMatchExportButton']) {
    vm.runInContext(declaration(name), app);
  }
  return app;
}

test('the settings bar leaves the 1P handicap in the human dialog', () => {
  const playing = handicapDeck({ checked: true, human: true });
  playing.renderExecutionScopeNotes();
  assert.doesNotMatch(playing.elements['match-settings-state'].textContent, /ターン勝負|初期ガベージ|ストール/);
  assert.match(playing.elements['match-settings-state'].textContent, /時間で加速 ON/);
  assert.match(playing.elements['match-handicap-note'].textContent, /28マス/);
  // Each control keeps its own note inside the shared group.
  assert.match(playing.elements['match-stall-lock-note'].textContent, /消去不能ライン/);
  assert.match(playing.elements['match-execution-note'].textContent, /\.ttrm 保存対象外/);
  assert.doesNotMatch(playing.elements['match-handicap-note'].textContent, /\.ttrm/, 'the loss is one line under the rules');
  assert.equal(playing.elements['match-ttrm-warning'].hidden, false);
  assert.match(playing.elements['match-ttrm-warning'].textContent, /保存できず/);
  assert.match(playing.elements['match-settings-state'].textContent, /^\.ttrm 保存不可 · /);
  assert.equal(playing.handicapSettings().enabled, true);

  // The setting is still normalized away from a bot-only match, but the dialog
  // is no longer dimmed or exposed through the shared settings bar.
  const botsOnly = handicapDeck({ checked: true, human: false });
  botsOnly.renderExecutionScopeNotes();
  assert.doesNotMatch(botsOnly.elements['match-settings-state'].textContent, /ターン勝負|初期ガベージ|ストール/);
  assert.match(botsOnly.elements['match-handicap-note'].textContent, /28マス/,
    "the note remains available when the dialog is opened for 1P");
  assert.equal(botsOnly.handicapSettings().enabled, false, 'no 1P side is nothing to handicap');

  const off = handicapDeck({ checked: false, human: true });
  off.renderExecutionScopeNotes();
  assert.doesNotMatch(off.elements['match-settings-state'].textContent, /初期ガベージ/);
  assert.doesNotMatch(off.elements['match-execution-note'].textContent, /保存対象外/);
  assert.match(off.elements['match-ttrm-warning'].textContent, /\.ttrm に保存できます/);
});

test('the 1P handicap blocks the .ttrm export and leaves the .json export alone', () => {
  const pending = handicapDeck({ checked: true, human: true, inputMode: true });
  pending.renderMatchSaveButton();
  // The rule renames the button and keeps it hoverable for the reason.
  assert.equal(pending.elements['match-save-replay'].textContent, '.ttrm 保存不可');
  assert.equal(pending.elements['match-save-replay'].disabled, false);
  assert.equal(pending.elements['match-save-replay'].attributes['aria-disabled'], 'true');
  assert.match(pending.elements['match-save-replay'].title, /1Pハンデ.*\.ttrm/);
  // The rule that blocks .ttrm leaves nothing for REPLAY either, and says so on hover.
  assert.equal(pending.elements['match-open-replay'].attributes['aria-disabled'], 'true');
  assert.match(pending.elements['match-open-replay'].title, /1Pハンデ.*リプレイ/);

  // A started series answers for the rounds it was started with.
  const startedWithout = handicapDeck({ checked: true, human: true, inputMode: true,
    series: { config: { ttrmCompatible: true, stallLock: { enabled: false }, handicap: { enabled: false } },
      rounds: [{ executedTtrm: { text: '{}' } }] } });
  startedWithout.renderMatchSaveButton();
  assert.equal(startedWithout.elements['match-save-replay'].disabled, false);
  assert.equal(startedWithout.elements['match-save-replay'].attributes['aria-disabled'], 'false');
  assert.equal(startedWithout.elements['match-save-replay'].textContent, '.ttrm を保存');
  assert.equal(startedWithout.elements['match-open-replay'].disabled, false);

  const startedWith = handicapDeck({ checked: false, human: true, inputMode: true,
    series: { config: { ttrmCompatible: true, stallLock: { enabled: false }, handicap: { enabled: true } },
      rounds: [{ executedTtrm: { text: '{}' } }] } });
  startedWith.renderMatchSaveButton();
  assert.equal(startedWith.elements['match-save-replay'].attributes['aria-disabled'], 'true');
  assert.match(startedWith.elements['match-save-replay'].title, /1Pハンデ/);

  // The legacy record keeps the start position, so .json stays available.
  const legacy = handicapDeck({ checked: true, human: true, inputMode: false,
    series: { config: { ttrmCompatible: false, stallLock: { enabled: false }, handicap: { enabled: true } },
      rounds: [{}] } });
  legacy.renderMatchSaveButton();
  assert.equal(legacy.elements['match-save-replay'].textContent, '.json を保存');
  assert.equal(legacy.elements['match-save-replay'].disabled, false);
});

/* The escalating rules are rules the round is played under, so the closed bar
   has to carry them, and switching them off must not read as another
   export-blocking setting: the values travel in the exported file's own
   options. */
test('the settings bar reports time progression and switching it off keeps the .ttrm export', () => {
  const on = handicapDeck({ checked: false, human: true, inputMode: true });
  on.renderExecutionScopeNotes();
  assert.match(on.elements['match-settings-state'].textContent, /時間で加速 ON/);
  assert.match(on.elements['match-time-progression-note'].textContent, /落下速度が、180秒経過後は火力/);
  assert.equal(on.timeProgressionSetting(), true);

  const off = handicapDeck({ checked: false, human: true, inputMode: true, timeProgression: false });
  off.renderExecutionScopeNotes();
  assert.equal(off.elements['match-settings-state'].textContent, '実時間 · FT1 · SEED ランダム');
  off.elements['match-unlimited-turns'].checked = false;
  assert.match(off.matchSettingsStateText(true), /手数上限 500/);
  assert.match(off.elements['match-time-progression-note'].textContent, /落下速度も火力も開始時の値のまま/);
  assert.match(off.elements['match-time-progression-note'].textContent, /保存は通常どおり/);
  assert.doesNotMatch(off.elements['match-execution-note'].textContent, /保存対象外/);
  assert.equal(off.timeProgressionSetting(), false);
  off.renderMatchSaveButton();
  assert.equal(off.elements['match-save-replay'].textContent, '.ttrm を保存');
  assert.doesNotMatch(off.elements['match-save-replay'].title, /保存できません/);

  // The legacy path runs neither the referee Engine nor natural gravity, so it
  // reports the canonical rules rather than a switch it never applied, and
  // keeps the switch off its bar.
  const legacy = handicapDeck({ checked: false, human: true, inputMode: false, timeProgression: false });
  legacy.renderExecutionScopeNotes();
  assert.doesNotMatch(legacy.elements['match-settings-state'].textContent, /時間で加速/);
  assert.equal(legacy.elements['match-realtime-settings'].hidden, true);
  assert.equal(legacy.timeProgressionSetting(), true);
});

test('NO GRAVITY is off by default, named on the settings bar only while it applies, and keeps the .ttrm export', () => {
  const markup = readFileSync(new URL('../cc2-gui/index.html', import.meta.url), 'utf8');
  const group = markup.slice(markup.indexOf('data-scope="execution"'), markup.indexOf('id="match-legacy-settings"'));
  assert.match(group, /重力なし（NO GRAVITY）\s*<span><input id="match-no-gravity" type="checkbox">/, 'in the execution group, unchecked');

  const off = handicapDeck({ checked: false });
  off.renderExecutionScopeNotes();
  assert.equal(off.noGravitySetting(), false);
  assert.equal(off.elements['match-settings-state'].textContent, '実時間 · FT1 · SEED ランダム · 時間で加速 ON');
  assert.match(off.elements['match-no-gravity-note'].textContent, /^OFF：/);

  const on = handicapDeck({ checked: false, noGravity: true });
  on.renderExecutionScopeNotes();
  assert.equal(on.noGravitySetting(), true);
  assert.equal(on.elements['match-settings-state'].textContent, '実時間 · FT1 · SEED ランダム · 時間で加速 ON · 重力なし ON');
  assert.match(on.elements['match-no-gravity-note'].textContent, /^ON：.*置くまで固定されません.*保存は通常どおり/);
  assert.doesNotMatch(on.elements['match-execution-note'].textContent, /保存対象外/);
  on.renderMatchSaveButton();
  assert.equal(on.elements['match-save-replay'].textContent, '.ttrm を保存');

  // A turn match has no gravity by itself, and the legacy path never has: the setting does not apply there.
  const turn = handicapDeck({ checked: false, noGravity: true, turnMatch: true });
  turn.renderExecutionScopeNotes();
  assert.equal(turn.noGravitySetting(), false);
  assert.doesNotMatch(turn.elements['match-settings-state'].textContent, /重力なし/);
  assert.match(turn.elements['match-no-gravity-note'].textContent, /「重力なし」は使いません/);
  assert.equal(handicapDeck({ checked: false, human: false, noGravity: true, turnMatch: true }).noGravitySetting(), true,
    'without You (1P) a stored turn match is not played');
  const legacy = handicapDeck({ checked: false, inputMode: false, noGravity: true });
  legacy.renderExecutionScopeNotes();
  assert.equal(legacy.noGravitySetting(), false);
  assert.doesNotMatch(legacy.elements['match-settings-state'].textContent, /重力なし/);
  assert.equal(legacy.elements['match-realtime-settings'].hidden, true);
});

test('NETWORK DELAY is off by default, named with its frames only while it applies, and keeps the .ttrm export', () => {
  const markup = readFileSync(new URL('../cc2-gui/index.html', import.meta.url), 'utf8');
  const group = markup.slice(markup.indexOf('data-scope="execution"'), markup.indexOf('id="match-legacy-settings"'));
  assert.match(group, /通信の遅れ（NETWORK DELAY）\s*<span><input id="match-network-delay" type="checkbox">/, 'in the execution group, unchecked');
  // The page, the referee and the time measured in TETR.IO are the same numbers.
  const [, min, max, value] = group.match(/id="match-network-delay-frames" type="number" min="(\d+)" max="(\d+)" step="1" value="(\d+)" disabled/);
  assert.deepEqual([min, max, value].map(Number), [NETWORK_DELAY.minimum, NETWORK_DELAY.maximum, NETWORK_DELAY.tetrio]);
  const bounds = source.match(/const NETWORK_DELAY_BOUNDS = Object\.freeze\(\{ minimum: (\d+), maximum: (\d+) \}\);/);
  assert.deepEqual([Number(bounds[1]), Number(bounds[2])], [NETWORK_DELAY.minimum, NETWORK_DELAY.maximum]);

  const off = handicapDeck({ checked: false });
  off.renderExecutionScopeNotes();
  assert.doesNotMatch(off.elements['match-settings-state'].textContent, /通信/);
  assert.match(off.elements['match-network-delay-note'].textContent, /^OFF：/);
  const on = handicapDeck({ checked: false, networkDelay: true });
  on.renderExecutionScopeNotes();
  assert.equal(on.elements['match-settings-state'].textContent, '実時間 · FT1 · SEED ランダム · 時間で加速 ON · 通信の遅れ 29F');
  assert.match(on.elements['match-network-delay-note'].textContent, /^ON：.*両側.*保存は通常どおり/);
  on.renderMatchSaveButton();
  assert.equal(on.elements['match-save-replay'].textContent, '.ttrm を保存');

  const turn = handicapDeck({ checked: false, networkDelay: true, turnMatch: true });
  turn.renderExecutionScopeNotes();
  assert.equal(turn.networkDelayApplies(), false);
  assert.doesNotMatch(turn.elements['match-settings-state'].textContent, /通信/);
  assert.match(turn.elements['match-network-delay-note'].textContent, /「通信の遅れ」は使いません/);
  assert.equal(handicapDeck({ checked: false, inputMode: false, networkDelay: true }).networkDelayApplies(), false);
});

/* The shipped functions from the switch to the start request: nothing is added while it is off. */
test('NO GRAVITY and NETWORK DELAY enter the series, the start request and the stored preferences only while ON', async () => {
  const declaration = (name) => {
    const at = source.search(new RegExp(`(?:async )?function ${name}\\(`));
    assert.ok(at >= 0, name);
    return source.slice(at, source.indexOf('\n}\n', at) + 3);
  };
  const run = async (on, graph = false, delay = false) => {
    const ids = ['left-bot', 'right-bot', 'match-seed', 'match-random-seed', 'match-unlimited-turns', 'match-pre-lock-preview', 'match-status',
      'match-time-progression', 'match-no-gravity', 'match-network-delay', 'match-network-delay-frames', 'match-metrics-graph'];
    const elements = Object.fromEntries(ids.map(id => [id, { value: '1', checked: false }]));
    elements['match-time-progression'].checked = true;
    elements['match-no-gravity'].checked = on;
    elements['match-network-delay'].checked = delay;
    elements['match-network-delay-frames'].value = '31';
    elements['match-metrics-graph'].checked = graph;
    const sent = [], stored = [];
    const app = vm.createContext({ elements, structuredClone, matchGeneration: 0, matchSeries: null, lastStartedMatchSeed: null, INPUT_MATCH_ENDPOINT: '/api/input-match',
      botParameters: { left: { 1: {} }, right: { 1: {} } }, humanControls: {}, mode: 'match', normalAnalysisBot: null, localStorage: { setItem: (_, text) => stored.push(JSON.parse(text)) },
      CONTROL_PREFERENCE_IDS: [], TOGGLE_PREFERENCE_IDS: ['match-time-progression', 'match-no-gravity', 'match-network-delay'], PREFERENCES_STORAGE_KEY: 'k', BOT_DEFAULTS_REVISION: 1, EXPERIMENTAL_DEFAULTS_REVISION: 1,
      inputModeSelected: () => true, NETWORK_DELAY_BOUNDS: {}, readBoundedInteger: (id) => Number(elements[id]?.value ?? 1), stallLockSettings: () => ({ enabled: false }), handicapSettings: () => ({ enabled: false }), turnMatchSettings: () => ({ enabled: false }),
      fetch: async (path, { body }) => { sent.push({ path, body: JSON.parse(body) }); return { ok: false, json: async () => ({ error: 'stop here' }) }; } });
    for (const name of ['createMatchSeries', 'openSeriesGame', 'timeProgressionSetting', 'noGravitySetting', 'networkDelayApplies', 'savePreferences']) vm.runInContext(declaration(name), app);
    vm.runInContext('matchSeries = createMatchSeries(); savePreferences();', app);
    await assert.rejects(vm.runInContext('openSeriesGame()', app), /stop here/);
    assert.equal(sent[0].path, '/api/input-match/start');
    return { config: JSON.parse(JSON.stringify(app.matchSeries.config)), body: sent[0].body, toggles: stored[0].toggles };
  };
  const off = await run(false), on = await run(true);
  for (const part of ['config', 'body']) {
    assert.equal(Object.hasOwn(off[part], 'naturalGravity'), false, part);
    assert.deepEqual(on[part], { ...off[part], naturalGravity: false }, part);
  }
  assert.deepEqual(off.toggles, { 'match-time-progression': true });
  assert.deepEqual(on.toggles, { 'match-time-progression': true, 'match-no-gravity': true });
  // NETWORK DELAY the same way, with its frames.
  const delayed = await run(false, false, true);
  for (const part of ['config', 'body']) {
    assert.equal(Object.hasOwn(off[part], 'networkDelay'), false, part);
    assert.deepEqual(delayed[part], { ...off[part], networkDelay: 31 }, part);
  }
  assert.deepEqual(delayed.toggles, { 'match-time-progression': true, 'match-network-delay': true });
  // The evaluations are kept in every match, whichever view is on the screen. Only the start request says so: the config is saved with the match.
  const graph = await run(false, true);
  assert.deepEqual([graph.config, graph.body], [off.config, off.body]);
  assert.equal(off.body.evaluationGraph, true);
  assert.doesNotMatch(JSON.stringify(off.config), /evaluation/iu);
});

test('NO GRAVITY and NETWORK DELAY are greyed in the legacy path and in a turn match', () => {
  const at = source.indexOf('function syncHumanMatchControls('), body = source.slice(at, source.indexOf('\n}\n', at) + 3);
  const disabled = ({ inputMode = true, turnMatch = false, human = true, running = false }) => {
    const elements = new Proxy({ 'match-turn-match': { checked: turnMatch } }, { get: (all, id) => (all[id] ??= {}) });
    const nothing = () => {};
    const app = vm.createContext({ elements, matchRunning: false, selectedHumanSide: () => (human ? 'left' : null), inputModeSelected: () => inputMode, inputModeActive: () => inputMode,
      syncInputBotOptions: nothing, syncTurnMatchControl: nothing, renderExecutionScopeNotes: nothing });
    vm.runInContext(body, app);
    app.syncHumanMatchControls(running);
    assert.equal(elements['match-network-delay'].disabled, elements['match-no-gravity'].disabled);
    // Its frames can be set only while it is on.
    assert.equal(elements['match-network-delay-frames'].disabled, true);
    elements['match-network-delay'].checked = true;
    app.syncHumanMatchControls(running);
    assert.equal(elements['match-network-delay-frames'].disabled, elements['match-no-gravity'].disabled);
    return elements['match-no-gravity'].disabled;
  };
  assert.deepEqual([{}, { human: false, turnMatch: true }, { turnMatch: true }, { inputMode: false }, { running: true }].map(disabled), [false, false, true, true, true]);
});

/* The page's own functions from the pull-down to the start request, over a stand-in page whose every setting is ON. */
test('each execution path shows its own settings only, and what it hides does not reach the match', async () => {
  const declaration = (name) => {
    const at = source.search(new RegExp(`(?:async )?function ${name}\\(`));
    assert.ok(at >= 0, name);
    return source.slice(at, source.indexOf('\n}\n', at) + 3);
  };
  const block = (id) => {
    const at = source.indexOf(`elements["${id}"].addEventListener("change", () => {`);
    assert.ok(at >= 0, id);
    return source.slice(at, source.indexOf('\n});\n', at) + 5);
  };
  // The bot settings of the real-time path alone travel on both paths, as they are stored.
  const stored1 = { pps: 2, freshIncomingEnabled: true, rgEnabled: true, crisisPaceEnabled: true };
  const open = (stored = true) => {
    const element = () => {
      const listeners = [];
      return { value: '1', checked: false, hidden: null, disabled: false, dataset: {}, setAttribute() {},
        addEventListener: (_, listener) => listeners.push(listener), dispatchEvent: () => listeners.forEach((listener) => listener()) };
    };
    const elements = new Proxy({}, { get: (all, id) => (all[id] ??= element()) });
    elements['match-ttrm-compatible'].checked = stored;
    elements['match-stall-lock-penalty'].value = 'penalty-line';
    for (const id of ['match-time-progression', 'match-no-gravity', 'match-network-delay', 'match-pre-lock-preview', 'match-fair-comparison']) elements[id].checked = true;
    // The value TIME PROGRESSION takes from the canonical rules is ON, so OFF is the one that could leak.
    elements['match-time-progression'].checked = false;
    const sent = [], nothing = () => {};
    const app = vm.createContext({ elements, structuredClone, Event: class {}, matchGeneration: 0, matchSeries: null, matchRunning: false, lastMatchView: {}, lastStartedMatchSeed: null,
      INPUT_MATCH_ENDPOINT: '/api/input-match', botParameters: { left: { 1: { ...stored1 } }, right: { 1: { pps: 2 } } }, humanControls: {}, selectedHumanSide: () => null,
      inputModeActive: () => false, NETWORK_DELAY_BOUNDS: {}, readBoundedInteger: () => 1, fairComparisonBotParameters: () => ({ pps: 1 }),
      leaveInputOnlyBots: nothing, clampInputQueueDepths: nothing, syncStallLockControl: nothing, syncFairComparisonControls: nothing, renderMatchSaveButton: nothing,
      savePreferences: nothing, syncInputBotOptions: nothing, ttrmSaveBlockedReason: () => '',
      fetch: async (path, { body }) => { sent.push({ path, body: JSON.parse(body) }); return { ok: false, json: async () => ({ error: 'stop here' }) }; } });
    for (const name of ['inputModeSelected', 'renderMatchPath', 'syncHumanMatchControls', 'syncTurnMatchControl', 'renderExecutionScopeNotes', 'renderTurnMatchNote', 'matchSettingsStateText',
      'fairComparisonEnabled', 'createMatchSeries', 'openSeriesGame', 'timeProgressionSetting', 'noGravitySetting', 'networkDelayApplies', 'stallLockSettings', 'handicapSettings', 'turnMatchSelected', 'turnMatchSettings']) vm.runInContext(declaration(name), app);
    for (const id of ['match-path', 'match-ttrm-compatible']) vm.runInContext(block(id), app);
    vm.runInContext('syncHumanMatchControls(); renderMatchPath();', app);
    return { elements,
      choose: (value) => { elements['match-path'].value = value; elements['match-path'].dispatchEvent(); },
      shown: () => ['match-realtime-settings', 'match-legacy-settings'].map((id) => elements[id].hidden === false),
      start: async () => {
        vm.runInContext('matchSeries = createMatchSeries()', app);
        await assert.rejects(vm.runInContext('openSeriesGame()', app), /stop here/);
        return { config: app.matchSeries.config, ...sent.pop() };
      } };
  };

  // A stored .json choice is restored, and the real-time settings stay out of the request.
  const page = open(false);
  assert.equal(page.elements['match-path'].value, 'json');
  assert.deepEqual(page.shown(), [false, true]);
  const json = await page.start();
  assert.equal(json.path, '/api/match/start');
  for (const key of ['ttrmCompatible', 'timeProgression', 'naturalGravity', 'networkDelay']) assert.equal(Object.hasOwn(json.body, key), false, key);
  assert.deepEqual([json.config.timeProgression, Object.hasOwn(json.config, 'naturalGravity'), Object.hasOwn(json.config, 'networkDelay')], [true, false, false]);
  assert.deepEqual([json.body.fairComparison, json.body.leftParameters.pps, json.config.preLockPreview], [true, 1, true]);

  // Chosen in the pull-down, real time takes its own settings and none of the other path's.
  page.choose('ttrm');
  assert.equal(page.elements['match-ttrm-compatible'].checked, true);
  assert.deepEqual(page.shown(), [true, false]);
  assert.equal(page.elements['match-pre-lock-preview'].checked, true, 'the hidden setting keeps its value');
  const ttrm = await page.start();
  assert.equal(ttrm.path, '/api/input-match/start');
  assert.deepEqual([ttrm.body.timeProgression, ttrm.body.naturalGravity, ttrm.body.networkDelay], [false, false, 1]);
  assert.deepEqual([ttrm.body.fairComparison, ttrm.body.leftParameters, ttrm.config.preLockPreview], [false, stored1, false]);

  page.choose('json');
  assert.equal(page.elements['match-ttrm-compatible'].checked, false);
  assert.deepEqual(page.shown(), [false, true]);
  assert.deepEqual((await page.start()).body.leftParameters, stored1);
  assert.deepEqual(open().shown(), [true, false], 'the default');
});
