// One helper thread of the threaded S2 WASM (src-js/cc2-wasm-threads.mjs): started by cc2-worker.mjs with the
// session's module, shared memory, thread id and start argument; the thread then runs inside wasi_thread_start.
// A thread that dies leaves its share of the search undone, and the session's worker waits for it inside the WASM without
// taking any event. So the failure goes straight to the page (`faultChannel`, static-host.mjs), which ends that worker.
import { runWasiThread } from "../src-js/cc2-wasm-threads.mjs";

self.onmessage = ({ data }) => {
  self.onmessage = null;
  runWasiThread(data).catch((error) => {
    const message = `CC2 WASM thread ${data?.tid} failed: ${error instanceof Error ? error.message : error}`;
    console.error(message);
    if (data?.faultChannel) new BroadcastChannel(data.faultChannel).postMessage(message);
  });
};
