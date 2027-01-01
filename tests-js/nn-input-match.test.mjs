// The experimental network bot in the real round and handler of a real-time match (src-js/gui-input-match.mjs), on a clock that the
// test steps: what it is asked and may know, how its answer becomes inputs, and that no answer of it stops a round that can go on.
// The page's own client, worker part and search WASM run here with the module's stand-in for the network; the planner is the page's.
// THINK TIME is off and the planner's clock stands still, so every run of one kind is the same.
//
// Where a round holds something of the opponent or of garbage, and what looks at it here:
//   the referee's engines (holes, their random numbers, packets, every NEXT, statistics)    changed alone in the pairs below
//   the round's three answers (`publicState`, `opponentScreenObservation`, `recentSentRows`)  `faults`, field by field; the pairs
//   the request and the message to the worker                                                `faults`, the pairs
//   the handler's kept proposal and plan (`proposals`, `cachedPlans`) and an open question    the test of a piece that is planned again
//   the planner's job                                                                        its keys and the pairs
//   the worker and the search WASM                                                           nn-match-search.test.mjs: nothing stays
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { Engine, Tetromino } from "@haelp/teto/engine";
import { canonicalPlacementToGuiMove } from "../cc2-gui/analysis-proposal.mjs";
import { SILENT_LIMIT_MS, createNnMatchBot } from "../cc2-gui/nn-match.mjs";
import { matching } from "../cc2-gui/nn-worker.mjs";
import { formFaults } from "../scripts/nn-analysis-cases.mjs";
import { createGuiInputMatchHandlers } from "../src-js/gui-input-match.mjs";
import { createInputExecutionRound } from "../src-js/input-execution-round.mjs";
import { resolveInputJob } from "../src-js/input-public-job.mjs";
import { decodeIndex, matchClock } from "../src-js/nn-analysis-request.mjs";
import { networkMoves } from "../src-js/nn-input-decision.mjs";
import { armOf, openSearch, winRateOf } from "../src-js/nn-search-bridge.mjs";
import { projectOpponentScreenObservation } from "../src-js/opponent-screen-observation.mjs";

const WASM = "bot/s2-nn-search-wasm/target/wasm32-unknown-unknown/release/s2_nn_search_wasm.wasm";
const skip = !existsSync(WASM) && "search WASM not built: cargo build --release --target wasm32-unknown-unknown --manifest-path bot/s2-nn-search-wasm/Cargo.toml";
const BOT = "nn-screen-o", VISITS = 50, PLAIN = { ppsEnabled: false, visits: VISITS, thinkTimeEnabled: false };
const tap = (frame, key) => ["keydown", "keyup"].map((type) => ({ frame, type, data: { key, subframe: 0 } }));
const immediate = () => new Promise((resolve) => { setImmediate(resolve); });
const garbage = (iid, amt, frame) => [
  { frame, type: "ige", data: { type: "interaction", data: { type: "garbage", amt, size: 1, iid, gameid: 1, ackiid: 0 } } },
  { frame, type: "ige", data: { type: "interaction_confirm", data: { type: "garbage", iid, gameid: 1, frame } } }];

/** The current piece straight down: a plain opponent. */
function plainMove({ queue: [symbol], board }) {
  const piece = new Tetromino({ symbol: symbol.toLowerCase(), initialRotation: 0, boardHeight: 20, boardWidth: 10 });
  Object.assign(piece, { x: 3, y: 10 });
  piece.y -= Math.min(...piece.absoluteBlocks.map(([, y]) => y));
  while (piece.absoluteBlocks.some(([x, y]) => board[y]?.[x] != null)) piece.y += 1;
  return canonicalPlacementToGuiMove({ piece: symbol, rotation: "spawn", x: 3, y: piece.y - (symbol === "I" ? 3 : symbol === "O" ? 1 : 2), usedHold: false,
    rotationEvidence: { lastInputWasRotation: false, kickIndex: null, kickId: null, kickOffset: null } });
}
const { init, tick } = Engine.prototype;

/** A clock for a match whose work takes time: `sleep` ends when `advance` has come to it. One call of the network takes `networkMs`. */
function steppedClock(networkMs) {
  let time = 0;
  const waiting = [];
  return { networkMs, now: () => time, sleep: (ms) => new Promise((resolve) => { waiting.push({ at: time + ms, resolve }); }),
    async advance(ms) {
      const end = time + ms;
      for (;;) {
        await immediate();
        const next = waiting.filter(({ at }) => at <= end).sort((a, b) => a.at - b.at)[0];
        if (next === undefined) break;
        waiting.splice(waiting.indexOf(next), 1);
        time = next.at;
        next.resolve();
      }
      time = end;
    } };
}

/**
 * One match, stepped frame by frame; after each frame everything that is being worked out is waited for.
 * `hidden(engine, side)` changes a referee's engine after its tick and gives back how to undo that before the next one: what is read
 * between two ticks is read with the change, and the game itself goes on without it. `born(engine)` changes one when it is made, `events(engine, side)`
 * adds the referee's events to a tick. `searched(request, answer, side)` may answer in place of the search, `wrap` changes the bot,
 * `resolve` the planner. `keys(frame)` are the inputs of You (1P). With a `clock` (`steppedClock`) each frame takes its 1/60 s, and what
 * is not done by then goes on in the next one.
 */
async function match(t, { left = "human", right = BOT, seed = 42, parameters = PLAIN, leftParameters = parameters, frames = 60, until = () => false, keys = () => [], hidden = null, born = null,
  events = null, searched = null, wrap = (bot) => bot, resolve = resolveInputJob, propose = null, start = {}, clock = null } = {}) {
  let busy = 0, making = false;
  const engines = {}, undo = new Map(), asks = [], plans = [], bytes = readFileSync(WASM), workers = [];
  const now = () => clock?.now() ?? 0;
  // The end of a test puts mocks of one method back oldest first, which would leave that of its first match in place for the tests after it.
  t.mock.restoreAll();
  t.mock.method(performance, "now", now);
  t.mock.method(Engine.prototype, "init", function (...args) { const made = init.apply(this, args); if (making) born?.(this); return made; });
  t.mock.method(Engine.prototype, "tick", function (list) {
    const target = list.find(({ type, data }) => type === "ige" && data.type === "target");
    if (target) engines[target.data.data.targets[0] === 2 ? "left" : "right"] = this;
    const side = Object.keys(engines).find((name) => engines[name] === this);
    if (side === undefined) return tick.call(this, list);
    undo.get(side)?.();
    const result = tick.call(this, [...list, ...(events?.(this, side) ?? [])]);
    if (hidden !== null) undo.set(side, hidden(this, side));
    return result;
  });

  class StandIn extends EventTarget {
    constructor(url, options) {
      super();
      this.index = workers.push(this) - 1;
      this.answer = matching({ post: (data) => { this.dispatchEvent(Object.assign(new Event("message"), { data: structuredClone(data) })); }, turn: async () => {},
        load: async (loading) => {
          loading("WebGPU");
          const { search, standIn } = await openSearch(bytes);
          return { backend: "WebGPU", rows: 32, network: async (rows, count) => { if (clock !== null && !making) await clock.sleep(clock.networkMs); return standIn(rows, count); },
            search: async (request, network, live, rows) => { const answer = await search(request, network, live, rows); return searched?.(request, answer, this.index) ?? answer; } };
        } });
      assert.equal(options.name, "s2-nn-match");
    }
    postMessage(message) {
      if (message.id !== undefined) asks.push({ frame: view?.clock.logicalFrame, at: engines.right.frame, worker: this.index, message: structuredClone(message),
        hidden: JSON.stringify(["left", "right"].map((side) => [engines[side].queue.snapshot(), engines[side].garbageQueue.snapshot(), engines[side].stats, engines[side].board.state.slice(23).flat().filter(Boolean).length])),
        seen: Object.fromEntries(["left", "right"].map((side) => [side, { cells: engines[side].board.state.flat().map((cell) => (cell === null ? "_" : cell.mino.length === 1 ? cell.mino.toUpperCase() : "G")).join(""),
          queue: [engines[side].falling.symbol, ...engines[side].queue].map((piece) => piece.toUpperCase()), hold: engines[side].held?.toUpperCase() ?? null, pieces: engines[side].stats.pieces, pending: engines[side].garbageQueue.size, cleared: engines[side].lastWasClear }])) });
      busy += 1;
      void this.answer(structuredClone(message)).then(() => { busy -= 1; });
    }
    terminate() {}
  }
  const networkBot = wrap(createNnMatchBot({ type: BOT, label: "Nold Nlear", assets: { version: "1", bytes: { WebGPU: 1e6 } }, network: "R", WorkerType: StandIn, notify: () => {} }), engines);
  const prepared = [];
  const runtime = { closeSessions: async () => {}, prepareSessions: async ({ sessions }) => { prepared.push(...sessions); },
    propose: async (payload) => propose(payload),
    resolveInput: async (payload) => {
      busy += 1;
      try {
        const result = await resolve(payload);
        if (payload.request.type === BOT) plans.push({ payload: structuredClone(payload), result: structuredClone(result) });
        return result;
      } finally { busy -= 1; }
    } };
  const handlers = createGuiInputMatchHandlers({ runtime, networkBot, now });
  const call = (path, body) => handlers.handle({ method: "POST", path: `/api/input-match/${path}`, body });
  let view = null;
  making = true;
  const started = await call("start", { left, right, seed, leftParameters: left === BOT ? leftParameters : undefined, rightParameters: right === BOT ? parameters : undefined, ...start });
  making = false;
  assert.equal(started.status, 200, JSON.stringify(started.body));
  view = started.body;
  const settle = async () => { for (let quiet = 0; quiet < 2;) { await immediate(); quiet = busy === 0 ? quiet + 1 : 0; } };
  const step = async () => {
    const frame = view.clock.logicalFrame, result = await call("step", { sessionId: view.sessionId, frame: frame + 1, ...(left === "human" ? { inputs: keys(frame) } : {}) });
    if (result.status === 200) view = result.body;
    await (clock === null ? settle() : clock.advance(1000 / 60));
    return result;
  };
  for (let frame = 0; frame < frames && view.status === "active" && !until(view); frame += 1) {
    const result = await step();
    assert.equal(result.status, 200, `frame ${frame + 1}: ${JSON.stringify(result.body)}`);
  }
  const bot = () => view.bots[left === BOT && right !== BOT ? 0 : 1];
  return { asks, plans, engines, workers, prepared, handlers, call, step, settle, get view() { return view; }, get bot() { return bot(); }, get stats() { return bot().inputExecution.network; } };
}
const close = async (played) => { await played.call("close", { sessionId: played.view.sessionId }); };

/** What is wrong with a message to the worker, written here apart from the code that makes it. */
function faults({ message: { id, request, limits }, message, seen, at }, own, opponent) {
  const found = [], must = (ok, what) => { if (!ok) found.push(what); };
  must(Object.keys(message).sort().join() === "id,limits,request" && Number.isSafeInteger(id), "message keys");
  must(JSON.stringify(Object.keys(limits).sort()) === '["ms","visits"]', "limit keys");
  must(Array.isArray(request.sent) && request.sent.length === 8 && request.sent.every((rows) => Number.isSafeInteger(rows) && rows >= 0), "sent");
  found.push(...formFaults({ ...request, sent: Array(8).fill(0) }, armOf(limits.visits)));
  must(Number.isSafeInteger(request.opponent.pendingRows) && request.opponent.next.length === 5 && request.opponent.board.length <= 23, "observation size");
  must(request.before.queue.length <= 15, "NEXT");
  // Every value is that of the frame the question is asked in, on both sides.
  const [me, them] = [seen[own], seen[opponent]];
  must(request.before.cells === me.cells.replace(/_+$/u, "") && request.before.queue === me.queue.slice(0, 15).join("") && request.before.hold === me.hold && request.before.pendingRows === me.pending && request.before.lastWasClear === me.cleared, "own state");
  const rows = Array.from({ length: 23 }, (_, y) => them.cells.slice(y * 10, y * 10 + 10).replace(/[^_G]/gu, "X"));
  while (rows.length > 0 && rows.at(-1) === "__________") rows.pop();
  must(request.opponent.current.piece === them.queue[0] && request.opponent.next.join("") === them.queue.slice(1, 6).join("") && request.opponent.hold === them.hold && request.opponent.pendingRows === them.pending
    && JSON.stringify(request.opponent.board) === JSON.stringify(rows), "opponent of another frame");
  must(request.pieces === matchClock({ frame: at, pieces: me.pieces, timeProgression: true }), "clock");
  return found;
}
const PLANNER = ["minStartFrame", "movement", "naturalGravity", "preferredWitness", "request", "reuse", "startFrame", "timeProgression"];
/** All that the decisions came to while no garbage had risen: the bytes that were asked, the candidates in their order, the job of the
 *  planner, and the inputs it chose. */
const decided = ({ asks, plans }) => decidedOf(asks.filter(({ seen }) => !/G/u.test(seen.left.cells + seen.right.cells)), plans.filter(({ payload }) => !/G/u.test(payload.request.decision.board.cells)));
const decidedOf = (asks, plans) => ({ asked: asks.map(({ frame, message }) => [frame, JSON.stringify(message)]), candidates: plans.map(({ payload }) => JSON.stringify([payload.request.moves, payload.preferredWitness])),
  jobs: plans.map(({ payload }) => JSON.stringify({ ...payload, request: { ...payload.request, decision: { ...payload.request.decision, incoming: null } } })), inputs: plans.map(({ result }) => JSON.stringify(result.plan?.events ?? result.status)) });

// --- what the bot may know -------------------------------------------------------------------------------------------------------
/** You (1P) drops pieces at these frames; the bot answers a changing opponent. */
const drops = (frame) => ([4, 15, 27, 41].includes(frame) ? tap(frame, "hardDrop") : []);
/** What no screen shows of the opponent, but for the garbage on its way (that is below), changed while it can be read. */
function hide(engine) {
  const queue = Array.from(engine.queue), bag = structuredClone(engine.queue.bag.snapshot()), stats = structuredClone(engine.stats), { state } = engine.board;
  engine.queue.splice(5, Infinity, ...queue.slice(5).reverse(), "i", "o");
  engine.queue.bag.fromSnapshot({ ...bag, rng: (bag.rng ?? 1) + 12_345 });
  for (const key of ["pieces", "lines"]) engine.stats[key] += 7;
  for (const key of Object.keys(engine.stats.garbage)) engine.stats.garbage[key] += 7;
  state[24][3] = state[30][0] = { mino: "t", connections: 0 };
  return () => {
    engine.queue.splice(0, Infinity, ...queue);
    engine.queue.bag.fromSnapshot(bag);
    Object.assign(engine.stats, stats, { garbage: Object.assign(engine.stats.garbage, stats.garbage) });
    state[24][3] = state[30][0] = null;
  };
}

test("a question holds the request's fields and the limits only, with both players of the frame it is asked in", { skip }, async (t) => {
  // Against You, who has garbage on the way, and later garbage of the bot's own.
  const rows = (engine, side) => (engine.frame === 3 ? garbage(1, side === "left" ? 2 : 3, 3) : []);
  const played = await match(t, { keys: drops, events: rows, frames: 120, parameters: { ...PLAIN, ppsEnabled: true, pps: 4 } });
  assert.ok(played.asks.length >= 6, `${played.asks.length} questions`);
  for (const ask of played.asks) assert.deepEqual(faults(ask, "right", "left"), [], JSON.stringify(ask.message));
  assert.deepEqual(played.asks[0].message.limits, { visits: VISITS, ms: null });
  assert.ok(played.asks.some(({ message }) => message.request.opponent.pendingRows > 0) && played.asks.some(({ message }) => message.request.before.dueThisLockRows > 0)
    && played.asks.some(({ message }) => /G/u.test(message.request.before.cells)), "garbage on both sides, and some that has risen");
  assert.equal(played.stats.assumedScreens, 0);
  for (const { payload } of played.plans) {
    assert.deepEqual(Object.keys(payload).filter((key) => !PLANNER.includes(key)), []);
    assert.deepEqual(Object.keys(payload.request).sort(), ["decision", "engine", "id", "moves", "sessionKey", "type"]);
    assert.deepEqual(payload.request.engine, { botType: BOT, engineId: BOT });
  }
  assert.deepEqual(played.prepared[0], { sessionKey: `${played.view.sessionId}/right`, type: BOT, plannerOnly: true });
  await close(played);
});

test("the check of a question finds a field too many, a value of another frame and a missing one", { skip }, async (t) => {
  const played = await match(t, { keys: drops, frames: 30 });
  const ask = played.asks.at(-1), broken = (edit) => { const copy = structuredClone(ask); edit(copy.message, copy); return faults(copy, "right", "left"); };
  assert.deepEqual(broken(() => {}), []);
  const edits = { "a field in the message": (m) => { m.frame = 1; }, "a field in the limits": (m) => { m.limits.seed = 1; }, "a field in the request": (m) => { m.request.garbage = []; }, "a field of the own side": (m) => { m.request.before.packets = [3]; },
    "a field of the observation": (m) => { m.request.opponent.stats = {}; }, "a sixth NEXT": (m) => { m.request.opponent.next.push("I"); }, "the cells of the falling piece": (m) => { m.request.opponent.current.cells = [[0, 0]]; },
    "no opponent": (m) => { m.request.opponent = undefined; m.request.opponent = { ...ask.message.request.opponent, board: ["X_________"] }; }, "another HOLD": (m) => { m.request.opponent.hold = m.request.opponent.hold === "T" ? "I" : "T"; },
    "rows on the way that are not there": (m) => { m.request.before.pendingRows += 1; }, "a last lock that was another": (m) => { m.request.before.lastWasClear = !m.request.before.lastWasClear; }, "another clock": (m) => { m.request.pieces += 1; m.request.opponent.frame += 60; }, "nine sends": (m) => { m.request.sent.push(0); } };
  for (const [name, edit] of Object.entries(edits)) assert.notDeepEqual(broken(edit), [], name);
  await close(played);
});

/** Two matches that a screen cannot tell apart, and that differ in what the referee holds. */
async function same(t, name, one, two, enough = 4) {
  const first = await match(t, one), second = await match(t, two), [a, b] = [first, second].map(decided);
  assert.ok(a.asked.length >= enough && a.inputs.length >= enough - 1, `${name}: ${a.asked.length} questions, ${a.inputs.length} plans`);
  assert.ok(a.asked.every((_, i) => (i === 0 && a.asked.length > 1) || first.asks[i].hidden !== second.asks[i]?.hidden), `${name}: the pair differs in what is hidden`);
  await close(first);
  await close(second);
  return [a, b, first, second];
}
const alike = async (...pair) => { const [a, b, first] = await same(...pair); assert.deepEqual(b, a, pair[1]); return first; };

test("what no screen shows of You changes neither the question, the candidates nor the inputs", { skip }, async (t) => {
  await alike(t, "NEXT from the 6th, rows from the 24th, random numbers, statistics", { keys: drops }, { keys: drops, hidden: (engine, side) => (side === "left" ? hide(engine) : null) });
});

test("nor does it with a bot as the opponent, nor what that bot is thinking of", { skip }, async (t) => {
  const bot = { left: "cc2-s2-f14", start: { leftParameters: { pps: 2 } }, frames: 28 };
  const quick = async ({ state }) => ({ moves: [plainMove(state)] });
  await alike(t, "the same opponent", { ...bot, propose: quick }, { ...bot, propose: quick, hidden: (engine, side) => (side === "left" ? hide(engine) : null) });
  // One opponent has its plan ready and waits for its pace, the other is still searching.
  const [a, b, ready, searching] = await same(t, "the opponent's own search", { ...bot, propose: quick, seed: 7 }, { ...bot, propose: () => new Promise(() => {}), seed: 7, hidden: () => null, born: (engine) => { engine.garbageQueue.fromSnapshot({ ...engine.garbageQueue.snapshot(), lastTankTime: 1 }); } });
  assert.deepEqual(b, a);
  assert.ok(ready.view.bots[0].inputExecution.decisionMs !== undefined && searching.view.bots[0].inputExecution.resolutionOutcomes.preferred === 0 && ready.view.bots[0].inputExecution.resolutionOutcomes.preferred > 0);
});

const PACED = { ...PLAIN, ppsEnabled: true, pps: 1 };
/** Rows on their way to both sides: `amounts` as `[rows, frame]`. */
const onTheWay = (amounts) => (engine) => amounts.flatMap(([rows, frame], i) => (engine.frame === frame ? garbage(i + 1, rows, frame) : []));
const reseed = (engine) => { engine.garbageQueue.fromSnapshot({ ...engine.garbageQueue.snapshot(), seed: 987_654_321 }); };
const risen = (view) => view.bots.some(({ board }) => board.some((row) => row.includes("G")));

test("garbage that has not risen is two numbers: its holes, its random numbers, its parts and its arrival stay out", { skip }, async (t) => {
  // As fast as it can the bot places pieces until the rows are due; at one piece a second they are due at its first lock.
  for (const [parameters, at, due, enough] of [[PLAIN, 1, 0, 4], [PACED, 0, 6, 1]]) {
    const common = { parameters, until: risen, frames: 70 }, rows = { ...common, events: onTheWay([[4, at], [2, at]]) };
    for (const [name, other] of [["other holes", { ...rows, born: reseed }], ["other parts, in another order", { ...common, events: onTheWay([[1, at], [3, at], [2, at]]) }]]) {
      const { asks } = await alike(t, name, rows, other, enough), { before, opponent } = asks[enough - 1].message.request;
      assert.deepEqual([before.pendingRows, before.dueThisLockRows, opponent.pendingRows], [6, due, 6], name);
    }
  }
  // Another time of arrival, after the last frame that the first lock (60) takes rows of: the second piece has all six due at its own.
  const paced = { parameters: PACED, until: risen, frames: 125 };
  const { asks } = await alike(t, "another arrival", { ...paced, events: onTheWay([[4, 45], [2, 50]]) }, { ...paced, events: onTheWay([[4, 48], [2, 53]]) }, 2);
  assert.deepEqual([asks[1].message.request.before.pendingRows, asks[1].message.request.before.dueThisLockRows], [6, 6]);
});

test("the numbers themselves, and holes that have risen, may change a decision", { skip }, async (t) => {
  const common = { frames: 60 }, four = { ...common, events: onTheWay([[4, 1]]) };
  const one = await match(t, four), more = await match(t, { ...common, events: onTheWay([[5, 1]]) }), other = await match(t, { ...four, born: reseed });
  const texts = [one, more, other].map(({ asks }) => asks.map(({ message }) => JSON.stringify(message.request)));
  assert.notDeepEqual(texts[1], texts[0], "one row more on the way");
  const at = texts[0].findIndex((text, i) => text !== texts[2][i]);
  assert.ok(at > 0 && /G/u.test(one.asks[at].message.request.before.cells), "alike until the rows have risen, and then two boards");
  for (const played of [one, more, other]) await close(played);
});

test("each thing the screen shows of the opponent changes the question", { skip }, async (t) => {
  const base = await match(t, { keys: drops, frames: 12 }), known = JSON.stringify(base.asks.at(-1).message.request);
  const show = {
    field: (engine) => { const row = engine.board.state[5]; row[5] = { mino: "gb", connections: 0 }; return () => { row[5] = null; }; },
    HOLD: (engine) => { const { held } = engine; engine.held = "s"; return () => { engine.held = held; }; },
    "the fifth NEXT": (engine) => { const piece = engine.queue[4]; engine.queue[4] = piece === "i" ? "o" : "i"; return () => { engine.queue[4] = piece; }; },
    B2B: (engine) => { engine.stats.b2b += 2; return () => { engine.stats.b2b -= 2; }; }, combo: (engine) => { engine.stats.combo += 2; return () => { engine.stats.combo -= 2; }; },
  };
  for (const [name, hidden] of Object.entries(show)) {
    const played = await match(t, { keys: drops, frames: 12, hidden: (engine, side) => (side === "left" ? hidden(engine) : null) });
    assert.notEqual(JSON.stringify(played.asks.at(-1).message.request), known, name);
    await close(played);
  }
  const rows = await match(t, { keys: drops, frames: 12, events: (engine, side) => (side === "left" && engine.frame === 1 ? garbage(1, 3, 1) : []) });
  assert.notEqual(JSON.stringify(rows.asks.at(-1).message.request), known, "rows on the way");
  for (const played of [base, rows]) await close(played);
});

test("a build that lets a hidden value into a permitted field is found by the pairs", { skip }, async (t) => {
  // The hole of the next rows, in the count of the rows the bot sent: every field and every type is as it should be.
  const leaking = (bot, engines) => ({ ...bot, open: async (side) => { const player = await bot.open(side); return { ...player, ask: (request, limits) => {
    const { seed } = engines[side].garbageQueue.snapshot();
    return player.ask({ ...request, sent: [seed % 10, ...request.sent.slice(1)] }, limits);
  } }; } });
  const common = { until: risen, wrap: leaking, events: onTheWay([[4, 1], [2, 1]]) };
  const [a, b, played] = await same(t, "a leak", common, { ...common, born: reseed });
  assert.deepEqual(played.asks.flatMap((ask) => faults(ask, "right", "left")), [], "its form shows nothing");
  assert.notDeepEqual(b, a);
});

test("with the bot on both sides each worker is asked about its own side alone", { skip }, async (t) => {
  const played = await match(t, { left: BOT, frames: 24, leftParameters: { ...PLAIN, visits: 60 } });
  assert.equal(played.workers.length, 2);
  for (const [worker, own, opponent, visits] of [[0, "left", "right", 60], [1, "right", "left", VISITS]]) {
    const mine = played.asks.filter((ask) => ask.worker === worker);
    assert.ok(mine.length >= 5);
    for (const ask of mine) { assert.deepEqual(faults(ask, own, opponent), []); assert.equal(ask.message.limits.visits, visits); }
  }
  assert.deepEqual(played.view.bots.map(({ inputExecution: { network } }) => [network.backend, network.lastVisits]), [["WebGPU", 60], ["WebGPU", VISITS]]);
  await close(played);
});

test("what a worker is sent says nothing of when the other side's bot thinks", { skip }, async (t) => {
  // The left search has no answer for any board, so its pieces only fall: its pace changes when it is asked, and nothing that shows.
  const falls = { left: BOT, frames: 140, searched: (request, answer, worker) => (worker === 0 ? { cannotHandle: "nothing" } : answer) };
  const played = [];
  // Under 0.5 PPS a piece is asked about only when its lock comes near.
  for (const leftParameters of [PLAIN, { ...PLAIN, ppsEnabled: true, pps: 0.25 }]) {
    const one = await match(t, { ...falls, leftParameters });
    played.push(one);
    await close(one);
  }
  const [a, b] = played.map(({ asks }) => asks.filter(({ worker }) => worker === 1)), others = played.map(({ asks }) => asks.filter(({ worker }) => worker === 0).map(({ frame }) => frame));
  assert.deepEqual(b.map(({ frame, seen }) => [frame, seen]), a.map(({ frame, seen }) => [frame, seen]), "the two matches look the same");
  assert.ok(a.length >= 5);
  assert.notDeepEqual(others[1], others[0]);
  assert.ok(a.some(({ frame }) => others[0].filter((at) => at <= frame).length !== others[1].filter((at) => at <= frame).length), "the left side had asked more often in one of them");
  assert.deepEqual(b.map(({ message }) => JSON.stringify(message)), a.map(({ message }) => JSON.stringify(message)));
  assert.deepEqual(a.map(({ message: { id } }) => id), a.map((_, i) => i + 1));
});

test("a piece that is planned again keeps the answer it has, and nothing of a later frame enters it", { skip }, async (t) => {
  // The first two plans come too late: the piece is planned again.
  let refused = 0;
  const late = (payload) => (payload.request.type === BOT && (refused += 1) <= 2 ? { status: "stale" } : resolveInputJob(payload));
  const played = await match(t, { keys: drops, resolve: late, frames: 9 });
  assert.equal(played.plans.length >= 3, true);
  assert.equal(played.asks.filter(({ seen }) => seen.right.pieces === 0).length, 1, "You dropped a piece meanwhile, and the piece was not asked about again");
  assert.equal(played.bot.inputExecution.replans, 2);
  assert.deepEqual(played.plans[1].payload.request.moves, played.plans[0].payload.request.moves);
  assert.deepEqual(played.plans[1].payload.preferredWitness, played.plans[0].payload.preferredWitness);
  await close(played);

  // Also when You dropped a piece and rows came for the bot between the two: a kept answer is that of its question, and only the
  // planner's job, which holds nothing of You, is of the new frame.
  const waits = (payload) => (payload.request.decision.incoming.pendingRows === 0 ? { status: "stale" } : resolveInputJob(payload));
  const again = await match(t, { keys: drops, resolve: waits, frames: 9, events: (engine, side) => (side === "right" && engine.frame === 5 ? garbage(1, 4, 5) : []) });
  const asked = again.asks.filter(({ seen }) => seen.right.pieces === 0);
  for (const ask of again.asks) assert.deepEqual(faults(ask, "right", "left"), []);
  assert.deepEqual(asked.map(({ message: { request } }) => [request.before.pendingRows, request.opponent.board]), [[0, []]]);
  const jobs = again.plans.filter(({ payload }) => payload.request.decision.lockTime.piecesPlaced === 0), last = jobs.at(-1).payload;
  assert.deepEqual([jobs[0].payload.request.decision.incoming.pendingRows, last.request.decision.incoming.pendingRows, again.view.bots[0].stats.turns], [0, 4, 1]);
  assert.deepEqual([last.request.moves, last.preferredWitness], [jobs[0].payload.request.moves, jobs[0].payload.preferredWitness]);
  // The next piece is asked about with everything of its own frame.
  assert.ok(again.asks.some(({ message: { request } }) => request.pieces === 1 && request.before.pendingRows === 4 && request.opponent.board.length > 0));
  await close(again);
});

// --- from the answer to the inputs -------------------------------------------------------------------------------------------------
/** The answer with `move` first chosen, the others in their order. */
const choosing = (answer, move) => ({ ...answer, move });

test("the candidates are the search's choice and then its order, one for each pose, and never the same twice", { skip }, async (t) => {
  const played = await match(t, { frames: 40, keys: drops });
  const { payload } = played.plans.at(-1), { decision } = payload.request, state = { pieces: decision.pieces };
  const { search, standIn } = await openSearch(readFileSync(WASM));
  const { request } = played.asks.findLast(({ seen }) => seen.right.pieces === decision.lockTime.piecesPlaced).message;
  const { move, ranking: ranked } = await search(request, async (rows, count) => standIn(rows, count), { visits: VISITS, ms: null, since: 0, progress() {}, stopped: async () => false });
  const ranking = ranked.map(([index]) => index);
  const poseOf = (index) => { const { usedHold: _, piece, key, unreached: { rotation, x, y } } = decodeIndex(index, state); return JSON.stringify([piece, rotation, x, y, key.split("|")[0]]); };

  const whole = networkMoves({ move, ranking }, decision, false);
  assert.ok(whole.moves.length === 16 && new Set(whole.moves.map(({ location }) => JSON.stringify(location))).size === 16);
  assert.equal(whole.skipped, 0);
  assert.deepEqual(whole.moves, payload.request.moves);
  // The choice leads wherever the order has it: with one legal move the order may be empty, and when every move loses it is not the reason of the choice.
  assert.deepEqual(networkMoves({ move: ranking[3], ranking: [] }, decision, false).moves.length, 1);
  const third = networkMoves({ move: ranking[2], ranking }, decision, false), alone = networkMoves({ move: ranking[2], ranking: [] }, decision, false);
  assert.deepEqual([third.moves[0], third.witness], [alone.moves[0], alone.witness]);
  assert.equal(third.moves.filter((next) => JSON.stringify(next) === JSON.stringify(alone.moves[0])).length, 1);
  assert.deepEqual(networkMoves({ move: ranking[0], ranking: ranking.slice(0, 1) }, decision, false).moves.length, 1);
  assert.equal(third.witness.usedHold, ranking[2] >= 2880);

  // HOLD is the current piece: every pose is two moves to the search and one candidate here. The planner takes the list.
  const twin = structuredClone(decision);
  twin.pieces.hold = twin.pieces.current;
  const own = ranking.filter((index) => index < 2880), pairs = own.flatMap((index) => [index + 2880, index]);
  const paired = networkMoves({ move: pairs[1], ranking: pairs }, twin, false);
  assert.equal(paired.moves.length, Math.min(16, new Set(own.map(poseOf)).size));
  assert.equal(paired.witness.usedHold, false);
  assert.equal(networkMoves({ move: pairs[0], ranking: pairs }, twin, false).witness.usedHold, true);
  assert.equal(resolveInputJob({ ...payload, movement: { ...payload.movement, hold: twin.pieces.hold.toLowerCase() }, request: { ...payload.request, decision: twin, moves: paired.moves }, preferredWitness: paired.witness }).status, "planned");

  // A move the engine has no lock for is passed over, and nothing is left when there is no other.
  const nowhere = 3 * 23, some = networkMoves({ move: nowhere, ranking }, decision, false);
  assert.deepEqual([some.skipped, some.moves.length], [1, 16]);
  assert.deepEqual(networkMoves({ move: nowhere, ranking: [] }, decision, false), { moves: [], witness: null, skipped: 1 });
  for (const wrong of [{ move: null, ranking }, { move: 5760, ranking }, { move, ranking: null }, { move, ranking: [[1, 2]] }, {}]) assert.throws(() => networkMoves(wrong, decision, false), /another form/u);
  await close(played);
});

test("two spins of one pose are one candidate, played as the search chose the first of them", { skip }, async (t) => {
  // Beside an overhang a pose can be entered by a turn or without one. The search has the spins of a pose as moves of their own.
  const played = await match(t, { frames: 2 }), { decision } = played.plans[0].payload.request;
  const slot = structuredClone(decision), rows = ["GGGG_GGGGG", "GGG___GGGG", "GGG__GGGGG"];
  slot.board.cells = rows.join("").padEnd(400, "_");
  slot.pieces.current = "T";
  const spun = [];
  for (const pose of [0, 1, 2, 3].flatMap((turn) => [2, 3, 4, 5].flatMap((x) => [0, 1, 2, 3].map((y) => turn * 720 + x * 72 + y * 3)))) {
    const plain = networkMoves({ move: pose, ranking: [pose + 1, pose + 2] }, slot, false);
    assert.ok(plain.moves.length <= 1, "one pose");
    if (3 - plain.skipped >= 2) spun.push(pose);
  }
  assert.ok(spun.length >= 1, "a pose with more than one spin");
  for (const pose of spun) for (const first of [0, 1, 2]) {
    const { moves, witness } = networkMoves({ move: pose + first, ranking: [pose, pose + 1, pose + 2] }, slot, false), alone = networkMoves({ move: pose + first, ranking: [] }, slot, false);
    if (alone.moves.length === 1) assert.deepEqual([moves, witness], [alone.moves, alone.witness]);
  }
  await close(played);
});

/** What a plan locks, and what a move of the search names: HOLD, piece, cells and spin. */
const lockOf = ({ lock: { usedHold, piece, cells, spin } }) => [usedHold, piece, cells.split(";").map((cell) => cell.split(",").map(Number)).map(([x, y]) => y * 10 + x).sort((a, b) => a - b).join("."), spin];
const chosenLock = (index, { pieces }) => { const { usedHold, piece, key } = decodeIndex(index, { pieces }); return [usedHold, piece, ...key.split("|")]; };
const pressed = (events) => events.filter(({ type }) => type === "keydown").map(({ data }) => data.key);

test("HOLD is pressed when the search chose it, with the same piece in HOLD and with HOLD empty and the same piece next", { skip }, async (t) => {
  // The first piece goes to HOLD; then no HOLD until its like comes.
  const never = (answer) => choosing(answer, answer.ranking.map(([index]) => index).find((index) => index < 2880));
  const cases = {
    "the piece in HOLD is the current one": { when: ({ before: { hold, queue } }) => hold === queue[0], first: true, after: (before) => ({ hold: before.queue[0], queue: before.queue.slice(1, 6) }) },
    "HOLD is empty and the next piece is the current one": { when: ({ before: { hold, queue } }) => hold === null && queue[1] === queue[0], first: false, after: (before) => ({ hold: before.queue[0], queue: before.queue.slice(2, 7) }) },
  };
  for (const [name, { when, first, after }] of Object.entries(cases)) {
    let done = null;
    const searched = (request, answer) => {
      if (answer.move === undefined) return null;
      if (done === null && when(request)) { done = { request, move: answer.ranking.map(([index]) => index).find((index) => index >= 2880) }; return choosing(answer, done.move); }
      if (first && request.before.hold === null) return choosing(answer, answer.ranking.map(([index]) => index).find((index) => index >= 2880));
      return never(answer);
    };
    // A seed whose first bag ends with the piece that the second begins with.
    let seed = 1;
    const like = (value) => { const { players: [player] } = createInputExecutionRound({ seed: value }).refereeView(), queue = [player.current, ...player.next]; return queue[6] === queue[7]; };
    if (!first) while (!like(seed)) seed += 1;
    const played = await match(t, { seed, searched, frames: 400, until: () => done !== null });
    assert.ok(done !== null, name);
    const { payload, result } = played.plans.at(-1), pieces = payload.request.decision.lockTime.piecesPlaced;
    assert.equal(result.selection.adoptionRank, 0, name);
    assert.equal(payload.preferredWitness.usedHold, true, name);
    assert.equal(pressed(result.plan.events).filter((key) => key === "hold").length, 1, name);
    // What the engine then has is what the search counted on.
    while (played.bot.stats.turns === pieces) assert.equal((await played.step()).status, 200);
    const wanted = after(done.request.before);
    assert.equal(played.bot.hold, wanted.hold, name);
    assert.equal([played.bot.current, ...played.bot.next].join("").slice(0, 5), wanted.queue, name);
    assert.deepEqual(lockOf(result.plan), chosenLock(done.move, payload.request.decision), name);
    await close(played);
  }
});

test("a move that a turn ends is played with that turn", { skip }, async (t) => {
  // Moves whose spin the search counted: the plan has to lock with it.
  let spins = 0;
  const chosen = new Map(), searched = (request, answer) => {
    if (answer.move === undefined) return null;
    const spin = answer.ranking.map(([index]) => index).find((index) => index % 3 !== 0);
    if (spin !== undefined) chosen.set(request.pieces, spin);
    return spin === undefined ? null : choosing(answer, spin);
  };
  for (const seed of [3, 5]) {
    const played = await match(t, { seed, searched, frames: 160 });
    for (const { payload, result } of played.plans) {
      const { decision } = payload.request, move = chosen.get(decision.lockTime.piecesPlaced);
      if (move === undefined || result.status !== "planned" || result.selection.adoptionRank !== 0) continue;
      spins += 1;
      assert.notEqual(result.plan.lock.spin, "none");
      assert.deepEqual(lockOf(result.plan), chosenLock(move, decision));
    }
    chosen.clear();
    await close(played);
  }
  assert.ok(spins >= 1, `${spins} spins`);
});

/** `rows` as blocks of the bot's board, from the tick on in which its `pieces`-th piece is in play. */
const blocks = (cells) => (engine) => { for (const [x, y] of cells) engine.board.state[y][x] ??= { mino: "gb", connections: 0 }; };
const columns = (height, xs) => xs.flatMap((x) => Array.from({ length: height }, (_, y) => [x, y]));

test("a board with blocks above the visible field is played on, with the search's own moves", { skip }, async (t) => {
  // Beside an open spawn, up to rows from which some locks would leave the policy's 24; and a stack with a block over its side.
  for (const [name, cells] of Object.entries({ "row 20 beside the spawn": columns(21, [0]), "both sides up to row 22": columns(23, [0, 1, 2, 7, 8, 9]), "a wall over the spawn's side": [...columns(18, [0, 1, 2, 3, 4, 5, 6, 7, 8]), [0, 22]] })) {
    const raise = blocks(cells), played = await match(t, { frames: 40, keys: drops, hidden: (engine, side) => { if (side === "right" && engine.frame === 1) raise(engine); return undefined; } });
    const high = played.asks.filter(({ message: { request } }) => request.before.cells.length > 200);
    assert.ok(high.length >= 1, name);
    for (const ask of high) assert.deepEqual(faults(ask, "right", "left"), [], name);
    assert.deepEqual([played.stats.noInput.unplayable, played.stats.moves >= 1, played.bot.stats.turns >= 1], [0, true, true], name);
    assert.ok(played.plans.some(({ payload, result }) => payload.request.decision.board.cells.slice(200).replaceAll("_", "") !== "" && result.status === "planned"), name);
    await close(played);
  }
});

test("a piece that is lifted over the stack after a clear (Clutch) is placed from there, and one that finds no place gets no input", { skip }, async (t) => {
  // The first piece, an O, is given no answer: it falls into its gap and clears two rows. By then blocks stand where the next piece
  // appears, and the engine lifts it over them: with room beside them, or on a stack from which every lock is too high for the policy.
  const gap = [0, 1, 2, 3, 6, 7, 8, 9], over = { room: [3, 4, 5, 6].flatMap((x) => [23, 24].map((y) => [x, y])), none: [[9, 26], ...[0, 1, 2, 3, 4, 5, 6, 7, 8].flatMap((x) => [21, 22, 23, 24, 25].map((y) => [x, y]))] };
  for (const [name, cells] of Object.entries(over)) {
    let raised = false;
    const played = await match(t, { frames: 3000, until: (view) => view.bots[1].stats.turns === 1, searched: (request, answer) => (request.pieces === 0 ? { cannotHandle: "the first piece" } : answer), hidden: (engine, side) => {
      if (side !== "right") return undefined;
      if (engine.frame === 1) blocks(columns(2, gap))(engine);
      if (!raised && engine.stats.pieces === 0 && engine.falling.y < 15) { raised = true; blocks(cells)(engine); }
      return undefined;
    } });
    assert.ok(raised, "the spawn was filled");
    assert.deepEqual([played.asks[0].message.request.before.queue[0], played.asks[0].message.request.before.lastWasClear], ["O", false]);
    assert.deepEqual([played.view.status, played.bot.stats.turns, played.bot.lastClear?.lines], ["active", 1, 2]);
    assert.ok(played.bot.activeCells.every(([, y]) => y > 22), JSON.stringify(played.bot.activeCells));
    for (let i = 0; i < 60 && played.bot.stats.turns === 1 && played.view.status === "active"; i += 1) assert.equal((await played.step()).status, 200);
    const asks = played.asks.filter(({ message: { request } }) => request.pieces === 1), { candidates } = played.stats.noInput, unplayable = played.stats.noInput.unplayable - played.asks.filter(({ message: { request } }) => request.pieces === 0).length;
    assert.ok(asks.length >= 1 && asks.every(({ message: { request } }) => request.before.lastWasClear === true), name);
    for (const ask of asks) assert.deepEqual(faults(ask, "right", "left"), [], name);
    // Without an input the piece only falls, and that may end the round.
    if (name === "none") assert.deepEqual([asks.length, unplayable, played.stats.moves, played.plans.length], [1, 1, 0, 0]);
    else {
      const { payload, result } = played.plans[0];
      assert.deepEqual([unplayable, candidates, payload.request.decision.lockTime.piecesPlaced, result.status], [0, 0, 1, "planned"]);
      assert.deepEqual(["piece", "rotation", "x", "y", "usedHold"].map((key) => result.placement[key]), ["piece", "rotation", "x", "y", "usedHold"].map((key) => payload.preferredWitness[key]), "the search's own choice");
    }
    await close(played);
  }
});

test("when the planner reaches none of the candidates the piece waits, whatever the reasons, and the next one is asked about", { skip }, async (t) => {
  const reasons = [["unreachable", "node-budget"], ["natural-lock"], ["time-budget", "frame-budget"], []];
  let pieces = 0;
  const resolve = (payload) => {
    const wanted = payload.request.decision.lockTime.piecesPlaced;
    if (wanted >= reasons.length) return resolveInputJob(payload);
    pieces = wanted;
    const { boundary } = resolveInputJob(payload);
    return { status: "not-found", boundary, attempts: reasons[wanted].map((reason) => ({ status: "not-found", reason })) };
  };
  // The turn of a match by turns, and NO GRAVITY: no gravity takes the piece down, the hard drop of a bot without a plan does.
  for (const start of [{}, { turnMatch: { enabled: true, ratio: 1 } }, { naturalGravity: false }]) {
    const byTurns = start.turnMatch !== undefined;
    const played = await match(t, { resolve, start, frames: byTurns ? 200 : 5000, keys: (frame) => (byTurns && frame % 5 === 0 ? tap(frame, "hardDrop") : []), until: (view) => view.bots[1].stats.turns > reasons.length });
    assert.equal(played.view.status, "active");
    assert.ok(played.bot.stats.turns > reasons.length, `${played.bot.stats.turns} pieces`);
    assert.equal(pieces, 3);
    assert.equal(played.stats.noInput.unreached, reasons.length);
    assert.equal(played.bot.inputExecution.pathBudgetWaits, 1);
    assert.ok(played.plans.at(-1).result.status === "planned");
    await close(played);
  }
});

for (const [title, start, turns] of [["", {}, 0], [", and with NO GRAVITY it is hard-dropped", { naturalGravity: false }, 1]])
test(`a piece whose HOLD is used already is not asked about${title}`, { skip }, async (t) => {
  // The HOLD of a plan was pressed and the plan then dropped; here the engine's HOLD is simply used.
  const played = await match(t, { start, frames: 20, until: (view) => view.bots[1].stats.turns > 0,
    hidden: (engine, side) => { if (side === "right" && engine.stats.pieces === 0) engine.holdLocked = true; return undefined; } });
  assert.equal(played.asks.filter(({ message: { request } }) => request.pieces === 0).length, 0);
  assert.equal(played.stats.noInput.hold, 1);
  assert.equal(played.view.status, "active");
  assert.equal(played.bot.stats.turns, turns);
  await close(played);
});

// --- a natural lock that comes before the search is done ------------------------------------------------------------------------------
/** A stack that reaches the piece where it appears: gravity locks that piece 31 frames after it is there, and the side is out. */
const HIGH = [...columns(21, [3, 4, 5, 6]), ...columns(12, [0, 1, 2, 7, 8])];
const ONE_CLASS = { searching: 0, planning: 0, lapsed: 0, noMove: 0, unreached: 0, other: 0 };

test("on a high stack a slow search is cut in time for the natural lock, and its move is played", { skip }, async (t) => {
  // 2,000 visits are 63 calls of 32 rows or more, so they take 500 ms; one call is short.
  for (const today of [true, false]) {
    const clock = steppedClock(500 / 63), raise = blocks(HIGH), limits = [];
    // `today`: the time of the question as it was before it followed the natural lock.
    const wrap = (bot) => ({ ...bot, open: async (side) => { const player = await bot.open(side); return { ...player, ask(request, asked) {
      limits.push(asked);
      return player.ask(request, today ? { ...asked, ms: 500 } : asked);
    } }; } });
    const played = await match(t, { clock, wrap, parameters: {}, until: (view) => view.bots[1].stats.turns > 0,
      resolve: async (payload) => { await clock.sleep(5); return resolveInputJob(payload); },
      hidden: (engine, side) => { if (side === "right" && engine.frame === 1) raise(engine); return undefined; } });
    const { plannedLocks, naturalLocks, network } = played.bot.inputExecution;
    assert.deepEqual(limits[0], { visits: 2000, ms: 400 });
    assert.equal(network.timeCuts, 1);
    assert.ok(network.lastVisits >= 32 && network.lastVisits < 2000, `${network.lastVisits} visits`);
    if (today) {
      assert.deepEqual([played.view.status, played.view.outcome.winnerBotId, played.view.clock.logicalFrame], ["complete", "left", 32]);
      assert.deepEqual([plannedLocks, naturalLocks, network.noKeyLocks], [0, 1, { ...ONE_CLASS, lapsed: 1 }]);
    } else {
      assert.deepEqual([played.view.status, plannedLocks, naturalLocks, network.noKeyLocks], ["active", 1, 0, ONE_CLASS]);
      assert.ok(network.timeShortened >= 1);
      assert.ok(played.plans[0].result.plan.events.some(({ type }) => type === "keydown"), "keys");
    }
    await close(played);
  }
});

test("the time of a question is the one before, or what the natural lock leaves, and none with THINK TIME off", async () => {
  const wanted = [[HIGH, {}, 383, 1], [HIGH, { thinkMs: 300 }, 300, 0], [HIGH, { pps: 0.2, thinkMs: 5000 }, 383, 1], [HIGH, { ppsEnabled: false, thinkMs: 10_000 }, 383, 1],
    [HIGH, { thinkTimeEnabled: false }, null, 0], [HIGH, { thinkTimeEnabled: false, ppsEnabled: false }, null, 0],
    // The lock is further away than the search takes.
    [columns(19, [3, 4, 5, 6]), {}, 500, 0], [[], {}, 500, 0], [[], { ppsEnabled: false, thinkMs: 10_000 }, 10_000, 0]];
  for (const [right, rightParameters, ms, shortened] of wanted) {
    const { bot, asked } = scripted(), { call, start } = handlersOf(bot, undefined, { initialGarbageById: { right } }), { sessionId } = await start({ rightParameters });
    const { body } = await call("step", { sessionId, frame: 1 });
    assert.deepEqual(asked.map(({ limits }) => limits), [{ visits: 2000, ms }], JSON.stringify(rightParameters));
    assert.equal(body.bots[1].inputExecution.network.timeShortened, shortened, JSON.stringify(rightParameters));
    await call("close", { sessionId });
  }
});

test("a piece that nothing can save any more is asked about with the least time", async () => {
  // The first piece locks unanswered, and its answer keeps the worker until the second one has lain there for 25 frames.
  const { bot, asked } = scripted(), { call, start } = handlersOf(bot, undefined, { initialGarbageById: { right: columns(19, [3, 4, 5, 6]) } }), { sessionId } = await start();
  let frame = 0, view = null;
  const step = async () => { const { status, body } = await call("step", { sessionId, frame: frame += 1 }); assert.equal(status, 200, JSON.stringify(body)); view = body; };
  while (view?.bots[1].stats.turns !== 1) await step();
  const locked = frame;
  while (frame < locked + 25) await step();
  asked[0].resolve({ cancelled: true });
  await step();
  await step();
  assert.deepEqual(asked.map(({ limits }) => limits.ms), [500, 10]);
  while (view.status === "active") await step();
  assert.ok(frame < locked + 40, "the second piece locked where it appeared");
  const { network } = view.bots[1].inputExecution;
  assert.deepEqual([network.timeShortened, network.noKeyLocks], [1, { ...ONE_CLASS, searching: 2 }]);
});

test("a natural lock without an input is counted at once by where the bot was, also when it ends the round", async () => {
  const everyMove = { move: 0, ranking: Array.from({ length: 5760 }, (_, i) => i), visits: 500, cut: false, ms: 1 };
  const real = async (payload) => resolveInputJob(payload);
  const cases = { searching: [real, null], planning: [() => new Promise(() => {}), everyMove], lapsed: [real, everyMove, 29], noMove: [real, { cannotHandle: "no legal move" }],
    unreached: [async (payload) => ({ status: "not-found", boundary: resolveInputJob(payload).boundary, attempts: [] }), everyMove] };
  for (const [name, [resolve, answer, at = 1]] of Object.entries(cases)) {
    const { bot, asked } = scripted(), { call, start } = handlersOf(bot, resolve, { initialGarbageById: { right: HIGH } }), { sessionId } = await start();
    let view = null;
    for (let frame = 1; view?.status !== "complete"; frame += 1) {
      assert.ok(frame <= 31, name);
      const { status, body } = await call("step", { sessionId, frame });
      assert.equal(status, 200, `${name}: ${JSON.stringify(body)}`);
      view = body;
      if (frame < 31) assert.deepEqual(view.bots[1].inputExecution.network.noKeyLocks, ONE_CLASS, name);
      if (frame === at && answer !== null) asked[0].resolve(answer);
    }
    const { naturalLocks, network } = view.bots[1].inputExecution;
    assert.deepEqual([view.clock.logicalFrame, view.outcome.winnerBotId, naturalLocks, asked.length], [31, "left", 1, 1], name);
    assert.deepEqual(network.noKeyLocks, { ...ONE_CLASS, [name]: 1 });
  }
});

test("a piece whose HOLD is used already is none of those, and a hard drop in place of gravity is not counted", { skip }, async (t) => {
  const raise = blocks(HIGH);
  for (const [start, other] of [[{}, 1], [{ naturalGravity: false }, 0]]) {
    const played = await match(t, { start, until: (view) => view.status === "complete", hidden: (engine, side) => {
      if (side === "right" && engine.frame === 1) { raise(engine); engine.holdLocked = true; }
      return undefined;
    } });
    assert.deepEqual([played.view.status, played.bot.inputExecution.naturalLocks, played.stats.noKeyLocks], ["complete", 1, { ...ONE_CLASS, other }]);
  }
});

// --- the rows a lock sent ------------------------------------------------------------------------------------------------------------
test("the round tells the rows each of the last eight locks sent after cancelling, of every kind of lock", async (t) => {
  // The left side has a well on the right and clears four rows with each I; rows of the opponent wait for some of its locks.
  const attacks = [];
  let left = null, right = null, incoming = 0;
  t.mock.method(Engine.prototype, "tick", function (events) {
    const target = events.find(({ type, data }) => type === "ige" && data.type === "target")?.data.data.targets[0];
    if (target === 2) left = this;
    if (target === 1) right = this;
    const extra = this === left && incoming > 0 ? garbage(100 + this.frame, incoming, this.frame) : [];
    if (this === left) incoming = 0;
    return tick.call(this, [...events, ...extra]);
  });
  const round = createInputExecutionRound({ seed: 42 }), sent = [];
  assert.deepEqual(round.recentSentRows("left"), Array(8).fill(0));
  const total = () => round.refereeView().players[0].stats.garbage, press = (...keys) => { for (const key of keys) round.tick({ left: tap(round.frame, key) }); };
  /** One lock: a full board under an open column, the rows on their way to this side, and how the piece comes down. */
  const lock = async ({ rows = 0, waiting = 0, natural = false }) => {
    for (const { board } of [left, right]) for (let y = 0; y < 40; y += 1) for (let x = 0; x < 10; x += 1) board.state[y][x] = null;
    left.queue[0] = "i";
    if (waiting > 0) { incoming = waiting; round.tick({}); }
    const before = total(), count = round.lockCount("left"), columnsOfI = left.falling.symbol === "i";
    for (let y = 0; y < rows; y += 1) for (let x = 0; x < 10; x += 1) if (x !== 9) left.board.state[y][x] = { mino: "gb", connections: 0 };
    left.board.state[rows][0] = { mino: "gb", connections: 0 };
    if (columnsOfI && rows > 0) press("rotateCW", ...Array(9).fill("moveRight"));
    if (natural) for (let i = 0; round.lockCount("left") === count; i += 1) { assert.ok(i < 5000); round.tick({}); } else press("hardDrop");
    assert.equal(round.lockCount("left"), count + 1);
    const after = total();
    sent.unshift(after.sent - before.sent);
    attacks.unshift(after.attack - before.attack);
    assert.deepEqual(round.recentSentRows("left"), [...sent, ...Array(8).fill(0)].slice(0, 8));
  };
  round.tick({});
  await lock({});
  for (const waiting of [0, 1, 0, 2, 40]) await lock({ rows: 4, waiting });
  await lock({ natural: true });
  await lock({ rows: 4 });
  await lock({});
  await lock({ rows: 4, natural: true });
  assert.ok(sent.some((rows, i) => rows > 0 && rows === attacks[i]), "nothing cancelled");
  assert.ok(sent.some((rows, i) => rows > 0 && rows < attacks[i]), "a part cancelled");
  assert.ok(sent.some((rows, i) => rows === 0 && attacks[i] > 0), "all cancelled");
  assert.ok(sent.length > 8 && attacks.some((rows) => rows === 0));
  assert.deepEqual(round.recentSentRows("right"), Array(8).fill(0));
  assert.throws(() => round.recentSentRows("nobody"), /active input round player required/u);
});

// --- the end of a search in a match ---------------------------------------------------------------------------------------------------
/** A bot whose answers the test gives: `open` as cc2-gui/nn-match.mjs has it, `asked` with every question. */
function scripted() {
  const asked = [], opened = [];
  return { asked, opened, bot: { type: BOT, open: async (side) => { opened.push(side); return { backend: "WebGPU", ask(request, limits) {
    const question = { side, request, limits, cancelled: 0, abandoned: 0 };
    question.answer = new Promise((resolve, reject) => { Object.assign(question, { resolve, reject }); });
    asked.push(question);
    return { answer: question.answer, cancel() { question.cancelled += 1; }, abandon() { question.abandoned += 1; question.resolve({ cancelled: true }); } };
  } }; } } };
}
function handlersOf(bot, resolve = async () => ({ status: "stale" }), more = {}) {
  const handlers = createGuiInputMatchHandlers({ now: () => 0, ...more, networkBot: bot, runtime: { closeSessions: async () => {}, resolveInput: resolve } });
  const call = async (path, body) => { const result = await handlers.handle({ method: "POST", path: `/api/input-match/${path}`, body }); for (let i = 0; i < 6; i += 1) await immediate(); return result; };
  return { call, start: async (body = {}) => (await call("start", { left: "human", right: BOT, seed: 42, ...body })).body };
}

test("PPS LIMIT, VISITS and THINK TIME reach the question", async () => {
  const wanted = [[{}, { visits: 2000, ms: 500 }], [{ pps: 2, thinkMs: 1000 }, { visits: 2000, ms: 350 }], [{ pps: 1, thinkMs: 900, visits: 500 }, { visits: 500, ms: 700 }], [{ pps: 1, thinkMs: 120, visits: 80 }, { visits: 80, ms: 120 }],
    [{ ppsEnabled: false, thinkMs: 900 }, { visits: 2000, ms: 900 }], [{ thinkTimeEnabled: false, visits: 1000 }, { visits: 1000, ms: null }]];
  for (const [rightParameters, limits] of wanted) {
    const { bot, asked } = scripted(), { call, start } = handlersOf(bot), { sessionId, pacing } = await start({ rightParameters });
    await call("step", { sessionId, frame: 1 });
    assert.deepEqual(asked.map((question) => question.limits), [limits], JSON.stringify(rightParameters));
    assert.equal(asked[0].request.arm, armOf(limits.visits));
    assert.equal(pacing.declaredPpsByBotId.right, rightParameters.ppsEnabled === false ? null : rightParameters.pps ?? 1);
    await call("close", { sessionId });
    assert.equal(asked[0].abandoned, 1);
  }
  // A match by turns has no pace: the time of a move is THINK TIME itself.
  const { bot, asked } = scripted(), { call, start } = handlersOf(bot), { sessionId } = await start({ rightParameters: { pps: 2, thinkMs: 1000 }, turnMatch: { enabled: true, ratio: 1 } });
  for (let frame = 1; frame <= 12 && asked.length === 0; frame += 1) await call("step", { sessionId, frame, inputs: frame === 3 ? tap(2, "hardDrop") : [] });
  assert.equal(asked[0].limits.ms, 1000);
  await call("close", { sessionId });
});

test("the setting NEXT reaches the question of a match, and the opponent's NEXT stays at five", async () => {
  const asks = [];
  for (const rightParameters of [{}, { nextPieces: 14 }, { nextPieces: 5 }]) {
    const { bot, asked } = scripted(), { call, start } = handlersOf(bot), { sessionId } = await start({ rightParameters });
    await call("step", { sessionId, frame: 1 });
    asks.push(JSON.stringify(asked[0].request));
    const { before, opponent } = asked[0].request;
    // The current piece and its NEXT: a round shows 13 at its first piece.
    assert.deepEqual([before.queue.length, opponent.next.length], [1 + (rightParameters.nextPieces === 5 ? 5 : 13), 5]);
    await call("close", { sessionId });
  }
  assert.equal(asks[1], asks[0]);
});

test("with NEXT 5 the search answers every question with moves the engine locks, and they are played", { skip }, async (t) => {
  const played = await match(t, { keys: drops, parameters: { ...PLAIN, nextPieces: 5 } });
  assert.ok(played.asks.length >= 6 && played.bot.stats.turns >= 5, `${played.asks.length} questions, ${played.bot.stats.turns} pieces`);
  for (const { message: { request } } of played.asks) assert.deepEqual([request.before.queue.length, request.opponent.next.length], [6, 5]);
  const { moves, visits, skippedMoves, noInput } = played.stats;
  assert.ok(moves >= 6 && visits === moves * VISITS, `${visits} visits in ${moves} moves`);
  assert.deepEqual([skippedMoves, noInput], [0, { hold: 0, unplayable: 0, candidates: 0, unreached: 0 }]);
  assert.ok(played.plans.every(({ payload, result }) => payload.preferredWitness !== null && result.status === "planned"));
  await close(played);
});

test("every move of the network bot leaves its search's win rate, at the turn and the frame it was asked about", { skip }, async (t) => {
  const searched = new Map(), points = new Map();
  const played = await match(t, { keys: drops, searched: (request, answer) => { searched.set(request.pieces + 1, winRateOf(answer.ranking)); },
    until: (view) => { for (const point of view.bots[1].evaluation.points) points.set(point[0], point); return false; } });
  assert.ok(points.size >= 5 && points.size >= played.bot.stats.turns, `${points.size} points, ${played.bot.stats.turns} pieces`);
  for (const [turn, frame, value] of points.values()) {
    assert.equal(value, searched.get(turn));
    assert.ok(value > 0 && value < 1);
    assert.ok(played.asks.some(({ frame: asked, message: { request } }) => request.pieces === turn - 1 && frame - asked <= 1), `turn ${turn} at ${frame}`);
  }
  assert.equal(played.view.bots[0].evaluation, null);
  // The diagnostics, which the tooltip and the text report show, and what the bot is asked have none of it.
  assert.doesNotMatch(JSON.stringify([played.bot.inputExecution, played.asks.map(({ message }) => message)]), /winRate|evaluation/u);
  await close(played);
});

test("the piece is gone while it is thought about: the search is taken back, and the next piece is asked about after its answer", async () => {
  const { bot, asked } = scripted(), { call, start } = handlersOf(bot), { sessionId } = await start({ rightParameters: { ppsEnabled: false } });
  let view, frame = 0;
  const step = async () => { const result = await call("step", { sessionId, frame: frame += 1 }); assert.equal(result.status, 200, JSON.stringify(result.body)); view = result.body.bots[1]; };
  await step();
  assert.equal(asked.length, 1);
  while (view.stats.turns === 0) { assert.equal(asked[0].cancelled, 0); await step(); }
  assert.equal(asked[0].cancelled, 1, "gravity locked the piece");
  for (let i = 0; i < 5; i += 1) await step();
  assert.equal(asked.length, 1, "the worker is not free yet");
  asked[0].resolve({ cancelled: true });
  await step();
  await step();
  assert.equal(asked.length, 2);
  assert.equal(asked[1].request.pieces, 1);
  assert.equal(view.inputExecution.network.cancelled, 1);
  assert.equal(view.inputExecution.network.moves, 0);
  // An answer that was on its way when the piece went is for a piece that is gone: it is not played.
  while (view.stats.turns === 1) await step();
  asked[1].resolve({ move: 0, ranking: [], winRate: 0.5, visits: 500, cut: false, ms: 1, backend: "WebGPU" });
  await step();
  await step();
  assert.equal(asked.length, 3);
  assert.equal(asked[2].request.pieces, 2);
  // Nor is either one a point of the evaluation graph.
  assert.deepEqual(view.evaluation, { unit: "win-rate", scale: "win-rate", points: [], missing: null });
  await call("close", { sessionId });
});

test("a round that is played again asks about its first piece, and the old question neither holds nor ends it", async () => {
  const { bot, asked, opened } = scripted(), { call, start } = handlersOf(bot), first = await start();
  await call("step", { sessionId: first.sessionId, frame: 1 });
  const second = await start({ seed: 7 });
  assert.equal(asked[0].abandoned, 1);
  await call("step", { sessionId: second.sessionId, frame: 1 });
  assert.equal(asked.length, 2);
  assert.equal(asked[1].request.pieces, 0);
  // The end of the old one, however it comes, is nothing to the new round.
  asked[0].reject(new Error("late"));
  for (let frame = 2; frame <= 6; frame += 1) assert.equal((await call("step", { sessionId: second.sessionId, frame })).status, 200);
  assert.deepEqual([asked.length, asked[1].cancelled, asked[1].abandoned], [2, 0, 0]);
  assert.deepEqual(opened, ["right", "right"]);
  await call("close", { sessionId: second.sessionId });
  assert.equal(asked[1].abandoned, 1);
});

test("a worker that stops, and an answer of another form, end the match with their reason", async (t) => {
  const { bot, asked } = scripted(), { call, start } = handlersOf(bot), good = { move: 0, ranking: [], visits: 1, cut: false, ms: 1 };
  const without = (key) => { const { [key]: _, ...rest } = good; return rest; };
  /** The third frame of a match whose first question is answered so. */
  const after = async (answer) => {
    const { sessionId } = await start();
    await call("step", { sessionId, frame: 1 });
    answer(asked.at(-1));
    const stopped = await call("step", { sessionId, frame: 2 });
    return stopped.status === 200 ? call("step", { sessionId, frame: 3 }) : stopped;
  };
  const wrong = { "the move": [{ ...good, move: 9999 }, without("move"), { ...good, ranking: null }],
    "no answer object": [undefined, null, "cancelled", [], 7],
    // Nobody took these questions back.
    "cancelled, and nobody took the question back": [{ cancelled: true }],
    "cancelled$": [{ cancelled: false }, { cancelled: null }, { ...good, cancelled: true }],
    "cannotHandle$": [{ cannotHandle: false }, { cannotHandle: null }, { cannotHandle: undefined }, { cannotHandle: "" }, { ...good, cannotHandle: "a reason" }],
    "visits$": [without("visits"), ...[-1, 1.5, NaN, "500", null].map((visits) => ({ ...good, visits }))],
    "ms$": [without("ms"), ...[-1, NaN, Infinity, "1", null].map((ms) => ({ ...good, ms }))],
    "cut$": [without("cut"), { ...good, cut: 0 }, { ...good, cut: null }] };
  const cases = [[(question) => question.reject(new Error("the network stopped")), /the network stopped/u],
    ...Object.entries(wrong).flatMap(([why, answers]) => answers.map((answer) => [(question) => question.resolve(answer), new RegExp(`another form: ${why}`, "u"), answer]))];
  for (const [answer, reason, form] of cases) {
    const said = await after(answer);
    assert.notEqual(said.status, 200, JSON.stringify(form));
    assert.match(said.body.error, reason, JSON.stringify(form));
  }
  // The forms a worker does answer with go on, a search without a visit or with one included.
  for (const [answer, moves, unplayable] of [[good, 1, 0], [{ ...good, visits: 0, ms: 0 }, 1, 0], [{ ...good, visits: 340, cut: true, backend: "WebGPU" }, 1, 0], [{ cannotHandle: "no legal move" }, 0, 1]]) {
    const said = await after((question) => question.resolve(answer));
    assert.equal(said.status, 200, JSON.stringify(said.body));
    const { network } = said.body.bots[1].inputExecution;
    assert.deepEqual([network.moves, network.noInput.unplayable], [moves, unplayable], JSON.stringify(answer));
  }
  // The page's own side of it: ten seconds without a word.
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  class Silent extends EventTarget { postMessage({ warm }) { if (warm) queueMicrotask(() => this.dispatchEvent(Object.assign(new Event("message"), { data: { ready: "WebGPU" } }))); } terminate() {} }
  const page = handlersOf(createNnMatchBot({ type: BOT, label: "Nold Nlear", assets: { version: "1", bytes: {} }, network: "R", WorkerType: Silent, notify() {} })), { sessionId } = await page.start();
  assert.equal((await page.call("step", { sessionId, frame: 1 })).status, 200);
  t.mock.timers.tick(SILENT_LIMIT_MS + 1000);
  for (let i = 0; i < 4; i += 1) await immediate();
  const stopped = await page.call("step", { sessionId, frame: 2 });
  assert.notEqual(stopped.status, 200);
  assert.match(stopped.body.error, /10 秒のあいだ何も答えない/u);
});

test("without the bot of the host, and for You on the right, a match with it is refused", async () => {
  const without = createGuiInputMatchHandlers({ runtime: { closeSessions: async () => {} } }), { bot } = scripted(), { call } = handlersOf(bot);
  for (const sides of [{ left: "human", right: BOT }, { left: BOT, right: "cc2-raw" }]) {
    const refused = await without.handle({ method: "POST", path: "/api/input-match/start", body: { ...sides, seed: 1 } });
    assert.notEqual(refused.status, 200);
    assert.match(refused.body.error, /requires a registered input bot; the experimental network bot plays matches only on a static GUI/u);
  }
  assert.match((await call("start", { left: BOT, right: "human", seed: 1 })).body.error, /You is allowed on the left/u);
  assert.match((await call("start", { left: "human", right: BOT, seed: 1, rightParameters: { visits: 49 } })).body.error, /visits/iu);
});
