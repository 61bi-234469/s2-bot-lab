import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { HUMAN_ACTIONS, HUMAN_HANDLING_FIELDS, SDF_INFINITE, SDF_MAX, SDF_MIN, defaultHumanControls, describeHumanControls, formatKeyCode,
  sanitizeHumanControls } from "../cc2-gui/human-controls.mjs";
import { BOT_PARAMETER_DEFINITIONS, defaultBotParameters, fairComparisonBotParameters, normalizeBotParameters } from "../src-js/bot-parameters.mjs";
import { createChampionProfile } from "../src-js/champion-parameters.mjs";
import { ppsBandAutoParameters } from "../src-js/gui-input-match.mjs";
import { matchRgCbSides } from "../src-js/match-rg-cb.mjs";

const source = readFileSync(new URL("../cc2-gui/app.mjs", import.meta.url), "utf8");
const page = readFileSync(new URL("../cc2-gui/index.html", import.meta.url), "utf8");

// The shipped functions, run against a small stand-in page.
function run(context, ...names) {
  const app = vm.createContext(context);
  for (const name of names) {
    vm.runInContext(source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, "m"))[0], app, { filename: name });
  }
  return app;
}

const plain = (value) => JSON.parse(JSON.stringify(value));

test("the compact bot line shows active limits, opt-ins and fair overrides", () => {
  const bot = "cc2-s2-champion";
  const values = { ...defaultBotParameters(bot) };
  const summary = {};
  const app = run({
    elements: { "left-bot": { value: bot }, "left-bot-settings-summary": summary,
      "match-fair-comparison": { checked: false } },
    lastMatchView: {}, botCapabilities: new Map(), BOT_PARAMETER_DEFINITIONS, fairComparisonBotParameters,
    botParameters: { left: { [bot]: values } }, inputModeSelected: () => true,
  }, "renderBotSettingsSummary", "settingShown", "hiddenSettingsOn", "fairComparisonEnabled", "ppsIsOverridden", "effectivePps");
  app.renderBotSettingsSummary("left");
  assert.equal(summary.textContent, "1.00 PPS · 2,048 SEL · Q14");
  assert.match(summary.title, /SELECTION LIMIT 2048 selections/);
  Object.assign(values, { ppsEnabled: false, thinkTimeEnabled: true, multithreadEnabled: true });
  app.renderBotSettingsSummary("left");
  assert.match(summary.textContent, /^2,048 SEL · 250 ms .*MULTITHREAD/);
  // A default-on setting is named only while it is OFF.
  values.realSpawnEnabled = false;
  app.renderBotSettingsSummary("left");
  assert.match(summary.textContent, / · REAL SPAWN OFF( ·|$)/);
  values.realSpawnEnabled = true;
  assert.match(summary.title, /PPS OFF/);
  values.selectionEnabled = false;
  app.renderBotSettingsSummary("left");
  assert.doesNotMatch(summary.textContent, /SEL/);
  app.elements["match-fair-comparison"].checked = true;
  app.renderBotSettingsSummary("left");
  assert.equal(summary.textContent, "1.00 PPS（公平比較） · 512 SEL · Q14 · AUTO OFF");
  assert.doesNotMatch(summary.title, /PPS OFF|MULTITHREAD|250 ms/);
});

test("the idle deck hides its strip and secondary actions without hiding errors or paused steps", () => {
  const elements = Object.fromEntries(["match-strip", "match-strip-state", "match-strip-title",
    "match-strip-unsaved", "match-step", "match-restart-game", "match-status"].map(id => [id, { dataset: {} }]));
  const app = run({
    elements, matchStarting: false, matchRunning: false, matchAutoplay: false, matchStopped: false,
    matchSeries: null, human: null, matchStepGeneration: null, matchGeneration: 1, inputMatchState: null,
    unsavedMatchRounds: () => 0, matchCountingDown: () => false, selectedHumanSide: () => null,
    matchGameRestartable: () => false, offerRecentMatch() {},
  }, "renderMatchStrip", "matchStripView", "matchSeriesWinner", "inputModeActive", "setNodeText");
  app.renderMatchStrip();
  assert.equal(elements["match-strip"].hidden, true);
  assert.equal(elements["match-step"].hidden, true);
  assert.equal(elements["match-restart-game"].hidden, true);
  app.matchStopped = true;
  app.renderMatchStrip();
  assert.equal(elements["match-strip"].hidden, false);
  assert.equal(elements["match-strip"].dataset.state, "stopped");
  Object.assign(app, { matchStopped: false, matchRunning: true, matchAutoplay: true,
    matchSeries: { completed: 0, leftWins: 0, rightWins: 0, config: { firstTo: 1, ttrmCompatible: true } } });
  app.renderMatchStrip();
  assert.equal(elements["match-step"].hidden, true);
  app.matchAutoplay = false;
  app.renderMatchStrip();
  assert.equal(elements["match-step"].hidden, false);
  assert.equal(elements["match-step"].disabled, false);
  app.inputMatchState = { inFlight: true };
  app.renderMatchStrip();
  assert.equal(elements["match-step"].disabled, true);
});

test("game keys stay with the page unless a person is playing on the match tab", () => {
  class Element {
    constructor(...tags) { this.tags = tags; }
    closest(selector) { return this.tags.some((tag) => selector.split(", ").includes(tag)) ? this : null; }
  }
  const press = (state, target = new Element("body"), code = "Space") => {
    const calls = { prevented: 0, started: [], restarts: 0 };
    const app = run({ Element, humanControls: {}, mode: "match", matchAutoplay: true, matchStarting: false,
      actionForCode: (_controls, key) => ({ Space: "HardDrop", Escape: "Reset" })[key] ?? null,
      selectedHumanSide: () => "left", matchCountingDown: () => false, humanInputEnabled: () => true,
      requestHumanMatchRestart: () => { calls.restarts += 1; }, startHumanAction: (action) => calls.started.push(action),
      elements: { "bot-settings-dialog": { open: false }, "help-dialog": { open: false } },
      ...state }, "isKeyboardEditingTarget", "handleHumanKeyDown");
    app.handleHumanKeyDown({ code, target, preventDefault() { calls.prevented += 1; } });
    return calls;
  };
  assert.deepEqual(press({}), { prevented: 1, started: ["HardDrop"], restarts: 0 });
  assert.equal(press({}, undefined, "Escape").restarts, 1);
  for (const [why, state] of [
    ["another tab", { mode: "analysis" }],
    ["a match between bots", { selectedHumanSide: () => null }],
    ["an open dialog", { elements: { "help-dialog": { open: true } } }],
  ]) {
    assert.deepEqual(press(state), { prevented: 0, started: [], restarts: 0 }, why);
    assert.equal(press(state, undefined, "Escape").restarts, 0, why);
  }
  assert.equal(press({}, new Element("input")).prevented, 0, "a field keeps its keys");
  assert.equal(press({}, new Element("button")).prevented, 1, "a running game takes Space from a focused button");
  assert.equal(press({ matchAutoplay: false }, new Element("button")).prevented, 0, "a stopped one leaves it");
});

test("Escape closes the settings sheet wherever the focus is, before it can restart the match", () => {
  const press = ({ open = true, dialog = null, mode = "match", key = "Escape" } = {}) => {
    const calls = [];
    const disclosure = { open, querySelector: () => ({ focus: () => calls.push("focus") }) };
    run({ mode, elements: { "match-settings-disclosure": disclosure }, document: { querySelector: () => dialog } },
      "closeMatchSettingsOnEscape").closeMatchSettingsOnEscape({ key, preventDefault() {}, stopPropagation() { calls.push("stopped"); } });
    return [disclosure.open, calls];
  };
  assert.deepEqual(press(), [false, ["stopped", "focus"]]);
  assert.deepEqual(press({ open: false }), [false, []], "a closed sheet leaves Escape to the game");
  assert.deepEqual(press({ dialog: {} }), [true, []], "a dialog above it takes its own Escape");
  assert.deepEqual(press({ key: "Enter" }), [true, []]);
  assert.match(source, /window\.addEventListener\("keydown", closeMatchSettingsOnEscape, \{ capture: true \}\);/);
});

test("the strip counts the completed rounds a save would still write", () => {
  const app = run({ matchSeries: { rounds: [{ executedTtrm: { text: "{}" } }, { executedTtrm: { text: "{}" } }, {}], savedRounds: 0 },
    ttrmSaveBlockedReason: () => "", selectedExportFormat: () => "ttrm" }, "unsavedMatchRounds");
  assert.equal(app.unsavedMatchRounds(), 2, "a round without a file is not one to save");
  app.matchSeries.savedRounds = 2;
  assert.equal(app.unsavedMatchRounds(), 0);
  app.matchSeries.savedRounds = 0;
  app.ttrmSaveBlockedReason = () => "blocked";
  assert.equal(app.unsavedMatchRounds(), 0, "rules that rule the file out leave nothing to save");
});

test("a finished match gives way to a new one without a question", () => {
  const calls = [];
  run({ matchStarting: false, matchRoundFinalization: null, seriesGamePreparing: () => false, matchSeriesActive: () => false,
    sound: { play: (name) => calls.push(name) }, startMatch: () => calls.push("start") }, "toggleMatchRun").toggleMatchRun();
  assert.deepEqual(calls, ["confirm", "start"]);
});

test("a save that fails keeps the match and its rounds, and says so to whoever asked", async () => {
  for (const save of ["saveMatchReplay", "saveMatchTtrm"]) {
    const series = { rounds: [{ index: 0, executedTtrm: { text: "{}" } }], savedRounds: 0, config: { seed: 7, stallLock: {} } };
    const messages = [];
    let broken = true;
    const write = () => {
      if (broken) throw new Error("disk");
      return { meta: {} };
    };
    const app = run({ matchSaveInFlight: false, matchSeries: series, matchRoundFinalization: null, matchRunning: true, lastMatchView: null,
      inputModeActive: () => save === "saveMatchTtrm", matchPlayerNames: () => ({}), matchReplayDocument: write, aggregateInputTtrm: write,
      setMatchExportMessage: (state) => messages.push(state), renderMatchSaveButton() {}, renderMatchStrip() {},
      Blob: class {}, URL: { createObjectURL: () => "", revokeObjectURL() {} }, setTimeout() {},
      document: { createElement: () => ({ click() {} }) } }, save);
    assert.notEqual(await app[save](), true, save);
    assert.deepEqual([app.matchSeries === series, app.matchRunning, series.savedRounds, messages.at(-1)], [true, true, 0, "failed"], save);
    broken = false;
    assert.equal(await app[save](), true, save);
    assert.deepEqual([series.savedRounds, messages.at(-1)], [1, "saved"], save);
  }
});

test("RESET drops the match without asking, once the round's record is in", async () => {
  const order = [];
  let settle;
  const app = run({ matchGeneration: 4, matchRoundFinalization: new Promise((resolve) => { settle = resolve; }),
    elements: { "match-status": {} }, sound: { play() {} }, pauseMatchAutoplay: () => order.push("pause"), renderMatchStatus() {},
    resetMatch: () => order.push("reset") }, "requestMatchReset");
  const pressed = app.requestMatchReset();
  await Promise.resolve();
  assert.deepEqual(order, ["pause"], "nothing is dropped before the record is in");
  settle();
  await pressed;
  assert.deepEqual(order, ["pause", "reset"]);

  app.matchRoundFinalization = Promise.resolve();
  const replaced = app.requestMatchReset();
  app.matchGeneration += 1;
  await replaced;
  assert.deepEqual(order.slice(2), ["pause"], "a match that was replaced meanwhile is left alone");
});

test("the restart button works only while a game is on the boards", () => {
  const can = (state) => run({ matchRunning: true, matchSeriesActive: () => true, matchCountingDown: () => false, ...state },
    "matchGameRestartable").matchGameRestartable();
  assert.equal(can({}), true);
  assert.equal(can({ matchCountingDown: () => true }), false, "a countdown restart would open a new series");
  assert.equal(can({ matchRunning: false }), false, "the game has ended");
  assert.equal(can({ matchSeriesActive: () => false }), false);
  assert.match(source, /if \(matchGameRestartable\(\)\) requestHumanMatchRestart\(\);/);
});

test("the settings sheet closes when a press or the focus lands outside it", () => {
  const inside = {};
  const disclosure = { open: true, contains: (node) => node === inside };
  const app = run({ elements: { "match-settings-disclosure": disclosure } }, "closeMatchSettingsOutside");
  app.closeMatchSettingsOutside({ target: inside });
  assert.equal(disclosure.open, true);
  app.closeMatchSettingsOutside({ target: {} });
  assert.equal(disclosure.open, false);
  assert.match(source, /for \(const type of \["pointerdown", "focusin"\]\) document\.addEventListener\(type, closeMatchSettingsOutside\);/);
});

test("the strip keeps the winner after a match, for a person and for two bots", () => {
  const app = run({ matchPlayerNames: () => ({ left: "You (1P)", right: "Raw CC2" }) }, "sideName", "matchResultView");
  const series = { completed: 3, leftWins: 1, rightWins: 2,
    lastResult: { winnerBotId: "right", reason: "top-out", humanSide: "left", elapsedMs: 2230 } };
  assert.deepEqual(plain(app.matchResultView(series)), { state: "finished", label: "対戦終了",
    title: "Raw CC2 の勝ち 2 – 1", detail: "最後はラウンド3 · 2.2秒 · 自分のトップアウト" });
  series.lastResult.humanSide = null;
  assert.match(app.matchResultView(series).detail, /LEFTのトップアウト$/);
  // A match of one round can end in a draw.
  const drawn = (reason) => plain(app.matchResultView({ completed: 1, leftWins: 0, rightWins: 0, lastResult: { winnerBotId: null, reason, humanSide: null, elapsedMs: 4000 } }));
  assert.deepEqual(drawn("max-turns"), { state: "finished", label: "対戦終了", title: "引き分け", detail: "4.0秒 · 手数上限" });
  assert.equal(drawn("top-out").detail, "4.0秒 · 両者のトップアウト");
});

test("a board shows the short bot name and still tells the CC2 lines apart", () => {
  const app = run({}, "shortBotLabel");
  assert.equal(app.shortBotLabel("Sold Slear 1.7 — real spawn entry and spawn block-out root (current champion)"), "Sold Slear 1.7");
  assert.equal(app.shortBotLabel("Raw CC2 — MinusKelvin upstream (deterministic port)"), "Raw CC2");
  assert.notEqual(app.shortBotLabel("CC2 — Chouhy"), app.shortBotLabel("CC2 + S2 — F14"));
});

test("cancelling the 1P dialog puts the match rules back; saving keeps them", () => {
  const close = (returnValue) => {
    const app = run({ humanRulesAtOpen: [{ id: "match-turn-match", value: "on", checked: false }, { id: "match-stall-lock-pps", value: "2", checked: false }],
      lastMatchView: {}, elements: { "bot-settings-dialog": { returnValue },
        "match-turn-match": { value: "on", checked: true }, "match-stall-lock-pps": { value: "3", checked: false } },
      ...Object.fromEntries(["syncTurnMatchControl", "syncStallLockControl", "syncHumanMatchControls", "syncHumanMatchRuleSummary",
        "renderMatchSaveButton", "renderEmptyMatchFields", "savePreferences", "renderBotSettingsSummary"].map((name) => [name, () => {}])) },
    "restoreHumanRules");
    app.restoreHumanRules();
    return [app.elements["match-turn-match"].checked, app.elements["match-stall-lock-pps"].value];
  };
  assert.deepEqual(close(""), [false, "2"]);
  assert.deepEqual(close("save"), [true, "3"]);
});

test("a wrong value on a hidden 1P tab opens that tab instead of blocking the save in silence", () => {
  // The browser's own check cannot point at a hidden field, so it is off.
  assert.match(page, /<form id="bot-settings-form" method="dialog" novalidate>/);
  const calls = [];
  const field = (valid) => ({ checkValidity: () => valid, reportValidity: () => calls.push("reported") });
  const app = run({ elements: { good: { querySelectorAll: () => [field(true)] }, bad: { querySelectorAll: () => [field(true), field(false)] } } },
    "reportPanelValidity");
  assert.equal(app.reportPanelValidity("good", () => calls.push("revealed")), true);
  assert.equal(app.reportPanelValidity("bad", () => calls.push("revealed")), false);
  assert.deepEqual(calls, ["revealed", "reported"]);
});

test("a replay position brings the current champion and leaves the normal bot choice alone", () => {
  const app = run({ analysisOrigin: null, normalAnalysisBot: null, replayAnalysisBot: null, REPLAY_ANALYSIS_BOT: "cc2-s2-champion",
    ordinaryAnalysisBot: "cc2-raw", analysisOnlyBot: () => false,
    elements: { "analysis-bot": { value: "cc2-raw", options: [{ value: "cc2-raw" }, { value: "cc2-s2-champion" }, { value: "off", disabled: true }] },
      "advance-button": { focus() {} } },
    reset() {}, selectMode() {}, renderAnalysisEngineIdentity() {} },
  "openReplayPositionInAnalysis", "closeAnalysisOrigin", "selectAnalysisBot", "leaveAnalysisOnlyBot");
  const bot = () => app.elements["analysis-bot"].value;
  app.openReplayPositionInAnalysis({ position: {}, source: {} });
  assert.deepEqual([bot(), app.normalAnalysisBot], ["cc2-s2-champion", "cc2-raw"]);
  // A second position keeps the bot picked for the replay in between.
  app.elements["analysis-bot"].value = "cc2-raw";
  app.openReplayPositionInAnalysis({ position: {}, source: {} });
  assert.equal(bot(), "cc2-raw");
  app.elements["analysis-bot"].value = "cc2-s2-champion";
  app.closeAnalysisOrigin();
  assert.deepEqual([bot(), app.normalAnalysisBot], ["cc2-raw", null]);
  app.selectAnalysisBot("off");
  assert.equal(bot(), "cc2-raw", "a bot this host cannot run is not selected");
  assert.match(source, /const REPLAY_ANALYSIS_BOT = "cc2-s2-champion";/);
});

test("an INPUT round that hits MAX TURNS says so instead of showing the raw error", () => {
  const handler = source.match(/^function handleMatchError\([\s\S]*?^}/m)[0];
  assert.match(handler, /message\.startsWith\("MAX TURNS reached"\)\s*\? "手数上限に達したので終了しました。/);
  const runtime = readFileSync(new URL("../src-js/gui-input-match.mjs", import.meta.url), "utf8");
  assert.match(runtime, /MAX TURNS reached/, "the message the page looks for is the one the match sends");
  // A frame queued before the stop is still painted after it.
  const app = run({ matchStopped: true, matchRoundStatus: "2手 · 180f", lastMatchView: null, renderMatchStrip() {},
    elements: { "match-status": { textContent: "the reason" } } }, "renderMatchStatus");
  app.renderMatchStatus();
  assert.equal(app.elements["match-status"].textContent, "the reason");
  app.matchStopped = false;
  app.renderMatchStatus();
  assert.equal(app.elements["match-status"].textContent, "2手 · 180f");
});

// --- the settings dialog by execution path ------------------------------------------------------------------------------------------------
const CHAMPION = "cc2-s2-champion", SLEAR_1_6 = "cc2-s2-champion-pps-band-auto";
const INPUT_ONLY = ["freshIncomingEnabled", "lowPpsBoostEnabled", "rgEnabled", "crisisPaceEnabled"];

/** The page's dialog functions over a stand-in document with the few DOM calls they use. */
function settingsDialog({ bot, values = {}, controls = defaultHumanControls(), inputMode }) {
  class Node {
    constructor(tag) { Object.assign(this, { tag, children: [], dataset: {}, hidden: false, disabled: false, checked: false, value: "", textContent: "", className: "", listeners: {},
      classList: { toggle() {} } }); }
    append(...added) { this.children.push(...added); }
    replaceChildren(...added) { this.children = added; }
    setAttribute() {}
    addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); }
    change() { for (const listener of this.listeners.change ?? []) listener(); }
    checkValidity() { return true; }
    showModal() {}
    close(value) { this.closed = value; }
    get all() { return this.children.flatMap((child) => (child instanceof Node ? [child, ...child.all] : [])); }
    querySelectorAll(selector) {
      return this.all.filter((node) => (selector.startsWith(".") ? node.className === selector.slice(1)
        : selector === "input, select" ? ["input", "select"].includes(node.tag) : node.tag === "input" && node.type === "checkbox"));
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  }
  const elements = new Proxy({}, { get: (all, id) => (all[id] ??= new Node(id)) });
  const form = elements["bot-settings-form"];
  form.append(elements["bot-settings-fields"], elements["human-settings-fields"]);
  elements["human-settings-fields"].append(elements["human-handling-fields"], elements["human-key-fields"]);
  form.elements = { namedItem: (name) => form.all.find((node) => node.name === name) ?? null };
  elements["left-bot"].value = bot;
  const constant = (name) => source.match(new RegExp(`^const ${name} = [\\s\\S]*?;$`, "m"))[0];
  const app = run({ elements, HTMLInputElement: Node, document: { createElement: (tag) => new Node(tag), getElementById: (id) => form.all.find((node) => node.id === id) ?? null },
    settingsSide: null, humanRulesAtOpen: null, humanControls: controls, lastMatchView: {}, botCapabilities: new Map(), botParameters: { left: { [bot]: values } },
    BOT_PARAMETER_DEFINITIONS, HUMAN_ACTIONS, HUMAN_HANDLING_FIELDS, SDF_INFINITE, SDF_MAX, SDF_MIN, INPUT_QUEUE_DEPTH_MINIMUM: 2, INPUT_QUEUE_DEPTH_MAXIMUM: 20,
    describeHumanControls, formatKeyCode, sanitizeHumanControls, normalizeBotParameters, fairComparisonBotParameters,
    inputModeSelected: () => app.inputMode, inputMode, ...Object.fromEntries(["inputHumanActive", "fairComparisonEnabled"].map((name) => [name, () => false])),
    ...Object.fromEntries(["humanTurnMatchSummary", "humanHandicapSummary", "humanStallSummary"].map((name) => [name, () => "OFF"])),
    ...Object.fromEntries(["savePreferences", "applyMultithreadIsolation", "renderMatchKeyLine"].map((name) => [name, () => {}])) },
  "openBotSettings", "settingShown", "hiddenSettingsOn", "hiddenSettingLock", "botSettingsFields", "groupBotParameters", "botSettingsSection", "syncBotSettingsSection", "botParameterCard",
  "botParameterRow", "botParameterStateElement", "botParameterStateText", "botParameterDescription", "settingsDetails", "botSettingsHeading", "botSettingsNote", "searchBudgetSummaryElement",
  "setBotParameterState", "syncBotSettingsForm", "controlledLimitStateText", "setBotSettingsValidation", "renderSearchBudgetSummary", "humanHandlingRows", "humanKeyRows", "captureKeyBinding",
  "reportPanelValidity", "saveHumanSettings", "saveBotSettings", "selectHumanSettingsTab", "ppsIsOverridden", "effectivePps", "renderBotSettingsSummary", "sideName");
  vm.runInContext(["BOT_PARAMETER_GROUPS", "BOT_PARAMETER_SECTIONS", "HUMAN_SETTINGS_TABS", "HUMAN_RULE_CONTROLS", "SEARCH_BUDGET_VALIDATION_NOTE", "parameterSummaries"].map(constant).join("\n"), app);
  const field = (key) => form.elements.namedItem(key);
  return {
    open(mode = app.inputMode) { app.inputMode = mode; app.openBotSettings("left"); return this; },
    save() { elements["bot-settings-dialog"].closed = undefined; app.saveBotSettings({ submitter: { value: "save" }, preventDefault() {} });
      assert.equal(elements["bot-settings-dialog"].closed, "save", elements["bot-settings-description"].textContent); return this; },
    field, keys: () => elements["bot-settings-fields"].all.filter((node) => node.name !== undefined).map((node) => node.name).sort(),
    headings: () => elements["bot-settings-fields"].all.filter((node) => node.className === "deck-label").map((node) => node.textContent),
    count: () => elements["bot-settings-fields"].querySelector(".bot-parameter-section-count")?.textContent,
    state: (key) => form.all.find((node) => node.id === `bot-parameter-state-${key}`)?.textContent,
    summary: () => { app.renderBotSettingsSummary("left"); return elements["left-bot-settings-summary"]; },
    stored: () => plain(app.botParameters.left[bot]), controls: () => plain(app.humanControls),
  };
}

test("a setting is marked for TTRM INPUT alone exactly when a fixed search plays the same with it ON", () => {
  const plays = (bot, extra) => {
    const parameters = normalizeBotParameters(bot, { ppsBandAutoEnabled: false, ...extra });
    return JSON.stringify([createChampionProfile(parameters, bot), matchRgCbSides({ types: { left: bot, right: "cc2-raw" }, parameters: { left: parameters, right: {} }, humanSide: null, turnMatch: { enabled: false } })]);
  };
  for (const [bot, { parameters }] of Object.entries(BOT_PARAMETER_DEFINITIONS)) {
    const marked = parameters.filter((parameter) => parameter.inputOnly === true).map(({ key }) => key);
    if (bot !== CHAMPION && bot !== SLEAR_1_6) { assert.deepEqual(marked, [], bot); continue; }
    const toggles = parameters.filter(({ type, key }) => type === "boolean" && !["ppsEnabled", "selectionEnabled", "thinkTimeEnabled"].includes(key));
    assert.deepEqual(marked, toggles.filter(({ key }) => plays(bot, { [key]: false }) === plays(bot, { [key]: true })).map(({ key }) => key), bot);
    assert.deepEqual([...marked].sort(), [...INPUT_ONLY, ...(bot === SLEAR_1_6 ? ["ppsBandAutoEnabled"] : [])].sort(), bot);
  }
  // What the champion's PPS BAND AUTO names is what it gives way to there.
  const { parameters } = BOT_PARAMETER_DEFINITIONS[CHAMPION], toggles = parameters.filter(({ omitDefault }) => omitDefault === true).map(({ key }) => key);
  assert.deepEqual([...parameters.find(({ key }) => key === "ppsBandAutoEnabled").yieldsTo].sort(),
    toggles.filter((key) => ppsBandAutoParameters(CHAMPION, normalizeBotParameters(CHAMPION, { [key]: true }), { untimed: true }).band === "none").sort());
});

test("the bot dialog shows the settings of the selected path, and the other set after a change of path", () => {
  for (const bot of Object.keys(BOT_PARAMETER_DEFINITIONS).filter((id) => id.startsWith("cc2-"))) {
    const all = BOT_PARAMETER_DEFINITIONS[bot].parameters, page = settingsDialog({ bot, values: { ...defaultBotParameters(bot) }, inputMode: true });
    assert.deepEqual(page.open().keys(), all.map(({ key }) => key).sort(), bot);
    assert.deepEqual(page.open(false).keys(), all.filter(({ inputOnly }) => inputOnly !== true).map(({ key }) => key).sort(), bot);
    assert.deepEqual(page.open(true).keys(), all.map(({ key }) => key).sort(), bot);
  }
  const page = settingsDialog({ bot: CHAMPION, values: { ...defaultBotParameters(CHAMPION) }, inputMode: true });
  assert.deepEqual([page.open().headings().includes("TTRM INPUT"), page.count()], [true, "7 件 · すべて OFF"]);
  assert.deepEqual([page.open(false).headings().includes("TTRM INPUT"), page.count()], [false, "3 件 · すべて OFF"]);
});

test("saving the bot dialog on either path keeps the stored values of both, and changes only what was edited", () => {
  for (const bot of [CHAMPION, SLEAR_1_6, "cc2-s2-champion-clear-speculation", "cc2-raw"]) {
    const keys = BOT_PARAMETER_DEFINITIONS[bot].parameters.map(({ key }) => key);
    for (const extra of [{}, { freshIncomingEnabled: true, lowPpsBoostEnabled: true, rgEnabled: true, crisisPaceEnabled: true, ppsBandAutoEnabled: false, multithreadEnabled: true, realSpawnEnabled: true },
      { rgCbEnabled: true, crisisPaceEnabled: true, perMoveBudgetEnabled: true }]) {
      const values = plain(normalizeBotParameters(bot, { ...defaultBotParameters(bot), pps: 2.5, queueDepth: 7, ...Object.fromEntries(Object.entries(extra).filter(([key]) => keys.includes(key))) }));
      for (const mode of [true, false]) {
        const page = settingsDialog({ bot, values, inputMode: mode });
        assert.deepEqual(page.open().save().stored(), values, `${bot} ${mode}`);
        page.open().field("pps").value = "3";
        assert.deepEqual(page.save().stored(), { ...values, pps: 3 }, `${bot} ${mode}`);
      }
    }
  }
});

test("a real-time setting that is ON and not shown is named where it holds a fixed-search setting back", () => {
  const values = plain(normalizeBotParameters(CHAMPION, { freshIncomingEnabled: true, rgEnabled: true, crisisPaceEnabled: true }));
  const page = settingsDialog({ bot: CHAMPION, values, inputMode: false });
  assert.match(page.open().state("ppsBandAutoEnabled"), /^実時間 \.ttrm 用の FRESH INCOMING・RG \(EXPERIMENTAL\) が ON の間は働きません。/);
  assert.equal(page.field("ppsBandAutoEnabled").disabled, false);
  // RG and RG-CB cannot both be ON, and RG is not there to be turned off.
  assert.match(page.state("rgCbEnabled"), /RG \(EXPERIMENTAL\) が ON の間は、同時に ON にできません/);
  assert.equal(page.field("rgCbEnabled").disabled, true);
  assert.deepEqual(page.save().stored(), values);
  assert.match(page.summary().textContent, / · AUTO 停止$/);
  assert.match(page.summary().title, /PPS BAND AUTO ON（FRESH INCOMING・RG \(EXPERIMENTAL\) が ON のため停止）/);
  assert.doesNotMatch(page.summary().title, /CRISIS PACE/);
  // Where they are shown nothing is said, as before.
  page.open(true);
  assert.deepEqual([page.state("ppsBandAutoEnabled"), page.state("rgCbEnabled"), page.field("rgCbEnabled").disabled], ["", "", false]);
  assert.match(page.summary().textContent, / · FRESH INCOMING · RG \(EXPERIMENTAL\) · CRISIS PACE$/);
  const plainPage = settingsDialog({ bot: CHAMPION, values: { ...defaultBotParameters(CHAMPION) }, inputMode: false }).open();
  assert.deepEqual([plainPage.state("ppsBandAutoEnabled"), plainPage.state("rgCbEnabled"), plainPage.field("rgCbEnabled").disabled], ["", "", false]);
  assert.equal(plainPage.summary().textContent, "1.00 PPS · 2,048 SEL · Q14");
});

test("the 1P dialog has IRS on the real-time path only, and saving without it keeps the stored choice", () => {
  const controls = sanitizeHumanControls({ handling: { irs: "hold", dasFrames: 8 } });
  const page = settingsDialog({ bot: "human", controls, inputMode: true });
  assert.equal(page.open().field("human-handling-irs").value, "hold");
  assert.match(page.summary().textContent, /IRS HOLD/);
  assert.deepEqual(page.save().controls(), plain(controls));
  page.open(false);
  assert.equal(page.field("human-handling-irs"), null);
  for (const { key } of HUMAN_HANDLING_FIELDS.filter(({ key }) => key !== "irs")) assert.ok(page.field(`human-handling-${key}`), key);
  assert.doesNotMatch(page.summary().textContent, /IRS/);
  page.field("human-handling-dasFrames").value = "6";
  assert.deepEqual(page.save().controls(), { ...plain(controls), handling: { ...plain(controls).handling, dasFrames: 6 } });
});
