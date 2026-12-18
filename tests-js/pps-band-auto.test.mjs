// PPS BAND AUTO: the setting, the band each PPS LIMIT
// falls in, and that a band plays exactly the parameters of the product setting it stands for.
import assert from "node:assert/strict";
import test from "node:test";
import { botParameterCapability, defaultBotParameters, fairComparisonBotParameters, normalizeBotParameters } from "../src-js/bot-parameters.mjs";
import { PRODUCT_PPS_BAND_AUTO, ppsBandAutoParameters } from "../src-js/gui-input-match.mjs";

const TYPE = "cc2-s2-champion";
const side = (input = {}) => normalizeBotParameters(TYPE, { ppsEnabled: true, pps: 1, ...input });
const band = (input = {}, options) => ppsBandAutoParameters(TYPE, side({ ppsBandAutoEnabled: true, ...input }), options);

test("PPS BAND AUTO is a default-off setting of the current champion alone", () => {
  assert.equal(Object.hasOwn(defaultBotParameters(TYPE), "ppsBandAutoEnabled"), false);
  assert.equal(Object.hasOwn(normalizeBotParameters(TYPE, { ppsBandAutoEnabled: false }), "ppsBandAutoEnabled"), false);
  assert.equal(normalizeBotParameters(TYPE, { ppsBandAutoEnabled: true }).ppsBandAutoEnabled, true);
  assert.equal(Object.hasOwn(fairComparisonBotParameters(TYPE, { ppsBandAutoEnabled: true }), "ppsBandAutoEnabled"), false);
  assert.ok(botParameterCapability(TYPE).parameters.some((p) => p.key === "ppsBandAutoEnabled" && p.group === "input"));
  for (const other of ["cc2-raw", "cc2-chouhy", "cc2-s2-champion-spsa-v10"]) {
    assert.throws(() => normalizeBotParameters(other, { ppsBandAutoEnabled: true }), /unsupported .* parameter ppsBandAutoEnabled/);
  }
});

test("off, the parameters pass through untouched", () => {
  const off = side({ pps: 3 });
  assert.deepEqual(ppsBandAutoParameters(TYPE, off), { parameters: off, band: null });
});

test("PPS LIMIT 1 or below plays exactly RG-CB (EXPERIMENTAL) and FRESH INCOMING ON", () => {
  assert.deepEqual(PRODUCT_PPS_BAND_AUTO, { freshIncomingMaxPps: 1, rgCbMaxPps: 10 });
  for (const pps of [0.1, 0.5, 1]) {
    for (const extra of [{}, { selectionLimit: 512 }, { selectionLimit: 8192 }, { selectionEnabled: false, thinkTimeEnabled: true }]) {
      const played = band({ pps, ...extra });
      assert.equal(played.band, "rg-cb-fresh");
      assert.deepEqual(played.parameters, side({ pps, ...extra, rgCbEnabled: true, freshIncomingEnabled: true }));
      assert.equal(Object.hasOwn(played.parameters, "ppsBandAutoEnabled"), false);
      assert.equal(Object.hasOwn(played.parameters, "lowPpsBoostEnabled"), false);
      assert.equal(Object.hasOwn(played.parameters, "rgEnabled"), false);
    }
  }
});

test("PPS LIMIT above 1 up to 10 plays exactly RG-CB (EXPERIMENTAL) ON", () => {
  for (const pps of [1.1, 3, 5, 10]) {
    for (const extra of [{}, { selectionLimit: 512 }, { selectionLimit: 8192 }, { selectionEnabled: false, thinkTimeEnabled: true }]) {
      const played = band({ pps, ...extra });
      assert.equal(played.band, "rg-cb");
      assert.deepEqual(played.parameters, side({ pps, ...extra, rgCbEnabled: true }));
      assert.equal(Object.hasOwn(played.parameters, "ppsBandAutoEnabled"), false);
      assert.equal(Object.hasOwn(played.parameters, "freshIncomingEnabled"), false);
      assert.equal(Object.hasOwn(played.parameters, "lowPpsBoostEnabled"), false);
    }
  }
});

test("nothing changes above 10, with PPS OFF, in a turn match, or with another of the five settings on", () => {
  const unchanged = [
    [{ pps: 10.1 }], [{ pps: 20 }], [{ ppsEnabled: false }], [{ pps: 1 }, { turnMatch: true }], [{ pps: 10 }, { turnMatch: true }],
    ...[1, 3, 10].flatMap((pps) => [{ freshIncomingEnabled: true }, { lowPpsBoostEnabled: true }, { rgEnabled: true }, { rgCbEnabled: true }, { multithreadEnabled: true }]
      .map((setting) => [{ pps, ...setting }])),
  ];
  for (const [input, options] of unchanged) {
    const played = band(input, options), expected = { ...side({ ppsBandAutoEnabled: true, ...input }) };
    delete expected.ppsBandAutoEnabled;
    assert.equal(played.band, "none", JSON.stringify(input));
    assert.deepEqual(played.parameters, expected, JSON.stringify(input));
  }
});
