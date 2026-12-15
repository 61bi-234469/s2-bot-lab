import { Worker } from 'node:worker_threads';
import { createCc2Session } from './cc2-bridge.mjs';
import { s2ConfigArguments } from './cc2-s2-config.mjs';

/** Native proposal processes plus one public-only resolution worker per side.
 * A bot that decides through the F14 core (the champion) gets its decision
 * session from `f14SessionFor` instead of a CC2 proposal process.
 *
 * `reuseIdleSessions` (default off): closing named F14 sessions (a finished or replaced round) keeps their decision
 * session and resolution worker for the next F14 session of the same type instead of ending them. The decision
 * session is reset first (`recycle()`: op "stop" drops RETAINED_TREE / RETAINED_F14 and any search), the requests
 * still waiting are rejected and their late answers dropped; at most `maxIdleSessions` wait, each at most
 * `idleTimeoutMs`. A failed session, a CC2 proposal process and closeSessions() without keys end as before.
 * A function `reuseIdleSessions(type)` turns reuse on and is asked again before a kept session is taken: false ends
 * the kept session and the new one is made by `f14SessionFor` (a host whose artifact changed since startup then fails
 * closed as it would without reuse). settleIdle() resolves once every such reset under way has ended (kept or not). */
export function createNativeInputRuntime({ engineFor, f14SessionFor = null, reuseIdleSessions = false, idleTimeoutMs = 60_000, maxIdleSessions = 2 }) {
  const sessions = new Map();
  // Kept F14 sessions: { type, worker, bot, nextId, timer }. `resetting`: entries whose reset has not answered yet;
  // closeSessions() ends them (and `keptEpoch` drops what their reset returns), and so does a reset that takes longer
  // than `idleTimeoutMs`.
  const idle = [];
  const resetting = new Set();
  const keeping = new Set();
  let keptEpoch = 0;
  const endKept = (kept) => { clearTimeout(kept.timer); return Promise.allSettled([kept.worker.terminate(), kept.bot.close()]); };
  const reusable = (type) => { try { return reuseIdleSessions(type) === true; } catch { return false; } };
  function takeKept(type) {
    const k = idle.findIndex((kept) => kept.type === type);
    if (k < 0) return null;
    const [kept] = idle.splice(k, 1);
    clearTimeout(kept.timer);
    if (typeof reuseIdleSessions === 'function' && !reusable(type)) { void endKept(kept); return null; }
    // A session or worker that failed while it waited is ended, and the caller starts a new one.
    if (kept.failed() || kept.bot.alive?.() === false) { void endKept(kept); return takeKept(type); }
    return kept;
  }
  async function keep(entry) {
    const epoch = keptEpoch;
    resetting.add(entry);
    const slow = setTimeout(() => { void entry.bot.close(); }, idleTimeoutMs);
    slow.unref?.();
    const bot = await entry.bot.recycle().catch(() => null);
    clearTimeout(slow);
    resetting.delete(entry);
    const kept = { type: entry.engine, worker: entry.worker, bot, nextId: entry.nextId, timer: null, failed: () => Boolean(entry.workerFailure) };
    if (bot === null || entry.workerFailure || epoch !== keptEpoch) {
      await Promise.allSettled([entry.worker.terminate(), bot?.close()]);
      return;
    }
    kept.timer = setTimeout(() => {
      const k = idle.indexOf(kept);
      if (k >= 0) { idle.splice(k, 1); void endKept(kept); }
    }, idleTimeoutMs);
    kept.timer.unref?.();
    idle.push(kept);
    while (idle.length > maxIdleSessions) void endKept(idle.shift());
  }
  // `kept`: a kept F14 session taken for this entry (its worker answers ids above `kept.nextId` only to this entry).
  function openEntry(sessionKey, key, createBot, kept = null) {
    const worker = kept?.worker ?? new Worker(new URL('./input-resolution-worker.mjs', import.meta.url));
    if (kept) for (const event of ['message', 'error', 'exit']) worker.removeAllListeners(event);
    const pending = new Map();
    const entry = { worker, pending, nextId: kept?.nextId ?? 0, closed: false, bot: null, ...key };
    sessions.set(sessionKey, entry);
    const fail = error => {
      entry.workerFailure = error;
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
    };
    worker.on('message', data => {
      const waiter = pending.get(data.id);
      if (!waiter) return;
      pending.delete(data.id);
      data.error ? waiter.reject(new Error(data.error)) : waiter.resolve(data.value);
    });
    worker.on('error', fail);
    worker.on('exit', () => fail(new Error('input resolution worker closed')));
    entry.initializing = (kept ? Promise.resolve(kept.bot) : createBot()).then(async bot => {
      entry.bot = bot;
      if (entry.closed) { await bot.close(); throw new Error('input session replaced'); }
      return bot;
    });
    return entry;
  }
  function openProposalEntry(sessionKey, engine, selectionLimit, inputCandidates) {
    const definition = engineFor(engine);
    return openEntry(sessionKey, { engine, selectionLimit, inputCandidates, f14: false }, () => createCc2Session({
      binary: definition.binary, binaryArguments: s2ConfigArguments(definition.config ?? null),
      expectedName: definition.protocolName, selectionLimit, searchSeed: '5994928009864282113' }));
  }
  function openF14Entry(sessionKey, type) {
    return openEntry(sessionKey, { engine: type, selectionLimit: null, inputCandidates: false, f14: true }, () => f14SessionFor(type), takeKept(type));
  }
  return {
    /** Starts, before a round's first decision, the entries that decision would open (the same keys propose and
     * decideF14 check): for each side `{ sessionKey, type, f14, selectionLimit, inputCandidates }`. A side whose
     * engine is unavailable is skipped, and a start that fails is left to the first decision, which meets the same
     * failed entry; so a round starts and fails as before. */
    async prepareSessions({ sessions: wanted = [] } = {}) {
      const started = [];
      for (const { sessionKey, type, f14 = false, selectionLimit = null, inputCandidates = false } of wanted) {
        if (typeof sessionKey !== 'string' || sessionKey.length === 0 || sessions.has(sessionKey)) continue;
        if (f14 && f14SessionFor === null) continue;
        let entry;
        try { entry = f14 ? openF14Entry(sessionKey, type) : openProposalEntry(sessionKey, type, selectionLimit, inputCandidates); }
        catch { continue; }
        started.push(entry.initializing);
      }
      await Promise.allSettled(started);
    },
    async propose({ sessionKey, engine, state, selectionLimit, thinkMs }) {
      const inputCandidates = state?.input_candidates === true;
      if (inputCandidates && !['cc2-raw', 'cc2-chouhy'].includes(engine)) throw new Error('input candidate prefix engine mismatch');
      let entry = sessions.get(sessionKey);
      if (entry && (entry.engine !== engine || entry.f14 || entry.selectionLimit !== selectionLimit || entry.inputCandidates !== inputCandidates)) {
        throw new Error('input session engine or selection budget mismatch');
      }
      if (!entry) entry = openProposalEntry(sessionKey, engine, selectionLimit, inputCandidates);
      const bot = await entry.initializing;
      return bot.suggest({ state, thinkMs: thinkMs ?? 50, timeLimitEnabled: thinkMs !== null });
    },
    async decideF14({ sessionKey, type, engine, request, profile }) {
      if (f14SessionFor === null) throw new Error('F14 INPUT decision is unavailable');
      if (engine?.botType !== type || engine?.engineId !== type) throw new Error(`CC2 F14 engine identity mismatch for ${type}`);
      let entry = sessions.get(sessionKey);
      if (entry && (entry.engine !== type || !entry.f14)) throw new Error('input session engine or selection budget mismatch');
      if (!entry) entry = openF14Entry(sessionKey, type);
      const session = await entry.initializing;
      return session.decideF14({ request, profile });
    },
    async rerankF14({ sessionKey, type, engine, request, profile }) {
      if (f14SessionFor === null) throw new Error('F14 INPUT rerank is unavailable');
      if (engine?.botType !== type || engine?.engineId !== type) throw new Error(`CC2 F14 engine identity mismatch for ${type}`);
      const entry = sessions.get(sessionKey);
      if (!entry || entry.closed) throw new Error('F14 INPUT rerank is unavailable: session not initialized');
      if (entry.engine !== type || !entry.f14) throw new Error('input session engine or selection budget mismatch');
      const session = await entry.initializing;
      if (sessions.get(sessionKey) !== entry || entry.closed) throw new Error('input session replaced');
      return session.rerankF14({ request, profile });
    },
    /** Searches a predicted next request on the live F14 session; the core
     * retains the result for a later rerankF14 of the real request. */
    async speculateF14({ sessionKey, type, engine, request, profile, inputSpeculation = false }) {
      if (engine?.botType !== type || engine?.engineId !== type) throw new Error(`CC2 F14 engine identity mismatch for ${type}`);
      const entry = sessions.get(sessionKey);
      if (!entry || entry.closed || entry.engine !== type || !entry.f14) throw new Error('F14 INPUT speculation is unavailable');
      const session = await entry.initializing;
      if (sessions.get(sessionKey) !== entry || entry.closed) throw new Error('input session replaced');
      if (inputSpeculation) {
        if (typeof session.speculateInputF14 !== 'function') throw new Error('F14 INPUT prefix speculation is unavailable');
        return session.speculateInputF14({ request, profile });
      }
      return session.decideF14({ request, profile });
    },
    resolveInput(payload) {
      const entry = sessions.get(payload.request.sessionKey);
      if (!entry || entry.closed) return Promise.reject(new Error('input session replaced'));
      if (entry.engine !== payload.request.type || payload.request.engine?.engineId !== entry.engine) {
        return Promise.reject(new Error('input session engine identity mismatch'));
      }
      if (entry.workerFailure) return Promise.reject(entry.workerFailure);
      return new Promise((resolve, reject) => {
        const id = ++entry.nextId;
        entry.pending.set(id, { resolve, reject });
        entry.worker.postMessage({ id, payload });
      });
    },
    async settleIdle() { await Promise.allSettled([...keeping]); },
    async closeSessions({ sessionKeys = null } = {}) {
      if (sessionKeys === null) {
        keptEpoch++;
        await Promise.all([
          ...idle.splice(0).map(endKept),
          ...[...resetting].map((entry) => Promise.allSettled([entry.worker.terminate(), entry.bot.close()])),
        ]);
      }
      await Promise.all((sessionKeys ?? [...sessions.keys()]).map(async key => {
        const entry = sessions.get(key);
        if (!entry) return;
        sessions.delete(key);
        entry.closed = true;
        for (const waiter of entry.pending.values()) waiter.reject(new Error('input session replaced'));
        entry.pending.clear();
        // Keeping does not wait for the reset (it follows any search still running in the worker).
        if (reuseIdleSessions && sessionKeys !== null && entry.f14 && !entry.workerFailure && entry.bot !== null && typeof entry.bot.recycle === 'function') {
          const kept = keep(entry);
          keeping.add(kept);
          void kept.finally(() => keeping.delete(kept));
          return;
        }
        await Promise.allSettled([entry.worker.terminate(), entry.bot?.close()]);
      }));
    },
  };
}
