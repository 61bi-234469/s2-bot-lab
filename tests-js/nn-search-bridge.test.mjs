// The search WASM (bot/s2-nn-search-wasm) through the page's own bridge, on answers made by the crate's stand-in for the
// network: the same moves, visits and rankings as the native search, whose test saved them (tests/same_search.rs there).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { openSearch } from "../src-js/nn-search-bridge.mjs";

const WASM = "bot/s2-nn-search-wasm/target/wasm32-unknown-unknown/release/s2_nn_search_wasm.wasm";
const skip = !existsSync(WASM) && "search WASM not built: cargo build --release --target wasm32-unknown-unknown --manifest-path bot/s2-nn-search-wasm/Cargo.toml";
const lines = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const positions = lines("bot/s2-nn-search-wasm/tests/positions.jsonl");

test("the search WASM imports nothing and gives the native search's saved answers through the page's bridge", { skip }, async () => {
  const bytes = readFileSync(WASM);
  assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(bytes)), []);
  const { search, standIn } = await openSearch(bytes), expected = lines("bot/s2-nn-search-wasm/tests/expected.jsonl");
  assert.equal(expected.length, 12);
  for (const [i, request] of positions.entries()) {
    const { ms, ...result } = await search(request, async (rows, count) => standIn(rows, count));
    assert.deepEqual(result, expected[i], `position ${i}`);
    assert.ok(ms.search + ms.glue <= ms.total, `position ${i}: ${JSON.stringify(ms)}`);
  }
});

test("the bridge refuses a request without the opponent's screen or the last lock, and answers of another shape", { skip }, async () => {
  const { search, standIn } = await openSearch(readFileSync(WASM));
  await assert.rejects(search({ ...positions[0], opponent: null }, standIn), /without a usable screen/u);
  const { lastWasClear: _, ...before } = positions[0].before;
  await assert.rejects(search({ ...positions[0], before }, standIn), /does not say whether the last lock cleared lines/u);
  await assert.rejects(search(positions[0], (rows, count) => { const { value, policy } = standIn(rows, count); return { value, policy: policy.subarray(1) }; }), /5759 logits for 1 rows/u);
});
