/**
 * The record a finished round leaves, and the text report of a match made from those records.
 *
 * Pure functions: the page passes in everything they use. The report holds the match, the bots and the build, and nothing
 * about the device or the person in front of it.
 */

import { DETAIL_METRICS, formatInputExecutionTooltip, formatMetric, inputExecutionSource } from "./field-render.mjs";
import { calculatePlayerMetrics, playerStats, sumPlayerStats } from "./player-metrics.mjs";

const SIDES = Object.freeze(["left", "right"]);

/* The match settings as the settings sheet names them, by their path in the config. One that is not here goes by its key. */
const CONFIG_LABELS = Object.freeze({
  left: "LEFT",
  right: "RIGHT",
  seed: "SEED",
  maxTurns: "手数上限",
  firstTo: "先取（FT）",
  singleRound: "1戦のみ",
  timeProgression: "時間で加速",
  noGravity: "重力なし",
  networkDelay: "攻撃送信の遅延（frame）",
  fairComparison: "公平比較",
  preLockPreview: "置く前の表示",
  "stallLock.enabled": "ストール判定",
  "stallLock.pps": "ストール判定の下限 PPS",
  "stallLock.penalty": "ストール判定の罰則",
  "handicap.enabled": "1P の初期ガベージ",
  "turnMatch.enabled": "ターン勝負",
  "turnMatch.order": "ターン勝負の手番",
});

/* Names for items of the execution info, by path. One that is not here goes by its key. */
const EXECUTION_LABELS = Object.freeze({
  lastFallback: "直近の代替",
  noInputResponses: "入力なしの応答",
  championReranks: "次のミノの先読みを使わなかった判断",
  championSpeculations: "次のミノの先読み",
  championSpeculationHits: "次のミノの先読みが使えた判断",
  pathBudgetWaits: "経路の予算切れ",
  incomingChanges: "せり上がり量の更新",
  incomingStaleAdoptions: "古いせり上がり量のまま置いた手",
  fallbackReasons: "代替の理由",
  paceAlignAttempts: "PPS 期限に合わせる計画の試行",
  paceAlignedStarts: "PPS 期限に合わせる計画の採用",
  earlyLocks: "PPS期限より早い接地",
  "network.timeShortened": "自然接地に合わせて先読みを短くした回数",
  "network.noKeyLocks.searching": "入力なしの自然接地・先読みの答え待ち",
  "network.noKeyLocks.planning": "入力なしの自然接地・経路の計画中",
  "network.noKeyLocks.lapsed": "入力なしの自然接地・計画が間に合わず失効",
  "network.noKeyLocks.noMove": "入力なしの自然接地・置ける手なし",
  "network.noKeyLocks.unreached": "入力なしの自然接地・届く置き場所なし",
  "network.noKeyLocks.other": "入力なしの自然接地・その他",
  "network.skippedMoves": "網の手のうち接地できない手",
});

/** Every parameter of a bot with the value it plays with: `parameters` leaves out an opt-in that is still at its default. */
export function expandParameters(definition, parameters = {}) {
  return (definition?.parameters ?? []).map(({ key, label, suffix, defaultValue }) =>
    ({ key, label, value: parameters[key] ?? defaultValue, defaultValue, ...(suffix === undefined ? {} : { suffix }) }));
}

/** What the report keeps of a round, from its last view. A side whose view has no counts has `stats: null`. */
export function createRoundRecord(view, { config, seed, definitions }) {
  return {
    seed,
    winner: view.outcome.winnerBotId ?? null,
    reason: view.outcome.reason ?? null,
    turns: view.turnNumber,
    sides: Object.fromEntries(SIDES.map((side) => {
      const bot = view.bots.find(({ id }) => id === side);
      return [side, {
        stats: playerStats(bot, view.clock?.logicalFrame),
        execution: bot === undefined ? null : structuredClone(inputExecutionSource(bot)),
        parameters: expandParameters(definitions[config[side]], config[`${side}Parameters`]),
      }];
    })),
  };
}

/**
 * The whole report. `records` are those of the finished rounds in order, `names` and `labels` the short and the full bot
 * names by side, `score` is `{ left, right, draws }`, and `build` what scripts/build-pages.mjs wrote into the page, or null
 * on the local server.
 */
export function buildMatchReport({ date, build, config, names, labels, score, records }) {
  const winner = SIDES.find((side) => score[side] >= config.firstTo) ?? null;
  const drawn = winner === null && config.singleRound === true && records.length > 0;
  const side = (id) => `${id.toUpperCase()} ${names[id]}`;
  return [
    "# 対戦の記録",
    "",
    "## 版",
    `日時: ${date.toISOString()}`,
    ...buildLines(build),
    ...SIDES.map((id) => `${id.toUpperCase()}: ${labels[id]}`),
    "",
    "## 対局設定",
    ...configLines(config),
    "",
    "## bot 設定",
    ...SIDES.flatMap((id) => parameterLines(side(id), config[id], records.map((record) => record.sides[id].parameters))),
    "",
    "## マッチ結果",
    `スコア: ${names.left} ${score.left} - ${score.right} ${names.right}${score.draws > 0 ? `（引き分け ${score.draws}）` : ""}`,
    `勝者: ${drawn ? "引き分け" : winner === null ? "未決着" : side(winner)}`,
    `終わったラウンド: ${records.length}`,
    ...SIDES.flatMap((id) => {
      const counted = records.map((record) => record.sides[id].stats).filter((stats) => stats !== null);
      const missing = records.length - counted.length;
      return statsLines(`${side(id)}${missing > 0 && counted.length > 0 ? `（記録のない ${missing} ラウンドを除く）` : ""}`, sumPlayerStats(counted));
    }),
    "",
    "## ラウンド結果",
    ...records.flatMap((record, index) => [
      `### ラウンド${index + 1}`,
      `勝者: ${record.winner === null ? "引き分け" : side(record.winner)}`,
      `終わった理由: ${reasonText(record.reason)}`,
      `SEED: ${record.seed}`,
      `手数: ${record.turns}`,
      ...SIDES.flatMap((id) => statsLines(side(id), record.sides[id].stats)),
      "",
    ]),
    "## bot 動作情報",
    ...records.flatMap((record, index) => SIDES.flatMap((id) =>
      [`### ラウンド${index + 1} ${side(id)}`, ...executionLines(record.sides[id].execution), ""])),
  ].join("\n");
}

function buildLines(build) {
  if (build === null) return ["ビルド: local"];
  return [
    `ビルド: ${build.app}`,
    `worker: ${build.worker}`,
    `NN の資産: ${build.nn ?? "なし"}`,
    ...Object.entries(build.wasm).map(([name, sha256]) => `WASM ${name}: ${sha256}`),
  ];
}

/** Which turn of a replay each side of a match starts from. Whose replay it is stands nowhere. */
export function startPositionText(positions) {
  return SIDES.map((side) => `${side.toUpperCase()} ${positions[side] === null ? "空の盤面" : `${positions[side].turn}手目`}`).join(" · ");
}

function configLines({ leftParameters, rightParameters, ttrmCompatible, naturalGravity, startPositions, ...config }) {
  // `naturalGravity` is in the config only while NO GRAVITY is ON, and `startPositions` only in a match from the scene of a replay.
  return [`実行方式: ${ttrmCompatible ? "実時間 .ttrm" : "固定探索 .json"}`,
    ...(startPositions === undefined ? [] : [`開始局面: ${startPositionText(startPositions)}`]),
    ...leaves({ ...config, noGravity: naturalGravity === false }).map(([path, value]) => `${CONFIG_LABELS[path] ?? path}: ${valueText(value)}`)];
}

/* A side's settings, and again from each round that was played with other ones: a MULTITHREAD that cannot start is turned
   OFF for the rounds after it. */
function parameterLines(title, type, rounds) {
  return rounds.flatMap((parameters, index) => {
    if (index > 0 && JSON.stringify(parameters) === JSON.stringify(rounds[index - 1])) return [];
    return [`### ${title}${index === 0 ? "" : `（ラウンド${index + 1}から）`}`, `種類: ${type}`,
      ...(parameters.length === 0 ? ["設定項目なし"] : parameters.map(({ key, label, value, defaultValue, suffix }) =>
        `${label}（${key}）: ${valueText(value)}${suffix === undefined ? "" : ` ${suffix}`}${value === defaultValue ? "" : `（既定 ${valueText(defaultValue)}）`}`))];
  });
}

function statsLines(title, stats) {
  if (stats === null) return [`${title}: 記録なし`];
  const metrics = calculatePlayerMetrics(stats);
  return [
    title,
    `置いた手: ${stats.pieces} / ATK: ${stats.attack} / CNL: ${stats.cancelled} / SENT: ${stats.sent} / RECV: ${stats.received}`
      + ` / 消したせり上がり: ${stats.garbageCleared} / 時間: ${metrics.seconds.toFixed(1)}秒（${stats.elapsedFrames}f）`,
    DETAIL_METRICS.map(([label, key, digits]) => `${label}: ${formatMetric(metrics[key], digits)}`).join(" / "),
  ];
}

function reasonText(reason) {
  if (reason === null) return "なし";
  const name = /top-?out/.test(reason) ? "トップアウト" : reason === "no-suggested-move" ? "手なし" : null;
  return name === null ? reason : `${name}（${reason}）`;
}

function executionLines(execution) {
  if (execution === null) return ["記録なし"];
  // Every item, those of the tooltip's text included: that text gives some of them only as part of a sum or a rate.
  const items = leaves(execution).map(([path, value]) =>
    `${EXECUTION_LABELS[path] === undefined ? path : `${EXECUTION_LABELS[path]}（${path}）`}: ${valueText(value)}`);
  return [formatInputExecutionTooltip(execution), `全項目: ${items.join(" / ")}`];
}

/** The values inside nested objects as `[path, value]`. An empty object and an array count as one value. */
function leaves(owner, prefix = "") {
  return Object.entries(owner).flatMap(([key, value]) =>
    value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0
      ? leaves(value, `${prefix}${key}.`) : [[`${prefix}${key}`, value]]);
}

function valueText(value) {
  if (typeof value === "boolean") return value ? "ON" : "OFF";
  if (value === null || value === undefined) return "なし";
  if (Array.isArray(value)) return JSON.stringify(value, (_, item) => (typeof item === "string" ? withoutPaths(item) : item));
  if (typeof value === "object") return "なし";
  return withoutPaths(String(value));
}

/* The message of an error on the local server can name a file, and with it the folder of a person. */
function withoutPaths(text) {
  return text.replace(/(?:[a-z]+:[\\/]|\/(?:home|Users)\/)[^'"\n]*/giu, "（パス）");
}
