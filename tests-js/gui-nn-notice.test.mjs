// The notices of the network bot (cc2-gui/nn-notice.mjs): the line while it is chosen, the question a phone is asked before the
// download, and the share of its thinking that the time ended. And its NEXT setting, which is left out at its default, in the page.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import { downloadSize } from "../cc2-gui/nn-analysis.mjs";
import { NETWORK_ASSETS, downloadQuestion, isPhone, matchNotice, timeCutNotice } from "../cc2-gui/nn-notice.mjs";
import { sanitizePreferences } from "../cc2-gui/preferences.mjs";
import { BOT_PARAMETER_DEFINITIONS, EXPERIMENTAL_BOT_PARAMETER_DEFINITIONS, defaultBotParameters, normalizeBotParameters } from "../src-js/bot-parameters.mjs";

const source = readFileSync(new URL("../cc2-gui/app.mjs", import.meta.url), "utf8");
const markup = readFileSync(new URL("../cc2-gui/index.html", import.meta.url), "utf8");
const NETWORK = "nn-screen-o", ASSETS = { version: "0123456789ab", bytes: { WebGPU: 43_100_000, WASM: 39_900_000 } };
const shipped = (context, ...names) => {
  const app = vm.createContext(context);
  for (const name of names) vm.runInContext(source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, "m"))[0], app, { filename: name });
  return app;
};
const round = (left, right = null) => ({ sides: { left: { execution: left && { network: left } }, right: { execution: right && { network: right } } } });

test("the texts take the size from the build", () => {
  assert.equal(NETWORK_ASSETS, null, "a page without the network's files has none");
  assert.equal(matchNotice(ASSETS), "Nold Nlear：初回に約 40〜43 MB をダウンロードします。遅い端末では先読みが時間で打ち切られ、調べる局面が減ります（強さへの影響は未確認）");
  assert.equal(downloadQuestion(ASSETS), "約 40〜43 MB をダウンロードします。モバイルデータ通信では通信量にご注意ください。");
  const other = { bytes: { WebGPU: 91_000_000, WASM: 91_200_000 } };
  for (const text of [matchNotice(other), downloadQuestion(other)]) assert.ok(text.includes(downloadSize(other.bytes)) && text.includes("約 91 MB"));
});

test("a phone is known by what the browser says, else by its device name, else by a touch screen of its width", () => {
  const phone = (navigator, narrowTouch = false) => isPhone({ navigator, matchMedia: () => ({ matches: narrowTouch }) });
  assert.equal(phone({ userAgentData: { mobile: true }, userAgent: "" }), true);
  assert.equal(phone({ userAgentData: { mobile: false }, userAgent: "iPhone" }, true), false);
  assert.equal(phone({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" }), true);
  assert.equal(phone({ userAgent: "Mozilla/5.0 (Android 15; Mobile; rv:140.0)" }), true);
  assert.equal(phone({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }), false);
  assert.equal(phone({ userAgent: "unknown" }, true), true);
});

test("the share cut by time is that of all answered look-aheads of the match, said above a tenth", () => {
  const network = (timeCuts, moves, cancelled = 0) => ({ timeCuts, moves, cancelled });
  assert.equal(timeCutNotice([round(network(1, 10), null), round(network(30, 90), network(0, 0))]), "この端末では、先読みの 31% が時間で打ち切られました");
  // Those taken back are not among the answered ones.
  assert.equal(timeCutNotice([round(network(2, 10, 90))]), "この端末では、先読みの 20% が時間で打ち切られました");
  assert.equal(timeCutNotice([round(network(1, 10))]), "");
  for (const records of [[], [round(network(0, 0, 5))], [round(null)]]) assert.equal(timeCutNotice(records), "");
});

test("the line stands while either side is the network bot, and for no other", () => {
  const elements = { "left-bot": { value: "cc2-raw" }, "right-bot": { value: "cc2-s2-champion" }, "match-experiment-note": {} }, note = elements["match-experiment-note"];
  const app = shipped({ elements, BOT_SIDES: ["left", "right"], NETWORK_ASSETS: ASSETS, matchNotice, timeCutNotice, leftBotsNote: "", matchSeries: null,
    botCapabilities: new Map([...Object.keys(BOT_PARAMETER_DEFINITIONS).map((id) => [id, {}]), [NETWORK, { inputMatch: true }]]) }, "networkBotChosen", "renderExperimentNote", "matchSeriesWinner");
  const shown = () => { app.renderExperimentNote(); return note.hidden ? null : note.textContent; };
  for (const id of Object.keys(BOT_PARAMETER_DEFINITIONS)) { elements["left-bot"].value = id; assert.equal(shown(), null, id); }
  for (const side of ["left-bot", "right-bot"]) {
    const before = elements[side].value;
    elements[side].value = NETWORK;
    assert.equal(shown(), matchNotice(ASSETS));
    elements[side].value = before;
    assert.equal(shown(), null);
  }
  // After a match, and only once it is over.
  elements["right-bot"].value = NETWORK;
  app.matchSeries = { config: { firstTo: 2 }, leftWins: 1, rightWins: 1, roundRecords: [round(null, { timeCuts: 5, moves: 10 })] };
  assert.equal(shown(), matchNotice(ASSETS));
  app.matchSeries.rightWins = 2;
  assert.equal(shown(), `${matchNotice(ASSETS)}\nこの端末では、先読みの 50% が時間で打ち切られました`);
  // In sight without opening the settings, whose sheet held it before.
  assert.ok(markup.indexOf('id="match-experiment-note"') > markup.indexOf('id="match-run"'));
  assert.ok(markup.indexOf('id="match-experiment-note"') < markup.indexOf('class="match-fields"'));
  assert.match(source, /A new or dropped series has other rounds, or none\.\n  renderMatchDetailScope\(\);\n  renderExperimentNote\(\);/);
});

/* The page where a phone starts something of the network bot; `answer` is the button that closes the dialog. */
function phonePage({ phone = true, bot = NETWORK, answer = "cancel", skip = false } = {}) {
  const dialog = { shown: 0, returnValue: "", showModal() {
    this.shown += 1;
    queueMicrotask(() => { elements["nn-download-skip-choice"].checked = skip; this.returnValue = context.answer; this.close(); });
  }, addEventListener(_type, listener) { this.close = listener; } };
  const elements = { "nn-download-dialog": dialog, "nn-download-text": {}, "nn-download-skip-choice": {}, "nn-download-skip": { checked: false }, "left-bot": { value: "cc2-raw" },
    "right-bot": { value: bot }, "analysis-bot": { value: bot, selectedOptions: [{}] }, "candidate-title": {}, "suggestion-detail": {} };
  const context = { elements, BOT_SIDES: ["left", "right"], NETWORK_ASSETS: ASSETS, networkDownloadAgreed: false, downloadQuestion, isPhone: () => phone, answer, saved: 0, started: [],
    savePreferences() { context.saved += 1; }, botCapabilities: new Map([[NETWORK, { inputMatch: true, analysisOnly: true }]]), inputModeSelected: () => true, matchStartInFlight: null,
    performStartMatch: async (options) => { context.started.push(options); }, analysisOnlyBot: (id) => id === NETWORK, analysisStale: false, analyzing: true, analysisGeneration: 1,
    states: [], stopAutoplay() {}, emptyCandidateList() {}, renderAnalysisControls() {}, setStatus: (state) => context.states.push(state), setCandidateStatus: (text) => context.states.push(text),
    candidateCount: () => { throw new Error("searched"); } };
  return shipped(context, "networkBotChosen", "networkDownloadUnasked", "askNetworkDownload", "startMatch", "analyze");
}

test("a phone is asked before a match downloads the network; a no starts nothing, and a yes is asked for once", async () => {
  const app = phonePage(), dialog = app.elements["nn-download-dialog"];
  await app.startMatch({ seed: 1 });
  assert.deepEqual([dialog.shown, app.started.length, app.matchStartInFlight, app.saved], [1, 0, null, 0]);
  assert.equal(app.elements["nn-download-text"].textContent, downloadQuestion(ASSETS));
  app.answer = "download";
  await app.startMatch({ seed: 2 });
  await app.startMatch({ seed: 3 });
  assert.deepEqual([dialog.shown, app.started.map(({ seed }) => seed), app.elements["nn-download-skip"].checked], [2, [2, 3], false]);
  // Another device, another bot, and a page whose bot has no files are not asked.
  for (const other of [phonePage({ phone: false }), phonePage({ bot: "cc2-s2-champion" }), Object.assign(phonePage(), { NETWORK_ASSETS: null })]) {
    await other.startMatch({});
    assert.deepEqual([other.elements["nn-download-dialog"].shown, other.started.length], [0, 1]);
  }
});

test("次回から表示しない is kept with a yes, and not with a no", async () => {
  const app = phonePage({ skip: true });
  await app.startMatch({});
  assert.deepEqual([app.elements["nn-download-skip"].checked, app.saved], [false, 0]);
  app.answer = "download";
  await app.startMatch({});
  assert.deepEqual([app.elements["nn-download-skip"].checked, app.saved, app.started.length], [true, 1, 1]);
  app.networkDownloadAgreed = false;
  await app.startMatch({});
  assert.deepEqual([app.elements["nn-download-dialog"].shown, app.started.length], [2, 2], "the next page does not ask");
  assert.deepEqual(sanitizePreferences({ toggles: { "nn-download-skip": true } }, normalizeBotParameters).toggles, { "nn-download-skip": true });
  assert.match(markup, /<input id="nn-download-skip" type="checkbox" hidden>/);
  assert.match(markup, /<button value="cancel">やめる<\/button>\s*<button class="primary" value="download">ダウンロードして始める<\/button>/);
});

test("the first analysis question is asked about as well, and a no leaves the position unsearched", async () => {
  const app = phonePage();
  await app.analyze(1);
  assert.deepEqual([app.elements["nn-download-dialog"].shown, [...app.states], app.analyzing, app.analysisStale],
    [1, ["ダウンロードしていないため、解析していません", "idle"], false, true]);
  app.answer = "download";
  await assert.rejects(app.analyze(1), /searched/);
});

test("NEXT of the network bot opens at its default, is stored only when it is another value, and is named then", () => {
  const definition = EXPERIMENTAL_BOT_PARAMETER_DEFINITIONS[NETWORK], summary = {};
  const parameter = definition.parameters.find(({ key }) => key === "nextPieces");
  const node = (tag) => ({ tag, dataset: {}, children: [], append(...added) { this.children.push(...added); } });
  const rows = shipped({ document: { createElement: node }, ppsIsOverridden: () => false, botParameterDescription: () => node("small"), botParameterStateElement: () => node("small"),
    inputModeSelected: () => true }, "botParameterRow");
  const input = (values) => rows.botParameterRow(parameter, values).children[1].children[0].value;
  assert.deepEqual([input(defaultBotParameters(NETWORK)), input({ nextPieces: 5 })], [14, 5]);
  // What the untouched form sends is the default, which is left out again.
  assert.equal(Object.hasOwn(normalizeBotParameters(NETWORK, { ...defaultBotParameters(NETWORK), nextPieces: 14 }), "nextPieces"), false);

  const values = { ...defaultBotParameters(NETWORK) };
  const app = shipped({ elements: { "left-bot": { value: NETWORK }, "left-bot-settings-summary": summary }, lastMatchView: {}, botCapabilities: new Map([[NETWORK, definition]]), BOT_PARAMETER_DEFINITIONS,
    botParameters: { left: { [NETWORK]: values } }, inputModeSelected: () => true, fairComparisonEnabled: () => false, ppsIsOverridden: () => false }, "renderBotSettingsSummary", "settingShown", "hiddenSettingsOn");
  app.renderBotSettingsSummary("left");
  assert.equal(summary.textContent, "1.00 PPS · 2,000 VISITS · 500 ms");
  assert.doesNotMatch(summary.title, /NEXT/);
  values.nextPieces = 5;
  app.renderBotSettingsSummary("left");
  assert.equal(summary.textContent, "1.00 PPS · 2,000 VISITS · 500 ms · NEXT 5");
  assert.match(summary.title, / · NEXT 5 pieces$/);
});
