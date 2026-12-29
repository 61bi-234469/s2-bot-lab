// The network in onnxruntime-web: a row of the search is 224 bytes (WIDE_BYTES in bot/s2-nn-selfplay/src/view.rs), decoded here
// into the five inputs of the graph with the scales the network was trained on.
export const ROW = 224, POLICY = 5760;
const OWN = 140, SHOWN = 7;
const SCALE = [1 / 16, 1 / 8, 1 / 100, 1, 1 / 8, 1 / 8, 1 / 16, ...Array(8).fill(1 / 8)];

/** The five inputs of the graph for `count` rows of `bytes` (taken again from the first row when they run out). */
export function features(ort, bytes, rows, count) {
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
  return { bits: new ort.Tensor("float32", bits, [count, 10, 48]), pieces: new ort.Tensor("int64", pieces, [count, 16]), scalars: new ort.Tensor("float32", scalars, [count, 16]),
    seen_bits: new ort.Tensor("float32", seenBits, [count, 10, 48]), seen_rest: new ort.Tensor("float32", seenRest, [count, 61]) };
}

/** The network of an open session in the shape the search asks for (`search` in nn-search-bridge.mjs). */
export function networkOf(ort, session) {
  return async (rows, count) => {
    const started = performance.now(), feeds = features(ort, rows, count, count), ready = performance.now();
    const out = await session.run(feeds), value = await out.value.getData(), policy = await out.policy.getData();
    return { value, policy, spent: { glue: ready - started, network: performance.now() - ready } };
  };
}
