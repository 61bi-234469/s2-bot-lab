import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  GUI_SOUND_PRESETS,
  INPUT_ACTION_SOUND_CUES,
  SOUND_CUES,
  SOUND_SETS,
  createSoundPlayer,
  matchSoundCues,
  synthesizeCue,
} from '../cc2-gui/sound-effects.mjs';
import { HUMAN_ACTIONS } from '../cc2-gui/human-controls.mjs';
import { CONTROL_PREFERENCE_IDS, TOGGLE_PREFERENCE_IDS, sanitizePreferences } from '../cc2-gui/preferences.mjs';
import { normalizeBotParameters } from '../src-js/bot-parameters.mjs';

const markup = readFileSync(new URL('../cc2-gui/index.html', import.meta.url), 'utf8');
const cueKeys = SOUND_CUES.map(([key]) => key);

test('the GUI presets are development candidates and every cue of every set is a finite, deterministic sound at its peak', () => {
  assert.deepEqual(GUI_SOUND_PRESETS.map(({ id }) => id), ['pulse']);
  for (const { id, label } of GUI_SOUND_PRESETS) {
    assert.ok(SOUND_SETS.some(([setId]) => setId === id), id);
    assert.match(label, /開発候補/);
  }
  assert.deepEqual(SOUND_SETS.map(([id]) => id), ['felt', 'pulse', 'prism']);
  assert.equal(new Set(cueKeys).size, cueKeys.length);
  for (const [setId] of SOUND_SETS) {
    for (const [key, , peak] of SOUND_CUES) {
      const samples = synthesizeCue(setId, key);
      assert.ok(samples.length > 0, `${setId}/${key}`);
      const max = samples.reduce((a, b) => Math.max(a, Math.abs(b)), 0);
      assert.ok(samples.every(Number.isFinite), `${setId}/${key} finite`);
      assert.ok(Math.abs(max - peak) < 1e-6, `${setId}/${key} peak`);
    }
  }
  assert.deepEqual(synthesizeCue('pulse', 'quad'), synthesizeCue('pulse', 'quad'));
  assert.throws(() => synthesizeCue('pulse', 'nope'), /unknown sound cue/);
  assert.throws(() => synthesizeCue('nope', 'quad'), /unknown sound set/);
});

test('every 1P action key sends a known cue', () => {
  for (const { key: action } of HUMAN_ACTIONS.filter(({ key }) => key !== 'Reset')) {
    assert.ok(cueKeys.includes(INPUT_ACTION_SOUND_CUES[action]), action);
  }
});

function bot(id, overrides = {}) {
  return {
    id, type: 'cc2-s2-champion', b2b: 0, combo: 0, lastClear: null,
    ...overrides,
    stats: { turns: 0, garbageSent: 0, garbageReceived: 0, ...overrides.stats },
  };
}
const view = (...bots) => ({ bots });

test('a lock sounds its clear and one follow-up; a plain bot lock is the quiet lock cue', () => {
  const before = view(bot('left', { stats: { turns: 4 } }), bot('right', { stats: { turns: 4 } }));
  assert.deepEqual(matchSoundCues(before, view(
    bot('left', { stats: { turns: 5 } }),
    bot('right', { stats: { turns: 4 } }),
  )), [{ key: 'lock', side: 'left' }]);
  const cases = [
    [{ lines: 1, spin: 'none', perfectClear: false }, 'single'],
    [{ lines: 2, spin: 'none', perfectClear: false }, 'double'],
    [{ lines: 3, spin: 'none', perfectClear: false }, 'triple'],
    [{ lines: 4, spin: 'none', perfectClear: false }, 'quad'],
    [{ lines: 2, spin: 'full', perfectClear: false }, 'spin'],
    [{ lines: 1, spin: 'mini', perfectClear: false }, 'spin'],
    [{ lines: 4, spin: 'none', perfectClear: true }, 'perfect'],
  ];
  for (const [clear, key] of cases) {
    assert.deepEqual(matchSoundCues(before, view(bot('left', { lastClear: clear, stats: { turns: 5 } }), bot('right', { stats: { turns: 4 } }))),
      [{ key, side: 'left' }], key);
  }
  const chained = view(bot('left', { b2b: 1, combo: 1, stats: { turns: 4 } }));
  const clear = { lines: 2, spin: 'full', perfectClear: false };
  assert.deepEqual(matchSoundCues(chained, view(bot('left', { b2b: 2, combo: 2, lastClear: clear, stats: { turns: 5, garbageSent: 4 } }))),
    [{ key: 'spin', side: 'left' }, { key: 'b2b', side: 'left' }]);
  assert.deepEqual(matchSoundCues(chained, view(bot('left', { b2b: 1, combo: 2, lastClear: { lines: 1, spin: 'none' }, stats: { turns: 5 } }))),
    [{ key: 'single', side: 'left' }, { key: 'combo', side: 'left' }]);
  assert.deepEqual(matchSoundCues(chained, view(bot('left', { b2b: 1, combo: 1, lastClear: { lines: 4, spin: 'none' }, stats: { turns: 5, garbageSent: 4 } }))),
    [{ key: 'quad', side: 'left' }, { key: 'attack', side: 'left' }]);
});

test('rising rows sound on the side that takes them, and the 1P side has no lock cue of its own', () => {
  const before = view(bot('left', { type: 'human', stats: { turns: 2 } }), bot('right', { stats: { turns: 2 } }));
  assert.deepEqual(matchSoundCues(before, view(
    bot('left', { type: 'human', stats: { turns: 3, garbageReceived: 2 } }),
    bot('right', { stats: { turns: 2 } }),
  )), [{ key: 'garbage', side: 'left' }]);
});

test('a new round, a changed bot or a missing view sounds nothing', () => {
  const late = view(bot('left', { stats: { turns: 40, garbageReceived: 10 } }));
  assert.deepEqual(matchSoundCues(late, view(bot('left', { stats: { turns: 0 } }))), []);
  assert.deepEqual(matchSoundCues(late, view(bot('left', { type: 'cc2-raw', stats: { turns: 41 } }))), []);
  assert.deepEqual(matchSoundCues({ ...late, sessionId: 'a' }, { ...view(bot('left', { stats: { turns: 41 } })), sessionId: 'b' }), []);
  assert.deepEqual(matchSoundCues(null, late), []);
});

function fakeAudio() {
  const log = { contexts: 0, started: [], resumed: 0, suspended: 0, pans: [] };
  const node = () => ({ connect() {}, disconnect() {} });
  const createContext = () => {
    log.contexts += 1;
    const context = {
      state: 'running', currentTime: 0, destination: node(),
      createGain: () => ({ ...node(), gain: { value: 1 } }),
      createBuffer: (channels, length, rate) => ({ channels, length, rate, copyToChannel() {} }),
      createStereoPanner: () => { const panner = { ...node(), pan: { value: 0 } }; log.pans.push(panner.pan); return panner; },
      createBufferSource: () => {
        const source = { ...node(), buffer: null, onended: null, start() { log.started.push(source); } };
        return source;
      },
      resume: async () => { log.resumed += 1; context.state = 'running'; },
      suspend: async () => { log.suspended += 1; context.state = 'suspended'; },
    };
    log.context = context;
    return context;
  };
  return { log, createContext };
}

test('the player is silent until a preset is chosen and a gesture has made its context', () => {
  const { log, createContext } = fakeAudio();
  const player = createSoundPlayer({ createContext });
  player.unlock();
  assert.equal(player.play('confirm'), false);
  assert.equal(log.contexts, 0);
  player.setPreset('felt');
  assert.equal(player.preset, null, 'a set the list does not offer is no sound');
  player.setPreset('pulse');
  assert.equal(player.play('confirm'), false, 'no context before a gesture');
  assert.equal(log.contexts, 0);
  player.unlock();
  assert.equal(log.contexts, 1);
  assert.equal(player.play('confirm'), true);
  assert.equal(log.started[0].buffer.rate, 48000);
  assert.equal(player.play('confirm'), false, 'the same cue right after is dropped');
  assert.equal(player.play('nope'), false);
  log.context.currentTime = 1;
  assert.equal(player.play('lock', { side: 'right' }), true);
  assert.equal(log.pans.at(-1).value, 0.35);
  player.setVolume(0);
  log.context.currentTime = 2;
  assert.equal(player.play('lock', { side: 'right' }), false);
  player.setVolume(0.5);
  player.setPreset('');
  assert.equal(player.preset, null);
  assert.equal(log.suspended, 1);
  assert.equal(player.play('confirm'), false);
});

test('a browser without audio leaves the player silent', () => {
  const player = createSoundPlayer({ createContext: () => { throw new Error('blocked'); } });
  player.setPreset('pulse');
  player.unlock();
  assert.equal(player.play('confirm'), false);
});

test('SOUND is a masthead preset list, blank first and selected, saved with the other preferences', () => {
  const list = markup.match(/<select id="sound-preset"[^>]*>([\s\S]*?)<\/select>/);
  assert.ok(list, 'sound-preset list');
  const options = [...list[1].matchAll(/<option value="([^"]*)"( selected)?>([^<]*)<\/option>/g)]
    .map(([, value, selected, text]) => ({ value, selected: selected !== undefined, text }));
  assert.deepEqual(options, [
    { value: '', selected: true, text: '' },
    ...GUI_SOUND_PRESETS.map(({ id, label }) => ({ value: id, selected: false, text: label })),
  ]);
  assert.match(markup, /<input id="sound-volume" type="range" min="0" max="100" step="5" value="60"/);
  assert.ok(CONTROL_PREFERENCE_IDS.includes('sound-preset'));
  assert.ok(CONTROL_PREFERENCE_IDS.includes('sound-volume'));
  assert.equal(TOGGLE_PREFERENCE_IDS.some((id) => id.startsWith('sound')), false);
  const stored = sanitizePreferences({ controls: { 'sound-preset': 'pulse', 'sound-volume': '35' } }, normalizeBotParameters);
  assert.equal(stored.controls['sound-preset'], 'pulse');
  assert.equal(stored.controls['sound-volume'], '35');
  const blank = sanitizePreferences({ controls: { 'sound-preset': '' } }, normalizeBotParameters);
  assert.equal('sound-preset' in blank.controls, false, 'blank is the markup default, not a stored value');
});
