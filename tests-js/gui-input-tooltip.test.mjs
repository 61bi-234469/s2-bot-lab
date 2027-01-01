import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { formatInputExecutionTooltip, inputExecutionSource, renderGarbageGauge } from "../cc2-gui/field-render.mjs";

const app = readFileSync(new URL("../cc2-gui/app.mjs", import.meta.url), "utf8");
const styles = readFileSync(new URL("../cc2-gui/styles.css", import.meta.url), "utf8");

test("garbage gauge preserves attack boundaries, row scale and overflow count", t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  globalThis.document = { createElement: () => ({ className: "", style: {} }) };
  t.after(() => { if (original) Object.defineProperty(globalThis, "document", original); else delete globalThis.document; });
  const container = { dataset: {}, replaceChildren(...children) { this.children = children; }, setAttribute(_name, value) { this.label = value; } };
  renderGarbageGauge(container, [{ amount: 4 }, { amount: 2 }], "right");
  assert.match(container.label, /6 rows in 2 attacks/);
  assert.equal(container.dataset.tankable, "6");
  assert.deepEqual(container.children.map(child => child.style.gridRow), ['17 / span 4', '15 / span 2']);
  renderGarbageGauge(container, [3, 3, 4].map(amount => ({ amount })), 'right');
  assert.deepEqual(container.children.map(child => child.style.gridRow), ['18 / span 3', '15 / span 3', '11 / span 4']);
  renderGarbageGauge(container, [18, 4, 2].map(amount => ({ amount })), 'right');
  assert.deepEqual(container.children.map(child => child.style.gridRow), ['3 / span 18', '1 / span 2']);
  assert.equal(container.dataset.pending, '24');
  renderGarbageGauge(container, [], 'right');
  assert.equal(container.children.length, 0);
});

test("garbage gauge renders immature packets transparent and keeps amount-only packets solid", t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  globalThis.document = { createElement: () => ({ className: "", style: {} }) };
  t.after(() => { if (original) Object.defineProperty(globalThis, "document", original); else delete globalThis.document; });
  const container = { dataset: {}, replaceChildren(...children) { this.children = children; }, setAttribute(_name, value) { this.label = value; } };

  renderGarbageGauge(container, [{ amount: 4, ready: true }, { amount: 2, ready: false }], "right");
  assert.deepEqual(container.children.map(child => child.className), ["gauge-segment", "gauge-segment not-ready"]);
  assert.equal(container.dataset.pending, "6");
  assert.equal(container.dataset.tankable, "4");
  assert.match(container.label, /4 active now/);
  assert.match(styles, /\.gauge-segment\.not-ready\s*\{[^}]*background:\s*transparent/);
});

test("input execution tooltip shows counters and the last fallback evidence", () => {
  const tooltip = formatInputExecutionTooltip({
    plannedLocks: 12,
    fallbackLocks: 2,
    naturalLocks: 1,
    publicStateMismatches: 3,
    lateResponses: 4,
    replans: 5,
    resolutionOutcomes: { preferred: 14, fallback: 3, notFound: 1, stale: 2 },
    pacedLocks: 13, deadlineExceededLocks: 2,
    lastFallback: {
      reason: "preferred-path-not-found",
      pieceIndex: 17,
      frame: 1024,
      preferredCandidate: {
        piece: "T",
        rotation: "reverse",
        spin: "normal",
        lines: 2,
        rotationWitness: { class: "kicked", kickId: "12", kickOffset: [1, -1] },
      },
    },
  });

  assert.match(tooltip, /計画 12手 \/ 代替 2手 \/ 自然接地 1手/);
  assert.match(tooltip, /公開状態の不一致 3回 \/ 遅延応答 4回 \/ 再計画 5回/);
  assert.match(tooltip, /直近の代替理由: preferred-path-not-found/);
  assert.match(tooltip, /優先候補: T \/ 回転 reverse \/ スピン normal \/ 2ライン/);
  assert.match(tooltip, /回転証拠: 種類 kicked \/ キック 12 \/ 移動量 \[1, -1\]/);
  assert.match(tooltip, /代替接地: 18手目 \/ 1024フレーム/);
  assert.match(tooltip, /第1候補実行 \/ 経路判定: 10\/20 \(50.0%\)/);
  assert.match(tooltip, /次候補選択 \/ 経路判定: 3\/20 \(15.0%\)/);
  assert.match(tooltip, /PPS期限超過 \/ PPS有効接地: 2\/13 \(15.4%\)/);
});

test("input execution tooltip remains useful before fallback evidence exists", () => {
  const tooltip = formatInputExecutionTooltip({ plannedLocks: 1, fallbackLocks: 0, naturalLocks: 0, lastFallback: null });
  assert.match(tooltip, /公開状態の不一致 0回 \/ 遅延応答 0回 \/ 再計画 0回/);
  assert.doesNotMatch(tooltip, /直近の代替理由/);
});

test("input execution tooltip names the form PPS BAND AUTO took, only while it is on", () => {
  const base = { plannedLocks: 1, fallbackLocks: 0, naturalLocks: 0, lastFallback: null };
  assert.match(formatInputExecutionTooltip({ ...base, ppsBandAuto: "rg-cb-fresh" }), /PPS BAND AUTO: PPS LIMIT 1 以下 → RG-CB（実験的）\+ FRESH INCOMING の動き/);
  assert.match(formatInputExecutionTooltip({ ...base, ppsBandAuto: "rg-cb" }), /PPS BAND AUTO: PPS LIMIT 1 より大きく 10 以下 → RG-CB（実験的）の動き/);
  assert.match(formatInputExecutionTooltip({ ...base, ppsBandAuto: "none" }), /PPS BAND AUTO: この設定では働きません/);
  assert.match(formatInputExecutionTooltip({ ...base, ppsBandAuto: "unavailable" }), /PPS BAND AUTO: RG-CB の探索を起動できなかったため、この対局は OFF のときと同じ動きです/);
  assert.doesNotMatch(formatInputExecutionTooltip(base), /PPS BAND AUTO/);
});

test("input execution tooltip shows CRISIS PACE's early locks and banked frames, only where it applies", () => {
  const base = { plannedLocks: 1, fallbackLocks: 0, naturalLocks: 0, lastFallback: null };
  assert.match(formatInputExecutionTooltip({ ...base, crisisPace: { earlyLocks: 2, earlyFrames: 45, savedFrames: 60 } }),
    /CRISIS PACE: 早めに置いた手 2回（計 45F） \/ 貯めた時間 計 60F/);
  assert.doesNotMatch(formatInputExecutionTooltip(base), /CRISIS PACE/);
});

test("input execution tooltip counts the locks before the PPS deadline, and what gravity did to the network bot's pieces", () => {
  const outcomes = { preferred: 12, fallback: 0, notFound: 0, stale: 0 };
  const lines = (more) => formatInputExecutionTooltip({ plannedLocks: 12, fallbackLocks: 0, naturalLocks: 0, lastFallback: null, resolutionOutcomes: outcomes, pacedLocks: 20,
    deadlineExceededLocks: 1, crisisPace: { earlyLocks: 2, earlyFrames: 45, savedFrames: 60 }, ...more }).split("\n");
  const early = lines({ earlyLocks: 5 });
  assert.equal(early[early.indexOf("PPS期限超過 / PPS有効接地: 1/20 (5.0%)") + 1], "PPS期限より早い接地 / PPS有効接地: 5/20 (25.0%)");
  assert.ok(early.includes("CRISIS PACE: 早めに置いた手 2回（計 45F） / 貯めた時間 計 60F"));
  assert.doesNotMatch(lines({}).join("\n"), /PPS期限より早い接地/);

  const network = { backend: "WASM", moves: 4, visits: 400, lastVisits: 90, timeCuts: 2, searchMs: 80, cancelled: 1, assumedScreens: 0, noInput: {}, timeShortened: 8,
    noKeyLocks: { searching: 3, planning: 1, lapsed: 2, noMove: 0, unreached: 4, other: 0 } };
  const rows = lines({ network }).filter((line) => line.startsWith("網（実験）"));
  assert.deepEqual(rows.slice(2), ["網（実験）: 自然接地に合わせて先読みを短くした回数 8回",
    "網（実験）: 入力なしの自然接地 10回（先読みの答え待ち 3 / 経路の計画中 1 / 計画が間に合わず失効 2 / 置ける手なし 0 / 届く置き場所なし 4 / その他 0）"]);
  // No such lock, no row.
  assert.doesNotMatch(lines({ network: { ...network, noKeyLocks: { searching: 0, planning: 0, lapsed: 0, noMove: 0, unreached: 0, other: 0 } } }).join("\n"), /入力なしの自然接地/);
});

test("renderMatch uses the input execution formatter for the tooltip of a side's name", () => {
  // The title is rebuilt from the view's diagnostics whenever they differ from the ones it was built from.
  assert.match(app, /renderInputExecutionTooltip\(side, inputExecutionSource\(bot\)\);/);
  const inputExecution = { plannedLocks: 1 }, rg = { decisions: 2 };
  assert.equal(inputExecutionSource({ type: "nn-screen-o", inputExecution }), inputExecution);
  assert.deepEqual(inputExecutionSource({ type: "cc2-s2-champion", rg }), { matchRg: rg });
  assert.equal(inputExecutionSource({ type: "cc2-raw" }), null);
  assert.equal(inputExecutionSource({ type: "human", inputExecution }), null);
  assert.match(app, /renderMatchNameTitle\(side, \{ execution: source === null \? "" : formatInputExecutionTooltip\(source\) \}\);/);
});

test("the match status names a side whose RG-CB failed during the round, with and without TTRM INPUT", () => {
  const source = app.match(/function renderMatchStatus\(\) \{[\s\S]*?\n\}\n/)?.[0];
  assert.ok(source, "renderMatchStatus not found");
  const status = (bots) => {
    const elements = { "match-status": { textContent: "" } };
    new Function("lastMatchView", "matchRoundStatus", "matchStopped", "elements", "sideName", "renderMatchStrip", `${source}\nrenderMatchStatus();`)(
      { bots }, "ラウンド1", false, elements, (side) => side.toUpperCase(), () => {});
    return elements["match-status"].textContent;
  };
  const failed = "ラウンド1 · LEFT: RG-CB 失敗 → PPS BAND AUTO OFF の動きに切替";
  assert.equal(status([{ id: "left", inputExecution: { ppsBandAuto: "fallback" } }, { id: "right" }]), failed);
  assert.equal(status([{ id: "left", rg: { auto: "fallback" } }, { id: "right", rg: { auto: "rg-cb-untimed" } }]), failed);
  assert.equal(status([{ id: "left", rg: { auto: "unavailable" } }, { id: "right" }]), "ラウンド1");
});

test("RESET clears the previous round's diagnostics tooltip and its cache key", () => {
  // clearMatchArena (run by RESET) drops each side's title through the cached renderer.
  const arena = app.match(/function clearMatchArena\(\) \{\n([\s\S]*?)\n\}\n/)?.[1];
  assert.ok(arena, "clearMatchArena not found");
  assert.match(arena, /for \(const side of BOT_SIDES\) \{[\s\S]*renderInputExecutionTooltip\(side, null\);/);

  // The renderer must forget the old key, so identical diagnostics in the next round repaint the title.
  const source = app.match(/function renderInputExecutionTooltip\(side, source\) \{[\s\S]*?\n\}\n/)?.[0];
  assert.ok(source, "renderInputExecutionTooltip not found");
  const title = app.match(/function renderMatchNameTitle\(side, part\) \{[\s\S]*?\n\}\n/)?.[0];
  assert.ok(title, "renderMatchNameTitle not found");
  const node = { title: "" };
  const keys = { left: undefined, right: undefined };
  const render = new Function("elements", "inputExecutionTooltipKeys", "formatInputExecutionTooltip", "matchNameTitles", `${title}${source}\nreturn renderInputExecutionTooltip;`)(
    { "match-left-name": node }, keys, formatInputExecutionTooltip, { left: { label: "Bot — full name", execution: "" } },
  );
  const diagnostics = { plannedLocks: 3, fallbackLocks: 0, naturalLocks: 0, lastFallback: null };
  render("left", diagnostics);
  assert.match(node.title, /^Bot — full name\n\n[\s\S]*計画 3手/);
  render("left", null);
  assert.equal(node.title, "Bot — full name");
  assert.equal(keys.left, "");
  render("left", diagnostics);
  assert.match(node.title, /^Bot — full name\n\n[\s\S]*計画 3手/);
});

test("outside TTRM INPUT the tooltip is the RG-CB counts alone, without a reuse count", () => {
  const counts = { mode: "rg-cb", decisions: 14, applicable: 14, changed: 3, cbInvoked: 5, cbChanged: 1, ms: 700 };
  assert.equal(formatInputExecutionTooltip({ matchRg: counts }), "RG-CB（実験的）: 判断 14回 / 手を変えた 3回 (21.4%)（うち CB 1回 / CB 発動 5回） / 待ち 平均 50.0ms");
  const auto = (more) => formatInputExecutionTooltip({ matchRg: { ...counts, ...more } }).split("\n");
  assert.deepEqual(auto({ auto: "rg-cb-untimed" }).map((line) => line.slice(0, 25)), ["PPS BAND AUTO: 1 手の時間を数えな", "RG-CB（実験的）: 判断 14回 / 手を変え"].map((line) => line.slice(0, 25)));
  assert.match(auto({ auto: "fallback", fallback: { atTurn: 4, reason: "x" } })[0], /5 手目から OFF のときと同じ動きに切り替えました/);
  assert.deepEqual(auto({ auto: "unavailable" }), ["PPS BAND AUTO: RG-CB の探索を起動できなかったため、この対局は OFF のときと同じ動きです"]);
  const perMoveBudget = { half: 9, same: 1, double: 4 }, both = "PPS BAND AUTO: 1 手の時間を数えない対局 → RG-CB（実験的）+ PER-MOVE BUDGET の動き", tiers = "PER-MOVE BUDGET: 探索 14回 / 半分 9 / そのまま 1 / 2倍 4";
  assert.equal(auto({ auto: "rg-cb-untimed" })[0], "PPS BAND AUTO: 1 手の時間を数えない対局 → RG-CB（実験的）の動き");
  const lines = auto({ auto: "rg-cb-untimed", perMoveBudget });
  assert.deepEqual([lines.length, lines[0], lines[2]], [3, both, tiers]);
  assert.equal(auto({ auto: "unavailable", perMoveBudget: { half: 0, same: 0, double: 0 } }).length, 1);
  assert.equal(auto({ auto: "unavailable", perMoveBudget })[1], tiers);
  const input = formatInputExecutionTooltip({ plannedLocks: 1, lastFallback: null, ppsBandAuto: "rg-cb-untimed", perMoveBudget }).split("\n");
  assert.ok(input.includes(both) && input.includes(tiers));
});

test("input execution tooltip shows PER-MOVE BUDGET's per-move tiers, only while it is ON", () => {
  const base = { plannedLocks: 1, fallbackLocks: 0, naturalLocks: 0, lastFallback: null };
  assert.match(formatInputExecutionTooltip({ ...base, perMoveBudget: { half: 5, same: 2, double: 3 } }),
    /PER-MOVE BUDGET: 探索 10回 \/ 半分 5 \/ そのまま 2 \/ 2倍 3/);
  assert.doesNotMatch(formatInputExecutionTooltip(base), /PER-MOVE BUDGET/);
});
