// The experimental network bot's search in a real-time match, from the module (src-js/nn-search-bridge.mjs) through the worker of
// one side (cc2-gui/nn-worker.mjs) to the page's side of it (cc2-gui/nn-match.mjs): where a search ends, what is taken back, and
// when a worker counts as stopped. The clock is the test's own and the network is the module's stand-in.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { NN_MATCH_STATUS_EVENT } from "../cc2-gui/nn-analysis.mjs";
import { MATCH_WORKER, SILENT_LIMIT_MS, createNnMatchBot } from "../cc2-gui/nn-match.mjs";
import { matching } from "../cc2-gui/nn-worker.mjs";
import { LEAST_VISITS, armOf, openSearch, winRateOf } from "../src-js/nn-search-bridge.mjs";

const WASM = "bot/s2-nn-search-wasm/target/wasm32-unknown-unknown/release/s2_nn_search_wasm.wasm";
const skip = !existsSync(WASM) && "search WASM not built: cargo build --release --target wasm32-unknown-unknown --manifest-path bot/s2-nn-search-wasm/Cargo.toml";
const lines = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const positions = lines("bot/s2-nn-search-wasm/tests/positions.jsonl"), expected = lines("bot/s2-nn-search-wasm/tests/expected.jsonl"), larger = lines("bot/s2-nn-search-wasm/tests/expected-32.jsonl");

/** A module on a clock that moves only while the network computes: `cost(call)` milliseconds a call. */
async function clocked(cost = () => 10) {
  const clock = { at: 0, calls: 0 }, { search, standIn } = await openSearch(readFileSync(WASM), () => clock.at);
  const network = async (rows, count) => { clock.at += cost(clock.calls += 1); return standIn(rows, count); };
  /** One live search from now on: its result, and the visits it told after each call. */
  const ask = async (request, { visits = 500, ms = null, stopped = async () => false, rows } = {}) => {
    const told = [], since = clock.at;
    clock.calls = 0;
    const { ms: _, ...result } = await search(request, network, { visits, ms, since, progress: (done) => told.push(done), stopped }, rows);
    return { result, told, took: clock.at - since };
  };
  return { search, network, clock, ask };
}

test("a live search without a limit is the analysis's search, and VISITS of any number end it", { skip }, async () => {
  const { search, network, ask } = await clocked();
  for (const [i, request] of positions.entries()) {
    const { result, told } = await ask(request);
    assert.deepEqual(result, { ...expected[i], cut: false }, `position ${i}`);
    assert.equal(told.length, result.calls);
    assert.deepEqual((await ask(request, { visits: 2000 })).result, { ...larger[i], cut: false }, `position ${i}, 2,000 visits`);
  }
  // A network whose calls take 8 rows gets no more, whatever VISITS is.
  const narrow = await ask(positions[1], { visits: 2000, rows: 8 });
  assert.equal(narrow.result.visits, 2000);
  assert.ok(narrow.told.every((done, call) => done - (narrow.told[call - 1] ?? 0) <= 8 + 1), "8 leaves a call");
  assert.ok(narrow.result.calls > 2000 / 8 - 1);
  for (const visits of [50, 200, 1200]) {
    const { result, told } = await ask({ ...positions[1], arm: armOf(visits) }, { visits });
    assert.equal(result.visits, visits);
    assert.equal(result.cut, false);
    assert.equal(told.at(-1), visits);
  }
  // The analysis asks as before beside it: its own visits, whatever a request says, and no word of a cut.
  const { ms, ...analysed } = await search(positions[1], network);
  assert.deepEqual(analysed, larger[1]);
  assert.equal(typeof ms.total, "number");
});

test("the time ends a search between two calls of the network, with the answer of a search of that many visits", { skip }, async () => {
  const { ask } = await clocked();
  let cuts = 0;
  for (const [i, request] of positions.entries()) {
    const { result, told, took } = await ask(request, { ms: 205 });
    if (!result.cut) { assert.ok(took < 205, `position ${i} was over before`); continue; }
    // 20 calls of 10 ms leave 5 ms, which are too few for another one.
    assert.deepEqual([took, told.length], [200, 20], `position ${i}`);
    assert.equal(result.visits, told.at(-1));
    assert.ok(result.visits > LEAST_VISITS && result.visits < 500);
    assert.equal(result.move, result.ranking[0][0], "the most visited move");
    const { result: whole } = await ask(request, { visits: result.visits });
    assert.deepEqual({ ...result, cut: false }, whole, `position ${i}`);
    cuts += 1;
  }
  assert.ok(cuts >= 6, `${cuts} positions were cut`);
});

test("another call is only begun when the longest one so far would still end in time", { skip }, async () => {
  // The third call takes 60 ms. After seven calls 120 ms are gone and 50 are left: a call of 10 would fit, one of 60 not.
  const { ask } = await clocked((call) => (call === 3 ? 60 : 10));
  const { result: { visits }, told, took } = await ask(positions[1], { ms: 170 });
  assert.ok(visits >= LEAST_VISITS);
  assert.deepEqual([took, told.length], [120, 7]);
});

test("a search is not cut before 32 visits, nor in the middle of a call, however late it is", { skip }, async () => {
  const { ask } = await clocked(() => 5000);
  for (const request of positions.slice(1)) for (const ms of [0, 1]) {
    const { result, told } = await ask(request, { ms });
    assert.ok(result.cut);
    // Every call was answered and counted, and the search ended at the first one that reached the 32.
    assert.equal(told.length, result.calls);
    assert.ok(told.at(-1) >= LEAST_VISITS && told.at(-2) < LEAST_VISITS, `${told}`);
  }
  // VISITS below 32 are all made, and are then no cut.
  const { result } = await ask(positions[1], { visits: 20, ms: 0 });
  assert.deepEqual([result.visits, result.cut], [20, false]);
});

test("a side without a move is an answer, never a trap, and a board above the visible field is searched, in a match and in an analysis", { skip }, async () => {
  const { search, network, ask } = await clocked();
  const with_ = (rows, lastWasClear = false) => {
    const cells = Array(400).fill("_");
    for (const [y, row] of rows) cells.splice(y * 10, 10, ...row);
    return { ...positions[0], before: { ...positions[0].before, cells: cells.join("").replace(/_+$/u, ""), lastWasClear } };
  };
  const full = "LLLLLLLLL_", none = { cannotHandle: "no legal move" };
  const wall = (from, to, row = full) => Array.from({ length: to - from }, (_, i) => [from + i, row]);
  // After a clear a blocked piece rises; here to where every lock is too high for the policy.
  const blocked = { "the spawn is taken": [wall(0, 22)], "no place that the policy knows": [[...wall(0, 24), [24, "_________L"]], true] };
  for (const [name, board] of Object.entries(blocked)) {
    assert.deepEqual((await ask(with_(...board))).result, none, name);
    assert.deepEqual(await search(with_(...board), network), none, name);
  }
  // The module goes on after each: the next position gets its saved answer.
  assert.deepEqual((await ask(positions[2])).result, { ...expected[2], cut: false });
  const boards = {
    "a block over an open spawn": [[...wall(0, 19), [20, "L_________"]]], "columns beside an open spawn": [wall(0, 23, "LLL____LLL")], "the top row": [[[39, "_________L"]]],
    "a piece that rises": [wall(0, 22), true], "up to row 19": [wall(0, 20)],
  };
  for (const [name, board] of Object.entries(boards)) {
    assert.ok(Number.isSafeInteger((await ask(with_(...board), { visits: 50 })).result.move), name);
    assert.ok(Number.isSafeInteger((await search(with_(...board), network)).move), name);
  }
});

test("nothing of a question stays in the module: another order, a cut and a taken back search change no later answer", { skip }, async () => {
  const { ask } = await clocked();
  for (const i of [5, 0, 7, 3, 3, 1]) {
    assert.deepEqual((await ask(positions[(i + 1) % 8], { ms: 100 })).result.cannotHandle, undefined);
    let calls = 0;
    assert.deepEqual((await ask(positions[(i + 2) % 8], { stopped: async () => (calls += 1) === 4 })).result, { cancelled: true });
    assert.equal(calls, 4);
    assert.deepEqual((await ask(positions[i])).result, { ...expected[i], cut: false }, `position ${i}`);
  }
});

// --- the worker of one side ----------------------------------------------------------------------------------------------------
/** `matching` with what it posts, on the clock of the test. `during(call)` runs while the network computes its `call`-th call. */
async function side({ cost = () => 10, during = () => {}, load, rows = 8 } = {}) {
  const clock = { at: 0, calls: 0 }, posted = [], computed = [], { search, standIn } = await openSearch(readFileSync(WASM), () => clock.at);
  const network = async (rows, count) => { clock.at += cost(clock.calls += 1); computed.push(count); await during(clock.calls); return standIn(rows, count); };
  const send = matching({ post: (message) => { posted.push(structuredClone(message)); }, turn: () => Promise.resolve(), now: () => clock.at,
    load: load ?? (async (loading) => { loading("WebGPU"); return { search, network, backend: "WebGPU", rows }; }) });
  return { send, posted, computed, clock, answers: () => posted.filter(({ answer }) => answer !== undefined) };
}
const question = (id, i, limits = { visits: 500, ms: null }) => ({ id, request: positions[i], limits });
const answerOf = (i, answers = expected) => ({ move: answers[i].move, ranking: answers[i].ranking.map(([index]) => index), winRate: winRateOf(answers[i].ranking), visits: answers[i].visits, cut: false, backend: "WebGPU" });

test("the worker computes every number of rows once before a match, and answers with the move and the order of the others", { skip }, async () => {
  const { send, posted, computed, clock } = await side();
  await send({ warm: true });
  assert.deepEqual(computed, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(posted, [{ loading: "WebGPU" }, { ready: "WebGPU" }]);
  clock.calls = 0;
  posted.length = 0;
  await send(question(1, 1));
  const { ms, ...answer } = posted.at(-1).answer;
  assert.deepEqual(answer, answerOf(1));
  assert.equal(ms, clock.calls * 10);
  // A sign of life after every call before it, with the visits so far and nothing else.
  assert.equal(posted.length, clock.calls + 1);
  for (const message of posted.slice(0, -1)) assert.deepEqual(Object.keys(message), ["id", "visits"]);
  assert.equal(posted.at(-2).visits, 500);
  // One whose calls take 32 rows is warmed up to those, and VISITS 2,000 is then the search with 32 leaves.
  const wide = await side({ rows: 32 });
  await wide.send({ warm: true });
  assert.deepEqual(wide.computed, Array.from({ length: 32 }, (_, i) => i + 1));
  wide.computed.length = 0;
  await wide.send(question(1, 1, { visits: 2000, ms: null }));
  const { ms: _, ...larger32 } = wide.posted.at(-1).answer;
  assert.deepEqual(larger32, answerOf(1, larger));
  assert.equal(Math.max(...wide.computed), 32);
});

test("the time of a move runs from the arrival of its question", { skip }, async () => {
  const { send, answers, clock } = await side();
  await send({ warm: true });
  clock.at = 0;
  const first = send(question(1, 1, { visits: 50, ms: null })), second = send(question(2, 1, { visits: 500, ms: 300 }));
  await Promise.all([first, second]);
  const [one, two] = answers().map(({ answer }) => answer);
  assert.deepEqual([one.visits, one.cut, two.cut], [50, false, true]);
  assert.equal(one.ms + two.ms, 300, "what the first one took is gone for the second");
});

test("a question that is taken back is answered so, at the next call or before its first, and the next one is searched", { skip }, async () => {
  let send;
  const player = await side({ during: async (call) => { if (call === 11) await Promise.resolve(send({ cancel: 1 }) && null); } });
  send = player.send;
  await send({ warm: true });
  await send(question(1, 3));
  const made = player.clock.calls;
  assert.equal(made, 11, "8 of the warm-up and 3 of the search: the call it was taken back in is the last");
  // Taken back while it waits behind another one.
  const running = send(question(2, 1)), waiting = send(question(3, 4));
  send({ cancel: 3 });
  await Promise.all([running, waiting, send(question(4, 5))]);
  const [first, second, third, fourth] = player.answers();
  assert.deepEqual([first, third], [{ id: 1, answer: { cancelled: true } }, { id: 3, answer: { cancelled: true } }]);
  for (const [message, i] of [[second, 1], [fourth, 5]]) { const { ms: _, ...answer } = message.answer; assert.deepEqual(answer, answerOf(i)); }
  // Taking back what is answered already says nothing more.
  const said = player.posted.length;
  await send({ cancel: 4 });
  assert.equal(player.posted.length, said);
});

test("a network that fails, and parts that cannot be loaded, are said with their reason", { skip }, async () => {
  const broken = await side({ during: async (call) => { if (call === 12) throw new Error("device lost"); } });
  await broken.send({ warm: true });
  await broken.send(question(1, 1));
  assert.deepEqual(broken.posted.at(-1), { error: "device lost" });
  const missing = await side({ load: async () => { throw new Error("./net.onnx: HTTP 404"); } });
  await missing.send({ warm: true });
  assert.deepEqual(missing.posted, [{ error: "./net.onnx: HTTP 404" }]);
});

// --- the page's side of the workers ---------------------------------------------------------------------------------------------
const ASSETS = { version: "abc", bytes: { WebGPU: 40e6, WASM: 28e6 } }, REQUEST = { request: "anything" };
const flush = () => new Promise((resolve) => { setImmediate(resolve); });
/** The page's side with workers that say only what the test makes them say. */
function page() {
  const workers = [], said = [];
  class Quiet extends EventTarget {
    constructor(url, options) { super(); Object.assign(this, { url: String(url), options, received: [], terminated: 0 }); workers.push(this); }
    postMessage(message) { this.received.push(structuredClone(message)); }
    terminate() { this.terminated += 1; }
    say(data) { this.dispatchEvent(Object.assign(new Event("message"), { data })); }
  }
  const bot = createNnMatchBot({ type: "nn-screen-o", label: "Nold Nlear", assets: ASSETS, network: "R", WorkerType: Quiet, notify: (text) => said.push(text) });
  const opened = async (name) => { const player = bot.open(name); await flush(); workers.at(-1).say({ ready: "WebGPU" }); return player; };
  return { bot, workers, said, opened };
}
const timers = (t) => { t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] }); return t.mock.timers; };

test("each side has a worker of its own, which is loaded before the match and stays for the next", async (t) => {
  timers(t);
  const { bot, workers, said, opened } = page();
  const left = bot.open("left");
  await flush();
  assert.match(workers[0].url, /\/nn\/nn-worker\.bundle\.js\?v=abc$/u);
  assert.deepEqual([workers[0].options, workers[0].received], [{ type: "module", name: MATCH_WORKER }, [{ warm: true }]]);
  workers[0].say({ loading: "WebGPU" });
  workers[0].say({ ready: "WebGPU" });
  assert.equal((await left).backend, "WebGPU");
  assert.equal(said.length, 3);
  assert.match(said[0], /Nold Nlear を準備中/u);
  assert.match(said[1], /ダウンロード 約 40 MB（WebGPU）/u);
  assert.equal(said[2], null);
  const right = await opened("right");
  const asked = right.ask(REQUEST, { visits: 500, ms: 300 });
  assert.equal(workers.length, 2);
  assert.deepEqual([workers[0].received.length, workers[1].received], [1, [{ warm: true }, { id: 1, request: REQUEST, limits: { visits: 500, ms: 300 } }]]);
  workers[1].say({ id: 1, answer: { move: 3 } });
  assert.deepEqual(await asked.answer, { move: 3 });
  // The next match finds both as they are.
  assert.equal((await bot.open("left")).backend, "WebGPU");
  assert.equal(workers.length, 2);
  assert.equal(NN_MATCH_STATUS_EVENT, "nn-match-status");
});

test("a worker that is silent for 10 seconds while an answer is waited for has stopped, one that goes on has not", async (t) => {
  const clock = timers(t), { bot, workers, opened } = page(), player = await opened("left");
  // Nothing is asked: silence means nothing.
  clock.tick(10 * SILENT_LIMIT_MS);
  const long = player.ask(REQUEST, { visits: 2000, ms: null });
  for (let i = 0; i < 12; i += 1) { clock.tick(SILENT_LIMIT_MS - 1000); workers[0].say({ id: 1, visits: 8 * i }); }
  workers[0].say({ id: 1, answer: { move: 7 } });
  assert.deepEqual(await long.answer, { move: 7 }, "108 seconds, and never 10 without a word");

  // One that is not waited for any more leaves no watch behind.
  const left = player.ask(REQUEST, { visits: 500, ms: null });
  clock.tick(SILENT_LIMIT_MS - 1000);
  left.abandon();
  assert.deepEqual(await left.answer, { cancelled: true });
  assert.deepEqual(workers[0].received.at(-1), { cancel: 2 });
  const next = player.ask(REQUEST, { visits: 500, ms: null });
  clock.tick(SILENT_LIMIT_MS - 1000);
  workers[0].say({ id: 3, answer: { move: 9 } });
  assert.deepEqual(await next.answer, { move: 9 });
  // A late word on a question that nobody asks about is dropped.
  workers[0].say({ id: 2, answer: { move: 1 } });

  // A word that comes between two looks: 9.5 seconds of silence after it are no 10.
  const between = player.ask(REQUEST, { visits: 500, ms: null });
  clock.tick(999);
  workers[0].say({ id: 4, visits: 8 });
  clock.tick(9501);
  assert.equal(workers[0].terminated, 0);
  workers[0].say({ id: 4, answer: { move: 5 } });
  assert.deepEqual(await between.answer, { move: 5 });

  // A question that is taken back still waits for the worker, which has to be free first, and for not much longer than that.
  const taken = player.ask(REQUEST, { visits: 500, ms: null }), failed = assert.rejects(taken.answer, /網 R の worker が 10 秒のあいだ何も答えない/u);
  taken.cancel();
  assert.deepEqual(workers[0].received.at(-1), { cancel: 5 });
  clock.tick(999);
  workers[0].say({ id: 5, visits: 8 });
  clock.tick(SILENT_LIMIT_MS);
  assert.equal(workers[0].terminated, 0, "the limit itself is still in time");
  clock.tick(1);
  await failed;
  assert.equal(workers[0].terminated, 1);
  // The next match starts another one.
  const again = bot.open("left");
  await flush();
  assert.equal(workers.length, 2);
  workers[1].say({ ready: "WASM 4 threads" });
  assert.equal((await again).backend, "WASM 4 threads");
});

test("a worker that cannot be loaded, fails or takes five minutes ends the start of the match with its reason", async (t) => {
  const clock = timers(t), { bot, workers, said } = page();
  for (const [stop, reason] of [[(worker) => worker.say({ error: "./net.onnx: HTTP 404" }), /計算が止まりました: \.\/net\.onnx: HTTP 404/u],
    [(worker) => worker.dispatchEvent(new Event("error")), /worker が止まりました: 読み込めませんでした/u], [() => clock.tick(5 * 60_000), /読み込みが 5 分で終わらなかった/u]]) {
    const failed = assert.rejects(bot.open("right"), reason);
    await flush();
    stop(workers.at(-1));
    await failed;
    assert.equal(workers.at(-1).terminated, 1);
    assert.equal(said.at(-1), null);
  }
  assert.equal(workers.length, 3);
});
