// ⇄ ラウンド / マッチ of the detail metrics in the match screen: the figures of a match are those of its rounds' sums.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import { DETAIL_METRICS, MATCH_DETAIL_METRICS } from "../cc2-gui/field-render.mjs";
import { createRoundRecord } from "../cc2-gui/match-report.mjs";
import { calculatePlayerMetrics, playerStats, sumPlayerStats } from "../cc2-gui/player-metrics.mjs";
import { sanitizePreferences } from "../cc2-gui/preferences.mjs";
import attackFixture from "../fixtures/input-execution/two-attacks.json" with { type: "json" };
import { normalizeBotParameters } from "../src-js/bot-parameters.mjs";
import { createInputExecutionRound } from "../src-js/input-execution-round.mjs";
import { buildExecutedInputTtrm } from "../src-js/replay/bot-match-ttrm-export.mjs";

const source = readFileSync(new URL("../cc2-gui/app.mjs", import.meta.url), "utf8");
const markup = readFileSync(new URL("../cc2-gui/index.html", import.meta.url), "utf8");
const SIDES = ["left", "right"];
const plain = (value) => JSON.parse(JSON.stringify(value));

/* The shipped functions that draw the detail grids, with what each grid was given kept in `shown`. */
function page({ match = true, records = [], view = null, roundOpen = view !== null, failed = false } = {}) {
  const nodes = new Map();
  const elements = new Proxy({}, { get: (_, id) => {
    if (!nodes.has(id)) nodes.set(id, { id, textContent: "", attributes: {}, setAttribute(name, value) { this.attributes[name] = value; } });
    return nodes.get(id);
  } });
  elements["match-metrics-match"].checked = match;
  const app = vm.createContext({ elements, BOT_SIDES: SIDES, shown: {}, saved: 0, lastMatchView: view, calculatePlayerMetrics, playerStats, sumPlayerStats,
    EMPTY_MATCH_METRICS: calculatePlayerMetrics({ pieces: 0, attack: 0, garbageCleared: 0, elapsedFrames: 0 }), NO_MATCH_COUNTS: { attack: 0, cancelled: 0, sent: 0, received: 0 }, MATCH_DETAIL_METRICS, RATE_LEFT_WITH_PIECES: "left", RATE_RIGHT: "right",
    matchSeries: { roundRecords: records, roundOpen, failed }, savePreferences() { app.saved += 1; }, renderFieldRateStats(node, metrics) { app.shown[node.id] = metrics; },
    renderDetailMetrics(node, metrics) { app.shown[node.id] = metrics; } });
  for (const name of ["renderMatchMetrics", "renderMatchDetails", "matchSideStats", "matchRoundStats", "selectMatchDetailScope", "renderMatchDetailScope", "setNodeText"]) {
    vm.runInContext(source.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, "m"))[0], app, { filename: name });
  }
  return app;
}
const draw = (app, side = "left") => {
  app.renderMatchDetailScope();
  return { metrics: plain(app.shown[`match-${side}-metrics`]), note: app.elements[`match-${side}-metrics-rounds`].textContent };
};
/* A view as the hosts make it. `counts` is [pieces, attack, garbage cleared] by side, or null for a side without counts. */
function view(frames, counts) {
  return { turnNumber: 1, clock: { logicalFrame: frames }, outcome: { winnerBotId: "left", reason: "top-out" }, bots: SIDES.map((id) => {
    if (counts[id] === null) return { id, type: "cc2-raw", metrics: null };
    const [turns, attack, garbageCleared] = counts[id];
    return { id, type: "cc2-raw", stats: { turns, attack, garbageCleared, garbageCancelled: 0, garbageSent: attack, garbageReceived: 0 },
      metrics: calculatePlayerMetrics({ pieces: turns, attack, garbageCleared, elapsedFrames: frames }) };
  }) };
}
const record = (roundView) => createRoundRecord(roundView, { config: {}, seed: 1, definitions: {} });

/* A real INPUT round: both sides play the fixture's two attacks, and the left one tops out after `wait` more frames. */
function playedRound(rightDelay, wait) {
  const round = createInputExecutionRound({ seed: attackFixture.seed });
  while (round.status === "active" && round.frame < 600) {
    const frame = round.frame, inputs = {};
    for (const [id, delay] of [["left", 0], ["right", rightDelay]]) {
      const key = attackFixture.inputs[frame - delay] ?? (id === "left" && frame >= attackFixture.inputs.length + rightDelay + wait ? "hardDrop" : null);
      inputs[id] = key === null ? [] : ["keydown", "keyup"].map((type) => ({ frame, type, data: { key, subframe: 0 } }));
    }
    round.tick(inputs);
  }
  assert.equal(round.status, "complete");
  return round;
}

test("PPS, APM and VS of a match agree with the leaderboard of its .ttrm", () => {
  const rounds = [playedRound(0, 0), playedRound(2, 130)];
  const views = rounds.map((round) => {
    assert.ok(round.frame >= 60, "the .ttrm counts VS over at least one second");
    return view(round.frame, Object.fromEntries(round.refereeView().players.map(({ id, stats }) => [id, [stats.pieces, stats.garbage.attack, stats.garbage.cleared]])));
  });
  assert.notEqual(rounds[0].frame, rounds[1].frame);
  const ttrm = vm.createContext({ structuredClone, INPUT_EXECUTION_PROFILE: "profile" });
  vm.runInContext(source.match(/^function aggregateInputTtrm\([\s\S]*?^}/m)[0], ttrm);
  const { leaderboard } = ttrm.aggregateInputTtrm(rounds.map(buildExecutedInputTtrm)).replay;
  const app = page({ records: [record(views[0])], view: views[1] });
  for (const { id, stats } of leaderboard) {
    const { metrics } = draw(app, id);
    for (const [key, name] of [["pps", "pps"], ["apm", "apm"], ["vs", "vsscore"]]) {
      assert.ok(stats[name] > 0, `${id} ${name}`);
      assert.ok(Math.abs(metrics[key] - stats[name]) <= 1e-9 * stats[name], `${id} ${key}: ${metrics[key]} and ${stats[name]}`);
    }
  }
});

test("the other figures of a match are computed from the sums, not averaged", () => {
  const rounds = [view(3600, { left: [60, 30, 4], right: [61, 20, 0] }), view(1200, { left: [18, 4, 9], right: [20, 16, 1] })];
  const { metrics } = draw(page({ records: rounds.map(record) }));
  assert.deepEqual(metrics, plain({ ...calculatePlayerMetrics({ pieces: 78, attack: 34, garbageCleared: 13, elapsedFrames: 4800 }), attack: 34, cancelled: 0, sent: 34, received: 0 }));
  for (const key of ["cheeseIndex", "weightedApp", "garbageEfficiency", "area", "vsApm", "opener", "plonk", "stride", "infDs", "estTr"]) {
    const [first, second] = rounds.map(({ bots }) => bots[0].metrics[key]);
    for (const weight of [1 / 2, 3600 / 4800, 60 / 78]) assert.ok(Math.abs(metrics[key] - (first * weight + second * (1 - weight))) > 1e-6, key);
  }
});

test("the first round reads the same either way, and a round counts once from its start to its end", () => {
  const first = view(900, { left: [14, 6, 2], right: [15, 3, 0] });
  for (const side of SIDES) assert.deepEqual(draw(page({ view: first }), side).metrics, draw(page({ view: first, match: false }), side).metrics);
  assert.deepEqual([draw(page({ view: first })).note, draw(page({ view: first, match: false })).note], ["1ラウンド計", ""]);
  // Its record is in, and its last view is still on the boards.
  const ended = draw(page({ records: [record(first)], view: first, roundOpen: false }));
  assert.deepEqual(ended, draw(page({ view: first })));
  assert.equal(draw(page({ records: [record(first)], view: view(60, { left: [1, 0, 0], right: [1, 0, 0] }) })).note, "2ラウンド計");
  // A round that failed is not scored, and is no part of the match.
  assert.deepEqual(draw(page({ records: [record(first)], view: view(60, { left: [1, 0, 0], right: [1, 0, 0] }), failed: true })), ended);
  // A side without counts leaves that round out of its own sum alone.
  const half = page({ records: [record(first)], view: view(60, { left: null, right: [1, 0, 0] }) });
  assert.deepEqual([draw(half, "left"), draw(half, "right").note], [ended, "2ラウンド計"]);
  const none = page();
  none.matchSeries = null;
  assert.deepEqual([draw(none).note, draw(none).metrics.pps], ["0ラウンド計", 0]);

  // The page says which round is open: from its first view until its record is in.
  const body = (name) => source.match(new RegExp(`^async function ${name}\\([\\s\\S]*?^}`, "m"))[0];
  assert.match(body("openSeriesGame"), /matchSeries\.roundOpen = true;\n  renderMatch\(body\);/);
  assert.match(body("finishSeriesGame"), /roundRecords\[matchSeries\.rounds\.length\] = record;\n    matchSeries\.roundOpen = false;/);
});

test("only the detail grid follows the switch; the figures beside the boards stay those of the round", () => {
  const now = view(600, { left: [10, 4, 1], right: [10, 2, 0] });
  const app = page({ records: [record(view(3600, { left: [60, 30, 4], right: [61, 20, 0] }))], view: now });
  app.renderMatchMetrics("left", now.bots[0].metrics, 10);
  assert.equal(app.shown["match-left-rate-left"].pps, 1);
  assert.equal(app.shown["match-left-metrics"].pps, 1);
  assert.equal(app.shown["match-left-rate-right"].vs, now.bots[0].metrics.vs);
  assert.notEqual(app.shown["match-left-metrics"].vs, now.bots[0].metrics.vs);
});

test("the grid has the counts of the round or their sums, and none for a side without them", () => {
  const counts = ({ metrics: { attack, cancelled, sent, received } }) => [attack, cancelled, sent, received];
  const before = view(3600, { left: [60, 30, 4], right: [61, 20, 0] }), now = view(600, { left: [10, 4, 1], right: null });
  Object.assign(before.bots[0].stats, { garbageCancelled: 5, garbageSent: 25, garbageReceived: 7 });
  Object.assign(now.bots[0].stats, { garbageCancelled: 1, garbageSent: 3, garbageReceived: 2 });
  assert.deepEqual(counts(draw(page({ match: false, records: [record(before)], view: now }))), [4, 1, 3, 2]);
  assert.deepEqual(counts(draw(page({ records: [record(before)], view: now }))), [34, 6, 28, 9]);
  assert.deepEqual(counts(draw(page({ match: false, view: now }), "right")), [undefined, undefined, undefined, undefined]);
  for (const match of [true, false]) assert.deepEqual(counts(draw(page({ match }))), [0, 0, 0, 0]);
  assert.deepEqual(MATCH_DETAIL_METRICS.slice(DETAIL_METRICS.length).map(([label, key]) => [label, key]), [["ATK", "attack"], ["CNL", "cancelled"], ["SENT", "sent"], ["RECV", "received"]]);
});

test("⇄ ラウンド / マッチ is one switch in the summary, starts on ラウンド and is remembered", () => {
  const panel = markup.slice(markup.indexOf('id="match-metrics-panel"'), markup.indexOf('id="match-bot-note"'));
  const summary = panel.slice(panel.indexOf("<summary"), panel.indexOf("</summary>"));
  // A button: a click on it does not fold the panel, and unlike a field it gives the 1P keys back to the game.
  assert.match(summary, /id="match-metrics-figures-button"[^>]*>詳細指標<[\s\S]*id="match-metrics-graph-button"[^>]*>グラフ<[\s\S]*<button id="match-metrics-range-button" type="button">⇄ ラウンド<\/button>/);
  // On a folded panel the two names stay, and a click on one opens it; the range does not.
  assert.match(readFileSync(new URL("../cc2-gui/styles.css", import.meta.url), "utf8"), /\.metrics-panel:not\(\[open\]\) \.metrics-range \{ display: none; \}/);
  assert.match(source, /elements\["match-metrics-panel"\]\.open = true;\n    renderMatchDetailForm\(\);/);
  assert.match(panel, /<input id="match-metrics-match" type="checkbox" hidden>/);
  assert.match(source, /elements\["match-metrics-range-button"\]\.addEventListener\("click", \(\) => selectMatchDetailScope\(!elements\["match-metrics-match"\]\.checked\)\);/);
  const app = page({ match: false, view: view(900, { left: [14, 6, 2], right: [15, 3, 0] }) });
  const button = app.elements["match-metrics-range-button"];
  for (const [match, name] of [[true, "マッチ"], [false, "ラウンド"]]) {
    app.selectMatchDetailScope(match);
    assert.deepEqual([app.elements["match-metrics-match"].checked, button.textContent, button.attributes["aria-label"]], [match, `⇄ ${name}`, `集計範囲: ${name}`]);
    assert.equal(app.elements["match-metrics-rounds"].textContent, match ? "1ラウンド計" : "");
  }
  assert.equal(app.saved, 2);
  for (const match of [true, false]) assert.deepEqual(sanitizePreferences({ toggles: { "match-metrics-match": match } }, normalizeBotParameters).toggles, { "match-metrics-match": match });
  assert.deepEqual(sanitizePreferences({}, normalizeBotParameters).toggles, {});
});
