/* The page's side of the experimental network bot in real-time matches: what the INPUT handler calls `networkBot`
   (src-js/gui-input-match.mjs). Each side of the match has a worker of its own (nn-worker.mjs, `matching`), apart from the
   analysis's: a question of one side never waits for the other's, and taking one back touches no other. A worker is sent the
   question and its limits, and nothing else of the match. */
import { LOAD_LIMIT_MS, NN_MATCH_STATUS_EVENT, megabytes } from "./nn-analysis.mjs";

/** The name of a worker that plays a match; nn-worker.mjs takes its part from it. */
export const MATCH_WORKER = "s2-nn-match";
/** A worker says something after every call of the network. One that says nothing for this long, while an answer is waited for, has stopped. */
export const SILENT_LIMIT_MS = 10_000;
const LOOK_MS = 1000;

/** `assets`, `network` and `WorkerType` as for `createNnClient` (nn-analysis.mjs); `label` is the bot's name in what the page is told. */
export function createNnMatchBot({ type, label, assets, network, WorkerType = globalThis.Worker,
  notify = (text) => { globalThis.dispatchEvent(new CustomEvent(NN_MATCH_STATUS_EVENT, { detail: { text } })); } }) {
  const players = new Map();

  function start(side) {
    const url = new URL("./nn/nn-worker.bundle.js", import.meta.url);
    url.searchParams.set("v", assets.version);
    const worker = new WorkerType(url, { type: "module", name: MATCH_WORKER }), waiting = new Map();
    // The questions are counted for each side alone: their numbers go to the worker, and say nothing of the other side's.
    let asked = 0, silent = 0, look = null, opened = null;
    const watch = () => {
      if (waiting.size === 0) { clearInterval(look); look = null; return; }
      silent = 0;
      // Counted in looks and not by the clock: a page that was asleep has not waited. The first look after a word comes at any
      // time within LOOK_MS, so the limit is full only at the look after it.
      look ??= setInterval(() => {
        silent += LOOK_MS;
        if (silent > SILENT_LIMIT_MS) fail(`網 ${network} の worker が ${SILENT_LIMIT_MS / 1000} 秒のあいだ何も答えないので、対局を止めました`);
      }, LOOK_MS);
    };
    // A worker that failed is not used again: the next match starts a new one.
    const fail = (message) => {
      clearTimeout(limit);
      if (players.get(side) === player) players.delete(side);
      worker.terminate();
      const error = new Error(message), left = [...waiting.values()];
      waiting.clear();
      watch();
      opened.reject(error);
      for (const { reject } of left) reject(error);
    };
    const limit = setTimeout(() => { fail(`網 ${network} の読み込みが ${LOAD_LIMIT_MS / 60_000} 分で終わらなかったので、やめました。もう一度始めると、読み込み直します`); }, LOAD_LIMIT_MS);
    worker.addEventListener("message", ({ data }) => {
      silent = 0;
      if (data.loading !== undefined) notify(`${label} を準備中 · ダウンロード 約 ${megabytes(assets.bytes[data.loading])} MB（${data.loading}）`);
      else if (data.ready !== undefined) { clearTimeout(limit); opened.resolve(data.ready); }
      else if (data.error !== undefined) fail(`網 ${network} の計算が止まりました: ${data.error}`);
      else if (data.answer !== undefined) {
        waiting.get(data.id)?.resolve(data.answer);
        waiting.delete(data.id);
        watch();
      }
    });
    worker.addEventListener("error", (event) => { fail(`網 ${network} の worker が止まりました: ${event.message || "読み込めませんでした"}`); });
    const ready = new Promise((resolve, reject) => { opened = { resolve, reject }; });
    ready.catch(() => {});
    worker.postMessage({ warm: true });

    /**
     * One question. `answer` is what the worker says: `{ move, ranking, winRate, visits, cut, ms, backend }`, `{ cannotHandle }`, or
     * `{ cancelled }` once it has been taken back. `cancel` takes it back and still waits for the worker, which has to be free
     * before the next one; `abandon` does not wait, for a match that is over.
     */
    const ask = (request, limits) => {
      const id = asked += 1;
      const answer = new Promise((resolve, reject) => { waiting.set(id, { resolve, reject }); });
      watch();
      worker.postMessage({ id, request, limits });
      const cancel = () => { if (waiting.has(id)) worker.postMessage({ cancel: id }); };
      return Object.freeze({ answer, cancel, abandon() {
        cancel();
        waiting.get(id)?.resolve({ cancelled: true });
        waiting.delete(id);
        watch();
      } });
    };
    const player = { ready: ready.then((backend) => Object.freeze({ backend, ask })) };
    player.ready.catch(() => {});
    return player;
  }

  return Object.freeze({
    type,
    /** One side's player, once everything is loaded and has been computed once: a match starts after that. It stays for later matches. */
    async open(side) {
      if (!players.has(side)) { notify(`${label} を準備中`); players.set(side, start(side)); }
      try { return await players.get(side).ready; } finally { notify(null); }
    },
  });
}
