// PPS BAND AUTO: the setting, the band each PPS LIMIT
// falls in, and that a band plays exactly the parameters of the product setting it stands for.
import assert from "node:assert/strict";
import test from "node:test";
import { botParameterCapability, defaultBotParameters, fairComparisonBotParameters, normalizeBotParameters } from "../src-js/bot-parameters.mjs";
import { PRODUCT_PPS_BAND_AUTO, lowPpsBoostedParameters, ppsBandAutoParameters } from "../src-js/gui-input-match.mjs";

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

test("PPS LIMIT 1 or below plays exactly FRESH INCOMING ON", () => {
  assert.deepEqual(PRODUCT_PPS_BAND_AUTO, { freshMaxPps: 1, boostMaxPps: 3 });
  for (const pps of [0.1, 0.5, 1]) {
    for (const extra of [{}, { selectionLimit: 512 }, { selectionLimit: 8192 }, { selectionEnabled: false, thinkTimeEnabled: true }]) {
      const played = band({ pps, ...extra });
      assert.equal(played.band, "fresh");
      assert.deepEqual(played.parameters, side({ pps, ...extra, freshIncomingEnabled: true }));
      assert.equal(Object.hasOwn(played.parameters, "ppsBandAutoEnabled"), false);
    }
  }
});

test("PPS LIMIT above 1 up to 3 plays exactly LOW PPS BOOST ON", () => {
  for (const pps of [1.1, 2, 3]) {
    for (const extra of [{}, { selectionLimit: 512 }]) {
      const played = band({ pps, ...extra });
      assert.equal(played.band, "boost");
      assert.deepEqual(played.parameters, lowPpsBoostedParameters(side({ pps, ...extra, lowPpsBoostEnabled: true })));
      assert.equal(played.parameters.selectionLimit, 4096);
      assert.equal(Object.hasOwn(played.parameters, "ppsBandAutoEnabled"), false);
      assert.equal(Object.hasOwn(played.parameters, "lowPpsBoostEnabled"), false);
    }
  }
});

test("nothing changes above 3, with PPS OFF, in a turn match, or with another of the four settings on", () => {
  const unchanged = [
    [{ pps: 3.1 }], [{ pps: 20 }], [{ ppsEnabled: false }], [{ pps: 1 }, { turnMatch: true }], [{ pps: 3 }, { turnMatch: true }],
    [{ pps: 3, selectionLimit: 4096 }], [{ pps: 2, selectionLimit: 8192 }], [{ pps: 3, selectionEnabled: false, thinkTimeEnabled: true }],
    ...[1, 3].flatMap((pps) => [{ freshIncomingEnabled: true }, { lowPpsBoostEnabled: true }, { rgEnabled: true }, { multithreadEnabled: true }]
      .map((setting) => [{ pps, ...setting }])),
  ];
  for (const [input, options] of unchanged) {
    const played = band(input, options), expected = { ...side({ ppsBandAutoEnabled: true, ...input }) };
    delete expected.ppsBandAutoEnabled;
    assert.equal(played.band, "none", JSON.stringify(input));
    assert.deepEqual(played.parameters, expected, JSON.stringify(input));
  }
});
