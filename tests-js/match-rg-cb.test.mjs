// RG-CB outside TTRM INPUT (src-js/match-rg-cb.mjs), by its own setting and by PPS BAND AUTO, through the static match handlers: where it works, what it plays, and how
// its spike pools start, fail and end. The core and the spike search are fakes.
import assert from "node:assert/strict";
import test from "node:test";

import { canonicalize } from "../scripts/cs1.mjs";
import { createGuiRequestHandlers } from "../src-js/gui-request-handlers.mjs";
import { cc2MoveToCanonicalPlacement } from "../src-js/cc2-s2-adapter.mjs";
import { defaultBotParameters } from "../src-js/bot-parameters.mjs";
import { matchRgCbSides } from "../src-js/match-rg-cb.mjs";
import { fakeF14Decision } from "./helpers/fake-f14-decision.mjs";

const CHAMPION = "cc2-s2-champion", ON = { rgCbEnabled: true }, AUTO_OFF = { ppsBandAutoEnabled: false };
const pose = ({ piece, rotation, x, y, usedHold }) => canonicalize({ piece, rotation, x, y, usedHold });

/** The core: it plays the first piece in the middle and knows one other root move, at the left wall. Its moves lie on the floor, so a
 * side can lock only one of them. */
function fakeCore({ children = true } = {}) {
  const asked = [], other = new Map();
  return { asked, other, closed: 0,
    async decideF14(payload) {
      const { request, sessionKey } = payload, decision = fakeF14Decision(payload), { orientation, type, y } = decision.selectedMove.location;
      const move = { location: { type, orientation, x: type === "O" ? 0 : 1, y }, spin: "none" }, identity = canonicalize(move);
      other.set(sessionKey, cc2MoveToCanonicalPlacement({ queue: [type] }, move));
      asked.push({ sessionKey, diagnostics: request.diagnostics ?? null, budget: request.execution.weightOverrides.budget_gap_t4 !== undefined, selected: decision.selectedPlacement });
      if (request.diagnostics?.rootChildValues !== true || !children) return decision;
      return { ...decision, diagnostics: { ...decision.diagnostics, rootChildValues: { schema: "cc2-s2-root-child-values/1", draws: 2,
        children: [{ identity: decision.selectedIdentity, value: 1, draws: 1 }, { identity, value: 0.5, draws: 1 }] } } };
    },
    async closeSessions() { this.closed += 1; } };
}

/** Spike pools that find the second candidate 10 rows lower (at `other`), so RG plays it. `start(id)` runs before a pool starts; a pool's `fail` is what
 * its requests reject with. */
function fakePools({ start = null, other = 5 } = {}) {
  const pools = [];
  const factory = async (id) => {
    if (start !== null) await start(id);
    const pool = { id, broken: false, closed: false, leases: [], fail: null, isBroken: () => pool.broken, async close() { pool.closed = true; },
      lease() {
        const lease = { closed: false, async request({ requests }) {
          if (pool.fail !== null) throw new Error(pool.fail);
          return { replies: requests.map(({ id: line }, k) => ({ id: line, results: [{ F: k === 0 ? 15 : other, attack: 0, aliveDepth: 12, horizon: 12, balanceScore: 0 }] })) };
        }, async close() { lease.closed = true; } };
        pool.leases.push(lease);
        return lease;
      } };
    pools.push(pool);
    return pool;
  };
  return { pools, factory, open: () => pools.flatMap(({ leases }) => leases).filter(({ closed }) => !closed).length };
}

const call = (api, path, body = {}) => api.handle({ method: "POST", path: `/api/match/${path}`, body });
async function ok(api, path, body) {
  const { status, body: answer } = await call(api, path, body);
  assert.equal(status, 200, JSON.stringify(answer));
  return answer;
}
const match = (extra = {}) => ({ left: CHAMPION, right: "s2-simple", seed: 42, leftParameters: ON, ...extra });
const host = (core, pools) => createGuiRequestHandlers({ cc2: core, rgSpikePool: pools?.factory ?? null, wait: async () => {} });
async function stepUntilAsked(api, core, count = 1) {
  let view;
  for (let step = 0; step < 20 && core.asked.length < count; step += 1) view = await ok(api, "step");
  assert.ok(core.asked.length >= count);
  return view;
}

test("a side with RG-CB ON plays the rule's move, and the view counts it", async () => {
  const core = fakeCore(), pools = fakePools(), api = host(core, pools);
  const started = await ok(api, "start", match());
  assert.deepEqual(pools.pools.map(({ id }) => id), ["left"]);
  assert.deepEqual(started.bots[0].rg, { mode: "rg-cb", decisions: 0, applicable: 0, changed: 0, cbInvoked: 0, cbChanged: 0, ms: 0 });
  assert.equal(Object.hasOwn(started.bots[1], "rg"), false);
  const left = (await stepUntilAsked(api, core)).bots[0];
  assert.deepEqual([core.asked[0].diagnostics, core.asked[0].budget], [{ rootChildValues: true }, false]);
  assert.equal(pose(left.move), pose(core.other.get("left")));
  assert.notEqual(pose(left.move), pose(core.asked[0].selected));
  assert.deepEqual([left.rg.decisions, left.rg.applicable, left.rg.changed, left.rg.cbInvoked], [1, 1, 1, 0]);
});

test("OFF, under FAIR COMPARISON and in a real-time 1P match the core is asked as before and no pool starts", async () => {
  for (const body of [match({ leftParameters: AUTO_OFF }), match({ left: "cc2-s2-champion-pps-band-auto", leftParameters: {} }), match({ fairComparison: true })]) {
    const core = fakeCore(), pools = fakePools(), api = host(core, pools);
    const started = await ok(api, "start", body), left = (await stepUntilAsked(api, core)).bots[0];
    assert.equal(pools.pools.length, 0);
    assert.equal(core.asked[0].diagnostics, null);
    assert.equal(pose(left.move), pose(core.asked[0].selected));
    assert.equal([...started.bots, left].some((bot) => Object.hasOwn(bot, "rg")), false);
  }
  const core = fakeCore(), pools = fakePools(), api = host(core, pools);
  const started = await ok(api, "start", { left: "human", right: CHAMPION, seed: 42, rightParameters: ON });
  assert.equal(started.pacing.authority, "realtime-1p");
  await ok(api, "step", { lockFrame: 0 });
  assert.equal(core.asked[0].diagnostics, null);
  assert.equal(pools.pools.length, 0);
});

test("a turn match uses it", async () => {
  const core = fakeCore(), pools = fakePools(), api = host(core, pools);
  const started = await ok(api, "start", { left: "human", right: CHAMPION, seed: 42, rightParameters: ON, turnMatch: { enabled: true, order: "bot-first" } });
  assert.equal(started.pacing.authority, "turn");
  const right = (await ok(api, "step")).bots[1];
  assert.equal(pose(right.move), pose(core.other.get("right")));
  assert.equal(right.rg.changed, 1);
});

test("only a gated side with the setting ON plays it", () => {
  const turnMatch = { enabled: false }, types = { left: CHAMPION, right: "cc2-raw" };
  assert.deepEqual(matchRgCbSides({ types, parameters: { left: ON, right: {} }, humanSide: null, turnMatch }), { left: "own" });
  assert.deepEqual(matchRgCbSides({ types, parameters: { left: {}, right: ON }, humanSide: null, turnMatch }), {});
  assert.deepEqual(matchRgCbSides({ types: { left: "human", right: CHAMPION }, parameters: { left: {}, right: ON }, humanSide: "left", turnMatch }), {});
  assert.deepEqual(matchRgCbSides({ types: { left: CHAMPION, right: "cc2-s2-champion-pps-band-auto" }, parameters: { left: defaultBotParameters(CHAMPION), right: defaultBotParameters("cc2-s2-champion-pps-band-auto") }, humanSide: null, turnMatch }), { left: "auto" });
});

test("a host without the pool, or a pool that cannot start, refuses the match and keeps nothing open", async () => {
  const none = await call(host(fakeCore(), null), "start", match());
  assert.equal(none.status, 400);
  assert.match(none.body.error, /RG-CB \(EXPERIMENTAL\) is unavailable on this host/);
  const pools = fakePools({ start: async (id) => { if (id === "right") throw new Error("no workers"); } }), api = host(fakeCore(), pools);
  const refused = await call(api, "start", match({ right: CHAMPION, rightParameters: ON }));
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /RG-CB \(EXPERIMENTAL\) could not start: no workers/);
  assert.equal(pools.open(), 0);
  assert.equal((await call(api, "step")).status, 409);
});

test("a spike failure and a core without root child values stop the match without a winner", async () => {
  const core = fakeCore(), pools = fakePools(), api = host(core, pools);
  await ok(api, "start", match());
  pools.pools[0].fail = "worker crashed";
  pools.pools[0].broken = true;
  let failed;
  for (let step = 0; step < 4 && failed?.status !== 422; step += 1) failed = await call(api, "step");
  assert.equal(failed.status, 422);
  assert.match(failed.body.error, /RG-CB \(EXPERIMENTAL\) failed: worker crashed/);
  assert.equal(pools.open(), 0);
  // The match has no result, and a later step starts a new pool in place of the broken one.
  const next = await stepUntilAsked(api, core, core.asked.length + 1);
  assert.equal(next.outcome.complete, false);
  assert.equal(pools.pools.length, 2);

  const old = fakeCore({ children: false }), oldApi = host(old, fakePools());
  await ok(oldApi, "start", match());
  const answers = [await call(oldApi, "step"), await call(oldApi, "step")];
  assert.match(answers.find(({ status }) => status === 422).body.error, /needs a core that reports its root child values/);
});

test("the pool goes back when the match ends, is closed or is replaced, and the next game takes it", async () => {
  const core = fakeCore(), pools = fakePools(), api = host(core, pools);
  await ok(api, "start", match({ maxTurns: 1 }));
  let view;
  for (let step = 0; step < 10 && view?.outcome.complete !== true; step += 1) view = await ok(api, "step");
  assert.equal(view.outcome.complete, true);
  assert.equal(pools.open(), 0);
  await ok(api, "start", match({ seed: 43 }));
  await ok(api, "start", match({ seed: 44 }));
  assert.equal(pools.open(), 1);
  await ok(api, "close");
  assert.equal(pools.open(), 0);
  assert.equal(pools.pools.length, 1);
  assert.equal(pools.pools[0].leases.length, 3);
  await api.dispose();
  assert.equal(pools.pools[0].closed, true);
});

test("a start that another start or a close overtakes while its pool is starting leaves no pool in use", async () => {
  for (const overtake of [(api) => ok(api, "start", match({ leftParameters: AUTO_OFF })), (api) => ok(api, "close")]) {
    let open;
    const gate = new Promise((resolve) => { open = resolve; }), pools = fakePools({ start: () => gate }), api = host(fakeCore(), pools);
    const first = call(api, "start", match());
    await new Promise((resolve) => { setImmediate(resolve); });
    await overtake(api);
    open();
    assert.equal((await first).status, 409);
    assert.equal(pools.pools.length, 1);
    assert.equal(pools.open(), 0);
  }
});

test("by default PPS BAND AUTO chooses it for the current champion, in a match of two bots and in a turn match, not in a real-time 1P match", async () => {
  const core = fakeCore(), pools = fakePools(), api = host(core, pools);
  await ok(api, "start", match({ leftParameters: {} }));
  const left = (await stepUntilAsked(api, core)).bots[0];
  assert.equal(pose(left.move), pose(core.other.get("left")));
  assert.deepEqual([left.rg.auto, left.rg.changed], ["rg-cb-untimed", 1]);
  // With PER-MOVE BUDGET, whether that setting is ON as well or not; the match's own record keeps the settings as they are.
  assert.deepEqual([core.asked[0].budget, left.rg.perMoveBudget], [true, { half: 0, same: 1, double: 0 }]);
  const both = fakeCore(), second = host(both, fakePools());
  const own = await ok(second, "start", match({ leftParameters: { perMoveBudgetEnabled: true } }));
  assert.deepEqual([own.bots[0].rg.auto, own.botParameters.left.rgCbEnabled], ["rg-cb-untimed", undefined]);
  await stepUntilAsked(second, both);
  assert.equal(both.asked[0].budget, true);
  await ok(api, "start", { left: "human", right: CHAMPION, seed: 42, turnMatch: { enabled: true, order: "bot-first" } });
  assert.equal((await ok(api, "step")).bots[1].rg.auto, "rg-cb-untimed");
  assert.equal(Object.hasOwn((await ok(api, "start", { left: "human", right: CHAMPION, seed: 42 })).bots[1], "rg"), false);
});

test("where PPS BAND AUTO chose it a failure never stops the match: the side plays the core's moves and says so", async () => {
  // No pool on the host, or none that starts: from the first move.
  for (const pools of [null, fakePools({ start: async () => { throw new Error("no workers"); } })]) {
    const core = fakeCore(), api = host(core, pools);
    assert.equal((await ok(api, "start", match({ leftParameters: {} }))).bots[0].rg.auto, "unavailable");
    const left = (await stepUntilAsked(api, core)).bots[0];
    assert.deepEqual([core.asked[0].diagnostics, core.asked[0].budget], [null, false]);
    assert.equal(pose(left.move), pose(core.asked[0].selected));
    assert.equal(left.rg.decisions, 0);
  }
  // The side's own PER-MOVE BUDGET stays, and is still counted.
  const kept = fakeCore(), keptApi = host(kept, null);
  await ok(keptApi, "start", match({ leftParameters: { perMoveBudgetEnabled: true } }));
  const own = (await stepUntilAsked(keptApi, kept)).bots[0].rg;
  assert.deepEqual([kept.asked[0].budget, own.auto, own.perMoveBudget.same], [true, "unavailable", 1]);
  // A spike failure, or a core without root child values: this move and every later one, which searches as with PPS BAND AUTO OFF.
  for (const [cause, core] of [[/worker crashed/, fakeCore()], [/root child values/, fakeCore({ children: false })]]) {
    const pools = fakePools(), api = host(core, pools);
    await ok(api, "start", match({ leftParameters: {} }));
    pools.pools[0].fail = "worker crashed";
    const left = (await stepUntilAsked(api, core)).bots[0];
    assert.equal(core.asked.length, 1);
    assert.equal(pose(left.move), pose(core.asked[0].selected));
    assert.deepEqual([left.rg.auto, left.rg.fallback.atTurn, left.rg.decisions], ["fallback", 0, 0]);
    assert.match(left.rg.fallback.reason, cause);
    assert.equal(pools.open(), 0);
    // The fake core's second move collides with its first, so the later steps are only asked for, not checked.
    for (let step = 0; step < 6 && core.asked.length < 2; step += 1) await call(api, "step");
    assert.deepEqual(core.asked.slice(0, 2).map(({ budget, diagnostics }) => [budget, diagnostics !== null]), [[true, true], [false, false]]);
  }
});

test("the evaluation graph has the core's score whatever RG-CB does with the move, and once it is given up only where it was asked for", async () => {
  const points = (left) => left.evaluation.points, graph = { evaluationGraph: true };
  // The rule plays the other root move, or leaves the core's.
  for (const [pools, changed] of [[fakePools(), 1], [fakePools({ other: 15 }), 0]]) {
    const core = fakeCore(), api = host(core, pools);
    await ok(api, "start", match());
    const left = (await stepUntilAsked(api, core)).bots[0];
    assert.deepEqual([left.rg.changed, points(left), left.evaluation.missing], [changed, [[1, 0, 1]], null]);
  }
  // Its failure after the search keeps that search's score; given up before it, the core is asked for the graph alone.
  for (const [extra, later] of [[{}, "not-asked"], [graph, null]]) {
    const core = fakeCore(), pools = fakePools(), api = host(core, pools);
    await ok(api, "start", match({ leftParameters: {}, ...extra }));
    pools.pools[0].fail = "worker crashed";
    const failed = (await stepUntilAsked(api, core)).bots[0];
    assert.deepEqual([failed.rg.auto, points(failed), failed.evaluation.missing], ["fallback", [[1, 0, 1]], later]);
    const other = fakeCore(), without = host(other, null);
    await ok(without, "start", match({ leftParameters: {}, ...extra }));
    const left = (await stepUntilAsked(without, other)).bots[0];
    assert.deepEqual([left.rg.auto, other.asked[0].diagnostics !== null, points(left), left.evaluation.missing], ["unavailable", later === null, later === null ? [[1, 0, 1]] : [], later]);
  }
});

test("a failure of the core is no failure of RG-CB, whichever way it was chosen", async () => {
  for (const leftParameters of [ON, {}]) {
    const core = { ...fakeCore(), decideF14: async () => { throw new Error("core stopped"); } }, api = host(core, fakePools());
    await ok(api, "start", match({ leftParameters }));
    const answers = [await call(api, "step"), await call(api, "step")];
    assert.match(answers.find(({ status }) => status === 422).body.error, /core stopped/);
  }
});
