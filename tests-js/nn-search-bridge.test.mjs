// The search WASM (bot/s2-nn-search-wasm) through the page's own bridge, on answers made by the crate's stand-in for the
// network: the same moves, visits and rankings as the native search, whose test saved them (tests/same_search.rs there).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { ARM, armOf, leavesFor, openSearch } from "../src-js/nn-search-bridge.mjs";

const WASM = "bot/s2-nn-search-wasm/target/wasm32-unknown-unknown/release/s2_nn_search_wasm.wasm";
const skip = !existsSync(WASM) && "search WASM not built: cargo build --release --target wasm32-unknown-unknown --manifest-path bot/s2-nn-search-wasm/Cargo.toml";
const lines = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const positions = lines("bot/s2-nn-search-wasm/tests/positions.jsonl");

test("the search WASM imports nothing and gives the native search's saved answers through the page's bridge", { skip }, async () => {
  const bytes = readFileSync(WASM);
  assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(bytes)), []);
  const { search, standIn } = await openSearch(bytes);
  // A network whose calls may have 32 rows gets the search of 2,000 visits with 32 leaves, one of fewer that of 500 with 8.
  for (const [rows, leaves, file] of [[32, 32, "expected-32"], [undefined, 32, "expected-32"], [31, 8, "expected"], [8, 8, "expected"]]) {
    const expected = lines(`bot/s2-nn-search-wasm/tests/${file}.jsonl`);
    let most = 0;
    assert.equal(expected.length, 12);
    for (const [i, request] of positions.entries()) {
      const { ms, ...result } = await search(request, async (bytes, count) => { most = Math.max(most, count); return standIn(bytes, count); }, null, rows);
      assert.deepEqual(result, expected[i], `${rows} rows, position ${i}`);
      assert.ok(ms.search + ms.glue <= ms.total, `position ${i}: ${JSON.stringify(ms)}`);
    }
    assert.equal(most, leaves, `${rows} rows`);
  }
});

test("the leaves follow the visits of a match, from 8 to the rows of a call", () => {
  assert.deepEqual([50, 200, 500, 562, 563, 1000, 1990, 2000].map((visits) => leavesFor(visits)), [8, 8, 8, 8, 9, 16, 31, 32]);
  assert.deepEqual([50, 500, 1000, 2000].map((visits) => leavesFor(visits, 8)), [8, 8, 8, 8]);
  // The two searches of an analysis.
  assert.deepEqual([ARM, armOf(500)], ["s:0.7:2000:32_spawn", "s:0.7:500:8_spawn"]);
});

test("the bridge refuses a request without the opponent's screen or the last lock, and answers of another shape", { skip }, async () => {
  const { search, standIn } = await openSearch(readFileSync(WASM));
  await assert.rejects(search({ ...positions[0], opponent: null }, standIn), /without a usable screen/u);
  const { lastWasClear: _, ...before } = positions[0].before;
  await assert.rejects(search({ ...positions[0], before }, standIn), /does not say whether the last lock cleared lines/u);
  await assert.rejects(search(positions[0], (rows, count) => { const { value, policy } = standIn(rows, count); return { value, policy: policy.subarray(1) }; }), /5759 logits for 1 rows/u);
});
