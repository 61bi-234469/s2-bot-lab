// The network in onnxruntime-web: a row of the search is 224 bytes (WIDE_BYTES in bot/s2-nn-selfplay/src/view.rs), decoded here
// into the five inputs of the graph with the scales the network was trained on.
export const ROW = 224, POLICY = 5760;
const OWN = 140, SHOWN = 7;
const SCALE = [1 / 16, 1 / 8, 1 / 100, 1, 1 / 8, 1 / 8, 1 / 16, ...Array(8).fill(1 / 8)];
/** The inputs of the graph: the type of each and the shape of one row. */
const INPUTS = { bits: ["float32", [10, 48]], pieces: ["int64", [16]], scalars: ["float32", [16]], seen_bits: ["float32", [10, 48]], seen_rest: ["float32", [61]] };

/** The numbers of the five inputs for `count` rows of `bytes` (taken again from the first row when they run out). */
function numbersOf(bytes, rows, count) {
  const bits = new Float32Array(count * 480), pieces = new BigInt64Array(count * 16), scalars = new Float32Array(count * 16), seenBits = new Float32Array(count * 480), seenRest = new Float32Array(count * 61);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < count; i += 1) {
    const at = (i % rows) * ROW, wide = at + OWN;
    for (let j = 0; j < 60; j += 1) for (let b = 0; b < 8; b += 1) {
      bits[i * 480 + j * 8 + b] = bytes[at + j] >> b & 1;
      seenBits[i * 480 + j * 8 + b] = bytes[wide + j] >> b & 1;
    }
    for (let j = 0; j < 16; j += 1) pieces[i * 16 + j] = BigInt(bytes[at + 60 + j]);
    for (let j = 0; j < 15; j += 1) scalars[i * 16 + j] = view.getFloat32(at + 80 + j * 4, true) * SCALE[j];
    scalars[i * 16 + 15] = bytes[at + 76];
    for (let j = 0; j < SHOWN; j += 1) if (bytes[wide + 60 + j] < 8) seenRest[i * 61 + j * 8 + bytes[wide + 60 + j]] = 1;
    for (let j = 0; j < 4; j += 1) seenRest[i * 61 + 56 + j] = view.getFloat32(wide + 68 + j * 4, true) / 8;
    seenRest[i * 61 + 60] = view.getFloat32(at + 104, true) / 16;
  }
  return { bits, pieces, scalars, seen_bits: seenBits, seen_rest: seenRest };
}

/** The five inputs of the graph for `count` rows of `bytes` (taken again from the first row when they run out). */
export function features(ort, bytes, rows, count) {
  const numbers = numbersOf(bytes, rows, count);
  return Object.fromEntries(Object.entries(INPUTS).map(([name, [type, shape]]) => [name, new ort.Tensor(type, numbers[name], [count, ...shape])]));
}

/** The network of an open session in the shape the search asks for (`search` in nn-search-bridge.mjs). */
export function networkOf(ort, session) {
  return async (rows, count) => {
    const started = performance.now(), feeds = features(ort, rows, count, count), ready = performance.now();
    const out = await session.run(feeds), value = await out.value.getData(), policy = await out.policy.getData();
    return { value, policy, spent: { glue: ready - started, network: performance.now() - ready } };
  };
}

/**
 * The network of a WebGPU session whose inputs and outputs stay on the GPU, in the same shape: `{ network, close() }`. The
 * session is one of exactly `fixed` rows, opened with `enableGraphCapture` or with `preferredOutputLocation: "gpu-buffer"`.
 * A call with fewer rows is filled up with its first ones and their answers are dropped; one with more is refused.
 *
 * The inputs are written into buffers that are kept. The outputs are the runtime's own buffers (a session that captures its
 * graph takes no others): both are copied into one buffer, which is read with one mapping, because reading them one after
 * another costs more than the rest of the call. The policy may have any shape with 5,760 numbers a row in the order of POLICY.
 */
export async function gpuNetworkOf(ort, session, fixed) {
  const device = await ort.env.webgpu.device, padded = (bytes) => Math.ceil(bytes / 16) * 16;
  const inputs = Object.entries(INPUTS).map(([name, [dataType, shape]]) => {
    const dims = [fixed, ...shape], bytes = dims.reduce((a, b) => a * b, dataType === "int64" ? 8 : 4);
    const buffer = device.createBuffer({ size: padded(bytes), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    return { name, buffer, tensor: ort.Tensor.fromGpuBuffer(buffer, { dataType, dims }) };
  });
  const feeds = Object.fromEntries(inputs.map(({ name, tensor }) => [name, tensor]));
  const valueBytes = fixed * 4, policyBytes = fixed * POLICY * 4, policyAt = padded(valueBytes);
  const read = device.createBuffer({ size: policyAt + padded(policyBytes), usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  async function network(rows, count) {
    if (count > fixed) throw new Error(`${count} rows for a network of ${fixed}`);
    const started = performance.now(), numbers = numbersOf(rows, count, fixed);
    for (const { name, buffer } of inputs) device.queue.writeBuffer(buffer, 0, numbers[name].buffer, numbers[name].byteOffset, numbers[name].byteLength);
    const ready = performance.now(), out = await session.run(feeds);
    try {
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(out.value.gpuBuffer, 0, read, 0, valueBytes);
      encoder.copyBufferToBuffer(out.policy.gpuBuffer, 0, read, policyAt, policyBytes);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const all = new Float32Array(read.getMappedRange().slice(0));
      read.unmap();
      return { value: all.subarray(0, count), policy: all.subarray(policyAt / 4, policyAt / 4 + count * POLICY), spent: { glue: ready - started, network: performance.now() - ready } };
    } finally { out.value.dispose(); out.policy.dispose(); }
  }
  return { network, close() { for (const { buffer } of inputs) buffer.destroy(); read.destroy(); } };
}

/** `count` rows with every field in its range, the same for the same `seed`: what two ways of computing the network are compared on. */
export function madeUpRows(count, seed) {
  const bytes = new Uint8Array(count * ROW), view = new DataView(bytes.buffer);
  let state = seed >>> 0;
  const below = (n) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return Math.floor(state / 2 ** 32 * n); };
  for (let i = 0; i < count; i += 1) {
    const at = i * ROW, wide = at + OWN;
    for (const board of [at, wide]) for (let j = 0; j < 60; j += 1) bytes[board + j] = below(4) === 0 ? 0 : below(256);
    for (let j = 0; j < 16; j += 1) bytes[at + 60 + j] = below(8);
    bytes[at + 76] = 1;
    for (let j = 0; j < 15; j += 1) view.setFloat32(at + 80 + j * 4, j === 3 ? 1 + below(100) / 100 : below(j === 2 ? 300 : 12), true);
    for (let j = 0; j < SHOWN; j += 1) bytes[wide + 60 + j] = below(8);
    for (let j = 0; j < 4; j += 1) view.setFloat32(wide + 68 + j * 4, below(j < 2 ? 10 : 3), true);
  }
  return bytes;
}

/**
 * `many` when a call of that many rows takes this device at most twice as long as one of `few`, and otherwise `few`. A GPU that
 * spends most of a call on other things than the rows computes more of them in about the same time; on one that does not, a search
 * would look at no more positions in that time, and choose more of them without the answers before. Each is called once before,
 * because a backend prepares itself at the first call of a number of rows, and the shortest of `times` calls in turn counts:
 * something else on the GPU only makes a call longer. A device that cannot compute `many` at all gets `few` as well, as long as
 * it still computes those; this throws when it does not.
 */
export async function rowsOf(network, { few, many, times = 5, now = () => performance.now() }) {
  const shortest = new Map([[few, Infinity], [many, Infinity]]);
  for (let time = 0; time <= times; time += 1) for (const rows of shortest.keys()) {
    const bytes = madeUpRows(rows, 20270101 + time), from = now();
    try { await network(bytes, rows); } catch (error) {
      if (rows !== many) throw error;
      await network(madeUpRows(few, 20270101), few);
      return few;
    }
    if (time > 0) shortest.set(rows, Math.min(shortest.get(rows), now() - from));
  }
  return shortest.get(many) <= 2 * shortest.get(few) ? many : few;
}

/** The numbers of rows the networks are compared on, one call after another: a session that captures its graph records the first
 *  call and plays it again from the second, and a call may have fewer rows than the network, which takes `most`. */
const compared = (most) => [most, most, most, 3, 1, most];
/**
 * The first of `ways` that computes the network as `reference` does, or null. A way is `{ name, open() }`, and `open` gives
 * `{ network, close() }`. A way that cannot be opened, fails, or answers a number that is not finite or further than `tolerance`
 * from the reference's is closed and left: `refused(name, reason)` is told. A session can return wrong numbers without
 * failing, so each way is compared with the reference before it is used.
 *
 * A way that failed may have stopped the runtime the reference shares with it. So after each one that is left the reference
 * answers its first call again, and this throws when it no longer can or answers differently: the caller then has no network
 * on this backend.
 */
export async function agreeing(ways, reference, { most = 8, tolerance = 1e-3, refused = () => {} } = {}) {
  const wanted = [];
  for (const [call, rows] of compared(most).entries()) {
    const count = Math.min(rows, most), bytes = madeUpRows(count, 20261230 + call), { value, policy } = await reference(bytes, count);
    wanted.push({ bytes, count, value: Float32Array.from(value), policy: Float32Array.from(policy) });
  }
  const gap = (got, want) => {
    if (got.length !== want.length) return Infinity;
    let worst = 0;
    for (let i = 0; i < want.length; i += 1) { const d = Math.abs(got[i] - want[i]); if (!Number.isFinite(d)) return Infinity; if (d > worst) worst = d; }
    return worst;
  };
  const off = (got, { value, policy }) => { const gaps = { value: gap(got.value, value), policy: gap(got.policy, policy) }; return gaps.value <= tolerance && gaps.policy <= tolerance ? null : `off by ${gaps.value} (value) and ${gaps.policy} (policy)`; };
  for (const { name, open } of ways) {
    let opened = null;
    try {
      opened = await open();
      for (const [call, want] of wanted.entries()) {
        const wrong = off(await opened.network(want.bytes, want.count), want);
        if (wrong !== null) throw new Error(`call ${call + 1} of ${want.count} rows is ${wrong}`);
      }
      return { name, network: opened.network };
    } catch (error) {
      refused(name, String(error?.message ?? error));
      try { await opened?.close(); } catch { /* It is left either way. */ }
    }
    const after = await reference(wanted[0].bytes, wanted[0].count).then((got) => off(got, wanted[0]), (error) => String(error?.message ?? error));
    if (after !== null) throw new Error(`the network no longer answers as before ${name} failed: ${after}`);
  }
  return null;
}
