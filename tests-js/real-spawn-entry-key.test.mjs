// The opt-in key real_spawn_entry: the JS profile admits only "1",
// the same as the native parser, and a profile without the key does not carry it.
import assert from "node:assert/strict";
import test from "node:test";

import { createF14LeafConversionGatedProfile } from "../src-js/s2-f14-compat-browser.mjs";

const profile = (weightOverrides) => createF14LeafConversionGatedProfile({ scale: "0.1164", maxHeight: "8", selections: 4096,
  weightOverrides });

test("real_spawn_entry is admitted only as \"1\"", () => {
  assert.equal(profile({ real_spawn_entry: "1", tree_reuse_floor: "256" }).weightOverrides.real_spawn_entry, "1");
  for (const value of ["0", "2", "-1", "1.5", "1.0", "true", ""]) {
    assert.throws(() => profile({ real_spawn_entry: value }), /real_spawn_entry|not a canonical/, JSON.stringify(value));
  }
  assert.equal("real_spawn_entry" in profile({ tree_reuse_floor: "256" }).weightOverrides, false);
});
