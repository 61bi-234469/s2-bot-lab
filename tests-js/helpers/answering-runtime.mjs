// A TTRM INPUT test plays frames as fast as the computer allows. Where a frame passed every millisecond, a busy computer let the piece lock before
// the bot had answered; a frame must pass only when every call of the runtime is answered. The match also turns the time a plan took into frames of
// headroom for the next one, so such a test gives it a clock that stands still (`now: STILL`).

/** A clock that stands still, for `createGuiInputMatchHandlers({ now })`. */
export const STILL = () => 0;

/** The runtime with `idle()`, which waits until it has answered every call. */
export function answering(runtime) {
  const open = new Set();
  const call = (method) => (...args) => {
    const answer = method.apply(runtime, args);
    if (typeof answer?.then === "function") {
      const settled = answer.then(() => {}, () => {}).then(() => open.delete(settled));
      open.add(settled);
    }
    return answer;
  };
  return { runtime: Object.fromEntries(Object.entries(runtime).map(([name, value]) => [name, typeof value === "function" ? call(value) : value])),
    idle: async () => {
      do {
        await Promise.all(open);
        await new Promise((done) => setImmediate(done));
      } while (open.size > 0);
    } };
}
