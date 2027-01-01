/* The static GUI's experimental network bot: the search WASM with the network in onnxruntime-web, in a worker of its own. It is
   sent a request of src-js/nn-analysis-request.mjs and nothing else, and answers with the move. Everything it loads lies beside
   it in nn/ (scripts/build-pages.mjs), onnxruntime-web unbundled: its threads load its own files again.
   A worker started under the name MATCH_WORKER plays one side of real-time matches (`matching`), any other one answers the
   analysis (`answering`): they are never the same worker. */
import { ROW, agreeing, gpuNetworkOf, networkOf } from "../src-js/nn-network-rows.mjs";
import { SETTINGS, openSearch } from "../src-js/nn-search-bridge.mjs";
import { MATCH_WORKER } from "./nn-match.mjs";

const THREADS = 4;
/** How the network can be computed, and the files of onnxruntime-web each way needs: the build copies these and no others.
 *  They are the builds a host with a limit of 25 MiB a file can carry. */
export const BACKENDS = {
  WebGPU: { provider: "webgpu", threads: () => 1, entry: "ort.jspi.min.mjs", mjs: "ort-wasm-simd-threaded.jspi.mjs", wasm: "ort-wasm-simd-threaded.jspi.wasm" },
  WASM: { provider: "wasm", threads: () => (globalThis.crossOriginIsolated === true ? Math.min(THREADS, navigator.hardwareConcurrency || 1) : 1),
    entry: "ort.wasm.min.mjs", mjs: "ort-wasm-simd-threaded.mjs", wasm: "ort-wasm-simd-threaded.wasm" },
};

/** The backends this browser may be able to use, WebGPU first when available. That build of WebGPU needs JavaScript Promise Integration
 *  as well. */
export async function backendsOf({ gpu, Suspending, promising }) {
  if (gpu === undefined || Suspending === undefined || promising === undefined) return ["WASM"];
  const adapter = await gpu.requestAdapter().catch(() => null);
  return adapter === null ? ["WASM"] : ["WebGPU", "WASM"];
}

/** Answers `{ id, request }` one after another. The parts are loaded with the first question. */
export function answering({ load, post }) {
  let parts = null, queue = Promise.resolve();
  return ({ id, request }) => {
    queue = queue.then(async () => {
      try {
        parts ??= load((loading) => post({ loading })).then((opened) => { post({ ready: true }); return opened; });
        const { search, network, backend } = await parts;
        const answer = await search(request, network), { move, visits, evaluations } = answer;
        post({ id, answer: answer.cannotHandle ? answer : { move, visits, evaluations, backend } });
      } catch (error) { post({ id, error: String(error?.message ?? error) }); }
    });
    return queue;
  };
}

/**
 * One side of real-time matches. Everything is loaded with `{ warm }`, which also computes the network once for every number of
 * rows a move may ask it for, because a backend prepares itself at the first call of each; `{ ready }` then says how it computes.
 * `{ id, request, limits }` is one move: `limits` are the most visits, and the milliseconds from the arrival of the message
 * (null: no limit). It is answered with `{ id, answer }`, and with `{ id, visits }` after each call of the network before that.
 * `{ cancel: id }` takes a question back: its search ends at the next such place, and the answer says so. Nothing of a question
 * is kept for the next one.
 *
 * `turn` lets the messages that have arrived be read: a network computed on this thread gives them no other chance.
 */
export function matching({ load, post, turn, now = () => performance.now() }) {
  const asked = new Set();
  let parts = null, queue = Promise.resolve();
  async function move({ id, request, limits: { visits, ms } }, since) {
    const { search, network, backend } = await parts;
    const live = { visits, ms, since, progress: (done) => post({ id, visits: done }), stopped: async () => { await turn(); return !asked.has(id); } };
    const answer = await live.stopped() ? { cancelled: true } : await search(request, network, live);
    asked.delete(id);
    if (answer.cancelled || answer.cannotHandle) { post({ id, answer }); return; }
    post({ id, answer: { move: answer.move, ranking: answer.ranking.map(([index]) => index), visits: answer.visits, cut: answer.cut, ms: answer.ms.total, backend } });
  }
  async function warm() {
    parts ??= load((loading) => post({ loading }));
    const { network, backend } = await parts;
    for (let rows = 1; rows <= SETTINGS.leaves; rows += 1) await network(new Uint8Array(rows * ROW), rows);
    post({ ready: backend });
  }
  return (message) => {
    if (message.cancel !== undefined) { asked.delete(message.cancel); return queue; }
    const since = now();
    if (message.id !== undefined) asked.add(message.id);
    queue = queue.then(() => (message.warm === true ? warm() : move(message, since))).catch((error) => { post({ error: String(error?.message ?? error) }); });
    return queue;
  };
}

const beside = (path) => { const url = new URL(path, import.meta.url); url.search = globalThis.location.search; return url; };
async function bytesOf(path) {
  const response = await fetch(beside(path));
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}
/** The ways of computing on WebGPU other than the plain one (inputs and outputs as arrays, any number of rows), in the order
 *  they are tried, with what their sessions are opened with. Both keep the inputs and outputs on the GPU (gpuNetworkOf) and take
 *  exactly SETTINGS.leaves rows. `capture` also records the GPU's commands at the first call and plays them again after it.
 *  Its provider has to be named in an object: onnxruntime-web 1.31.1 tells the provider to capture only then, and with the
 *  name alone the session answers something else from its second call on, or stops the runtime. */
const OTHER_WAYS = { capture: { executionProviders: [{ name: "webgpu" }], enableGraphCapture: true }, buffers: { preferredOutputLocation: "gpu-buffer" } };

/** The network of one backend, and how it computes. On WebGPU another way is used only once it has answered as the plain one
 *  does (agreeing): with a graph whose policy ends in a Reshape, `capture` answers another policy without failing. When a way
 *  that failed has stopped the plain one too, this backend has no network, and `load` goes on to the next. */
async function sessionOf(name, network, way) {
  const { provider, threads, entry, mjs, wasm } = BACKENDS[name], ort = await import(beside(`./ort/${entry}`).href);
  ort.env.wasm.wasmPaths = { mjs: beside(`./ort/${mjs}`).href, wasm: beside(`./ort/${wasm}`).href };
  ort.env.wasm.numThreads = threads();
  // Errors only: the runtime warns on every start that it keeps shape operations on the CPU.
  const open = (more) => ort.InferenceSession.create(network, { executionProviders: [provider], graphOptimizationLevel: "all", logSeverityLevel: 3, ...more });
  const session = await open({}), plain = networkOf(ort, session);
  if (name !== "WebGPU") return { network: plain, backend: ort.env.wasm.numThreads > 1 ? `${name} ${ort.env.wasm.numThreads} threads` : name };
  const ways = Object.entries(OTHER_WAYS).filter(([key]) => way === null || way === key).map(([key, options]) => ({ name: key, async open() {
    const fixed = await open({ ...options, freeDimensionOverrides: { batch: SETTINGS.leaves } });
    try {
      const { network: computed, close } = await gpuNetworkOf(ort, fixed, SETTINGS.leaves);
      return { network: computed, close: async () => { close(); await fixed.release(); } };
    } catch (error) { await fixed.release(); throw error; }
  } }));
  const found = await agreeing(ways, plain, { most: SETTINGS.leaves, refused: (key, reason) => console.warn(`the network is not computed by ${key}: ${reason}`) });
  if (found === null) return { network: plain, backend: name };
  await session.release();
  return { network: found.network, backend: `${name} ${found.name}` };
}
async function load(loading) {
  // ?backend=WASM keeps to one backend, ?way=plain (or buffers, capture) to one way of computing on WebGPU. For checks: the page
  // never sets them.
  const asked = new URL(globalThis.location.href).searchParams, only = asked.get("backend");
  const names = (await backendsOf({ gpu: navigator.gpu, Suspending: WebAssembly.Suspending, promising: WebAssembly.promising })).filter((name) => only === null || name === only);
  if (names.length === 0) throw new Error(`${only} はこのブラウザでは使えません`);
  loading(names[0]);
  const [{ search }, network] = await Promise.all([bytesOf("./search.wasm").then(openSearch), bytesOf("./net.onnx")]);
  for (const [i, name] of names.entries()) {
    if (i > 0) loading(name);
    try { return { search, ...await sessionOf(name, network, asked.get("way")) }; }
    catch (error) { if (i === names.length - 1) throw error; }
  }
}

if (typeof WorkerGlobalScope === "function" && globalThis instanceof WorkerGlobalScope) {
  const post = (message) => globalThis.postMessage(message), waiting = [], channel = new MessageChannel();
  channel.port1.onmessage = () => waiting.shift()?.();
  const turn = () => new Promise((resolve) => { waiting.push(resolve); channel.port2.postMessage(null); });
  const answer = globalThis.name === MATCH_WORKER ? matching({ load, post, turn }) : answering({ load, post });
  globalThis.addEventListener("message", ({ data }) => { void answer(data); });
}
