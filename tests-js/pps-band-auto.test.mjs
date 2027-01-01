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

test("nothing changes above 10, with PPS OFF, or with another of the six settings on", () => {
  const unchanged = [
    [{ pps: 10.1 }], [{ pps: 20 }], [{ ppsEnabled: false }],
    ...[1, 3, 10].flatMap((pps) => [{ freshIncomingEnabled: true }, { lowPpsBoostEnabled: true }, { rgEnabled: true }, { rgCbEnabled: true }, { multithreadEnabled: true }, { perMoveBudgetEnabled: true }]
      .map((setting) => [{ pps, ...setting }])),
  ];
  for (const [input, options] of unchanged) {
    const played = band(input, options);
    assert.equal(played.band, "none", JSON.stringify(input));
    assert.deepEqual(played.parameters, side(input), JSON.stringify(input));
  }
});

// Sold Slear 1.7.1 (RG-CB) and 1.7.2 (PER-MOVE BUDGET as well): a turn match, and a match of two bots outside TTRM INPUT.
test("where the time of a move does not count the current champion plays exactly RG-CB and PER-MOVE BUDGET (EXPERIMENTAL) ON, whatever its PPS; Sold Slear 1.6 does not", () => {
  const untimed = { untimed: true };
  for (const input of [{}, { pps: 10 }, { pps: 20 }, { ppsEnabled: false }, { selectionLimit: 512 }, { selectionLimit: 2 }, { realSpawnEnabled: false }, { perMoveBudgetEnabled: true }]) {
    assert.deepEqual(band(input, untimed), { parameters: side({ ...input, rgCbEnabled: true, perMoveBudgetEnabled: true }), band: "rg-cb-untimed" }, JSON.stringify(input));
    const former = normalizeBotParameters("cc2-s2-champion-pps-band-auto", (({ realSpawnEnabled: _spawn, ...rest }) => ({ ppsEnabled: true, pps: 1, ...rest }))(input));
    assert.deepEqual(ppsBandAutoParameters("cc2-s2-champion-pps-band-auto", former, untimed), { parameters: former, band: "none" });
  }
  // What PER-MOVE BUDGET does not admit leaves RG-CB alone.
  for (const input of [{ thinkTimeEnabled: true }, { thinkTimeEnabled: true, selectionEnabled: false }, { selectionLimit: 1 }]) {
    assert.deepEqual(band(input, untimed), { parameters: side({ ...input, rgCbEnabled: true }), band: "rg-cb-untimed" }, JSON.stringify(input));
  }
  for (const setting of ["freshIncomingEnabled", "lowPpsBoostEnabled", "rgEnabled", "rgCbEnabled", "multithreadEnabled"]) {
    assert.deepEqual(band({ [setting]: true }, untimed), { parameters: side({ [setting]: true }), band: "none" }, setting);
  }
  assert.equal(band({ ppsBandAutoEnabled: false }, untimed).band, null);
  assert.equal(ppsBandAutoParameters(TYPE, fairComparisonBotParameters(TYPE, {}), untimed).band, null);
});
