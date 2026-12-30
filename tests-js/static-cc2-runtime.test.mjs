import assert from "node:assert/strict";
import test from "node:test";

import { createStaticCc2Runtime, installStaticTransport, profileWantsThreads } from "../cc2-gui/static-host.mjs";
import { MULTITHREAD_UNAVAILABLE_EVENT } from "../cc2-gui/isolation.mjs";
import { fairComparisonBotParameters, normalizeBotParameters } from "../src-js/bot-parameters.mjs";
import { createChampionProfile } from "../src-js/champion-parameters.mjs";

// The weightOverrides MULTITHREAD ON adds to an F14-core profile (src-js/champion-parameters.mjs).
const THREADED_PROFILE = Object.freeze({ weightOverrides: Object.freeze({ search_batch_size: "8", search_threads: "4" }) });
const champion = "cc2-s2-champion";
const f14Payload = (sessionKey, profile = {}) => ({ sessionKey, type: champion, engine: { botType: champion, engineId: champion }, request: {}, profile });

/** Runs `body` with globalThis.crossOriginIsolated set; the page's background compile finds no WASM (and leaves no
 * cached module behind for later tests). */
async function withIsolation(isolated, body) {
  const hadIsolation = Object.hasOwn(globalThis, "crossOriginIsolated");
  const previousIsolation = globalThis.crossOriginIsolated, previousFetch = globalThis.fetch;
  globalThis.crossOriginIsolated = isolated;
  globalThis.fetch = async () => new Response(null, { status: 404 });
  try { return await body(); }
  finally {
    globalThis.fetch = previousFetch;
    if (hadIsolation) globalThis.crossOriginIsolated = previousIsolation; else delete globalThis.crossOriginIsolated;
  }
}

/** A fake worker class that records each message and answers it; an init offered the threaded build answers
 * `threaded: threadedStarts` (false: the worker fell back to the single-thread build). */
function recordingWorkers({ threadedStarts = true } = {}) {
  const workers = [];
  class Worker {
    constructor() { this.messages = []; this.terminated = false; workers.push(this); }
    postMessage(message) {
      this.messages.push(message);
      const value = message.type === "init" ? { threaded: Boolean(message.payload?.threadedWasm) && threadedStarts }
        : message.type === "decideF14" || message.type === "rerankF14" ? { status: "move" }
          : message.type === "suggest" ? { suggestion: { moves: [], move_info: {} } } : {};
      queueMicrotask(() => this.onmessage({ data: { id: message.id, ok: true, value } }));
    }
    terminate() { this.terminated = true; }
  }
  const engineInits = () => workers.flatMap((worker) => worker.messages)
    .filter((message) => message.type === "init" && message.payload?.resolverOnly !== true).map((message) => message.payload);
  return { Worker, workers, engineInits };
}

test('legacy INPUT champion proposes with spawn-integrity-v2 instead of calling the F14 core', async () => {
  const messages = [];
  class Worker {
    postMessage(message) {
      messages.push(message);
      queueMicrotask(() => this.onmessage({ data: { id: message.id, ok: true,
        value: message.type === 'suggest' ? { suggestion: { moves: [], move_info: {} } } : undefined } }));
    }
    terminate() {}
  }
  const runtime = createStaticCc2Runtime({ WorkerType: Worker });
  try {
    await runtime.propose({ sessionKey: 'legacy/right', engine: 'cc2-s2-champion-legacy', state: {}, selectionLimit: 512, thinkMs: null });
    assert.deepEqual(messages.map(message => message.type), ['init', 'suggest']);
    assert.equal(messages[0].payload.configUrl, './cc2-s2-spawn-integrity-substrate-v2.json');
  } finally { await runtime.closeSessions(); }
});

test('static worker preserves searched-empty evidence for the input owner', async () => {
  const moveInfo = { selections: 512, nodes: 0, candidate_values: [], extra: 'searched' };
  class EmptyWorker {
    postMessage({ id, type }) {
      queueMicrotask(() => this.onmessage({ data: type === 'suggest'
        ? { id, ok: false, error: 'CC2 returned no suggested move', suggestionReceived: true, moveInfo }
        : { id, ok: true } }));
    }
    terminate() {}
  }
  const runtime = createStaticCc2Runtime({ WorkerType: EmptyWorker });
  try {
    await assert.rejects(runtime.propose({ sessionKey: 'empty/right', engine: 'cc2-s2-f14', state: {}, selectionLimit: 512, thinkMs: null }), error => {
      assert.equal(error.suggestionReceived, true);
      assert.deepEqual(error.moveInfo, moveInfo);
      return true;
    });
  } finally { await runtime.closeSessions(); }
});

test("input resolution waits for an initializing worker and propagates init failure", async () => {
  for (const fail of [false, true]) {
    let finish;
    const messages = [];
    class DeferredWorker {
      postMessage(message) {
        messages.push(message.type);
        const reply = () => this.onmessage({ data: { id: message.id, ok: !(fail && message.type === 'init'),
          error: 'initialization failed', value: message.type === 'resolveInput' ? { status: 'planned' } : {} } });
        // The engine worker's init is held; the resolution-only worker answers at once.
        if (message.type === 'init' && message.payload?.resolverOnly !== true) finish = reply;
        else queueMicrotask(reply);
      }
      terminate() {}
    }
    const runtime = createStaticCc2Runtime({ WorkerType: DeferredWorker });
    const proposed = runtime.propose({ sessionKey: 'test', engine: 'cc2-s2-f14', state: {}, selectionLimit: 512, thinkMs: null });
    const resolved = runtime.resolveInput({ request: { sessionKey: 'test', type: 'cc2-s2-f14' } });
    const settled = Promise.allSettled([proposed, resolved]);
    // The engine worker's init goes out at once (it uses the page's compiled module only when one is already ready).
    for (let turn = 0; turn < 100 && messages.length === 0; turn++) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(messages, ['init']);
    finish();
    const outcomes = await settled;
    assert.ok(outcomes.every(outcome => outcome.status === (fail ? 'rejected' : 'fulfilled')));
    if (!fail) assert.equal(outcomes[1].value.status, 'planned');
    else assert.ok(outcomes.every(outcome => /initialization failed/.test(outcome.reason.message)));
    await runtime.closeSessions();
  }
});
import { createGame, toS2GuiState } from "../cc2-gui/game.mjs";
import { guiStateToCanonical } from "../src-js/gui-state.mjs";
import { createS2AmountOnlyDecisionRequest } from "../src-js/s2-amount-only-decision-state.mjs";

test('reset during static worker initialization closes its late result', async () => {
  let worker;
  let initialization;
  class DelayedWorker {
    constructor() { worker = this; this.terminated = false; }
    postMessage(message) { if (message.type === 'init') initialization = message; }
    terminate() { this.terminated = true; }
  }
  const runtime = createStaticCc2Runtime({ WorkerType: DelayedWorker });
  const pending = runtime.propose({ sessionKey: 'input-old/right', engine: 'cc2-s2-f14', state: {}, selectionLimit: 512, thinkMs: null });
  // Closing while the worker starts ends it at once (no wait for its init reply); a late reply changes nothing.
  const rejected = assert.rejects(pending, /replaced during initialization|session is closed/);
  for (let turn = 0; turn < 100 && initialization === undefined; turn++) await new Promise((resolve) => setImmediate(resolve));
  await runtime.closeSessions({ sessionKeys: ['input-old/right'] });
  worker.onmessage({ data: { id: initialization.id, ok: true } });
  await rejected;
  assert.equal(worker.terminated, true);
});

function qualifiedResolution(sessionKey) {
  return createS2AmountOnlyDecisionRequest({
    sessionKey,
    state: guiStateToCanonical(toS2GuiState(createGame(73001))),
    moves: [{}],
    type: "cc2-s2-champion",
    engine: { botType: "cc2-s2-champion", engineId: "cc2-s2-champion" },
  });
}

test("static CC2 runtime sends suggest and resolve through one retained worker", async () => {
  const workers = [];
  const messages = [];
  const expectedResolution = { status: "degraded", transition: { legality: { legal: true } } };
  class FakeWorker {
    constructor() {
      this.terminated = false;
      workers.push(this);
    }
    postMessage(message) {
      messages.push(structuredClone(message));
      queueMicrotask(() => {
        const value = message.type === "suggest"
          ? { suggestion: { moves: [], move_info: {} }, peakMemoryBytes: 65536 }
          : message.type === "resolve" ? expectedResolution : undefined;
        this.onmessage({ data: { id: message.id, ok: true, value } });
      });
    }
    terminate() { this.terminated = true; }
  }

  const runtime = createStaticCc2Runtime({ WorkerType: FakeWorker, idleTimeoutMs: 60_000 });
  const input = { sessionKey: "left", engine: "cc2-s2-champion", state: {}, selectionLimit: 512, thinkMs: null };
  await runtime.propose(input);
  await runtime.propose(input);
  const resolution = qualifiedResolution("left");
  const resolved = await runtime.resolve(resolution);
  assert.equal(workers.length, 1);
  assert.equal(workers[0].terminated, false);
  assert.deepEqual(resolved, expectedResolution);
  assert.deepEqual(messages.map(({ type }) => type), ["init", "suggest", "suggest", "resolve"]);
  assert.deepEqual(messages.at(-1).payload, resolution);

  // Closing the round's session resets the worker (op stop) and keeps it for the next session; a full close ends it.
  await runtime.closeSessions({ sessionKeys: ["left"] });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(workers[0].terminated, false);
  assert.equal(messages.at(-1).type, "reset");
  await runtime.closeSessions();
  assert.equal(workers[0].terminated, true);
  assert.equal(messages.at(-1).type, "close");
});

test("static CC2 runtime starts a champion worker for decideF14 and forwards identity", async () => {
  const messages = [];
  class FakeWorker {
    postMessage(message) {
      messages.push(structuredClone(message));
      queueMicrotask(() => this.onmessage({ data: {
        id: message.id, ok: true,
        value: message.type === "decideF14" ? { type: "f14_decision", status: "move" } : {},
      } }));
    }
    terminate() {}
  }
  const runtime = createStaticCc2Runtime({ WorkerType: FakeWorker });
  const payload = {
    sessionKey: "champion", type: "cc2-s2-champion",
    engine: { botType: "cc2-s2-champion", engineId: "cc2-s2-champion" },
    request: { type: "f14_decide", requestId: "test" },
    profile: { profileId: "f14-amount-only-compat-b/1" },
  };
  try {
    const response = await runtime.decideF14(payload);
    assert.deepEqual(response, { type: "f14_decision", status: "move" });
    assert.deepEqual(messages.map(({ type }) => type), ["init", "decideF14"]);
    assert.deepEqual(messages.at(-1).payload, payload);
  } finally { await runtime.closeSessions(); }
});

test("static CC2 runtime reuses a session key for the champion after another bot", async () => {
  const messages = [];
  class FakeWorker {
    postMessage(message) {
      messages.push(structuredClone(message));
      queueMicrotask(() => this.onmessage({ data: {
        id: message.id, ok: true,
        value: message.type === "decideF14" ? { type: "f14_decision", status: "move" }
          : message.type === "suggest" ? { moves: [] } : {},
      } }));
    }
    terminate() {}
  }
  const runtime = createStaticCc2Runtime({ WorkerType: FakeWorker });
  try {
    // The analysis deck asks F14 first, then the champion, on the same key.
    await runtime.propose({ sessionKey: "analysis", engine: "cc2-s2-f14", state: {}, selectionLimit: null, thinkMs: 100 });
    const response = await runtime.decideF14({ sessionKey: "analysis", type: "cc2-s2-champion",
      engine: { botType: "cc2-s2-champion", engineId: "cc2-s2-champion" }, request: {}, profile: {} });
    assert.equal(response.status, "move");
    assert.deepEqual(messages.filter(({ type }) => type === "init").map(({ payload }) => payload.engine),
      ["cc2-s2-f14", "cc2-s2-champion"]);
    await assert.rejects(runtime.decideF14({ sessionKey: "analysis", type: "cc2-s2-champion",
      engine: { botType: "cc2-s2-champion", engineId: "other" }, request: {}, profile: {} }), /identity mismatch/);
  } finally { await runtime.closeSessions(); }
});

test("static runtime forwards native-order Raw/chouhy requests to the worker", async () => {
  const messages = [];
  class FakeWorker {
    postMessage(message) {
      messages.push(message);
      queueMicrotask(() => this.onmessage({ data: { id: message.id, ok: true, value: {} } }));
    }
    terminate() {}
  }
  const runtime = createStaticCc2Runtime({ WorkerType: FakeWorker });
  try {
    for (const type of ["cc2-raw", "cc2-chouhy"]) {
      await runtime.propose({ sessionKey: type, engine: type, state: {}, selectionLimit: 512 });
      const request = { ...qualifiedResolution(type), id: "cc2-input-decision-request/1",
        type, engine: { botType: type, engineId: type } };
      await runtime.resolve(request);
      assert.deepEqual(messages.at(-1).payload, request);
    }
  } finally { await runtime.closeSessions(); }
});

test("static CC2 runtime replaces a worker when its engine configuration changes", async () => {
  const workers = [];
  class FakeWorker {
    constructor() { this.terminated = false; workers.push(this); }
    postMessage(message) {
      queueMicrotask(() => this.onmessage({
        data: { id: message.id, ok: true, value: message.type === "suggest" ? { suggestion: { moves: [] } } : undefined },
      }));
    }
    terminate() { this.terminated = true; }
  }
  const runtime = createStaticCc2Runtime({ WorkerType: FakeWorker });
  await runtime.propose({ sessionKey: "right", engine: "cc2-s2-champion", state: {}, selectionLimit: 512, thinkMs: null });
  await runtime.propose({ sessionKey: "right", engine: "cc2-chouhy", state: {}, selectionLimit: 512, thinkMs: null });
  assert.equal(workers.length, 2);
  assert.equal(workers[0].terminated, true);
  await runtime.closeSessions();
  assert.equal(workers[1].terminated, true);
});

test("static CC2 runtime rejects mismatched resolution identities without discarding the session", async () => {
  const workers = [];
  const messages = [];
  class FakeWorker {
    constructor() { this.terminated = false; workers.push(this); }
    postMessage(message) {
      messages.push(structuredClone(message));
      queueMicrotask(() => this.onmessage({ data: {
        id: message.id,
        ok: true,
        value: message.type === "suggest"
          ? { suggestion: { moves: [] } }
          : message.type === "resolve" ? { status: "degraded" } : undefined,
      } }));
    }
    terminate() { this.terminated = true; }
  }

  const runtime = createStaticCc2Runtime({ WorkerType: FakeWorker });
  await runtime.propose({ sessionKey: "right", engine: "cc2-s2-champion", state: {}, selectionLimit: 512, thinkMs: null });
  const resolveInput = qualifiedResolution("right");

  await assert.rejects(
    runtime.resolve({
      ...resolveInput,
      type: "cc2-chouhy",
      engine: { botType: "cc2-chouhy", engineId: "cc2-chouhy" },
    }),
    /engine identity mismatch/,
  );
  await assert.rejects(
    runtime.resolve({
      ...resolveInput,
      engine: { botType: "cc2-s2-champion", engineId: "cc2-chouhy" },
    }),
    /engine identity mismatch/,
  );
  assert.equal(workers[0].terminated, false);
  assert.deepEqual(messages.map(({ type }) => type), ["init", "suggest"]);

  assert.deepEqual(await runtime.resolve(resolveInput), { status: "degraded" });
  assert.equal(messages.at(-1).type, "resolve");
  await runtime.closeSessions();
});

test("static CC2 runtime rejects a forbidden resolve envelope before posting it", async () => {
  const messages = [];
  class FakeWorker {
    postMessage(message) {
      messages.push(structuredClone(message));
      queueMicrotask(() => this.onmessage({ data: {
        id: message.id, ok: true, value: message.type === "suggest" ? { suggestion: { moves: [] } } : undefined,
      } }));
    }
    terminate() {}
  }
  const runtime = createStaticCc2Runtime({ WorkerType: FakeWorker });
  await runtime.propose({ sessionKey: "left", engine: "cc2-s2-champion", state: {}, selectionLimit: 512, thinkMs: null });
  const invalid = structuredClone(qualifiedResolution("left"));
  invalid.decision.incoming.garbage = { packets: [{ packetId: 1 }] };
  await assert.rejects(runtime.resolve(invalid), /forbidden garbage/);
  assert.deepEqual(messages.map(({ type }) => type), ["init", "suggest"]);
  await runtime.closeSessions();
});

test("static CC2 runtime discards a worker after resolution rejection and recreates it", async () => {
  const workers = [];
  class FakeWorker {
    constructor() {
      this.messages = [];
      this.terminated = false;
      workers.push(this);
    }
    postMessage(message) {
      this.messages.push(structuredClone(message));
      queueMicrotask(() => {
        const rejectedResolution = this === workers[0] && message.type === "resolve";
        this.onmessage({ data: rejectedResolution
          ? { id: message.id, ok: false, error: "resolution failed" }
          : {
              id: message.id,
              ok: true,
              value: message.type === "suggest" ? { suggestion: { moves: [] } } : undefined,
            } });
      });
    }
    terminate() { this.terminated = true; }
  }

  const runtime = createStaticCc2Runtime({ WorkerType: FakeWorker });
  const proposal = { sessionKey: "right", engine: "cc2-s2-champion", state: {}, selectionLimit: 512, thinkMs: null };
  await runtime.propose(proposal);
  await assert.rejects(runtime.resolve(qualifiedResolution("right")), /resolution failed/);
  assert.equal(workers[0].terminated, true);
  assert.deepEqual(workers[0].messages.map(({ type }) => type), ["init", "suggest", "resolve", "close"]);

  await runtime.propose(proposal);
  assert.equal(workers.length, 2);
  assert.equal(workers[1].terminated, false);
  await runtime.closeSessions();
  assert.equal(workers[1].terminated, true);
});

test("closing a static CC2 session rejects its pending resolution", async () => {
  const workers = [];
  class FakeWorker {
    constructor() {
      this.messages = [];
      this.terminated = false;
      workers.push(this);
    }
    postMessage(message) {
      this.messages.push(structuredClone(message));
      if (message.type === "resolve" || message.type === "close") return;
      queueMicrotask(() => this.onmessage({ data: {
        id: message.id,
        ok: true,
        value: message.type === "suggest" ? { suggestion: { moves: [] } } : undefined,
      } }));
    }
    terminate() { this.terminated = true; }
  }

  const runtime = createStaticCc2Runtime({ WorkerType: FakeWorker });
  await runtime.propose({ sessionKey: "left", engine: "cc2-s2-champion", state: {}, selectionLimit: 512, thinkMs: null });
  const pending = runtime.resolve(qualifiedResolution("left"));
  const rejection = assert.rejects(pending, /worker session is closed/);
  assert.equal(workers[0].messages.at(-1).type, "resolve");

  // The round's close rejects the waiting resolve at once and resets the worker for the next session; its late answer
  // would find no waiter. A full close ends the worker.
  await runtime.closeSessions({ sessionKeys: ["left"] });
  await rejection;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(workers[0].terminated, false);
  assert.deepEqual(workers[0].messages.map(({ type }) => type), ["init", "suggest", "resolve", "reset"]);
  await runtime.closeSessions();
  assert.equal(workers[0].terminated, true);
  assert.deepEqual(workers[0].messages.map(({ type }) => type), ["init", "suggest", "resolve", "reset", "close"]);
});

test("INPUT plans resolve on a resolution-only worker, so the engine worker's search never delays them", async () => {
  const workers = [];
  class FakeWorker {
    constructor() { this.messages = []; workers.push(this); }
    postMessage(message) {
      this.messages.push(message);
      queueMicrotask(() => this.onmessage({ data: { id: message.id, ok: true,
        value: message.type === "resolveInput" ? { status: "planned" } : message.type === "decideF14" ? { status: "move" } : {} } }));
    }
    terminate() { this.terminated = true; }
  }
  const runtime = createStaticCc2Runtime({ WorkerType: FakeWorker });
  const type = "cc2-s2-champion";
  await runtime.decideF14({ sessionKey: "right", type, engine: { botType: type, engineId: type }, request: {}, profile: {} });
  assert.equal((await runtime.resolveInput({ request: { sessionKey: "right", type } })).status, "planned");
  assert.equal((await runtime.resolveInput({ request: { sessionKey: "right", type } })).status, "planned");
  assert.equal(workers.length, 2);
  const [engineWorker, resolver] = workers;
  assert.deepEqual(engineWorker.messages.map(({ type: kind }) => kind), ["init", "decideF14"]);
  assert.deepEqual(resolver.messages.map(({ type: kind }) => kind), ["init", "resolveInput", "resolveInput"]);
  assert.deepEqual(resolver.messages[0].payload, { engine: type, resolverOnly: true });
  await runtime.closeSessions();
  assert.ok(workers.every((worker) => worker.terminated));
});

test("the threaded WASM is offered only to an F14-core session whose profile asks for threads, on a cross-origin isolated page, never with threads off", async () => {
  // Safety boundary for the threaded build (src-js/cc2-wasm-threads.mjs): without isolation SharedArrayBuffer is
  // unavailable, so the worker must get no threaded artifact and keep the import-free cold_clear_2_s2.wasm. A session
  // with MULTITHREAD OFF keeps the import-free build on an isolated page too (the hosted GUI is always isolated).
  const initPayload = ({ isolated, threads, call }) => withIsolation(isolated, async () => {
    const { Worker, engineInits } = recordingWorkers();
    const runtime = createStaticCc2Runtime({ WorkerType: Worker, ...(threads ? { threads } : {}) });
    try { await call(runtime); } finally { await runtime.closeSessions(); }
    return engineInits()[0];
  });
  const decide = (profile) => (runtime) => runtime.decideF14(f14Payload("t/right", profile));
  const threadedChampion = await initPayload({ isolated: true, call: decide(THREADED_PROFILE) });
  assert.equal(threadedChampion.threadedWasm, "./cold_clear_2_s2_threads.wasm");
  assert.equal(threadedChampion.wasm, "./cold_clear_2_s2.wasm");
  for (const [label, options] of [["MULTITHREAD off", { isolated: true, call: decide({}) }],
    ["not isolated", { isolated: false, call: decide(THREADED_PROFILE) }],
    ["threads off", { isolated: true, threads: "off", call: decide(THREADED_PROFILE) }],
    ["propose (no F14 profile)", { isolated: true, call: (runtime) => runtime.propose({ sessionKey: "t/right", engine: champion, state: {}, selectionLimit: 512, thinkMs: null }) }],
    ["not an F14-core bot", { isolated: true, call: (runtime) => runtime.propose({ sessionKey: "t/right", engine: "cc2-raw", state: {}, selectionLimit: 512, thinkMs: null }) }]]) {
    const payload = await initPayload(options);
    assert.equal(payload.threadedWasm, undefined, label);
  }
});

test("the threads a profile asks for come from the effective parameters: MULTITHREAD ON asks, OFF and FAIR COMPARISON do not", () => {
  const on = normalizeBotParameters(champion, { multithreadEnabled: true });
  assert.equal(profileWantsThreads(createChampionProfile(on, champion)), true);
  assert.equal(profileWantsThreads(createChampionProfile(normalizeBotParameters(champion, {}), champion)), false);
  assert.equal(profileWantsThreads(createChampionProfile(fairComparisonBotParameters(champion, on), champion)), false);
});

test("a session's WASM build follows its profile: switching MULTITHREAD on the same key starts a worker of the other build", async () => {
  await withIsolation(true, async () => {
    const { Worker, workers, engineInits } = recordingWorkers();
    const runtime = createStaticCc2Runtime({ WorkerType: Worker });
    try {
      await runtime.decideF14(f14Payload("k/left"));
      await runtime.decideF14(f14Payload("k/left", THREADED_PROFILE));
      await runtime.decideF14(f14Payload("k/left", THREADED_PROFILE));
      await runtime.decideF14(f14Payload("k/left"));
      assert.deepEqual(engineInits().map((init) => init.threadedWasm ?? null),
        [null, "./cold_clear_2_s2_threads.wasm", null], "OFF, then ON (kept for the next ON decision), then OFF again");
      assert.deepEqual(workers.map((worker) => worker.terminated), [true, true, false]);
      // A speculation or rerank under the other build's profile is refused instead of running on this worker.
      await assert.rejects(runtime.speculateF14(f14Payload("k/left", THREADED_PROFILE)), /speculation is unavailable/);
      await assert.rejects(runtime.rerankF14(f14Payload("k/left", THREADED_PROFILE)), /identity mismatch/);
    } finally { await runtime.closeSessions(); }
  });
});

test("left and right sides with MULTITHREAD ON and OFF each get their own build, and a kept OFF worker never serves an ON round", async () => {
  await withIsolation(true, async () => {
    const { Worker, engineInits } = recordingWorkers();
    const runtime = createStaticCc2Runtime({ WorkerType: Worker });
    try {
      await runtime.prepareSessions({ sessions: [{ sessionKey: "r1/left", type: champion, f14: true, threaded: true },
        { sessionKey: "r1/right", type: champion, f14: true, threaded: false }] });
      await runtime.decideF14(f14Payload("r1/left", THREADED_PROFILE));
      await runtime.decideF14(f14Payload("r1/right"));
      assert.deepEqual(engineInits().map((init) => init.threadedWasm ?? null), ["./cold_clear_2_s2_threads.wasm", null],
        "each prepared session served its side's first decision");
      // The round's close keeps the OFF worker (threaded workers are ended); the next round has both sides ON.
      await runtime.closeSessions({ sessionKeys: ["r1/left", "r1/right"] });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await runtime.decideF14(f14Payload("r2/left", THREADED_PROFILE));
      await runtime.decideF14(f14Payload("r2/right", THREADED_PROFILE));
      assert.deepEqual(engineInits().slice(2).map((init) => init.threadedWasm ?? null),
        ["./cold_clear_2_s2_threads.wasm", "./cold_clear_2_s2_threads.wasm"]);
      // A prepared session of the wrong build is replaced by the first decision.
      await runtime.prepareSessions({ sessions: [{ sessionKey: "r3/left", type: champion, f14: true, threaded: false }] });
      await runtime.decideF14(f14Payload("r3/left", THREADED_PROFILE));
      assert.equal(engineInits().at(-1).threadedWasm, "./cold_clear_2_s2_threads.wasm");
    } finally { await runtime.closeSessions(); }
  });
});

test("a threaded session that comes up on the single-thread build tells the page, and the next session offers the threaded build again", async () => {
  const events = [];
  const previousDispatch = globalThis.dispatchEvent;
  globalThis.dispatchEvent = (event) => { events.push(event.type); return true; };
  try {
    await withIsolation(true, async () => {
      const { Worker, engineInits } = recordingWorkers({ threadedStarts: false });
      const runtime = createStaticCc2Runtime({ WorkerType: Worker });
      try {
        assert.equal((await runtime.decideF14(f14Payload("f/left", THREADED_PROFILE))).status, "move", "the round keeps running");
        assert.deepEqual(events, [MULTITHREAD_UNAVAILABLE_EVENT]);
        await runtime.decideF14(f14Payload("f/left"));
        assert.equal(events.length, 1, "an OFF session sends nothing");
        await runtime.closeSessions();
        await runtime.decideF14(f14Payload("g/left", THREADED_PROFILE));
        assert.equal(engineInits().at(-1).threadedWasm, "./cold_clear_2_s2_threads.wasm");
        assert.equal(events.length, 2);
        // A round's named close keeps workers for the next round, but not one that fell back: the next threaded round
        // starts a new worker, offers the threaded build again, and tells the page again.
        await runtime.closeSessions({ sessionKeys: ["g/left"] });
        await new Promise((resolve) => setTimeout(resolve, 10));
        const before = engineInits().length;
        await runtime.decideF14(f14Payload("h/left", THREADED_PROFILE));
        assert.equal(engineInits().length, before + 1, "the fallen-back worker was not reused");
        assert.equal(engineInits().at(-1).threadedWasm, "./cold_clear_2_s2_threads.wasm");
        assert.equal(events.length, 3);
      } finally { await runtime.closeSessions(); }
    });
  } finally {
    if (previousDispatch === undefined) delete globalThis.dispatchEvent; else globalThis.dispatchEvent = previousDispatch;
  }
});

/** Threaded workers that leave every search unanswered until `trap()`, beside single-thread ones that answer; `trap` reports as
 * the search thread ("main", the worker's own answer) or as a helper ("helper", over the channel the page gave the worker). */
function trappingWorkers({ singleThreadStarts = () => true } = {}) {
  const workers = [];
  class Worker {
    constructor() { this.messages = []; this.terminated = false; workers.push(this); }
    get threaded() { return Boolean(this.messages[0].payload.threadedWasm); }
    postMessage(message) {
      this.messages.push(structuredClone(message));
      if (this.threaded && message.type !== "init") return;
      const ok = message.type !== "init" || this.threaded || singleThreadStarts();
      if (ok === null) return; // still starting
      queueMicrotask(() => this.onmessage({ data: { id: message.id, ok, error: "no single-thread build", value: message.type === "init" ? { threaded: this.threaded }
        : { status: "move", from: message.type } } }));
    }
    trap(where) {
      if (where === "main") this.onmessage({ data: { id: this.messages.at(-1).id, ok: false, error: "memory access out of bounds", threadFault: true } });
      else { const channel = new BroadcastChannel(this.messages[0].payload.threadedFaultChannel); channel.postMessage("CC2 WASM thread 2 failed: memory access out of bounds"); channel.close(); }
    }
    terminate() { this.terminated = true; }
  }
  const kinds = () => workers.map((worker) => [worker.threaded, worker.terminated, worker.messages.map(({ type }) => type)]);
  return { Worker, workers, kinds };
}
async function quietly(body) {
  const warn = console.warn, warnings = [];
  console.warn = (text) => warnings.push(text);
  try { return await withIsolation(true, () => body(warnings)); } finally { console.warn = warn; }
}
const until = async (condition) => { for (let turn = 0; turn < 200 && !condition(); turn++) await new Promise((resolve) => setTimeout(resolve, 5)); assert.ok(condition()); };

for (const where of ["main", "helper"]) test(`a trap in a threaded search (${where} thread) ends its worker, and one single-thread worker is asked everything that waited, in order`, async () => {
  await quietly(async (warnings) => {
    const { Worker, workers, kinds } = trappingWorkers();
    const runtime = createStaticCc2Runtime({ WorkerType: Worker });
    try {
      await runtime.prepareSessions({ sessions: [{ sessionKey: "t/right", type: champion, f14: true, threaded: true }] });
      const engines = () => workers.filter((worker) => worker.messages[0].payload.resolverOnly !== true);
      // The next piece's search is under way when the piece's own request arrives, as in an INPUT match.
      const waiting = [runtime.speculateF14({ ...f14Payload("t/right", THREADED_PROFILE), inputSpeculation: true }), runtime.rerankF14(f14Payload("t/right", THREADED_PROFILE))];
      await until(() => engines()[0].messages.length === 3);
      engines()[0].trap(where);
      assert.deepEqual((await Promise.all(waiting)).map(({ from }) => from), ["speculateInputF14", "rerankF14"]);
      await runtime.decideF14(f14Payload("t/right", THREADED_PROFILE));
      const [stuck, replacement] = engines();
      assert.equal(engines().length, 2);
      assert.deepEqual([stuck.terminated, stuck.messages.map(({ type }) => type)], [true, ["init", "speculateInputF14", "rerankF14"]]);
      assert.deepEqual([replacement.terminated, replacement.messages.map(({ type }) => type)], [false, ["init", "speculateInputF14", "rerankF14", "decideF14"]]);
      assert.deepEqual(replacement.messages.slice(1, 3).map(({ payload }) => payload), stuck.messages.slice(1).map(({ payload }) => payload));
      assert.equal(warnings.length, 1);
      // The next round does not get this worker: it starts the threaded build again.
      await runtime.closeSessions({ sessionKeys: ["t/right"] });
      assert.equal(replacement.terminated, true);
      const next = runtime.decideF14(f14Payload("u/right", THREADED_PROFILE)).catch(() => {});
      await until(() => engines().length === 3 && engines()[2].messages.length === 2);
      assert.equal(engines()[2].threaded, true);
      await runtime.closeSessions(); await next;
      assert.ok(kinds().every(([, terminated]) => terminated));
    } finally { await runtime.closeSessions(); }
  });
});

test("a trapped session whose single-thread worker cannot start fails its request, and the next request starts over", async () => {
  await quietly(async () => {
    let starts = false;
    const { Worker, workers, kinds } = trappingWorkers({ singleThreadStarts: () => starts });
    const runtime = createStaticCc2Runtime({ WorkerType: Worker });
    try {
      for (const expected of [/no single-thread build/, null]) {
        const from = workers.length, asked = runtime.decideF14(f14Payload("t/right", THREADED_PROFILE));
        const settled = asked.then(() => null, (error) => error);
        await until(() => workers[from]?.messages.length === 2);
        workers[from].trap("main");
        const error = await settled;
        if (expected === null) assert.equal(error, null); else assert.match(error.message, expected);
        starts = true;
      }
      assert.deepEqual(kinds(), [[true, true, ["init", "decideF14"]], [false, true, ["init"]], [true, true, ["init", "decideF14"]], [false, false, ["init", "decideF14"]]]);
    } finally { await runtime.closeSessions(); }
  });
});

test("a round closed while the single-thread worker starts leaves no worker behind", async () => {
  await quietly(async () => {
    const { Worker, workers, kinds } = trappingWorkers({ singleThreadStarts: () => null });
    const runtime = createStaticCc2Runtime({ WorkerType: Worker });
    const asked = assert.rejects(runtime.decideF14(f14Payload("t/right", THREADED_PROFILE)), /closed|replaced/);
    await until(() => workers[0]?.messages.length === 2);
    workers[0].trap("main");
    await until(() => workers[1]?.messages.length === 1);
    await runtime.closeSessions({ sessionKeys: ["t/right"] });
    await asked;
    await runtime.closeSessions();
    assert.ok(kinds().every(([, terminated]) => terminated));
  });
});

test("with MULTITHREAD OFF the worker gets the same messages as before, and an error is not asked again", async () => {
  await quietly(async (warnings) => {
    const workers = [];
    class Worker {
      constructor() { this.messages = []; workers.push(this); }
      postMessage(message) {
        this.messages.push(structuredClone(message));
        queueMicrotask(() => this.onmessage({ data: message.type === "init" ? { id: message.id, ok: true, value: { threaded: false } } : { id: message.id, ok: false, error: "memory access out of bounds" } }));
      }
      terminate() { this.terminated = true; }
    }
    const runtime = createStaticCc2Runtime({ WorkerType: Worker }), payload = f14Payload("t/right");
    await assert.rejects(runtime.decideF14(payload), /memory access out of bounds/);
    assert.equal(workers.length, 1);
    assert.deepEqual(workers[0].messages.slice(0, 2), [{ id: 1, type: "init", payload: { engine: champion, wasm: "./cold_clear_2_s2.wasm",
      configUrl: "./cc2-s2-spawn-integrity-substrate-v2.json", selectionLimit: null, searchSeed: "5994928009864282113" } }, { id: 2, type: "decideF14", payload }]);
    assert.deepEqual([workers[0].terminated, warnings], [true, []]);
    await runtime.closeSessions();
  });
});

test("a cross-origin isolated page compiles the threaded WASM once and hands later threaded workers the module and its memory limits", async () => {
  // (module (import "env" "memory" (memory 1 2 shared))): the memory limits are read from the bytes, not the module.
  const bytes = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 2, 0x10, 1, 3, 0x65, 0x6e, 0x76, 6, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 2, 3, 1, 2]);
  const fetched = [];
  const payloads = [];
  class Worker {
    postMessage(message) {
      if (message.type === "init") payloads.push(message.payload);
      queueMicrotask(() => this.onmessage({ data: { id: message.id, ok: true, value: message.type === "init" ? { threaded: true }
        : message.type === "suggest" ? { suggestion: { moves: [], move_info: {} } } : undefined } }));
    }
    terminate() {}
  }
  const previousFetch = globalThis.fetch, previousIsolated = globalThis.crossOriginIsolated;
  globalThis.fetch = async (url) => {
    fetched.push(String(url));
    return String(url).endsWith("/cold_clear_2_s2_threads.wasm") ? new Response(bytes) : new Response(null, { status: 404 });
  };
  globalThis.crossOriginIsolated = true;
  const runtime = createStaticCc2Runtime({ WorkerType: Worker });
  const propose = (sessionKey) => runtime.decideF14(f14Payload(sessionKey, THREADED_PROFILE));
  try {
    await propose("first/right");
    for (let k = 0; k < 50 && fetched.length === 0; k++) await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await runtime.closeSessions({ sessionKeys: ["first/right"] });
    await propose("second/right");
  } finally {
    await runtime.closeSessions();
    globalThis.fetch = previousFetch;
    if (previousIsolated === undefined) delete globalThis.crossOriginIsolated; else globalThis.crossOriginIsolated = previousIsolated;
  }
  assert.equal(payloads.length, 2);
  // The first worker starts before the compile is ready and fetches the build itself, as before.
  assert.equal(payloads[0].threadedWasm, "./cold_clear_2_s2_threads.wasm");
  assert.equal("threadedWasmModule" in payloads[0], false);
  assert.equal(payloads[1].threadedWasm, "./cold_clear_2_s2_threads.wasm");
  assert.ok(payloads[1].threadedWasmModule instanceof WebAssembly.Module);
  assert.deepEqual(payloads[1].threadedMemoryLimits, { initial: 1, maximum: 2, shared: true });
  // A threaded worker never gets the single-thread module (it loads that one only as its own fallback).
  assert.equal("wasmModule" in payloads[1], false);
  assert.deepEqual(fetched.map((url) => url.slice(url.lastIndexOf("/") + 1)), ["cold_clear_2_s2_threads.wasm"]);
});

test("the static transport answers the GUI's own calls without Request and Response objects, with the same JSON values", async () => {
  const previousWindow = globalThis.window;
  const nativeCalls = [];
  globalThis.window = { fetch: async (input) => { nativeCalls.push(String(input)); return new Response("native"); },
    addEventListener() {}, location: { href: "https://pages.test/s2-bot-lab/" } };
  try {
    installStaticTransport();
    const json = { "content-type": "application/json" };
    const calls = [
      ["/api/bots", undefined],
      ["/api/placement-geometry", undefined],
      ["/api/simple-s2", { method: "POST", headers: json, body: JSON.stringify({ state: toS2GuiState(createGame(42)), n: 2 }) }],
      ["/api/input-match/step", { method: "POST", headers: json, body: JSON.stringify({ sessionId: "missing", frame: 1 }) }],
      ["/api/replay/import", { method: "POST", headers: { "content-type": "text/plain; charset=utf-8" }, body: "not a replay" }],
      ["/api/nope", { method: "POST", headers: json, body: "{}" }],
    ];
    for (const [path, init] of calls) {
      const direct = await window.fetch(path, init);
      // A URL object takes the general path: a Request, its text, a Response.
      const general = await window.fetch(new URL(path, "https://pages.test/"), init);
      assert.equal(direct instanceof Response, false, path);
      assert.equal(general instanceof Response, true, path);
      assert.deepEqual([direct.status, direct.ok], [general.status, general.ok], path);
      assert.deepEqual(await direct.json(), await general.json(), path);
    }
    // A JSON POST without a body fails the same way on both paths (request.text() reads "").
    await assert.rejects(window.fetch("/api/simple-s2", { method: "POST", headers: json }), SyntaxError);
    await assert.rejects(window.fetch(new URL("/api/simple-s2", "https://pages.test/"), { method: "POST", headers: json }), SyntaxError);
    assert.deepEqual(nativeCalls, []);
    await window.fetch("https://pages.test/s2-bot-lab/og-image.png");
    assert.deepEqual(nativeCalls, ["https://pages.test/s2-bot-lab/og-image.png"]);
  } finally {
    if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow;
  }
});
