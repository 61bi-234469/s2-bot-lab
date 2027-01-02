import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import vm from "node:vm";

import { GUI_MODES } from "../cc2-gui/preferences.mjs";
import { GUI_MATCH_TERMINAL_RULE, savedTerminalRule } from "../src-js/bot-match-options.mjs";

const read = (path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
const markup = read("../cc2-gui/index.html");
const replayView = read("../cc2-gui/replay-view.mjs");
const app = read("../cc2-gui/app.mjs");
const server = read("../scripts/cc2-gui-server.mjs");
const pagesBuild = read("../scripts/build-pages.mjs");

const ids = new Set([...markup.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]));

test("replay summary distinguishes generated inputs, legacy records, and aggregate import checks", () => {
  const context = vm.createContext({ GUI_MATCH_TERMINAL_RULE, savedTerminalRule, ir: { meta: { gamemode: "league" }, rounds: [{}, {}] } });
  vm.runInContext(replayView.match(/function summaryText\([\s\S]*?^}/m)[0], context);
  const player = { id: "left", username: "left", locks: [], terminal: { reason: "top-out" },
    optionWarnings: [], verification: { scope: "pieces-lines-sent" } };
  const round = { players: [player], result: { winnerId: null } };
  assert.match(context.summaryText(round, player), /^TETR\.IO の記録 · league · 2ラウンド/);
  context.ir.meta.origin = "s2-bot-lab-generated";
  const generated = context.summaryText(round, player);
  assert.match(generated, /このサイトの対戦記録（実際の入力）/);
  assert.match(generated, /照合したのは手数・ライン・送った火力だけ/);
  assert.doesNotMatch(generated, /league|入力の記録なし/);
  context.ir.meta.origin = "s2-bot-match/1";
  // A save from before 2026-12-30 names no rule and reads as it always did; a later one says which rule its result is from.
  const before = context.summaryText(round, player);
  assert.equal(before, "このサイトの対戦記録（固定探索） · 2ラウンド · 時刻は計算値・入力の記録なし・強さの根拠には使えません · 照合したのは手数・ライン・送った火力だけ · 勝者の記録なし");
  context.ir.meta.match = { terminalRule: "visible-row-20/1" };
  assert.equal(context.summaryText(round, player), before);
  context.ir.meta.match = { terminalRule: GUI_MATCH_TERMINAL_RULE };
  assert.match(context.summaryText(round, player), /ミノが出現できないと負けの規則 · 時刻は計算値/);
});

test("a replay file dropped anywhere opens in the REPLAY tab; other files are refused", () => {
  const opened = [];
  const modes = [];
  const context = vm.createContext({
    Array,
    showReplayTab() { modes.push("replay"); },
    openReplayFile(file, options) { opened.push({ name: file.name, options }); },
  });
  for (const name of ["draggedFiles", "handleReplayFileDragOver", "handleReplayFileDrop"]) {
    vm.runInContext(app.match(new RegExp(`function ${name}\\([\\s\\S]*?^}`, "m"))[0], context);
  }
  vm.runInContext(app.match(/const REPLAY_DROP_EXTENSION = .*;/)[0].replace("const ", "globalThis."), context);
  const drop = (files, types = ["Files"]) => {
    let prevented = false;
    const event = { dataTransfer: { types, files, dropEffect: "none" }, preventDefault() { prevented = true; } };
    return { event, prevented: () => prevented };
  };
  const over = drop([]);
  context.handleReplayFileDragOver(over.event);
  assert.ok(over.prevented());
  assert.equal(over.event.dataTransfer.dropEffect, "copy");
  const text = drop([], ["text/plain"]);
  context.handleReplayFileDrop(text.event);
  assert.equal(text.prevented(), false, "text drags keep their default behaviour");
  const other = drop([{ name: "notes.txt" }]);
  context.handleReplayFileDrop(other.event);
  assert.ok(other.prevented());
  assert.deepEqual(opened, []);
  context.handleReplayFileDrop(drop([{ name: "notes.txt" }, { name: "MATCH.TTRM" }]).event);
  assert.deepEqual(modes, ["replay"]);
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), [{ name: "MATCH.TTRM", options: { latestRound: false } }]);
  assert.match(app, /window\.addEventListener\("drop", handleReplayFileDrop\)/);
  assert.match(app, /window\.addEventListener\("dragover", handleReplayFileDragOver\)/);
});

test("every mode has both a tab and a panel", () => {
  for (const mode of GUI_MODES) {
    assert.ok(ids.has(`mode-tab-${mode}`), `mode-tab-${mode}`);
    assert.ok(ids.has(`mode-panel-${mode}`), `mode-panel-${mode}`);
  }
});

test("match and replay fields stay inside their own tab panel", () => {
  // Track div ancestry: an extra closing div after the settings disclosure
  // used to push the match fields outside the panel, above every replay.
  const ancestors = [];
  const fields = [];
  for (const [tag] of markup.matchAll(/<\/?div\b[^>]*>/g)) {
    if (tag.startsWith("</")) {
      assert.ok(ancestors.length > 0, "unmatched closing div");
      ancestors.pop();
      continue;
    }
    const id = tag.match(/\bid="([^"]+)"/)?.[1] ?? null;
    if (/^(match|replay)-(left|right)-field$/.test(id)) {
      const mode = id.split("-")[0];
      assert.ok(ancestors.includes(`mode-panel-${mode}`), `${id} escaped its tab`);
      fields.push(id);
    }
    ancestors.push(id);
  }
  assert.equal(ancestors.length, 0, "unclosed div");
  assert.equal(fields.length, 4, "one field pair per tab");
});

test("one replay importer routes by file contents, regardless of extension", async () => {
  const adopted = [];
  const requests = [];
  const record = { $schema: "match-record" };
  const inputReplay = { replay: { rounds: [] } };
  const context = vm.createContext({
    importId: 0, MAX_REPLAY_BYTES: 32 * 1024 * 1024,
    pausePlayback() {}, setStatus() {},
    validateReplayIRDocument(value) { assert.equal(value.$schema, record.$schema); },
    adopt(value, name) { adopted.push({ value, name }); },
    fail(id, stage, message) { assert.fail(`${stage}: ${message}`); },
    async fetch(url, options) {
      requests.push({ url, options });
      return { ok: true, async json() { return { ir: inputReplay }; } };
    },
  });
  vm.runInContext(replayView.match(/async function importFile\([\s\S]*?^}/m)[0], context);
  await context.importFile({ name: "match.ttrm", size: 100, async text() { return JSON.stringify(record); } });
  assert.equal(requests.length, 0, "match records are validated locally");
  assert.equal(adopted[0].value.$schema, record.$schema);
  await context.importFile({ name: "inputs.json", size: 100, async text() { return JSON.stringify(inputReplay); } });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/replay/import");
  assert.equal(requests[0].options.body, JSON.stringify(inputReplay));
  assert.equal(adopted[1].value, inputReplay, "converted inputs use the same viewer");
});

test("the replay view only reaches for elements the page actually has", () => {
  const literal = [...replayView.matchAll(/elements\["([^"]+)"\]/g)].map((match) => match[1]);
  // Both fields are addressed through the same template, so the side is the
  // only part that varies.
  const templated = [...replayView.matchAll(/elements\[`replay-\$\{side\}-([a-z-]+)`\]/g)]
    .flatMap((match) => [`replay-left-${match[1]}`, `replay-right-${match[1]}`]);
  const looked = new Set([...literal, ...templated]);
  assert.ok(looked.size > 20, "the replay panel is expected to drive many elements");
  for (const id of looked) assert.ok(ids.has(id), `index.html is missing #${id}`);
});

test("the browser entry modules import only shared files published by both targets", () => {
  const table = server.slice(server.indexOf("const SHARED_MODULES"), server.indexOf("const runId"));
  const shared = new Map([...table.matchAll(/\["(\/shared\/[^"]+)", "([^"]+)"\]/g)]
    .map((match) => [match[1], match[2]]));
  assert.ok(shared.size >= 4, "the shared module table should not have collapsed");

  const imported = [app, replayView, read("../cc2-gui/fumen-dialog.mjs")]
    .flatMap((source) => [...source.matchAll(/from ["'](\/shared\/[^"']+)["']/g)]
      .map((match) => match[1]));
  assert.ok(imported.length > 0);
  for (const url of imported) {
    assert.ok(pagesBuild.includes('["' + url + '"'), "the Pages build does not publish " + url);
  }
  for (const url of imported) assert.ok(shared.has(url), `the server does not serve ${url}`);

  // A shared module's own relative imports are resolved by the browser against
  // its /shared/ URL, so each one has to be another published entry.
  for (const [url, file] of shared) {
    const source = read(`../cc2-gui/${file}`);
    for (const [, specifier] of source.matchAll(/from "\.\/([^"]+)"/g)) {
      assert.ok(shared.has(`/shared/${specifier}`), `${url} imports unpublished ./${specifier}`);
    }
  }
});

test("the replay panel is served by an import endpoint that refuses oversized files", () => {
  assert.match(server, /request\.url === "\/api\/replay\/import"/);
  assert.match(server, /readText\(request, MAX_TTRM_TEXT_LENGTH\)/);
  assert.match(replayView, /fetch\("\/api\/replay\/import"/);
});

test("replay garbage gauge keeps serialized unconfirmed packets transparent", () => {
  const context = vm.createContext({});
  vm.runInContext(replayView.match(/function gaugePacketsAt\([\s\S]*?^}/m)[0], context);
  const packets = context.gaugePacketsAt(
    { snapshot: { queue: [{ amount: 4, frame: 12 }, { amount: 2, frame: null }] } },
    { pending: [{ remaining: 4 }, { remaining: 2 }] },
    { resolvedOptions: { garbagespeed: 3 } },
    15,
  );
  assert.deepEqual(JSON.parse(JSON.stringify(packets)), [
    { amount: 4, ready: true },
    { amount: 2, ready: false },
  ]);
});

test("a proposal failure stops autoplay before the series can score a draw", () => {
  const finish = app.slice(app.indexOf("async function finishSeriesGame"), app.indexOf("async function finalizeCurrentRound"));
  const failure = finish.indexOf('proposalResult?.status === "failure"');
  const score = finish.indexOf("matchSeries.completed += 1");
  assert.ok(failure >= 0, "finishSeriesGame must recognize a canonical proposal failure");
  assert.ok(score > failure, "the fail-closed branch must precede series scoring");
  assert.match(finish.slice(failure, score), /matchAutoplay = false/);
  assert.match(finish.slice(failure, score), /return;/);
});

test("the replay turn readout identifies whose turn it counts", () => {
  assert.match(replayView, /elements\["replay-turn"\], `\$\{Math\.min\(analysisTurn\(\), self\.locks\.length\)\}手目`/,
    "the readout names the placement ANALYZE opens");
  assert.match(replayView, /elements\["replay-turn-total"\], `LEFT · 全\$\{self\.locks\.length\}手`/);
});

test("the marker bands seek on the slider's frame axis and stop at its ends", () => {
  const context = vm.createContext({ endFrame: () => 6000,
    elements: { "replay-bands": { getBoundingClientRect: () => ({ left: 100, width: 500 }) } } });
  vm.runInContext(replayView.match(/function bandFrameAt\([\s\S]*?^}/m)[0], context);
  assert.deepEqual([100, 225, 600].map(context.bandFrameAt), [0, 1500, 6000]);
  assert.deepEqual([20, 900].map(context.bandFrameAt), [0, 6000], "a drag past either end stays in range");
  const bands = markup.slice(markup.indexOf('id="replay-bands"'), markup.indexOf('id="replay-playhead"'));
  for (const side of ["left", "right"]) assert.ok(bands.includes(`id="replay-${side}-markers"`), side);
});

test("a round without players keeps the chosen sides", () => {
  const players = [{ id: "a" }, { id: "b" }];
  const context = vm.createContext({ ir: { meta: { users: players }, rounds: [{ players }, { players: [] }] },
    roundIndex: 0, selfId: "b", pausePlayback() {}, renderRoundView() {}, render() {} });
  for (const name of ["currentRound", "defaultSelfId", "selectRound"]) {
    vm.runInContext(replayView.match(new RegExp(`function ${name}\\([\\s\\S]*?^}`, "m"))[0], context);
  }
  context.selectRound(1);
  assert.deepEqual([context.roundIndex, context.selfId], [1, "b"]);
  assert.equal(context.defaultSelfId(), "a", "a file that opens on such a round still has a left side");
  context.selectRound(0);
  assert.equal(context.selfId, "b");
});

test("a swap redraws both detail grids and CLEAR takes the results away", () => {
  const cell = () => ({ textContent: "WIN", title: "", dataset: {} });
  const elements = Object.fromEntries(["left", "right"].flatMap((side) =>
    ["name", "result", "cause", "metrics-name"].map((part) => [`replay-${side}-${part}`, cell()])));
  const context = vm.createContext({ elements, ir: null, roundIndex: 0, selfId: "a",
    lastRenderedIndex: { left: 45, right: 45 }, renderRounds() {}, renderMarkers() {}, renderEvaluation() {} });
  for (const name of ["currentRound", "selfPlayer", "opponentPlayer", "renderSideHeading", "renderRoundView"]) {
    vm.runInContext(replayView.match(new RegExp(`function ${name}\\([\\s\\S]*?^}`, "m"))[0], context);
  }
  context.renderRoundView();
  assert.deepEqual({ ...context.lastRenderedIndex }, { left: null, right: null });
  for (const side of ["left", "right"]) {
    assert.equal(elements[`replay-${side}-name`].textContent, "—");
    assert.equal(elements[`replay-${side}-result`].textContent, "");
    assert.equal(elements[`replay-${side}-cause`].textContent, "");
  }
  for (const name of ["clearReplay", "fail"]) {
    assert.match(replayView.match(new RegExp(`function ${name}\\([\\s\\S]*?^}`, "m"))[0], /ir = null;\n  evaluations = null;[\s\S]*renderRoundView\(\)/, name);
    assert.match(replayView.match(new RegExp(`function ${name}\\([\\s\\S]*?^}`, "m"))[0], /renderFileState\(\)/,
      `${name} empties the boards with the names`);
  }
  assert.match(replayView.match(/function renderFileState\([\s\S]*?^}/m)[0], /if \(open\) return;[\s\S]*clearSides\(\);/);
});

test("ANALYZE is offered only for a turn it can open, and says why not on the button", () => {
  const calls = [];
  const context = vm.createContext({ turnChecks: new WeakMap(),
    replayAnalysisPosition(player, turn) {
      calls.push(turn);
      if (turn === 3) throw new Error("broken record");
      return turn === 2 ? { status: "unsupported", reason: "same-frame-lock" } : { status: "ready" };
    } });
  vm.runInContext(replayView.match(/const ANALYSIS_REFUSALS = [\s\S]*?^}\);/m)[0], context);
  vm.runInContext(replayView.match(/function analysisCheck\([\s\S]*?^}/m)[0], context);
  const player = {};
  assert.equal(context.analysisCheck(player, 1).status, "ready");
  assert.match(context.analysisCheck(player, 2).reason, /同時/);
  assert.equal(context.analysisCheck(player, 3).status, "unsupported", "an unreadable record is a refusal, not an exception");
  context.analysisCheck(player, 1);
  assert.deepEqual(calls, [1, 2, 3], "playback asks on every tick, so each turn is worked out once");
  const controls = replayView.match(/function renderControls\([\s\S]*?^}/m)[0];
  assert.match(controls, /elements\["replay-analyze"\]\.disabled = analyzeHandler === null \|\| check\?\.status !== "ready";/);
  assert.match(controls, /elements\["replay-analyze-detail"\]/);
});

test("ROUND uses one select for every series length", () => {
  assert.match(markup, /<select id="replay-round">/);
  assert.doesNotMatch(markup, /id="replay-round(?:s|-prev|-next|-picker)"/);
  const list = { options: [], replaceChildren(...options) { this.options = options; } };
  const context = vm.createContext({ elements: { "replay-round": list }, Option: class {},
    roundResultText: (entry) => entry.result, ir: { rounds: [] }, roundIndex: 0 });
  vm.runInContext(replayView.match(/function renderRounds\([\s\S]*?^}/m)[0], context);
  for (const count of [1, 100, 2]) {
    context.ir.rounds = Array(count).fill({ status: "ok", result: "RIGHT WIN" });
    context.roundIndex = count - 1;
    context.renderRounds();
    assert.equal(list.options.length, count);
    assert.equal(list.value, String(count - 1));
    assert.equal(list.options.at(-1).textContent, `${count} / ${count} RIGHT WIN`);
  }
});

test("a replay names its players over the boards only; rounds give the winner's side", () => {
  const panel = markup.slice(markup.indexOf('id="mode-panel-replay"'), markup.indexOf('id="bot-settings-dialog"'));
  assert.doesNotMatch(panel, /<select id="replay-self"/);
  const order = ["replay-round", "replay-swap", "replay-left-name", "replay-left-field", "replay-right-name",
    "replay-right-field", "replay-seek", "replay-play", "replay-left-metrics", "replay-right-metrics"]
    .map((id) => panel.indexOf(`id="${id}"`));
  assert.ok(order.every((at, index) => at > (order[index - 1] ?? 0)), "swap beside the rounds, transport under the boards");

  const context = vm.createContext({ selfId: "a", killerGarbageOf: () => ({ amount: 4, column: 6 }) });
  for (const name of ["roundResultText", "sideResultText"]) {
    vm.runInContext(replayView.match(new RegExp(`function ${name}\\([\\s\\S]*?^}`, "m"))[0], context);
  }
  const players = [{ id: "a", terminal: { reason: "winner" } }, { id: "b", terminal: { reason: "top-out" } }];
  const round = { status: "ok", players, result: { winnerId: "a" } };
  assert.equal(context.roundResultText(round), "LEFT WIN");
  context.selfId = "b";
  assert.equal(context.roundResultText(round), "RIGHT WIN", "the side follows a swap");
  assert.equal(context.roundResultText({ ...round, result: { winnerId: null } }), "");
  assert.equal(context.roundResultText({ status: "failed" }), "再生不可");
  assert.equal(context.roundResultText({ ...round, players: [...players, { id: "c" }], result: { winnerId: "c" } }), "",
    "a winner on neither side is not given one");
  assert.equal(context.sideResultText(round, players[0]), "WIN");
  assert.equal(context.sideResultText(round, players[1]), "TOP OUT · 決め手 4段のガベージ（穴は7列目）");
  assert.match(context.sideResultText(round, { id: "b", terminal: { reason: "topout" } }), /^TOP OUT · /,
    "a .ttrm round reads the same as a match");
});

test("local legacy routes use the shared Raw/chouhy public resolver admission", () => {
  // A F14-only import rejects Raw/chouhy at START, before any proposal runs.
  assert.match(server, /createGuiStaticDecisionRequest as createS2AmountOnlyDecisionRequest/);
  assert.match(server, /isGuiStaticType as isPublicInputQualifiedType/);
  assert.match(server, /import \{ resolveGuiStaticSubmission as resolveQualifiedStaticCc2Submission \} from "\.\.\/src-js\/gui-static-public-resolver\.mjs"/);
});

test("the local match server fingerprints CC2 S2 selector submissions", () => {
  const resolveProposal = server.slice(
    server.indexOf("function resolveProposal"),
    server.indexOf("function commitHumanLock"),
  );
  assert.match(server, /import \{ attachS2SubmissionFingerprint \} from "\.\.\/src-js\/s2-f12-amount-only-post-tank-solvency-rescue-selector\.mjs";/);
  assert.match(
    resolveProposal,
    /attachS2SubmissionFingerprint\(bot\.id, bot\.state, result\)/,
    "F14 and development-champion results omit comparison.positionFingerprint, so the production caller must attach it",
  );
});

test("a new series game cannot be blocked or cleared by the preceding bot step", () => {
  const startSeriesGame = app.slice(
    app.indexOf("async function startSeriesGame"),
    app.indexOf("function scheduleHumanMatchBotStep"),
  );
  assert.match(startSeriesGame, /const generation = \+\+matchGeneration/);
  assert.doesNotMatch(startSeriesGame, /await matchStep/);

  const stepMatch = app.slice(
    app.indexOf("async function stepMatch"),
    app.indexOf("async function finishSeriesGame"),
  );
  assert.match(stepMatch, /matchStepGeneration === generation/);
  assert.match(stepMatch, /matchStepGeneration = generation/);
  assert.match(stepMatch, /finally \{[\s\S]*if \(matchStepGeneration === generation\) matchStepGeneration = null/);
});

test("the 1P Reset key always restarts play without changing the GUI buttons", () => {
  assert.match(app, /elements\["match-reset"\]\.addEventListener\("click", requestMatchReset\)/);
  const keydown = app.slice(
    app.indexOf("function handleHumanKeyDown"),
    app.indexOf("function handleHumanKeyUp"),
  );
  const resetKey = keydown.indexOf('if (action === "Reset")');
  const liveInputGate = keydown.indexOf("if (!humanInputEnabled()) return");
  assert.ok(resetKey >= 0 && resetKey < liveInputGate, "Reset must work before the live player exists");
  assert.match(keydown, /selectedHumanSide\(\) === null/);
  assert.match(keydown, /requestHumanMatchRestart\(\)/);

  const requestRestart = app.slice(
    app.indexOf("function requestHumanMatchRestart"),
    app.indexOf("async function activateHumanMatchReset"),
  );
  assert.match(requestRestart, /humanMatchRestartInFlight !== null && !matchCountingDown\(\)/);

  const activate = app.slice(
    app.indexOf("async function activateHumanMatchReset"),
    app.indexOf("function clearMatchArena"),
  );
  assert.match(activate, /if \(matchCountingDown\(\)\)[\s\S]*await resetMatch\(\);[\s\S]*await interruptedStart;[\s\S]*await startMatch\(\{ excludedRandomSeed:/);
  assert.match(activate, /if \(matchStartInFlight !== null\) await matchStartInFlight/);
  assert.match(activate, /if \(matchRoundFinalization !== null\) await matchRoundFinalization/);
  assert.match(activate, /!matchSeriesActive\(\)[\s\S]*await startMatch\(\{/);
  assert.match(activate, /matchSeries\?\.currentSeed \?\? lastStartedMatchSeed/);
  assert.match(activate, /excludedRandomSeed:[\s\S]*match-random-seed/);
  assert.match(activate, /await resetMatch\(\{ restartCurrentGame: true, rerollRandomSeed: true \}\)/);

  const reset = app.slice(
    app.indexOf("async function resetMatch"),
    app.indexOf("async function activateHumanMatchReset"),
  );
  assert.match(reset, /const preservedSeries = restartCurrentGame \? matchSeries : null/);
  assert.match(reset, /rerollRandomSeed && preservedSeries !== null/);
  assert.match(reset, /randomUint32Except\(previousSeed\)/);
  assert.match(reset, /matchSeries = preservedSeries/);
  assert.match(reset, /await fetch\("\/api\/match\/close"/);
  assert.match(reset, /await beginSeriesGame\(\)/);
  assert.doesNotMatch(reset, /matchSeries\.completed \+=/);
});

test("human input rendering uses one guarded microtask", () => {
  const request = app.slice(
    app.indexOf("function requestHumanRender"),
    app.indexOf("function renderHumanField"),
  );
  assert.match(request, /if \(humanRenderRequested \|\| human === null\) return;/);
  assert.match(request, /humanRenderRequested = true;[\s\S]*queueMicrotask\(\(\) => \{/);
  assert.match(request, /queueMicrotask\(\(\) => \{[\s\S]*humanRenderRequested = false;[\s\S]*if \(human !== null\) renderHumanField\(\);/);
  assert.doesNotMatch(request, /setTimeout|requestAnimationFrame/);
});

test("the deck exports through one button whose format follows the execution path", () => {
  // The save and replay actions share the secondary controls under the boards.
  const controls = markup.slice(markup.indexOf('class="match-controls"'), markup.indexOf('id="match-key-line"'));
  assert.equal([...controls.matchAll(/class="match-save-button"/g)].length, 1, "the deck must offer exactly one save button");
  assert.ok(!ids.has("match-save-ttrm"), "a second format-specific export button must not come back");
  assert.match(app, /elements\["match-save-replay"\]\.addEventListener\("click", \(\) => \{\s*if \(elements\["match-save-replay"\]\.getAttribute\("aria-disabled"\) === "true"\) return;\s*saveMatchExport\(\);/);

  const format = app.slice(app.indexOf("function selectedExportFormat"), app.indexOf("/* The 1P rules that keep"));
  // A started series answers for its own rounds: moving the toggle afterwards
  // must not relabel or re-route rounds that were played on the other path.
  assert.match(format, /if \(matchSeries !== null\) return inputModeActive\(\) \? "ttrm" : "json";/);
  assert.match(format, /return inputModeSelected\(\) \? "ttrm" : "json";/);
  assert.match(format, /selectedExportFormat\(\) === "ttrm" \? saveMatchTtrm\(\) : saveMatchReplay\(\)/);

  // A failed save has to report on the line that announced it, or the saving
  // notice would be left standing.
  assert.equal([...app.matchAll(/setMatchExportMessage\("failed"/g)].length, 4,
    "both save paths, the text report and the REPLAY handoff must report their own failure");
});

test("REPLAY opens the finished rounds of the current match in the replay tab", async () => {
  // SAVE and REPLAY share the right end of the transport.
  const controls = markup.slice(markup.indexOf('class="match-controls"'), markup.indexOf('id="match-key-line"'));
  const actions = controls.slice(controls.indexOf('class="match-export-actions'));
  assert.ok(actions.indexOf('id="match-save-replay"') < actions.indexOf('id="match-open-replay"'));
  assert.match(app, /elements\["match-open-replay"\]\.addEventListener\("click", \(\) => \{\s*if \(elements\["match-open-replay"\]\.getAttribute\("aria-disabled"\) === "true"\) return;\s*openMatchReplay\(\);/);

  const open = app.slice(app.indexOf("async function openMatchReplay"), app.indexOf("function renderEmptyMatchFields"));
  // INPUT rounds take the same .ttrm import a saved file does; the legacy path
  // hands over the synthetic ReplayIR that saving .json writes.
  assert.match(open, /if \(selectedExportFormat\(\) === "ttrm"\)[\s\S]*openReplayFile\(new File\(/);
  assert.match(open, /openReplayDocument\(replay, name, \{ evaluations \}\)/);
  assert.match(open, /if \(matchRoundFinalization !== null\) await matchRoundFinalization/);

  // The size cap mirrors the importer's, and a long series keeps its latest rounds.
  const { MAX_TTRM_TEXT_LENGTH } = await import("../src-js/replay/ttrm-parser.mjs");
  assert.ok(open.includes("const MATCH_REPLAY_IMPORT_LIMIT = 8 * 1024 * 1024;"));
  assert.equal(8 * 1024 * 1024, MAX_TTRM_TEXT_LENGTH);
  const context = vm.createContext({ MATCH_REPLAY_IMPORT_LIMIT: 10,
    aggregateInputTtrm: (records) => records.map((record) => record.text).join("") });
  vm.runInContext(open.match(/function latestInputReplayWithinLimit\([\s\S]*?^}/m)[0], context);
  const records = [{ text: "aaaa" }, { text: "bbbb" }, { text: "cc" }];
  assert.deepEqual({ ...context.latestInputReplayWithinLimit(records) }, { text: JSON.stringify("bbbbcc"), rounds: 2 });
  assert.equal(context.latestInputReplayWithinLimit([{ text: "x".repeat(20) }]), null);

  // Focus lands on the REPLAY tab, whose Space and arrows stay with the tab list.
  class Element {
    constructor(selector) { this.selector = selector; }
    closest(selector) { return selector.split(", ").includes(this.selector) ? this : null; }
  }
  const keys = vm.createContext({ Element, active: true, played: 0, stepped: 0,
    document: { querySelector: () => keys.dialog ?? null },
    togglePlayback() { keys.played += 1; }, stepTurn() { keys.stepped += 1; } });
  vm.runInContext(replayView.match(/function handleKeyDown\([\s\S]*?^}/m)[0], keys);
  const press = (code, target) => {
    let prevented = false;
    keys.handleKeyDown({ code, target, preventDefault() { prevented = true; } });
    return prevented;
  };
  assert.equal(press("Space", new Element("[role='tab']")), false);
  assert.equal(press("ArrowRight", new Element("[role='tab']")), false);
  assert.deepEqual([keys.played, keys.stepped], [0, 0]);
  assert.equal(press("Space", new Element("div")), true);
  assert.equal(keys.played, 1);
  keys.dialog = {};
  assert.equal(press("Space", new Element("button")), false, "an open dialog keeps its keys");
  assert.equal(keys.played, 1);
  keys.dialog = null;
  // These keep focus after a mouse use; playback keys still work.
  for (const id of ["#replay-seek", "#replay-speed", "#replay-round"]) {
    assert.equal(press("Space", new Element(id)), true, id);
    assert.equal(press("ArrowRight", new Element(id)), true, id);
    assert.equal(press("ArrowUp", new Element(id)), false, id);
  }
  assert.deepEqual([keys.played, keys.stepped], [4, 3]);
  assert.equal(press("Space", new Element("input")), false, "other fields keep their keys");
  assert.equal(press("Space", new Element(".metrics-scope")), false, "詳細指標 / グラフ is pressed with it");
  assert.equal(press("ArrowRight", new Element(".metrics-scope")), true);
  assert.deepEqual([keys.played, keys.stepped], [4, 4]);

  // A picked file that finishes reading after the handoff must not replace it.
  const importFile = replayView.slice(replayView.indexOf("async function importFile"), replayView.indexOf("function fail("));
  assert.match(importFile, /text = await file\.text\(\);[\s\S]*?\}\s*if \(id !== importId\) return undefined;/);
});

test("each match setting group names the execution path it belongs to", () => {
  const settings = markup.slice(markup.indexOf('class="match-settings"'), markup.indexOf('class="match-fields"'));
  assert.deepEqual([...settings.matchAll(/data-scope="([a-z]+)"/g)].map((match) => match[1]),
    ["execution", "both"]);
  for (const id of ["match-execution-note", "match-realtime-settings", "match-legacy-note", "match-legacy-settings",
    "match-turn-settings", "match-turn-match", "match-turn-order", "match-turn-note",
    "match-handicap-settings", "match-handicap-note", "match-stall-lock-note"])
    assert.ok(ids.has(id), id);
  const humanSettings = markup.slice(markup.indexOf('id="human-settings-fields"'), markup.indexOf('id="bot-settings-validation"'));
  assert.match(readFileSync(new URL("../cc2-gui/styles.css", import.meta.url), "utf8"),
    /\.bot-settings-fields\[hidden\] \{ display: none; \}/, "the 1P panel must stay hidden in a bot's dialog");
  // The dialog's three tabs each control one panel, and only the first is open.
  for (const [tab, panel, label] of [["handling", "human-handling-fields", "操作"], ["keys", "human-key-fields", "キー"],
    ["rules", "human-match-rules", "対局ルール"]]) {
    assert.match(humanSettings, new RegExp(`id="human-tab-${tab}"[^>]*role="tab"[^>]*aria-controls="${panel}"[^>]*>${label}<`));
    assert.match(humanSettings, new RegExp(`id="${panel}"[^>]*role="tabpanel"[^>]*${tab === "handling" ? '"' : " hidden"}>`));
  }
  assert.ok(humanSettings.indexOf('id="match-turn-settings"') < humanSettings.indexOf('id="match-handicap-settings"'));
  assert.ok(humanSettings.indexOf('id="match-handicap-garbage"') <
    humanSettings.indexOf('id="match-stall-lock"'), "the initial garbage comes before the stall rule");
  assert.doesNotMatch(settings, /match-turn-settings|match-handicap-settings|match-handicap-scope-note/);
  // One labelled pull-down, real time first and selected; the page as shipped shows the real-time settings alone.
  const path = settings.match(/<h3 class="group-name" id="match-path-name">実行方式<\/h3>\s*<div class="setting-path">\s*<select id="match-path" aria-labelledby="match-path-name" aria-describedby="match-execution-note">([\s\S]*?)<\/select>/);
  assert.ok(path !== null);
  assert.deepEqual([...path[1].matchAll(/<option value="(\w+)"[^>]*?( selected)?>([^<]+)</g)].map(([, value, selected, label]) => [value, selected !== undefined, label]),
    [["ttrm", true, "実時間 .ttrm"], ["json", false, "固定探索 .json"]]);
  assert.match(settings, /<input id="match-ttrm-compatible" type="checkbox" checked hidden>/);
  const blocks = ["match-path", "match-realtime-settings", "match-time-progression", "match-no-gravity", "match-network-delay", "match-network-delay-frames", "match-legacy-settings",
    "match-fair-comparison", "match-pre-lock-preview", "match-first-to", "match-first-to-count", "match-seed-fixed", "match-seed", "match-turns-limited", "match-max-turns"].map((id) => settings.indexOf(`id="${id}"`));
  assert.ok(blocks.every((at, index) => at > (blocks[index - 1] ?? 0)), "each setting stands in the block of its path");
  assert.match(settings, /id="match-realtime-settings">/);
  assert.match(settings, /id="match-legacy-settings" hidden>/);
  assert.match(markup.slice(markup.indexOf('id="bot-settings-dialog"'), markup.indexOf('id="help-dialog"')),
    /value="cancel" formmethod="dialog" formnovalidate/, "CANCEL must not be blocked by a live match-rule field");

  const notes = app.slice(app.indexOf("function renderExecutionScopeNotes"), app.indexOf("function syncMaxTurnsControl"));
  assert.doesNotMatch(notes, /match-handicap-settings.*dataset\.inactive|match-turn-settings.*dataset\.inactive/s);
  assert.doesNotMatch(notes, /match-handicap-scope-note|LEFT BOT に You \(1P\)/);
  // The scope has to be stated while the group is still usable, so no branch of
  // either note may fall back to an empty string.
  assert.doesNotMatch(notes, /: ""/);
});

test("the settings row opens and closes as one, and its bar keeps the values", () => {
  const tag = markup.match(/<details class="match-settings-disclosure"[^>]*>/);
  assert.ok(tag !== null, "the settings row is one disclosure");
  assert.doesNotMatch(tag[0], /\sopen[\s>]/, "the row ships closed");
  const inside = markup.slice(markup.indexOf('class="match-settings-disclosure"'), markup.indexOf('class="match-fields"'));
  assert.equal([...inside.matchAll(/<details/g)].length, 0, "the groups inside must not open one by one");
  assert.ok(ids.has("match-settings-state"));

  const notes = app.slice(app.indexOf("function renderExecutionScopeNotes"), app.indexOf("function syncMaxTurnsControl"));
  assert.match(notes, /elements\["match-settings-state"\]\.textContent = matchSettingsStateText\(inputMode\)/);
  const sheet = inside.slice(0, inside.indexOf("</details>"));
  for (const id of ["match-settings-state", "match-path"]) {
    assert.ok(sheet.includes(`id="${id}"`), id);
  }
  // One row starts, stops, steps and ends the match. Ending it drops the unsaved rounds, so it is the farthest from the run button.
  const row = inside.slice(inside.indexOf("</details>"));
  const order = ["match-reset", "match-restart-game", "match-step", "match-run"].map((id) => row.indexOf(`id="${id}"`));
  assert.ok(order.every((at, index) => at > (order[index - 1] ?? 0)), String(order));
  assert.equal(markup.match(/id="match-run"/g).length, 1);
  // The changing status belongs after the fields so it cannot push them down.
  const controls = markup.slice(markup.indexOf('class="match-controls"'), markup.indexOf('id="match-key-line"'));
  assert.ok(markup.indexOf('class="match-controls"') > markup.indexOf('id="match-right-field"'));
  for (const id of ["match-strip", "match-export-message"]) assert.ok(controls.includes(`id="${id}"`), id);
  assert.doesNotMatch(notes, /`ターン勝負|`初期ガベージ|`ストール判定/);
  assert.match(app, /elements\["human-match-rules"\]\.addEventListener\("change", syncHumanMatchRuleSummary\)/);
  // A closed row must not take its state with it, so every control refreshes it.
  assert.match(app, /elements\["match-settings"\]\.addEventListener\("input", \(\) => renderExecutionScopeNotes\(\)\)/);
});

test("the series score replaces the VS mark and shows draws only once one happens", () => {
  assert.ok(!ids.has("match-summary"), "the separate result line must not come back");
  const score = markup.slice(markup.indexOf('id="match-score"'), markup.indexOf('id="match-right-name"'));
  assert.match(score, /id="match-score-vs">VS</);
  for (const id of ["match-score-wins", "match-score-first-to", "match-score-draws"])
    assert.match(score, new RegExp(`id="${id}" hidden`), id);
  const render = app.slice(app.indexOf("function renderMatchSummary"), app.indexOf("/* The 1P rules that keep"));
  assert.match(render, /elements\["match-score-vs"\]\.hidden = started;/);
  assert.match(render, /elements\["match-score-draws"\]\.hidden = !started \|\| matchSeries\.draws === 0;/);
  assert.match(render, /matchSeries\.leftWins\} - \$\{matchSeries\.rightWins/);
  const startFailure = app.slice(app.indexOf("開始できませんでした"), app.indexOf("開始できませんでした") + 400);
  assert.match(startFailure, /matchSeries = null;\s*renderMatchSummary\(\);/, "a failed start clears the result line");
});
