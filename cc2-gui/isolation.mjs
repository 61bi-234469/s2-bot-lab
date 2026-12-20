/* MULTITHREAD on the static GUI needs a cross-origin isolated page, which the hosted site provides with response headers
   (scripts/assemble-site.mjs). A static page that is not isolated (another host, an embedding frame, an old browser)
   cannot run the threaded WASM, so the GUI turns MULTITHREAD off there. The local GUI server runs the engines itself,
   so it never needs isolation. */

/** Sent on the page by cc2-gui/static-host.mjs when a session that asked for the threaded WASM came up on the
 * single-thread build (the threaded build failed to load or start); the GUI then turns MULTITHREAD OFF. */
export const MULTITHREAD_UNAVAILABLE_EVENT = "cc2-multithread-unavailable";

/** "isolated" | "not-needed" (local server) | "unsupported" (a static page that is not cross-origin isolated) */
export function multithreadIsolationState() {
  if (globalThis.crossOriginIsolated === true) return "isolated";
  if (globalThis.__CC2_STATIC_HOST__ !== true) return "not-needed";
  return "unsupported";
}
