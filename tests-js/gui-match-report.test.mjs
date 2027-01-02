// The record of a finished round and the text report made from it (cc2-gui/match-report.mjs), and the page's use of both.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import { formatInputExecutionTooltip } from "../cc2-gui/field-render.mjs";
import { buildMatchReport, createRoundRecord, expandParameters } from "../cc2-gui/match-report.mjs";
import { calculatePlayerMetrics, sumPlayerStats } from "../cc2-gui/player-metrics.mjs";
import { BOT_PARAMETER_DEFINITIONS, EXPERIMENTAL_BOT_PARAMETER_DEFINITIONS, defaultBotParameters, normalizeBotParameters } from "../src-js/bot-parameters.mjs";
import { createGuiInputMatchHandlers } from "../src-js/gui-input-match.mjs";
import { createGuiRequestHandlers } from "../src-js/gui-request-handlers.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const source = read("../cc2-gui/app.mjs");
const definitions = { ...BOT_PARAMETER_DEFINITIONS, ...EXPERIMENTAL_BOT_PARAMETER_DEFINITIONS };
const NETWORK = "nn-screen-o", CHAMPION = "cc2-s2-champion";

const config = (more = {}) => ({
  left: NETWORK, right: CHAMPION,
  leftParameters: { ...normalizeBotParameters(NETWORK, { visits: 800 }) },
  rightParameters: { ...normalizeBotParameters(CHAMPION, { lowPpsBoostEnabled: true }) },
  fairComparison: false, ttrmCompatible: true, seed: 42, maxTurns: null, firstTo: 2, preLockPreview: false, timeProgression: true,
  stallLock: { enabled: false, pps: null, penalty: null }, handicap: { enabled: false }, turnMatch: { enabled: false, order: "human-first" },
  ...more,
});
const execution = (more = {}) => ({ plannedLocks: 12, fallbackLocks: 2, naturalLocks: 1, lastFallback: null, publicStateMismatches: 0, lateResponses: 0,
  replans: 0, noInputResponses: 7, resolutionOutcomes: { preferred: 14, fallback: 2, notFound: 1, stale: 0 }, pacedLocks: 12, deadlineExceededLocks: 1, ...more });
const stats = (turns, attack, garbageCleared) => ({ turns, attack, garbageCancelled: 3, garbageSent: attack - 3, garbageReceived: 5, garbageCleared });
const view = ({ winner = "left", frames = 3600, left, right }) => ({ turnNumber: 61, clock: { logicalFrame: frames },
  outcome: { complete: true, winnerBotId: winner, reason: "top-out" },
  bots: [{ id: "left", type: NETWORK, ...left }, { id: "right", type: CHAMPION, ...right }] });
const report = (records, matchConfig = config(), more = {}) => buildMatchReport({ date: new Date("2027-01-01T03:04:05Z"), build: null, config: matchConfig,
  names: { left: "Nold", right: "Sold" }, labels: { left: "Nold（実験）", right: "Sold (current champion)" }, score: { left: 1, right: 1, draws: 0 }, records, ...more });
const record = (roundView, seed = 42, matchConfig = config()) => createRoundRecord(roundView, { config: matchConfig, seed, definitions });
const plain = (value) => JSON.parse(JSON.stringify(value));

const first = view({ frames: 3600, left: { stats: stats(60, 30, 4), inputExecution: execution({ earlyLocks: 5, network: { backend: "WASM", moves: 4, visits: 400,
  lastVisits: 90, timeCuts: 2, searchMs: 80, cancelled: 1, assumedScreens: 0, noInput: { hold: 0, unplayable: 0, candidates: 0, unreached: 1 }, skippedMoves: 6, timeShortened: 8,
  noKeyLocks: { searching: 3, planning: 1, lapsed: 2, noMove: 0, unreached: 4, other: 0 } }, fallbackReasons: {}, later: { counter: 9 } }) },
right: { stats: stats(61, 20, 0), inputExecution: execution() } });
const second = view({ winner: "right", frames: 1200, left: { stats: stats(18, 4, 9), inputExecution: execution({ plannedLocks: 3 }) },
  right: { stats: stats(20, 16, 1), inputExecution: execution() } });

test("the report holds every match setting, every round and the match's own figures", () => {
  const text = report([record(first), record(second, 43)]);
  const sections = ["## 版", "## 対局設定", "## bot 設定", "## マッチ結果", "## ラウンド結果", "## bot 動作情報"].map((heading) => text.indexOf(`\n${heading}\n`));
  assert.ok(sections.every((at, index) => at > (sections[index - 1] ?? 0)), "the sections are there, in this order");
  for (const line of ["日時: 2027-01-01T03:04:05.000Z", "ビルド: local", "LEFT: Nold（実験）", "RIGHT: Sold (current champion)",
    "実行方式: 実時間 .ttrm", `LEFT: ${NETWORK}`, `RIGHT: ${CHAMPION}`, "公平比較: OFF", "SEED: 42", "手数上限: なし", "先取（FT）: 2", "置く前の表示: OFF", "時間で加速: ON", "重力なし: OFF",
    "ストール判定: OFF", "ストール判定の下限 PPS: なし", "ストール判定の罰則: なし", "1P の初期ガベージ: OFF", "ターン勝負: OFF", "ターン勝負の手番: human-first",
    "スコア: Nold 1 - 1 Sold", "勝者: 未決着", "終わったラウンド: 2", "### ラウンド1", "### ラウンド2", "勝者: LEFT Nold", "勝者: RIGHT Sold", "終わった理由: トップアウト（top-out）", "SEED: 43"]) {
    assert.ok(text.includes(`\n${line}\n`), line);
  }
  // A setting this module has no name for is there by its key.
  assert.match(report([record(first)], config({ naturalGravity: false, added: { later: 3 } })), /\n重力なし: ON\n/);
  assert.match(report([record(first)], config({ added: { later: 3 } })), /\nadded\.later: 3\n/);
  assert.match(report([record(first)], config({ networkDelay: 29 })), /\n攻撃送信の遅延（frame）: 29\n/);
  assert.doesNotMatch(text, /攻撃送信の遅延/);
  // A match of one round is decided by it, also where nobody won.
  const drawn = report([record(view({ winner: null }))], config({ firstTo: 1, singleRound: true }), { score: { left: 0, right: 0, draws: 1 } });
  assert.match(drawn, /\n1戦のみ: ON\n/);
  assert.match(drawn, /## マッチ結果\nスコア: Nold 0 - 0 Sold（引き分け 1）\n勝者: 引き分け\n/);

  // The match's figures come from the sums, which here are no mean of the rounds.
  const counts = { pieces: 78, attack: 34, garbageCleared: 13, elapsedFrames: 4800 };
  const match = calculatePlayerMetrics(counts), rounds = [first, second].map((round) => record(round).sides.left.stats).map(calculatePlayerMetrics);
  assert.notEqual(match.cheeseIndex.toFixed(2), ((rounds[0].cheeseIndex + rounds[1].cheeseIndex) / 2).toFixed(2));
  const result = text.slice(sections[3], sections[4]);
  assert.match(result, /\nLEFT Nold\n置いた手: 78 \/ ATK: 34 \/ CNL: 6 \/ SENT: 28 \/ RECV: 10 \/ 消したせり上がり: 13 \/ 時間: 80\.0秒（4800f）\n/);
  for (const [label, value] of [["APM", match.apm.toFixed(2)], ["PPS", match.pps.toFixed(2)], ["VS", match.vs.toFixed(2)], ["Cheese Index", match.cheeseIndex.toFixed(2)], ["Est. TR", match.estTr.toFixed(1)]]) {
    assert.match(result, new RegExp(`${label.replace(".", "\\.")}: ${value.replace(".", "\\.")}( /|\\n)`), label);
  }
  for (const round of rounds) assert.ok(text.slice(sections[4], sections[5]).includes(`APM: ${round.apm.toFixed(2)} / PPS: ${round.pps.toFixed(2)} /`));
});

test("the report shows changed settings with their default, and unchanged ones, opt-ins left out of the config included", () => {
  const text = report([record(first)]);
  assert.match(text, /\nVISITS（visits）: 800 visits（既定 2000）\n/);
  assert.match(text, /\nTHINK TIME LIMIT（thinkMs）: 500 ms\n/);
  assert.equal(Object.hasOwn(config().rightParameters, "multithreadEnabled"), false, "left out while it is at its default");
  assert.match(text, /\nMULTITHREAD（multithreadEnabled）: OFF\n/);
  assert.match(text, /\nLOW PPS BOOST（lowPpsBoostEnabled）: ON（既定 OFF）\n/);
  for (const [type, side] of [[NETWORK, "left"], [CHAMPION, "right"]]) {
    for (const { key } of definitions[type].parameters) assert.ok(text.includes(`（${key}）: `), `${side} ${key}`);
    assert.deepEqual(expandParameters(definitions[type], defaultBotParameters(type)).map(({ value }) => value), definitions[type].parameters.map(({ defaultValue }) => defaultValue));
  }
  // A fraction is given in full, in a match setting and in a bot's.
  const fractions = config({ stallLock: { enabled: true, pps: 0.1004, penalty: "penalty-line" }, rightParameters: { ...normalizeBotParameters(CHAMPION, { pps: 1.23456 }) } });
  assert.match(report([record(first, 42, fractions)], fractions), /\nストール判定の下限 PPS: 0\.1004\n[\s\S]*\nPPS LIMIT（pps）: 1\.23456 pieces\/s（既定 1）\n/);
  // Settings that changed between two rounds are given for both; a person has none.
  const later = report([record(first), record(second, 43, config({ rightParameters: { ...defaultBotParameters(CHAMPION) } }))]);
  assert.match(later, /\n### RIGHT Sold\n[\s\S]*LOW PPS BOOST（lowPpsBoostEnabled）: ON[\s\S]*\n### RIGHT Sold（ラウンド2から）\n[\s\S]*LOW PPS BOOST（lowPpsBoostEnabled）: OFF\n/);
  assert.doesNotMatch(later, /LEFT Nold（ラウンド2から）/);
  assert.match(report([record(first, 42, config({ left: "human", leftParameters: {} }))], config({ left: "human", leftParameters: {} })), /\n種類: human\n設定項目なし\n/);
});

test("the execution info is the tooltip's text and, by label or key, every item", () => {
  const text = report([record(first), record(second)]);
  for (const round of [first, second]) for (const bot of round.bots) assert.ok(text.includes(`\n${formatInputExecutionTooltip(bot.inputExecution)}\n`));
  const [, left] = /### ラウンド1 LEFT Nold\n[\s\S]*?\n全項目: (.*)\n/.exec(text);
  const items = left.split(" / ");
  for (const item of ["PPS期限より早い接地（earlyLocks）: 5", "自然接地に合わせて先読みを短くした回数（network.timeShortened）: 8",
    "入力なしの自然接地・先読みの答え待ち（network.noKeyLocks.searching）: 3", "入力なしの自然接地・経路の計画中（network.noKeyLocks.planning）: 1",
    "入力なしの自然接地・計画が間に合わず失効（network.noKeyLocks.lapsed）: 2", "入力なしの自然接地・置ける手なし（network.noKeyLocks.noMove）: 0",
    "入力なしの自然接地・届く置き場所なし（network.noKeyLocks.unreached）: 4", "入力なしの自然接地・その他（network.noKeyLocks.other）: 0", "later.counter: 9", "代替の理由（fallbackReasons）: なし",
    "plannedLocks: 12", "fallbackLocks: 2", "resolutionOutcomes.preferred: 14", "network.backend: WASM", "入力なしの応答（noInputResponses）: 7", "網の手のうち接地できない手（network.skippedMoves）: 6"]) assert.ok(items.includes(item), item);
  // The record is a copy: what the next round counts does not reach it.
  const kept = record(first);
  first.bots[0].inputExecution.earlyLocks = 99;
  assert.equal(kept.sides.left.execution.earlyLocks, 5);
  first.bots[0].inputExecution.earlyLocks = 5;
});

test("a fixed-search match reports the RG / RG-CB lines of its tooltip", () => {
  const rg = { mode: "rg-cb", auto: "rg-cb-untimed", decisions: 14, applicable: 11, changed: 3, cbInvoked: 5, cbChanged: 1, ms: 700, perMoveBudget: { half: 4, same: 5, double: 5 } };
  const fixed = config({ ttrmCompatible: false, left: CHAMPION, leftParameters: defaultBotParameters(CHAMPION) });
  const text = report([record(view({ left: { type: CHAMPION, stats: stats(60, 30, 4), rg }, right: { type: "cc2-raw", stats: stats(61, 20, 0) } }), 42, fixed)], fixed);
  assert.match(text, /\n実行方式: 固定探索 \.json\n/);
  assert.ok(text.includes(`\n${formatInputExecutionTooltip({ matchRg: rg })}\n全項目: matchRg.mode: rg-cb / matchRg.auto: rg-cb-untimed / matchRg.decisions: 14 / matchRg.applicable: 11 / `));
  assert.match(text, /### ラウンド1 RIGHT Sold\n記録なし\n/);
});

test("a side without counts is no record, and stays out of the match's sums", () => {
  const text = report([record(view({ left: {}, right: { stats: stats(61, 20, 0) } })), record(second)]);
  assert.match(text, /\nLEFT Nold: 記録なし\n/);
  assert.match(text, /\nLEFT Nold（記録のない 1 ラウンドを除く）\n置いた手: 18 /);
  assert.equal(sumPlayerStats([]), null);
  assert.match(report([record(view({ left: {}, right: {} }))]), /## マッチ結果[\s\S]*LEFT Nold: 記録なし\nRIGHT Sold: 記録なし\n/);
});

test("the report names the hosted build, and neither the device nor a path of the local server", () => {
  const failed = view({ left: { stats: stats(1, 0, 0), inputExecution: execution({ ppsBandAuto: "fallback",
    ppsBandFallback: { atTurn: 3, reason: "cannot open D:\\people\\someone\\spike.wasm" }, notes: ["D:\\people\\someone\\a b.wasm", 2] }) }, right: { stats: stats(1, 0, 0) } });
  const text = report([record(failed)], config(), { build: { app: "0123456789ab", worker: "abcdef012345", nn: null, wasm: { cold_clear_2_s2: "ff00" } } });
  assert.match(text, /\nビルド: 0123456789ab\nworker: abcdef012345\nNN の資産: なし\nWASM cold_clear_2_s2: ff00\n/);
  assert.match(text, /ppsBandFallback\.reason: cannot open （パス）/);
  assert.match(text, /notes: \["（パス）",2\]/);
  assert.doesNotMatch(text, /someone/);
  assert.doesNotMatch(read("../cc2-gui/match-report.mjs"), /navigator|userAgent/);
});

test("the views of both execution paths give a record with counts", async () => {
  const fixed = createGuiRequestHandlers({ cc2: { propose: async () => assert.fail("no move is asked for"), closeSessions: async () => {} } });
  const input = createGuiInputMatchHandlers({ runtime: { closeSessions: async () => {} } });
  for (const [handlers, path] of [[fixed, "/api/match/start"], [input, "/api/input-match/start"]]) {
    const { status, body } = await handlers.handle({ method: "POST", path, body: { left: "cc2-s2-f14", right: "cc2-s2-f14", seed: 42, maxTurns: null } });
    assert.equal(status, 200, JSON.stringify(body));
    const kept = record(body, 42, { left: "cc2-s2-f14", right: "cc2-s2-f14" });
    for (const side of ["left", "right"]) {
      assert.deepEqual(kept.sides[side].stats, { pieces: 0, attack: 0, cancelled: 0, sent: 0, received: 0, garbageCleared: 0, elapsedFrames: 0 }, `${path} ${side}`);
    }
  }
});

/* The shipped functions of the page that end a round, save it and report it, on a small stand-in page. */
function page({ ttrmCompatible, more = {} }) {
  const nothing = () => {};
  const nodes = new Map();
  const elements = new Proxy({}, { get: (_, id) => {
    if (!nodes.has(id)) nodes.set(id, { dataset: {}, attributes: {}, setAttribute(name, value) { this.attributes[name] = value; } });
    return nodes.get(id);
  } });
  const names = ["finishSeriesGame", "roundRecord", "saveMatchReplay", "saveMatchTtrm", "matchReplayDocument", "aggregateInputTtrm", "copyMatchReport", "pageBuild",
    "renderMatchSaveButton", "setMatchExportButton", "selectedExportFormat", "inputModeActive", "inputReplayBlockingRule", "ttrmSaveBlockedReason",
    "replayOpenBlockedReason", "matchSeriesWinner", "sideName", "setMatchExportMessage"];
  const context = vm.createContext({
    elements, performance, structuredClone, Blob, setTimeout: nothing, Date, saved: [], copied: [], files: [], build: undefined,
    URL: { createObjectURL: (blob) => { context.saved.push(blob); return "blob:"; }, revokeObjectURL: nothing },
    document: { createElement: () => ({ click() { context.files.push(this.download); } }), querySelector: () => context.build },
    navigator: { clipboard: { writeText: async (text) => { context.copied.push(text); } } },
    buildMatchReport, createRoundRecord, BOT_PARAMETER_DEFINITIONS, EXPERIMENTAL_BOT_PARAMETER_DEFINITIONS,
    MATCH_REPLAY_SCHEMA: "schema", INPUT_EXECUTION_PROFILE: "profile",
    matchEvaluations: { left: { unit: "score", points: [[1, 0, -4242]] }, right: null },
    matchSeries: { config: config({ ttrmCompatible, ...more }), completed: 0, leftWins: 0, rightWins: 0, draws: 0, totalTurns: 0, rounds: [], roundRecords: [], roundEvaluations: [],
      replayMeta: { match: { seed: 42 } }, currentSeed: 42 },
    matchGeneration: 1, matchRunning: true, matchAutoplay: false, matchStopped: false, matchRoundFinalization: null, matchSaveInFlight: false, matchClock: {},
    human: null, lastMatchView: { turnNumber: 61 }, setMatchClockRunning: (clock) => clock, selectedHumanSide: () => null,
    finalizeCurrentRound: async () => (ttrmCompatible ? { executedTtrm: { text: JSON.stringify({ version: 1, users: [], replay: { rounds: [] } }) } } : { turns: [1, 2] }),
    matchPlayerNames: () => ({ left: "Nold", right: "Sold" }), botLabelFor: (type) => definitions[type].label, roundResultLabel: () => null,
    ...Object.fromEntries(["cancelHumanMatchBotStep", "cancelInputPump", "clearInputEvents", "stopHumanPlay", "setMatchSettingsDisabled", "renderMatchRunButton",
      "renderMatchSummary", "playRoundResultSound", "renderMatchStrip"].map((name) => [name, nothing])),
  });
  for (const name of names) vm.runInContext(source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, "m"))[0], context, { filename: name });
  return context;
}
async function play(app, roundView) {
  app.matchRunning = true;
  await app.finishSeriesGame(roundView);
  await app.matchRoundFinalization;
}

test("a finished round stays readable, and the saved files hold nothing of its record", async () => {
  const json = page({ ttrmCompatible: false });
  await play(json, first);
  json.matchSeries.currentSeed = 43;
  await play(json, second);
  assert.deepEqual(plain(json.matchSeries.roundRecords.map(({ seed, winner, sides }) => [seed, winner, sides.left.stats.pieces, sides.left.execution.plannedLocks])),
    [[42, "left", 60, 12], [43, "right", 18, 3]]);
  assert.equal(await json.saveMatchReplay(), true);
  assert.equal(await json.saved[0].text(), JSON.stringify({ $schema: "schema",
    meta: { gamemode: "s2-bot-match", match: { seed: 42 }, origin: "s2-bot-match/1", version: 1, parseMs: 0 },
    rounds: [{ turns: [1, 2], index: 0 }, { turns: [1, 2], index: 1 }] }, null, 2));

  const ttrm = page({ ttrmCompatible: true });
  await play(ttrm, first);
  assert.equal(await ttrm.saveMatchTtrm(), true);
  const withRecords = await ttrm.saved[0].text();
  ttrm.matchSeries.roundRecords = [];
  assert.equal(await ttrm.saveMatchTtrm(), true);
  assert.equal(await ttrm.saved[1].text(), withRecords);
  assert.doesNotMatch(withRecords, /plannedLocks|visits/);
});

test("the text is copied in every kind of match, also where .ttrm cannot be saved", async () => {
  for (const [ttrmCompatible, more] of [[false, {}], [true, {}], [false, { turnMatch: { enabled: true, order: "human-first" } }], [true, { turnMatch: { enabled: true, order: "human-first" } }],
    [true, { stallLock: { enabled: true, pps: 2, penalty: "penalty-line" } }], [true, { handicap: { enabled: true } }]]) {
    const app = page({ ttrmCompatible, more }), button = app.elements["match-copy-report"], name = JSON.stringify([ttrmCompatible, more]);
    app.renderMatchSaveButton();
    assert.deepEqual([button.hidden, button.disabled], [false, true], "the score is there, with nothing to report before a round has ended");
    await play(app, first);
    app.renderMatchSaveButton();
    assert.deepEqual([button.hidden, button.disabled, button.attributes["aria-disabled"]], [false, false, "false"], name);
    assert.equal(app.elements["match-save-replay"].attributes["aria-disabled"], String(ttrmCompatible && Object.keys(more).length > 0), name);
    await app.copyMatchReport();
    assert.match(app.copied[0], /スコア: Nold 1 - 0 Sold\n[\s\S]*### ラウンド1\n/);
    assert.deepEqual([app.elements["match-export-message"].dataset.state, app.elements["match-export-message"].textContent, app.files.length],
      ["saved", "対戦結果をコピーしました（1ラウンド）", 0]);
  }
});

test("a clipboard the page cannot write to gives a .txt file with the same text", async () => {
  for (const clipboard of [{ writeText: async () => { throw new Error("denied"); } }, undefined]) {
    const app = page({ ttrmCompatible: true });
    app.navigator = { clipboard };
    app.build = { content: JSON.stringify({ app: "0123456789ab", worker: "w", nn: "n", wasm: {} }) };
    await play(app, first);
    await app.copyMatchReport();
    assert.match(app.files[0], /^s2-match-report-42-\d{8}T\d{6}Z\.txt$/);
    assert.match(await app.saved[0].text(), /^# 対戦の記録\n[\s\S]*ビルド: 0123456789ab\n/);
    assert.equal(app.elements["match-export-message"].textContent, `コピーできなかったので、ファイルに保存しました: ${app.files[0]}（1ラウンド）`);
  }
  const broken = page({ ttrmCompatible: true });
  await play(broken, first);
  broken.build = { content: "{" };
  await broken.copyMatchReport();
  assert.equal(broken.elements["match-export-message"].dataset.state, "failed");
});

test("the page, the build and the publication list have the report", () => {
  const markup = read("../cc2-gui/index.html");
  // The report is for the developers, so the score is its button and no other one names it.
  const score = markup.slice(markup.indexOf('id="match-copy-report"'));
  assert.match(score.slice(0, score.indexOf("</button>")), /type="button" disabled>\s*<span class="match-score-action">対戦結果をコピー<\/span>[\s\S]*id="match-score-wins"/);
  assert.equal(markup.split("match-copy-report").length, 2);
  assert.match(source, /elements\["match-copy-report"\]\.addEventListener\("click", \(event\) => \{\s*if \(elements\["match-copy-report"\]\.getAttribute\("aria-disabled"\) === "true"\) return;[\s\S]{0,200}?\.blur\(\);\s*copyMatchReport\(\);/);
  assert.match(read("../scripts/build-pages.mjs"), /<meta name="s2-build" content="/);
  assert.match(source, /querySelector\('meta\[name="s2-build"\]'\)/);
  assert.doesNotMatch(markup, /s2-build/, "the local server's page names no build");
  const publication = read("../scripts/publication-closure.mjs");
  assert.match(publication.slice(publication.indexOf("const sharedBrowserModules"), publication.indexOf("const fixedAssets")), /"cc2-gui\/match-report\.mjs"/);
});
