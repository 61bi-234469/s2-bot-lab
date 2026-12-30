// RG (EXPERIMENTAL), the GUI opt-in: the setting (src-js/bot-parameters.mjs RG_PARAMETER) and the spike pools an
// INPUT round owns (src-js/gui-input-match.mjs championRgSpikeFactory). Self-contained: no WASM or engine is run.
import test from "node:test";
import assert from "node:assert/strict";
import { createGuiInputMatchHandlers } from "../src-js/gui-input-match.mjs";

// PPS BAND AUTO (on by default since Sold Slear 1.6) is off on these sides: at this PPS LIMIT it would start an RG-CB
// pool on a side without RG, and these tests are about the pools of the side's own setting.
const championParameters = (rgEnabled) => ({ ppsEnabled: true, pps: 1, selectionEnabled: true, selectionLimit: 2048, thinkTimeEnabled: false,
  thinkMs: 250, queueDepth: 14, ppsBandAutoEnabled: false, ...(rgEnabled ? { rgEnabled: true } : {}) });
const startBody = (left, right, extra = {}) => ({ left: "cc2-s2-champion", right: "cc2-s2-champion", seed: 7, maxTurns: null,
  leftParameters: championParameters(left), rightParameters: championParameters(right), ...extra });
const start = (handlers, body) => handlers.handle({ method: "POST", path: "/api/input-match/start", body });
const fakePool = (id, closed) => ({ id, request: async () => assert.fail("not searched"), close: async () => { closed.push(id); } });

test("RG (EXPERIMENTAL): only the current champion and Sold Slear 1.6 offer it, off by default and left out while off; FAIR turns it off", async () => {
  const { RG_PARAMETER, defaultBotParameters, normalizeBotParameters, fairComparisonBotParameters, botParameterCapability } = await import("../src-js/bot-parameters.mjs");
  assert.equal(RG_PARAMETER.defaultValue, false);
  assert.equal(Object.hasOwn(defaultBotParameters("cc2-s2-champion"), "rgEnabled"), false);
  assert.equal(Object.hasOwn(normalizeBotParameters("cc2-s2-champion", { rgEnabled: false }), "rgEnabled"), false);
  assert.equal(normalizeBotParameters("cc2-s2-champion", { rgEnabled: true }).rgEnabled, true);
  assert.equal(Object.hasOwn(fairComparisonBotParameters("cc2-s2-champion", { rgEnabled: true }), "rgEnabled"), false);
  assert.ok(botParameterCapability("cc2-s2-champion").parameters.some((p) => p.key === "rgEnabled"));
  for (const former of ["cc2-s2-champion-clear-speculation", "cc2-s2-champion-spsa-v11", "cc2-s2-champion-spsa-v10", "cc2-s2-champion-spsa-v7", "cc2-s2-champion-tree-reuse", "cc2-s2-champion-profile-b"]) {
    assert.throws(() => normalizeBotParameters(former, { rgEnabled: true }), /unsupported .* parameter rgEnabled/);
  }
});

test("RG (EXPERIMENTAL): a round starts a pool per ON side and closes it when replaced or closed; OFF starts none", async () => {
  const runtime = { closeSessions: async () => {} };
  const started = [], closed = [];
  const factory = async (id) => { const pool = { id, request: async () => assert.fail("not searched"), close: async () => { closed.push(id); } }; started.push(id); return pool; };
  const handlers = createGuiInputMatchHandlers({ runtime, championRgSpikeFactory: factory });
  const start = (left, right) => handlers.handle({ method: "POST", path: "/api/input-match/start",
    body: { left: "cc2-s2-champion", right: "cc2-s2-champion", seed: 7, maxTurns: null, leftParameters: championParameters(left), rightParameters: championParameters(right) } });
  const off = await start(false, false);
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.deepEqual(started, []);
  assert.equal(off.body.bots.some((b) => b.inputExecution.rg), false);
  const one = await start(false, true);
  assert.equal(one.status, 200, JSON.stringify(one.body));
  assert.deepEqual(started, ["right"]);
  assert.ok(one.body.bots[1].inputExecution.rg && !one.body.bots[0].inputExecution.rg);
  // A new round (an FT game or a restart) replaces the round and closes its pool.
  const both = await start(true, true);
  assert.equal(both.status, 200, JSON.stringify(both.body));
  assert.deepEqual(closed, ["right"]);
  assert.deepEqual(started, ["right", "left", "right"]);
  await handlers.handle({ method: "POST", path: "/api/input-match/close", body: { sessionId: both.body.sessionId } });
  assert.deepEqual(closed.sort(), ["left", "right", "right"]);
});

test("RG (EXPERIMENTAL): a host without a pool refuses it, and a pool that cannot start fails the start and closes the others", async () => {
  const runtime = { closeSessions: async () => {} };
  const params = { ppsEnabled: true, pps: 1, selectionEnabled: true, selectionLimit: 2048, thinkTimeEnabled: false, thinkMs: 250, queueDepth: 14, rgEnabled: true };
  const body = { left: "cc2-s2-champion", right: "cc2-s2-champion", seed: 7, maxTurns: null, leftParameters: params, rightParameters: params };
  const none = await createGuiInputMatchHandlers({ runtime }).handle({ method: "POST", path: "/api/input-match/start", body });
  assert.notEqual(none.status, 200);
  assert.match(JSON.stringify(none.body), /RG \(EXPERIMENTAL\) is unavailable on this host/);
  const closed = [];
  const failing = createGuiInputMatchHandlers({ runtime, championRgSpikeFactory: async (id) => {
    if (id === "right") throw new Error("no workers");
    return { request: async () => assert.fail("not searched"), close: async () => { closed.push(id); } };
  } });
  const refused = await failing.handle({ method: "POST", path: "/api/input-match/start", body });
  assert.notEqual(refused.status, 200);
  assert.match(JSON.stringify(refused.body), /RG \(EXPERIMENTAL\) could not start: no workers/);
  assert.deepEqual(closed, ["left"]);
});

test("RG (EXPERIMENTAL): a start replaced while its pools are starting closes them and fails", async () => {
  const closed = [];
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  const handlers = createGuiInputMatchHandlers({ runtime: { closeSessions: async () => {} },
    championRgSpikeFactory: async (id) => { await gate; return fakePool(id, closed); } });
  const first = start(handlers, startBody(false, true));
  await new Promise((resolve) => setImmediate(resolve));
  const second = await start(handlers, startBody(false, false));
  assert.equal(second.status, 200, JSON.stringify(second.body));
  release();
  const replaced = await first;
  assert.notEqual(replaced.status, 200);
  assert.match(JSON.stringify(replaced.body), /match-replaced/);
  assert.deepEqual(closed, ["right"]);
});

test("RG (EXPERIMENTAL): a start that fails after its pools started closes them", async () => {
  const closed = [];
  const handlers = createGuiInputMatchHandlers({ runtime: { closeSessions: async () => {} },
    championRgSpikeFactory: async (id) => fakePool(id, closed) });
  const refused = await start(handlers, startBody(true, true, { seed: -1 }));
  assert.notEqual(refused.status, 200);
  assert.deepEqual(closed.sort(), ["left", "right"]);
  // The handlers stay usable: a later start runs with fresh pools.
  const next = await start(handlers, startBody(false, true));
  assert.equal(next.status, 200, JSON.stringify(next.body));
});

// FRESH INCOMING: the same placement as RG (EXPERIMENTAL).
test("FRESH INCOMING: only the current champion and Sold Slear 1.6 offer it, off by default and left out while off; FAIR turns it off", async () => {
  const { FRESH_INCOMING_PARAMETER, defaultBotParameters, normalizeBotParameters, fairComparisonBotParameters, botParameterCapability } = await import("../src-js/bot-parameters.mjs");
  const { PRODUCT_FRESH_INCOMING } = await import("../src-js/gui-input-match.mjs");
  assert.deepEqual(PRODUCT_FRESH_INCOMING, { leadFrames: 8, maxPerPiece: 8 });
  assert.equal(FRESH_INCOMING_PARAMETER.defaultValue, false);
  assert.equal(Object.hasOwn(defaultBotParameters("cc2-s2-champion"), "freshIncomingEnabled"), false);
  assert.equal(Object.hasOwn(normalizeBotParameters("cc2-s2-champion", { freshIncomingEnabled: false }), "freshIncomingEnabled"), false);
  assert.equal(normalizeBotParameters("cc2-s2-champion", { freshIncomingEnabled: true }).freshIncomingEnabled, true);
  assert.equal(Object.hasOwn(fairComparisonBotParameters("cc2-s2-champion", { freshIncomingEnabled: true }), "freshIncomingEnabled"), false);
  assert.ok(botParameterCapability("cc2-s2-champion").parameters.some((p) => p.key === "freshIncomingEnabled"));
  for (const former of ["cc2-s2-champion-clear-speculation", "cc2-s2-champion-spsa-v11", "cc2-s2-champion-spsa-v10", "cc2-s2-champion-spsa-v7", "cc2-s2-champion-tree-reuse", "cc2-s2-champion-profile-b"]) {
    assert.throws(() => normalizeBotParameters(former, { freshIncomingEnabled: true }), /unsupported .* parameter freshIncomingEnabled/);
  }
});

test("RG-CB (EXPERIMENTAL): only the current champion and Sold Slear 1.6 offer it, off by default, mutually exclusive with RG, and FAIR turns it off", async () => {
  const { RG_CB_PARAMETER, defaultBotParameters, normalizeBotParameters, fairComparisonBotParameters, botParameterCapability } = await import("../src-js/bot-parameters.mjs");
  const { lowPpsBoostedParameters, ppsBandAutoParameters } = await import("../src-js/gui-input-match.mjs");
  assert.equal(RG_CB_PARAMETER.defaultValue, false);
  assert.equal(Object.hasOwn(defaultBotParameters("cc2-s2-champion"), "rgCbEnabled"), false);
  assert.equal(Object.hasOwn(normalizeBotParameters("cc2-s2-champion", { rgCbEnabled: false }), "rgCbEnabled"), false);
  assert.equal(normalizeBotParameters("cc2-s2-champion", { rgCbEnabled: true }).rgCbEnabled, true);
  assert.throws(() => normalizeBotParameters("cc2-s2-champion", { rgEnabled: true, rgCbEnabled: true }), /cannot both be enabled/);
  assert.equal(Object.hasOwn(fairComparisonBotParameters("cc2-s2-champion", { rgCbEnabled: true }), "rgCbEnabled"), false);
  assert.ok(botParameterCapability("cc2-s2-champion").parameters.some((p) => p.key === "rgCbEnabled"));
  for (const former of ["cc2-s2-champion-clear-speculation", "cc2-s2-champion-spsa-v11", "cc2-s2-champion-spsa-v10", "cc2-s2-champion-spsa-v7", "cc2-s2-champion-tree-reuse", "cc2-s2-champion-profile-b"]) {
    assert.throws(() => normalizeBotParameters(former, { rgCbEnabled: true }), /unsupported .* parameter rgCbEnabled/);
  }
  const boostParams = normalizeBotParameters("cc2-s2-champion", { ppsEnabled: true, pps: 3, selectionEnabled: true, selectionLimit: 2048, lowPpsBoostEnabled: true, rgCbEnabled: true });
  assert.equal(lowPpsBoostedParameters(boostParams).selectionLimit, 2048);
  const bandParams = normalizeBotParameters("cc2-s2-champion", { ppsEnabled: true, pps: 1, selectionEnabled: true, selectionLimit: 2048, ppsBandAutoEnabled: true, rgCbEnabled: true });
  assert.equal(ppsBandAutoParameters("cc2-s2-champion", bandParams).band, "none");
});

test("RG-CB (EXPERIMENTAL): starts a pool in rg-cb mode, coexists with RG on the opposite side, and renders tooltip", async () => {
  const { formatInputExecutionTooltip } = await import("../cc2-gui/field-render.mjs");
  const runtime = { closeSessions: async () => {} };
  const started = [], closed = [];
  const handlers = createGuiInputMatchHandlers({ runtime, championRgSpikeFactory: async (id) => { started.push(id); return fakePool(id, closed); } });
  const base = { ppsEnabled: true, pps: 1, selectionEnabled: true, selectionLimit: 2048, thinkTimeEnabled: false, thinkMs: 250, queueDepth: 14 };
  const startedRes = await handlers.handle({ method: "POST", path: "/api/input-match/start",
    body: { left: "cc2-s2-champion", right: "cc2-s2-champion", seed: 7, maxTurns: null,
      leftParameters: { ...base, rgEnabled: true }, rightParameters: { ...base, rgCbEnabled: true } } });
  assert.equal(startedRes.status, 200, JSON.stringify(startedRes.body));
  assert.deepEqual(started, ["left", "right"]);
  assert.equal(startedRes.body.bots[0].inputExecution.rg.mode, undefined);
  assert.equal(startedRes.body.bots[1].inputExecution.rg.mode, "rg-cb");
  assert.equal(startedRes.body.bots[1].inputExecution.rg.cbInvoked, 0);
  assert.equal(startedRes.body.bots[1].inputExecution.rg.cbChanged, 0);
  await handlers.handle({ method: "POST", path: "/api/input-match/close", body: { sessionId: startedRes.body.sessionId } });
  assert.deepEqual(closed.sort(), ["left", "right"]);
  // PPS BAND AUTO (the default of Sold Slear 1.6; the left side has it off) at PPS LIMIT 1 starts the same RG-CB pool
  // with FRESH INCOMING, at 10 the pool alone; above 10 none.
  const plain = { ...base, ppsBandAutoEnabled: false };
  for (const [pps, form, pools] of [[1, "rg-cb-fresh", ["right"]], [10, "rg-cb", ["right"]], [11, "none", []]]) {
    started.length = 0;
    const res = await handlers.handle({ method: "POST", path: "/api/input-match/start",
      body: { left: "cc2-s2-champion", right: "cc2-s2-champion", seed: 7, maxTurns: null,
        leftParameters: plain, rightParameters: { ...base, pps } } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(started, pools);
    assert.equal(res.body.bots[1].inputExecution.ppsBandAuto, form);
    assert.equal(res.body.bots[1].inputExecution.rg?.mode, form === "none" ? undefined : "rg-cb");
    assert.equal("incomingRedecisions" in res.body.bots[1].inputExecution, form === "rg-cb-fresh");
    assert.equal("incomingRedecisions" in res.body.bots[0].inputExecution, false);
    assert.equal("ppsBandAuto" in res.body.bots[0].inputExecution, false);
    await handlers.handle({ method: "POST", path: "/api/input-match/close", body: { sessionId: res.body.sessionId } });
  }
  const none = await createGuiInputMatchHandlers({ runtime }).handle({ method: "POST", path: "/api/input-match/start",
    body: { left: "cc2-s2-champion", right: "cc2-s2-champion", seed: 7, maxTurns: null,
      leftParameters: plain, rightParameters: { ...base, rgCbEnabled: true } } });
  assert.notEqual(none.status, 200);
  assert.match(JSON.stringify(none.body), /RG-CB \(EXPERIMENTAL\) is unavailable on this host/);
  const tooltip = formatInputExecutionTooltip({
    plannedLocks: 10, fallbackLocks: 0, naturalLocks: 0, publicStateMismatches: 0, lateResponses: 0, replans: 0,
    inputPlanReuses: 0, decisionMs: 100, planningMs: 20, incomingChanges: 0, incomingWaitSamples: 0,
    incomingWaitFrames: 0, incomingWaitMaxFrames: 0, incomingStaleAdoptions: 0,
    resolutionOutcomes: { preferred: 10, fallback: 0, notFound: 0, stale: 0 },
    pacedLocks: 10, deadlineExceededLocks: 0,
    rg: { mode: "rg-cb", decisions: 10, changed: 2, cbInvoked: 3, cbChanged: 1, ms: 350, cached: 4 },
  });
  assert.match(tooltip, /RG-CB（実験的）: 判断 10回 \/ 手を変えた 2回 \(20\.0%\)（うち CB 1回 \/ CB 発動 3回）/);
  // A side whose band RG-CB failed during the round says from which move it plays without the band.
  const fellBack = formatInputExecutionTooltip({ plannedLocks: 1, resolutionOutcomes: { preferred: 1, fallback: 0, notFound: 0, stale: 0 },
    ppsBandAuto: "fallback", ppsBandFallback: { atTurn: 12, frame: 900, reason: "spike down" } });
  assert.match(fellBack, /PPS BAND AUTO: RG-CB の探索が対局の途中で失敗したため、13 手目から OFF のときと同じ動きに切り替えました/);
});

// The band is the default of Sold Slear 1.6, so RG-CB that the band chose must not fail the round: without a spike pool
// the side plays the round as with the band off (Sold Slear 1.5) and says so. RG-CB the side turned on itself still fails.
test("PPS BAND AUTO: when its RG-CB cannot start, the side plays the round without the band; the side's own RG-CB still fails", async () => {
  const runtime = { closeSessions: async () => {} };
  const base = { ppsEnabled: true, pps: 1, selectionEnabled: true, selectionLimit: 2048, thinkTimeEnabled: false, thinkMs: 250, queueDepth: 14 };
  const start = (handlers, leftParameters, rightParameters) => handlers.handle({ method: "POST", path: "/api/input-match/start",
    body: { left: "cc2-s2-champion", right: "cc2-s2-champion", seed: 7, maxTurns: null, leftParameters, rightParameters } });
  const withoutBand = (execution) => {
    assert.equal(execution.ppsBandAuto, "unavailable");
    assert.equal("rg" in execution, false);
    assert.equal("incomingRedecisions" in execution, false);
  };
  // A host without a spike factory: both default sides (PPS LIMIT 1 and 3) play without the band.
  const noFactory = createGuiInputMatchHandlers({ runtime });
  const first = await start(noFactory, base, { ...base, pps: 3 });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  first.body.bots.forEach((bot) => withoutBand(bot.inputExecution));
  await noFactory.handle({ method: "POST", path: "/api/input-match/close", body: { sessionId: first.body.sessionId } });
  // A factory that fails for the right side only: the left side keeps its band and its pool, the right side goes without.
  const started = [], closed = [];
  const failing = createGuiInputMatchHandlers({ runtime, championRgSpikeFactory: async (id) => {
    if (id === "right") throw new Error("no workers");
    started.push(id);
    return fakePool(id, closed);
  } });
  const second = await start(failing, base, base);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.deepEqual(started, ["left"]);
  assert.equal(second.body.bots[0].inputExecution.ppsBandAuto, "rg-cb-fresh");
  assert.equal(second.body.bots[0].inputExecution.rg.mode, "rg-cb");
  withoutBand(second.body.bots[1].inputExecution);
  await failing.handle({ method: "POST", path: "/api/input-match/close", body: { sessionId: second.body.sessionId } });
  assert.deepEqual(closed, ["left"]);
  // RG-CB (EXPERIMENTAL) that the side turned on itself fails the start as before, and the pool already started is closed.
  started.length = 0; closed.length = 0;
  const third = await start(failing, base, { ...base, rgCbEnabled: true });
  assert.notEqual(third.status, 200);
  assert.match(JSON.stringify(third.body), /RG-CB \(EXPERIMENTAL\) could not start: no workers/);
  assert.deepEqual(closed, started);
});

test("RG (EXPERIMENTAL): a pool that can lease is kept between rounds, closes when idle or failed, and dispose closes it", async () => {
  const runtime = { closeSessions: async () => {} };
  const pools = [];
  const leasable = (id) => {
    const pool = { id, broken: false, closed: false, leases: [],
      request: async () => assert.fail("not searched"), isBroken: () => pool.broken, close: async () => { pool.closed = true; },
      lease: () => { const lease = { closed: false, request: async () => assert.fail("not searched"), close: async () => { lease.closed = true; } };
        pool.leases.push(lease); return lease; } };
    pools.push(pool);
    return pool;
  };
  const handlers = createGuiInputMatchHandlers({ runtime, championRgSpikeFactory: async (id) => leasable(id), rgPoolIdleMs: 40 });
  const first = await start(handlers, startBody(false, true));
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(pools.length, 1);
  // The next round (an FT game, a restart) closes the first round's lease and leases the same pool.
  const second = await start(handlers, startBody(false, true, { seed: 8 }));
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(pools.length, 1);
  assert.deepEqual(pools[0].leases.map((l) => l.closed), [true, false]);
  assert.equal(pools[0].closed, false);
  // Closed and left idle, it is closed after the idle time.
  await handlers.handle({ method: "POST", path: "/api/input-match/close", body: { sessionId: second.body.sessionId } });
  assert.equal(pools[0].closed, false);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(pools[0].closed, true);
  // A pool that failed is closed with its round, and the next round starts a new one.
  const third = await start(handlers, startBody(true, false, { seed: 9 }));
  assert.equal(pools.length, 2);
  pools[1].broken = true;
  await handlers.handle({ method: "POST", path: "/api/input-match/close", body: { sessionId: third.body.sessionId } });
  assert.equal(pools[1].closed, true);
  const fourth = await start(handlers, startBody(true, true, { seed: 10 }));
  assert.equal(fourth.status, 200, JSON.stringify(fourth.body));
  assert.equal(pools.length, 4);
  await handlers.handle({ method: "POST", path: "/api/input-match/close", body: { sessionId: fourth.body.sessionId } });
  assert.deepEqual(pools.slice(2).map((p) => p.closed), [false, false]);
  await handlers.dispose();
  assert.deepEqual(pools.slice(2).map((p) => p.closed), [true, true]);
});

test("RG (EXPERIMENTAL): a kept pool serves only its own side, and is kept only after the old lease's sent lines answered", async () => {
  const runtime = { closeSessions: async () => {} };
  const pools = [];
  const leasable = (id) => {
    const pool = { id, broken: false, closed: false, leases: [],
      request: async () => assert.fail("not searched"), isBroken: () => pool.broken, close: async () => { pool.closed = true; },
      lease: () => {
        let drain;
        const lease = { closed: false, drained: new Promise((resolve) => { drain = resolve; }), drain: () => drain(),
          request: async () => assert.fail("not searched"), close: () => { lease.closed = true; return lease.drained; } };
        pool.leases.push(lease); return lease;
      } };
    pools.push(pool);
    return pool;
  };
  const handlers = createGuiInputMatchHandlers({ runtime, championRgSpikeFactory: async (id) => leasable(id), rgPoolIdleMs: 10_000 });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
  const right = await start(handlers, startBody(false, true));
  assert.equal(right.status, 200, JSON.stringify(right.body));
  await handlers.handle({ method: "POST", path: "/api/input-match/close", body: { sessionId: right.body.sessionId } });
  // The round's lease is closed but a line it sent has not answered: the pool is not kept yet.
  assert.equal(pools[0].leases[0].closed, true);
  const left = await start(handlers, startBody(true, false, { seed: 8 }));
  assert.equal(pools.length, 2);
  assert.equal(pools[1].id, "left");
  // Once drained, the right pool is kept, and a left round still does not take it.
  pools[0].leases[0].drain();
  await tick();
  await handlers.handle({ method: "POST", path: "/api/input-match/close", body: { sessionId: left.body.sessionId } });
  // A pool that fails while its old lease drains (a dropped line's error) is closed, not kept.
  pools[1].broken = true;
  pools[1].leases[0].drain();
  await tick();
  assert.equal(pools[1].closed, true);
  assert.equal(pools[0].closed, false);
  const again = await start(handlers, startBody(true, true, { seed: 9 }));
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.deepEqual(pools.map((p) => p.id), ["right", "left", "left"]);
  assert.equal(pools[0].leases.length, 2);
  await handlers.dispose();
  await handlers.handle({ method: "POST", path: "/api/input-match/close", body: { sessionId: again.body.sessionId } });
  for (const pool of pools.slice(2)) pool.leases.at(-1).drain();
  pools[0].leases[1].drain();
  await tick();
  // After dispose, a lease that drains closes its pool instead of keeping it.
  assert.deepEqual(pools.map((p) => p.closed), [true, true, true]);
});
