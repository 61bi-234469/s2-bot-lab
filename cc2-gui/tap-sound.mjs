/* Tap: the minimal 2A03 sound candidate. NTSC timers, two pulse channels,
   one triangle and one 15-bit noise register, with updates on 60 Hz frames. */
const CPU_HZ = 1789773;
const DUTY_STEPS = [1, 2, 4];
const NOISE_PERIODS = [4, 8, 16, 32, 64, 96, 128, 160, 202, 254, 380, 508, 762, 1016, 2034, 4068];
const TRIANGLE = Array.from({ length: 32 }, (_, i) => i < 16 ? 15 - i : i - 16);

// Pulse events: start, frames, MIDI pitch, duty index, volume, final volume (optional, default 1).
// Triangle events: start, frames, MIDI pitch. Noise: start, frames, period index,
// short mode, volume, final volume. All timings are 60 Hz frames.
const SCORES = {
  select: { frames: 4, pulse1: [[0, 3, 77, 0, 7]] },
  confirm: { frames: 8, pulse1: [[0, 7, 75, 0, 10]], pulse2: [[0, 5, 82, 1, 4]] },
  back: { frames: 7, pulse1: [[0, 5, 67, 0, 7]] },
  pause: { frames: 9, pulse1: [[0, 2, 73, 0, 7], [2, 5, 68, 0, 7]] },
  count: { frames: 9, pulse1: [[0, 7, 67, 1, 8]] },
  go: { frames: 11, pulse1: [[0, 9, 75, 0, 10]], pulse2: [[0, 7, 82, 1, 4]] },
  move: { frames: 4, pulse1: [[0, 3, 70, 1, 6, 3]] },
  rotate: { frames: 5, pulse1: [[0, 1, 70, 0, 8], [1, 3, 75, 0, 8]] },
  hold: { frames: 9, pulse1: [[0, 2, 65, 1, 7], [2, 5, 69, 1, 7]] },
  soft: { frames: 2, pulse1: [[0, 1, 63, 0, 3]] },
  drop: {
    frames: 11, triangle: [[0, 2, 44], [2, 5, 36]],
    noise: [[0, 3, 8, false, 11], [3, 6, 10, false, 5]],
  },
  lock: { frames: 8, pulse1: [[0, 3, 53, 0, 7]], noise: [[0, 4, 7, false, 5]] },
  single: {
    frames: 14, pulse1: [[0, 12, 75, 0, 11]], noise: [[0, 2, 5, false, 3]],
  },
  double: {
    frames: 20, pulse1: [[0, 18, 77, 0, 12]], pulse2: [[2, 13, 89, 1, 4]],
    noise: [[0, 3, 5, false, 5]],
  },
  triple: {
    frames: 26, pulse1: [[0, 24, 79, 0, 13]], pulse2: [[1, 20, 91, 1, 6]],
    triangle: [[0, 7, 48]], noise: [[0, 4, 5, false, 6]],
  },
  quad: {
    frames: 42,
    pulse1: [[0, 2, 72, 0, 15, 10], [2, 3, 77, 0, 15, 10], [5, 35, 81, 0, 15]],
    pulse2: [[5, 30, 88, 1, 9]], triangle: [[0, 4, 43], [4, 16, 48]],
    noise: [[0, 5, 5, false, 11], [5, 5, 7, false, 6]],
  },
  spin: {
    frames: 19,
    pulse1: [[0, 1, 74, 0, 10], [1, 1, 78, 0, 10], [2, 2, 82, 0, 10], [4, 13, 86, 0, 12]],
    pulse2: [[4, 10, 93, 1, 5]], noise: [[0, 4, 4, true, 5]],
  },
  perfect: {
    frames: 39, pulse1: [[0, 36, 84, 0, 15]], pulse2: [[0, 33, 91, 1, 10]],
    triangle: [[0, 18, 60]], noise: [[0, 6, 5, false, 10]],
  },
  combo: { frames: 7, pulse1: [[0, 6, 79, 1, 10]] },
  b2b: { frames: 13, pulse1: [[0, 3, 73, 0, 11], [5, 6, 73, 0, 9]], pulse2: [[5, 5, 85, 1, 4]] },
  attack: {
    frames: 12, pulse1: [[0, 2, 76, 0, 11], [2, 2, 70, 0, 11], [4, 6, 64, 0, 11]],
    noise: [[0, 6, 7, false, 7]],
  },
  garbage: { frames: 14, triangle: [[0, 7, 36]], noise: [[0, 4, 11, false, 10], [4, 8, 9, false, 4]] },
  win: {
    frames: 34, pulse1: [[0, 31, 79, 0, 13]], pulse2: [[0, 28, 72, 1, 8]],
    triangle: [[0, 16, 48]], noise: [[0, 4, 5, false, 6]],
  },
  lose: {
    frames: 54,
    pulse1: [[0, 4, 64, 0, 11, 2], [4, 4, 62, 0, 11, 2], [8, 6, 60, 0, 11, 2],
      [14, 10, 57, 0, 11, 2], [24, 26, 53, 0, 11, 2]],
    triangle: [[14, 10, 47]], noise: [[0, 4, 10, false, 4]],
  },
  draw: { frames: 22, pulse1: [[0, 8, 67, 0, 8], [10, 10, 67, 0, 6]] },
};

const PULSE_DAC = Array.from({ length: 31 }, (_, v) => v ? 95.88 / (8128 / v + 100) : 0);
const TND_DAC = Array.from({ length: 16 }, (_, t) =>
  Array.from({ length: 16 }, (_, n) => t || n ? 159.79 / (1 / (t / 8227 + n / 12241) + 100) : 0));

function timer(note, triangle = false) {
  const hz = 440 * 2 ** ((note - 69) / 12);
  return Math.round(CPU_HZ / ((triangle ? 32 : 16) * hz)) - 1;
}

// The preview's integer envelope uses round-half-to-even.
function volumeAt(i, length, first, last) {
  const value = first + (last - first) * i / Math.max(1, length - 1);
  const floor = Math.floor(value);
  return value - floor === 0.5 ? floor + (floor % 2) : Math.round(value);
}

function registers(score) {
  const frames = Array.from({ length: score.frames }, () => [null, null, null, null]);
  for (const [channel, events] of [score.pulse1 ?? [], score.pulse2 ?? []].entries()) {
    for (const [start, length, note, duty, volume, end = 1] of events) {
      for (let i = 0; i < length; i++) {
        frames[start + i][channel] = { timer: timer(note), duty, volume: volumeAt(i, length, volume, end) };
      }
    }
  }
  for (const [start, length, note] of score.triangle ?? []) {
    for (let i = 0; i < length; i++) frames[start + i][2] = timer(note, true);
  }
  for (const [start, length, period, short, volume, end = 1] of score.noise ?? []) {
    for (let i = 0; i < length; i++) {
      frames[start + i][3] = { period, short, volume: volumeAt(i, length, volume, end) };
    }
  }
  return frames;
}

// Centre the nonlinear DAC on the fixed expected output for each register
// state. There is no sample-dependent filter or post-processing envelope.
function dacReference(a, b, triangle, noise) {
  const pulseStates = (reg) => reg === null ? [[0, 1]] :
    [[0, 1 - DUTY_STEPS[reg.duty] / 8], [reg.volume, DUTY_STEPS[reg.duty] / 8]];
  let pulse = 0;
  for (const [x, px] of pulseStates(a)) {
    for (const [y, py] of pulseStates(b)) pulse += PULSE_DAC[x + y] * px * py;
  }
  const rows = triangle === null ? 1 : 16;
  const n = noise?.volume ?? 0;
  let tnd = 0;
  for (let t = 0; t < rows; t++) tnd += (TND_DAC[t][0] + TND_DAC[t][n]) / 2;
  return pulse + tnd / rows;
}

export function synthesizeTapCue(key, rate, peak) {
  const score = SCORES[key];
  const frames = registers(score);
  const out = new Float64Array(Math.round(score.frames * rate / 60));
  const phase = [0, 0, 0];
  const ticks = [0, 0, 0, 0];
  let lfsr = 1;
  let max = 0;

  function advance(channel, period) {
    const divisor = rate * period;
    ticks[channel] += CPU_HZ;
    const steps = Math.floor(ticks[channel] / divisor);
    ticks[channel] %= divisor;
    return steps;
  }

  for (let frame = 0; frame < frames.length; frame++) {
    const [a, b, triangle, noise] = frames[frame];
    if (a === null && b === null && triangle === null && noise === null) continue;
    const reference = dacReference(a, b, triangle, noise);
    const pulses = [a, b];
    const periods = pulses.map((reg) => reg === null ? 0 : 2 * (reg.timer + 1));
    const end = Math.round((frame + 1) * rate / 60);
    for (let i = Math.round(frame * rate / 60); i < end; i++) {
      let p = 0;
      for (let channel = 0; channel < 2; channel++) {
        const reg = pulses[channel];
        if (reg === null) continue;
        if (phase[channel] < DUTY_STEPS[reg.duty]) p += reg.volume;
        phase[channel] = (phase[channel] + advance(channel, periods[channel])) % 8;
      }
      let t = 0;
      if (triangle !== null) {
        t = TRIANGLE[phase[2]];
        phase[2] = (phase[2] + advance(2, triangle + 1)) % 32;
      }
      let n = 0;
      if (noise !== null) {
        n = lfsr & 1 ? 0 : noise.volume;
        const steps = advance(3, NOISE_PERIODS[noise.period]);
        for (let step = 0; step < steps; step++) {
          const feedback = (lfsr ^ (lfsr >> (noise.short ? 6 : 1))) & 1;
          lfsr = (lfsr >> 1) | (feedback << 14);
        }
      }
      out[i] = PULSE_DAC[p] + TND_DAC[t][n] - reference;
      max = Math.max(max, Math.abs(out[i]));
    }
  }
  return Float32Array.from(out, (value) => peak * value / max);
}
