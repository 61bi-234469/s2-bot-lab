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

test('the GUI presets are development candidates and each synthesized cue is finite and deterministic', () => {
  assert.deepEqual(GUI_SOUND_PRESETS.map(({ id }) => id), ['pulse', 'prism', 'tap', 'tap-soft', 'inlay']);
  for (const { id, label } of GUI_SOUND_PRESETS) {
    if (id !== 'inlay') assert.ok(SOUND_SETS.some(([setId]) => setId === id), id);
    assert.match(label, /開発候補/);
  }
  assert.deepEqual(SOUND_SETS.map(([id]) => id), ['felt', 'pulse', 'prism', 'tap', 'tap-soft']);
  assert.equal(new Set(cueKeys).size, cueKeys.length);
  for (const [setId] of SOUND_SETS) {
    for (const [key, , peak] of SOUND_CUES) {
      const samples = synthesizeCue(setId, key);
      assert.ok(samples.length > 0, `${setId}/${key}`);
      const max = samples.reduce((a, b) => Math.max(a, Math.abs(b)), 0);
      assert.ok(samples.every(Number.isFinite), `${setId}/${key} finite`);
      if (setId === 'tap-soft') assert.ok(max > 0 && max < peak, `${setId}/${key} reduced peak`);
      else assert.ok(Math.abs(max - peak) < 1e-6, `${setId}/${key} peak`);
    }
  }
  assert.deepEqual(synthesizeCue('pulse', 'quad'), synthesizeCue('pulse', 'quad'));
  assert.throws(() => synthesizeCue('pulse', 'nope'), /unknown sound cue/);
  assert.throws(() => synthesizeCue('nope', 'quad'), /unknown sound set/);
});

test('Tap retains the short frame-based cues from the minimal preview', () => {
  const frameCounts = {
    select: 4, confirm: 8, back: 7, pause: 9, count: 9, go: 11,
    move: 4, rotate: 5, hold: 9, soft: 2, drop: 11, lock: 8,
    single: 14, double: 20, triple: 26, quad: 42, spin: 19, perfect: 39,
    combo: 7, b2b: 13, attack: 12, garbage: 14, win: 34, lose: 54, draw: 22,
  };
  for (const [key] of SOUND_CUES) {
    const samples = synthesizeCue('tap', key);
    assert.equal(samples.length, frameCounts[key] * 800, key);
    assert.notEqual(samples[0], 0, `${key} starts immediately`);
  }
  assert.deepEqual(synthesizeCue('tap', 'quad'), synthesizeCue('tap', 'quad'));
  assert.equal(synthesizeCue('tap', 'quad', 44100).length, 42 * 735);
  const rms = (samples) => Math.sqrt(samples.reduce((sum, x) => sum + x*x, 0) / samples.length);
  assert.ok(rms(synthesizeCue('tap', 'soft')) < rms(synthesizeCue('tap', 'move')));
});

test('Tap Soft keeps each Tap waveform and attenuates frequent cues more than major rewards', () => {
  const frequent = new Set(['select', 'move', 'rotate', 'hold', 'soft', 'lock', 'combo']);
  const major = new Set(['quad', 'perfect', 'win']);
  for (const [key] of SOUND_CUES) {
    const tap = synthesizeCue('tap', key);
    const soft = synthesizeCue('tap-soft', key);
    const gain = 10 ** (-(frequent.has(key) ? 8 : major.has(key) ? 4 : 6) / 20);
    assert.equal(soft.length, tap.length, key);
    assert.notEqual(soft[0], 0, key);
    assert.ok(soft.every((value, i) => Math.abs(value - tap[i] * gain) < 1e-7), key);
  }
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
        const source = { ...node(), buffer: null, onended: null, start(...args) { source.args = args; log.started.push(source); } };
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
  player.setPreset('prism');
  assert.equal(player.preset, 'prism');
  log.context.currentTime = 1.05;
  assert.equal(player.play('lock', { side: 'right' }), true);
  assert.equal(log.started.at(-1).buffer.length, synthesizeCue('prism', 'lock').length);
  player.setPreset('tap');
  assert.equal(player.preset, 'tap');
  log.context.currentTime = 1.1;
  assert.equal(player.play('lock', { side: 'right' }), true);
  assert.equal(log.started.at(-1).buffer.length, 8 * 800, 'switching presets replaces cached audio');
  const tapBuffer = log.started.at(-1).buffer;
  player.setPreset('tap-soft');
  assert.equal(player.preset, 'tap-soft');
  log.context.currentTime = 1.2;
  assert.equal(player.play('lock', { side: 'right' }), true);
  assert.notEqual(log.started.at(-1).buffer, tapBuffer, 'Tap Soft replaces the Tap buffer');
  player.setVolume(0);
  log.context.currentTime = 2;
  assert.equal(player.play('lock', { side: 'right' }), false);
  player.setVolume(0.5);
  player.setPreset('');
  assert.equal(player.preset, null);
  assert.equal(log.suspended, 1);
  assert.equal(player.play('confirm'), false);
});

test('Inlay loads once on a gesture and every cue plays its own nonempty slice of the WAV', async () => {
  const { log, createContext } = fakeAudio();
  const wav = readFileSync(new URL('../cc2-gui/inlay-v1.wav', import.meta.url));
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 48000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString('ascii', 36, 40), 'data');
  let loads = 0;
  const player = createSoundPlayer({ createContext, loadRecording: async () => { loads++; return wav; } });
  player.unlock();
  player.setPreset('inlay');
  assert.equal(loads, 0);
  const ready = player.unlock();
  assert.equal(player.play('confirm'), false);
  player.setPreset('');
  player.setPreset('inlay');
  await player.unlock();
  await ready;
  assert.equal(log.started.length, 0);
  let offset = 44;
  for (const key of cueKeys) {
    assert.equal(player.play(key, { side: 'left' }), true, key);
    const source = log.started.at(-1);
    assert.equal(source.buffer, wav);
    const [when, start, duration] = source.args;
    assert.equal(when, 0);
    assert.equal(44 + 2 * Math.round(start * 48000), offset, key);
    const end = offset + 2 * Math.round(duration * 48000);
    assert.ok(wav.subarray(offset, end).some(byte => byte !== 0), key);
    assert.equal(wav.readInt16LE(offset), 0, key);
    assert.equal(wav.readInt16LE(end - 2), 0, key);
    offset = end;
    source.onended();
  }
  assert.equal(offset, wav.length);
  assert.equal(loads, 1);
  assert.equal(log.pans.at(-1).value, -0.35);
});

test('an unavailable Inlay recording stays silent until reselected and leaves other presets usable', async () => {
  const { createContext } = fakeAudio();
  let loads = 0;
  const player = createSoundPlayer({ createContext, loadRecording: async () => {
    if (++loads === 1) throw new Error('offline');
    return {};
  } });
  player.setPreset('inlay');
  await player.unlock();
  await player.unlock();
  assert.equal(loads, 1);
  assert.equal(player.play('hold'), false);
  player.setPreset('tap');
  assert.equal(player.play('move'), true);
  player.setPreset('inlay');
  await player.unlock();
  assert.equal(player.play('hold'), true);
});

test('a browser without audio leaves the player silent', () => {
  const player = createSoundPlayer({ createContext: () => { throw new Error('blocked'); } });
  player.setPreset('pulse');
  player.unlock();
  assert.equal(player.play('confirm'), false);
});

test('SOUND is a masthead preset list, off first and selected, saved with the other preferences', () => {
  const list = markup.match(/<select id="sound-preset"[^>]*>([\s\S]*?)<\/select>/);
  assert.ok(list, 'sound-preset list');
  assert.match(list[1], /<optgroup label="開発候補">/);
  const options = [...list[1].matchAll(/<option value="([^"]*)"( selected)?>([^<]*)<\/option>/g)]
    .map(([, value, selected, text]) => ({ value, selected: selected !== undefined, text }));
  assert.deepEqual(options, [
    { value: '', selected: true, text: 'なし' },
    ...GUI_SOUND_PRESETS.map(({ id, label }) => ({ value: id, selected: false, text: label.replace("（開発候補）", "") })),
  ]);
  assert.match(markup, /<input id="sound-volume" type="range" min="0" max="100" step="5" value="60"/);
  assert.ok(CONTROL_PREFERENCE_IDS.includes('sound-preset'));
  assert.ok(CONTROL_PREFERENCE_IDS.includes('sound-volume'));
  assert.equal(TOGGLE_PREFERENCE_IDS.some((id) => id.startsWith('sound')), false);
  const stored = sanitizePreferences({ controls: { 'sound-preset': 'pulse', 'sound-volume': '35' } }, normalizeBotParameters);
  assert.equal(stored.controls['sound-preset'], 'pulse');
  assert.equal(stored.controls['sound-volume'], '35');
  assert.equal(sanitizePreferences({ controls: { 'sound-preset': 'prism' } }, normalizeBotParameters).controls['sound-preset'], 'prism');
  assert.equal(sanitizePreferences({ controls: { 'sound-preset': 'tap' } }, normalizeBotParameters).controls['sound-preset'], 'tap');
  assert.equal(sanitizePreferences({ controls: { 'sound-preset': 'tap-soft' } }, normalizeBotParameters).controls['sound-preset'], 'tap-soft');
  assert.equal(sanitizePreferences({ controls: { 'sound-preset': 'inlay' } }, normalizeBotParameters).controls['sound-preset'], 'inlay');
  const blank = sanitizePreferences({ controls: { 'sound-preset': '' } }, normalizeBotParameters);
  assert.equal('sound-preset' in blank.controls, false, 'blank is the markup default, not a stored value');
});
