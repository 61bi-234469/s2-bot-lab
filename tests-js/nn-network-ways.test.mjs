// The ways of computing the network bot's network on WebGPU (src-js/nn-network-rows.mjs): the one that keeps inputs and outputs on
// the GPU, with a stand-in for the GPU, and the rule that another way is used only once it answers as the plain one does.
import assert from "node:assert/strict";
import test from "node:test";

import { POLICY, ROW, agreeing, features, gpuNetworkOf, madeUpRows, rowsOf } from "../src-js/nn-network-rows.mjs";

const ort = { Tensor: class { constructor(type, data, dims) { Object.assign(this, { type, data, dims }); } static fromGpuBuffer(gpuBuffer, { dataType, dims }) { return { gpuBuffer, dataType, dims }; } } };
/** A network in the plain shape whose answers depend on every row: the value is the sum of the row's bytes, the policy that sum plus the place. */
const plain = async (rows, count) => {
  const value = new Float32Array(count), policy = new Float32Array(count * POLICY);
  for (let i = 0; i < count; i += 1) {
    value[i] = rows.subarray(i * ROW, (i + 1) * ROW).reduce((a, b) => a + b, 0) / 1000;
    for (let k = 0; k < POLICY; k += 1) policy[i * POLICY + k] = value[i] + k / POLICY;
  }
  return { value, policy };
};

test("made-up rows are the same for a seed and keep every field in the range the network was trained on", () => {
  const rows = madeUpRows(8, 7), again = madeUpRows(8, 7), other = madeUpRows(8, 8);
  assert.equal(rows.length, 8 * ROW);
  assert.deepEqual(rows, again);
  assert.notDeepEqual(rows, other);
  const made = features(ort, rows, 8, 8);
  assert.deepEqual(Object.fromEntries(Object.entries(made).map(([name, { dims }]) => [name, dims])), { bits: [8, 10, 48], pieces: [8, 16], scalars: [8, 16], seen_bits: [8, 10, 48], seen_rest: [8, 61] });
  assert.equal(made.pieces.data.every((piece) => piece >= 0n && piece < 8n), true);
  for (const name of ["scalars", "seen_rest"]) assert.equal(made[name].data.every((number) => Number.isFinite(number) && Math.abs(number) <= 3), true, name);
  // Not a degenerate input: the rows differ from one another.
  assert.notDeepEqual(rows.subarray(0, ROW), rows.subarray(ROW, 2 * ROW));
});

test("another way is used only when every one of its calls answers as the plain way does", async () => {
  const closed = [], refused = [], calls = [];
  const way = (name, network) => ({ name, open: async () => ({ network: async (rows, count) => { calls.push([name, count]); return network(rows, count); }, close: async () => { closed.push(name); } }) });
  // What a session that captures its graph did with a policy that ends in a Reshape: the value right, the policy another one.
  const wrongPolicy = async (rows, count) => { const { value, policy } = await plain(rows, count); return { value, policy: policy.map((x) => x + 6.5) }; };
  // What playing the first call again without the new inputs would give.
  const staleAfterFirst = (() => { let first = null; return async (rows, count) => { first ??= await plain(rows, count); return { value: first.value.slice(0, count), policy: first.policy.slice(0, count * POLICY) }; }; })();
  const notFinite = async (rows, count) => { const { value, policy } = await plain(rows, count); policy[17] = NaN; return { value, policy }; };
  const short = async (rows, count) => { const { value, policy } = await plain(rows, count); return { value, policy: policy.subarray(0, policy.length - 1) }; };
  const rounded = async (rows, count) => { const { value, policy } = await plain(rows, count); return { value: value.map((x) => x + 3.6e-7), policy: policy.map((x) => x - 4.8e-6) }; };
  const unopened = { name: "unopened", open: async () => { throw new Error("no such option"); } };

  const found = await agreeing([unopened, way("wrong", wrongPolicy), way("stale", staleAfterFirst), way("nan", notFinite), way("short", short), way("rounded", rounded), way("never", plain)], plain, { refused: (name, reason) => refused.push([name, reason]) });
  assert.equal(found.name, "rounded");
  assert.deepEqual(closed, ["wrong", "stale", "nan", "short"]);
  assert.deepEqual(refused.map(([name]) => name), ["unopened", "wrong", "stale", "nan", "short"]);
  assert.match(refused[0][1], /no such option/u);
  assert.match(refused[1][1], /call 1 of 8 rows is off by 0 \(value\) and 6\.\d+ \(policy\)/u);
  assert.match(refused[2][1], /call 2 of 8 rows/u);
  // A call with fewer rows than the network takes is among those compared, and the way found was asked every one.
  assert.deepEqual(calls.filter(([name]) => name === "rounded").map(([, count]) => count), [8, 8, 8, 3, 1, 8]);
  assert.equal(calls.some(([name]) => name === "never"), false);
  assert.deepEqual(await found.network(madeUpRows(2, 1), 2), await rounded(madeUpRows(2, 1), 2));

  assert.equal(await agreeing([way("wrong", wrongPolicy)], plain), null);
  assert.equal(await agreeing([], plain), null);
  // A network of fewer rows is never asked for more.
  calls.length = 0;
  assert.equal((await agreeing([way("small", plain)], plain, { most: 2 })).name, "small");
  assert.deepEqual(calls.map(([, count]) => count), [2, 2, 2, 2, 1, 2]);
  // One of more rows is compared on as many: what is wrong only behind the eighth is found.
  calls.length = 0;
  const wrongBehind = async (rows, count) => { const { value, policy } = await plain(rows, count); if (count > 8) value[count - 1] += 1; return { value, policy }; };
  assert.equal((await agreeing([way("behind", wrongBehind), way("wide", plain)], plain, { most: 32 })).name, "wide");
  assert.deepEqual(calls.map(([, count]) => count), [32, 32, 32, 32, 3, 1, 32]);
});

test("a call gets many rows only where they take at most twice the time of few, by the shortest of several calls each", async () => {
  const chosen = async (cost) => {
    const clock = { at: 0 }, asked = [], seen = { 8: 0, 32: 0 };
    const network = async (rows, count) => { assert.equal(rows.length, count * ROW); asked.push(count); clock.at += cost(count, seen[count] += 1); return plain(rows, count); };
    return [await rowsOf(network, { few: 8, many: 32, now: () => clock.at }), asked];
  };
  // The first call of each number of rows prepares the backend, and its time says nothing.
  const [rows, asked] = await chosen((count, time) => (time === 1 && count === 32 ? 900 : 10));
  assert.equal(rows, 32);
  assert.deepEqual(asked, Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? 8 : 32)));
  assert.equal((await chosen((count) => count))[0], 8, "the time grows with the rows");
  assert.equal((await chosen((count) => (count === 8 ? 10 : 20)))[0], 32);
  assert.equal((await chosen((count) => (count === 8 ? 10 : 21)))[0], 8);
  // Something else on the GPU now and then does not decide it.
  assert.equal((await chosen((count, time) => (time % 2 === 0 ? 10 : 400)))[0], 32);
  assert.equal((await chosen((count, time) => (count === 8 && time % 2 === 0 ? 400 : count)))[0], 8);

  // A device that cannot compute 32 rows keeps 8, unless that stopped the network altogether or it computes none at all.
  const failing = (fails) => { const asked = []; return { asked, network: async (rows, count) => { asked.push(count); if (fails(count, asked)) throw new Error(`no ${count} rows`); return plain(rows, count); } }; };
  const narrow = failing((count) => count === 32);
  assert.equal(await rowsOf(narrow.network, { few: 8, many: 32 }), 8);
  assert.deepEqual(narrow.asked, [8, 32, 8]);
  const later = failing((count, asked) => count === 32 && asked.length > 4);
  assert.equal(await rowsOf(later.network, { few: 8, many: 32 }), 8);
  await assert.rejects(rowsOf(failing((count, asked) => asked.includes(32)).network, { few: 8, many: 32 }), /no 8 rows/u);
  await assert.rejects(rowsOf(failing(() => true).network, { few: 8, many: 32 }), /no 8 rows/u);
});

test("a way that takes the plain one down with it leaves no network on that backend", async () => {
  // What a session that stops the runtime does: it fails, and the session opened before it fails with it from then on.
  let alive = true;
  const reference = async (rows, count) => { if (!alive) throw new Error("failed to call OrtRun()"); return plain(rows, count); };
  const fatal = { name: "fatal", open: async () => ({ network: async () => { alive = false; throw new Error("unreachable"); }, close: async () => { throw new Error("already gone"); } }) }, refused = [];
  const never = { name: "never", open: async () => { throw new Error("not reached"); } };
  await assert.rejects(agreeing([fatal, never], reference, { refused: (name, reason) => refused.push([name, reason]) }), /the network no longer answers as before fatal failed: failed to call OrtRun\(\)/u);
  assert.deepEqual(refused, [["fatal", "unreachable"]]);
  // And one that leaves the plain way answering something else.
  let shifted = 0;
  const drifting = async (rows, count) => { const { value, policy } = await plain(rows, count); return { value, policy: policy.map((x) => x + shifted) }; };
  const spoiling = { name: "spoiling", open: async () => { shifted = 1; throw new Error("no such option"); } };
  await assert.rejects(agreeing([spoiling], drifting), /no longer answers as before spoiling failed: off by 0 \(value\) and 1/u);
});

/** A GPU that keeps bytes: buffers, a queue that writes and copies at once, and a session of `fixed` rows that computes `plain`
 *  from what was written, from the scalars' own bytes in the row. */
function standInGpu(fixed) {
  const log = { maps: 0, runs: 0, disposed: 0, destroyed: 0, live: 0 };
  globalThis.GPUBufferUsage = { STORAGE: 1, COPY_SRC: 2, COPY_DST: 4, MAP_READ: 8 };
  globalThis.GPUMapMode = { READ: 1 };
  const buffer = ({ size, usage }) => ({ size, usage, bytes: new Uint8Array(size), mapped: false, destroy() { log.destroyed += 1; },
    async mapAsync() { log.maps += 1; this.mapped = true; }, getMappedRange() { assert.equal(this.mapped, true); return this.bytes.buffer; }, unmap() { this.mapped = false; } });
  const device = { createBuffer: buffer,
    queue: { writeBuffer(target, at, source, from, length) { assert.equal(length % 4, 0); target.bytes.set(new Uint8Array(source, from, length), at); }, submit(commands) { for (const run of commands.flat()) run(); } },
    createCommandEncoder() { const copies = []; return { copyBufferToBuffer(from, fromAt, to, toAt, length) { copies.push(() => to.bytes.set(from.bytes.subarray(fromAt, fromAt + length), toAt)); }, finish: () => copies }; } };
  const session = { async run(feeds) {
    log.runs += 1;
    assert.deepEqual(Object.keys(feeds), ["bits", "pieces", "scalars", "seen_bits", "seen_rest"]);
    assert.deepEqual(feeds.pieces.dims, [fixed, 16]);
    const scalars = new Float32Array(feeds.scalars.gpuBuffer.bytes.buffer, 0, fixed * 16), value = new Float32Array(fixed), policy = new Float32Array(fixed * POLICY);
    for (let i = 0; i < fixed; i += 1) { value[i] = scalars[i * 16] * 16; for (let k = 0; k < POLICY; k += 1) policy[i * POLICY + k] = value[i] * 1000 + k; }
    const out = (numbers, dims) => { log.live += 1; return { gpuBuffer: { bytes: new Uint8Array(numbers.buffer) }, dims, dispose() { log.disposed += 1; log.live -= 1; } }; };
    return { policy: out(policy, [fixed, 8, 10, 72]), value: out(value, [fixed]) };
  } };
  return { ort: { ...ort, env: { webgpu: { device: Promise.resolve(device) } } }, session, log };
}
/** Rows whose first scalar is their number, counted from `first`. */
const numbered = (count, first) => { const rows = madeUpRows(count, 3), view = new DataView(rows.buffer); for (let i = 0; i < count; i += 1) view.setFloat32(i * ROW + 80, first + i, true); return rows; };

test("the network kept on the GPU fills a call up to its rows, reads both outputs with one mapping and drops the answers nobody asked for", async () => {
  const { ort: runtime, session, log } = standInGpu(8), { network, close } = await gpuNetworkOf(runtime, session, 8);
  const three = await network(numbered(3, 5), 3);
  assert.deepEqual([...three.value], [5, 6, 7]);
  assert.equal(three.policy.length, 3 * POLICY);
  assert.deepEqual([three.policy[0], three.policy[POLICY - 1], three.policy[POLICY], three.policy[3 * POLICY - 1]], [5000, 5000 + POLICY - 1, 6000, 7000 + POLICY - 1]);
  assert.equal(Number.isFinite(three.spent.glue) && Number.isFinite(three.spent.network), true);
  // The answers are a copy: the next call does not change them.
  const eight = await network(numbered(8, 20), 8);
  assert.deepEqual([...eight.value], [20, 21, 22, 23, 24, 25, 26, 27]);
  assert.deepEqual([...three.value], [5, 6, 7]);
  assert.deepEqual({ runs: log.runs, maps: log.maps, disposed: log.disposed, live: log.live }, { runs: 2, maps: 2, disposed: 4, live: 0 });
  await assert.rejects(network(numbered(9, 0), 9), /9 rows for a network of 8/u);
  assert.equal(log.runs, 2);
  close();
  assert.equal(log.destroyed, 6);
});

test("the network kept on the GPU gives its outputs back when they cannot be read", async () => {
  const { ort: runtime, session, log } = standInGpu(8), device = await runtime.env.webgpu.device, made = device.createBuffer;
  device.createBuffer = (spec) => { const buffer = made(spec); if (spec.usage & 8) buffer.mapAsync = async () => { throw new Error("the device is lost"); }; return buffer; };
  const { network } = await gpuNetworkOf(runtime, session, 8);
  await assert.rejects(network(numbered(8, 0), 8), /the device is lost/u);
  assert.deepEqual({ disposed: log.disposed, live: log.live }, { disposed: 2, live: 0 });
});
