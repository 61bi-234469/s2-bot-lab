/* The static GUI's experimental network bot: the search WASM with the network in onnxruntime-web, in a worker of its own. It is
   sent a request of src-js/nn-analysis-request.mjs and nothing else, and answers with the move. Everything it loads lies beside
   it in nn/ (scripts/build-pages.mjs), onnxruntime-web unbundled: its threads load its own files again. */
import { networkOf } from "../src-js/nn-network-rows.mjs";
import { openSearch } from "../src-js/nn-search-bridge.mjs";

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
        const { move, visits, evaluations } = await search(request, network);
        post({ id, answer: { move, visits, evaluations, backend } });
      } catch (error) { post({ id, error: String(error?.message ?? error) }); }
    });
    return queue;
  };
}

const beside = (path) => { const url = new URL(path, import.meta.url); url.search = globalThis.location.search; return url; };
async function bytesOf(path) {
  const response = await fetch(beside(path));
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}
async function sessionOf(name, network) {
  const { provider, threads, entry, mjs, wasm } = BACKENDS[name], ort = await import(beside(`./ort/${entry}`).href);
  ort.env.wasm.wasmPaths = { mjs: beside(`./ort/${mjs}`).href, wasm: beside(`./ort/${wasm}`).href };
  ort.env.wasm.numThreads = threads();
  // Errors only: the runtime warns on every start that it keeps shape operations on the CPU.
  const session = await ort.InferenceSession.create(network, { executionProviders: [provider], graphOptimizationLevel: "all", logSeverityLevel: 3 });
  return { network: networkOf(ort, session), backend: ort.env.wasm.numThreads > 1 ? `${name} ${ort.env.wasm.numThreads} threads` : name };
}
async function load(loading) {
  // ?backend=WASM keeps to one backend. For checks: the page never sets it.
  const only = new URL(globalThis.location.href).searchParams.get("backend");
  const names = (await backendsOf({ gpu: navigator.gpu, Suspending: WebAssembly.Suspending, promising: WebAssembly.promising })).filter((name) => only === null || name === only);
  if (names.length === 0) throw new Error(`${only} はこのブラウザでは使えません`);
  loading(names[0]);
  const [{ search }, network] = await Promise.all([bytesOf("./search.wasm").then(openSearch), bytesOf("./net.onnx")]);
  for (const [i, name] of names.entries()) {
    if (i > 0) loading(name);
    try { return { search, ...await sessionOf(name, network) }; }
    catch (error) { if (i === names.length - 1) throw error; }
  }
}

if (typeof WorkerGlobalScope === "function" && globalThis instanceof WorkerGlobalScope) {
  const answer = answering({ load, post: (message) => globalThis.postMessage(message) });
  globalThis.addEventListener("message", ({ data }) => { void answer(data); });
}
