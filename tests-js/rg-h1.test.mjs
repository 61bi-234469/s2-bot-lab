import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createNativeInputRuntime } from "../src-js/native-input-runtime.mjs";
import { createCc2WasmSession } from "../src-js/cc2-wasm-engine.mjs";
import { createGame, toS2GuiState } from "../cc2-gui/game.mjs";
import { guiStateToCanonical } from "../src-js/gui-state.mjs";
import { createS2AmountOnlyDecisionState } from "../src-js/s2-amount-only-decision-state.mjs";
import { createChampionInputRequest } from "../src-js/input-champion-decision.mjs";
import { createChampionBaseProfile } from "../src-js/champion-parameters.mjs";
import { createGuiInputMatchHandlers } from "../src-js/gui-input-match.mjs";
import { RG_H1_RULE, RG_RULE, createRgRule, rgH1SpikeRows } from "../src-js/rg-spike-rerank.mjs";
import { createInputRg, rgH1OpponentInput, rgKey, rgStateFromRequest } from "../src-js/rg-input.mjs";
import { createInputExecutionRound } from "../src-js/input-execution-round.mjs";

// H1: RG's threat from the opponent's public B2B count (the only opponent input a bot may read besides row counts).

function inputRequest(piece = 0) {
  const decision = { ...createS2AmountOnlyDecisionState(guiStateToCanonical(toS2GuiState(createGame(4242)))),
    incoming: { pendingRows: 0, dueThisLockRows: 0 } };
  const request = createChampionInputRequest(decision, { requestId: "rg-h1", profile: createChampionBaseProfile() });
  request.selector.time.piecesPlaced = piece;
  return request;
}

// Two flat placements of the current piece on the empty board, both within q 2, so the rule searches both.
function coreAnswer(request) {
  const type = request.selector.pieces.current;
  const id = (x) => JSON.stringify({ location: { orientation: "north", type, x, y: 0 }, spin: "none" });
  const [a, b] = [id(2), id(6)];
  return { response: { status: "move", selectedIdentity: a, ranking: { identities: [a, b] },
    diagnostics: { rootChildValues: { children: [{ identity: a, value: 1, draws: 9 }, { identity: b, value: 0.5, draws: 4 }] } } },
    a, b };
}

// A spike search that records each batch line and answers F by the line's position (the second child is lower).
function recordingSpike() {
  const lines = [];
  return { lines, request: async (batch) => {
    lines.push(...batch.requests);
    return { replies: batch.requests.map((line, k) => ({ id: line.id, results: [{ F: 20 - 5 * k, attack: 4 }] })) };
  } };
}

test("H1 rows: below the bound RG is skipped, else the spike is the opponent's B2B count; bad counts throw", () => {
  assert.equal(RG_H1_RULE.skipBelow, 10);
  for (const b2b of [0, 1, 9]) assert.equal(rgH1SpikeRows(b2b), null);
  for (const b2b of [10, 15, 20, 72]) assert.equal(rgH1SpikeRows(b2b), b2b);
  for (const bad of [undefined, null, -1, 1.5, "12", Number.NaN]) assert.throws(() => rgH1SpikeRows(bad), /H1 needs the opponent's B2B count/);
});

test("H1 rule: a skip searches nothing, otherwise the injected spike is the opponent's B2B; off keeps 20 rows and refuses opponent state", async () => {
  const request = inputRequest(), state = rgStateFromRequest(request), { response, b } = coreAnswer(request);
  const spikeAmount = (line) => line.packets.at(-1).amount;

  const offSpike = recordingSpike(), off = createRgRule(offSpike);
  const base = await off.ruleRG(state, request, response);
  assert.equal(base.choice, b);
  assert.ok(offSpike.lines.length === 2 && offSpike.lines.every((l) => spikeAmount(l) === RG_RULE.spike));
  assert.equal(base.h1, undefined);
  await assert.rejects(off.ruleRG(state, request, response, { opponentB2b: 30 }), /takes no opponent state/);

  const spike = recordingSpike(), h1 = createRgRule(spike, { h1: true });
  const skipped = await h1.ruleRG(state, request, response, { opponentB2b: 9 });
  assert.deepEqual(skipped, { applicable: false, reason: "h1-skip", choice: null, h1: { opponentB2b: 9, rows: null } });
  assert.equal(spike.lines.length, 0);
  for (const b2b of [10, 33]) {
    spike.lines.length = 0;
    const r = await h1.ruleRG(state, request, response, { opponentB2b: b2b });
    assert.deepEqual(r.h1, { opponentB2b: b2b, rows: b2b });
    assert.equal(r.choice, b);
    assert.ok(spike.lines.length === 2 && spike.lines.every((l) => spikeAmount(l) === b2b));
  }
  // At 20 rows H1 asks exactly what rule RG asks (same lines up to their serial ids).
  spike.lines.length = 0; offSpike.lines.length = 0;
  await h1.ruleRG(state, request, response, { opponentB2b: 20 });
  await off.ruleRG(state, request, response);
  const strip = (l) => JSON.stringify({ ...l, id: null }, (_, v) => (typeof v === "bigint" ? v.toString() : v));
  assert.deepEqual(spike.lines.map(strip), offSpike.lines.map(strip));
  await assert.rejects(h1.ruleRG(state, request, response), /H1 needs the opponent's B2B count/);
  assert.throws(() => createRgRule(spike, { h1: "yes" }), /h1 must be a boolean/);
});

test("H1 INPUT: the key carries H1's rows only when on; a skip is immediate; off refuses opponent state", async () => {
  const request = inputRequest(3), { response } = coreAnswer(request), children = response.diagnostics.rootChildValues;
  assert.equal(rgKey(request, response, children), rgKey(request, response, children, undefined));
  assert.notEqual(rgKey(request, response, children), rgKey(request, response, children, 20));
  assert.notEqual(rgKey(request, response, children, 12), rgKey(request, response, children, 13));

  const off = createInputRg(recordingSpike());
  assert.equal(off.h1, false);
  await assert.rejects(off.apply(request, response, children, { opponentB2b: 3 }), /takes no opponent state/);
  assert.throws(() => off.prepare(request, response, children, { opponentB2b: 3 }), /takes no opponent state/);
  assert.throws(() => createInputRg(recordingSpike(), { h1: 1 }), /invalid RG h1/);
  assert.throws(() => createInputRg({ kind: "learned", ruleRG: async () => null }, { h1: true }), /H1 does not apply to a learned rule/);

  for (const wait of ["block", "ready"]) {
    const spike = recordingSpike(), applied = [], prepared = [];
    const rg = createInputRg(spike, { h1: true, wait, onApply: (r) => applied.push(r), onPrepare: (r) => prepared.push(r) });
    assert.equal(rg.h1, true);
    rg.prepare(request, response, children, { opponentB2b: 4 });
    const skip = await rg.apply(request, response, children, { opponentB2b: 4 });
    assert.equal(skip.reason, "h1-skip"); assert.equal(skip.choice, null);
    assert.equal(spike.lines.length, 0); assert.equal(prepared.length, 0);
    if (wait === "ready") { assert.equal(skip.ready, true); assert.equal(skip.wait.seen, "h1-skip"); } else assert.equal(skip.seen, "h1-skip");
    // Above the bound: prepared under 14 rows serves a decision at 14, not one at 15.
    rg.prepare(request, response, children, { opponentB2b: 14 });
    await rg.settle?.();
    await new Promise((r) => setTimeout(r, 5));
    const hit = await rg.apply(request, response, children, { opponentB2b: 14 });
    assert.equal(hit.cached, true); assert.deepEqual(hit.h1, { opponentB2b: 14, rows: 14 });
    const miss = await rg.apply(request, response, children, { opponentB2b: 15 });
    if (wait === "ready") assert.equal(miss.reason, "not-ready"); else { assert.equal(miss.cached, false); assert.equal(miss.h1.rows, 15); }
    assert.deepEqual(applied.map((r) => r.opponentB2b), [4, 14, 15]);
    assert.deepEqual(prepared.map((r) => r.opponentB2b), [14]);
    await assert.rejects(rg.apply(request, response, children), /H1 needs the opponent's B2B count/);
  }
});

// The opponent's B2B fixed and the bot's own inputs fixed, every other part of the opponent's
// public state changed (board, pieces, HOLD, combo, pending and due rows, time): the H1 input, the spike requests,
// the candidates with their ranks and the final move are the same.
test("H1 paired invariance: only the opponent's B2B count reaches RG", async () => {
  const opponent = (seed, edit) => {
    const round = createInputExecutionRound({ seed });
    const state = structuredClone(round.publicState("right"));
    edit(state.decision);
    state.decision.chain.b2b = 14;
    return state;
  };
  const a = opponent(11, () => {});
  const b = opponent(99, (d) => { d.board.cells = `${"G".repeat(9)}_${d.board.cells.slice(10)}`; d.pieces.hold = "I"; d.chain.combo = 6;
    d.incoming = { pendingRows: 13, dueThisLockRows: 5 }; d.lockTime = { ...d.lockTime, logicalFrame: 4_321, piecesPlaced: 77 }; });
  assert.notEqual(JSON.stringify(a), JSON.stringify(b));
  assert.equal(JSON.stringify(rgH1OpponentInput(a)), JSON.stringify(rgH1OpponentInput(b)));
  assert.deepEqual(Object.keys(rgH1OpponentInput(a)), ["opponentB2b"]);
  const request = inputRequest(2), { response } = coreAnswer(request), children = response.diagnostics.rootChildValues;
  const run = async (opp) => {
    const spike = recordingSpike(), requestBytes = JSON.stringify(request);
    const result = await createInputRg(spike, { h1: true }).apply(request, response, children, rgH1OpponentInput(opp));
    assert.equal(JSON.stringify(request), requestBytes, "the bot's request is not touched");
    return { lines: JSON.stringify(spike.lines, (_, v) => (typeof v === "bigint" ? v.toString() : v)), rows: JSON.stringify(result.rows), choice: result.choice };
  };
  const [ra, rb] = [await run(a), await run(b)];
  assert.deepEqual(ra, rb);
  assert.ok(ra.choice !== null && ra.lines.length > 2);
});

test("H1 INPUT match: championRgH1 needs RG on that side", async () => {
  const runtime = { closeSessions: async () => {} };
  const handlers = createGuiInputMatchHandlers({ runtime, championRgH1: () => true });
  const refused = await handlers.handle({ method: "POST", path: "/api/input-match/start",
    body: { left: "cc2-s2-champion", right: "cc2-s2-champion", seed: 1, maxTurns: null } });
  assert.notEqual(refused.status, 200);
  assert.match(JSON.stringify(refused.body), /championRgH1 needs RG on that side/);
});

// On the real INPUT route: the H1 side's RG gets one integer, the opponent's B2B at the request
// frame (one-frame steps, so every frame's opponent B2B is seen), never a later lock's; the other side gets nothing.
const wasmPath = resolve("bot/cold-clear-2-s2/target/wasm32-unknown-unknown/release/cold_clear_2_s2.wasm");
test("H1 INPUT match: the H1 side reads the opponent's B2B at its request frame and nothing else", { skip: !existsSync(wasmPath), timeout: 600_000 }, async (t) => {
  const wasmBytes = readFileSync(wasmPath);
  const runtime = createNativeInputRuntime({ engineFor: () => assert.fail("the champion never starts a CC2 process"),
    f14SessionFor: () => createCc2WasmSession({ wasmBytes }) });
  const spike = recordingSpike(), applied = [], prepared = [], events = [];
  const piece = (request) => request.selector.time.piecesPlaced;
  const wrap = (name) => (p) => { if (p.sessionKey.endsWith("/right")) events.push({ kind: "request", piece: piece(p.request) }); return runtime[name](p); };
  const handlers = createGuiInputMatchHandlers({ runtime: { ...runtime, decideF14: wrap("decideF14"), rerankF14: wrap("rerankF14") }, championRgSpike: (id) => (id === "right" ? spike : null), championRgH1: (id) => id === "right",
    championRgAudit: (id, r) => { (r.kind === "apply" ? applied : prepared).push({ id, ...structuredClone(r) });
      events.push({ kind: r.kind, piece: piece(r.request), opp: r.opponentB2b }); } });
  // PPS BAND AUTO (on by default since Sold Slear 1.6) is off here: at the default PPS LIMIT it would turn the sides to RG-CB.
  const start = await handlers.handle({ method: "POST", path: "/api/input-match/start", body: { left: "cc2-s2-champion", right: "cc2-s2-champion", seed: 7, maxTurns: null,
    leftParameters: { ppsBandAutoEnabled: false }, rightParameters: { ppsBandAutoEnabled: false } } });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  let view = start.body;
  const leftB2b = [view.bots[0].b2b];
  for (let frame = 1; frame < 20_000 && !view.outcome.complete && view.bots.some((bot) => bot.stats.turns < 40); frame++) {
    view = (await handlers.handle({ method: "POST", path: "/api/input-match/step", body: { sessionId: start.body.sessionId, frame } })).body;
    assert.equal(view.clock.logicalFrame, frame);
    leftB2b[frame] = view.bots[0].b2b;
    await new Promise((r) => setTimeout(r, 1));
  }
  await handlers.handle({ method: "POST", path: "/api/input-match/close", body: { sessionId: start.body.sessionId } });
  const moves = applied.filter((r) => r.response.status === "move");
  assert.ok(moves.length >= 20 && moves.every((r) => r.id === "right"));
  for (const r of moves) {
    assert.ok(Number.isSafeInteger(r.opponentB2b), JSON.stringify(r.opponentB2b));
    assert.equal(r.opponentB2b, leftB2b[r.request.selector.time.logicalFrame], `frame ${r.request.selector.time.logicalFrame}`);
    assert.equal(r.result.reason === "h1-skip", r.opponentB2b < 10);
  }
  assert.ok(prepared.every((r) => r.id === "right" && Number.isSafeInteger(r.opponentB2b) && r.opponentB2b >= 10));
  // Between a piece's request and its decision, a speculative RG for that piece runs only under the request's count:
  // a later opponent lock never reaches the decision (not even by evicting a queued computation).
  let between = 0;
  events.forEach((e, k) => {
    if (e.kind !== "apply") return;
    const start = events.findLastIndex((x, j) => j < k && x.kind === "request" && x.piece === e.piece);
    for (const x of events.slice(start + 1, k)) if (x.kind === "prepare" && x.piece === e.piece) { between++; assert.equal(x.opp, e.opp); }
  });
  // The bot's own request carries no opponent state (the integer goes to RG only).
  assert.ok(moves.every((r) => !JSON.stringify(r.request).includes("opponent")));
  const right = view.bots[1].inputExecution.rg;
  assert.equal(view.bots[0].inputExecution.rg, undefined);
  t.diagnostic(`${moves.length} H1 decisions, skipped ${right.reasons["h1-skip"] ?? 0}, opponent B2B max ${Math.max(...leftB2b)}, spike lines ${spike.lines.length}, prepares inside a request ${between}`);
});
