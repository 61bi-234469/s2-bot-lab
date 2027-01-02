import assert from "node:assert/strict";
import test from "node:test";

import {
  BOT_DEFAULTS_REVISION,
  EXPERIMENTAL_DEFAULTS_REVISION,
  CONTROL_PREFERENCE_IDS,
  GUI_MODES,
  PREFERENCE_SIDES,
  TOGGLE_PREFERENCE_IDS,
  emptyPreferences,
  sanitizePreferences,
} from "../cc2-gui/preferences.mjs";
import { defaultBotParameters, normalizeBotParameters } from "../src-js/bot-parameters.mjs";

test("match and replay remember their metrics panels independently, including a closed panel", () => {
  for (const match of [true, false]) {
    const toggles = { "match-metrics-panel": match, "replay-metrics-panel": !match };
    assert.deepEqual(sanitizePreferences({ toggles }, normalizeBotParameters).toggles, toggles);
  }
});

test("stored preferences round-trip through sanitization", () => {
  const stored = {
    mode: "match",
    controls: { "analysis-bot": "cc2-chouhy", "think-ms": "900", "left-bot": "s2-simple", "match-seed": "42" },
    toggles: { "match-fair-comparison": true, "match-think-time-pace": false, "match-pre-lock-preview": true, "match-ttrm-compatible": true, "match-unlimited-turns": false, "match-random-seed": true },
    botParameters: { left: { "cc2-raw": { pps: 2.5, thinkMs: 800, queueDepth: 7 } } },
  };
  assert.deepEqual(sanitizePreferences(stored, normalizeBotParameters), {
    mode: "match",
    controls: { "analysis-bot": "cc2-chouhy", "think-ms": "900", "left-bot": "s2-simple", "match-seed": "42" },
    toggles: { "match-fair-comparison": true, "match-pre-lock-preview": true, "match-ttrm-compatible": true, "match-unlimited-turns": false, "match-random-seed": true },
    botParameters: { left: { "cc2-raw": { ...defaultBotParameters("cc2-raw"), pps: 2.5, thinkMs: 800, queueDepth: 7 } }, right: {} },
    humanControls: null,
  });
});

test("saved champion ENGINE values and its former Analysis preference are silently dropped", () => {
  assert.equal(CONTROL_PREFERENCE_IDS.includes("analysis-engine-profile"), false);
  for (const engineProfile of ["f14-public", "gated-leaf-conversion"]) {
    const preferences = sanitizePreferences({
      controls: { "analysis-engine-profile": engineProfile },
      botParameters: { left: { "cc2-s2-champion": { engineProfile } } },
    }, normalizeBotParameters);
    assert.equal(Object.hasOwn(preferences.controls, "analysis-engine-profile"), false);
    assert.deepEqual(preferences.botParameters.left["cc2-s2-champion"], defaultBotParameters("cc2-s2-champion"));
  }
});

test("a document from an older defaults revision drops the champion's stored SELECTION limit only", () => {
  const champion = defaultBotParameters("cc2-s2-champion");
  assert.equal(champion.selectionLimit, 2048);
  const stored = {
    botParameters: {
      left: { "cc2-s2-champion": { ...champion, selectionLimit: 512, queueDepth: 7 }, "cc2-chouhy": { ...defaultBotParameters("cc2-chouhy"), selectionLimit: 512 } },
      right: { "cc2-s2-champion": { ...champion, selectionLimit: 640 } },
    },
  };
  const migrated = sanitizePreferences(stored, normalizeBotParameters);
  assert.deepEqual(migrated.botParameters.left["cc2-s2-champion"], { ...champion, queueDepth: 7 });
  assert.deepEqual(migrated.botParameters.right["cc2-s2-champion"], champion);
  assert.equal(migrated.botParameters.left["cc2-chouhy"].selectionLimit, 512);
  const current = sanitizePreferences({ ...stored, botDefaultsRevision: BOT_DEFAULTS_REVISION }, normalizeBotParameters);
  assert.equal(current.botParameters.left["cc2-s2-champion"].selectionLimit, 512);
  assert.equal(current.botParameters.right["cc2-s2-champion"].selectionLimit, 640);
});

// VISITS of the network bot became 2,000 on 2027-01-01 (Nold Nlear 1.3).
test("a document written before the network bot's present default drops the former default of VISITS once, and no value that was chosen", () => {
  const network = defaultBotParameters("nn-screen-o"), champion = defaultBotParameters("cc2-s2-champion");
  assert.equal(network.visits, 2000);
  const botParameters = { left: { "nn-screen-o": { ...network, visits: 500, pps: 2 }, "cc2-s2-champion": { ...champion, selectionLimit: 640 } }, right: { "nn-screen-o": { ...network, visits: 800 } } };
  const read = (revisions) => sanitizePreferences({ botDefaultsRevision: BOT_DEFAULTS_REVISION, ...revisions, botParameters }, normalizeBotParameters).botParameters;
  const before = read({});
  assert.deepEqual(before, { left: { "nn-screen-o": { ...network, pps: 2 }, "cc2-s2-champion": { ...champion, selectionLimit: 640 } }, right: { "nn-screen-o": { ...network, visits: 800 } } });
  const since = read({ experimentalDefaultsRevision: EXPERIMENTAL_DEFAULTS_REVISION });
  assert.deepEqual([since.left["nn-screen-o"].visits, since.right["nn-screen-o"].visits], [500, 800]);
  // The pages of one origin share the document, and one without this bot has the revision of the other defaults alone: that one is as it was.
  assert.equal(BOT_DEFAULTS_REVISION, 2);
});

// PPS BAND AUTO became the current champion's default on 2026-12-19 (Sold Slear 1.6). The builds before stored the key
// only while it was ON, so a stored document cannot say "explicitly off": no key reads as the new default.
test("a champion document saved before PPS BAND AUTO became the default reads as ON, and a stored OFF stays OFF", () => {
  const champion = defaultBotParameters("cc2-s2-champion");
  assert.equal(champion.ppsBandAutoEnabled, true);
  const { ppsBandAutoEnabled: _band, ...before } = champion;
  for (const botDefaultsRevision of [undefined, BOT_DEFAULTS_REVISION]) {
    const read = (values) => sanitizePreferences({ botDefaultsRevision, botParameters: { left: { "cc2-s2-champion": values } } },
      normalizeBotParameters).botParameters.left["cc2-s2-champion"];
    assert.deepEqual(read(before), champion);
    assert.deepEqual(read({ ...before, ppsBandAutoEnabled: true }), champion);
    assert.deepEqual(read({ ...before, ppsBandAutoEnabled: false }), { ...champion, ppsBandAutoEnabled: false });
    // The other saved settings stay as they were stored.
    assert.deepEqual(read({ ...before, pps: 3, rgCbEnabled: true }), { ...champion, pps: 3, rgCbEnabled: true });
  }
  // What is saved from now on carries the key either way, so a later read keeps an OFF.
  const saved = sanitizePreferences({ botDefaultsRevision: BOT_DEFAULTS_REVISION,
    botParameters: { right: { "cc2-s2-champion": normalizeBotParameters("cc2-s2-champion", { ppsBandAutoEnabled: false }) } } }, normalizeBotParameters);
  assert.equal(saved.botParameters.right["cc2-s2-champion"].ppsBandAutoEnabled, false);
  // The former-champion bot of Sold Slear 1.5 has no such setting.
  assert.equal(Object.hasOwn(defaultBotParameters("cc2-s2-champion-clear-speculation"), "ppsBandAutoEnabled"), false);
});

test("an unreadable or foreign document leaves every control on its default", () => {
  for (const input of [null, undefined, 7, "match", [], { controls: [], toggles: null, botParameters: 3 }]) {
    assert.deepEqual(sanitizePreferences(input, normalizeBotParameters), emptyPreferences());
  }
});

test("values this build no longer recognises are dropped rather than applied", () => {
  const preferences = sanitizePreferences({
    mode: "tournament",
    controls: { "think-ms": 900, "match-seed": "", "left-bot": "cc2-raw", "match-tempo": "fast" },
    toggles: { "match-unlimited-turns": "yes" },
    botParameters: {
      left: { "cc2-raw": { pps: 99 }, "cold-clear-3": { pps: 1 } },
      right: { "s2-simple": { allowHold: false } },
      middle: { "cc2-raw": { pps: 1 } },
    },
  }, normalizeBotParameters);
  assert.deepEqual(preferences, {
    mode: null,
    controls: { "left-bot": "cc2-raw" },
    toggles: {},
    botParameters: { left: {}, right: { "s2-simple": { pps: 1, allowHold: false } } },
    humanControls: null,
  });
});

test("a saved frame-based STALL LOCK value is not reinterpreted as PPS", () => {
  const preferences = sanitizePreferences({
    controls: { "match-stall-lock-frames": "60", "match-stall-lock-pps": "2.5" },
  }, normalizeBotParameters);
  assert.deepEqual(preferences.controls, { "match-stall-lock-pps": "2.5" });
});

test("the 1P input settings are sanitized by the module that owns them", () => {
  const seen = [];
  const sanitize = (input) => {
    seen.push(input);
    return { handling: { dasFrames: 10 }, keys: { HardDrop: "Space" } };
  };
  const preferences = sanitizePreferences(
    { humanControls: { handling: { dasFrames: 4 } } },
    normalizeBotParameters,
    sanitize,
  );
  assert.deepEqual(seen, [{ handling: { dasFrames: 4 } }]);
  assert.deepEqual(preferences.humanControls, { handling: { dasFrames: 10 }, keys: { HardDrop: "Space" } });
  // A document with no settings at all still asks for the current defaults.
  assert.deepEqual(sanitizePreferences(null, normalizeBotParameters, sanitize).humanControls.keys, { HardDrop: "Space" });
});

test("a stored parameter set is completed from the current defaults", () => {
  const preferences = sanitizePreferences({
    botParameters: { left: { "cc2-chouhy": { thinkMs: 800 } } },
  }, normalizeBotParameters);
  assert.deepEqual(preferences.botParameters.left["cc2-chouhy"], { ...defaultBotParameters("cc2-chouhy"), thinkMs: 800 });
});

test("the persisted schema covers every mode, both sides and no duplicate control", () => {
  assert.deepEqual(GUI_MODES, ["analysis", "match", "replay"]);
  assert.deepEqual(PREFERENCE_SIDES, ["left", "right"]);
  const ids = [...CONTROL_PREFERENCE_IDS, ...TOGGLE_PREFERENCE_IDS];
  assert.equal(new Set(ids).size, ids.length);
});

test("NO GRAVITY is remembered while ON, and a document without it leaves the control at its default", () => {
  assert.ok(TOGGLE_PREFERENCE_IDS.includes("match-no-gravity"));
  const read = (toggles) => sanitizePreferences(JSON.parse(JSON.stringify({ toggles })), normalizeBotParameters).toggles;
  assert.deepEqual(read({ "match-no-gravity": true }), { "match-no-gravity": true });
  assert.deepEqual(read({ "match-time-progression": false }), { "match-time-progression": false });
  assert.deepEqual(read({ "match-no-gravity": "on" }), {});
  // NETWORK DELAY the same way; its frames are a control like the other numbers.
  assert.ok(TOGGLE_PREFERENCE_IDS.includes("match-network-delay") && CONTROL_PREFERENCE_IDS.includes("match-network-delay-frames"));
  assert.deepEqual(read({ "match-network-delay": true }), { "match-network-delay": true });
});

test("the 1P match-rule controls keep their preference ids", () => {
  const stored = sanitizePreferences({
    controls: { "match-turn-order": "human-first", "match-stall-lock-pps": "2.5", "match-stall-lock-penalty": "forced-lock" },
    toggles: { "match-handicap-garbage": true, "match-stall-lock": true, "match-turn-match": true },
  }, normalizeBotParameters);
  assert.deepEqual(stored.controls, {
    "match-turn-order": "human-first", "match-stall-lock-pps": "2.5", "match-stall-lock-penalty": "forced-lock",
  });
  assert.deepEqual(stored.toggles, { "match-handicap-garbage": true, "match-stall-lock": true, "match-turn-match": true });
  const foreign = sanitizePreferences({ toggles: { "match-handicap-garbage": "28" } }, normalizeBotParameters);
  assert.equal("match-handicap-garbage" in foreign.toggles, false);
});
