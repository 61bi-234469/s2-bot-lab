import { createGuiRequestHandlers } from "../src-js/gui-request-handlers.mjs";
import { inputDecisionFingerprint as amountOnlyDecisionFingerprint } from "../src-js/input-decision-request.mjs";
import { compileSpikeWasm, createSpikeWorkerPool, webWorkerSpikePort } from "../src-js/spike-wasm-client.mjs";
import { importedMemoryLimits } from "../src-js/cc2-wasm-threads.mjs";
import { BOT_ID, BOT_LABEL, SCREEN_NETWORK } from "../src-js/nn-analysis-request.mjs";
import { ARM, SETTINGS } from "../src-js/nn-search-bridge.mjs";
import { MULTITHREAD_UNAVAILABLE_EVENT } from "./isolation.mjs";
import { EXPERIMENTAL_BOT_PARAMETER_DEFINITIONS } from "../src-js/bot-parameters.mjs";
import { createNnClient, downloadSize } from "./nn-analysis.mjs";
import { createNnMatchBot } from "./nn-match.mjs";

let installed = false;

/** Install the Pages transport before the GUI performs its first capability request. */
export function installStaticTransport() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  // Read by cc2-gui/isolation.mjs: only the static host needs a cross-origin isolated page for MULTITHREAD.
  globalThis.__CC2_STATIC_HOST__ = true;
  const nativeFetch = window.fetch.bind(window);
  const wasmAvailable = typeof Worker === "function" && typeof WebAssembly === "object";
  const cc2 = wasmAvailable ? createStaticCc2Runtime() : null;
  const handlers = createGuiRequestHandlers({ cc2, rgSpikePool: wasmAvailable ? createStaticRgSpikePool() : null,
    nnAnalysis: wasmAvailable ? createStaticNnAnalysis() : null, networkBot: wasmAvailable ? createStaticNnMatchBot() : null });
  window.addEventListener("pagehide", () => { void cc2?.closeSessions(); void handlers.dispose?.(); }, { once: true });
  window.fetch = async (input, init) => {
    // The GUI's own calls (a path string, GET or POST, a string body, plain headers) skip the Request and Response
    // objects: their bodies would only be encoded to UTF-8 bytes and decoded again on this same thread. The handler
    // still gets the parse of the body text and the GUI the parse of the response text, so both sides see the same
    // values as before and as from the local server. Any other call takes the general path.
    const direct = directApiCall(input, init);
    if (direct !== null) {
      const result = await handlers.handle(direct);
      return jsonApiResponse(result.status, JSON.stringify(result.body));
    }
    const request = new Request(input, init);
    const url = new URL(request.url, window.location.href);
    if (!url.pathname.startsWith("/api/")) return nativeFetch(input, init);
    const body = request.method === "GET" || request.method === "HEAD" ? null : await request.text();
    let parsed = body;
    if (request.headers.get("content-type")?.includes("application/json")) parsed = JSON.parse(body);
    const result = await handlers.handle({ method: request.method, path: apiHandlerPath(url), body: parsed });
    return new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  };
}

const apiHandlerPath = (url) => (url.pathname.startsWith("/api/input-match/") ? url.pathname + url.search : url.pathname);

/** The handler request of an `/api/` call whose Request would hold exactly these values, or null (general path). */
function directApiCall(input, init) {
  if (typeof input !== "string") return null;
  if (init !== undefined && (init === null || Object.getPrototypeOf(init) !== Object.prototype)) return null;
  const { method = "GET", body = null, headers = undefined, ...rest } = init ?? {};
  if (Object.keys(rest).length > 0 || (method !== "GET" && method !== "POST")) return null;
  if (headers !== undefined && (headers === null || Object.getPrototypeOf(headers) !== Object.prototype)) return null;
  // A GET with a body throws in the Request constructor; text that is not well-formed UTF-16 would change in UTF-8.
  if (body !== null && (method === "GET" || typeof body !== "string" || body.isWellFormed?.() !== true)) return null;
  const url = new URL(input, window.location.href);
  if (!url.pathname.startsWith("/api/")) return null;
  // As request.text() reads it: no text for a GET, "" for a POST without a body.
  const text = method === "GET" ? null : body ?? "";
  const json = new Headers(headers).get("content-type")?.includes("application/json");
  return { method, path: apiHandlerPath(url), body: json ? JSON.parse(text) : text };
}

/** What the GUI reads of an API response (`ok`, `status`, `json()`), over the JSON text the general path would send. */
function jsonApiResponse(status, text) {
  if (!Number.isInteger(status) || status < 200 || status > 599) return new Response(text, { status });
  return Object.freeze({ ok: status >= 200 && status <= 299, status, json: async () => JSON.parse(text) });
}

/** True when an F14 profile asks for helper threads: MULTITHREAD is ON in the parameters the request was built from
 * (after FAIR COMPARISON, which forces it OFF). Only such sessions use the threaded WASM. */
export const profileWantsThreads = (profile) => profile?.weightOverrides?.search_threads !== undefined;

/** `threads: "auto"` lets an F14-core session whose profile asks for helper threads (`profileWantsThreads`) use the
 * threaded WASM when the page is cross-origin isolated; every other session, and every session with `"off"`, uses the
 * single-thread build. The kind is part of a session's identity: a request whose profile wants the other kind gets a
 * fresh worker, and kept workers are matched by it.
 *
 * Closing named sessions (a finished or replaced round) keeps their workers for the next round instead of ending
 * them: each kept worker is reset first (the WASM's `op: "stop"` drops RETAINED_TREE / RETAINED_F14 and any search;
 * the requests still waiting are rejected and their late answers dropped), then waits, at most `idleTimeoutMs` and
 * at most `maxIdleWorkers` of them, for a new session of the same engine, selection budget, kind and WASM build. A worker that
 * failed, a threaded session, a worker still starting and `closeSessions()` without keys end as before.
 *
 * A search thread of the threaded build can, rarely, trap with an out-of-bounds memory access. Its worker is
 * then ended with its helpers, and the session goes on in a single-thread worker, which is asked the same request again
 * and answers the session's later requests too. The settings and the requests stay as they are; what the trapped worker had
 * kept from earlier searches is lost, as with any new worker. */
export function createStaticCc2Runtime({ WorkerType = globalThis.Worker, idleTimeoutMs = 60_000, threads = "auto", maxIdleWorkers = 4 } = {}) {
  if (typeof WorkerType !== "function" || typeof WebAssembly !== "object") throw new Error("CC2 WASM is unavailable in this browser");
  const sessions = new Map();
  // Reset workers waiting for another session: { key, session, timer }. `resetting`: sessions whose reset has not
  // answered yet; closeSessions() ends them (and `keptEpoch` drops what their reset returns), and so does a reset that
  // takes longer than `idleTimeoutMs`.
  const idleWorkers = [];
  const resetting = new Set();
  let keptEpoch = 0;
  const workerKey = (engine, selectionLimit, resolverOnly, threaded = false) => JSON.stringify([engine, selectionLimit, resolverOnly, threaded]);
  function takeIdleWorker(key) {
    const k = idleWorkers.findIndex((idle) => idle.key === key);
    if (k < 0) return null;
    const [idle] = idleWorkers.splice(k, 1);
    clearTimeout(idle.timer);
    // A worker that failed while it waited is ended, and the caller starts a new one.
    if (!idle.session.alive()) { void idle.session.close(); return takeIdleWorker(key); }
    return idle.session;
  }
  function keepWorker(key, workerSession) {
    // A threaded worker is never kept, and neither is one that fell back to the single-thread build: a later threaded
    // session must offer the threaded build again (and tell the page again if it still cannot start).
    if (workerSession.threaded || workerSession.threadedFallback || typeof workerSession.recycle !== "function") return workerSession.close();
    const epoch = keptEpoch;
    resetting.add(workerSession);
    const slow = setTimeout(() => { void workerSession.close(); }, idleTimeoutMs);
    return workerSession.recycle().then((fresh) => {
      clearTimeout(slow);
      resetting.delete(workerSession);
      if (fresh === null) return;
      if (epoch !== keptEpoch) { void fresh.close(); return; }
      const idle = { key, session: fresh, timer: null };
      idle.timer = setTimeout(() => {
        const k = idleWorkers.indexOf(idle);
        if (k >= 0) { idleWorkers.splice(k, 1); void fresh.close(); }
      }, idleTimeoutMs);
      idleWorkers.push(idle);
      while (idleWorkers.length > maxIdleWorkers) {
        const old = idleWorkers.shift();
        clearTimeout(old.timer);
        void old.session.close();
      }
    }, () => {});
  }
  const startResolver = (entry) => {
    const kept = takeIdleWorker(workerKey(entry.engine, null, true));
    return kept !== null ? Promise.resolve(kept)
      : createWorkerSession({ WorkerType, engine: entry.engine, selectionLimit: null, resolverOnly: true, onStart: entry.track });
  };

  /** `ask(workerSession)` on the entry's worker, and once more on a single-thread one when a thread of the threaded build trapped. */
  async function askEntry(sessionKey, entry, ask) {
    if (entry.workerSession === null) await entry.initializing;
    try { return await ask(entry.workerSession); }
    catch (error) {
      if (error?.threadFault !== true || sessions.get(sessionKey) !== entry) throw error;
      // The requests that were waiting share one new worker, which gets them in the order they were asked in.
      entry.singleThread ??= startSingleThread(sessionKey, entry, error);
      return ask(await entry.singleThread);
    }
  }
  async function startSingleThread(sessionKey, entry, error) {
    console.warn(`CC2 threaded WASM search stopped (${error.message}); the single-thread build answers this session from here`);
    const workerSession = await createWorkerSession({ WorkerType, engine: entry.engine, selectionLimit: entry.selectionLimit, afterThreadFault: true, onStart: entry.track });
    if (sessions.get(sessionKey) !== entry) {
      await workerSession.close();
      throw new Error("CC2 worker session was replaced");
    }
    entry.workerSession = workerSession;
    return workerSession;
  }

  return Object.freeze({
    async propose({ sessionKey, engine, state, selectionLimit, thinkMs }) {
      if (typeof sessionKey !== "string" || sessionKey.length === 0) throw new Error("CC2 sessionKey is required");
      const inputCandidates = state?.input_candidates === true;
      if (inputCandidates && !['cc2-raw', 'cc2-chouhy'].includes(engine)) throw new Error('input candidate prefix engine mismatch');
      let entry = sessions.get(sessionKey);
      if (entry !== undefined && entry.inputCandidates !== inputCandidates) throw new Error('input candidate prefix session mismatch');
      if (entry !== undefined && (entry.engine !== engine || entry.selectionLimit !== selectionLimit)) {
        await closeEntry(sessionKey, entry);
        entry = undefined;
      }
      if (entry === undefined) entry = createSessionEntry(sessionKey, engine, inputCandidates, selectionLimit);
      clearIdleClose(entry);
      try {
        await entry.initializing;
        const result = await entry.workerSession.suggest({ state, thinkMs });
        if (sessions.get(sessionKey) !== entry) throw new Error("CC2 worker session was replaced");
        scheduleIdleClose(sessionKey, entry);
        return result;
      } catch (error) {
        await closeEntry(sessionKey, entry);
        throw error;
      }
    },

    async resolve(request) {
      const { sessionKey, type, engine } = request ?? {};
      if (typeof sessionKey !== "string" || sessionKey.length === 0) throw new Error("CC2 sessionKey is required");
      const entry = sessions.get(sessionKey);
      if (entry === undefined) throw new Error(`CC2 session ${sessionKey} is not initialized`);
      if (entry.engine !== type || engine?.botType !== type || engine?.engineId !== type) {
        throw new Error(`CC2 resolution engine identity mismatch for ${type}`);
      }
      amountOnlyDecisionFingerprint(request);
      clearIdleClose(entry);
      try {
        const result = await askEntry(sessionKey, entry, (workerSession) => workerSession.resolve(request));
        if (sessions.get(sessionKey) !== entry) throw new Error("CC2 worker session was replaced");
        scheduleIdleClose(sessionKey, entry);
        return result;
      } catch (error) {
        await closeEntry(sessionKey, entry);
        throw error;
      }
    },

    async decideF14(payload) {
      const { sessionKey, type, engine } = payload ?? {};
      if (typeof sessionKey !== "string" || sessionKey.length === 0) throw new Error("CC2 sessionKey is required");
      if (engine?.botType !== type || engine?.engineId !== type) {
        throw new Error(`CC2 F14 engine identity mismatch for ${type}`);
      }
      const threaded = profileWantsThreads(payload.profile);
      let entry = sessions.get(sessionKey);
      // Like propose: a key reused for another bot (the analysis deck switching
      // to the champion), or for the other WASM build, gets a fresh worker instead of an identity error.
      if (entry !== undefined && (entry.engine !== type || entry.inputCandidates || entry.selectionLimit !== null || entry.threaded !== threaded)) {
        await closeEntry(sessionKey, entry);
        entry = undefined;
      }
      if (entry === undefined) entry = createSessionEntry(sessionKey, type, false, null, threaded);
      if (entry.engine !== type) {
        throw new Error(`CC2 F14 engine identity mismatch for ${type}`);
      }
      clearIdleClose(entry);
      try {
        const result = await askEntry(sessionKey, entry, (workerSession) => workerSession.decideF14(payload));
        if (sessions.get(sessionKey) !== entry) throw new Error("CC2 worker session was replaced");
        scheduleIdleClose(sessionKey, entry);
        return result;
      } catch (error) {
        await closeEntry(sessionKey, entry);
        throw error;
      }
    },

    // A predicted next request searched on the live worker; its result stays
    // retained there for rerankF14. A failure only loses the head start. The
    // INPUT queue prefix (`inputSpeculation`) uses the core's INPUT
    // speculation start, the only start whose rerank accepts the longer queue.
    async speculateF14(payload) {
      const { sessionKey, type, engine } = payload ?? {};
      if (engine?.botType !== type || engine?.engineId !== type) {
        throw new Error(`CC2 F14 engine identity mismatch for ${type}`);
      }
      const entry = sessions.get(sessionKey);
      if (entry === undefined || entry.engine !== type || entry.inputCandidates || entry.selectionLimit !== null
        || entry.threaded !== profileWantsThreads(payload.profile)) {
        throw new Error("CC2 F14 speculation is unavailable");
      }
      return askEntry(sessionKey, entry, (workerSession) => (payload.inputSpeculation === true
        ? workerSession.speculateInputF14(payload)
        : workerSession.decideF14(payload)));
    },

    async rerankF14(payload) {
      const { sessionKey, type, engine } = payload ?? {};
      if (typeof sessionKey !== "string" || sessionKey.length === 0) throw new Error("CC2 sessionKey is required");
      if (engine?.botType !== type || engine?.engineId !== type) {
        throw new Error(`CC2 F14 engine identity mismatch for ${type}`);
      }
      const entry = sessions.get(sessionKey);
      if (entry === undefined) throw new Error("CC2 F14 rerank is unavailable: session not initialized");
      if (entry.engine !== type || entry.inputCandidates || entry.selectionLimit !== null || entry.threaded !== profileWantsThreads(payload.profile)) {
        throw new Error(`CC2 F14 engine identity mismatch for ${type}`);
      }
      clearIdleClose(entry);
      try {
        const result = await askEntry(sessionKey, entry, (workerSession) => workerSession.rerankF14(payload));
        if (sessions.get(sessionKey) !== entry) throw new Error("CC2 worker session was replaced");
        scheduleIdleClose(sessionKey, entry);
        return result;
      } catch (error) {
        await closeEntry(sessionKey, entry);
        throw error;
      }
    },

    async resolveInput(payload) {
      const entry = sessions.get(payload.request.sessionKey);
      if (!entry || entry.engine !== payload.request.type) throw new Error('input worker session mismatch');
      clearIdleClose(entry);
      try {
        // The session's engine worker must be up (its failure fails the plan
        // too); the plan itself runs on a resolution-only worker of its own,
        // so a search on the engine worker (the next piece's speculation)
        // never delays it.
        if (entry.workerSession === null) await entry.initializing;
        // A round closed while the engine started must not start a resolver nothing would close.
        if (sessions.get(payload.request.sessionKey) !== entry) throw new Error('input worker session replaced');
        entry.resolver ??= startResolver(entry);
        const resolver = await entry.resolver;
        const result = await resolver.resolveInput(payload);
        if (sessions.get(payload.request.sessionKey) !== entry) throw new Error('input worker session replaced');
        scheduleIdleClose(payload.request.sessionKey, entry);
        return result;
      } catch (error) { await closeEntry(payload.request.sessionKey, entry); throw error; }
    },

    /** Starts, before a round's first decision, the entries that decision would open: for each side
     * `{ sessionKey, type, f14, selectionLimit, inputCandidates, threaded }` (the key decideF14 or propose then finds;
     * `threaded`: the F14 profile will ask for helper threads), plus the INPUT resolution worker. Failures are left to
     * the first decision, which meets the same failed entry; a first decision of the other build replaces the entry.
     * `{ sessionKey, type, plannerOnly: true }` is a side whose bot thinks elsewhere (nn-match.mjs): its entry has the
     * resolution worker alone, no engine, and asking for it again keeps it from idling away. */
    async prepareSessions({ sessions: wanted = [] } = {}) {
      const started = [];
      for (const { sessionKey, type, f14 = false, selectionLimit = null, inputCandidates = false, threaded = false, plannerOnly = false } of wanted) {
        if (plannerOnly && sessions.has(sessionKey)) scheduleIdleClose(sessionKey, sessions.get(sessionKey));
        if (typeof sessionKey !== "string" || sessionKey.length === 0 || sessions.has(sessionKey)) continue;
        const entry = plannerOnly ? createPlannerEntry(sessionKey, type) : createSessionEntry(sessionKey, type, f14 ? false : inputCandidates, f14 ? null : selectionLimit, f14 && threaded === true);
        entry.resolver ??= startResolver(entry);
        void entry.resolver.catch(() => {});
        // An entry the round never uses is closed like any idle one; the first use clears the timer.
        scheduleIdleClose(sessionKey, entry);
        started.push(entry.initializing, entry.resolver);
      }
      await Promise.allSettled(started);
    },

    async closeSessions({ sessionKeys = null } = {}) {
      const keys = sessionKeys === null ? [...sessions.keys()] : [...sessionKeys];
      if (sessionKeys === null) {
        keptEpoch++;
        for (const idle of idleWorkers.splice(0)) { clearTimeout(idle.timer); void idle.session.close(); }
        for (const workerSession of [...resetting]) void workerSession.close();
      }
      await Promise.all(keys.map(async (key) => {
        const entry = sessions.get(key);
        if (entry !== undefined) await closeEntry(key, entry, { keep: sessionKeys !== null });
      }));
    },
  });

  function scheduleIdleClose(sessionKey, entry) {
    clearIdleClose(entry);
    entry.idleTimer = setTimeout(() => { void closeEntry(sessionKey, entry); }, idleTimeoutMs);
  }

  function clearIdleClose(entry) {
    if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }

  function openEntry(sessionKey, engine, inputCandidates, selectionLimit, threaded) {
    const entry = {
      engine,
      inputCandidates,
      selectionLimit,
      threaded,
      workerSession: null,
      resolver: null,
      idleTimer: null,
    };
    sessions.set(sessionKey, entry);
    // Workers still starting are stopped by closeEntry at once instead of waiting for their init reply.
    entry.cancels = new Set();
    entry.track = (cancel) => { entry.cancels.add(cancel); return () => entry.cancels.delete(cancel); };
    return entry;
  }

  // An entry for `resolveInput` alone: no engine worker is started or waited for.
  function createPlannerEntry(sessionKey, type) {
    const entry = openEntry(sessionKey, type, false, null, false);
    entry.initializing = Promise.resolve(null);
    return entry;
  }

  function createSessionEntry(sessionKey, engine, inputCandidates, selectionLimit, threaded = false) {
    const entry = openEntry(sessionKey, engine, inputCandidates, selectionLimit, threaded);
    const initialized = entry;
    const kept = takeIdleWorker(workerKey(engine, selectionLimit, false, threaded));
    if (kept !== null) {
      entry.workerSession = kept;
      entry.initializing = Promise.resolve(kept);
      return entry;
    }
    entry.initializing = createWorkerSession({ WorkerType, engine, selectionLimit, threads, threaded, onStart: entry.track }).then(async workerSession => {
      initialized.workerSession = workerSession;
      if (sessions.get(sessionKey) !== initialized) {
        await workerSession.close();
        throw new Error('CC2 worker session was replaced during initialization');
      }
      return workerSession;
    });
    void entry.initializing.catch(() => {});
    return entry;
  }

  // `keep`: a round's close keeps the entry's started workers for the next round (keepWorker); a failure, an idle
  // timeout or a replaced engine ends them.
  async function closeEntry(sessionKey, entry, { keep = false } = {}) {
    if (sessions.get(sessionKey) !== entry) return;
    sessions.delete(sessionKey);
    clearIdleClose(entry);
    for (const cancel of [...(entry.cancels ?? [])]) cancel();
    // Keeping does not wait for the reset (it follows any search still running in the worker).
    const end = (workerSession, key) => (keep ? void keepWorker(key, workerSession) : workerSession.close());
    if (entry.workerSession) await end(entry.workerSession, workerKey(entry.engine, entry.selectionLimit, false, entry.threaded));
    const resolver = await entry.resolver?.catch(() => null);
    if (resolver) await end(resolver, workerKey(entry.engine, null, true));
  }
}

// Each WASM is compiled once per page in the background, and once it is ready the module is handed to every new worker:
// later rounds skip the fetch and the compile and run code the browser has already optimized. A worker never waits for
// it: until the module is ready (or when the compile fails or has not finished in 15 s, after which a later worker
// starts it again) the worker fetches and compiles the bytes itself, as before. The threaded build (`threaded`) also
// keeps the limits of its imported shared memory, which the worker needs to instantiate it and cannot read from a module.
const compiledWasmModules = new Map();
function compiledWasmModuleIfReady(wasm, { threaded = false } = {}) {
  let entry = compiledWasmModules.get(wasm);
  if (entry === undefined && typeof fetch === "function") {
    entry = { module: null, memoryLimits: null };
    compiledWasmModules.set(wasm, entry);
    const abort = typeof AbortController === "function" ? new AbortController() : null;
    let timer = null;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => { abort?.abort(); resolve(null); }, 15_000); timer?.unref?.(); });
    const compile = (async () => {
      const response = await fetch(new URL(wasm, import.meta.url), abort ? { signal: abort.signal } : undefined);
      if (!response.ok) return null;
      const bytes = await response.arrayBuffer();
      const memoryLimits = threaded ? importedMemoryLimits(bytes) : null;
      return { module: await WebAssembly.compile(bytes), memoryLimits };
    })().catch(() => null);
    void Promise.race([compile, timeout]).then((compiled) => {
      clearTimeout(timer);
      if (compiled?.module instanceof WebAssembly.Module) Object.assign(entry, compiled);
      else if (compiledWasmModules.get(wasm) === entry) compiledWasmModules.delete(wasm);
    });
  }
  return entry?.module ? entry : null;
}

// `afterThreadFault`: the single-thread worker that takes over a threaded session. It counts as a fallback, so it is never kept.
async function createWorkerSession({ WorkerType, engine, selectionLimit, resolverOnly = false, threads = "auto", threaded = false, afterThreadFault = false, onStart = null }) {
  const wasm = engine === "cc2-raw" ? "./cold_clear_2_upstream.wasm" : engine === "cc2-chouhy" ? "./cold_clear_2_chouhy.wasm" : "./cold_clear_2_s2.wasm";
  const workerUrl = new URL("./cc2-worker.bundle.js", import.meta.url);
  workerUrl.searchParams.set("v", globalThis.__CC2_WORKER_VERSION__ ?? "dev");
  const worker = new WorkerType(workerUrl, { type: "module" });
  let nextId = 1;
  let workerFailure = null;
  let closed = false;
  const pending = new Map();
  const failPending = (error) => {
    workerFailure = error;
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  // A thread of the threaded build trapped: the search may never end, so the worker ends here, and its helpers with it.
  let faultChannel = null;
  const endAfterThreadFault = (message) => {
    if (closed || workerFailure !== null) return;
    failPending(Object.assign(new Error(message), { threadFault: true }));
    faultChannel?.close();
    worker.terminate();
  };
  worker.onmessage = ({ data }) => {
    if (data.threadFault === true) { endAfterThreadFault(data.error); return; }
    const waiter = pending.get(data.id);
    if (!waiter) return;
    pending.delete(data.id);
    waiter.owner?.delete(data.id);
    if (data.ok) waiter.resolve(data.value);
    else waiter.reject(Object.assign(new Error(data.error), {
      suggestionReceived: data.suggestionReceived, moveInfo: data.moveInfo,
    }));
  };
  worker.onerror = (event) => {
    event.preventDefault?.();
    failPending(new Error(event.message || "CC2 worker failed to start"));
  };
  worker.onmessageerror = () => failPending(new Error("CC2 worker returned an unreadable message"));
  // Until init answers, `onStart` holds a cancel that ends the worker (its init then rejects).
  let started = false;
  const untrack = onStart?.(() => {
    if (started || closed) return;
    closed = true;
    failPending(new Error("CC2 worker session is closed"));
    worker.terminate();
  }) ?? (() => {});
  // `owner`: the ids of one session handed out by `facade()` (see recycle below); null for the worker's own requests.
  const request = (type, payload, owner = null) => new Promise((resolve, reject) => {
    if (closed || workerFailure !== null) {
      reject(workerFailure ?? new Error("CC2 worker session is closed"));
      return;
    }
    const id = nextId++;
    pending.set(id, { resolve, reject, owner });
    owner?.add(id);
    try { worker.postMessage({ id, type, payload }); }
    catch (error) { pending.delete(id); owner?.delete(id); reject(error); }
  });
  const configUrl = ["cc2-s2-champion", "cc2-s2-champion-spsa-v1", "cc2-s2-champion-spsa-v2", "cc2-s2-champion-ren-gain", "cc2-s2-champion-backup", "cc2-s2-champion-tree-reuse", "cc2-s2-champion-spsa-v7", "cc2-s2-champion-spsa-v10", "cc2-s2-champion-spsa-v11", "cc2-s2-champion-clear-speculation", "cc2-s2-champion-pps-band-auto", "cc2-s2-champion-previous", "cc2-s2-champion-profile-b", "cc2-s2-champion-legacy"].includes(engine)
    ? "./cc2-s2-spawn-integrity-substrate-v2.json"
    : !engine.startsWith("cc2-s2")
      ? null
      : "./cc2-s2-spin-value-aligned.json";
  // The threaded build is offered only to an F14-core bot (the substrate-v2 config) whose profile asks for helper
  // threads, and only on a cross-origin isolated page; every other session keeps the import-free build.
  const threadedWasm = threads === "auto" && threaded === true && !resolverOnly
    && configUrl === "./cc2-s2-spawn-integrity-substrate-v2.json"
    && globalThis.crossOriginIsolated === true ? "./cold_clear_2_s2_threads.wasm" : undefined;
  let initialized;
  try {
    if (threadedWasm) {
      // The helpers report a trap here themselves: the worker that started them is waiting inside the WASM.
      faultChannel = new BroadcastChannel(`cc2-wasm-thread-fault-${crypto.randomUUID()}`);
      faultChannel.onmessage = ({ data }) => endAfterThreadFault(String(data));
    }
    const init = { engine, wasm, configUrl, selectionLimit, searchSeed: "5994928009864282113", ...(threadedWasm ? { threadedWasm, threadedFaultChannel: faultChannel.name } : {}) };
    // A threaded session gets the compiled threaded build, never the single-thread one (its worker loads that only as
    // a fallback, by itself as before).
    const ready = resolverOnly ? null : threadedWasm ? compiledWasmModuleIfReady(threadedWasm, { threaded: true }) : compiledWasmModuleIfReady(wasm);
    const compiled = ready === null ? null : threadedWasm
      ? { threadedWasmModule: ready.module, threadedMemoryLimits: ready.memoryLimits } : { wasmModule: ready.module };
    try {
      initialized = await request("init", resolverOnly ? { engine, resolverOnly: true } : compiled !== null ? { ...init, ...compiled } : init);
    } catch (error) {
      // A browser that cannot pass the module to a worker: the worker fetches and compiles the bytes itself.
      if (compiled === null || error?.name !== "DataCloneError") throw error;
      initialized = await request("init", init);
    }
  } catch (error) {
    untrack();
    faultChannel?.close();
    worker.terminate();
    throw error;
  }
  started = true;
  untrack();
  // The worker fell back to the single-thread build: the search still runs, batched on one thread.
  const threadedStartFailed = threadedWasm !== undefined && initialized?.threaded !== true;
  const threadedFallback = threadedStartFailed || afterThreadFault;
  if (threadedStartFailed) notifyMultithreadUnavailable();
  async function close() {
    if (closed) return;
    const canNotifyWorker = workerFailure === null;
    closed = true;
    failPending(new Error("CC2 worker session is closed"));
    if (canNotifyWorker) {
      try { worker.postMessage({ id: nextId++, type: "close", payload: {} }); }
      catch { /* Termination below is the authoritative cleanup. */ }
    }
    faultChannel?.close();
    worker.terminate();
  }
  // One session over the worker. recycle() ends it (its waiting requests are rejected and their answers, which the
  // worker still sends, find no waiter) and resets the worker; once the reset answers, the worker is clean and
  // recycle resolves to a new session over it, or to null (the worker is then ended).
  const facade = () => {
    let open = true, recycled = false, handedOff = false;
    const owned = new Set();
    const call = (type, payload) => (open ? request(type, payload, owned) : Promise.reject(new Error("CC2 worker session is closed")));
    return Object.freeze({
      threaded: initialized?.threaded === true,
      threadedFallback,
      suggest: ({ state, thinkMs }) => call("suggest", { state, thinkMs }),
      resolve: (payload) => call("resolve", payload),
      decideF14: (payload) => call("decideF14", payload),
      speculateInputF14: (payload) => call("speculateInputF14", payload),
      rerankF14: (payload) => call("rerankF14", payload),
      resolveInput: (payload) => call('resolveInput', payload),
      alive: () => open && !closed && workerFailure === null,
      async recycle() {
        if (recycled) return null;
        if (closed || workerFailure !== null) { await close(); return null; }
        open = false;
        recycled = true;
        const ended = new Error("CC2 worker session is closed");
        for (const id of owned) { pending.get(id)?.reject(ended); pending.delete(id); }
        owned.clear();
        try { await request("reset", {}); }
        catch { await close(); return null; }
        if (closed || workerFailure !== null) return null;
        handedOff = true;
        return facade();
      },
      // Once its reset has answered, a recycled session no longer owns the worker: closing it leaves the worker to the
      // session that took it. Closing it while the reset is under way ends the worker (recycle then gives null).
      async close() { if (handedOff) return; open = false; await close(); },
    });
  };
  return facade();
}

function notifyMultithreadUnavailable() {
  if (typeof globalThis.dispatchEvent !== "function" || typeof CustomEvent !== "function") return;
  globalThis.dispatchEvent(new CustomEvent(MULTITHREAD_UNAVAILABLE_EVENT));
}

/** RG (EXPERIMENTAL) on the page: each call starts a pool of three spike Web Workers (spike-worker.bundle.js) over the
 * import-free cc2_spike_wasm.wasm, fetched (with a time limit) and compiled once per page, and only when a side turns
 * RG on. Both URLs carry the build's spike version; a built page also checks the WASM's SHA-256. The INPUT handlers
 * close the pool with its round. */
export function createStaticRgSpikePool({ WorkerType = globalThis.Worker, workers = 3, fetchTimeoutMs = 30_000 } = {}) {
  let module = null;
  const version = globalThis.__CC2_SPIKE_VERSION__ ?? "dev";
  const expectedSha256 = globalThis.__CC2_SPIKE_WASM_SHA256__ ?? null;
  const versioned = (path) => { const url = new URL(path, import.meta.url); url.searchParams.set("v", version); return url; };
  return async function rgSpikePool() {
    module ??= (async () => {
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), fetchTimeoutMs);
      let bytes;
      try {
        const response = await fetch(versioned("./cc2_spike_wasm.wasm"), { signal: abort.signal });
        if (!response.ok) throw new Error(`spike WASM ${response.status}`);
        bytes = await response.arrayBuffer();
      } catch (error) {
        throw abort.signal.aborted ? new Error(`spike WASM did not load within ${fetchTimeoutMs} ms`) : error;
      } finally { clearTimeout(timer); }
      if (expectedSha256 !== null && globalThis.crypto?.subtle) {
        const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
        if (digest !== expectedSha256) throw new Error("spike WASM does not match this build");
      }
      return compileSpikeWasm(bytes);
    })().catch((error) => { module = null; throw error; });
    const workerUrl = versioned("./spike-worker.bundle.js");
    return createSpikeWorkerPool({ wasm: await module, workers, startWorker: () => webWorkerSpikePort(workerUrl, WorkerType) });
  };
}

/** The experimental network bot of SINGLE ANALYSIS, or null in a build without its parts (scripts/build-pages.mjs). */
export function createStaticNnAnalysis({ assets = globalThis.__CC2_NN_ASSETS__ ?? null, WorkerType = globalThis.Worker } = {}) {
  if (assets === null) return null;
  return { arm: ARM, ask: createNnClient({ assets, network: SCREEN_NETWORK, WorkerType }).ask, bot: {
    id: BOT_ID,
    label: BOT_LABEL,
    description: "自己対戦で学習した網です。2 人のリプレイから開いた局面では相手の画面も見て、それ以外の局面では相手を空の盤面と仮定して答えます。強さは未確認です",
    // One line under the list. The analysis has no time limit, so only in a match does the speed of the device count.
    summary: `初回に${downloadSize(assets.bytes)} ダウンロード · 最大 ${SETTINGS.visits.toLocaleString("en-US")} 訪問 · 強さは未確認（対戦では、遅い端末ほど先読みが時間で打ち切られます）`,
  } };
}

/** The same bot for real-time matches (`networkBot` of src-js/gui-input-match.mjs), with workers of its own; null as above. */
export function createStaticNnMatchBot({ assets = globalThis.__CC2_NN_ASSETS__ ?? null, WorkerType = globalThis.Worker } = {}) {
  if (assets === null) return null;
  return createNnMatchBot({ type: BOT_ID, label: EXPERIMENTAL_BOT_PARAMETER_DEFINITIONS[BOT_ID].label, assets, network: SCREEN_NETWORK, WorkerType });
}
