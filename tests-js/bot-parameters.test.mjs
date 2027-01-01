import assert from "node:assert/strict";
import test from "node:test";

import {
  botParameterCapability,
  defaultBotParameters,
  fairComparisonBotParameters,
  normalizeBotParameters,
} from "../src-js/bot-parameters.mjs";

test("bot parameters have independent defaults and normalize supported values", () => {
  const defaults = { ppsEnabled: true, pps: 1, selectionEnabled: true, selectionLimit: 512, thinkTimeEnabled: false, thinkMs: 250, queueDepth: 14 };
  for (const type of ["cc2-raw", "cc2-chouhy", "cc2-s2-f14"]) {
    assert.deepEqual(defaultBotParameters(type), defaults);
  }
  assert.deepEqual(normalizeBotParameters("cc2-raw", { ppsEnabled: false, pps: 2.5, selectionEnabled: false, thinkTimeEnabled: true, thinkMs: 800, queueDepth: 7 }), {
    ppsEnabled: false,
    pps: 2.5,
    selectionEnabled: false,
    selectionLimit: 512,
    thinkTimeEnabled: true,
    thinkMs: 800,
    queueDepth: 7,
  });
  assert.deepEqual(normalizeBotParameters("s2-simple", { allowHold: false }), { pps: 1, allowHold: false });
});

test("the champion exposes no engine selector and keeps its budget defaults", () => {
  // PPS BAND AUTO (since Sold Slear 1.6) and REAL SPAWN (since 1.7) are on by default and always present; a set saved without
  // them reads as ON.
  const defaults = { ppsEnabled: true, pps: 1, selectionEnabled: true, selectionLimit: 2048, thinkTimeEnabled: false, thinkMs: 250, queueDepth: 14, ppsBandAutoEnabled: true, realSpawnEnabled: true };
  const legacySavedSet = { ppsEnabled: false, pps: 2, selectionEnabled: true, selectionLimit: 640,
    thinkTimeEnabled: false, thinkMs: 250, queueDepth: 12 };

  const roundTrips = [
    ["defaults", defaultBotParameters("cc2-s2-champion"), defaults],
    ["empty input", normalizeBotParameters("cc2-s2-champion", {}), defaults],
    ["legacy saved set", normalizeBotParameters("cc2-s2-champion", legacySavedSet), { ...legacySavedSet, ppsBandAutoEnabled: true, realSpawnEnabled: true }],
    ["Sold Slear 1.6 defaults", defaultBotParameters("cc2-s2-champion-pps-band-auto"), { ...defaults, realSpawnEnabled: undefined }],
    ["Sold Slear 1.5 defaults", defaultBotParameters("cc2-s2-champion-clear-speculation"), { ...defaults, ppsBandAutoEnabled: undefined, realSpawnEnabled: undefined }],
  ];
  for (const [label, actual, wanted] of roundTrips) {
    const expected = JSON.parse(JSON.stringify(wanted));
    assert.deepEqual(actual, expected, label);
    assert.equal(JSON.stringify(actual), JSON.stringify(expected), `${label} serialization`);
  }
  assert.equal(botParameterCapability("cc2-s2-champion").parameters.some((parameter) => parameter.key === "engineProfile"), false);
});

test("a human player declares no server-side parameters at all", () => {
  // Handling and key bindings only change how the browser turns key presses
  // into movement, and a player's rate is what they actually play at, so there
  // is nothing here for the match API to validate or to fix in advance.
  assert.deepEqual(defaultBotParameters("human"), {});
  assert.deepEqual(normalizeBotParameters("human", {}), {});
  assert.deepEqual(botParameterCapability("human").parameters, []);
  assert.throws(() => normalizeBotParameters("human", { pps: 2 }), /unsupported human parameter pps/);
});

test("bot parameters reject invalid and unknown input", () => {
  assert.throws(() => normalizeBotParameters("cc2-chouhy", { thinkMs: 9 }), /thinkMs/);
  assert.throws(() => normalizeBotParameters("cc2-chouhy", { selectionLimit: 0 }), /selectionLimit/);
  assert.throws(() => normalizeBotParameters("cc2-chouhy", { selectionEnabled: false, thinkTimeEnabled: false }), /cannot both be disabled/);
  assert.throws(() => normalizeBotParameters("cc2-raw", { queueDepth: 29 }), /queueDepth/);
  // Bots the GUI no longer offers have no parameter definition either.
  for (const type of ["cc2-s2", "cc2-s2-gen017", "cc2-s2-native", "cc2-s2-integrated", "cc2-s2-f14-native-a"]) {
    assert.throws(() => normalizeBotParameters(type, {}), /unsupported bot type/);
  }
  assert.throws(() => normalizeBotParameters("s2-simple", { allowHold: "yes" }), /boolean/);
  assert.throws(() => normalizeBotParameters("cc2-raw", { pps: 20.1 }), /pps/);
  assert.throws(() => normalizeBotParameters("cc2-chouhy", { strength: 10 }), /unsupported/);
});

test("CC2 PPS pacing can be disabled independently of either search limit", () => {
  assert.equal(normalizeBotParameters("cc2-raw", {
    ppsEnabled: false,
    selectionEnabled: true,
    thinkTimeEnabled: false,
  }).ppsEnabled, false);
  assert.equal(normalizeBotParameters("cc2-raw", {
    ppsEnabled: false,
    selectionEnabled: false,
    thinkTimeEnabled: true,
  }).ppsEnabled, false);
});

test("FAIR applies a temporary deterministic CC2 preset", () => {
  assert.deepEqual(fairComparisonBotParameters("cc2-raw", {
    ppsEnabled: true,
    pps: 7,
    selectionEnabled: false,
    selectionLimit: 999,
    thinkTimeEnabled: false,
    thinkMs: 900,
  }), {
    ppsEnabled: false,
    pps: 7,
    selectionEnabled: true,
    selectionLimit: 512,
    thinkTimeEnabled: false,
    thinkMs: 900,
    queueDepth: 14,
  });
  assert.deepEqual(fairComparisonBotParameters("s2-simple", { pps: 2, allowHold: false }), {
    pps: 2,
    allowHold: false,
  });
});

test("capabilities are safe to serialize for the GUI", () => {
  const capability = botParameterCapability("cc2-raw");
  capability.parameters[0].label = "changed";
  assert.equal(botParameterCapability("cc2-raw").parameters[0].label, "PPS");
});

// Names describe each bot's design; only the parenthesis marks the current
// champion. Every introduction gives origin, tuning/intent and character.
test("GUI bots have design names and a three-part introduction", () => {
  const bots = ["cc2-raw", "cc2-chouhy", "cc2-s2-f14", "cc2-s2-champion-legacy", "cc2-s2-champion-profile-b", "cc2-s2-champion-previous", "cc2-s2-champion-spsa-v1", "cc2-s2-champion-spsa-v2", "cc2-s2-champion-ren-gain", "cc2-s2-champion-backup", "cc2-s2-champion-tree-reuse", "cc2-s2-champion-spsa-v7", "cc2-s2-champion-spsa-v10", "cc2-s2-champion-spsa-v11", "cc2-s2-champion-clear-speculation", "cc2-s2-champion-pps-band-auto", "cc2-s2-champion"];
  for (const id of bots) {
    const { label, description } = botParameterCapability(id);
    assert.doesNotMatch(label, /development champion/);
    const lines = description.split("\n");
    assert.deepEqual(lines.map((line) => line.split("：")[0]), ["由来", "調整・意図", "特徴"], id);
    // No replacement characters or UTF-8-read-as-Shift_JIS mojibake.
    assert.doesNotMatch(description, /�|[縀-繯][｡-ﾟ]/u, id);
  }
  assert.equal(bots.filter((id) => /\(current champion\)/.test(botParameterCapability(id).label)).length, 1);
  assert.match(botParameterCapability("cc2-s2-champion").label, /\(current champion\)/);
  assert.match(botParameterCapability("cc2-s2-champion").description, /Sold Slear 1\.6 を土台/);
  assert.match(botParameterCapability("cc2-s2-champion").description, /REAL SPAWN/);
  // What the records cover is said with them: REAL SPAWN in virtual time, 1 PPS direct; RG-CB in fixed-selection play; the rest not measured.
  assert.match(botParameterCapability("cc2-s2-champion").description, /時間を仮想的に進める.*1 PPS.*3 PPS は参考.*探索数を固定した自己対戦では.*374 勝 296 敗.*742 勝 640 敗.*長い対局だけでは差があるとは言えません.*326 勝 282 敗.*ターン制の対局、最高速、10 PPS での強さは比べていません/);
  assert.match(botParameterCapability("cc2-s2-champion-pps-band-auto").description, /Sold Slear 1\.5 を土台/);
  assert.match(botParameterCapability("cc2-s2-champion-pps-band-auto").description, /TTRM INPUT/);
  assert.match(botParameterCapability("cc2-s2-champion-pps-band-auto").description, /PPS BAND AUTO/);
  assert.match(botParameterCapability("cc2-s2-champion-clear-speculation").description, /Sold Slear 1\.4/);
  assert.match(botParameterCapability("cc2-s2-champion-spsa-v11").description, /SPSA v11/);
  assert.match(botParameterCapability("cc2-s2-champion-spsa-v10").description, /SPSA v10/);
  assert.match(botParameterCapability("cc2-s2-champion-spsa-v7").description, /SPSA v7/);
  assert.match(botParameterCapability("cc2-s2-champion-tree-reuse").description, /kappa=0\.1164/);
  assert.match(botParameterCapability("cc2-s2-champion").description, /release-qualified/);
  assert.match(botParameterCapability("cc2-s2-champion-previous").description, /κ=0\.25/);
});
