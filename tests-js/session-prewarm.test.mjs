// Round-start session preparation and the shared compiled WASM: the first decision finds the session it would have
// opened already started (same key), and a session made from a compiled module decides like one made from the bytes.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { createGame, toS2GuiState } from "../cc2-gui/game.mjs";
import { createStaticCc2Runtime } from "../cc2-gui/static-host.mjs";
import { guiStateToCanonical } from "../src-js/gui-state.mjs";
import { createCc2WasmSession } from "../src-js/cc2-wasm-engine.mjs";
import { createCc2WasmWorkerSession } from "../src-js/cc2-wasm-worker-session.mjs";
import { createGuiInputMatchHandlers } from "../src-js/gui-input-match.mjs";
import { createNativeInputRuntime } from "../src-js/native-input-runtime.mjs";
import { createPublicCompatProfile, createPublicCompatRequest } from "../src-js/public-compat-request.mjs";

const wasmPath = resolve("bot/cold-clear-2-s2/target/wasm32-unknown-unknown/release/cold_clear_2_s2.wasm");

test("a session made from a compiled module decides like one made from the bytes, in process and in a worker",
  { skip: !existsSync(wasmPath), timeout: 180_000 }, async () => {
    const wasmBytes = readFileSync(wasmPath);
    const wasmModule = await WebAssembly.compile(wasmBytes);
    const fromBytes = await createCc2WasmSession({ wasmBytes });
    const fromModule = await createCc2WasmSession({ wasmModule });
    const worker = await createCc2WasmWorkerSession({ wasmModule });
    try {
      const profile = createPublicCompatProfile();
      const strip = (response) => { const copy = structuredClone(response); if (copy?.search?.reuse) delete copy.search.reuse.micros; return copy; };
      for (const seed of [31, 32, 33]) {
        const request = createPublicCompatRequest(guiStateToCanonical(toS2GuiState(createGame(seed))), { requestId: `m${seed}` });
        request.execution = structuredClone(profile);
        const expected = strip(await fromBytes.decideF14({ request, profile }));
        assert.equal(expected.status, "move");
        assert.deepEqual(strip(await fromModule.decideF14({ request, profile })), expected);
        assert.deepEqual(strip(await worker.decideF14({ request, profile })), expected);
      }
    } finally { await worker.close(); }
    await assert.rejects(createCc2WasmSession({ wasmModule: {} }), /WebAssembly.Module/);
  });

function recordingWorker(log, { refuseModule = false } = {}) {
  return class {
    postMessage(message) {
      if (refuseModule && message.payload?.wasmModule) throw Object.assign(new Error("cannot clone"), { name: "DataCloneError" });
      log.push({ type: message.type, resolverOnly: message.payload?.resolverOnly === true,
        module: message.payload?.wasmModule instanceof WebAssembly.Module });
      queueMicrotask(() => this.onmessage({ data: { id: message.id, ok: true,
        value: message.type === "decideF14" ? { status: "move" } : message.type === "suggest" ? { suggestion: { moves: [], move_info: {} } }
          : message.type === "resolveInput" ? { status: "planned" } : {} } }));
    }
    terminate() {}
  };
}

test("static runtime: prepared sessions are the ones the first decideF14, propose and resolveInput use", async () => {
  const log = [];
  const runtime = createStaticCc2Runtime({ WorkerType: recordingWorker(log) });
  try {
    await runtime.prepareSessions({ sessions: [
      { sessionKey: "r/left", type: "cc2-s2-champion", f14: true },
      { sessionKey: "r/right", type: "cc2-raw", f14: false, selectionLimit: 512, inputCandidates: true },
      { sessionKey: "", type: "cc2-raw" },
    ] });
    // Two engine workers and two resolution-only workers, nothing else.
    assert.equal(log.filter((m) => m.type === "init").length, 4);
    assert.equal(log.filter((m) => m.type === "init" && m.resolverOnly).length, 2);
    await runtime.decideF14({ sessionKey: "r/left", type: "cc2-s2-champion", engine: { botType: "cc2-s2-champion", engineId: "cc2-s2-champion" },
      request: {}, profile: {} });
    await runtime.propose({ sessionKey: "r/right", engine: "cc2-raw", state: { input_candidates: true }, selectionLimit: 512, thinkMs: null });
    await runtime.resolveInput({ request: { sessionKey: "r/left", type: "cc2-s2-champion" } });
    assert.equal(log.filter((m) => m.type === "init").length, 4, "no worker was started again");
    // Preparing a key that exists changes nothing.
    await runtime.prepareSessions({ sessions: [{ sessionKey: "r/left", type: "cc2-s2-champion", f14: true }] });
    assert.equal(log.filter((m) => m.type === "init").length, 4);
  } finally { await runtime.closeSessions(); }
});

test("static runtime hands each engine worker the page's compiled module, and falls back when it cannot be passed",
  { skip: !existsSync(wasmPath) }, async () => {
    const bytes = readFileSync(wasmPath);
    const originalFetch = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = async (url) => { fetches++; assert.match(String(url), /cold_clear_2_s2\.wasm$/); return new Response(bytes); };
    try {
      const log = [];
      const runtime = createStaticCc2Runtime({ WorkerType: recordingWorker(log) });
      const f14 = (key) => ({ sessionKey: key, type: "cc2-s2-champion", engine: { botType: "cc2-s2-champion", engineId: "cc2-s2-champion" }, request: {}, profile: {} });
      // The first worker does not wait for the page compile (it gets no module); once the compile is done, the next
      // workers get the module, and the page fetched the WASM once.
      await runtime.decideF14(f14("a"));
      for (let turn = 0; turn < 200; turn++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        await runtime.decideF14(f14(`b${turn}`));
        if (log.filter((m) => m.type === "init").at(-1).module) break;
      }
      const inits = log.filter((m) => m.type === "init");
      assert.equal(inits[0].module, false);
      assert.equal(inits.at(-1).module, true, "a later worker got the compiled module");
      assert.equal(fetches, 1, "the page fetched and compiled the WASM once");
      await runtime.closeSessions();
      const refusing = [];
      const fallback = createStaticCc2Runtime({ WorkerType: recordingWorker(refusing, { refuseModule: true }) });
      assert.equal((await fallback.decideF14(f14("c"))).status, "move");
      assert.deepEqual(refusing.filter((m) => m.type === "init").map((m) => m.module), [false]);
      await fallback.closeSessions();
    } finally { globalThis.fetch = originalFetch; }
  });

test("native runtime: a prepared F14 session is used by decideF14; an unavailable engine is left to the first decision", async () => {
  let created = 0;
  const runtime = createNativeInputRuntime({
    engineFor: (type) => { if (type === "cc2-raw") throw new Error("Raw CC2 binary not found"); return { botType: type, f14Core: true }; },
    f14SessionFor: async () => { created++; return { decideF14: async () => ({ status: "move" }), close: async () => {} }; },
  });
  try {
    await runtime.prepareSessions({ sessions: [
      { sessionKey: "k/left", type: "cc2-s2-champion", f14: true },
      { sessionKey: "k/right", type: "cc2-raw", f14: false, selectionLimit: 512, inputCandidates: true },
    ] });
    assert.equal(created, 1);
    const response = await runtime.decideF14({ sessionKey: "k/left", type: "cc2-s2-champion",
      engine: { botType: "cc2-s2-champion", engineId: "cc2-s2-champion" }, request: {}, profile: {} });
    assert.equal(response.status, "move");
    assert.equal(created, 1, "decideF14 used the prepared session");
    await assert.rejects(runtime.propose({ sessionKey: "k/right", engine: "cc2-raw", state: { input_candidates: true }, selectionLimit: 512, thinkMs: null }),
      /Raw CC2 binary not found/);
  } finally { await runtime.closeSessions(); }
});

test("an INPUT round prepares each bot side under the key and budget its first decision uses", async () => {
  const prepared = [];
  const runtime = {
    prepareSessions: async ({ sessions }) => { prepared.push(...sessions); },
    closeSessions: async () => {},
  };
  const handlers = createGuiInputMatchHandlers({ runtime });
  const start = await handlers.handle({ method: "POST", path: "/api/input-match/start", body: {
    left: "cc2-s2-champion", right: "cc2-chouhy", seed: 7, maxTurns: null,
    rightParameters: { selectionEnabled: true, selectionLimit: 1024 } } });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const keys = [`${start.body.sessionId}/left`, `${start.body.sessionId}/right`];
  assert.deepEqual(prepared, [
    { sessionKey: keys[0], type: "cc2-s2-champion", f14: true, threaded: false },
    { sessionKey: keys[1], type: "cc2-chouhy", f14: false, inputCandidates: true, selectionLimit: 1024 },
  ]);
  prepared.length = 0;
  // MULTITHREAD ON: the side's session is prepared for the threaded WASM its profile will ask for.
  const threaded = await handlers.handle({ method: "POST", path: "/api/input-match/start", body: {
    left: "cc2-s2-champion", right: "cc2-chouhy", seed: 9, maxTurns: null, leftParameters: { multithreadEnabled: true } } });
  assert.equal(threaded.status, 200, JSON.stringify(threaded.body));
  assert.deepEqual(prepared.map((p) => p.threaded), [true, undefined]);
  prepared.length = 0;
  const human = await handlers.handle({ method: "POST", path: "/api/input-match/start", body: {
    left: "human", right: "cc2-s2-champion-spsa-v10", seed: 8, maxTurns: null } });
  assert.equal(human.status, 200, JSON.stringify(human.body));
  assert.deepEqual(prepared.map((p) => p.type), ["cc2-s2-champion-spsa-v10"]);
});

test("static runtime: closing a round does not wait for a worker whose init never answers; unused prepared entries close when idle", async () => {
  const terminated = [];
  class SilentInit {
    constructor() { terminated.push(false); this.index = terminated.length - 1; }
    postMessage(message) { if (message.type !== "init") queueMicrotask(() => this.onmessage({ data: { id: message.id, ok: true, value: {} } })); }
    terminate() { terminated[this.index] = true; }
  }
  const runtime = createStaticCc2Runtime({ WorkerType: SilentInit });
  const preparing = runtime.prepareSessions({ sessions: [{ sessionKey: "s/left", type: "cc2-s2-champion", f14: true }] });
  await new Promise((resolve) => setImmediate(resolve));
  const closed = await Promise.race([runtime.closeSessions({ sessionKeys: ["s/left"] }).then(() => "closed"),
    new Promise((resolve) => setTimeout(() => resolve("hung"), 2000))]);
  assert.equal(closed, "closed");
  assert.ok(terminated.length === 2 && terminated.every(Boolean), "both starting workers were ended");
  await preparing;

  const log = [];
  const idle = createStaticCc2Runtime({ WorkerType: recordingWorker(log), idleTimeoutMs: 20 });
  await idle.prepareSessions({ sessions: [{ sessionKey: "i/left", type: "cc2-s2-champion", f14: true }] });
  await new Promise((resolve) => setTimeout(resolve, 80));
  await idle.decideF14({ sessionKey: "i/left", type: "cc2-s2-champion", engine: { botType: "cc2-s2-champion", engineId: "cc2-s2-champion" }, request: {}, profile: {} });
  // The idle entry was closed, so the decision started a new engine worker.
  assert.equal(log.filter((m) => m.type === "init" && !m.resolverOnly).length, 2);
  await idle.closeSessions();
});

test("static runtime: the threaded build starts without waiting for the page's single-thread compile", async () => {
  const originalFetch = globalThis.fetch;
  const hadIsolation = Object.hasOwn(globalThis, "crossOriginIsolated");
  const isolation = globalThis.crossOriginIsolated;
  globalThis.fetch = () => new Promise(() => {});
  globalThis.crossOriginIsolated = true;
  const sent = [];
  class Threaded {
    postMessage(message) { sent.push({ type: message.type, threaded: Boolean(message.payload?.threadedWasm), module: Boolean(message.payload?.wasmModule) });
      queueMicrotask(() => this.onmessage({ data: { id: message.id, ok: true, value: message.type === "decideF14" ? { status: "move" } : {} } })); }
    terminate() {}
  }
  try {
    const runtime = createStaticCc2Runtime({ WorkerType: Threaded });
    const response = await Promise.race([runtime.decideF14({ sessionKey: "t", type: "cc2-s2-champion",
      engine: { botType: "cc2-s2-champion", engineId: "cc2-s2-champion" }, request: {},
      profile: { weightOverrides: { search_batch_size: "8", search_threads: "4" } } }), new Promise((resolve) => setTimeout(() => resolve(null), 2000))]);
    assert.equal(response?.status, "move");
    assert.deepEqual(sent[0], { type: "init", threaded: true, module: false });
    await runtime.closeSessions();
  } finally {
    globalThis.fetch = originalFetch;
    if (hadIsolation) globalThis.crossOriginIsolated = isolation; else delete globalThis.crossOriginIsolated;
  }
});

test("static runtime: a page WASM fetch that never settles delays no worker; a late resolveInput starts no resolver", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => new Promise(() => {});
  try {
    const log = [];
    const runtime = createStaticCc2Runtime({ WorkerType: recordingWorker(log) });
    // Raw CC2's WASM has not been compiled by the page in this process.
    const first = runtime.propose({ sessionKey: "f/left", engine: "cc2-raw", state: { input_candidates: true }, selectionLimit: 512, thinkMs: null });
    const second = runtime.propose({ sessionKey: "f/right", engine: "cc2-raw", state: { input_candidates: true }, selectionLimit: 512, thinkMs: null });
    const outcome = await Promise.race([Promise.all([first, second]).then(() => "resolved"), new Promise((resolve) => setTimeout(() => resolve("pending"), 2000))]);
    assert.equal(outcome, "resolved");
    assert.deepEqual(log.filter((m) => m.type === "init").map((m) => m.module), [false, false]);
    await runtime.closeSessions();
  } finally { globalThis.fetch = originalFetch; }

  let releaseInit;
  const log = [];
  class HeldInit {
    postMessage(message) {
      log.push({ type: message.type, resolverOnly: message.payload?.resolverOnly === true });
      const reply = () => this.onmessage({ data: { id: message.id, ok: true, value: {} } });
      if (message.type === "init" && message.payload?.resolverOnly !== true) releaseInit = reply; else queueMicrotask(reply);
    }
    terminate() {}
  }
  const runtime = createStaticCc2Runtime({ WorkerType: HeldInit });
  const proposed = runtime.propose({ sessionKey: "g/left", engine: "cc2-s2-f14", state: {}, selectionLimit: 512, thinkMs: null }).catch(() => null);
  const resolved = runtime.resolveInput({ request: { sessionKey: "g/left", type: "cc2-s2-f14" } }).then(() => "resolved", (error) => error.message);
  for (let turn = 0; turn < 100 && releaseInit === undefined; turn++) await new Promise((resolve) => setImmediate(resolve));
  // Close removes the entry while the engine init is held: the pending init is rejected and its late reply is ignored,
  // so resolveInput fails without starting a resolver.
  const closing = runtime.closeSessions({ sessionKeys: ["g/left"] });
  releaseInit();
  await closing;
  assert.match(await resolved, /replaced|closed/);
  await proposed;
  assert.equal(log.filter((m) => m.resolverOnly).length, 0, "no resolver was started after the close");
});

test("an INPUT round start does not wait for its sessions to start", { timeout: 10_000 }, async () => {
  const runtime = { prepareSessions: () => new Promise(() => {}), closeSessions: async () => {} };
  const handlers = createGuiInputMatchHandlers({ runtime });
  const started = performance.now();
  const start = await handlers.handle({ method: "POST", path: "/api/input-match/start", body: {
    left: "cc2-s2-champion", right: "cc2-raw", seed: 9, maxTurns: null } });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  assert.ok(performance.now() - started < 1000);
  const closed = await handlers.handle({ method: "POST", path: "/api/input-match/close", body: { sessionId: start.body.sessionId } });
  assert.equal(closed.status, 200);
});

test("static runtime: a round's close keeps its reset workers for the next round; failures, threaded sessions and a full close end them", async () => {
  const log = [];
  let alive = 0;
  class Kept {
    constructor() { alive++; this.index = log.length; }
    postMessage(message) {
      log.push({ type: message.type, resolverOnly: message.payload?.resolverOnly === true });
      if (message.type === "decideF14" && message.payload?.request?.fail) {
        queueMicrotask(() => this.onmessage({ data: { id: message.id, ok: false, error: "search failed" } })); return;
      }
      queueMicrotask(() => this.onmessage({ data: { id: message.id, ok: true, value: message.type === "decideF14" ? { status: "move" }
        : message.type === "init" && message.payload?.threadedWasm ? { threaded: true } : {} } }));
    }
    terminate() { alive--; }
  }
  const f14 = (key, request = {}) => ({ sessionKey: key, type: "cc2-s2-champion", engine: { botType: "cc2-s2-champion", engineId: "cc2-s2-champion" }, request, profile: {} });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  const runtime = createStaticCc2Runtime({ WorkerType: Kept, threads: "off" });
  await runtime.decideF14(f14("r1/left"));
  await runtime.resolveInput({ request: { sessionKey: "r1/left", type: "cc2-s2-champion" } });
  assert.equal(log.filter((m) => m.type === "init").length, 2);
  await runtime.closeSessions({ sessionKeys: ["r1/left"] });
  await settle();
  // Both workers were reset (the engine's op stop, the resolver's no-op) and kept, not ended.
  assert.equal(log.filter((m) => m.type === "reset").length, 2);
  assert.equal(alive, 2);
  await runtime.prepareSessions({ sessions: [{ sessionKey: "r2/left", type: "cc2-s2-champion", f14: true }] });
  await runtime.decideF14(f14("r2/left"));
  await runtime.resolveInput({ request: { sessionKey: "r2/left", type: "cc2-s2-champion" } });
  assert.equal(log.filter((m) => m.type === "init").length, 2, "the next round took both kept workers");
  // A failed request ends the entry's workers as before.
  await assert.rejects(runtime.decideF14(f14("r2/left", { fail: true })), /search failed/);
  assert.equal(alive, 0);
  // closeSessions() without keys ends kept workers too.
  await runtime.decideF14(f14("r3/left"));
  await runtime.closeSessions({ sessionKeys: ["r3/left"] });
  await settle();
  assert.equal(alive, 1);
  await runtime.closeSessions();
  assert.equal(alive, 0);

  const originalFetch = globalThis.fetch;
  const hadIsolation = Object.hasOwn(globalThis, "crossOriginIsolated");
  const isolation = globalThis.crossOriginIsolated;
  globalThis.fetch = () => new Promise(() => {});
  globalThis.crossOriginIsolated = true;
  try {
    const threaded = createStaticCc2Runtime({ WorkerType: Kept });
    await threaded.decideF14({ ...f14("t/left"), profile: { weightOverrides: { search_batch_size: "8", search_threads: "4" } } });
    await threaded.closeSessions({ sessionKeys: ["t/left"] });
    await settle();
    assert.equal(alive, 0, "a threaded session is not kept");
  } finally {
    globalThis.fetch = originalFetch;
    if (hadIsolation) globalThis.crossOriginIsolated = isolation; else delete globalThis.crossOriginIsolated;
  }
});

test("native runtime: reuseIdleSessions keeps a round's recycled F14 session and resolution worker for the next round; off by default", async () => {
  const made = [];
  const fakeSession = () => {
    const session = { recycled: 0, closed: false, decideF14: async () => ({ status: "move" }), close: async () => { session.closed = true; },
      recycle: async () => { session.recycled++; return session; } };
    made.push(session);
    return session;
  };
  const f14 = (key) => ({ sessionKey: key, type: "cc2-s2-champion", engine: { botType: "cc2-s2-champion", engineId: "cc2-s2-champion" }, request: {}, profile: {} });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  for (const reuseIdleSessions of [undefined, true]) {
    made.length = 0;
    const runtime = createNativeInputRuntime({ ...(reuseIdleSessions ? { reuseIdleSessions } : {}), engineFor: (type) => ({ botType: type, f14Core: true }), f14SessionFor: async () => fakeSession() });
    try {
      await runtime.decideF14(f14("a/left"));
      await runtime.closeSessions({ sessionKeys: ["a/left"] });
      await settle();
      await runtime.prepareSessions({ sessions: [{ sessionKey: "b/left", type: "cc2-s2-champion", f14: true }] });
      await runtime.decideF14(f14("b/left"));
      assert.equal(made.length, reuseIdleSessions ? 1 : 2);
      assert.equal(made[0].recycled, reuseIdleSessions ? 1 : 0);
      assert.equal(made[0].closed, !reuseIdleSessions);
    } finally { await runtime.closeSessions(); }
    assert.ok(made.every((session) => session.closed), "closeSessions() ends kept and open sessions");
  }
});

test("native runtime: settleIdle waits for the resets under way, so the next round takes the kept session", async () => {
  const made = [];
  const slowSession = () => {
    const session = { decideF14: async () => ({ status: "move" }), close: async () => {},
      recycle: () => new Promise((resolve) => setTimeout(() => resolve(session), 30)) };
    made.push(session);
    return session;
  };
  const f14 = (key) => ({ sessionKey: key, type: "cc2-s2-champion", engine: { botType: "cc2-s2-champion", engineId: "cc2-s2-champion" }, request: {}, profile: {} });
  const runtime = createNativeInputRuntime({ reuseIdleSessions: true, engineFor: (type) => ({ botType: type, f14Core: true }), f14SessionFor: async () => slowSession() });
  try {
    await runtime.settleIdle();
    await runtime.decideF14(f14("a/left"));
    await runtime.decideF14(f14("a/right"));
    await runtime.closeSessions({ sessionKeys: ["a/left", "a/right"] });
    await runtime.settleIdle();
    await runtime.decideF14(f14("b/left"));
    await runtime.decideF14(f14("b/right"));
    assert.equal(made.length, 2, "both sides take a kept session");
  } finally { await runtime.closeSessions(); }
});

test("static runtime: a full close or a reset that never answers ends a worker still being reset", async () => {
  let alive = 0;
  class Stuck {
    constructor() { alive++; }
    postMessage(message) {
      if (message.type === "reset" || message.type === "close") return;
      queueMicrotask(() => this.onmessage({ data: { id: message.id, ok: true, value: message.type === "decideF14" ? { status: "move" } : {} } }));
    }
    terminate() { alive--; }
  }
  const f14 = (key) => ({ sessionKey: key, type: "cc2-s2-champion", engine: { botType: "cc2-s2-champion", engineId: "cc2-s2-champion" }, request: {}, profile: {} });
  const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const runtime = createStaticCc2Runtime({ WorkerType: Stuck, threads: "off" });
  await runtime.decideF14(f14("a/left"));
  await runtime.closeSessions({ sessionKeys: ["a/left"] });
  await settle(10);
  assert.equal(alive, 1, "the worker waits for its reset");
  await runtime.closeSessions();
  assert.equal(alive, 0);
  const slow = createStaticCc2Runtime({ WorkerType: Stuck, threads: "off", idleTimeoutMs: 30 });
  await slow.decideF14(f14("b/left"));
  await slow.closeSessions({ sessionKeys: ["b/left"] });
  await settle(80);
  assert.equal(alive, 0, "a reset slower than the idle time ends the worker");
  await slow.closeSessions();
});

test("native runtime: a full close or a reset that never answers ends a session still being reset and its worker", async () => {
  const made = [];
  const stuckSession = () => {
    let release;
    const session = { closed: false, decideF14: async () => ({ status: "move" }),
      close: async () => { session.closed = true; release(null); },
      recycle: () => new Promise((resolve) => { release = resolve; }) };
    made.push(session);
    return session;
  };
  const f14 = (key) => ({ sessionKey: key, type: "cc2-s2-champion", engine: { botType: "cc2-s2-champion", engineId: "cc2-s2-champion" }, request: {}, profile: {} });
  const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  for (const idleTimeoutMs of [60_000, 30]) {
    made.length = 0;
    const runtime = createNativeInputRuntime({ reuseIdleSessions: true, idleTimeoutMs, engineFor: (type) => ({ botType: type, f14Core: true }), f14SessionFor: async () => stuckSession() });
    await runtime.decideF14(f14("a/left"));
    await runtime.closeSessions({ sessionKeys: ["a/left"] });
    await settle(10);
    assert.equal(made[0].closed, false, "the session waits for its reset");
    if (idleTimeoutMs > 1000) await runtime.closeSessions(); else await settle(80);
    assert.equal(made[0].closed, true);
    await runtime.decideF14(f14("b/left"));
    assert.equal(made.length, 2, "the next round starts a new session");
    await runtime.closeSessions();
  }
});

test("native runtime: a reuseIdleSessions function is asked before a kept session is taken; false or a throw makes a new one", async () => {
  const made = [];
  const fakeSession = () => {
    const session = { closed: false, decideF14: async () => ({ status: "move" }), close: async () => { session.closed = true; },
      recycle: async () => session };
    made.push(session);
    return session;
  };
  const f14 = (key) => ({ sessionKey: key, type: "cc2-s2-champion", engine: { botType: "cc2-s2-champion", engineId: "cc2-s2-champion" }, request: {}, profile: {} });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  let verdict = () => true;
  const runtime = createNativeInputRuntime({ reuseIdleSessions: () => verdict(), engineFor: (type) => ({ botType: type, f14Core: true }), f14SessionFor: async () => fakeSession() });
  try {
    for (const [key, next, expected] of [["a", () => true, 1], ["b", () => false, 2], ["c", () => { throw new Error("unreadable"); }, 3], ["d", () => true, 3]]) {
      await runtime.decideF14(f14(`${key}/left`));
      await runtime.closeSessions({ sessionKeys: [`${key}/left`] });
      await settle();
      verdict = next;
      await runtime.decideF14(f14(`${key}2/left`));
      assert.equal(made.length, expected, key);
      await runtime.closeSessions({ sessionKeys: [`${key}2/left`] });
      await settle();
      verdict = () => true;
    }
    assert.deepEqual(made.map((session) => session.closed), [true, true, false]);
  } finally { await runtime.closeSessions(); }
});
