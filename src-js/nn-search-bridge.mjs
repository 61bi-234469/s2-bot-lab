// One move of the search WASM (bot/s2-nn-search-wasm): start, then its waiting leaves, their answers and supply until the move
// is chosen. The one place that ties answers to leaves: the page's worker gives it the network, the test a stand-in.
import { POLICY, ROW } from "./nn-network-rows.mjs";

/** The search of an analysis, and SMALL in its place where a call of the network takes fewer rows than it has leaves. */
export const SETTINGS = Object.freeze({ visits: 2000, c: 0.7, leaves: 32 }), SMALL = Object.freeze({ visits: 500, c: 0.7, leaves: 8 });
/** The leaves that wait at once in a match's search of so many visits: the same share of them as in the two searches above, but
 *  never fewer than in SMALL nor more than the `rows` of a call. More of them are more moves chosen without the answers before. */
export const leavesFor = (visits, rows = SETTINGS.leaves) => Math.min(rows, Math.max(SMALL.leaves, Math.floor(visits * SETTINGS.leaves / SETTINGS.visits)));
/** The search in the short form that a request carries. The worker's `rows` may allow fewer leaves than it names, and the module reads
 *  the settings that `search` adds and not this name. `_spawn`: a side is out when its next piece cannot spawn, as in the match
 *  engine (`spawn-blockout-clutch/2`). */
export const armOf = (visits) => `s:${SETTINGS.c}:${visits}:${leavesFor(visits)}_spawn`;
export const ARM = armOf(SETTINGS.visits);
/** The win rate of the position, 0 to 1, in a search's `ranking` (`[move, visits, sum of values]`): the mean value of its visits; null
 *  without any, as where the only move was played without a search. */
export function winRateOf(ranking) {
  const visits = ranking.reduce((sum, [, count]) => sum + count, 0);
  return visits > 0 ? ranking.reduce((sum, [, , values]) => sum + values, 0) / visits : null;
}
/** The time of a match does not end a search with fewer visits than this. */
export const LEAST_VISITS = 32;

/**
 * The module of these bytes, with no imports. `search(request, answer)` makes one move: `request` is that of
 * nn-analysis-request.mjs, `answer(rows, count)` gives `{ value, policy }` for `count` rows of 224 bytes, one value and
 * 5,760 logits a row, and may say in `spent` which of its milliseconds were the `network`'s and which `glue`. One move at
 * a time. For a side without a move the answer is `{ cannotHandle }`. `rows` is the most rows a call may have.
 *
 * `live` is for a move of a real-time match, and changes nothing without it. Its `visits` stand in place of those of
 * SETTINGS, and the leaves follow them (`leavesFor`). After each call of the network whose answers are all in the search, `progress(visits)` is told, the search ends
 * with `{ cancelled: true }` when `stopped()` says so, and it ends with the best move so far (`cut`) when another call as
 * long as the longest one of this move would not end within `ms` milliseconds of `since` (null: no limit). Leaves that wait are
 * always answered first, by the network.
 */
export async function openSearch(bytes, now = () => performance.now()) {
  const { instance: { exports: wasm } } = await WebAssembly.instantiate(bytes, {});
  const encoder = new TextEncoder(), decoder = new TextDecoder();
  let spent = {};
  const timed = (part, work) => { const t = now(), out = work(); spent[part] = (spent[part] ?? 0) + now() - t; return out; };

  /** One call of the module, with bytes or without: the bytes it responds with. */
  function call(name, input = null) {
    const at = input && timed("search", () => wasm.search_alloc(input.length)) >>> 0;
    if (input) timed("glue", () => new Uint8Array(wasm.memory.buffer, at, input.length).set(input));
    const out = timed("search", () => (input ? wasm[name](at, input.length) : wasm[name]())) >>> 0;
    const response = timed("glue", () => new Uint8Array(wasm.memory.buffer).slice(out + 4, out + 4 + new DataView(wasm.memory.buffer).getUint32(out, true)));
    timed("search", () => { if (input) wasm.search_dealloc(at, input.length); wasm.search_dealloc(out, response.length + 4); });
    return response;
  }
  const said = (response) => timed("glue", () => {
    const { ok, value, error } = JSON.parse(decoder.decode(response));
    if (!ok) throw new Error(`the search: ${error}`);
    return value;
  });

  /** The leaves that wait, in order: their rows, how many legal moves each has, and those moves one leaf after another. */
  const leavesOf = ({ buffer }) => {
    const count = new DataView(buffer).getUint32(0, true), after = 4 + count * ROW;
    return { count, rows: new Uint8Array(buffer, 4, count * ROW), sizes: new Uint16Array(buffer, after, count), moves: new Uint16Array(buffer, after + count * 2) };
  };
  /** What `search_supply` takes: every value, then the logits of the legal moves. */
  const packed = ({ value, policy }, { count, sizes, moves }) => {
    if (value.length !== count || policy.length !== count * POLICY) throw new Error(`the network answered ${value.length} values and ${policy.length} logits for ${count} rows`);
    const out = new Float32Array(count + moves.length);
    out.set(value);
    for (let leaf = 0, k = 0; leaf < count; leaf += 1) for (const end = k + sizes[leaf]; k < end; k += 1) out[count + k] = policy[leaf * POLICY + moves[k]];
    return new Uint8Array(out.buffer);
  };

  return {
    async search(request, answer, live = null, rows = SETTINGS.leaves) {
      const started = now(), parts = spent = { network: 0, search: 0, glue: 0 };
      const settings = live !== null ? { ...SETTINGS, visits: live.visits, leaves: leavesFor(live.visits, rows) } : rows < SETTINGS.leaves ? SMALL : SETTINGS;
      const refused = said(call("search_start", timed("glue", () => encoder.encode(JSON.stringify({ ...request, ...settings })))));
      if (refused !== null) return refused;
      let longest = 0, cut = false;
      while (!cut) {
        const from = now(), response = call("search_leaves"), leaves = timed("glue", () => leavesOf(response));
        if (leaves.count === 0) break;
        const answers = await answer(leaves.rows, leaves.count);
        for (const [part, ms] of Object.entries(answers.spent ?? {})) parts[part] += ms;
        const visits = said(call("search_supply", timed("glue", () => packed(answers, leaves))));
        if (live === null) continue;
        live.progress(visits);
        if (await live.stopped()) return { cancelled: true };
        const at = now();
        longest = Math.max(longest, at - from);
        cut = live.ms !== null && visits >= Math.min(LEAST_VISITS, live.visits) && visits < live.visits && live.since + live.ms - at < longest;
      }
      const result = said(call(cut ? "search_cut" : "search_result"));
      return { ...result, ...(live !== null && { cut }), ms: { total: now() - started, ...parts } };
    },
    /** The module's own stand-in for the network, in the network's shape. Checks only. */
    standIn(rows, count) {
      const numbers = new Float32Array(call("search_answer", rows).buffer);
      return { value: numbers.subarray(0, count), policy: numbers.subarray(count) };
    },
  };
}
