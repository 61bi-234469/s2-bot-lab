// A search thread of the threaded WASM that traps, as one rarely does with an out-of-bounds memory access: the page ends the
// stuck worker and asks the single-thread build. The page, worker and helper code are the ones the Pages build bundles, in Node
// worker threads; only the module of the thread that has to trap is changed (helpers/trapping-wasm.mjs).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { once } from "node:events";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Worker as NodeWorker } from "node:worker_threads";

import { createGame, toS2GuiState } from "../cc2-gui/game.mjs";
import { createStaticCc2Runtime } from "../cc2-gui/static-host.mjs";
import { MULTITHREAD_UNAVAILABLE_EVENT } from "../cc2-gui/isolation.mjs";
import { normalizeBotParameters } from "../src-js/bot-parameters.mjs";
import { createChampionProfile, createChampionRequest } from "../src-js/champion-parameters.mjs";
import { guiStateToCanonical } from "../src-js/gui-state.mjs";
import { withTrappingJobs } from "./helpers/trapping-wasm.mjs";

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const single = path("../bot/cold-clear-2-s2/target/wasm32-unknown-unknown/release/cold_clear_2_s2.wasm");
const threads = path("../bot/cold-clear-2-s2/target/wasi-threads/wasm32-wasip1-threads/release/cold_clear_2_s2.wasm");
const skip = [single, threads].some((file) => !existsSync(file)) && "single-thread or threaded WASM not built";
const type = "cc2-s2-champion";

const threadShim = `
const { parentPort, workerData } = require("node:worker_threads");
globalThis.self = globalThis;
const first = new Promise((resolve) => parentPort.once("message", resolve));
import(workerData.url).then(async () => { const data = await first; self.onmessage({ data: workerData.module ? { ...data, module: workerData.module } : data }); });
setInterval(() => {}, 1000);
`;
const workerShim = `
const { parentPort, workerData, Worker: NodeWorker } = require("node:worker_threads");
globalThis.self = globalThis;
self.postMessage = (message) => parentPort.postMessage(message);
globalThis.fetch = async (url) => {
  const bytes = workerData.files[String(url).split("?")[0].split("/").pop()];
  return bytes ? new Response(bytes) : new Response(null, { status: 404 });
};
globalThis.Worker = class {
  constructor() { this.worker = new NodeWorker(workerData.threadShim, { eval: true, workerData: { url: workerData.threadUrl, module: workerData.helperModule } }); }
  postMessage(message) { this.worker.postMessage(message); }
  terminate() { void this.worker.terminate(); }
};
const queued = [];
let ready = false;
parentPort.on("message", (data) => ready ? self.onmessage({ data }) : queued.push(data));
import(workerData.url).then(() => { ready = true; for (const data of queued.splice(0)) self.onmessage({ data }); });
`;

/** Runs `body(runtime, workers)` on an isolated page whose threaded search traps in `trapIn`: "helper", "main" or null. */
async function withPage(trapIn, body) {
  const bytes = new Uint8Array(readFileSync(threads)), trapping = trapIn === null ? null : withTrappingJobs(bytes);
  const workerData = { url: new URL("../cc2-gui/cc2-worker.mjs", import.meta.url).href, threadUrl: new URL("../cc2-gui/cc2-wasm-thread.mjs", import.meta.url).href,
    threadShim, helperModule: trapIn === "helper" ? await WebAssembly.compile(trapping) : null,
    files: { "cold_clear_2_s2.wasm": readFileSync(single), "cold_clear_2_s2_threads.wasm": trapIn === "main" ? trapping : bytes,
      "cc2-s2-spawn-integrity-substrate-v2.json": readFileSync(path("../fixtures/tuning/cc2-s2-spawn-integrity-substrate-v2.json")) } };
  const workers = [], events = [];
  class PagesWorker {
    constructor() {
      this.worker = new NodeWorker(workerShim, { eval: true, workerData, stderr: true });
      this.exited = once(this.worker, "exit");
      this.messages = [];
      this.worker.on("message", (data) => this.onmessage?.({ data }));
      this.worker.on("error", (error) => this.onerror?.({ message: error.message }));
      workers.push(this);
    }
    postMessage(message) { this.messages.push(message); this.worker.postMessage(message); }
    terminate() { this.terminated = true; void this.worker.terminate(); }
  }
  const saved = { fetch: globalThis.fetch, crossOriginIsolated: globalThis.crossOriginIsolated, dispatchEvent: globalThis.dispatchEvent, warn: console.warn };
  const warnings = [];
  // The page's own compile finds nothing, so each worker reads the bytes above.
  Object.assign(globalThis, { fetch: async () => new Response(null, { status: 404 }), crossOriginIsolated: true, dispatchEvent: ({ type: name }) => events.push(name) });
  console.warn = (text) => warnings.push(text);
  const runtime = createStaticCc2Runtime({ WorkerType: PagesWorker });
  try { await body({ runtime, workers, warnings }); assert.equal(events.includes(MULTITHREAD_UNAVAILABLE_EVENT), false, "MULTITHREAD stays ON in the settings"); }
  finally {
    await runtime.closeSessions();
    await Promise.all(workers.map(({ exited }) => exited));
    console.warn = saved.warn;
    for (const key of ["fetch", "crossOriginIsolated", "dispatchEvent"]) if (saved[key] === undefined) delete globalThis[key]; else globalThis[key] = saved[key];
  }
}

/** A decision of the champion at its default settings with MULTITHREAD ON, and enough selections for every helper to take a job. */
const parameters = normalizeBotParameters(type, { multithreadEnabled: true, selectionLimit: 8_000 });
function payload(seed) {
  const profile = createChampionProfile(parameters, type);
  const request = createChampionRequest(guiStateToCanonical(toS2GuiState(createGame(seed))), parameters, { requestId: `trap-${seed}`, type });
  return { sessionKey: "match/right", type, engine: { botType: type, engineId: type }, request, profile };
}
const kinds = ({ messages }) => messages.map(({ type: kind }) => kind);
const answer = (response) => JSON.parse(JSON.stringify(response, (key, value) => (/^micros$|millis|elapsed|Ms$/i.test(key) ? undefined : value)));

/** What the single-thread build answers to the same two requests. */
let expected;
async function singleThreadAnswers() {
  if (expected === undefined) await withPage(null, async ({ runtime }) => {
    globalThis.crossOriginIsolated = false; // no threaded build is offered
    expected = [answer(await runtime.decideF14(payload(1))), answer(await runtime.decideF14(payload(2)))];
  });
  return expected;
}

for (const trapIn of ["helper", "main"]) {
  test(`a trap in the ${trapIn === "helper" ? "helper thread, which leaves the search waiting for ever," : "main search thread"} is answered by the single-thread build, and so is the next request`, { skip, timeout: 120_000 }, async () => {
    const [first, second] = await singleThreadAnswers();
    assert.equal(first.status, "move");
    await withPage(trapIn, async ({ runtime, workers, warnings }) => {
      assert.deepEqual(answer(await runtime.decideF14(payload(1))), first);
      const [stuck, replacement] = workers;
      assert.equal(workers.length, 2);
      assert.equal(stuck.messages[0].payload.threadedWasm, "./cold_clear_2_s2_threads.wasm");
      assert.equal(replacement.messages[0].payload.threadedWasm, undefined);
      assert.deepEqual([kinds(stuck), kinds(replacement)], [["init", "decideF14"], ["init", "decideF14"]]);
      assert.deepEqual(replacement.messages[1].payload, stuck.messages[1].payload, "the request is asked again as it was");
      assert.equal(stuck.terminated, true);
      await stuck.exited;
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], trapIn === "helper" ? /CC2 WASM thread \d+ failed: unreachable/ : /stopped \(unreachable\)/);

      assert.deepEqual(answer(await runtime.decideF14(payload(2))), second);
      assert.equal(workers.length, 2, "the session goes on in the same single-thread worker");
      const { user, system } = process.cpuUsage();
      await new Promise((resolve) => setTimeout(resolve, 400));
      const after = process.cpuUsage();
      assert.ok(after.user + after.system - user - system < 200_000, "no thread is left running");
    });
  });
}

test("the threaded build that does not trap answers by itself, as the single-thread build does", { skip, timeout: 120_000 }, async () => {
  const [first, second] = await singleThreadAnswers();
  await withPage(null, async ({ runtime, workers, warnings }) => {
    assert.deepEqual(answer(await runtime.decideF14(payload(1))), first);
    assert.deepEqual(answer(await runtime.decideF14(payload(2))), second);
    assert.deepEqual([workers.length, warnings.length], [1, 0]);
  });
});
