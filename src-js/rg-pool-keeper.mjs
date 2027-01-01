// The spike worker pools of RG (EXPERIMENTAL) and RG-CB (EXPERIMENTAL) kept between rounds, one per side.
//
// `round(id)` gives a side's spike client for one round: a lease on that side's kept pool or on a new one from `factory(id)`,
// or the factory's client as it is when it cannot lease (src-js/spike-wasm-client.mjs createSpikeWorkerPool can). Closing the
// lease keeps the pool once every line the lease had sent has answered; an idle pool is closed after `idleMs`, a failed one at
// once. After `dispose()` no pool is kept: one whose lease drains later is closed. No Node imports.
export function createRgPoolKeeper(factory, { idleMs = 60_000 } = {}) {
  const idlePools = new Map();
  let disposed = false;
  function park(id, pool) {
    if (disposed || pool.isBroken()) { void pool.close(); return; }
    const idle = { pool, timer: null };
    idle.timer = setTimeout(() => {
      if (idlePools.get(id) === idle) { idlePools.delete(id); void pool.close(); }
    }, idleMs);
    idle.timer.unref?.();
    const before = idlePools.get(id);
    if (before !== undefined) { clearTimeout(before.timer); void before.pool.close(); }
    idlePools.set(id, idle);
  }
  return Object.freeze({
    async round(id) {
      let pool = null;
      const idle = idlePools.get(id);
      idlePools.delete(id);
      if (idle !== undefined) {
        clearTimeout(idle.timer);
        if (idle.pool.isBroken()) void idle.pool.close(); else pool = idle.pool;
      }
      pool ??= await factory(id);
      if (typeof pool?.lease !== 'function' || typeof pool.isBroken !== 'function') return pool;
      const lease = pool.lease();
      let released = false;
      return Object.freeze({ workers: lease.workers, request: lease.request,
        // The round does not wait for the drain: the pool is kept when its sent lines have answered, or closed.
        async close() {
          if (released) return;
          released = true;
          void lease.close().then(() => park(id, pool));
        } });
    },
    /** Closes the kept pools, and from then on keeps none (a page that goes away, a check that ends). */
    async dispose() {
      disposed = true;
      const idle = [...idlePools.values()];
      idlePools.clear();
      await Promise.allSettled(idle.map((entry) => { clearTimeout(entry.timer); return entry.pool.close(); }));
    },
  });
}
