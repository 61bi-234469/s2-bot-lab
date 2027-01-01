import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";

import { createGame, toS2GuiState } from "../cc2-gui/game.mjs";
import { guiStateToCanonical } from "../src-js/gui-state.mjs";
import { analyzeSimpleS2FinalPlacements } from "../src-js/simple-s2-bot.mjs";
import { TURN_MATCH_ID } from "../src-js/gui-turn-match.mjs";
import { playHuman } from "./helpers/human-match-player.mjs";
import { createNodeSpikePool } from "../scripts/rg-wasm/node-spike-pool.mjs";
import { createCc2WasmSession } from "../src-js/cc2-wasm-engine.mjs";
import { createGuiRequestHandlers } from "../src-js/gui-request-handlers.mjs";

/* `npm start` serves the native local server, which owns its own legacy match
   handlers. Reading its source would not prove which side is allowed to move,
   so this exercises the real endpoints. `You (1P)` against the S2 placement bot
   needs no CC2 binary, so the canary runs everywhere the suite runs. */
async function withNativeServer(run, extraArguments = []) {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));

  const server = spawn(process.execPath, ["scripts/cc2-gui-server.mjs", `--port=${port}`, ...extraArguments],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(server, "exit");
  let output = "";
  server.stdout.on("data", (chunk) => { output += chunk; });
  server.stderr.on("data", (chunk) => { output += chunk; });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`the GUI server did not start:\n${output}`)), 30_000);
      const check = () => { if (output.includes("CC2 GUI:")) { clearTimeout(timer); resolve(); } };
      server.stdout.on("data", check);
      server.once("exit", () => { clearTimeout(timer); reject(new Error(`the GUI server exited:\n${output}`)); });
      check();
    });
    await run(async (path, body) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, body === undefined ? {} : {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    });
  } finally {
    server.kill();
    await exited;
  }
}

const SEED = 909_091;

/* A legal placement for the side the view shows. Only the board and the piece
   decide legality, so the scaffolding the probe needs for the unrelated S2
   fields comes from a fresh scenario rather than from the live session. */
function humanPlacement(view) {
  const player = view.bots.find((bot) => bot.id === view.humanSide);
  const scaffold = toS2GuiState(createGame(SEED));
  const probe = guiStateToCanonical({
    ...scaffold,
    board: player.board,
    queue: [player.current, ...player.next],
    hold: player.hold,
    combo: player.combo,
  });
  const best = analyzeSimpleS2FinalPlacements(probe, { topN: 1 }).moves[0];
  assert.ok(best, "the probe position has a legal final placement");
  return best.placement;
}

async function startTurnMatch(call, order) {
  const started = await call("/api/match/start", {
    left: "human", right: "s2-simple", seed: SEED, maxTurns: null, firstTo: 1,
    turnMatch: { enabled: true, order },
  });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.deepEqual(started.body.turnMatch, { id: TURN_MATCH_ID, enabled: true, order });
  assert.equal(started.body.pacing.authority, "turn");
  assert.equal(started.body.pacing.declaredPpsByBotId, null);
  return started.body;
}

test("the native local server plays a 1P turn match in every order", { timeout: 120_000 }, async () => {
  await withNativeServer(async (call) => {
    const humanFirst = await startTurnMatch(call, "human-first");
    assert.equal(humanFirst.mode, "alternating");
    assert.deepEqual(humanFirst.dueBotIds, ["left"]);
    const earlyStep = await call("/api/match/step", {});
    assert.equal(earlyStep.status, 409);
    assert.equal(earlyStep.body.error, "human-lock-required");
    const played = await call("/api/match/human-lock", { placement: humanPlacement(humanFirst) });
    assert.equal(played.status, 200, JSON.stringify(played.body));
    assert.deepEqual(played.body.dueBotIds, ["right"]);
    assert.equal(played.body.bots.find((bot) => bot.id === "left").stats.turns, 1);
    assert.equal(played.body.bots.find((bot) => bot.id === "right").stats.turns, 0);
    const answered = await call("/api/match/step", {});
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    assert.equal(answered.body.turnNumber, 2);
    assert.equal(answered.body.bots.find((bot) => bot.id === "right").stats.turns, 1);
    // One turn advances the shared clock by one turn, whatever the browser
    // believed the wall time to be.
    assert.equal(answered.body.clock.logicalFrame, 2 * answered.body.clock.framesPerTurn);

    const botFirst = await startTurnMatch(call, "bot-first");
    assert.deepEqual(botFirst.dueBotIds, ["right"]);
    const early = await call("/api/match/human-lock", { placement: humanPlacement(botFirst) });
    assert.equal(early.status, 409);
    assert.equal(early.body.error, "not-your-turn");
    const opened = await call("/api/match/step", {});
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.equal(opened.body.bots.find((bot) => bot.id === "left").stats.turns, 0);
    assert.deepEqual(opened.body.dueBotIds, ["left"]);
    const replied = await call("/api/match/human-lock", { placement: humanPlacement(opened.body) });
    assert.equal(replied.status, 200, JSON.stringify(replied.body));
    assert.equal(replied.body.bots.find((bot) => bot.id === "left").stats.turns, 1);

    const together = await startTurnMatch(call, "simultaneous");
    assert.equal(together.mode, "simultaneous");
    assert.deepEqual([...together.dueBotIds].sort(), ["left", "right"]);
    const halfTurn = await call("/api/match/step", {});
    assert.equal(halfTurn.status, 409);
    assert.equal(halfTurn.body.error, "human-lock-required");
    const wholeTurn = await call("/api/match/human-lock", { placement: humanPlacement(together) });
    assert.equal(wholeTurn.status, 200, JSON.stringify(wholeTurn.body));
    assert.equal(wholeTurn.body.turnNumber, 1);
    for (const bot of wholeTurn.body.bots) {
      assert.equal(bot.stats.turns, 1, `${bot.id} played its half of the turn`);
    }

    // An illegal placement is refused without advancing the turn it was for.
    const refused = await call("/api/match/human-lock", {
      placement: { ...humanPlacement(wholeTurn.body), y: 39 },
    });
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    const unchanged = await call("/api/match/human-lock", { placement: humanPlacement(wholeTurn.body) });
    assert.equal(unchanged.status, 200, JSON.stringify(unchanged.body));
    assert.equal(unchanged.body.turnNumber, 2);
  });
});

const engineFile = (crate, name) => new URL(`../bot/${crate}/target/${name}`, import.meta.url);
const SUFFIX = process.platform === "win32" ? ".exe" : "";
const NATIVE = { "cc2-raw": engineFile("cold-clear-2-upstream", `release/cold-clear-2-upstream${SUFFIX}`), "cc2-chouhy": engineFile("cold-clear-2-chouhy", `release/cold-clear-2-chouhy${SUFFIX}`) };
const CORE_WASM = engineFile("cold-clear-2-s2", "wasm32-unknown-unknown/release/cold_clear_2_s2.wasm");

test("the native local server's searching bots take their turn in a turn match, which has no PPS", {
  skip: [...Object.values(NATIVE), CORE_WASM].some((file) => !existsSync(file)) && "bot artifacts not built", timeout: 120_000,
}, async () => {
  await withNativeServer(async (call) => {
    const THINK = { selectionEnabled: false, thinkTimeEnabled: true, thinkMs: 250 }; // long enough for a native search to return a move beside other load (20 ms gave none, 2026-12-30)
    for (const [right, rightParameters] of [["cc2-raw"], ["cc2-chouhy"], ["cc2-raw", THINK], ["cc2-s2-champion", THINK], ["cc2-s2-champion"]]) {
      for (const order of ["bot-first", "simultaneous"]) {
        const label = `${right} ${JSON.stringify(rightParameters)} ${order}`;
        const started = await call("/api/match/start", { left: "human", right, rightParameters, seed: SEED, maxTurns: null, firstTo: 1, turnMatch: { enabled: true, order } });
        assert.equal(started.status, 200, `${label} ${JSON.stringify(started.body)}`);
        const played = order === "bot-first" ? await call("/api/match/step", {}) : await call("/api/match/human-lock", { placement: humanPlacement(started.body) });
        assert.equal(played.status, 200, `${label} ${JSON.stringify(played.body)}`);
        assert.equal(played.body.outcome.complete, false, `${label} ${JSON.stringify(played.body.outcome)}`);
        assert.equal(played.body.bots[1].stats.turns, 1, label);
      }
    }
  });
});

test("the native local server's match goes on when the person locks while a Sold Slear searches", {
  skip: !existsSync(CORE_WASM) && "core WASM not built", timeout: 120_000,
}, async () => {
  await withNativeServer(async (call) => {
    for (const right of ["cc2-s2-champion-spsa-v11", "cc2-s2-champion-clear-speculation", "cc2-s2-champion-pps-band-auto", "cc2-s2-champion"]) {
      const started = await call("/api/match/start", { left: "human", right, rightParameters: { ppsEnabled: true, pps: 1 }, seed: SEED, maxTurns: null, firstTo: 1 });
      assert.equal(started.status, 200, JSON.stringify(started.body));
      // The bot's lock is due after a second; the person's lock lands between its search's start and that lock.
      const step = call("/api/match/step", { lockFrame: 0 });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const locked = await call("/api/match/human-lock", { placement: humanPlacement(started.body), lockFrame: 20 });
      assert.equal(locked.status, 200, JSON.stringify(locked.body));
      assert.deepEqual(locked.body.bots.map(({ stats }) => stats.turns), [1, 0], `${right}: the person locked first`);
      const stepped = await step;
      assert.equal(stepped.status, 200, `${right} ${JSON.stringify(stepped.body)}`);
      assert.equal(stepped.body.outcome.complete, false, right);
      assert.deepEqual(stepped.body.bots.map(({ stats }) => stats.turns), [1, 1], right);
    }
  });
});

const SPIKE_WASM = engineFile("cc2-spike-wasm", "wasm32-unknown-unknown/release/cc2_spike_wasm.wasm");

test("RG-CB outside TTRM INPUT: the local server and the static handlers play the same moves, and a turn match uses it", {
  skip: [CORE_WASM, SPIKE_WASM].some((file) => !existsSync(file)) && "core or spike WASM not built", timeout: 120_000,
}, async () => {
  const [core, spike] = await Promise.all([CORE_WASM, SPIKE_WASM].map((file) => WebAssembly.compile(readFileSync(file)))), sessions = new Map();
  const staticHost = createGuiRequestHandlers({ rgSpikePool: async () => createNodeSpikePool({ wasm: spike, workers: 2 }), cc2: {
    async decideF14({ sessionKey, request, profile }) {
      if (!sessions.has(sessionKey)) sessions.set(sessionKey, await createCc2WasmSession({ wasmModule: core, selectionLimit: null }));
      return sessions.get(sessionKey).decideF14({ request, profile });
    },
    async closeSessions({ sessionKeys }) { for (const key of sessionKeys) { void sessions.get(key)?.close(); sessions.delete(key); } },
  } });
  const bot = (rgCbEnabled) => ({ selectionLimit: 512, ...(rgCbEnabled ? { rgCbEnabled, perMoveBudgetEnabled: true } : { ppsBandAutoEnabled: false }) });
  const body = { left: "cc2-s2-champion", right: "cc2-s2-champion", leftParameters: bot(true), rightParameters: bot(false), seed: SEED, maxTurns: null, firstTo: 1 };
  /** The first moves of the match, and what RG-CB did in them. */
  const play = async (call, sent = body) => {
    const ok = async (path, sent) => { const { status, body: answer } = await call(path, sent); assert.equal(status, 200, JSON.stringify(answer)); return answer; };
    let view = await ok("/api/match/start", sent);
    const moves = [];
    for (let step = 0; step < 24; step += 1) { view = await ok("/api/match/step", {}); moves.push(view.bots.map(({ move, board, evaluation }) => ({ move, board, evaluation }))); }
    const { ms, ...counts } = view.bots[0].rg;
    assert.ok(ms > 0);
    assert.equal(Object.hasOwn(view.bots[1], "rg"), false);
    await ok("/api/match/close", {});
    return JSON.parse(JSON.stringify({ moves, counts })); // as an answer of the server comes: no -0
  };
  try {
    const local = await play((path, sent) => staticHost.handle({ method: "POST", path, body: sent }));
    assert.equal(local.counts.decisions, 24);
    assert.ok(local.counts.changed > 0);
    const { half, same, double } = local.counts.perMoveBudget;
    assert.ok(half > 0 && double > 0 && half + same + double === 24, JSON.stringify(local.counts));
    // By default PPS BAND AUTO chooses the very same play (Sold Slear 1.7.2).
    const byDefault = { ...body, leftParameters: { selectionLimit: 512 } }, automatic = { ...local, counts: { ...local.counts, auto: "rg-cb-untimed" } };
    assert.deepEqual(await play((path, sent) => staticHost.handle({ method: "POST", path, body: sent }), byDefault), automatic);
    // The evaluation graph: the side with RG-CB has its points anyway, the other one only in a match that was started with the graph, and the moves are the same.
    const graphed = { ...body, evaluationGraph: true }, drawn = await play((path, sent) => staticHost.handle({ method: "POST", path, body: sent }), graphed);
    const bare = ({ moves }) => moves.map((bots) => bots.map(({ move, board }) => ({ move, board })));
    assert.deepEqual(bare(drawn), bare(local));
    const turns = ({ moves }) => [0, 1].map((side) => [...new Set(moves.flatMap((bots) => bots[side].evaluation.points.map(([turn]) => turn)))]), all = Array.from({ length: 24 }, (_, i) => i + 1);
    assert.deepEqual([turns(local), turns(drawn)], [[all, []], [all, all]]);
    assert.deepEqual([local, drawn].map(({ moves }) => moves[0][1].evaluation.missing), ["not-asked", null]);
    await withNativeServer(async (call) => {
      assert.deepEqual(await play(call), local);
      assert.deepEqual(await play(call, graphed), drawn);
      assert.deepEqual(await play(call, byDefault), automatic);
      const turn = { left: "human", right: "cc2-s2-champion", rightParameters: bot(true), seed: SEED, maxTurns: null, firstTo: 1 };
      await call("/api/match/start", { ...turn, turnMatch: { enabled: true, order: "bot-first" } });
      const played = await call("/api/match/step", {});
      assert.equal(played.status, 200, JSON.stringify(played.body));
      assert.equal(played.body.bots[1].rg.decisions, 1);
      const realtime = await call("/api/match/start", turn);
      assert.equal(realtime.body.pacing.authority, "realtime-1p");
      assert.equal(Object.hasOwn(realtime.body.bots[1], "rg"), false);
      // A match closed while its pools start is not published afterwards.
      const starting = call("/api/match/start", body);
      await call("/api/match/close", {});
      const late = await starting;
      if (late.status === 200) await call("/api/match/close", {}); // the close came first or last: then it is the ordinary order
      else assert.deepEqual([late.status, late.body.error], [409, "match-replaced"]);
      assert.equal((await call("/api/match/step", {})).status, 409);
    });
    await withNativeServer(async (call) => {
      const refused = await call("/api/match/start", body);
      assert.equal(refused.status, 400);
      assert.match(refused.body.error, /RG-CB \(EXPERIMENTAL\) could not start: RG spike search WASM artifact not found/);
      assert.equal((await call("/api/match/step", {})).status, 409);
      const without = await call("/api/match/start", byDefault);
      assert.equal(without.status, 200, JSON.stringify(without.body));
      assert.equal(without.body.bots[0].rg.auto, "unavailable");
      assert.equal((await call("/api/match/step", {})).status, 200);
    }, ["--spike-wasm=target/no-such-spike.wasm"]);
  } finally { await staticHost.dispose(); }
});

test("the native local server keeps a bot-versus-bot round paced", { timeout: 60_000 }, async () => {
  await withNativeServer(async (call) => {
    const started = await call("/api/match/start", {
      left: "s2-simple", right: "s2-simple", seed: SEED, maxTurns: null, firstTo: 1,
      turnMatch: { enabled: true, order: "bot-first" },
    });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.equal(started.body.turnMatch.enabled, false, "no 1P side is nobody to take a turn against");
    assert.equal(started.body.mode, "paced");
    assert.equal(started.body.pacing.authority, "synthetic");
  });
});

// The browser's host plays the same games in gui-match-terminal-rule.test.mjs.
const TOWER = { I: { x: 6, turns: 1 }, O: { x: 6 }, T: { x: 6, turns: 1 }, L: { x: 6, turns: 1 }, J: { x: 6, turns: 1 }, S: { x: 6, turns: 1 }, Z: { x: 6, turns: 1 } };

test("the native local server ends a 1P match when a piece cannot come out, not at row 20", { timeout: 120_000 }, async () => {
  await withNativeServer(async (handle) => {
    const call = async (path, body) => { const { status, body: answer } = await handle(path, body); assert.equal(status, 200, JSON.stringify(answer)); return answer; };
    const start = (seed, more = {}) => call("/api/match/start", { left: "human", right: "s2-simple", seed, maxTurns: null, firstTo: 1, ...more });
    const opened = await start(5);
    assert.equal(opened.replayMeta.match.terminalRule, "spawn-blockout-clutch/2");
    const { view, aboveRow20 } = await playHuman(call, opened, (piece) => ({ ...TOWER[piece], x: 4 }));
    assert.ok(aboveRow20 >= 1);
    assert.deepEqual(view.outcome, { complete: true, reason: "top-out", winnerBotId: "right" });
    assert.equal((await call("/api/match/round")).result.reasons.left, "top-out");

    for (const order of [null, "human-first", "simultaneous"]) {
      const first = await start(10, order === null ? {} : { turnMatch: { enabled: true, order } });
      const refused = await handle("/api/match/human-topout", { usedHold: true });
      assert.deepEqual([refused.status, refused.body.error], [422, "the player's piece can still spawn"]);
      const turns = order === "human-first"
        ? async (path, body) => { const after = await call(path, body); return after.outcome.complete ? after : call("/api/match/step", {}); } : call;
      const lost = await playHuman(turns, first, (piece) => TOWER[piece], { claimBlockedHold: true });
      assert.deepEqual(lost.view.outcome, { complete: true, reason: "hold-top-out", winnerBotId: "right" });
      // Neither half of that turn is played, and the save says so.
      assert.deepEqual(lost.view.bots.map(({ stats }) => stats.turns), lost.before.bots.map(({ stats }) => stats.turns));
      const round = await call("/api/match/round");
      assert.deepEqual([round.result.winnerId, round.result.reasons.left], ["right", "hold-top-out"]);
      assert.deepEqual(round.players.map((player) => player.locks.length), lost.before.bots.map(({ stats }) => stats.turns));
      assert.equal((await handle("/api/match/human-topout", { usedHold: true })).body.error, "match-complete");
    }

    // STALL PENALTY: 21 rows under an empty board leave the spawn free, 22 do not.
    await start(42);
    assert.equal((await handle("/api/match/human-topout", { penaltyRows: 21 })).status, 422);
    assert.deepEqual((await call("/api/match/human-topout", { penaltyRows: 22 })).outcome, { complete: true, reason: "top-out", winnerBotId: "right" });
  });
});
