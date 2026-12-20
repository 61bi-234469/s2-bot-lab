// MULTITHREAD's page check (cc2-gui/isolation.mjs): the static GUI needs a cross-origin isolated page for the threaded
// WASM, and turns MULTITHREAD off on a static page that is not isolated; the local server never needs isolation.
import test from "node:test";
import assert from "node:assert/strict";

import { multithreadIsolationState } from "../cc2-gui/isolation.mjs";

function withGlobals(values, body) {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, [Object.hasOwn(globalThis, key), globalThis[key]]]));
  Object.assign(globalThis, values);
  try { return body(); }
  finally {
    for (const [key, [had, value]] of Object.entries(saved)) { if (had) globalThis[key] = value; else delete globalThis[key]; }
  }
}

test("an isolated page can use MULTITHREAD, the local server does not need isolation, any other static page cannot", () => {
  assert.equal(withGlobals({ crossOriginIsolated: true, __CC2_STATIC_HOST__: true }, multithreadIsolationState), "isolated");
  assert.equal(withGlobals({ crossOriginIsolated: false, __CC2_STATIC_HOST__: false }, multithreadIsolationState), "not-needed");
  // The local GUI never sets the flag at all.
  const hadFlag = Object.hasOwn(globalThis, "__CC2_STATIC_HOST__");
  const flag = globalThis.__CC2_STATIC_HOST__;
  delete globalThis.__CC2_STATIC_HOST__;
  try { assert.equal(withGlobals({ crossOriginIsolated: false }, multithreadIsolationState), "not-needed"); }
  finally { if (hadFlag) globalThis.__CC2_STATIC_HOST__ = flag; }
  assert.equal(withGlobals({ crossOriginIsolated: false, __CC2_STATIC_HOST__: true }, multithreadIsolationState), "unsupported");
});
