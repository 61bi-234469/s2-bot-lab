import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { createGame, toS2GuiState } from "../cc2-gui/game.mjs";
import { guiStateToCanonical } from "../src-js/gui-state.mjs";
import { createCc2WasmSession } from "../src-js/cc2-wasm-engine.mjs";
import { createCc2WasmWorkerSession } from "../src-js/cc2-wasm-worker-session.mjs";
import { createPublicCompatProfile, createPublicCompatRequest } from "../src-js/public-compat-request.mjs";
import { firstResponseMismatch } from "../scripts/f14-response-comparator.mjs";

const wasmPath = resolve("bot/cold-clear-2-s2/target/wasm32-unknown-unknown/release/cold_clear_2_s2.wasm");

test("the worker F14 session decides and reranks like the in-process session without blocking the event loop",
  { skip: !existsSync(wasmPath), timeout: 120_000 }, async () => {
    const wasmBytes = readFileSync(wasmPath);
    const local = await createCc2WasmSession({ wasmBytes });
    const worker = await createCc2WasmWorkerSession({ wasmBytes });
    try {
      const profile = createPublicCompatProfile();
      for (const seed of [21, 22, 23]) {
        const request = createPublicCompatRequest(guiStateToCanonical(toS2GuiState(createGame(seed))), { requestId: `w${seed}` });
        request.execution = structuredClone(profile);
        const expected = await local.decideF14({ request, profile });
        // A 512-selection search takes tens of ms; the main thread keeps ticking.
        let ticks = 0;
        const timer = setInterval(() => { ticks++; }, 1);
        const actual = await worker.decideF14({ request, profile }).finally(() => clearInterval(timer));
        assert.equal(expected.status, "move");
        assert.equal(firstResponseMismatch(expected, actual), null);
        assert.ok(ticks > 0, "event loop was blocked during the worker search");

        const inputOptedLocal = await local.speculateInputF14({ request, profile });
        const inputOptedWorker = await worker.speculateInputF14({ request, profile });
        assert.equal(firstResponseMismatch(inputOptedLocal, inputOptedWorker), null);

        const reranked = { ...request, selector: { ...request.selector, incoming: { pendingRows: 3, dueThisLockRows: 1 } } };
        assert.equal(firstResponseMismatch(await local.rerankF14({ request: reranked, profile }),
          await worker.rerankF14({ request: reranked, profile })), null);
      }
      // A refused rerank comes back as the same decision-shaped response.
      const refused = await worker.rerankF14({ request: { bad: true }, profile: null });
      assert.equal(refused.status, "error");
      assert.deepEqual(refused, await local.rerankF14({ request: { bad: true }, profile: null }));
    } finally {
      await local.close();
      await worker.close();
    }
    await assert.rejects(worker.decideF14({ request: {}, profile: null }), /closed/);
  });

test("a worker F14 session fails at creation on invalid WASM bytes", async () => {
  await assert.rejects(createCc2WasmWorkerSession({ wasmBytes: new Uint8Array([0, 1, 2, 3]) }));
});

test("a recycled worker F14 session drops the kept tree and rerank state (op stop) and decides like a new worker",
  { skip: !existsSync(wasmPath), timeout: 180_000 }, async () => {
    const { createChampionProfile, createChampionRequest } = await import("../src-js/champion-parameters.mjs");
    const { defaultBotParameters } = await import("../src-js/bot-parameters.mjs");
    const { applyTransition } = await import("../src-js/transition.mjs");
    const wasmModule = await WebAssembly.compile(readFileSync(wasmPath));
    const parameters = defaultBotParameters("cc2-s2-champion");
    const profile = createChampionProfile(parameters);
    const state = guiStateToCanonical(toS2GuiState(createGame(41)));
    const first = createChampionRequest(state, parameters, { requestId: "r1" });
    const strip = (response) => { const copy = structuredClone(response); if (copy?.search?.reuse) delete copy.search.reuse.micros; return copy; };
    const used = await createCc2WasmWorkerSession({ wasmModule });
    const kept = await createCc2WasmWorkerSession({ wasmModule });
    const fresh = await createCc2WasmWorkerSession({ wasmModule });
    let recycled = null;
    try {
      const decided = await used.decideF14({ request: first, profile });
      await kept.decideF14({ request: first, profile });
      const next = createChampionRequest(applyTransition(state, { kind: "placement", placement: decided.selectedPlacement }, state.rulesetId).nextState,
        parameters, { requestId: "r2" });
      const reranked = { ...first, selector: { ...first.selector, incoming: { pendingRows: 2, dueThisLockRows: 0 } } };
      // A new worker has no search to rerank.
      const freshRerank = await fresh.rerankF14({ request: reranked, profile });
      // The kept state is visible: without a reset the next search reuses the tree and the rerank finds its search.
      const keptNext = strip(await kept.decideF14({ request: next, profile }));
      const freshNext = strip(await fresh.decideF14({ request: next, profile }));
      assert.equal(keptNext.search.reuse.reused, true);
      assert.notDeepEqual(keptNext, freshNext);
      assert.notDeepEqual(await used.rerankF14({ request: reranked, profile }), freshRerank);
      recycled = await used.recycle();
      assert.ok(recycled);
      await assert.rejects(used.decideF14({ request: first, profile }), /closed/);
      await used.close(); // the recycled session no longer owns the worker
      assert.deepEqual(await recycled.rerankF14({ request: reranked, profile }), freshRerank);
      assert.deepEqual(strip(await recycled.decideF14({ request: next, profile })), freshNext);
    } finally { await Promise.all([recycled?.close(), kept.close(), fresh.close()]); }
  });

test("closing a worker F14 session while its recycle is under way ends the worker, and the recycle gives null",
  { skip: !existsSync(wasmPath), timeout: 60_000 }, async () => {
    const session = await createCc2WasmWorkerSession({ wasmModule: await WebAssembly.compile(readFileSync(wasmPath)) });
    const recycling = session.recycle();
    await session.close();
    assert.equal(await recycling, null);
    assert.equal(session.alive(), false);
  });
