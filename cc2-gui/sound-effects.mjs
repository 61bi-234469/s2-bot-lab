/* GUI sound effects: the SOUND preset list in the masthead, blank (no sound)
   by default.

   Inlay uses a single recording loaded on demand. The other presets use
   the same synthesis as scripts/gui-sound-sketches.mjs.

   The module has no browser dependency until a player is created: the cue
   synthesis and the match-view comparison run in Node tests as they are. */

import { synthesizeTapCue } from "./tap-sound.mjs";

export const SOUND_SAMPLE_RATE = 48000;
// The presets the SOUND list offers after its blank entry, in list order.
export const GUI_SOUND_PRESETS = Object.freeze([
  Object.freeze({ id: "pulse", label: "Pulse（開発候補）" }),
  Object.freeze({ id: "prism", label: "Prism（開発候補）" }),
  Object.freeze({ id: "tap", label: "Tap（開発候補）" }),
  Object.freeze({ id: "tap-soft", label: "Tap Soft（開発候補）" }),
  Object.freeze({ id: "inlay", label: "Inlay（開発候補）" }),
]);

// Start and duration in milliseconds in inlay-v1.wav. decodeAudioData
// resamples to the device rate, so use seconds for playback, not frame indices.
const INLAY_CUES = {
  select: [0, 73], confirm: [73, 139], back: [212, 226], pause: [438, 257],
  count: [695, 343], go: [1038, 425],
  move: [1463, 48], rotate: [1511, 66], hold: [1577, 164], soft: [1741, 80],
  drop: [1821, 239], lock: [2060, 117],
  single: [2177, 163], double: [2340, 245], triple: [2585, 528], quad: [3113, 555],
  spin: [3668, 360], perfect: [4028, 780],
  combo: [4808, 365], b2b: [5173, 302], attack: [5475, 193], garbage: [5668, 371],
  win: [6039, 1357], lose: [7396, 1007], draw: [8403, 614],
};

async function loadInlay(context) {
  const response = await fetch(new URL("./inlay-v1.wav", import.meta.url));
  if (!response.ok) throw new Error("Could not load Inlay");
  return context.decodeAudioData(await response.arrayBuffer());
}

// Id, name, description, accent colour of the comparison page. The order is
// the synthesis style index.
export const SOUND_SETS = Object.freeze([
  Object.freeze(["felt", "Felt", "木の打音と丸い低音。連続操作を控えめに。", "#ffbe83"]),
  Object.freeze(["pulse", "Pulse", "短い矩形波と素早い音程変化。入力の輪郭を強調。", "#72edcc"]),
  Object.freeze(["prism", "Prism", "ガラスの響きと広がる和音。消去の余韻を長めに。", "#beaaff"]),
  Object.freeze(["tap", "Tap", "軽い電子クリック。短い2A03の効果音。", "#a5dcff"]),
  Object.freeze(["tap-soft", "Tap Soft", "Tapの音色で操作音をさらに小さく。", "#b6c6d2"]),
]);

// Key, UI label, relative peak, note length and spacing (ms), MIDI notes.
// Negative note numbers sweep down for an impact.
export const SOUND_CUES = Object.freeze([
  ["select", "選択", .14, 48, 0, 76],
  ["confirm", "決定", .27, 95, 54, 72, 79],
  ["back", "戻る", .21, 85, 44, 74, 67],
  ["pause", "一時停止", .23, 105, 72, 69, 69],
  ["count", "3 · 2 · 1", .25, 104, 0, 67],
  ["go", "GO", .38, 182, 32, 72, 79, 84],
  ["move", "左右移動", .085, 31, 0, 60],
  ["rotate", "回転", .14, 55, 18, 67, 72],
  ["hold", "ホールド", .20, 84, 34, 79, 64],
  ["soft", "ソフトドロップ", .075, 36, 0, -55],
  ["drop", "ハードドロップ", .36, 124, 8, -48, -35],
  ["lock", "固定", .16, 65, 0, -57, 52],
  ["single", "シングル", .26, 134, 26, 72, 76],
  ["double", "ダブル", .30, 146, 35, 72, 76, 79],
  ["triple", "トリプル", .33, 157, 42, 72, 76, 79, 83],
  ["quad", "4ライン", .40, 203, 48, 60, 67, 76, 79, 84],
  ["spin", "スピン消去", .36, 165, 36, 83, 79, 74, 79, 86],
  ["perfect", "全消し", .42, 310, 56, 60, 67, 72, 76, 79, 84, 91],
  ["combo", "コンボ", .21, 106, 26, 79, 81, 84],
  ["b2b", "B2B", .24, 142, 65, 74, 86],
  ["attack", "攻撃送出", .29, 101, 22, 48, 60, 67, 79],
  ["garbage", "せり上がり", .31, 160, 38, -44, -46, -49],
  ["win", "勝利", .39, 346, 106, 60, 64, 67, 72, 79],
  ["lose", "敗北", .32, 340, 119, 64, 63, 59, 52],
  ["draw", "引き分け", .29, 240, 120, 62, 69, 62],
].map((cue) => Object.freeze(cue)));

const CUES_BY_KEY = new Map(SOUND_CUES.map((cue) => [cue[0], cue]));

// Tap Soft's attenuation in dB at the same SOUND volume. Repeated operation
// cues get more reduction, and the largest rewards retain a little more impact.
const TAP_SOFT_ATTENUATION = Object.freeze({
  select: 8, move: 8, rotate: 8, hold: 8, soft: 8, lock: 8, combo: 8,
  quad: 4, perfect: 4, win: 4,
});

/* The 1P keys the GUI sends while TTRM INPUT runs the piece on the server. The
   page cannot tell there whether a press moved the piece, so it sounds the press. */
export const INPUT_ACTION_SOUND_CUES = Object.freeze({
  MoveLeft: "move",
  MoveRight: "move",
  SoftDrop: "soft",
  HardDrop: "drop",
  RotateLeft: "rotate",
  RotateRight: "rotate",
  Rotate180: "rotate",
  Hold: "hold",
});

/* One cue of one set as mono samples within its preset's peak. Deterministic: the same
   set, cue and rate always give the same samples. */
export function synthesizeCue(setId, cueKey, rate = SOUND_SAMPLE_RATE) {
  const style = SOUND_SETS.findIndex(([id]) => id === setId);
  if (style < 0) throw new Error(`unknown sound set ${setId}`);
  const cue = CUES_BY_KEY.get(cueKey);
  if (cue === undefined) throw new Error(`unknown sound cue ${cueKey}`);
  const [, , peak, length, gap, ...notes] = cue;
  if (setId === "tap" || setId === "tap-soft") {
    const attenuation = setId === "tap-soft" ? TAP_SOFT_ATTENUATION[cueKey] ?? 6 : 0;
    return synthesizeTapCue(cueKey, rate, peak * 10 ** (-attenuation / 20));
  }
  const samples = (ms) => Math.round(rate * ms / 1000);
  const duration = length * [1, .82, 1.55][style];
  const n = samples(duration);
  const out = new Float32Array(n + samples(gap * (notes.length - 1)));
  let seed = 741;
  notes.forEach((note, j) => {
    const f = 440 * 2 ** ((Math.abs(note) - 69 + [-5, 0, 0][style]) / 12);
    const offset = samples(j * gap);
    let noise = 0;
    for (let i = 0; i < n; i++) {
      const t = i / rate;
      const u = i / (n - 1);
      const transient = Math.exp(-t * 160);
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      noise = .65 * noise + .35 * (seed / 2147483648 - 1);
      const sweep = note < 0 ? .026 * (1 - Math.exp(-85 * t)) : 0;
      const p = 2 * Math.PI * f * (t + sweep);
      const s = Math.sin(p);
      let wave;
      if (style === 0) {
        wave = s + .52 * Math.sin(2.72 * p) * Math.exp(-10 * u) + 1.6 * noise * transient;
      } else if (style === 1) {
        const q = p + .0016 * f * (1 - transient);
        wave = Math.sin(q) + .32 * Math.sin(3 * q) + .16 * Math.sin(5 * q) + .22 * Math.sin(q / 2);
      } else {
        wave = .7 * s + .35 * Math.sin(1.006 * p) + .42 * Math.sin(2.01 * p) * Math.exp(-3 * u)
          + .21 * Math.sin(4.17 * p) * Math.exp(-7 * u);
      }
      if (note < 0) wave += noise * 1.2 * Math.exp(-12 * u);
      out[offset + i] += wave * Math.min(1, t * 800) * (1 - u) ** 2 * Math.exp(-1.7 * u);
    }
  });
  const max = out.reduce((a, b) => Math.max(a, Math.abs(b)), 0);
  if (!(max > 0)) throw new Error(`silent sound cue ${cueKey}`);
  return out.map((x) => peak * x / max);
}

/* The cues one match view adds to the one painted before it, per side.

   A lock is a rise in that side's piece count: its clear (perfect clear, spin,
   then lines) plus at most one follow-up, B2B before combo before attack. A
   lock without a clear is the quiet lock cue, except on the 1P side, whose
   hard-drop key already sounded. Rows rising into a board sound on their own.
   A side whose count went down, or whose bot changed, started a new round and
   gets nothing. Only the last lock of a view that carries several is heard. */
export function matchSoundCues(previous, view) {
  const cues = [];
  if (previous == null || view == null) return cues;
  if ((previous.sessionId ?? null) !== (view.sessionId ?? null)) return cues;
  for (const bot of view.bots ?? []) {
    const before = previous.bots?.find((candidate) => candidate.id === bot.id);
    if (before === undefined || before.type !== bot.type) continue;
    const turns = bot.stats?.turns;
    const previousTurns = before.stats?.turns;
    if (!Number.isSafeInteger(turns) || !Number.isSafeInteger(previousTurns) || turns < previousTurns) continue;
    const side = bot.id;
    if (turns > previousTurns) {
      const clear = bot.lastClear ?? null;
      const lines = clear?.lines ?? 0;
      let followUp = null;
      if (lines > 0) {
        cues.push({ key: clearCue(clear), side });
        if (bot.b2b > 1 && bot.b2b > before.b2b) followUp = "b2b";
        else if (bot.combo > 1 && bot.combo > before.combo) followUp = "combo";
      } else if (bot.type !== "human") {
        cues.push({ key: "lock", side });
      }
      if (followUp === null && statOf(bot, "garbageSent") > statOf(before, "garbageSent")) followUp = "attack";
      if (followUp !== null) cues.push({ key: followUp, side });
    }
    if (statOf(bot, "garbageReceived") > statOf(before, "garbageReceived")) cues.push({ key: "garbage", side });
  }
  return cues;
}

function clearCue(clear) {
  if (clear.perfectClear) return "perfect";
  if (clear.spin !== undefined && clear.spin !== null && clear.spin !== "none") return "spin";
  return ["single", "double", "triple"][clear.lines - 1] ?? "quad";
}

function statOf(bot, key) {
  const value = bot.stats?.[key];
  return Number.isFinite(value) ? value : 0;
}

// The same cue on the same side within this many seconds plays once, and no
// more than this many cues sound at a time: two fast bots would otherwise stack
// dozens of locks into noise.
const CUE_REPEAT_GAP_S = 0.035;
const MAX_VOICES = 10;
const SIDE_PAN = Object.freeze({ left: -0.35, right: 0.35 });

/* The page's player. Browsers start audio only from a user gesture, so the
   AudioContext is made by `unlock()`, which the page calls from its pointer and
   key handlers and from the SOUND list, and only while a preset is chosen. A browser
   that has no AudioContext, or refuses one, leaves the GUI silent and otherwise
   unchanged. A cue that arrives while the context is missing or not running is
   dropped rather than queued for a later burst. */
export function createSoundPlayer({ createContext = defaultAudioContext, loadRecording = loadInlay } = {}) {
  let context = null;
  let master = null;
  let failed = false;
  let preset = null;
  let volume = 0.6;
  let voices = 0;
  let recording = null;
  let loading = null;
  let loadFailed = false;
  const buffers = new Map();
  const lastPlayed = new Map();

  function ensureContext() {
    if (context !== null || failed) return context;
    try {
      context = createContext();
    } catch {
      context = null;
    }
    if (context === null) {
      failed = true;
      return null;
    }
    master = context.createGain();
    master.gain.value = volume;
    master.connect(context.destination);
    return context;
  }

  function bufferFor(key) {
    let buffer = buffers.get(key);
    if (buffer === undefined) {
      const samples = synthesizeCue(preset, key, SOUND_SAMPLE_RATE);
      buffer = context.createBuffer(1, samples.length, SOUND_SAMPLE_RATE);
      buffer.copyToChannel(samples, 0);
      buffers.set(key, buffer);
    }
    return buffer;
  }

  return {
    get preset() { return preset; },
    /* A GUI preset id, or anything else (the blank entry) for no sound. */
    setPreset(next) {
      const chosen = GUI_SOUND_PRESETS.some(({ id }) => id === next) ? next : null;
      if (chosen !== preset) {
        buffers.clear();
        loadFailed = false;
      }
      preset = chosen;
      if (preset === null && context?.state === "running") context.suspend?.()?.catch?.(() => {});
    },
    setVolume(next) {
      volume = Number.isFinite(next) ? Math.min(1, Math.max(0, next)) : volume;
      if (master !== null) master.gain.value = volume;
    },
    unlock() {
      if (preset === null) return;
      const audio = ensureContext();
      if (audio === null) return;
      const resumed = audio.state === "suspended" ? audio.resume?.()?.catch?.(() => {}) : undefined;
      if (preset !== "inlay" || recording || loadFailed) return resumed;
      // A failed load stays silent until the user selects the preset again.
      loading ??= loadRecording(audio).then((buffer) => {
        recording = buffer;
      }).catch(() => {
        loadFailed = true;
        loading = null;
      });
      return resumed ? Promise.all([resumed, loading]) : loading;
    },
    play(key, { side = null } = {}) {
      if (preset === null || volume === 0 || !CUES_BY_KEY.has(key)) return false;
      if (preset === "inlay" && !recording) return false;
      const audio = context;
      if (audio === null || audio.state !== "running") return false;
      const now = audio.currentTime;
      const repeatKey = `${key}:${side ?? ""}`;
      if (now - (lastPlayed.get(repeatKey) ?? -Infinity) < CUE_REPEAT_GAP_S) return false;
      if (voices >= MAX_VOICES) return false;
      lastPlayed.set(repeatKey, now);
      const source = audio.createBufferSource();
      source.buffer = preset === "inlay" ? recording : bufferFor(key);
      let output = source;
      const pan = SIDE_PAN[side];
      if (pan !== undefined && typeof audio.createStereoPanner === "function") {
        const panner = audio.createStereoPanner();
        panner.pan.value = pan;
        source.connect(panner);
        output = panner;
      }
      output.connect(master);
      voices += 1;
      source.onended = () => {
        voices -= 1;
        output.disconnect();
        if (output !== source) source.disconnect();
      };
      if (preset === "inlay") {
        const [start, duration] = INLAY_CUES[key];
        source.start(0, start / 1000, duration / 1000);
      } else {
        source.start();
      }
      return true;
    },
  };
}

function defaultAudioContext() {
  const AudioContextClass = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  return typeof AudioContextClass === "function" ? new AudioContextClass() : null;
}
