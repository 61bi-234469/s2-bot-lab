// PPS BAND AUTO: the setting, the band each PPS LIMIT
// falls in, and that a band plays exactly the parameters of the product setting it stands for.
import assert from "node:assert/strict";
import test from "node:test";
import { botParameterCapability, defaultBotParameters, fairComparisonBotParameters, normalizeBotParameters } from "../src-js/bot-parameters.mjs";
import { PRODUCT_PPS_BAND_AUTO, ppsBandAutoParameters } from "../src-js/gui-input-match.mjs";

const TYPE = "cc2-s2-champion";
const side = (input = {}) => normalizeBotParameters(TYPE, { ppsEnabled: true, pps: 1, ...input });
const band = (input = {}, options) => ppsBandAutoParameters(TYPE, side(input), options);

// Sold Slear 1.6 is Sold Slear 1.5 with this setting on by default.
test("PPS BAND AUTO is a default-on setting of the current champion and Sold Slear 1.6 alone, always present in its parameters", () => {
  assert.equal(defaultBotParameters(TYPE).ppsBandAutoEnabled, true);
  assert.equal(normalizeBotParameters(TYPE, {}).ppsBandAutoEnabled, true);
  assert.equal(normalizeBotParameters(TYPE, { ppsBandAutoEnabled: true }).ppsBandAutoEnabled, true);
  assert.equal(normalizeBotParameters(TYPE, { ppsBandAutoEnabled: false }).ppsBandAutoEnabled, false);
  assert.equal(fairComparisonBotParameters(TYPE, {}).ppsBandAutoEnabled, false);
  assert.ok(botParameterCapability(TYPE).parameters.some((p) => p.key === "ppsBandAutoEnabled" && p.group === "auto" && p.defaultValue === true && p.omitDefault !== true));
  for (const other of ["cc2-raw", "cc2-chouhy", "cc2-s2-champion-spsa-v10", "cc2-s2-champion-spsa-v11", "cc2-s2-champion-clear-speculation"]) {
    assert.throws(() => normalizeBotParameters(other, { ppsBandAutoEnabled: true }), /unsupported .* parameter ppsBandAutoEnabled/);
  }
});

test("off, the parameters pass through untouched", () => {
  const off = side({ pps: 3, ppsBandAutoEnabled: false });
  assert.deepEqual(ppsBandAutoParameters(TYPE, off), { parameters: off, band: null });
});

test("PPS LIMIT 1 or below plays exactly RG-CB (EXPERIMENTAL) and FRESH INCOMING ON", () => {
  assert.deepEqual(PRODUCT_PPS_BAND_AUTO, { freshIncomingMaxPps: 1, rgCbMaxPps: 10 });
  for (const pps of [0.1, 0.5, 1]) {
    for (const extra of [{}, { selectionLimit: 512 }, { selectionLimit: 8192 }, { selectionEnabled: false, thinkTimeEnabled: true }]) {
      const played = band({ pps, ...extra });
      assert.equal(played.band, "rg-cb-fresh");
      assert.deepEqual(played.parameters, side({ pps, ...extra, rgCbEnabled: true, freshIncomingEnabled: true }));
      // Applying the band again changes nothing: its own RG-CB turns it off.
      assert.deepEqual(ppsBandAutoParameters(TYPE, played.parameters), { parameters: played.parameters, band: "none" });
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
      assert.deepEqual(ppsBandAutoParameters(TYPE, played.parameters), { parameters: played.parameters, band: "none" });
      assert.equal(Object.hasOwn(played.parameters, "freshIncomingEnabled"), false);
      assert.equal(Object.hasOwn(played.parameters, "lowPpsBoostEnabled"), false);
    }
  }
});

test("nothing changes above 10, with PPS OFF, in a turn match, or with another of the six settings on", () => {
  const unchanged = [
    [{ pps: 10.1 }], [{ pps: 20 }], [{ ppsEnabled: false }], [{ pps: 1 }, { turnMatch: true }], [{ pps: 10 }, { turnMatch: true }],
    ...[1, 3, 10].flatMap((pps) => [{ freshIncomingEnabled: true }, { lowPpsBoostEnabled: true }, { rgEnabled: true }, { rgCbEnabled: true }, { multithreadEnabled: true }, { perMoveBudgetEnabled: true }]
      .map((setting) => [{ pps, ...setting }])),
  ];
  for (const [input, options] of unchanged) {
    const played = band(input, options);
    assert.equal(played.band, "none", JSON.stringify(input));
    assert.deepEqual(played.parameters, side(input), JSON.stringify(input));
  }
});
