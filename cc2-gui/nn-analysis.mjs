/* The page's side of the static GUI's experimental network bot in SINGLE ANALYSIS (nn-match.mjs has that of matches). Its worker (nn-worker.mjs), and with
   it the download of the network, starts with the first question and not before. The worker is sent the question alone:
   nothing here has a position or a replay to pass on, and no answer is kept. */

/** Sent on the page while the parts are loaded: `detail.text` is what the analysis should say meanwhile, null when done. */
export const NN_ANALYSIS_STATUS_EVENT = "nn-analysis-status";
/** The same from a match that is about to start (nn-match.mjs): `detail.text` for the match's status line, null when loaded. */
export const NN_MATCH_STATUS_EVENT = "nn-match-status";
/** The parts have to be downloaded and started within this time: in some browsers onnxruntime-web waits for ever for its
 *  threads. It leaves a line of 1.2 Mbit/s time for the whole download. */
export const LOAD_LIMIT_MS = 5 * 60_000;

export const megabytes = (bytes) => Math.round(bytes / 1e6);
/** What the first question downloads, for the place where the bot is chosen. `bytes`: one total for each backend. */
export function downloadSize(bytes) {
  const sizes = [...new Set(Object.values(bytes).map(megabytes))].sort((a, b) => a - b);
  return `約 ${sizes.join("〜")} MB`;
}

/** `assets` is what the build put into the page (scripts/build-pages.mjs): the version of its files and the bytes of each backend;
 *  `network` is the letter that the messages name the network by. */
export function createNnClient({ assets, network, WorkerType = globalThis.Worker, notify = (text) => { globalThis.dispatchEvent(new CustomEvent(NN_ANALYSIS_STATUS_EVENT, { detail: { text } })); } }) {
  let current = null, asked = 0;

  function start() {
    const url = new URL("./nn/nn-worker.bundle.js", import.meta.url);
    url.searchParams.set("v", assets.version);
    const worker = new WorkerType(url, { type: "module" }), waiting = new Map(), client = { worker, waiting };
    // A worker that failed is not used again: the next question starts a new one.
    const fail = (message) => {
      clearTimeout(limit);
      if (current === client) current = null;
      worker.terminate();
      notify(null);
      for (const { reject } of waiting.values()) reject(new Error(message));
      waiting.clear();
    };
    const limit = setTimeout(() => { fail(`網 ${network} の読み込みが ${LOAD_LIMIT_MS / 60_000} 分で終わらなかったので、やめました。もう一度解析すると、読み込み直します`); }, LOAD_LIMIT_MS);
    worker.addEventListener("message", ({ data }) => {
      if (data.loading !== undefined) notify(`ダウンロード中 約 ${megabytes(assets.bytes[data.loading])} MB（${data.loading}）`);
      else if (data.ready === true) { clearTimeout(limit); notify(null); }
      else if (data.error !== undefined) fail(`網 ${network} の計算が止まりました: ${data.error}`);
      else {
        waiting.get(data.id)?.resolve(data.answer);
        waiting.delete(data.id);
      }
    });
    worker.addEventListener("error", (event) => { fail(`網 ${network} の worker が止まりました: ${event.message || "読み込めませんでした"}`); });
    return client;
  }

  return Object.freeze({
    /** The answer to one request of nn-analysis-request.mjs: `{ move, visits, evaluations, backend }`, or `{ cannotHandle }` for a side without a move. */
    ask(request) {
      current ??= start();
      const { worker, waiting } = current, id = asked += 1;
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        worker.postMessage({ id, request });
      });
    },
  });
}
