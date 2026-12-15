import { Worker } from 'node:worker_threads';

/** The F14 decision surface of createCc2WasmSession, run in a worker thread so
 * the synchronous WASM search never blocks the local server's event loop. */
export async function createCc2WasmWorkerSession({ wasmBytes, wasmModule = null }) {
  // A compiled module of the same bytes (see createCc2WasmSession) is passed to the worker instead of the bytes.
  if (wasmModule !== null && !(wasmModule instanceof WebAssembly.Module)) throw new TypeError('wasmModule must be a WebAssembly.Module');
  if (wasmModule === null && !(wasmBytes instanceof ArrayBuffer) && !ArrayBuffer.isView(wasmBytes)) throw new TypeError('wasmBytes is required');
  const worker = new Worker(new URL('./cc2-wasm-session-worker.mjs', import.meta.url), { workerData: wasmModule !== null ? { wasmModule } : { wasmBytes } });
  const pending = new Map();
  let nextId = 0;
  let failure = null;
  const fail = error => {
    failure ??= error;
    for (const waiter of pending.values()) waiter.reject(failure);
    pending.clear();
  };
  worker.on('message', ({ id, value, error }) => {
    const waiter = pending.get(id);
    if (!waiter) return;
    pending.delete(id);
    waiter.owner?.delete(id);
    error === undefined ? waiter.resolve(value) : waiter.reject(new Error(error));
  });
  worker.on('error', fail);
  worker.on('exit', () => fail(new Error('CC2 WASM session is closed')));
  // `owner`: the ids of one session handed out by `session()` below; null for the worker's own calls.
  const call = (op, payload, owner = null) => {
    if (failure) return Promise.reject(failure);
    const id = ++nextId;
    owner?.add(id);
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, owner });
      worker.postMessage({ id, op, payload });
    });
  };
  try {
    await new Promise((resolve, reject) => pending.set(0, { resolve, reject }));
  } catch (error) {
    await worker.terminate();
    throw error;
  }
  let closing = null;
  const close = () => {
    closing ??= call('close').catch(() => {}).finally(() => worker.terminate());
    return closing.then(() => {});
  };
  // One session over the worker. recycle() ends it (its waiting calls are rejected; their answers, still sent, find no
  // waiter) and resets the WASM session (op "stop"); once that answers it resolves to a new session over the same
  // worker, which then decides as a new worker would, or to null (the worker is then closed).
  const session = () => {
    let open = true, recycled = false, handedOff = false;
    const owned = new Set();
    const own = (op, payload) => (open ? call(op, payload, owned) : Promise.reject(new Error('CC2 WASM session is closed')));
    return Object.freeze({
      decideF14: ({ request, profile }) => own('decideF14', { request, profile }),
      speculateInputF14: ({ request, profile }) => own('speculateInputF14', { request, profile }),
      rerankF14: ({ request, profile }) => own('rerankF14', { request, profile }),
      alive: () => open && closing === null && !failure,
      async recycle() {
        if (recycled) return null;
        if (closing !== null || failure) { await close(); return null; }
        open = false;
        recycled = true;
        const ended = new Error('CC2 WASM session is closed');
        for (const id of owned) { pending.get(id)?.reject(ended); pending.delete(id); }
        owned.clear();
        try { await call('reset'); }
        catch { await close(); return null; }
        if (closing !== null || failure) return null;
        handedOff = true;
        return session();
      },
      // Once its reset has answered, a recycled session no longer owns the worker: closing it leaves the worker to the
      // session that took it. Closing it while the reset is under way (behind a search) ends the worker at once, and
      // recycle then gives null.
      close() {
        if (handedOff) return Promise.resolve();
        open = false;
        if (!recycled) return close();
        closing ??= worker.terminate().then(() => {}, () => {});
        return closing;
      },
    });
  };
  return session();
}
